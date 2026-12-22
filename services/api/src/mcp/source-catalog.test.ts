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


import type {
  McpCatalog,
  McpInvokeResponse,
  McpSourceAdapter,
  McpSourceManifest,
} from "@sciencediscovery/schema";
import { createMcpSourceRegistry } from "@sciencediscovery/mcp-sources";
import { createLlmWikiSource } from "@sciencediscovery/mcp-sources";

import type { McpTransportClient } from "@sciencediscovery/data-source";
import { inputSchemasCompatible, McpSourceCatalog } from "@sciencediscovery/data-source";
import { createLlmWikiReadiness } from "./llm-wiki-readiness.js";

function manifest(): McpSourceManifest {
  return {
    cache: { enabled: true, scope: "global-public", ttlSeconds: 60 },
    description: "Demo",
    displayName: "Demo",
    enabledByDefault: false,
    governance: {
      attribution: "Demo",
      dataClassification: "public",
      license: "Demo",
      maxConcurrentRequests: 1,
      maxResponseBytes: 1_000,
      networkHosts: ["example.test"],
      rateLimitGroup: "demo",
      rateLimitPerSecond: 1,
      termsUrl: "https://example.test/terms",
    },
    id: "demo",
    kinds: ["dataset"],
    prompt: { caveats: [], citationPolicy: "record", summary: "Demo" },
    publisher: "Demo",
    schemaVersion: "1",
    tools: {
      search: {
        description: "Search",
        displayName: "Search",
        id: "search",
        idempotent: true,
        inputSchema: {
          additionalProperties: false,
          properties: { query: { type: "string" } },
          required: ["query"],
          type: "object",
        },
        kind: "search",
        mcpToolName: "search",
        permission: { action: "connector", resourceTemplate: "demo:search", summaryTemplate: "Search demo" },
        resultType: "structured-data",
        retryPolicy: {
          initialDelayMs: 1,
          jitterRatio: 0,
          maxAttempts: 1,
          maxDelayMs: 1,
          multiplier: 2,
          respectRetryAfter: true,
          retryOn: [],
        },
        routing: { keywords: ["demo"], mode: "prefer", priority: 50 },
        timeoutMs: 1_000,
      },
    },
    transport: { mcpServerId: "demo-server", type: "mcp" },
    version: "1",
  };
}

function adapter(sourceManifest: McpSourceManifest): McpSourceAdapter {
  return {
    manifest: sourceManifest,
    async normalizeResult() {
      throw new Error("not used");
    },
    validateInput(_toolId, input) {
      return { input: input as never, valid: true };
    },
  };
}

test("schema compatibility requires remote required inputs to be locally required", () => {
  assert.equal(inputSchemasCompatible(
    { properties: { query: { type: "string" } }, required: ["query"], type: "object" },
    { properties: { query: { type: "string" } }, required: ["query"], type: "object" },
  ), true);
  assert.equal(inputSchemasCompatible(
    { properties: { query: { type: "string" } }, required: ["query"], type: "object" },
    { properties: { query: {}, species: {} }, required: ["query", "species"], type: "object" },
  ), false);
});

test("source catalog marks missing MCP tools as degraded", async () => {
  const registry = createMcpSourceRegistry().register(adapter(manifest()));
  const remoteCatalog: McpCatalog = {
    loadedAt: "2026-01-01T00:00:00Z",
    revision: "rev",
    servers: [{
      enabled: true,
      id: "demo-server",
      tools: [],
      transport: "stdio",
    }],
  };
  const gateway = { async catalog() { return remoteCatalog; } } as McpTransportClient;
  const catalog = new McpSourceCatalog(registry, gateway);
  await catalog.refresh();

  assert.equal(catalog.getStatus("demo").status, "degraded");
  assert.deepEqual(catalog.getStatus("demo").missingTools, ["search"]);
});

