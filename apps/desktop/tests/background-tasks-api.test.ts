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

import {
  actBackgroundTask,
  getWatch,
  listBackgroundTasks,
  normalizeBackgroundTaskListResponse,
  normalizeBackgroundTaskView,
  normalizeWatchView,
} from "../src/api/background-tasks.js";
import { StubClient } from "./api-stub.js";

test("the task list reads the session's aggregate route and normalizes every row", async () => {
  const api = new StubClient().reply({
    tasks: [
      {
        id: "task-1",
        kind: "watch",
        title: "等待 evolve 搜索结束",
        status: "scheduled",
        startedAt: 1_700_000_000_000,
        summary: "目标运行中 · 最多等到 10:00",
        progress: { current: 2, total: 8 },
        target: { kind: "evolve_run", id: "run-1", title: "提高亲和力", status: "running" },
        actions: ["pause", "bogus", "stop", "pause"],
        detailRef: { kind: "watch", id: "watch-1" },
      },
      { id: "missing-kind" },
      {
        id: "task-2",
        kind: "evolve",
        title: "",
        status: "completed",
        startedAt: "2026-01-01T00:00:00.000Z",
        finishedAt: "2026-01-01T00:01:00.000Z",
        elapsedMs: 60_000,
        actions: null,
      },
    ],
  });
  const result = await listBackgroundTasks(api.asClient(), "session/with space");
  assert.equal(api.calls.length, 1);
  assert.equal(api.calls[0]!.path, "/api/sessions/session%2Fwith%20space/background-tasks");
  assert.equal(api.calls[0]!.init.method, undefined);
  assert.equal(result.tasks.length, 2);
  const watch = result.tasks[0]!;
  assert.equal(watch.kind, "watch");
  assert.equal(watch.status, "running", "scheduled is normalized to the unified running state");
  assert.equal(watch.startedAt, new Date(1_700_000_000_000).toISOString());
  assert.deepEqual(watch.actions, ["pause", "stop"], "unknown and duplicate actions are dropped");
  assert.deepEqual(watch.detailRef, { kind: "watch", id: "watch-1" });
  assert.deepEqual(watch.target, {
    id: "run-1",
    kind: "evolve_run",
    status: "running",
    title: "提高亲和力",
  });
  assert.deepEqual(watch.progress, { current: 2, total: 8 });
  const evolve = result.tasks[1]!;
  assert.equal(evolve.title, "task-2", "a missing title falls back to the id");
  assert.deepEqual(evolve.actions, []);
  assert.deepEqual(evolve.detailRef, { kind: "evolve", id: "task-2" });
  assert.equal(evolve.elapsedMs, 60_000);
  assert.deepEqual(result.counts, { active: 1, blocked: 0, paused: 0, completed: 1 });
});

test("server counts win when present; a partial payload falls back to computed counts", () => {
  const tasks = [
    { id: "a", kind: "idea", status: "paused" },
    { id: "b", kind: "execution", status: "blocked" },
    { id: "c", kind: "evolve", status: "failed" },
    { id: "d", kind: "subagent", status: "running" },
  ];
  const provided = normalizeBackgroundTaskListResponse({
    tasks,
    counts: { active: 9, blocked: 2, paused: 1, completed: 3 },
  });
  assert.deepEqual(provided.counts, { active: 9, blocked: 2, paused: 1, completed: 3 });

  const partial = normalizeBackgroundTaskListResponse({ tasks, counts: { blocked: 4 } });
  assert.deepEqual(partial.counts, { active: 3, blocked: 4, paused: 1, completed: 1 });

  assert.deepEqual(normalizeBackgroundTaskListResponse(null), {
    tasks: [],
    counts: { active: 0, blocked: 0, paused: 0, completed: 0 },
  });
});

test("a task without an id or with an unknown kind is skipped rather than crashing the list", () => {
  assert.equal(normalizeBackgroundTaskView(null), undefined);
  assert.equal(normalizeBackgroundTaskView({ id: "", kind: "evolve" }), undefined);
  assert.equal(normalizeBackgroundTaskView({ id: "x", kind: "mystery" }), undefined);
  const bare = normalizeBackgroundTaskView({ id: "x", kind: "execution" });
  assert.ok(bare);
  assert.equal(bare.status, "running");
  assert.equal(bare.title, "x");
  assert.equal(bare.summary, "");
  assert.deepEqual(bare.actions, []);
  assert.deepEqual(bare.detailRef, { kind: "execution", id: "x" });
});

test("an action is a POST to the unified route and returns the normalized task", async () => {
  const api = new StubClient().reply({
    task: { id: "t1", kind: "idea", title: "研究", status: "paused", actions: ["resume", "stop"] },
  });
  const result = await actBackgroundTask(api.asClient(), "s1", "idea", "t/1", "pause");
  assert.equal(api.calls.length, 1);
  assert.equal(api.calls[0]!.path, "/api/sessions/s1/background-tasks/idea/t%2F1/actions/pause");
  assert.equal(api.calls[0]!.init.method, "POST");
  assert.equal(result.task?.status, "paused");
  assert.deepEqual(result.task?.actions, ["resume", "stop"]);

  const empty = new StubClient().reply({});
  assert.deepEqual(await actBackgroundTask(empty.asClient(), "s1", "watch", "w1", "stop"), {});
});

test("the watch detail reads the watch route and keeps its timing and terminal fields", async () => {
  const api = new StubClient().reply({
    id: "w1",
    kind: "watch",
    title: "等待目标结束",
    status: "completed",
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T01:00:00.000Z",
    summary: "目标已结束",
    target: { kind: "evolve_run", id: "r1", title: "搜索", status: "completed" },
    actions: [],
    detailRef: { kind: "watch", id: "w1" },
    createdAt: 1_700_000_000_000,
    deadlineAt: 1_700_001_000_000,
    lastStatus: "completed",
    finishReason: "completed",
  });
  const watch = await getWatch(api.asClient(), "s1", "w/1");
  assert.equal(api.calls[0]!.path, "/api/sessions/s1/watches/w%2F1");
  assert.ok(watch);
  assert.equal(watch.createdAt, new Date(1_700_000_000_000).toISOString());
  assert.equal(watch.deadlineAt, new Date(1_700_001_000_000).toISOString());
  assert.equal(watch.lastStatus, "completed");
  assert.equal(watch.finishReason, "completed");

  assert.equal(normalizeWatchView({ id: "no-kind" }), undefined);
});
