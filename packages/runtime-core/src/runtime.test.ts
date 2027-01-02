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

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";


import { isPreambleWithoutAnswer } from "./preamble.js";
import { AgentLoop, ContextInputBudgetError, ExternalWaitController, RuntimeBuilder, reduceRunState, type RunEvent, type RuntimeMessage } from "./runtime.js";

interface Input { history: RuntimeMessage[] }
interface Usage { tokens: number }

test("configuration suspension happens after a committed tool batch without completing the task", async () => {
  const order: string[] = [];
  let modelCalls = 0;
  const loop = new AgentLoop<RuntimeMessage, Input, never>({
    maxModelTurns: 3,
    contextAssembler: { async assemble({ history }) { return { history: [...history], modelInput: { history: [...history] } }; } },
    modelClient: { async invoke() { modelCalls += 1; return {
      assistantMessage: { role: "assistant", tool_calls: [{ id: "request", name: "propose_connector_enable" }] },
      toolCalls: [{ id: "request", name: "propose_connector_enable", args: { connectorId: "pubmed" } }],
    }; } },
    toolDispatcher: { async execute() { order.push("tool"); return {
      content: "pending", isError: false, message: { role: "tool", tool_call_id: "request", content: "pending" },
    }; } },
    turnLifecycle: { async beforeTurn() {}, async afterAssembly() {}, async afterTurn() { order.push("commit"); } },
    suspendAfterTurn: () => { order.push("suspend"); return true; },
    eventSink: (event) => { if (event.type === "completed") order.push("completed"); },
  });
  const result = await loop.run([{ role: "user", content: "Search PubMed" }], new AbortController().signal, () => {});
  assert.equal(result.suspended, true);
  assert.equal(modelCalls, 1);
  assert.deepEqual(order, ["tool", "commit", "suspend"]);
  assert.equal(result.history.at(-1)?.role, "tool");
  assert.equal(loop.snapshot().phase, "suspended");
});

test("durable lifecycle is awaited and a failed commit cannot emit completion", async () => {
  const order: string[] = [];
  const loop = new AgentLoop<RuntimeMessage, Input, never>({
    maxModelTurns: 1,
    contextAssembler: { async assemble({ history }) { order.push("assemble"); return { history: [...history], modelInput: { history: [...history] } }; } },
    modelClient: { async invoke() { order.push("model"); return { assistantMessage: { role: "assistant" }, toolCalls: [] }; } },
    toolDispatcher: { async execute() { throw new Error("unused"); } },
    turnLifecycle: {
      async beforeTurn() { order.push("before"); },
      async afterAssembly() { order.push("context"); },
      async afterTurn() { await Promise.resolve(); order.push("commit"); throw new Error("disk failure"); },
    },
    eventSink: (event) => { if (event.type === "completed") order.push("completed"); },
  });
  await assert.rejects(loop.run([], new AbortController().signal, () => {}), /disk failure/);
  assert.deepEqual(order, ["before", "assemble", "context", "model", "commit"]);
  assert.equal(loop.snapshot().phase, "failed");
});

test("a failed dispatcher settles sibling workspace writers without committing the turn", async () => {
  let settled = false; let commits = 0;
  const loop = new AgentLoop<RuntimeMessage, Input, never>({
    maxModelTurns: 1,
    contextAssembler: { async assemble({ history }) { return { history: [...history], modelInput: { history: [...history] } }; } },
    modelClient: { async invoke() { return { assistantMessage: { role: "assistant" }, toolCalls: [
      { id: "fail", name: "write", args: {} }, { id: "slow", name: "write", args: {} },
    ] }; } },
    toolDispatcher: { executionMode: () => "parallel", async execute(call) {
      if (call.id === "fail") throw new Error("failed");
      await new Promise((done) => setTimeout(done, 10)); settled = true;
      return { content: "done", isError: false, message: { role: "tool" } };
    } },
    turnLifecycle: { async beforeTurn() {}, async afterAssembly() {}, async afterTurn() { commits += 1; } },
  });
  await assert.rejects(loop.run([], new AbortController().signal, () => {}), /failed/);
  assert.equal(settled, true); assert.equal(commits, 0);
});

test("runs model and concurrent tools while committing results in call order", async () => {
  const events: RunEvent<Usage>[] = [];
  let modelCalls = 0;
  let bothStarted = false;
  const started = new Set<string>();
  const loop = new AgentLoop<RuntimeMessage, Input, Usage>({
    maxModelTurns: 4,
    contextAssembler: {
      async assemble({ history }) {
        const copy = structuredClone([...history]);
        return { history: copy, modelInput: { history: copy } };
      },
    },
    modelClient: {
      async invoke(input) {
        modelCalls += 1;
        if (modelCalls === 1) {
          return {
            assistantMessage: { role: "assistant", content: "", tool_calls: ["slow", "fast"] },
            toolCalls: [
              { id: "slow", name: "slow", args: {} },
              { id: "fast", name: "fast", args: {} },
            ],
          };
        }
        assert.deepEqual(input.history.slice(-2).map((message) => message.name), ["slow", "fast"]);
        return { assistantMessage: { role: "assistant", content: "done" }, toolCalls: [], usage: { tokens: 7 } };
      },
    },
    toolDispatcher: {
      executionMode: () => "parallel",
      async execute(call) {
        started.add(call.id);
        await Promise.resolve();
        bothStarted = started.size === 2;
        if (call.id === "slow") await new Promise((resolve) => setTimeout(resolve, 15));
        return { content: call.id, isError: false, message: { role: "tool", name: call.name, content: call.id } };
      },
    },
    eventSink: (event) => events.push(event),
  });

  const result = await loop.run([{ role: "user", content: "go" }], new AbortController().signal, () => undefined);
  assert.equal(bothStarted, true);
  assert.equal(result.turns, 2);
  assert.deepEqual(result.history.filter((message) => message.role === "tool").map((message) => message.name), ["slow", "fast"]);
  assert.deepEqual(result.usage, { tokens: 7 });
  assert.equal(events.filter((event) => event.type === "completed").length, 1);
  assert.equal(loop.snapshot().phase, "completed");
});

