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

import type { RunStreamEvent, Subagent, SubagentStep } from "../src/api/types.js";
import { closeRunStream, isLiveProgressEvent, reduceRunStream } from "../src/run-stream/reducer.js";
import {
  emptyRunStream,
  hasVisibleAnswer,
  isLiveProgressAge,
  LIVE_PROGRESS_AGE_MS,
  thinkingSteps,
  type RunStreamState,
} from "../src/run-stream/model.js";
import { mergeSubagentSteps, mergedSubagentSteps } from "../src/run-stream/subagent.js";

/** Fold a script of events, which is what both a live stream and a replay are. */
function fold(events: RunStreamEvent[], start: RunStreamState = emptyRunStream()): RunStreamState {
  return events.reduce((state, event) => reduceRunStream(state, event), start);
}

function responseStarted(responseId: string, turn = 1): RunStreamEvent {
  return { responseId, turn, type: "assistant.response.started" };
}

function delta(text: string, responseId?: string): RunStreamEvent {
  return responseId === undefined
    ? ({ delta: text, type: "assistant.delta" } as RunStreamEvent)
    : ({ delta: text, responseId, type: "assistant.delta" } as RunStreamEvent);
}

function subagent(id: string, overrides: Partial<Subagent> = {}): Subagent {
  return {
    createdAt: "2026-01-01T00:00:00.000Z",
    id,
    input: { description: `task ${id}`, prompt: "carry out the task" },
    maxTurns: 12,
    parentTurnId: "turn-1",
    sessionId: "s1",
    status: "running",
    steps: [],
    timeoutSeconds: 600,
    turnCount: 0,
    ...overrides,
  };
}

function step(id: string, overrides: Partial<SubagentStep> = {}): SubagentStep {
  return { content: "", createdAt: "2026-01-01T00:00:00.000Z", id, kind: "tool", ...overrides };
}

test("deltas accumulate into a response's body", () => {
  const state = fold([responseStarted("r1"), delta("Hello", "r1"), delta(", world", "r1")]);
  assert.equal(state.turns.length, 1);
  assert.equal(state.turns[0]!.responses[0]!.content, "Hello, world");
  assert.equal(state.turns[0]!.responses[0]!.settled, false);
});

test("thinking goes to the turn, never to a response body", () => {
  const state = fold([
    responseStarted("r1"),
    { delta: "first thought", turn: 1, type: "assistant.thinking.delta" } as RunStreamEvent,
    delta("answer", "r1"),
  ]);
  assert.equal(state.turns[0]!.thinking, "first thought");
  assert.equal(state.turns[0]!.responses[0]!.content, "answer");
  // The two streams must not bleed into each other: thinking shown as the
  // answer is the worst possible rendering bug here.
  assert.equal(hasVisibleAnswer(state), true);
});

test("a snapshot replaces the body", () => {
  const state = fold([
    responseStarted("r1"),
    delta("partial", "r1"),
    { content: "a complete replacement", responseId: "r1", type: "assistant.snapshot" } as RunStreamEvent,
  ]);
  assert.equal(state.turns[0]!.responses[0]!.content, "a complete replacement");
});

test("a truncated snapshot never shortens what is already rendered", () => {
  // The server uses a truncated snapshot to describe part of a long answer.
  // Letting it win would make text the user already read disappear.
  const state = fold([
    responseStarted("r1"),
    delta("the whole first paragraph", "r1"),
    {
      content: "the first",
      responseId: "r1",
      truncated: true,
      type: "assistant.snapshot",
    } as RunStreamEvent,
  ]);
  assert.equal(state.turns[0]!.responses[0]!.content, "the whole first paragraph");
  // Recorded, so the UI can say the text shown is not all of it.
  assert.equal(state.turns[0]!.responses[0]!.truncated, true);
});

test("a longer truncated snapshot still wins", () => {
  const state = fold([
    responseStarted("r1"),
    delta("short", "r1"),
    { content: "short plus more", responseId: "r1", truncated: true, type: "assistant.snapshot" } as RunStreamEvent,
  ]);
  assert.equal(state.turns[0]!.responses[0]!.content, "short plus more");
});

test("a truncated thinking snapshot does not shorten the thinking either", () => {
  const state = fold([
    { content: "a long stretch of reasoning", truncated: true, turn: 1, type: "assistant.thinking.snapshot" } as RunStreamEvent,
    { content: "a long", truncated: true, turn: 1, type: "assistant.thinking.snapshot" } as RunStreamEvent,
  ]);
  assert.equal(state.turns[0]!.thinking, "a long stretch of reasoning");
  assert.equal(state.turns[0]!.thinkingTruncated, true);
});

test("a second response in one turn is a separate block", () => {
  const state = fold([
    responseStarted("r1"),
    delta("before the tool call", "r1"),
    { responseId: "r1", type: "assistant.response.settled" } as RunStreamEvent,
    responseStarted("r2"),
    delta("after the tool call", "r2"),
  ]);
  const responses = state.turns[0]!.responses;
  assert.equal(responses.length, 2);
  assert.equal(responses[0]!.content, "before the tool call");
  assert.equal(responses[0]!.settled, true);
  assert.equal(responses[1]!.content, "after the tool call");
  assert.equal(responses[1]!.settled, false);
});

test("text arriving before its response.started opens a block instead of vanishing", () => {
  const state = fold([delta("orphan text")]);
  assert.equal(state.turns[0]!.responses[0]!.content, "orphan text");
});

test("a later turn's text is not folded into turn 1 when its response.started arrives late", () => {
  const state = fold([
    responseStarted("r1"),
    delta("first turn", "r1"),
    { responseId: "r1", type: "assistant.response.settled" } as RunStreamEvent,
    delta("HELLO", "r2"),
    responseStarted("r2", 2),
    delta(" WORLD", "r2"),
  ]);
  const second = state.turns.find((turn) => turn.turn === 2);
  assert.deepEqual(state.turns[0]!.responses.map((response) => response.content), ["first turn"]);
  assert.equal(second?.responses[0]?.content, "HELLO WORLD");
});

