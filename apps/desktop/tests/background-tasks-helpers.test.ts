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

import type { BackgroundTaskKind, BackgroundTaskView } from "../src/api/background-tasks.js";
import {
  availableTaskActions,
  backgroundRefreshSignature,
  backgroundTaskKey,
  formatTaskDuration,
  formatTaskTime,
  sessionBackgroundStatus,
  splitBackgroundTasks,
  taskDetailCopyText,
  taskElapsedMs,
  taskKindLabel,
  taskProgressPercent,
  taskStatusLabel,
  taskSummaryText,
  taskTargetText,
} from "../src/app/background-tasks.js";
import { TEXT } from "../src/text.js";

function task(
  over: Partial<BackgroundTaskView> & { id: string; kind: BackgroundTaskKind },
): BackgroundTaskView {
  return {
    title: `任务 ${over.id}`,
    status: "running",
    startedAt: "2026-01-01T00:00:00.000Z",
    summary: "正在处理",
    actions: [],
    detailRef: { kind: over.kind, id: over.id },
    ...over,
  };
}

test("task grouping keeps active rows in server order and ended rows after them", () => {
  const running = task({ id: "e1", kind: "evolve", status: "running" });
  const queued = task({ id: "q1", kind: "execution", status: "queued", startedAt: undefined });
  const paused = task({ id: "i1", kind: "idea", status: "paused" });
  const completed = task({ id: "x1", kind: "execution", status: "completed" });
  const failed = task({ id: "x2", kind: "execution", status: "failed" });
  const blocked = task({ id: "x3", kind: "execution", status: "blocked" });

  const groups = splitBackgroundTasks([completed, running, failed, queued, paused, blocked]);
  assert.deepEqual(groups.active.map((row) => row.id), ["e1", "q1", "i1", "x3"]);
  assert.deepEqual(groups.ended.map((row) => row.id), ["x1", "x2"]);
});

test("the sidebar refresh signature detects queued-to-running transitions while active stays 1", () => {
  const counts = { active: 1, blocked: 0, paused: 0, completed: 0 };
  const queued = backgroundRefreshSignature({
    counts,
    tasks: [task({ id: "q1", kind: "execution", status: "queued", startedAt: undefined })],
  });
  const running = backgroundRefreshSignature({
    counts,
    tasks: [task({ id: "q1", kind: "execution", status: "running" })],
  });
  assert.equal(counts.active, 1);
  assert.notEqual(queued, running, "a queued task starting must refresh the session list even when active is unchanged");
  assert.notEqual(running, queued, "a running task becoming queued must also refresh the session list");
  assert.equal(
    backgroundRefreshSignature({
      counts,
      tasks: [task({ id: "q1", kind: "execution", status: "running" }), task({ id: "done", kind: "evolve", status: "completed" })],
    }),
    running,
    "terminal rows do not churn the refresh signature",
  );
  assert.notEqual(
    backgroundRefreshSignature({ counts: { active: 2, blocked: 0, paused: 0, completed: 0 }, tasks: [] }),
    backgroundRefreshSignature({ counts: { active: 1, blocked: 0, paused: 0, completed: 0 }, tasks: [] }),
    "the existing active/blocked/paused dimensions stay in the signature",
  );
});

test("the sidebar background state prefers blocked, then running, then queued, then paused", () => {
  assert.equal(sessionBackgroundStatus({ active: 2, blocked: 1, paused: 0 }), "blocked");
  assert.equal(sessionBackgroundStatus({ active: 2, blocked: 0, paused: 1 }), "running");
  assert.equal(sessionBackgroundStatus({ active: 1, blocked: 0, paused: 0, queued: 1 }), "queued");
  assert.equal(sessionBackgroundStatus({ active: 2, blocked: 0, paused: 0, queued: 1 }), "running");
  assert.equal(sessionBackgroundStatus({ active: 2, blocked: 0, paused: 1, queued: 1 }), "queued");
  assert.equal(sessionBackgroundStatus({ active: 1, blocked: 0, paused: 1 }), "paused");
  assert.equal(sessionBackgroundStatus({ active: 1, blocked: 1, paused: 1 }), "blocked");
  assert.equal(sessionBackgroundStatus({ active: 0, blocked: 0, paused: 0 }), undefined);
  assert.equal(sessionBackgroundStatus(undefined), undefined);
});

test("background tasks are stop-only, and ended tasks offer nothing", () => {
  assert.deepEqual(
    availableTaskActions(task({ id: "a", kind: "evolve", actions: ["pause", "resume", "stop"] })),
    ["stop"],
  );
  assert.deepEqual(availableTaskActions(task({ id: "b", kind: "idea", status: "paused", actions: ["resume", "stop"] })), ["stop"]);
  assert.deepEqual(availableTaskActions(task({ id: "q", kind: "execution", status: "queued", startedAt: undefined, actions: ["stop"] })), ["stop"]);
  assert.deepEqual(availableTaskActions(task({ id: "c", kind: "execution", actions: [] })), []);
  assert.deepEqual(
    availableTaskActions(task({ id: "d", kind: "execution", status: "completed", actions: ["stop"] })),
    [],
    "an ended task offers no action even when a payload names one",
  );
});

