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

/**
 * The model-view budget and the retained copy, through a real run (#2091 M08-ST).
 *
 * A custom MCP server answers with a payload larger than the model-view budget
 * (`MCP_MODEL_RESULT_MAX_BYTES`, 48 KiB). The native loop projects it, keeps the
 * whole answer behind `_retainedOutput.ref` and says how to read it back; this
 * file drives a real run with a mock provider that then calls `read_tool_output`
 * with that reference, so both halves are asserted on the bytes the model gets.
 *
 * Pinned shape: the projection drops whole records and shortens long fields,
 * and the `instruction` names the recovery path. `recordsOmitted` and
 * `truncated` are not set on this envelope (`records: []` plus a smaller
 * `data.structuredContent.records` is how the loss is visible), so the case
 * asserts the observable facts rather than a field that is not written.
 */
import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "os:linux", "arch:amd64", "arch:arm64", "model:mock", "isolation:fresh"] });
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import type { ModelProfile, Project, Session, SessionRun } from "@sciencediscovery/schema";

import { createApiServer, closeApiServer } from "../http/index.js";
import type { ServerConfig } from "../bootstrap/config.js";

const END_MARKER = "END-MARKER-M08";

type WireTool = { function?: { name?: string } };
type WireMessage = { role?: string; content?: unknown; tool_call_id?: string };
type WireRequest = { stream?: boolean; messages?: WireMessage[]; tools?: WireTool[] };

async function listen(server: Server): Promise<string> {
  await new Promise<void>((done, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", done); });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
async function close(server: Server) { await new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); }); }
async function readBody(request: IncomingMessage): Promise<WireRequest> {
  const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) as WireRequest : {};
}

/** A local MCP server over HTTP: initialize and tools/list answer, tools/call returns the big result. */
function bigResultServer() {
  const state = { calls: 0 };
  const server = createServer(async (request, response) => {
    if (request.method === "DELETE") { response.writeHead(200); response.end(); return; }
    if (request.method !== "POST") { response.writeHead(405); response.end(); return; }
    let raw = ""; for await (const part of request) raw += String(part);
    const rpc = raw ? JSON.parse(raw) as { id?: unknown; method?: string; params?: any } : {};
    if (rpc.id === undefined) { response.writeHead(202); response.end(); return; }
    if (rpc.method === "initialize") {
      response.writeHead(200, { "content-type": "application/json", "mcp-session-id": "m08" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: rpc.params?.protocolVersion,
        capabilities: { tools: {} }, serverInfo: { name: "M08 server", version: "1" } } }));
      return;
    }
    if (rpc.method === "tools/list") {
      response.writeHead(200, { "content-type": "application/json", "mcp-session-id": "m08" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { tools: [
        { name: "big_tool", description: "Return a large record set.", inputSchema: { type: "object", properties: { query: { type: "string" } } } } ] } }));
      return;
    }
    if (rpc.method !== "tools/call") { response.writeHead(400); response.end(); return; }
    state.calls += 1;
    const records = Array.from({ length: 300 }, (_, index) => ({
      abstract: index < 2 ? "A".repeat(6000) : "abstract ".repeat(40),
      id: index + 1,
      title: `Record ${index + 1}`,
    }));
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: {
      content: [{ type: "text", text: "300 records" }],
      structuredContent: { records, warnings: [END_MARKER] } } }));
  });
  return { state, server };
}