test("text for an unknown response waits for its turn even after a tool event opened that turn", () => {
  // Turn 2 exists here (its thinking and its tool call arrived) but the answer
  // frame still overtakes `assistant.response.started`, so the text must wait
  // rather than join the newest turn that happens to be turn 1 or 2.
  const beforeStart = fold([
    responseStarted("r1"),
    delta("first turn", "r1"),
    { responseId: "r1", type: "assistant.response.settled" } as RunStreamEvent,
    { delta: "planning the second turn", turn: 2, type: "assistant.thinking.delta" } as RunStreamEvent,
    toolStarted("t1", "read_file"),
    delta("HELLO", "r2"),
  ]);
  assert.deepEqual(
    beforeStart.turns.map((turn) => turn.responses.map((response) => response.content)),
    [["first turn"], []],
  );

  const state = fold([responseStarted("r2", 2), delta(" WORLD", "r2")], beforeStart);
  assert.deepEqual(state.turns[0]!.responses.map((response) => response.content), ["first turn"]);
  assert.deepEqual(state.turns[1]!.responses.map((response) => response.content), ["HELLO WORLD"]);
  assert.deepEqual(state.turns[1]!.tools.map((tool) => tool.id), ["t1"]);
});

test("the persisted answer outranks the assembled deltas", () => {
  const state = fold([
    responseStarted("r1"),
    delta("partial", "r1"),
    {
      files: [],
      message: { content: "the answer of record" },
      type: "run.completed",
    } as unknown as RunStreamEvent,
  ]);
  assert.equal(state.finalContent, "the answer of record");
  assert.equal(state.status, "completed");
  // The streamed block is sealed: nothing more is coming for it.
  assert.equal(state.turns[0]!.responses[0]!.settled, true);
});

test("the persisted answer carries the chip references the server back-filled", () => {
  // The transcript draws a finished answer from the run's own text, so the
  // alias map has to ride on the completion event too: without it the same
  // `[artifact1]` is a chip in the report preview and plain text here.
  const reference = { id: "artifact-1", kind: "artifact" as const, label: "artifact1", version: 2 };
  const state = fold([
    responseStarted("r1"),
    delta("see [artifact1]", "r1"),
    {
      files: [],
      message: { content: "see [artifact1]", references: [reference] },
      type: "run.completed",
    } as unknown as RunStreamEvent,
  ]);
  assert.deepEqual(state.references, [reference]);
});

test("a completion without references leaves the earlier list alone", () => {
  const reference = { id: "artifact-1", kind: "artifact" as const, label: "artifact1" };
  const before = { ...emptyRunStream(), references: [reference] };
  const state = fold([
    { files: [], message: { content: "answer" }, type: "run.completed" } as unknown as RunStreamEvent,
  ], before);
  assert.deepEqual(state.references, [reference]);
});

test("run.started names the model and supplies the run id", () => {
  const state = fold([
    { model: { id: "m", name: "gpt-4o-mini" }, runId: "run-1", type: "run.started" } as RunStreamEvent,
  ]);
  assert.equal(state.modelName, "gpt-4o-mini");
  assert.equal(state.runId, "run-1");
  assert.equal(state.status, "running");
});

test("run.started keeps the server's real idle bound, including 0", () => {
  // #1630: the transcript shows how much of the server's own no-progress
  // budget is left. It has to read the value the executor was given, including
  // 0 (disabled), and must treat an older record's absent field as unknown.
  const bounded = fold([
    { idleTimeoutMs: 240_000, model: { id: "m", name: "m" }, runId: "run-1", settings: {} as never, type: "run.started" },
  ]);
  assert.equal(bounded.idleTimeoutMs, 240_000);
  const disabled = fold([
    { idleTimeoutMs: 0, model: { id: "m", name: "m" }, runId: "run-1", settings: {} as never, type: "run.started" },
  ]);
  assert.equal(disabled.idleTimeoutMs, 0);
  const legacy = fold([
    { model: { id: "m", name: "m" }, runId: "run-1", settings: {} as never, type: "run.started" } as RunStreamEvent,
  ]);
  assert.equal(legacy.idleTimeoutMs, undefined);
});

test("agent.phase advances the live stage without counting as unknown", () => {
  const state = fold([
    { phase: "thinking", turn: 1, type: "agent.phase" } as RunStreamEvent,
    { phase: "thinking", turn: 2, type: "agent.phase" } as RunStreamEvent,
    { phase: "thinking", turn: 3, type: "agent.phase" } as RunStreamEvent,
  ]);
  assert.equal(state.phaseTurn, 3);
  assert.equal(state.unknownEvents, 0);
});

test("plan.updated keeps the newest snapshot without counting as unknown", () => {
  const first = {
    agentId: "main",
    items: [{ status: "in_progress", step: "collect the data" }],
    toolCallId: "call-1",
    turn: 1,
    updatedAt: "2026-01-01T00:00:00.000Z",
  } as const;
  const second = {
    agentId: "main",
    items: [
      { status: "completed", step: "collect the data" },
      { status: "in_progress", step: "fit the model" },
    ],
    toolCallId: "call-2",
    turn: 2,
    updatedAt: "2026-01-01T00:01:00.000Z",
  } as const;
  const state = fold([
    { plan: first, type: "plan.updated" } as RunStreamEvent,
    { plan: second, type: "plan.updated" } as RunStreamEvent,
  ]);
  assert.equal(state.plan?.items[1]?.step, "fit the model");
  assert.equal(state.unknownEvents, 0);
});

