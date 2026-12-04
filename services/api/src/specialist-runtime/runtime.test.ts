// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, readFile, access } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { Codex, type ThreadEvent } from "@openai/codex-sdk";
import { Type } from "typebox";
import { specialistConfigHash, ideaTreeFingerprint } from "@sciencediscovery/idea-tree";
import { createSubagentProfile, type AgentEvent } from "@sciencediscovery/orchestration";
import type { PermissionRequest, Specialist } from "@sciencediscovery/schema";
import type { AgentTool } from "@sciencediscovery/tools";
import { CasStore } from "@sciencediscovery/cas";
import { createAgentPermissionRuntime } from "@sciencediscovery/governance";
import { routeSpecialistPermissions, usesJiuwenSwarmPermission } from "./permissions.js";
import { normalizeSpecialistRuntime } from "./config.js";
import { CodexSpecialistAdapter, type CodexFactory } from "./codex.js";
import type { SpecialistRuntimeEvent, SpecialistRuntimeRequest } from "./adapter.js";
import { codexAgentFactory } from "./agent.js";
import { runSubagentTask } from "../agent-run/orchestrators.js";
import { SessionStore } from "../store.js";
import { prepareSubagentHandoff } from "../subagents/index.js";
import { normalizePersistedSubagent } from "../store/subagents.js";

const specialist: Specialist = { id: "custom", name: "Coder", description: "Code", instructions: "Solve it", connectorIds: [], enabledSkillIds: [], createdAt: "old", updatedAt: "new" };
const request = (overrides: Partial<SpecialistRuntimeRequest> = {}): SpecialistRuntimeRequest => ({ prompt: "Task", signal: new AbortController().signal, credential: async () => "test-secret", maxTurns: 4, tools: [], ...overrides });
const decision = (tool: string | null = null, args = "{}") => JSON.stringify({ tools: tool === null ? [] : [{ tool, arguments: args }], summary: "Finished" });
const events = (text: string): ThreadEvent[] => [
  { type: "thread.started", thread_id: "codex-thread" },
  { type: "item.completed", item: { type: "agent_message", id: "msg", text } },
  { type: "turn.completed", usage: { input_tokens: 2, output_tokens: 3, cached_input_tokens: 1, cache_write_input_tokens: 0, reasoning_output_tokens: 0 } },
];
const factory = (turns: ThreadEvent[][]): CodexFactory => () => ({ async runStreamed() { return { events: (async function* () { yield* turns.shift()!; })() }; } });

test("runtime validation rejects credentials, argv, unsupported adapters and invalid models", () => {
  assert.equal(normalizeSpecialistRuntime(undefined), undefined);
  assert.deepEqual(normalizeSpecialistRuntime({ kind: "native" }), { kind: "native" });
  assert.deepEqual(normalizeSpecialistRuntime({ kind: "codex", model: "gpt-code" }), { kind: "codex", model: "gpt-code" });
  for (const value of [null, [], "codex", { kind: "acp", command: "untrusted" }, { kind: "codex", apiKey: "secret" }, { kind: "codex", args: ["secret"] }, { kind: "native", model: "x" }, { kind: "codex", model: "--evil" }, { kind: "codex", model: 1 }]) {
    assert.throws(() => normalizeSpecialistRuntime(value));
  }
});

test("native/omitted hashes exactly match legacy; resolved mode and non-native runtime change hash", () => {
  // The payload is the executable configuration, so it carries the resolved
  // capability mode. A record with no lists and no mode resolves to `all`.
  const legacy = ideaTreeFingerprint({ capabilityAccess: "all", builtIn: false, connectorIds: [], description: "Code", enabled: true, enabledSkillIds: [], id: "custom", instructions: "Solve it", name: "Coder" });
  assert.equal(specialistConfigHash(specialist), legacy);
  // Normalizing the mode on load must not look like a configuration change.
  assert.equal(specialistConfigHash({ ...specialist, capabilityAccess: "all" }), legacy);
  assert.equal(specialistConfigHash({ ...specialist, runtime: { kind: "native" } }), legacy);
  // Exclusivity changes how the role contributes, so it changes the identity.
  assert.notEqual(specialistConfigHash({ ...specialist, capabilityAccess: "specific" }), legacy);
  const codex = { ...specialist, runtime: { kind: "codex" as const } };
  assert.notEqual(specialistConfigHash(codex), legacy);
  assert.notEqual(specialistConfigHash(codex), specialistConfigHash({ ...codex, runtime: { kind: "codex", model: "other" } }));
});

