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


import type { ContextContributorFactory } from "@sciencediscovery/context";

import {
  createMainAgentProfile,
  createSubagentProfile,
  type AgentEvent,
  type AgentHistoryMessage,
} from "@sciencediscovery/orchestration";

import type { AgentRuntimeHandle, AgentRuntimeOptions } from "./agent-runtime.js";
import { createAgentRun, type AgentRunHandle } from "./create-agent-run.js";
import { runMainRequestExecution, runSubagentTask } from "./orchestrators.js";

function workspaceBindings() {
  return {
    config: { baseUrl: "http://model.test", dataDir: "/data", model: "test" },
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not called"); },
    executeShell: async () => { throw new Error("not called"); },
    workspaceRoot: "/ignored",
  };
}

test("createAgentRun forwards capability-package context factories through the composition root", async () => {
  const factory: ContextContributorFactory<AgentHistoryMessage> = {
    id: "memory.context",
    create: () => ({ id: "memory.snapshot", scopes: ["main"], async contribute() { return {}; } }),
  };
  let received: AgentRuntimeOptions["contextContributorFactories"];
  const prepareToolResultNotice = () => undefined;
  const takeResearchGuidance = async () => "Check coverage";
  const profile = createMainAgentProfile({
    connectorIds: [], gatewayThreadId: "session-context", runTimeoutMs: 30_000, workspaceRoot: "/workspace",
  });
  const handle = createAgentRun(profile, {
    contextContributorFactories: [factory],
    prepareToolResultNotice, takeResearchGuidance,
    createAgent(options) {
      received = options.contextContributorFactories;
      assert.equal(options.prepareToolResultNotice, prepareToolResultNotice);
      assert.equal(options.takeResearchGuidance, takeResearchGuidance);
      return {
        abort() {},
        beginExternalWait: () => () => undefined,
        async execute() { return { finalMessages: [] }; },
        async prompt() {},
        subscribe: () => () => undefined,
      };
    },
    workspace: workspaceBindings(),
  }, {
    agentRunId: "agent-run-context",
    history: [],
    prompt: "inspect",
    purpose: "initial",
    requestExecutionId: "execution-context",
  });
  await handle.execute();
  assert.equal(received?.[0], factory);
});

test("the run handle reports the bound only when the executor can name one", async () => {
  // A native loop knows the bound it composed; the JiuwenSwarm backend leaves the
  // turn budget to its own loop and reports nothing, so the record keeps the
  // configured value there instead of claiming a ceiling that never applied
  // (#1113 review).
  const native = createAgentRun(
    createMainAgentProfile({
      connectorIds: ["pubmed"],
      gatewayThreadId: "session-1",
      runTimeoutMs: 30_000,
      workspaceRoot: "/workspace",
    }),
    {
      createAgent: (options): AgentRuntimeHandle => ({
        abort() {},
        beginExternalWait: () => () => undefined,
        enforcedMaxModelTurns: options.maxModelTurns ?? 128,
        async execute() { return { finalMessages: [{ role: "assistant", content: "done" }] }; },
        async prompt() {},
        subscribe() { return () => undefined; },
      }),
      workspace: workspaceBindings(),
    },
    { agentRunId: "run-native", history: [], prompt: "work", purpose: "subagent_task", requestExecutionId: "execution-native" },
  );
  assert.equal(native.enforcedMaxModelTurns, 128, "the native loop names the bound it ran");

  const external = createAgentRun(
    createMainAgentProfile({
      connectorIds: ["pubmed"],
      gatewayThreadId: "session-1",
      runTimeoutMs: 30_000,
      workspaceRoot: "/workspace",
    }),
    {
      createAgent: (): AgentRuntimeHandle => ({
        abort() {},
        beginExternalWait: () => () => undefined,
        async execute() { return { finalMessages: [{ role: "assistant", content: "done" }] }; },
        async prompt() {},
        subscribe() { return () => undefined; },
      }),
      workspace: workspaceBindings(),
    },
    { agentRunId: "run-external", history: [], prompt: "work", purpose: "subagent_task", requestExecutionId: "execution-external" },
  );
  assert.equal(external.enforcedMaxModelTurns, undefined, "an executor without a turn budget reports none");
});