test("a subagent's plan.updated never replaces the lead Agent's plan", () => {
  // Both the main run and its children publish plan.updated on the same run
  // stream. The live line is about the lead run, so a child's step must not
  // survive there after the child has stopped.
  const lead = {
    agentId: "main",
    items: [{ status: "in_progress", step: "lead analysis" }],
    toolCallId: "call-lead",
    turn: 5,
    updatedAt: "2026-01-01T00:00:00.000Z",
  } as const;
  const child = {
    agentId: "subagent:abc",
    items: [{ status: "in_progress", step: "child thread work" }],
    toolCallId: "call-child",
    turn: 5,
    updatedAt: "2026-01-01T00:01:00.000Z",
  } as const;
  const state = fold([
    { plan: lead, type: "plan.updated" } as RunStreamEvent,
    { plan: child, type: "plan.updated" } as RunStreamEvent,
  ]);
  assert.equal(state.plan?.agentId, "main");
  assert.equal(state.plan?.items[0]?.step, "lead analysis");
});

test("an empty lead plan clears the plan stage", () => {
  // The service sends a whole-snapshot replacement; an empty one means the
  // lead has no plan any more. apps/web deletes the agent's entry here, so the
  // live line must fall back to the turn instead of keeping a stale step.
  const state = fold([
    {
      plan: { agentId: "main", items: [{ status: "in_progress", step: "old step" }], toolCallId: "c1", turn: 1, updatedAt: "2026-01-01T00:00:00.000Z" },
      type: "plan.updated",
    } as RunStreamEvent,
    {
      plan: { agentId: "main", items: [], toolCallId: "c2", turn: 2, updatedAt: "2026-01-01T00:01:00.000Z" },
      type: "plan.updated",
    } as RunStreamEvent,
  ]);
  assert.equal(state.plan, undefined);
});

test("only a recent progress frame counts as live", () => {
  // A live frame is normally milliseconds old; a replayed record can be
  // minutes old. This is what lets a replayed running tool wait for real
  // substream progress instead of being called overdue.
  assert.equal(isLiveProgressAge(undefined), true);
  assert.equal(isLiveProgressAge(0), true);
  assert.equal(isLiveProgressAge(LIVE_PROGRESS_AGE_MS), true);
  assert.equal(isLiveProgressAge(LIVE_PROGRESS_AGE_MS + 1), false);
  assert.equal(isLiveProgressAge(20 * 60_000), false);
});

test("replaying progress events never invents a live last-progress timestamp", () => {
  // The clock belongs to the live stream. A replay that set it would tell the
  // reader a five-minute-old run had just reported progress.
  const state = fold([
    { phase: "thinking", turn: 1, type: "agent.phase" } as RunStreamEvent,
    delta("working", undefined),
    { plan: { agentId: "main", items: [], toolCallId: "c", turn: 1, updatedAt: "2026-01-01T00:00:00.000Z" }, type: "plan.updated" } as RunStreamEvent,
  ]);
  assert.equal(state.lastProgressAt, undefined);
});

test("only work events move the live progress clock", () => {
  // A status snapshot or a title refresh can arrive while the agent is stuck;
  // neither is evidence that work happened.
  for (const type of ["run.queued", "session.updated", "run.history.truncated"]) {
    assert.equal(isLiveProgressEvent({ type } as RunStreamEvent), false, type);
  }
  for (const status of ["completed", "cancelled", "failed", "interrupted"] as const) {
    assert.equal(isLiveProgressEvent({ status, type: "run.status" } as RunStreamEvent), false, status);
  }
  for (const type of ["agent.phase", "assistant.delta", "tool.started", "plan.updated", "subagent.step"]) {
    assert.equal(isLiveProgressEvent({ type } as RunStreamEvent), true, type);
  }
  // A resumed run is running again; without this stamp the clock would still
  // count the whole permission wait and warn about a stall that is over.
  for (const status of ["running", "blocked"] as const) {
    assert.equal(isLiveProgressEvent({ status, type: "run.status" } as RunStreamEvent), true, status);
  }
  assert.equal(isLiveProgressEvent(null), false);
});

test("run.idle_deadline records whether the server paused its idle deadline", () => {
  const paused = fold([
    { paused: true, type: "run.idle_deadline" } as RunStreamEvent,
  ]);
  assert.equal(paused.idleDeadlinePaused, true);
  assert.equal(paused.unknownEvents, 0);
  assert.equal(isLiveProgressEvent({ paused: true, type: "run.idle_deadline" } as RunStreamEvent), true);
  const resumed = fold([
    { paused: true, type: "run.idle_deadline" } as RunStreamEvent,
    { paused: false, type: "run.idle_deadline" } as RunStreamEvent,
  ]);
  assert.equal(resumed.idleDeadlinePaused, false);
});

test("run.queued is where the run id first appears, since the POST returns none", () => {
  const state = fold([
    { run: { id: "run-9", status: "queued" }, type: "run.queued" } as RunStreamEvent,
  ]);
  assert.equal(state.runId, "run-9");
  assert.equal(state.status, "queued");
});

test("a run's snapshots carry the question its turn leads with (W4)", () => {
  // The queued submit's confirmation and the scheduler's takeover both carry
  // the run's own snapshot, and either one — the hand-off replays them from
  // cursor 0 — must be enough for the transcript to draw the reader's question
  // before the agent has said a word. `prompt` is the sentence itself;
  // `userMessageId` is what retires the leading row once the server has
  // persisted the real one.
  const pathReference = {
    id: "/tmp/project/data.csv", kind: "local_path" as const, label: "data.csv",
    path: "/tmp/project/data.csv", pathKind: "file" as const,
  };
  const queued = fold([
    { run: { id: "run-9", prompt: "第二问", queueOrder: 2, references: [pathReference], status: "queued" },
      type: "run.queued" } as RunStreamEvent,
  ]);
  assert.equal(queued.prompt, "第二问");
  assert.deepEqual(queued.promptReferences, [pathReference]);
  assert.equal(queued.userMessageId, undefined);

  const taken = fold([
    queued,
    { run: { id: "run-9", prompt: "第二问", queueOrder: 2, references: [pathReference], status: "running" },
      status: "running", type: "run.status" } as RunStreamEvent,
  ]);
  assert.equal(taken.prompt, "第二问", "the takeover kept the question");
  assert.deepEqual(taken.promptReferences, [pathReference], "the takeover kept the leading row's context chips");
  assert.equal(taken.status, "running");

  // The server persists the message only once the run is executing, so the
  // snapshot that names it arrives later still — and must take over without
  // disturbing the sentence the leading row is drawn from.
  const persisted = fold([
    taken,
    { run: { id: "run-9", prompt: "第二问", queueOrder: 2, status: "running", userMessageId: "m-9" },
      status: "running", type: "run.status" } as RunStreamEvent,
  ]);
  assert.equal(persisted.prompt, "第二问");
  assert.equal(persisted.userMessageId, "m-9", "the persisted row's name landed");
});

