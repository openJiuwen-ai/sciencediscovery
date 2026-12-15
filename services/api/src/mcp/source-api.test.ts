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

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";


import type { McpSourceManifest, McpSourceStatus } from "@sciencediscovery/schema";

import { createApiServer, type ServerConfig } from "../server.js";

import type { McpCatalog } from "@sciencediscovery/schema";
import type { McpTransportClient } from "@sciencediscovery/data-source";

test("Docker forwards the documented LLM Wiki and Stevin settings", () => {
  const compose = readFileSync(new URL("../../../../docker-compose.yml", import.meta.url), "utf8");
  const example = readFileSync(new URL("../../../../.env.docker.example", import.meta.url), "utf8");
  for (const key of [
    "SCIENCE_AGENT_LLM_WIKI_URL", "SCIENCE_AGENT_LLM_WIKI_TOKEN", "SCIENCE_AGENT_STEVIN_URL", "SCIENCE_AGENT_STEVIN_TOKEN",
  ]) {
    assert.match(compose, new RegExp(`^\\s+${key}: "\\$\\{${key}:-\\}"`, "m"));
    assert.match(example, new RegExp(`^${key}=`, "m"));
  }
});

/**
 * Minimal MCP transport stub. Tests drive the real catalog/broker path and only
 * replace the server connection, which is what production varies.
 */
function stubTransport(catalog: McpCatalog): McpTransportClient {
  return {
    catalog: async () => catalog,
    invoke: async () => { throw new Error("not invoked in this test"); },
    reload: async () => catalog,
  };
}

