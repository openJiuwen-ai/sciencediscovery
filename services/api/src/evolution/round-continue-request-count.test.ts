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
 * CSV fixtures only. Same-request disk recovery sums this POST's lookups.
 * Replay and a new store instance report only the current query.
 * If finishRun persists succeeded and then throws, recovery still includes
 * the preflight lookup that already ran.
 */

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import io, { rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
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

type LookupRow = {
  sequence?: number;
  structure?: number;
  elapsedMs: number;
};

function csvLookupFromRow(row: LookupRow): Awaited<ReturnType<ContinueHistoryLookup>> {
  const sequenceCalled = (row.sequence ?? 0) > 0;
  const structureCalled = (row.structure ?? 0) > 0;
  return {
    called: sequenceCalled || structureCalled,
    elapsedMs: row.elapsedMs,
    nativeVerified: false,
    source: "synthetic-adapter",
    channels: [
      {
        channel: "sequence",
        called: sequenceCalled,
        status: sequenceCalled ? "empty" : "closed",
        hits: 0,
        ...(row.sequence === undefined ? {} : { callCount: row.sequence }),
      },
      {
        channel: "structure",
        called: structureCalled,
        status: structureCalled ? "empty" : "closed",
        hits: 0,
        ...(row.structure === undefined ? {} : { callCount: row.structure }),
      },
    ],
    hits: [],
  };
}

function sumKnownRows(rows: LookupRow[]) {
  const sumChannel = (name: "sequence" | "structure") => {
    let total = 0;
    for (const row of rows) {
      const value = row[name];
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return undefined;
      total += value;
    }
    return total;
  };
  return {
    counts: [sumChannel("sequence"), sumChannel("structure")] as const,
    elapsedMs: rows.reduce((total, row) => total + row.elapsedMs, 0),
  };
}

async function withWriteFailures(
  dataDir: string,
  match: (path: string, body: unknown) => boolean,
  failures: number,
  run: () => Promise<void>,
): Promise<void> {
  const original = io.writeFile;
  let injected = 0;
  io.writeFile = (async (path: unknown, data: unknown, ...args: unknown[]) => {
    if (injected < failures && String(path).startsWith(`${dataDir}/`) && typeof data === "string") {
      let body: unknown;
      try { body = JSON.parse(data); } catch { body = undefined; }
      if (match(String(path), body)) {
        injected += 1;
        throw Object.assign(new Error("injected continue write failure"), { code: "EIO" });
      }
    }
    return (original as (...params: unknown[]) => Promise<void>)(path, data, ...args);
  }) as typeof original;
  syncBuiltinESMExports();
  try {
    await run();
    assert.equal(injected, failures);
  } finally {
    io.writeFile = original;
    syncBuiltinESMExports();
  }
}

function trackedLookup(plan: LookupRow[], ledger: { entries: number; rows: LookupRow[] }): ContinueHistoryLookup {
  return async () => {
    const row = plan[ledger.entries];
    assert.ok(row, "lookup plan exhausted");
    ledger.entries += 1;
    ledger.rows.push(row);
    return csvLookupFromRow(row);
  };
}

for (const mode of ["receipt", "finish-intent"] as const) {
  test("same-request recovery sums this POST after " + mode + " write failure", async () => {
    const dataDir = temporaryDataDir("recovery-counts-" + mode);
    const store = new EvolutionStore(dataDir);
    try {
      const parent = await seedParent(dataDir, store);
      const plan: LookupRow[] = [
        { sequence: 1, structure: 0, elapsedMs: 7 },
        { sequence: 0, structure: 1, elapsedMs: 11 },
        { sequence: 1, structure: 1, elapsedMs: 13 },
        { sequence: 1, structure: 0, elapsedMs: 17 },
        { sequence: 0, structure: 1, elapsedMs: 19 },
      ];
      const ledger = { entries: 0, rows: [] as LookupRow[] };
      const lookup = trackedLookup(plan, ledger);
      const requestId = "recovery-" + mode;
      let first: ContinueRoundResult | undefined;
      await withWriteFailures(dataDir, (_path, body) => {
        const value = body as { requestId?: string; status?: string; result?: unknown } | undefined;
        if (mode === "receipt") return value?.requestId === requestId && Boolean(value.result);
        return value?.requestId === requestId && value.status === "done";
      }, 1, async () => {
        first = await continueCsv(dataDir, store, parent, lookup, requestId);
      });
      assert.ok(first);
      const firstRows = ledger.rows.slice();
      const firstSum = sumKnownRows(firstRows);
      assert.equal(ledger.entries, firstRows.length);
      assert.deepEqual(countsOf(first), [...firstSum.counts]);
      assert.equal(first!.retrieval?.elapsedMs, firstSum.elapsedMs);
      assert.equal(first!.retrieval?.hits.length, 0);
      assert.deepEqual(first!.executionCounts, { A: 0, B: 0, n3: 1 });

      const replayStart = ledger.entries;
      const replay = await replayCsv(store, parent, lookup, requestId);
      const replayRows = ledger.rows.slice(replayStart);
      const replaySum = sumKnownRows(replayRows);
      assertIdentity(replay, first!);
      assert.equal(replayRows.length, ledger.entries - replayStart);
      assert.deepEqual(countsOf(replay), [...replaySum.counts]);
      assert.equal(replay.retrieval?.elapsedMs, replaySum.elapsedMs);

      const cold = new EvolutionStore(dataDir);
      await cold.initialize();
      const coldStart = ledger.entries;
      const reread = await readContinueReceiptForChild(cold, first!.childRun.id, lookup);
      const coldRows = ledger.rows.slice(coldStart);
      const coldSum = sumKnownRows(coldRows);
      assertIdentity(reread, first!);
      assert.equal(coldRows.length, ledger.entries - coldStart);
      assert.deepEqual(countsOf(reread), [...coldSum.counts]);
      assert.equal(reread!.retrieval?.elapsedMs, coldSum.elapsedMs);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
}

test("same-request recovery keeps zero and omits a missing recovery count", async () => {
  const dataDir = temporaryDataDir("recovery-counts-missing");
  const store = new EvolutionStore(dataDir);
  try {
    const parent = await seedParent(dataDir, store);
    const plan: LookupRow[] = [
      { sequence: 1, structure: 0, elapsedMs: 7 },
      { sequence: 0, structure: 1, elapsedMs: 11 },
      { structure: 1, elapsedMs: 13 },
    ];
    const ledger = { entries: 0, rows: [] as LookupRow[] };
    const lookup = trackedLookup(plan, ledger);
    let first: ContinueRoundResult | undefined;
    await withWriteFailures(dataDir, (_path, body) => {
      const value = body as { requestId?: string; result?: unknown } | undefined;
      return value?.requestId === "recovery-missing" && Boolean(value.result);
    }, 1, async () => {
      first = await continueCsv(dataDir, store, parent, lookup, "recovery-missing");
    });
    const summed = sumKnownRows(ledger.rows);
    assert.deepEqual(countsOf(first), [...summed.counts]);
    assert.equal(first?.retrieval?.elapsedMs, summed.elapsedMs);
    assert.equal(channelOf(first?.retrieval, "sequence")?.callCount, undefined);
    assert.equal(channelOf(first?.retrieval, "structure")?.callCount, 2);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("new store recovery of a started intent reports only the current lookup", async () => {
  const dataDir = temporaryDataDir("recovery-counts-cold-started");
  const store = new EvolutionStore(dataDir);
  try {
    const parent = await seedParent(dataDir, store);
    const plan: LookupRow[] = [
      { sequence: 1, structure: 0, elapsedMs: 7 },
      { sequence: 0, structure: 1, elapsedMs: 11 },
      { sequence: 1, structure: 1, elapsedMs: 13 },
      { sequence: 0, structure: 1, elapsedMs: 19 },
    ];
    const ledger = { entries: 0, rows: [] as LookupRow[] };
    const lookup = trackedLookup(plan, ledger);
    await withWriteFailures(dataDir, (_path, body) => {
      const value = body as { requestId?: string; result?: unknown } | undefined;
      return value?.requestId === "recovery-cold" && Boolean(value.result);
    }, 2, async () => {
      await continueCsv(dataDir, store, parent, lookup, "recovery-cold").catch(() => undefined);
    });
    const cold = new EvolutionStore(dataDir);
    await cold.initialize();
    const coldStart = ledger.entries;
    const retry = await continueCsv(dataDir, cold, parent, lookup, "recovery-cold");
    const coldRows = ledger.rows.slice(coldStart);
    const coldSum = sumKnownRows(coldRows);
    assert.equal(coldRows.length, ledger.entries - coldStart);
    assert.deepEqual(countsOf(retry), [...coldSum.counts]);
    assert.equal(retry.retrieval?.elapsedMs, coldSum.elapsedMs);
    assert.deepEqual(retry.executionCounts, { A: 0, B: 0, n3: 1 });
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("interleaved concurrent continues keep request-local counts", async () => {
  const dataDir = temporaryDataDir("recovery-counts-concurrent");
  const store = new EvolutionStore(dataDir);
  try {
    const parentA = await seedParent(dataDir, store);
    const parentB = await seedParent(dataDir, store);
    const entered = { a: 0, b: 0 };
    const gates = {
      a: [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<void>()],
      b: [Promise.withResolvers<void>(), Promise.withResolvers<void>()],
    };
    const waiters: Array<() => void> = [];
    const signal = () => {
      for (const waiter of waiters.splice(0)) waiter();
    };
    const waitUntil = async (ready: () => boolean) => {
      while (!ready()) {
        await new Promise<void>((resolveWait) => {
          waiters.push(resolveWait);
          if (ready()) resolveWait();
        });
      }
    };
    const lookupFor = (id: "a" | "b", rows: LookupRow[]): ContinueHistoryLookup => async () => {
      const step = entered[id];
      entered[id] += 1;
      signal();
      await gates[id][step]!.promise;
      return csvLookupFromRow(rows[step]!);
    };
    const rowsA: LookupRow[] = [
      { sequence: 2, structure: 2, elapsedMs: 5 },
      { sequence: 2, structure: 2, elapsedMs: 6 },
      { sequence: 1, structure: 0, elapsedMs: 8 },
    ];
    const rowsB: LookupRow[] = [
      { sequence: 3, structure: 0, elapsedMs: 9 },
      { sequence: 0, structure: 3, elapsedMs: 10 },
      { sequence: 0, structure: 1, elapsedMs: 12 },
    ];
    const pendingA = continueCsv(dataDir, store, parentA, lookupFor("a", rowsA), "concurrent-a");
    const pendingB = continueCsv(dataDir, store, parentB, lookupFor("b", rowsB), "concurrent-b");
    await waitUntil(() => entered.a >= 1 && entered.b >= 1);
    gates.a[0]!.resolve();
    await waitUntil(() => entered.a >= 2);
    gates.b[0]!.resolve();
    await waitUntil(() => entered.b >= 2);
    gates.b[1]!.resolve();
    gates.a[1]!.resolve();
    const firstA = await pendingA;
    const firstB = await pendingB;
    assert.equal(entered.a, 2);
    assert.equal(entered.b, 2);
    assert.deepEqual(countsOf(firstA), [...sumKnownRows(rowsA.slice(0, 2)).counts]);
    assert.deepEqual(countsOf(firstB), [...sumKnownRows(rowsB.slice(0, 2)).counts]);
    assert.equal(firstA.retrieval?.elapsedMs, sumKnownRows(rowsA.slice(0, 2)).elapsedMs);
    assert.equal(firstB.retrieval?.elapsedMs, sumKnownRows(rowsB.slice(0, 2)).elapsedMs);
    assert.deepEqual(firstA.executionCounts, { A: 0, B: 0, n3: 1 });
    assert.deepEqual(firstB.executionCounts, { A: 0, B: 0, n3: 1 });

    const replayA = replayCsv(store, parentA, lookupFor("a", rowsA), "concurrent-a");
    await waitUntil(() => entered.a >= 3);
    gates.a[2]!.resolve();
    const replayedA = await replayA;
    assert.equal(entered.a, 3);
    assert.equal(entered.b, 2);
    assert.deepEqual(countsOf(replayedA), [...sumKnownRows(rowsA.slice(2, 3)).counts]);
    assert.equal(replayedA.retrieval?.elapsedMs, rowsA[2]!.elapsedMs);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

for (const missing of [false, true]) {
  test("same-request recovery after finishRun throw" + (missing ? " missing preflight count" : " known"), async () => {
    const dataDir = temporaryDataDir("recovery-counts-after-finish");
    const store = new EvolutionStore(dataDir);
    try {
      const parent = await seedParent(dataDir, store);
      const history: LookupRow[] = [];
      const lookup: ContinueHistoryLookup = async (input) => {
        const phase = history.length;
        const row: LookupRow = phase === 0
          ? { sequence: 1, structure: 0, elapsedMs: 11 }
          : phase === 1
            ? { sequence: 1, structure: 1, elapsedMs: 23 }
            : { sequence: 1, structure: 0, elapsedMs: 4 };
        history.push(row);
        const response = await csvEmptyLookup()(input);
        return {
          ...response,
          elapsedMs: row.elapsedMs,
          channels: response.channels.map((channel, index) => {
            const count = index === 0 ? row.sequence : row.structure;
            const omit = missing && phase === 0 && index === 0;
            return {
              ...channel,
              called: (count ?? 0) > 0,
              status: (count ?? 0) > 0 ? "empty" : "closed",
              ...(omit || count === undefined ? {} : { callCount: count }),
            };
          }),
        };
      };
      const orig = store.finishRun.bind(store);
      let once = false;
      store.finishRun = async (...args: Parameters<typeof orig>) => {
        const finished = await orig(...args);
        if (!once && args[1] === "succeeded") {
          once = true;
          throw new Error("test after persisted completion");
        }
        return finished;
      };
      const requestId = missing ? "recovery-after-finish-missing" : "recovery-after-finish-known";
      const first = await continueCsv(dataDir, store, parent, lookup, requestId);
      assert.equal(once, true);
      assert.equal(history.length, 2);
      const summed = sumKnownRows(history);
      assert.deepEqual(countsOf(first), missing ? [undefined, 1] : [...summed.counts]);
      assert.equal(first.retrieval?.elapsedMs, 34);
      assert.deepEqual(first.executionCounts, { A: 0, B: 0, n3: 1 });
      assert.equal(first.retrieval?.hits.length, 0);

      const reopened = new EvolutionStore(dataDir);
      await reopened.initialize();
      const replayStart = history.length;
      const replayed = await replayCsv(reopened, parent, lookup, requestId);
      assertIdentity(replayed, first);
      assert.equal(history.length - replayStart, 1);
      assert.deepEqual(countsOf(replayed), [...sumKnownRows(history.slice(replayStart)).counts]);
      assert.equal(replayed.retrieval?.elapsedMs, history[replayStart]!.elapsedMs);

      const rereadStart = history.length;
      const reread = await readContinueReceiptForChild(reopened, first.childRun.id, lookup);
      assertIdentity(reread, first);
      assert.equal(history.length - rereadStart, 1);
      assert.deepEqual(countsOf(reread), [...sumKnownRows(history.slice(rereadStart)).counts]);
      assert.equal(reread!.retrieval?.elapsedMs, history[rereadStart]!.elapsedMs);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
}
