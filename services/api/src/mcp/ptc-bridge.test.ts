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
import { createHash } from "node:crypto";
import { access, mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  McpGovernanceBroker,
  McpSourceCatalog,
  ResourceRateLimiter,
  type McpTransportClient,
} from "@sciencediscovery/data-source";
import { MemoryGraphClient, MemoryGraphSink, type ObserveToolCallPayload } from "@sciencediscovery/memory";
import { createBuiltinMcpSourceRegistry } from "@sciencediscovery/mcp-sources";
import type { McpCatalog, McpInvokeResponse, PermissionAuthorization } from "@sciencediscovery/schema";

import { SessionStore } from "../store.js";
import { DEFAULT_PTC_LIMITS, startPtcBridge, type PtcBridgeEndpoint, type PtcCallOutcome } from "./ptc-bridge.js";

function sendRequest(
  endpoint: PtcBridgeEndpoint,
  method: "GET" | "POST",
  path: string,
  options: { body?: string; token?: string } = {},
): Promise<{ body: string; status: number }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const headers: Record<string, string | number> = {};
    if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`;
    if (options.body !== undefined) {
      headers["content-type"] = "application/json";
      headers["content-length"] = Buffer.byteLength(options.body);
    }
    const req = httpRequest(
      {
        headers,
        method,
        path,
        ...(endpoint.kind === "unix"
          ? { socketPath: endpoint.socketPath }
          : { hostname: "127.0.0.1", port: endpoint.port }),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolvePromise({ body: Buffer.concat(chunks).toString("utf8"), status: res.statusCode ?? 0 }));
      },
    );
    req.on("error", rejectPromise);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

async function createFixture(context: { after: (fn: () => Promise<void>) => void }, recordCount = 1) {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-ptc-"));
  const store = new SessionStore(dataDir);
  await store.load();
  const project = await store.createProject("PTC bridge test");
  const session = await store.createSession(project.id, "PTC session", {}, {}, { allowUnconfiguredModel: true });
  await store.updateSession(session.id, { enabledConnectorIds: ["pubmed", "pdb", "uniprot"] });
  const registry = createBuiltinMcpSourceRegistry();
  const pubmedSearch = registry.get("pubmed").manifest.tools.search!;
  const pdbSearch = registry.get("pdb").manifest.tools.search_structures!;
  const pdbLookup = registry.get("pdb").manifest.tools.lookup_structure!;
  const wiki = registry.get("llm-wiki").manifest.tools.get_pages!;
  const catalog: McpCatalog = {
    loadedAt: new Date().toISOString(),
    revision: "catalog-ptc-bridge",
    servers: [
      {
        enabled: true, id: "llm-wiki", transport: "http",
        tools: [{ description: wiki.description, inputSchema: wiki.inputSchema, name: wiki.mcpToolName!, schemaHash: "wiki" }],
      },
      {
        enabled: true,
        id: "biomed",
        transport: "stdio",
        tools: [
          { description: "pubmed search", inputSchema: pubmedSearch.inputSchema, name: pubmedSearch.mcpToolName!, schemaHash: "pm" },
          { description: "pdb search", inputSchema: pdbSearch.inputSchema, name: pdbSearch.mcpToolName!, schemaHash: "pdb-search" },
          { description: "pdb lookup", inputSchema: pdbLookup.inputSchema, name: pdbLookup.mcpToolName!, schemaHash: "pdb" },
        ],
      },
    ],
  };
  let invokeDelayMs = 0;
  const delayedCall = Promise.withResolvers<void>();
  const invokeCalls: Array<{ toolName: string; args: unknown }> = [];
  const gateway: McpTransportClient = {
    catalog: async () => catalog,
    reload: async () => catalog,
    invoke: async (req, signal) => {
      invokeCalls.push({ toolName: req.toolName, args: req.arguments });
      if (invokeDelayMs > 0) {
        delayedCall.resolve();
        await new Promise<void>((resolveDelay, rejectDelay) => {
          const timer = setTimeout(resolveDelay, invokeDelayMs);
          signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            rejectDelay(new Error("aborted"));
          }, { once: true });
        });
      }
      const content = req.serverId === "llm-wiki"
        ? { pages: [{ path: "a.md", content: "First article." }, { path: "b.md", content: "Second article." }] }
        : { ok: true, toolName: req.toolName };
      const response: McpInvokeResponse = {
        attempts: [{ attempt: 1, durationMs: 1, finishedAt: new Date().toISOString(), startedAt: new Date().toISOString(), status: "succeeded" }],
        content: [{ type: "text", text: JSON.stringify(content) }],
        durationMs: 1,
        isError: false,
        requestId: req.requestId,
        serverId: req.serverId,
        toolName: req.toolName,
      };
      return response;
    },
  };
  for (const sourceId of ["pubmed", "pdb"] as const) {
    const base = registry.get(sourceId);
    registry.upsert({
      ...base,
      normalizeResult: async ({ tool }) => ({
        attribution: sourceId,
        license: sourceId,
        records: Array.from({ length: recordCount }, (_, index) => ({
          authors: [],
          citations: [],
          contentScope: "metadata",
          crossReferences: [],
          fullTextRetrieved: false,
          identifier: `${sourceId}-${index}`,
          identifierType: "id",
          peerReviewStatus: "unknown",
          primaryCitation: {
            identifier: `${sourceId}-${index}`, identifierType: "id", label: "test", markdown: "test",
            role: sourceId === "pubmed" ? "primary-literature" : "database-record", source: sourceId,
            url: `https://example.org/${sourceId}/${index}`,
          },
          source: sourceId,
          structuredData: {},
          title: "Record",
          url: `https://example.org/${sourceId}/${index}`,
          warnings: [],
        })),
        retrievedAt: new Date().toISOString(),
        sourceId,
        toolId: tool.id,
        untrusted: true,
        warnings: [],
      }),
    });
  }
  const graphEmissions: ObserveToolCallPayload[] = [];
  const client = new MemoryGraphClient({ url: "http://graph.invalid" });
  client.observeToolCall = async (payload) => { graphEmissions.push(payload); };
  const memoryGraphSink = new MemoryGraphSink(client, () => true);
  const broker = new McpGovernanceBroker(
    dataDir,
    store,
    registry,
    new McpSourceCatalog(registry, gateway),
    gateway,
    { limiter: new ResourceRateLimiter(), memoryGraphSink },
  );
  const authorization: PermissionAuthorization = {
    action: "connector",
    createdAt: new Date().toISOString(),
    id: "auth-ptc-1",
    resource: "ptc:read-only",
    approvalMode: "ask_for_dangerous",
    outcome: "allowed",
    permissionEpochId: "epoch-1",
    projectId: project.id,
    sessionId: session.id,
    source: "user_once",
  };
  context.after(async () => {
    broker.close();
    store.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  return {
    authorization,
    broker,
    dataDir,
    client,
    graphEmissions,
    invokeCalls,
    project,
    registry,
    session,
    delayedCall: delayedCall.promise,
    setInvokeDelayMs: (ms: number) => { invokeDelayMs = ms; },
    store,
  };
}

for (const transportKind of ["unix", "tcp"] as const) {
  test(`PTC bridge (${transportKind}) executes >=12 batched read-only calls with audit links and bounded graph mirroring`, async (context) => {
    const fixture = await createFixture(context);
    const bridge = await startPtcBridge({
      authorization: fixture.authorization,
      broker: fixture.broker,
      enabledSourceIds: ["pubmed", "pdb"],
      limits: { maxCalls: 20, maxConcurrency: 4 },
      parentToolCallId: "shell-call-batch",
      projectId: fixture.project.id,
      registry: fixture.registry,
      sessionId: fixture.session.id,
      transport: transportKind === "unix"
        ? { kind: "unix", socketDir: join(fixture.dataDir, "ptc") }
        : { kind: "tcp" },
      turnId: "turn-batch",
    });
    context.after(() => bridge.close());

    const toolsRes = await sendRequest(bridge.endpoint, "GET", "/v1/tools", { token: bridge.token });
    assert.equal(toolsRes.status, 200);
    const toolsJson = JSON.parse(toolsRes.body) as {
      budgets: { maxGraphRecords: number; maxGraphRecordsPerCall: number };
      tools: Array<{ sourceId: string; toolId: string }>;
    };
    assert.equal(toolsJson.budgets.maxGraphRecordsPerCall, 20);
    assert.equal(toolsJson.budgets.maxGraphRecords, 200);
    assert.deepEqual(
      toolsJson.tools.map((item) => `${item.sourceId}:${item.toolId}`),
      ["pdb:lookup_structure", "pdb:search_structures", "pubmed:search"],
      "must exclude artifact-plan and unenabled sources",
    );

    const calls = Array.from({ length: 12 }, (_, index) => ({
      arguments: { query: `gene-${index}` },
      sourceId: "pubmed",
      toolId: "search",
    }));
    const batchRes = await sendRequest(bridge.endpoint, "POST", "/v1/batch", {
      body: JSON.stringify({ calls }),
      token: bridge.token,
    });
    assert.equal(batchRes.status, 200);
    const batchJson = JSON.parse(batchRes.body) as { ok: boolean; results: PtcCallOutcome[] };
    assert.equal(batchJson.ok, true);
    assert.equal(batchJson.results.length, 12);
    assert.ok(batchJson.results.every((item) => item.ok));
    assert.equal(fixture.graphEmissions.length, 12);
    assert.ok(fixture.graphEmissions.every(event =>
      event.sessionId === fixture.session.id && event.products[0]?.productType === "paper"));

    const stored = await fixture.store.listMcpInvocations(fixture.session.id);
    assert.equal(stored.length, 12);
    assert.deepEqual(new Set(fixture.graphEmissions.map(event => event.taskId)),
      new Set(stored.map(row => `subtask:mcp:${row.id}`)));
    assert.ok(stored.every(row => row.permissionAuthorizationId === fixture.authorization.id));
    assert.ok(stored.every((item) => item.parentToolCallId === "shell-call-batch"));
    assert.ok(stored.every((item) => item.ptcExecutionId === bridge.ptcExecutionId));
    assert.equal(new Set(stored.map((item) => item.toolCallId)).size, 12, "each nested call gets a unique synthetic toolCallId");

    await bridge.close();
    if (bridge.endpoint.kind === "unix") {
      await assert.rejects(access(bridge.endpoint.socketPath), /ENOENT/);
    }
  });
}

test("PTC bridge enforces bearer auth, allowlist, grants, input validation, and budgets", async (context) => {
  const fixture = await createFixture(context);
  const bridge = await startPtcBridge({
    authorization: fixture.authorization,
    broker: fixture.broker,
    enabledSourceIds: ["pubmed", "pdb"],
    grantedToolKeys: ["pubmed:search"],
    limits: { maxBatchSize: 2, maxCalls: 1, maxRequestBodyBytes: 512, maxTotalResponseBytes: 100_000 },
    parentToolCallId: "shell-guard",
    projectId: fixture.project.id,
    registry: fixture.registry,
    sessionId: fixture.session.id,
    transport: { kind: "tcp" },
    turnId: "turn-guard",
  });
  context.after(() => bridge.close());

  // Missing and wrong bearer tokens.
  assert.equal((await sendRequest(bridge.endpoint, "GET", "/v1/tools")).status, 401);
  assert.equal((await sendRequest(bridge.endpoint, "GET", "/v1/tools", { token: "wrong-token" })).status, 401);

  // artifact-plan, custom MCP, and ungranted built-in tools are denied.
  for (const [sourceId, toolId] of [
    ["pubmed", "prepare_paper_download"],
    ["custom-mcp", "run"],
    ["pdb", "lookup_structure"],
  ]) {
    const res = await sendRequest(bridge.endpoint, "POST", "/v1/call", {
      body: JSON.stringify({ arguments: {}, sourceId, toolId }),
      token: bridge.token,
    });
    assert.equal(res.status, 403, `${sourceId}:${toolId} must be denied`);
    assert.equal((JSON.parse(res.body) as { error: { code: string } }).error.code, "TOOL_NOT_ALLOWED");
  }

  // Invalid JSON and oversized body.
  const badJson = await sendRequest(bridge.endpoint, "POST", "/v1/call", { body: "{bad", token: bridge.token });
  assert.equal(badJson.status, 400);
  const tooLarge = await sendRequest(bridge.endpoint, "POST", "/v1/call", {
    body: JSON.stringify({ arguments: { query: "x".repeat(1024) }, sourceId: "pubmed", toolId: "search" }),
    token: bridge.token,
  });
  assert.equal(tooLarge.status, 413);

  // Oversized batch rejected before execution.
  const bigBatch = await sendRequest(bridge.endpoint, "POST", "/v1/batch", {
    body: JSON.stringify({
      calls: [
        { arguments: { query: "a" }, sourceId: "pubmed", toolId: "search" },
        { arguments: { query: "b" }, sourceId: "pubmed", toolId: "search" },
        { arguments: { query: "c" }, sourceId: "pubmed", toolId: "search" },
      ],
    }),
    token: bridge.token,
  });
  assert.equal(bigBatch.status, 400);

  // First call consumes maxCalls=1; second fails with CALL_BUDGET_EXCEEDED.
  const ok = await sendRequest(bridge.endpoint, "POST", "/v1/call", {
    body: JSON.stringify({ arguments: { query: "allowed" }, sourceId: "pubmed", toolId: "search" }),
    token: bridge.token,
  });
  assert.equal(ok.status, 200);
  const over = await sendRequest(bridge.endpoint, "POST", "/v1/call", {
    body: JSON.stringify({ arguments: { query: "blocked" }, sourceId: "pubmed", toolId: "search" }),
    token: bridge.token,
  });
  assert.equal(over.status, 429);
  assert.equal((JSON.parse(over.body) as { error: { code: string } }).error.code, "CALL_BUDGET_EXCEEDED");
});

test("PTC shares query units across calls and batches without splitting native searches", async (context) => {
  const fixture = await createFixture(context);
  const bridge = await startPtcBridge({
    authorization: fixture.authorization,
    broker: fixture.broker,
    enabledSourceIds: ["pubmed"],
    limits: { maxCalls: 6 },
    parentToolCallId: "shell-native-search",
    projectId: fixture.project.id,
    registry: fixture.registry,
    sessionId: fixture.session.id,
    transport: { kind: "tcp" },
    turnId: "turn-native-search",
  });
  context.after(() => bridge.close());
  assert.equal(DEFAULT_PTC_LIMITS.maxCalls, 100);
  const tools = await sendRequest(bridge.endpoint, "GET", "/v1/tools", { token: bridge.token });
  const { detail } = JSON.parse(tools.body).tools[0].inputSchema.properties;
  assert.equal(detail.default, undefined);
  assert.match(detail.description, /compact for multiple queries/u);
  assert.deepEqual(fixture.registry.getTool("pubmed", "search").inputSchema.properties, {
    ...JSON.parse(tools.body).tools[0].inputSchema.properties,
    detail: { type: "string", enum: ["compact", "full"], default: "full" },
  });
  const search = (args: object) => ({ arguments: args, sourceId: "pubmed", toolId: "search" });
  const post = (path: string, body: object) => sendRequest(bridge.endpoint, "POST", path, {
    body: JSON.stringify(body), token: bridge.token,
  });
  assert.equal((await post("/v1/call", search({ queries: ["a", "b", "c"] }))).status, 200);
  const batch = await post("/v1/batch", { calls: [
    search({ queries: ["d", "e"], detail: "full" }),
    search({ queries: ["f", "g"] }),
    search({ query: "h" }),
  ] });
  const { results } = JSON.parse(batch.body);
  assert.deepEqual(results.map((item: PtcCallOutcome) => item.ok), [true, false, true]);
  assert.equal(results[1].error.code, "CALL_BUDGET_EXCEEDED");
  assert.equal((await post("/v1/call", search({ query: "i" }))).status, 429);
  assert.equal(bridge.stats().callCount, 3);
  assert.equal(bridge.stats().usedCallUnits, 6);
  // Concurrent workers can reach the transport out of order.
  assert.equal(fixture.invokeCalls.length, 3);
  assert.deepEqual(new Set(fixture.invokeCalls.map(call => call.args)), new Set([
    { queries: ["a", "b", "c"], detail: "compact" },
    { queries: ["d", "e"], detail: "full" },
    { query: "h" },
  ]));
});

test("PTC bridge enforces response byte budget and aborts cleanly on parent signal", async (context) => {
  const fixture = await createFixture(context);
  const tinyBudget = await startPtcBridge({
    authorization: fixture.authorization,
    broker: fixture.broker,
    enabledSourceIds: ["pubmed"],
    limits: { maxTotalResponseBytes: 50 },
    parentToolCallId: "shell-bytes",
    projectId: fixture.project.id,
    registry: fixture.registry,
    sessionId: fixture.session.id,
    transport: { kind: "tcp" },
    turnId: "turn-bytes",
  });
  context.after(() => tinyBudget.close());

  const overBytes = await sendRequest(tinyBudget.endpoint, "POST", "/v1/call", {
    body: JSON.stringify({ arguments: { query: "tiny" }, sourceId: "pubmed", toolId: "search" }),
    token: tinyBudget.token,
  });
  assert.equal(overBytes.status, 413);
  assert.equal((JSON.parse(overBytes.body) as { error: { code: string } }).error.code, "RESPONSE_BUDGET_EXCEEDED");

  // Cancellation propagation on parent AbortSignal + Unix socket cleanup.
  fixture.setInvokeDelayMs(5_000);
  const controller = new AbortController();
  const cancellable = await startPtcBridge({
    authorization: fixture.authorization,
    broker: fixture.broker,
    enabledSourceIds: ["pubmed"],
    parentToolCallId: "shell-cancel",
    projectId: fixture.project.id,
    registry: fixture.registry,
    sessionId: fixture.session.id,
    signal: controller.signal,
    transport: { kind: "unix", socketDir: join(fixture.dataDir, "ptc-c") },
    turnId: "turn-cancel",
  });
  const pending = sendRequest(cancellable.endpoint, "POST", "/v1/call", {
    body: JSON.stringify({ arguments: { query: "slow" }, sourceId: "pubmed", toolId: "search" }),
    token: cancellable.token,
  }).catch(() => ({ body: "", status: 0 }));
  await fixture.delayedCall;
  controller.abort(new Error("parent cancelled"));
  await pending;
  await cancellable.close();
  assert.equal(cancellable.stats().closed, true);
  if (cancellable.endpoint.kind === "unix") {
    await assert.rejects(access(cancellable.endpoint.socketPath), /ENOENT/);
  }
});

test("PTC bridge rejects Unix socket paths exceeding sun_path limit", async (context) => {
  const fixture = await createFixture(context);
  await assert.rejects(
    () => startPtcBridge({
      authorization: fixture.authorization,
      broker: fixture.broker,
      enabledSourceIds: ["pubmed"],
      parentToolCallId: "shell-long",
      projectId: fixture.project.id,
      registry: fixture.registry,
      sessionId: fixture.session.id,
      transport: { kind: "unix", socketDir: join(fixture.dataDir, "a".repeat(120)) },
      turnId: "turn-long",
    }),
    /exceeds 100 bytes/,
  );
});

const paperCall = { arguments: { query: "BRCA1" }, sourceId: "pubmed", toolId: "search" };
const structureCall = { ...paperCall, sourceId: "pdb", toolId: "search_structures" };

function graphOptions(f: Awaited<ReturnType<typeof createFixture>>) {
  return {
    authorization: f.authorization,
    broker: f.broker,
    enabledSourceIds: ["pubmed", "pdb"],
    parentSubagentId: "child",
    parentToolCallId: "shell",
    projectId: f.project.id,
    registry: f.registry,
    sessionId: f.session.id,
    transport: { kind: "tcp" } as const,
    turnId: "turn",
  };
}

async function call(bridge: Awaited<ReturnType<typeof startPtcBridge>>, input: { arguments: object; sourceId: string; toolId: string } = paperCall) {
  const res = await sendRequest(bridge.endpoint, "POST", "/v1/call", {
    token: bridge.token, body: JSON.stringify(input),
  });
  assert.equal(res.status, 200, res.body);
  const outcome: PtcCallOutcome = JSON.parse(res.body);
  assert.ok(outcome.ok, res.body);
  return outcome;
}

test("PTC distinguishes invalid arguments from denied tools in single and batch calls", async context => {
  const f = await createFixture(context);
  const bridge = await startPtcBridge(graphOptions(f));
  context.after(() => bridge.close());
  const cases = [
    { args: {}, field: "query" },
    { args: { query: "BRCA1", foo: 1 }, field: "foo" },
    { args: { query: "BRCA1", limit: 1.5 }, field: "limit" },
  ];
  const calls = cases.map(({ args }) => ({ ...paperCall, arguments: args }));
  for (const [index, input] of calls.entries()) {
    const response = await sendRequest(bridge.endpoint, "POST", "/v1/call", {
      token: bridge.token, body: JSON.stringify(input),
    });
    assert.equal(response.status, 400, response.body);
    const { error } = JSON.parse(response.body);
    assert.equal(error.code, "INVALID_INPUT");
    assert.equal(error.retryable, false);
    assert.ok(error.message.startsWith(cases[index]?.field + ":"));
  }
  const batch = await sendRequest(bridge.endpoint, "POST", "/v1/batch", {
    token: bridge.token,
    body: JSON.stringify({ calls: [...calls, { ...paperCall, sourceId: "disabled" }, paperCall] }),
  });
  assert.equal(batch.status, 200);
  const results: PtcCallOutcome[] = JSON.parse(batch.body).results;
  assert.deepEqual(results.map(item => item.ok ? "ok" : item.error.code),
    ["INVALID_INPUT", "INVALID_INPUT", "INVALID_INPUT", "TOOL_NOT_ALLOWED", "ok"]);
  assert.equal(f.invokeCalls.length, 1);
  assert.equal((await f.store.listMcpInvocations(f.session.id)).length, 1);
});

test("PTC maps a per-call abort to retryable TIMEOUT and retains the cancelled broker audit", async context => {
  const f = await createFixture(context);
  f.setInvokeDelayMs(5_000);
  const bridge = await startPtcBridge({ ...graphOptions(f), limits: { perCallTimeoutMs: 100 } });
  context.after(() => bridge.close());
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = sendRequest(bridge.endpoint, "POST", "/v1/call", {
    token: bridge.token, body: JSON.stringify(paperCall),
  });
  await f.delayedCall;
  context.mock.timers.tick(100);
  const res = await pending;
  assert.equal(res.status, 504, res.body);
  const { error } = JSON.parse(res.body);
  assert.equal(error.code, "TIMEOUT");
  assert.equal(error.retryable, true);
  const audit = await f.store.listMcpInvocations(f.session.id);
  assert.equal(audit.length, 1);
  assert.equal(error.invocationId, audit[0]?.id);
  assert.equal(audit[0]?.error?.code, "CANCELLED");
  assert.equal(audit[0]?.status, "cancelled");
  assert.equal(f.graphEmissions.length, 0);
});

test("PTC waits for live and cached graph writes, preserving grants, CAS references and session scope", async context => {
  const f = await createFixture(context);
  const bridge = await startPtcBridge(graphOptions(f));
  context.after(() => bridge.close());
  const invoke = f.broker.invoke.bind(f.broker);
  let completed = 0;
  f.broker.invoke = async request => {
    const result = await invoke(request);
    completed++;
    return result;
  };
  for (const hit of [false, true]) {
    const started = Promise.withResolvers<ObserveToolCallPayload>();
    const written = Promise.withResolvers<void>();
    f.client.observeToolCall = async (payload, confirmation) => {
      started.resolve(payload);
      assert.ok(confirmation?.signal);
      await written.promise;
    };
    const pending = call(bridge, structureCall);
    const event = await Promise.race([started.promise, pending.then(() => assert.fail("missing graph write"))]);
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(completed, hit ? 1 : 0, "broker returned before graph acknowledgement");
    } finally {
      written.resolve();
    }
    const result = await pending;
    assert.equal(result.cacheHit, hit);
    assert.deepEqual(result.result.warnings, []);
    assert.equal(event.taskId, `subtask:mcp:${result.invocationId}`);
    assert.equal(event.sessionId, f.session.id);
    assert.equal(event.parentSubagentId, "child");
    assert.equal(event.products[0]?.productType, "db_record");
    assert.equal(event.products[0]?.identifier, "pdb-0");
  }
  assert.equal(f.invokeCalls.length, 1);
  const audit = await f.store.listMcpInvocations(f.session.id);
  assert.equal(audit.length, 2);
  assert.equal(new Set(audit.map(row => row.toolCallId)).size, 2);
  assert.ok(audit.every(row => row.permissionAuthorizationId === f.authorization.id
    && row.parentToolCallId === "shell" && row.ptcExecutionId === bridge.ptcExecutionId
    && row.rawResponse?.hash && row.normalizedResult?.hash && row.request.hash));
});

