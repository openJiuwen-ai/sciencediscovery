// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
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

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { RefStore, VersionStore } from "@sciencediscovery/cas";
import { createMainAgentProfile, createSubagentProfile, DEFAULT_SUBAGENT_MAX_TURNS, type AgentEvent, type AgentHistoryMessage } from "@sciencediscovery/orchestration";
import { effectivePermissionWaitMs, MAX_SHELL_FOREGROUND_WAIT_MS, PermissionWaitExpiredError, setModelCatalogSnapshot } from "@sciencediscovery/schema";
import type { ExternalPermissionWait, PermissionRequest } from "@sciencediscovery/schema";
import { registerVisionImage, workspaceRulesForTool } from "@sciencediscovery/workspace";

import { createAnalysisDispatcher, WorkflowDispatchBlocked } from "./analysis-dispatch.js";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { configuredAgentExecutor, createAgentRun } from "./create-agent-run.js";
import { ExternalAgentTrajectory } from "./external-agent-trajectory.js";
import { createHyperbotAgentFactory, hyperbotConfigFromEnv, hyperbotFetchResult, hyperbotWebSearchAvailable } from "./hyperbot-agent.js";
import { handleHyperbotModelGateway } from "./hyperbot-model-gateway.js";
import { describeWithRules, NativeSkillReads, prepareHyperbotTools } from "./hyperbot-tools.js";
import { composeSystemPrompt, formatRunContract } from "../native-agent/index.js";
import { configureApiLogging } from "../logging.js";
import { waitForPermissionDecision } from "../permissions/index.js";
import { timeoutFailure } from "../timeouts/index.js";
import type { SessionStore } from "../store.js";
import type { AgentStateSnapshot, ContextAssemblyRecord, ModelContextSnapshot } from "../native-agent/versioning.js";
import type { TrajectoryStep } from "@sciencediscovery/cas";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "arch:amd64", "arch:arm64"] });
const token = "science-hyperbot-fixture-token";
/** The human owner token the Bot-action bridge needs for its inbox. */
const ownerToken = "science-hyperbot-owner-fixture-token";

test("Hyperbot fixed mode refuses a tool ceiling it cannot enforce before submitting work", async context => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-fixed-tool-policy-"));
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const unused = async () => { throw new Error("unexpected tool execution"); };
  const handle = createHyperbotAgentFactory({ url: new URL("http://127.0.0.1:1"), token, mode: "fixed", model: "fixture", modelRoute: "fixture" })({
    config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir }, sessionId: "fixed-tool-policy", workspaceRoot: dataDir,
    versioning: { agentId: "main", trajectoryId: "fixed-tool-policy", requestExecutionId: "fixed-tool-policy" },
    enabledConnectorIds: [], toolPolicy: { allowed: ["mcp__signoff__check"] }, executePython: unused, executeShell: unused,
  });
  await assert.rejects(handle.execute("Check the report"), /tool allowlists require its model gateway/);
});

test("native Skill completion requires every page and does not accept failed or resource reads", () => {
  const loaded: string[] = [];
  const reads = new NativeSkillReads(name => loaded.push(name));
  reads.observe("failed", "read_skill", { name: "skill-creator" }, "Denied", "denied");
  reads.observe("resource", "read_skill", { name: "skill-creator", path: "scripts/helper.py" }, "print('resource')", "complete");
  assert.deepEqual(loaded, []);
  reads.observe("root", "read_skill", { name: "skill-creator" }, JSON.stringify({
    status: "partial", result_id: "skill-result", text: "first page", next_offset: 12000,
  }));
  assert.match(reads.continuation() ?? "", /"offset":12000/);
  assert.equal(reads.allows("run_shell"), false);
  assert.equal(reads.allows("execution_cancel"), true, "incomplete instructions must not block management of existing work");
  reads.observe("skipped-page", "read_tool_result", { result_id: "skill-result", offset: 24000 }, JSON.stringify({
    result_id: "skill-result", text: "last page", next_offset: null,
  }));
  assert.deepEqual(loaded, [], "reading the last page without its predecessor is not a complete load");
  reads.observe("middle", "read_tool_result", { result_id: "skill-result", offset: 12000 }, JSON.stringify({
    result_id: "skill-result", text: "second page", next_offset: 24000,
  }));
  assert.match(reads.continuation() ?? "", /"offset":24000/);
  reads.observe("last", "read_tool_result", { result_id: "skill-result", offset: 24000 }, JSON.stringify({
    result_id: "skill-result", text: "last page", next_offset: null,
  }));
  assert.deepEqual(loaded, ["skill-creator"]);
  assert.equal(reads.continuation(), undefined);
  reads.observe("root", "read_skill", { name: "skill-creator" }, JSON.stringify({
    status: "partial", result_id: "skill-result", text: "first page", next_offset: 12000,
  }));
  assert.equal(reads.continuation(), undefined, "history replay must not reopen a completed read");
  reads.observe("inline", "read_skill", { name: "code-engineer" }, "Complete inline Skill instructions.", "complete");
  assert.deepEqual(loaded, ["skill-creator", "code-engineer"]);
});

test("failed Skill continuations release the gate without marking the Skill loaded", () => {
  for (const output of ["The result is no longer available.", JSON.stringify({ status: "error" }),
    JSON.stringify({ result_id: "other-result", text: "wrong result", next_offset: null })]) {
    const loaded: string[] = [];
    const reads = new NativeSkillReads(name => loaded.push(name));
    reads.observe("root", "read_skill", { name: "literature-searcher" }, JSON.stringify({
      status: "partial", result_id: "result", text: "first page", next_offset: 12000,
    }));
    reads.observe("failed", "read_tool_result", { result_id: "result", offset: 12000 }, output);
    assert.equal(reads.continuation(), undefined);
    assert.deepEqual(loaded, []);
  }
});

test("an unanswered first-page read_skill is named in the continuation instead of an empty list", () => {
  const loaded: string[] = [];
  const reads = new NativeSkillReads(name => loaded.push(name));
  const pending = (text: string | undefined) => text?.slice(text.indexOf("Pending reads: ") + "Pending reads: ".length);
  // Two Skill loads were proposed in the same model turn as other work, and
  // neither native reply has arrived when that work reaches the bridge.
  reads.start("brief", "read_skill", { name: "life-science-evidence-brief" });
  reads.start("writer", "read_skill", { name: "report-writer" });
  assert.equal(reads.allows("run_shell"), false);
  assert.equal(reads.continuation(),
    "Skill instructions are incomplete. Wait for any pending read_skill reply, then continue with native read_tool_result until next_offset is null before other work. Do not reload the first page. Pending reads: "
    + '[{"name":"life-science-evidence-brief","waiting_for":"read_skill"},{"name":"report-writer","waiting_for":"read_skill"}]');
  reads.observe("writer", "read_skill", { name: "report-writer" }, "Complete inline Skill instructions.", "complete");
  assert.equal(pending(reads.continuation()), '[{"name":"life-science-evidence-brief","waiting_for":"read_skill"}]');
  // The first page has arrived: what remains is a page read_tool_result can fetch.
  reads.observe("brief", "read_skill", { name: "life-science-evidence-brief" }, JSON.stringify({
    status: "partial", result_id: "brief-pages", text: "first page", next_offset: 12000,
  }));
  assert.equal(pending(reads.continuation()), '[{"name":"life-science-evidence-brief","result_id":"brief-pages","offset":12000}]');
  assert.deepEqual(loaded, ["report-writer"]);
});

test("partial native Skill reads block host work until complete without invoking another loader", async context => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-skill-pages-"));
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  let executions = 0;
  const tools = await prepareHyperbotTools({
    config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir }, enabledConnectorIds: [], sessionId: "skill-pages", workspaceRoot: dataDir,
    executePython: async () => { throw new Error("unused"); }, executeShell: async () => { throw new Error("unused"); },
    mcpTools: [{ name: "mcp__fixture__lookup", displayName: "Lookup", description: "Lookup evidence", inputSchema: { type: "object", properties: {} },
      sourceId: "fixture", toolId: "lookup", routing: { keywords: [], mode: "off", priority: 0 },
      execute: async () => { executions += 1; return { content: [{ type: "text", text: "evidence" }] }; } }],
  }, new AbortController().signal, () => {});
  assert.ok(tools);
  context.after(() => tools.dispose());
  const call = { callId: "lookup", modelToolCallId: "lookup", name: "mcp__fixture__lookup", parameters: {} };
  tools.nativeSkillReads.start("root", "read_skill", { name: "literature-searcher" });
  assert.equal((await tools.execute(call)).ok, false, "same-batch work waits for the initial native Skill reply too");
  tools.nativeSkillReads.observe("root", "read_skill", { name: "literature-searcher" }, JSON.stringify({
    status: "partial", result_id: "native-result", text: "first page", next_offset: 12000,
  }));
  const blocked = await tools.execute(call);
  assert.equal(blocked.ok, false);
  assert.match(blocked.content, /read_tool_result/);
  assert.equal(executions, 0);
  tools.nativeSkillReads.observe("last", "read_tool_result", { result_id: "native-result", offset: 12000 }, JSON.stringify({
    result_id: "native-result", text: "last page", next_offset: null,
  }));
  // The normal discovery gate may disclose a deferred tool before its first execution.
  await tools.execute(call);
  if (!executions) await tools.execute({ ...call, callId: "retry", modelToolCallId: "retry" });
  assert.equal(executions, 1);
});

