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

test("Wiki readiness distinguishes missing configuration, failed upstream, authentication, and recovery", async () => {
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
  let upstream: McpTransportClient["invoke"] = async () => { throw new Error("connection refused"); };
  const gateway = { async catalog() { return remoteCatalog; }, async reload() { return remoteCatalog; }, invoke: (request, signal) => upstream(request, signal) } as McpTransportClient;
  // The readiness decision belongs to the app layer now, so this test supplies the
  // same probe `bootstrap/platform.ts` does: configuration state, a health search
  // through the gateway, and the reason mapping (review F14). The configured flag
  // is explicit rather than read from the environment, because this file shares a
  // process with suites that legitimately set the same variables.
  let configured = false;
  const wikiReadiness = async (sourceId: string) => {
    if (sourceId !== "llm-wiki") return undefined;
    if (!configured) return { error: "LLM Wiki origin is not configured", status: "misconfigured" as const };
    try {
      const source = registry.get("llm-wiki");
      const tool = source.manifest.tools.search!;
      const response = await gateway.invoke({
        arguments: { query: "health", limit: 1 },
        context: { projectId: "", sessionId: "", toolCallId: "readiness", turnId: "readiness" },
        execution: { maxResponseBytes: 2_000_000, retryPolicy: { ...tool.retryPolicy, maxAttempts: 1 }, timeoutMs: 5000 },
        requestId: "llm-wiki-readiness", serverId: "llm-wiki", toolName: "search",
      });
      if (response.isError) throw new Error("upstream request failed");
      await source.normalizeResult({ source: source.manifest, tool, retrievedAt: new Date().toISOString() }, {
        content: response.content, isError: response.isError,
        ...(response.structuredContent !== undefined ? { structuredContent: response.structuredContent } : {}),
      });
      return undefined;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const reason = /\b(401|403)\b/.test(message) ? "authentication failed"
        : /timeout|timed out|deadline/i.test(message) ? "timed out"
          : /Invalid LLM Wiki|must contain pages|JSON/i.test(message) ? "invalid search response" : "request failed";
      return { error: `LLM Wiki upstream check failed: ${reason}`, status: "unavailable" as const };
    }
  };
  const catalog = new McpSourceCatalog(registry, gateway, undefined, undefined, undefined, undefined, wikiReadiness);
  try {
    delete process.env.SCIENCE_AGENT_LLM_WIKI_URL;
    await catalog.refresh();
    assert.equal(catalog.getStatus("llm-wiki").status, "misconfigured");
    assert.deepEqual(catalog.getStatus("llm-wiki").availableTools, []);

    configured = true;
    process.env.SCIENCE_AGENT_LLM_WIKI_URL = "http://127.0.0.1:8100";
    await catalog.refresh();
    assert.equal(catalog.getStatus("llm-wiki").status, "unavailable");
    assert.deepEqual(catalog.getStatus("llm-wiki").availableTools, []);

    upstream = async () => { throw new Error("HTTP 401"); };
    await catalog.refresh();
    assert.match(catalog.getStatus("llm-wiki").error ?? "", /authentication failed/);

    upstream = async () => ({ attempts: [], content: [], durationMs: 1, isError: false, requestId: "test", serverId: "llm-wiki", structuredContent: {}, toolName: "search" } as McpInvokeResponse);
    await catalog.refresh();
    assert.equal(catalog.getStatus("llm-wiki").status, "unavailable");

    process.env.SCIENCE_AGENT_LLM_WIKI_TOKEN = "secret";
    upstream = async (request) => {
      assert.deepEqual(request.arguments, { query: "health", limit: 1 });
      return { attempts: [], content: [], durationMs: 1, isError: false, requestId: "test", serverId: "llm-wiki", structuredContent: { sources: [] }, toolName: "search" } as McpInvokeResponse;
    };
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