test("durable turn commit follows the bounded pool and exclusive barriers", async () => {
  let active = 0;
  let peak = 0;
  let commits = 0;
  const ids = ["a", "b", "c", "exclusive", "d"];
  const loop = new AgentLoop<RuntimeMessage, Input, never>({
    maxModelTurns: 1,
    maxParallelToolCalls: 2,
    contextAssembler: { async assemble({ history }) { return { history: [...history], modelInput: { history: [...history] } }; } },
    modelClient: { async invoke() { return { assistantMessage: { role: "assistant" },
      toolCalls: ids.map((id) => ({ id, name: id, args: {} })) }; } },
    toolDispatcher: {
      executionMode: (call) => call.id === "exclusive" ? "exclusive" : "parallel",
      async execute(call) {
        if (call.id === "exclusive") assert.equal(active, 0);
        active += 1; peak = Math.max(peak, active);
        await new Promise((done) => setImmediate(done));
        active -= 1;
        return { content: call.id, isError: false, message: { role: "tool", content: call.id } };
      },
    },
    turnLifecycle: {
      async beforeTurn() {}, async afterAssembly() {},
      async afterTurn({ results, history }) {
        assert.equal(active, 0);
        assert.deepEqual(results.map((result) => result.content), ids);
        assert.deepEqual(history.slice(1).map((message) => message.content), ids);
        await Promise.resolve(); commits += 1;
      },
    },
  });
  // The turn did its work and then used the last allowed turn, so the run ends by
  // reporting the bound instead of claiming it finished (#1106).
  await assert.rejects(() => loop.run([], new AbortController().signal, () => {}), /maxTurns=1/u);
  assert.equal(peak, 2);
  assert.equal(commits, 1);
});

test("cancellation drains started writers without committing a partial Step", async () => {
  const controller = new AbortController();
  const started: string[] = [];
  let active = 0;
  let commits = 0;
  const loop = new AgentLoop<RuntimeMessage, Input, never>({
    maxModelTurns: 1, maxParallelToolCalls: 2,
    contextAssembler: { async assemble({ history }) { return { history: [...history], modelInput: { history: [...history] } }; } },
    modelClient: { async invoke() { return { assistantMessage: { role: "assistant" },
      toolCalls: ["a", "b", "not-started"].map((id) => ({ id, name: "write", args: {} })) }; } },
    toolDispatcher: {
      executionMode: () => "parallel",
      async execute(call) {
        started.push(call.id); active += 1;
        if (call.id === "b") controller.abort();
        await new Promise((done) => setImmediate(done));
        active -= 1;
        return { content: call.id, isError: false, message: { role: "tool" } };
      },
    },
    turnLifecycle: { async beforeTurn() {}, async afterAssembly() {}, async afterTurn() { commits += 1; } },
  });
  await assert.rejects(loop.run([], controller.signal, () => {}), /cancelled/);
  assert.deepEqual(started, ["a", "b"]);
  assert.equal(active, 0);
  assert.equal(commits, 0);
});

test("cancellation after a reported model turn still emits model usage", async () => {
  const controller = new AbortController();
  const events: RunEvent<Usage>[] = [];
  const loop = new AgentLoop<RuntimeMessage, Input, Usage>({
    maxModelTurns: 1,
    maxParallelToolCalls: 1,
    contextAssembler: { async assemble({ history }) { return { history: [...history], modelInput: { history: [...history] } }; } },
    modelClient: {
      async invoke() {
        return {
          assistantMessage: { role: "assistant" },
          toolCalls: [{ id: "cancel", name: "write", args: {} }],
          usage: { tokens: 7 },
        };
      },
    },
    toolDispatcher: {
      async execute() {
        controller.abort();
        throw new Error("cancelled writer");
      },
    },
    turnLifecycle: { async beforeTurn() {}, async afterAssembly() {}, async afterTurn() { throw new Error("not committed"); } },
    eventSink: (event) => events.push(event),
  });

  await assert.rejects(() => loop.run([], controller.signal, () => {}), /cancelled writer/);
  const usageEvent = events.find((event) => event.type === "model_usage");
  assert.deepEqual(usageEvent?.type === "model_usage" ? usageEvent.usage : undefined, { tokens: 7 });
  assert.equal(loop.snapshot().phase, "cancelled");
});

test("the max-turn boundary closes every assistant tool call before returning", async () => {
  let turn = 0;
  const loop = new AgentLoop<RuntimeMessage, Input, never>({
    maxModelTurns: 128,
    contextAssembler: {
      async assemble({ history }) {
        const copy = structuredClone([...history]);
        return { history: copy, modelInput: { history: copy } };
      },
    },
    modelClient: {
      async invoke() {
        turn += 1;
        const id = `call-${turn}`;
        return {
          assistantMessage: { role: "assistant", content: "", tool_calls: [{ id }] },
          toolCalls: [{ id, name: "lookup", args: {} }],
        };
      },
    },
    toolDispatcher: {
      async execute(call) {
        return {
          content: "ok",
          isError: false,
          message: { role: "tool", content: "ok", tool_call_id: call.id },
        };
      },
    },
  });
  // Every allowed turn asked for another tool, so the run stops by naming the
  // bound instead of reporting `completed` (#1106). The loop still has to have
  // paired each assistant tool call with its result before it stops.
  await assert.rejects(() => loop.run([], new AbortController().signal, () => undefined), /maxTurns=128/u);
  assert.equal(turn, 128, "the model is asked exactly as many times as the bound allows");
  const history = loop.snapshot().history;
  assert.equal(history.length, 256);
  for (let index = 0; index < history.length; index += 2) {
    const assistant = history[index]!;
    const tool = history[index + 1]!;
    assert.equal(tool.tool_call_id, (assistant.tool_calls as Array<{ id: string }>)[0]!.id);
  }
  assert.equal(loop.snapshot().phase, "failed", "a bounded stop is a failure, not a completion");
});

test("a TOOL_LOOP_DETECTED tool result stops the run before another model turn", async () => {
  let modelCalls = 0;
  let commits = 0;
  const loop = new AgentLoop<RuntimeMessage, Input, never>({
    maxModelTurns: 128,
    contextAssembler: { async assemble({ history }) { return { history: [...history], modelInput: { history: [...history] } }; } },
    modelClient: {
      async invoke() {
        modelCalls += 1;
        return {
          assistantMessage: { role: "assistant", content: "", tool_calls: [{ id: "repeat" }] },
          toolCalls: [{ id: "repeat", name: "read_skill", args: { skillId: "literature-review" } }],
        };
      },
    },
    toolDispatcher: {
      async execute(call) {
        const details = {
          ok: false,
          error: {
            attempts: 20,
            code: "TOOL_LOOP_DETECTED",
            message: "Stopped repeated read_skill calls.",
            retryable: false,
          },
        };
        return {
          content: JSON.stringify(details),
          details,
          isError: true,
          message: {
            role: "tool", name: call.name, tool_call_id: call.id,
            content: JSON.stringify(details),
          },
        };
      },
    },
    turnLifecycle: {
      async beforeTurn() {}, async afterAssembly() {},
      async afterTurn({ results }) {
        commits += 1;
        assert.equal(results.length, 1);
        assert.equal(results[0]?.isError, true);
      },
    },
  });

  await assert.rejects(
    () => loop.run([], new AbortController().signal, () => undefined),
    /TOOL_LOOP_DETECTED.*after 20 identical calls; stopping the run before another model turn/u,
  );
  assert.equal(modelCalls, 1, "the model is not asked for another turn after the guard stops");
  assert.equal(commits, 1, "the stopped tool result is still committed as part of the turn");
  const history = loop.snapshot().history;
  assert.equal(history.length, 2);
  assert.equal(history[0]?.role, "assistant");
  assert.equal(history[1]?.role, "tool");
  assert.equal(history[1]?.tool_call_id, "repeat");
  assert.equal(loop.snapshot().phase, "failed");
});

