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
 * V02: record what each current engine can honestly resume.
 *
 * Production engines stay history-view-only. The stub can continue from a
 * committed complete round. An interrupted continuation is not an exact
 * in-round resume.
 */

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";

import type { EvolveGoal } from "@sciencediscovery/schema";

import { ENGINE_ROUND_CAPABILITIES, RoundCommitLog, engineRoundCapability, type RoundManifestItem } from "./round-commit.js";
import {
  CountingRoundExecutor,
  ContinueRoundError,
  continueFromCommittedRound,
  writeRoundVersion,
  type ContinueItemSpec,
} from "./round-continue.js";
import { publishRoundManifest } from "./round-manifest.js";
import { EvolutionStore } from "./store.js";

function temporaryDataDir(name: string): string {
  return resolve(process.cwd(), ".tmp", `${name}-${Date.now()}-${process.pid}`);
}

function goal(engine?: string): EvolveGoal {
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
    ...(engine ? { engine } : {}),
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

function spec(itemId: string): ContinueItemSpec {
  return {
    itemId,
    inputDigest: `digest-${itemId}`,
    programVersion: "prog-1",
    modelVersion: "model-1",
    configDigest: "cfg-1",
    randomness: "seed-0",
    dependsOn: [],
  };
}

test("production engines cannot inherit or exact-resume; stub can continue a committed round", async () => {
  for (const algorithm of ["puct", "openevolve", "cdr"] as const) {
    const capability = engineRoundCapability(algorithm);
    assert.equal(capability.inheritCompletedRounds, false);
    assert.equal(capability.exactResume, false);
  }
  assert.equal(Object.keys(ENGINE_ROUND_CAPABILITIES).length, 3);

  const dataDir = temporaryDataDir("v02-resume");
  const store = new EvolutionStore(dataDir);
  try {
    await store.initialize();
    const stub = await store.createRun({ goal: goal("stub"), sessionId: "session-1", projectId: "project-1" });
    const accepted = await new RoundCommitLog(dataDir).accept(stub.id, {
      type: "round_completed", engineRound: 1, commitId: "c1",
    }, 4);
    assert.equal(accepted.accepted, true);
    if (!accepted.accepted) throw new Error("stub commit was not accepted");
    await writeRoundVersion(dataDir, { versionId: "ver-a", sha256: "hash-a" });
    const items: RoundManifestItem[] = [{ ...spec("A"), status: "completed", versionId: "ver-a", sha256: "hash-a" }];
    assert.equal((await publishRoundManifest(dataDir, accepted.commit, items, async (versionId) => (
      versionId === "ver-a" ? { versionId, sha256: "hash-a" } : undefined
    ))).published, true);
    await store.finishRun(stub.id, "succeeded");

    const continued = await continueFromCommittedRound(store, stub.id, {
      requestId: "v02-stub",
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("C")],
    }, { executor: new CountingRoundExecutor(dataDir) });
    assert.deepEqual(continued.reused, ["A"]);
    assert.equal(continued.executionCounts.C, 1);

    const production = await store.createRun({ goal: goal("puct"), sessionId: "session-1", projectId: "project-1" });
    await assert.rejects(
      () => continueFromCommittedRound(store, production.id, {
        requestId: "v02-puct",
        sessionId: "session-1",
        engineRound: 1,
        commitId: "c1",
        items: [spec("A")],
      }),
      (error: unknown) => error instanceof ContinueRoundError && error.code === "HISTORY_VIEW_ONLY",
    );

    await assert.rejects(() => continueFromCommittedRound(store, stub.id, {
      requestId: "v02-interrupt",
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("C")],
    }, {
      executor: { async execute() { throw new Error("interrupted"); } },
    }));
    await assert.rejects(
      () => continueFromCommittedRound(store, stub.id, {
        requestId: "v02-interrupt",
        sessionId: "session-1",
        engineRound: 1,
        commitId: "c1",
        items: [spec("A"), spec("C")],
      }, { executor: new CountingRoundExecutor(dataDir) }),
      (error: unknown) => error instanceof ContinueRoundError && error.statusCode === 409,
    );
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});
