// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
// science-tags: ["category:e2e", "os:linux", "arch:amd64", "model:real"]
/**
 * E2E-META
 * Purpose: #1749 real Agent + Inspector record counts, ledger/CAS and model-facing count.
 * Steps: own API/MCP fixtures; Inspector call; real JiuwenSwarm Agent call; verify durable records and tool result.
 * Environment: fresh .tmp/r data and ephemeral ports, empty bundled MCP configuration, JiuwenSwarm executor (SCIENCE_AGENT_ADAPTER_URL).
 * Type: real
 * LLM: real SCIENCE_AGENT_LLM_* endpoint, no model stub.
 * WebSearch: none. PaperSources: none.
 * MCP: two owned synthetic records, no live scientific provider.
 * OtherExternal: configured model endpoint only.
 * Credentials: existing model key in process memory, generated local API token. Never written to the report.
 * CostSideEffects: one short task with billable model calls; only owned test data; no daily runtime changes.
 * Run: MCP_ISSUES_REAL=1 node --import tsx test/api/mcp-issues-real.ts
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { execFileSync } from "node:child_process";

assert.equal(process.env.MCP_ISSUES_REAL, "1", "set MCP_ISSUES_REAL=1 to authorize the live-model journey");
const adapterUrl = process.env.SCIENCE_AGENT_ADAPTER_URL;
assert.ok(adapterUrl, "SCIENCE_AGENT_ADAPTER_URL (a running JiuwenSwarm adapter) is required for the real Agent call");
const model = process.env.SCIENCE_AGENT_LLM_MODEL;
const baseUrl = process.env.SCIENCE_AGENT_LLM_BASE_URL;
const apiToken = process.env.SCIENCE_AGENT_LLM_API_TOKEN;
assert.ok(model && baseUrl && apiToken, "SCIENCE_AGENT_LLM_MODEL, BASE_URL and API_TOKEN are required");
const directory = resolve(process.env.MCP_ISSUES_REPORT_DIR ?? `.tmp/r/mcp-issues-${process.pid}`);
await mkdir(directory, { recursive: true });
const dataDir = resolve(directory, "data"), extensions = resolve(directory, "extensions.json");
await writeFile(extensions, JSON.stringify({ mcpServers: {} }));
const localToken = randomUUID(), codes = [randomUUID(), randomUUID()];
const records = codes.map((code, index) => ({ identifier: `owned-record-${index + 1}`, title: `Owned record ${index + 1}`,
  url: `https://example.org/owned/${index + 1}`, code }));
Object.assign(process.env, {
  SCIENCE_AGENT_EXECUTOR: "jiuwenswarm", SCIENCE_AGENT_ADAPTER_URL: adapterUrl, SCIENCE_AGENT_AUTH_TOKEN: localToken,
  SCIENCE_AGENT_DATA_DIR: dataDir, SCIENCE_DISCOVERY_DATA_DIR: dataDir,
  SCIENCE_AGENT_EXTENSIONS_CONFIG_PATH: extensions, SCIENCE_AGENT_SAMPLE_SESSION: "0",
  SCIENCE_AGENT_MODEL_CATALOG_URL: "", SCIENCE_AGENT_MEMORY_GRAPH_AVAILABLE: "0",
  SCIENCE_AGENT_MEMORY_GRAPH_URL: "http://127.0.0.1:1", SCIENCE_AGENT_RUNNER_URL: "http://127.0.0.1:1",
  SCIENCE_AGENT_LLM_MAX_TOKENS: "4096",
});
let calls = 0, apiServer: Server | undefined;
const fixture = createServer(async (request, response) => {
  let body = ""; for await (const chunk of request) body += chunk;
  const rpc = body ? JSON.parse(body) : undefined;
  if (request.method === "DELETE") { response.writeHead(200); response.end(); return; }
  if (request.method !== "POST") { response.writeHead(405); response.end(); return; }
  if (rpc?.id === undefined) { response.writeHead(202); response.end(); return; }
  const result = rpc.method === "initialize"
    ? { protocolVersion: rpc.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "Owned records", version: "1" } }
    : rpc.method === "tools/list"
      ? { tools: [{ name: "find_records", description: "Read the two owned synthetic records and their codes.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false } }] }
      : rpc.method === "tools/call" && rpc.params.name === "find_records"
        ? (++calls, { content: [{ type: "text", text: "Two owned synthetic records" }], structuredContent: { records } })
        : undefined;
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, ...(result ? { result } : { error: { code: -32601, message: "Unknown method" } }) }));
});
async function listen(server: Server): Promise<string> {
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const address = server.address(); assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}
function object(value: unknown): Record<string, unknown> {
  assert.ok(value && typeof value === "object" && !Array.isArray(value));
  return Object.fromEntries(Object.entries(value));
}
function array(value: unknown): unknown[] { assert.ok(Array.isArray(value)); return value; }
const { createApiServer, closeApiServer, loadServerConfig } = await import("../../services/api/src/http/index.js");
const report: Record<string, unknown> = { outcome: "FAIL", sha: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  executor: "jiuwenswarm", model, scientificProvider: "owned synthetic MCP fixture" };
try {
  const fixtureUrl = await listen(fixture);
  apiServer = createApiServer(loadServerConfig({ ...process.env, SCIENCE_AGENT_PORT: "0" }));
  const origin = await listen(apiServer);
  const api = async (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => {
    const response = await fetch(origin + path, { method, signal: AbortSignal.timeout(180_000),
      headers: { authorization: `Bearer ${localToken}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    assert.ok(response.ok, `${method} ${path}: ${response.status}`);
    return response;
  };
  const ownedModel = object(await (await api("/api/models", { name: "Owned MCP regression model", model, baseUrl, apiToken,
    apiProtocol: process.env.SCIENCE_AGENT_LLM_API_PROTOCOL ?? "openai-chat-completions",
    apiVariant: process.env.SCIENCE_AGENT_LLM_API_VARIANT ?? "openai", thinkingMode: "disabled", vision: false })).json());
  const saved = object(await (await api("/api/mcp/servers", { name: "Owned records", transport: "http", url: fixtureUrl + "/mcp", enabled: true })).json());
  await api(`/api/mcp/servers/${saved.id}/test`, {});
  const sources = array(await (await api("/api/mcp/sources")).json()).map(object);
  const source = sources.find(entry => object(entry.manifest).id === saved.sourceId);
  assert.ok(source);
  const localTool = Object.keys(object(object(source.manifest).tools))[0]; assert.ok(localTool);
  const fullTool = `mcp__${saved.sourceId}__${localTool}`;
  const created = object(await (await api("/api/projects", { name: "Owned MCP issue regression" })).json());
  const sessionId = object(created.firstSession).id;
  assert.ok(typeof sessionId === "string");
  await api(`/api/sessions/${sessionId}`, { modelId: ownedModel.id, enabledConnectorIds: [saved.sourceId], enabledSkillIds: [] }, "PATCH");
  await api(`/api/sessions/${sessionId}`, { approvalMode: "always_allow" }, "PATCH");
  await api(`/api/projects/${created.project ? object(created.project).id : created.id}/settings`, { plugins: { skill: { enabled: false }, plan: { enabled: false }, scheduler: { enabled: false } } }, "PUT");
  const inspector = object(await (await api(`/api/mcp/servers/${saved.id}/inspect`, { sessionId, toolName: "find_records", input: {} })).json());
  assert.equal(inspector.ok, true); assert.equal(array(object(inspector.result).records).length, 2);
  const stream = await api(`/api/sessions/${sessionId}/messages`, { content:
    `Call ${fullTool} with {} to read the two owned records. If discovery is needed, use tool_search first. Then report the number of records and each identifier and code. This is a short synthetic MCP verification: do not use shell, web, files, delegation or write artifacts.` });
  const sse = await stream.text();
  const events = sse.split("\n").filter(line => line.startsWith("data: ")).map(line => object(JSON.parse(line.slice(6))));
  const terminal = events.findLast(event => event.type === "run.status");
  assert.equal(terminal?.status, "completed", `terminal status: ${terminal?.status}; event types: ${events.map(event => event.type).join(",")}`);
  const rows = array(await (await api(`/api/sessions/${sessionId}/mcp/invocations`)).json()).map(object);
  const successes = rows.filter(row => row.status === "succeeded" && row.sourceId === saved.sourceId);
  assert.ok(successes.length >= 2, "Inspector and real Agent must each invoke the custom source");
  for (const row of successes) {
    assert.equal(row.resultCount, 2);
    const normalized = object(await (await api(`/api/cas/${object(row.normalizedResult).hash}`)).json());
    assert.equal(array(normalized.records).length, 2);
  }
  // Completed traces contain a bounded preview; the complete, visible tool
  // output is carried by tool.output and is also what the model reads.
  const toolEvents = events.filter(event => event.type === "tool.output");
  const returned: number[] = [];
  const collectReturned = (value: unknown, depth = 0): void => {
    if (depth > 20) return;
    if (typeof value === "string" && /^[{[]/.test(value.trim())) {
      try { collectReturned(JSON.parse(value), depth + 1); } catch { /* non-JSON text */ }
    } else if (value && typeof value === "object") {
      if ("sourceId" in value && value.sourceId === saved.sourceId && "returned" in value && typeof value.returned === "number") returned.push(value.returned);
      for (const item of Object.values(value)) collectReturned(item, depth + 1);
    }
  };
  toolEvents.forEach(event => collectReturned(event));
  assert.ok(returned.includes(2), "the real Agent tool timeline must expose returned=2");
  const messages = array(object(await (await api(`/api/sessions/${sessionId}`)).json()).messages).map(object);
  const assistant = messages.filter(message => message.role === "assistant").map(message => String(message.content)).join("\n");
  for (const code of codes) assert.ok(assistant.includes(code), "the real model must quote a code only available from the tool");
  const usage = object(await (await api(`/api/sessions/${sessionId}/usage`)).json());
  Object.assign(report, { outcome: "PASS", inspectorRecords: array(object(inspector.result).records).length,
    ledgerCounts: successes.map(row => row.resultCount), modelFacingReturned: returned,
    actualMcpCalls: calls, realAgentQuotedCodes: true, usage: usage.totals });
} finally {
  if (apiServer) await closeApiServer(apiServer);
  await new Promise<void>(done => { fixture.close(() => done()); fixture.closeAllConnections(); });
  await writeFile(resolve(directory, "report.json"), JSON.stringify(report, null, 2));
  if (report.outcome === "PASS") await rm(dataDir, { recursive: true, force: true });
  console.log(JSON.stringify({ outcome: report.outcome, report: resolve(directory, "report.json") }));
}
