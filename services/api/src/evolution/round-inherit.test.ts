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
 * E05: inheritance is accepted only by executor-side counts.
 *
 * After A and B finish and stay unchanged, a continuation may execute C once.
 * Disabling retrieval, reopening the store, and importing a writable copy must
 * keep the same counts. A crash before the child receipt is written can only
 * see the previous complete parent manifest.
 */

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import type { EvolveGoal } from "@sciencediscovery/schema";

import { exportEvolveRuns, restoreEvolveRuns } from "./package.js";
import { RoundCommitLog, type RoundManifestItem } from "./round-commit.js";
import {
  CountingRoundExecutor,
  continueFromCommittedRound,
  writeRoundVersion,
  writeScopedRoundVersion,
  type ContinueItemSpec,
} from "./round-continue.js";
import { publishRoundManifest, readLastCompleteManifest } from "./round-manifest.js";
import { EvolutionStore } from "./store.js";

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
    engine: "stub",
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

function publishedItem(itemId: string, versionId: string, sha256: string): RoundManifestItem {
  return { ...spec(itemId), status: "completed", versionId, sha256 };
}

async function seedRoundOne(dataDir: string, store: EvolutionStore, sessionId: string): Promise<string> {
  await store.initialize();
  const run = await store.createRun({ goal: goal(), sessionId, projectId: "project-1" });
  const accepted = await new RoundCommitLog(dataDir).accept(run.id, {
    type: "round_completed", engineRound: 1, commitId: "c1",
  }, 4);
  assert.equal(accepted.accepted, true);
  if (!accepted.accepted) throw new Error("round one was not accepted");
  await writeRoundVersion(dataDir, { versionId: "ver-a", sha256: "hash-a" });
  await writeRoundVersion(dataDir, { versionId: "ver-b", sha256: "hash-b" });
  const published = await publishRoundManifest(dataDir, accepted.commit, [
    publishedItem("A", "ver-a", "hash-a"),
    publishedItem("B", "ver-b", "hash-b"),
  ], async (versionId) => {
    if (versionId === "ver-a") return { versionId, sha256: "hash-a" };
    if (versionId === "ver-b") return { versionId, sha256: "hash-b" };
    return undefined;
  });
  assert.equal(published.published, true);
  await store.finishRun(run.id, "succeeded");
  return run.id;
}

async function continueAbc(
  store: EvolutionStore,
  parentRunId: string,
  sessionId: string,
  requestId: string,
  retrievalEnabled: boolean,
) {
  const executor = new CountingRoundExecutor(store.dataDir);
  const result = await continueFromCommittedRound(store, parentRunId, {
    requestId,
    sessionId,
    engineRound: 1,
    commitId: "c1",
    retrievalEnabled,
    items: [spec("A"), spec("B"), spec("C")],
  }, { executor });
  return { executor, result };
}

test("A and B stay at 0 new executions and C runs once, including after retrieval is disabled", async () => {
  const dataDir = temporaryDataDir("round-inherit-counts");
  const store = new EvolutionStore(dataDir);
  try {
    const parentId = await seedRoundOne(dataDir, store, "session-1");
    const enabled = await continueAbc(store, parentId, "session-1", "req-e05-on", true);
    assert.equal(enabled.executor.count("A"), 0);
    assert.equal(enabled.executor.count("B"), 0);
    assert.equal(enabled.executor.count("C"), 1);

    const disabled = await continueAbc(store, parentId, "session-1", "req-e05-off", false);
    assert.equal(disabled.result.retrievalEnabled, false);
    assert.equal(disabled.executor.count("A"), 0);
    assert.equal(disabled.executor.count("B"), 0);
    assert.equal(disabled.executor.count("C"), 1);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a cold reopen of the same data directory keeps the inheritance counts", async () => {
  const dataDir = temporaryDataDir("round-inherit-cold");
  try {
    const first = new EvolutionStore(dataDir);
    const parentId = await seedRoundOne(dataDir, first, "session-1");
    const reopened = new EvolutionStore(dataDir);
    const continued = await continueAbc(reopened, parentId, "session-1", "req-e05-cold", false);
    assert.equal(continued.executor.count("A"), 0);
    assert.equal(continued.executor.count("B"), 0);
    assert.equal(continued.executor.count("C"), 1);
    assert.equal((await readLastCompleteManifest(dataDir, parentId))?.commitId, "c1");
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a writable imported copy keeps the same counts after retrieval is disabled", async () => {
  const sourceDir = temporaryDataDir("round-inherit-copy-source");
  const copyDir = temporaryDataDir("round-inherit-copy-target");
  const source = new EvolutionStore(sourceDir);
  const copy = new EvolutionStore(copyDir);
  try {
    const parentId = await seedRoundOne(sourceDir, source, "session-source");
    const packed = await exportEvolveRuns(source, ["session-source"]);
    const restored = await restoreEvolveRuns(
      copy,
      { sessionId: "session-copy", projectId: "project-copy", writableCopy: true },
      { runs: packed.runs },
    );
    const localId = restored.runIds.get(parentId)!;
    const copyScope = (await copy.readRun(localId))!.researchScopeId!;
    const blocked = await continueAbc(copy, localId, "session-copy", "req-e05-copy-missing", false);
    assert.deepEqual(blocked.result.reused, []);
    assert.equal(blocked.executor.count("A"), 1);
    assert.equal(blocked.executor.count("B"), 1);

    await writeScopedRoundVersion(copyDir, copyScope, { versionId: "ver-a", sha256: "hash-a" });
    await writeScopedRoundVersion(copyDir, copyScope, { versionId: "ver-b", sha256: "hash-b" });
    const continued = await continueAbc(copy, localId, "session-copy", "req-e05-copy", false);
    assert.equal(continued.executor.count("A"), 0);
    assert.equal(continued.executor.count("B"), 0);
    assert.equal(continued.executor.count("C"), 1);
    assert.equal(continued.result.childRun.sessionId, "session-copy");
  } finally {
    await rm(sourceDir, { force: true, recursive: true });
    await rm(copyDir, { force: true, recursive: true });
  }
});

test("an unpublished leftover round cannot replace the last complete parent", async () => {
  const dataDir = temporaryDataDir("round-inherit-recover");
  const store = new EvolutionStore(dataDir);
  try {
    const parentId = await seedRoundOne(dataDir, store, "session-1");
    const leftoverDir = resolve(dataDir, "evolution", "runs", parentId, "round-manifests");
    await mkdir(leftoverDir, { recursive: true });
    await writeFile(resolve(leftoverDir, "2-c2.json"), "{", "utf8");
    const continued = await continueAbc(store, parentId, "session-1", "req-e05-recover", false);
    assert.equal(continued.executor.count("A"), 0);
    assert.equal(continued.executor.count("B"), 0);
    assert.equal(continued.executor.count("C"), 1);
    assert.equal((await readLastCompleteManifest(dataDir, parentId))?.commitId, "c1");
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});
