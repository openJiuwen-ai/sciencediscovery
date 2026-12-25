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

type AdapterCounts = { sequence: number; structure: number };

function csvLookup(
  seen: Array<{ versionId: string; locator?: string }>,
  extraHit = false,
  originalHit = true,
  counts?: AdapterCounts,
): ContinueHistoryLookup {
  return async ({ object }) => {
    seen.push(object);
    if (counts) {
      counts.sequence += 1;
      counts.structure += 1;
    }
    const matched = object.versionId === "query-csv-v3" && object.locator === "row-4";
    const hits = matched && originalHit ? [{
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

function csvEmptyLookup(seen: Array<{ versionId: string; locator?: string }>): ContinueHistoryLookup {
  return csvLookup(seen, false, false);
}

function channelOf(
  retrieval: ContinueRoundResult["retrieval"],
  channel: "sequence" | "structure",
) {
  return retrieval?.channels.find((entry) => entry.channel === channel);
}

function assertIdentity(
  receipt: ContinueRoundResult | undefined,
  expected: ContinueRoundResult,
) {
  assert.ok(receipt);
  assert.equal(receipt!.requestId, expected.requestId);
  assert.equal(receipt!.childRun.id, expected.childRun.id);
  assert.equal(receipt!.parentRunId, expected.parentRunId);
  assert.deepEqual(receipt!.executionCounts, expected.executionCounts);
  assert.deepEqual(receipt!.reused, expected.reused);
  assert.equal(receipt!.retrieval?.nativeVerified, false);
}

function assertEmptyChannels(retrieval: ContinueRoundResult["retrieval"]) {
  assert.equal(retrieval?.hits.length, 0);
  assert.equal(channelOf(retrieval, "sequence")?.status, "empty");
  assert.equal(channelOf(retrieval, "sequence")?.hits, 0);
  assert.equal(channelOf(retrieval, "structure")?.status, "empty");
  assert.equal(channelOf(retrieval, "structure")?.hits, 0);
}

function assertDegraded(
  retrieval: ContinueRoundResult["retrieval"],
  called: boolean,
  reason: string,
) {
  assert.equal(retrieval?.hits.length, 0);
  assert.equal(retrieval?.called, called);
  assert.equal(retrieval?.source, "none");
  assert.equal(retrieval?.nativeVerified, false);
  assert.equal(retrieval?.reason, reason);
  if (!called) assert.equal(retrieval?.elapsedMs, 0);
  for (const channel of retrieval?.channels ?? []) {
    assert.equal(channel.called, false);
    assert.equal(channel.status, "unavailable");
    assert.equal(channel.hits, 0);
    assert.equal(channel.reason, reason);
  }
}

function replayCsv(
  store: EvolutionStore,
  parent: { runId: string; versions: Map<string, string> },
  lookup: ContinueHistoryLookup,
  requestId: string,
) {
  return continueFromCommittedRound(store, parent.runId, {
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
    retrieveHistory: lookup,
  });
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
    assertDegraded(withoutReader?.retrieval, false, "history query is not configured");
    assertIdentity(withoutReader, continued);

    const thrown = await readContinueReceiptForChild(store, continued.childRun.id, async () => {
      throw new Error("history reader failed");
    });
    assertDegraded(thrown?.retrieval, true, "history reader failed");
    assertIdentity(thrown, continued);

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
    assertDegraded(legacy?.retrieval, false, "receipt is missing the original query object");
    assertIdentity(legacy, continued);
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

test("recheck recomputes channel status from retained original hits", async () => {
  const dataDir = temporaryDataDir("receipt-status-retain");
  const store = new EvolutionStore(dataDir);
  try {
    const parent = await seedParent(dataDir, store);
    const continued = await continueCsv(dataDir, store, parent, csvLookup([]), "req-csv-status");
    assert.equal(continued.retrieval?.hits.length, 1);
    assert.equal(channelOf(continued.retrieval, "sequence")?.status, "hits");
    assert.equal(channelOf(continued.retrieval, "sequence")?.hits, 1);
    assert.equal(channelOf(continued.retrieval, "structure")?.status, "empty");
    assert.equal(channelOf(continued.retrieval, "structure")?.hits, 0);

    const seen: Array<{ versionId: string; locator?: string }> = [];
    const unrelatedOnly = csvLookup(seen, true, false);
    const reread = await readContinueReceiptForChild(store, continued.childRun.id, unrelatedOnly);
    assert.deepEqual(seen, [{ versionId: "query-csv-v3", locator: "row-4" }]);
    assertIdentity(reread, continued);
    assertEmptyChannels(reread?.retrieval);
    assert.equal(reread?.retrieval?.hits.some((hit) => hit.caseId === "case-unrelated"), false);
    assert.equal(reread?.retrieval?.called, true);
    assert.equal(reread?.retrieval?.source, "synthetic-adapter");

    const replay = await continueFromCommittedRound(store, parent.runId, {
      requestId: "req-csv-status",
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
      retrieveHistory: unrelatedOnly,
    });
    assertIdentity(replay, continued);
    assertEmptyChannels(replay.retrieval);
    assert.equal(replay.retrieval?.hits.some((hit) => hit.caseId === "case-unrelated"), false);

    const restarted = new EvolutionStore(dataDir);
    await restarted.initialize();
    const afterRestart = await readContinueReceiptForChild(restarted, continued.childRun.id, unrelatedOnly);
    assertIdentity(afterRestart, continued);
    assertEmptyChannels(afterRestart?.retrieval);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("zero-hit receipts stay empty and single-channel hits stay consistent", async () => {
  const dataDir = temporaryDataDir("receipt-status-empty");
  const store = new EvolutionStore(dataDir);
  try {
    const parent = await seedParent(dataDir, store);
    const empty = await continueCsv(dataDir, store, parent, csvEmptyLookup([]), "req-csv-empty");
    assertEmptyChannels(empty.retrieval);
    assert.equal(empty.retrieval?.called, true);

    const emptyReread = await readContinueReceiptForChild(store, empty.childRun.id, csvEmptyLookup([]));
    assertIdentity(emptyReread, empty);
    assertEmptyChannels(emptyReread?.retrieval);
    assert.equal(emptyReread?.retrieval?.called, true);

    const emptyReplay = await continueFromCommittedRound(store, parent.runId, {
      requestId: "req-csv-empty",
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
      retrieveHistory: csvEmptyLookup([]),
    });
    assertIdentity(emptyReplay, empty);
    assertEmptyChannels(emptyReplay.retrieval);

    const emptyWithoutReader = await readContinueReceiptForChild(store, empty.childRun.id);
    assertDegraded(emptyWithoutReader?.retrieval, false, "history query is not configured");
    assertIdentity(emptyWithoutReader, empty);

    const parent2 = await seedParent(dataDir, store);
    const single = await continueCsv(dataDir, store, parent2, csvLookup([]), "req-csv-single");
    const singleReread = await readContinueReceiptForChild(store, single.childRun.id, csvLookup([]));
    assertIdentity(singleReread, single);
    assert.equal(singleReread?.retrieval?.hits.length, 1);
    assert.equal(singleReread?.retrieval?.hits[0]?.caseId, "case-csv");
    assert.equal(channelOf(singleReread?.retrieval, "sequence")?.status, "hits");
    assert.equal(channelOf(singleReread?.retrieval, "sequence")?.hits, 1);
    assert.equal(channelOf(singleReread?.retrieval, "structure")?.status, "empty");
    assert.equal(channelOf(singleReread?.retrieval, "structure")?.hits, 0);
    assert.equal(singleReread?.retrieval?.nativeVerified, false);

    const unavailable: ContinueHistoryLookup = async (input) => {
      const found = await csvLookup([])(input);
      return {
        ...found,
        channels: found.channels.map((channel) => channel.channel === "structure"
          ? { ...channel, status: "unavailable", reason: "structure channel closed for this fixture", hits: 0 }
          : channel),
      };
    };
    const unavailableReread = await readContinueReceiptForChild(store, single.childRun.id, unavailable);
    assertIdentity(unavailableReread, single);
    assert.equal(channelOf(unavailableReread?.retrieval, "sequence")?.status, "hits");
    assert.equal(channelOf(unavailableReread?.retrieval, "sequence")?.hits, 1);
    assert.equal(channelOf(unavailableReread?.retrieval, "structure")?.status, "unavailable");
    assert.equal(channelOf(unavailableReread?.retrieval, "structure")?.hits, 0);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("revoked original hits replay and restart as empty without new citations", async () => {
  const dataDir = temporaryDataDir("receipt-status-revoke");
  const store = new EvolutionStore(dataDir);
  try {
    const parent = await seedParent(dataDir, store);
    const continued = await continueCsv(dataDir, store, parent, csvLookup([]), "req-csv-revoke");
    assert.equal(continued.retrieval?.hits[0]?.caseId, "case-csv");

    const revoked = csvLookup([], false, false);
    const replay = await continueFromCommittedRound(store, parent.runId, {
      requestId: "req-csv-revoke",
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
      retrieveHistory: revoked,
    });
    assertIdentity(replay, continued);
    assertEmptyChannels(replay.retrieval);
    assert.equal(replay.retrieval?.hits.some((hit) => hit.citations.some((citation) => citation.name === "other.csv")), false);

    const restarted = new EvolutionStore(dataDir);
    await restarted.initialize();
    const afterRestart = await readContinueReceiptForChild(restarted, continued.childRun.id, revoked);
    assertIdentity(afterRestart, continued);
    assertEmptyChannels(afterRestart?.retrieval);
    assert.equal(afterRestart?.retrieval?.hits.some((hit) => hit.caseId === "case-csv"), false);

    const thrown = await readContinueReceiptForChild(restarted, continued.childRun.id, async () => {
      throw new Error("history reader failed");
    });
    assertDegraded(thrown?.retrieval, true, "history reader failed");
    assertIdentity(thrown, continued);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("precheck throw keeps outer called and leaves undispatched channels false", async () => {
  const dataDir = temporaryDataDir("receipt-channel-called");
  const store = new EvolutionStore(dataDir);
  try {
    const parent = await seedParent(dataDir, store);
    const firstCounts: AdapterCounts = { sequence: 0, structure: 0 };
    const continued = await continueCsv(
      dataDir, store, parent, csvLookup([], false, true, firstCounts), "req-csv-called",
    );
    assert.deepEqual(firstCounts, { sequence: 2, structure: 2 });
    assert.equal(continued.retrieval?.called, true);
    assert.equal(continued.retrieval?.source, "synthetic-adapter");
    assert.equal(continued.retrieval?.hits[0]?.caseId, "case-csv");
    assert.equal(channelOf(continued.retrieval, "sequence")?.called, true);
    assert.equal(channelOf(continued.retrieval, "structure")?.called, true);
    assert.equal(continued.executionCounts.n3, 1);

    const throwCounts: AdapterCounts = { sequence: 0, structure: 0 };
    const throwBeforeAdapters: ContinueHistoryLookup = async () => {
      const precheckFailed = true;
      if (precheckFailed) throw new Error("history reader failed");
      throwCounts.sequence += 1;
      throwCounts.structure += 1;
      return await csvLookup([])({ sessionId: "session-1", object: { versionId: "query-csv-v3", locator: "row-4" } });
    };
    const reread = await readContinueReceiptForChild(store, continued.childRun.id, throwBeforeAdapters);
    assert.deepEqual(throwCounts, { sequence: 0, structure: 0 });
    assertDegraded(reread?.retrieval, true, "history reader failed");
    assertIdentity(reread, continued);
    assert.equal(channelOf(reread?.retrieval, "sequence")?.called, false);
    assert.equal(channelOf(reread?.retrieval, "structure")?.called, false);

    const replay = await replayCsv(store, parent, throwBeforeAdapters, "req-csv-called");
    assert.deepEqual(throwCounts, { sequence: 0, structure: 0 });
    assertDegraded(replay.retrieval, true, "history reader failed");
    assertIdentity(replay, continued);

    const firstThrowParent = await seedParent(dataDir, store);
    const firstThrowCounts: AdapterCounts = { sequence: 0, structure: 0 };
    const firstThrow = await continueCsv(dataDir, store, firstThrowParent, async () => {
      const precheckFailed = true;
      if (precheckFailed) throw new Error("history reader failed");
      firstThrowCounts.sequence += 1;
      firstThrowCounts.structure += 1;
      return await csvLookup([])({ sessionId: "session-1", object: { versionId: "query-csv-v3", locator: "row-4" } });
    }, "req-csv-first-throw");
    assert.deepEqual(firstThrowCounts, { sequence: 0, structure: 0 });
    assert.equal(firstThrow.retrieval?.called, true);
    assert.equal(firstThrow.retrieval?.source, "none");
    assert.equal(firstThrow.retrieval?.nativeVerified, false);
    assert.equal(firstThrow.retrieval?.hits.length, 0);
    assert.equal(channelOf(firstThrow.retrieval, "sequence")?.called, false);
    assert.equal(channelOf(firstThrow.retrieval, "structure")?.called, false);
    assert.equal(channelOf(firstThrow.retrieval, "sequence")?.status, "unavailable");
    assert.equal(channelOf(firstThrow.retrieval, "structure")?.status, "unavailable");
    assert.equal(firstThrow.executionCounts.A, 0);
    assert.equal(firstThrow.executionCounts.B, 0);
    assert.equal(firstThrow.executionCounts.n3, 1);

    const healthyCounts: AdapterCounts = { sequence: 0, structure: 0 };
    const healthy = await readContinueReceiptForChild(
      store, continued.childRun.id, csvLookup([], false, true, healthyCounts),
    );
    assert.deepEqual(healthyCounts, { sequence: 1, structure: 1 });
    assertIdentity(healthy, continued);
    assert.equal(healthy?.retrieval?.hits[0]?.caseId, "case-csv");
    assert.equal(healthy?.retrieval?.source, "synthetic-adapter");
    assert.equal(channelOf(healthy?.retrieval, "sequence")?.status, "hits");
    assert.equal(channelOf(healthy?.retrieval, "sequence")?.called, true);
    assert.equal(channelOf(healthy?.retrieval, "structure")?.status, "empty");
    assert.equal(channelOf(healthy?.retrieval, "structure")?.called, true);

    const failCounts: AdapterCounts = { sequence: 0, structure: 0 };
    const structureFailed: ContinueHistoryLookup = async (input) => {
      failCounts.sequence += 1;
      failCounts.structure += 1;
      const found = await csvLookup([])(input);
      return {
        ...found,
        channels: found.channels.map((channel) => channel.channel === "structure"
          ? {
            ...channel,
            called: true,
            status: "unavailable",
            reason: "structure adapter failed",
            hits: 0,
          }
          : { ...channel, called: true }),
      };
    };
    const failedReread = await readContinueReceiptForChild(store, continued.childRun.id, structureFailed);
    assert.deepEqual(failCounts, { sequence: 1, structure: 1 });
    assertIdentity(failedReread, continued);
    assert.equal(failedReread?.retrieval?.hits[0]?.caseId, "case-csv");
    assert.equal(failedReread?.retrieval?.source, "synthetic-adapter");
    assert.equal(channelOf(failedReread?.retrieval, "sequence")?.called, true);
    assert.equal(channelOf(failedReread?.retrieval, "sequence")?.status, "hits");
    assert.equal(channelOf(failedReread?.retrieval, "structure")?.called, true);
    assert.equal(channelOf(failedReread?.retrieval, "structure")?.status, "unavailable");
    assert.equal(channelOf(failedReread?.retrieval, "structure")?.hits, 0);

    const failedReplay = await replayCsv(store, parent, structureFailed, "req-csv-called");
    assert.deepEqual(failCounts, { sequence: 2, structure: 2 });
    assertIdentity(failedReplay, continued);
    assert.equal(channelOf(failedReplay.retrieval, "structure")?.called, true);
    assert.equal(channelOf(failedReplay.retrieval, "structure")?.status, "unavailable");
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

// A completed lookup returns its own duration. Time passing between measuring
// it and returning the result is observable only by the outer clock.
for (const example of [
  { label: "zero at preflight", measured: [0, 7, 0, 0], expected: [7, 0, 0] },
  { label: "zero at final check", measured: [7, 0, 0, 0], expected: [7, 0, 0] },
  { label: "positive control", measured: [3, 5, 7, 11], expected: [8, 7, 11] },
  { label: "missing field control", measured: [undefined, undefined, undefined, undefined], expected: [40, 13, 17] },
] as const) {
  test("receipt clock " + example.label, async () => {
    const dataDir = temporaryDataDir("receipt-clock");
    const originalNow = Date.now;
    try {
      const store = new EvolutionStore(dataDir);
      const parent = await seedParent(dataDir, store);
      const empty = csvEmptyLookup([]);
      const outer = [11, 29, 13, 17] as const;
      const observed: Array<number | undefined> = [];
      let clock = originalNow();
      Date.now = () => clock;
      const lookup: ContinueHistoryLookup = async (input) => {
        const index = observed.length;
        const advance = outer[index];
        if (advance === undefined) throw new Error("unexpected lookup");
        const result = await empty(input);
        const measured = example.measured[index];
        if (measured === undefined) {
          // Negative control only. The typed API requires elapsedMs.
          Reflect.deleteProperty(result, "elapsedMs");
        } else {
          result.elapsedMs = measured;
        }
        observed.push(result.elapsedMs);
        clock += advance;
        return result;
      };

      const id = "receipt-clock-test";
      const first = await continueCsv(dataDir, store, parent, lookup, id);
      assert.equal(observed.length, 2);
      const replay = await replayCsv(store, parent, lookup, id);
      assert.equal(observed.length, 3);
      const reread = await readContinueReceiptForChild(store, first.childRun.id, lookup);
      assert.ok(reread);
      assert.deepEqual(observed, example.measured);
      assertIdentity(replay, first);
      assertIdentity(reread, first);
      const actual = [first, replay, reread].map((record) => {
        assertEmptyChannels(record.retrieval);
        assert.equal(record.retrieval?.called, true);
        return record.retrieval?.elapsedMs;
      });
      assert.deepEqual(actual, example.expected, "submit / same-ID replay / child receipt");
    } finally {
      Date.now = originalNow;
      await rm(dataDir, { recursive: true, force: true });
    }
  });
}
