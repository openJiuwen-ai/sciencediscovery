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

import { evolveDroppedNotice } from "../src/evolve/status.js";
import { TEXT } from "../src/text.js";

const t = TEXT.evolve;

test("a run that lost expansions says how many, and why", () => {
  // #1669: the card used to show only 搜索或评估失败, or nothing at all when the
  // run succeeded on half its budget.
  const notice = evolveDroppedNotice({ droppedExpansions: 4, bestNodeIndex: 2 });
  assert.equal(notice, t.droppedExpansions(4));
  assert.ok(notice?.includes("4"));
  assert.ok(notice?.includes("422"), "the provider reason is named, not just a count");
});

test("one lost expansion reads as one, not as a count", () => {
  assert.equal(evolveDroppedNotice({ droppedExpansions: 1, bestNodeIndex: 0 }), t.droppedExpansions(1));
});

test("a run that lost nothing gets no notice", () => {
  assert.equal(evolveDroppedNotice({}), undefined);
  assert.equal(evolveDroppedNotice({ droppedExpansions: 0 }), undefined);
});

test("a run where every expansion was lost says why, and claims no score", () => {
  // The failure reason and the count are two facts; the card shows both. A run
  // with no scored node must not promise a score, whatever its terminal status.
  const notice = evolveDroppedNotice({ droppedExpansions: 8 });
  assert.equal(notice, t.droppedExpansionsFailed(8));
  assert.ok(notice?.includes("8"));
  assert.equal(notice?.includes("score"), false, "a failed run must not promise a score");
  assert.notEqual(notice, t.droppedExpansions(8));
});


test("the terminal status is irrelevant without a winner: no score is claimed", () => {
  // `bestNodeIndex` is the record's "a winner was named" flag — PUCT ties the
  // two — so the sentence follows it rather than `status`. Every terminal status
  // is tried here, so the choice cannot quietly go back to reading the status.
  for (const status of ["succeeded", "failed", "stopped", "budget_exhausted"] as const) {
    assert.equal(
      evolveDroppedNotice({ droppedExpansions: 2, status }),
      t.droppedExpansionsFailed(2),
      `${status} without a winner must not promise a score`,
    );
  }
  assert.equal(evolveDroppedNotice({ droppedExpansions: 2, bestNodeIndex: 0 }), t.droppedExpansions(2));
});