test("PTC reserves prefixes in input order even when the second result arrives first", async context => {
  const f = await createFixture(context, 4);
  const secondReady = Promise.withResolvers<void>();
  const bridge = await startPtcBridge({
    ...graphOptions(f),
    limits: { maxGraphRecordsPerCall: 2, maxGraphRecords: 3 },
    broker: {
      async invoke(request) {
        if (request.sourceId === "pubmed") {
          await secondReady.promise;
          return f.broker.invoke(request);
        }
        const reserve = request.reserveGraphRecords;
        try {
          assert.ok(reserve);
          return await f.broker.invoke({
            ...request,
            reserveGraphRecords: count => {
              secondReady.resolve();
              return reserve(count);
            },
          });
        } finally {
          secondReady.resolve();
        }
      },
    },
  });
  context.after(() => bridge.close());
  const res = await sendRequest(bridge.endpoint, "POST", "/v1/batch", {
    token: bridge.token, body: JSON.stringify({ calls: [paperCall, structureCall] }),
  });
  assert.equal(res.status, 200, res.body);
  const results: PtcCallOutcome[] = JSON.parse(res.body).results;
  assert.equal(results.length, 2);
  for (const [index, result] of results.entries()) {
    assert.ok(result.ok, res.body);
    assert.equal(result.result.records.length, 4);
    assert.match(result.result.warnings.join(" "), new RegExp(`first ${2 - index} of 4`));
    const event = f.graphEmissions.find(e => e.taskId === `subtask:mcp:${result.invocationId}`);
    assert.equal(event?.resultCount, 4);
    assert.deepEqual(event?.products.map(p => p.identifier), index === 0 ? ["pubmed-0", "pubmed-1"] : ["pdb-0"]);
  }
  const exhausted = await call(bridge);
  assert.equal(exhausted.cacheHit, true);
  assert.match(exhausted.result.warnings.join(" "), /first 0 of 4/);
  assert.equal(f.graphEmissions.length, 2);
  const fresh = await startPtcBridge(graphOptions(f));
  context.after(() => fresh.close());
  const cached = await call(fresh);
  assert.equal(cached.cacheHit, true);
  assert.deepEqual(cached.result.warnings, [], "budget warnings must not leak through the cache");
  assert.equal(f.graphEmissions.at(-1)?.products.length, 4);
});

