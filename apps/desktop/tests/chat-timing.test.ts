// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd.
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

import assert from "node:assert/strict";

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

import type { RunStreamEvent } from "../src/api/types.js";
import { type ChatTiming, type ChatTimingLine, startChatTiming, timeRunEvent } from "../src/app/chat-timing.js";
import { CHAT_TIMING_STORAGE_KEY } from "../src/state/storage.js";

/** A clock the case advances by hand, the frames a browser would run when the
 *  case flushes them, and the records that came out. */
function harness() {
  let clock = 0;
  const frames: Array<() => void> = [];
  const lines: ChatTimingLine[] = [];
  const options = {
    enabled: true,
    now: () => clock,
    frame: (callback: () => void) => { frames.push(callback); },
    emit: (line: ChatTimingLine) => { lines.push(line); },
  };
  return {
    lines,
    advance: (ms: number) => { clock += ms; },
    start: (): ChatTiming => {
      const timing = startChatTiming(options);
      assert.ok(timing !== undefined);
      return timing;
    },
    flushFrame: () => { frames.shift()?.(); },
    framesWaiting: () => frames.length,
  };
}

/** Only the fields the timing reads have to be real. */
const event = (payload: object): RunStreamEvent => payload as unknown as RunStreamEvent;

const phases = (lines: ChatTimingLine[]) => lines.map((line) => line.phase);

test("a turn's records form a gapless timeline from the press, and an id learned on the way is repeated", () => {
  const h = harness();
  const timing = h.start();
  h.advance(5);
  timing.mark("send");
  h.advance(10);
  timing.mark("session", { sessionId: "s1" });
  h.advance(2);
  timing.mark("request");
  assert.deepEqual(
    h.lines.map(({ phase, ms, sincePressMs, sessionId, runId }) => [phase, ms, sincePressMs, sessionId, runId]),
    [
      ["send", 5, 5, undefined, undefined],
      ["session", 10, 15, "s1", undefined],
      ["request", 2, 17, "s1", undefined],
    ],
  );
  assert.ok(h.lines.every((line) => Number.isFinite(line.at)), "each record carries the wall-clock time");
});

test("each turn counts from its own press", () => {
  const h = harness();
  const first = h.start();
  h.advance(40);
  first.mark("settled");
  const second = h.start();
  h.advance(3);
  second.mark("send");
  assert.deepEqual(h.lines.map((line) => [line.ms, line.sincePressMs]), [[40, 40], [3, 3]]);
  const firstNumber = h.lines[0]?.seq;
  const secondNumber = h.lines[1]?.seq;
  assert.ok(firstNumber !== undefined && secondNumber === firstNumber + 1, "the turns are numbered apart");
});

test("a phase recorded once stays recorded, however often the stream names it", () => {
  const h = harness();
  const timing = h.start();
  timing.once("run.started");
  timing.once("run.started");
  timing.mark("progress");
  timing.mark("progress");
  assert.deepEqual(phases(h.lines), ["run.started", "progress", "progress"]);
});

test("a paint phase is recorded at the first frame after the commit that shows it", () => {
  const h = harness();
  const timing = h.start();
  h.advance(3);
  timing.paint("first_text_paint");
  assert.deepEqual(phases(h.lines), [], "asking for a frame is not being on screen");
  assert.equal(h.framesWaiting(), 0, "nothing waits for a frame before the commit");
  h.advance(20);
  timing.committed();
  assert.deepEqual(phases(h.lines), [], "the commit puts the text in the DOM; the frame is what shows it");
  assert.equal(h.framesWaiting(), 1);
  h.advance(16);
  h.flushFrame();
  assert.deepEqual(h.lines.map((line) => [line.phase, line.sincePressMs]), [["first_text_paint", 39]]);
  // Shown once: a later commit of the same state does not record it again.
  h.advance(5);
  timing.committed();
  assert.equal(h.framesWaiting(), 0);
  assert.equal(h.lines.length, 1);
});

test("a paint phase asked for while a frame is pending waits for a commit of its own", () => {
  const h = harness();
  const timing = h.start();
  timing.paint("first_text_paint");
  timing.committed();
  timing.paint("completed_paint");
  h.flushFrame();
  assert.deepEqual(phases(h.lines), ["first_text_paint"]);
  timing.committed();
  h.flushFrame();
  assert.deepEqual(phases(h.lines), ["first_text_paint", "completed_paint"]);
});