test("createAgentRun executes once and returns the canonical final history", async () => {
  const observed: AgentEvent[] = [];
  const histories: AgentHistoryMessage[][] = [];
  const timeoutOptions: Array<{ idle?: number; turn?: number }> = [];
  const createAgent = (options: AgentRuntimeOptions): AgentRuntimeHandle => ({
    abort() {},
    beginExternalWait: () => () => undefined,
    async execute() {
      histories.push(options.gatewayHistory ?? []);
      timeoutOptions.push({
        ...(options.runIdleTimeoutMs !== undefined ? { idle: options.runIdleTimeoutMs } : {}),
        ...(options.runTimeoutMs !== undefined ? { turn: options.runTimeoutMs } : {}),
      });
      const event = { type: "turn_start" } as const;
      listener?.(event);
      return { finalMessages: [{ role: "assistant", content: "done" }] };
    },
    async prompt() {},
    subscribe(next) {
      listener = next;
      return () => { listener = undefined; };
    },
  });
  let listener: ((event: AgentEvent) => void) | undefined;
  const profile = createMainAgentProfile({
    connectorIds: ["pubmed"],
    gatewayThreadId: "session-1",
    runTimeoutMs: 30_000,
    workspaceRoot: "/workspace",
  });
  const handle = createAgentRun(profile, {
    createAgent,
    observer: (event) => observed.push(event),
    runIdleTimeoutMs: 12_000,
    workspace: workspaceBindings(),
  }, {
    agentRunId: "agent-run-1",
    history: [{ role: "user", content: "before" }],
    prompt: "continue",
    purpose: "initial",
    requestExecutionId: "execution-1",
  });

  const result = await handle.execute();
  assert.deepEqual(histories, [[{ role: "user", content: "before" }]]);
  assert.deepEqual(timeoutOptions, [{ idle: 12_000, turn: 30_000 }]);
  assert.deepEqual(observed, [{ type: "turn_start" }]);
  assert.deepEqual(result.finalMessages, [{ role: "assistant", content: "done" }]);
  await assert.rejects(() => handle.execute(), /already been executed/);
});

test("createAgentRun forwards long gateway history without Node-side compaction", async () => {
  const histories: AgentHistoryMessage[][] = [];
  const createAgent = (options: AgentRuntimeOptions): AgentRuntimeHandle => ({
    abort() {},
    beginExternalWait: () => () => undefined,
    async execute() {
      histories.push(options.gatewayHistory ?? []);
      return { finalMessages: options.gatewayHistory ?? [] };
    },
    async prompt() {},
    subscribe() {
      return () => undefined;
    },
  });
  const profile = createMainAgentProfile({
    connectorIds: [],
    gatewayThreadId: "session-1",
    runTimeoutMs: 30_000,
    workspaceRoot: "/workspace",
  });
  const history = Array.from({ length: 44 }, (_, index): AgentHistoryMessage => ({
    content: `history-${index}`,
    role: "assistant",
  }));
  const handle = createAgentRun(profile, {
    createAgent,
    workspace: workspaceBindings(),
  }, {
    agentRunId: "agent-run-compact",
    history,
    prompt: "continue",
    purpose: "reviewer_correction",
    requestExecutionId: "execution-1",
  });

  await handle.execute();

  assert.equal(histories[0]?.length, history.length);
  assert.deepEqual(histories[0], history);
  assert.notEqual(histories[0], history);
});