test("only a terminal status marks the run terminal", () => {
  const running = fold([{ status: "running", type: "run.status" } as RunStreamEvent]);
  assert.equal(running.terminal, false);
  for (const status of ["cancelled", "completed", "failed", "interrupted"] as const) {
    const state = fold([{ status, type: "run.status" } as RunStreamEvent]);
    assert.equal(state.terminal, true, `${status} must be terminal`);
  }
  // blocked is waiting on the user, not finished.
  assert.equal(fold([{ status: "blocked", type: "run.status" } as RunStreamEvent]).terminal, false);
});

test("a blocked run keeps the wait name until it moves on", () => {
  const blocked = fold([
    { run: { id: "run-1", status: "blocked", blockedReason: { kind: "permission", requestId: "perm-1" } },
      status: "blocked", type: "run.status" } as RunStreamEvent,
  ]);
  assert.deepEqual(blocked.blockedReason, { kind: "permission", requestId: "perm-1" });
  // An old record has no field: the state stays undefined rather than guessing.
  assert.equal(fold([{ status: "blocked", type: "run.status" } as RunStreamEvent]).blockedReason, undefined);
  // Resuming clears it, so the fold line stops claiming the run is waiting.
  const resumed = fold([
    { run: { id: "run-1", status: "blocked", blockedReason: { kind: "permission", requestId: "perm-1" } },
      status: "blocked", type: "run.status" } as RunStreamEvent,
    { run: { id: "run-1", status: "running" }, status: "running", type: "run.status" } as RunStreamEvent,
  ]);
  assert.equal(resumed.blockedReason, undefined);
});

test("terminality is sticky: a later non-terminal status cannot reopen a run", () => {
  const state = fold([
    { status: "cancelled", type: "run.status" } as RunStreamEvent,
    { status: "running", type: "run.status" } as RunStreamEvent,
  ]);
  assert.equal(state.terminal, true);
});

test("closing the stream seals open responses and marks the run terminal", () => {
  const state = closeRunStream(fold([responseStarted("r1"), delta("cut off", "r1")]));
  assert.equal(state.terminal, true);
  assert.equal(state.turns[0]!.responses[0]!.settled, true);
});

test("the run's own start and end times are recorded for the folded line", () => {
  // Both events carry the whole `SessionRun`, and which one has the answer is
  // the server's business: the queueing event knows when it was created, the
  // terminal status knows when it finished.
  const state = fold([
    {
      run: {
        createdAt: "2026-01-01T00:13:33.993Z",
        id: "run-1",
        startedAt: "2026-01-01T00:13:34.000Z",
        status: "queued",
      },
      type: "run.queued",
    } as RunStreamEvent,
    {
      run: {
        createdAt: "2026-01-01T00:13:33.993Z",
        finishedAt: "2026-01-01T00:46:06.303Z",
        id: "run-1",
        startedAt: "2026-01-01T00:13:34.000Z",
        status: "completed",
      },
      status: "completed",
      type: "run.status",
    } as RunStreamEvent,
  ]);
  assert.equal(state.startedAt, Date.parse("2026-01-01T00:13:34.000Z"));
  assert.equal(state.finishedAt, Date.parse("2026-01-01T00:46:06.303Z"));
});

