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
 * The rules the unified background-task surfaces share: which statuses are
 * still in flight, which actions may be offered, how the list is grouped,
 * and how a task's amount of time and watch state are phrased.
 *
 * Everything here is pure so the transcript, the panel, the sidebar and their
 * tests read the same answers.
 */

import {
  ACTIVE_BACKGROUND_STATUSES,
  type BackgroundTaskAction,
  type BackgroundTaskKind,
  type BackgroundTaskStatus,
  type BackgroundTaskView,
  type SessionBackgroundSummary,
  type WatchView,
} from "../api/background-tasks.js";
import { TEXT } from "../text.js";

/** Extra live context a surface can show beside the server's summary — the
 *  idea research list already carries the phase label and token count that the
 *  aggregate view only mentions in prose. Keyed by `taskExtraKey`. */
export interface BackgroundTaskExtra {
  phase?: string;
  tokens?: number;
  tokensKnown?: boolean;
}

export type SessionBackgroundState = "running" | "blocked" | "paused";

const ACTION_ORDER: readonly BackgroundTaskAction[] = ["pause", "resume", "stop"];

export function isActiveBackgroundStatus(status: BackgroundTaskStatus): boolean {
  return ACTIVE_BACKGROUND_STATUSES.has(status);
}

export function isActiveBackgroundTask(task: Pick<BackgroundTaskView, "status">): boolean {
  return isActiveBackgroundStatus(task.status);
}

export function backgroundTaskKey(task: Pick<BackgroundTaskView, "kind" | "id">): string {
  return `${task.kind}:${task.id}`;
}

export function taskExtraKey(task: Pick<BackgroundTaskView, "kind" | "detailRef">): string {
  return `${task.kind}:${task.detailRef.id}`;
}

export function taskKindLabel(kind: BackgroundTaskKind): string {
  return (TEXT.backgroundTasks.kind as Record<string, string>)[kind] ?? kind;
}

export function taskStatusLabel(status: BackgroundTaskStatus): string {
  return (TEXT.backgroundTasks.status as Record<string, string>)[status] ?? status;
}

/** A target's own status (an evolve run's `running`, an execution's
 *  `completed`, a watch's `missing`) in the interface language. */
export function targetStatusLabel(status: string | undefined): string {
  if (status === undefined || status.trim() === "") return TEXT.backgroundTasks.targetStatus.unknown;
  return (TEXT.backgroundTasks.targetStatus as Record<string, string>)[status] ?? status;
}

export function finishReasonLabel(reason: string | undefined): string {
  if (reason === undefined || reason.trim() === "") return "";
  return (TEXT.backgroundTasks.finishReason as Record<string, string>)[reason] ?? reason;
}

/**
 * The actions a task row may draw.
 *
 * The server's `actions[]` is the only source: a task without an action in
 * that list offers nothing, and a finished task offers nothing regardless.
 * The capability boundary is enforced once more here — pause/resume exist only
 * for Idea Tree and watches, everything active can be stopped — so a payload
 * that names an unsupported action can never put a dead button on screen.
 */
export function availableTaskActions(task: Pick<BackgroundTaskView, "kind" | "status" | "actions">): BackgroundTaskAction[] {
  if (!isActiveBackgroundTask(task)) return [];
  const declared = new Set<BackgroundTaskAction>(
    Array.isArray(task.actions)
      ? task.actions.filter((action): action is BackgroundTaskAction => ACTION_ORDER.includes(action))
      : [],
  );
  const pausable = task.kind === "idea" || task.kind === "watch";
  return ACTION_ORDER.filter((action) => {
    if (!declared.has(action)) return false;
    if (action === "stop") return true;
    if (!pausable) return false;
    // A paused task resumes; a running one pauses. Offering both at once
    // would be two buttons for one state.
    if (action === "pause") return task.status !== "paused";
    return task.status === "paused";
  });
}

export interface TaskGroups {
  blocked: BackgroundTaskView[];
  active: BackgroundTaskView[];
  done: BackgroundTaskView[];
}

/** The panel's three groups, in the order they are read: blocked tasks first,
 *  then the tasks still in flight (watches after the work they watch), then
 *  everything that ended. */
export function groupPanelTasks(tasks: readonly BackgroundTaskView[]): TaskGroups {
  const blocked: BackgroundTaskView[] = [];
  const active: BackgroundTaskView[] = [];
  const done: BackgroundTaskView[] = [];
  for (const task of tasks) {
    if (task.status === "blocked") blocked.push(task);
    else if (isActiveBackgroundTask(task)) active.push(task);
    else done.push(task);
  }
  const ordered = active
    .map((task, index) => ({ task, index }))
    .sort((left, right) => {
      const rank = (entry: { task: BackgroundTaskView }) => (entry.task.kind === "watch" ? 1 : 0);
      return rank(left) - rank(right) || left.index - right.index;
    })
    .map((entry) => entry.task);
  return { blocked, active: ordered, done };
}