test("Store create/update/reload preserves metadata and frozen hash; credentials stay encrypted outside catalog", async () => {
  const root = await mkdtemp(join(tmpdir(), "sd-runtime-store-"));
  try {
    const store = new SessionStore(root); await store.load();
    const profile = await store.createSpecialist({ ...specialist, runtime: { kind: "codex" } });
    assert.deepEqual((await store.updateSpecialist(profile.id, { description: "New" })).runtime, { kind: "codex" });
    const project = await store.createProject("Runtime");
    const session = await store.createSession(project.id, "Runtime", {}, {}, { allowUnconfiguredModel: true });
    let child = await store.createSubagent(session.id, "run", { description: "Work", prompt: "Work", specialistId: profile.id }, { specialistConfigHash: "frozen", timeoutSeconds: 60, maxTurns: 4 });
    assert.throws(() => store.configureCodex(child.id, "stale", "secret"), /no longer pending/);
    child = await store.updateSubagent({ ...child, runtimeInput: { id: "card", runtime: "codex", state: "pending" }, runtimeSessionId: "thread" });
    assert.throws(() => store.configureCodex(child.id, "card", ""), /API key/);
    store.configureCodex(child.id, "card", "test-secret-unique");
    assert.equal(store.codexApiKey(session.id), "test-secret-unique");
    assert.equal(store.codexApiKey("other-session"), undefined);
    const persisted = normalizePersistedSubagent(child)!;
    assert.equal(persisted.specialistConfigHash, "frozen");
    assert.equal(persisted.runtimeSessionId, "thread");
    assert.equal(persisted.runtimeInput?.id, "card");
    assert.equal("runtimeInput" in persisted.input, false);
    const reopened = new SessionStore(root); await reopened.load();
    assert.deepEqual(reopened.getSpecialist(profile.id)?.runtime, { kind: "codex" });
    assert.equal(reopened.codexApiKey(session.id), "test-secret-unique");
    // Catalog and raw SQLite never hold the plaintext credential.
    for (const name of ["catalog.sqlite", "catalog.sqlite-wal"]) {
      const data = await readFile(join(root, name)).catch(() => Buffer.alloc(0));
      assert.equal(data.includes(Buffer.from("test-secret-unique")), false);
    }
    await store.updateSubagent({ ...child, status: "completed" });
    assert.throws(() => store.configureCodex(child.id, "card", "late"), /no longer pending/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a recorded ceiling survives a reload, so the handoff keeps naming the bound the loop enforced", async () => {
  const root = await mkdtemp(join(tmpdir(), "sd-bound-reload-"));
  try {
    const store = new SessionStore(root); await store.load();
    const project = await store.createProject("Bound reload");
    const session = await store.createSession(project.id, "Reload", {}, {}, { allowUnconfiguredModel: true });
    const child = await store.createSubagent(session.id, "run", { description: "Work", prompt: "Work" }, { maxTurns: 300, effectiveMaxTurns: 128 });
    assert.equal(normalizePersistedSubagent(child)?.effectiveMaxTurns, 128, "the normalizer keeps the field it is the only reader for");
    const reopened = new SessionStore(root); await reopened.load();
    const reloaded = reopened.listSubagents(session.id).find(item => item.id === child.id);
    assert.equal(reloaded?.maxTurns, 300);
    assert.equal(reloaded?.effectiveMaxTurns, 128, "a reloaded ceiling stop still reports 128, not the configured 300");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("adapter maps SDK events, validates tool requests, accumulates usage and accepts only platform artifacts", async () => {
  const observed: SpecialistRuntimeEvent[] = [];
  let calls = 0;
  const tool: AgentTool = { name: "declare_artifact", label: "Declare", description: "Declare", parameters: Type.Object({ path: Type.String() }), execute: async (_id, args) => {
    assert.deepEqual(args, { path: "result.txt" }); calls++;
    return { content: [{ type: "text", text: "registered" }], details: { artifact: { id: "platform-artifact" }, version: 1 } };
  } };
  const result = await new CodexSpecialistAdapter(factory([events(decision("declare_artifact", '{"path":"result.txt"}')), events(decision())])).invoke(request({ tools: [tool] }), async event => { observed.push(event); });
  assert.equal(calls, 1); assert.equal(result.summary, "Finished"); assert.equal(result.runtimeSessionId, "codex-thread");
  assert.equal(result.artifacts.length, 1); assert.equal(result.usage?.totalTokens, 10);
  assert.deepEqual(observed.filter(e => e.type !== "sandbox_probe").map(e => e.type), ["progress", "started", "tool_call", "tool_call", "progress", "started", "done"]);
});

async function assertAdapterRejects(stream: ThreadEvent[], pattern: RegExp) {
  await assert.rejects(
    new CodexSpecialistAdapter(factory([stream, stream])).invoke(request(), async () => {}),
    error => {
      assert.ok(error instanceof Error);
      assert.match(error.message, pattern);
      assert.equal(error.message.includes("test-secret"), false);
      return true;
    },
  );
}

test("adapter rejects invalid JSON without credential leakage", async () => {
  await assertAdapterRejects(events("{"), /invalid platform decision/);
});

test("adapter rejects invalid shape without credential leakage", async () => {
  await assertAdapterRejects(events('{}'), /invalid platform decision/);
});

test("adapter rejects unknown tool without credential leakage", async () => {
  await assertAdapterRejects(events(decision("host_shell")), /unavailable platform tool/);
});

test("adapter rejects incomplete stream without credential leakage", async () => {
  await assertAdapterRejects([], /incomplete/);
});

test("adapter rejects oversized decision without credential leakage", async () => {
  await assertAdapterRejects(events("x".repeat(100001)), /oversized/);
});

test("adapter rejects provider error without credential leakage", async () => {
  await assertAdapterRejects([{ type: "error", message: "test-secret" }], /provider request failed/);
});

test("adapter rejects failed turn without credential leakage", async () => {
  await assertAdapterRejects([{ type: "turn.failed", error: { message: "test-secret" } }], /provider request failed/);
});

test("adapter rejects native tool without credential leakage", async () => {
  await assertAdapterRejects([{ type: "item.started", item: { type: "command_execution", id: "bad", command: "touch host", aggregated_output: "", status: "in_progress" } }], /disabled native tool/);
});

test("invalid JSON and schema arguments cannot reach tool execution", async () => {
  const tool: AgentTool = { name: "test", label: "Test", description: "Test", parameters: Type.Object({ path: Type.String() }), execute: async () => { assert.fail("must not execute"); } };
  for (const args of ["{", '{"path":1}']) {
    await assert.rejects(new CodexSpecialistAdapter(factory([events(decision("test", args)), events(decision("test", args))])).invoke(request({ tools: [tool] }), async () => {}), /invalid platform tool arguments/);
  }
});

test("turn budget and sink failure stop execution; SDK errors are redacted", async () => {
  await assert.rejects(new CodexSpecialistAdapter(factory([])).invoke(request({ maxTurns: 0 }), async () => {}), /maximum turns/);
  const adapter = new CodexSpecialistAdapter(() => { throw Error("provider echoed test-secret"); });
  await assert.rejects(adapter.invoke(request(), async () => {}), error => error instanceof Error && !error.message.includes("test-secret"));
  await assert.rejects(new CodexSpecialistAdapter(factory([])).invoke(request(), async () => { throw Error("sink failed"); }), /runtime failed/);
});

test("cancel before launch and during credential wait; timeout stops a streaming adapter", async () => {
  const cancelled = new AbortController(); cancelled.abort();
  let launched = false;
  const adapter = new CodexSpecialistAdapter(() => { launched = true; throw Error("unexpected"); });
  await assert.rejects(adapter.invoke(request({ signal: cancelled.signal }), async () => {}), { name: "AbortError" });
  assert.equal(launched, false);
  const signal = AbortSignal.timeout(20);
  await assert.rejects(adapter.invoke(request({ signal, credential: async () => { await delay(1000, undefined, { signal }); return "x"; } }), async () => {}), { name: "TimeoutError" });
  assert.equal(launched, false);
  const streaming: CodexFactory = () => ({ async runStreamed(_input, opts) { return { events: (async function* () { await delay(1000, undefined, { signal: opts!.signal }); yield* events(decision()); })() }; } });
  await assert.rejects(new CodexSpecialistAdapter(streaming).invoke(request({ signal: AbortSignal.timeout(20) }), async () => {}), { name: "TimeoutError" });
});

test("official SDK executable transport receives isolated config and secret env, never secret argv", async () => {
  const root = await mkdtemp(join(tmpdir(), "sd-sdk-test-"));
  let sdkHome = "";
  try {
    const cli = join(root, "fixture.mjs");
    await writeFile(cli, `#!/usr/bin/env node\nlet input=''; for await (const chunk of process.stdin) input+=chunk;\nif(process.argv.join(' ').includes('test-secret')) process.exit(10);\nif(process.env.CODEX_API_KEY!=='test-secret') process.exit(11);\nfor(const event of ${JSON.stringify(events(decision()))}) console.log(JSON.stringify(event));\n`, { mode: 0o700 });
    const adapter = new CodexSpecialistAdapter((options, thread) => {
      assert.equal(options.config?.features && (options.config.features as Record<string, unknown>).shell_tool, false);
      assert.equal(thread.sandboxMode, "danger-full-access");
      assert.equal(thread.networkAccessEnabled, false);
      assert.equal(options.env?.OPENAI_API_KEY, undefined);
      sdkHome = options.env!.CODEX_HOME!;
      return new Codex({ ...options, codexPathOverride: cli }).startThread(thread);
    });
    assert.equal((await adapter.invoke(request({ model: "test-model" }), async () => {})).summary, "Finished");
    await assert.rejects(access(sdkHome));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("existing Subagent AgentRun receives normalized events and executes through platform bindings", async () => {
  const root = await mkdtemp(join(tmpdir(), "sd-child-runtime-"));
  const observed: AgentEvent[] = [];
  const runtimeEvents: SpecialistRuntimeEvent[] = [];
  try {
    const store = new SessionStore(root); await store.load();
    const project = await store.createProject("Task");
    const session = await store.createSession(project.id, "Child", {}, {}, { allowUnconfiguredModel: true });
    const child = await store.createSubagent(session.id, "lead", { description: "Codex task", prompt: "Produce output" });
    const handoff = await prepareSubagentHandoff(store, session.id, child.id, child.input);
    assert.ok(handoff.workspaceId);
    let executed = false;
    const createAgent = codexAgentFactory({ maxTurns: 3, credential: async (_signal, need) => { await need(); return "test-secret"; },
      onRuntimeEvent: async e => { runtimeEvents.push(e); },
      adapter: new CodexSpecialistAdapter(factory([events(JSON.stringify({ summary: "Write then declare", tools: [{ tool: "run_shell", arguments: '{"command":"echo output"}' }, { tool: "declare_artifact", arguments: '{"path":"result.txt"}' }] })), events(decision())])) });
    const handle = runSubagentTask({ bindings: { createAgent, observer: e => { observed.push(e); }, workspace: {
      config: { baseUrl: "http://unused.test", dataDir: root, model: "unused" }, enabledConnectorIds: [],
      workspaceRoot: store.agentWorkspacePath(session.id, child.id),
      declareArtifact: async input => {
        const bytes = await readFile(join(store.agentWorkspacePath(session.id, child.id), input.path));
        return store.createArtifactVersion({ content: await new CasStore(root).put(bytes), kind: "other", logicalName: "result.txt", mediaType: "text/plain", origin: "llm_declared", sessionId: session.id, turnId: child.id });
      },
      executePython: async () => { assert.fail("unused"); },
      executeShell: async (code, mode) => { assert.equal(code, "echo output"); assert.equal(mode, "ephemeral"); executed = true; await writeFile(join(store.agentWorkspacePath(session.id, child.id), "result.txt"), "platform-output"); return { exitCode: 0, stdout: "output", stderr: "", createdFiles: ["result.txt"], modifiedFiles: [], kernelMode: "ephemeral", language: "shell", environmentRevisionId: "fixture", cgroupMode: "none", environmentVariables: {}, executionId: "fixture", finishedAt: "now", startedAt: "then", kernelId: "fixture", networkPolicy: "none", runnerVersion: "fixture", sandbox: "bubblewrap", workingDirectory: "/workspace" }; },
    } }, profile: createSubagentProfile({ connectorIds: [], deniedToolNames: ["task"], gatewayThreadId: child.id, maxModelTurns: 3, presetId: "general-purpose", runTimeoutMs: 30000, workspaceRoot: store.agentWorkspacePath(session.id, child.id) }),
      prompt: "delegated brief", requestExecutionId: child.id });
    const result = await handle.execute();
    assert.equal(executed, true);
    const completed = runtimeEvents.findLast(e => e.type === "done");
    assert.equal(completed?.type === "done" ? completed.result.artifacts.length : 0, 1);
    assert.equal(await readFile(join(store.agentWorkspacePath(session.id, child.id), "result.txt"), "utf8"), "platform-output");
    assert.equal(store.listProjectArtifacts(project.id).length, 1);
    assert.equal(result.finalMessages.at(-1)?.content, "Finished");
    assert.ok(observed.some(e => e.type === "tool_execution_end"));
    assert.ok(observed.some(e => e.type === "message_update" && e.assistantMessageEvent.type === "text_delta"));
    assert.ok(runtimeEvents.some(e => e.type === "need_input"));
    assert.equal(runtimeEvents.some(e => (e as { type: string }).type === "file_change"), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});


test("Codex child uses platform approval while the Swarm lead retains native decisions in one permission cell", async () => {
  const root = await mkdtemp(join(tmpdir(), "sd-runtime-permission-"));
  try {
    const store = new SessionStore(root); await store.load();
    const project = await store.createProject("Permission routing");
    const session = await store.createSession(project.id, "Ask before code", {}, {}, { allowUnconfiguredModel: true });
    const external = new Set(["codex-child"]);
    const required: string[] = [];
    const runtime = createAgentPermissionRuntime(store.getSessionPermissionEpoch(session.id)!, {
      requestPermission: routeSpecialistPermissions(
        (action, resource, _summary, context) => store.authorizeByJiuwenSwarm(session.id, action, resource, context),
        (action, resource, summary, context) => store.requestPermission(session.id, action, resource, summary, context), external),
      readEpoch: () => store.getSessionPermissionEpoch(session.id),
      readAuthorization: id => store.getPermissionAuthorization(id),
      emitRequired: request => { required.push(request.executionId!); },
      waitForDecision: async request => ({ ...request, state: "denied" }),
    });
    await runtime.requirePrivilege({ action: "code", resource: "lead-command", summary: "Native lead", executionId: "lead" });
    await assert.rejects(runtime.requirePrivilege({ action: "code", resource: "external-command", summary: "Codex command", executionId: "codex-child" }), /Permission denied/);
    assert.deepEqual(required, ["codex-child"], "Swarm approval must not authorize a Codex execution");
    await runtime.requirePrivilege({ action: "code", resource: "native-child-command", summary: "Native child", executionId: "native-child" });
    assert.deepEqual(required, ["codex-child"]);
    external.delete("codex-child");
    await runtime.requirePrivilege({ action: "code", resource: "native-again", summary: "Native", executionId: "codex-child" });
  } finally { await rm(root, { recursive: true, force: true }); }
});


test("web disclosure bypasses the JiuwenSwarm bridge while ordinary connector permissions still use it", async () => {
  const root = await mkdtemp(join(tmpdir(), "sd-runtime-disclosure-"));
  try {
    const store = new SessionStore(root); await store.load();
    const project = await store.createProject("Disclosure routing");
    const session = await store.createSession(project.id, "Routing", {}, {}, { allowUnconfiguredModel: true });
    const required: PermissionRequest[] = [];
    let decisions = 0;
    const runtime = createAgentPermissionRuntime(store.getSessionPermissionEpoch(session.id)!, {
      emitRequired: request => { required.push(request); },
      readAuthorization: id => store.getPermissionAuthorization(id),
      readEpoch: () => store.getSessionPermissionEpoch(session.id),
      requestPermission: routeSpecialistPermissions(
        (action, resource, summary, context) => usesJiuwenSwarmPermission(action, true)
          ? store.authorizeByJiuwenSwarm(session.id, action, resource, context)
          : store.requestPermission(session.id, action, resource, summary, context),
        (action, resource, summary, context) => store.requestPermission(session.id, action, resource, summary, context),
        new Set(),
      ),
      waitForDecision: async (request) => {
        decisions += 1;
        await store.decidePermissionRequest(request.id, "deny");
        return store.getPermissionRequest(request.id)!;
      },
    });

    assert.equal(usesJiuwenSwarmPermission("connector", true), true);
    assert.equal(usesJiuwenSwarmPermission("web_disclosure", true), false);
    assert.equal(usesJiuwenSwarmPermission("direct_code", true), false);
    assert.equal(usesJiuwenSwarmPermission("sandbox_network", true), false);
    assert.equal(usesJiuwenSwarmPermission("connector", false), false);

    const connector = await runtime.requirePrivilege({
      action: "connector", executionId: "run", resource: "web:search", summary: "Search",
    });
    assert.equal(connector.source, "jiuwenswarm");
    assert.equal(required.length, 0, "a bridge-approved connector call does not open a ScienceDiscovery card");

    await assert.rejects(
      runtime.requirePrivilege({
        action: "web_disclosure", executionId: "run", resource: "web-disclosure:search:digest", summary: "Disclose",
      }),
      /Permission denied/u,
    );
    assert.equal(required.length, 1);
    assert.equal(required[0]?.action, "web_disclosure");
    assert.equal(decisions, 1);
    assert.equal(store.listPermissionAuthorizations(session.id)
      .some((entry) => entry.action === "web_disclosure" && entry.outcome === "allowed"), false,
    "the bridge did not mint an allowed disclosure authorization");
    assert.equal(store.listPermissionAuthorizations(session.id)
      .some((entry) => entry.action === "web_disclosure" && entry.source === "jiuwenswarm"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("undeclared new and modified files never emit automatic file-change events", async () => {
  for (const changed of [false, true]) {
    const observed: SpecialistRuntimeEvent[] = [];
    const tool: AgentTool = { name: "run_shell", label: "Run", description: "Run", parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: "text", text: "Executed by platform" }], details: { modifiedFiles: changed ? ["input.txt"] : [] } }) };
    await new CodexSpecialistAdapter(factory([events(decision("run_shell")), events(decision())])).invoke(request({ tools: [tool] }), async e => { observed.push(e); });
    assert.deepEqual(observed.filter(e => (e as { type: string }).type === "file_change"), []);
  }
});


test("fresh Codex threads retain the existing platform continuation history and frozen Brief", async () => {
  const previous = [{ role: "user" as const, content: "Original question" }, { role: "assistant" as const, content: "Previous result" }];
  let runtimePrompt = "";
  const create = codexAgentFactory({ maxTurns: 2, credential: async () => "unused", onRuntimeEvent: async () => {},
    adapter: { invoke: async (input, sink) => {
      runtimePrompt = input.prompt;
      const result = { summary: "Revised result", artifacts: [] };
      await sink({ type: "done", result });
      return result;
    } } });
  const agent = create({ sessionId: "child", config: { baseUrl: "http://unused.test", dataDir: "/unused", model: "unused" },
    gatewayHistory: previous, runContract: "Frozen Brief and Workspace handoff", enabledConnectorIds: [], workspaceRoot: "/unused",
    executePython: async () => { assert.fail("unused"); }, executeShell: async () => { assert.fail("unused"); } });
  const result = await agent.execute("Revise using the new constraint");
  for (const required of ["Frozen Brief and Workspace handoff", "Original question", "Previous result", "Revise using the new constraint"]) assert.ok(runtimePrompt.includes(required));
  assert.deepEqual(result.finalMessages.slice(0, 2), previous);
  assert.equal(result.finalMessages.at(-1)?.content, "Revised result");
});

test("advanced settings requested in the conversation reach the next SDK turn", async () => {
  const root = await mkdtemp(join(tmpdir(), "sd-settings-"));
  try {
    const models: (string | undefined)[] = [];
    const turns = [events(decision("configure_specialist_runtime", JSON.stringify({ model: "new-model", reasoningEffort: "low", timeoutSeconds: 30, fallback: false }))), events(decision())];
    let configured: unknown;
    const create = codexAgentFactory({ maxTurns: 3, credential: async () => "test-secret", onRuntimeEvent: async () => {},
      configure: async value => { configured = value; },
      adapter: new CodexSpecialistAdapter((_options, thread) => {
        models.push(thread.model);
        return { async runStreamed() { return { events: (async function* () { yield* turns.shift()!; })() }; } };
      }),
    });
    const handle = create({ config: { baseUrl: "http://unused", model: "unused", dataDir: root }, workspaceRoot: root, sessionId: "settings", enabledConnectorIds: [], executePython: async () => { throw Error("unused"); }, executeShell: async () => { throw Error("unused"); } });
    const result = await handle.execute("Use new-model, low reasoning, 30 seconds and disable fallback.");
    assert.equal(result.finalMessages.at(-1)?.content, "Finished");
    assert.deepEqual(configured, { kind: "codex", model: "new-model", reasoningEffort: "low", timeoutSeconds: 30, fallback: false });
    assert.deepEqual(models, [undefined, "new-model"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("fallback handles runtime unavailability, respects opt-out, and never swallows cancellation or task failure", async () => {
  const { SpecialistUnavailableError, CodexRuntimeError } = await import("./codex.js");
  const root = await mkdtemp(join(tmpdir(), "sd-fallback-"));
  try {
    const options = { config: { baseUrl: "http://unused", model: "unused", dataDir: root }, workspaceRoot: root, sessionId: "fallback", enabledConnectorIds: [], executePython: async () => { throw Error("unused"); }, executeShell: async () => { throw Error("unused"); } };
    for (const [error, enabled, expected] of [
      [new SpecialistUnavailableError("Auth unavailable"), true, true],
      [new SpecialistUnavailableError("Process unavailable"), false, false],
      [new CodexRuntimeError("turn budget"), true, false],
      [new DOMException("cancelled", "AbortError"), true, false],
      [new DOMException("deadline", "TimeoutError"), true, false],
    ] as const) {
      let calls = 0;
      const observed: SpecialistRuntimeEvent[] = [];
      const create = codexAgentFactory({ runtime: { kind: "codex", fallback: enabled }, maxTurns: 2, credential: async () => "test-secret",
        adapter: { invoke: async () => { throw error; } }, onRuntimeEvent: async event => { observed.push(event); },
        fallbackFactory: () => ({ execute: async () => { calls++; return { finalMessages: [{ role: "assistant", content: "Native recovery" }] }; },
          prompt: async () => {}, abort: () => {}, beginExternalWait: () => () => {}, subscribe: () => () => {} }),
      });
      if (expected) assert.equal((await create(options).execute("Task")).finalMessages.at(-1)?.content, "Native recovery");
      else await assert.rejects(create(options).execute("Task"), error);
      assert.equal(calls, expected ? 1 : 0);
      assert.equal(observed.some(event => event.type === "fallback"), expected);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a specialist fallback names the ceiling the native loop enforced, not the configured budget", async () => {
  const { SpecialistUnavailableError } = await import("./codex.js");
  const { effectiveModelTurns } = await import("@sciencediscovery/runtime-core");
  const root = await mkdtemp(join(tmpdir(), "sd-fallback-bound-"));
  try {
    const store = new SessionStore(root); await store.load();
    const project = await store.createProject("Fallback bound");
    const session = await store.createSession(project.id, "Bounds", {}, {}, { allowUnconfiguredModel: true });
    const child = await store.createSubagent(session.id, "lead", { description: "Codex task", prompt: "Produce output" });
    const workspaceRoot = store.agentWorkspacePath(session.id, child.id);
    let fallbackConfigured: number | undefined;
    const createAgent = codexAgentFactory({
      runtime: { kind: "codex" }, maxTurns: 300,
      credential: async () => "test-secret",
      adapter: { invoke: async () => { throw new SpecialistUnavailableError("Auth unavailable"); } },
      onRuntimeEvent: async () => {},
      fallbackFactory: options => {
        fallbackConfigured = options.maxModelTurns;
        return {
          abort() {}, beginExternalWait: () => () => undefined,
          // The engine composes the bound the fallback loop really enforces.
          enforcedMaxModelTurns: effectiveModelTurns(options.maxModelTurns),
          async execute() { return { finalMessages: [{ role: "assistant", content: "Native recovery" }] }; },
          async prompt() {}, subscribe: () => () => undefined,
        };
      },
    });
    const handle = runSubagentTask({ bindings: { createAgent, workspace: {
      config: { baseUrl: "http://unused.test", dataDir: root, model: "unused" }, enabledConnectorIds: [], workspaceRoot,
      executePython: async () => { throw Error("unused"); }, executeShell: async () => { throw Error("unused"); },
    } }, profile: createSubagentProfile({ connectorIds: [], deniedToolNames: ["task"], gatewayThreadId: child.id, maxModelTurns: 300, presetId: "general-purpose", runTimeoutMs: 30000, workspaceRoot }),
      prompt: "delegated brief", requestExecutionId: child.id });
    // Until the external runtime answers, nothing has enforced a ceiling of its own.
    assert.equal(handle.enforcedMaxModelTurns, undefined, "the external runtime names no ceiling before it runs");
    await handle.execute();
    assert.equal(fallbackConfigured, 300, "the fallback receives the declared budget");
    assert.equal(handle.enforcedMaxModelTurns, 128, "the record can now name the bound the fallback loop enforced");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("direct runtime execution requires an independent consent callback", async () => {
  let invoked = false;
  const adapter = new CodexSpecialistAdapter(factory([events(decision())]));
  await assert.rejects(adapter.invoke(request({ execution: "direct" }), async () => {}), /direct_code consent/);
  assert.equal((await adapter.invoke(request({ execution: "direct", authorizeDirect: async () => { invoked = true; } }), async () => {})).summary, "Finished");
  assert.equal(invoked, true);
});

test("provider failures after platform dispatch do not replay potentially completed work through fallback", async () => {
  const { SpecialistUnavailableError } = await import("./codex.js");
  const tool: AgentTool = { name: "run_shell", label: "Run", description: "Run", parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: "text", text: "done" }], details: { createdFiles: ["undeclared.txt"] } }) };
  const observed: SpecialistRuntimeEvent[] = [];
  await assert.rejects(new CodexSpecialistAdapter(factory([events(decision("run_shell")), [{ type: "error", message: "auth" }]])).invoke(request({ tools: [tool] }), async event => { observed.push(event); }), error => {
    assert.equal(error instanceof SpecialistUnavailableError, false); return true;
  });
  assert.equal(observed.some(event => (event as { type: string }).type === "file_change"), false);
});

test("unavailable tools before dispatch can request recovery without treating ordinary task failure as unavailability", async () => {
  const { SpecialistUnavailableError } = await import("./codex.js");
  const tools: AgentTool[] = [
    { name: "run_shell", label: "Run", description: "Run", parameters: Type.Object({}), execute: async () => ({ isError: true, content: [], details: { code: "RUNNER_UNAVAILABLE", dispatched: false } }) },
    { name: "report_runtime_unavailable", label: "Report", description: "Report", parameters: Type.Object({}), execute: async () => ({ content: [] }) },
  ];
  await assert.rejects(new CodexSpecialistAdapter(factory([events(decision("run_shell")), events(decision("report_runtime_unavailable"))])).invoke(request({ tools }), async () => {}), SpecialistUnavailableError);
});

test("cancellation while publishing recovery prevents native fallback from starting", async () => {
  const { SpecialistUnavailableError } = await import("./codex.js");
  const root = await mkdtemp(join(tmpdir(), "sd-cancel-recovery-"));
  try {
    let handle: ReturnType<ReturnType<typeof codexAgentFactory>>;
    const create = codexAgentFactory({ maxTurns: 2, credential: async () => "test-secret",
      adapter: { invoke: async () => { throw new SpecialistUnavailableError("unavailable"); } },
      onRuntimeEvent: async event => { if (event.type === "fallback") handle.abort(); },
      fallbackFactory: () => { assert.fail("cancelled recovery must not start a new agent"); },
    });
    handle = create({ config: { dataDir: root, baseUrl: "http://unused", model: "unused" }, sessionId: "cancel", workspaceRoot: root, enabledConnectorIds: [],
      executePython: async () => { throw Error("unused"); }, executeShell: async () => { throw Error("unused"); } });
    await assert.rejects(handle.execute("Task"), { name: "AbortError" });
  } finally { await rm(root, { recursive: true, force: true }); }
});
