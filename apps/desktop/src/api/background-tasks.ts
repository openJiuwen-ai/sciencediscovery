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
 * The open session's background tasks: evolve searches, Idea Tree researches
 * and managed executions explicitly started in the background.
 *
 * The server owns the task list, its counts and the actions each task offers;
 * this client only reads and stops. Responses are normalised here so a sparse
 * or older payload cannot put an unknown kind or an unsupported action on
 * screen.
 */

import type { ApiClient } from "./client.js";

export type BackgroundTaskKind = "evolve" | "idea" | "execution";
export type BackgroundTaskStatus = "queued" | "running" | "paused" | "blocked" | "completed" | "failed" | "stopped" | "interrupted";
export type BackgroundTaskAction = "stop";

export interface BackgroundTaskProgress {
  current?: number;
  total?: number;
  percent?: number;
}

export interface BackgroundTaskTarget {
  kind: string;
  id: string;
  title?: string;
  status?: string;
}

export interface BackgroundTaskDetailRef {
  kind: BackgroundTaskKind;
  id: string;
}

export interface BackgroundTaskView {
  id: string;
  kind: BackgroundTaskKind;
  /** Command text for managed background executions. */
  command?: string;
  /** Shell family for an execution. */
  shell?: string;
  /** Exit code for a finished execution. */
  exitCode?: number;
  /** Bounded output/result text for a finished execution. */
  output?: string;
  title: string;
  status: BackgroundTaskStatus;
  /** Actual execution start; absent while a task is waiting in the queue. */
  startedAt?: string;
  finishedAt?: string;
  elapsedMs?: number;
  summary: string;
  progress?: BackgroundTaskProgress;
  target?: BackgroundTaskTarget;
  actions: BackgroundTaskAction[];
  detailRef: BackgroundTaskDetailRef;
}

export interface BackgroundTaskCounts {
  active: number;
  blocked: number;
  paused: number;
  completed: number;
}

export interface BackgroundTaskList {
  tasks: BackgroundTaskView[];
  counts: BackgroundTaskCounts;
}

/** The per-session summary the session list route adds to each row, so the
 *  sidebar can show every row's background state without a request per row. */
export interface SessionBackgroundSummary {
  active: number;
  blocked: number;
  paused: number;
  queued?: number;
}

export const EMPTY_BACKGROUND_COUNTS: BackgroundTaskCounts = {
  active: 0,
  blocked: 0,
  paused: 0,
  completed: 0,
};

export const ACTIVE_BACKGROUND_STATUSES: ReadonlySet<BackgroundTaskStatus> =
  new Set(["queued", "running", "paused", "blocked"]);

const KINDS: readonly BackgroundTaskKind[] = ["evolve", "idea", "execution"];
const ACTIONS: readonly BackgroundTaskAction[] = ["stop"];
const STATUSES: readonly BackgroundTaskStatus[] = [
  "queued", "running", "paused", "blocked", "completed", "failed", "stopped", "interrupted",
];
const STATUS_ALIASES: Record<string, BackgroundTaskStatus> = {
  pausing: "running",
  succeeded: "completed",
  cancelled: "stopped",
  canceled: "stopped",
  timed_out: "failed",
  timeout: "failed",
};

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function isoTime(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim() !== "") return value;
  if (typeof value === "number" && Number.isFinite(value)) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  }
  return undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function nonNegativeCount(value: unknown): number | undefined {
  const number = finiteNumber(value);
  return number === undefined ? undefined : Math.max(0, Math.floor(number));
}

function normalizeKind(value: unknown): BackgroundTaskKind | undefined {
  return typeof value === "string" && (KINDS as readonly string[]).includes(value)
    ? value as BackgroundTaskKind
    : undefined;
}

function normalizeStatus(value: unknown): BackgroundTaskStatus {
  if (typeof value === "string") {
    const alias = STATUS_ALIASES[value];
    if (alias !== undefined) return alias;
    if ((STATUSES as readonly string[]).includes(value)) return value as BackgroundTaskStatus;
  }
  return "running";
}

function normalizeActions(value: unknown): BackgroundTaskAction[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>(value.filter((entry): entry is string => typeof entry === "string"));
  return ACTIONS.filter((action) => seen.has(action));
}

function normalizeProgress(value: unknown): BackgroundTaskProgress | undefined {
  const raw = record(value);
  if (raw === undefined) return undefined;
  const progress: BackgroundTaskProgress = {};
  const current = finiteNumber(raw.current);
  const total = finiteNumber(raw.total);
  const percent = finiteNumber(raw.percent);
  if (current !== undefined) progress.current = current;
  if (total !== undefined) progress.total = total;
  if (percent !== undefined) progress.percent = percent;
  return Object.keys(progress).length === 0 ? undefined : progress;
}

