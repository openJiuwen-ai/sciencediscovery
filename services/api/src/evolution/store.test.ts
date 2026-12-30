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

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { appendFile, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";


import type { EvolveEvent, EvolveGoal } from "@sciencediscovery/schema";

import { EvolutionStore, makeEventRecords, parseEventLines } from "./store.js";

function temporaryDataDir(name: string): string {
  return resolve(process.cwd(), ".tmp", `${name}-${Date.now()}-${process.pid}`);
}

function goal(overrides: Partial<EvolveGoal> = {}): EvolveGoal {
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
      constraints: [
        { criterionId: "runtime", id: "too-slow", name: "too slow", op: "<", value: 300 },
      ],
      criteria: [
        {
          direction: "maximize",
          id: "f1",
          measure: {
            datasetCas: ["sha256:data"],
            kind: "dataset_metric",
            metric: { direction: "maximize", name: "macro_f1" },
            split: { gateShards: 4, rolloutShards: 4, seed: 0, shardRows: 619, testShards: 4, trainRows: null },
            target: "y",
          },
          name: "macro F1",
          normalize: { kind: "identity" },
          weight: 1,
        },
      ],
      derivedFrom: { draftRunId: "draft-1", statement: "Push the accuracy up" },
      hash: "sha256:card",
      schemaVersion: 1,
      solvedThreshold: 0.999,
    },
    schemaVersion: 2,
    statement: "Push the accuracy up",
    target: { entrypoint: "classify.py", kind: "program", programId: "p1" },
    ...overrides,
  };
}

const LOG: EvolveEvent = { level: "info", message: "hello", type: "log" };

