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
 * E04: round manifests travel with a package and are remapped onto local runs.
 *
 * A snapshot stays history-only. A writable copy revalidates local versions.
 * An older package without a handover remains explainable.
 */

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { rename, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import type { EvolveGoal } from "@sciencediscovery/schema";

import { exportEvolveRuns, restoreEvolveRuns } from "./package.js";
import { RoundCommitLog, type RoundManifestItem } from "./round-commit.js";
import {
  CountingRoundExecutor,
  ContinueRoundError,
  continueFromCommittedRound,
  writeRoundVersion,
  scopeCatalogFileKey,
  writeScopedRoundVersion,
  type ContinueItemSpec,
} from "./round-continue.js";
import { publishRoundManifest, readCommittedRoundManifest } from "./round-manifest.js";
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

async function seedPublishedRun(dataDir: string, store: EvolutionStore, runId: string, sessionId: string): Promise<void> {
  await store.initialize();
  await store.createRun({ goal: goal(), id: runId, sessionId, projectId: "project-1" });
  const accepted = await new RoundCommitLog(dataDir).accept(runId, {
    type: "round_completed", engineRound: 1, commitId: "c1",
  }, 4);
  assert.equal(accepted.accepted, true);
  if (!accepted.accepted) return;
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
  await store.finishRun(runId, "succeeded");
}

test("export carries a committed manifest and import remaps it onto the local run", async () => {
  const sourceDir = temporaryDataDir("round-package-export");
  const targetDir = temporaryDataDir("round-package-import");
  const source = new EvolutionStore(sourceDir);
  const target = new EvolutionStore(targetDir);
  try {
    await seedPublishedRun(sourceDir, source, "run-1", "session-source");
    await target.createRun({ goal: goal(), id: "run-1", sessionId: "occupied" });
    const packed = await exportEvolveRuns(source, ["session-source"]);
    assert.equal(packed.runs[0]?.handover?.manifests.length, 1);
    const restored = await restoreEvolveRuns(target, { projectId: "project-1", sessionId: "session-imported" }, { runs: packed.runs });
    assert.equal(restored.restored, 1);
    const localId = restored.runIds.get("run-1")!;
    assert.notEqual(localId, "run-1");
    const local = await readCommittedRoundManifest(targetDir, localId, 1, "c1");
    assert.equal(local?.runId, localId);
    assert.equal(await readCommittedRoundManifest(targetDir, "run-1", 1, "c1"), undefined);
    assert.equal((await target.readRun(localId))?.origin, "snapshot");
  } finally {
    await rm(sourceDir, { force: true, recursive: true });
    await rm(targetDir, { force: true, recursive: true });
  }
});

test("a snapshot cannot continue, and a writable copy revalidates local versions", async () => {
  const sourceDir = temporaryDataDir("round-package-copy-source");
  const snapshotDir = temporaryDataDir("round-package-snapshot");
  const copyDir = temporaryDataDir("round-package-copy");
  const source = new EvolutionStore(sourceDir);
  const snapshot = new EvolutionStore(snapshotDir);
  const copy = new EvolutionStore(copyDir);
  try {
    await seedPublishedRun(sourceDir, source, "run-1", "session-source");
    const packed = await exportEvolveRuns(source, ["session-source"]);

    const snapshotRestore = await restoreEvolveRuns(snapshot, { sessionId: "session-snap" }, { runs: packed.runs });
    const snapshotId = snapshotRestore.runIds.get("run-1")!;
    await assert.rejects(
      () => continueFromCommittedRound(snapshot, snapshotId, {
        requestId: "req-snap",
        sessionId: "session-snap",
        engineRound: 1,
        commitId: "c1",
        items: [spec("A"), spec("B"), spec("C")],
      }),
      (error: unknown) => error instanceof ContinueRoundError && error.statusCode === 409,
    );

    const copyRestore = await restoreEvolveRuns(
      copy,
      { sessionId: "session-copy", projectId: "project-copy", writableCopy: true },
      { runs: packed.runs },
    );
    const copyId = copyRestore.runIds.get("run-1")!;
    assert.equal((await copy.readRun(copyId))?.origin, undefined);
    const copyScope = (await copy.readRun(copyId))!.researchScopeId!;
    const borrowed = new CountingRoundExecutor(copyDir);
    const refusedReuse = await continueFromCommittedRound(copy, copyId, {
      requestId: "req-copy-borrow",
      sessionId: "session-copy",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("B"), spec("C")],
    }, { executor: borrowed });
    assert.deepEqual(refusedReuse.reused, []);
    await writeScopedRoundVersion(copyDir, copyScope, { versionId: "ver-a", sha256: "hash-a" });
    await writeScopedRoundVersion(copyDir, copyScope, { versionId: "ver-b", sha256: "hash-b" });
    const executor = new CountingRoundExecutor(copyDir);
    const continued = await continueFromCommittedRound(copy, copyId, {
      requestId: "req-copy",
      sessionId: "session-copy",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("B"), spec("C")],
    }, { executor });
    assert.equal(executor.count("A"), 0);
    assert.equal(executor.count("B"), 0);
    assert.equal(executor.count("C"), 1);
    assert.equal(continued.childRun.sessionId, "session-copy");

    const missingLocal = new EvolutionStore(temporaryDataDir("round-package-missing-local"));
    const missingDir = missingLocal.dataDir;
    try {
      const restored = await restoreEvolveRuns(missingLocal, { sessionId: "session-copy-2", writableCopy: true }, { runs: packed.runs });
      const missingId = restored.runIds.get("run-1")!;
      const missingExecutor = new CountingRoundExecutor(missingDir);
      const recomputed = await continueFromCommittedRound(missingLocal, missingId, {
        requestId: "req-missing-local",
        sessionId: "session-copy-2",
        engineRound: 1,
        commitId: "c1",
        items: [spec("A"), spec("B")],
      }, { executor: missingExecutor });
      assert.deepEqual(recomputed.recomputed, ["A", "B"]);
      assert.equal(missingExecutor.count("A"), 1);
      assert.equal(missingExecutor.count("B"), 1);
    } finally {
      await rm(missingDir, { force: true, recursive: true });
    }
  } finally {
    await rm(sourceDir, { force: true, recursive: true });
    await rm(snapshotDir, { force: true, recursive: true });
    await rm(copyDir, { force: true, recursive: true });
  }
});

