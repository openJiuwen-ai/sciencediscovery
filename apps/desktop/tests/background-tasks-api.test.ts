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
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";

import type { ApiClient } from "../src/api/client.js";
import {
  listBackgroundTasks,
  normalizeBackgroundTaskListResponse,
  stopBackgroundTask,
} from "../src/api/background-tasks.js";

interface RequestRecord {
  init: RequestInit;
  path: string;
}

function fakeClient(answer: (path: string, init: RequestInit) => unknown): { client: ApiClient; calls: RequestRecord[] } {
  const calls: RequestRecord[] = [];
  const client = {
    request: async (path: string, init: RequestInit = {}) => {
      calls.push({ init, path });
      return answer(path, init);
    },
  } as unknown as ApiClient;
  return { calls, client };
}

test("the client reads the session's background tasks and posts stop to the action route", async () => {
  const { calls, client } = fakeClient((path) => {
    if (path === "/api/sessions/s%201/background-tasks") {
      return {
        counts: { active: 1, blocked: 0, paused: 0, completed: 1 },
        tasks: [
          {
            actions: ["stop"],
            detailRef: { id: "run-1", kind: "evolve" },
            elapsedMs: 2000,
            id: "run-1",
            kind: "evolve",
            startedAt: "2026-01-01T00:00:00.000Z",
            status: "running",
            summary: "generation 2 · tokens 100",
            title: "提升稳定性",
          },
          {
            actions: [],
            detailRef: { id: "exec-1", kind: "execution" },
            elapsedMs: 12000,
            id: "exec-1",
            kind: "execution",
            startedAt: "2026-01-01T00:00:00.000Z",
            status: "completed",
            summary: "state completed · outcome succeeded · exit 0",
            title: "Execution exec-1",
          },
        ],
      };
    }
    if (path.endsWith("/actions/stop")) {
      return {
        task: {
          actions: [],
          detailRef: { id: "exec/1", kind: "execution" },
          id: "exec/1",
          kind: "execution",
          startedAt: "2026-01-01T00:00:00.000Z",
          status: "stopped",
          summary: "state cancelled",
          title: "Execution exec/1",
        },
      };
    }
    throw new Error(`unexpected request: ${path}`);
  });

  const list = await listBackgroundTasks(client, "s 1");
  assert.equal(calls[0]!.path, "/api/sessions/s%201/background-tasks");
  assert.deepEqual(list.counts, { active: 1, blocked: 0, paused: 0, completed: 1 });
  assert.deepEqual(list.tasks.map((task) => task.kind), ["evolve", "execution"]);
  assert.equal(list.tasks[0]!.elapsedMs, 2000);

  const stopped = await stopBackgroundTask(client, "s 1", "execution", "exec/1");
  assert.equal(
    calls[1]!.path,
    "/api/sessions/s%201/background-tasks/execution/exec%2F1/actions/stop",
  );
  assert.equal(calls[1]!.init.method, "POST");
  assert.equal(stopped.task?.status, "stopped");
});

test("normalisation keeps only evolve, idea and execution with stop-only actions", () => {
  const list = normalizeBackgroundTaskListResponse({
    tasks: [
      { id: "w1", kind: "watch", status: "running", title: "watch", summary: "", actions: ["stop"], detailRef: { kind: "watch", id: "w1" } },
      { id: "s1", kind: "subagent", status: "running", title: "subagent", summary: "", actions: ["stop"], detailRef: { kind: "subagent", id: "s1" } },
      {
        actions: ["pause", "resume", "stop", "stop"],
        detailRef: { kind: "watch", id: "i1" },
        id: "i1",
        kind: "idea",
        progress: { current: 2, percent: 50 },
        startedAt: "2026-01-01T00:00:00.000Z",
        status: "succeeded",
        summary: "phase ideate",
        title: "",
      },
      { kind: "evolve", status: "running", summary: "only summary" },
    ],
  });

  assert.deepEqual(list.tasks.map((task) => task.id), ["i1"]);
  const task = list.tasks[0]!;
  assert.equal(task.status, "completed");
  assert.equal(task.title, "phase ideate", "an empty title falls back to the summary");
  assert.deepEqual(task.actions, ["stop"], "only stop survives, once");
  assert.deepEqual(task.detailRef, { kind: "idea", id: "i1" });
  assert.deepEqual(task.progress, { current: 2, percent: 50 });
  // No counts in the payload: computed from the normalised tasks.
  assert.deepEqual(list.counts, { active: 0, blocked: 0, paused: 0, completed: 1 });
});

