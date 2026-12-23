// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer as createNetServer, type AddressInfo as NetAddressInfo, type Socket } from "node:net";
import type * as Tls from "node:tls";
import { request } from "undici";

import { proxyDispatcher } from "./client.js";

type ConnectFn = (...args: unknown[]) => unknown;
const tls = createRequire(import.meta.url)("node:tls") as { connect: ConnectFn };

const ENV_KEYS = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy", "ALL_PROXY", "all_proxy"];

function saveEnv(): Map<string, string | undefined> {
  return new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
}

function restoreEnv(saved: Map<string, string | undefined>): void {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

async function withLoopbackConnectProxy(run: (proxyUrl: string) => Promise<void>): Promise<string[][]> {
  const sockets = new Set<Socket>();
  const proxy = createNetServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("data", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    });
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const { port } = proxy.address() as NetAddressInfo;
  const seen: string[][] = [];
  const originalConnect = tls.connect;
  tls.connect = (...args: unknown[]) => {
    const options = args[0] as Tls.ConnectionOptions;
    const alpn = options.ALPNProtocols;
    seen.push(Array.isArray(alpn) ? alpn.map(String) : alpn ? [String(alpn)] : []);
    throw new Error("ALPN captured before the TLS handshake");
  };
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    tls.connect = originalConnect;
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
  }
  return seen;
}

test("model egress dispatchers negotiate HTTP/1.1 only for environment, direct and proxy URL policies", async () => {
  const seen = await withLoopbackConnectProxy(async (proxyUrl) => {
    for (const policy of [
      undefined,
      { mode: "direct" } as const,
      { mode: "url", url: proxyUrl } as const,
    ]) {
      const saved = saveEnv();
      try {
        for (const key of ENV_KEYS) delete process.env[key];
        if (policy === undefined) {
          process.env.HTTPS_PROXY = proxyUrl;
          process.env.HTTP_PROXY = proxyUrl;
        }
        const dispatcher = proxyDispatcher(policy);
        try {
          await request("https://example.test/", { dispatcher, signal: AbortSignal.timeout(5000) }).catch(() => {});
        } finally {
          await dispatcher.close();
        }
      } finally {
        restoreEnv(saved);
      }
    }
  });
  assert.equal(seen.length, 3);
  for (const protocols of seen) assert.deepEqual(protocols, ["http/1.1"]);
});
