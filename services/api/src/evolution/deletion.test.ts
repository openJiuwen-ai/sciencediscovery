// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import type { EvolveGoal, EvolveRun } from "@sciencediscovery/schema";

import { stopEvolveRunsForSessions } from "./deletion.js";
import type { EvolveOrchestrator } from "./orchestrator.js";
import type { EvolutionStore } from "./store.js";

const reason = "the Session was deleted; this search was stopped";

function run(over: Partial<EvolveRun>): EvolveRun {
  return {
    algorithm: "puct",
    candidates: 0,
    costCents: 0,
    createdAt: "2026-12-09T00:00:00.000Z",
    goal: { algorithm: "puct" } as EvolveGoal,
    id: "run-a",
    lastSeq: 0,
    sessionId: "s1",
    status: "running",
    tokens: 0,
    ...over,
  };
}

/** A store/orchestrator pair whose runs are mutable, so a case can assert the
 *  record the deletion leaves behind rather than only the calls made. */
function harness(runs: EvolveRun[], inFlight: ReadonlySet<string> = new Set()) {
  const stops: Array<{ id: string; why: unknown }> = [];
  const store = {
    listRuns: async () => runs,
    readRun: async (runId: string) => runs.find((item) => item.id === runId),
    finishRun: async (runId: string, status: EvolveRun["status"], failure?: unknown) => {
      const record = runs.find((item) => item.id === runId)!;
      record.status = status;
      record.finishedAt = "2026-12-09T00:00:01.000Z";
      if (failure) record.error = String(failure);
      return record;
    },
  } as Pick<EvolutionStore, "listRuns" | "readRun" | "finishRun">;
  const orchestrator = {
    stop: async (runId: string, why: unknown) => {
      stops.push({ id: runId, why });
      return inFlight.has(runId);
    },
    isRunning: (runId: string) => inFlight.has(runId),
  } as Pick<EvolveOrchestrator, "stop" | "isRunning">;
  return { store, orchestrator, stops };
}

test("deleting a Session stops and settles a live search it owns", async () => {
  const runs = [run({ id: "run-a", sessionId: "s1" })];
  const { store, orchestrator, stops } = harness(runs);

  assert.deepEqual(await stopEvolveRunsForSessions(store, orchestrator, ["s1"], reason),
    { asked: 0, settled: 1 });
  assert.deepEqual(stops, [{ id: "run-a", why: { cause: "user", reason } }]);
  assert.equal(runs[0]!.status, "stopped");
  assert.equal(runs[0]!.finishedAt, "2026-12-09T00:00:01.000Z");
  // A deletion is not a failure; a synthetic `error` would render as a red
  // notice if the record is ever read from an exported package.
  assert.equal(runs[0]!.error, undefined);
});

test("an in-flight search is asked to stop and its own terminal event settles it", async () => {
  const runs = [run({ id: "run-a", sessionId: "s1" })];
  const { store, orchestrator, stops } = harness(runs, new Set(["run-a"]));

  assert.deepEqual(await stopEvolveRunsForSessions(store, orchestrator, ["s1"], reason),
    { asked: 1, settled: 0 });
  assert.equal(stops.length, 1);
  assert.equal(runs[0]!.status, "running", "a forced settle would race the stream's terminal event");
});

test("searches of other Sessions and already finished search records are untouched", async () => {
  const runs = [
    run({ id: "run-mine", sessionId: "s1" }),
    run({ id: "run-finished", sessionId: "s1", status: "succeeded" }),
    run({ id: "run-other", sessionId: "s2" }),
  ];
  const { store, orchestrator, stops } = harness(runs);

  assert.deepEqual(await stopEvolveRunsForSessions(store, orchestrator, ["s1"], reason),
    { asked: 0, settled: 1 });
  assert.deepEqual(stops.map((call) => call.id), ["run-mine"]);
  assert.equal(runs[1]!.status, "succeeded");
  assert.equal(runs[2]!.status, "running");
});

