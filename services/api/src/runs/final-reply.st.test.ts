// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type { ServerResponse } from "node:http";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
import type { RunStreamEvent, SessionRun, SessionRunEvent } from "@sciencediscovery/schema";
import { nativeArtifactFixture, waitFor } from "../native-artifact.fixture.js";

/**
 * #3171: the final answer and the stop reason reach a CLI consumer as
 * structured fields, not as prose to parse.
 *
 * The issue's scenario is a model that suggests A, calls a tool, and then
 * chooses B. The run's `content` keeps every turn's text; a scorer needs B
 * alone. These cases drive the real executor against a loopback model that
 * scripts that shape, then read the terminal event the CLI reads.
 */

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:none"],
});

type Script = (request: { index: number; body: Record<string, unknown> }) => { text?: string; reasoning?: string; tool?: { id: string; name: string; arguments: object }; finish: "stop" | "length" | "tool_calls" } | undefined;

/** A model whose every streaming turn is decided by `script`; non-streaming calls (title) get a fixed answer. */
function scriptedModel(script: Script) {
  const requests: Array<Record<string, unknown>> = [];
  const handler = async (body: Record<string, unknown>, response: ServerResponse) => {
    if (body.stream === false) return false;
    const turn = script({ index: requests.length, body });
    if (!turn) return false;
    requests.push(body);
    const delta = turn.tool
      ? { role: "assistant", ...(turn.text ? { content: turn.text } : {}), tool_calls: [{ index: 0, id: turn.tool.id, type: "function", function: { name: turn.tool.name, arguments: JSON.stringify(turn.tool.arguments) } }] }
      : { role: "assistant", ...(turn.reasoning ? { reasoning_content: turn.reasoning } : {}), content: turn.text ?? "" };
    response.setHeader("content-type", "text/event-stream");
    response.end(`data: ${JSON.stringify({ id: "owned-final", object: "chat.completion.chunk", model: "owned-native", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`
      + `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: turn.finish }] })}\n\ndata: [DONE]\n\n`);
    return true;
  };
  return { handler, requests };
}

async function setup(t: Parameters<typeof nativeArtifactFixture>[0], script: Script) {
  const model = scriptedModel(script);
  const f = await nativeArtifactFixture(t, {}, model.handler);
  const terminal = async (run: SessionRun) => {
    await f.settle(run, 30_000);
    const events = await (await f.api.request(`/api/sessions/${f.sessionId}/runs/${run.id}/events`)).json() as SessionRunEvent[];
    // The runner stamps a `run.status` after the terminal event; the CLI reads
    // the terminal one, so that is what this finds.
    const terminalTypes: RunStreamEvent["type"][] = ["run.completed", "run.failed", "run.cancelled"];
    const last = events.findLast(row => terminalTypes.includes(row.event.type))!.event as RunStreamEvent;
    return { events, last };
  };
  return { ...f, model, terminal };
}

test("#3171 the final reply is the last turn's text and excludes the earlier suggestion and the tool call", async t => {
  // Set after the upload below; the scripted tool call reads it when the model's turn arrives.
  const input = { path: "" };
  const f = await setup(t, ({ index }) => {
    if (index === 0) return { text: "I suggest A, but let me check the file first.", tool: { id: "read-1", name: "read_file", arguments: { path: input.path } }, finish: "tool_calls" };
    if (index === 1) return { text: "After reading the file, I choose B.", finish: "stop" };
    return undefined;
  });
  input.path = await f.upload("choice.txt", "The evidence favours B.");
  const run = await f.start("Which option is right, A or B?");
  const { last } = await f.terminal(run);
  assert.equal(last.type, "run.completed");
  if (last.type !== "run.completed") return;
  assert.equal(last.stopReason, "completed");
  assert.deepEqual(last.finalReply, { text: "After reading the file, I choose B.", turn: 2 });
  // The displayed content still carries both turns; that is what the issue is about.
  assert.equal(last.message.content, "I suggest A, but let me check the file first.After reading the file, I choose B.");
});

test("#3171 a model cut off before it produced any text is a truncated failure with no reply, not an answer to score", async t => {
  // The Native executor tries to continue a truncated turn; when the model
  // still has no text it ends the run as an unrecovered output limit. That is
  // reported as `token_truncated` (not a plain `failure`) so a scorer can tell
  // a budget problem from a model fault, and it sees neither a reply nor
  // `completed`.
  const f = await setup(t, () => ({ text: "", finish: "length" }));
  const run = await f.start("Answer without explaining.");
  const { last } = await f.terminal(run);
  assert.equal(last.type, "run.failed", JSON.stringify(last));
  if (last.type !== "run.failed") return;
  assert.equal(last.stopReason, "token_truncated");
  assert.equal(last.finalReply, null);
  assert.match(last.error, /output limit/u);
});

test("#3171 a model that returned nothing at all is a failure with no reply, never an answer to score", async t => {
  // An empty, untruncated turn is replayed a bounded number of times and then
  // reported: the run fails, and the scorer must not read it as a reply.
  const f = await setup(t, () => ({ text: "", finish: "stop" }));
  const run = await f.start("Say nothing.");
  const { last } = await f.terminal(run);
  assert.equal(last.type, "run.failed", JSON.stringify(last));
  if (last.type !== "run.failed") return;
  assert.equal(last.stopReason, "failure");
  assert.equal(last.finalReply, null);
});

test("#3171 a truncated reply the executor manages to continue ends as one complete answer, not a truncated one", async t => {
  // The first turn is cut at the limit; the executor asks the model to
  // continue inside the same turn and the continuation finishes normally. The
  // two pieces are one reply, so they are joined and the scorer sees
  // `completed`, not `token_truncated`.
  const f = await setup(t, ({ index }) => index === 0
    ? { text: "The answer is half of a sen", finish: "length" }
    : { text: "The whole answer is 42.", finish: "stop" });
  const run = await f.start("Give me the whole answer.");
  const { last } = await f.terminal(run);
  assert.equal(last.type, "run.completed", JSON.stringify(last));
  if (last.type !== "run.completed") return;
  assert.equal(last.stopReason, "completed");
  assert.equal(last.finalReply?.text, "The answer is half of a senThe whole answer is 42.");
});

test("#3171 a cancelled run carries the reply produced before the cancel", async t => {
  const input = { path: "" };
  const f = await setup(t, ({ index }) => index === 0
    ? { text: "Here is my reasoning so far.", tool: { id: "hold-1", name: "read_file", arguments: { path: input.path } }, finish: "tool_calls" }
    : { text: "Never delivered.", finish: "stop" });
  input.path = await f.upload("hold.txt", "held");
  const run = await f.start("Start a long task.");
  // Wait for the first turn's text to stream, then cancel while the tool runs.
  await waitFor(async () => (await (await f.api.request(`/api/sessions/${f.sessionId}/runs/${run.id}/events`)).json() as SessionRunEvent[]),
    events => events.some(row => row.event.type === "tool.started"), 15_000);
  const cancel = await f.api.json(`/api/sessions/${f.sessionId}/runs/${run.id}/cancel`, {}, "POST");
  assert.ok([200, 202].includes(cancel.status), await cancel.text());
  const { last } = await f.terminal(run);
  assert.equal(last.type, "run.cancelled");
  if (last.type !== "run.cancelled") return;
  assert.equal(last.stopReason, "cancelled");
  // The reply produced before the cancel travels with the event, so a consumer keeps the partial answer.
  assert.deepEqual(last.finalReply, { text: "Here is my reasoning so far.", turn: 1 });
});