for (const [vision, expected] of [[false, false], [true, true], [undefined, true]] as const) {
  test(`Hyperbot advertises and enforces model image support with vision=${vision}`, async context => {
    const dataDir = await mkdtemp(join(tmpdir(), "sd-hyperbot-vision-"));
    const workspaceRoot = join(dataDir, "workspace");
    await mkdir(workspaceRoot);
    context.after(() => rm(dataDir, { recursive: true, force: true }));
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const path = join(workspaceRoot, "photo.png");
    await writeFile(path, Buffer.from(png, "base64"));
    const marker = await registerVisionImage(path);
    assert.ok(marker);
    const gatewayToken = randomUUID();
    let base: URL;
    let externalId = "";
    let acceptsImages: boolean | undefined;
    let state = "queued";
    const execution = () => ({ externalId, run: { id: "host-run", state, output: state === "succeeded" ? "Done" : null } });
    const upstream: string[] = [];
    const rejected: Array<{ status: number; body: string }> = [];
    let followUpStatus: number | undefined;
    const gateway = (messages: unknown[]) => fetch(new URL(`/internal/hyperbot-model/${externalId}/v1/chat/completions`, base), {
      method: "POST", headers: { authorization: `Bearer ${gatewayToken}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "fixture", messages, stream: true }),
    });
    const server = createServer(async (request, response) => {
      const url = new URL(request.url ?? "/", base);
      if (await handleHyperbotModelGateway(request, response, url)) return;
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      if (url.pathname === "/provider/chat/completions") {
        upstream.push(Buffer.concat(chunks).toString());
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end('data: {"choices":[{"delta":{"content":"Done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
      } else if (url.pathname === "/v1/host-executions") {
        const submission = JSON.parse(Buffer.concat(chunks).toString());
        externalId = submission.externalId;
        acceptsImages = submission.model.acceptsImages;
        response.writeHead(202).end(JSON.stringify(execution()));
      } else if (url.pathname.endsWith("/events")) {
        if (!expected) {
          const url = `data:image/png;base64,${png}`;
          for (const part of [{ type: "image_url", image_url: { url } }, { type: "image", url }]) {
            const direct = await gateway([{ role: "user", content: [part] }]);
            rejected.push({ status: direct.status, body: await direct.text() });
          }
        }
        const result = await gateway([
          { role: "user", content: "Inspect photo.png" },
          { role: "assistant", content: "", tool_calls: [
            { id: "read", type: "function", function: { name: "read_file", arguments: '{"path":"photo.png"}' } },
          ] },
          { role: "tool", tool_call_id: "read", content: `Photo text\n${marker}` },
        ]);
        followUpStatus = result.status;
        await result.text();
        state = "succeeded";
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(`id: 1\ndata: ${JSON.stringify({ id: 1, runId: "host-run", attempt: 0, type: "run.state_changed", state })}\n\n`);
      } else response.end(JSON.stringify(execution()));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
    context.after(() => new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); }));
    const unused = async () => { throw new Error("local tools were invoked"); };
    const handle = createHyperbotAgentFactory({ url: base, token, modelRoute: "science-gateway", mode: "gateway", gatewayToken })({
      config: { baseUrl: new URL("provider", base).href, model: "fixture", dataDir, vision },
      enabledConnectorIds: [], sessionId: "vision", workspaceRoot, runTimeoutMs: 8000,
      versioning: { agentId: "main", trajectoryId: "vision", requestExecutionId: "vision-request" },
      executePython: unused, executeShell: unused,
    });
    await handle.execute("Inspect photo.png");
    assert.equal(acceptsImages, expected);
    assert.equal(followUpStatus, 200);
    assert.equal(rejected.length, expected ? 0 : 2);
    for (const rejection of rejected) {
      assert.equal(rejection.status, 400);
      assert.match(rejection.body, /unsupported_image_input/);
    }
    assert.equal(upstream.length, 1);
    const [body] = upstream;
    assert.ok(body);
    assert.match(body, /Photo text/);
    assert.doesNotMatch(body, /sd-vision-image/);
    assert.equal(body.includes('"image_url"'), expected);
    assert.equal(body.includes(png), expected);
    if (!expected) assert.match(body, /does not support image input/);
  });
}

test("gateway keeps native Skill continuations visible and reopens normal tools on the final page", async context => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-skill-gateway-"));
  const workspaceRoot = join(dataDir, "workspace");
  await mkdir(workspaceRoot);
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const gatewayToken = randomUUID();
  const loaded = new Set<string>();
  const names = ["read_skill", "read_tool_result", "tool_search", "run_shell"];
  const nativeTools = names.map(name => ({ type: "function", function: { name, description: name, parameters: { type: "object", properties: {} } } }));
  const calls = [
    { id: "skill-root", name: "read_skill", args: { name: "literature-searcher" }, output: { status: "partial", result_id: "pages", text: "page one", next_offset: 12000 } },
    { id: "skill-middle", name: "read_tool_result", args: { result_id: "pages", offset: 12000 }, output: { result_id: "pages", text: "page two", next_offset: 24000 } },
    { id: "skill-last", name: "read_tool_result", args: { result_id: "pages", offset: 24000 }, output: { result_id: "pages", text: "page three", next_offset: null } },
  ];
  let base: URL;
  let externalId = "";
  let state = "queued";
  let modelCalls = 0;
  const execution = () => ({ externalId, run: { id: "host-run", state, output: state === "succeeded" ? "Done." : null } });
  const wireCall = (call: typeof calls[number]) => ({ id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } });
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", base);
      if (await handleHyperbotModelGateway(request, response, url)) return;
      if (url.pathname === "/provider/chat/completions") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        const visible = body.tools.map((tool: { function: { name: string } }) => tool.function.name);
        assert.deepEqual(visible, modelCalls === 1 || modelCalls === 2 ? ["read_tool_result", "tool_search"] : names);
        assert.equal(loaded.has("literature-searcher"), modelCalls === 3);
        const call = calls[modelCalls++];
        response.writeHead(200, { "content-type": "text/event-stream" });
        const delta = call ? { tool_calls: [{ index: 0, ...wireCall(call) }] } : { content: "Done." };
        response.write(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`);
        response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: call ? "tool_calls" : "stop" }] })}\n\n`);
        response.end("data: [DONE]\n\n");
      } else if (url.pathname === "/v1/host-executions") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        ({ externalId } = JSON.parse(Buffer.concat(chunks).toString()));
        response.writeHead(202).end(JSON.stringify(execution()));
      } else if (url.pathname.endsWith("/events")) {
        const history: unknown[] = [{ role: "user", content: "Load the research Skill." }];
        for (let i = 0; i <= calls.length; i += 1) {
          const result = await fetch(new URL(`/internal/hyperbot-model/${externalId}/v1/chat/completions`, base), {
            method: "POST", headers: { authorization: `Bearer ${gatewayToken}`, "content-type": "application/json" },
            body: JSON.stringify({ model: "fixture", messages: [{ role: "system", content: "Fixture" }, ...history], tools: nativeTools, stream: true }),
            signal: AbortSignal.timeout(6000),
          });
          assert.equal(result.status, 200);
          assert.match(await result.text(), /data: \[DONE\]/);
          const call = calls[i];
          if (call) history.push({ role: "assistant", content: "", tool_calls: [wireCall(call)] },
            { role: "tool", tool_call_id: call.id, content: JSON.stringify(call.output) });
        }
        state = "succeeded";
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(`id: 1\ndata: ${JSON.stringify({ id: 1, runId: "host-run", attempt: 0, type: "run.state_changed", state })}\n\n`);
      } else response.end(JSON.stringify(execution()));
    })().catch(error => { if (!response.headersSent) response.writeHead(500); response.end(String(error)); });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  context.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const unused = async () => { throw new Error("unexpected host execution"); };
  const handle = createHyperbotAgentFactory({ url: base, token, modelRoute: "science-gateway", mode: "gateway", gatewayToken,
    toolCatalog: { id: "science-tools", version: "1" } })({
    config: { baseUrl: new URL("provider", base).href, model: "fixture", dataDir },
    enabledConnectorIds: [], sessionId: "skill-gateway", workspaceRoot, runTimeoutMs: 8000,
    versioning: { agentId: "main", trajectoryId: "skill-gateway", requestExecutionId: "skill-gateway-request" },
    loadedSkillIds: loaded, executePython: unused, executeShell: unused,
  });
  await handle.execute("Load the research Skill.");
  assert.equal(modelCalls, 4);
  assert.deepEqual([...loaded], ["literature-searcher"]);
});

test("Hyperbot records the final input checkpoint without scanning a discarded before-state", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "sd-hyperbot-input-state-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const workspaceRoot = join(root, "workspace");
  const dataDir = join(root, "data");
  await mkdir(workspaceRoot);
  await writeFile(join(workspaceRoot, "input.txt"), "first input");
  const trajectory = new ExternalAgentTrajectory({
    config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir },
    sessionId: "input-state", workspaceRoot, enabledConnectorIds: [],
    executePython: async () => { throw new Error("unused"); },
    executeShell: async () => { throw new Error("unused"); },
    versioning: { agentId: "main", trajectoryId: "input-state", requestExecutionId: "request" },
  }, "hyperbot");
  await trajectory.start({});
  const scans = context.mock.method(VersionStore.prototype, "putWorkspaceFile");
  const store = new VersionStore(dataDir);
  let refs: RefStore | undefined;
  try {
    const signal = new AbortController().signal;
    const input = { history: [], systemPrompt: "fixture", tools: [] };
    trajectory.useStateProviders({ providers: [], scope: "main", signal });
    await trajectory.modelRequest(input);
    assert.equal(scans.mock.callCount(), 1, "the scoped workspace provider hashes once under its exclusive lease");

    await writeFile(join(workspaceRoot, "input.txt"), "second input");
    trajectory.useStateProviders({
      providers: [{ id: "failing", async capture() { throw new Error("fixture capture failure"); } }],
      scope: "main", signal,
    });
    await trajectory.modelRequest(input);
    assert.equal(scans.mock.callCount(), 3, "a failed checkpoint still captures a fresh before-state");

    refs = await RefStore.open(store);
    const first = (await store.readRecord<ContextAssemblyRecord>(refs.head("attempts/input-state/0")!)).value;
    const second = (await store.readRecord<ContextAssemblyRecord>(refs.head("attempts/input-state/1")!)).value;
    const firstState = (await store.readRecord<AgentStateSnapshot>(first.state)).value;
    const secondState = (await store.readRecord<AgentStateSnapshot>(second.state)).value;
    assert.ok(first.checkpoint);
    assert.deepEqual(first.checkpoint, firstState.checkpoint);
    assert.deepEqual(first.checkpoint.components.find(component => component.id === "workspace")?.value, firstState.workspace);
    assert.equal(second.checkpoint, undefined);
    assert.equal(secondState.checkpoint, undefined);
    assert.notEqual(firstState.workspace.digest, secondState.workspace.digest);
    assert.deepEqual((await store.readRecord<ModelContextSnapshot<typeof input>>(second.modelContext)).value.input, input);
  } finally {
    refs?.close();
    await trajectory.finish();
  }
});

test("adjacent external turns share a fresh workspace checkpoint without reusing it across writes", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "sd-boundary-snapshot-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const workspaceRoot = join(root, "workspace");
  const dataDir = join(root, "data");
  await mkdir(workspaceRoot);
  await writeFile(join(workspaceRoot, "result.txt"), "first");
  const trajectory = new ExternalAgentTrajectory({
    config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir },
    sessionId: "boundary", workspaceRoot, enabledConnectorIds: [],
    executePython: async () => { throw new Error("unused"); },
    executeShell: async () => { throw new Error("unused"); },
    versioning: { agentId: "main", trajectoryId: "boundary", requestExecutionId: "request" },
  }, "hyperbot");
  await trajectory.start({});
  const scans = context.mock.method(VersionStore.prototype, "putWorkspaceFile");
  trajectory.useStateProviders({ providers: [], scope: "main", signal: new AbortController().signal });
  const input = { history: [], systemPrompt: "fixture", tools: [] };
  const store = new VersionStore(dataDir);
  const refs = await RefStore.open(store);
  try {
    await trajectory.modelRequest(input);
    await trajectory.modelCompleted({ assistantMessage: { role: "assistant", content: "working" }, toolCalls: [] }, []);
    await writeFile(join(workspaceRoot, "result.txt"), "other"); // Same size, new bytes.
    await trajectory.modelRequest(input);
    assert.equal(scans.mock.callCount(), 2, "one full verified workspace scan per boundary, no double-scan or third after-state scan");
    const step = (await store.readRecord<TrajectoryStep>(refs.head("agents/main/head")!)).value;
    const after = (await store.readRecord<AgentStateSnapshot>(step.after)).value;
    const next = (await store.readRecord<ContextAssemblyRecord>(refs.head("attempts/boundary/1")!)).value;
    const before = (await store.readRecord<AgentStateSnapshot>(next.state)).value;
    const initial = (await store.readRecord<AgentStateSnapshot>(step.before)).value;
    assert.deepEqual(after.workspace, before.workspace);
    assert.notEqual(initial.workspace.digest, before.workspace.digest, "a later boundary still hashes new bytes");
  } finally {
    refs.close();
    await trajectory.finish();
  }
});

test("native composeSystemPrompt still embeds the SD skill catalog", () => {
  const composed = composeSystemPrompt(
    { config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir: "/tmp" }, sessionId: "native", workspaceRoot: "/tmp" } as never,
    new Set(["read_skill"]),
    [{
      id: "labels", version: "1", revision: 1, description: "Native catalog fixture", content: "body",
      hash: "c".repeat(64), packagePath: "$SCIENCEDISCOVERY_SKILLS_DIR/labels", resources: [],
      readResource: () => { throw new Error("unused"); },
    }],
  );
  assert.match(composed.systemPrompt, /<available_skills>/);
  assert.match(composed.systemPrompt, /package_path/);
  assert.match(composed.systemPrompt, /Native catalog fixture/);
});

test("native fetch replies become graph-ready page bodies", () => {
  const receipt = { status: "ok", evidence: { kind: "body", observed: 1, new: 1 },
    untrustedPage: { url: "https://example.org/page", title: "Example", text: "Page body.", truncated: false } };
  const page = JSON.stringify(receipt);
  const expected = { kind: "fetch", toolName: "fetch_webpage", url: "https://example.org/page", content: "Page body." };
  assert.deepEqual(hyperbotFetchResult("fetch_webpage", { url: "https://example.org/page" }, page), expected);
  // Long replies arrive wrapped with the receipt in `text`; it may be complete or cut.
  assert.deepEqual(hyperbotFetchResult("fetch_webpage", { url: "https://example.org/page" },
    JSON.stringify({ status: "partial", result_id: "result-1", text: page, next_offset: 3000 })), expected);
  const cut = '{"status":"ok","untrustedPage":{"url":"https://example.org/page","title":"Example","text":"Page body cut here';
  assert.deepEqual(hyperbotFetchResult("fetch_webpage", { url: "https://example.org/page" },
    JSON.stringify({ status: "partial", result_id: "result-2", text: cut, next_offset: 3000 })),
  { ...expected, content: "Page body cut here" });
  assert.equal(hyperbotFetchResult("web_search", { url: "https://example.org/page" }, page), undefined,
    "only a page fetch carries a body");
  assert.equal(hyperbotFetchResult("fetch_webpage", {}, page), undefined, "the requested URL is required");
  assert.equal(hyperbotFetchResult("fetch_webpage", { url: "https://example.org/page" },
    JSON.stringify({ status: "unavailable", reason: "reader_error" })), undefined,
  "an unavailable page has no body to record");
  assert.equal(hyperbotFetchResult("fetch_webpage", { url: "https://example.org/page" },
    JSON.stringify({ status: "partial", text: JSON.stringify({ status: "unavailable", reason: "timeout" }) })), undefined);
  assert.equal(hyperbotFetchResult("fetch_webpage", { url: "https://example.org/page" },
    JSON.stringify({ pages: [{ requestedUrl: "https://example.org/page", status: "ok", truncated: false }] })), undefined,
  "batch replies keep bodies in a task artifact");
  assert.equal(hyperbotFetchResult("fetch_webpage", { url: "https://example.org/page" }, "not json"), undefined);
  // Window-pressure offloading prunes the middle and appends a footer, breaking JSON.parse.
  const pruned = '{"status":"ok","evidence":{"kind":"body","observed":1,"new":1},"reused":false,"remainingPages":9,'
    + '"untrustedPage":{"url":"https://example.org/page","title":"Example","text":"Head body.'
    + '\n\n[... Hyperbot tool result middle pruned for window capacity ...]\n\nTail body.","truncated":true}}'
    + "\n[Hyperbot offloaded the remainder of this read-only `fetch_webpage` result to free window capacity. Re-run the tool if the full text is still required.]";
  assert.deepEqual(hyperbotFetchResult("fetch_webpage", { url: "https://example.org/page" }, pruned), {
    ...expected,
    content: "Head body.\n\n[... Hyperbot tool result middle pruned for window capacity ...]\n\nTail body.",
  });
  assert.deepEqual(hyperbotFetchResult("fetch_webpage", { url: "https://example.org/page" },
    JSON.stringify({ status: "offloaded", tool: "fetch_webpage", result_id: "result-3", preview: page, note: "dropped" })),
  expected);
  assert.equal(hyperbotFetchResult("fetch_webpage", { url: "https://example.org/page" },
    '{"status":"unavailable","reason":"http_status","httpStatus":403,"untrustedPage":null}'
    + "\n[Hyperbot offloaded the remainder of this read-only `fetch_webpage` result to free window capacity.]"),
  undefined);
});

test("Hyperbot replaces a host web tool only when the Bot has the native equivalent", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-web-tools-"));
  const unused = async () => { throw new Error("this test only assembles tools"); };
  const options = {
    config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir },
    enabledConnectorIds: ["web"], sessionId: "web", workspaceRoot: dataDir,
    executeShell: unused, executePython: unused, webFetch: unused, webSearch: unused, readArtifact: unused,
  };
  try {
    // A native grant replaces the host tool. Without that native grant (an empty
    // or partially granted Bot, or a failed grant read) the product web tool is
    // the only one the model can call, so it must stay in the submitted catalog.
    const grants: ReadonlyArray<{ names: string[]; nativeSearch: boolean; nativeReader: boolean }> = [
      { names: ["web_search"], nativeSearch: true, nativeReader: false },
      { names: ["web_search", "fetch_webpage"], nativeSearch: true, nativeReader: true },
      { names: [], nativeSearch: false, nativeReader: false },
      { names: ["fetch_webpage"], nativeSearch: false, nativeReader: true },
    ];
    for (const { names, nativeSearch, nativeReader } of grants) {
      const tools = await prepareHyperbotTools(options, new AbortController().signal,
        () => {}, undefined, new Set(names));
      try {
        assert.ok(tools.catalog.length > 0);
        const byName = Object.fromEntries(tools.catalog.map(tool => [tool.name, tool.discover]));
        for (const name of ["run_shell", "list_files", "read_file", "task", "read_tool_output"]) {
          if (name in byName) assert.equal(byName[name], undefined, `${name} should be first-turn eager`);
        }
        for (const name of ["run_npu_job", "paper_extract_pdf", "timer_create", "create_skill", "check_runner", "wait_for_runner"]) {
          if (name in byName) assert.equal(byName[name], true, `${name} should stay behind tool_search`);
        }
        assert.ok(tools.catalog.some(tool => tool.discover !== true), "everyday tools omit discover");
        assert.equal(tools.catalog.some(tool => tool.name === "tool_search"), false);
        assert.ok("read_project_artifact" in byName);
        assert.ok(!("read_artifact" in byName));
        assert.ok(tools.catalog.every((tool) => tool.description.length <= 5_000), "every description fits Hyperbot's limit");
        const eager = new Set(tools.catalog.filter((tool) => !tool.discover).map((tool) => tool.name));
        for (const spec of tools.catalog.filter((tool) => tool.discover)) {
          for (const rule of workspaceRulesForTool(spec.name, eager)) {
            assert.ok(spec.description.includes(rule.replace(/\bread_artifact\b/g, "read_project_artifact")),
              `${spec.name} carries its rule in the description`);
            assert.ok(!tools.systemPrompt.includes(rule), `${spec.name} rule stays out of the fixed prompt`);
          }
        }
        // The rules-only filter is in effect: a hidden tool's rule is gone while
        // the default role sentences survive.
        assert.doesNotMatch(tools.systemPrompt, /Use timer_create\/list\/cancel for reminders/);
        assert.match(tools.systemPrompt, /use a scientific execution tool to save useful tables or figures/);
        assert.match(tools.systemPrompt, /Hyperbot's tool_search/);
        assert.match(tools.systemPrompt, /list:all/);
        assert.doesNotMatch(tools.systemPrompt, /Deferred tools: their schemas are not loaded yet\./);
        assert.match(tools.systemPrompt, /never pass their IDs to read_tool_output/);
        assert.match(tools.systemPrompt, /After retrieval_budget_exhausted, stop fetching/);
        assert.match(tools.systemPrompt, /Each fetch receipt reports remainingPages/);
        assert.match(tools.systemPrompt, /If fetch_webpage returns retryable:false, do not repeat that URL/);
        assert.doesNotMatch(tools.systemPrompt, /download_public_file/);
        assert.match(tools.systemPrompt, /source_paper_link only resolves a Paper already in the graph/);
        assert.equal(tools.catalog.some(tool => tool.name === "web_fetch"), !nativeReader);
        assert.equal(tools.catalog.some(tool => tool.name === "web_search"), !nativeSearch,
          nativeSearch
            ? "a native web_search replaces the host search tool"
            : "without a native web_search the host search tool stays submitted");
        const search = tools.catalog.find(tool => tool.name === "web_search");
        if (!nativeSearch) {
          assert.ok(search, "the host web_search spec is submitted");
          if (nativeReader) {
            assert.doesNotMatch(search.description, /\bweb_fetch\b/, "the description never names a tool the catalog omits");
            assert.match(search.description, /fetch_webpage/);
          } else {
            assert.match(search.description, /\bweb_fetch\b/, "the host page reader is still offered");
          }
        }
        // The fixed prompt names only the receipts Hyperbot itself produces.
        const nativeResults = /Hyperbot native tool results \(([^)]*)\)/.exec(tools.systemPrompt)?.[1];
        assert.ok(nativeResults, "the prompt states which results are Hyperbot receipts");
        assert.equal(nativeResults.includes("web_search"), nativeSearch);
        assert.equal(nativeResults.includes("fetch_webpage"), nativeReader);
        assert.match(nativeResults, /read_tool_result/);
        if (nativeSearch) assert.match(tools.systemPrompt, /A routine lookup belongs in the main conversation/);
        else assert.doesNotMatch(tools.systemPrompt, /A routine lookup belongs in the main conversation/);
        if (nativeReader) {
          assert.match(tools.systemPrompt, /Use fetch_webpage for public page text/);
          // Only when the Bot also owns search is no host web tool left to carry
          // the web rule that names web_fetch in the fixed prompt.
          if (nativeSearch) assert.doesNotMatch(tools.systemPrompt, /\bweb_fetch\b/);
        }
      } finally { await tools.dispose(); }
    }
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("a failed native web-tool grant read is visible and falls back to the host tools", async () => {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
  try {
    const available = await hyperbotWebSearchAvailable({
      url: new URL("https://hyperbot.example/"), token, botId: "bot-fixture",
      modelRoute: "fixture", mode: "fixed", model: "fixture",
    }, async () => { throw new TypeError("fetch failed"); });
    assert.equal(available, false);
    assert.equal(warnings.length, 1, "one grant-read failure is logged once");
    assert.match(warnings[0]!, /\[hyperbot-agent\] could not read the Bot's native web tools/);
    assert.match(warnings[0]!, /botId=bot-fixture/);
    assert.doesNotMatch(warnings[0]!, new RegExp(token), "the application token never reaches the log");
  } finally { console.warn = original; }
});

test("deferred tool descriptions carry their rules within Hyperbot's description limit", () => {
  const rules = workspaceRulesForTool("timer_create");
  assert.ok(rules.length > 0);
  const composed = describeWithRules("Schedule a reminder.", rules);
  assert.ok(composed.startsWith("Schedule a reminder."));
  for (const rule of rules) assert.ok(composed.includes(rule));
  assert.ok(composed.length <= 5_000);
  // Whole rules only: one that would overflow the submission limit is skipped.
  assert.equal(describeWithRules("x".repeat(4_990), ["y".repeat(20)]), "x".repeat(4_990));
  assert.equal(describeWithRules("d", []), "d");
});

test("Hyperbot host catalog drops SD read_skill so native Skills own the name", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-skill-read-"));
  const content = "A label field is UTF-8. ".repeat(450) + "End of format.";
  const resource = { path: "format.md", kind: "reference" as const, size: Buffer.byteLength(content), hash: "b".repeat(64) };
  const instructions = "Convert the supplied labels using format.md.";
  const unused = async () => { throw new Error("this skill only reads resources"); };
  try {
    const tools = await prepareHyperbotTools({
      config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir },
      enabledConnectorIds: [], sessionId: "labels", workspaceRoot: dataDir,
      executeShell: unused, executePython: unused,
      skills: [{
        id: "labels", version: "2", revision: 2, description: "Convert labels", content: instructions,
        hash: "a".repeat(64), resources: [resource], readResource: (path) => {
          assert.equal(path, resource.path);
          return { ...resource, content, revision: 2, skillId: "labels" };
        },
      }],
    }, new AbortController().signal, () => {});
    try {
      assert.ok(!tools.catalog.some(tool => tool.name === "task"));
      assert.equal(tools.catalog.some(tool => tool.name === "read_skill"), false);
      assert.equal(tools.catalog.some(tool => tool.name === "read_skill_resource"), false);
      assert.doesNotMatch(tools.systemPrompt, /load each .* before starting/i);
      assert.ok(!tools.systemPrompt.includes(instructions));
      assert.match(tools.systemPrompt, /Load Skill instructions only with Hyperbot's read_skill/);
      assert.match(tools.systemPrompt, /Never load a Skill via read_file, run_shell, cat/);
      assert.doesNotMatch(tools.systemPrompt, /SKILL\.md with read_file/);
      // Host executions cannot offer bot-memory tools (no conversationId); do not advertise them.
      assert.doesNotMatch(tools.systemPrompt, /search_bot_memory|propose_bot_memory|revise_bot_memory/);
      // SD skill catalog must not be injected into Hyperbot protectedInstructions.
      assert.doesNotMatch(tools.systemPrompt, /<available_skills>|package_path|package_hash/);
      const shell = tools.catalog.find(tool => tool.name === "run_shell");
      if (shell) {
        assert.doesNotMatch(String(shell.description), /Skill scripts may use \$SCIENCEDISCOVERY_SKILLS_DIR/);
        assert.doesNotMatch(String(shell.description), /Skill package script/);
      }
      assert.doesNotMatch(tools.systemPrompt, /Built-in research specialists available for delegation/);
      await assert.rejects(
        () => tools.execute({ callId: "read1", modelToolCallId: "read1", name: "read_skill", parameters: { skillId: "labels" } }),
        /outside the execution catalog/,
      );
    } finally {
      await tools.dispose();
    }
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("Hyperbot fixed prompt carries the report language policy for the run locale", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-hyperbot-language-"));
  const unused = async () => { throw new Error("this test only assembles tools"); };
  try {
    for (const [outputLanguage, expected] of [["zh-CN", /Simplified Chinese \(zh-CN\), the interface language/], ["en", /English \(en\), the interface language/]] as const) {
      const tools = await prepareHyperbotTools({
        config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir },
        enabledConnectorIds: [], sessionId: "language", workspaceRoot: dataDir,
        outputLanguage,
        executeShell: unused, executePython: unused,
      }, new AbortController().signal, () => {});
      try {
        assert.match(tools.systemPrompt, /Output language policy:/);
        assert.match(tools.systemPrompt, expected);
      } finally {
        await tools.dispose();
      }
    }
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("Hyperbot hides staged Skill packages from list_files and rejects read_file without marking loadedSkillIds", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-hyperbot-skill-guard-"));
  const skillRoot = await mkdtemp(join(tmpdir(), "sd-hyperbot-skill-guard-pkg-"));
  const unused = async () => { throw new Error("unused"); };
  const loadedSkillIds = new Set<string>();
  try {
    await mkdir(join(skillRoot, "skill-creator", "scripts"), { recursive: true });
    await writeFile(join(skillRoot, "skill-creator", "SKILL.md"), "---\nname: skill-creator\ndescription: Fixture\n---\nInstructions\n");
    await writeFile(join(skillRoot, "skill-creator", "scripts", "check.sh"), "#!/usr/bin/bash\necho ok\n");
    await writeFile(join(dataDir, "local.txt"), "ok\n");
    const tools = await prepareHyperbotTools({
      config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir },
      enabledConnectorIds: [], executePython: unused, executeShell: unused,
      loadedSkillIds, sessionId: "s", skillPackagesRoot: skillRoot, workspaceRoot: dataDir,
    }, new AbortController().signal, () => {});
    try {
      const listed = await tools.execute({ callId: "list-1", modelToolCallId: "list-1", name: "list_files", parameters: {} });
      assert.equal(listed.ok, true);
      assert.match(listed.content, /local\.txt/);
      assert.doesNotMatch(listed.content, /skill-creator|\$SCIENCEDISCOVERY_SKILLS_DIR/);
      const read = await tools.execute({
        callId: "read-1", modelToolCallId: "read-1", name: "read_file",
        parameters: { path: "$SCIENCEDISCOVERY_SKILLS_DIR/skill-creator/SKILL.md" },
      });
      assert.equal(read.ok, false);
      assert.match(read.content, /read_skill, not read_file/);
      assert.equal(loadedSkillIds.has("skill-creator"), false);
    } finally {
      await tools.dispose();
    }
  } finally {
    await rm(dataDir, { recursive: true, force: true });
    await rm(skillRoot, { recursive: true, force: true });
  }
});

test("run_contract is a systemPromptTail, not part of the stable systemPrompt", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-hyperbot-cache-prefix-"));
  const unused = async () => { throw new Error("this test only assembles tools"); };
  try {
    const tools = await prepareHyperbotTools({
      config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir },
      enabledConnectorIds: [], sessionId: "cache-prefix", workspaceRoot: dataDir,
      executeShell: unused, executePython: unused,
      runContract: "Measure cache hits for this turn only.",
    }, new AbortController().signal, () => {});
    try {
      assert.doesNotMatch(tools.systemPrompt, /<run_contract>|Measure cache hits/);
      assert.match(tools.systemPromptTail ?? "", /<run_contract>[\s\S]*Measure cache hits for this turn only/);
    } finally {
      await tools.dispose();
    }
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("mounted connectors follow discovery while an unauthorized one is a discoverable placeholder", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-connector-visibility-"));
  const unused = async () => { throw new Error("this test only assembles tools"); };
  const routing = { keywords: [], mode: "off" as const, priority: 0 };
  try {
    const tools = await prepareHyperbotTools({
      config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir },
      enabledConnectorIds: ["arxiv", "pubmed"], sessionId: "connectors", workspaceRoot: dataDir,
      executeShell: unused, executePython: unused,
      mcpTools: [{
        description: "Search arXiv", displayName: "arXiv: search",
        execute: async () => ({ content: [{ type: "text", text: "arxiv hit" }] }),
        inputSchema: { type: "object", properties: {} }, name: "mcp__arxiv__search",
        routing, sourceId: "arxiv", toolId: "search",
      }],
      mcpReadiness: {
        summary: "pubmed unavailable",
        decide: async () => ({}),
        invoke: async () => ({}),
        omitted: () => [{
          description: "Search PubMed", name: "mcp__pubmed__search",
          parameters: { type: "object", properties: {} }, sourceId: "pubmed", toolId: "search",
        }],
      },
    }, new AbortController().signal, () => {});
    try {
      const byName = Object.fromEntries(tools.catalog.map(tool => [tool.name, tool.discover]));
      // Mounted connectors follow the shared discovery policy to keep first-turn schemas small.
      assert.equal(byName.mcp__arxiv__search, true, "a mounted connector stays discoverable via tool_search");
      // PubMed is enabled but unauthorized: searchable, never eager, never runnable.
      assert.equal(byName.mcp__pubmed__search, true, "an unauthorized connector stays discoverable");
      const placeholder = tools.catalog.find(tool => tool.name === "mcp__pubmed__search");
      assert.match(placeholder!.description, /Search PubMed/);
      assert.match(placeholder!.description, /not connected/i);
      assert.match(placeholder!.description, /mcp_readiness/);
      const blocked = await tools.execute({ callId: "p1", modelToolCallId: "p1", name: "mcp__pubmed__search", parameters: {} });
      assert.equal(blocked.ok, false);
      assert.match(blocked.content, /did not run/);
      assert.match(blocked.content, /sourceIds=\["pubmed"\]/);
      const mounted = await tools.execute({ callId: "a1", modelToolCallId: "a1", name: "mcp__arxiv__search", parameters: {} });
      assert.equal(mounted.ok, true);
      assert.ok(tools.deferredNames().has("mcp__pubmed__search"));
      assert.ok(tools.deferredNames().has("mcp__arxiv__search"));
      assert.deepEqual([...tools.deferredNames()].sort(), ["mcp__arxiv__search", "mcp__pubmed__search", "mcp_readiness", "mcp_recovered_call"]);
      assert.match(tools.systemPrompt, /list:all/, "Hyperbot provides the names when the model browses the catalog");
      assert.doesNotMatch(tools.systemPrompt, /mcp__pubmed__search/, "the product prompt does not duplicate the catalog");
    } finally {
      await tools.dispose();
    }
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("the tools an Agent's instructions name are on its first turn, and only for that Agent", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-named-tools-"));
  const unused = async (): Promise<never> => { throw new Error("this test only assembles tools"); };
  // What the run entry gives a report-writer: the citation-chain instructions and the graph callbacks they use.
  const reportWriter = {
    enabledConnectorIds: [], executePython: unused, executeShell: unused,
    memoryGraphEnabled: true, queryGraph: unused, declareEvidence: unused, declareClaim: unused,
  };
  const config = { baseUrl: "https://model.example/v1", model: "fixture", dataDir };
  const signal = new AbortController().signal;
  const byPolicy = {
    description: "Probe a family the shared policy defers.", label: "Probe", name: "paper_probe",
    parameters: { type: "object", properties: {} }, execute: unused,
  };
  const byFlag = {
    deferred: true, description: "Probe a tool that defers itself.", label: "Probe", name: "probe_deferred",
    parameters: { type: "object", properties: {} }, execute: unused,
  };
  const extraTools = [byPolicy, byFlag];
  // The tools the citation-chain instructions name by name; the shared policy keeps them behind discovery.
  const cited = ["query_graph", "declare_evidence", "declare_claim", "declare_claims_batch"];
  const behindDiscovery = (tools: Awaited<ReturnType<typeof prepareHyperbotTools>>, name: string) =>
    tools.catalog.find(tool => tool.name === name)?.discover === true;
  try {
    const report = await prepareHyperbotTools({ config, ...reportWriter, extraTools, sessionId: "report", workspaceRoot: dataDir,
      eagerToolNames: new Set([...cited, byFlag.name]) }, signal, () => {});
    try {
      const unlisted = await prepareHyperbotTools({ config, ...reportWriter, extraTools, sessionId: "unlisted", workspaceRoot: dataDir }, signal, () => {});
      try {
        // Hyperbot always uses its compact fixed prompt; the report-writer's instructions still
        // tell it to call these by name, so they are offered on its first turn.
        assert.match(report.systemPrompt, /discover the citation tools with tool_search/);
        assert.doesNotMatch(report.systemPrompt, /Citation chain —/);
        for (const name of cited) {
          assert.equal(behindDiscovery(report, name), false, `${name} is on the report-writer's first turn`);
          assert.equal(behindDiscovery(unlisted, name), true, `${name} stays behind discovery for an Agent without the list`);
        }
        // Only the listed names move: the rest of the policy, and a tool that defers itself, stay behind discovery.
        assert.equal(behindDiscovery(report, byPolicy.name), true);
        assert.equal(behindDiscovery(report, byFlag.name), true);
      } finally { await unlisted.dispose(); }
    } finally { await report.dispose(); }
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("Hyperbot rejects a deferred tool before it is offered, then runs it", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-model-visible-"));
  const visible = new Set<string>();
  const unused = async () => { throw new Error("this test only assembles tools"); };
  // Nothing in the minimal catalog is deferred any more, so the probe carries
  // its own `deferred` flag instead of borrowing a real tool's policy entry.
  const probe = {
    deferred: true,
    description: "Probe a deferred capability.",
    execute: async () => ({ content: [{ type: "text" as const, text: "probe ran" }] }),
    label: "Deferred probe",
    name: "probe_deferred",
    parameters: { type: "object", properties: {} },
  };
  try {
    const tools = await prepareHyperbotTools({
      config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir },
      enabledConnectorIds: [], sessionId: "visible", workspaceRoot: dataDir,
      executeShell: unused, executePython: unused, extraTools: [probe],
    }, new AbortController().signal, () => {}, undefined, undefined, (name) => visible.has(name));
    try {
      assert.ok(tools.catalog.some(tool => tool.name === "probe_deferred" && tool.discover === true));
      assert.ok(tools.catalog.some(tool => tool.name === "list_files" && tool.discover === undefined));
      const eager = await tools.execute({ callId: "e1", modelToolCallId: "e1", name: "list_files", parameters: {} });
      assert.equal(eager.ok, true);
      const blocked = await tools.execute({ callId: "b1", modelToolCallId: "b1", name: "probe_deferred", parameters: {} });
      assert.equal(blocked.ok, false);
      assert.match(blocked.content, /tool_search/);
      visible.add("probe_deferred");
      const allowed = await tools.execute({ callId: "a1", modelToolCallId: "a1", name: "probe_deferred", parameters: {} });
      assert.equal(allowed.ok, true);
      assert.equal(allowed.content, "probe ran");
    } finally {
      await tools.dispose();
    }
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("Hyperbot rejects a deferred tool the model never saw, attaching the schema so the retry runs", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-schema-disclosure-"));
  const unused = async () => { throw new Error("this test only assembles tools"); };
  const probe = {
    deferred: true,
    description: "Probe a deferred capability.",
    execute: async () => ({ content: [{ type: "text" as const, text: "probe ran" }] }),
    label: "Deferred probe",
    name: "probe_deferred",
    parameters: { type: "object", properties: { value: { type: "string" } } },
  };
  const emitted: AgentEvent[] = [];
  try {
    const tools = await prepareHyperbotTools({
      config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir },
      enabledConnectorIds: [], sessionId: "disclosure", workspaceRoot: dataDir,
      executeShell: unused, executePython: unused, extraTools: [probe],
    }, new AbortController().signal, (event) => emitted.push(event), undefined, undefined, () => false);
    try {
      const rejected = await tools.execute({ callId: "d1", modelToolCallId: "d1", name: "probe_deferred", parameters: { value: "x" } });
      assert.equal(rejected.ok, false);
      assert.match(rejected.content, /deferred and had not been promoted/);
      assert.match(rejected.content, /schema is included below/);
      // The rejection carries the parameter schema a search would have returned.
      assert.match(rejected.content, /"parameters":\{/);
      assert.match(rejected.content, /"value":\{/);
      // The disclosure is a run-stream fact, not only a detail on the failed call.
      const disclosures = emitted.filter(event => event.type === "tool_schema_disclosed") as Array<{
        schemaBytes: number; toolCallId: string; toolName: string;
      }>;
      assert.equal(disclosures.length, 1);
      assert.equal(disclosures[0]!.toolCallId, "d1");
      assert.equal(disclosures[0]!.toolName, "probe_deferred");
      assert.ok(disclosures[0]!.schemaBytes > 0);
      assert.deepEqual([...tools.disclosedNames()], ["probe_deferred"]);
      // That disclosure is the offer the gate needs: the same call now runs.
      const retried = await tools.execute({ callId: "d2", modelToolCallId: "d2", name: "probe_deferred", parameters: { value: "x" } });
      assert.equal(retried.ok, true);
      assert.equal(retried.content, "probe ran");
      // Disclosing again would spend the same bytes twice.
      assert.equal(emitted.filter(event => event.type === "tool_schema_disclosed").length, 1);
    } finally {
      await tools.dispose();
    }
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("a disclosure an earlier run paid for is not paid again in the same Session", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-disclosure-ledger-"));
  const unused = async () => { throw new Error("this test only assembles tools"); };
  const ledger = new Map<string, Set<string>>();
  const toolDisclosure = {
    disclosed: (agentId: string) => ledger.get(agentId) ?? new Set<string>(),
    record: (agentId: string, toolName: string) => {
      const names = ledger.get(agentId) ?? new Set<string>();
      ledger.set(agentId, names);
      names.add(toolName);
    },
  };
  const probe = {
    deferred: true,
    description: "Probe a deferred capability.",
    execute: async () => ({ content: [{ type: "text" as const, text: "probe ran" }] }),
    label: "Deferred probe",
    name: "probe_deferred",
    parameters: { type: "object", properties: {} },
  };
  // One run is one handle: a later user message builds a fresh registry, and
  // the ledger is the only thing that survives it.
  const runOnce = async (agentId: string) => {
    const emitted: AgentEvent[] = [];
    const tools = await prepareHyperbotTools({
      config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir },
      enabledConnectorIds: [], sessionId: "ledger", workspaceRoot: dataDir,
      executeShell: unused, executePython: unused, extraTools: [probe], toolDisclosure,
      versioning: { agentId, trajectoryId: "trajectory", requestExecutionId: "execution" },
    }, new AbortController().signal, (event) => emitted.push(event), undefined, undefined, () => false);
    return { emitted, tools };
  };
  try {
    const first = await runOnce("main:ledger");
    try {
      const rejected = await first.tools.execute({ callId: "d1", modelToolCallId: "d1", name: "probe_deferred", parameters: {} });
      assert.equal(rejected.ok, false);
      assert.equal(first.emitted.filter(event => event.type === "tool_schema_disclosed").length, 1);
      assert.deepEqual([...first.tools.disclosedNames()], ["probe_deferred"]);
    } finally { await first.tools.dispose(); }

    const second = await runOnce("main:ledger");
    try {
      assert.deepEqual([...second.tools.disclosedNames()], ["probe_deferred"], "the ledger carries the disclosure across runs");
      const retried = await second.tools.execute({ callId: "d2", modelToolCallId: "d2", name: "probe_deferred", parameters: {} });
      assert.equal(retried.ok, true, "the second run runs it without a second rejection");
      assert.equal(second.emitted.filter(event => event.type === "tool_schema_disclosed").length, 0);
    } finally { await second.tools.dispose(); }

    // A reviewer shares the Session but not the catalog, so its own ledger.
    const reviewer = await runOnce("reviewer:ledger");
    try {
      assert.deepEqual([...reviewer.tools.disclosedNames()], [], "a disclosure never crosses agent identities");
    } finally { await reviewer.tools.dispose(); }
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});
test("Hyperbot forwards retained subagent file sources through its task host tool", async (context) => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-hb-source-handoff-"));
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const inputSources = [
    { subagentId: "analysis-round-2", snapshotFromTaskId: "evaluator", paths: ["analysis.py", "results.json", "summary.md"] },
    { subagentId: "retained-log", checkpointId: "saved-run", paths: ["run.log"] },
  ];
  const brief = { goal: "Report", constraints: ["Use original results"], collaborationRules: ["Return missing inputs"],
    outputRequirements: ["report.md"], inputRequirements: ["results.json", "run.log"] };
  const unused = async () => { throw new Error("execution unused"); };
  const tools = await prepareHyperbotTools({
    config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir },
    enabledConnectorIds: [], sessionId: "handoff", workspaceRoot: dataDir,
    executeShell: unused, executePython: unused,
    runSubagent: async input => {
      assert.deepEqual(input.inputSources, inputSources);
      assert.deepEqual(input.brief?.inputRequirements, brief.inputRequirements);
      return { id: "writer", sessionId: "handoff", parentTurnId: "run", createdAt: new Date().toISOString(),
        input, status: "completed", steps: [], maxTurns: 10, turnCount: 2, timeoutSeconds: 60 };
    },
  }, new AbortController().signal, () => {});
  try {
    const result = await tools.execute({ callId: "handoff", modelToolCallId: "handoff", name: "task",
      parameters: { description: "Write report", prompt: "Use the accepted revision.", inputSources, brief } });
    assert.equal(result.ok, true);
  } finally { await tools.dispose(); }
});

test("Hyperbot exposes and executes batched workspace edits through the host catalog", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-hb-batch-edit-"));
  const unused = async () => { throw new Error("execution not used"); };
  try {
    await writeFile(join(dataDir, "report.md"), "# Draft\nCount: 2\n");
    const tools = await prepareHyperbotTools({
      config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir },
      enabledConnectorIds: [], sessionId: "batch-edit", workspaceRoot: dataDir,
      executeShell: unused, executePython: unused,
    }, new AbortController().signal, () => {});
    try {
      const edit = tools.catalog.find((tool) => tool.name === "edit_file");
      assert.ok(edit);
      assert.match(JSON.stringify(edit.parameters), /additional_edits/);
      assert.equal(edit.concurrencySafe, undefined, "same-file writes remain serialized");
      const result = await tools.execute({
        callId: "edit", modelToolCallId: "edit", name: "edit_file",
        parameters: {
          path: "report.md", old_text: "# Draft", new_text: "# Results",
          additional_edits: [{ old_text: "Count: 2", new_text: "Count: 3" }],
        },
      });
      assert.equal(result.ok, true);
      assert.equal(await readFile(join(dataDir, "report.md"), "utf8"), "# Results\nCount: 3\n");
    } finally {
      await tools.dispose();
    }
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("Hyperbot prompt drops SD skill catalog and specialist prose while keeping task.specialistId", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-hb-dedupe-"));
  const unused = async () => { throw new Error("this test only assembles tools"); };
  const skillDescription = "Convert labels for Hyperbot prompt-dedupe fixtures.";
  const specialistDescription = "Literature retrieval agent for Hyperbot prompt-dedupe fixtures.";
  try {
    const tools = await prepareHyperbotTools({
      config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir },
      enabledConnectorIds: [], sessionId: "dedupe", workspaceRoot: dataDir,
      executeShell: unused, executePython: unused,
      runSubagent: async () => { throw new Error("subagent unused"); },
      skills: [{
        id: "labels", version: "2", revision: 2, description: skillDescription, content: "unused",
        hash: "a".repeat(64), packagePath: "$SCIENCEDISCOVERY_SKILLS_DIR/labels", resources: [],
        readResource: () => { throw new Error("unused"); },
      }],
      specialists: [{
        builtIn: true, id: "builtin-literature-searcher", name: "literature-searcher",
        description: specialistDescription, enabledSkillIds: ["literature-searcher"], connectorIds: ["pubmed"],
      }],
    }, new AbortController().signal, () => {}, undefined, undefined, () => true);
    try {
      assert.doesNotMatch(tools.systemPrompt, /<available_skills>|package_path|package_hash/);
      assert.doesNotMatch(tools.systemPrompt, /Built-in research specialists available for delegation/);
      assert.ok(!tools.systemPrompt.includes(skillDescription));
      assert.ok(!tools.systemPrompt.includes(specialistDescription));
      assert.match(tools.systemPrompt, /Load Skill instructions only with Hyperbot's read_skill/);
      assert.match(tools.systemPrompt, /Never load a Skill via read_file, run_shell, cat/);
      assert.doesNotMatch(tools.systemPrompt, /SKILL\.md with read_file/);
      assert.doesNotMatch(tools.systemPrompt, /search_bot_memory|propose_bot_memory|revise_bot_memory/);
      const task = tools.catalog.find((tool) => tool.name === "task");
      assert.ok(task, "task tool should be present when runSubagent is configured");
      assert.equal(task.concurrencySafe, true);
      assert.equal(tools.catalog.find((tool) => tool.name === "run_shell")?.concurrencySafe, undefined);
      // Tool prose must not re-list specialists; specialistId is the single index.
      assert.doesNotMatch(task.description, /Available specialists:/);
      const specialistId = (task.parameters as { properties?: { specialistId?: { description?: string } } })
        ?.properties?.specialistId;
      assert.match(String(specialistId?.description ?? ""), /discover list_specialists with tool_search/);
      assert.match(JSON.stringify(specialistId), /builtin-literature-searcher/);
      const catalogTool = tools.catalog.find((tool) => tool.name === "list_specialists");
      assert.ok(catalogTool, "the compact task schema defers the specialist catalog to a discovery tool");
      assert.equal(catalogTool.discover, true);
      const listed = await tools.execute({ callId: "ls", modelToolCallId: "ls", name: "list_specialists", parameters: {} });
      assert.equal(listed.ok, true);
      assert.ok(listed.content.includes(specialistDescription), "list_specialists returns the full specialist catalog on demand");
    } finally {
      await tools.dispose();
    }
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("projects native tool activity into ScienceDiscovery across stream rotation", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-hyperbot-agent-test-"));
  const cursors: string[] = [];
  const observed: AgentEvent[] = [];
  let submitted: Record<string, unknown> | undefined;
  let state = "queued";
  const runView = () => ({ externalId: submitted?.externalId, run: { id: "host-run", state,
    output: state === "succeeded" ? "The experiment was recorded." : null } });
  const server = createServer(async (request, response) => {
    if (request.headers.authorization !== `Bearer ${token}`) {
      response.writeHead(401).end();
      return;
    }
    if (request.url === "/v1/host-executions") {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      submitted = JSON.parse(Buffer.concat(chunks).toString());
      response.setHeader("content-type", "application/json");
      response.writeHead(202).end(JSON.stringify(runView()));
    } else if (request.url?.endsWith("/events")) {
      const cursor = request.headers["last-event-id"];
      if (typeof cursor === "string") cursors.push(cursor);
      const event = (id: number, entry: Record<string, unknown>) =>
        `id: ${id}\ndata: ${JSON.stringify({ id, runId: "host-run", attempt: 0, ...entry })}\n\n`;
      const modelCall = { type: "model.call_started", callId: "model-1", purpose: "agent", modelId: "fixture" };
      response.setHeader("content-type", "text/event-stream; charset=utf-8");
      if (cursor === "0") {
        state = "running";
        response.end(event(1, modelCall)
          + event(2, { type: "tool.state_changed", name: "web_search", callId: "native-tool", modelToolCallId: "model-tool", status: "executing" }));
      } else {
        state = "succeeded";
        response.end(event(1, modelCall)
          + event(2, { type: "tool.state_changed", name: "web_search", callId: "native-tool", modelToolCallId: "model-tool", status: "executing" })
          + event(3, { type: "tool.state_changed", name: "web_search", callId: "native-tool", modelToolCallId: "model-tool", status: "complete" })
          + event(4, { type: "tool.state_changed", name: "list_files", callId: "host-tool", modelToolCallId: "host-model-tool", status: "complete" })
          + event(5, { type: "model.usage_reported", purpose: "agent", usage: { status: "known", inputTokens: 7, outputTokens: 4 } })
          + event(6, { type: "run.state_changed", state }));
      }
    } else {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(runView()));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const config = hyperbotConfigFromEnv({
      SCIENCE_AGENT_EXECUTOR: "hyperbot", SCIENCE_AGENT_HYPERBOT_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG: "science-tools",
      SCIENCE_AGENT_HYPERBOT_TOKEN: token, SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE: "science-text", SCIENCE_AGENT_HYPERBOT_MODEL: "fixture",
    })!;
    const profile = createMainAgentProfile({
      connectorIds: [], gatewayThreadId: "session-1", runTimeoutMs: 4000, workspaceRoot: "/workspace",
    });
    const history = [{ role: "user", content: "Remember sample X." }, { role: "assistant", content: "Sample X stored." }];
    const handle = createAgentRun(profile, {
      createAgent: createHyperbotAgentFactory(config),
      observer: (event) => observed.push(event),
      workspace: {
        config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir },
        enabledConnectorIds: [], workspaceRoot: "/workspace",
        outputLanguage: "zh-CN",
        executePython: async () => { throw new Error("local tools were invoked"); },
        executeShell: async () => { throw new Error("local tools were invoked"); },
      },
    }, { agentRunId: "run-1", requestExecutionId: "execution-1", purpose: "initial",
      history, prompt: "Report the sample.", runContract: "Use the supplied sample name." });
    assert.equal(handle.enforcedMaxModelTurns, undefined,
      "a main Hyperbot run has no invented model-turn ceiling");
    const result = await handle.execute();
    assert.deepEqual(cursors, ["0", "2"]);
    assert.equal(submitted?.modelRoute, "science-text");
    const context = submitted?.context as { history: unknown; protectedInstructions: string; revision: string };
    assert.match(context.revision, /^[a-f0-9]{64}$/);
    // Per-turn run_contract stays out of protectedInstructions so the system/tools prefix can cache.
    assert.doesNotMatch(context.protectedInstructions ?? "", /Use the supplied sample name|<run_contract>/);
    // The run's interface locale travels in the same stable prefix.
    assert.match(context.protectedInstructions ?? "", /Output language policy:/);
    assert.match(context.protectedInstructions ?? "", /Simplified Chinese \(zh-CN\), the interface language for this run/);
    assert.match(context.protectedInstructions ?? "", /state the output language and its basis/);
    assert.match(String(submitted?.input), /Report the sample/);
    assert.match(String(submitted?.input), /<run_contract>[\s\S]*Use the supplied sample name/);
    assert.deepEqual(context.history, [{ id: "turn-1", input: history[0]!.content, output: history[1]!.content }]);
    assert.deepEqual(result.finalMessages, [...history,
      { role: "user", content: "Report the sample." }, { role: "assistant", content: "The experiment was recorded." }]);
    assert.deepEqual(observed.map(({ type }) => type),
      ["turn_start", "response_start", "tool_execution_start", "tool_execution_end", "model_usage", "message_update", "usage", "response_settled"]);
    assert.deepEqual(observed[2], { type: "tool_execution_start", toolCallId: "native-tool", toolName: "web_search", args: {} });
    assert.deepEqual(observed[3], { type: "tool_execution_end", toolCallId: "native-tool", toolName: "web_search",
      isError: false, result: { content: [], details: { hyperbotStatus: "complete" } } });
    assert.deepEqual(observed[4], { type: "model_usage", usageReported: true,
      usage: { inputTokens: 7, outputTokens: 4, totalTokens: 11, reasoningTokens: null } });
    assert.deepEqual(observed[6], { type: "usage", usage: {
      inputTokens: 7, outputTokens: 4, reasoningTokens: null, totalTokens: 11, cacheReadTokens: null, cacheWriteTokens: null,
    } });
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("Hyperbot sends one copy of a new subagent brief and keeps distinct continuation input", async (context) => {
  const brief = "Read the supplied file, preserve the source, and return its findings.";
  const dataDir = await mkdtemp(join(tmpdir(), "sd-hyperbot-brief-"));
  const submissions: Array<{ input: string; externalId: string; budget: { maxModelCalls: number }; toolResultLimits?: { inlineLimit?: number; hostInlineLimit?: number; skillInlineLimit?: number; pageSize?: number } }> = [];
  let state = "queued";
  const server = createServer(async (request, response) => {
    if (request.url?.endsWith("/events")) {
      state = "succeeded";
      response.setHeader("content-type", "text/event-stream");
      for (const [id, event] of [
        [1, { type: "model.call_started", callId: "model-1", purpose: "agent", modelId: "fixture" }],
        [2, { type: "run.state_changed", state }],
      ] as const) {
        response.write(`id: ${id}\ndata: ${JSON.stringify({ id, runId: "host-run", attempt: 0, ...event })}\n\n`);
      }
      response.end();
      return;
    }
    if (request.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      submissions.push(JSON.parse(Buffer.concat(chunks).toString()));
      state = "queued";
      response.statusCode = 202;
    }
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ externalId: submissions.at(-1)?.externalId,
      run: { id: "host-run", state, output: state === "succeeded" ? "Findings delivered." : null } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    await rm(dataDir, { recursive: true, force: true });
  });
  const config = hyperbotConfigFromEnv({
    SCIENCE_AGENT_EXECUTOR: "hyperbot", SCIENCE_AGENT_HYPERBOT_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    SCIENCE_AGENT_HYPERBOT_TOKEN: token, SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE: "science-text", SCIENCE_AGENT_HYPERBOT_MODEL: "fixture",
  })!;
  const profile = createSubagentProfile({ connectorIds: [], deniedToolNames: ["task"], gatewayThreadId: "child-1",
    maxModelTurns: DEFAULT_SUBAGENT_MAX_TURNS, presetId: "general-purpose", runTimeoutMs: 5_000, workspaceRoot: dataDir });
  for (const [i, prompt] of [brief, "Report only the newly arrived result."].entries()) {
    const run = createAgentRun(profile, {
      createAgent: createHyperbotAgentFactory(config),
      workspace: { config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir },
        enabledConnectorIds: [], workspaceRoot: dataDir,
        executePython: async () => { throw new Error("unused"); },
        executeShell: async () => { throw new Error("unused"); } },
    }, { agentRunId: `run-${i}`, requestExecutionId: "child-1", purpose: "subagent_task",
      history: [], prompt, runContract: brief });
    await run.execute();
  }
  for (const { input, budget, toolResultLimits } of submissions) {
    assert.match(input, /<run_contract>/);
    assert.equal(input.split(brief).length, 2);
    assert.equal(budget.maxModelCalls, DEFAULT_SUBAGENT_MAX_TURNS);
    assert.deepEqual(toolResultLimits, { inlineLimit: 24_576, hostInlineLimit: 57_344, skillInlineLimit: 57_344, pageSize: 12_000 });
  }
  const protocolPath = createRequire(import.meta.url).resolve("@hyperbot/contracts/worker-protocol-v1.json");
  const protocol = JSON.parse(await readFile(protocolPath, "utf8")) as {
    $defs: {
      SkillLoadReply: { properties: { content: { maxLength: number } } };
      SkillLoadRequest: { properties: { markdown: { maxLength: number } } };
      ToolReply: { properties: { content: { maxLength: number } } };
    };
  };
  const toolReplyMaxLength = protocol.$defs.ToolReply.properties.content.maxLength;
  assert.ok(toolReplyMaxLength >= submissions[0]!.toolResultLimits!.hostInlineLimit!,
    `Worker ToolReply.content maxLength (${toolReplyMaxLength}) must cover hostInlineLimit`);
  const skillReplyMaxLength = protocol.$defs.SkillLoadReply.properties.content.maxLength;
  assert.ok(protocol.$defs.SkillLoadRequest.properties.markdown.maxLength >= 49_152,
    "Worker SkillLoadRequest.markdown maxLength must cover 48 KiB MAX_NATIVE_DOCUMENT_BYTES");
  assert.ok(submissions[0]!.toolResultLimits!.skillInlineLimit! >= skillReplyMaxLength,
    `skillInlineLimit must cover SkillLoadReply.content maxLength (${skillReplyMaxLength})`);
  assert.match(submissions[1]!.input, /^Report only the newly arrived result\./);
});

test("Hyperbot sends one copy of the lead's first request when it is also the run contract", async (context) => {
  const request = "Review the delivered evidence and write the brief.";
  const dataDir = await mkdtemp(join(tmpdir(), "sd-hyperbot-lead-request-"));
  const submissions: Array<{ input: string; externalId: string }> = [];
  let state = "queued";
  const server = createServer(async (incoming, response) => {
    if (incoming.url?.endsWith("/events")) {
      state = "succeeded";
      response.setHeader("content-type", "text/event-stream");
      for (const [id, event] of [
        [1, { type: "model.call_started", callId: "model-1", purpose: "agent", modelId: "fixture" }],
        [2, { type: "run.state_changed", state }],
      ] as const) {
        response.write(`id: ${id}\ndata: ${JSON.stringify({ id, runId: "host-run", attempt: 0, ...event })}\n\n`);
      }
      response.end();
      return;
    }
    if (incoming.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(chunk);
      submissions.push(JSON.parse(Buffer.concat(chunks).toString()));
      state = "queued";
      response.statusCode = 202;
    }
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ externalId: submissions.at(-1)?.externalId,
      run: { id: "host-run", state, output: state === "succeeded" ? "Brief delivered." : null } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    await rm(dataDir, { recursive: true, force: true });
  });
  const config = hyperbotConfigFromEnv({
    SCIENCE_AGENT_EXECUTOR: "hyperbot", SCIENCE_AGENT_HYPERBOT_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    SCIENCE_AGENT_HYPERBOT_TOKEN: token, SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE: "science-text", SCIENCE_AGENT_HYPERBOT_MODEL: "fixture",
  })!;
  const profile = createMainAgentProfile({ connectorIds: [], gatewayThreadId: "session-1", runTimeoutMs: 5_000, workspaceRoot: dataDir });
  for (const [i, prompt] of [request, "Report only the newly arrived result."].entries()) {
    const run = createAgentRun(profile, {
      createAgent: createHyperbotAgentFactory(config),
      workspace: { config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir },
        enabledConnectorIds: [], workspaceRoot: dataDir,
        executePython: async () => { throw new Error("unused"); },
        executeShell: async () => { throw new Error("unused"); } },
    }, { agentRunId: `run-${i}`, requestExecutionId: "execution-1", purpose: "initial",
      history: [], prompt, runContract: request });
    await run.execute();
  }
  for (const { input } of submissions) {
    assert.match(input, /<run_contract>/);
    assert.equal(input.split(request).length, 2);
  }
  assert.match(submissions[0]!.input, /^<run_contract>/);
  assert.match(submissions[1]!.input, /^Report only the newly arrived result\./);
});

test("repeated identical user prompts keep Hyperbot modelContext at the current turn", async (context) => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-hyperbot-repeat-prompt-"));
  const workspaceRoot = join(dataDir, "workspace");
  await mkdir(workspaceRoot);
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const gatewayToken = randomUUID();
  const prompt = "你好";
  const submissions: Array<{ externalId: string; context: { history: unknown[] } }> = [];
  let currentHistory: AgentHistoryMessage[] = [];
  let base: URL;
  let externalId = "";
  let state = "queued";
  let activeReply = "";
  let pendingRequest: unknown[] = [];
  const execution = () => ({ externalId, run: { id: "host-run", state, output: state === "succeeded" ? activeReply : null } });
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", base);
      if (await handleHyperbotModelGateway(request, response, url)) return;
      if (url.pathname === "/provider/chat/completions") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        JSON.parse(Buffer.concat(chunks).toString());
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: activeReply } }] })}\n\n`);
        response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
        response.end("data: [DONE]\n\n");
      } else if (url.pathname === "/v1/host-executions") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        const submission = JSON.parse(Buffer.concat(chunks).toString()) as { externalId: string; context: { history: unknown[] } };
        externalId = submission.externalId;
        submissions.push(submission);
        const runNumber = submissions.length;
        activeReply = `reply ${runNumber}`;
        // Hyperbot wraps the submitted run contract in internal user messages
        // instead of replaying the raw user text for the current turn.
        pendingRequest = [
          ...currentHistory,
          { role: "user", content: `【本次执行】类型：新任务；request_id：run-${runNumber}；execution_id：exec-${runNumber}；...` },
          { role: "user", content: formatRunContract(prompt) },
        ];
        response.writeHead(202).end(JSON.stringify(execution()));
      } else if (url.pathname.endsWith("/events")) {
        const result = await fetch(new URL(`/internal/hyperbot-model/${externalId}/v1/chat/completions`, base), {
          method: "POST", headers: { authorization: `Bearer ${gatewayToken}`, "content-type": "application/json" },
          body: JSON.stringify({ model: "fixture", messages: [{ role: "system", content: "Fixture" }, ...pendingRequest],
            tools: [], stream: true }), signal: AbortSignal.timeout(6000),
        });
        assert.equal(result.status, 200);
        assert.match(await result.text(), /data: \[DONE\]/);
        state = "succeeded";
        const event = (id: number, entry: Record<string, unknown>) =>
          `id: ${id}\ndata: ${JSON.stringify({ id, runId: "host-run", attempt: 0, ...entry })}\n\n`;
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(event(1, { type: "model.call_started", callId: `model-${submissions.length}`, purpose: "agent", modelId: "fixture" })
          + event(2, { type: "run.state_changed", state }));
      } else response.end(JSON.stringify(execution()));
    })().catch((error: unknown) => {
      if (!response.headersSent) response.writeHead(500);
      response.end(String(error));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  context.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const unused = async () => { throw new Error("local tools were invoked"); };
  const factory = createHyperbotAgentFactory({ url: base, token, modelRoute: "science-gateway", mode: "gateway", gatewayToken });
  for (let turn = 1; turn <= 3; turn += 1) {
    const handle = factory({
      config: { baseUrl: new URL("provider", base).href, model: "fixture", dataDir, contextWindow: 32_768 },
      enabledConnectorIds: [], gatewayHistory: currentHistory, sessionId: "same-prompt", workspaceRoot, runTimeoutMs: 8000,
      runContract: prompt,
      versioning: { agentId: "main", trajectoryId: `same-prompt-${turn}`, requestExecutionId: `same-prompt-request-${turn}` },
      executePython: unused, executeShell: unused,
    });
    const result = await handle.execute(prompt);
    assert.deepEqual(result.finalMessages, [
      ...currentHistory,
      { role: "user", content: prompt },
      { role: "assistant", content: `reply ${turn}` },
    ], `turn ${turn} keeps prior history once and adds only its own user/assistant pair`);
    const promptIndex = result.finalMessages.findLastIndex(message => message.role === "user" && message.content === prompt);
    assert.equal(promptIndex, currentHistory.length, `turn ${turn} anchors promptIndex at the current raw-text user message`);
    assert.deepEqual(result.finalMessages.slice(promptIndex + 1), [{ role: "assistant", content: `reply ${turn}` }]);
    assert.doesNotMatch(JSON.stringify(result.finalMessages), /【本次执行】|<run_contract>|No assistant response was recorded/,
      `turn ${turn} leaks no internal wrapper or synthetic prior reply`);
    assert.deepEqual(submissions[turn - 1]!.context.history,
      Array.from({ length: turn - 1 }, (_, index) => ({
        id: `turn-${index + 1}`, input: prompt, output: `reply ${index + 1}`,
      })), `turn ${turn} sends only the clean prior turns to Hyperbot`);
    currentHistory = result.finalMessages;
  }
});

test("a repeated prompt with a native tool call keeps the current tool transcript without duplicating the prior turn", async (context) => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-hyperbot-repeat-tool-"));
  const workspaceRoot = join(dataDir, "workspace");
  await mkdir(workspaceRoot);
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const gatewayToken = randomUUID();
  const prompt = "你好";
  const previousReply = "previous reply";
  const priorHistory: AgentHistoryMessage[] = [
    { role: "user", content: prompt },
    { role: "assistant", content: previousReply },
  ];
  const toolCall = {
    id: "native-page-1",
    type: "function",
    function: { name: "read_tool_result", arguments: JSON.stringify({ result_id: "page-result", offset: 12000 }) },
  };
  const toolOutput = JSON.stringify({ result_id: "page-result", text: "second page", next_offset: null });
  const finalReply = "Tool turn finished.";
  const modelTools = [{ type: "function", function: {
    name: "read_tool_result", description: "Read a retained tool result page.", parameters: { type: "object", properties: {} },
  } }];
  let base: URL;
  let externalId = "";
  let state = "queued";
  const execution = () => ({ externalId, run: { id: "host-run", state, output: state === "succeeded" ? finalReply : null } });
  const requestModel = async (messages: unknown[]) => {
    const result = await fetch(new URL(`/internal/hyperbot-model/${externalId}/v1/chat/completions`, base), {
      method: "POST", headers: { authorization: `Bearer ${gatewayToken}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "fixture", messages: [{ role: "system", content: "Fixture" }, ...messages],
        tools: modelTools, stream: true }), signal: AbortSignal.timeout(6000),
    });
    assert.equal(result.status, 200);
    assert.match(await result.text(), /data: \[DONE\]/);
  };
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", base);
      if (await handleHyperbotModelGateway(request, response, url)) return;
      if (url.pathname === "/provider/chat/completions") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        const { messages } = JSON.parse(Buffer.concat(chunks).toString()) as { messages: Array<{ role: string }> };
        const followUp = messages.some(message => message.role === "tool");
        const delta = followUp ? { content: finalReply } : { tool_calls: [{ index: 0, ...toolCall }] };
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`);
        response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: followUp ? "stop" : "tool_calls" }] })}\n\n`);
        response.end("data: [DONE]\n\n");
      } else if (url.pathname === "/v1/host-executions") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        ({ externalId } = JSON.parse(Buffer.concat(chunks).toString()));
        response.writeHead(202).end(JSON.stringify(execution()));
      } else if (url.pathname.endsWith("/events")) {
        const turnHistory: unknown[] = [
          ...priorHistory,
          { role: "user", content: "【本次执行】类型：新任务；request_id：run-tool；execution_id：exec-tool；..." },
          { role: "user", content: formatRunContract(prompt) },
        ];
        await requestModel(turnHistory);
        await requestModel([
          ...turnHistory,
          { role: "assistant", content: "", tool_calls: [toolCall] },
          { role: "tool", tool_call_id: toolCall.id, content: toolOutput },
        ]);
        state = "succeeded";
        const event = (id: number, entry: Record<string, unknown>) =>
          `id: ${id}\ndata: ${JSON.stringify({ id, runId: "host-run", attempt: 0, ...entry })}\n\n`;
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(event(1, { type: "model.call_started", callId: "model-tool", purpose: "agent", modelId: "fixture" })
          + event(2, { type: "run.state_changed", state }));
      } else response.end(JSON.stringify(execution()));
    })().catch((error: unknown) => {
      if (!response.headersSent) response.writeHead(500);
      response.end(String(error));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  context.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const unused = async () => { throw new Error("local tools were invoked"); };
  const handle = createHyperbotAgentFactory({ url: base, token, modelRoute: "science-gateway", mode: "gateway", gatewayToken })({
    config: { baseUrl: new URL("provider", base).href, model: "fixture", dataDir, contextWindow: 32_768 },
    enabledConnectorIds: [], gatewayHistory: priorHistory, sessionId: "same-prompt-tool", workspaceRoot, runTimeoutMs: 8000,
    runContract: prompt,
    versioning: { agentId: "main", trajectoryId: "same-prompt-tool", requestExecutionId: "same-prompt-tool-request" },
    executePython: unused, executeShell: unused,
  });
  const result = await handle.execute(prompt);
  const expected = [
    ...priorHistory,
    { role: "user", content: prompt },
    { role: "assistant", content: "", tool_calls: [toolCall] },
    { role: "tool", tool_call_id: toolCall.id, content: toolOutput },
    { role: "assistant", content: finalReply },
  ];
  assert.deepEqual(result.finalMessages, expected,
    "the current turn keeps its native tool call/result and does not duplicate the prior turn");
  const promptIndex = result.finalMessages.findLastIndex(message => message.role === "user" && message.content === prompt);
  assert.equal(promptIndex, priorHistory.length);
  const modelContext = result.finalMessages.slice(promptIndex + 1);
  assert.deepEqual(modelContext, expected.slice(promptIndex + 1));
  assert.doesNotMatch(JSON.stringify(modelContext), /【本次执行】|<run_contract>/);
  assert.equal(modelContext.filter(message => message.role === "tool").length, 1,
    "the native tool result is retained exactly once");
  assert.equal(JSON.stringify(result.finalMessages).split(previousReply).length - 1, 1,
    "the prior assistant reply appears only in priorHistory");
});

