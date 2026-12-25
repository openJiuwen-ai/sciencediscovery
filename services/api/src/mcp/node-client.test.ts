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
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";


import type { LogFields, OperationalLogger } from "@sciencediscovery/operational-logging";
import type { McpInvokeRequest, ResolvedProxy } from "@sciencediscovery/schema";

import { effectiveRouting, loadExtensionsConfig } from "./extensions-config.js";
import { directHostsOverlay, McpNodeClient, mcpTimeoutBudgetMs, proxyEnvOverlay, readFailureEnvelope, resolveMcpPython, sourceHttpFailure, ToolReportedError } from "./node-client.js";

const SDK_SERVER = import.meta.resolve("@modelcontextprotocol/sdk/server/index.js");
const SDK_STDIO = import.meta.resolve("@modelcontextprotocol/sdk/server/stdio.js");
const SDK_TYPES = import.meta.resolve("@modelcontextprotocol/sdk/types.js");

/** A real stdio MCP server (official SDK, low-level API — no extra deps). */
const ECHO_SERVER_SOURCE = `
import { Server } from "${SDK_SERVER}";
import { StdioServerTransport } from "${SDK_STDIO}";
import { appendFileSync } from "node:fs";
if (process.env.MCP_TEST_PID_FILE) appendFileSync(process.env.MCP_TEST_PID_FILE, String(process.pid) + "\\n");
import { CallToolRequestSchema, ListToolsRequestSchema } from "${SDK_TYPES}";

const server = new Server({ name: "echo", version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => {
  if (process.env.MCP_TEST_CATALOG_FAILURE === "1") {
    console.error("catalog stderr marker Authorization: Bearer catalog-secret");
    throw new Error("catalog failed");
  }
  return {
    tools: [{
      name: "echo_upper",
      outputSchema: { type: "object", additionalProperties: true },
      description: "Uppercase the input text",
      inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    }],
  };
});
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const text = String(request.params.arguments?.text ?? "");
  if (text === "progress") {
    await server.notification({ method: "notifications/progress", params: { progressToken: request.params._meta.progressToken, progress: 1, total: 2, message: "Searching PubMed" } });
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (text === "progress-count" || text === "progress-total") {
    await server.notification({ method: "notifications/progress", params: { progressToken: request.params._meta.progressToken, progress: 2, ...(text === "progress-total" ? { total: 5 } : {}) } });
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (text === "http429" || text === "http406") return { isError: true, content: [{ type: "text", text: "HTTP failure SOURCE_HTTP_ERROR:" + JSON.stringify({
    statusCode: text === "http429" ? 429 : 406, endpoint: "https://user:password@export.arxiv.org/api/query?token=secret", failureScope: "endpoint", retryAfterMs: 7000,
  }) }] };
  if (text === "explode") return { content: [{ type: "text", text: "synthetic failure" }], isError: true };
  if (text.startsWith("env:")) {
    const value = process.env[text.slice("env:".length)] ?? null;
    return { content: [{ type: "text", text: String(value) }], structuredContent: { value } };
  }
  if (text.startsWith("classify:")) return { content: [{ type: "text", text: text.slice("classify:".length) }], isError: true };
  if (text === "large-error") return { content: [{ type: "text", text: "x".repeat(5_000) }], isError: true };
  if (text === "typed-precedence" || text === "typed-http-code" || text === "typed-http-404") return {
    isError: true,
    content: [{ type: "text", text: "RESPONSE_TOO_LARGE: not found after timeout; legacy SOURCE_HTTP_ERROR:" + JSON.stringify({
      statusCode: 429, endpoint: "https://legacy.example.org", failureScope: "endpoint", retryAfterMs: 7000,
    }) }],
    structuredContent: {
      ok: false, version: 1, kind: text === "typed-http-code" || text === "typed-http-404" ? "http" : "transport",
      failureKind: text === "typed-http-code" ? "semantic-error" : "unreachable",
      ...(text === "typed-http-code" ? { statusCode: 401, failureScope: "unknown" } : {}),
      ...(text === "typed-http-404" ? { statusCode: 404, failureScope: "endpoint" } : {}),
      ...(text === "typed-precedence" ? { failureScope: "unknown" } : {}),
      endpoint: "https://api.example.org", records: [], untrusted: true,
    },
  };
  if (text === "structured-error") return {
    isError: true,
    content: [
      { type: "text", text: "ConnectTimeout from api.example.org" },
      { type: "resource_link", uri: "file:///tmp/detail.json", name: "detail.json", mimeType: "application/json" },
    ],
    structuredContent: {
      ok: false, version: 1, kind: "transport", failureKind: "timeout",
      endpoint: "https://api.example.org", failureScope: "unknown", budgetS: 25,
      exception: "ConnectTimeout", phase: "request", records: [], untrusted: true,
      message: "ConnectTimeout from api.example.org",
    },
  };
  if (text === "transport-marker") return { isError: true, content: [{ type: "text", text:
    "ConnectError from rest.uniprot.org: the request never produced a response SOURCE_TRANSPORT_ERROR:" + JSON.stringify({
      exception: "ConnectError", method: "GET", endpoint: "https://rest.uniprot.org", host: "rest.uniprot.org",
      phase: "request", failureScope: "unknown",
    }) }] };
  if (text === "hostile-marker") return { isError: true, content: [{ type: "text", text:
    "peer closed SOURCE_TRANSPORT_ERROR:" + JSON.stringify({
      exception: "RemoteProtocolError", method: "GET", endpoint: "https://api.example.org", budgetS: 30,
    }) }] };
  return {
    content: [{ type: "text", text: text.toUpperCase() }],
    structuredContent: { upper: text.toUpperCase() },
  };
});
await server.connect(new StdioServerTransport());
`;

function invokeRequest(args: Record<string, unknown>): McpInvokeRequest {
  return {
    arguments: args as never,
    context: { projectId: "p", sessionId: "s", toolCallId: "t", turnId: "turn" },
    execution: {
      retryPolicy: { initialDelayMs: 10, jitterRatio: 0, maxAttempts: 2, maxDelayMs: 100, multiplier: 2, respectRetryAfter: true, retryOn: ["transport-error"] },
      timeoutMs: 20_000,
    },
    requestId: "req-1",
    serverId: "echo",
    toolName: "echo_upper",
  };
}

interface RecordedLog {
  event: string;
  fields: LogFields;
  level: "debug" | "info" | "warn" | "error";
}

function recordingLogger(): { events: RecordedLog[]; logger: OperationalLogger } {
  const events: RecordedLog[] = [];
  const record = (level: RecordedLog["level"]) => (event: string, fields: LogFields = {}) => {
    events.push({ event, fields: structuredClone(fields), level });
  };
  return {
    events,
    logger: {
      path: "",
      debug: record("debug"),
      error: record("error"),
      info: record("info"),
      warn: record("warn"),
    },
  };
}

function fixtureClient(logger?: OperationalLogger, env: Record<string, string> = {}): { client: McpNodeClient; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "mcp-node-"));
  const serverPath = join(dir, "echo-server.mjs");
  writeFileSync(serverPath, ECHO_SERVER_SOURCE);
  const configPath = join(dir, "extensions_config.json");
  writeFileSync(configPath, JSON.stringify({
    mcpServers: {
      echo: {
        args: [serverPath],
        command: process.execPath,
        description: "Echo server",
        enabled: true,
        env,
        routing: { keywords: ["echo"], mode: "prefer", priority: 7 },
        type: "stdio",
      },
    },
  }));
  const client = new McpNodeClient(() => loadExtensionsConfig(configPath), undefined, logger);
  return { client, dir };
}