test("an old package and a missing committed file stay explainable", async () => {
  const sourceDir = temporaryDataDir("round-package-missing-source");
  const targetDir = temporaryDataDir("round-package-missing-target");
  const source = new EvolutionStore(sourceDir);
  const target = new EvolutionStore(targetDir);
  try {
    await seedPublishedRun(sourceDir, source, "run-1", "session-source");
    await writeFile(resolve(sourceDir, "evolution", "runs", "run-1", "round-manifests", "1-c1.json"), "{", "utf8");
    const packed = await exportEvolveRuns(source, ["session-source"]);
    assert.equal(packed.omissions.some((line) => line.includes("missing or unreadable")), true);

    const old = await restoreEvolveRuns(target, { sessionId: "session-old" }, {
      runs: [{ run: packed.runs[0]!.run, events: packed.runs[0]!.events }],
    });
    assert.equal(old.restored, 1);
    assert.equal(old.omissions.some((line) => line.includes("history view only")), true);
    assert.equal(await readCommittedRoundManifest(targetDir, "run-1", 1, "c1"), undefined);
  } finally {
    await rm(sourceDir, { force: true, recursive: true });
    await rm(targetDir, { force: true, recursive: true });
  }
});

test("a missing target catalog cannot fall back to global versions", async () => {
  const sourceDir = temporaryDataDir("round-package-lost-catalog-source");
  const copyDir = temporaryDataDir("round-package-lost-catalog-copy");
  const source = new EvolutionStore(sourceDir);
  const copy = new EvolutionStore(copyDir);
  try {
    await seedPublishedRun(sourceDir, source, "run-1", "session-source");
    const packed = await exportEvolveRuns(source, ["session-source"]);
    const restored = await restoreEvolveRuns(
      copy,
      { sessionId: "session-copy", projectId: "project-copy", writableCopy: true },
      { runs: packed.runs },
    );
    const copyId = restored.runIds.get("run-1")!;
    const copyScope = (await copy.readRun(copyId))!.researchScopeId!;
    await writeRoundVersion(copyDir, { versionId: "ver-a", sha256: "hash-a" });
    await writeRoundVersion(copyDir, { versionId: "ver-b", sha256: "hash-b" });
    await rm(resolve(copyDir, "evolution", "round-versions", `${scopeCatalogFileKey(copyScope)}.json`), { force: true });
    const executor = new CountingRoundExecutor(copyDir);
    const continued = await continueFromCommittedRound(copy, copyId, {
      requestId: "req-lost-catalog",
      sessionId: "session-copy",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("B"), spec("C")],
    }, { executor });
    assert.deepEqual(continued.reused, []);
    assert.equal(executor.count("A"), 1);
    assert.equal(executor.count("B"), 1);
  } finally {
    await rm(sourceDir, { force: true, recursive: true });
    await rm(copyDir, { force: true, recursive: true });
  }
});

