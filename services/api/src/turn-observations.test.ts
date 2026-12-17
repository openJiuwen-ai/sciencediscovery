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

/**
 * T05: a turn observation, and the moment it becomes citable.
 *
 * The invariant is one-directional. An unbound observation is never citable, no
 * matter how many times it was recorded; a bound one is citable only through the
 * case it was bound to. The cases below pin the edges that a naive implementation
 * gets wrong: a replayed turn duplicating its observation, a retried save binding
 * twice, and one turn's observation being moved to a second case.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { createTest } from "../../../test/support/tagged/compat.mjs";
import { observationId, TurnObservations } from "./turn-observations.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

async function withRoot(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(resolve(tmpdir(), "turn-observations-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const observation = (overrides: Partial<Parameters<TurnObservations["record"]>[0]> = {}) => ({
  scopeId: "project:p1", sessionId: "s1", runId: "run-1", turnId: "turn-1",
  summary: "去重后样本数减少，分组均值未变", ...overrides,
});

test("replaying a turn records one observation, not two", async () => {
  await withRoot(async (root) => {
    const store = new TurnObservations(root);
    const first = await store.record(observation());
    const replay = await store.record({ ...observation(), summary: "改写过的一句话" });
    // The observation stands for what happened once; a replay must not fork it.
    assert.equal(replay.id, first.id);
    assert.equal(replay.summary, "去重后样本数减少，分组均值未变");
    assert.equal((await store.list("project:p1")).length, 1);
  });
});

test("the id depends on the turn, so two turns of one run stay apart", async () => {
  await withRoot(async (root) => {
    const store = new TurnObservations(root);
    await store.record(observation({ turnId: "turn-1" }));
    await store.record(observation({ turnId: "turn-2" }));
    assert.equal((await store.list("project:p1")).length, 2);
    // The same turn in another scope is a different observation.
    await store.record(observation({ scopeId: "snapshot:op-1" }));
    assert.equal((await store.list("snapshot:op-1")).length, 1);
    assert.notEqual(observationId("project:p1", "s1", "run-1", "turn-1"),
      observationId("snapshot:op-1", "s1", "run-1", "turn-1"));
  });
});

test("saving a case binds that turn's observations and leaves the rest unbound", async () => {
  await withRoot(async (root) => {
    const store = new TurnObservations(root);
    await store.record(observation({ turnId: "turn-1" }));
    await store.record(observation({ turnId: "turn-2" }));

    assert.equal(await store.bind("project:p1", "run-1", "turn-1", "case-a"), 1);
    const bound = await store.list("project:p1", { caseId: "case-a" });
    assert.equal(bound.length, 1);
    assert.equal(bound[0]!.turnId, "turn-1");
    assert.ok(bound[0]!.boundAt);
    // The other turn is untouched, and still not citable.
    const unbound = await store.list("project:p1", { unboundOnly: true });
    assert.deepEqual(unbound.map((item) => item.turnId), ["turn-2"]);
  });
});

test("a retried save binds once, and a second case does not steal the first's link", async () => {
  await withRoot(async (root) => {
    const store = new TurnObservations(root);
    await store.record(observation());
    assert.equal(await store.bind("project:p1", "run-1", "turn-1", "case-a"), 1);
    // The same save retried is a no-op, not a second link.
    assert.equal(await store.bind("project:p1", "run-1", "turn-1", "case-a"), 0);
    // A different case saved from the same turn leaves the original binding alone:
    // moving it would silently rewrite which case the observation supports.
    assert.equal(await store.bind("project:p1", "run-1", "turn-1", "case-b"), 0);
    assert.equal((await store.list("project:p1", { caseId: "case-a" })).length, 1);
    assert.equal((await store.list("project:p1", { caseId: "case-b" })).length, 0);
  });
});

test("observations survive a restart and retire with their scope", async () => {
  await withRoot(async (root) => {
    const first = new TurnObservations(root);
    await first.record(observation());
    await first.bind("project:p1", "run-1", "turn-1", "case-a");

    // A fresh instance reads what the first one wrote, bindings included.
    const reopened = new TurnObservations(root);
    const listed = await reopened.list("project:p1");
    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.caseId, "case-a");

    await reopened.retire("project:p1");
    assert.deepEqual(await new TurnObservations(root).list("project:p1"), []);
  });
});

test("an observation of another scope is never bound by a save elsewhere", async () => {
  await withRoot(async (root) => {
    const store = new TurnObservations(root);
    await store.record(observation({ scopeId: "snapshot:op-1", sessionId: "s1" }));
    // Same run and turn, different scope: the save in project:p1 must not reach it.
    assert.equal(await store.bind("project:p1", "run-1", "turn-1", "case-a"), 0);
    assert.equal((await store.list("snapshot:op-1", { unboundOnly: true })).length, 1);
  });
});