test("elapsed, progress and labels come from the shared task record", () => {
  assert.equal(taskElapsedMs(task({ id: "a", kind: "evolve", elapsedMs: 1500 })), 1500);
  assert.equal(
    taskElapsedMs(task({
      id: "b",
      kind: "execution",
      status: "completed",
      startedAt: "2026-01-01T00:00:00.000Z",
      finishedAt: "2026-01-01T00:00:12.000Z",
    })),
    12_000,
  );
  assert.equal(
    taskElapsedMs(task({ id: "c", kind: "execution", status: "completed" })),
    undefined,
    "ended without timing fields has no duration instead of inventing one",
  );
  assert.equal(
    taskElapsedMs(task({
      id: "q",
      kind: "execution",
      status: "queued",
      elapsedMs: 42_000,
      startedAt: "2026-01-01T00:00:00.000Z",
    })),
    undefined,
    "a queued task never shows a growing running elapsed time",
  );
  assert.equal(
    taskElapsedMs(task({
      id: "s-pre",
      kind: "execution",
      status: "stopped",
      startedAt: undefined,
      finishedAt: "2026-01-01T00:01:00.000Z",
    })),
    undefined,
    "a task stopped before start has no fabricated elapsed time",
  );
  assert.equal(formatTaskDuration(0), TEXT.backgroundTasks.duration(0, 0, 0));
  assert.equal(formatTaskDuration(65_000), TEXT.backgroundTasks.duration(0, 1, 5));
  assert.equal(formatTaskDuration(3_665_000), TEXT.backgroundTasks.duration(1, 1, 5));
  assert.equal(formatTaskTime("not a date"), "");
  assert.notEqual(formatTaskTime("2026-01-01T00:00:00.000Z"), "");

  assert.equal(taskProgressPercent(task({ id: "p1", kind: "idea", progress: { current: 1, total: 4 } })), 25);
  assert.equal(taskProgressPercent(task({ id: "p2", kind: "idea", progress: { percent: 150 } })), 100);
  assert.equal(taskProgressPercent(task({ id: "p3", kind: "idea" })), undefined);

  assert.equal(taskKindLabel("evolve"), TEXT.backgroundTasks.kind.evolve);
  assert.equal(taskKindLabel("idea"), TEXT.backgroundTasks.kind.idea);
  assert.equal(taskKindLabel("execution"), TEXT.backgroundTasks.kind.execution);
  assert.equal(taskStatusLabel("queued"), TEXT.backgroundTasks.status.queued);
  assert.equal(taskStatusLabel("interrupted"), TEXT.backgroundTasks.status.interrupted);
  assert.equal(taskSummaryText(task({ id: "s1", kind: "evolve", summary: "  " })), taskStatusLabel("running"));
  assert.equal(taskTargetText(task({ id: "t1", kind: "evolve", target: { kind: "evolve_run", id: "r1", title: "目标" } })), "目标");
  assert.equal(taskTargetText(task({ id: "t2", kind: "evolve" })), "");
  assert.equal(backgroundTaskKey(task({ id: "x", kind: "idea" })), "idea:x");
});

test("a stopped pre-start task copies without a fabricated start or elapsed time", () => {
  const preStart = task({
    actions: [],
    finishedAt: "2026-01-01T00:01:00.000Z",
    id: "s-pre",
    kind: "execution",
    startedAt: undefined,
    status: "stopped",
    summary: "state cancelled · outcome cancelled",
  });
  const copy = taskDetailCopyText(preStart);
  assert.ok(copy.includes(`${TEXT.backgroundTasks.detail.startedAt}: ${TEXT.backgroundTasks.detail.valueMissing}`));
  assert.ok(copy.includes(TEXT.backgroundTasks.detail.finishedAt));
  assert.ok(!copy.includes(TEXT.backgroundTasks.detail.elapsed));
  assert.ok(copy.includes(TEXT.backgroundTasks.status.stopped));
});

test("the copied detail carries title, status, timing, target, summary and progress", () => {
  const text = taskDetailCopyText(task({
    elapsedMs: 65_000,
    id: "i1",
    kind: "idea",
    progress: { current: 1, total: 4, percent: 25 },
    startedAt: "2026-01-01T00:00:00.000Z",
    status: "paused",
    summary: "phase ideate · tokens 3000",
    target: { kind: "idea_research", id: "i1", title: "生成假设" },
    title: "生成假设研究",
  }));
  for (const fragment of [
    "生成假设研究",
    taskKindLabel("idea"),
    taskStatusLabel("paused"),
    "phase ideate · tokens 3000",
    "生成假设",
    "i1",
    "1 / 4 · 25%",
    formatTaskDuration(65_000),
    TEXT.backgroundTasks.detail.startedAt,
  ]) {
    assert.ok(text.includes(fragment), `copied detail is missing ${fragment}`);
  }
});