test("catalog lists tools from a real stdio server with routing annotations", async () => {
  const { client } = fixtureClient();
  try {
    const catalog = await client.catalog();
    assert.equal(catalog.servers.length, 1);
    const server = catalog.servers[0]!;
    assert.equal(server.id, "echo");
    assert.equal(server.transport, "stdio");
    const tool = server.tools.find((item) => item.name === "echo_upper");
    assert(tool);
    assert.equal((tool.annotations?.routing as { priority: number }).priority, 7);
    assert.equal(tool.inputSchema.type, "object");
    assert.match(tool.schemaHash, /^[0-9a-f]{64}$/);
  } finally {
    await client.close();
  }
});

test("connection lifecycle records server and proxy metadata without credentials", async () => {
  const recorded = recordingLogger();
  const { client } = fixtureClient(recorded.logger);
  try {
    await client.reload({
      echo: {
        mode: "url",
        url: "http://proxy-user:proxy-password@proxy.example.test:8080/private?token=secret",
      },
    });
    const started = recorded.events.find((entry) => entry.event === "mcp_connection_started");
    assert(started);
    assert.equal(started.level, "info");
    assert.equal(started.fields.serverId, "echo");
    assert.equal(started.fields.transport, "stdio");
    assert.equal(started.fields.proxyMode, "url");
    assert.equal(started.fields.proxyHost, "proxy.example.test:8080");
    assert.equal(started.fields.proxyApplied, true);
    assert.ok(recorded.events.some((entry) => entry.event === "mcp_connection_succeeded"));
    assert.ok(recorded.events.some((entry) => entry.event === "mcp_catalog_loaded"));
    const serialized = JSON.stringify(recorded.events);
    assert.doesNotMatch(serialized, /proxy-user|proxy-password|token=secret|\/private/);
  } finally {
    await client.close();
  }
  assert.ok(recorded.events.some((entry) => entry.event === "mcp_connection_closed"
    && entry.fields.reason === "shutdown"));
});

test("catalog failures include a bounded redacted stdio stderr tail", async () => {
  const recorded = recordingLogger();
  const { client } = fixtureClient(recorded.logger, { MCP_TEST_CATALOG_FAILURE: "1" });
  try {
    const catalog = await client.catalog();
    assert.match(catalog.servers[0]?.error ?? "", /catalog failed/);
    const failed = recorded.events.find((entry) => entry.event === "mcp_catalog_server_failed");
    assert(failed);
    assert.match(String(failed.fields.stderrTail), /catalog stderr marker/);
    assert.doesNotMatch(JSON.stringify(failed), /catalog-secret/);
  } finally {
    await client.close();
  }
});

test("invoke round-trips content and structured content", async () => {
  const { client } = fixtureClient();
  try {
    const response = await client.invoke(invokeRequest({ text: "abc" }));
    assert.equal(response.isError, false);
    assert.deepEqual(response.content, [{ text: "ABC", type: "text" }]);
    assert.deepEqual(response.structuredContent, { upper: "ABC" });
    assert.equal(response.attempts.at(-1)?.status, "succeeded");

    // Parallel invocations share the session safely.
    const [first, second] = await Promise.all([
      client.invoke({ ...invokeRequest({ text: "one" }), requestId: "req-2" }),
      client.invoke({ ...invokeRequest({ text: "two" }), requestId: "req-3" }),
    ]);
    assert.deepEqual(first.content, [{ text: "ONE", type: "text" }]);
    assert.deepEqual(second.content, [{ text: "TWO", type: "text" }]);
  } finally {
    await client.close();
  }
});

test("concurrent first invocations share one stdio connection and close it", async () => {
  const recorded = recordingLogger();
  const pidDir = mkdtempSync(join(tmpdir(), "mcp-cold-pids-"));
  const pidFile = join(pidDir, "pids.txt");
  const { client } = fixtureClient(recorded.logger, { MCP_TEST_PID_FILE: pidFile });
  try {
    const [first, second] = await Promise.all([
      client.invoke({ ...invokeRequest({ text: "one" }), requestId: "cold-1" }),
      client.invoke({ ...invokeRequest({ text: "two" }), requestId: "cold-2" }),
    ]);
    assert.equal(first.isError, false);
    assert.equal(second.isError, false);
    await client.close();
    assert.equal(recorded.events.filter((entry) => entry.event === "mcp_connection_started").length, 1);
    assert.equal(recorded.events.filter((entry) => entry.event === "mcp_connection_closed").length, 1);
  } finally {
    await client.close();
    if (existsSync(pidFile)) {
      for (const raw of readFileSync(pidFile, "utf8").trim().split(/\s+/).filter(Boolean)) {
        try { process.kill(Number(raw), "SIGTERM"); } catch { /* already closed */ }
      }
    }
    rmSync(pidDir, { recursive: true, force: true });
  }
});

