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
 * E02: a round manifest is reusable only after its references resolve.
 *
 * A succeeded status without a published version is not enough. A crash before
 * the last-complete pointer moves leaves the previous complete manifest.
 */

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import type { EvolveGoal } from "@sciencediscovery/schema";

import { RoundCommitLog, type RoundManifestItem } from "./round-commit.js";
import {
  publishRoundManifest,
  readLastCompleteManifest,
  readLastReusableManifest,
  reusableItemIds,
} from "./round-manifest.js";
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

function item(itemId: string, versionId: string, sha256: string): RoundManifestItem {
  return {
    itemId,
    inputDigest: `digest-${itemId}`,
    programVersion: "prog-1",
    modelVersion: "model-1",
    configDigest: "cfg-1",
    randomness: "seed-0",
    status: "completed",
    versionId,
    sha256,
    dependsOn: [],
  };
}

test("a completed item is reusable only when its published version still resolves", async () => {
  const dataDir = temporaryDataDir("round-manifest-publish");
  const store = new EvolutionStore(dataDir);
  try {
    await store.initialize();
    const run = await store.createRun({ goal: goal(), sessionId: "s1" });
    const accepted = await new RoundCommitLog(dataDir).accept(run.id, {
      type: "round_completed", engineRound: 1, commitId: "c1",
    }, 4);
    assert.equal(accepted.accepted, true);
    if (!accepted.accepted) return;

    const versions = new Map([["ver-a", "hash-a"], ["ver-b", "hash-b"]]);
    const published = await publishRoundManifest(dataDir, accepted.commit, [
      item("A", "ver-a", "hash-a"),
      item("B", "ver-b", "wrong"),
    ], async (versionId) => {
      const sha256 = versions.get(versionId);
      return sha256 ? { versionId, sha256 } : undefined;
    });
    assert.equal(published.published, true);
    assert.deepEqual(reusableItemIds(published.manifest), ["A"]);
    assert.equal(published.manifest?.missing[0]?.itemId, "B");

    const last = await readLastCompleteManifest(dataDir, run.id);
    assert.equal(last?.commitId, "c1");
    assert.deepEqual(reusableItemIds(last), ["A"]);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("an unpublished commit cannot become the last complete manifest", async () => {
  const dataDir = temporaryDataDir("round-manifest-reject");
  const store = new EvolutionStore(dataDir);
  try {
    await store.initialize();
    const run = await store.createRun({ goal: goal(), sessionId: "s1" });
    const refused = await publishRoundManifest(dataDir, {
      runId: run.id, engineRound: 1, commitId: "c1", endSequence: 4,
    }, [item("A", "ver-a", "hash-a")], async () => ({ versionId: "ver-a", sha256: "hash-a" }));
    assert.equal(refused.published, false);
    assert.equal(await readLastCompleteManifest(dataDir, run.id), undefined);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a crash before the pointer moves keeps the previous complete manifest", async () => {
  const dataDir = temporaryDataDir("round-manifest-crash");
  const store = new EvolutionStore(dataDir);
  try {
    await store.initialize();
    const run = await store.createRun({ goal: goal(), sessionId: "s1" });
    const log = new RoundCommitLog(dataDir);
    const first = await log.accept(run.id, { type: "round_completed", engineRound: 1, commitId: "c1" }, 4);
    assert.equal(first.accepted, true);
    if (!first.accepted) return;
    await publishRoundManifest(dataDir, first.commit, [item("A", "ver-a", "hash-a")],
      async () => ({ versionId: "ver-a", sha256: "hash-a" }));

    const second = await log.accept(run.id, { type: "round_completed", engineRound: 2, commitId: "c2" }, 8);
    assert.equal(second.accepted, true);
    if (!second.accepted) return;
    await writeFile(resolve(dataDir, "evolution", "runs", run.id, "round-manifests", "2-c2.json"),
      `${JSON.stringify({ format: "sd-evolve-round-v1", runId: run.id, engineRound: 2, commitId: "c2",
        endSequence: 8, items: [], missing: [] })}\n`, "utf8");
    const last = await readLastCompleteManifest(dataDir, run.id);
    assert.equal(last?.commitId, "c1");
    assert.deepEqual(reusableItemIds(last), ["A"]);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a delayed older publish cannot move the last published pointer backward", async () => {
  const dataDir = temporaryDataDir("round-manifest-order");
  const store = new EvolutionStore(dataDir);
  try {
    await store.initialize();
    const run = await store.createRun({ goal: goal(), sessionId: "s1" });
    const log = new RoundCommitLog(dataDir);
    const first = await log.accept(run.id, { type: "round_completed", engineRound: 1, commitId: "c1" }, 4);
    const second = await log.accept(run.id, { type: "round_completed", engineRound: 2, commitId: "c2" }, 8);
    assert.equal(first.accepted && second.accepted, true);
    if (!first.accepted || !second.accepted) return;

    let release!: () => void;
    const blocked = new Promise<void>((resolveWait) => { release = resolveWait; });
    let entered!: () => void;
    const started = new Promise<void>((resolveWait) => { entered = resolveWait; });
    const delayed = publishRoundManifest(dataDir, first.commit, [item("A", "ver-a", "hash-a")], async (versionId) => {
      entered();
      await blocked;
      return { versionId, sha256: "hash-a" };
    });
    await started;
    await publishRoundManifest(dataDir, second.commit, [item("B", "ver-b", "hash-b")],
      async (versionId) => ({ versionId, sha256: "hash-b" }));
    assert.equal((await readLastCompleteManifest(dataDir, run.id))?.engineRound, 2);
    release();
    await delayed;
    assert.equal((await readLastCompleteManifest(dataDir, run.id))?.engineRound, 2);

    await publishRoundManifest(dataDir, first.commit, [item("A", "ver-a", "hash-a")],
      async (versionId) => ({ versionId, sha256: "hash-a" }));
    assert.equal((await readLastCompleteManifest(dataDir, run.id))?.engineRound, 2);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a retry cannot rewrite a published round file", async () => {
  const dataDir = temporaryDataDir("round-manifest-immutable");
  const store = new EvolutionStore(dataDir);
  try {
    await store.initialize();
    const run = await store.createRun({ goal: goal(), sessionId: "s1" });
    const accepted = await new RoundCommitLog(dataDir).accept(run.id, {
      type: "round_completed", engineRound: 1, commitId: "c1",
    }, 4);
    assert.equal(accepted.accepted, true);
    if (!accepted.accepted) return;
    await publishRoundManifest(dataDir, accepted.commit, [item("A", "ver-a", "hash-a")],
      async (versionId) => ({ versionId, sha256: "hash-a" }));
    await publishRoundManifest(dataDir, accepted.commit, [item("A", "ver-a", "hash-a")], async () => undefined);
    assert.deepEqual(reusableItemIds(await readLastCompleteManifest(dataDir, run.id)), ["A"]);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a resolver that returns another version id is not reusable", async () => {
  const dataDir = temporaryDataDir("round-manifest-version");
  const store = new EvolutionStore(dataDir);
  try {
    await store.initialize();
    const run = await store.createRun({ goal: goal(), sessionId: "s1" });
    const accepted = await new RoundCommitLog(dataDir).accept(run.id, {
      type: "round_completed", engineRound: 1, commitId: "c1",
    }, 4);
    assert.equal(accepted.accepted, true);
    if (!accepted.accepted) return;
    const published = await publishRoundManifest(dataDir, accepted.commit, [item("A", "ver-a", "hash-a")],
      async () => ({ versionId: "other", sha256: "hash-a" }));
    assert.deepEqual(reusableItemIds(published.manifest), []);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a published round with no reusable item does not replace the last reusable parent", async () => {
  const dataDir = temporaryDataDir("round-manifest-reusable");
  const store = new EvolutionStore(dataDir);
  try {
    await store.initialize();
    const run = await store.createRun({ goal: goal(), sessionId: "s1" });
    const log = new RoundCommitLog(dataDir);
    const first = await log.accept(run.id, { type: "round_completed", engineRound: 1, commitId: "c1" }, 4);
    const second = await log.accept(run.id, { type: "round_completed", engineRound: 2, commitId: "c2" }, 8);
    assert.equal(first.accepted && second.accepted, true);
    if (!first.accepted || !second.accepted) return;
    await publishRoundManifest(dataDir, first.commit, [item("A", "ver-a", "hash-a")],
      async (versionId) => ({ versionId, sha256: "hash-a" }));
    await publishRoundManifest(dataDir, second.commit, [item("B", "ver-b", "hash-b")], async () => undefined);
    assert.equal((await readLastCompleteManifest(dataDir, run.id))?.engineRound, 2);
    assert.equal((await readLastReusableManifest(dataDir, run.id))?.engineRound, 1);
    assert.deepEqual(reusableItemIds(await readLastReusableManifest(dataDir, run.id)), ["A"]);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("an unpublished leftover manifest is rechecked on retry", async () => {
  const dataDir = temporaryDataDir("round-manifest-orphan");
  const store = new EvolutionStore(dataDir);
  try {
    await store.initialize();
    const run = await store.createRun({ goal: goal(), sessionId: "s1" });
    const log = new RoundCommitLog(dataDir);
    const first = await log.accept(run.id, { type: "round_completed", engineRound: 1, commitId: "c1" }, 4);
    const second = await log.accept(run.id, { type: "round_completed", engineRound: 2, commitId: "c2" }, 8);
    assert.equal(first.accepted && second.accepted, true);
    if (!first.accepted || !second.accepted) return;
    await publishRoundManifest(dataDir, first.commit, [item("A", "ver-a", "hash-a")],
      async (versionId) => ({ versionId, sha256: "hash-a" }));
    await writeFile(resolve(dataDir, "evolution", "runs", run.id, "round-manifests", "2-c2.json"),
      `${JSON.stringify({ format: "sd-evolve-round-v1", runId: run.id, engineRound: 2, commitId: "c2",
        endSequence: 8, items: [{ ...item("B", "ver-b", "hash-b"), reusable: true }], missing: [] })}\n`, "utf8");
    const retried = await publishRoundManifest(dataDir, second.commit, [item("B", "ver-b", "hash-b")],
      async () => undefined);
    assert.equal(retried.published, true);
    assert.deepEqual(reusableItemIds(retried.manifest), []);
    assert.equal((await readLastCompleteManifest(dataDir, run.id))?.engineRound, 2);
    assert.equal((await readLastReusableManifest(dataDir, run.id))?.engineRound, 1);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("the same commit cannot publish a different item set", async () => {
  const dataDir = temporaryDataDir("round-manifest-conflict");
  const store = new EvolutionStore(dataDir);
  try {
    await store.initialize();
    const run = await store.createRun({ goal: goal(), sessionId: "s1" });
    const accepted = await new RoundCommitLog(dataDir).accept(run.id, {
      type: "round_completed", engineRound: 1, commitId: "c1",
    }, 4);
    assert.equal(accepted.accepted, true);
    if (!accepted.accepted) return;
    await publishRoundManifest(dataDir, accepted.commit, [item("A", "ver-a", "hash-a")],
      async (versionId) => ({ versionId, sha256: "hash-a" }));
    const conflict = await publishRoundManifest(dataDir, accepted.commit, [item("Z", "ver-z", "hash-z")],
      async (versionId) => ({ versionId, sha256: "hash-z" }));
    assert.equal(conflict.published, false);
    assert.deepEqual(reusableItemIds(await readLastCompleteManifest(dataDir, run.id)), ["A"]);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a corrupt unpublished leftover does not block a fresh retry", async () => {
  const dataDir = temporaryDataDir("round-manifest-corrupt-orphan");
  const store = new EvolutionStore(dataDir);
  try {
    await store.initialize();
    const run = await store.createRun({ goal: goal(), sessionId: "s1" });
    const log = new RoundCommitLog(dataDir);
    const first = await log.accept(run.id, { type: "round_completed", engineRound: 1, commitId: "c1" }, 4);
    const second = await log.accept(run.id, { type: "round_completed", engineRound: 2, commitId: "c2" }, 8);
    assert.equal(first.accepted && second.accepted, true);
    if (!first.accepted || !second.accepted) return;
    await publishRoundManifest(dataDir, first.commit, [item("A", "ver-a", "hash-a")],
      async (versionId) => ({ versionId, sha256: "hash-a" }));
    await writeFile(resolve(dataDir, "evolution", "runs", run.id, "round-manifests", "2-c2.json"), "{", "utf8");
    const retried = await publishRoundManifest(dataDir, second.commit, [item("B", "ver-b", "hash-b")],
      async (versionId) => ({ versionId, sha256: "hash-b" }));
    assert.equal(retried.published, true);
    assert.deepEqual(reusableItemIds(retried.manifest), ["B"]);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a missing committed manifest is not rewritten by an ordinary retry", async () => {
  const dataDir = temporaryDataDir("round-manifest-missing");
  const store = new EvolutionStore(dataDir);
  try {
    await store.initialize();
    const run = await store.createRun({ goal: goal(), sessionId: "s1" });
    const accepted = await new RoundCommitLog(dataDir).accept(run.id, {
      type: "round_completed", engineRound: 1, commitId: "c1",
    }, 4);
    assert.equal(accepted.accepted, true);
    if (!accepted.accepted) return;
    await publishRoundManifest(dataDir, accepted.commit, [item("A", "ver-a", "hash-a")],
      async (versionId) => ({ versionId, sha256: "hash-a" }));
    const path = resolve(dataDir, "evolution", "runs", run.id, "round-manifests", "1-c1.json");
    await rm(path);
    const retried = await publishRoundManifest(dataDir, accepted.commit, [item("Z", "ver-z", "hash-z")],
      async (versionId) => ({ versionId, sha256: "hash-z" }));
    assert.equal(retried.published, false);
    await assert.rejects(readFile(path, "utf8"));
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a committed replay returns the stored decision when the resolver is offline", async () => {
  const dataDir = temporaryDataDir("round-manifest-offline");
  const store = new EvolutionStore(dataDir);
  try {
    await store.initialize();
    const run = await store.createRun({ goal: goal(), sessionId: "s1" });
    const accepted = await new RoundCommitLog(dataDir).accept(run.id, {
      type: "round_completed", engineRound: 1, commitId: "c1",
    }, 4);
    assert.equal(accepted.accepted, true);
    if (!accepted.accepted) return;
    await publishRoundManifest(dataDir, accepted.commit, [item("A", "ver-a", "hash-a")],
      async (versionId) => ({ versionId, sha256: "hash-a" }));
    const replay = await publishRoundManifest(dataDir, accepted.commit, [item("A", "ver-a", "hash-a")],
      async () => { throw new Error("resolver offline"); });
    assert.equal(replay.published, true);
    assert.deepEqual(reusableItemIds(replay.manifest), ["A"]);

    const path = resolve(dataDir, "evolution", "runs", run.id, "round-manifests", "1-c1.json");
    const damaged = JSON.parse(await readFile(path, "utf8")) as { engineRound: number };
    damaged.engineRound = 9;
    await writeFile(path, `${JSON.stringify(damaged)}\n`, "utf8");
    const refused = await publishRoundManifest(dataDir, accepted.commit, [item("A", "ver-a", "hash-a")],
      async () => { throw new Error("resolver offline"); });
    assert.equal(refused.published, false);
    assert.equal((await readLastCompleteManifest(dataDir, run.id)), undefined);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a missing ledger record cannot be read or republished", async () => {
  const dataDir = temporaryDataDir("round-manifest-ledger");
  const store = new EvolutionStore(dataDir);
  try {
    await store.initialize();
    const run = await store.createRun({ goal: goal(), sessionId: "s1" });
    const accepted = await new RoundCommitLog(dataDir).accept(run.id, {
      type: "round_completed", engineRound: 1, commitId: "c1",
    }, 4);
    assert.equal(accepted.accepted, true);
    if (!accepted.accepted) return;
    await publishRoundManifest(dataDir, accepted.commit, [item("A", "ver-a", "hash-a")],
      async (versionId) => ({ versionId, sha256: "hash-a" }));
    await rm(resolve(dataDir, "evolution", "runs", run.id, "round-commits.json"));
    assert.equal(await readLastCompleteManifest(dataDir, run.id), undefined);
    assert.equal(await readLastReusableManifest(dataDir, run.id), undefined);
    const replay = await publishRoundManifest(dataDir, accepted.commit, [item("A", "ver-a", "hash-a")],
      async () => { throw new Error("resolver should stay unused"); });
    assert.equal(replay.published, false);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("matching incomplete identity fields are not readable or replayable", async () => {
  const dataDir = temporaryDataDir("round-manifest-identity-fields");
  const store = new EvolutionStore(dataDir);
  try {
    await store.initialize();
    const run = await store.createRun({ goal: goal(), sessionId: "s1" });
    const accepted = await new RoundCommitLog(dataDir).accept(run.id, {
      type: "round_completed", engineRound: 1, commitId: "c1",
    }, 4);
    assert.equal(accepted.accepted, true);
    if (!accepted.accepted) return;
    await publishRoundManifest(dataDir, accepted.commit, [item("A", "ver-a", "hash-a")],
      async (versionId) => ({ versionId, sha256: "hash-a" }));
    const manifestPath = resolve(dataDir, "evolution", "runs", run.id, "round-manifests", "1-c1.json");
    const ledgerPath = resolve(dataDir, "evolution", "runs", run.id, "round-commits.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as { endSequence?: number };
    const ledger = JSON.parse(await readFile(ledgerPath, "utf8")) as { commits: Array<{ endSequence?: number }> };
    delete manifest.endSequence;
    delete ledger.commits[0]?.endSequence;
    await writeFile(manifestPath, `${JSON.stringify(manifest)}\n`, "utf8");
    await writeFile(ledgerPath, `${JSON.stringify(ledger)}\n`, "utf8");
    assert.equal(await readLastCompleteManifest(dataDir, run.id), undefined);
    assert.equal(await readLastReusableManifest(dataDir, run.id), undefined);
    const replay = await publishRoundManifest(dataDir, accepted.commit, [item("A", "ver-a", "hash-a")],
      async () => { throw new Error("resolver should stay unused"); });
    assert.equal(replay.published, false);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});
