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
import { mkdtemp } from "node:fs/promises";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";


import type { McpInvokeResponse, McpSourceManifest, McpSourceStatus } from "@sciencediscovery/schema";
import { createLlmWikiSource } from "@sciencediscovery/mcp-sources";

import { closeApiServer, createApiServer, type ServerConfig } from "../server.js";
import { cleanupTempDir } from "../testing/temp-dir.js";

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
function stubTransport(catalog: McpCatalog, invoke: McpTransportClient["invoke"] = async () => {
  throw new Error("not invoked in this test");
}): McpTransportClient {
  return {
    catalog: async () => catalog,
    invoke,
    reload: async () => catalog,
  };
}


function sourceApiConfig(dataDir: string): ServerConfig {
  return {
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
  const config: ServerConfig = sourceApiConfig(dataDir);
  const wiki = createLlmWikiSource("http://127.0.0.1:8100");
  let wikiReachable = false;
  const wikiProbe: McpTransportClient["invoke"] = async (request) => {
    if (request.serverId !== "llm-wiki" || request.toolName !== "search") throw new Error("not invoked in this test");
    const healthy: McpInvokeResponse = { attempts: [], content: [], durationMs: 1, isError: false, requestId: request.requestId, serverId: "llm-wiki", structuredContent: { sources: [] }, toolName: "search" };
    const unreachable: McpInvokeResponse = { attempts: [], content: [{ text: "ConnectError from 127.0.0.1:8100", type: "text" }], durationMs: 1, isError: true, requestId: request.requestId, serverId: "llm-wiki", structuredContent: { ok: false, kind: "transport", failureKind: "unreachable" }, toolName: "search" };
    return wikiReachable ? healthy : unreachable;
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
      }, {
        description: "LLM Wiki",
        enabled: true,
        id: "llm-wiki",
        tools: Object.values(wiki.manifest.tools).map((tool) => ({
          description: tool.description,
          inputSchema: tool.inputSchema,
          name: tool.mcpToolName ?? tool.id,
          schemaHash: `wiki-${tool.id}`,
        })),
        transport: "stdio",
      }],
    }, wikiProbe),
  });
  context.after(async () => {
    await closeApiServer(server);
    await cleanupTempDir(dataDir, { label: "mcp source-api dataDir" });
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
  assert.equal(sources.find((source) => source.manifest.id === "llm-wiki")?.status.status, "waiting");
  // Starting the local service is picked up by the next read of the catalog,
  // without any configuration change: the list endpoint re-probes waiting sources.
  wikiReachable = true;
  const reprobed = await fetch(`${origin}/api/mcp/sources`, { headers: { authorization: "Bearer test-token" } });
  assert.equal(reprobed.status, 200);
  const reprobedSources = await reprobed.json() as Array<{ manifest: { id: string }; status: McpSourceStatus }>;
  assert.equal(reprobedSources.find((source) => source.manifest.id === "llm-wiki")?.status.status, "ready");
  assert.deepEqual(reprobedSources.find((source) => source.manifest.id === "llm-wiki")?.status.availableTools.sort(), ["get_page", "get_pages", "search"]);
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

test("POST /api/mcp/sources/reload re-probes a waiting source without a configuration change", async (context) => {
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
  const dataDir = await mkdtemp(resolve(tmpdir(), "sciencediscovery-mcp-reload-"));
  const wiki = createLlmWikiSource("http://127.0.0.1:8100");
  let wikiReachable = false;
  const wikiProbe: McpTransportClient["invoke"] = async (request) => {
    if (request.serverId !== "llm-wiki" || request.toolName !== "search") throw new Error("not invoked in this test");
    const healthy: McpInvokeResponse = { attempts: [], content: [], durationMs: 1, isError: false, requestId: request.requestId, serverId: "llm-wiki", structuredContent: { sources: [] }, toolName: "search" };
    const unreachable: McpInvokeResponse = { attempts: [], content: [{ text: "ConnectError from 127.0.0.1:8100", type: "text" }], durationMs: 1, isError: true, requestId: request.requestId, serverId: "llm-wiki", structuredContent: { ok: false, kind: "transport", failureKind: "unreachable" }, toolName: "search" };
    return wikiReachable ? healthy : unreachable;
  };
  const server = createApiServer(sourceApiConfig(dataDir), {
    mcpTransport: stubTransport({
      loadedAt: new Date().toISOString(),
      revision: "catalog-reload",
      servers: [{
        description: "LLM Wiki",
        enabled: true,
        id: "llm-wiki",
        tools: Object.values(wiki.manifest.tools).map((tool) => ({
          description: tool.description,
          inputSchema: tool.inputSchema,
          name: tool.mcpToolName ?? tool.id,
          schemaHash: `wiki-${tool.id}`,
        })),
        transport: "stdio",
      }],
    }, wikiProbe),
  });
  context.after(async () => {
    await closeApiServer(server);
    await cleanupTempDir(dataDir, { label: "mcp source-api reload dataDir" });
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const deadline = Date.now() + 30_000;
  for (;;) {
    const listed = await fetch(`${origin}/api/mcp/sources`, { headers: { authorization: "Bearer test-token" } })
      .then((response) => response.json() as Promise<Array<{ manifest: { id: string }; status: McpSourceStatus }>>)
      .catch(() => []);
    if (listed.find((source) => source.manifest.id === "llm-wiki")?.status.status === "waiting") break;
    if (Date.now() >= deadline) assert.fail("fixture API did not bring llm-wiki to waiting within 30s");
    await new Promise((done) => setTimeout(done, 100));
  }
  // Starting the local service changes no configuration: the explicit reload
  // endpoint re-probes a waiting source instead of returning the cached status.
  wikiReachable = true;
  const reload = await fetch(`${origin}/api/mcp/sources/reload`, {
    method: "POST",
    headers: { authorization: "Bearer test-token", "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(reload.status, 200);
  const body = await reload.json() as { sources: McpSourceStatus[] };
  assert.equal(body.sources.find((status) => status.sourceId === "llm-wiki")?.status, "ready");
  assert.deepEqual(body.sources.find((status) => status.sourceId === "llm-wiki")?.availableTools.sort(), ["get_page", "get_pages", "search"]);
});