test("reviewer correction is a second AgentRun with explicit canonical history handoff", async () => {
  const receivedHistories: AgentHistoryMessage[][] = [];
  const receivedContracts: Array<string | undefined> = [];
  let runCount = 0;
  const createAgent = (options: AgentRuntimeOptions): AgentRuntimeHandle => ({
    abort() {},
    beginExternalWait: () => () => undefined,
    async execute() {
      runCount += 1;
      receivedHistories.push(options.gatewayHistory ?? []);
      receivedContracts.push(options.runContract);
      return {
        finalMessages: [
          ...(options.gatewayHistory ?? []),
          { role: "assistant", content: `answer-${runCount}` },
        ],
      };
    },
    async prompt() {},
    subscribe() {
      return () => undefined;
    },
  });
  const profile = createMainAgentProfile({
    connectorIds: [],
    gatewayThreadId: "session-1",
    runTimeoutMs: 30_000,
    workspaceRoot: "/workspace",
  });
  const execution = runMainRequestExecution({
    bindings: {
      createAgent,
      workspace: workspaceBindings(),
    },
    profile,
    requestExecutionId: "execution-1",
  });
  const initial = await execution.executeAgentRun({
    history: [{ role: "user", content: "before" }],
    prompt: "initial",
    purpose: "initial",
  });
  const correction = await execution.executeAgentRun({
    history: initial.finalMessages,
    prompt: "correct",
    purpose: "reviewer_correction",
  });

  assert.equal(initial.requestExecutionId, "execution-1");
  assert.equal(correction.requestExecutionId, "execution-1");
  assert.notEqual(initial.agentRunId, correction.agentRunId);
  assert.deepEqual(receivedHistories, [
    [{ role: "user", content: "before" }],
    [{ role: "user", content: "before" }, { role: "assistant", content: "answer-1" }],
  ]);
  assert.deepEqual(receivedContracts, ["initial", "initial"]);
});

test("request execution forwards external waits only to its active AgentRun", async () => {
  let finishExecute: (() => void) | undefined;
  let pauseCount = 0;
  let releaseCount = 0;
  const createAgent = (): AgentRuntimeHandle => ({
    abort() {},
    beginExternalWait() {
      pauseCount += 1;
      return () => {
        releaseCount += 1;
      };
    },
    async execute() {
      await new Promise<void>((resolve) => {
        finishExecute = resolve;
      });
      return { finalMessages: [] };
    },
    async prompt() {},
    subscribe() {
      return () => undefined;
    },
  });
  const execution = runMainRequestExecution({
    bindings: {
      createAgent,
      workspace: workspaceBindings(),
    },
    profile: createMainAgentProfile({
      connectorIds: [],
      gatewayThreadId: "session-1",
      runTimeoutMs: 30_000,
      workspaceRoot: "/workspace",
    }),
    requestExecutionId: "execution-1",
  });

  assert.throws(() => execution.beginExternalWait(), /No AgentRun is active/);
  const running = execution.executeAgentRun({
    history: [],
    prompt: "run",
    purpose: "initial",
  });
  const release = execution.beginExternalWait();
  assert.equal(pauseCount, 1);
  release();
  assert.equal(releaseCount, 1);
  finishExecute?.();
  await running;
  assert.throws(() => execution.beginExternalWait(), /No AgentRun is active/);
});