test("a later snapshot cannot un-finish a run, or move its start", () => {
  const started = fold([
    { run: { createdAt: "2026-01-01T00:00:00.000Z", status: "queued" }, type: "run.queued" } as RunStreamEvent,
    {
      run: { createdAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:02:00.000Z", status: "completed" },
      status: "completed",
      type: "run.status",
    } as RunStreamEvent,
  ]);
  // A snapshot that says nothing about the finish is not news that the run is
  // running again — the elapsed time would reset on every redelivery.
  const again = fold(
    [{ run: { createdAt: "2026-01-01T00:00:00.000Z", status: "completed" }, status: "completed", type: "run.status" } as RunStreamEvent],
    started,
  );
  assert.equal(again.finishedAt, started.finishedAt);
  assert.equal(again.startedAt, Date.parse("2026-01-01T00:00:00.000Z"));
});

test("a status event without its snapshot leaves the times alone", () => {
  // Older records, and the reconnect path, can deliver a status without the run
  // it belongs to; the transcript must still render.
  const state = fold([{ status: "running", type: "run.status" } as RunStreamEvent]);
  assert.equal(state.startedAt, undefined);
  assert.equal(state.finishedAt, undefined);
  assert.equal(state.status, "running");
});

test("a queued run adopts its real start when the scheduler takes over", () => {
  // The follow-up message pressed while a run was live is queued, and its
  // first snapshot has no `startedAt` — the run has not started — so the
  // span anchors on `createdAt`, the queue's own wait included. The
  // scheduler's takeover snapshot then names when the model actually
  // began, and the span must follow it: keeping the queue-time anchor
  // reported the wait behind the previous turn as part of the turn's own
  // work, and the folded line's 用时 counted from the press instead of
  // from the start.
  const state = fold([
    { run: { createdAt: "2026-01-01T00:00:00.000Z", id: "run-q", status: "queued" }, type: "run.queued" } as RunStreamEvent,
    {
      run: { createdAt: "2026-01-01T00:00:00.000Z", id: "run-q", startedAt: "2026-01-01T00:02:00.000Z", status: "running" },
      status: "running",
      type: "run.status",
    } as RunStreamEvent,
    {
      run: { createdAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:04:00.000Z", id: "run-q", startedAt: "2026-01-01T00:02:00.000Z", status: "completed" },
      status: "completed",
      type: "run.status",
    } as RunStreamEvent,
  ]);
  assert.equal(state.startedAt, Date.parse("2026-01-01T00:02:00.000Z"),
    "the takeover's real start beats the queue-time anchor");
  assert.equal(state.finishedAt, Date.parse("2026-01-01T00:04:00.000Z"));
  // Redelivery of the same start is stable, and the anchor never returns.
  const again = fold(
    [{ run: { createdAt: "2026-01-01T00:00:00.000Z", id: "run-q", startedAt: "2026-01-01T00:02:00.000Z", status: "running" }, status: "running", type: "run.status" } as RunStreamEvent],
    state,
  );
  assert.equal(again.startedAt, Date.parse("2026-01-01T00:02:00.000Z"));
});

test("truncated history and unknown events are counted, not swallowed", () => {
  const state = fold([
    { droppedEvents: 4, type: "run.history.truncated" } as RunStreamEvent,
    { droppedEvents: 2, type: "run.history.truncated" } as RunStreamEvent,
    { type: "something.this.build.has.never.seen" } as RunStreamEvent,
  ]);
  assert.equal(state.droppedEvents, 6);
  assert.equal(state.unknownEvents, 1);
  assert.deepEqual(state.unknownEventKinds, [
    { count: 1, type: "something.this.build.has.never.seen" },
  ]);
});

test("unknown events are grouped by type in first-seen order with their positions", () => {
  let state = emptyRunStream();
  state = reduceRunStream(state, { type: "future.one" } as RunStreamEvent, 3);
  state = reduceRunStream(state, { type: "future.two" } as RunStreamEvent, 5);
  state = reduceRunStream(state, { type: "future.one" } as RunStreamEvent, 9);
  assert.equal(state.unknownEvents, 3);
  assert.deepEqual(state.unknownEventKinds, [
    { count: 2, firstSequence: 3, lastSequence: 9, type: "future.one" },
    { count: 1, firstSequence: 5, lastSequence: 5, type: "future.two" },
  ]);
});

test("the unknown-event summary stays bounded and normalizes malformed type names", () => {
  let state = emptyRunStream();
  state = reduceRunStream(state, { type: "   " } as unknown as RunStreamEvent, 1);
  state = reduceRunStream(state, { type: "x".repeat(200) } as unknown as RunStreamEvent, 2);
  for (let index = 0; index < 40; index += 1) {
    state = reduceRunStream(state, { type: `future.${index}` } as RunStreamEvent, index + 3);
  }
  assert.equal(state.unknownEvents, 42);
  assert.equal(state.unknownEventKinds.length, 32);
  assert.equal(state.unknownEventKinds[0]!.type, "");
  assert.equal(state.unknownEventKinds[1]!.type.length, 80);
  // Repeated types still update their existing row once the cap is reached.
  state = reduceRunStream(state, { type: "future.0" } as RunStreamEvent, 99);
  assert.equal(state.unknownEvents, 43);
  assert.equal(state.unknownEventKinds.find((kind) => kind.type === "future.0")?.count, 2);
});

test("a deferred event type does not count as unknown", () => {
  // Artifacts and the session title are a phase-two surface, not a surprise:
  // counting them would make the "N events this build cannot draw" note
  // permanently wrong.
  const state = fold([
    { type: "artifact.upserted" } as RunStreamEvent,
    { type: "session.updated" } as RunStreamEvent,
  ]);
  assert.equal(state.unknownEvents, 0);
  assert.deepEqual(state.unknownEventKinds, []);
});

test("a disclosed deferred tool schema is understood, not an unknown event", () => {
  // #2538: Hyperbot writes one record each time it hands a deferred tool's
  // schema to the model inside a rejection. It is a capability audit record,
  // not a transcript surface: `model.input` already reports it through
  // disclosedToolCount and the rejected call keeps its own card, so counting
  // it would leave a permanent "1 event this build cannot draw" note.
  const state = reduceRunStream(
    emptyRunStream(),
    {
      agentId: "main",
      schemaBytes: 128,
      toolCallId: "call-1",
      toolName: "read_skill",
      type: "tool.schema_disclosed",
    } as RunStreamEvent,
    7,
  );
  assert.equal(state.unknownEvents, 0);
  assert.deepEqual(state.unknownEventKinds, []);
  assert.equal(state.lastSequence, 7, "the reconnect cursor still moves past it");
});

test("connector readiness keeps diagnostics and advances the cursor without an unknown event", () => {
  const event = { summary: "example: degraded; omitted tools: search.", type: "mcp.readiness" } as const;
  const first = reduceRunStream(emptyRunStream(), event, 1);
  const replay = reduceRunStream(first, { ...event, agentId: "child" }, 2);
  assert.deepEqual(replay.mcpReadiness, [event.summary]);
  assert.equal(replay.unknownEvents, 0);
  assert.equal(replay.lastSequence, 2);
});

test("a persisted model.usage record is not an event this build cannot draw", () => {
  // #1109 writes one record per model turn into the main stream so a run's
  // spend can be recomputed from it. The transcript shows tokens through the
  // turn summary, so a replay must not report the record as unrenderable.
  const state = fold([
    { turn: 1, type: "model.usage", usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 } } as RunStreamEvent,
  ]);
  assert.equal(state.unknownEvents, 0);
});


test("a model.input measurement is folded into the run, not counted as unknown", () => {
  const metrics = {
    requestId: "req-1",
    toolsSchemaBytes: 14881,
    systemPromptBytes: 19720,
    deferredToolCount: 40,
    selectedSkillCount: 17,
    visibleToolCount: 15,
  };
  const state = fold([
    { type: "model.input", agentId: "main", metrics } as RunStreamEvent,
    { type: "model.input", agentId: "main", metrics: { ...metrics, requestId: "req-2", visibleToolCount: 21 } } as RunStreamEvent,
    { type: "skill.fallback", agentId: "main", fallback: { skillId: "x", stage: "available", reason: "import-failed" } } as RunStreamEvent,
    { type: "mcp.readiness", summary: "ok" } as RunStreamEvent,
  ]);
  assert.equal(state.unknownEvents, 0);
  assert.equal(state.modelInputs.length, 2);
  assert.equal(state.modelInputs[0]!.metrics.toolsSchemaBytes, 14881);
  assert.equal(state.modelInputs[1]!.metrics.visibleToolCount, 21);
});

test("a tool output frame is neither unknown nor a cursor step", () => {
  // It is a copy of what the substream already holds, so it carries no `id:`
  // line and must not be treated as a gap in the numbering — nor as something
  // this build failed to understand.
  const state = reduceRunStream(
    emptyRunStream(),
    { chunk: "hello", toolCallId: "c1", type: "tool.output" } as RunStreamEvent,
    undefined,
  );
  assert.equal(state.unknownEvents, 0);
  assert.equal(state.lastSequence, undefined);
});

test("a tool call lands after the answer it followed", () => {
  const state = fold([
    responseStarted("r1"),
    delta("let me look", "r1"),
    toolStarted("c1", "read_file"),
    responseStarted("r2"),
    delta("it is 3", "r2"),
  ]);
  const turn = state.turns[0]!;
  assert.equal(turn.tools.length, 1);
  // Index 0 is the answer it followed; the next answer sits after it.
  assert.equal(turn.tools[0]!.after, 0);
  assert.equal(turn.tools[0]!.trace.name, "read_file");
  assert.equal(turn.tools[0]!.trace.status, "running");
});

test("a tool call made before any answer belongs before all of them", () => {
  const state = fold([toolStarted("c1", "list_files"), responseStarted("r1"), delta("done", "r1")]);
  assert.equal(state.turns[0]!.tools[0]!.after, -1);
});

test("a completion keeps the arguments its start carried", () => {
  // The completion event no longer repeats them, so losing them here would
  // blank the input fold of every finished call.
  const state = fold([
    toolStarted("c1", "run_python", { args: { code: "print(1)" }, input: '{"code":"print(1)"}' }),
    { trace: { id: "c1", name: "run_python", outputStream: "tool-c1", status: "completed" }, type: "tool.completed" } as RunStreamEvent,
  ]);
  const trace = state.turns[0]!.tools[0]!.trace;
  assert.deepEqual(trace.args, { code: "print(1)" });
  assert.equal(trace.input, '{"code":"print(1)"}');
  assert.equal(trace.status, "completed");
  assert.equal(trace.outputStream, "tool-c1");
  assert.equal(state.turns[0]!.tools.length, 1);
});

test("a completion that does repeat the arguments keeps its own copy", () => {
  const state = fold([
    toolStarted("c1", "run_python", { args: { code: "old" } }),
    { trace: { args: { code: "new" }, id: "c1", name: "run_python", status: "completed" }, type: "tool.completed" } as RunStreamEvent,
  ]);
  assert.deepEqual(state.turns[0]!.tools[0]!.trace.args, { code: "new" });
});

test("a repeated start of the same call replaces it in place", () => {
  const state = fold([
    toolStarted("c1", "read_file"),
    responseStarted("r1"),
    delta("text", "r1"),
    toolStarted("c1", "read_file", { args: { path: "/a" } }),
  ]);
  const tools = state.turns[0]!.tools;
  assert.equal(tools.length, 1);
  // It keeps the slot it was in rather than moving to the end.
  assert.equal(tools[0]!.after, -1);
  assert.deepEqual(tools[0]!.trace.args, { path: "/a" });
});

test("a completion whose start was missed still appears", () => {
  const state = fold([
    responseStarted("r1"),
    delta("answer", "r1"),
    { trace: { id: "c9", name: "shell", status: "completed" }, type: "tool.completed" } as RunStreamEvent,
  ]);
  assert.equal(state.turns[0]!.tools[0]!.after, 0);
  assert.equal(state.turns[0]!.tools[0]!.trace.status, "completed");
});

test("a permission request is keyed, and its decision sticks", () => {
  const asked = { createdAt: "2026-01-01T00:00:00Z", id: "p1", summary: "跑一段代码", resource: "python:run", state: "pending" };
  const state = fold([
    { request: { ...asked, action: "sandbox" }, type: "permission.required" } as RunStreamEvent,
    { request: { ...asked, action: "sandbox", decidedAt: "2026-01-01T00:00:05Z", decision: "allow_once", state: "allowed" }, type: "permission.resolved" } as RunStreamEvent,
    // A late redelivery of the pending snapshot must not put the buttons back.
    { request: { ...asked, action: "sandbox" }, type: "permission.required" } as RunStreamEvent,
  ]);
  assert.equal(state.permissions.length, 1);
  assert.equal(state.permissions[0]!.request.state, "allowed");
});

test("an auto-approved sandbox network grant is keyed and survives a replay", () => {
  const event = {
    agentId: "main",
    authorizationId: "authorization-1",
    executionId: "r1",
    hosts: ["pubmed.ncbi.nlm.nih.gov:443"],
    purpose: "Retrieve requested PubMed records",
    runId: "r1",
    runnerId: "local",
    scope: "execution",
    source: "always_allow",
    type: "permission.auto_authorized",
  } as RunStreamEvent;
  const state = fold([event, event]);
  assert.equal(state.autoAuthorizedActions.length, 1);
  assert.deepEqual(state.autoAuthorizedActions[0]!.hosts, ["pubmed.ncbi.nlm.nih.gov:443"]);
  assert.equal(state.autoAuthorizedActions[0]!.runnerId, "local");
  assert.equal(state.unknownEvents, 0, "the record is understood rather than counted as unknown");
});

test("an Auto decision keeps the command it approved", () => {
  const event = {
    action: "code",
    agentId: "main",
    authorizationId: "authorization-auto-1",
    command: "ls notes.txt",
    executionId: "r1",
    reason: "The command only reads files in the session workspace.",
    runId: "r1",
    scope: "execution",
    source: "auto",
    type: "permission.auto_authorized",
  } as RunStreamEvent;
  const state = fold([event, event]);
  assert.equal(state.autoAuthorizedActions.length, 1);
  assert.equal(state.autoAuthorizedActions[0]!.command, "ls notes.txt");
  assert.equal(state.unknownEvents, 0);
});

function toolStarted(
  id: string,
  name: string,
  extra: { args?: Record<string, unknown>; input?: string } = {},
): RunStreamEvent {
  return {
    trace: { id, name, status: "running", ...extra },
    type: "tool.started",
  } as RunStreamEvent;
}

test("failure and cancellation both keep their reason", () => {
  const failed = fold([
    { error: "provider refused", errorCode: "provider_error", type: "run.failed" } as RunStreamEvent,
  ]);
  assert.equal(failed.error?.message, "provider refused");
  assert.equal(failed.error?.code, "provider_error");

  const cancelled = fold([{ reason: "用户取消", type: "run.cancelled" } as RunStreamEvent]);
  assert.equal(cancelled.cancelledReason, "用户取消");
});

test("a terminal cancel or failure keeps the workspace files the run left behind", () => {
  // A run stopped before the model's `declare_artifact` call has no artifact
  // version; the event's file list is what the status line offers to publish,
  // and the cancel event is where the run id for that publish comes from.
  const files = [{ modifiedAt: "2026-01-01T00:00:00.000Z", path: "stats.csv", size: 8 }];
  const cancelled = fold([
    { files, reason: "Run cancelled", runId: "run-9", type: "run.cancelled" } as RunStreamEvent,
  ]);
  assert.deepEqual(cancelled.terminalFiles, files);
  assert.equal(cancelled.runId, "run-9");

  const failed = fold([
    { error: "Agent run timeout", errorCode: "timeout", files, type: "run.failed" } as RunStreamEvent,
  ]);
  assert.deepEqual(failed.terminalFiles, files);
  assert.equal(failed.error?.code, "timeout");
});

test("a cancel record written before the field existed keeps no file list", () => {
  // Older records carry only the reason; the transcript must not invent a
  // notice for them.
  const cancelled = fold([{ reason: "Run cancelled", type: "run.cancelled" } as RunStreamEvent]);
  assert.equal(cancelled.terminalFiles, undefined);
  assert.equal(cancelled.cancelledReason, "Run cancelled");
});

test("the replay cursor only ever moves forward", () => {
  const forward = reduceRunStream(emptyRunStream(), { type: "run.status", status: "running" } as RunStreamEvent, 5);
  assert.equal(forward.lastSequence, 5);
  const backward = reduceRunStream(forward, { type: "run.status", status: "running" } as RunStreamEvent, 3);
  // A reconnect that replays from an older cursor must not send `?after=3` next.
  assert.equal(backward.lastSequence, 5);
});

test("a frame that could not be read still moves the cursor", () => {
  // The stream could not parse the frame, so there is no event to fold — but
  // the frame carried an id, and a reconnect asks for `?after=`. Leaving the
  // cursor where it was would fetch the same unreadable frame again, forever.
  const state = reduceRunStream(emptyRunStream(), null, 4);
  assert.equal(state.lastSequence, 4);
  assert.deepEqual(state.turns, []);
  assert.equal(state.unknownEvents, 0);
  // A frame with no id has no cursor to move.
  assert.equal(reduceRunStream(emptyRunStream(), null).lastSequence, undefined);
});

test("hasVisibleAnswer separates a real answer from thinking alone", () => {
  const thinkingOnly = fold([
    { content: "weighing options", turn: 1, type: "assistant.thinking.snapshot" } as RunStreamEvent,
  ]);
  // Hiding the persisted message for a run that only thought would leave the
  // turn blank, so thinking must not count as an answer.
  assert.equal(hasVisibleAnswer(thinkingOnly), false);
  assert.equal(hasVisibleAnswer(fold([delta("an answer")])), true);
  assert.equal(
    hasVisibleAnswer({ ...emptyRunStream(), finalContent: "persisted" }),
    true,
  );
});

test("a delegated subagent opens one line on the turn it was delegated from", () => {
  const state = fold([
    responseStarted("r1"),
    delta("I will look into this", "r1"),
    { subagent: subagent("a1"), type: "subagent.updated" } as RunStreamEvent,
  ]);
  assert.equal(state.turns.length, 1);
  const entries = state.turns[0]!.subagents;
  assert.equal(entries.length, 1);
  // `after` is the response the model had just written when it delegated, the
  // same anchor a tool call uses — that is what puts the line inside the fold.
  assert.equal(entries[0]!.after, 0);
  assert.equal(entries[0]!.subagent.input.description, "task a1");
});

test("a later snapshot updates the line instead of opening a second one", () => {
  const state = fold([
    responseStarted("r1"),
    { subagent: subagent("a1"), type: "subagent.updated" } as RunStreamEvent,
    responseStarted("r2"),
    delta("the child is still working", "r2"),
    {
      subagent: subagent("a1", {
        status: "completed",
        steps: [step("s1", { content: "read the files" })],
        turnCount: 3,
      }),
      type: "subagent.updated",
    } as RunStreamEvent,
  ]);
  const entries = state.turns.flatMap((turn) => turn.subagents);
  assert.equal(entries.length, 1);
  // The line stays where it was delegated; it does not drift to the newest
  // response just because a snapshot arrived later.
  assert.equal(entries[0]!.after, 0);
  assert.equal(entries[0]!.subagent.status, "completed");
  assert.equal(entries[0]!.subagent.turnCount, 3);
  assert.equal(entries[0]!.subagent.steps.length, 1);
});

test("step and usage events refine a child that has already been announced", () => {
  const state = fold([
    responseStarted("r1"),
    { subagent: subagent("a1"), type: "subagent.updated" } as RunStreamEvent,
    { step: step("s1", { status: "running", toolName: "read_file" }), subagentId: "a1", type: "subagent.step" } as RunStreamEvent,
    { subagentId: "a1", type: "subagent.usage", usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 } } as RunStreamEvent,
  ]);
  const child = state.turns[0]!.subagents[0]!.subagent;
  assert.equal(child.steps.length, 1);
  assert.equal(child.steps[0]!.toolName, "read_file");
  assert.equal(child.usage?.totalTokens, 7);
});