test("concurrent failed handshakes share one connection attempt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-failed-handshake-"));
  const serverPath = join(dir, "dies.mjs");
  writeFileSync(serverPath, "process.exit(1);\n");
  const configPath = join(dir, "extensions_config.json");
  writeFileSync(configPath, JSON.stringify({ mcpServers: {
    echo: { args: [serverPath], command: process.execPath, enabled: true, type: "stdio" },
  } }));
  const recorded = recordingLogger();
  const client = new McpNodeClient(() => loadExtensionsConfig(configPath), undefined, recorded.logger);
  try {
    const request = invokeRequest({ text: "x" });
    request.execution.retryPolicy.maxAttempts = 1;
    const [first, second] = await Promise.all([
      client.invoke({ ...request, requestId: "failed-1" }),
      client.invoke({ ...request, requestId: "failed-2" }),
    ]);
    assert.equal(first.isError, true);
    assert.equal(second.isError, true);
    assert.equal(recorded.events.filter((entry) => entry.event === "mcp_connection_started").length, 1);
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cancelling during retry backoff stops before another MCP connection", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-cancel-backoff-"));
  const serverPath = join(dir, "dies.mjs");
  writeFileSync(serverPath, "process.exit(1);\n");
  const configPath = join(dir, "extensions_config.json");
  writeFileSync(configPath, JSON.stringify({ mcpServers: {
    echo: { args: [serverPath], command: process.execPath, enabled: true, type: "stdio" },
  } }));
  const recorded = recordingLogger();
  const controller = new AbortController();
  const recordInfo = recorded.logger.info;
  recorded.logger.info = (event, fields = {}) => {
    recordInfo(event, fields);
    if (event === "mcp_invocation_retry_scheduled") controller.abort();
  };
  const client = new McpNodeClient(() => loadExtensionsConfig(configPath), undefined, recorded.logger);
  try {
    const request = invokeRequest({ text: "x" });
    request.execution.retryPolicy = {
      initialDelayMs: 1_000, jitterRatio: 0, maxAttempts: 2, maxDelayMs: 1_000,
      multiplier: 1, respectRetryAfter: false, retryOn: ["transport-error"],
    };
    await assert.rejects(() => client.invoke(request, controller.signal),
      (error: Error) => error instanceof DOMException && error.name === "AbortError");
    assert.equal(recorded.events.filter((entry) => entry.event === "mcp_connection_started").length, 1);
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("error responses obey the MCP response size cap", async () => {
  const { client } = fixtureClient();
  try {
    const request = invokeRequest({ text: "large-error" });
    request.execution.maxResponseBytes = 100;
    const response = await client.invoke(request);
    assert.equal(response.isError, true);
    assert.equal(response.attempts.at(-1)?.errorCode, "RESPONSE_TOO_LARGE");
  } finally {
    await client.close();
  }
});

test("a tool-reported error surfaces as a failed invocation with attempts", async () => {
  const { client } = fixtureClient();
  try {
    const response = await client.invoke(invokeRequest({ text: "explode" }));
    assert.equal(response.isError, true);
    assert.match(String(response.content[0] && "text" in response.content[0] ? response.content[0].text : ""), /synthetic failure/);
    assert.equal(response.attempts.at(-1)?.status, "semantic-error");
  } finally {
    await client.close();
  }
});

test("a structured failure keeps its content blocks and typed envelope", async () => {
  const { client } = fixtureClient();
  try {
    const response = await client.invoke(invokeRequest({ text: "structured-error" }));
    assert.equal(response.isError, true);
    // The server's own blocks survive: the text is still there and the
    // resource_link is not collapsed away, unlike the old text-only path.
    assert.deepEqual(response.content.map((block) => block.type), ["text", "resource"]);
    assert.deepEqual(response.structuredContent, {
      ok: false, version: 1, kind: "transport", failureKind: "timeout",
      endpoint: "https://api.example.org", failureScope: "unknown", budgetS: 25,
      exception: "ConnectTimeout", phase: "request", records: [], untrusted: true,
      message: "ConnectTimeout from api.example.org",
    });
    const attempt = response.attempts.at(-1)!;
    assert.equal(attempt.status, "timeout", "the typed failureKind decides, not the sentence");
    assert.deepEqual(attempt.failure, response.structuredContent);
    // A transport fault is not an HTTP statement, so it must not invent an
    // `upstream` block (source health reads that statusCode as the provider's).
    assert.equal(attempt.upstream, undefined);
  } finally {
    await client.close();
  }
});

test("a failure that only carries typed fields is not re-read as prose", async () => {
  // The class name says nothing about timeouts and there is no budgetS: only
  // the envelope can classify this, so a substring scan would be wrong.
  const { client } = fixtureClient();
  try {
    const response = await client.invoke(invokeRequest({ text: "hostile-marker" }));
    assert.equal(response.attempts.at(-1)?.status, "transport-error");
    assert.equal(response.attempts.at(-1)?.failure?.kind, "transport");
    assert.equal(response.attempts.at(-1)?.failure?.exception, "RemoteProtocolError");
  } finally {
    await client.close();
  }
});

test("the already-merged transport marker becomes typed facts", async () => {
  const { client } = fixtureClient();
  try {
    const response = await client.invoke(invokeRequest({ text: "transport-marker" }));
    assert.equal(response.isError, true);
    const attempt = response.attempts.at(-1)!;
    assert.equal(attempt.status, "transport-error");
    assert.equal(attempt.failure?.kind, "transport");
    assert.equal(attempt.failure?.exception, "ConnectError");
    assert.equal(attempt.failure?.method, "GET", "the marker's method survives the reader");
    assert.equal(attempt.upstream, undefined);
  } finally {
    await client.close();
  }
});

test("typed failures control classification, retries and attribution before conflicting prose or markers", async () => {
  const { client } = fixtureClient();
  try {
    const response = await client.invoke(invokeRequest({ text: "typed-precedence" }));
    assert.equal(response.attempts.length, 2, "a typed transport fault follows the transport retry policy");
    for (const attempt of response.attempts) {
      assert.equal(attempt.status, "transport-error");
      assert.equal(attempt.errorCode, "TRANSPORT_ERROR");
      assert.equal(attempt.upstream, undefined);
      assert.equal(attempt.retryAfterMs, undefined, "legacy text cannot supply structured retry facts");
      assert.equal(attempt.failure?.failureKind, "unreachable");
    }
    const http = await client.invoke(invokeRequest({ text: "typed-http-code" }));
    assert.equal(http.attempts.length, 1);
    assert.equal(http.attempts[0]?.status, "semantic-error");
    assert.equal(http.attempts[0]?.errorCode, "UNAUTHORIZED");
    assert.deepEqual(http.attempts[0]?.upstream, { statusCode: 401, endpoint: "https://api.example.org", failureScope: "unknown" });
    const http404 = await client.invoke(invokeRequest({ text: "typed-http-404" }));
    assert.equal(http404.attempts.length, 1, "an endpoint-scoped HTTP 4xx must not follow the transport retry policy");
    assert.equal(http404.attempts[0]?.status, "semantic-error");
    assert.equal(http404.attempts[0]?.failure?.failureKind, "unreachable");
    assert.deepEqual(http404.attempts[0]?.upstream, { statusCode: 404, endpoint: "https://api.example.org", failureScope: "endpoint" });
  } finally { await client.close(); }
});

test("a transport envelope the server itself reported does not close the stdio session", async () => {
  const recorded = recordingLogger();
  const { client } = fixtureClient(recorded.logger);
  try {
    const response = await client.invoke(invokeRequest({ text: "typed-precedence" }));
    assert.equal(response.attempts.at(-1)?.status, "transport-error");
    assert.equal(response.attempts.at(-1)?.failure?.failureKind, "unreachable");
    // The stdio server answered with its own transport envelope (its upstream
    // is unreachable); the session is healthy and must stay open, or every
    // poll of a waiting source would respawn the bridge.
    assert.equal(recorded.events.some((entry) => entry.event === "mcp_connection_closed"
      && entry.fields.reason === "transport_error"), false);
    const again = await client.invoke(invokeRequest({ text: "hello" }));
    assert.equal(again.isError, false);
    assert.equal(recorded.events.filter((entry) => entry.event === "mcp_connection_started").length, 1,
      "the session is reused, not reconnected");
  } finally { await client.close(); }
});

test("a failure with no typed payload stays text-only", async () => {
  const { client } = fixtureClient();
  try {
    const response = await client.invoke(invokeRequest({ text: "explode" }));
    assert.equal(response.isError, true);
    assert.equal(response.structuredContent, undefined);
    assert.equal(response.attempts.at(-1)?.failure, undefined);
  } finally {
    await client.close();
  }
});

test("failure blocks and envelopes are sanitized without mutating the server payload", () => {
  const secret = randomUUID();
  const endpoint = `https://user:${secret}@api.example.org/private/path?token=${secret}`;
  const structured = {
    ok: false, kind: "http", statusCode: 503, endpoint, records: [], untrusted: true,
    details: { apiKey: secret, message: `Authorization: Bearer ${secret}` },
  };
  const blocks = [
    { type: "text" as const, text: `unavailable SOURCE_HTTP_ERROR:${JSON.stringify({ statusCode: 503, endpoint, failureScope: "unknown" })}` },
    { type: "json" as const, value: { endpoint, token: secret } },
    { type: "resource" as const, uri: "file:///tmp/detail.json" },
  ];
  const original = structuredClone({ blocks, structured });
  const failure = new ToolReportedError(blocks, structured);
  const retained = JSON.stringify({ blocks: failure.blocks, structured: failure.structured, envelope: failure.envelope });
  assert.ok(!retained.includes(secret));
  assert.doesNotMatch(retained, /private\/path/);
  assert.equal(failure.envelope?.endpoint, "https://api.example.org");
  assert.deepEqual(failure.blocks.map(block => block.type), ["text", "json", "resource"]);
  assert.deepEqual({ blocks, structured }, original);
  assert.equal(readFailureEnvelope(structured)?.endpoint, "https://api.example.org");
  assert.equal(readFailureEnvelope({ ...structured, endpoint: "file:///private" })?.endpoint, undefined);
  // #2114: an HTTP method is copied in a bounded, normalized form and never as
  // whatever an untrusted producer chose to put in that key.
  assert.equal(readFailureEnvelope({ ...structured, method: "post" })?.method, "POST");
  assert.equal(readFailureEnvelope({ ...structured, method: "POST /private" })?.method, undefined);
});

test("unknown server rejects with a 404-tagged error", async () => {
  const { client } = fixtureClient();
  try {
    await assert.rejects(
      () => client.invoke({ ...invokeRequest({ text: "x" }), serverId: "missing" }),
      (error: Error & { statusCode?: number }) => error.statusCode === 404,
    );
  } finally {
    await client.close();
  }
});

/**  fixture: three real stdio echo servers under one config. */
function multiServerFixture(logger?: OperationalLogger): { client: McpNodeClient; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "mcp-node-multi-"));
  const mcpServers: Record<string, unknown> = {};
  for (const id of ["alpha", "beta", "gamma"]) {
    const serverPath = join(dir, `${id}-server.mjs`);
    writeFileSync(serverPath, ECHO_SERVER_SOURCE);
    mcpServers[id] = {
      args: [serverPath], command: process.execPath, description: `Echo ${id}`,
      enabled: true, env: {}, type: "stdio",
    };
  }
  const configPath = join(dir, "extensions_config.json");
  writeFileSync(configPath, JSON.stringify({ mcpServers }));
  const client = new McpNodeClient(() => loadExtensionsConfig(configPath), undefined, logger);
  return { client, dir };
}

