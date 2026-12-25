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
 * Rejected diagnostic rounds must not replace a published file.
 *
 * An identical replay is a no-op. A later round stores its own version of an
 * item id. Manifests that already use the first-round version id stay readable.
 */

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test, before, after } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import type { EvolveEventRecord, EvolveGoal } from "@sciencediscovery/schema";

import {
  diagnosticRoundVersionId,
  hashRoundArtifact,
  roundArtifactPath,
  stubRoundItem,
  stubRoundVersionId,
  writeRoundArtifact,
} from "./round-artifact.js";
import { RoundCommitLog } from "./round-commit.js";
import { publishComputeRound } from "./round-publish.js";
import { readCommittedRoundManifest } from "./round-manifest.js";
import { exportRoundHandover, restoreRoundHandover } from "./round-package.js";
import { EvolutionStore } from "./store.js";

const previousDiagnostic = process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC;

before(() => {
  process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC = "1";
});

after(() => {
  if (previousDiagnostic === undefined) delete process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC;
  else process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC = previousDiagnostic;
});

function goal(engine = "stub"): EvolveGoal {
  return {
    algorithm: "puct",
    baselineProgramCas: "sha256:baseline",
    budget: {
      candidateTimeoutSeconds: 60, expansions: 2, maxCostCents: 500, maxSeconds: 1800,
      maxTokens: 200_000, maxTokensPerCall: 16_000, workers: 1,
    },
    engine,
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

function fingerprint(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function withStore(run: (store: EvolutionStore, dataDir: string) => Promise<void>): Promise<void> {
  const dataDir = await mkdtemp(resolve(tmpdir(), "e01-round-replay-"));
  const store = new EvolutionStore(dataDir);
  await store.initialize();
  try {
    await run(store, dataDir);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
}

function record(
  runId: string,
  engineRound: number,
  commitId: string,
  sequence: number,
  label: string,
  badB = false,
): EvolveEventRecord {
  const items = ["A", "B"].map((itemId) => {
    const content = `${itemId}:${label}`;
    return {
      ...stubRoundItem(runId, itemId),
      content,
      sha256: badB && itemId === "B" ? "0".repeat(64) : hashRoundArtifact(content),
    };
  });
  return {
    createdAt: new Date().toISOString(),
    sequence,
    event: { type: "round_completed", items, engineRound, commitId },
  };
}

async function send(
  store: EvolutionStore,
  runId: string,
  engineRound: number,
  commitId: string,
  sequence: number,
  label: string,
  badB = false,
): Promise<void> {
  const run = await store.readRun(runId);
  if (!run) throw new Error("run missing");
  const rec = record(runId, engineRound, commitId, sequence, label, badB);
  await store.appendEvents(runId, [rec]);
  await publishComputeRound(store, run, rec);
}

async function publishedFirst(store: EvolutionStore, dataDir: string): Promise<{
  runId: string;
  pathA: string;
  indexPath: string;
  versionA: string;
}> {
  const run = await store.createRun({ goal: goal(), projectId: "project-1", sessionId: "session-1" });
  await send(store, run.id, 1, "c1", 1, "first");
  const first = await readCommittedRoundManifest(dataDir, run.id, 1, "c1");
  assert.equal(first?.items[0]?.reusable, true);
  const versionA = first?.items[0]?.versionId;
  assert.equal(versionA, stubRoundVersionId(run.id, "A"));
  const pathA = roundArtifactPath(dataDir, run.id, versionA!);
  assert.equal(await readFile(pathA, "utf8"), "A:first");
  return {
    runId: run.id,
    pathA,
    indexPath: resolve(dataDir, "evolution", "runs", run.id, "round-artifacts", "index.json"),
    versionA: versionA!,
  };
}

test("a conflicting diagnostic event does not replace the published file", async () => {
  for (const mode of ["identical", "same-identity", "other-commit", "other-round"] as const) {
    await withStore(async (store, dataDir) => {
      const first = await publishedFirst(store, dataDir);
      const fileBefore = fingerprint(await readFile(first.pathA));
      const indexBefore = fingerprint(await readFile(first.indexPath));
      if (mode === "identical") await send(store, first.runId, 1, "c1", 2, "first");
      if (mode === "same-identity") await send(store, first.runId, 1, "c1", 2, "changed");
      if (mode === "other-commit") await send(store, first.runId, 1, "c2", 2, "changed");
      if (mode === "other-round") await send(store, first.runId, 2, "c1", 2, "changed");
      assert.equal(await readFile(first.pathA, "utf8"), "A:first", mode);
      assert.equal(fingerprint(await readFile(first.pathA)), fileBefore, mode);
      assert.equal(fingerprint(await readFile(first.indexPath)), indexBefore, mode);
      assert.equal((await new RoundCommitLog(dataDir).read(first.runId)).length, 1, mode);
    });
  }
});

test("a later round keeps its own file when an earlier round is replayed", async () => {
  await withStore(async (store, dataDir) => {
    const first = await publishedFirst(store, dataDir);
    await send(store, first.runId, 2, "c2", 2, "second");
    const second = await readCommittedRoundManifest(dataDir, first.runId, 2, "c2");
    assert.equal(second?.items[0]?.reusable, true);
    assert.equal(second?.items[0]?.versionId, diagnosticRoundVersionId(first.runId, 2, "c2", "A"));
    assert.notEqual(second?.items[0]?.versionId, first.versionA);
    const secondPath = roundArtifactPath(dataDir, first.runId, second!.items[0]!.versionId!);
    assert.equal(await readFile(first.pathA, "utf8"), "A:first");
    assert.equal(await readFile(secondPath, "utf8"), "A:second");

    await send(store, first.runId, 1, "c1", 3, "first");
    assert.equal(await readFile(first.pathA, "utf8"), "A:first");
    assert.equal(await readFile(secondPath, "utf8"), "A:second");

    const reopened = new EvolutionStore(dataDir);
    await reopened.initialize();
    assert.equal(await readFile(roundArtifactPath(dataDir, first.runId, (await readCommittedRoundManifest(dataDir, first.runId, 1, "c1"))!.items[0]!.versionId!), "utf8"), "A:first");
    assert.equal(await readFile(roundArtifactPath(dataDir, first.runId, (await readCommittedRoundManifest(dataDir, first.runId, 2, "c2"))!.items[0]!.versionId!), "utf8"), "A:second");

    await Promise.all([
      send(store, first.runId, 1, "c1", 4, "raced"),
      send(store, first.runId, 2, "c2", 5, "raced"),
      send(store, first.runId, 3, "c4", 6, "third"),
    ]);
    assert.equal(await readFile(first.pathA, "utf8"), "A:first");
    assert.equal(await readFile(secondPath, "utf8"), "A:second");
    const third = await readCommittedRoundManifest(dataDir, first.runId, 3, "c4");
    assert.equal(await readFile(roundArtifactPath(dataDir, first.runId, third!.items[0]!.versionId!), "utf8"), "A:third");
    assert.equal((await new RoundCommitLog(dataDir).read(first.runId)).length, 3);

    const handover = await exportRoundHandover(dataDir, first.runId, [], reopened);
    const copy = await reopened.createRun({ goal: goal(), projectId: "project-1", sessionId: "session-1" });
    const omissions: string[] = [];
    assert.equal(await restoreRoundHandover(dataDir, copy.id, first.runId, handover, omissions), true);
    assert.equal(await readFile(roundArtifactPath(dataDir, copy.id, first.versionA), "utf8"), "A:first");
    assert.equal(await readFile(roundArtifactPath(dataDir, copy.id, second!.items[0]!.versionId!), "utf8"), "A:second");
    assert.equal(await readFile(roundArtifactPath(dataDir, copy.id, third!.items[0]!.versionId!), "utf8"), "A:third");
  });
});

test("a bad digest in a later round does not rewrite the earlier file or index", async () => {
  await withStore(async (store, dataDir) => {
    const first = await publishedFirst(store, dataDir);
    const indexBefore = fingerprint(await readFile(first.indexPath));
    await send(store, first.runId, 2, "c2", 2, "second", true);
    assert.equal(await readFile(first.pathA, "utf8"), "A:first");
    assert.equal(fingerprint(await readFile(first.indexPath)), indexBefore);
    const invalid = await readCommittedRoundManifest(dataDir, first.runId, 2, "c2");
    assert.equal(invalid?.items[0]?.versionId, undefined);
    assert.equal(invalid?.items.every((item) => item.reusable === false), true);
  });
});

test("an old first-round version id remains readable beside a later round", async () => {
  await withStore(async (store, dataDir) => {
    const run = await store.createRun({ goal: goal(), projectId: "project-1", sessionId: "session-1" });
    const versionA = stubRoundVersionId(run.id, "A");
    const versionB = stubRoundVersionId(run.id, "B");
    await writeRoundArtifact(dataDir, run.id, versionA, "legacy-A");
    await writeRoundArtifact(dataDir, run.id, versionB, "legacy-B");
    const legacy: EvolveEventRecord = {
      createdAt: new Date().toISOString(),
      sequence: 1,
      event: {
        type: "round_completed",
        engineRound: 1,
        commitId: "c1",
        items: [
          { ...stubRoundItem(run.id, "A"), sha256: hashRoundArtifact("legacy-A") },
          { ...stubRoundItem(run.id, "B"), sha256: hashRoundArtifact("legacy-B") },
        ],
      },
    };
    await store.appendEvents(run.id, [legacy]);
    await publishComputeRound(store, run, legacy);
    await send(store, run.id, 2, "c2", 2, "second");
    assert.equal(await readFile(roundArtifactPath(dataDir, run.id, versionA), "utf8"), "legacy-A");
    const manifest = await readCommittedRoundManifest(dataDir, run.id, 1, "c1");
    assert.equal(manifest?.items[0]?.versionId, versionA);
    assert.equal(manifest?.items[0]?.reusable, true);
    const later = await readCommittedRoundManifest(dataDir, run.id, 2, "c2");
    assert.equal(await readFile(roundArtifactPath(dataDir, run.id, later!.items[0]!.versionId!), "utf8"), "A:second");
  });
});