test("a step that overtakes its snapshot does not invent a line", () => {
  // Without the snapshot there is no task description to name the line with,
  // so a half-populated row would be worse than dropping the event.
  const state = fold([
    responseStarted("r1"),
    { step: step("s1"), subagentId: "ghost", type: "subagent.step" } as RunStreamEvent,
  ]);
  assert.equal(state.turns[0]!.subagents.length, 0);
});

test("a restarted step keeps its place rather than appearing twice", () => {
  const state = fold([
    responseStarted("r1"),
    { subagent: subagent("a1"), type: "subagent.updated" } as RunStreamEvent,
    { step: step("s1", { status: "running" }), subagentId: "a1", type: "subagent.step" } as RunStreamEvent,
    { step: step("s1", { status: "completed" }), subagentId: "a1", type: "subagent.step" } as RunStreamEvent,
  ]);
  const steps = state.turns[0]!.subagents[0]!.subagent.steps;
  assert.equal(steps.length, 1);
  assert.equal(steps[0]!.status, "completed");
});

test("a snapshot that says nothing new leaves the steps alone", () => {
  // A child's stream repeats steps it has already shown. Prose can run to
  // hundreds of kilobytes, so an unchanged step must keep its identity — both
  // to spare the render and to compare the string once rather than stringify
  // two copies of it on every tick.
  const content = "x".repeat(200_000);
  const first = step("s1", { content, status: "running" });
  const current = [first];
  const merged = mergeSubagentSteps(current, [step("s1", { content, status: "running" })]);
  assert.equal(merged, current);
  assert.equal(merged[0], first);

  const withArgs = mergeSubagentSteps(current, [
    step("s1", { args: { path: "a.pdf" }, content, status: "running" }),
  ]);
  assert.deepEqual(withArgs[0]!.args, { path: "a.pdf" });
});

