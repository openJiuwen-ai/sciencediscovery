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

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import type { SessionRunEvent, Subagent, SubagentStep } from "../src/api/types.js";
import { findOpenSubagentSnapshots, openSubagentActivity, resolveOpenSubagent } from "../src/app/open-subagent.js";
import { foldRunRecords } from "../src/run-stream/replay.js";
import { mergedSubagentSteps } from "../src/run-stream/subagent.js";

function step(id: string, over: Partial<SubagentStep> = {}): SubagentStep {
  return {
    content: "",
    createdAt: "2026-12-29T10:00:00.000Z",
    id,
    kind: "assistant",
    status: "completed",
    ...over,
  };
}

function child(over: Partial<Subagent> = {}): Subagent {
  return {
    createdAt: "2026-12-29T09:59:00.000Z",
    id: "sa1",
    input: { description: "inspect the data", prompt: "inspect and report" },
    maxTurns: 20,
    parentTurnId: "turn-1",
    sessionId: "session-1",
    status: "running",
    steps: [],
    timeoutSeconds: 600,
    turnCount: 1,
    ...over,
  };
}

test("returning to a session uses the terminal catalog over a stale running replay snapshot", () => {
  // The run that delegated the child opened while it was still running, and
  // the cached replay still holds that snapshot when the session is revisited.
  const replaySnapshot = child({ status: "running", steps: [] });
  const catalog = child({
    status: "completed",
    stopReason: "completed",
    finishedAt: "2026-12-29T10:01:00.000Z",
    turnCount: 3,
    steps: [step("s1"), step("s2")],
  });

  const whileRunning = openSubagentActivity(
    resolveOpenSubagent({
      catalog: undefined,
      last: undefined,
      live: undefined,
      openSubagentId: "sa1",
      replay: replaySnapshot,
    }),
  );
  assert.deepEqual(whileRunning, { followRunId: "turn-1", pollCatalog: true });

  const resolved = resolveOpenSubagent({
    catalog,
    last: undefined,
    live: undefined,
    openSubagentId: "sa1",
    replay: replaySnapshot,
  });
  assert.equal(resolved?.status, "completed");
  assert.equal(resolved?.finishedAt, catalog.finishedAt);
  assert.equal(resolved?.stopReason, "completed");
  assert.deepEqual(openSubagentActivity(resolved), { followRunId: undefined, pollCatalog: false });

  const steps = mergedSubagentSteps(resolved!.steps, catalog.steps, [
    step("s2"),
    step("s3", { content: "followed reply" }),
  ]);
  assert.deepEqual(steps.map((entry) => entry.id), ["s1", "s2", "s3"], "step ids are not duplicated");
});

function updated(sequence: number, subagent: Subagent): SessionRunEvent {
  return {
    createdAt: "2026-12-29T10:00:00.000Z",
    event: { subagent, type: "subagent.updated" },
    runId: "run-1",
    sequence,
    sessionId: "session-1",
  };
}

test("a live running snapshot wins over a cached terminal catalog for a resumed child", () => {
  // A wake turn reopens the finished child on the same id and emits a live
  // running snapshot on the active run. The cached replay and catalog still
  // say completed, but the live snapshot is fresher and must keep poll/follow.
  const terminal = child({
    status: "completed",
    stopReason: "completed",
    finishedAt: "2026-12-29T10:01:00.000Z",
    steps: [step("s1", { content: "first pass" })],
  });
  const liveRunning = child({
    status: "running",
    steps: [step("s1", { content: "continued pass", status: "running" })],
  });
  const snapshots = findOpenSubagentSnapshots(
    foldRunRecords([updated(1, terminal), updated(2, liveRunning)]),
    [{ runId: "run-old", state: foldRunRecords([updated(1, terminal)]) }],
    "sa1",
  );
  assert.equal(snapshots.replay?.status, "completed");
  assert.equal(snapshots.live?.status, "running");

  const resolved = resolveOpenSubagent({
    catalog: terminal,
    last: { source: "replay", subagent: terminal },
    live: snapshots.live,
    openSubagentId: "sa1",
    replay: snapshots.replay,
  });
  assert.equal(resolved?.status, "running");
  assert.deepEqual(openSubagentActivity(resolved), { followRunId: "turn-1", pollCatalog: true });
  const steps = mergedSubagentSteps(resolved!.steps, terminal.steps, [step("s2")]);
  assert.deepEqual(steps.map((entry) => entry.id), ["s1", "s2"], "step ids are not duplicated");
});