test("server counts are authoritative, while missing fields are derived", () => {
  const withCounts = normalizeBackgroundTaskListResponse({
    counts: { active: 2, blocked: 1, paused: 0, completed: 4 },
    tasks: [{ id: "e1", kind: "evolve", status: "running", title: "run", summary: "", actions: ["stop"] }],
  });
  assert.deepEqual(withCounts.counts, { active: 2, blocked: 1, paused: 0, completed: 4 });

  const partial = normalizeBackgroundTaskListResponse({
    tasks: [
      { elapsedMs: -50, id: "e2", kind: "execution", status: "failed", title: "cmd", summary: "", actions: [] },
      { id: "i2", kind: "idea", status: "blocked", title: "idea", summary: "", actions: ["stop"] },
    ],
  });
  assert.deepEqual(partial.counts, { active: 1, blocked: 1, paused: 0, completed: 1 });
  assert.equal(partial.tasks[0]!.elapsedMs, 0, "negative durations clamp to zero");
});

test("a stop response without a task is still a success", async () => {
  const { client } = fakeClient(() => ({}));
  assert.deepEqual(await stopBackgroundTask(client, "s1", "evolve", "r1"), {});
});


// M14 gap scan 2026-12-30: B4 malformed progress/time/action boundary payloads.
test("B4: non-finite progress, times and counts are dropped while long ids and outputs stay intact", () => {
  const longId = `exec-${"x".repeat(504)}`;
  const longOutput = "y".repeat(4_001);
  const list = normalizeBackgroundTaskListResponse({
    counts: { active: -3, blocked: "1", paused: Number.NaN, completed: Number.POSITIVE_INFINITY },
    tasks: [
      {
        actions: ["pause", "resume", "stop", "stop", 7, null],
        elapsedMs: Number.POSITIVE_INFINITY,
        id: "  edge-progress  ",
        kind: "idea",
        output: "x".repeat(4_000),
        progress: { current: Number.NaN, percent: "50", total: Number.POSITIVE_INFINITY },
        startedAt: Number.POSITIVE_INFINITY,
        status: "not-a-status",
        summary: "phase ideate",
        title: "   ",
      },
      {
        actions: ["resume", "stop"],
        id: "negative-total",
        kind: "idea",
        progress: { current: 1, total: -5 },
        startedAt: "2026-01-01T00:00:00.000Z",
        status: "paused",
        summary: "",
        title: "Negative total",
      },
      {
        actions: "stop",
        id: "string-progress",
        kind: "execution",
        progress: { current: "1", percent: "25", total: 2 },
        startedAt: "2026-01-01T00:00:00.000Z",
        status: "completed",
        summary: "",
        title: "String progress",
      },
      {
        actions: [],
        id: longId,
        kind: "execution",
        output: longOutput,
        startedAt: "2026-01-01T00:00:00.000Z",
        status: "completed",
        summary: "",
        title: "Long id",
      },
    ],
  });
  const [edge, negative, stringProgress, longTask] = list.tasks;
  assert.equal(edge!.id, "edge-progress", "ids are trimmed");
  assert.equal(edge!.status, "running", "an unknown status falls back to running");
  assert.equal(edge!.title, "phase ideate", "empty titles fall back to the summary");
  assert.equal(edge!.progress, undefined, "non-finite progress values are dropped");
  assert.deepEqual(edge!.actions, ["stop"], "only one stop action survives; invalid actions are ignored");
  assert.equal(edge!.startedAt, "");
  assert.equal(edge!.elapsedMs, undefined);
  assert.equal(edge!.output, "x".repeat(4_000));
  assert.deepEqual(negative!.progress, { current: 1, total: -5 });
  assert.deepEqual(stringProgress!.progress, { total: 2 });
  assert.deepEqual(stringProgress!.actions, []);
  assert.equal(longTask!.id, longId);
  assert.equal(longTask!.id.length, 509);
  assert.equal(longTask!.output, longOutput);
  assert.ok(!JSON.stringify(list).includes("NaN"));
  assert.equal(list.counts.active, 0, "negative server counts clamp to zero");
  assert.equal(list.counts.blocked, 0);
  assert.equal(list.counts.paused, 1);
  assert.equal(list.counts.completed, 2);
  assert.ok(Object.values(list.counts).every((value) => Number.isFinite(value) && value >= 0));
});