test("a snapshot record is not this installation's search and is never stopped", async () => {
  // #1368: a restored run is a record of what a package carried. Restored
  // Sessions are deletable, but stopping their rows would rewrite history.
  const runs = [run({ id: "run-imported", sessionId: "s1", sourceRunId: "run-origin" })];
  const { store, orchestrator, stops } = harness(runs);

  assert.deepEqual(await stopEvolveRunsForSessions(store, orchestrator, ["s1"], reason),
    { asked: 0, settled: 0 });
  assert.deepEqual(stops, []);
  assert.equal(runs[0]!.status, "running");
});

test("a record that settles while the deletion runs is not overwritten", async () => {
  // `stop` answers false for a run this process no longer holds, and by the
  // time the deletion reads it back the sidecar may already have ended it as
  // `succeeded`. A synthetic `stopped` must not replace that outcome.
  const runs = [run({ id: "run-a", sessionId: "s1" })];
  const store = {
    listRuns: async () => runs,
    readRun: async () => run({ id: "run-a", sessionId: "s1", status: "succeeded" }),
    finishRun: async () => { throw new Error("a terminal record must not be written again"); },
  } as Pick<EvolutionStore, "listRuns" | "readRun" | "finishRun">;
  const orchestrator = {
    stop: async () => false,
    isRunning: () => false,
  } as Pick<EvolveOrchestrator, "stop" | "isRunning">;

  assert.deepEqual(await stopEvolveRunsForSessions(store, orchestrator, ["s1"], reason),
    { asked: 0, settled: 0 });
});

test("deleting a Project stops the live search of every Session in it", async () => {
  const runs = [
    run({ id: "run-a", sessionId: "s1" }),
    run({ id: "run-b", sessionId: "s2" }),
    run({ id: "run-outside", sessionId: "s3" }),
  ];
  const { store, orchestrator, stops } = harness(runs);

  assert.deepEqual(await stopEvolveRunsForSessions(store, orchestrator, ["s1", "s2"], reason),
    { asked: 0, settled: 2 });
  assert.deepEqual(stops.map((call) => call.id).sort(), ["run-a", "run-b"]);
  assert.equal(runs[0]!.status, "stopped");
  assert.equal(runs[1]!.status, "stopped");
  assert.equal(runs[2]!.status, "running");
});

test("an unreadable run index does not make deletion fail", async () => {
  // One corrupt `run.json` makes listRuns throw for the whole store. A delete
  // that succeeded before this change must keep succeeding; the unread search
  // is the residue the sweep cannot name.
  const store = {
    listRuns: async () => { throw new Error("Corrupt evolve run record: run-bad"); },
    readRun: async () => undefined,
    finishRun: async () => run({ id: "unreachable", sessionId: "s1" }),
  } as Pick<EvolutionStore, "listRuns" | "readRun" | "finishRun">;
  const orchestrator = {
    stop: async () => false,
    isRunning: () => false,
  } as Pick<EvolveOrchestrator, "stop" | "isRunning">;

  assert.deepEqual(await stopEvolveRunsForSessions(store, orchestrator, ["s1"], reason),
    { asked: 0, settled: 0 });
});

test("a Project with no Sessions does not read the run index", async () => {
  let listed = false;
  const store = {
    listRuns: async () => { listed = true; return []; },
    readRun: async () => undefined,
    finishRun: async () => run({ id: "unreachable", sessionId: "s1" }),
  } as Pick<EvolutionStore, "listRuns" | "readRun" | "finishRun">;
  const orchestrator = {
    stop: async () => false,
    isRunning: () => false,
  } as Pick<EvolveOrchestrator, "stop" | "isRunning">;

  assert.deepEqual(await stopEvolveRunsForSessions(store, orchestrator, [], reason),
    { asked: 0, settled: 0 });
  assert.equal(listed, false);
});