test("Wiki readiness waits for an unreachable local service and re-probes to ready", async () => {
  const previousUrl = process.env.SCIENCE_AGENT_LLM_WIKI_URL;
  const previousToken = process.env.SCIENCE_AGENT_LLM_WIKI_TOKEN;
  const source = createLlmWikiSource("http://127.0.0.1:8100");
  const registry = createMcpSourceRegistry().register(source);
  const remoteCatalog: McpCatalog = {
    loadedAt: "2026-01-01T00:00:00Z", revision: "wiki-test",
    servers: [{ id: "llm-wiki", enabled: true, transport: "stdio",
      tools: Object.values(source.manifest.tools).map((tool) => ({ name: tool.mcpToolName ?? tool.id,
        description: tool.description, inputSchema: tool.inputSchema, schemaHash: "test" })) }],
  };
  const unreachable = { attempts: [], content: [{ text: "ConnectError from 127.0.0.1:8100", type: "text" }], durationMs: 1, isError: true, requestId: "test", serverId: "llm-wiki", structuredContent: { ok: false, kind: "transport", failureKind: "unreachable" }, toolName: "search" } as McpInvokeResponse;
  let upstream: McpTransportClient["invoke"] = async () => unreachable;
  const gateway = { async catalog() { return remoteCatalog; }, async reload() { return remoteCatalog; }, invoke: (request, signal) => upstream(request, signal) } as McpTransportClient;
  const wikiReadiness = createLlmWikiReadiness({
    source: () => registry.get("llm-wiki"),
    gateway,
    proxy: () => undefined,
  });
  const catalog = new McpSourceCatalog(registry, gateway, undefined, undefined, undefined, undefined, wikiReadiness);
  const healthy: McpTransportClient["invoke"] = async (request) => {
    assert.deepEqual(request.arguments, { query: "health", limit: 1 });
    return { attempts: [], content: [], durationMs: 1, isError: false, requestId: "test", serverId: "llm-wiki", structuredContent: { sources: [] }, toolName: "search" } as McpInvokeResponse;
  };
  try {
    delete process.env.SCIENCE_AGENT_LLM_WIKI_URL;
    delete process.env.SCIENCE_AGENT_LLM_WIKI_TOKEN;
    await catalog.refresh();
    // No origin configured: the default is the local service, not started yet.
    assert.equal(catalog.getStatus("llm-wiki").status, "waiting");
    assert.deepEqual(catalog.getStatus("llm-wiki").availableTools, []);

    // Starting the service needs no configuration change: a re-probe sees it.
    upstream = healthy;
    await catalog.reprobeReadiness();
    assert.equal(catalog.getStatus("llm-wiki").status, "ready");
    assert.deepEqual(catalog.getStatus("llm-wiki").availableTools.sort(), ["get_page", "get_pages", "search"]);

    // An answering service that replies with an error is not "waiting".
    upstream = async () => ({ ...unreachable, structuredContent: { ok: false, kind: "http", failureKind: "server-error", statusCode: 500 } });
    await catalog.refresh();
    assert.equal(catalog.getStatus("llm-wiki").status, "unavailable");
    assert.match(catalog.getStatus("llm-wiki").error ?? "", /HTTP 500/);

    // An endpoint-scoped HTTP 406 from an answering service or proxy is an
    // upstream failure with its HTTP reason, not "waiting" — even with no
    // origin configured (the configured branch would mask the waiting check).
    upstream = async () => ({ ...unreachable, structuredContent: { ok: false, kind: "http", failureKind: "unreachable", statusCode: 406, failureScope: "endpoint" } });
    await catalog.refresh();
    assert.equal(catalog.getStatus("llm-wiki").status, "unavailable");
    assert.match(catalog.getStatus("llm-wiki").error ?? "", /HTTP 406/);

    // With an explicit origin, an unreachable one is an upstream failure too.
    process.env.SCIENCE_AGENT_LLM_WIKI_URL = "http://127.0.0.1:8100";
    upstream = async () => unreachable;
    await catalog.refresh();
    assert.equal(catalog.getStatus("llm-wiki").status, "unavailable");
    assert.deepEqual(catalog.getStatus("llm-wiki").availableTools, []);

    upstream = async () => ({ ...unreachable, structuredContent: { ok: false, kind: "http", failureKind: "semantic-error", statusCode: 401 } });
    await catalog.refresh();
    assert.match(catalog.getStatus("llm-wiki").error ?? "", /authentication failed/);

    upstream = async () => ({ attempts: [], content: [], durationMs: 1, isError: false, requestId: "test", serverId: "llm-wiki", structuredContent: {}, toolName: "search" } as McpInvokeResponse);
    await catalog.refresh();
    assert.equal(catalog.getStatus("llm-wiki").status, "unavailable");
    assert.match(catalog.getStatus("llm-wiki").error ?? "", /invalid search response/);

    process.env.SCIENCE_AGENT_LLM_WIKI_TOKEN = "secret";
    upstream = healthy;
    await catalog.reload();
    assert.equal(catalog.getStatus("llm-wiki").status, "ready");
    assert.deepEqual(catalog.getStatus("llm-wiki").availableTools.sort(), ["get_page", "get_pages", "search"]);
  } finally {
    if (previousUrl === undefined) delete process.env.SCIENCE_AGENT_LLM_WIKI_URL;
    else process.env.SCIENCE_AGENT_LLM_WIKI_URL = previousUrl;
    if (previousToken === undefined) delete process.env.SCIENCE_AGENT_LLM_WIKI_TOKEN;
    else process.env.SCIENCE_AGENT_LLM_WIKI_TOKEN = previousToken;
  }
});