test("ordinary tool errors without TOOL_LOOP_DETECTED keep the loop running", async () => {
  let modelCalls = 0;
  const loop = new AgentLoop<RuntimeMessage, Input, never>({
    maxModelTurns: 4,
    contextAssembler: { async assemble({ history }) { return { history: [...history], modelInput: { history: [...history] } }; } },
    modelClient: {
      async invoke() {
        modelCalls += 1;
        if (modelCalls === 1) {
          return {
            assistantMessage: { role: "assistant", content: "", tool_calls: [{ id: "lookup" }] },
            toolCalls: [{ id: "lookup", name: "read_file", args: { path: "missing.txt" } }],
          };
        }
        return { assistantMessage: { role: "assistant", content: "done" }, toolCalls: [] };
      },
    },
    toolDispatcher: {
      async execute(call) {
        const details = { ok: false, error: { code: "FILE_NOT_FOUND", message: "missing", retryable: true } };
        return {
          content: JSON.stringify(details), details, isError: true,
          message: { role: "tool", name: call.name, tool_call_id: call.id, content: JSON.stringify(details) },
        };
      },
    },
  });

  const result = await loop.run([], new AbortController().signal, () => undefined);
  assert.equal(modelCalls, 2);
  assert.equal(result.history.at(-1)?.role, "assistant");
  assert.equal(loop.snapshot().phase, "completed");
});

test("uses assembler history as the next authoritative state", async () => {
  const loop = new AgentLoop<RuntimeMessage, Input, never>({
    maxModelTurns: 1,
    contextAssembler: {
      async assemble() {
        const history = [{ role: "summary", content: "compacted" }];
        return { history, modelInput: { history } };
      },
    },
    modelClient: {
      async invoke(input) {
        assert.equal(input.history[0]?.role, "summary");
        return { assistantMessage: { role: "assistant", content: "done" }, toolCalls: [] };
      },
    },
    toolDispatcher: { async execute() { throw new Error("not called"); } },
  });
  const result = await loop.run([{ role: "user", content: "large history" }], new AbortController().signal, () => undefined);
  assert.deepEqual(result.history.map((message) => message.role), ["summary", "assistant"]);
});

test("cancellation is terminal and an AgentLoop executes once", async () => {
  const controller = new AbortController();
  controller.abort();
  const loop = new AgentLoop<RuntimeMessage, Input, never>({
    maxModelTurns: 1,
    contextAssembler: { async assemble({ history }) { return { history: [...history], modelInput: { history: [...history] } }; } },
    modelClient: { async invoke() { throw new Error("not called"); } },
    toolDispatcher: { async execute() { throw new Error("not called"); } },
  });
  await assert.rejects(() => loop.run([], controller.signal, () => undefined), /cancelled/);
  assert.equal(loop.snapshot().phase, "cancelled");
  await assert.rejects(() => loop.run([], new AbortController().signal, () => undefined), /exactly once/);
});

test("model failure produces one failed terminal state", async () => {
  const states: string[] = [];
  const loop = new AgentLoop<RuntimeMessage, Input, never>({
    maxModelTurns: 1,
    contextAssembler: { async assemble({ history }) { return { history: [...history], modelInput: { history: [...history] } }; } },
    modelClient: { async invoke() { throw new Error("provider failed"); } },
    toolDispatcher: { async execute() { throw new Error("not called"); } },
    eventSink: (event) => {
      if (event.type === "state_changed") states.push(event.state);
    },
  });
  await assert.rejects(() => loop.run([], new AbortController().signal, () => undefined), /provider failed/);
  assert.equal(loop.snapshot().phase, "failed");
  assert.deepEqual(states, ["assembling_context", "calling_model", "failed"]);
});

test("provider input overflow forces one context rebuild and retries the same turn once", async () => {
  const assemblies: Array<string | undefined> = [];
  let calls = 0;
  const loop = new AgentLoop<RuntimeMessage, Input, never>({
    maxModelTurns: 1,
    contextAssembler: {
      async assemble({ history, recovery }) {
        assemblies.push(recovery?.reason);
        const next = recovery ? [{ role: "summary", content: "compacted" }] : [...history];
        return { history: next, modelInput: { history: next } };
      },
    },
    modelClient: {
      isInputTooLargeError(error) { return error instanceof Error && error.message === "context too large"; },
      async invoke(input) {
        calls += 1;
        if (calls === 1) throw new Error("context too large");
        assert.equal(input.history[0]?.role, "summary");
        return { assistantMessage: { role: "assistant", content: "done" }, toolCalls: [] };
      },
    },
    toolDispatcher: { async execute() { throw new Error("not called"); } },
  });
  const result = await loop.run([{ role: "user", content: "large" }], new AbortController().signal, () => undefined);
  assert.equal(calls, 2);
  assert.deepEqual(assemblies, [undefined, "model-input-overflow"]);
  assert.deepEqual(result.history.map((message) => message.role), ["summary", "assistant"]);
});

test("input-overflow and output-limit recovery share one monotone attempt counter", async () => {
  let calls = 0;
  const events: RunEvent<never>[] = [];
  const recoveries: Array<{ attempt: number; reason: string }> = [];
  const loop = new AgentLoop<RuntimeMessage, Input, never>({
    maxModelTurns: 1,
    contextAssembler: {
      async assemble({ history, recovery }) {
        if (recovery) recoveries.push({ attempt: recovery.attempt, reason: recovery.reason });
        return { history: [...history], modelInput: { history: [...history] } };
      },
    },
    modelClient: {
      isInputTooLargeError(error) { return error instanceof Error && error.message === "context too large"; },
      async invoke() {
        calls += 1;
        if (calls === 1) throw new Error("context too large");
        if (calls === 2) {
          return { assistantMessage: { role: "assistant", content: "cut off" }, toolCalls: [], truncated: true };
        }
        return { assistantMessage: { role: "assistant", content: "done" }, toolCalls: [] };
      },
    },
    toolDispatcher: { async execute() { throw new Error("not called"); } },
    eventSink: (event) => events.push(event),
    outputRecovery: { feedback: () => ({ role: "user", content: "continue" }) },
  });
  const result = await loop.run([{ role: "user", content: "large" }], new AbortController().signal, () => undefined);

  assert.equal(calls, 3);
  assert.deepEqual(recoveries, [
    { attempt: 1, reason: "model-input-overflow" },
    { attempt: 2, reason: "output-limit" },
  ]);
  assert.deepEqual(
    events.filter((event) => event.type === "context_recovery").map((event) => ({ attempt: event.attempt, reason: event.reason })),
    recoveries,
  );
  assert.equal(result.history.at(-1)?.content, "done");
});

