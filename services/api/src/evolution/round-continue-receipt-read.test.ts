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
 * Child-run continue receipts recheck the original query object and locator.
 * Citations are verified evidence, not a second query. Synthetic CSV only.
 */

import { createHash } from "node:crypto";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import type { EvolveGoal } from "@sciencediscovery/schema";

import { RoundCommitLog, type RoundManifestItem } from "./round-commit.js";
import {
  CountingRoundExecutor,
  continueFromCommittedRound,
  readContinueReceiptForChild,
  writeRoundVersion,
  type ContinueHistoryLookup,
  type ContinueItemSpec,
  type ContinueRoundResult,
} from "./round-continue.js";
import { publishRoundManifest } from "./round-manifest.js";
import { EvolutionStore } from "./store.js";

function temporaryDataDir(name: string): string {
  return resolve(process.cwd(), ".tmp", `${name}-${Date.now()}-${process.pid}`);
}

function receiptFiles(dataDir: string, requestId: string): string[] {
  return [
    resolve(dataDir, "evolution", "continue-requests", `${requestId}.json`),
    resolve(dataDir, "evolution", "continue-requests", "receipts", `${createHash("sha256").update(requestId, "utf8").digest("hex")}.json`),
  ];
}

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

function publishedItem(item: ContinueItemSpec, versionId: string, sha256: string): RoundManifestItem {
  return { ...item, status: "completed", versionId, sha256 };
}

async function seedParent(dataDir: string, store: EvolutionStore) {
  await store.initialize();
  const run = await store.createRun({ goal: goal(), sessionId: "session-1", projectId: "project-1" });
  const accepted = await new RoundCommitLog(dataDir).accept(run.id, {
    type: "round_completed", engineRound: 1, commitId: "c1",
  }, 4);
  assert.equal(accepted.accepted, true);
  if (!accepted.accepted) throw new Error("parent commit was not accepted");
  const versions = new Map([["ver-a", "hash-a"], ["ver-b", "hash-b"]]);
  for (const [versionId, sha256] of versions) {
    await writeRoundVersion(dataDir, { versionId, sha256 });
  }
  const published = await publishRoundManifest(dataDir, accepted.commit, [
    publishedItem(spec("A"), "ver-a", "hash-a"),
    publishedItem(spec("B"), "ver-b", "hash-b"),
  ], async (versionId) => {
    const sha256 = versions.get(versionId);
    return sha256 ? { versionId, sha256 } : undefined;
  });
  assert.equal(published.published, true);
  await store.finishRun(run.id, "succeeded");
  return { runId: run.id, versions };
}

function csvLookup(seen: Array<{ versionId: string; locator?: string }>, extraHit = false): ContinueHistoryLookup {
  return async ({ object }) => {
    seen.push(object);
    const matched = object.versionId === "query-csv-v3" && object.locator === "row-4";
    const hits = matched ? [{
      caseId: "case-csv",
      citations: [{ name: "evidence-csv-v2", version: 2, sha256: "hash-evidence", versionId: "evidence-csv-v2" }],
      channels: [{ channel: "sequence" as const, basis: { metric: "bits", value: 42, unit: "bit" } }],
    }] : [];
    if (matched && extraHit) {
      hits.push({
        caseId: "case-unrelated",
        citations: [{ name: "other.csv", version: 1, sha256: "hash-other", versionId: "other-v1" }],
        channels: [{ channel: "sequence" as const, basis: { metric: "bits", value: 7, unit: "bit" } }],
      });
    }
    return {
      called: true,
      elapsedMs: 1,
      nativeVerified: false,
      source: "synthetic-adapter",
      channels: [
        { channel: "sequence", called: true, status: hits.length ? "hits" : "empty", hits: hits.length },
        { channel: "structure", called: true, status: "empty", hits: 0 },
      ],
      hits,
    };
  };
}

async function continueCsv(
  dataDir: string,
  store: EvolutionStore,
  parent: { runId: string; versions: Map<string, string> },
  lookup: ContinueHistoryLookup,
  requestId: string,
) {
  return await continueFromCommittedRound(store, parent.runId, {
    requestId,
    sessionId: "session-1",
    engineRound: 1,
    commitId: "c1",
    items: [spec("A"), spec("B"), spec("n3")],
    retrievalEnabled: true,
    retrievalObject: { versionId: "query-csv-v3", locator: "row-4" },
  }, {
    resolveVersion: async (versionId) => {
      const sha256 = parent.versions.get(versionId);
      return sha256 ? { versionId, sha256 } : undefined;
    },
    executor: new CountingRoundExecutor(dataDir),
    retrieveHistory: lookup,
  });
}

