// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AgentEvent, AgentHistoryMessage } from "@sciencediscovery/orchestration";
import type { ModelTurn } from "@sciencediscovery/model";

import { createNativeAgent, setModelTurnStreamerForTest, type ModelTurnStreamer, type NativeAgentOptions } from "./index.js";

/**
 * #1583: the native loop used to accept any tool-free turn as the answer, so a
 * turn that only said "Let me inspect it programmatically…" was reported as a
 * completed run with no result. These cases drive the real loop through its
 * model-turn seam: they fail on the old behaviour (the run stops on the
 * preamble) and pass only when the bounded continuation is wired in.
 */

/** The reported failing turn, after its list_files/read_file calls. */
const REPORTED_PREAMBLE = "I'll start by inspecting the workspace to see the uploaded file. "
  + "The file is there, so the columns can be summed. "
  + "Let me inspect it programmatically before computing anything.";

function workspace(overrides: Partial<NativeAgentOptions> = {}): NativeAgentOptions {
  const root = mkdtempSync(join(tmpdir(), "native-preamble-"));
  return {
    config: { baseUrl: "http://model.test", dataDir: root, model: "stub" },
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not called"); },
    executeShell: async () => { throw new Error("not called"); },
    sessionId: "session-preamble",
    workspaceRoot: root,
    ...overrides,
  } as NativeAgentOptions;
}

function textTurn(text: string): ModelTurn {
  return { assistantMessage: { role: "assistant", content: text }, toolCalls: [] };
}

function toolTurn(name: string, args: Record<string, unknown>, id = `call-${name}`): ModelTurn {
  return {
    assistantMessage: {
      role: "assistant",
      content: "",
      tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
    },
    toolCalls: [{ args, id, name }],
  };
}

interface StreamerCall {
  history: AgentHistoryMessage[];
}

function scriptStreamer(turns: Array<(call: StreamerCall) => ModelTurn | Promise<ModelTurn>>): {
  calls: StreamerCall[];
  streamer: ModelTurnStreamer;
} {
  const calls: StreamerCall[] = [];
  let index = 0;
  const streamer: ModelTurnStreamer = async (_endpoint, _systemPrompt, history, _tools, _policy, _signal, callbacks) => {
    const call: StreamerCall = { history: structuredClone(history) };
    calls.push(call);
    const script = turns[index];
    if (!script) throw new Error("script exhausted");
    index += 1;
    callbacks?.onProgress?.();
    return script(call);
  };
  return { calls, streamer };
}

function continuedEvents(events: AgentEvent[]): Array<{ stalled?: boolean }> {
  return events.flatMap((event) => event.type === "turn_continued" ? [{ ...(event.stalled ? { stalled: true } : {}) }] : []);
}

test("native loop continues a tool-using turn that stopped on a preamble", async () => {
  const { calls, streamer } = scriptStreamer([
    () => toolTurn("list_files", { path: "." }, "inspect"),
    () => textTurn(REPORTED_PREAMBLE),
    () => textTurn("sales.csv has 20 rows. The revenue column totals 1,234,567; report.md contains the summary."),
  ]);
  const restore = setModelTurnStreamerForTest(streamer);
  try {
    const events: AgentEvent[] = [];
    const agent = createNativeAgent(workspace());
    agent.subscribe((event) => events.push(event));
    const result = await agent.execute("read sales.csv, sum each column, and write report.md");

    assert.equal(calls.length, 3, "the preamble is followed by exactly one extra invocation");
    assert.equal(result.finalMessages.at(-1)?.content,
      "sales.csv has 20 rows. The revenue column totals 1,234,567; report.md contains the summary.");
    assert.deepEqual(continuedEvents(events), [{}], "the transcript gets one continuation line");
    assert.match(JSON.stringify(calls[2]!.history), /\[Automatic continuation 1\/1\]/,
      "the synthetic continuation is marked like the output-limit recovery");
    assert.match(JSON.stringify(calls[2]!.history), /only announced the next step/,
      "the continuation is asked for the result, not another plan");
    assert.equal(events.filter((event) => event.type === "turn_start").length, 2,
      "the continuation does not open a new turn");
  } finally { restore(); }
});

