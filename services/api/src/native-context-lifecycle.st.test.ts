// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import { requireValue } from "../../../test/helpers/st-assertions.js";
import assert from "node:assert/strict";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { SessionDetail, SessionRun, SessionRunEvent } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { nativeArtifactFixture } from "./native-artifact.fixture.js";

const { before, after, test } = createTest(import.meta.url, {
  tags: ["category:st", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:mock"],
});

// These cases exercise the legacy context assembler and its diagnostic files.
let previousExecutor: string | undefined;
before(() => {
  previousExecutor = process.env.SCIENCE_AGENT_EXECUTOR;
  process.env.SCIENCE_AGENT_EXECUTOR = "native";
});
after(() => {
  if (previousExecutor === undefined) delete process.env.SCIENCE_AGENT_EXECUTOR;
  else process.env.SCIENCE_AGENT_EXECUTOR = previousExecutor;
});

const prefix = "SCIENCE_AGENT_CONTEXT_";
type Fixture = Awaited<ReturnType<typeof nativeArtifactFixture>>;
type Message = { role: string; content: unknown; tool_call_id?: string };
type Trace = {
  contextId: string;
  schemaVersion: number;
  turn: number;
  selectedPath: "dynamic" | "legacy";
  contextConfig: { mode: string; scope: string };
  error?: string;
  llmInput?: { history: Message[] };
  renderedContext?: { history: Message[]; diagnostics: { code: string }[]; statistics: { removedMessages: number } };
};

function set(name: string, value: string) {
  process.env[prefix + name] = value;
}

function messages(body: Record<string, unknown>): Message[] {
  return body.messages as Message[];
}

function hasMessage(rows: readonly Message[], role: string, text: string) {
  return rows.some(row => row.role === role && JSON.stringify(row.content).includes(text));
}

async function setup(t: Parameters<typeof nativeArtifactFixture>[0], variables: Record<string, string> = {}) {
  const previous = Object.entries(process.env).filter(([name]) => name.startsWith(prefix));
  for (const [name] of previous) delete process.env[name];
  set("TRACE", "1");
  for (const [name, value] of Object.entries(variables)) set(name, value);
  t.after(async () => {
    for (const name of Object.keys(process.env)) if (name.startsWith(prefix)) delete process.env[name];
    for (const [name, value] of previous) if (value !== undefined) process.env[name] = value;
  });
  const f = await nativeArtifactFixture(t);
  const traceDirectory = resolve(f.api.root, "context-traces");
  const traces = async () => {
    const results: { name: string; trace: Trace }[] = [];
    for (const context of await readdir(traceDirectory)) {
      for (const name of (await readdir(resolve(traceDirectory, context))).sort()) {
        const trace = JSON.parse(await readFile(resolve(traceDirectory, context, name), "utf8")) as Trace;
        results.push({ name, trace });
      }
    }
    return results;
  };
  return { ...f, traceDirectory, traces };
}

async function completed(f: Fixture, prompt: string): Promise<SessionRun> {
  const settled = await f.settle(await f.start(prompt));
  assert.equal(settled.status, "completed", settled.error ?? "");
  return settled;
}

async function failed(f: Fixture, prompt: string, reason: RegExp) {
  const settled = await f.settle(await f.start(prompt));
  assert.equal(settled.status, "failed");
  assert.match(settled.error ?? "", reason);
  assert.deepEqual(f.modelRequests, []);
}

function traceWith(traces: { trace: Trace }[], prompt: string): Trace {
  const selected = traces.find(row => hasMessage(row.trace.llmInput?.history ?? [], "user", prompt));
  assert.ok(selected, prompt);
  return selected.trace;
}

test("round-window selection drops the old exchange from the actual model while the persisted conversation keeps it", async t => {
  const f = await setup(t, { WINDOW_ROUNDS: "1" });
  const old = "Earlier bench measurements alpha";
  const current = "Current sample summary beta";
  await completed(f, old);
  await completed(f, current);
  const wire = messages(f.modelRequests.at(-1)!);
  assert.equal(hasMessage(wire, "user", old), false);
  assert.equal(hasMessage(wire, "user", current), true);
  const trace = traceWith(await f.traces(), current);
  assert.ok(trace.renderedContext?.diagnostics.some(item => item.code === "CONTEXT_HISTORY_WINDOWED"));
  const detail = await (await f.api.request(`/api/sessions/${f.sessionId}`)).json() as SessionDetail;
  assert.deepEqual(detail.messages.filter(row => row.role === "user").map(row => row.content), [old, current]);
});

test("a one-message window never splits an actual tool call from its response in the active turn", async t => {
  const f = await setup(t, { WINDOW_MESSAGES: "1" });
  const path = await f.upload("owned-window.txt", "Owned wire file corpus");
  await completed(f, "The earlier completed turn");
  f.planned.push({ name: "read_file", arguments: { path }, id: "context-choice-tool" });
  const prompt = "Read the prepared file without dropping its result";
  await completed(f, prompt);
  const wire = messages(f.modelRequests.at(-1)!);
  assert.equal(hasMessage(wire, "user", prompt), true);
  assert.equal(hasMessage(wire, "user", "The earlier completed turn"), false);
  assert.ok(wire.some(row => row.role === "assistant" && JSON.stringify(row).includes("context-choice-tool")));
  assert.equal(wire.find(row => row.role === "tool" && row.tool_call_id === "context-choice-tool")?.content, "Owned wire file corpus");
});

test("the explicitly configured round limit takes precedence over the number-of-messages limit on the model wire", async t => {
  const f = await setup(t, { WINDOW_ROUNDS: "2", WINDOW_MESSAGES: "1" });
  const prompts = ["Omit old quartz report", "Keep previous copper report", "Keep current cobalt report"];
  for (const prompt of prompts) await completed(f, prompt);
  const wire = messages(f.modelRequests.at(-1)!);
  assert.equal(hasMessage(wire, "user", prompts[0]!), false);
  assert.equal(hasMessage(wire, "user", prompts[1]!), true);
  assert.equal(hasMessage(wire, "user", prompts[2]!), true);
});

test("the explicit legacy assembler propagates its actual history and does not run the dynamic round window", async t => {
  const f = await setup(t, { MODE: " LEGACY ", WINDOW_ROUNDS: "1" });
  const old = "Retained legacy temperature notes";
  const current = "Compare legacy temperature notes";
  await completed(f, old);
  await completed(f, current);
  const wire = messages(f.modelRequests.at(-1)!);
  assert.equal(hasMessage(wire, "user", old), true);
  const trace = traceWith(await f.traces(), current);
  assert.equal(trace.selectedPath, "legacy");
  assert.deepEqual({ mode: trace.contextConfig.mode, scope: trace.contextConfig.scope }, { mode: "legacy", scope: "main" });
  assert.equal(trace.renderedContext, undefined);
});

test("shadow mode reports a smaller projected window while the actual model still gets legacy history", async t => {
  const f = await setup(t, { MODE: "shadow", WINDOW_ROUNDS: "1" });
  const old = "Shadow comparison instrument log";
  const current = "Read the latest shadow comparison";
  await completed(f, old);
  await completed(f, current);
  const trace = traceWith(await f.traces(), current);
  assert.equal(trace.contextConfig.mode, "shadow");
  assert.equal(trace.selectedPath, "legacy");
  assert.equal(hasMessage(messages(f.modelRequests.at(-1)!), "user", old), true);
  assert.ok(trace.renderedContext && trace.renderedContext.statistics.removedMessages > 0);
  assert.equal(hasMessage(trace.renderedContext.history, "user", old), false);
  assert.equal(hasMessage(trace.renderedContext.history, "user", current), true);
});

test("a protected context budget refusal reaches the durable task then a corrected budget can use the same session", async t => {
  const f = await setup(t, { PROMPT_BUDGET_CHARS: "40", MODE: "dynamic" });
  const prompt = "Try the protected-context admission";
  await failed(f, prompt, /protected context sections require/i);
  const failureTrace = traceWith(await f.traces(), prompt);
  assert.equal(failureTrace.selectedPath, "dynamic");
  assert.match(failureTrace.error ?? "", /PROMPT_BUDGET_CHARS=40/);
  set("PROMPT_BUDGET_CHARS", "300000");
  await completed(f, "Continue after protected context budget correction");
  assert.equal(f.modelRequests.length, 1);
});

test("a shadow context validation error is durable diagnostic output while the actual request still completes", async t => {
  const f = await setup(t, { PROMPT_BUDGET_CHARS: "40", MODE: "shadow" });
  const prompt = "Use legacy context during a rejected shadow projection";
  await completed(f, prompt);
  assert.equal(f.modelRequests.length, 1);
  const trace = traceWith(await f.traces(), prompt);
  assert.equal(trace.selectedPath, "legacy");
  assert.equal(trace.contextConfig.mode, "shadow");
  assert.match(trace.error ?? "", /protected context sections require/i);
  assert.equal(hasMessage(messages(f.modelRequests[0]!), "user", prompt), true);
});

test("an occupied trace destination leaves the actual model request and completed result available", async t => {
  const f = await setup(t);
  await writeFile(f.traceDirectory, "Owned inaccessible trace directory");
  const prompt = "Complete a task while trace storage fails";
  await completed(f, prompt);
  assert.equal(f.modelRequests.length, 1);
  assert.equal(hasMessage(messages(f.modelRequests[0]!), "user", prompt), true);
  assert.equal(await readFile(f.traceDirectory, "utf8"), "Owned inaccessible trace directory");
});

test("an unsupported context mode refuses to invoke a provider and reports the correct setting", async t => {
  const f = await setup(t, { MODE: "experimental-owned" });
  await failed(f, "Reject an unsupported context assembler", /SCIENCE_AGENT_CONTEXT_MODE must be dynamic, legacy, or shadow/);
  await assert.rejects(readdir(f.traceDirectory), { code: "ENOENT" });
});

test("an output reserve that consumes the entire configured context budget fails before dispatch", async t => {
  const f = await setup(t, { MODEL_MAX_TOKENS: "12800", OUTPUT_RESERVE_TOKENS: "12800" });
  await failed(f, "Reject an unusable context window", /OUTPUT_RESERVE_TOKENS must be smaller/);
  set("MODEL_MAX_TOKENS", "131072");
  const corrected = "Calibrate after the output reserve correction";
  await completed(f, corrected);
  assert.equal(f.modelRequests.length, 1);
  assert.equal(hasMessage(messages(f.modelRequests[0]!), "user", corrected), true);
});

test("different runs in the same session publish independent atomic context files with model-visible messages", async t => {
  const f = await setup(t);
  const one = "First context snapshot owns this calibration note";
  const two = "Second context snapshot includes the latest action";
  await completed(f, one);
  await completed(f, two);
  const traces = await f.traces();
  assert.equal(traces.length, 2);
  assert.deepEqual(traces.map(row => row.name), ["turn-0000.json", "turn-0000.json"]);
  assert.equal(new Set(traces.map(row => row.trace.contextId)).size, 2);
  assert.ok(traces.every(row => row.trace.contextId.startsWith(f.sessionId + ":") && row.trace.schemaVersion === 5));
  const fresh = traceWith(traces, two);
  assert.equal(hasMessage(requireValue(fresh.llmInput, "fresh.llmInput").history, "user", one), true);
});

test("disabling trace export records neither model context files nor transient filenames on the data root", async t => {
  const f = await setup(t, { TRACE: " off " });
  const prompt = "Run with local context tracing disabled";
  await completed(f, prompt);
  assert.equal(hasMessage(messages(f.modelRequests.at(-1)!), "user", prompt), true);
  await assert.rejects(readdir(f.traceDirectory), { code: "ENOENT" });
});

async function stream(f: Fixture, run: SessionRun) {
  const response = await f.api.request(`/api/sessions/${f.sessionId}/runs/${run.id}/events?after=0`);
  assert.equal(response.status, 200);
  return (await response.json() as SessionRunEvent[]).map(entry => entry.event);
}

async function planRead(f: Fixture) {
  const path = await f.upload("owned-read-before-recovery.txt", "Recorded amount 26");
  f.planned.push({ name: "read_file", arguments: { path }, id: "retained-read-result" });
}

const overflow = { status: 400, text: "context_length_exceeded for the requested input" };
const cutoff = { text: "An unfinished arithmetic fragment", finishReason: "length" };
const announcement = { text: "Let me inspect the measurement file." };

test("a real provider context overflow triggers one rebuilt invocation and saves a distinct recovery trace", async t => {
  const f = await setup(t);
  const prompt = "Compare the recorded calibration standard.";
  f.wireReplies.set(0, overflow);
  f.wireReplies.set(1, { text: "Numerical comparison completed." });
  const run = await completed(f, prompt);
  assert.equal(f.modelRequests.length, 2);
  assert.equal(hasMessage(messages(f.modelRequests[1]!), "user", prompt), true);
  assert.deepEqual((await f.traces()).map(row => row.name).sort(), ["turn-0000-recovery-1.json", "turn-0000.json"]);
  assert.equal((await stream(f, run)).filter(event => event.type === "run.completed").length, 1);
});

test("a provider that rejects both the original input and the rebuilt input fails after exactly one recovery", async t => {
  const f = await setup(t);
  f.wireReplies.set(0, overflow);
  f.wireReplies.set(1, { ...overflow, status: 413 });
  const run = await f.settle(await f.start("Measure the failed context request limit."));
  assert.equal(run.status, "failed");
  assert.equal(f.modelRequests.length, 2);
  assert.equal((await f.traces()).filter(row => row.name.includes("recovery")).length, 1);
  assert.equal((await stream(f, run)).filter(event => event.type === "run.failed").length, 1);
});

test("a short announcement after a real tool call continues once and publishes the handoff event", async t => {
  const f = await setup(t);
  await planRead(f);
  f.wireReplies.set(1, announcement);
  f.wireReplies.set(2, { text: "The file contained 26 as its recorded amount." });
  const run = await completed(f, "Return the number from the selected measurement file.");
  assert.equal(f.modelRequests.length, 3);
  assert.equal(hasMessage(messages(f.modelRequests[2]!), "user", "[Automatic continuation 1/1]"), true);
  const events = (await stream(f, run)).filter(event => event.type === "turn.continued");
  assert.equal(events.length, 1);
  assert.equal(events[0]?.stalled, undefined);
  assert.equal(events[0]?.evidence?.turn, 1);
  assert.match(events[0]?.evidence?.contextRef?.digest ?? "", /^sha256:[a-f0-9]{64}$/);
  assert.equal((await f.traces()).filter(row => row.name.includes("preamble")).length, 1);
});

test("a second announcement after the single automatic continuation records stalled recovery without a fourth invocation", async t => {
  const f = await setup(t);
  await planRead(f);
  f.wireReplies.set(1, announcement);
  f.wireReplies.set(2, { text: "Next, I will verify the measurements." });
  const run = await completed(f, "Read the measurement and return it.");
  assert.equal(f.modelRequests.length, 3);
  const published = (await stream(f, run)).filter(event => event.type === "turn.continued");
  assert.deepEqual(published.map(event => event.stalled), [undefined, true]);
  assert.ok(published[0]?.evidence?.responseId);
  assert.ok(published[1]?.evidence?.responseId);
  assert.notEqual(published[0]?.evidence?.responseId, published[1]?.evidence?.responseId);
  assert.equal((await f.traces()).filter(row => row.name.includes("preamble")).length, 1);
});

test("an output limit on a preamble continuation writes a second recovery trace without replacing the first", async t => {
  const f = await setup(t);
  await planRead(f);
  f.wireReplies.set(1, announcement);
  f.wireReplies.set(2, cutoff);
  f.wireReplies.set(3, { text: "The final calibrated value is 26." });
  await completed(f, "Return the recorded value even if the first answer is incomplete.");
  assert.equal(f.modelRequests.length, 4);
  assert.equal(hasMessage(messages(f.modelRequests[2]!), "user", "[Automatic continuation 1/1]"), true);
  assert.equal(hasMessage(messages(f.modelRequests[3]!), "user", "[Output limit recovery 1/2]"), true);
  assert.deepEqual((await f.traces()).filter(row => row.name.includes("-1.json") || row.name.includes("-2.json"))
    .map(row => row.name).sort(), ["turn-0001-preamble-1.json", "turn-0001-recovery-2.json"]);
});