test("initialize creates every subdirectory and is idempotent", async () => {
  const dataDir = temporaryDataDir("evolution-init");
  const store = new EvolutionStore(dataDir);
  try {
    await store.initialize();
    await store.initialize();
    for (const directory of ["programs", "runs", "ledger", "results"]) {
      const info = await stat(resolve(dataDir, "evolution", directory));
      assert.ok(info.isDirectory(), `${directory} should exist`);
    }
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a run stored under the old algorithm name still reads back", async () => {
  // 39 runs on the deployed host were written while the algorithm was called
  // `"era"`, 66 occurrences across their records. Nothing rewrites them, so the
  // read path is the only thing standing between an old run and a panel that
  // opens empty — and it fails silently, because an unknown algorithm string is
  // not an error anywhere downstream, it just matches no branch.
  const dataDir = temporaryDataDir("evolution-legacy-algorithm");
  const store = new EvolutionStore(dataDir);
  try {
    await store.initialize();
    const run = await store.createRun({ goal: goal(), sessionId: "s1" });
    const file = join(dataDir, "evolution", "runs", run.id, "run.json");
    await writeFile(file, (await readFile(file, "utf8")).replaceAll('"puct"', '"era"'));

    const reloaded = await store.readRun(run.id);
    assert.equal(reloaded?.algorithm, "puct");
    assert.equal(reloaded?.goal.algorithm, "puct");
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a created run round-trips and starts at the zero watermark", async () => {
  const dataDir = temporaryDataDir("evolution-create");
  const store = new EvolutionStore(dataDir);
  try {
    await store.initialize();
    const run = await store.createRun({ goal: goal(), sessionId: "s1" });
    assert.equal(run.status, "pending");
    assert.equal(run.lastSeq, 0);
    assert.equal(run.algorithm, "puct");

    const reloaded = await store.readRun(run.id);
    assert.deepEqual(reloaded, run);
    assert.equal(await store.readRun("missing-run"), undefined);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("an unknown-usage marker is persisted, and a record without one stays known", async () => {
  const dataDir = temporaryDataDir("evolution-usage-unknown");
  const store = new EvolutionStore(dataDir);
  try {
    await store.initialize();
    const run = await store.createRun({ goal: goal(), sessionId: "s1" });
    const file = join(dataDir, "evolution", "runs", run.id, "run.json");

    // A created run is known to have spent nothing yet: no marker.
    assert.equal(run.usageUnknown, undefined);

    await store.patchRun(run.id, { tokens: 0, usageUnknown: true });
    assert.equal((await store.readRun(run.id))?.usageUnknown, true);
    assert.match(await readFile(file, "utf8"), /"usageUnknown": true/);

    // A record written before the field existed must read back as known, not
    // be retroactively guessed into "unknown".
    await writeFile(file, (await readFile(file, "utf8"))
      .replace(/,?\s*"usageUnknown":\s*true/, ""));
    assert.equal((await store.readRun(run.id))?.usageUnknown, undefined);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("listRuns filters by session and returns newest first", async () => {
  const dataDir = temporaryDataDir("evolution-list");
  const store = new EvolutionStore(dataDir);
  try {
    await store.initialize();
    const first = await store.createRun({ goal: goal(), id: "run-a", sessionId: "s1" });
    await new Promise((done) => setTimeout(done, 2));
    const second = await store.createRun({ goal: goal(), id: "run-b", sessionId: "s1" });
    await store.createRun({ goal: goal(), id: "run-c", sessionId: "s2" });

    const mine = await store.listRuns("s1");
    assert.deepEqual(mine.map((run) => run.id), [second.id, first.id]);
    assert.equal((await store.listRuns()).length, 3);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("replaying the same batch is a no-op: the log and the watermark do not move", async () => {
  const dataDir = temporaryDataDir("evolution-replay");
  const store = new EvolutionStore(dataDir);
  try {
    await store.initialize();
    const run = await store.createRun({ goal: goal(), sessionId: "s1" });
    const batch = makeEventRecords(
      [
        { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
        { baselineScore: 0.57, nodeIndex: 0, type: "seeded" },
      ],
      1,
    );

    const first = await store.appendEvents(run.id, batch);
    assert.equal(first.applied.length, 2);
    assert.equal(first.lastSeq, 2);
    assert.equal(first.skipped, 0);

    const replay = await store.appendEvents(run.id, batch);
    assert.equal(replay.applied.length, 0);
    assert.equal(replay.skipped, 2);
    assert.equal(replay.lastSeq, 2);

    const events = await store.readEvents(run.id);
    assert.equal(events.length, 2, "a replayed batch must not duplicate lines");
    assert.equal((await store.readRun(run.id))?.lastSeq, 2);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a partially replayed batch keeps only the records past the watermark", async () => {
  const dataDir = temporaryDataDir("evolution-overlap");
  const store = new EvolutionStore(dataDir);
  try {
    await store.initialize();
    const run = await store.createRun({ goal: goal(), sessionId: "s1" });
    await store.appendEvents(run.id, makeEventRecords([LOG, LOG], 1));

    const overlapping = await store.appendEvents(run.id, makeEventRecords([LOG, LOG, LOG], 2));
    assert.equal(overlapping.skipped, 1, "sequence 2 was already applied");
    assert.deepEqual(overlapping.applied.map((record) => record.sequence), [3, 4]);

    assert.deepEqual(
      (await store.readEvents(run.id)).map((record) => record.sequence),
      [1, 2, 3, 4],
    );
    assert.deepEqual((await store.readEvents(run.id, 2)).map((record) => record.sequence), [3, 4]);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a torn tail is skipped without losing the events before it", async () => {
  const dataDir = temporaryDataDir("evolution-torn");
  const store = new EvolutionStore(dataDir);
  try {
    await store.initialize();
    const run = await store.createRun({ goal: goal(), sessionId: "s1" });
    await store.appendEvents(run.id, makeEventRecords([LOG, LOG], 1));
    await appendFile(store.eventLogPath(run.id), '{"sequence":3,"createdAt":"2026-0', "utf8");

    const events = await store.readEvents(run.id);
    assert.deepEqual(events.map((record) => record.sequence), [1, 2]);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("parseEventLines drops records that are not events", () => {
  const records = parseEventLines([
    JSON.stringify({ createdAt: "2026-08-19T00:00:00.000Z", event: LOG, sequence: 1 }),
    JSON.stringify({ createdAt: "2026-08-19T00:00:00.000Z", event: {}, sequence: 2 }),
    JSON.stringify({ createdAt: 7, event: LOG, sequence: 3 }),
    "not json",
    "",
  ].join("\n"));
  assert.deepEqual(records.map((record) => record.sequence), [1]);
});

test("concurrent appends and patches do not lose each other's fields", async () => {
  const dataDir = temporaryDataDir("evolution-concurrent");
  const store = new EvolutionStore(dataDir);
  try {
    await store.initialize();
    const run = await store.createRun({ goal: goal(), sessionId: "s1" });

    await Promise.all([
      store.appendEvents(run.id, makeEventRecords([LOG], 1)),
      store.patchRun(run.id, { status: "running", startedAt: "2026-08-19T00:00:00.000Z" }),
      store.appendEvents(run.id, makeEventRecords([LOG], 2)),
      store.patchRun(run.id, { candidates: 7 }),
    ]);

    const reloaded = await store.readRun(run.id);
    assert.equal(reloaded?.status, "running");
    assert.equal(reloaded?.candidates, 7);
    assert.equal(reloaded?.lastSeq, 2, "the watermark must survive an interleaved patch");
    assert.equal((await store.readEvents(run.id)).length, 2);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("finishRun stamps a terminal status and refuses an active one", async () => {
  const dataDir = temporaryDataDir("evolution-finish");
  const store = new EvolutionStore(dataDir);
  try {
    await store.initialize();
    const run = await store.createRun({ goal: goal(), sessionId: "s1" });
    const finished = await store.finishRun(run.id, "succeeded");
    assert.equal(finished.status, "succeeded");
    assert.ok(finished.finishedAt);

    await assert.rejects(() => store.finishRun(run.id, "running"), /Not a terminal status/);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a structured failure survives a new store instance, and older records still read", async () => {
  const dataDir = temporaryDataDir("evolution-failure");
  const store = new EvolutionStore(dataDir);
  try {
    await store.initialize();
    const run = await store.createRun({ goal: goal(), sessionId: "s1" });
    await store.finishRun(run.id, "failed", {
      code: "service_restart",
      message: "the control plane restarted and this search was interrupted",
    });

    // A fresh store is what the next API process constructs: the reason has to
    // come off disk, not out of the process that wrote it.
    const restarted = new EvolutionStore(dataDir);
    const reloaded = await restarted.readRun(run.id);
    assert.equal(reloaded?.status, "failed");
    assert.deepEqual(reloaded?.failure, {
      code: "service_restart",
      message: "the control plane restarted and this search was interrupted",
    });
    // The old field stays populated so older clients and the agent summary keep
    // seeing a sentence.
    assert.match(reloaded?.error ?? "", /control plane restarted/);

    // A record written before `failure` existed must still parse: the field is
    // additive, and inventing a reason would be worse than the fallback.
    const recordPath = resolve(store.runDirectory(run.id), "run.json");
    const legacy = JSON.parse(await readFile(recordPath, "utf8")) as Record<string, unknown>;
    delete legacy.failure;
    delete legacy.retryOfRunId;
    await writeFile(recordPath, `${JSON.stringify(legacy, null, 2)}\n`, "utf8");
    const old = await new EvolutionStore(dataDir).readRun(run.id);
    assert.equal(old?.status, "failed");
    assert.equal(old?.failure, undefined);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("run ids that could escape the data directory are refused", async () => {
  const dataDir = temporaryDataDir("evolution-ids");
  const store = new EvolutionStore(dataDir);
  try {
    await store.initialize();
    for (const id of ["../escape", "a/b", "", ".hidden"]) {
      await assert.rejects(
        () => store.createRun({ goal: goal(), id, sessionId: "s1" }),
        /Invalid evolve run id/,
        `should refuse ${JSON.stringify(id)}`,
      );
    }
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("deleteRun removes the run, its log, its ledger and its results", async () => {
  const dataDir = temporaryDataDir("evolution-delete");
  const store = new EvolutionStore(dataDir);
  try {
    await store.initialize();
    const run = await store.createRun({ goal: goal(), sessionId: "s1" });
    await store.appendEvents(run.id, makeEventRecords([LOG], 1));
    await mkdir(store.ledgerDirectory(run.id), { recursive: true });
    await writeLedgerMarker(store.ledgerDirectory(run.id));

    await store.deleteRun(run.id);

    assert.equal(await store.readRun(run.id), undefined);
    assert.deepEqual(await store.readEvents(run.id), []);
    await assert.rejects(() => stat(store.ledgerDirectory(run.id)));
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

async function writeLedgerMarker(directory: string): Promise<void> {
  const { writeFile } = await import("node:fs/promises");
  await writeFile(resolve(directory, "HEAD"), "dev\n", "utf8");
  await readFile(resolve(directory, "HEAD"), "utf8");
}