test("run events record the run's own phases and the first of each kind of model output", () => {
  const h = harness();
  const timing = h.start();
  timeRunEvent(timing, null);
  timeRunEvent(timing, event({ run: { id: "r1" }, type: "run.queued" }));
  timeRunEvent(timing, event({ runId: "r1", type: "run.started" }));
  timeRunEvent(timing, event({ delta: "let", type: "assistant.thinking.delta" }));
  timeRunEvent(timing, event({ delta: " me think", type: "assistant.thinking.delta" }));
  timeRunEvent(timing, event({ content: "", type: "assistant.snapshot" }));
  timeRunEvent(timing, event({ delta: "你", type: "assistant.delta" }));
  timeRunEvent(timing, event({ delta: "好", type: "assistant.delta" }));
  timeRunEvent(timing, event({ responseId: "response-1", turn: 1, type: "assistant.response.settled" }));
  timeRunEvent(timing, event({ message: { content: "你好" }, type: "run.completed" }));
  // A replay delivers the queueing again; it must not add a second line.
  timeRunEvent(timing, event({ run: { id: "r1" }, type: "run.queued" }));
  // A turn broken by tool calls settles more than one response. Each is
  // recorded, because the last of them is where the reply ends.
  timeRunEvent(timing, event({ responseId: "response-2", turn: 2, type: "assistant.response.settled" }));
  assert.deepEqual(h.lines.map((line) => [line.phase, line.runId]), [
    ["run.queued", "r1"],
    ["run.started", "r1"],
    ["first_thinking", "r1"],
    ["first_text", "r1"],
    ["reply_end", "r1"],
    ["run.completed", "r1"],
    ["reply_end", "r1"],
  ]);
  // The two arrivals that put text on screen each asked for their frame.
  timing.committed();
  h.flushFrame();
  assert.deepEqual(phases(h.lines).slice(7), ["first_text_paint", "completed_paint"]);
});

test("timing is off until the stored switch is set", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  try {
    // No storage at all is off, which is this process before the case ran.
    assert.equal(startChatTiming(), undefined);
    for (const stored of ["1", "0", null]) {
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        value: { getItem: (key: string) => (key === CHAT_TIMING_STORAGE_KEY ? stored : null) },
        writable: true,
      });
      assert.equal(startChatTiming() !== undefined, stored === "1", `switch set to ${String(stored)}`);
    }
  } finally {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
  }
});

for (const committed of [false, true]) {
  test(`disposing a turn discards ${committed ? "scheduled" : "uncommitted"} paint records`, () => {
    const h = harness();
    const timing = h.start();
    timing.paint("first_text_paint");
    if (committed) timing.committed();
    timing.dispose();
    timing.committed();
    h.flushFrame();
    timing.mark("late_event");
    timing.once("run.completed");
    timing.paint("completed_paint");
    timing.committed();
    assert.deepEqual(h.lines, []);
    assert.equal(h.framesWaiting(), 0);
  });
}

test("disposing cancels a pending frame once without affecting another turn", () => {
  let cancelled = 0;
  const timing = startChatTiming({ enabled: true, frame: () => () => { cancelled += 1; } });
  assert.ok(timing);
  timing.paint("first_text_paint");
  timing.committed();
  timing.dispose();
  timing.dispose();
  assert.equal(cancelled, 1);

  const h = harness();
  const active = h.start();
  active.paint("first_text_paint");
  active.committed();
  h.flushFrame();
  assert.deepEqual(phases(h.lines), ["first_text_paint"]);
});

test("reply end is recorded once per response, including out-of-order duplicates", () => {
  const h = harness();
  const timing = h.start();
  const first = event({ type: "assistant.response.settled", responseId: "one", turn: 1 });
  const second = event({ type: "assistant.response.settled", responseId: "two", turn: 2 });
  h.advance(100);
  timeRunEvent(timing, first);
  h.advance(200);
  timeRunEvent(timing, second);
  h.advance(500);
  timeRunEvent(timing, first);
  timeRunEvent(timing, second);
  assert.deepEqual(h.lines.map(({ phase, responseId, turn, sincePressMs }) =>
    [phase, responseId, turn, sincePressMs]), [
    ["reply_end", "one", 1, 100],
    ["reply_end", "two", 2, 300],
  ]);
});