test("a terminal replay snapshot is not downgraded by a running catalog record", () => {
  const failedSnapshot = child({
    error: "failed on the original run",
    status: "failed",
    stopReason: "failed",
    steps: [step("s1", { status: "failed" })],
  });
  const runningCatalog = child({ status: "running", steps: [step("s1"), step("s2")] });
  const resolved = resolveOpenSubagent({
    catalog: runningCatalog,
    last: undefined,
    live: undefined,
    openSubagentId: "sa1",
    replay: failedSnapshot,
  });
  assert.equal(resolved?.status, "failed");
  assert.deepEqual(openSubagentActivity(resolved), { followRunId: undefined, pollCatalog: false });
});

test("a terminal live snapshot is not downgraded by a running catalog record", () => {
  const completedLive = child({
    status: "completed",
    stopReason: "completed",
    steps: [step("s1")],
  });
  const runningCatalog = child({ status: "running", steps: [step("s1"), step("s2")] });
  const resolved = resolveOpenSubagent({
    catalog: runningCatalog,
    last: undefined,
    live: completedLive,
    openSubagentId: "sa1",
    replay: undefined,
  });
  assert.equal(resolved?.status, "completed");
  assert.deepEqual(openSubagentActivity(resolved), { followRunId: undefined, pollCatalog: false });
});

test("the held copy keeps its provenance during the one-render handoff", () => {
  const terminalCatalog = child({ status: "completed", stopReason: "completed", steps: [] });
  const heldLive = resolveOpenSubagent({
    catalog: terminalCatalog,
    last: { source: "live", subagent: child({ status: "running", steps: [] }) },
    live: undefined,
    openSubagentId: "sa1",
    replay: undefined,
  });
  assert.equal(heldLive?.status, "running");
  assert.deepEqual(openSubagentActivity(heldLive), { followRunId: "turn-1", pollCatalog: true });

  const heldReplay = resolveOpenSubagent({
    catalog: terminalCatalog,
    last: { source: "replay", subagent: child({ status: "running", steps: [] }) },
    live: undefined,
    openSubagentId: "sa1",
    replay: undefined,
  });
  assert.equal(heldReplay?.status, "completed");
  assert.deepEqual(openSubagentActivity(heldReplay), { followRunId: undefined, pollCatalog: false });
});

test("every terminal catalog status overrides a stale running replay snapshot", () => {
  const replaySnapshot = child({ status: "running", steps: [] });
  for (const status of ["completed", "failed", "cancelled", "timed_out"] as const) {
    const resolved = resolveOpenSubagent({
      catalog: child({ status, stopReason: status === "timed_out" ? "timed_out" : status }),
      last: undefined,
      live: undefined,
      openSubagentId: "sa1",
      replay: replaySnapshot,
    });
    assert.equal(resolved?.status, status);
    assert.deepEqual(openSubagentActivity(resolved), { followRunId: undefined, pollCatalog: false });
  }
});

test("another child's catalog record or held copy is not used for the open child", () => {
  const replaySnapshot = child({ status: "running", steps: [] });
  const foreignCatalog = child({ id: "other", status: "completed" });
  const foreignLast = child({ id: "other", status: "completed" });
  const resolved = resolveOpenSubagent({
    catalog: foreignCatalog,
    last: { source: "replay", subagent: foreignLast },
    live: undefined,
    openSubagentId: "sa1",
    replay: replaySnapshot,
  });
  assert.equal(resolved?.id, "sa1");
  assert.equal(resolved?.status, "running");
  assert.deepEqual(openSubagentActivity(resolved), { followRunId: "turn-1", pollCatalog: true });
});