test("completion rejection resumes the same request with retained history and the original contract", async () => {
  const calls: Array<{ prompt: string; history: AgentHistoryMessage[]; contract?: string }> = [];
  let corrected = false;
  let rejections = 0;
  const execution = runMainRequestExecution({
    bindings: { workspace: workspaceBindings(), createAgent(options) { return {
      abort() {}, beginExternalWait: () => () => undefined, async prompt() {}, subscribe: () => () => undefined,
      async execute(prompt) {
        calls.push({ prompt, history: options.gatewayHistory ?? [], contract: options.runContract });
        if (calls.length === 2) corrected = true;
        return { finalMessages: [...(options.gatewayHistory ?? []), { role: "user", content: prompt },
          { role: "assistant", content: corrected ? "Missing contribution completed" : "Premature completion" }] };
      },
    }; } },
    profile: createMainAgentProfile({ connectorIds: [], gatewayThreadId: "session", runTimeoutMs: 1000, workspaceRoot: "/workspace" }),
    requestExecutionId: "original-request",
    completionCheck: () => corrected ? undefined : "Delegate the missing report writer using retained results",
    onCompletionRejected: () => { rejections += 1; },
  });
  const result = await execution.executeAgentRun({ history: [], prompt: "Original research objective", purpose: "initial" });
  assert.equal(result.requestExecutionId, "original-request");
  assert.equal(result.purpose, "reviewer_correction");
  assert.equal(rejections, 1);
  assert.deepEqual(calls.map(call => call.contract), ["Original research objective", "Original research objective"]);
  assert.match(calls[1]?.prompt ?? "", /retained results/);
  assert.deepEqual(calls[1]?.history, [{ role: "user", content: "Original research objective" }, { role: "assistant", content: "Premature completion" }]);
});

test("completion corrections are bounded and suspended runs do not trigger workflow completion checks", async () => {
  for (const suspended of [false, true]) {
    let executions = 0;
    let checks = 0;
    const execution = runMainRequestExecution({
      bindings: { workspace: workspaceBindings(), createAgent() { return {
        abort() {}, beginExternalWait: () => () => undefined, async prompt() {}, subscribe: () => () => undefined,
        async execute() { executions += 1; return { finalMessages: [], suspended }; },
      }; } },
      profile: createMainAgentProfile({ connectorIds: [], gatewayThreadId: "session", runTimeoutMs: 1000, workspaceRoot: "/workspace" }),
      requestExecutionId: "request", completionCheck: () => { checks += 1; return "Required specialist still missing"; },
    });
    const running = execution.executeAgentRun({ history: [], prompt: "Research", purpose: "initial" });
    if (suspended) assert.equal((await running).suspended, true);
    else await assert.rejects(running, /remain unmet after 2 corrections/);
    assert.equal(executions, suspended ? 1 : 3);
    assert.equal(checks, suspended ? 0 : 3);
  }
});

test("completion checking keeps execution exclusive and cancellation prevents a corrective model call", { timeout: 3000 }, async () => {
  const controller = new AbortController();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<string | undefined>();
  let executions = 0;
  const execution = runMainRequestExecution({
    bindings: { abortSignal: controller.signal, workspace: workspaceBindings(), createAgent() { return {
      abort() {}, beginExternalWait: () => () => undefined, async prompt() {}, subscribe: () => () => undefined,
      async execute() { executions += 1; return { finalMessages: [] }; },
    }; } },
    profile: createMainAgentProfile({ connectorIds: [], gatewayThreadId: "session", runTimeoutMs: 1000, workspaceRoot: "/workspace" }),
    requestExecutionId: "request", completionCheck: async () => { entered.resolve(); return release.promise; },
  });
  const running = execution.executeAgentRun({ history: [], prompt: "Research", purpose: "initial" });
  await entered.promise;
  try {
    await assert.rejects(execution.executeAgentRun({ history: [], prompt: "Concurrent", purpose: "initial" }), /already active/);
    controller.abort();
  } finally { release.resolve("Missing expert"); }
  await assert.rejects(running, /abort/i);
  assert.equal(executions, 1);
});