function normalizeTarget(value: unknown): BackgroundTaskTarget | undefined {
  const raw = record(value);
  if (raw === undefined) return undefined;
  const kind = typeof raw.kind === "string" ? raw.kind : "";
  const id = typeof raw.id === "string" ? raw.id : "";
  if (kind === "" && id === "") return undefined;
  return {
    kind,
    id,
    ...(typeof raw.title === "string" ? { title: raw.title } : {}),
    ...(typeof raw.status === "string" ? { status: raw.status } : {}),
  };
}

/** One task view, or `undefined` when it has no identity or a kind this build
 *  does not draw (a subagent or another future kind is never shown here). */
export function normalizeBackgroundTaskView(value: unknown): BackgroundTaskView | undefined {
  const raw = record(value);
  if (raw === undefined) return undefined;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const kind = normalizeKind(raw.kind);
  if (id === "" || kind === undefined) return undefined;
  const detail = record(raw.detailRef);
  const detailKind = normalizeKind(detail?.kind) ?? kind;
  const detailId = typeof detail?.id === "string" && detail.id !== "" ? detail.id : id;
  const startedAt = isoTime(raw.startedAt);
  const finishedAt = isoTime(raw.finishedAt);
  const elapsedMs = finiteNumber(raw.elapsedMs);
  const title = typeof raw.title === "string" && raw.title.trim() !== ""
    ? raw.title
    : typeof raw.summary === "string" && raw.summary.trim() !== ""
      ? raw.summary
      : id;
  const progress = normalizeProgress(raw.progress);
  const target = normalizeTarget(raw.target);
  return {
    id,
    kind,
    ...(typeof raw.command === "string" && raw.command.trim() !== "" ? { command: raw.command } : {}),
    ...(typeof raw.shell === "string" && raw.shell.trim() !== "" ? { shell: raw.shell } : {}),
    ...(typeof raw.exitCode === "number" ? { exitCode: raw.exitCode } : {}),
    ...(typeof raw.output === "string" && raw.output.trim() !== "" ? { output: raw.output } : {}),
    title,
    status: normalizeStatus(raw.status),
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(finishedAt === undefined ? {} : { finishedAt }),
    ...(elapsedMs === undefined ? {} : { elapsedMs: Math.max(0, elapsedMs) }),
    summary: typeof raw.summary === "string" ? raw.summary : "",
    ...(progress === undefined ? {} : { progress }),
    ...(target === undefined ? {} : { target }),
    actions: normalizeActions(raw.actions),
    detailRef: { kind: detailKind, id: detailId },
  };
}

function computedCounts(tasks: readonly BackgroundTaskView[]): BackgroundTaskCounts {
  let active = 0;
  let blocked = 0;
  let paused = 0;
  let completed = 0;
  for (const task of tasks) {
    if (!ACTIVE_BACKGROUND_STATUSES.has(task.status)) {
      completed += 1;
      continue;
    }
    active += 1;
    if (task.status === "blocked") blocked += 1;
    if (task.status === "paused") paused += 1;
  }
  return { active, blocked, paused, completed };
}

/** The server's counts are authoritative; computed counts only fill fields an
 *  older or partial payload omitted. */
export function normalizeBackgroundTaskListResponse(value: unknown): BackgroundTaskList {
  const raw = record(value);
  const list = Array.isArray(raw?.tasks) ? raw.tasks : Array.isArray(value) ? value : [];
  const tasks: BackgroundTaskView[] = [];
  for (const entry of list) {
    const task = normalizeBackgroundTaskView(entry);
    if (task !== undefined) tasks.push(task);
  }
  const computed = computedCounts(tasks);
  const rawCounts = record(raw?.counts);
  const counts: BackgroundTaskCounts = {
    active: nonNegativeCount(rawCounts?.active) ?? computed.active,
    blocked: nonNegativeCount(rawCounts?.blocked) ?? computed.blocked,
    paused: nonNegativeCount(rawCounts?.paused) ?? computed.paused,
    completed: nonNegativeCount(rawCounts?.completed) ?? computed.completed,
  };
  return { tasks, counts };
}

export async function listBackgroundTasks(
  client: ApiClient,
  sessionId: string,
): Promise<BackgroundTaskList> {
  const raw = await client.request<unknown>(
    `/api/sessions/${encodeURIComponent(sessionId)}/background-tasks`,
  );
  return normalizeBackgroundTaskListResponse(raw);
}

export async function stopBackgroundTask(
  client: ApiClient,
  sessionId: string,
  kind: BackgroundTaskKind,
  id: string,
): Promise<{ task?: BackgroundTaskView }> {
  const raw = await client.request<unknown>(
    `/api/sessions/${encodeURIComponent(sessionId)}/background-tasks/${encodeURIComponent(kind)}/${encodeURIComponent(id)}/actions/stop`,
    { method: "POST" },
  );
  const body = record(raw);
  const task = body?.task === undefined ? undefined : normalizeBackgroundTaskView(body.task);
  return task === undefined ? {} : { task };
}