test("a second provider input overflow is surfaced without an infinite recovery loop", async () => {
  let calls = 0;
  const loop = new AgentLoop<RuntimeMessage, Input, never>({
    maxModelTurns: 1,
    contextAssembler: { async assemble({ history }) { return { history: [...history], modelInput: { history: [...history] } }; } },
    modelClient: {
      isInputTooLargeError() { return true; },
      async invoke() { calls += 1; throw new Error("still too large"); },
    },
    toolDispatcher: { async execute() { throw new Error("not called"); } },
  });
  await assert.rejects(() => loop.run([], new AbortController().signal, () => undefined), /still too large/u);
  assert.equal(calls, 2);
});

test("an assembler input-budget rejection enters one forced rebuild and retries the turn", async () => {
  const assemblies: Array<string | undefined> = [];
  const events: RunEvent<never>[] = [];
  let afterAssembly = 0;
  let calls = 0;
  const rejection = new ContextInputBudgetError({
    estimatedInputTokens: 69_655,
    maxInputTokens: 65_536,
    modelContextTokens: 131_072,
    outputReserveTokens: 65_536,
  });
  const loop = new AgentLoop<RuntimeMessage, Input, never>({
    maxModelTurns: 1,
    contextAssembler: {
      async assemble({ history, recovery }) {
        assemblies.push(recovery?.reason);
        if (!recovery) throw rejection;
        const compacted = [...history, { role: "summary", content: "compacted" }];
        return { history: compacted, modelInput: { history: compacted } };
      },
    },
    modelClient: {
      async invoke(input) {
        calls += 1;
        assert.equal(input.history.at(-1)?.role, "summary");
        return { assistantMessage: { role: "assistant", content: "done" }, toolCalls: [] };
      },
    },
    toolDispatcher: { async execute() { throw new Error("not called"); } },
    turnLifecycle: {
      async beforeTurn() {},
      async afterAssembly() { afterAssembly += 1; },
      async afterTurn() {},
    },
    eventSink: (event) => events.push(event),
  });
  const result = await loop.run([{ role: "user", content: "research" }], new AbortController().signal, () => undefined);

  assert.equal(calls, 1);
  assert.equal(afterAssembly, 1, "a failed assembly must not run the after-assembly lifecycle");
  assert.deepEqual(assemblies, [undefined, "model-input-overflow"]);
  assert.deepEqual(
    events.filter((event) => event.type === "context_recovery")
      .map((event) => ({ attempt: event.attempt, reason: event.reason })),
    [{ attempt: 1, reason: "model-input-overflow" }],
  );
  assert.equal(events.filter((event) => event.type === "turn_start").length, 1);
  assert.equal(result.history.at(-1)?.content, "done");
});

test("a second assembler input-budget rejection is surfaced without unbounded recovery", async () => {
  let assemblies = 0;
  let calls = 0;
  const loop = new AgentLoop<RuntimeMessage, Input, never>({
    maxModelTurns: 1,
    contextAssembler: {
      async assemble() {
        assemblies += 1;
        throw new ContextInputBudgetError({
          estimatedInputTokens: 69_655,
          maxInputTokens: 65_536,
          modelContextTokens: 131_072,
          outputReserveTokens: 65_536,
        });
      },
    },
    modelClient: {
      async invoke() { calls += 1; throw new Error("not called"); },
    },
    toolDispatcher: { async execute() { throw new Error("not called"); } },
  });
  await assert.rejects(
    () => loop.run([{ role: "user", content: "research" }], new AbortController().signal, () => undefined),
    (error: unknown) => error instanceof ContextInputBudgetError
      && error.code === "CONTEXT_INPUT_BUDGET_EXCEEDED"
      && /approximately 69655 tokens, exceeding the model-aware input budget 65536 after output reservation/u.test(error.message)
      && error.details.estimatedInputTokens === 69_655
      && error.details.maxInputTokens === 65_536,
  );
  assert.equal(assemblies, 2);
  assert.equal(calls, 0);
});

test("a truncated tool-call-free turn is retried with output-limit feedback before completing", async () => {
  const feedbacks: string[] = [];
  let calls = 0;
  const loop = new AgentLoop<RuntimeMessage, Input, never>({
    maxModelTurns: 1,
    contextAssembler: { async assemble({ history }) { return { history: [...history], modelInput: { history: [...history] } }; } },
    modelClient: {
      async invoke() {
        calls += 1;
        if (calls === 1) {
          return { assistantMessage: { role: "assistant", content: "the first half" }, toolCalls: [], truncated: true };
        }
        return {
          assistantMessage: { role: "assistant", content: "done", tool_calls: [{ id: "write", name: "write_file" }] },
          toolCalls: [{ id: "write", name: "write_file", args: {} }],
        };
      },
    },
    toolDispatcher: { async execute() { return { content: "ok", isError: false, message: { role: "tool", tool_call_id: "write", content: "ok" } }; } },
    outputRecovery: {
      maxRecoveries: 2,
      feedback: (turn, attempt) => { const text = `recover ${attempt}`; feedbacks.push(text); return { role: "user", content: text }; },
    },
  });
  // The recovery happens inside the single allowed turn; the turn then ends with a
  // tool call still outstanding, so the run reports the bound (#1106).
  await assert.rejects(
    () => loop.run([{ role: "user", content: "big task" }], new AbortController().signal, () => undefined),
    /maxTurns=1/u,
  );
  assert.equal(calls, 2);
  assert.deepEqual(feedbacks, ["recover 1"]);
  const history = loop.snapshot().history;
  assert.deepEqual(history.map((message) => message.role), ["user", "user", "assistant", "tool"]);
  assert.equal(history[1]?.content, "recover 1");
  assert.equal(history[2]?.content, "done");
});

test("output-limit recovery exhausts and still reports the truncated turn for fail-closed handling", async () => {
  let calls = 0;
  const completed: Array<{ truncated?: boolean }> = [];
  const loop = new AgentLoop<RuntimeMessage, Input, never>({
    maxModelTurns: 1,
    contextAssembler: { async assemble({ history }) { return { history: [...history], modelInput: { history: [...history] } }; } },
    modelClient: {
      async invoke() {
        calls += 1;
        return { assistantMessage: { role: "assistant", content: "still cut off" }, toolCalls: [], truncated: true };
      },
    },
    toolDispatcher: { async execute() { throw new Error("not called"); } },
    eventSink: (event) => { if (event.type === "completed") completed.push(event); },
    outputRecovery: {
      maxRecoveries: 2,
      feedback: (turn, attempt) => ({ role: "user", content: `recover ${attempt}` }),
    },
  });
  const result = await loop.run([{ role: "user", content: "big" }], new AbortController().signal, () => undefined);
  assert.equal(calls, 3);
  assert.equal(completed.length, 1);
  assert.equal(completed[0]?.truncated, true);
  assert.equal(result.history.at(-1)?.role, "assistant");
  assert.equal(result.history.at(-1)?.content, "still cut off");
});