test("PTC explicit suppression and denial remain silent, graph failures preserve audited results", async context => {
  const f = await createFixture(context);
  const silent = await startPtcBridge({ ...graphOptions(f), suppressMemoryGraphMirror: true });
  context.after(() => silent.close());
  await call(silent);
  await call(silent);
  assert.equal(f.graphEmissions.length, 0);
  const denied = await startPtcBridge({ ...graphOptions(f), authorization: undefined });
  context.after(() => denied.close());
  const refusal = await sendRequest(denied.endpoint, "POST", "/v1/call", {
    token: denied.token, body: JSON.stringify(paperCall),
  });
  assert.equal(JSON.parse(refusal.body).error.code, "PERMISSION_DENIED");
  assert.equal(f.graphEmissions.length, 0);
  const bridge = await startPtcBridge(graphOptions(f));
  context.after(() => bridge.close());
  f.client.observeToolCall = async () => { throw new Error("unavailable"); };
  const result = await call(bridge);
  assert.equal(result.cacheHit, true);
  assert.equal(result.result.records.length, 1);
  assert.match(result.result.warnings.join(" "), /could not confirm/);
  assert.equal(f.invokeCalls.length, 1);
  const audit = await f.store.listMcpInvocations(f.session.id);
  assert.equal(audit.length, 4);
  assert.equal(audit.find(row => row.ptcExecutionId === denied.ptcExecutionId)?.error?.code, "PERMISSION_DENIED");
  assert.equal(audit.find(row => row.id === result.invocationId)?.status, "succeeded");
});