test("projects native tool replies when the model gateway and tool status arrive in either order", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-hyperbot-native-output-"));
  const workspaceRoot = join(dataDir, "workspace");
  await mkdir(workspaceRoot);
  const gatewayToken = "science-hyperbot-model-fixture-token";
  const observed: AgentEvent[] = [];
  const secondToolStarted = Promise.withResolvers<void>();
  const calls = [
    { id: "model-page", args: { result_id: "retained-result", offset: 6000 }, output: JSON.stringify({
      result_id: "retained-result", text: "Text from the third page.", next_offset: 9000,
    }) },
    { id: "model-error", args: { result_id: "expired-result", offset: 0 }, output: "The result is no longer available." },
  ];
  const toolCalls = calls.map(({ id, args }) => ({ id, type: "function",
    function: { name: "read_tool_result", arguments: JSON.stringify(args) } }));
  let base: URL;
  let externalId: string;
  let state = "queued";
  const execution = () => ({ externalId, run: { id: "host-run", state, output: state === "succeeded" ? "Done." : null } });
  const priorHistory = [{ role: "user", content: "Remember the report code." },
    { role: "assistant", content: "The report code is R7." }];
  const userMessage = { role: "user", content: "Check the retained result." };
  const modelTools = [{ type: "function", function: { name: "read_tool_result", description: "Read a retained tool result page.",
    parameters: { type: "object", properties: {} } } }];
  const requestModel = async (messages: unknown[]) => {
    const result = await fetch(new URL(`/internal/hyperbot-model/${externalId}/v1/chat/completions`, base), {
      method: "POST", headers: { authorization: `Bearer ${gatewayToken}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "fixture", messages: [{ role: "system", content: "Fixture system prompt." }, ...messages],
        tools: modelTools, stream: true }), signal: AbortSignal.timeout(6000),
    });
    assert.equal(result.status, 200);
    assert.match(await result.text(), /data: \[DONE\]/);
  };
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", base);
      if (await handleHyperbotModelGateway(request, response, url)) return;
      if (url.pathname === "/provider/chat/completions") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        const { messages } = JSON.parse(Buffer.concat(chunks).toString());
        assert.equal(messages.filter((message: { content?: string }) => message.content === priorHistory[0]!.content).length, 1);
        const followUp = messages.some((message: { role: string }) => message.role === "tool");
        const delta = followUp ? { content: "Done." } : { tool_calls: toolCalls.map((call, index) => ({ index, ...call })) };
        response.writeHead(200, { "content-type": "text/event-stream" });
        for (const payload of [
          { choices: [{ delta }] }, { choices: [{ delta: {}, finish_reason: followUp ? "stop" : "tool_calls" }] },
        ]) response.write(`data: ${JSON.stringify(payload)}\n\n`);
        response.end("data: [DONE]\n\n");
      } else if (url.pathname === "/v1/host-executions") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        const submission = JSON.parse(Buffer.concat(chunks).toString());
        ({ externalId } = submission);
        assert.equal(submission.context.windowTokens, 24_576);
        assert.deepEqual(submission.context.history, [{ id: "turn-1", input: priorHistory[0]!.content, output: priorHistory[1]!.content }]);
        await requestModel([...priorHistory, userMessage]);
        response.writeHead(202).end(JSON.stringify(execution()));
      } else if (url.pathname.endsWith("/events")) {
        const event = (id: number, entry: Record<string, unknown>) =>
          `id: ${id}\ndata: ${JSON.stringify({ id, runId: "host-run", attempt: 0, ...entry })}\n\n`;
        const toolState = (id: number, index: number, status: string) => event(id, {
          type: "tool.state_changed", callId: `native-${index}`, modelToolCallId: calls[index]!.id, name: "read_tool_result", status,
        });
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(toolState(1, 0, "complete") + toolState(2, 1, "executing"));
        await secondToolStarted.promise;
        await requestModel([...priorHistory, userMessage, { role: "assistant", content: "", tool_calls: toolCalls }, ...calls.map(call => ({
          role: "tool", tool_call_id: call.id, content: call.output,
        }))]);
        state = "succeeded";
        response.end(toolState(3, 0, "complete") + toolState(4, 1, "failed") + event(5, { type: "run.state_changed", state }));
      } else {
        response.end(JSON.stringify(execution()));
      }
    })().catch((error: unknown) => {
      if (!response.headersSent) response.writeHead(500);
      response.end(String(error));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  try {
    const unused = async () => { throw new Error("local tools were invoked"); };
    const handle = createHyperbotAgentFactory({ url: base, token, modelRoute: "science-gateway", mode: "gateway", gatewayToken,
      toolCatalog: { id: "science-tools", version: "1" } })({
      config: { baseUrl: new URL("provider", base).href, model: "fixture", dataDir, contextWindow: 32_768 },
      enabledConnectorIds: [], gatewayHistory: priorHistory, sessionId: "session", workspaceRoot, runTimeoutMs: 8000,
      versioning: { agentId: "main", trajectoryId: "trajectory", requestExecutionId: "execution" },
      executePython: unused, executeShell: unused,
    });
    handle.subscribe(event => {
      observed.push(event);
      if (event.type === "tool_execution_start" && event.toolCallId === "native-1") secondToolStarted.resolve();
    });
    const result = await handle.execute(userMessage.content);
    assert.deepEqual(result.finalMessages.slice(0, 3), [...priorHistory, userMessage]);
    assert.deepEqual(result.finalMessages.filter(message => message.role === "tool").map(message => message.content),
      calls.map(call => call.output));
    const starts = observed.filter(event => event.type === "tool_execution_start");
    assert.deepEqual(starts.map(event => event.args), calls.map(call => call.args));
    const ends = observed.filter(event => event.type === "tool_execution_end");
    assert.deepEqual(ends.map(({ toolCallId, isError, result }) => ({ toolCallId, isError, content: result.content })),
      calls.map((call, index) => ({ toolCallId: `native-${index}`, isError: index === 1,
        content: [{ type: "text", text: call.output }] })));
    const inputs = observed.filter(event => event.type === "model_input");
    assert.ok(inputs.length >= 2, "each gateway model call reports its input metrics");
    for (const input of inputs) {
      if (input.type !== "model_input") continue;
      assert.equal(input.metrics.visibleToolCount, 1);
      assert.equal(input.metrics.deferredToolCount, 0, "no workspace tool in this minimal fixture stays deferred");
      assert.equal(input.metrics.disclosedToolCount, 0, "this run never disclosed a schema");
      assert.ok(input.metrics.toolsSchemaBytes > 0);
      assert.ok(input.metrics.systemPromptBytes > 0);
      assert.equal(input.metrics.selectedSkillCount, 0);
      assert.ok(input.metrics.requestId.length > 0);
    }
  } finally {
    secondToolStarted.resolve();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("mirrors a native fetch reply into the memory graph once", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-hyperbot-native-fetch-"));
  const workspaceRoot = join(dataDir, "workspace");
  await mkdir(workspaceRoot);
  const gatewayToken = "science-hyperbot-model-fixture-token";
  const fetched = "https://example.org/page";
  const pageOutput = JSON.stringify({
    status: "ok", untrustedPage: { url: fetched, title: "Example", text: "Page body.", truncated: false },
  });
  const toolCall = { id: "model-page", type: "function",
    function: { name: "fetch_webpage", arguments: JSON.stringify({ url: fetched }) } };
  const modelTools = [{ type: "function", function: { name: "fetch_webpage", description: "Read a public webpage.",
    parameters: { type: "object", properties: { url: { type: "string" } } } } }];
  const recorded: Array<{ toolCallId: string; result: unknown }> = [];
  let base: URL;
  let externalId: string;
  let state = "queued";
  const execution = () => ({ externalId, run: { id: "host-run", state, output: state === "succeeded" ? "Done." : null } });
  const priorHistory = [{ role: "user", content: "Remember the report code." },
    { role: "assistant", content: "The report code is R7." }];
  const userMessage = { role: "user", content: "Read the page." };
  const requestModel = async (messages: unknown[]) => {
    const result = await fetch(new URL(`/internal/hyperbot-model/${externalId}/v1/chat/completions`, base), {
      method: "POST", headers: { authorization: `Bearer ${gatewayToken}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "fixture", messages: [{ role: "system", content: "Fixture system prompt." }, ...messages],
        tools: modelTools, stream: true }), signal: AbortSignal.timeout(6000),
    });
    assert.equal(result.status, 200);
    assert.match(await result.text(), /data: \[DONE\]/);
  };
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", base);
      if (await handleHyperbotModelGateway(request, response, url)) return;
      if (url.pathname === "/v1/bots/bot-1/tools") {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify([{ name: "web_search", enabled: true }, { name: "fetch_webpage", enabled: true }]));
      } else if (url.pathname === "/provider/chat/completions") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        const { messages } = JSON.parse(Buffer.concat(chunks).toString());
        const followUp = messages.some((message: { role: string }) => message.role === "tool");
        const delta = followUp ? { content: "Done." } : { tool_calls: [{ index: 0, ...toolCall }] };
        response.writeHead(200, { "content-type": "text/event-stream" });
        for (const payload of [
          { choices: [{ delta }] }, { choices: [{ delta: {}, finish_reason: followUp ? "stop" : "tool_calls" }] },
        ]) response.write(`data: ${JSON.stringify(payload)}\n\n`);
        response.end("data: [DONE]\n\n");
      } else if (url.pathname === "/v1/host-executions") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        const submission = JSON.parse(Buffer.concat(chunks).toString());
        ({ externalId } = submission);
        await requestModel([...priorHistory, userMessage]);
        response.writeHead(202).end(JSON.stringify(execution()));
      } else if (url.pathname.endsWith("/events")) {
        const event = (id: number, entry: Record<string, unknown>) =>
          `id: ${id}\ndata: ${JSON.stringify({ id, runId: "host-run", attempt: 0, ...entry })}\n\n`;
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(event(1, { type: "tool.state_changed", callId: "native-page", modelToolCallId: toolCall.id,
          name: "fetch_webpage", status: "complete" }));
        await requestModel([...priorHistory, userMessage, { role: "assistant", content: "", tool_calls: [toolCall] },
          { role: "tool", tool_call_id: toolCall.id, content: pageOutput }]);
        state = "succeeded";
        response.end(event(2, { type: "run.state_changed", state }));
      } else {
        response.end(JSON.stringify(execution()));
      }
    })().catch((error: unknown) => {
      if (!response.headersSent) response.writeHead(500);
      response.end(String(error));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  try {
    const unused = async () => { throw new Error("local tools were invoked"); };
    const handle = createHyperbotAgentFactory({ url: base, token, modelRoute: "science-gateway", mode: "gateway", gatewayToken,
      botId: "bot-1", toolCatalog: { id: "science-tools", version: "1" } })({
      config: { baseUrl: new URL("provider", base).href, model: "fixture", dataDir, contextWindow: 32_768 },
      enabledConnectorIds: [], gatewayHistory: priorHistory, sessionId: "session", workspaceRoot, runTimeoutMs: 8000,
      versioning: { agentId: "main", trajectoryId: "trajectory", requestExecutionId: "execution" },
      executePython: unused, executeShell: unused, webFetch: unused as never,
      recordWebResult: async (toolCallId, result) => { recorded.push({ toolCallId, result }); },
    });
    await handle.execute(userMessage.content);
    assert.deepEqual(recorded, [{ toolCallId: toolCall.id, result: {
      kind: "fetch", toolName: "fetch_webpage", url: fetched, content: "Page body." } }],
    "the Worker's page body reaches the same graph path JiuwenSwarm's fetch uses");
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("a deferred tool the model calls unoffered is disclosed once, then runs on the retry", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-hyperbot-gateway-disclosure-"));
  const workspaceRoot = join(dataDir, "workspace");
  await mkdir(workspaceRoot);
  const gatewayToken = "science-hyperbot-model-fixture-token";
  const observed: AgentEvent[] = [];
  let base: URL;
  let externalId: string;
  let state = "queued";
  const execution = () => ({ externalId, run: { id: "host-run", state, output: state === "succeeded" ? "Done." : null } });
  const userMessage = { role: "user", content: "Use the deferred probe." };
  const toolCall = { id: "model-probe", type: "function", function: { name: "probe_deferred", arguments: "{}" } };
  // Hyperbot owns the first screen, so the probe is simply not in it.
  const modelTools = [{ type: "function", function: { name: "list_files", description: "List files.",
    parameters: { type: "object", properties: {} } } }];
  const probe = {
    deferred: true,
    description: "Probe a deferred capability.",
    execute: async () => ({ content: [{ type: "text" as const, text: "probe ran" }] }),
    label: "Deferred probe",
    name: "probe_deferred",
    parameters: { type: "object", properties: {} },
  };
  // The host claims each paused call, then reports what ScienceDiscovery resolved.
  const claimed: string[] = [];
  const resolutions: Array<{ content: string; ok: boolean }> = [];
  const resolved = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const requestModel = async (messages: unknown[]) => {
    const result = await fetch(new URL(`/internal/hyperbot-model/${externalId}/v1/chat/completions`, base), {
      method: "POST", headers: { authorization: `Bearer ${gatewayToken}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "fixture", messages: [{ role: "system", content: "Fixture system prompt." }, ...messages],
        tools: modelTools, stream: true }), signal: AbortSignal.timeout(6000),
    });
    assert.equal(result.status, 200);
    assert.match(await result.text(), /data: \[DONE\]/);
  };
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", base);
      if (await handleHyperbotModelGateway(request, response, url)) return;
      if (url.pathname === "/provider/chat/completions") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        const { messages } = JSON.parse(Buffer.concat(chunks).toString());
        // The model keeps asking for the same call until the tool answers; the
        // only thing that changes between attempts is what the host told it.
        const answered = messages.some((message: { content?: string; role: string }) =>
          message.role === "tool" && message.content === "probe ran");
        const delta = answered ? { content: "Done." } : { tool_calls: [{ index: 0, ...toolCall }] };
        response.writeHead(200, { "content-type": "text/event-stream" });
        for (const payload of [
          { choices: [{ delta }] },
          { choices: [{ delta: {}, finish_reason: answered ? "stop" : "tool_calls" }] },
        ]) response.write(`data: ${JSON.stringify(payload)}\n\n`);
        response.end("data: [DONE]\n\n");
      } else if (url.pathname === "/v1/host-executions") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        ({ externalId } = JSON.parse(Buffer.concat(chunks).toString()) as { externalId: string });
        await requestModel([userMessage]);
        response.writeHead(202).end(JSON.stringify(execution()));
      } else if (url.pathname.endsWith("/events")) {
        const event = (id: number, entry: Record<string, unknown>) =>
          `id: ${id}\ndata: ${JSON.stringify({ id, runId: "host-run", attempt: 0, ...entry })}\n\n`;
        response.writeHead(200, { "content-type": "text/event-stream" });
        for (const [index, callId] of ["host-call-1", "host-call-2"].entries()) {
          response.write(event(index + 1, { type: "tool.waiting", wait: { callId, requiresClaim: true } }));
          await resolved[index]!.promise;
          await requestModel([userMessage,
            { role: "assistant", content: "", tool_calls: [toolCall] },
            { role: "tool", tool_call_id: toolCall.id, content: resolutions[index]!.content }]);
        }
        state = "succeeded";
        response.end(event(3, { type: "run.state_changed", state }));
      } else if (/\/tools\/[^/]+\/(claim|resolve)$/.test(url.pathname)) {
        const [, callId, action] = /\/tools\/([^/]+)\/(claim|resolve)$/.exec(url.pathname)!;
        if (action === "claim") {
          claimed.push(callId!);
          response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
            callId, modelToolCallId: toolCall.id, name: "probe_deferred", parameters: {},
          }));
        } else {
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(chunk);
          const resolution = JSON.parse(Buffer.concat(chunks).toString()) as { content: string; ok: boolean };
          const index = claimed.indexOf(callId!);
          resolutions[index] = { content: resolution.content, ok: resolution.ok };
          resolved[index]!.resolve();
          response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
            callId, requiresClaim: true, kind: "job", reference: callId, expiresAt: new Date().toISOString(),
          }));
        }
      } else {
        response.end(JSON.stringify(execution()));
      }
    })().catch((error: unknown) => {
      if (!response.headersSent) response.writeHead(500);
      response.end(String(error));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  try {
    const unused = async () => { throw new Error("local tools were invoked"); };
    const handle = createHyperbotAgentFactory({ url: base, token, modelRoute: "science-gateway", mode: "gateway", gatewayToken,
      toolCatalog: { id: "science-tools", version: "1" } })({
      config: { baseUrl: new URL("provider", base).href, model: "fixture", dataDir, contextWindow: 32_768 },
      enabledConnectorIds: [], sessionId: "session", workspaceRoot, runTimeoutMs: 8000,
      versioning: { agentId: "main", trajectoryId: "trajectory", requestExecutionId: "execution" },
      executePython: unused, executeShell: unused, extraTools: [probe],
    });
    handle.subscribe(event => observed.push(event));
    const result = await handle.execute(userMessage.content);

    // The first call was refused, and the refusal carried the schema.
    assert.deepEqual(claimed, ["host-call-1", "host-call-2"], "the host paused twice and both were claimed");
    assert.equal(resolutions[0]!.ok, false);
    assert.match(resolutions[0]!.content, /deferred and had not been promoted/);
    assert.match(resolutions[0]!.content, /"parameters":\{/);

    // The retry ran the tool for real.
    assert.equal(resolutions[1]!.ok, true);
    assert.equal(resolutions[1]!.content, "probe ran");

    // One disclosure event, and it names the tool the model guessed.
    const disclosures = observed.filter(event => event.type === "tool_schema_disclosed");
    assert.equal(disclosures.length, 1);
    assert.equal(disclosures[0]!.toolName, "probe_deferred");
    assert.ok(disclosures[0]!.schemaBytes > 0);

    // The counts partition the catalog before and after the disclosure.
    const inputs = observed.flatMap(event => event.type === "model_input" ? [event.metrics] : []);
    assert.equal(inputs.length, 3, "one gateway model call per attempt");
    assert.equal(inputs[0]!.visibleToolCount, 1);
    assert.equal(inputs[0]!.deferredToolCount, 1, "only the probe stays hidden");
    assert.equal(inputs[0]!.disclosedToolCount, 0);
    assert.equal(inputs[1]!.deferredToolCount, 0, "a disclosed tool leaves the hidden count");
    assert.equal(inputs[1]!.disclosedToolCount, 1);
    assert.equal(inputs[2]!.disclosedToolCount, 1, "the disclosure survives the run");

    // The last request the host sent carries the executed result.
    const replies = result.finalMessages.filter(message => message.role === "tool").map(message => String(message.content));
    assert.deepEqual(replies, ["probe ran"]);
  } finally {
    for (const resolver of resolved) resolver.resolve();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("Hyperbot reports the final model output limit even when the worker only returns execution_failed", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-hyperbot-output-limit-"));
  const workspaceRoot = join(dataDir, "workspace");
  await mkdir(workspaceRoot);
  const gatewayToken = "science-hyperbot-model-fixture-token";
  let base: URL;
  let externalId: string;
  let outputLimit = true;
  let recover = false;
  let terminal = false;
  const execution = () => ({ externalId, run: { id: "host-run", state: terminal ? "failed" : "queued",
    error: terminal ? "execution_failed" : undefined } });
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", base);
      if (await handleHyperbotModelGateway(request, response, url)) return;
      if (url.pathname === "/provider/chat/completions") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        if (body.messages.some((message: { content?: unknown }) => message.content === "Housekeeping fixture")) {
          response.writeHead(400, { "content-type": "application/json" })
            .end(JSON.stringify({ error: { message: "unsupported housekeeping request" } }));
          return;
        }
        const end = outputLimit ? "length" : "stop";
        const answer = outputLimit ? { reasoning_content: "private reasoning" } : { content: "ok" };
        response.writeHead(200, { "content-type": "text/event-stream" });
        for (const payload of [
          { choices: [{ delta: answer }] },
          { choices: [{ delta: {}, finish_reason: end }], usage: { prompt_tokens: 40, completion_tokens: 16_384, total_tokens: 16_424 } },
        ]) response.write(`data: ${JSON.stringify(payload)}\n\n`);
        response.end("data: [DONE]\n\n");
        return;
      }
      if (url.pathname === "/v1/host-executions") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        externalId = body.externalId;
        const modelCall = async (housekeeping = false) => {
          const result = await fetch(new URL(`/internal/hyperbot-model/${externalId}/v1/chat/completions`, base), {
            method: "POST", headers: { authorization: `Bearer ${gatewayToken}`, "content-type": "application/json",
              ...(housekeeping ? { "x-sciencediscovery-model-purpose": "housekeeping" } : {}) },
            body: JSON.stringify({ model: "fixture",
              messages: [{ role: "user", content: housekeeping ? "Housekeeping fixture" : body.input }], stream: true }),
          });
          if (housekeeping) return assert.equal(result.status, 400);
          assert.equal(result.status, 200);
          assert.match(await result.text(), new RegExp(`"finish_reason":"${outputLimit ? "length" : "stop"}"`));
        };
        await modelCall();
        await modelCall(true);
        if (recover) { outputLimit = false; await modelCall(); }
        response.writeHead(202).end(JSON.stringify(execution()));
        return;
      }
      if (url.pathname.endsWith("/events")) {
        terminal = true;
        response.writeHead(200, { "content-type": "text/event-stream" }).end(
          'id: 1\ndata: {"id":1,"runId":"host-run","attempt":0,"type":"run.state_changed","state":"failed"}\n\n',
        );
        return;
      }
      response.writeHead(200).end(JSON.stringify(execution()));
    })().catch((error: unknown) => {
      if (!response.headersSent) response.writeHead(500);
      response.end(String(error));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  const unused = async () => { throw new Error("local tools were invoked"); };
  const factory = createHyperbotAgentFactory({ url: base, token, modelRoute: "science-text", mode: "gateway", gatewayToken });
  const run = (id: string) => factory({
    config: { baseUrl: new URL("/provider", base).href, model: "fixture", dataDir },
    enabledConnectorIds: [], sessionId: id, workspaceRoot,
    versioning: { agentId: "main", trajectoryId: id, requestExecutionId: id },
    executePython: unused, executeShell: unused,
  }).execute("Report the sample.");
  try {
    await assert.rejects(run("cut"), {
      message: "The model reached its output limit before completing the response (finish_reason=length, output_tokens=16384).",
    });
    recover = true;
    terminal = false;
    await assert.rejects(run("recovered"), { message: "Hyperbot execution ended with execution_failed" });
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("Hyperbot uses the installed catalog window when AgentConfig omits contextWindow", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-hyperbot-catalog-window-"));
  const workspaceRoot = join(dataDir, "workspace");
  await mkdir(workspaceRoot);
  const gatewayToken = "science-hyperbot-model-fixture-token";
  let base: URL;
  let externalId: string;
  let state = "queued";
  const execution = () => ({
    externalId,
    run: { id: "host-run", state, output: state === "succeeded" ? "Catalog window accepted." : null },
  });
  setModelCatalogSnapshot({
    fetchedAt: "2026-12-07T00:00:00.000Z",
    origin: "bundled",
    records: [{
      aliases: ["deepseek-flash"],
      contextWindow: 1_000_000,
      key: "deepseek-v4-flash",
      label: "DeepSeek V4 Flash",
      source: { retrievedAt: "2026-12-07T00:00:00.000Z", url: "https://example.test/catalog" },
    }],
    sourceUrl: "https://example.test/catalog",
  });
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", base);
      if (await handleHyperbotModelGateway(request, response, url)) return;
      if (url.pathname === "/provider/chat/completions") {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Catalog window accepted." } }] })}\n\n`);
        response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
        response.end("data: [DONE]\n\n");
      } else if (url.pathname === "/v1/host-executions") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        const submission = JSON.parse(Buffer.concat(chunks).toString());
        ({ externalId } = submission);
        // 1_000_000 - DEFAULT_MODEL_MAX_TOKENS(65_536)
        assert.equal(submission.context.windowTokens, 934_464);
        const modelRequest = await fetch(new URL(`/internal/hyperbot-model/${externalId}/v1/chat/completions`, base), {
          method: "POST",
          headers: { authorization: `Bearer ${gatewayToken}`, "content-type": "application/json" },
          body: JSON.stringify({
            model: "deepseek-flash",
            messages: [{ role: "user", content: "List two tea polyphenol papers." }],
            stream: true,
          }),
          signal: AbortSignal.timeout(6000),
        });
        assert.equal(modelRequest.status, 200);
        await modelRequest.text();
        state = "succeeded";
        response.writeHead(202).end(JSON.stringify(execution()));
      } else if (url.pathname.endsWith("/events")) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(`id: 1\ndata: ${JSON.stringify({
          id: 1, runId: "host-run", attempt: 0, type: "run.state_changed", state,
        })}\n\n`);
      } else {
        response.end(JSON.stringify(execution()));
      }
    })().catch((error: unknown) => {
      if (!response.headersSent) response.writeHead(500);
      response.end(String(error));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  try {
    const unused = async () => { throw new Error("local tools were invoked"); };
    const handle = createHyperbotAgentFactory({
      url: base, token, modelRoute: "science-gateway", mode: "gateway", gatewayToken,
    })({
      // Omit contextWindow on purpose: catalog must supply Flash's 1M window.
      config: { baseUrl: new URL("provider", base).href, model: "deepseek-flash", dataDir },
      enabledConnectorIds: [], sessionId: "session", workspaceRoot, runTimeoutMs: 8000,
      versioning: { agentId: "main", trajectoryId: "trajectory", requestExecutionId: "execution" },
      executePython: unused, executeShell: unused,
    });
    const result = await handle.execute("List two tea polyphenol papers.");
    assert.equal(result.finalMessages.at(-1)?.role, "assistant");
  } finally {
    setModelCatalogSnapshot(undefined);
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("Hyperbot resolves the effective env window before clamping its output budget and host window", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-hyperbot-env-window-"));
  const workspaceRoot = join(dataDir, "workspace");
  await mkdir(workspaceRoot);
  const gatewayToken = "science-hyperbot-model-fixture-token";
  let base: URL;
  let externalId: string;
  let state = "queued";
  const submissions: Array<Record<string, any>> = [];
  const providerBodies: Array<Record<string, any>> = [];
  const saved = {
    contextModel: process.env.SCIENCE_AGENT_CONTEXT_MODEL_MAX_TOKENS,
    contextReserve: process.env.SCIENCE_AGENT_CONTEXT_OUTPUT_RESERVE_TOKENS,
    contextWindow: process.env.SCIENCE_AGENT_CONTEXT_WINDOW_TOKENS,
    llmMax: process.env.SCIENCE_AGENT_LLM_MAX_TOKENS,
  };
  const execution = () => ({
    externalId,
    run: { id: "host-run", state, output: state === "succeeded" ? "Window accepted." : null },
  });
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", base);
      if (await handleHyperbotModelGateway(request, response, url)) return;
      if (url.pathname === "/provider/chat/completions") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        providerBodies.push(JSON.parse(Buffer.concat(chunks).toString()));
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Window accepted." } }] })}\n\n`);
        response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
        response.end("data: [DONE]\n\n");
      } else if (url.pathname === "/v1/host-executions") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        const submission = JSON.parse(Buffer.concat(chunks).toString());
        submissions.push(submission);
        ({ externalId } = submission);
        const modelRequest = await fetch(new URL(`/internal/hyperbot-model/${externalId}/v1/chat/completions`, base), {
          method: "POST",
          headers: { authorization: `Bearer ${gatewayToken}`, "content-type": "application/json" },
          body: JSON.stringify({
            model: "fixture",
            messages: [{ role: "user", content: "Reply with the window result." }],
            stream: true,
          }),
          signal: AbortSignal.timeout(6000),
        });
        assert.equal(modelRequest.status, 200);
        await modelRequest.text();
        state = "succeeded";
        response.writeHead(202).end(JSON.stringify(execution()));
      } else if (url.pathname.endsWith("/events")) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(`id: 1\ndata: ${JSON.stringify({
          id: 1, runId: "host-run", attempt: 0, type: "run.state_changed", state,
        })}\n\n`);
      } else {
        response.end(JSON.stringify(execution()));
      }
    })().catch((error: unknown) => {
      if (!response.headersSent) response.writeHead(500);
      response.end(String(error));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  try {
    delete process.env.SCIENCE_AGENT_CONTEXT_OUTPUT_RESERVE_TOKENS;
    delete process.env.SCIENCE_AGENT_CONTEXT_WINDOW_TOKENS;
    process.env.SCIENCE_AGENT_LLM_MAX_TOKENS = "65536";
    const scenarios = [
      { label: "default 131072 window", envModel: undefined, wireMaxTokens: 32_768, hostWindowTokens: 98_304 },
      { label: "env window 32768", envModel: "32768", wireMaxTokens: 8_192, hostWindowTokens: 24_576 },
      { label: "env window 8192", envModel: "8192", wireMaxTokens: 2_048, hostWindowTokens: 6_144 },
    ];
    for (const scenario of scenarios) {
      if (scenario.envModel === undefined) delete process.env.SCIENCE_AGENT_CONTEXT_MODEL_MAX_TOKENS;
      else process.env.SCIENCE_AGENT_CONTEXT_MODEL_MAX_TOKENS = scenario.envModel;
      state = "queued";
      submissions.length = 0;
      providerBodies.length = 0;
      const unused = async () => { throw new Error("local tools were invoked"); };
      const handle = createHyperbotAgentFactory({
        url: base, token, modelRoute: "science-gateway", mode: "gateway", gatewayToken,
      })({
        config: { baseUrl: new URL("provider", base).href, model: "fixture", dataDir, contextWindow: 131_072 },
        enabledConnectorIds: [], sessionId: `session-${scenario.envModel ?? "default"}`, workspaceRoot, runTimeoutMs: 8000,
        versioning: { agentId: "main", trajectoryId: `trajectory-${scenario.envModel ?? "default"}`, requestExecutionId: `execution-${scenario.envModel ?? "default"}` },
        executePython: unused, executeShell: unused,
      });
      const result = await handle.execute("Reply with the window result.");
      assert.equal(result.finalMessages.at(-1)?.role, "assistant");
      assert.equal(submissions.length, 1);
      assert.equal(submissions[0]?.context?.windowTokens, scenario.hostWindowTokens,
        `${scenario.label} must size the host window from the resolved budget`);
      assert.equal(providerBodies.length, 1);
      assert.equal(providerBodies[0]?.max_tokens, scenario.wireMaxTokens,
        `${scenario.label} must clamp the wire output ceiling to the same reserve`);
    }
  } finally {
    for (const [name, value] of [
      ["SCIENCE_AGENT_CONTEXT_MODEL_MAX_TOKENS", saved.contextModel],
      ["SCIENCE_AGENT_CONTEXT_OUTPUT_RESERVE_TOKENS", saved.contextReserve],
      ["SCIENCE_AGENT_CONTEXT_WINDOW_TOKENS", saved.contextWindow],
      ["SCIENCE_AGENT_LLM_MAX_TOKENS", saved.llmMax],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("Hyperbot rejects an over-window model request locally with a typed 400 and never calls the provider", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-hyperbot-context-budget-"));
  const workspaceRoot = join(dataDir, "workspace");
  await mkdir(workspaceRoot);
  const gatewayToken = "science-hyperbot-context-budget-token";
  let base: URL;
  let externalId: string;
  let state = "queued";
  let providerCalls = 0;
  let gatewayStatus = 0;
  let gatewayCode: string | undefined;
  const execution = () => ({
    externalId,
    run: { id: "host-run", state, output: state === "succeeded" ? "Accepted." : null },
  });
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", base);
      if (await handleHyperbotModelGateway(request, response, url)) return;
      if (url.pathname === "/provider/chat/completions") {
        providerCalls += 1;
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Accepted." } }] })}\n\n`);
        response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
        response.end("data: [DONE]\n\n");
      } else if (url.pathname === "/v1/host-executions") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        ({ externalId } = JSON.parse(Buffer.concat(chunks).toString()));
        const modelRequest = await fetch(new URL(`/internal/hyperbot-model/${externalId}/v1/chat/completions`, base), {
          method: "POST",
          headers: { authorization: `Bearer ${gatewayToken}`, "content-type": "application/json" },
          body: JSON.stringify({
            model: "fixture",
            messages: [{ role: "user", content: "x".repeat(200_000) }],
            stream: true,
          }),
          signal: AbortSignal.timeout(6000),
        });
        gatewayStatus = modelRequest.status;
        gatewayCode = ((await modelRequest.json()) as { error?: { code?: string } }).error?.code;
        state = "failed";
        response.writeHead(202).end(JSON.stringify(execution()));
      } else if (url.pathname.endsWith("/events")) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(`id: 1\ndata: ${JSON.stringify({
          id: 1, runId: "host-run", attempt: 0, type: "run.state_changed", state,
        })}\n\n`);
      } else {
        response.end(JSON.stringify(execution()));
      }
    })().catch((error: unknown) => {
      if (!response.headersSent) response.writeHead(500);
      response.end(String(error));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  try {
    const unused = async () => { throw new Error("local tools were invoked"); };
    const handle = createHyperbotAgentFactory({
      url: base, token, modelRoute: "science-gateway", mode: "gateway", gatewayToken,
    })({
      config: { baseUrl: new URL("provider", base).href, model: "fixture", dataDir, contextWindow: 32_768 },
      enabledConnectorIds: [], sessionId: "session", workspaceRoot, runTimeoutMs: 8000,
      versioning: { agentId: "main", trajectoryId: "trajectory", requestExecutionId: "execution" },
      executePython: unused, executeShell: unused,
    });
    await assert.rejects(handle.execute("Fetch a very large report."), /Context window exceeded/);
    assert.equal(gatewayStatus, 400, "the local budget rejection is a 400, not an upstream failure");
    assert.equal(gatewayCode, "context-window-exceeded");
    assert.equal(providerCalls, 0, "the provider is never called once the request cannot fit");
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("Hyperbot gateway rewrites a switched-off selected MCP tool rejection on the model wire", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-hyperbot-disabled-mcp-"));
  const workspaceRoot = join(dataDir, "workspace");
  await mkdir(workspaceRoot);
  const gatewayToken = randomUUID();
  const sourceId = "custom-0123456789ab";
  const serverName = "Local echo";
  const toolName = `mcp__${sourceId}__echo`;
  let base: URL;
  let externalId = "";
  let state = "queued";
  const execution = () => ({
    externalId,
    run: { id: "host-run", state, output: state === "succeeded" ? "Done." : null },
  });
  const rawHistory = [
    { role: "user", content: "Use echo." },
    { role: "assistant", content: "", tool_calls: [{ id: "echo-call", type: "function", function: { name: toolName, arguments: "{}" } }] },
    { role: "tool", tool_call_id: "echo-call", content: `Ability not found in resource_mgr: ${toolName}` },
  ];
  const originalHistory = structuredClone(rawHistory);
  let providerMessages: Array<Record<string, unknown>> = [];
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", base);
      if (await handleHyperbotModelGateway(request, response, url)) return;
      if (url.pathname === "/provider/chat/completions") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString()) as { messages: Array<Record<string, unknown>> };
        providerMessages = body.messages;
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Done." } }] })}\n\n`);
        response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
        response.end("data: [DONE]\n\n");
      } else if (url.pathname === "/v1/host-executions") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        ({ externalId } = JSON.parse(Buffer.concat(chunks).toString()) as { externalId: string });
        const result = await fetch(new URL(`/internal/hyperbot-model/${externalId}/v1/chat/completions`, base), {
          method: "POST",
          headers: { authorization: `Bearer ${gatewayToken}`, "content-type": "application/json" },
          body: JSON.stringify({ model: "fixture", messages: rawHistory, stream: true }),
          signal: AbortSignal.timeout(6000),
        });
        assert.equal(result.status, 200);
        await result.text();
        state = "succeeded";
        response.writeHead(202).end(JSON.stringify(execution()));
      } else if (url.pathname.endsWith("/events")) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(`id: 1\ndata: ${JSON.stringify({
          id: 1, runId: "host-run", attempt: 0, type: "run.state_changed", state,
        })}\n\n`);
      } else {
        response.end(JSON.stringify(execution()));
      }
    })().catch((error: unknown) => {
      if (!response.headersSent) response.writeHead(500);
      response.end(String(error));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  try {
    const unused = async () => { throw new Error("local tools were invoked"); };
    const handle = createHyperbotAgentFactory({
      url: base, token, modelRoute: "science-gateway", mode: "gateway", gatewayToken,
    })({
      config: { baseUrl: new URL("provider", base).href, model: "fixture", dataDir },
      enabledConnectorIds: [sourceId],
      disabledMcpSources: [{ sourceId, name: serverName }],
      sessionId: "disabled-mcp", workspaceRoot, runTimeoutMs: 8000,
      versioning: { agentId: "main", trajectoryId: "disabled-mcp", requestExecutionId: "disabled-mcp" },
      executePython: unused, executeShell: unused,
    });
    await handle.execute("Use echo.");
    const toolMessage = providerMessages.find((message) => message.role === "tool");
    assert.ok(toolMessage);
    const error = JSON.parse(String(toolMessage.content)).error;
    assert.equal(error.code, "MCP_SERVER_DISABLED");
    assert.equal(error.server, serverName);
    assert.equal(error.sourceId, sourceId);
    assert.equal(error.tool, toolName);
    assert.equal(error.retryable, false);
    assert.equal(error.dispatched, false);
    assert.match(error.message, /switched off in Settings › MCP/);
    assert.match(error.guidance, /Do not claim this tool returned results/);
    assert.deepEqual(rawHistory, originalHistory, "raw supplied history is not mutated");
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("Hyperbot is opt-in and protects the application token from cleartext non-loopback endpoints", () => {
  assert.equal(configuredAgentExecutor({}).name, "native");
  assert.equal(configuredAgentExecutor({ SCIENCE_AGENT_EXECUTOR: "jiuwenswarm", SCIENCE_AGENT_ADAPTER_URL: "http://127.0.0.1" }).name, "jiuwenswarm");
  assert.throws(() => configuredAgentExecutor({ SCIENCE_AGENT_EXECUTOR: "hyperbot-typo" }), /SCIENCE_AGENT_EXECUTOR/);
  assert.equal(hyperbotConfigFromEnv({ SCIENCE_AGENT_EXECUTOR: "jiuwenswarm" }), undefined);
  // Selected but unconfigured: no connection settings is not a startup error.
  assert.equal(hyperbotConfigFromEnv({ SCIENCE_AGENT_EXECUTOR: "hyperbot" }), undefined);
  const unconfigured = configuredAgentExecutor({ SCIENCE_AGENT_EXECUTOR: "hyperbot" });
  assert.equal(unconfigured.name, "hyperbot");
  assert.throws(() => unconfigured.factory({} as never), /Hyperbot needs/);
  assert.throws(() => hyperbotConfigFromEnv({
    SCIENCE_AGENT_EXECUTOR: "hyperbot", SCIENCE_AGENT_HYPERBOT_URL: "http://host.example",
    SCIENCE_AGENT_HYPERBOT_TOKEN: token, SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE: "science-text", SCIENCE_AGENT_HYPERBOT_MODEL: "fixture",
  }), /HTTPS or loopback/);
});

test("Hyperbot omits a model-turn budget unless the caller sets one", () => {
  const unused = async () => { throw new Error("unused"); };
  const baseOptions = {
    config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir: "/tmp" },
    enabledConnectorIds: [] as string[],
    sessionId: "session",
    workspaceRoot: "/tmp",
    executePython: unused,
    executeShell: unused,
  };
  const factory = createHyperbotAgentFactory({
    url: new URL("http://127.0.0.1:9/"),
    token,
    modelRoute: "science-text",
    mode: "gateway",
    gatewayToken: token,
  });
  assert.equal(factory(baseOptions).enforcedMaxModelTurns, undefined,
    "main runs omit maxModelTurns and must not inherit a silent 128 default");
  assert.equal(factory({ ...baseOptions, maxModelTurns: 40 }).enforcedMaxModelTurns, 40,
    "an explicit budget is still enforced");
  assert.equal(factory({ ...baseOptions, maxModelTurns: 4096 }).enforcedMaxModelTurns, 1024,
    "the Hyperbot safety backstop still clamps an explicit budget");
  const unlimited = createHyperbotAgentFactory({
    url: new URL("http://127.0.0.1:9/"),
    token,
    modelRoute: "science-text",
    mode: "gateway",
    gatewayToken: token,
    unlimitedModelTurns: true,
  });
  assert.equal(unlimited({ ...baseOptions, maxModelTurns: 40 }).enforcedMaxModelTurns, undefined,
    "SCIENCE_AGENT_HYPERBOT_UNLIMITED_MODEL_TURNS still clears any budget");
});

test("bridges propose_bot_memory waiting_user through the owner token and resumes", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-hyperbot-mem-approval-"));
  const ownerToken = "science-hyperbot-owner-fixture-token";
  const approvals: Array<{ resource: string; summary: string; toolCallId?: string; description?: unknown }> = [];
  const resolves: string[] = [];
  let state = "queued";
  let actionStatus = "pending";
  let submitted: Record<string, unknown> | undefined;
  const runView = () => ({ externalId: submitted?.externalId, run: {
    id: "host-run", state, attempt: 0,
    output: state === "succeeded" ? "Preference saved." : null,
  } });
  const server = createServer(async (request, response) => {
    const auth = request.headers.authorization;
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/v1/host-executions") {
      if (auth !== `Bearer ${token}`) { response.writeHead(401).end(); return; }
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      submitted = JSON.parse(Buffer.concat(chunks).toString());
      state = "waiting_user";
      response.writeHead(202, { "content-type": "application/json" }).end(JSON.stringify(runView()));
      return;
    }
    if (url.pathname.endsWith("/events")) {
      if (auth !== `Bearer ${token}`) { response.writeHead(401).end(); return; }
      response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      if (state === "succeeded") {
        const event = (id: number, entry: Record<string, unknown>) =>
          `id: ${id}\ndata: ${JSON.stringify({ id, runId: "host-run", attempt: 0, ...entry })}\n\n`;
        response.end(event(1, { type: "model.call_started", callId: "model-1", purpose: "agent", modelId: "fixture" })
          + event(2, { type: "run.state_changed", state: "succeeded" }));
      } else {
        // Parked in waiting_user with no claimable host-tool wait.
        response.end();
      }
      return;
    }
    if (url.pathname === "/v1/actions") {
      if (auth !== `Bearer ${ownerToken}`) { response.writeHead(403).end(JSON.stringify({ error: "human_action_required" })); return; }
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(actionStatus === "pending" ? [{
        id: "action-memory-1",
        runId: "host-run",
        botId: "bot-1",
        toolName: "propose_bot_memory",
        kind: "approval",
        status: "pending",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        parameters: { text: "Prefer Japanese replies." },
        resolution: null,
      }] : []));
      return;
    }
    if (url.pathname === "/v1/actions/action-memory-1/resolve") {
      if (auth !== `Bearer ${ownerToken}`) { response.writeHead(403).end(JSON.stringify({ error: "human_action_required" })); return; }
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      resolves.push(body.decision);
      actionStatus = body.decision === "approve" ? "approved" : "denied";
      state = "succeeded";
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        id: "action-memory-1", kind: "approval", toolName: "propose_bot_memory", status: actionStatus,
        parameters: { text: "Prefer Japanese replies." }, resolution: { decision: body.decision },
      }));
      return;
    }
    if (auth !== `Bearer ${token}`) { response.writeHead(401).end(); return; }
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(runView()));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const unused = async () => { throw new Error("local tools were invoked"); };
    const handle = createHyperbotAgentFactory({
      url: new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`),
      token, ownerToken, modelRoute: "science-text", mode: "fixed", model: "fixture",
    })({
      config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir },
      enabledConnectorIds: [], sessionId: "session", workspaceRoot: dataDir, runTimeoutMs: 8_000,
      versioning: { agentId: "main", trajectoryId: "traj-mem", requestExecutionId: "exec-mem" },
      executePython: unused, executeShell: unused,
      requestApproval: async (request) => {
        approvals.push(request);
        return "allow_once";
      },
    });
    const result = await handle.execute("Please remember that I prefer Japanese.");
    assert.equal(result.finalMessages.at(-1)?.content, "Preference saved.");
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0]?.resource, "hyperbot:propose_bot_memory");
    assert.equal(approvals[0]?.toolCallId, "action-memory-1");
    assert.deepEqual(approvals[0]?.description, {
      kind: "tool-call", toolName: "propose_bot_memory", detail: "Prefer Japanese replies.",
    });
    assert.deepEqual(resolves, ["approve"]);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("names waiting_computer instead of the generic cannot-handle error", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-hyperbot-waiting-computer-"));
  let submitted: Record<string, unknown> | undefined;
  const server = createServer(async (request, response) => {
    if (request.headers.authorization !== `Bearer ${token}`) { response.writeHead(401).end(); return; }
    if (request.url === "/v1/host-executions") {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      submitted = JSON.parse(Buffer.concat(chunks).toString());
      response.writeHead(202).end(JSON.stringify({
        externalId: submitted?.externalId, run: { id: "host-run", state: "waiting_computer", attempt: 0, output: null },
      }));
      return;
    }
    if (request.url?.endsWith("/events")) {
      response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" }).end();
      return;
    }
    response.end(JSON.stringify({
      externalId: submitted?.externalId, run: { id: "host-run", state: "waiting_computer", attempt: 0, output: null },
    }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const unused = async () => { throw new Error("unused"); };
    const handle = createHyperbotAgentFactory({
      url: new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`),
      token, modelRoute: "science-text", mode: "fixed", model: "fixture",
    })({
      config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir },
      enabledConnectorIds: [], sessionId: "session", workspaceRoot: dataDir, runTimeoutMs: 4_000,
      versioning: { agentId: "main", trajectoryId: "traj-cua", requestExecutionId: "exec-cua" },
      executePython: unused, executeShell: unused,
    });
    await assert.rejects(handle.execute("Take over the desktop."), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /waiting_computer|desktop computer use/);
      assert.doesNotMatch(error.message, /cannot handle/);
      return true;
    });
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("Hyperbot terminates a blocked workflow instead of resolving it as an ordinary tool error", async context => {
  const root = await mkdtemp(join(tmpdir(), "sd-hyperbot-block-"));
  const workspaceRoot = join(root, "workspace");
  await mkdir(workspaceRoot);
  let externalId = "";
  let claims = 0;
  let resolutions = 0;
  let emit: (id: number) => void;
  const server = createServer((request, response) => {
    const path = request.url ?? "";
    const reply = (state: string) => response.writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ externalId, run: { id: "host-run", state } }));
    if (path === "/v1/host-executions") {
      let body = "";
      request.on("data", chunk => { body += chunk; });
      request.on("end", () => { externalId = JSON.parse(body).externalId; reply("queued"); });
    } else if (path.includes("/events")) {
      response.writeHead(200, { "content-type": "text/event-stream" });
      emit = id => response.write(`id: ${id}\ndata: ${JSON.stringify({ id, runId: "host-run", attempt: 0, type: "tool.waiting",
        wait: { callId: `host-call-${id}`, requiresClaim: true } })}\n\n`);
      emit(1);
    } else if (path.endsWith("/claim")) {
      claims++;
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        callId: `host-call-${claims}`, modelToolCallId: `model-call-${claims}`, name: "task",
        parameters: { description: "Analyze", prompt: "Analyze", specialistId: "engineer" },
      }));
    } else if (path.endsWith("/resolve")) {
      resolutions++;
      reply("running");
      if (resolutions < 3) emit(resolutions + 1);
    } else {
      // A plain execution read happens before each tool runs (#2516's
      // pre-execute guard). This fixture's run is still going, so report that
      // rather than a terminal state; it lists no waits, which the guard reads
      // as an older host that does not report them.
      reply("running");
    }
  });
  context.after(async () => {
    server.closeAllConnections();
    server.close();
    await rm(root, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  const unused = async () => { throw new Error("unused"); };
  const dispatch = createAnalysisDispatcher();
  const handle = createHyperbotAgentFactory({ url: base, token, modelRoute: "science-gateway", mode: "gateway",
    gatewayToken: crypto.randomUUID(), toolCatalog: { id: "science-tools", version: "1" } })({
    config: { baseUrl: new URL("provider", base).href, model: "fixture", dataDir: root, contextWindow: 32_768 },
    enabledConnectorIds: [], sessionId: "session", workspaceRoot, runTimeoutMs: 5000,
    versioning: { agentId: "main", trajectoryId: "trajectory", requestExecutionId: "execution" },
    executePython: unused, executeShell: unused, analysisPreflightEnabled: true,
    runSubagent: async input => {
      dispatch({ input, role: input.specialistId, contract: { required: ["engineer", "reviewer"], after: new Map(),
        analysisPreflight: { engineerId: "engineer", reviewerId: "reviewer" } },
        scope: new Set(["run"]), tasks: [], getTask: () => undefined, publishedPaths: () => [] });
      throw new Error("A child cannot start without evidence");
    },
  });
  await assert.rejects(handle.execute("Analyze"), error => error instanceof WorkflowDispatchBlocked && /Grouping planning requires/.test(error.message));
  assert.equal(claims, 3);
  assert.equal(resolutions, 2);
});

test("emits agent-build enter/done before host submission and closes on build failure", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-hyperbot-perf-build-"));
  let buildDoneBeforeSubmit = false;
  let logAtSubmit = "";
  let submittedId: string | undefined;
  const server = createServer(async (request, response) => {
    if (request.headers.authorization !== `Bearer ${token}`) { response.writeHead(401).end(); return; }
    if (request.url === "/v1/host-executions") {
      logAtSubmit = await readFile(join(dataDir, "logs", "api.log"), "utf8");
      buildDoneBeforeSubmit = /component=agent-build phase=done/.test(logAtSubmit);
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString()) as { externalId: string };
      submittedId = body.externalId;
      response.writeHead(202).end(JSON.stringify({
        externalId: submittedId, run: { id: "host-run", state: "waiting_computer", attempt: 0, output: null },
      }));
      return;
    }
    if (request.url?.endsWith("/events")) {
      response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" }).end();
      return;
    }
    response.end(JSON.stringify({
      externalId: submittedId, run: { id: "host-run", state: "waiting_computer", attempt: 0, output: null },
    }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    configureApiLogging(dataDir);
    const unused = async () => { throw new Error("unused"); };
    const factory = createHyperbotAgentFactory({
      url: new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`),
      token, modelRoute: "science-text", mode: "fixed", model: "fixture",
    });

    // Validation failure before submission still closes the agent-build pair.
    const invalidHandle = factory({
      config: { baseUrl: "https://model.example/v1", model: "other-model", dataDir },
      enabledConnectorIds: [], sessionId: "session-fail", workspaceRoot: dataDir, runTimeoutMs: 4_000,
      versioning: { agentId: "main", trajectoryId: "traj-fail", requestExecutionId: "exec-fail" },
      executePython: unused, executeShell: unused,
    });
    await assert.rejects(invalidHandle.execute("Hello"), /Select the ScienceDiscovery model/);

    const validHandle = factory({
      config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir },
      enabledConnectorIds: [], sessionId: "session-ok", workspaceRoot: dataDir, runTimeoutMs: 4_000,
      versioning: { agentId: "main", trajectoryId: "traj-ok", requestExecutionId: "exec-ok" },
      executePython: unused, executeShell: unused,
    });
    await assert.rejects(validHandle.execute("Hello"), /waiting_computer/);

    assert.equal(buildDoneBeforeSubmit, true, "agent-build must close before host submission");
    assert.match(logAtSubmit, /component=agent-build phase=enter/);
    assert.match(logAtSubmit, /component=agent-build phase=done/);
    const lines = (await readFile(join(dataDir, "logs", "api.log"), "utf8"))
      .split("\n")
      .filter((line) => line.includes("component=agent-build "));
    assert.equal(lines.filter((line) => line.includes("phase=enter")).length, 2);
    assert.equal(lines.filter((line) => line.includes("phase=done")).length, 2);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(dataDir, { recursive: true, force: true });
  }
});

/**
 * The parts of `SessionStore` a permission wait touches, so the expiry and
 * late-decision cases run through the real `waitForPermissionDecision` (#2516).
 */
function pendingApprovalStore() {
  const cards = new Map<string, PermissionRequest>();
  const store = {
    cancelPendingPermissionRequest: async (id: string) => {
      const card = cards.get(id);
      if (!card || card.state !== "pending") return undefined;
      card.state = "cancelled";
      return card;
    },
    expirePendingPermissionRequest: async (id: string) => {
      const card = cards.get(id);
      if (!card || card.state !== "pending") return undefined;
      card.state = "expired";
      card.decidedAt = new Date().toISOString();
      return card;
    },
    // An allowed decision is only read back once its epoch still exists.
    getPermissionEpoch: (id: string) => ({ id }) as never,
    getPermissionRequest: (id: string) => cards.get(id),
  };
  return {
    cards,
    store: store as unknown as SessionStore,
    open(toolCallId: string, resource = "workspace-code", summary = `Run ${toolCallId}`): PermissionRequest {
      const card = {
        action: "code", createdAt: new Date().toISOString(), id: `permission-${toolCallId}`, resource,
        state: "pending", summary, toolCallId,
      } as PermissionRequest;
      cards.set(card.id, card);
      return card;
    },
    /** The person clicking the card; returns false when it is no longer open. */
    decide(id: string): boolean {
      const card = cards.get(id);
      if (!card || card.state !== "pending") return false;
      card.state = "allowed";
      card.decision = "allowed";
      card.decisionEpochId = "epoch-1";
      return true;
    },
  };
}

/**
 * A Hyperbot host execution that pauses one claimable tool, with the pause's
 * expiry, its eventual terminal state and the receipt all under test control.
 */
function hostApprovalServer() {
  let base: URL;
  let externalId = "";
  let state = "running";
  let error: string | undefined;
  let expiresAt = new Date(Date.now() + 60_000).toISOString();
  let waitListed = true;
  let readDelayMs = 0;
  let stream: ServerResponse | undefined;
  const claims: string[] = [];
  const resolutions: Array<{ content: string; ok: boolean }> = [];
  const execution = () => ({
    externalId,
    run: { attempt: 0, id: "host-run", output: state === "succeeded" ? "Probe finished." : null, state,
      ...(error ? { error } : {}) },
    ...(waitListed ? { wait: { callId: "host-call-1", expiresAt, kind: "job", reference: "job-1", requiresClaim: true } } : {}),
  });
  const event = (id: number, entry: Record<string, unknown>) =>
    `id: ${id}\ndata: ${JSON.stringify({ attempt: 0, id, runId: "host-run", ...entry })}\n\n`;
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (request.method === "POST" && url.pathname === "/v1/host-executions") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        ({ externalId } = JSON.parse(Buffer.concat(chunks).toString()) as { externalId: string });
        response.writeHead(202, { "content-type": "application/json" }).end(JSON.stringify(execution()));
        return;
      }
      if (url.pathname.endsWith("/events")) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(event(1, { type: "tool.waiting", wait: {
          callId: "host-call-1", expiresAt, kind: "job", reference: "job-1", requiresClaim: true,
        } }));
        stream = response;
        return;
      }
      if (/\/tools\/[^/]+\/claim$/u.test(url.pathname)) {
        const callId = /\/tools\/([^/]+)\/claim$/u.exec(url.pathname)![1]!;
        claims.push(callId);
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          callId, modelToolCallId: "model-probe", name: "probe_guarded", parameters: {},
        }));
        return;
      }
      if (/\/tools\/[^/]+\/resolve$/u.test(url.pathname)) {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        const resolution = JSON.parse(Buffer.concat(chunks).toString()) as { content: string; ok: boolean };
        // Hyperbot's own guard for a wait that expired or whose run ended.
        if (state !== "running" || !waitListed || Date.parse(expiresAt) <= Date.now()) {
          response.writeHead(409, { "content-type": "application/json" })
            .end(JSON.stringify({ code: "host_tool_wait_closed" }));
          return;
        }
        resolutions.push(resolution);
        waitListed = false;
        state = "succeeded";
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          callId: "host-call-1", expiresAt, kind: "job", reference: "job-1", requiresClaim: true,
        }));
        stream?.write(event(2, { type: "tool.wait_resolved", callId: "host-call-1", ok: resolution.ok }));
        stream?.write(event(3, { callId: "model-1", executionId: "exec", modelId: "fixture", purpose: "agent", type: "model.call_started" }));
        stream?.write(event(4, { state: "succeeded", type: "run.state_changed" }));
        stream?.end();
        return;
      }
      if (readDelayMs && request.method === "GET") await delay(readDelayMs);
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(execution()));
    })().catch((failure: unknown) => {
      if (!response.headersSent) response.writeHead(500);
      response.end(String(failure));
    });
  });
  return {
    claims,
    resolutions,
    async listen(): Promise<URL> {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      base = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
      return base;
    },
    async close(): Promise<void> {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((failure) => failure ? reject(failure) : resolve()));
    },
    setExpiresAt(value: string) { expiresAt = value; },
    /** Hold a read, so it answers only after the pause deadline has passed. */
    setReadDelay(value: number) { readDelayMs = value; },
    /** End the paused run on Hyperbot's side and close the event stream. */
    endWithTerminal(nextState: string, reason?: string) {
      state = nextState;
      error = reason;
      stream?.write(event(9, { state: nextState, type: "run.state_changed", ...(reason ? { error: reason } : {}) }));
      stream?.end();
    },
  };
}

/** A guarded probe whose SD permission wait is the real one the run would use. */
function guardedApprovalAgent(options: {
  base: URL;
  dataDir: string;
  store: ReturnType<typeof pendingApprovalStore>;
  waits: Map<string, ExternalPermissionWait>;
  workspaceRoot: string;
  /** The run-level permissionWaitTimeoutMs this run uses; 0 = unlimited. */
  runLimitMs?: number;
}) {
  const executed: string[] = [];
  const probe = {
    description: "Run a guarded probe.",
    label: "Guarded probe",
    name: "probe_guarded",
    parameters: { properties: {}, type: "object" },
    execute: async (toolCallId: string, _parameters: unknown, signal?: AbortSignal) => {
      const external = options.waits.get(toolCallId);
      const card = options.store.open(toolCallId);
      await waitForPermissionDecision(
        options.store.store, card, effectivePermissionWaitMs(options.runLimitMs ?? 0, external), signal, undefined, external,
      );
      executed.push(toolCallId);
      return { content: [{ text: "probe ran", type: "text" as const }] };
    },
  };
  const handle = createHyperbotAgentFactory({
    mode: "fixed", model: "fixture", modelRoute: "science-text", token,
    toolCatalog: { id: "science-tools", version: "1" },
    url: options.base,
  })({
    config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir: options.dataDir },
    enabledConnectorIds: [], externalApprovalWaits: options.waits, extraTools: [probe],
    sessionId: "session", workspaceRoot: options.workspaceRoot,
    versioning: { agentId: "main", requestExecutionId: "exec-approval", trajectoryId: "traj-approval" },
    executePython: async () => { throw new Error("local tools were invoked"); },
    executeShell: async () => { throw new Error("local tools were invoked"); },
  });
  return { executed, handle };
}

async function waitForCard(store: ReturnType<typeof pendingApprovalStore>): Promise<PermissionRequest> {
  while (!store.cards.size) await delay(20);
  return [...store.cards.values()][0]!;
}

test("the effective approval wait is the sooner of the run limit and Hyperbot's remaining pause", () => {
  const inTenSeconds = new Date(Date.now() + 10_000).toISOString();
  // The published default stays unlimited; Hyperbot's own pause still bounds it.
  const bounded = effectivePermissionWaitMs(0, { expiresAt: inTenSeconds });
  assert.ok(bounded > 9_000 && bounded <= 10_000, `expected the pause's remainder, got ${bounded}`);
  // A shorter run-level limit wins, a longer one cannot extend the pause.
  assert.equal(effectivePermissionWaitMs(500, { expiresAt: inTenSeconds }), 500);
  assert.ok(Math.abs(effectivePermissionWaitMs(600_000, { expiresAt: inTenSeconds }) - bounded) <= 5);
  // Without an executor pause the run-level value is unchanged, zero included.
  assert.equal(effectivePermissionWaitMs(0), 0);
  assert.equal(effectivePermissionWaitMs(1_234), 1_234);
  // An already-expired pause is one millisecond, never a negative duration.
  assert.equal(effectivePermissionWaitMs(0, { expiresAt: new Date(Date.now() - 5_000).toISOString() }), 1);
});

test("a host tool approval expires with Hyperbot's pause and a late decision runs nothing", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-hyperbot-approval-expiry-"));
  const workspaceRoot = join(dataDir, "workspace");
  await mkdir(workspaceRoot);
  const fixture = hostApprovalServer();
  fixture.setExpiresAt(new Date(Date.now() + 400).toISOString());
  const base = await fixture.listen();
  const store = pendingApprovalStore();
  const waits = new Map<string, ExternalPermissionWait>();
  const { executed, handle } = guardedApprovalAgent({ base, dataDir, store, waits, workspaceRoot });
  try {
    await assert.rejects(handle.execute("Run the guarded probe."), (failure: unknown) => {
      assert.ok(failure instanceof PermissionWaitExpiredError);
      // The pause's own deadline is the sooner bound, so the executor owns the cause.
      assert.equal(failure.closedBy, "action_expired");
      assert.doesNotMatch(failure.message, /timed out after/, "an executor close is not a run-level timeout");
      assert.equal(timeoutFailure(failure), undefined, "no permission_wait timeout notice is recorded for it");
      return true;
    });
    const card = await waitForCard(store);
    assert.equal(card.state, "expired", "the card ends expired, not cancelled or pending");
    assert.deepEqual(executed, [], "the tool never ran for the expired wait");
    assert.deepEqual(fixture.resolutions, [], "no receipt was sent for a closed wait");
    // The person clicking after the pause ended finds nothing to decide.
    assert.equal(store.decide(card.id), false);
    assert.equal(store.cards.get(card.id)?.state, "expired");
    assert.deepEqual(executed, []);
  } finally {
    await fixture.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("a shorter run-level limit ends the wait with the original timeout wording", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-hyperbot-approval-run-limit-"));
  const workspaceRoot = join(dataDir, "workspace");
  await mkdir(workspaceRoot);
  const fixture = hostApprovalServer();
  // The pause is far away; this run's own setting is the sooner bound.
  fixture.setExpiresAt(new Date(Date.now() + 60_000).toISOString());
  const base = await fixture.listen();
  const store = pendingApprovalStore();
  const waits = new Map<string, ExternalPermissionWait>();
  const { executed, handle } = guardedApprovalAgent({ base, dataDir, runLimitMs: 60, store, waits, workspaceRoot });
  try {
    await assert.rejects(handle.execute("Run the guarded probe."), (failure: unknown) => {
      assert.ok(failure instanceof PermissionWaitExpiredError);
      assert.equal(failure.closedBy, undefined, "the run-level limit, not the executor, ended this wait");
      assert.match(failure.message, /^Permission wait timed out after \d+ ms: /);
      assert.doesNotMatch(failure.message, /action_expired|host_tool_wait_closed/);
      // The existing timeout notice still applies to a run-level timeout.
      assert.equal(timeoutFailure(failure)?.kind, "permission_wait");
      return true;
    });
    const card = await waitForCard(store);
    assert.equal(card.state, "expired");
    assert.deepEqual(executed, []);
    assert.deepEqual(fixture.resolutions, []);
  } finally {
    await fixture.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("a decision before Hyperbot's pause expires still executes the tool and resolves the wait", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-hyperbot-approval-in-time-"));
  const workspaceRoot = join(dataDir, "workspace");
  await mkdir(workspaceRoot);
  const fixture = hostApprovalServer();
  fixture.setExpiresAt(new Date(Date.now() + 60_000).toISOString());
  const base = await fixture.listen();
  const store = pendingApprovalStore();
  const waits = new Map<string, ExternalPermissionWait>();
  const { executed, handle } = guardedApprovalAgent({ base, dataDir, store, waits, workspaceRoot });
  try {
    const run = handle.execute("Run the guarded probe.");
    const card = await waitForCard(store);
    assert.equal(store.decide(card.id), true);
    const result = await run;
    assert.equal(result.finalMessages.at(-1)?.content, "Probe finished.");
    assert.deepEqual(executed, ["host-call-1"]);
    assert.equal(fixture.resolutions.length, 1, "the receipt is sent once the tool ran");
    assert.equal(fixture.resolutions[0]?.ok, true);
    assert.equal(card.state, "allowed");
    assert.equal(waits.size, 0, "the pause record is withdrawn once the host tool settles");
  } finally {
    await fixture.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("Hyperbot ending the paused run expires the pending card without executing the tool", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-hyperbot-approval-terminal-"));
  const workspaceRoot = join(dataDir, "workspace");
  await mkdir(workspaceRoot);
  const fixture = hostApprovalServer();
  fixture.setExpiresAt(new Date(Date.now() + 60_000).toISOString());
  const base = await fixture.listen();
  const store = pendingApprovalStore();
  const waits = new Map<string, ExternalPermissionWait>();
  const { executed, handle } = guardedApprovalAgent({ base, dataDir, store, waits, workspaceRoot });
  try {
    const run = handle.execute("Run the guarded probe.");
    const card = await waitForCard(store);
    fixture.endWithTerminal("interrupted", "action_expired");
    await assert.rejects(run, (failure: unknown) => {
      assert.ok(failure instanceof PermissionWaitExpiredError);
      assert.equal(failure.closedBy, "action_expired");
      assert.doesNotMatch(failure.message, /timed out after/);
      return true;
    });
    assert.equal(card.state, "expired");
    assert.deepEqual(executed, []);
    assert.deepEqual(fixture.resolutions, []);
    // The reverse order: the close was observed first, so the late decision
    // finds no open card and changes nothing.
    assert.equal(store.decide(card.id), false);
    assert.equal(store.cards.get(card.id)?.state, "expired");
  } finally {
    await fixture.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("a decision that races Hyperbot's terminal state is refused before the tool runs", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-hyperbot-approval-race-"));
  const workspaceRoot = join(dataDir, "workspace");
  await mkdir(workspaceRoot);
  const fixture = hostApprovalServer();
  fixture.setExpiresAt(new Date(Date.now() + 60_000).toISOString());
  const base = await fixture.listen();
  const store = pendingApprovalStore();
  const waits = new Map<string, ExternalPermissionWait>();
  const { executed, handle } = guardedApprovalAgent({ base, dataDir, store, waits, workspaceRoot });
  try {
    const run = handle.execute("Run the guarded probe.");
    const card = await waitForCard(store);
    assert.equal(store.decide(card.id), true);
    fixture.endWithTerminal("interrupted", "action_expired");
    await assert.rejects(run, (failure: unknown) => {
      assert.ok(failure instanceof PermissionWaitExpiredError);
      assert.match(failure.message, /action_expired|host_tool_wait_closed/);
      return true;
    });
    // The person did answer, so the card keeps that decision even though the
    // run fails closed because the executor closed the pause first.
    assert.equal(card.state, "allowed");
    assert.deepEqual(executed, [], "a decision at the boundary must not execute the tool");
    assert.deepEqual(fixture.resolutions, [], "and must not send a receipt");
  } finally {
    await fixture.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("a decision after the pause deadline is refused even when the host still reports the wait", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-hyperbot-approval-lagging-sweep-"));
  const workspaceRoot = join(dataDir, "workspace");
  await mkdir(workspaceRoot);
  const fixture = hostApprovalServer();
  fixture.setExpiresAt(new Date(Date.now() + 300).toISOString());
  const base = await fixture.listen();
  const store = pendingApprovalStore();
  const waits = new Map<string, ExternalPermissionWait>();
  const { executed, handle } = guardedApprovalAgent({ base, dataDir, store, waits, workspaceRoot });
  try {
    const run = handle.execute("Run the guarded probe.");
    const card = await waitForCard(store);
    // The read made for the decision answers only after the pause deadline has
    // passed, and still says the wait is open: Hyperbot's expire sweep lags the
    // timestamps it issued.
    fixture.setReadDelay(600);
    assert.equal(store.decide(card.id), true, "the person answered before the pause deadline");
    await assert.rejects(run, (failure: unknown) => {
      assert.ok(failure instanceof PermissionWaitExpiredError);
      assert.equal(failure.closedBy, "action_expired");
      assert.doesNotMatch(failure.message, /timed out after/);
      return true;
    });
    assert.deepEqual(executed, [], "a passed pause deadline is closed even when the host still lists it");
    assert.deepEqual(fixture.resolutions, [], "and no receipt is sent");
  } finally {
    await fixture.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

/**
 * A Hyperbot run waiting for one Bot memory action, with the action's own
 * expiry/status and its resolution under test control.
 */
function memoryApprovalServer() {
  let base: URL;
  let submitted: Record<string, unknown> | undefined;
  let actionStatus = "pending";
  let actionExpiresAt = new Date(Date.now() - 5_000).toISOString();
  const resolves: string[] = [];
  const runView = () => ({ externalId: submitted?.externalId, run: {
    attempt: 0, id: "host-run", output: null, state: "waiting_user",
  } });
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", base);
      if (url.pathname === "/v1/host-executions") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        submitted = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
        response.writeHead(202, { "content-type": "application/json" }).end(JSON.stringify(runView()));
        return;
      }
      if (url.pathname.endsWith("/events")) {
        response.writeHead(200, { "content-type": "text/event-stream" }).end();
        return;
      }
      if (url.pathname === "/v1/actions") {
        if (request.headers.authorization !== `Bearer ${ownerToken}`) { response.writeHead(403).end(); return; }
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify([{
          botId: "bot-1",
          expiresAt: actionExpiresAt,
          id: "action-memory-1",
          kind: "approval",
          parameters: { text: "Prefer Japanese replies." },
          resolution: null,
          runId: "host-run",
          status: actionStatus,
          toolName: "propose_bot_memory",
        }]));
        return;
      }
      if (url.pathname === "/v1/actions/action-memory-1/resolve") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        resolves.push(JSON.parse(Buffer.concat(chunks).toString()).decision);
        actionStatus = "approved";
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "action-memory-1" }));
        return;
      }
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(runView()));
    })().catch((failure: unknown) => {
      if (!response.headersSent) response.writeHead(500);
      response.end(String(failure));
    });
  });
  return {
    resolves,
    setActionExpiresAt(value: string) { actionExpiresAt = value; },
    setActionStatus(value: string) { actionStatus = value; },
    async listen(): Promise<URL> {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      base = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
      return base;
    },
    async close(): Promise<void> {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((failure) => failure ? reject(failure) : resolve()));
    },
  };
}

/** The production bridge's two steps: bound the wait, then decide the card. */
function memoryApprovalAgent(base: URL, dataDir: string, store: ReturnType<typeof pendingApprovalStore>, waits: Map<string, ExternalPermissionWait>) {
  const unused = async () => { throw new Error("local tools were invoked"); };
  return createHyperbotAgentFactory({
    mode: "fixed", model: "fixture", modelRoute: "science-text", ownerToken, token, url: base,
  })({
    config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir },
    enabledConnectorIds: [], externalApprovalWaits: waits, sessionId: "session", workspaceRoot: dataDir,
    versioning: { agentId: "main", requestExecutionId: "exec-memory", trajectoryId: "traj-memory" },
    executePython: unused, executeShell: unused,
    requestApproval: async ({ resource, summary, toolCallId }, signal) => {
      const external = toolCallId ? waits.get(toolCallId) : undefined;
      const card = store.open(toolCallId ?? "memory", resource, summary);
      await waitForPermissionDecision(store.store, card, effectivePermissionWaitMs(0, external), signal, undefined, external);
      return "allow_once";
    },
  });
}

test("an already-expired Bot memory action closes the card as expired without resolving it", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-hyperbot-memory-expired-"));
  const fixture = memoryApprovalServer();
  const base = await fixture.listen();
  const store = pendingApprovalStore();
  const waits = new Map<string, ExternalPermissionWait>();
  try {
    const handle = memoryApprovalAgent(base, dataDir, store, waits);
    await assert.rejects(handle.execute("Please remember that I prefer Japanese."), (failure: unknown) => {
      assert.ok(failure instanceof Error);
      assert.match(failure.message, /action_expired/);
      return true;
    });
    const card = await waitForCard(store);
    assert.equal(card.state, "expired");
    assert.deepEqual(fixture.resolves, [], "an expired action is not resolved after the fact");
  } finally {
    await fixture.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("a Bot memory pause Hyperbot ends while the card is open closes it as expired", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-hyperbot-memory-cancelled-"));
  const fixture = memoryApprovalServer();
  // The action states a far-away expiry, so only the inbox watch can close it.
  fixture.setActionExpiresAt(new Date(Date.now() + 60_000).toISOString());
  const base = await fixture.listen();
  const store = pendingApprovalStore();
  const waits = new Map<string, ExternalPermissionWait>();
  try {
    const handle = memoryApprovalAgent(base, dataDir, store, waits);
    const run = handle.execute("Please remember that I prefer Japanese.");
    const card = await waitForCard(store);
    fixture.setActionStatus("expired");
    await assert.rejects(run, (failure: unknown) => {
      assert.ok(failure instanceof Error);
      assert.match(failure.message, /action_expired/);
      return true;
    });
    assert.equal(card.state, "expired");
    assert.deepEqual(fixture.resolves, [], "the expired action is never resolved");
    assert.equal(waits.size, 0);
  } finally {
    await fixture.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("the run records 10 dispositions for a 10-call mix, and each bridge answer carries its own (#2468 A10-01/F1)", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-dispositions-"));
  let shells = 0;
  const shellResult = {
    cgroupMode: "none" as const, createdFiles: [], environmentRevisionId: "test", environmentVariables: {},
    executionId: "execution", exitCode: 0, finishedAt: new Date().toISOString(), kernelId: "ephemeral:execution",
    kernelMode: "ephemeral" as const, language: "shell" as const, modifiedFiles: [], networkPolicy: "none" as const,
    runnerVersion: "test", sandbox: "none" as const, startedAt: new Date().toISOString(), stderr: "", stdout: "ok",
    workingDirectory: dataDir,
  };
  const events: Array<{ type: string; result?: { details?: Record<string, unknown> } }> = [];
  const tools = await prepareHyperbotTools({
    config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir },
    enabledConnectorIds: [], sessionId: "dispositions", workspaceRoot: dataDir,
    executeShell: async () => { shells += 1; return shellResult as never; },
    executePython: async () => { throw new Error("not used"); },
  }, new AbortController().signal, (event) => { events.push(event as never); });
  try {
    // 2 Worker-native discoveries and 1 Worker-side denial never reach the bridge.
    tools.recordNativeCall({ callId: "discover-1", tool: "tool_search", status: "complete" });
    tools.recordNativeCall({ callId: "discover-2", tool: "tool_search", status: "complete" });
    tools.recordNativeCall({ callId: "denied-1", tool: "run_shell", status: "denied" });

    // 3 pre-dispatch validation rejections, each `wait_ms` one millisecond past
    // MAX_SHELL_FOREGROUND_WAIT_MS — named rather than written as a literal so
    // a bound change cannot leave this comment behind.
    for (const index of [1, 2, 3]) {
      await tools.execute({ callId: `invalid-${index}`, modelToolCallId: `invalid-${index}`,
        name: "run_shell", parameters: { command: "printf x >> marker.txt", wait_ms: MAX_SHELL_FOREGROUND_WAIT_MS + 1 } });
    }
    // 4 dispatched calls.
    for (const index of [1, 2, 3, 4]) {
      await tools.execute({ callId: `dispatch-${index}`, modelToolCallId: `dispatch-${index}`,
        name: "run_shell", parameters: { command: "echo ok" } });
    }

    assert.equal(tools.dispositions().length, 10, "one disposition per proposed call");
    assert.deepEqual(tools.dispositionCounts(), {
      discovered: 2, validation_rejected: 3, permission_rejected: 1, dispatched: 4, outcome_unknown: 0,
    });
    assert.equal(shells, 4, "only the four dispatched calls ran");

    const ends = events.filter((event) => event.type === "tool_execution_end");
    const dispositionOf = (callId: string) =>
      (ends.find((event) => (event as { toolCallId?: string }).toolCallId === callId)?.result?.details?.["disposition"]);
    for (const index of [1, 2, 3]) assert.equal(dispositionOf(`invalid-${index}`), "validation_rejected");
    for (const index of [1, 2, 3, 4]) assert.equal(dispositionOf(`dispatch-${index}`), "dispatched");
    const rejected = tools.dispositions().filter((entry) => entry.disposition === "validation_rejected");
    assert.equal(rejected.some((entry) => /execution/.test(JSON.stringify(entry))), false,
      "a rejected call never carries an execution identity");

    // A9-04 through the bridge: the refused `>> marker.txt` is remembered, so a
    // later read of that path keeps the fact beside the true ENOENT (#2468 F4).
    const read = await tools.execute({ callId: "read-marker", modelToolCallId: "read-marker",
      name: "read_file", parameters: { path: "marker.txt" } });
    assert.match(String(read.content), /rejected before dispatch/u);
    assert.match(String(read.content), /ENOENT|no such file|does not exist/iu);
    const otherRead = await tools.execute({ callId: "read-other", modelToolCallId: "read-other",
      name: "read_file", parameters: { path: "unrelated.txt" } });
    assert.doesNotMatch(String(otherRead.content), /rejected before dispatch/u, "an unrelated path gets no hint");
  } finally {
    await tools.dispose();
  }
});

test("the disposition ledger keys the model call ID while the events keep the host call ID (#2468 F4)", async () => {
  // In production the Worker's claim ID and the model's call ID differ
  // (`host-call-1` vs `model-call-1`). The ledger is what a reader joins to
  // model-completion and usage records, so it must carry the model ID; the
  // emitted events describe the host call and keep the host ID. The other
  // fixtures set both to the same string, which hides the mistake.
  const dataDir = await mkdtemp(join(tmpdir(), "sd-disposition-ids-"));
  const shellResult = {
    cgroupMode: "none" as const, createdFiles: [], environmentRevisionId: "test", environmentVariables: {},
    executionId: "execution", exitCode: 0, finishedAt: new Date().toISOString(), kernelId: "ephemeral:execution",
    kernelMode: "ephemeral" as const, language: "shell" as const, modifiedFiles: [], networkPolicy: "none" as const,
    runnerVersion: "test", sandbox: "none" as const, startedAt: new Date().toISOString(), stderr: "", stdout: "ok",
    workingDirectory: dataDir,
  };
  const events: Array<{ type: string; toolCallId?: string }> = [];
  const tools = await prepareHyperbotTools({
    config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir },
    enabledConnectorIds: [], sessionId: "disposition-ids", workspaceRoot: dataDir,
    executeShell: async () => shellResult as never,
    executePython: async () => { throw new Error("not used"); },
  }, new AbortController().signal, (event) => { events.push(event as never); });
  try {
    await tools.execute({ callId: "host-call-1", modelToolCallId: "model-call-1",
      name: "run_shell", parameters: { command: "echo ok" } });

    const records = tools.dispositions();
    assert.equal(records.length, 1);
    assert.equal(records[0]!.callId, "model-call-1", "the ledger joins on the model's call ID");
    assert.equal(records[0]!.disposition, "dispatched");

    const started = events.find((event) => event.type === "tool_execution_start");
    assert.equal(started?.toolCallId, "host-call-1", "the event describes the host call, so it keeps the host ID");
    assert.equal(events.some((event) => event.toolCallId === "model-call-1"), false,
      "no event should be relabelled with the model ID");
  } finally {
    await tools.dispose();
  }
});

test("Hyperbot emits streamed reasoning once without appending the completed aggregate again", async (context) => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-hyperbot-thinking-stream-"));
  const workspaceRoot = join(dataDir, "workspace");
  await mkdir(workspaceRoot);
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const gatewayToken = randomUUID();
  const reasoning = ["First thought paragraph.\n\n", "Second thought paragraph."];
  let base: URL;
  let externalId = "";
  let state = "queued";
  const execution = () => ({ externalId, run: { id: "host-run", state, output: state === "succeeded" ? "Done." : null } });
  const requestModel = async () => {
    const result = await fetch(new URL(`/internal/hyperbot-model/${externalId}/v1/chat/completions`, base), {
      method: "POST", headers: { authorization: `Bearer ${gatewayToken}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "fixture", messages: [{ role: "user", content: "你好" }], stream: true }),
      signal: AbortSignal.timeout(6000),
    });
    assert.equal(result.status, 200);
    assert.match(await result.text(), /data: \[DONE\]/);
  };
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", base);
      if (await handleHyperbotModelGateway(request, response, url)) return;
      if (url.pathname === "/provider/chat/completions") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        response.writeHead(200, { "content-type": "text/event-stream" });
        for (const thought of reasoning) {
          response.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: thought } }] })}\n\n`);
        }
        response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Done." } }] })}\n\n`);
        response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
        response.end("data: [DONE]\n\n");
      } else if (url.pathname === "/v1/host-executions") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        ({ externalId } = JSON.parse(Buffer.concat(chunks).toString()) as { externalId: string });
        await requestModel();
        state = "succeeded";
        response.writeHead(202).end(JSON.stringify(execution()));
      } else if (url.pathname.endsWith("/events")) {
        const event = (id: number, entry: Record<string, unknown>) =>
          `id: ${id}\ndata: ${JSON.stringify({ id, runId: "host-run", attempt: 0, ...entry })}\n\n`;
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(event(1, { type: "run.state_changed", state }));
      } else response.end(JSON.stringify(execution()));
    })().catch((error: unknown) => {
      if (!response.headersSent) response.writeHead(500);
      response.end(String(error));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  context.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const unused = async () => { throw new Error("local tools were invoked"); };
  const handle = createHyperbotAgentFactory({ url: base, token, modelRoute: "science-gateway", mode: "gateway", gatewayToken })({
    config: { baseUrl: new URL("provider", base).href, model: "fixture", dataDir },
    enabledConnectorIds: [], sessionId: "thinking-stream", workspaceRoot, runTimeoutMs: 8000,
    versioning: { agentId: "main", trajectoryId: "thinking-stream", requestExecutionId: "thinking-stream-request" },
    executePython: unused, executeShell: unused,
  });
  const observed: AgentEvent[] = [];
  handle.subscribe(event => observed.push(event));
  await handle.execute("你好");

  const thinkingEvents = observed.flatMap(event => event.type === "message_update"
    && event.assistantMessageEvent.type === "thinking_delta" ? [event.assistantMessageEvent] : []);
  const expected = reasoning.join("");
  assert.equal(thinkingEvents.length, reasoning.length, "each streamed reasoning fragment is emitted once");
  assert.deepEqual(thinkingEvents.map(event => event.delta), reasoning);
  assert.equal(thinkingEvents.reduce((total, event) => total + event.delta.length, 0), expected.length,
    "total thinking length matches the provider reasoning instead of doubling");
  assert.equal(thinkingEvents.map(event => event.delta).join(""), expected,
    "the completed aggregate is not appended as another thinking delta");
  assert.equal(new Set(thinkingEvents.map(event => event.responseId)).size, 1);
});

test("Hyperbot emits reasoning returned only at completion exactly once", async (context) => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-hyperbot-thinking-complete-"));
  const workspaceRoot = join(dataDir, "workspace");
  await mkdir(workspaceRoot);
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const gatewayToken = randomUUID();
  const reasoning = "Completion-only reasoning paragraph.";
  let base: URL;
  let externalId = "";
  let state = "queued";
  const execution = () => ({ externalId, run: { id: "host-run", state, output: state === "succeeded" ? "Done." : null } });
  const requestModel = async () => {
    const result = await fetch(new URL(`/internal/hyperbot-model/${externalId}/v1/chat/completions`, base), {
      method: "POST", headers: { authorization: `Bearer ${gatewayToken}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "fixture", messages: [{ role: "user", content: "你好" }], stream: true }),
      signal: AbortSignal.timeout(6000),
    });
    assert.equal(result.status, 200);
    assert.match(await result.text(), /data: \[DONE\]/);
  };
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", base);
      if (await handleHyperbotModelGateway(request, response, url)) return;
      if (url.pathname === "/provider/responses") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        response.writeHead(200, { "content-type": "text/event-stream" });
        for (const payload of [
          { type: "response.output_item.done", output_index: 0, item: {
            id: "rs-1", type: "reasoning", summary: [{ type: "summary_text", text: reasoning }],
          } },
          { type: "response.output_text.delta", delta: "Done." },
          { type: "response.completed", response: { usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } } },
        ]) response.write(`data: ${JSON.stringify(payload)}\n\n`);
        response.end("data: [DONE]\n\n");
      } else if (url.pathname === "/v1/host-executions") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        ({ externalId } = JSON.parse(Buffer.concat(chunks).toString()) as { externalId: string });
        await requestModel();
        state = "succeeded";
        response.writeHead(202).end(JSON.stringify(execution()));
      } else if (url.pathname.endsWith("/events")) {
        const event = (id: number, entry: Record<string, unknown>) =>
          `id: ${id}\ndata: ${JSON.stringify({ id, runId: "host-run", attempt: 0, ...entry })}\n\n`;
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(event(1, { type: "run.state_changed", state }));
      } else response.end(JSON.stringify(execution()));
    })().catch((error: unknown) => {
      if (!response.headersSent) response.writeHead(500);
      response.end(String(error));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  context.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const unused = async () => { throw new Error("local tools were invoked"); };
  const handle = createHyperbotAgentFactory({ url: base, token, modelRoute: "science-gateway", mode: "gateway", gatewayToken })({
    config: { baseUrl: new URL("provider", base).href, model: "fixture", apiProtocol: "openai-responses", dataDir },
    enabledConnectorIds: [], sessionId: "thinking-complete", workspaceRoot, runTimeoutMs: 8000,
    versioning: { agentId: "main", trajectoryId: "thinking-complete", requestExecutionId: "thinking-complete-request" },
    executePython: unused, executeShell: unused,
  });
  const observed: AgentEvent[] = [];
  handle.subscribe(event => observed.push(event));
  await handle.execute("你好");

  const thinkingEvents = observed.flatMap(event => event.type === "message_update"
    && event.assistantMessageEvent.type === "thinking_delta" ? [event.assistantMessageEvent] : []);
  assert.equal(thinkingEvents.length, 1, "completion-only reasoning is emitted once");
  assert.equal(thinkingEvents[0]!.delta, reasoning);
  assert.equal(thinkingEvents[0]!.delta.length, reasoning.length);
});

// [SD-PERF] 7th metric wiring: the shared gateway only emits prompt-size when
// the lifecycle opts in. Hyperbot is the only backend that turns it on;
// jiuwenswarm must stay untouched (zero behaviour/log change for it).
test("Hyperbot's model gateway lifecycle enables prompt-size instrumentation; jiuwenswarm does not", async () => {
  const hyperbot = await readFile(new URL("./hyperbot-agent.ts", import.meta.url), "utf8");
  const jiuwen = await readFile(new URL("./jiuwenswarm-agent.ts", import.meta.url), "utf8");
  assert.match(hyperbot, /promptSizeInstrumentation:\s*true/, "hyperbot-agent.ts must turn the flag on");
  assert.doesNotMatch(jiuwen, /promptSizeInstrumentation/, "the jiuwenswarm shared-gateway path must not opt in");
});
