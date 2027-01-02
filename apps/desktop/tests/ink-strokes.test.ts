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

import { INK_MAX_POINTS_PER_STROKE, INK_MAX_STROKES, inkReadRequestIssues, type InkStroke } from "@sciencediscovery/schema";

import {
  MOUSE_PRESSURE,
  appendToDraft,
  beginStroke,
  dropWhenAttached,
  extendStroke,
  hasRoom,
  pressureOf,
  readingText,
  segments,
  strokesAt,
  undo,
  widthFor,
  type PointerSample,
} from "../src/app/ink-strokes.js";

const sample = (x: number, y: number, timeStamp: number, more: Partial<PointerSample> = {}): PointerSample => ({
  pointerId: 7, pointerType: "pen", pressure: 0.42, tiltX: 12.4, tiltY: -3.6, timeStamp, x, y, ...more,
});

test("a pen's samples become points in the reading library's full shape", () => {
  const live = beginStroke(sample(10.123, 20.456, 1000), "s1", 1_700_000_000_000);
  const { done, live: next } = extendStroke(live, [sample(12, 21, 1008.6), sample(15, 22, 1016, { pressure: 0.9 })], () => "unused");
  assert.deepEqual(done, []);
  assert.deepEqual(next.stroke, {
    id: "s1", pointerId: 7, pointerType: "pen", t0: 1_700_000_000_000,
    points: [[10.12, 20.46, 0.42, 12, -4, 0], [12, 21, 0.42, 12, -4, 9], [15, 22, 0.9, 12, -4, 16]],
  });
  assert.deepEqual(inkReadRequestIssues({ modelId: "m", source: { kind: "strokes", strokes: [next.stroke] } }), []);
});

test("a mouse draws at half pressure, and a pressed pen that reports none is not a hairline", () => {
  assert.equal(pressureOf({ pointerType: "mouse", pressure: 1 }), MOUSE_PRESSURE);
  assert.equal(pressureOf({ pointerType: "touch", pressure: 0 }), MOUSE_PRESSURE);
  assert.equal(pressureOf({ pointerType: "pen", pressure: 0.12345 }), 0.123);
  assert.equal(pressureOf({ pointerType: "pen", pressure: 3 }), 1);
});

test("a long stroke is cut at the ceiling and continues from its last point", () => {
  let ids = 1;
  let live = beginStroke(sample(0, 0, 0), "s0", 5000);
  const samples = Array.from({ length: INK_MAX_POINTS_PER_STROKE + 10 }, (_, index) => sample(index + 1, 0, (index + 1) * 2));
  const { done, live: rest } = extendStroke(live, samples, () => `s${ids++}`);
  live = rest;
  assert.equal(done.length, 1);
  assert.equal(done[0]!.points.length, INK_MAX_POINTS_PER_STROKE);
  assert.equal(live.stroke.id, "s1");
  const last = done[0]!.points.at(-1)!;
  assert.deepEqual(live.stroke.points[0], [last[0], last[1], last[2], last[3], last[4], 0]);
  assert.equal(live.stroke.t0, 5000 + last[5]);
  assert.equal(live.stroke.points[1]![5], 2, "the continuation's dt counts from where it began");
});

test("undo takes the last stroke; the pad stops taking strokes before the server would refuse them", () => {
  const stroke = (id: string): InkStroke => ({ id, pointerId: 1, pointerType: "pen", points: [[0, 0, 0.5, 0, 0, 0]], t0: 0 });
  assert.deepEqual(undo([stroke("a"), stroke("b")]).map((entry) => entry.id), ["a"]);
  assert.deepEqual(undo([]), []);
  assert.equal(hasRoom([stroke("a")]), true);
  assert.equal(hasRoom(Array.from({ length: INK_MAX_STROKES }, (_, index) => stroke(`s${index}`))), false);
});

test("the pen is as wide as the library renders it, and a dot is drawn", () => {
  assert.equal(widthFor(1), 6);
  assert.ok(Math.abs(widthFor(0) - 2.4) < 1e-9);
  assert.deepEqual(segments({ id: "d", pointerId: 1, pointerType: "pen", points: [[3, 4, 1, 0, 0, 0]], t0: 0 }), [{ from: [3, 4], to: [3, 4], width: 6 }]);
  assert.equal(segments({ id: "l", pointerId: 1, pointerType: "pen", points: [[0, 0, 1, 0, 0, 0], [5, 0, 1, 0, 0, 1], [9, 0, 1, 0, 0, 2]], t0: 0 }).length, 2);
});

test("the eraser end takes the strokes it touches", () => {
  const line = (id: string, y: number): InkStroke => ({ id, pointerId: 1, pointerType: "pen", points: [[0, y, 0.5, 0, 0, 0], [100, y, 0.5, 0, 0, 5]], t0: 0 });
  assert.deepEqual(strokesAt([line("a", 10), line("b", 50)], 40, 12, 4), ["a"]);
  assert.deepEqual(strokesAt([line("a", 10), line("b", 50)], 40, 30, 4), []);
});

test("a reading is inserted after the draft, with its items only when kept", () => {
  assert.equal(appendToDraft("", "  $x$ "), "$x$");
  assert.equal(appendToDraft("Prove that\n", "$x > 0$"), "Prove that\n\n$x > 0$");
  assert.equal(appendToDraft("keep", "   "), "keep");
  const reading = { items: [{ kind: "claim", text: "x > 0 " }, { kind: "question", text: "Why?" }], kind: "expression", text: "$x > 0$" };
  assert.equal(readingText(reading), "$x > 0$");
  assert.equal(readingText(reading, { withItems: true }), "$x > 0$\n\n- Claim: x > 0\n- Question: Why?");
  assert.equal(readingText({ kind: "diagram", text: "A triangle ABC." }), "A triangle ABC.");
  assert.equal(readingText(reading, { body: "edited $y$" }), "edited $y$");
  // The message names a kind as the pad's list did, in the interface's language.
  const zh: Record<string, string> = { claim: "论断" };
  assert.equal(readingText(reading, { kindLabel: (kind) => zh[kind] ?? kind, withItems: true }), "$x > 0$\n\n- 论断: x > 0\n- question: Why?");
});

test("a drawing is dropped once its image is attached, and kept when the upload is refused or fails", async () => {
  const outcome = async (uploaded: void | Promise<boolean | void>) => {
    let dropped = false;
    dropWhenAttached(uploaded, () => { dropped = true; });
    await new Promise((done) => setTimeout(done, 0));
    return dropped;
  };
  assert.equal(await outcome(Promise.resolve(true)), true);
  assert.equal(await outcome(undefined), true, "an upload that does not say is taken at its word");
  assert.equal(await outcome(Promise.resolve(false)), false, "a refused upload leaves the drawing to insert again");
  assert.equal(await outcome(Promise.reject(new Error("network"))), false);
});