test("MCP source API exposes only native MCP sources", async (context) => {
  const previousWikiUrl = process.env.SCIENCE_AGENT_LLM_WIKI_URL;
  const previousWikiToken = process.env.SCIENCE_AGENT_LLM_WIKI_TOKEN;
  delete process.env.SCIENCE_AGENT_LLM_WIKI_URL;
  delete process.env.SCIENCE_AGENT_LLM_WIKI_TOKEN;
  context.after(() => {
    if (previousWikiUrl === undefined) delete process.env.SCIENCE_AGENT_LLM_WIKI_URL;
    else process.env.SCIENCE_AGENT_LLM_WIKI_URL = previousWikiUrl;
    if (previousWikiToken === undefined) delete process.env.SCIENCE_AGENT_LLM_WIKI_TOKEN;
    else process.env.SCIENCE_AGENT_LLM_WIKI_TOKEN = previousWikiToken;
  });
  const dataDir = await mkdtemp(resolve(tmpdir(), "sciencediscovery-mcp-api-"));
  const config: ServerConfig = {
    authToken: "test-token",
    dataDir,
    gatewayIdleTimeoutMs: 240_000,
    gatewayTurnTimeoutMs: 0,
    host: "127.0.0.1",
    kernelIdleTimeoutMs: 0,
    // No packaging snapshot in tests: the catalog stays empty unless a test installs one.
    modelCatalogPath: resolve(dataDir, "model-catalog/absent.json"),
    paperPythonPath: resolve(dataDir, "paper-python"),
    paperWorkerPath: resolve(dataDir, "paper-worker.py"),
    port: 0,
    permissionWaitTimeoutMs: 0,
    runnerExecTimeoutMs: 0,
    runnerMaxOutputBytes: 1_000_000,
    runnerMaxWorkspaceBytes: 10_737_418_240,
    runnerToken: "runner-token",
    runnerUrl: "http://127.0.0.1:1",
    sshConfigPath: resolve(dataDir, "ssh-config"),
    staticDir: resolve(dataDir, "web"),
    workspaceUpload: {
      maxFileBytes: 1_000_000,
      maxRequestBytes: 10_000_000,
      maxWorkspaceBytes: 10_737_418_240,
    },
    memoryGraph: { url: "http://127.0.0.1:17674", internalToken: "test" },
    evolve: { url: "http://127.0.0.1:4313", internalToken: "test" },
  };
  const server = createApiServer(config, {
    mcpTransport: stubTransport({
      loadedAt: new Date().toISOString(),
      revision: "catalog-1",
      servers: [{
        description: "UniProt",
        enabled: true,
        id: "uniprot",
        tools: [
          { description: "Search", inputSchema: {
            additionalProperties: false,
            properties: {
              limit: { default: 5, maximum: 25, minimum: 1, type: "integer" },
              query: { maxLength: 500, minLength: 1, type: "string" },
            },
            required: ["query"],
            type: "object",
          }, name: "search", schemaHash: "search" },
          { description: "Lookup", inputSchema: {
            additionalProperties: false,
            properties: { accession: { type: "string" } },
            required: ["accession"],
            type: "object",
          }, name: "lookup", schemaHash: "lookup" },
          { description: "Sequence", inputSchema: {
            additionalProperties: false,
            properties: { accession: { type: "string" }, format: { type: "string" } },
            required: ["accession"],
            type: "object",
          }, name: "prepare_sequence", schemaHash: "sequence" },
        ],
        transport: "stdio",
      }],
    }),
  });
  context.after(async () => {
    // Close sockets before deleting fixture data. An ENOTEMPTY during async
    // startup cleanup must not prevent the HTTP server from being closed.
    await new Promise<void>((resolveClose) => {
      server.close(() => resolveClose());
      server.closeAllConnections();
    });
    await rm(dataDir, { force: true, recursive: true, maxRetries: 5, retryDelay: 100 });
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // [W37-②] The initial MCP catalog refresh runs from the ready.then hook
  // (post-listen), so "listening" alone does not mean uniprot has been
  // promoted to ready yet. Poll for the same milestone the assertions below
  // observe; only uniprot is servable by this stub, the other registry
  // sources legitimately stay unavailable.
  const deadline = Date.now() + 30_000;
  for (;;) {
    const probe = await fetch(`${origin}/api/mcp/sources`, {
      headers: { authorization: "Bearer test-token" },
    }).catch(() => undefined);
    const listed = probe && probe.status === 200
      ? await probe.json().catch(() => []) as Array<{ manifest: { id: string }; status: { status: string } }>
      : [];
    if (listed.find((source) => source.manifest.id === "uniprot")?.status.status === "ready") break;
    if (Date.now() >= deadline) assert.fail("fixture API did not bring uniprot to ready within 30s");
    await new Promise((done) => setTimeout(done, 100));
  }

  const response = await fetch(`${origin}/api/mcp/sources`, {
    headers: { authorization: "Bearer test-token" },
  });
  assert.equal(response.status, 200);
  const sources = await response.json() as Array<{
    manifest: McpSourceManifest;
    status: McpSourceStatus;
  }>;
  assert.deepEqual(sources.map((source) => source.manifest.id).sort(), [
    "arxiv", "biorxiv", "chembl", "clinvar", "ensembl", "europe-pmc",
    "geo", "llm-wiki", "medrxiv", "pdb", "pubmed", "reactome", "stevin", "uniprot",
  ]);
  assert.equal(sources.find((source) => source.manifest.id === "uniprot")?.status.status, "ready");
  assert.equal(sources.find((source) => source.manifest.id === "llm-wiki")?.status.status, "misconfigured");
  const wikiSettings = await fetch(`${origin}/api/mcp/llm-wiki/settings`, { headers: { authorization: "Bearer test-token" } });
  assert.equal(wikiSettings.status, 200);
  assert.deepEqual(await wikiSettings.json(), { url: "", hasToken: false });
  const invalidWiki = await fetch(`${origin}/api/mcp/llm-wiki/settings`, {
    method: "PUT", headers: { authorization: "Bearer test-token", "content-type": "application/json" },
    body: JSON.stringify({ url: "ftp://example.test", token: "secret" }),
  });
  assert.equal(invalidWiki.status, 400);
  const savedWiki = await fetch(`${origin}/api/mcp/llm-wiki/settings`, {
    method: "PUT", headers: { authorization: "Bearer test-token", "content-type": "application/json" },
    body: JSON.stringify({ url: "http://127.0.0.1:8100", token: "secret" }),
  });
  assert.equal(savedWiki.status, 200);
  assert.deepEqual(await savedWiki.json(), { url: "http://127.0.0.1:8100", hasToken: true });
  const readBack = await fetch(`${origin}/api/mcp/llm-wiki/settings`, { headers: { authorization: "Bearer test-token" } });
  assert.deepEqual(await readBack.json(), { url: "http://127.0.0.1:8100", hasToken: true });
  assert.ok(sources.filter((source) => source.manifest.transport.mcpServerId === "biomed")
    .every((source) => source.status.status === "unavailable"));
  assert.ok(sources.every((source) => Object.keys(source.manifest.tools).length > 0));
  assert.equal(sources.find((source) => source.manifest.id === "uniprot")?.manifest.transport.type, "mcp");
});
