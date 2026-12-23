// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer as createNetServer, type AddressInfo, type Socket } from "node:net";
import type * as Tls from "node:tls";
import { request } from "undici";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { proxyDispatcher } from "./dispatcher.js";

type ConnectFn = (...args: unknown[]) => unknown;
const tls = createRequire(import.meta.url)("node:tls") as { connect: ConnectFn };

const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"],
});

test("proxy dispatcher reuses one HTTP/1.1-only dispatcher per direct or proxy route", () => {
  const direct = proxyDispatcher({ mode: "direct" }, "https://example.test");
  assert.ok(direct);
  assert.strictEqual(direct, proxyDispatcher({ mode: "direct" }, "https://another.test"));
  const first = proxyDispatcher({ mode: "url", url: "http://proxy.example.test:3128" }, "https://example.test");
  const second = proxyDispatcher({ mode: "url", url: "http://proxy.example.test:3128" }, "https://another.test");
  assert.ok(first);
  assert.strictEqual(first, second);
});

test("data-source dispatchers offer only HTTP/1.1 in TLS ALPN", async () => {
  const sockets = new Set<Socket>();
  const proxy = createNetServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("data", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    });
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const { port } = proxy.address() as AddressInfo;
  const seen: string[][] = [];
  const originalConnect = tls.connect;
  tls.connect = (...args: unknown[]) => {
    const options = args[0] as Tls.ConnectionOptions;
    const alpn = options.ALPNProtocols;
    seen.push(Array.isArray(alpn) ? alpn.map(String) : alpn ? [String(alpn)] : []);
    throw new Error("ALPN captured before the TLS handshake");
  };
  try {
    for (const policy of [
      { mode: "direct" } as const,
      { mode: "url", url: `http://127.0.0.1:${port}` } as const,
    ]) {
      const dispatcher = proxyDispatcher(policy, "https://example.test/");
      try {
        await request("https://example.test/", { dispatcher, signal: AbortSignal.timeout(5000) }).catch(() => {});
      } finally {
        await dispatcher.close();
      }
    }
  } finally {
    tls.connect = originalConnect;
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
  }
  assert.equal(seen.length, 2);
  for (const protocols of seen) assert.deepEqual(protocols, ["http/1.1"]);
});
