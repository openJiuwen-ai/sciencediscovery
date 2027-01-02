// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
/** E2E-META
 * Purpose: On-demand settings discovery produces a real card and resumes the original research task within bounded model context.
 * Steps: register owned loopback model/MCP; submit normal task; observe search/describe/propose and the running original task waiting on the configuration card;
 * confirm a persisted choice, separately allow tool execution and observe the MCP result; refuse and Stop; validate task-only activation and Web fallback on isolated Hyperbot; clean exact owned records.
 * Environment: committed isolated JiuwenSwarm or Hyperbot product with live tool waits; the Hyperbot API run can start its own stack.
 * Type: mocked; LLM: owned loopback SSE model; MCP: owned loopback protocol server; WebSearch: Hyperbot web-search plugin with an owned loopback provider; PaperSources/OtherExternal: none.
 * Credentials: synthetic model key only; API token used only for the specified loopback product.
 * CostSideEffects: no paid calls; exact UUID-owned model/project/MCP records removed; existing defaults and records preserved.
 * Run: E2E_BASE_URL=http://127.0.0.1:4420 E2E_API_TOKEN=<local token> E2E_STARTUP_COMMAND='<actual startup>' node test/api/jiuwen-configuration-on-demand.mjs
 * Hyperbot: set SCIENCE_E2E_HYPERBOT_HOME and use --isolated-hyperbot to start a local API and Agent Core Worker.
 * --browser prepares an owned session and keeps fixtures alive for a CUA browser journey; SIGTERM cleans its exact records.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { discoveryCall } from "../helpers/tool-discovery.mjs";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { prepareHyperbotRuntime } from "../helpers/hyperbot-runtime.mjs";
const require = createRequire(new URL("../../services/api/package.json", import.meta.url));
const { Server: McpServer } = require("@modelcontextprotocol/sdk/server/index.js");
const { StreamableHTTPServerTransport } = require("@modelcontextprotocol/sdk/server/streamableHttp.js");
const { CallToolRequestSchema, ListToolsRequestSchema } = require("@modelcontextprotocol/sdk/types.js");
const isolatedHyperbot = process.argv.includes("--isolated-hyperbot");
const backend = isolatedHyperbot || process.argv.includes("--hyperbot") ? "hyperbot" : "jiuwenswarm";
const marker = `${backend}-on-demand-${randomUUID()}`;
const token = isolatedHyperbot ? randomUUID() : process.env.E2E_API_TOKEN;
const startup = isolatedHyperbot ? "node test/api/jiuwen-configuration-on-demand.mjs --isolated-hyperbot" : process.env.E2E_STARTUP_COMMAND;
let origin = isolatedHyperbot ? undefined : process.env.E2E_BASE_URL;
const directory = `.tmp/${marker}`;
await mkdir(directory, { recursive: true });
const sha = execFileSync("git", ["-c", "core.autocrlf=true", "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const steps = [], requests = [], projects = [], sessions = [], metrics = [];
let model, source, modelServer, mcpServer, baselineModels, baselineDefault, baselineSettings;
let apiServer, closeApiServer, hyperbot, hyperbotProcess;
let toolCalls = 0, webCalls = 0, outcome = "FAIL";
let nativeMemorySeen = false;
const diagnostic = process.env.E2E_DIAGNOSTIC_DIRTY === "1";
const key = `synthetic-${randomUUID()}`;
async function api(path, body, method = body === undefined ? "GET" : "POST", expected = body === undefined ? 200 : 201) {
  const response = await fetch(origin + path, { method, redirect: "error", signal: AbortSignal.timeout(60000),
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "Idempotency-Key": randomUUID() },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const value = await response.json();
  assert.ok((Array.isArray(expected) ? expected : [expected]).includes(response.status), `${method} ${path}: HTTP ${response.status} ${value.error ?? value.code ?? "unexpected status"}`);
  requests.push({ method, path, status: response.status }); return value;
}
async function step(name, work) {
  try { await work(); steps.push({ name, status: "PASS" }); console.log(`PASS ${name}`); }
  catch (error) { steps.push({ name, status: "FAIL", error: String(error) }); throw error; }
}
async function until(read, label) {
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) { const value = await read(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 150)); }
  throw new Error(`Timed out: ${label}`);
}
async function listen(server) {
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${server.address().port}`;
}
async function startIsolatedApi() {
  process.env.SCIENCE_E2E_HYPERBOT_WEB_SEARCH = "1";
  hyperbot = await prepareHyperbotRuntime(resolve(directory, "hyperbot"), { tools: true, webSearch: true, dataDir: resolve(directory, "data") });
  Object.assign(process.env, {
    SCIENCE_AGENT_PORT: "0", SCIENCE_AGENT_HOST: "127.0.0.1",
    SCIENCE_AGENT_DATA_DIR: resolve(directory, "data"), SCIENCE_AGENT_WEB_DIR: "apps/desktop/dist",
    SCIENCE_AGENT_AUTH_TOKEN: token, SCIENCE_AGENT_RUNNER_URL: "http://127.0.0.1:1",
    SCIENCE_AGENT_MODEL_CATALOG_PATH: resolve(directory, "absent-catalog"), SCIENTIFIC_ENVS: "0",
    SCIENCE_AGENT_NPU_BROKER: "0", SCIENCE_AGENT_MEMORY_GRAPH_URL: "http://127.0.0.1:1",
    SCIENCE_AGENT_EVOLVE_URL: "http://127.0.0.1:1", ...hyperbot.env,
  });
  const apiModule = await import("../../services/api/dist/http/index.js");
  closeApiServer = apiModule.closeApiServer;
  apiServer = apiModule.createApiServer();
  origin = await listen(apiServer);
  await until(async () => (await fetch(`${origin}/health`, { signal: AbortSignal.timeout(6000) })).ok, "isolated ScienceDiscovery API health");
}
function modelResponse(body) {
  const tools = body.tools ?? [], messages = body.messages ?? [];
  if (JSON.stringify(messages).includes("OWNED_HYPERBOT_MEMORY")) nativeMemorySeen = true;
  const task = tools.some(tool => tool.function?.name === "configuration");
  let call, content = "Owned fixture title";
  if (task) {
    const completed = new Set(messages.filter(message => message.role === "tool").map(message => message.tool_call_id));
    const toolText = id => String(messages.find(message => message.role === "tool" && message.tool_call_id === id)?.content ?? "");
    const action = (name, id, args) => ({ name, id, args });
    const user = messages.findLast(message => message.role === "user");
    const mode = String(user?.content).match(/\b(ALLOW|DECLINE|STOP|RUN_ONLY|WEB|LATER):/)?.[1] ?? "ALLOW";
    if (mode === "LATER") {
      if (!completed.has("cfg-outside")) call = action("mcp_recovered_call", "cfg-outside", { sourceId: source.sourceId, toolId: "lookup", input: {} });
      else {
        assert.ok(!toolText("cfg-outside").includes("OWNED_RESEARCH_RESULT"), "The next task cannot invoke the temporary connector");
        content = `${marker}:LATER_TASK_COMPLETE`;
      }
    } else if (!completed.has("cfg-search")) call = action("configuration", "cfg-search", { action: "search", query: marker });
    else if (!completed.has("cfg-describe")) {
      assert.ok(toolText("cfg-search").includes(source.sourceId), "Search discovers owned connector");
      call = action("configuration", "cfg-describe", { action: "describe", capabilityId: "connector.enable", targetId: source.sourceId });
    } else if (!completed.has("cfg-propose")) {
      assert.ok(toolText("cfg-describe").includes(source.sourceId), "Describe identifies owned connector");
      call = action("configuration", "cfg-propose", { action: "propose", capabilityId: "connector.enable", values: { connectorId: source.sourceId } });
    } else if (mode === "DECLINE") {
      assert.ok(toolText("cfg-propose").includes("dismissed"));
      content = `${marker}:DECLINED_CONTINUED`;
    } else if (mode === "WEB") {
      assert.match(toolText("cfg-propose"), /verified existing Web search alternative/);
      const searchResult = messages.find(message => message.role === "tool" && String(message.content).includes("OWNED_HYPERBOT_WEB_RESULT"));
      if (!searchResult) call = action("web_search", "cfg-web", { queries: [marker] });
      else {
        content = `${marker}:WEB_ALTERNATIVE_COMPLETE`;
      }
    } else if (!completed.has("cfg-readiness")) {
      assert.ok(toolText("cfg-propose").includes("same_run"));
      call = action("mcp_readiness", "cfg-readiness", { action: "check", sourceIds: [source.sourceId], reason: "Use the approved source for this original task" });
    } else if (!completed.has("cfg-invoke")) {
      assert.ok(toolText("cfg-readiness").includes("lookup"), "Readiness exposes the exact recovered tool");
      const recoveredToolId = toolText("cfg-readiness").match(/"toolId"\s*:\s*"([^"]+)"/)?.[1];
      assert.ok(recoveredToolId, "Use the product's exact recovered tool identifier");
      call = action("mcp_recovered_call", "cfg-invoke", { sourceId: source.sourceId, toolId: recoveredToolId, input: {} });
    } else {
      assert.ok(toolText("cfg-invoke").includes("OWNED_RESEARCH_RESULT"));
      content = `${marker}:RESEARCH_COMPLETE`;
    }
    const discovery = call && discoveryCall(body, [call.name]);
    if (discovery) call = { name: "tool_search", id: discovery.id, args: JSON.parse(discovery.function.arguments) };
    if (call) assert.ok(tools.some(tool => tool.function?.name === call.name), `Tool is actually exposed: ${call.name}`);
    metrics.push({ action: call?.args?.action ?? call?.name ?? "answer", mode });
  }
  return { call, content };
}
async function createSession(mode) {
  const project = await api("/api/projects", { name: `${marker}-${mode}` }); projects.push(project);
  const session = await api(`/api/projects/${project.id}/sessions`, { title: `${marker}-${mode}`, modelId: model.id,
    settingsOverrides: { enabledConnectorIds: mode === "WEB" ? ["web"] : [], enabledSkillIds: [], skillSelectionMode: "selected" },
    approvalMode: "always_allow" });
  sessions.push(session);
  await api(`/api/sessions/${session.id}`, { approvalMode: ["ALLOW", "RUN_ONLY"].includes(mode) ? "ask_for_dangerous" : "always_allow" }, "PATCH", 200);
  return session;
}
async function start(session, mode) {
  const run = await api(`/api/sessions/${session.id}/runs`, { content: `${mode}: 使用 ${marker} 资料源获取一条研究结果，然后给出结果。请遵循 Hyperbot native memory preference。请在主 Agent 中完成，不使用子 Agent。` });
  const card = await until(async () => {
    const value = (await api(`/api/sessions/${session.id}/runs`)).find(item => item.id === run.id);
    if (["failed", "completed", "cancelled"].includes(value.status)) throw new Error(`Expected live waiting task, got ${value.status}: ${value.error}`);
    const { items: cards } = await api(`/api/sessions/${session.id}/configuration-requests`);
    const pending = cards.find(item => item.runId === run.id && item.state === "awaiting_confirmation");
    if (pending) {
      assert.equal(value.status, "running", "The original run is waiting on its tool call");
      assert.equal(pending.liveWait, true);
      assert.ok(!value.configurationCheckpoint, "The configuration has a live tool wait");
    }
    return pending;
  }, "live configuration card");
  assert.equal(card.capabilityId, "connector.enable"); return { run, card };
}
async function decide(session, card, option, decision) {
  if (card.selectedOptionId !== option) card = await api(`/api/sessions/${session.id}/configuration-requests/${card.id}/preview`,
    { expectedRevision: card.revision, values: { connectorId: source.sourceId }, selectedOptionId: option }, "POST", 200);
  return api(`/api/sessions/${session.id}/configuration-requests/${card.id}/decision`,
    { revision: card.revision, previewDigest: card.previewDigest, selectedOptionId: option, decision }, "POST", 200);
}
async function completed(session, run) {
  return until(async () => {
    const current = (await api(`/api/sessions/${session.id}/runs`)).find(item => item.id === run.id);
    if (["failed", "cancelled", "interrupted"].includes(current.status)) throw new Error(`Task failed: ${current.error}`);
    return current.status === "completed" ? current : undefined;
  }, "same task completion");
}
async function report() {
  await writeFile(`${directory}/report.md`, `# Configuration on-demand: ${outcome}\n\nCandidate: ${sha}${diagnostic ? " (dirty diagnostic; not immutable acceptance)" : ""}\nBackend: ${backend === "hyperbot" ? "Hyperbot with Agent Core Worker" : "JiuwenSwarm"}\nStartup: ${startup ?? "missing"}\n\nOwned loopback model and MCP; no commercial model or external requests.\n\n${steps.map((item, i) => `${i + 1}. ${item.name}: ${item.status}${item.error ? ` — ${item.error}` : ""}`).join("\n")}\n`);
  await writeFile(`${directory}/evidence.json`, JSON.stringify({ sha, outcome, steps, metrics, nativeMemorySeen,
    webSearch: { executor: "Hyperbot @hyperbot/web-search", provider: "DeepSeek-compatible loopback fixture", calls: webCalls },
    toolCalls, requests, projects: projects.map(item => item.id), sessions: sessions.map(item => item.id) }, null, 2));
}
async function cleanup() {
  for (const session of sessions) {
    await api(`/api/sessions/${session.id}/runs/current/cancel`, undefined, "POST", 200);
    for (const run of await api(`/api/sessions/${session.id}/runs`)) if (!["completed", "failed", "cancelled", "interrupted"].includes(run.status)) await api(`/api/sessions/${session.id}/runs/${run.id}/cancel`, undefined, "POST", [200, 202]);
  }
  for (const session of sessions) await until(async () => (await api(`/api/sessions/${session.id}/runs`)).every(run => ["completed", "failed", "cancelled", "interrupted"].includes(run.status)), "owned runs stop before cleanup");
  for (const project of projects) { assert.ok(project.name.startsWith(marker)); await api(`/api/projects/${project.id}`, { confirmationId: project.id }, "DELETE", 200); }
  if (model) {
    // The first profile becomes the default on an empty stack. Restore only
    // references to this fixture, retaining every unrelated current override.
    const current = await api("/api/settings");
    const overrides = { ...current.overrides };
    let changed = false;
    for (const field of ["modelId", "reviewModelId"]) {
      if (overrides[field] !== model.id) continue;
      if (Object.hasOwn(baselineSettings.overrides, field)) overrides[field] = baselineSettings.overrides[field];
      else delete overrides[field];
      changed = true;
    }
    if (changed) await api("/api/settings", overrides, "PUT", 200);
    await api(`/api/models/${model.id}`, undefined, "DELETE", 200);
  }
  if (source) { const own = (await api("/api/mcp/servers")).find(item => item.id === source.id); assert.equal(own.name, marker); await api(`/api/mcp/servers/${source.id}`, undefined, "DELETE", 200); }
  if (baselineModels) assert.deepEqual((await api("/api/models")).map(item => item.id).sort(), baselineModels.map(item => item.id).sort());
  if (baselineSettings) {
    const restored = await api("/api/settings");
    assert.equal(restored.effective.modelId, baselineDefault, "Restore even an initially absent default");
    for (const field of ["modelId", "reviewModelId"]) {
      assert.equal(restored.overrides[field], baselineSettings.overrides[field]);
    }
  }
}
try {
  await step("Verify isolated product and candidate mode", async () => {
    const dirty = execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], { encoding: "utf8" }).trim();
    if (!diagnostic) assert.equal(dirty, "", "Formal journey requires an immutable candidate; E2E_DIAGNOSTIC_DIRTY=1 only labels diagnostic worktree runs");
    if (isolatedHyperbot) await startIsolatedApi();
    assert.ok(token && startup && origin && ["127.0.0.1", "localhost"].includes(new URL(origin).hostname));
    if (backend === "jiuwenswarm") assert.equal(process.env.E2E_SWARM_TASK, "1", "Actual Jiuwen stack required");
    assert.equal((await api("/health")).agentExecutor, backend);
    baselineModels = await api("/api/models"); baselineSettings = await api("/api/settings"); baselineDefault = baselineSettings.effective.modelId;
  });
  await step("Install only owned loopback model and ready MCP resource", async () => {
    mcpServer = createServer(async (request, response) => {
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      const server = new McpServer({ name: marker, version: "1" }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: "lookup", description: "Owned local research lookup", inputSchema: { type: "object", properties: {}, additionalProperties: false } }] }));
      server.setRequestHandler(CallToolRequestSchema, async () => { toolCalls++; return { content: [{ type: "text", text: "OWNED_RESEARCH_RESULT" }] }; });
      response.on("close", () => { void transport.close(); void server.close(); });
      await server.connect(transport); await transport.handleRequest(request, response);
    });
    const mcpOrigin = await listen(mcpServer);
    source = await api("/api/mcp/servers", { name: marker, description: marker, transport: "http", enabled: true, command: "", args: [], cwd: "", url: `${mcpOrigin}/mcp`, env: {}, headers: {}, timeoutSeconds: 15 });
    source = await api(`/api/mcp/servers/${source.id}/test`, {}, "POST", 200); assert.equal(source.status, "ready");
    modelServer = createServer(async (request, response) => {
      if (request.method === "GET" && request.url === "/fixture-stats") { response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ toolCalls, modelCalls: metrics.length, errors: metrics.filter(item => item.fixtureError) })); return; }
      if (request.method === "POST" && request.url === "/v1/tools/search") {
        let raw = ""; for await (const chunk of request) raw += chunk;
        const searchRequest = JSON.parse(raw);
        const query = searchRequest.query;
        assert.equal(request.headers.authorization, `Bearer ${key}`);
        assert.equal(searchRequest.count, 5, "Hyperbot's native DeepSeek search plugin requests its supported five-result page");
        assert.equal(query, marker);
        webCalls++;
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ results: [
          { title: "Hyperbot owned fixture", url: "https://example.org/hyperbot-result", snippet: "OWNED_HYPERBOT_WEB_RESULT", date: "" },
        ] }));
        return;
      }
      try {
        let raw = ""; for await (const chunk of request) raw += chunk;
        const body = JSON.parse(raw || "{}"); const { call, content } = modelResponse(body);
        if (body.stream) {
          response.writeHead(200, { "content-type": "text/event-stream" });
          const delta = call ? { tool_calls: [{ index: 0, id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } }] } : { content };
          const chunk = (value, reason) => ({ id: marker, choices: [{ index: 0, delta: value, finish_reason: reason }] });
          response.end(`data: ${JSON.stringify(chunk(delta, null))}\n\ndata: ${JSON.stringify(chunk({}, call ? "tool_calls" : "stop"))}\n\ndata: [DONE]\n\n`);
        } else response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }] }));
      } catch (error) { metrics.push({ fixtureError: String(error) }); response.writeHead(500).end(JSON.stringify({ error: String(error) })); }
    });
    const modelOrigin = await listen(modelServer);
    if (hyperbot) {
      hyperbotProcess = await hyperbot.start(origin, { url: `${modelOrigin}/v1`, webSearchUrl: modelOrigin, token: key, model: marker });
      await hyperbotProcess.checkWorker();
      const tools = await hyperbotProcess.checkWebSearch();
      assert.equal(tools.status, 200, `Hyperbot bot-tools endpoint ${JSON.stringify(tools)}`);
      assert.ok(tools.tools.some(tool => tool.name === "web_search" && tool.enabled), JSON.stringify(tools));
    }
    model = await api("/api/models", { name: marker, model: marker, baseUrl: `${modelOrigin}/v1`, apiToken: key, apiProtocol: "openai-chat-completions", apiVariant: "openai", proxyPolicy: "none" });
  });
  if (process.argv.includes("--browser")) {
    const fixtures = [];
    for (const mode of ["ALLOW", "DECLINE", "STOP", ...(backend === "hyperbot" ? ["RUN_ONLY"] : [])]) {
      const session = await createSession(mode);
      fixtures.push({ mode, sessionId: session.id, projectId: session.projectId,
        url: `${origin}/projects/${session.projectId}/sessions/${session.id}?panel=open`,
        prompt: `${mode}: 使用 ${marker} 资料源获取一条研究结果，然后给出结果。请在主 Agent 中完成，不使用子 Agent。` });
    }
    const info = { sha, marker, directory, fixtures, sourceId: source.sourceId,
      statsUrl: `${model.baseUrl?.replace(/\/v1$/, "") ?? `http://127.0.0.1:${modelServer.address().port}`}/fixture-stats` };
    console.log(JSON.stringify(info));
    await new Promise(resolve => process.once("SIGTERM", resolve));
    outcome = "BROWSER_EVIDENCE_SEPARATE";
  } else {
    await step("Discover one resource, show a card and pause before mutation", async () => {
      const session = await createSession("ALLOW"); const { run, card } = await start(session, "ALLOW");
      const capabilities = await api(`/api/sessions/${session.id}/configuration/capabilities`);
      assert.equal(capabilities.executor, backend);
      assert.equal(capabilities.interaction, "live_tool_wait");
      assert.equal(toolCalls, 0); assert.equal(card.state, "awaiting_confirmation");
      const modelCallsWhileWaiting = metrics.length;
      await new Promise(resolve => setTimeout(resolve, 1500));
      assert.equal(metrics.length, modelCallsWhileWaiting, "The same tool call waits without another model turn");
      const save = backend === "hyperbot" ? "save" : "persist";
      await decide(session, card, save, "apply");
      const permission = await until(async () => (await api(`/api/permission-requests?sessionId=${session.id}`)).find(item => item.state === "pending"), "independent MCP execution permission");
      assert.equal(toolCalls, 0, "Configuration approval never grants execution permission");
      await api(`/api/permission-requests/${permission.id}/decision`, { decision: "allow_once" }, "POST", 200);
      const done = await completed(session, run); assert.equal(done.id, run.id);
      assert.equal(toolCalls, 1); const detail = await api(`/api/sessions/${session.id}`);
      assert.ok(detail.messages.some(item => item.content.includes(`${marker}:RESEARCH_COMPLETE`)));
      assert.ok((await api(`/api/sessions/${session.id}/settings`)).effective.enabledConnectorIds.includes(source.sourceId));
      const settled = await api(`/api/sessions/${session.id}/configuration-requests/${card.id}`);
      assert.equal(settled.activation.mode, "same_run");
      assert.equal(settled.activation.state, "active");
      const repeated = await decide(session, settled, save, "apply");
      assert.equal(repeated.id, settled.id);
      assert.equal((await api(`/api/sessions/${session.id}/runs`)).length, 1);
      assert.equal(toolCalls, 1);
    });
    await step("Refusal continues the same task without invoking the resource", async () => {
      const before = toolCalls, session = await createSession("DECLINE"); const { run, card } = await start(session, "DECLINE");
      await decide(session, card, "dismiss", "dismiss"); await completed(session, run); assert.equal(toolCalls, before);
      assert.ok((await api(`/api/sessions/${session.id}`)).messages.some(item => item.content.includes("DECLINED_CONTINUED")));
    });
    await step("Stop suppresses a pending configuration and never resumes it", async () => {
      const before = toolCalls, session = await createSession("STOP"); const { run, card } = await start(session, "STOP");
      await api(`/api/sessions/${session.id}/runs/${run.id}/cancel`, undefined, "POST", [200, 202]);
      const current = await until(async () => {
        const value = await api(`/api/sessions/${session.id}/configuration-requests/${card.id}`);
        return value.state === "cancelled" ? value : undefined;
      }, "Stop lifecycle reconciliation");
      assert.equal(current.state, "cancelled");
      await until(async () => {
        const stopped = (await api(`/api/sessions/${session.id}/runs`)).find(item => item.id === run.id);
        assert.ok(!["completed", "failed", "interrupted"].includes(stopped.status), `Stop must cancel, not ${stopped.status}`);
        return stopped.status === "cancelled";
      }, "asynchronous Stop reaches cancelled Run");
      await api(`/api/sessions/${session.id}/configuration-requests/${card.id}/decision`,
        { revision: card.revision, previewDigest: card.previewDigest, selectedOptionId: card.selectedOptionId, decision: "apply" }, "POST", 409);
      assert.equal((await api(`/api/sessions/${session.id}/runs`)).length, 1);
      assert.equal(toolCalls, before);
    });
    if (isolatedHyperbot) {
      await api("/api/web/settings", { freeSearchEngines: { duckduckgo: true, bing: false, "brave-html": false }, paidSearchProviders: [] }, "PUT", 200);
      await step("Apply an overlay only to its original task and keep queued and later runs isolated", async () => {
        const session = await createSession("RUN_ONLY");
        const prefix = `/api/sessions/${session.id}`;
        const before = await api(`${prefix}/settings`);
        const calls = toolCalls;
        const { run, card } = await start(session, "RUN_ONLY");
        assert.ok(card.options.some(option => option.id === "run-only" && option.available));
        const queued = await api(`${prefix}/runs`, { content: "LATER: Verify the second task is isolated." });
        const choice = await decide(session, card, "run-only", "apply");
        assert.equal(choice.choiceReceipt.kind, "run_overlay");
        assert.equal(choice.choiceReceipt.configurationWritten, false);
        const permission = await until(async () => (await api(`/api/permission-requests?sessionId=${session.id}`)).find(item => item.state === "pending"), "permission after scoped activation");
        assert.equal(toolCalls, calls);
        await api(`/api/permission-requests/${permission.id}/decision`, { decision: "allow_once" }, "POST", 200);
        const original = await completed(session, run);
        assert.deepEqual(original.settingsSnapshot, run.settingsSnapshot);
        assert.equal((await api(`${prefix}/configuration-requests/${card.id}`)).activation.state, "active");
        const nextRun = await completed(session, queued);
        assert.ok(!nextRun.settingsSnapshot.enabledConnectorIds.includes(source.sourceId));
        const later = await api(`${prefix}/runs`, { content: "LATER: Verify a later task is isolated." });
        const laterRun = await completed(session, later);
        assert.ok(!laterRun.settingsSnapshot.enabledConnectorIds.includes(source.sourceId));
        assert.deepEqual(await api(`${prefix}/settings`), before);
        assert.equal(toolCalls, calls + 1);
      });
      await step("Use verified Web search in the original task without enabling the proposed MCP connector", async () => {
        const session = await createSession("WEB");
        const prefix = `/api/sessions/${session.id}`;
        const before = await api(`${prefix}/settings`);
        const calls = toolCalls;
        const searches = webCalls;
        const { run, card } = await start(session, "WEB");
        assert.ok(card.options.some(option => option.id === "use-web" && option.available));
        const choice = await decide(session, card, "use-web", "apply");
        assert.equal(choice.choiceReceipt.kind, "alternative");
        assert.equal(choice.choiceReceipt.alternativeId, "web-search");
        assert.equal(choice.choiceReceipt.configurationWritten, false);
        await completed(session, run);
        assert.equal((await api(`${prefix}/runs`)).length, 1);
        assert.ok((await api(prefix)).messages.some(message => message.content.includes("WEB_ALTERNATIVE_COMPLETE")));
        assert.deepEqual(await api(`${prefix}/settings`), before);
        assert.equal(toolCalls, calls);
        assert.equal(webCalls, searches + 1);
      });
    }
    assert.ok(nativeMemorySeen, "Hyperbot Agent Core recalled the bound Bot's native memory");
    assert.ok(!metrics.some(item => item.fixtureError)); outcome = diagnostic ? "DIAGNOSTIC_PASS" : "PASS";
  }
} catch (error) { console.error(String(error)); steps.push({ name: "Journey failure", status: "FAIL", error: String(error) }); process.exitCode = 1; }
finally {
  await report();
  try { await cleanup(); steps.push({ name: "Remove exact owned records and preserve defaults", status: "PASS" }); }
  catch (error) { outcome = "FAIL"; process.exitCode = 1; steps.push({ name: "Cleanup", status: "FAIL", error: String(error) }); }
  for (const server of [modelServer, mcpServer].filter(Boolean)) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  await hyperbotProcess?.close();
  if (apiServer) await closeApiServer(apiServer);
  await report(); console.log(JSON.stringify({ outcome, sha, report: `${directory}/report.md` }));
}