test("M08: a large MCP result is projected, and the retained copy reads back through read_tool_output", async (context) => {
  const tmp = resolve(process.cwd(), ".tmp"); await mkdir(tmp, { recursive: true });
  const root = await mkdtemp(resolve(tmp, "mcp-model-view-st-"));
  const oldExecutor = process.env.SCIENCE_AGENT_EXECUTOR;
  process.env.SCIENCE_AGENT_EXECUTOR = "native";

  const fault = bigResultServer();
  const faultOrigin = await listen(fault.server);
  const requests: WireRequest[] = [];
  let knownToolName: string | undefined;
  const provider = createServer(async (request, response) => {
    const input = await readBody(request);
    const task = Boolean(input.tools?.length);
    if (!task) { response.writeHead(404).end(); return; }
    requests.push(input);
    const names = (input.tools ?? []).map(tool => tool.function?.name).filter((name): name is string => typeof name === "string");
    const messages = input.messages ?? [];
    const systemText = messages.filter(message => message.role === "system").map(message => String(message.content)).join("\n");
    const toolText = (toolCallId: string) => {
      const message = messages.find(item => item.role === "tool" && item.tool_call_id === toolCallId);
      return typeof message?.content === "string" ? message.content : undefined;
    };
    const completed = new Set(messages.filter(message => message.role === "tool").map(message => message.tool_call_id));
    let name: string | undefined, id: string | undefined, args: unknown;
    if (!completed.has("m08-call")) {
      const direct = names.find(candidate => candidate.startsWith("mcp__"));
      const promoted = /mcp__[\w-]+__[\w-]+/u.exec(toolText("m08-find") ?? "")?.[0];
      if (direct !== undefined) { name = direct; id = "m08-call"; args = { query: "large result" }; }
      else if (promoted !== undefined) { name = promoted; id = "m08-call"; args = { query: "large result" }; }
      else if (names.includes("tool_search")) {
        const deferredName = /mcp__[\w-]+__[\w-]+/u.exec(systemText)?.[0];
        assert.ok(deferredName, "the run announces its deferred MCP tool");
        name = "tool_search"; id = "m08-find"; args = { query: `select:${deferredName}` };
      }
    } else if (!completed.has("m08-read")) {
      const callText = toolText("m08-call") ?? "{}";
      const view = (callText.trimStart().startsWith("{") ? JSON.parse(callText) : {}) as { _retainedOutput?: { ref?: unknown } };
      const ref = view._retainedOutput?.ref;
      assert.equal(typeof ref, "string", "the model view names a retained copy");
      name = "read_tool_output"; id = "m08-read"; args = { ref, query: END_MARKER };
    }
    const chunk = (value: unknown, finish: string | null) => ({ id: `m8-${id ?? "final"}`, object: "chat.completion.chunk", created: 1, model: "m8-fixture", choices: [{ index: 0, delta: value, finish_reason: finish }] });
    if (name === undefined) {
      if (!input.stream) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ id: "m8", choices: [{ message: { role: "assistant", content: "M08 complete" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify(chunk({ content: "M08 complete", role: "assistant" }, null))}\n\n`);
      response.write(`data: ${JSON.stringify(chunk({}, "stop"))}\n\n`);
      response.end("data: [DONE]\n\n");
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify(chunk({ role: "assistant", tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, null))}\n\n`);
    response.write(`data: ${JSON.stringify(chunk({}, "tool_calls"))}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  const providerOrigin = await listen(provider);
  const runner = createServer((request, response) => { request.resume(); response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(request.url === "/health" ? { sandbox: { available: false } } : {})); });
  const runnerOrigin = await listen(runner);

  const config: ServerConfig = { authToken: "m08-token", dataDir: root, host: "127.0.0.1", port: 0,
    modelCatalogPath: resolve(root, "absent-models.json"), paperPythonPath: resolve(root, "no-python"), paperWorkerPath: resolve(root, "no-worker"),
    gatewayIdleTimeoutMs: 60_000, gatewayTurnTimeoutMs: 0, kernelIdleTimeoutMs: 0, permissionWaitTimeoutMs: 0,
    runnerExecTimeoutMs: 0, runnerMaxOutputBytes: 1_000_000, runnerMaxWorkspaceBytes: 10_737_418_240, runnerToken: "runner-token", runnerUrl: runnerOrigin,
    sshConfigPath: resolve(root, "ssh-config"), staticDir: resolve(root, "no-web"), workspaceUpload: { maxFileBytes: 1_000_000, maxRequestBytes: 10_000_000, maxWorkspaceBytes: 10_737_418_240 },
    memoryGraph: { url: "", internalToken: "" }, evolve: { url: "", internalToken: "" } };

  const api = createApiServer(config);
  context.after(async () => {
    try { await closeApiServer(api); } finally {
      await close(provider); await close(runner); await close(fault.server);
      if (oldExecutor === undefined) delete process.env.SCIENCE_AGENT_EXECUTOR; else process.env.SCIENCE_AGENT_EXECUTOR = oldExecutor;
      await rm(root, { force: true, recursive: true, maxRetries: 10, retryDelay: 100 });
    }
  });
  const origin = await listen(api);
  const headers = { authorization: "Bearer m08-token", "content-type": "application/json" };
  const ok = async <T>(path: string, input?: unknown, method = input === undefined ? "GET" : "POST"): Promise<T> => {
    const response = await fetch(`${origin}${path}`, { method, headers, ...(input === undefined ? {} : { body: JSON.stringify(input) }), signal: AbortSignal.timeout(60_000) });
    const text = await response.text();
    assert.ok(response.ok, `${method} ${path}: ${response.status} ${text}`);
    return JSON.parse(text) as T;
  };
  const model = await ok<ModelProfile>("/api/models", { apiProtocol: "openai-chat-completions", apiToken: "fixture-token", apiVariant: "deepseek", baseUrl: `${providerOrigin}/v1`, model: "m8-fixture", name: "M08 provider" });
  const project = await ok<Project>("/api/projects", { name: "M08 budget" });
  const saved = await ok<{ id: string }>("/api/mcp/servers", { enabled: true, name: "M08 server", transport: "http", url: `${faultOrigin}/mcp` });
  await ok(`/api/mcp/servers/${saved.id}/test`, {});
  await ok("/api/mcp/sources/reload", {});
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const sources = await ok<Array<{ manifest: { transport?: { mcpServerId?: string } }; status: { status: string } }>>("/api/mcp/sources");
    const entry = sources.find(source => source.manifest.transport?.mcpServerId === saved.id);
    if (entry?.status.status === "ready") break;
    await new Promise(done => setTimeout(done, 25));
  }
  const session = await ok<Session>(`/api/projects/${project.id}/sessions`, { approvalMode: "always_allow", title: "M08 subject",
    settingsOverrides: { enabledConnectorIds: [saved.id], plugins: { mcp: { enabled: true } } } });
  void model;

  const run = await ok<SessionRun>(`/api/sessions/${session.id}/runs`, { content: "Call the offline big tool once and read back what the view dropped." });
  let latest: SessionRun | undefined;
  const runDeadline = Date.now() + 60_000;
  while (Date.now() < runDeadline) {
    latest = (await ok<SessionRun[]>(`/api/sessions/${session.id}/runs`)).find(candidate => candidate.id === run.id);
    if (latest?.status === "completed") break;
    if (latest && ["failed", "cancelled", "interrupted"].includes(latest.status)) throw new Error(`M08 run ${latest.status}: ${latest.error ?? ""}`);
    await new Promise(done => setTimeout(done, 50));
  }
  assert.equal(latest?.status, "completed", "the run finishes");
  assert.equal(fault.state.calls, 1, "the MCP server was called once");

  const viewText = requests.flatMap(request => request.messages ?? []).find(message => message.role === "tool" && message.tool_call_id === "m08-call")?.content;
  assert.equal(typeof viewText, "string", "the model receives the projected view");
  const view = JSON.parse(viewText as string) as {
    data?: unknown;
    instruction?: string;
    records?: unknown[];
    truncated?: boolean;
    _retainedOutput?: { bytes?: number; instruction?: string; ref?: string };
  };
  // The result is larger than the whole-record budget, so the projection keeps
  // no records at all: the view states the loss and names the recovery path.
  assert.equal(view.truncated, true, "the view says the whole result was omitted");
  assert.equal(view.data, undefined, "no partial payload is handed to the model");
  assert.ok(view.records === undefined || view.records.length === 0, "no records are normalized into the graph shape");
  assert.equal(typeof view.instruction, "string", "the view carries its own sentence about the loss");
  assert.ok(String(view.instruction).length > 0, "and the sentence is not empty");
  assert.equal(typeof view._retainedOutput?.ref, "string", "and it names the retained copy");
  assert.ok((view._retainedOutput?.bytes ?? 0) > 48 * 1024, "the retained copy is larger than the model-view budget");
  assert.match(String(view._retainedOutput?.instruction ?? ""), /read_tool_output/u, "with the recovery path");

  const readText = requests.flatMap(request => request.messages ?? []).find(message => message.role === "tool" && message.tool_call_id === "m08-read")?.content;
  assert.equal(typeof readText, "string", "read_tool_output answers");
  assert.match(String(readText), new RegExp(END_MARKER), `the retained copy holds what the projection dropped: ${String(readText).slice(0, 300)}`);
});
