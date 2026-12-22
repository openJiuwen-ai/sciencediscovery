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
 * Deletion and publication share one run queue.
 *
 * A delete that becomes runnable while artifacts are being created must finish
 * with an empty run directory. A delete that already finished must not be
 * undone by a late event.
 */

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test, before, after } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import io, { mkdtemp, readFile, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import type { EvolveEventRecord, EvolveGoal } from "@sciencediscovery/schema";

import { hashRoundArtifact, roundArtifactPath, stubRoundItem } from "./round-artifact.js";
import { RoundCommitLog } from "./round-commit.js";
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

for (const mode of ["boot", "live", "retry", "late"] as const) {
  test(`a deleted run stays empty after ${mode} publication`, async () => {
    const dataDir = await mkdtemp(resolve(tmpdir(), "e01-live-delete-"));
    const mkdirOrig = io.mkdir;
    try {
      const store = new EvolutionStore(dataDir);
      await store.initialize();
      const run = await store.createRun({ goal: goal(), projectId: "project-1", sessionId: "session-1" });
      const items = ["A", "B"].map((itemId) => {
        const content = `${itemId}:first`;
        return { ...stubRoundItem(run.id, itemId), content, sha256: hashRoundArtifact(content) };
      });
      const record: EvolveEventRecord = {
        createdAt: new Date().toISOString(),
        sequence: 1,
        event: { type: "round_completed", items, engineRound: 1, commitId: "c1" },
      };
      await store.appendEvents(run.id, [record]);
      const dir = resolve(dataDir, "evolution", "runs", run.id);
      const other = new EvolutionStore(dataDir);
      await other.initialize();
      if (mode === "boot" || mode === "retry") {
        assert.equal((await new RoundCommitLog(dataDir).acceptRecord(run.id, record)).accepted, true);
      }
      let deletion: Promise<void> | undefined;
      let completed = false;
      const drop = async () => {
        await other.deleteRun(run.id);
        completed = true;
      };
      if (mode === "late") {
        await drop();
      } else {
        io.mkdir = (async (path: unknown, ...args: unknown[]) => {
          if (!deletion && String(path) === resolve(dir, "round-artifacts")) {
            deletion = drop();
            await Promise.race([deletion, new Promise((done) => setTimeout(done, 1350))]);
          }
          return (mkdirOrig as (...inner: unknown[]) => Promise<unknown>)(path, ...args);
        }) as typeof io.mkdir;
        syncBuiltinESMExports();
      }
      try {
        if (mode === "boot") await recoverUnpublishedRounds(store);
        else await publishComputeRound(store, run, record);
      } finally {
        io.mkdir = mkdirOrig;
        syncBuiltinESMExports();
      }
      if (mode !== "late") {
        assert.ok(deletion, "hook must run");
        await deletion;
      }
      assert.equal(completed, true);
      const files = await io.readdir(dir).catch(() => []);
      const val = await readFile(roundArtifactPath(dataDir, run.id, items[0]!.versionId!), "utf8").catch(() => null);
      assert.equal(files.length, 0);
      assert.equal(val, null);
      assert.equal(await store.readRun(run.id), undefined);
    } finally {
      io.mkdir = mkdirOrig;
      syncBuiltinESMExports();
      await rm(dataDir, { force: true, recursive: true });
    }
  });
}