test("a running child's record keeps the catalog's wake step and the freshest copy of each", () => {
  // The live snapshot is what the run stream carried, so it has no steps from
  // a wake turn: that continuation is published under the wake run, which this
  // panel does not tail. The catalog has it, and dropping it is what made a
  // running child look stuck before it settled.
  const flush = step("msg", { content: "续跑：我先核对前三个", status: "running" });
  const streamed = step("msg", { content: "续跑：我先核对前三个结构，再核对剩下的。", status: "completed" });
  const wake = step("wake", { content: "结果写进了报告。" });
  const folded = mergedSubagentSteps([], [flush, wake], [streamed]);
  assert.deepEqual(folded.map((entry) => entry.id), ["msg", "wake"]);
  // The child's own stream is fresher than the flush, so a reply that was
  // mid-sentence when the panel opened is not cut off at the flushed prefix.
  assert.deepEqual(folded[0], streamed);
  assert.deepEqual(folded[1], wake);

  // The live snapshot is fresher still: it updates as each step lands, so it
  // wins over both on an id they share.
  const live = step("msg", { content: "续跑：我先核对前三个结构，再核对剩下的。", status: "completed", progress: "done" });
  assert.equal(mergedSubagentSteps([live], [flush, wake], [streamed])[0], live);

  // With no other copy, the snapshot is returned as it is — the panel's memo
  // relies on that identity to skip a needless re-render.
  const alone = [step("s1", { content: "still going", status: "running" })];
  assert.equal(mergedSubagentSteps(alone, undefined), alone);
  assert.equal(mergedSubagentSteps(alone, [], []), alone);
});