test("builder validates required ports and freezes the run composition", async () => {
  assert.throws(() => new RuntimeBuilder<RuntimeMessage, Input, never>().build(), /contextAssembler.*modelClient.*toolDispatcher.*maxModelTurns/);
  const assembler = { async assemble({ history }: { history: readonly RuntimeMessage[] }) {
    const copy = [...history];
    return { history: copy, modelInput: { history: copy } };
  } };
  const builder = new RuntimeBuilder<RuntimeMessage, Input, never>()
    .withContextAssembler(assembler)
    .withMaxModelTurns(1)
    .withModelClient({ async invoke() { return { assistantMessage: { role: "assistant", content: "original" }, toolCalls: [] }; } })
    .withToolDispatcher({ async execute() { throw new Error("not called"); } });
  const loop = builder.build();
  builder.withModelClient({ async invoke() { throw new Error("mutated builder"); } });
  const result = await loop.run([], new AbortController().signal, () => undefined);
  assert.equal(result.history.at(-1)?.content, "original");
});

// The builder is a closed list of ports, so a composition that names one it
// does not carry is dropped without a word. Every other port a caller passes
// has a `with…` method; this one did not, and the loop ran with the boundary's
// pull absent — every turn simply pulled nothing, and a message the reader
// pressed ↑ on was collected, written, and never reached the model. The cases
// above build an `AgentLoop` directly, so they could not see that.
test("a loop built by the builder pulls at its turn boundary", async () => {
  const assembled: RuntimeMessage[][] = [];
  let pulls = 0;
  const loop = new RuntimeBuilder<RuntimeMessage, Input, never>()
    .withContextAssembler({
      async assemble({ history }) {
        assembled.push(history.map((message) => ({ ...message })));
        return { history: [...history], modelInput: { history: [...history] } };
      },
    })
    .withMaxModelTurns(1)
    .withModelClient({ async invoke() { return { assistantMessage: { role: "assistant", content: "done" }, toolCalls: [] }; } })
    .withToolDispatcher({ async execute() { throw new Error("not called"); } })
    .withPendingUserMessages(() => {
      pulls += 1;
      return [{ content: "use the second dataset", role: "user" }];
    })
    .build();
  await loop.run([{ content: "analyse the first dataset", role: "user" }], new AbortController().signal, () => undefined);

  assert.equal(pulls, 1, "the boundary asked");
  assert.deepEqual(
    assembled[0]?.map((message) => message.content),
    ["analyse the first dataset", "use the second dataset"],
    "what the pull returned is part of the context this turn assembles",
  );
});

test("multiple external waits are independent and restore the active phase only after all release", async () => {
  const waits = new ExternalWaitController();
  const states: string[] = [];
  let releaseModel!: () => void;
  const modelGate = new Promise<void>((resolve) => { releaseModel = resolve; });
  const loop = new RuntimeBuilder<RuntimeMessage, Input, never>()
    .withContextAssembler({ async assemble({ history }) { return { history: [...history], modelInput: { history: [...history] } }; } })
    .withMaxModelTurns(1)
    .withModelClient({ async invoke() { await modelGate; return { assistantMessage: { role: "assistant", content: "done" }, toolCalls: [] }; } })
    .withToolDispatcher({ async execute() { throw new Error("not called"); } })
    .withWaitController(waits)
    .withEventSink((event) => { if (event.type === "state_changed") states.push(event.state); })
    .build();
  const running = loop.run([], new AbortController().signal, () => undefined);
  await Promise.resolve();
  const first = waits.begin("permission");
  const second = waits.begin("permission");
  assert.deepEqual(states.slice(-1), ["waiting_external"], "adding a second wait must not emit a false resume");
  first.release();
  first.release();
  assert.equal(loop.snapshot().phase, "waiting_external");
  assert.deepEqual(states.slice(-1), ["waiting_external"], "releasing one of two waits must not resume the run");
  second.release();
  assert.equal(loop.snapshot().phase, "calling_model");
  releaseModel();
  await running;
  assert.deepEqual(states.slice(-3), ["waiting_external", "calling_model", "completed"]);
});

test("transition reducer rejects illegal and post-terminal transitions", () => {
  const idle = { history: [], phase: "idle" as const, turn: 0 };
  const assembling = reduceRunState(idle, { phase: "assembling_context", turn: 0 });
  assert.equal(assembling.phase, "assembling_context");
  assert.throws(() => reduceRunState(assembling, { phase: "completed", turn: 0 }), /Invalid AgentLoop transition/);
  const calling = reduceRunState(assembling, { phase: "calling_model", turn: 0 });
  const completed = reduceRunState(calling, { phase: "completed", turn: 0 });
  assert.throws(() => reduceRunState(completed, { phase: "failed", turn: 0 }), /Invalid AgentLoop transition/);
});

test("observer failures cannot change run control flow or its terminal state", async () => {
  const loop = new RuntimeBuilder<RuntimeMessage, Input, never>()
    .withContextAssembler({ async assemble({ history }) { return { history: [...history], modelInput: { history: [...history] } }; } })
    .withMaxModelTurns(1)
    .withModelClient({ async invoke() { return { assistantMessage: { role: "assistant", content: "done" }, toolCalls: [] }; } })
    .withToolDispatcher({ async execute() { throw new Error("not called"); } })
    .withEventSink(() => { throw new Error("telemetry unavailable"); })
    .build();
  const result = await loop.run([], new AbortController().signal, () => undefined);
  assert.equal(result.history.at(-1)?.content, "done");
  assert.equal(loop.snapshot().phase, "completed");
});

test("model deltas carry a response identity that settles once per invoke attempt", async () => {
  const events: RunEvent<never>[] = [];
  const loop = new AgentLoop<RuntimeMessage, Input, never>({
    maxModelTurns: 2,
    contextAssembler: { async assemble({ history }) { return { history: [...history], modelInput: { history: [...history] } }; } },
    modelClient: {
      async invoke(input, _signal, observer) {
        observer.onTextDelta("part one ");
        observer.onThinkingDelta("reasoning ");
        observer.onTextDelta("part two");
        const toolCalls = input.history.length >= 3 ? [] : [{ id: "t1", name: "lookup", args: {} }];
        return { assistantMessage: { role: "assistant", content: "turn" }, toolCalls };
      },
    },
    toolDispatcher: { async execute() { return { content: "ok", isError: false, message: { role: "tool" } }; } },
    eventSink: (event) => events.push(event),
  });
  await loop.run([{ role: "user", content: "go" }], new AbortController().signal, () => undefined);
  const starts = events.filter((event) => event.type === "response_start");
  const deltas = events.filter((event) => event.type === "model_delta");
  const settled = events.filter((event) => event.type === "response_settled");
  assert.equal(starts.length, 2, "one response per model turn");
  assert.equal(settled.length, 2);
  assert.notEqual(starts[0]!.responseId, starts[1]!.responseId, "each turn gets a fresh identity");
  for (const delta of deltas) {
    assert.ok(starts.some((start) => start.responseId === delta.responseId), "every delta names its response");
  }
  const first = deltas.filter((delta) => delta.responseId === starts[0]!.responseId);
  assert.deepEqual(first.map((delta) => delta.kind), ["text", "thinking", "text"], "text and thinking share the response identity");
});