test("a readiness re-probe keeps the previous status while the probe is in flight", async () => {
  const previousUrl = process.env.SCIENCE_AGENT_LLM_WIKI_URL;
  const source = createLlmWikiSource("http://127.0.0.1:8100");
  const registry = createMcpSourceRegistry().register(source);
  const remoteCatalog: McpCatalog = {
    loadedAt: "2026-01-01T00:00:00Z", revision: "wiki-reprobe",
    servers: [{ id: "llm-wiki", enabled: true, transport: "stdio",
      tools: Object.values(source.manifest.tools).map((tool) => ({ name: tool.mcpToolName ?? tool.id,
        description: tool.description, inputSchema: tool.inputSchema, schemaHash: "test" })) }],
  };
  const unreachable = { attempts: [], content: [{ text: "ConnectError from 127.0.0.1:8100", type: "text" }], durationMs: 1, isError: true, requestId: "test", serverId: "llm-wiki", structuredContent: { ok: false, kind: "transport", failureKind: "unreachable" }, toolName: "search" } as McpInvokeResponse;
  const healthy = { attempts: [], content: [], durationMs: 1, isError: false, requestId: "test", serverId: "llm-wiki", structuredContent: { sources: [] }, toolName: "search" } as McpInvokeResponse;
  let reachable = false;
  let releaseProbe!: () => void;
  let probeGate = Promise.resolve();
  const gateway = { async catalog() { return remoteCatalog; }, async reload() { return remoteCatalog; },
    invoke: async () => { if (reachable) await probeGate; return reachable ? healthy : unreachable; } } as McpTransportClient;
  const catalog = new McpSourceCatalog(registry, gateway, undefined, undefined, undefined, undefined,
    createLlmWikiReadiness({ source: () => registry.get("llm-wiki"), gateway, proxy: () => undefined }));
  try {
    delete process.env.SCIENCE_AGENT_LLM_WIKI_URL;
    await catalog.refresh();
    assert.equal(catalog.getStatus("llm-wiki").status, "waiting");
    reachable = true;
    probeGate = new Promise<void>((resolve) => { releaseProbe = resolve; });
    const reprobe = catalog.reprobeReadiness();
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The catalog-derived `ready` is not published until the probe answers.
    assert.equal(catalog.getStatus("llm-wiki").status, "waiting");
    assert.deepEqual(catalog.getStatus("llm-wiki").availableTools, []);
    releaseProbe();
    await reprobe;
    assert.equal(catalog.getStatus("llm-wiki").status, "ready");
  } finally {
    if (previousUrl === undefined) delete process.env.SCIENCE_AGENT_LLM_WIKI_URL;
    else process.env.SCIENCE_AGENT_LLM_WIKI_URL = previousUrl;
  }
});

