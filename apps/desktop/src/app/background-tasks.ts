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
 * The rules the background-task surfaces share: which statuses are still in
 * flight, how the popover groups them, which actions a row offers, and how a
 * task's elapsed time and details are phrased. Everything here is pure so the
 * header, sidebar and tests read the same answers.
 */

import {
  ACTIVE_BACKGROUND_STATUSES,
  type BackgroundTaskAction,
  type BackgroundTaskCounts,
  type BackgroundTaskKind,
  type BackgroundTaskStatus,
  type BackgroundTaskView,
  type SessionBackgroundSummary,
} from "../api/background-tasks.js";
import { formatStamp, TEXT } from "../text.js";

export type SessionBackgroundState = "running" | "blocked" | "queued" | "paused";

export function isActiveBackgroundStatus(status: BackgroundTaskStatus): boolean {
  return ACTIVE_BACKGROUND_STATUSES.has(status);
}

export function isActiveBackgroundTask(task: Pick<BackgroundTaskView, "status">): boolean {
  return isActiveBackgroundStatus(task.status);
}

export function backgroundTaskKey(task: Pick<BackgroundTaskView, "kind" | "id">): string {
  return `${task.kind}:${task.id}`;
}

/**
 * The signature the sidebar refresh effect watches.
 *
 * The server counts active as running + paused + blocked + queued, so a queued
 * task that starts running keeps active/blocked/paused unchanged. Derive the
 * queued count from the actual task list as well so queued -> running and
 * running -> queued transitions still refresh the session summary.
 */
export function backgroundRefreshSignature(background: {
  counts: Pick<BackgroundTaskCounts, "active" | "blocked" | "paused">;
  tasks: readonly Pick<BackgroundTaskView, "status">[];
}): string {
  const queued = background.tasks.filter((task) => task.status === "queued").length;
  return `${background.counts.active}:${background.counts.blocked}:${background.counts.paused}:${queued}`;
}

export interface BackgroundTaskGroups {
  active: BackgroundTaskView[];
  ended: BackgroundTaskView[];
}

/** In-flight tasks first as the server ordered them, then everything terminal. */
export function splitBackgroundTasks(tasks: readonly BackgroundTaskView[]): BackgroundTaskGroups {
  const active: BackgroundTaskView[] = [];
  const ended: BackgroundTaskView[] = [];
  for (const task of tasks) {
    if (isActiveBackgroundTask(task)) active.push(task);
    else ended.push(task);
  }
  return { active, ended };
}

/**
 * The one background state a sidebar row shows.
 *
 * Blocked outranks running, running outranks queued, and queued outranks
 * paused: a task waiting on the reader is the state that needs attention even
 * while another task makes progress, and a queued task is more informative
 * than a paused one. The server counts active as running + paused + blocked +
 * queued, so the running count is the remainder.
 */
export function sessionBackgroundStatus(
  background: SessionBackgroundSummary | undefined,
): SessionBackgroundState | undefined {
  if (background === undefined) return undefined;
  const active = Math.max(0, Math.floor(background.active || 0));
  const blocked = Math.max(0, Math.floor(background.blocked || 0));
  const paused = Math.max(0, Math.floor(background.paused || 0));
  const queued = Math.max(0, Math.floor(background.queued || 0));
  const running = Math.max(0, active - blocked - paused - queued);
  if (blocked > 0) return "blocked";
  if (running > 0) return "running";
  if (queued > 0) return "queued";
  if (paused > 0) return "paused";
  return undefined;
}

/**
 * The actions a row may draw. The server's `actions[]` is the only source and
 * the capability boundary is enforced again here: every background task is
 * stop-only, and ended tasks offer nothing.
 */
export function availableTaskActions(
  task: Pick<BackgroundTaskView, "status" | "actions">,
): BackgroundTaskAction[] {
  if (!isActiveBackgroundTask(task)) return [];
  return Array.isArray(task.actions) && task.actions.includes("stop") ? ["stop"] : [];
}

export function taskKindLabel(kind: BackgroundTaskKind): string {
  return TEXT.backgroundTasks.kind[kind] ?? kind;
}

export function taskStatusLabel(status: BackgroundTaskStatus): string {
  return TEXT.backgroundTasks.status[status] ?? status;
}

function parseTime(value: string | number | undefined): number | undefined {
  if (value === undefined) return undefined;
  const time = typeof value === "number" ? value : Date.parse(value);
  return Number.isFinite(time) ? time : undefined;
}