test("a failed or cancelled invoke still settles its response identity", async () => {
  const controller = new AbortController();
  const events: RunEvent<never>[] = [];
  const loop = new AgentLoop<RuntimeMessage, Input, never>({
    maxModelTurns: 1,
    contextAssembler: { async assemble({ history }) { return { history: [...history], modelInput: { history: [...history] } }; } },
    modelClient: { async invoke(_input, _signal, observer) { observer.onTextDelta("partial"); controller.abort(); throw new Error("cancelled writer"); } },
    toolDispatcher: { async execute() { throw new Error("not called"); } },
    eventSink: (event) => events.push(event),
  });
  await assert.rejects(() => loop.run([], controller.signal, () => undefined), /cancelled writer/);
  const starts = events.filter((event) => event.type === "response_start");
  const settled = events.filter((event) => event.type === "response_settled");
  assert.equal(starts.length, 1);
  assert.equal(settled.length, 1, "a mid-invoke abort settles the open response");
  assert.equal(starts[0]!.responseId, settled[0]!.responseId);
});

test("input-overflow recovery retries with a new response identity", async () => {
  const events: RunEvent<never>[] = [];
  let calls = 0;
  const loop = new AgentLoop<RuntimeMessage, Input, never>({
    maxModelTurns: 1,
    contextAssembler: {
      async assemble({ history, recovery }) {
        const next = recovery ? [{ role: "summary", content: "compacted" }] : [...history];
        return { history: next, modelInput: { history: next } };
      },
    },
    modelClient: {
      isInputTooLargeError(error) { return error instanceof Error && error.message === "context too large"; },
      async invoke(_input, _signal, observer) {
        calls += 1;
        if (calls === 1) { observer.onTextDelta("lost prefix"); throw new Error("context too large"); }
        observer.onTextDelta("recovered answer");
        return { assistantMessage: { role: "assistant", content: "done" }, toolCalls: [] };
      },
    },
    toolDispatcher: { async execute() { throw new Error("not called"); } },
    eventSink: (event) => events.push(event),
  });
  await loop.run([{ role: "user", content: "large" }], new AbortController().signal, () => undefined);
  const starts = events.filter((event) => event.type === "response_start");
  const settled = events.filter((event) => event.type === "response_settled");
  const deltas = events.filter((event) => event.type === "model_delta");
  assert.equal(starts.length, 2, "the retried invoke is a new response");
  assert.equal(settled.length, 2, "the failed attempt settles before the retry starts");
  assert.notEqual(starts[0]!.responseId, starts[1]!.responseId);
  assert.deepEqual(deltas.map((delta) => [delta.responseId, delta.delta]), [
    [starts[0]!.responseId, "lost prefix"],
    [starts[1]!.responseId, "recovered answer"],
  ]);
});

test("a recovery attempt settles even when it fails or is cancelled", async () => {
  for (const cancel of [false, true]) {
    const controller = new AbortController();
    const events: RunEvent<never>[] = [];
    let calls = 0;
    const loop = new AgentLoop<RuntimeMessage, Input, never>({
      maxModelTurns: 1,
      contextAssembler: { async assemble({ history }) { return { history: [...history], modelInput: { history: [...history] } }; } },
      modelClient: {
        isInputTooLargeError(error) { return error instanceof Error && error.message === "overflow"; },
        async invoke(_input, _signal, observer) {
          calls += 1;
          observer.onTextDelta(`attempt ${calls}`);
          if (calls === 1) throw new Error("overflow");
          if (cancel) controller.abort();
          throw new Error("recovery failed");
        },
      },
      toolDispatcher: { async execute() { throw new Error("unused"); } },
      eventSink: (event) => events.push(event),
    });
    await assert.rejects(loop.run([], controller.signal, () => undefined), /recovery failed/);
    const lifecycle = events.filter((event) => event.type === "response_start" || event.type === "response_settled");
    assert.deepEqual(lifecycle.map((event) => event.type), [
      "response_start", "response_settled", "response_start", "response_settled",
    ]);
    assert.equal(lifecycle[0]!.responseId, lifecycle[1]!.responseId);
    assert.equal(lifecycle[2]!.responseId, lifecycle[3]!.responseId);
    assert.notEqual(lifecycle[0]!.responseId, lifecycle[2]!.responseId);
    assert.equal(loop.snapshot().phase, cancel ? "cancelled" : "failed");
  }
});


/** The reported failing turn (#1583): two tool calls, then a promise of work. */
const REPORTED_PREAMBLE = "I'll start by inspecting the workspace to see the uploaded file. "
  + "The file is there, so the columns can be summed. "
  + "Let me inspect it programmatically before computing anything.";


test("a tool-using turn that stops on a preamble is continued once inside the same turn", async () => {
  let calls = 0;
  const events: RunEvent<{ tokens: number }>[] = [];
  const recoveries: Array<{ attempt: number; reason: string }> = [];
  const loop = new AgentLoop<RuntimeMessage, Input, { tokens: number }>({
    accumulateUsage: (previous, next) => ({ tokens: (previous?.tokens ?? 0) + next.tokens }),
    maxModelTurns: 2,
    contextAssembler: {
      async assemble({ history, recovery }) {
        if (recovery) recoveries.push({ attempt: recovery.attempt, reason: recovery.reason });
        return { history: [...history], modelInput: { history: [...history] } };
      },
    },
    modelClient: {
      async invoke() {
        calls += 1;
        if (calls === 1) {
          return {
            assistantMessage: { role: "assistant", content: "reading" },
            toolCalls: [{ id: "read", name: "read_file", args: { path: "sales.csv" } }],
            usage: { tokens: 3 },
          };
        }
        if (calls === 2) {
          return {
            assistantMessage: { role: "assistant", content: REPORTED_PREAMBLE },
            toolCalls: [],
            usage: { tokens: 5 },
          };
        }
        return {
          assistantMessage: { role: "assistant", content: "The revenue column totals 1,234,567." },
          toolCalls: [],
          usage: { tokens: 7 },
        };
      },
    },
    toolDispatcher: {
      async execute() {
        return { content: "20 rows", isError: false, message: { role: "tool", content: "20 rows" } };
      },
    },
    eventSink: (event) => events.push(event),
    preambleRecovery: {
      eligible: ({ turn, usedTool }) => usedTool
        && isPreambleWithoutAnswer(String(turn.assistantMessage.content)),
      feedback: () => ({ role: "user", content: "continue with the work, not the plan" }),
    },
  });
  const result = await loop.run([{ role: "user", content: "sum the CSV and write report.md" }], new AbortController().signal, () => undefined);

  assert.equal(calls, 3, "one tool turn, one preamble, one continuation");
  assert.equal(result.turns, 2, "the continuation stays inside the second turn");
  assert.deepEqual(result.usage, { tokens: 15 }, "both invocations count toward the run's usage");
  assert.deepEqual(recoveries, [{ attempt: 1, reason: "preamble" }]);
  assert.equal(events.filter((event) => event.type === "turn_start").length, 2,
    "no extra turn_start is emitted for the continuation");
  assert.equal(events.filter((event) => event.type === "completed")[0]?.preamblePersisted, undefined);
  assert.equal(result.history.at(-1)?.content, "The revenue column totals 1,234,567.");
});

