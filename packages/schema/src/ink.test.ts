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

import assert from "node:assert/strict";

import { createTest } from "../../../test/support/tagged/compat.mjs";
import { INK_MAX_POINTS_PER_STROKE, INK_MAX_STROKES, inkReadRequestIssues, type InkStroke } from "./ink.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

const stroke = (id: string, points = 3): InkStroke => ({
  id,
  pointerId: 1,
  pointerType: "pen",
  points: Array.from({ length: points }, (_, index) => [index, index, 0.5, 0, 0, index * 8] as InkStroke["points"][number]),
  t0: 1_700_000_000_000,
});

test("a request of strokes in Stevin's full shape passes", () => {
  assert.deepEqual(inkReadRequestIssues({ modelId: "m", source: { kind: "strokes", strokes: [stroke("s1"), stroke("s2")] } }), []);
  assert.deepEqual(inkReadRequestIssues({ items: true, modelId: "m", profile: "mathematics", source: { kind: "workspace-file", path: "sketches/a.PNG" } }), []);
});

test("the language is one of the interface's", () => {
  const source = { kind: "workspace-file", path: "a.png" };
  assert.deepEqual(inkReadRequestIssues({ language: "zh-CN", modelId: "m", source }), []);
  assert.deepEqual(inkReadRequestIssues({ language: "en", modelId: "m", source }), []);
  assert.deepEqual(inkReadRequestIssues({ language: "Klingon", modelId: "m", source }), ["language is one of zh-CN, en."]);
});

test("nothing drawn, a missing model and short points are refused in a sentence", () => {
  assert.deepEqual(inkReadRequestIssues({ modelId: "m", source: { kind: "strokes", strokes: [] } }), ["There is nothing drawn to read."]);
  assert.match(inkReadRequestIssues({ source: { kind: "strokes", strokes: [stroke("s")] } })[0]!, /modelId/);
  const short = { ...stroke("s"), points: [[1, 2, 0.5]] };
  assert.deepEqual(inkReadRequestIssues({ modelId: "m", source: { kind: "strokes", strokes: [short] } }), ["Every point is [x, y, pressure, tiltX, tiltY, dt]."]);
  assert.match(inkReadRequestIssues(null)[0]!, /JSON object/);
});

test("the stroke and point ceilings hold", () => {
  const many = Array.from({ length: INK_MAX_STROKES + 1 }, (_, index) => stroke(`s${index}`, 1));
  assert.match(inkReadRequestIssues({ modelId: "m", source: { kind: "strokes", strokes: many } }).join(" "), /At most 400 strokes/);
  const long = stroke("long", INK_MAX_POINTS_PER_STROKE + 1);
  assert.match(inkReadRequestIssues({ modelId: "m", source: { kind: "strokes", strokes: [long] } }).join(" "), /at most 4000 points/);
});

test("a workspace file must stay inside the workspace and be PNG or JPEG", () => {
  assert.match(inkReadRequestIssues({ modelId: "m", source: { kind: "workspace-file", path: "../secret.png" } })[0]!, /inside the session's workspace/);
  assert.match(inkReadRequestIssues({ modelId: "m", source: { kind: "workspace-file", path: "/etc/a.png" } })[0]!, /inside the session's workspace/);
  assert.deepEqual(inkReadRequestIssues({ modelId: "m", source: { kind: "workspace-file", path: "notes.pdf" } }), ["Only PNG and JPEG images can be read."]);
  assert.match(inkReadRequestIssues({ modelId: "m", profile: "Bad Profile", source: { kind: "workspace-file", path: "a.png" } })[0]!, /profile/);
});