test("runSubagentTask returns an unstarted handle visible before synchronous maxTurns events", async () => {
  let listener: ((event: AgentEvent) => void) | undefined;
  let executeCount = 0;
  let abortCount = 0;
  let receivedRunContract: string | undefined;
  const createAgent = (options: AgentRuntimeOptions): AgentRuntimeHandle => ({
    abort() {
      abortCount += 1;
    },
    beginExternalWait: () => () => undefined,
    async execute() {
      executeCount += 1;
      receivedRunContract = options.runContract;
      listener?.({ type: "turn_start" });
      listener?.({ type: "turn_start" });
      return { finalMessages: [{ role: "assistant", content: "done" }] };
    },
    async prompt() {},
    subscribe(next) {
      listener = next;
      return () => { listener = undefined; };
    },
  });
  const profile = createSubagentProfile({
    connectorIds: [],
    deniedToolNames: ["task"],
    gatewayThreadId: "subagent-1",
    maxModelTurns: 1,
    presetId: "general-purpose",
    runTimeoutMs: 30_000,
    workspaceRoot: "/workspace",
  });
  let turnCount = 0;
  let handle: AgentRunHandle;
  handle = runSubagentTask({
    bindings: {
      createAgent,
      observer: (event) => {
        if (event.type !== "turn_start") return;
        turnCount += 1;
        if (turnCount > profile.budget.maxModelTurns) handle.abort();
      },
      workspace: workspaceBindings(),
    },
    profile,
    prompt: "investigate",
    requestExecutionId: "subagent-1",
    runContract: "delegated task contract",
  });

  assert.equal(executeCount, 0);
  await handle.execute();
  assert.equal(executeCount, 1);
  assert.equal(receivedRunContract, "delegated task contract");
  assert.equal(turnCount, 2);
  assert.equal(abortCount, 1);
});


test("each reported turn keeps its own figure for the run's total", async () => {
  let listener: ((event: AgentEvent) => void) | undefined;
  let retained: unknown;
  const profile = createMainAgentProfile({ connectorIds: [], gatewayThreadId: "usage-test", runTimeoutMs: 1000, workspaceRoot: "/workspace" });
  const usage = { inputTokens: 30, outputTokens: 3, totalTokens: 33, cacheReadTokens: null, cacheWriteTokens: null };
  const handle = createAgentRun(profile, {
    workspace: workspaceBindings(),
    observer(event) { if (event.type === "model_usage") retained = event.usage; },
    createAgent() { return {
      abort() {}, beginExternalWait: () => () => undefined, async prompt() {},
      subscribe(next) { listener = next; return () => undefined; },
      async execute() {
        listener!({ type: "model_usage", usage: { ...usage, inputTokens: 10, outputTokens: 1, totalTokens: 11 }, usageReported: true } as AgentEvent);
        listener!({ type: "model_usage", usage: { ...usage, inputTokens: 20, outputTokens: 2, totalTokens: 22 }, usageReported: true } as AgentEvent);
        listener!({ type: "usage", usage } as AgentEvent);
        return { finalMessages: [] };
      },
    }; },
  }, { agentRunId: "usage-loop", history: [], prompt: "inspect", purpose: "initial", requestExecutionId: "usage-execution" });
  await handle.execute();
  // The loop summary is not a second figure: when the backend reported per-turn
  // figures, the observer keeps the turns themselves and must not also receive
  // the sum (#1109).
  assert.deepEqual(retained, { ...usage, inputTokens: 20, outputTokens: 2, totalTokens: 22 });
});

test("a backend that reports only the loop summary still reaches the run's total", async () => {
  let listener: ((event: AgentEvent) => void) | undefined;
  let retained: unknown;
  const profile = createMainAgentProfile({ connectorIds: [], gatewayThreadId: "usage-summary", runTimeoutMs: 1000, workspaceRoot: "/workspace" });
  const usage = { inputTokens: 30, outputTokens: 3, totalTokens: 33, cacheReadTokens: null, cacheWriteTokens: null };
  const handle = createAgentRun(profile, {
    workspace: workspaceBindings(),
    observer(event) { if (event.type === "model_usage") retained = event.usage; },
    createAgent() { return {
      abort() {}, beginExternalWait: () => () => undefined, async prompt() {},
      subscribe(next) { listener = next; return () => undefined; },
      async execute() {
        listener!({ type: "usage", usage } as AgentEvent);
        return { finalMessages: [] };
      },
    }; },
  }, { agentRunId: "usage-summary", history: [], prompt: "inspect", purpose: "initial", requestExecutionId: "usage-summary-execution" });
  await handle.execute();
  assert.deepEqual(retained, usage);
});
