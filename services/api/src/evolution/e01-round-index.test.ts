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
 * Concurrent publication of two rounds must keep every version in the index.
 */

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test, before, after } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import io, { mkdtemp, readFile, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import type { EvolveEventRecord, EvolveGoal } from "@sciencediscovery/schema";

import { hashRoundArtifact, stubRoundItem } from "./round-artifact.js";
import { RoundCommitLog } from "./round-commit.js";
import { readCommittedRoundManifest, readLastReusableManifest } from "./round-manifest.js";
import { publishComputeRound } from "./round-publish.js";
import { EvolutionStore } from "./store.js";

const previousDiagnostic = process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC;

before(() => {
  process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC = "1";
});

after(() => {
  if (previousDiagnostic === undefined) delete process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC;
  else process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC = previousDiagnostic;
});

function goal(): EvolveGoal {
  return {
    algorithm: "puct",
    baselineProgramCas: "sha256:baseline",
    budget: {
      candidateTimeoutSeconds: 60, expansions: 2, maxCostCents: 500, maxSeconds: 1800,
      maxTokens: 200_000, maxTokensPerCall: 16_000, workers: 1,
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

test("overlapping rounds keep every version in the artifact index", async () => {
  const dataDir = await mkdtemp(resolve(tmpdir(), "e01-round-index-"));
  const store = new EvolutionStore(dataDir);
  await store.initialize();
  const originalWrite = io.writeFile;
  try {
    const run = await store.createRun({ goal: goal(), projectId: "project-1", sessionId: "session-1" });
    const records = [1, 2].map((sequence) => roundRecord(run.id, sequence, `c${sequence}`, sequence, String(sequence)));
    await store.appendEvents(run.id, records);
    let release!: () => void;
    let entered!: () => void;
    const blocked = new Promise<void>((done) => { release = done; });
    const started = new Promise<void>((done) => { entered = done; });
    let fired = false;
    io.writeFile = (async (path: unknown, ...args: unknown[]) => {
      if (!fired && String(path).includes(".index-")) {
        fired = true;
        entered();
        await blocked;
      }
      return (originalWrite as (...inner: unknown[]) => Promise<void>)(path, ...args);
    }) as typeof io.writeFile;
    syncBuiltinESMExports();
    const first = publishComputeRound(store, run, records[0]!);
    await Promise.race([started, first]);
    const second = publishComputeRound(store, run, records[1]!);
    release();
    await Promise.all([first, second]);
    assert.equal(fired, true);
    const one = await readCommittedRoundManifest(dataDir, run.id, 1, "c1");
    const two = await readCommittedRoundManifest(dataDir, run.id, 2, "c2");
    const index = JSON.parse(await readFile(
      resolve(dataDir, "evolution", "runs", run.id, "round-artifacts", "index.json"),
      "utf8",
    )) as { versions: Record<string, string> };
    const items = [...one!.items, ...two!.items];
    assert.equal(items.filter((item) => index.versions[item.versionId!] === item.sha256).length, 4);
    assert.equal((await readLastReusableManifest(dataDir, run.id))?.engineRound, 2);
    assert.equal((await new RoundCommitLog(dataDir).read(run.id)).length, 2);
  } finally {
    io.writeFile = originalWrite;
    syncBuiltinESMExports();
    await rm(dataDir, { force: true, recursive: true });
  }
});