test("reloadIfChanged re-probes a waiting source when the configuration revision is unchanged", async () => {
  const previousUrl = process.env.SCIENCE_AGENT_LLM_WIKI_URL;
  const source = createLlmWikiSource("http://127.0.0.1:8100");
  const registry = createMcpSourceRegistry().register(source);
  const remoteCatalog: McpCatalog = {
    loadedAt: "2026-01-01T00:00:00Z", revision: "wiki-reload",
    servers: [{ id: "llm-wiki", enabled: true, transport: "stdio",
      tools: Object.values(source.manifest.tools).map((tool) => ({ name: tool.mcpToolName ?? tool.id,
        description: tool.description, inputSchema: tool.inputSchema, schemaHash: "test" })) }],
  };
  const unreachable = { attempts: [], content: [{ text: "ConnectError from 127.0.0.1:8100", type: "text" }], durationMs: 1, isError: true, requestId: "test", serverId: "llm-wiki", structuredContent: { ok: false, kind: "transport", failureKind: "unreachable" }, toolName: "search" } as McpInvokeResponse;
  const healthy = { attempts: [], content: [], durationMs: 1, isError: false, requestId: "test", serverId: "llm-wiki", structuredContent: { sources: [] }, toolName: "search" } as McpInvokeResponse;
  let reachable = false;
  let reloads = 0;
  const gateway = { async catalog() { return remoteCatalog; }, async reload() { reloads += 1; return remoteCatalog; },
    invoke: async () => reachable ? healthy : unreachable } as McpTransportClient;
  const catalog = new McpSourceCatalog(registry, gateway, undefined, undefined, undefined, () => "rev-1",
    createLlmWikiReadiness({ source: () => registry.get("llm-wiki"), gateway, proxy: () => undefined }));
  try {
    delete process.env.SCIENCE_AGENT_LLM_WIKI_URL;
    await catalog.refresh();
    assert.equal(catalog.getStatus("llm-wiki").status, "waiting");
    reachable = true;
    const result = await catalog.reloadIfChanged();
    assert.equal(reloads, 0, "unchanged revision must not reset connections");
    assert.equal(result.revision, "wiki-reload");
    assert.equal(catalog.getStatus("llm-wiki").status, "ready");
  } finally {
    if (previousUrl === undefined) delete process.env.SCIENCE_AGENT_LLM_WIKI_URL;
    else process.env.SCIENCE_AGENT_LLM_WIKI_URL = previousUrl;
  }
});

test("a stale re-probe does not overwrite a catalog applied while it was in flight", async () => {
  const registry = createMcpSourceRegistry().register(adapter(manifest()));
  const withTools: McpCatalog = {
    loadedAt: "2026-01-01T00:00:00Z", revision: "rev-1",
    servers: [{ enabled: true, id: "demo-server", transport: "stdio", tools: [{
      name: "search", description: "Search", schemaHash: "s",
      inputSchema: { additionalProperties: false, properties: { query: { type: "string" } }, required: ["query"], type: "object" },
    }] }],
  };
  const withoutTools: McpCatalog = {
    loadedAt: "2026-01-02T00:00:00Z", revision: "rev-2",
    servers: [{ enabled: true, id: "demo-server", transport: "stdio", tools: [] }],
  };
  let current = withTools;
  let releaseProbe!: () => void;
  let probeGate = Promise.resolve();
  let probes = 0;
  const readinessProbe = async () => { probes += 1; if (probes === 2) await probeGate; return undefined; };
  const gateway = { async catalog() { return current; }, async reload() { return current; },
    invoke: async () => { throw new Error("unused"); } } as McpTransportClient;
  const catalog = new McpSourceCatalog(registry, gateway, undefined, undefined, undefined, undefined, readinessProbe);
  await catalog.refresh();
  assert.equal(catalog.getStatus("demo").status, "ready");
  probeGate = new Promise<void>((resolve) => { releaseProbe = resolve; });
  const reprobe = catalog.reprobeReadiness();
  await new Promise((resolve) => setTimeout(resolve, 10));
  // A configuration change lands while the re-probe is still in flight.
  current = withoutTools;
  await catalog.reload();
  assert.equal(catalog.getStatus("demo").status, "degraded");
  releaseProbe();
  await reprobe;
  assert.equal(catalog.getStatus("demo").status, "degraded",
    "the stale re-probe must not overwrite the newer catalog's statuses");
});

test("disabled source lookup comes from the app layer and does not infer disabled from unavailable status", async () => {
  const registry = createMcpSourceRegistry().register(adapter(manifest()));
  const remoteCatalog: McpCatalog = {
    loadedAt: "2026-01-01T00:00:00Z",
    revision: "rev",
    servers: [{ enabled: true, id: "demo-server", error: "connection refused", tools: [], transport: "stdio" }],
  };
  const gateway = { async catalog() { return remoteCatalog; } } as McpTransportClient;
  let configuredDisabled: Array<{ sourceId: string; name: string }> = [];
  const catalog = new McpSourceCatalog(registry, gateway, undefined, undefined, undefined, undefined, undefined,
    () => configuredDisabled);
  await catalog.refresh();
  assert.equal(catalog.getStatus("demo").status, "unavailable");
  assert.deepEqual(catalog.disabledSources(["demo"]), [], "an unavailable non-disabled source is not disabled");

  configuredDisabled = [{ sourceId: "demo", name: "Demo" }, { sourceId: "other", name: "Unselected" }];
  assert.deepEqual(catalog.disabledSources(["demo"]), [{ sourceId: "demo", name: "Demo" }]);
});