test("a preamble continuation cut at the output limit is recovered instead of failing", async () => {
  let calls = 0;
  const feedbacks: string[] = [];
  const events: RunEvent<never>[] = [];
  const loop = new AgentLoop<RuntimeMessage, Input, never>({
    maxModelTurns: 2,
    contextAssembler: { async assemble({ history }) { return { history: [...history], modelInput: { history: [...history] } }; } },
    modelClient: {
      async invoke() {
        calls += 1;
        if (calls === 1) {
          return { assistantMessage: { role: "assistant", content: "" }, toolCalls: [{ id: "read", name: "read_file", args: {} }] };
        }
        if (calls === 2) {
          return { assistantMessage: { role: "assistant", content: REPORTED_PREAMBLE }, toolCalls: [] };
        }
        if (calls === 3) {
          return { assistantMessage: { role: "assistant", content: "Here is the first half" }, toolCalls: [], truncated: true };
        }
        return { assistantMessage: { role: "assistant", content: "The revenue column totals 1,234,567." }, toolCalls: [] };
      },
    },
    toolDispatcher: { async execute() { return { content: "ok", isError: false, message: { role: "tool", content: "ok" } }; } },
    eventSink: (event) => events.push(event),
    outputRecovery: {
      maxRecoveries: 2,
      feedback: (_turn, attempt) => { feedbacks.push(`output ${attempt}`); return { role: "user", content: `output ${attempt}` }; },
    },
    preambleRecovery: {
      eligible: ({ turn, usedTool }) => usedTool
        && isPreambleWithoutAnswer(String(turn.assistantMessage.content)),
      feedback: () => { feedbacks.push("preamble"); return { role: "user", content: "preamble" }; },
    },
  });
  const result = await loop.run([{ role: "user", content: "sum the CSV" }], new AbortController().signal, () => undefined);

  assert.equal(calls, 4, "the cut-off continuation gets one output-limit recovery");
  assert.deepEqual(feedbacks, ["preamble", "output 1"], "each feedback keeps its own recovery budget");
  assert.deepEqual(
    events.filter((event) => event.type === "context_recovery").map((event) => ({ attempt: event.attempt, reason: event.reason })),
    [{ attempt: 1, reason: "preamble" }, { attempt: 2, reason: "output-limit" }],
    "context_recovery attempts stay monotone within the turn",
  );
  assert.equal(result.history.at(-1)?.content, "The revenue column totals 1,234,567.");
  assert.equal(events.filter((event) => event.type === "completed")[0]?.truncated, undefined,
    "the recovered continuation is a complete answer");
});

test("a second preamble ends the run and is recorded without chaining", async () => {
  let calls = 0;
  const events: RunEvent<never>[] = [];
  const loop = new AgentLoop<RuntimeMessage, Input, never>({
    maxModelTurns: 2,
    contextAssembler: { async assemble({ history }) { return { history: [...history], modelInput: { history: [...history] } }; } },
    modelClient: {
      async invoke() {
        calls += 1;
        if (calls === 1) {
          return {
            assistantMessage: { role: "assistant", content: "" },
            toolCalls: [{ id: "read", name: "read_file", args: {} }],
          };
        }
        return { assistantMessage: { role: "assistant", content: REPORTED_PREAMBLE }, toolCalls: [] };
      },
    },
    toolDispatcher: { async execute() { return { content: "ok", isError: false, message: { role: "tool", content: "ok" } }; } },
    eventSink: (event) => events.push(event),
    preambleRecovery: {
      eligible: ({ turn, usedTool }) => usedTool
        && isPreambleWithoutAnswer(String(turn.assistantMessage.content)),
      feedback: () => ({ role: "user", content: "continue" }),
    },
  });
  const result = await loop.run([{ role: "user", content: "do the task" }], new AbortController().signal, () => undefined);

  assert.equal(calls, 3, "the continuation is attempted exactly once");
  assert.equal(result.history.at(-1)?.content, REPORTED_PREAMBLE, "the second preamble is kept as the outcome");
  assert.equal(events.filter((event) => event.type === "completed")[0]?.preamblePersisted, true,
    "the stalled continuation is recorded on the completed event");
});

test("a preamble continuation is not re-earned after its invocation uses tools", async () => {
  let calls = 0;
  const events: RunEvent<never>[] = [];
  const loop = new AgentLoop<RuntimeMessage, Input, never>({
    maxModelTurns: 3,
    contextAssembler: { async assemble({ history }) { return { history: [...history], modelInput: { history: [...history] } }; } },
    modelClient: {
      async invoke() {
        calls += 1;
        if (calls === 1) {
          return { assistantMessage: { role: "assistant", content: "" }, toolCalls: [{ id: "first", name: "read_file", args: {} }] };
        }
        if (calls === 2) {
          return { assistantMessage: { role: "assistant", content: REPORTED_PREAMBLE }, toolCalls: [] };
        }
        if (calls === 3) {
          return { assistantMessage: { role: "assistant", content: "" }, toolCalls: [{ id: "second", name: "read_file", args: {} }] };
        }
        return { assistantMessage: { role: "assistant", content: REPORTED_PREAMBLE }, toolCalls: [] };
      },
    },
    toolDispatcher: { async execute() { return { content: "ok", isError: false, message: { role: "tool", content: "ok" } }; } },
    eventSink: (event) => events.push(event),
    preambleRecovery: {
      eligible: ({ turn, usedTool }) => usedTool
        && isPreambleWithoutAnswer(String(turn.assistantMessage.content)),
      feedback: () => ({ role: "user", content: "continue" }),
    },
  });
  const result = await loop.run([{ role: "user", content: "do the task" }], new AbortController().signal, () => undefined);

  assert.equal(calls, 4, "the later preamble is terminal; the run has already spent its continuation");
  assert.equal(result.history.at(-1)?.content, REPORTED_PREAMBLE);
});

