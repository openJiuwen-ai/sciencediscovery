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
 * An accepted round whose files or manifest did not finish can be completed
 * from the local event. A different event, a deleted published file, and a
 * damaged manifest stay untouched.
 */

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test, before, after } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import io, { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import type { EvolveEventRecord, EvolveGoal } from "@sciencediscovery/schema";

import { EvolveOrchestrator } from "./orchestrator.js";
import {
  hashRoundArtifact,
  roundArtifactPath,
  stubRoundItem,
  stubRoundVersionId,
} from "./round-artifact.js";
import { readCommittedRoundManifest } from "./round-manifest.js";
import { publishComputeRound, recoverUnpublishedRounds } from "./round-publish.js";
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

function roundRecord(runId: string, engineRound: number, commitId: string, sequence: number, label: string): EvolveEventRecord {
  const items = ["A", "B"].map((itemId) => {
    const content = `${itemId}:${label}`;
    return { ...stubRoundItem(runId, itemId), content, sha256: hashRoundArtifact(content) };
  });
  return {
    createdAt: "2026-12-22T00:00:00.000Z",
    sequence,
    event: { type: "round_completed", items, engineRound, commitId },
  };
}

async function withStore(run: (store: EvolutionStore, dataDir: string) => Promise<void>): Promise<void> {
  const dataDir = await mkdtemp(resolve(tmpdir(), "e01-round-recovery-"));
  const store = new EvolutionStore(dataDir);
  await store.initialize();
  try {
    await run(store, dataDir);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
}

test("a failed artifact write is completed from the stored event on restart", async () => {
  await withStore(async (store, dataDir) => {
    const run = await store.createRun({ goal: goal(), projectId: "project-1", sessionId: "session-1" });
    const record = roundRecord(run.id, 1, "c1", 1, "first");
    await store.appendEvents(run.id, [record]);
    const originalWrite = io.writeFile;
    io.writeFile = (async (path: unknown, ...args: unknown[]) => {
      if (String(path) === roundArtifactPath(dataDir, run.id, stubRoundVersionId(run.id, "B"))) {
        throw Object.assign(new Error("review disk failure"), { code: "ENOSPC" });
      }
      return (originalWrite as (...inner: unknown[]) => Promise<void>)(path, ...args);
    }) as typeof io.writeFile;
    syncBuiltinESMExports();
    try {
      await assert.rejects(publishComputeRound(store, run, record), /review disk failure/);
    } finally {
      io.writeFile = originalWrite;
      syncBuiltinESMExports();
    }

    const reopened = new EvolutionStore(dataDir);
    await reopened.initialize();
    const orchestrator = new EvolveOrchestrator(
      reopened,
      { stop: async () => true } as never,
      null,
      async () => ({ available: false }) as never,
    );
    await orchestrator.adoptOrphanedRuns();
    const manifest = await readCommittedRoundManifest(dataDir, run.id, 1, "c1");
    assert.equal(manifest?.items.filter((item) => item.reusable).length, 2);
    for (const itemId of ["A", "B"]) {
      assert.equal(
        await readFile(roundArtifactPath(dataDir, run.id, stubRoundVersionId(run.id, itemId)), "utf8"),
        `${itemId}:first`,
      );
    }
    assert.equal(await recoverUnpublishedRounds(reopened), 0);
  });
});

test("a different event does not fill an interrupted round", async () => {
  await withStore(async (store, dataDir) => {
    const run = await store.createRun({ goal: goal(), projectId: "project-1", sessionId: "session-1" });
    const record = roundRecord(run.id, 1, "c1", 1, "first");
    await store.appendEvents(run.id, [record]);
    const originalWrite = io.writeFile;
    io.writeFile = (async (path: unknown, ...args: unknown[]) => {
      if (String(path) === roundArtifactPath(dataDir, run.id, stubRoundVersionId(run.id, "B"))) {
        throw Object.assign(new Error("review disk failure"), { code: "ENOSPC" });
      }
      return (originalWrite as (...inner: unknown[]) => Promise<void>)(path, ...args);
    }) as typeof io.writeFile;
    syncBuiltinESMExports();
    try {
      await assert.rejects(publishComputeRound(store, run, record), /review disk failure/);
    } finally {
      io.writeFile = originalWrite;
      syncBuiltinESMExports();
    }
    const foreign = roundRecord(run.id, 1, "c1", 1, "tampered");
    await publishComputeRound(store, run, foreign);
    await assert.rejects(readFile(roundArtifactPath(dataDir, run.id, stubRoundVersionId(run.id, "B"))));
    const [stored] = await store.readEvents(run.id);
    await publishComputeRound(store, run, stored!);
    assert.equal(
      await readFile(roundArtifactPath(dataDir, run.id, stubRoundVersionId(run.id, "B")), "utf8"),
      "B:first",
    );
  });
});

test("a published round does not rewrite deleted files or a damaged manifest", async () => {
  await withStore(async (store, dataDir) => {
    const run = await store.createRun({ goal: goal(), projectId: "project-1", sessionId: "session-1" });
    const record = roundRecord(run.id, 1, "c1", 1, "first");
    await store.appendEvents(run.id, [record]);
    await publishComputeRound(store, run, record);
    const [stored] = await store.readEvents(run.id);
    const pathA = roundArtifactPath(dataDir, run.id, stubRoundVersionId(run.id, "A"));
    const before = await readFile(pathA);
    await rm(pathA);
    await publishComputeRound(store, run, stored!);
    await assert.rejects(readFile(pathA));

    const manifestPath = resolve(dataDir, "evolution", "runs", run.id, "round-manifests", "1-c1.json");
    await writeFile(manifestPath, "{", "utf8");
    await publishComputeRound(store, run, stored!);
    assert.equal(await readFile(manifestPath, "utf8"), "{");
    assert.equal((await readFile(roundArtifactPath(dataDir, run.id, stubRoundVersionId(run.id, "B")))).equals(Buffer.from("B:first")), true);
    assert.equal(before.equals(Buffer.from("A:first")), true);
  });
});