test("catalog connects stdio servers concurrently, not as a serial sum", async () => {
  const recorded = recordingLogger();
  const { client, dir } = multiServerFixture(recorded.logger);
  try {
    const catalog = await client.catalog();
    assert.equal(catalog.servers.length, 3);
    for (const server of catalog.servers) {
      assert.equal(server.error, undefined, `${server.id} should be healthy`);
      assert.equal(server.id, server.id.toLowerCase());
    }
    const loaded = recorded.events.find((entry) => entry.event === "mcp_catalog_loaded");
    assert(loaded);
    const connectSum = recorded.events
      .filter((entry) => entry.event === "mcp_connection_succeeded")
      .reduce((sum, entry) => sum + Number(entry.fields.durationMs ?? 0), 0);
    const total = Number(loaded.fields.durationMs);
    assert.ok(connectSum > 0, "connections should take measurable time");
    assert.ok(
      total < connectSum,
      `parallel catalog took ${total}ms; a serial loop would cost ~${connectSum}ms`,
    );
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("extensions config parses env placeholders, aliases, and routing overrides", () => {
  const dir = mkdtempSync(join(tmpdir(), "ext-config-"));
  const path = join(dir, "extensions_config.json");
  process.env.MCP_TEST_TOKEN = "sekrit";
  writeFileSync(path, JSON.stringify({
    mcpServers: {
      remote: {
        transport: "streamable_http",
        url: "http://example.test/mcp",
        headers: { authorization: "$MCP_TEST_TOKEN" },
        routing: { mode: "prefer", priority: 999, keywords: ["k"] },
        tools: { special: { routing: { mode: "prefer", priority: 5, keywords: ["s"] } } },
      },
      disabled: { command: "python", enabled: false },
    },
  }));
  const config = loadExtensionsConfig(path);
  const remote = config.servers.remote!;
  assert.equal(remote.transport, "http");
  assert.equal(remote.headers.authorization, "sekrit");
  assert.equal(remote.routing.priority, 100); // clamped
  assert.equal(effectiveRouting(remote, "special")!.priority, 5);
  assert.equal(effectiveRouting(remote, "other")!.priority, 100);
  assert.equal(config.servers.disabled!.enabled, false);
  delete process.env.MCP_TEST_TOKEN;
});

test("a dead server is classified as a transport error and retried per policy", async () => {
  // Replaces the deleted gateway-client transport tests: the failure modes that
  // used to be HTTP concerns now surface through the in-process client, so the
  // retry/classification contract is pinned on the real code path.
  const dir = mkdtempSync(join(tmpdir(), "mcp-node-dead-"));
  const serverPath = join(dir, "dies.mjs");
  writeFileSync(serverPath, 'console.error("Authorization: Bearer stderr-secret password=hidden"); process.exit(1);\n');
  const configPath = join(dir, "extensions_config.json");
  writeFileSync(configPath, JSON.stringify({
    mcpServers: {
      echo: { args: [serverPath], command: process.execPath, enabled: true, type: "stdio" },
    },
  }));
  const recorded = recordingLogger();
  const client = new McpNodeClient(() => loadExtensionsConfig(configPath), undefined, recorded.logger);
  try {
    const response = await client.invoke(invokeRequest({ text: "abc" }));
    assert.equal(response.isError, true);
    // maxAttempts is 2 and retryOn includes transport-error, so both are tried.
    assert.equal(response.attempts.length, 2);
    for (const attempt of response.attempts) {
      assert.equal(attempt.status, "transport-error");
      assert.equal(attempt.errorCode, "TRANSPORT_ERROR");
    }
    // The failure text reaches the caller instead of being swallowed.
    assert.ok(response.content.some((block) => block.type === "text" && block.text.length > 0));
    assert.ok(recorded.events.some((entry) => entry.event === "mcp_connection_failed"));
    assert.ok(recorded.events.some((entry) => entry.event === "mcp_invocation_attempt_failed"
      && entry.fields.status === "transport-error"));
    assert.ok(recorded.events.some((entry) => entry.event === "mcp_invocation_retry_scheduled"));
    const serialized = JSON.stringify(recorded.events);
    assert.match(serialized, /stderrTail/);
    assert.match(serialized, /\[REDACTED\]/);
    assert.doesNotMatch(serialized, /stderr-secret|password=hidden/);
  } finally {
    await client.close();
  }
});

test("stdio proxy overlay follows the resolved policy", () => {
  // Adapted from the gateway's proxy-injection coverage: the same contract now
  // applies to the environment Node projects onto an MCP subprocess.
  const previous = { ...process.env };
  try {
    process.env.HTTPS_PROXY = "http://ambient.test:8080";
    process.env.NO_PROXY = "localhost";
    // "direct" must not leak the ambient proxy into the child.
    assert.deepEqual(proxyEnvOverlay({ mode: "direct" }), {});
    // "environment" copies what the process already has.
    assert.equal(proxyEnvOverlay({ mode: "environment" }).HTTPS_PROXY, "http://ambient.test:8080");
    // "url" pins every proxy variable while preserving NO_PROXY.
    const pinned = proxyEnvOverlay({ mode: "url", url: "http://pinned.test:3128" });
    assert.equal(pinned.HTTPS_PROXY, "http://pinned.test:3128");
    assert.equal(pinned.http_proxy, "http://pinned.test:3128");
    assert.equal(pinned.NO_PROXY, "localhost");
    assert.throws(() => proxyEnvOverlay({ mode: "url" } as ResolvedProxy), /requires a proxy URL/);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
  }
});

test("direct endpoints' hosts are added to NO_PROXY, after what it already names", () => {
  const endpoints = ["http://192.0.2.7:8620/mcp", "", "stevin.example.test", "http://[::1]:8620/mcp", "http://", "http://192.0.2.7/other"];
  // An IPv6 host is named without the brackets its URL has; an empty or unreadable entry names nothing.
  assert.deepEqual(directHostsOverlay({}, endpoints), {
    NO_PROXY: "192.0.2.7,stevin.example.test,::1", no_proxy: "192.0.2.7,stevin.example.test,::1",
  });
  // What the environment names stays first, under either spelling, and a host it
  // already names is not repeated; both spellings get the one list.
  const both = "corp.example.test,192.0.2.7,STEVIN.example.test,::1";
  assert.deepEqual(directHostsOverlay({ NO_PROXY: "corp.example.test, 192.0.2.7", no_proxy: "STEVIN.example.test" }, endpoints),
    { NO_PROXY: both, no_proxy: both });
  // An entry named under one spelling only is kept under the other too: Python
  // reads the lowercase one first.
  const upperOnly = "corp.example.test,192.0.2.7,stevin.example.test,::1";
  assert.deepEqual(directHostsOverlay({ NO_PROXY: "corp.example.test" }, endpoints), { NO_PROXY: upperOnly, no_proxy: upperOnly });
  assert.deepEqual(directHostsOverlay({ no_proxy: "corp.example.test" }, endpoints), { NO_PROXY: upperOnly, no_proxy: upperOnly });
  // A server that declares none leaves the environment as the policy made it.
  assert.deepEqual(directHostsOverlay({ NO_PROXY: "corp.example.test" }, []), {});
  assert.deepEqual(directHostsOverlay({}, ["", "http://"]), {});
});

test("a stdio server's direct endpoints reach its process as NO_PROXY under every proxy policy", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-direct-"));
  const serverPath = join(dir, "echo-server.mjs");
  writeFileSync(serverPath, ECHO_SERVER_SOURCE);
  const configPath = join(dir, "extensions_config.json");
  const server = { args: [serverPath], command: process.execPath, enabled: true, type: "stdio" };
  writeFileSync(configPath, JSON.stringify({ mcpServers: {
    // The configured address comes from a variable, as the committed entry's does; the second is the default.
    local: { ...server, direct_endpoints: ["$MCP_TEST_DIRECT_URL", "http://127.0.0.1:8620/mcp"] },
    remote: server,
  } }));
  const names = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy", "MCP_TEST_DIRECT_URL"];
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  const seenBy = async (serverId: string, policy: ResolvedProxy, variable: string): Promise<unknown> => {
    const client = new McpNodeClient(() => loadExtensionsConfig(configPath));
    try {
      await client.reload({ local: policy, remote: policy });
      const response = await client.invoke({ ...invokeRequest({ text: `env:${variable}` }), serverId });
      assert.equal(response.isError, false);
      return (response.structuredContent as { value: unknown }).value;
    } finally { await client.close(); }
  };
  try {
    for (const name of names) delete process.env[name];
    process.env.HTTPS_PROXY = "http://ambient.test:8080";
    process.env.NO_PROXY = "corp.example.test";
    process.env.MCP_TEST_DIRECT_URL = "http://192.0.2.7:8620/mcp";
    // "direct" gives the process no proxy variable; it still names the hosts, so
    // that nothing but the environment decides the route.
    assert.equal(await seenBy("local", { mode: "direct" }, "NO_PROXY"), "192.0.2.7,127.0.0.1");
    assert.equal(await seenBy("local", { mode: "direct" }, "no_proxy"), "192.0.2.7,127.0.0.1");
    assert.equal(await seenBy("local", { mode: "direct" }, "HTTPS_PROXY"), null);
    assert.equal(await seenBy("local", { mode: "environment" }, "NO_PROXY"), "corp.example.test,192.0.2.7,127.0.0.1");
    // The parent names its own exemption in capitals only; the process has it under both spellings.
    assert.equal(await seenBy("local", { mode: "environment" }, "no_proxy"), "corp.example.test,192.0.2.7,127.0.0.1");
    assert.equal(await seenBy("local", { mode: "environment" }, "HTTPS_PROXY"), "http://ambient.test:8080");
    const pinned: ResolvedProxy = { mode: "url", url: "http://pinned.test:3128" };
    assert.equal(await seenBy("local", pinned, "NO_PROXY"), "corp.example.test,192.0.2.7,127.0.0.1");
    assert.equal(await seenBy("local", pinned, "no_proxy"), "corp.example.test,192.0.2.7,127.0.0.1");
    assert.equal(await seenBy("local", pinned, "ALL_PROXY"), "http://pinned.test:3128");
    // Without the variable, only the default is named.
    delete process.env.MCP_TEST_DIRECT_URL;
    assert.equal(await seenBy("local", pinned, "NO_PROXY"), "corp.example.test,127.0.0.1");
    // A server that declares no direct endpoint gets what its policy gives it and no more.
    assert.equal(await seenBy("remote", { mode: "direct" }, "NO_PROXY"), null);
    assert.equal(await seenBy("remote", pinned, "NO_PROXY"), "corp.example.test");
  } finally {
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the committed Stevin server names its configured address and its default as direct endpoints", () => {
  const configPath = resolve(process.cwd(), "..", "..", "extensions_config.json");
  const previous = process.env.SCIENCE_AGENT_STEVIN_URL;
  try {
    process.env.SCIENCE_AGENT_STEVIN_URL = "http://192.0.2.7:8620/mcp";
    assert.deepEqual(loadExtensionsConfig(configPath).servers.stevin?.directEndpoints,
      ["http://192.0.2.7:8620/mcp", "http://127.0.0.1:8620/mcp"]);
    delete process.env.SCIENCE_AGENT_STEVIN_URL;
    assert.deepEqual(loadExtensionsConfig(configPath).servers.stevin?.directEndpoints, ["http://127.0.0.1:8620/mcp"]);
    // No other committed server is exempt from its proxy policy.
    const others = Object.entries(loadExtensionsConfig(configPath).servers).filter(([id]) => id !== "stevin");
    assert.deepEqual(others.filter(([, entry]) => entry.directEndpoints?.length).map(([id]) => id), []);
  } finally {
    if (previous === undefined) delete process.env.SCIENCE_AGENT_STEVIN_URL;
    else process.env.SCIENCE_AGENT_STEVIN_URL = previous;
  }
});

test("bundled python MCP servers resolve a configured interpreter", () => {
  assert.equal(resolveMcpPython({ SCIENCE_AGENT_GATEWAY_PYTHON_PATH: "/opt/py/bin/python" }), "/opt/py/bin/python");
});

/** Create `<dataDir>/envs/<name>/{bin,Scripts}/python` and return its path. */
function provisionVenv(dataDir: string, name: string): string {
  const executable = process.platform === "win32" ? "python.exe" : "python";
  const binDir = join(dataDir, "envs", name, process.platform === "win32" ? "Scripts" : "bin");
  mkdirSync(binDir, { recursive: true });
  const python = join(binDir, executable);
  writeFileSync(python, "", { mode: 0o755 });
  return python;
}

/** Run `body` with an empty temporary directory as the process cwd. */
function inTemporaryCwd<T>(body: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "mcp-cwd-"));
  const previous = process.cwd();
  try {
    process.chdir(dir);
    return body(dir);
  } finally {
    process.chdir(previous);
    rmSync(dir, { recursive: true, force: true });
  }
}

test("gateway venv provisioned under the API data dir is resolved without environment hints", () => {
  // Issue #952: the reporter started the API from the repository root with
  // only SCIENCE_AGENT_* overrides, so the provisioned `<data dir>/envs/gateway`
  // venv existed while the resolver looked at `data/` and `services/gateway`
  // only, fell back to a bare `python`, and every bundled connector died with
  // `spawn python ENOENT`.
  const dataDir = mkdtempSync(join(tmpdir(), "mcp-data-dir-"));
  try {
    const gateway = provisionVenv(dataDir, "gateway");
    // From a cwd with no provisioned tree, so only the passed data dir can win.
    inTemporaryCwd(() => {
      assert.equal(resolveMcpPython({ PATH: "" }, dataDir), gateway);
      assert.equal(resolveMcpPython({ PATH: "", SCIENCE_AGENT_DATA_DIR: dataDir }), gateway);
      assert.equal(resolveMcpPython({ PATH: "", SCIENCE_AGENT_ENVS_ROOT: join(dataDir, "envs") }), gateway);
      // An operator value stays authoritative over any provisioned venv.
      const configured = join(dataDir, "custom-python");
      assert.equal(resolveMcpPython({ PATH: "", SCIENCE_AGENT_GATEWAY_PYTHON_PATH: configured }, dataDir), configured);
    });
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
  // scripts/start-stack.mjs and packaged installs provision `envs/sd-services`.
  const sharedDir = mkdtempSync(join(tmpdir(), "mcp-sd-services-"));
  try {
    const shared = provisionVenv(sharedDir, "sd-services");
    inTemporaryCwd(() => assert.equal(resolveMcpPython({ PATH: "" }, sharedDir), shared));
  } finally { rmSync(sharedDir, { recursive: true, force: true }); }
});

test("an explicit envs root outranks the incidental cwd data dir", () => {
  inTemporaryCwd((root) => {
    provisionVenv(join(root, ".sciencediscovery-data"), "gateway");
    const configured = mkdtempSync(join(tmpdir(), "mcp-envs-root-"));
    try {
      const gateway = provisionVenv(configured, "gateway");
      assert.equal(resolveMcpPython({ PATH: "", SCIENCE_AGENT_ENVS_ROOT: join(configured, "envs") }), gateway);
    } finally { rmSync(configured, { recursive: true, force: true }); }
  });
});

test("the default data dir and legacy layouts are still probed from the process cwd", () => {
  inTemporaryCwd((root) => {
    const current = provisionVenv(join(root, ".sciencediscovery-data"), "gateway");
    assert.equal(resolveMcpPython({ PATH: "" }), current);
  });
  // Pre-rename checkouts kept the gateway venv at `data/envs/gateway`.
  inTemporaryCwd((root) => {
    const legacy = provisionVenv(join(root, "data"), "gateway");
    assert.equal(resolveMcpPython({ PATH: "" }), legacy);
  });
});

test("a python on PATH is resolved to its absolute path, and a missing one fails fast", () => {
  const pathDir = mkdtempSync(join(tmpdir(), "mcp-path-"));
  const emptyDataDir = mkdtempSync(join(tmpdir(), "mcp-no-venv-"));
  try {
    const executable = process.platform === "win32" ? "python.exe" : "python";
    const onPath = join(pathDir, executable);
    writeFileSync(onPath, "", { mode: 0o755 });
    inTemporaryCwd(() => {
      assert.equal(resolveMcpPython({ PATH: pathDir }, emptyDataDir), onPath);
      // Nothing configured, nothing provisioned, no `python` on PATH: fail with
      // the operator's remedy instead of spawning a bare `python` that ENOENTs.
      assert.throws(
        () => resolveMcpPython({ PATH: "" }, emptyDataDir),
        /SCIENCE_AGENT_GATEWAY_PYTHON_PATH[\s\S]*start-stack\.sh/,
      );
    });
  } finally {
    rmSync(pathDir, { recursive: true, force: true });
    rmSync(emptyDataDir, { recursive: true, force: true });
  }
});

test("a bundled python server logs the interpreter it resolved, or why it could not", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-python-log-"));
  const configPath = join(dir, "extensions_config.json");
  writeFileSync(configPath, JSON.stringify({ mcpServers: {
    biomed: {
      args: ["-m", "sciencediscovery_gateway.public_biomed_mcp"],
      command: "python",
      enabled: true,
      type: "stdio",
    },
  } }));
  const request = invokeRequest({ text: "x" });
  request.serverId = "biomed";
  request.toolName = "pubmed_search";
  request.execution.retryPolicy.maxAttempts = 1;
  try {
    const missing = join(dir, "absent-python");
    const resolved = recordingLogger();
    const resolvedClient = new McpNodeClient(() => loadExtensionsConfig(configPath), undefined, resolved.logger,
      { resolvePython: () => missing });
    try {
      assert.equal((await resolvedClient.invoke(request)).isError, true);
    } finally { await resolvedClient.close(); }
    const started = resolved.events.find((entry) => entry.event === "mcp_connection_started");
    assert.equal(started?.fields.python, missing);
    // The failure record names the interpreter that could not be spawned.
    assert.match(
      JSON.stringify(resolved.events.find((entry) => entry.event === "mcp_connection_failed")),
      /absent-python/,
    );

    const unresolved = recordingLogger();
    const unresolvedClient = new McpNodeClient(() => loadExtensionsConfig(configPath), undefined, unresolved.logger,
      { resolvePython: () => { throw new Error("No Python interpreter for the bundled MCP servers"); } });
    try {
      assert.equal((await unresolvedClient.invoke(request)).isError, true);
    } finally { await unresolvedClient.close(); }
    assert.equal(unresolved.events.find((entry) => entry.event === "mcp_connection_started")?.fields.python, "unresolved");
    assert.match(
      JSON.stringify(unresolved.events.find((entry) => entry.event === "mcp_connection_failed")),
      /No Python interpreter for the bundled MCP servers/,
    );
  } finally { rmSync(dir, { recursive: true, force: true }); }
});


test("MCP notifications and attempt failures reach progress observers", async () => {
  const { client } = fixtureClient();
  const chunks: string[] = [];
  let finished = false;
  try {
    const response = await client.invoke(invokeRequest({ text: "progress" }), undefined, (chunk) => {
      assert.equal(finished, false);
      chunks.push(chunk);
    });
    finished = true;
    assert.equal(response.isError, false);
    assert.deepEqual(chunks, ["Searching PubMed\n"]);
    await client.invoke(invokeRequest({ text: "explode" }), undefined, (chunk) => chunks.push(chunk));
    assert.match(chunks.at(-1)!, /Error: synthetic failure/);
  } finally { await client.close(); }
});

test("MCP numeric progress reports only producer counts with optional totals", async () => {
  const { client } = fixtureClient();
  const chunks: string[] = [];
  const controller = new AbortController();
  try {
    await client.invoke(invokeRequest({ text: "progress-count" }), controller.signal, chunk => chunks.push(chunk));
    await client.invoke(invokeRequest({ text: "progress-total" }), controller.signal, chunk => chunks.push(chunk));
    assert.deepEqual(chunks, ["Progress: 2\n", "Progress: 2/5\n"]);
  } finally { await client.close(); }
});


test("stdio HTTP failures retain typed status and Retry-After with sanitized endpoint diagnostics", async () => {
  const recorded = recordingLogger();
  const { client } = fixtureClient(recorded.logger);
  try {
    for (const [text, code, status] of [["http429", 429, "rate-limited"], ["http406", 406, "semantic-error"]] as const) {
      const request = invokeRequest({ text }); request.execution.retryPolicy.maxAttempts = 1;
      const response = await client.invoke(request);
      assert.equal(response.isError, true);
      assert.equal(response.attempts.length, 1);
      assert.equal(response.attempts[0]!.status, status);
      assert.equal(response.attempts[0]!.retryAfterMs, 7000);
      assert.deepEqual(response.attempts[0]!.upstream, { endpoint: "https://export.arxiv.org", statusCode: code, failureScope: "endpoint" });
      assert.doesNotMatch(JSON.stringify(response), /password|token=secret|api\/query/);
    }
    const diagnostics = recorded.events.filter(event => event.event === "mcp_invocation_attempt_failed");
    assert.deepEqual(diagnostics.map(event => event.fields.statusCode), [429, 406]);
    assert.ok(diagnostics.every(event => event.fields.retryDecision === "return-to-broker" && event.fields.sessionId === "s"));
    assert.doesNotMatch(JSON.stringify(recorded.events), /password|token=secret/);
  } finally { await client.close(); }
});

test("text failure classification ignores 429 inside URL ports while matching HTTP and colon status forms", async () => {
  const { client } = fixtureClient();
  try {
    for (const [message, expected] of [
      ["Error: fetch failed for http://127.0.0.1:42913/", "semantic-error"],
      ["Error: fetch failed for http://127.0.0.1:429/", "semantic-error"],
      ["Error: HTTP 429 too many requests", "rate-limited"],
      ['{"status":429}', "rate-limited"],
      ["status:429", "rate-limited"],
    ] as const) {
      const request = invokeRequest({ text: `classify:${message}` });
      request.execution.retryPolicy.maxAttempts = 1;
      const response = await client.invoke(request);
      assert.equal(response.isError, true, message);
      assert.equal(response.attempts[0]!.status, expected, message);
    }
  } finally { await client.close(); }
});

test("HTTP metadata rejects malformed envelopes and never infers endpoint refusal from prose", () => {
  assert.equal(sourceHttpFailure("HTTP 406 from export.arxiv.org"), undefined);
  for (const value of [null, { statusCode: 406, endpoint: "bad", failureScope: "endpoint" },
    { statusCode: 406, endpoint: "file:///private", failureScope: "endpoint" },
    { statusCode: "406", endpoint: "https://export.arxiv.org", failureScope: "endpoint" }]) {
    assert.equal(sourceHttpFailure(`SOURCE_HTTP_ERROR:${JSON.stringify(value)}`), undefined);
  }
});

test("endpoint and credential scope is stable across clients and changes when effective credentials change", async () => {
  const { client, dir } = fixtureClient(undefined, { API_KEY: "credential-a" });
  try {
    const config = join(dir, "extensions_config.json");
    const sibling = new McpNodeClient(() => loadExtensionsConfig(config));
    const original = client.sourceScope("echo");
    assert.equal(original, sibling.sourceScope("echo"));
    assert.match(original, /^[0-9a-f]{64}$/);
    const value = JSON.parse(readFileSync(config, "utf8"));
    value.mcpServers.echo.env.API_KEY = "credential-b";
    writeFileSync(config, JSON.stringify(value));
    assert.notEqual(client.sourceScope("echo"), original);
    assert.doesNotMatch(original, /credential-a/);
    await sibling.close();
  } finally { await client.close(); }
});

/** Local streamable-HTTP MCP server whose `tools/call` can be made to fail. */
type FaultMode = "ok" | "close" | "delay" | "rpc-error";

async function faultClient(options: {
  oauth?: unknown;
  toolCallTimeoutSeconds?: number;
  url?: (origin: string) => string;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "mcp-node-fault-"));
  const state = { calls: 0, releases: [] as Array<() => void> };
  let mode: FaultMode = "ok";
  const server = createServer(async (request, response) => {
    if (request.method === "DELETE") { response.writeHead(200); response.end(); return; }
    if (request.method !== "POST") { response.writeHead(405); response.end(); return; }
    let raw = "";
    for await (const part of request) raw += String(part);
    const rpc = raw ? JSON.parse(raw) as { id?: unknown; method?: string } : {};
    if (rpc.id === undefined) { response.writeHead(202); response.end(); return; }
    if (rpc.method === "initialize") {
      response.writeHead(200, { "content-type": "application/json", "mcp-session-id": "fault-session" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: {
        capabilities: { tools: {} }, protocolVersion: "2025-06-18", serverInfo: { name: "Fault", version: "1" } } }));
      return;
    }
    if (rpc.method === "tools/list") {
      response.writeHead(200, { "content-type": "application/json", "mcp-session-id": "fault-session" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: {
        tools: [{ inputSchema: { type: "object" }, name: "fault_tool" }] } }));
      return;
    }
    if (rpc.method !== "tools/call") { response.writeHead(400); response.end(); return; }
    state.calls += 1;
    if (mode === "close") { request.socket.destroy(); return; }
    if (mode === "delay") {
      // Hold the answer past the client's deadline, then answer anyway.
      await new Promise<void>((release) => { state.releases.push(release); });
      if (!response.destroyed) { response.writeHead(200, { "content-type": "application/json" }); response.end("{}"); }
      return;
    }
    if (mode === "rpc-error") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, error: { code: -32602, message: "invalid params" } }));
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: "done" }] } }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const configPath = join(dir, "extensions_config.json");
  writeFileSync(configPath, JSON.stringify({ mcpServers: {
    fault: {
      enabled: true,
      type: "http",
      url: options.url ? options.url(origin) : `${origin}/mcp`,
      ...(options.toolCallTimeoutSeconds !== undefined ? { tool_call_timeout: options.toolCallTimeoutSeconds } : {}),
    },
  } }));
  const client = new McpNodeClient(() => loadExtensionsConfig(configPath),
    options.oauth as never, undefined);
  const stop = async () => {
    await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
  };
  return {
    client,
    origin,
    state,
    setMode: (next: FaultMode) => { mode = next; },
    release: () => { for (const release of state.releases.splice(0)) release(); },
    stop,
    cleanup: async () => {
      await client.close();
      await stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function faultRequest(): McpInvokeRequest {
  const request = invokeRequest({});
  request.serverId = "fault";
  request.toolName = "fault_tool";
  request.execution.retryPolicy.maxAttempts = 1;
  return request;
}

test("#2114: a refused MCP port is a transport failure with a typed envelope", async () => {
  const fixture = await faultClient();
  try {
    await fixture.stop();
    const response = await fixture.client.invoke(faultRequest());
    assert.equal(response.isError, true);
    const attempt = response.attempts.at(-1)!;
    assert.equal(attempt.status, "transport-error", "a refused connection is not a semantic refusal");
    assert.equal(attempt.errorCode, "TRANSPORT_ERROR");
    assert.equal(attempt.upstream, undefined, "a transport fault invents no provider status");
    assert.equal(attempt.failure?.kind, "transport");
    assert.equal(attempt.failure?.failureKind, "refused");
    assert.equal(attempt.failure?.exception, "ECONNREFUSED");
    assert.equal(attempt.failure?.endpoint, fixture.origin, "the envelope carries the origin");
    assert.equal(attempt.failure?.method, "POST");
    assert.equal(attempt.failure?.failureScope, "unknown");
    assert.equal(attempt.failure?.budgetS, undefined, "only a timeout carries a budget");
    assert.doesNotMatch(JSON.stringify(attempt), /\/mcp|fault-session/,
      "the configured path never reaches the record");
  } finally {
    await fixture.cleanup();
  }
});

test("#2114: a socket dropped during tools/call is a transport failure, not semantic", async () => {
  const fixture = await faultClient();
  try {
    fixture.setMode("close");
    const response = await fixture.client.invoke(faultRequest());
    const attempt = response.attempts.at(-1)!;
    assert.equal(attempt.status, "transport-error");
    assert.equal(attempt.errorCode, "TRANSPORT_ERROR");
    assert.equal(attempt.failure?.kind, "transport");
    assert.equal(attempt.failure?.failureKind, "connection");
    assert.equal(attempt.failure?.endpoint, fixture.origin);
    assert.equal(attempt.failure?.method, "POST");
    assert.equal(attempt.failure?.budgetS, undefined);
    assert.equal(fixture.state.calls, 1, "the call did reach the server");
  } finally {
    await fixture.cleanup();
  }
});

test("#2114: a 1 s read timeout keeps its class and its budget in a typed envelope", async () => {
  const fixture = await faultClient({ toolCallTimeoutSeconds: 1 });
  try {
    fixture.setMode("delay");
    const response = await fixture.client.invoke(faultRequest());
    fixture.release();
    const attempt = response.attempts.at(-1)!;
    assert.equal(attempt.status, "timeout");
    assert.equal(attempt.errorCode, "TIMEOUT");
    assert.equal(attempt.failure?.kind, "transport");
    assert.equal(attempt.failure?.failureKind, "timeout");
    assert.equal(attempt.failure?.budgetS, 1, "the per-call timeout is the recorded budget");
    assert.equal(attempt.failure?.endpoint, fixture.origin);
    assert.equal(attempt.failure?.method, "POST");
  } finally {
    await fixture.cleanup();
  }
});

test("#2114: a genuine semantic refusal stays semantic and carries no failure", async () => {
  const fixture = await faultClient();
  try {
    fixture.setMode("rpc-error");
    const response = await fixture.client.invoke(faultRequest());
    const attempt = response.attempts.at(-1)!;
    assert.equal(attempt.status, "semantic-error");
    assert.equal(attempt.errorCode, "SEMANTIC_ERROR");
    assert.equal(attempt.failure, undefined, "a provider JSON-RPC error is not a transport fault");
  } finally {
    await fixture.cleanup();
  }
});

test("#2114: a credential-bearing configured URL leaves only its origin in the record", async () => {
  // Driven for real: the configured URL itself carries userinfo, a private path
  // and a query token, and the Request constructor quotes that URL in its error.
  const fixture = await faultClient({
    url: (origin) => `${origin.replace("http://", "http://user:secret@")}/private/path?token=supersecret`,
  });
  try {
    const response = await fixture.client.invoke(faultRequest());
    const attempt = response.attempts.at(-1)!;
    const sentence = response.content
      .map((block) => block.type === "text" ? block.text : "")
      .join("\n");
    const recorded = JSON.stringify({ attempt, sentence });
    for (const leak of ["user", "secret", "supersecret", "private", "path", "token"]) {
      assert.ok(!recorded.includes(leak), `the record must not leak '${leak}': ${recorded}`);
    }
    assert.ok(attempt.errorMessage?.includes(fixture.origin), "the diagnostic still names the configured origin");
    assert.ok(sentence.includes(fixture.origin), "the readable sentence names the origin");
  } finally {
    await fixture.cleanup();
  }
});

test("#2114: a transport failure for a credential-bearing URL keeps no credentials in its envelope", async () => {
  // The Request constructor rejects userinfo before a socket exists, so the
  // authorized fetch is the only way to reach the transport-classification path
  // with such a URL; the synthesized envelope must still come from server.url.
  const refused = () => {
    throw Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9"), { code: "ECONNREFUSED" }),
    });
  };
  const fixture = await faultClient({
    oauth: { fetchFor: () => refused, prepare: async () => undefined },
    url: (origin) => `${origin.replace("http://", "http://user:secret@")}/private/path?token=supersecret`,
  });
  try {
    const response = await fixture.client.invoke(faultRequest());
    const attempt = response.attempts.at(-1)!;
    assert.equal(attempt.status, "transport-error");
    assert.equal(attempt.failure?.endpoint, fixture.origin, "scheme://host[:port] only");
    assert.equal(attempt.failure?.method, "POST");
    const envelope = JSON.stringify(attempt.failure);
    for (const leak of ["user", "secret", "supersecret", "private", "path", "token"]) {
      assert.ok(!envelope.includes(leak), `the envelope must not leak '${leak}': ${envelope}`);
    }
  } finally {
    await fixture.cleanup();
  }
});