export function taskElapsedMs(
  task: Pick<BackgroundTaskView, "elapsedMs" | "startedAt" | "finishedAt" | "status">,
): number | undefined {
  // A queued task has not started yet; never show a growing running timer.
  if (task.status === "queued") return undefined;
  if (task.elapsedMs !== undefined && Number.isFinite(task.elapsedMs)) return Math.max(0, task.elapsedMs);
  const started = parseTime(task.startedAt);
  if (started === undefined) return undefined;
  const ended = parseTime(task.finishedAt);
  if (ended !== undefined) return Math.max(0, ended - started);
  if (!isActiveBackgroundStatus(task.status)) return undefined;
  return Math.max(0, Date.now() - started);
}

export function formatTaskDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return TEXT.backgroundTasks.duration(hours, minutes, seconds);
}

export function formatTaskTime(value: string | number | undefined): string {
  const time = parseTime(value);
  return time === undefined ? "" : formatStamp(time);
}

export function taskProgressPercent(
  task: Pick<BackgroundTaskView, "progress">,
): number | undefined {
  const progress = task.progress;
  if (progress === undefined) return undefined;
  if (progress.percent !== undefined && Number.isFinite(progress.percent)) {
    return Math.min(100, Math.max(0, Math.round(progress.percent)));
  }
  if (progress.current !== undefined && progress.total !== undefined && progress.total > 0) {
    return Math.min(100, Math.max(0, Math.round((progress.current / progress.total) * 100)));
  }
  return undefined;
}

export function taskSummaryText(task: Pick<BackgroundTaskView, "summary" | "status">): string {
  const summary = task.summary.trim();
  return summary !== "" ? summary : taskStatusLabel(task.status);
}

export function taskTargetText(task: Pick<BackgroundTaskView, "target">): string {
  const target = task.target;
  if (target === undefined) return "";
  if (target.title !== undefined && target.title.trim() !== "") return target.title.trim();
  return target.id || target.kind;
}

/** What the expanded row's copy action writes: the same fields the detail
 *  block shows, in a plain text form that can be pasted elsewhere. */
/** The row/detail title. A managed execution's server title repeats a long
 *  execution id; the popover names the kind and keeps the id short. */
export function displayTaskTitle(task: Pick<BackgroundTaskView, "kind" | "title" | "id" | "command">): string {
  if (task.kind !== "execution") return task.title;
  if (task.command !== undefined && task.command.trim() !== "") return task.command;
  const short = task.id.replace(/^shell:/u, "");
  return `${TEXT.backgroundTasks.kind.execution} ${short.length > 10 ? `${short.slice(0, 10)}…` : short}`;
}

export function taskDetailCopyText(task: BackgroundTaskView): string {
  const elapsed = taskElapsedMs(task);
  const lines: string[] = [
    `${taskKindLabel(task.kind)} · ${task.title}`,
    `${TEXT.backgroundTasks.detail.status}: ${taskStatusLabel(task.status)}`,
    `${TEXT.backgroundTasks.detail.startedAt}: ${formatTaskTime(task.startedAt) || TEXT.backgroundTasks.detail.valueMissing}`,
  ];
  const finished = formatTaskTime(task.finishedAt);
  if (finished !== "") lines.push(`${TEXT.backgroundTasks.detail.finishedAt}: ${finished}`);
  if (elapsed !== undefined) lines.push(`${TEXT.backgroundTasks.detail.elapsed}: ${formatTaskDuration(elapsed)}`);
  const target = taskTargetText(task);
  if (target !== "") lines.push(`${TEXT.backgroundTasks.detail.target}: ${target}`);
  const summary = taskSummaryText(task);
  if (summary !== "") lines.push(`${TEXT.backgroundTasks.detail.summary}: ${summary}`);
  const percent = taskProgressPercent(task);
  if (percent !== undefined) {
    const current = task.progress?.current;
    const total = task.progress?.total;
    const count = current !== undefined && total !== undefined
      ? `${TEXT.backgroundTasks.progress.currentOf(current, total)} · `
      : "";
    lines.push(`${TEXT.backgroundTasks.detail.progress}: ${count}${TEXT.backgroundTasks.progress.percent(percent)}`);
  }
  lines.push(`${TEXT.backgroundTasks.detail.id}: ${task.id}`);
  return lines.join("\n");
}