/** The transcript's footer: every in-flight task stays visible; ended tasks
 *  fold behind one count. */
export function splitTranscriptTasks(tasks: readonly BackgroundTaskView[]): {
  active: BackgroundTaskView[];
  completed: BackgroundTaskView[];
} {
  const active: BackgroundTaskView[] = [];
  const completed: BackgroundTaskView[] = [];
  for (const task of tasks) {
    if (isActiveBackgroundTask(task)) active.push(task);
    else completed.push(task);
  }
  return { active, completed };
}

/**
 * Which single background state a sidebar row shows.
 *
 * The server counts a session's in-flight tasks as `active`, with `blocked`
 * and `paused` subsets of it. Running outranks blocked outranks paused, so a
 * session that is making progress says so while one waiting on the reader is
 * highlighted until something is running again.
 */
export function sessionBackgroundStatus(
  background: SessionBackgroundSummary | undefined,
): SessionBackgroundState | undefined {
  if (background === undefined) return undefined;
  const active = Math.max(0, background.active || 0);
  const blocked = Math.max(0, background.blocked || 0);
  const paused = Math.max(0, background.paused || 0);
  const running = Math.max(0, active - blocked - paused);
  if (running > 0) return "running";
  if (blocked > 0) return "blocked";
  if (paused > 0) return "paused";
  return undefined;
}

function parseTime(value: string | number | undefined): number | undefined {
  if (value === undefined) return undefined;
  const time = typeof value === "number" ? value : Date.parse(value);
  return Number.isFinite(time) ? time : undefined;
}