test("#2114: an unresolvable MCP host is a dns transport failure", async () => {
  // DNS is not hermetic, so the real undici shape is injected: `fetch failed`
  // with the getaddrinfo code on the cause chain.
  const resolveFault = () => {
    throw Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("getaddrinfo ENOTFOUND mcp-fault.invalid"), { code: "ENOTFOUND" }),
    });
  };
  const fixture = await faultClient({
    oauth: { fetchFor: () => resolveFault, prepare: async () => undefined },
    url: () => "http://mcp-fault.invalid/mcp",
  });
  try {
    const response = await fixture.client.invoke(faultRequest());
    const attempt = response.attempts.at(-1)!;
    assert.equal(attempt.status, "transport-error");
    assert.equal(attempt.errorCode, "TRANSPORT_ERROR");
    assert.equal(attempt.failure?.kind, "transport");
    assert.equal(attempt.failure?.failureKind, "dns");
    assert.equal(attempt.failure?.exception, "ENOTFOUND");
    assert.equal(attempt.failure?.endpoint, "http://mcp-fault.invalid");
    assert.equal(attempt.failure?.method, "POST");
    assert.equal(attempt.failure?.failureScope, "unknown");
    assert.equal(attempt.failure?.budgetS, undefined);
  } finally {
    await fixture.cleanup();
  }
});