test("PTC leaves unregistered lookups out of the budget and mirrors only selected WebPage bodies", async context => {
  const f = await createFixture(context);
  const bridge = await startPtcBridge({
    ...graphOptions(f),
    enabledSourceIds: ["pdb", "llm-wiki"],
    limits: { maxGraphRecords: 1 },
  });
  context.after(() => bridge.close());
  await call(bridge, { sourceId: "pdb", toolId: "lookup_structure", arguments: { pdb_id: "1J7X" } });
  assert.equal(f.graphEmissions.length, 0);
  const result = await call(bridge, {
    sourceId: "llm-wiki", toolId: "get_pages", arguments: { paths: ["a.md", "b.md"] },
  });
  assert.equal(result.result.records.length, 2);
  assert.equal(f.graphEmissions.length, 1);
  const products = f.graphEmissions[0]?.products;
  assert.equal(products?.length, 1);
  assert.equal(products?.[0]?.productType, "web_page");
  assert.equal(products?.[0]?.identifier, "a.md");
  assert.equal(products?.[0]?.contentHash, createHash("sha256").update("First article.").digest("hex"));
});

test("PTC releases denied reservations and reports a timed-out graph write without retrying the MCP call", async context => {
  const f = await createFixture(context);
  let authorizations = 0;
  const bridge = await startPtcBridge({
    ...graphOptions(f),
    limits: { maxGraphRecords: 1 },
    authorize: async () => {
      if (++authorizations === 1) throw new Error("denied");
      return f.authorization;
    },
  });
  context.after(() => bridge.close());
  const refused = await sendRequest(bridge.endpoint, "POST", "/v1/call", {
    token: bridge.token, body: JSON.stringify(paperCall),
  });
  assert.equal(JSON.parse(refused.body).error.code, "PERMISSION_DENIED");

  const deadline = new AbortController();
  const original = AbortSignal.timeout;
  context.mock.method(AbortSignal, "timeout", (ms: number) => ms === 3_000 ? deadline.signal : original(ms));
  let observedAbort = false;
  f.client.observeToolCall = async (_payload, confirmation) => {
    deadline.abort(new Error("graph write deadline"));
    observedAbort = confirmation?.signal.aborted === true;
    confirmation?.signal.throwIfAborted();
  };
  const result = await call(bridge);
  assert.equal(observedAbort, true);
  assert.match(result.result.warnings.join(" "), /could not confirm/);
  assert.equal(result.result.records.length, 1);
  assert.equal(f.invokeCalls.length, 1);
  assert.equal(authorizations, 2);
});