test("a read-only import into the original project leaves that project's reuse", async () => {
  const dataDir = temporaryDataDir("round-package-readonly-same-project");
  const store = new EvolutionStore(dataDir);
  try {
    await seedPublishedRun(dataDir, store, "run-1", "session-source");
    const request = {
      requestId: "req-before-import",
      sessionId: "session-source",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("B"), spec("C")],
    };
    const before = await continueFromCommittedRound(store, "run-1", request, {
      executor: new CountingRoundExecutor(dataDir),
    });
    assert.deepEqual(before.reused, ["A", "B"]);
    const packed = await exportEvolveRuns(store, ["session-source"]);
    await restoreEvolveRuns(store, { sessionId: "session-view", projectId: "project-1", writableCopy: false }, { runs: packed.runs });
    const after = await continueFromCommittedRound(store, "run-1", { ...request, requestId: "req-after-import" }, {
      executor: new CountingRoundExecutor(dataDir),
    });
    assert.deepEqual(after.reused, ["A", "B"]);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("losing the entire scoped version directory cannot reuse global versions", async () => {
  const sourceDir = temporaryDataDir("round-package-lost-dir-source");
  const copyDir = temporaryDataDir("round-package-lost-dir-copy");
  const source = new EvolutionStore(sourceDir);
  const copy = new EvolutionStore(copyDir);
  try {
    await seedPublishedRun(sourceDir, source, "run-1", "session-source");
    const packed = await exportEvolveRuns(source, ["session-source"]);
    const restored = await restoreEvolveRuns(
      copy,
      { sessionId: "session-copy", projectId: "project-copy", writableCopy: true },
      { runs: packed.runs },
    );
    const copyId = restored.runIds.get("run-1")!;
    await writeRoundVersion(copyDir, { versionId: "ver-a", sha256: "hash-a" });
    await writeRoundVersion(copyDir, { versionId: "ver-b", sha256: "hash-b" });
    await rename(resolve(copyDir, "evolution", "round-versions"), resolve(copyDir, "evolution", "saved-directory"));
    const executor = new CountingRoundExecutor();
    const continued = await continueFromCommittedRound(copy, copyId, {
      requestId: "req-lost-dir",
      sessionId: "session-copy",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("B"), spec("C")],
    }, { executor });
    assert.deepEqual(continued.reused, []);
    assert.equal(executor.count("A"), 1);
    assert.equal(executor.count("B"), 1);
  } finally {
    await rm(sourceDir, { force: true, recursive: true });
    await rm(copyDir, { force: true, recursive: true });
  }
});

test("a successful local recompute after a missing catalog is reusable on the next round", async () => {
  const sourceDir = temporaryDataDir("round-package-recompute-source");
  const copyDir = temporaryDataDir("round-package-recompute-copy");
  const source = new EvolutionStore(sourceDir);
  const copy = new EvolutionStore(copyDir);
  try {
    await seedPublishedRun(sourceDir, source, "run-1", "session-source");
    const packed = await exportEvolveRuns(source, ["session-source"]);
    const restored = await restoreEvolveRuns(
      copy,
      { sessionId: "session-copy", projectId: "project-copy", writableCopy: true },
      { runs: packed.runs },
    );
    const copyId = restored.runIds.get("run-1")!;
    const copyScope = (await copy.readRun(copyId))!.researchScopeId!;
    await rm(resolve(copyDir, "evolution", "round-versions", `${scopeCatalogFileKey(copyScope)}.json`), { force: true });
    const first = await continueFromCommittedRound(copy, copyId, {
      requestId: "req-recompute-first",
      sessionId: "session-copy",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("B"), spec("C")],
    }, { executor: new CountingRoundExecutor() });
    assert.deepEqual(first.reused, []);
    const next = await continueFromCommittedRound(copy, first.childRun.id, {
      requestId: "req-recompute-second",
      sessionId: "session-copy",
      engineRound: 1,
      commitId: "c-req-recompute-first",
      items: [spec("A"), spec("B"), spec("C")],
    }, { executor: new CountingRoundExecutor() });
    assert.deepEqual(next.executionCounts, { A: 0, B: 0, C: 0 });
    assert.deepEqual(next.reused, ["A", "B", "C"]);
  } finally {
    await rm(sourceDir, { force: true, recursive: true });
    await rm(copyDir, { force: true, recursive: true });
  }
});