test("#2114: an aborted MCP transport is a transport failure, not semantic", async () => {
  const abort = () => {
    const error = new Error("This operation was aborted");
    error.name = "AbortError";
    throw error;
  };
  const fixture = await faultClient({
    oauth: { fetchFor: () => abort, prepare: async () => undefined },
  });
  try {
    const response = await fixture.client.invoke(faultRequest());
    const attempt = response.attempts.at(-1)!;
    assert.equal(attempt.status, "transport-error");
    assert.equal(attempt.errorCode, "TRANSPORT_ERROR");
    assert.equal(attempt.failure?.failureKind, "transport");
    assert.equal(attempt.failure?.exception, "AbortError");
    assert.equal(attempt.failure?.endpoint, fixture.origin);
    assert.equal(attempt.failure?.method, "POST");
  } finally {
    await fixture.cleanup();
  }
});

test("#2334: the timeout budget is the tighter of the call ceiling and the invocation deadline", () => {
  // The configured ceiling is the number the per-call timeout enforces; the
  // invocation deadline is the total the broker handed over. Record whichever
  // one actually bounded the call, never the deadline minus bookkeeping drift.
  const ceilingEqualDeadline = mcpTimeoutBudgetMs({ executionTimeoutMs: 1_000, remainingMs: 1_000, toolCallTimeoutSeconds: 1 });
  assert.deepEqual(ceilingEqualDeadline, { budgetMs: 1_000, timeoutMs: 1_000 },
    "equal ceiling and deadline record the configured ceiling: 1 s, not 0.999");
  const deadlineDrifted = mcpTimeoutBudgetMs({ executionTimeoutMs: 1_000, remainingMs: 998, toolCallTimeoutSeconds: 1 });
  assert.deepEqual(deadlineDrifted, { budgetMs: 1_000, timeoutMs: 998 },
    "bookkeeping drift before the attempt does not lower the recorded budget");
  const ceilingTighter = mcpTimeoutBudgetMs({ executionTimeoutMs: 5_000, remainingMs: 4_500, toolCallTimeoutSeconds: 1 });
  assert.deepEqual(ceilingTighter, { budgetMs: 1_000, timeoutMs: 1_000 },
    "a two-second deadline under a one-second ceiling records the ceiling");
  const deadlineTighter = mcpTimeoutBudgetMs({ executionTimeoutMs: 1_000, remainingMs: 1_000, toolCallTimeoutSeconds: 30 });
  assert.deepEqual(deadlineTighter, { budgetMs: 1_000, timeoutMs: 1_000 },
    "a tighter deadline records the remaining deadline, never the 30 s ceiling");
  const noCeiling = mcpTimeoutBudgetMs({ executionTimeoutMs: 5_000, remainingMs: 3_250 });
  assert.deepEqual(noCeiling, { budgetMs: 3_250, timeoutMs: 3_250 },
    "without a per-call ceiling the remaining deadline is the budget");
  const retry = mcpTimeoutBudgetMs({ attemptNumber: 2, executionTimeoutMs: 1_000, remainingMs: 400, toolCallTimeoutSeconds: 1 });
  assert.deepEqual(retry, { budgetMs: 400, timeoutMs: 400 },
    "a retry narrowed by the remaining deadline reports the narrowed budget, not the ceiling");
});

