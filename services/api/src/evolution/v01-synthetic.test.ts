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
 * V01 software slice: synthetic inherit, copy, restart, revoke and history
 * degradation. Mock adapters prove the contract only. Native MMseqs2 and
 * Foldseek remain unverified, so this file does not claim dual-channel
 * acceptance.
 */

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { CasStore } from "@sciencediscovery/cas";
import type { EvolveGoal } from "@sciencediscovery/schema";

import { saveResearchCase } from "../research-cases.js";
import { PersistentHistoryMappingStore } from "../research-history-mapping.js";
import { queryResearchHistory, type HistoryChannelAdapter } from "../research-history-query.js";
import { SessionStore } from "../store.js";
import { exportEvolveRuns, restoreEvolveRuns } from "./package.js";
import { RoundCommitLog, type RoundManifestItem } from "./round-commit.js";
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

async function seedRoundOne(dataDir: string, store: EvolutionStore, sessionId: string, projectId: string): Promise<string> {
  await store.initialize();
  const run = await store.createRun({ goal: goal(), sessionId, projectId });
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

test("synthetic V01 keeps inherit counts, copy isolation, restart and one closed history channel", async () => {
  const sourceDir = temporaryDataDir("v01-source");
  const copyDir = temporaryDataDir("v01-copy");
  const historyRoot = await mkdtemp(resolve(tmpdir(), "v01-history-"));
  const source = new EvolutionStore(sourceDir);
  try {
    const parentId = await seedRoundOne(sourceDir, source, "session-source", "project-1");
    const firstExecutor = new CountingRoundExecutor(sourceDir);
    const first = await continueFromCommittedRound(source, parentId, {
      requestId: "v01-first",
      sessionId: "session-source",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("B"), spec("C")],
      retrievalEnabled: false,
    }, { executor: firstExecutor });
    assert.deepEqual(first.executionCounts, { A: 0, B: 0, C: 1 });
    const replay = await continueFromCommittedRound(source, parentId, {
      requestId: "v01-first",
      sessionId: "session-source",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("B"), spec("C")],
      retrievalEnabled: false,
    }, { executor: firstExecutor });
    assert.equal(replay.childRun.id, first.childRun.id);
    assert.equal(firstExecutor.count("C"), 1);

    await assert.rejects(
      () => continueFromCommittedRound(source, parentId, {
        requestId: "v01-foreign",
        sessionId: "session-other",
        engineRound: 1,
        commitId: "c1",
        items: [spec("A"), spec("B"), spec("C")],
      }, { executor: new CountingRoundExecutor(sourceDir) }),
      (error: unknown) => error instanceof ContinueRoundError && error.statusCode === 403,
    );

    const packed = await exportEvolveRuns(source, ["session-source"]);
    const copy = new EvolutionStore(copyDir);
    const restored = await restoreEvolveRuns(
      copy,
      { sessionId: "session-copy", projectId: "project-copy", writableCopy: true },
      { runs: packed.runs },
    );
    const copyId = restored.runIds.get(parentId)!;
    const copyExecutor = new CountingRoundExecutor();
    const copied = await continueFromCommittedRound(copy, copyId, {
      requestId: "v01-copy",
      sessionId: "session-copy",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("B"), spec("C")],
      retrievalEnabled: false,
    }, { executor: copyExecutor });
    assert.deepEqual(copied.reused, []);
    const copiedAgain = await continueFromCommittedRound(copy, copied.childRun.id, {
      requestId: "v01-copy-next",
      sessionId: "session-copy",
      engineRound: 1,
      commitId: "c-v01-copy",
      items: [spec("A"), spec("B"), spec("C")],
      retrievalEnabled: false,
    }, { executor: new CountingRoundExecutor() });
    assert.deepEqual(copiedAgain.executionCounts, { A: 0, B: 0, C: 0 });

    const reopened = new EvolutionStore(sourceDir);
    const coldExecutor = new CountingRoundExecutor(sourceDir);
    const cold = await continueFromCommittedRound(reopened, first.childRun.id, {
      requestId: "v01-cold",
      sessionId: "session-source",
      engineRound: 1,
      commitId: "c-v01-first",
      items: [spec("A"), spec("B"), spec("C")],
      retrievalEnabled: false,
    }, { executor: coldExecutor });
    assert.deepEqual(cold.executionCounts, { A: 0, B: 0, C: 0 });

    const sessions = new SessionStore(historyRoot);
    sessions.setAvailableSkillIds([]);
    await sessions.load();
    const cas = new CasStore(historyRoot);
    const project = await sessions.createProject("v01-history");
    const session = await sessions.createSession(project.id, "s", {}, {}, { allowUnconfiguredModel: true });
    const ref = await cas.put(">seq\nACDE");
    const version = await sessions.createArtifactVersion({
      sessionId: session.id, kind: "dataset", mediaType: "text/plain", logicalName: "seq.fa", content: ref,
    });
    const saved = await saveResearchCase(sessions, cas, session.id, {
      goal: "align", action: "search", outcome: "hit", conditions: "batch A",
      limitations: "one sequence", evidenceVersionIds: [version.version.id],
    });
    const mappings = new PersistentHistoryMappingStore(historyRoot);
    await mappings.load();
    assert.equal((await mappings.commit({
      scopeId: `project:${project.id}`,
      channel: "sequence",
      generation: 1,
      externalId: "mmseqs-1",
      versionId: version.version.id,
      sourceId: "source-a",
      caseId: saved.version.content.hash,
      evidenceVersionId: version.version.id,
      sha256: ref.hash,
    })).accepted, true);
    const sequence: HistoryChannelAdapter = {
      async search() {
        return [{
          channel: "sequence", externalId: "mmseqs-1", objectId: version.version.id, generation: 1,
          basis: { metric: "bits", value: 42, unit: "bit" },
        }];
      },
    };
    const history = await queryResearchHistory(sessions, cas, session.id, {
      object: { versionId: version.version.id }, channels: ["sequence", "structure"],
    }, { adapters: { sequence }, mappings, generation: mappings.generation(`project:${project.id}`) });
    assert.equal(history.channels.find((item) => item.channel === "sequence")?.status, "hits");
    assert.equal(history.channels.find((item) => item.channel === "structure")?.status, "closed");
    assert.equal(history.hits.length, 1);
    assert.equal("score" in history.hits[0]!, false);

    const closed = await queryResearchHistory(sessions, cas, session.id, {
      object: { versionId: version.version.id }, channels: ["sequence", "structure"],
    }, { mappings, generation: mappings.generation(`project:${project.id}`) });
    assert.equal(closed.channels.every((item) => item.status === "closed"), true);
    assert.equal(closed.hits.length, 0);

    await mappings.removeSource(`project:${project.id}`, "source-a");
    const reloaded = new PersistentHistoryMappingStore(historyRoot);
    await reloaded.load();
    assert.equal(reloaded.snapshot(`project:${project.id}`).length, 0);
  } finally {
    await rm(sourceDir, { force: true, recursive: true });
    await rm(copyDir, { force: true, recursive: true });
    await rm(historyRoot, { force: true, recursive: true });
  }
});
