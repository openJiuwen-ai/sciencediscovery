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
 * Continue receipts report this request's adapter-entry counts.
 * The first POST sums known counts by channel name. Replay and child GET
 * report only the current recheck. A closed reread cannot keep old counts.
 * A lookup that omits callCount leaves that channel unknown. An outer lookup
 * throw leaves channel counts unknown. Invalid phase counts stay omitted.
 * CSV fixtures only.
 */

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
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

function csvEmptyLookup(): ContinueHistoryLookup {
  return async () => ({
    called: true,
    elapsedMs: 1,
    nativeVerified: false,
    source: "synthetic-adapter",
    channels: [
      { channel: "sequence", called: true, status: "empty", hits: 0 },
      { channel: "structure", called: true, status: "empty", hits: 0 },
    ],
    hits: [],
  });
}

function channelOf(
  retrieval: ContinueRoundResult["retrieval"],
  channel: "sequence" | "structure",
) {
  return retrieval?.channels.find((entry) => entry.channel === channel);
}

function countsOf(receipt: ContinueRoundResult | undefined) {
  return (["sequence", "structure"] as const).map((name) => {
    const channel = channelOf(receipt?.retrieval, name);
    assert.ok(channel);
    if (channel.callCount !== undefined) assert.equal(channel.called, channel.callCount > 0);
    return channel.callCount;
  });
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
  assert.equal(receipt!.retrieval?.nativeVerified, false);
}

function continueCsv(
  dataDir: string,
  store: EvolutionStore,
  parent: { runId: string; versions: Map<string, string> },
  lookup: ContinueHistoryLookup | undefined,
  requestId: string,
  retrievalEnabled = true,
) {
  return continueFromCommittedRound(store, parent.runId, {
    requestId,
    sessionId: "session-1",
    engineRound: 1,
    commitId: "c1",
    items: [spec("A"), spec("B"), spec("n3")],
    retrievalEnabled,
    retrievalObject: { versionId: "query-csv-v3", locator: "row-4" },
  }, {
    resolveVersion: async (versionId) => {
      const sha256 = parent.versions.get(versionId);
      return sha256 ? { versionId, sha256 } : undefined;
    },
    executor: new CountingRoundExecutor(dataDir),
    ...(lookup ? { retrieveHistory: lookup } : {}),
  });
}

function replayCsv(
  store: EvolutionStore,
  parent: { runId: string; versions: Map<string, string> },
  lookup: ContinueHistoryLookup | undefined,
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
    ...(lookup ? { retrieveHistory: lookup } : {}),
  });
}

for (const scenario of ["normal", "missing-first", "missing-last", "reverse-order"] as const) {
  test("request-local counters " + scenario, async () => {
    const dataDir = temporaryDataDir("request-counters-" + scenario);
    const store = new EvolutionStore(dataDir);
    try {
      const parent = await seedParent(dataDir, store);
      const empty = csvEmptyLookup();
      let phase = 0;
      const ledger = [[1, 1], [1, 0], [0, 1], [1, 0]] as const;
      const lookup: ContinueHistoryLookup = async (input) => {
        const step = phase++;
        const counts = ledger[step]!;
        const response = await empty(input);
        const channels = response.channels.map((row) => {
          const count = counts[row.channel === "sequence" ? 0 : 1];
          const missing = row.channel === "sequence" &&
            ((scenario === "missing-first" && step === 0) || (scenario === "missing-last" && step === 1));
          return {
            ...row,
            called: count === 1,
            status: count ? "empty" : "closed",
            ...(missing ? {} : { callCount: count }),
          };
        });
        if (scenario === "reverse-order" && step === 1) channels.reverse();
        return { ...response, channels };
      };
      const id = "empty-request-counts";
      const first = await continueCsv(dataDir, store, parent, lookup, id);
      const replay = await replayCsv(store, parent, lookup, id);
      const reread = await readContinueReceiptForChild(store, first.childRun.id, lookup);
      assertIdentity(replay, first);
      assertIdentity(reread, first);
      assert.equal(phase, 4);
      assert.deepEqual(countsOf(first), [scenario.startsWith("missing-") ? undefined : 2, 1]);
      assert.deepEqual(countsOf(replay), [0, 1]);
      assert.deepEqual(countsOf(reread), [1, 0]);
      assert.deepEqual(first.executionCounts, { A: 0, B: 0, n3: 1 });
    } finally {
      await rm(dataDir, { force: true, recursive: true });
    }
  });
}

