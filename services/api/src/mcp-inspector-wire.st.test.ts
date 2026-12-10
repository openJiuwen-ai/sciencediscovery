// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import { requireValue } from "../../../test/helpers/st-assertions.js";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { TestContext } from "node:test";
import type { CustomMcpServerDetails, McpInspectorResult, McpInvocation } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { apiFixture, ownedHttp } from "./http.fixture.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "swarm:required", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:none"],
});

type Rpc = { id?: number; method: string; params?: { protocolVersion?: string; name?: string; arguments?: { label: string } } };
type Wire = { endpoint: string; label: string; marker?: string; protocolSession?: string };
const rootPath = "/api/mcp/servers";
const toolName = "inspect_note";
const inputSchema = {
  type: "object", properties: { label: { type: "string", minLength: 1 } },
  required: ["label"], additionalProperties: false,
};

async function json<T>(response: Response, status = 200): Promise<T> {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

async function setup(t: TestContext) {
  const configRoot = await mkdtemp(resolve(tmpdir(), "sd-mcp-inspector-config-"));
  const configPath = resolve(configRoot, "extensions.json");
  await writeFile(configPath, '{"mcpServers":{}}');
  const savedConfig = process.env.SCIENCE_AGENT_EXTENSIONS_CONFIG_PATH;
  process.env.SCIENCE_AGENT_EXTENSIONS_CONFIG_PATH = configPath;
  t.after(async () => {
    if (savedConfig === undefined) delete process.env.SCIENCE_AGENT_EXTENSIONS_CONFIG_PATH;
    else process.env.SCIENCE_AGENT_EXTENSIONS_CONFIG_PATH = savedConfig;
    await rm(configRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const calls: Wire[] = [];
  let connections = 0;
  const upstream = await ownedHttp(async (request, response) => {
    if (request.method === "DELETE") { response.writeHead(200).end(); return; }
    if (request.method !== "POST") { response.writeHead(405).end(); return; }
    const data: Buffer[] = [];
    for await (const chunk of request) data.push(chunk);
    const rpc = JSON.parse(Buffer.concat(data).toString("utf8")) as Rpc;
    if (rpc.id === undefined) { response.writeHead(202).end(); return; }
    let protocolSession = request.headers["mcp-session-id"] as string | undefined;
    let result: unknown;
    if (rpc.method === "initialize") {
      protocolSession = `owned-inspector-${++connections}`;
      result = { protocolVersion: rpc.params?.protocolVersion, capabilities: { tools: {} },
        serverInfo: { name: "owned-note-inspector", version: "1" } };
    } else if (rpc.method === "tools/list") {
      result = { tools: [{ name: toolName, description: "Read a local note", inputSchema: request.url === "/legacy"
        ? { ...inputSchema, $schema: "http://json-schema.org/draft-07/schema#" } : inputSchema }] };
    } else if (rpc.method === "tools/call" && rpc.params?.name === toolName) {
      const label = requireValue(rpc.params.arguments, "rpc.params.arguments").label;
      calls.push({ endpoint: request.url!, label, marker: request.headers["x-owned-profile"] as string | undefined, protocolSession });
      if (label === "transport dropped") { response.destroy(); return; }
      const semanticError = label === "note not available";
      result = { isError: semanticError, content: [{ type: "text", text: semanticError ? "The note does not exist." : label }],
        structuredContent: { label, callIndex: calls.length } };
    } else { response.writeHead(400).end(); return; }
    response.writeHead(200, { "content-type": "application/json", ...(protocolSession ? { "mcp-session-id": protocolSession } : {}) });
    response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
  });
  t.after(upstream.close);
  // Let the server construct its normal transport. The extensions file above
  // limits startup to owned endpoints added through the public settings API.
  const api = await apiFixture(t, {}, { mcpTransport: undefined });
  const makeProject = async (name: string) => json<{ id: string; firstSession: { id: string } }>(
    await api.json("/api/projects", { name }, "POST"), 201);
  const project = await makeProject("Owned MCP manual inspection");
  const sessionId = project.firstSession.id;
  const save = async (name: string, path = "/mcp", enabled = true, headers: Record<string, string> = {}) =>
    json<CustomMcpServerDetails>(await api.json(rootPath, { name, url: upstream.url + path, enabled, headers, timeoutSeconds: 4 }, "POST"), 201);
  const discover = async (id: string, status: "ready" | "disabled" = "ready") => {
    const result = await json<CustomMcpServerDetails>(await api.json(`${rootPath}/${id}/test`, {}, "POST"));
    assert.equal(result.status, status, JSON.stringify(result));
    assert.deepEqual(result.tools.map(tool => tool.name), [toolName]);
    return result;
  };
  const inspect = (id: string, input: unknown, session = sessionId, tool = toolName) =>
    api.json(`${rootPath}/${id}/inspect`, { sessionId: session, toolName: tool, input }, "POST");
  const edit = async (server: CustomMcpServerDetails, updates: Record<string, unknown>) =>
    json<CustomMcpServerDetails>(await api.json(`${rootPath}/${server.id}`, { ...server, ...updates }));
  const audit = async (id = sessionId) =>
    json<McpInvocation[]>(await api.request(`/api/sessions/${id}/mcp/invocations`));
  const record = (id: string, session = sessionId) => api.request(`/api/sessions/${session}/mcp/invocations/${id}`);
  const execute = async (id: string, input: string, session = sessionId) =>
    json<McpInspectorResult>(await inspect(id, { label: input }, session));
  return { api, calls, sessionId, makeProject, save, discover, inspect, edit, audit, record, execute };
}

test("a manual MCP inspection carries the SDK session ID and preserves the raw result beside the normalized audit", async t => {
  const f = await setup(t);
  const server = await f.save("Auxiliary notes");
  await f.discover(server.id);
  const observed = await f.execute(server.id, "Unicode 记录");
  assert.equal(observed.ok, true);
  assert.equal(f.calls[0]!.label, "Unicode 记录");
  assert.match(f.calls[0]!.protocolSession ?? "", /^owned-inspector-\d+$/);
  const receipt = await json<McpInvocation>(await f.record(observed.invocationId!));
  assert.equal(receipt.toolCallId.startsWith("inspector-"), true);
  assert.equal(receipt.status, "succeeded");
  assert.ok(receipt.normalizedResult && receipt.rawResponse);
  assert.match(JSON.stringify(observed.raw), /Unicode 记录/);
  assert.deepEqual(observed.result?.data, { content: [{ type: "text", text: "Unicode 记录" }],
    structuredContent: { label: "Unicode 记录", callIndex: 1 } });
});

test("the inspector validates a discovered legacy draft schema before dispatch and can retry with corrected input", async t => {
  const f = await setup(t);
  const server = await f.save("Older schema server", "/legacy");
  await f.discover(server.id);
  const rejected = await json<{ error: string }>(await f.inspect(server.id, { label: 2, unexpected: true }), 400);
  assert.match(rejected.error, /must be string/);
  assert.match(rejected.error, /additional properties/);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(await f.audit(), []);
  assert.equal((await f.execute(server.id, "corrected")).ok, true);
  assert.equal(f.calls.length, 1);
});

test("probing a disabled MCP server exposes a catalog without making its inspector executable", async t => {
  const f = await setup(t);
  const server = await f.save("Disabled until accepted", "/mcp", false);
  const probe = await f.discover(server.id, "disabled");
  assert.equal(probe.enabled, false);
  const rejected = await json<{ error: string }>(await f.inspect(server.id, { label: "must wait" }), 400);
  assert.match(rejected.error, /Enable the MCP server/);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(await f.audit(), []);
  await f.edit(server, { enabled: true });
  await f.discover(server.id);
  assert.equal((await f.execute(server.id, "authorized manually")).ok, true);
});

test("a missing discovered tool cannot dispatch and a fresh catalog restores the correct tool", async t => {
  const f = await setup(t);
  const server = await f.save("Lookup catalog repair");
  await f.discover(server.id);
  const rejected = await json<{ error: string }>(await f.inspect(server.id, { label: "never sent" }, f.sessionId, "removed_note"), 400);
  assert.match(rejected.error, /MCP tool not found/);
  assert.equal(f.calls.length, 0);
  await f.discover(server.id);
  assert.equal((await f.execute(server.id, "known tool")).ok, true);
  assert.deepEqual(f.calls.map(call => call.label), ["known tool"]);
});

test("a provider semantic error returns a failed receipt that stays readable after the API restarts", async t => {
  const f = await setup(t);
  const server = await f.save("Notes may not exist");
  await f.discover(server.id);
  const observation = await f.execute(server.id, "note not available");
  assert.equal(observation.ok, false);
  assert.match(observation.error ?? "", /note does not exist/i);
  const before = await json<McpInvocation>(await f.record(observation.invocationId!));
  assert.equal(before.status, "failed");
  assert.ok(before.rawResponse);
  assert.equal(f.calls.length, 1);
  await f.api.stop();
  await f.api.start();
  assert.deepEqual(await json<McpInvocation>(await f.record(observation.invocationId!)), before);
  assert.equal(f.calls.length, 1);
});

test("a lost MCP response is audited once without replaying the call, and a subsequent query succeeds", async t => {
  const f = await setup(t);
  const server = await f.save("Disconnectable notes");
  await f.discover(server.id);
  const failure = await f.execute(server.id, "transport dropped");
  assert.equal(failure.ok, false);
  assert.deepEqual(f.calls.map(call => call.label), ["transport dropped"]);
  const receipt = await json<McpInvocation>(await f.record(failure.invocationId!));
  assert.equal(receipt.status, "failed");
  assert.equal(receipt.attempts.length, 1);
  assert.equal((await f.execute(server.id, "subsequent note")).ok, true);
  assert.deepEqual(f.calls.map(call => call.label), ["transport dropped", "subsequent note"]);
});

test("the same manual tool request in separate projects is independently dispatched and scoped in the audit", async t => {
  const f = await setup(t);
  const server = await f.save("Notes across projects");
  await f.discover(server.id);
  const other = await f.makeProject("Another note collection");
  const otherSession = other.firstSession.id;
  const first = await f.execute(server.id, "common label");
  const second = await f.execute(server.id, "common label", otherSession);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.notEqual(first.invocationId, second.invocationId);
  assert.deepEqual(f.calls.map(call => call.label), ["common label", "common label"]);
  assert.deepEqual((await f.audit()).map(record => record.id), [first.invocationId]);
  const otherAudit = await f.audit(otherSession);
  assert.deepEqual(otherAudit.map(record => [record.id, record.projectId]), [[second.invocationId, other.id]]);
  assert.equal((await f.record(first.invocationId!, otherSession)).status, 404);
});

test("preserving masked header values through a metadata edit retains the configured connection after restart", async t => {
  const f = await setup(t);
  const server = await f.save("Private fixture marker", "/mcp", true, { "X-Owned-Profile": "owned-profile-one" });
  assert.deepEqual(server.headers, { "X-Owned-Profile": null });
  const edited = await f.edit(server, { description: "The settings edit keeps masked fields" });
  assert.deepEqual(edited.headers, server.headers);
  const encrypted = await readFile(resolve(f.api.root, "custom-mcp-servers.enc"), "utf8");
  assert.ok(!encrypted.includes("owned-profile-one"));
  await f.api.stop();
  await f.api.start();
  await f.discover(server.id);
  assert.equal((await f.execute(server.id, "after restart")).ok, true);
  assert.equal(f.calls[0]!.marker, "owned-profile-one");
});

test("concurrent manual requests to one server keep distinct results and receipt identities", async t => {
  const f = await setup(t);
  const server = await f.save("Paired note inspection");
  await f.discover(server.id);
  const labels = ["first independent note", "second independent note"] as const;
  const outcomes = await Promise.all(labels.map(label => f.execute(server.id, label)));
  for (const [index, outcome] of outcomes.entries()) {
    assert.equal(outcome.ok, true);
    assert.ok(outcome.invocationId);
    assert.match(JSON.stringify(outcome.raw), new RegExp(labels[index]!));
  }
  assert.deepEqual(f.calls.map(call => call.label).sort(), [...labels]);
  assert.deepEqual((await f.audit()).map(record => record.id).sort(), outcomes.map(outcome => outcome.invocationId).sort());
});

test("removing a configured MCP server retains historical receipts and prevents new inspections", async t => {
  const f = await setup(t);
  const server = await f.save("A temporary connector");
  await f.discover(server.id);
  const prior = await f.execute(server.id, "before removal");
  assert.equal(prior.ok, true);
  const deleted = await f.api.request(`${rootPath}/${server.id}`, { method: "DELETE" });
  assert.deepEqual(await json(deleted), { deleted: true });
  assert.equal((await f.inspect(server.id, { label: "after removal" })).status, 404);
  assert.equal((await json<McpInvocation>(await f.record(prior.invocationId!))).status, "succeeded");
  assert.deepEqual(f.calls.map(call => call.label), ["before removal"]);
});