test("creating a same-project writable copy leaves the original run reusable", async () => {
  const dataDir = temporaryDataDir("round-package-same-project-copy");
  const store = new EvolutionStore(dataDir);
  try {
    await seedPublishedRun(dataDir, store, "run-1", "session-source");
    const request = {
      requestId: "req-before-copy",
      sessionId: "session-source",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("B"), spec("C")],
    };
    const before = await continueFromCommittedRound(store, "run-1", request, {
      executor: new CountingRoundExecutor(dataDir),
    });
    assert.deepEqual(before.reused, ["A", "B"]);
    const packed = await exportEvolveRuns(store, ["session-source"]);
    await restoreEvolveRuns(store, {
      sessionId: "session-copy",
      projectId: "project-1",
      writableCopy: true,
      researchScopeId: "snapshot:copy-1",
    }, { runs: packed.runs });
    const after = await continueFromCommittedRound(store, "run-1", { ...request, requestId: "req-after-copy" }, {
      executor: new CountingRoundExecutor(dataDir),
    });
    assert.deepEqual(after.reused, ["A", "B"]);
    assert.equal((await store.readRun(before.childRun.id))?.researchScopeId, "project:project-1");
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("two same-project writable copies verify versions independently and survive restart", async () => {
  const sourceDir = temporaryDataDir("round-package-sibling-source");
  const copyDir = temporaryDataDir("round-package-sibling-copy");
  const source = new EvolutionStore(sourceDir);
  try {
    await seedPublishedRun(sourceDir, source, "run-1", "session-source");
    const packed = await exportEvolveRuns(source, ["session-source"]);
    const firstStore = new EvolutionStore(copyDir);
    const first = await restoreEvolveRuns(firstStore, {
      sessionId: "session-op1",
      projectId: "project-2",
      writableCopy: true,
      researchScopeId: "snapshot:op1",
    }, { runs: packed.runs });
    const second = await restoreEvolveRuns(firstStore, {
      sessionId: "session-op2",
      projectId: "project-2",
      writableCopy: true,
      researchScopeId: "snapshot:op2",
    }, { runs: packed.runs });
    const firstId = first.runIds.get("run-1")!;
    const secondId = second.runIds.get("run-1")!;
    const firstContinue = await continueFromCommittedRound(firstStore, firstId, {
      requestId: "req-op1",
      sessionId: "session-op1",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("B"), spec("C")],
    }, { executor: new CountingRoundExecutor() });
    assert.deepEqual(firstContinue.reused, []);
    const secondContinue = await continueFromCommittedRound(firstStore, secondId, {
      requestId: "req-op2",
      sessionId: "session-op2",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("B"), spec("C")],
    }, { executor: new CountingRoundExecutor() });
    assert.deepEqual(secondContinue.reused, []);
    assert.equal(firstContinue.childRun.researchScopeId, "snapshot:op1");
    assert.equal(secondContinue.childRun.researchScopeId, "snapshot:op2");

    const reopened = new EvolutionStore(copyDir);
    const firstNext = await continueFromCommittedRound(reopened, firstContinue.childRun.id, {
      requestId: "req-op1-next",
      sessionId: "session-op1",
      engineRound: 1,
      commitId: "c-req-op1",
      items: [spec("A"), spec("B"), spec("C")],
    }, { executor: new CountingRoundExecutor() });
    assert.deepEqual(firstNext.executionCounts, { A: 0, B: 0, C: 0 });

    await rm(resolve(copyDir, "evolution", "round-versions", `${scopeCatalogFileKey("snapshot:op1")}.json`), { force: true });
    const secondAfterDelete = await continueFromCommittedRound(reopened, secondContinue.childRun.id, {
      requestId: "req-op2-next",
      sessionId: "session-op2",
      engineRound: 1,
      commitId: "c-req-op2",
      items: [spec("A"), spec("B"), spec("C")],
    }, { executor: new CountingRoundExecutor() });
    assert.deepEqual(secondAfterDelete.executionCounts, { A: 0, B: 0, C: 0 });
  } finally {
    await rm(sourceDir, { force: true, recursive: true });
    await rm(copyDir, { force: true, recursive: true });
  }
});