test("#2334: a 1 s ceiling under a 1 s invocation deadline records budgetS 1 in a real timeout", async () => {
  const fixture = await faultClient({ toolCallTimeoutSeconds: 1 });
  try {
    fixture.setMode("delay");
    const request = faultRequest();
    request.execution.timeoutMs = 1_000;
    const response = await fixture.client.invoke(request);
    fixture.release();
    const attempt = response.attempts.at(-1)!;
    assert.equal(attempt.status, "timeout");
    assert.equal(attempt.failure?.budgetS, 1, "the equal ceiling and deadline record 1 s, not the drifted remainder");
  } finally {
    await fixture.cleanup();
  }
});

test("#2334: a tighter invocation deadline records the remaining budget, not the larger ceiling", async () => {
  const fixture = await faultClient({ toolCallTimeoutSeconds: 30 });
  try {
    fixture.setMode("delay");
    const request = faultRequest();
    request.execution.timeoutMs = 1_000;
    const response = await fixture.client.invoke(request);
    fixture.release();
    const attempt = response.attempts.at(-1)!;
    assert.equal(attempt.status, "timeout");
    const budget = attempt.failure?.budgetS;
    assert.ok(typeof budget === "number" && budget > 0 && budget <= 1,
      `the deadline bounded the call, so the budget stays within 1 s and never reports the 30 s ceiling: ${budget}`);
  } finally {
    await fixture.cleanup();
  }
});

test("#2334: without a per-call ceiling the timeout budget stays the remaining deadline", async () => {
  const fixture = await faultClient();
  try {
    fixture.setMode("delay");
    const request = faultRequest();
    request.execution.timeoutMs = 1_000;
    const response = await fixture.client.invoke(request);
    fixture.release();
    const attempt = response.attempts.at(-1)!;
    assert.equal(attempt.status, "timeout");
    const budget = attempt.failure?.budgetS;
    assert.ok(typeof budget === "number" && budget > 0 && budget <= 1,
      `an uncapped server records the remaining deadline as its budget: ${budget}`);
  } finally {
    await fixture.cleanup();
  }
});