export function taskElapsedMs(task: Pick<BackgroundTaskView, "elapsedMs" | "startedAt" | "finishedAt" | "status">): number | undefined {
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

export function formatTaskTimeHM(value: string | number | undefined): string {
  const time = parseTime(value);
  if (time === undefined) return "";
  const date = new Date(time);
  const pad = (number: number) => String(number).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatTaskTimeHMS(value: string | number | undefined): string {
  const time = parseTime(value);
  if (time === undefined) return "";
  const date = new Date(time);
  const pad = (number: number) => String(number).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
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

/** The one-line summary a card shows. The server normally states it (for a
 *  watch, the target status and deadline); the fallbacks keep an older or
 *  sparse payload readable without inventing periodic-check counts. */
export function taskSummaryText(task: Pick<BackgroundTaskView, "summary" | "kind" | "status" | "target" | "finishedAt">): string {
  const summary = task.summary.trim();
  if (summary !== "") return summary;
  if (task.kind === "watch") {
    return watchSummaryText(task as Partial<WatchView> & Pick<BackgroundTaskView, "summary" | "kind" | "status" | "target" | "finishedAt">);
  }
  if (!isActiveBackgroundTask(task)) return taskStatusLabel(task.status);
  return taskKindLabel(task.kind);
}

function shortTargetId(id: string): string {
  const clean = id.replace(/^shell:/u, "");
  return clean.length > 10 ? `${clean.slice(0, 10)}…` : clean;
}

export function targetLabel(target: BackgroundTaskView["target"]): string {
  if (target === undefined) return "";
  if (target.kind === "execution") {
    return `${TEXT.backgroundTasks.inline.executionTarget} ${shortTargetId(target.id)}`;
  }
  if (target.title !== undefined && target.title.trim() !== "") return target.title;
  return target.id || target.kind;
}

/** The card title. A watch's server title repeats the target's long execution
 *  id; the surface names the kind and short id instead. */
export function displayTaskTitle(task: Pick<BackgroundTaskView, "kind" | "title" | "target">): string {
  if (task.kind !== "watch" || task.target === undefined) return task.title;
  return TEXT.backgroundTasks.inline.watchTitle(targetLabel(task.target));
}

export function targetStatusOf(task: Pick<BackgroundTaskView, "target"> & Partial<Pick<WatchView, "lastStatus">>): string | undefined {
  return task.target?.status ?? task.lastStatus;
}

/** The watch's own status line: target status plus the time it will wait
 *  until. Phase one is event-driven, so no check counts or next-check time
 *  appears here. */
export function watchSummaryText(
  watch: Partial<Pick<WatchView, "status" | "summary" | "target" | "deadlineAt" | "lastStatus" | "finishReason" | "startedAt" | "finishedAt">> & {
    status?: BackgroundTaskStatus;
  },
): string {
  const summary = watch.summary?.trim() ?? "";
  if (summary !== "") return summary;
  const status = watch.status ?? "running";
  const targetStatus = targetStatusLabel(targetStatusOf({
    target: watch.target,
    ...(watch.lastStatus === undefined ? {} : { lastStatus: watch.lastStatus }),
  }));
  const deadline = formatTaskTimeHM(watch.deadlineAt);
  if (status === "paused") {
    return deadline === ""
      ? TEXT.backgroundTasks.watch.pausedNoDeadline
      : TEXT.backgroundTasks.watch.paused(deadline);
  }
  if (isActiveBackgroundStatus(status)) {
    return deadline === ""
      ? TEXT.backgroundTasks.watch.runningNoDeadline(targetStatus)
      : TEXT.backgroundTasks.watch.running(targetStatus, deadline);
  }
  if (status === "stopped") return TEXT.backgroundTasks.watch.stopped;
  const reason = finishReasonLabel(watch.finishReason);
  if (reason !== "") return reason;
  if (status === "failed" || status === "interrupted") return TEXT.backgroundTasks.watch.failed;
  return TEXT.backgroundTasks.watch.completed(targetStatus);
}

export interface WatchRecordRow {
  key: "created" | "finished";
  time: string;
  text: string;
}

/** The phase-one watch record: creation and, once settled, the terminal
 *  notice. Deliberately not a check timeline. */
export function watchRecordRows(
  watch: Partial<Pick<WatchView, "status" | "startedAt" | "createdAt" | "finishedAt" | "finishReason" | "summary">> & {
    status?: BackgroundTaskStatus;
  },
): WatchRecordRow[] {
  const rows: WatchRecordRow[] = [];
  const created = formatTaskTimeHMS(watch.createdAt ?? watch.startedAt);
  if (created !== "") {
    rows.push({
      key: "created",
      time: created,
      text: TEXT.backgroundTasks.inline.watchStarted,
    });
  }
  const status = watch.status ?? "running";
  const terminal = !isActiveBackgroundStatus(status) || watch.finishedAt !== undefined;
  if (terminal) {
    const finished = formatTaskTimeHMS(watch.finishedAt);
    const reason = finishReasonLabel(watch.finishReason);
    const text = reason !== ""
      ? TEXT.backgroundTasks.inline.watchFinishedWith(reason)
      : watch.summary?.trim() || TEXT.backgroundTasks.inline.watchFinished;
    rows.push({
      key: "finished",
      time: finished === "" ? "" : finished,
      text,
    });
  }
  return rows;
}

/** Extra rows a surface derives from a watch record, shared by the inline
 *  detail and the panel so the two cannot disagree. */
export function watchInfoRows(watch: Pick<WatchView, "target" | "lastStatus" | "deadlineAt" | "createdAt" | "startedAt" | "finishReason" | "status" | "finishedAt">): Array<{ label: string; value: string }> {
  const rows: Array<{ label: string; value: string }> = [];
  const targetStatus = targetStatusLabel(targetStatusOf({ target: watch.target, ...(watch.lastStatus === undefined ? {} : { lastStatus: watch.lastStatus }) }));
  rows.push({ label: TEXT.backgroundTasks.inline.target, value: watch.target?.title?.trim() || watch.target?.id || TEXT.backgroundTasks.inline.noTarget });
  rows.push({ label: TEXT.backgroundTasks.inline.targetStatus, value: targetStatus });
  const started = formatTaskTimeHM(watch.createdAt ?? watch.startedAt);
  if (started !== "") rows.push({ label: TEXT.backgroundTasks.inline.startedAt, value: started });
  const deadline = formatTaskTimeHM(watch.deadlineAt);
  if (deadline !== "") rows.push({ label: TEXT.backgroundTasks.inline.deadlineAt, value: deadline });
  const last = watch.lastStatus ?? watch.target?.status;
  if (last !== undefined && last !== "" && last !== watch.target?.status) {
    rows.push({ label: TEXT.backgroundTasks.inline.lastStatus, value: targetStatusLabel(last) });
  }
  const reason = finishReasonLabel(watch.finishReason);
  if (reason !== "") rows.push({ label: TEXT.backgroundTasks.inline.finishReason, value: reason });
  const finished = formatTaskTimeHM(watch.finishedAt);
  if (finished !== "") rows.push({ label: TEXT.backgroundTasks.inline.finishedAt, value: finished });
  return rows;
}
