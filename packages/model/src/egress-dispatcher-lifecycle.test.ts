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
import { createServer, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";

import { fetchModelsDevCatalog, ModelCatalogFetchError } from "./catalog-source.js";
import { listProviderModels, ModelDiscoveryError } from "./discovery.js";

/** Resolve once every accepted connection has been closed by the client. */
function connectionDrain(server: Server): { wait: (timeoutMs?: number) => Promise<void> } {
  const open = new Set<Socket>();
  const listeners = new Set<() => void>();
  server.on("connection", (socket) => {
    open.add(socket);
    socket.on("close", () => {
      open.delete(socket);
      for (const listener of listeners) listener();
    });
  });
  return {
    wait(timeoutMs = 1500) {
      if (open.size === 0) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const listener = () => {
          if (open.size > 0) return;
          clearTimeout(timer);
          listeners.delete(listener);
          resolve();
        };
        const timer = setTimeout(() => {
          listeners.delete(listener);
          reject(new Error("egress dispatcher left an idle connection open"));
        }, timeoutMs);
        listeners.add(listener);
      });
    },
  };
}

async function withJsonServer(run: (baseUrl: string, drain: { wait: () => Promise<void> }) => Promise<void>): Promise<void> {
  const server = createServer((request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url?.includes("fail")) {
      response.statusCode = 500;
      response.end("{}");
      return;
    }
    if (request.url === "/catalog.json") {
      response.end(JSON.stringify({ test: { models: {} } }));
      return;
    }
    response.end(JSON.stringify({ data: [] }));
  });
  const drain = connectionDrain(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`, drain);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("model discovery closes its HTTP/1.1 dispatcher on success and failure", async () => {
  await withJsonServer(async (baseUrl, drain) => {
    const endpoint = {
      baseUrl: `${baseUrl}/v1`,
      discovery: "openai-models" as const,
      proxy: { mode: "direct" as const },
    };
    assert.deepEqual(await listProviderModels(endpoint), []);
    await drain.wait();
    await assert.rejects(listProviderModels({ ...endpoint, baseUrl: `${baseUrl}/fail` }), ModelDiscoveryError);
    await drain.wait();
  });
});

test("models.dev catalog fetch closes its HTTP/1.1 dispatcher on success and failure", async () => {
  await withJsonServer(async (baseUrl, drain) => {
    const result = await fetchModelsDevCatalog({
      url: `${baseUrl}/catalog.json`,
      proxy: { mode: "direct" },
    });
    assert.ok("test" in result);
    await drain.wait();
    await assert.rejects(
      fetchModelsDevCatalog({ url: `${baseUrl}/fail-catalog.json`, proxy: { mode: "direct" } }),
      ModelCatalogFetchError,
    );
    await drain.wait();
  });
});