test("a text-only turn with no tool does not trigger the preamble continuation", async () => {
  let calls = 0;
  const events: RunEvent<never>[] = [];
  const loop = new AgentLoop<RuntimeMessage, Input, never>({
    maxModelTurns: 1,
    contextAssembler: { async assemble({ history }) { return { history: [...history], modelInput: { history: [...history] } }; } },
    modelClient: {
      async invoke() {
        calls += 1;
        return { assistantMessage: { role: "assistant", content: REPORTED_PREAMBLE }, toolCalls: [] };
      },
    },
    toolDispatcher: { async execute() { throw new Error("not called"); } },
    eventSink: (event) => events.push(event),
    preambleRecovery: {
      // Even a permissive predicate cannot fire without a tool: the #953
      // empty-turn recovery path and this one must not overlap.
      eligible: () => true,
      feedback: () => ({ role: "user", content: "continue" }),
    },
  });
  await loop.run([{ role: "user", content: "answer" }], new AbortController().signal, () => undefined);

  assert.equal(calls, 1);
  assert.equal(events.some((event) => event.type === "context_recovery" && event.reason === "preamble"), false);
});

/** A loop that runs `turns` tool-using turns, so every turn after the first
 *  begins at a boundary the reader's message can arrive at. */
function boundaryLoop(options: {
  pendingUserMessages?: () => RuntimeMessage[];
  turns: number;
  events?: RunEvent<never>[];
}) {
  let calls = 0;
  const assembled: RuntimeMessage[][] = [];
  const loop = new AgentLoop<RuntimeMessage, Input, never>({
    maxModelTurns: options.turns + 1,
    ...(options.pendingUserMessages ? { pendingUserMessages: options.pendingUserMessages } : {}),
    contextAssembler: {
      async assemble({ history }) {
        assembled.push(history.map((message) => ({ ...message })));
        return { history: [...history], modelInput: { history: [...history] } };
      },
    },
    modelClient: {
      async invoke() {
        calls += 1;
        return calls <= options.turns
          ? { assistantMessage: { role: "assistant", content: "" }, toolCalls: [{ id: `call-${calls}`, name: "lookup", args: {} }] }
          : { assistantMessage: { role: "assistant", content: "done" }, toolCalls: [] };
      },
    },
    toolDispatcher: {
      async execute(call) {
        return { content: `result-${call.id}`, isError: false, message: { content: `result-${call.id}`, role: "tool", tool_call_id: call.id } };
      },
    },
    ...(options.events ? { eventSink: (event: RunEvent<never>) => options.events!.push(event) } : {}),
  });
  return { assembled, loop, calls: () => calls };
}

test("a message handed over at a boundary reaches the very turn that boundary opens", async () => {
  // The pull happens before the assembler runs, so a message handed over at
  // turn N's boundary is part of turn N's input — not something the model is
  // told about one turn later. Pressing ↑ while the previous turn's tools were
  // running is exactly this case: the results are in, the context is not yet
  // assembled, and the message must be read together with them.
  let delivered = false;
  const events: RunEvent<never>[] = [];
  const { assembled, loop } = boundaryLoop({
    events,
    pendingUserMessages: () => {
      if (delivered) return [];
      delivered = true;
      return [{ content: "actually, try the other file", role: "user" }];
    },
    turns: 1,
  });
  await loop.run([{ role: "user", content: "read the report" }], new AbortController().signal, () => {});

  assert.equal(assembled.length, 2);
  // Turn 0 takes it (that is the turn the press arrived for), and turn 1 — the
  // one that opens after the tool result — must not carry a second copy.
  const copies = assembled.map((history) => history.filter((message) => message.content === "actually, try the other file").length);
  assert.deepEqual(copies, [1, 1], "inserted once, and it stays in the history the next turn rebuilds from");
  assert.deepEqual(events.filter((event) => event.type === "user_message_inserted"), [{ count: 1, turn: 0, type: "user_message_inserted" }]);
});

test("a message arrives after the previous turn's tool results, not before them", async () => {
  // Position, not just presence: the message must read as a reaction to the
  // work it follows. Inserted above the tool result it would look like the
  // reader asked before the tool answered, which is the opposite of what
  // happened. Delivered at the second boundary, which is the one that opens
  // with a tool result already committed.
  let pulls = 0;
  const { assembled, loop } = boundaryLoop({
    pendingUserMessages: () => {
      pulls += 1;
      return pulls === 2 ? [{ content: "use the other one", role: "user" }] : [];
    },
    turns: 2,
  });
  await loop.run([{ role: "user", content: "go" }], new AbortController().signal, () => {});

  const withMessage = assembled.find((history) => history.some((message) => message.content === "use the other one"));
  assert.ok(withMessage, "the second boundary's turn carries it");
  const at = withMessage.findIndex((message) => message.content === "use the other one");
  assert.equal(withMessage[at - 1]?.role, "tool", "immediately after the tool result");
});

test("two presses in one boundary both arrive, in the order they were made", async () => {
  let drained = false;
  const { assembled, loop } = boundaryLoop({
    pendingUserMessages: () => {
      if (drained) return [];
      drained = true;
      return [{ content: "first", role: "user" }, { content: "second", role: "user" }];
    },
    turns: 1,
  });
  await loop.run([{ role: "user", content: "go" }], new AbortController().signal, () => {});

  const contents = assembled[0]?.map((message) => message.content) ?? [];
  assert.deepEqual(contents.filter((content) => content === "first" || content === "second"), ["first", "second"]);
});

test("a boundary that delivers nothing leaves the history alone", async () => {
  const asked = { count: 0 };
  const events: RunEvent<never>[] = [];
  const { assembled, loop } = boundaryLoop({
    events,
    pendingUserMessages: () => {
      asked.count += 1;
      return [];
    },
    turns: 2,
  });
  await loop.run([{ role: "user", content: "go" }], new AbortController().signal, () => {});

  // The pull runs at every boundary — three turns for two tool turns — says
  // nothing, and neither inserts nor announces anything.
  assert.equal(asked.count, 3, "asked once per turn");
  assert.equal(events.some((event) => event.type === "user_message_inserted"), false);
  assert.equal(assembled.every((history) => history.every((message) => message.role !== "user" || message.content === "go")), true);
});

test("a turn with no tool call ends the run, so there is no later boundary to deliver into", async () => {
  // A pure-text answer has no gap: the assistant message closes the turn and
  // the loop returns. A press that lands during it is pulled at the opening
  // boundary only — never re-injected, never forced in mid-answer, which is
  // the behaviour the whole design rests on.
  let asked = 0;
  const { assembled, loop } = boundaryLoop({
    pendingUserMessages: () => {
      asked += 1;
      return [{ content: "wait, not that", role: "user" }];
    },
    turns: 0,
  });
  await loop.run([{ role: "user", content: "explain it" }], new AbortController().signal, () => {});

  assert.equal(asked, 1, "one boundary, one pull");
  assert.equal(assembled.length, 1, "and exactly one turn");
});
