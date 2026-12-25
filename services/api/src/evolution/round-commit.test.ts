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
 * E01: a compute-round commit is its own record.
 *
 * Message turns, a finished run, and the event watermark must not create one.
 * A replay or an out-of-order round must not add another.
 */

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";

import type { EvolveEventRecord, EvolveGoal } from "@sciencediscovery/schema";

import {
  classifyProgress,
  engineRoundCapability,
  ENGINE_ROUND_CAPABILITIES,
  ROUND_MANIFEST_FORMAT,
  RoundCommitLog,
  roundEventDigest,
} from "./round-commit.js";
import { EvolutionStore, makeEventRecords } from "./store.js";

function temporaryDataDir(name: string): string {
  return resolve(process.cwd(), ".tmp", `${name}-${Date.now()}-${process.pid}`);
}

function goal(): EvolveGoal {
  return {
    algorithm: "puct",
    baselineProgramCas: "sha256:baseline",
    budget: {
      candidateTimeoutSeconds: 60,
      expansions: 6,
      maxCostCents: 500,
      maxSeconds: 1800,
      maxTokens: 200_000,
      maxTokensPerCall: 16_000,
      workers: 1,
    },
    frozen: ["score.py"],
    modelId: "model-1",
    scorecard: {
      aggregate: "weighted_sum",
      confirmedAt: "2026-08-19T00:00:00.000Z",
      confirmedBy: "tester",
      constraints: [],
      criteria: [],
      derivedFrom: { draftRunId: "draft-1", statement: "Push the accuracy up" },
      hash: "sha256:card",
      schemaVersion: 1,
      solvedThreshold: 0.999,
    },
    schemaVersion: 2,
    statement: "Push the accuracy up",
    target: { entrypoint: "classify.py", kind: "program", programId: "p1" },
  };
}

test("message rounds, whole runs and the event watermark stay distinct from a compute round", () => {
  assert.equal(classifyProgress({ type: "observe_turn" }), "message");
  assert.equal(classifyProgress({ kind: "message" }), "message");
  assert.equal(classifyProgress({ type: "round_completed" }), "compute");
  assert.equal(classifyProgress({ type: "search_finished" }), "run");
  assert.equal(classifyProgress({ type: "lastSeq" }), undefined);
  assert.equal(ROUND_MANIFEST_FORMAT, "sd-evolve-round-v1");
});

test("current engines cannot inherit a completed round", () => {
  for (const algorithm of ["puct", "openevolve", "cdr"] as const) {
    const capability = engineRoundCapability(algorithm);
    assert.equal(capability.emitsRoundCompleted, false);
    assert.equal(capability.inheritCompletedRounds, false);
    assert.equal(capability.exactResume, false);
    assert.match(capability.reason, /round_completed/);
  }
  assert.equal(Object.keys(ENGINE_ROUND_CAPABILITIES).length, 3);
});

test("only a complete round_completed event creates a commit", async () => {
  const dataDir = temporaryDataDir("round-commit-accept");
  const store = new EvolutionStore(dataDir);
  const log = new RoundCommitLog(dataDir);
  try {
    await store.initialize();
    const run = await store.createRun({ goal: goal(), sessionId: "s1" });

    const message = await log.accept(run.id, { type: "observe_turn", turnId: "t1" }, 1);
    assert.equal(message.accepted, false);
    const finished = await log.acceptRecord(run.id, {
      createdAt: "2026-12-19T00:00:00.000Z",
      event: { type: "search_finished", status: "succeeded", candidates: 1, bestNodeIndex: 0 },
      sequence: 2,
    });
    assert.equal(finished.accepted, false);
    const incomplete = await log.accept(run.id, { type: "round_completed", engineRound: 1 }, 3);
    assert.equal(incomplete.accepted, false);
    assert.equal((await log.read(run.id)).length, 0);

    const firstEvent = { type: "round_completed", engineRound: 1, commitId: "c1" };
    const first = await log.accept(run.id, firstEvent, 4);
    assert.equal(first.accepted, true);
    const last = await log.lastComplete(run.id);
    assert.equal(last?.runId, run.id);
    assert.equal(last?.engineRound, 1);
    assert.equal(last?.commitId, "c1");
    assert.equal(last?.endSequence, 4);
    assert.equal(last?.eventDigest, roundEventDigest(firstEvent));
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("duplicate and out-of-order events do not add a commit", async () => {
  const dataDir = temporaryDataDir("round-commit-dedup");
  const store = new EvolutionStore(dataDir);
  const log = new RoundCommitLog(dataDir);
  try {
    await store.initialize();
    const run = await store.createRun({ goal: goal(), sessionId: "s1" });

    const late = await log.accept(run.id, { type: "round_completed", engineRound: 2, commitId: "c2" }, 8);
    assert.equal(late.accepted, false);
    assert.equal(late.reason, "out-of-order round commit");

    const first = await log.accept(run.id, { type: "round_completed", engineRound: 1, commitId: "c1" }, 4);
    assert.equal(first.accepted, true);
    const replay = await log.accept(run.id, { type: "round_completed", engineRound: 1, commitId: "c1" }, 4);
    assert.equal(replay.accepted, false);
    const sameRound = await log.accept(run.id, { type: "round_completed", engineRound: 1, commitId: "c1b" }, 5);
    assert.equal(sameRound.accepted, false);
    assert.equal((await log.read(run.id)).length, 1);

    const second = await log.accept(run.id, { type: "round_completed", engineRound: 2, commitId: "c2" }, 8);
    assert.equal(second.accepted, true);
    assert.equal((await log.read(run.id)).length, 2);

    const reopened = new RoundCommitLog(dataDir);
    assert.deepEqual((await reopened.read(run.id)).map((item) => item.commitId), ["c1", "c2"]);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("concurrent commits of the same round accept only once", async () => {
  const dataDir = temporaryDataDir("round-commit-parallel");
  const store = new EvolutionStore(dataDir);
  try {
    await store.initialize();
    const run = await store.createRun({ goal: goal(), sessionId: "s1" });
    for (const same of [true, false]) {
      const log = new RoundCommitLog(dataDir);
      const jobs = await Promise.all(Array.from({ length: 8 }, (_, index) =>
        log.accept(run.id, {
          type: "round_completed",
          engineRound: same ? 1 : 2,
          commitId: same ? "c1" : `c${index}`,
        }, same ? 1 : 2)));
      const accepted = jobs.filter((item) => item.accepted);
      assert.equal(accepted.length, 1);
      const disk = await new RoundCommitLog(dataDir).read(run.id);
      assert.equal(disk.at(-1)?.commitId, accepted[0]?.commit.commitId);
    }
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("appending a round_completed event does not finish the run", async () => {
  const dataDir = temporaryDataDir("round-commit-event");
  const store = new EvolutionStore(dataDir);
  try {
    await store.initialize();
    const run = await store.createRun({ goal: goal(), sessionId: "s1" });
    const records: EvolveEventRecord[] = makeEventRecords([
      { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
      { commitId: "c1", engineRound: 1, type: "round_completed" },
    ], 1);
    const appended = await store.appendEvents(run.id, records);
    assert.equal(appended.lastSeq, 2);
    const current = await store.readRun(run.id);
    assert.equal(current?.status, "pending");
    assert.equal(current?.lastSeq, 2);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});
