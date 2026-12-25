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
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import type { EvolveEventRecord } from "@sciencediscovery/schema";

import { createEvolveEventMerger } from "../src/evolve/event-merge.js";

function record(sequence: number): EvolveEventRecord {
  return {
    createdAt: "2026-12-22T00:00:00.000Z",
    event: { baselineScore: 0.2, nodeIndex: 0, type: "seeded" },
    sequence,
  };
}

test("the merger applies HTTP then SSE in order and ignores a repeated prefix", () => {
  const merger = createEvolveEventMerger();
  assert.deepEqual(merger.ingest([record(1)]).map((item) => item.sequence), [1]);
  assert.equal(merger.folded, 1);
  assert.deepEqual(merger.ingest([record(2)]).map((item) => item.sequence), [2]);
  assert.deepEqual(merger.ingest([record(1), record(2)]).map((item) => item.sequence), []);
  assert.equal(merger.folded, 2);
});

test("the merger holds a later sequence until the gap is filled", () => {
  const merger = createEvolveEventMerger();
  assert.deepEqual(merger.ingest([record(2)]).map((item) => item.sequence), []);
  assert.equal(merger.folded, 0);
  assert.deepEqual(merger.ingest([record(1)]).map((item) => item.sequence), [1, 2]);
  assert.equal(merger.folded, 2);
});

test("the merger keeps an out-of-order burst pending until every earlier sequence arrives", () => {
  const merger = createEvolveEventMerger();
  assert.deepEqual(merger.ingest([record(3), record(2)]).map((item) => item.sequence), []);
  assert.equal(merger.folded, 0);
  assert.deepEqual(merger.ingest([record(1)]).map((item) => item.sequence), [1, 2, 3]);
});

test("reset starts a new run from sequence zero", () => {
  const merger = createEvolveEventMerger();
  merger.ingest([record(1), record(2)]);
  merger.reset();
  assert.equal(merger.folded, 0);
  assert.equal(merger.hasGap, false);
  assert.deepEqual(merger.ingest([record(1)]).map((item) => item.sequence), [1]);
});

test("the merger reports a gap until the missing sequence arrives", () => {
  const merger = createEvolveEventMerger();
  merger.ingest([record(1)]);
  assert.equal(merger.hasGap, false);
  merger.ingest([record(3), record(3)]);
  assert.equal(merger.hasGap, true);
  assert.equal(merger.folded, 1);
  merger.ingest([record(2)]);
  assert.equal(merger.hasGap, false);
  assert.equal(merger.folded, 3);
});