test("legacy lookup without callCount stays unknown and is not inferred", async () => {
  const dataDir = temporaryDataDir("request-counters-legacy");
  const store = new EvolutionStore(dataDir);
  try {
    const parent = await seedParent(dataDir, store);
    const lookup = csvEmptyLookup();
    const first = await continueCsv(dataDir, store, parent, lookup, "legacy-counts");
    const replay = await replayCsv(store, parent, lookup, "legacy-counts");
    const reread = await readContinueReceiptForChild(store, first.childRun.id, lookup);
    assert.deepEqual(countsOf(first), [undefined, undefined]);
    assert.deepEqual(countsOf(replay), [undefined, undefined]);
    assert.deepEqual(countsOf(reread), [undefined, undefined]);
    assert.equal(channelOf(first.retrieval, "sequence")?.called, true);
    assert.equal(first.retrieval?.hits.length, 0);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("closed continue and closed reread report zero instead of old counts", async () => {
  const dataDir = temporaryDataDir("request-counters-closed");
  const store = new EvolutionStore(dataDir);
  try {
    const parent = await seedParent(dataDir, store);
    const lookup: ContinueHistoryLookup = async (input) => {
      const response = await csvEmptyLookup()(input);
      return {
        ...response,
        channels: response.channels.map((channel) => ({ ...channel, callCount: 1 })),
      };
    };
    const closed = await continueCsv(dataDir, store, parent, lookup, "closed-first", false);
    assert.equal(closed.retrieval?.called, false);
    assert.equal(closed.retrieval?.elapsedMs, 0);
    assert.deepEqual(countsOf(closed), [0, 0]);

    const first = await continueCsv(dataDir, store, parent, lookup, "open-then-close");
    assert.deepEqual(countsOf(first), [2, 2]);
    const reread = await readContinueReceiptForChild(store, first.childRun.id);
    assert.ok(reread);
    assert.equal(reread!.retrieval?.called, false);
    assert.equal(reread!.retrieval?.elapsedMs, 0);
    assert.deepEqual(countsOf(reread), [0, 0]);
    const replay = await replayCsv(store, parent, undefined, "open-then-close");
    assert.equal(replay.retrieval?.called, false);
    assert.equal(replay.retrieval?.elapsedMs, 0);
    assert.deepEqual(countsOf(replay), [0, 0]);
    assertIdentity(replay, first);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("unconfigured lookup reports zero counts", async () => {
  const dataDir = temporaryDataDir("request-counters-unconfigured");
  const store = new EvolutionStore(dataDir);
  try {
    const parent = await seedParent(dataDir, store);
    const first = await continueCsv(dataDir, store, parent, undefined, "unconfigured-counts");
    assert.equal(first.retrieval?.called, false);
    assert.equal(first.retrieval?.elapsedMs, 0);
    assert.deepEqual(countsOf(first), [0, 0]);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

for (const mode of ["GET", "replay", "restart"] as const) {
  test("opaque lookup failure " + mode, async () => {
    const dataDir = temporaryDataDir("opaque-" + mode);
    const store = new EvolutionStore(dataDir);
    try {
      const parent = await seedParent(dataDir, store);
      const id = "unknown-counters";
      const first = await continueCsv(dataDir, store, parent, csvEmptyLookup(), id);
      let entered = 0;
      const opaque: ContinueHistoryLookup = async () => {
        entered += 1;
        throw new Error("opaque transport failed after dispatch");
      };
      const verified = mode === "replay"
        ? await replayCsv(store, parent, opaque, id)
        : await readContinueReceiptForChild(
          mode === "restart" ? new EvolutionStore(dataDir) : store,
          first.childRun.id,
          opaque,
        );
      assertIdentity(verified, first);
      assert.equal(entered, 1);
      assert.equal(verified?.retrieval?.called, true);
      assert.equal(verified?.retrieval?.hits.length, 0);
      assert.equal(verified?.retrieval?.channels.length, 2);
      assert.equal(typeof verified?.retrieval?.elapsedMs, "number");
      assert.deepEqual(countsOf(verified), [undefined, undefined]);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
}

test("first POST opaque lookup throw leaves channel counts unknown", async () => {
  const dataDir = temporaryDataDir("opaque-first");
  const store = new EvolutionStore(dataDir);
  try {
    const parent = await seedParent(dataDir, store);
    const first = await continueCsv(dataDir, store, parent, async () => {
      throw new Error("opaque transport failed after dispatch");
    }, "opaque-first");
    assert.equal(first.retrieval?.called, true);
    assert.equal(first.retrieval?.hits.length, 0);
    assert.deepEqual(countsOf(first), [undefined, undefined]);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("known single-channel failure still reports this query count", async () => {
  const dataDir = temporaryDataDir("known-single-failure");
  const store = new EvolutionStore(dataDir);
  try {
    const parent = await seedParent(dataDir, store);
    const lookup: ContinueHistoryLookup = async (input) => {
      const response = await csvEmptyLookup()(input);
      return {
        ...response,
        channels: [
          { channel: "sequence", called: true, callCount: 1, status: "empty", hits: 0 },
          { channel: "structure", called: true, callCount: 1, status: "unavailable", reason: "structure adapter failed", hits: 0 },
        ],
      };
    };
    const first = await continueCsv(dataDir, store, parent, lookup, "known-single");
    const reread = await readContinueReceiptForChild(store, first.childRun.id, lookup);
    assert.deepEqual(countsOf(first), [2, 2]);
    assert.deepEqual(countsOf(reread), [1, 1]);
    assert.equal(channelOf(reread?.retrieval, "structure")?.status, "unavailable");
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

for (const scenario of ["overflow", "inconsistent", "negative", "fractional", "missing", "multiple"] as const) {
  test("invalid phase count " + scenario, async () => {
    const dataDir = temporaryDataDir("invalid-phase-" + scenario);
    const store = new EvolutionStore(dataDir);
    try {
      const parent = await seedParent(dataDir, store);
      let phase = 0;
      const empty = csvEmptyLookup();
      const lookup: ContinueHistoryLookup = async (input) => {
        const step = phase++;
        const response = await empty(input);
        const value = step === 1 ? 1 : ({
          overflow: Number.MAX_SAFE_INTEGER, inconsistent: 1, negative: -1,
          fractional: 0.5, missing: undefined, multiple: 2,
        })[scenario];
        return {
          ...response,
          channels: response.channels.map((row) => row.channel === "sequence"
            ? {
              ...row,
              called: !(step === 0 && scenario === "inconsistent"),
              ...(value === undefined ? {} : { callCount: value }),
            }
            : { ...row, called: true, callCount: 1 }),
        };
      };
      const first = await continueCsv(dataDir, store, parent, lookup, "unknown-phase");
      assert.equal(phase, 2);
      assert.equal(channelOf(first.retrieval, "structure")?.callCount, 2);
      assert.equal(channelOf(first.retrieval, "sequence")?.callCount, scenario === "multiple" ? 3 : undefined);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
}