test("child receipt rechecks the original CSV query object and locator", async () => {
  const dataDir = temporaryDataDir("receipt-csv-locator");
  const store = new EvolutionStore(dataDir);
  try {
    const parent = await seedParent(dataDir, store);
    const seen: Array<{ versionId: string; locator?: string }> = [];
    const lookup = csvLookup(seen);
    const continued = await continueCsv(dataDir, store, parent, lookup, "req-csv-locator");
    assert.equal(continued.retrievalObject?.versionId, "query-csv-v3");
    assert.equal(continued.retrievalObject?.locator, "row-4");
    assert.equal(continued.retrieval?.hits.length, 1);
    assert.equal(continued.executionCounts.A, 0);
    assert.equal(continued.executionCounts.B, 0);
    assert.equal(continued.executionCounts.n3, 1);

    seen.length = 0;
    const reread = await readContinueReceiptForChild(store, continued.childRun.id, csvLookup(seen, true));
    assert.ok(reread);
    assert.deepEqual(seen, [{ versionId: "query-csv-v3", locator: "row-4" }]);
    assert.equal(reread!.retrieval?.hits.length, 1);
    assert.equal(reread!.retrieval?.hits[0]?.citations[0]?.name, "evidence-csv-v2");
    assert.equal(reread!.retrieval?.hits.some((hit) => hit.caseId === "case-unrelated"), false);
    assert.equal(reread!.executionCounts.n3, 1);

    const replay = await continueFromCommittedRound(store, parent.runId, {
      requestId: "req-csv-locator",
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("B"), spec("n3")],
      retrievalEnabled: true,
      retrievalObject: { versionId: "query-csv-v3", locator: "row-4" },
    }, {
      resolveVersion: async (versionId) => {
        const sha256 = parent.versions.get(versionId);
        return sha256 ? { versionId, sha256 } : undefined;
      },
      retrieveHistory: lookup,
    });
    assert.equal(replay.childRun.id, continued.childRun.id);
    assert.equal(replay.retrieval?.hits.length, 1);
    assert.equal(replay.executionCounts.n3, 1);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("unverifiable citations degrade without dropping execution counts", async () => {
  const dataDir = temporaryDataDir("receipt-degrade");
  const store = new EvolutionStore(dataDir);
  try {
    const parent = await seedParent(dataDir, store);
    const lookup = csvLookup([]);
    const continued = await continueCsv(dataDir, store, parent, lookup, "req-csv-degrade");
    assert.equal(continued.retrieval?.hits.length, 1);

    const withoutReader = await readContinueReceiptForChild(store, continued.childRun.id);
    assert.equal(withoutReader?.retrieval?.hits.length, 0);
    assert.equal(Boolean(withoutReader?.retrieval?.reason), true);
    assert.equal(withoutReader?.executionCounts.n3, 1);
    assert.deepEqual(withoutReader?.reused, ["A", "B"]);

    const thrown = await readContinueReceiptForChild(store, continued.childRun.id, async () => {
      throw new Error("history reader failed");
    });
    assert.equal(thrown?.childRun.id, continued.childRun.id);
    assert.equal(thrown?.retrieval?.hits.length, 0);
    assert.equal(thrown?.retrieval?.reason, "history reader failed");
    assert.equal(thrown?.executionCounts.A, 0);
    assert.equal(thrown?.executionCounts.n3, 1);

    for (const path of receiptFiles(dataDir, "req-csv-degrade")) {
      try {
        const receipt = JSON.parse(await readFile(path, "utf8")) as { result: ContinueRoundResult };
        delete receipt.result.retrievalObject;
        await writeFile(path, `${JSON.stringify(receipt)}\n`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    const legacy = await readContinueReceiptForChild(store, continued.childRun.id, lookup);
    assert.equal(legacy?.retrieval?.hits.length, 0);
    assert.equal(legacy?.retrieval?.reason, "receipt is missing the original query object");
    assert.equal(legacy?.executionCounts.n3, 1);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a deleted child, damaged unrelated intent and lost session stay closed", async () => {
  const dataDir = temporaryDataDir("receipt-live-child");
  const store = new EvolutionStore(dataDir);
  try {
    const parent = await seedParent(dataDir, store);
    const lookup = csvLookup([]);
    const continued = await continueCsv(dataDir, store, parent, lookup, "req-csv-live");

    await mkdir(resolve(dataDir, "evolution", "continue-requests"), { recursive: true });
    await writeFile(resolve(dataDir, "evolution", "continue-requests", "unrelated.intent.json"), "{not-json");
    const healthy = await readContinueReceiptForChild(store, continued.childRun.id, lookup);
    assert.equal(healthy?.childRun.id, continued.childRun.id);
    assert.equal(healthy?.retrieval?.hits.length, 1);

    const lost = await readContinueReceiptForChild(store, continued.childRun.id, lookup, {
      assertSessionWritable: () => ({ id: "session-1", projectId: "project-1" }),
      getSession: () => undefined,
    });
    assert.equal(lost, undefined);

    const deleted = await readContinueReceiptForChild(store, continued.childRun.id, async (input) => {
      await store.deleteRun(continued.childRun.id);
      return await lookup(input);
    });
    assert.equal(deleted, undefined);
    assert.equal(await readContinueReceiptForChild(store, continued.childRun.id, lookup), undefined);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});