test("a continuation cut at the output limit is recovered instead of failing the run", async () => {
  const { calls, streamer } = scriptStreamer([
    () => toolTurn("list_files", { path: "." }, "inspect"),
    () => textTurn(REPORTED_PREAMBLE),
    () => ({ ...textTurn("Here is the first half of the answer"), truncated: true }),
    () => textTurn("sales.csv has 20 rows; report.md contains the summary."),
  ]);
  const restore = setModelTurnStreamerForTest(streamer);
  try {
    const events: AgentEvent[] = [];
    const agent = createNativeAgent(workspace());
    agent.subscribe((event) => events.push(event));
    const result = await agent.execute("read sales.csv and write report.md");

    assert.equal(calls.length, 4, "the cut-off continuation gets the bounded output recovery");
    assert.equal(result.finalMessages.at(-1)?.content, "sales.csv has 20 rows; report.md contains the summary.");
    assert.match(JSON.stringify(calls[3]!.history), /Output limit recovery/,
      "the extra invocation asks for the rest of the cut-off continuation");
    assert.deepEqual(continuedEvents(events), [{}], "the preamble boundary is still reported once");
  } finally { restore(); }
});

test("a continuation that is also a preamble ends the run and is recorded, without chaining", async () => {
  const secondPreamble = "The file listing is available. Let me now inspect the columns before computing anything.";
  const { calls, streamer } = scriptStreamer([
    () => toolTurn("list_files", { path: "." }, "inspect"),
    () => textTurn(REPORTED_PREAMBLE),
    () => textTurn(secondPreamble),
  ]);
  const restore = setModelTurnStreamerForTest(streamer);
  try {
    const events: AgentEvent[] = [];
    const agent = createNativeAgent(workspace());
    agent.subscribe((event) => events.push(event));
    const result = await agent.execute("read sales.csv, sum each column, and write report.md");

    assert.equal(calls.length, 3, "a second preamble does not earn a third invocation");
    assert.equal(result.finalMessages.at(-1)?.content, secondPreamble);
    assert.deepEqual(continuedEvents(events), [{}, { stalled: true }],
      "one visible continuation plus one recorded stalled outcome");
  } finally { restore(); }
});

test("a text-only turn with no tool is still a normal completed answer", async () => {
  const { calls, streamer } = scriptStreamer([() => textTurn(REPORTED_PREAMBLE)]);
  const restore = setModelTurnStreamerForTest(streamer);
  try {
    const events: AgentEvent[] = [];
    const agent = createNativeAgent(workspace());
    agent.subscribe((event) => events.push(event));
    const result = await agent.execute("answer without tools");

    assert.equal(calls.length, 1, "the no-tool turn is not continued");
    assert.equal(result.finalMessages.at(-1)?.content, REPORTED_PREAMBLE);
    assert.deepEqual(continuedEvents(events), []);
  } finally { restore(); }
});

test("an artifact-producing turn is not continued even when its text is a preamble", async () => {
  const { calls, streamer } = scriptStreamer([
    () => toolTurn("declare_artifact", { path: "report.md" }, "publish"),
    () => textTurn(REPORTED_PREAMBLE),
  ]);
  const restore = setModelTurnStreamerForTest(streamer);
  try {
    const events: AgentEvent[] = [];
    const agent = createNativeAgent(workspace({
      declareArtifact: async () => ({
        artifact: { id: "artifact-1", kind: "markdown", name: "report.md", origin: "generated" },
        version: { id: "version-1", version: 1 },
      }),
    } as never));
    agent.subscribe((event) => events.push(event));
    const result = await agent.execute("write report.md");

    assert.equal(calls.length, 2, "an artifact already delivered a result");
    assert.equal(result.finalMessages.at(-1)?.content, REPORTED_PREAMBLE);
    assert.deepEqual(continuedEvents(events), []);
  } finally { restore(); }
});

test("a run that errored does not get a preamble continuation", async () => {
  const { calls, streamer } = scriptStreamer([
    () => toolTurn("list_files", { path: "." }, "inspect"),
    () => { throw new Error("provider exploded"); },
  ]);
  const restore = setModelTurnStreamerForTest(streamer);
  try {
    const events: AgentEvent[] = [];
    const agent = createNativeAgent(workspace());
    agent.subscribe((event) => events.push(event));
    await assert.rejects(agent.execute("read sales.csv"), /provider exploded/);
    assert.equal(calls.length, 2);
    assert.deepEqual(continuedEvents(events), [], "an error is not a preamble stop to continue");
  } finally { restore(); }
});
