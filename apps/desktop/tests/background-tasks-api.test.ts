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

test("queued tasks stay distinct, are active, and carry no invented start time or elapsed time", () => {
  const list = normalizeBackgroundTaskListResponse({
    tasks: [
      {
        actions: ["stop"],
        detailRef: { kind: "execution", id: "q1" },
        id: "q1",
        kind: "execution",
        status: "queued",
        summary: "state queued",
        title: "echo queued",
      },
      {
        actions: ["stop"],
        detailRef: { kind: "execution", id: "r1" },
        elapsedMs: 5000,
        id: "r1",
        kind: "execution",
        startedAt: "2026-01-01T00:00:00.000Z",
        status: "running",
        summary: "state running",
        title: "sleep 600",
      },
      {
        actions: ["stop"],
        detailRef: { kind: "execution", id: "q2" },
        elapsedMs: 9000,
        id: "q2",
        kind: "execution",
        startedAt: "2026-01-01T00:00:00.000Z",
        status: "queued",
        summary: "legacy queued payload",
        title: "echo queued 2",
      },
    ],
  });
  const queued = list.tasks.find((task) => task.id === "q1")!;
  assert.equal(queued.status, "queued", "queued is no longer aliased to running");
  assert.equal(queued.startedAt, undefined);
  assert.equal(queued.elapsedMs, undefined);
  assert.deepEqual(queued.actions, ["stop"]);
  const queuedWithTiming = list.tasks.find((task) => task.id === "q2")!;
  assert.equal(queuedWithTiming.status, "queued");
  assert.equal(queuedWithTiming.startedAt, "2026-01-01T00:00:00.000Z");
  assert.equal(queuedWithTiming.elapsedMs, 9000, "the API payload is normalized as given; the view suppresses queued elapsed time");
  const running = list.tasks.find((task) => task.id === "r1")!;
  assert.equal(running.status, "running");
  assert.equal(running.startedAt, "2026-01-01T00:00:00.000Z");
  assert.equal(running.elapsedMs, 5000);
  assert.deepEqual(list.counts, { active: 3, blocked: 0, paused: 0, completed: 0 });
});

test("a stopped pre-start task keeps finishedAt without an invented start or elapsed time", () => {
  const list = normalizeBackgroundTaskListResponse({
    tasks: [{
      actions: [],
      detailRef: { kind: "execution", id: "s-pre" },
      finishedAt: "2026-01-01T00:00:05.000Z",
      id: "s-pre",
      kind: "execution",
      status: "stopped",
      summary: "state cancelled · outcome cancelled",
      title: "echo queued",
    }],
  });
  const stopped = list.tasks[0]!;
  assert.equal(stopped.status, "stopped");
  assert.equal(stopped.startedAt, undefined);
  assert.equal(stopped.elapsedMs, undefined);
  assert.equal(stopped.finishedAt, "2026-01-01T00:00:05.000Z");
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