test("a resumed child goes back to running on the same line", () => {
  // A child interrupted by an API restart is continued on the same id; the
  // server reports the resume as a running snapshot, and a line that refused
  // it would stay finished while the work went on.
  const state = fold([
    responseStarted("r1"),
    { subagent: subagent("a1", { status: "failed", error: "restart" }), type: "subagent.updated" } as RunStreamEvent,
    { subagent: subagent("a1", { status: "running" }), type: "subagent.updated" } as RunStreamEvent,
  ]);
  const entries = state.turns.flatMap((turn) => turn.subagents);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.subagent.status, "running");
});

test("thinking paragraphs split into steps on a blank line only", () => {
  assert.deepEqual(thinkingSteps("one\ncontinues\n\n two \n\n\nthree"), [
    "one\ncontinues",
    "two",
    "three",
  ]);
  assert.deepEqual(thinkingSteps("   "), []);
});


test("a preamble continuation is counted once, and its stalled outcome is recorded separately", () => {
  // The API sends one `turn.continued` when the extra invocation starts, and
  // another with `stalled` when that invocation also stopped on a preamble.
  // Only the first increments the continuation count; the second sets the
  // stalled state, which the desktop renders as its own distinct line (#1583).
  const state = fold([
    { type: "turn.continued" } as RunStreamEvent,
    { type: "turn.continued", stalled: true } as RunStreamEvent,
    { type: "turn.continued", stalled: true } as RunStreamEvent,
  ]);
  assert.equal(state.continuedTurns, 1);
  assert.equal(state.continuationStalled, true);
  assert.equal(state.unknownEvents, 0);
});

test("a run without a continuation carries no continuation state", () => {
  const state = fold([responseStarted("r1"), delta("an answer", "r1")]);
  assert.equal(state.continuedTurns, 0);
  assert.equal(state.continuationStalled, undefined);
});
