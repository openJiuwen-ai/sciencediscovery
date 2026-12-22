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
 * The session's unified background tasks: one read over evolve searches,
 * Idea Tree researches, background executions, subagents and watches, plus
 * the single control entry point for pausing, resuming and stopping them.
 *
 * The server owns which actions a task supports (`actions[]`); this client
 * never invents one. Every response is normalised here so a partially written
 * or older payload cannot break the transcript or the panel.
 */

import type { ApiClient } from "./client.js";

export type BackgroundTaskKind = "evolve" | "idea" | "execution" | "subagent" | "watch";

export type BackgroundTaskStatus =
  | "running"
  | "paused"
  | "blocked"
  | "completed"
  | "failed"
  | "stopped"
  | "interrupted";

export type BackgroundTaskAction = "pause" | "resume" | "stop";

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
  kind: string;
  id: string;
}

export interface BackgroundTaskView {
  id: string;
  kind: BackgroundTaskKind;
  title: string;
  status: BackgroundTaskStatus;
  startedAt: string;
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

export interface BackgroundTaskListResponse {
  tasks: BackgroundTaskView[];
  counts: BackgroundTaskCounts;
}

/** `GET /api/sessions/:id/watches/:watchId`: the same view as a background
 *  task, with the watch record's own timing and terminal fields. Phase one has
 *  no periodic check records. */
export interface WatchView extends BackgroundTaskView {
  deadlineAt?: string;
  createdAt?: string;
  lastStatus?: string;
  finishReason?: string;
}

/** The per-session summary the session list carries, so the sidebar can show
 *  each row's background state without a request per row. */
export interface SessionBackgroundSummary {
  active: number;
  blocked: number;
  paused: number;
}

export const EMPTY_BACKGROUND_COUNTS: BackgroundTaskCounts = {
  active: 0,
  blocked: 0,
  paused: 0,
  completed: 0,
};

const KINDS: readonly BackgroundTaskKind[] = ["evolve", "idea", "execution", "subagent", "watch"];
const ACTIONS: readonly BackgroundTaskAction[] = ["pause", "resume", "stop"];
export const ACTIVE_BACKGROUND_STATUSES: ReadonlySet<BackgroundTaskStatus> = new Set(["running", "paused", "blocked"]);
const STATUS_ALIASES: Record<string, BackgroundTaskStatus> = {
  scheduled: "running",
  waiting: "running",
  pausing: "running",
  queued: "running",
  succeeded: "completed",
  ended: "completed",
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
  if (typeof value !== "string" || value === "") return "running";
  const alias = STATUS_ALIASES[value];
  if (alias !== undefined) return alias;
  return value as BackgroundTaskStatus;
}

function normalizeActions(value: unknown): BackgroundTaskAction[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<BackgroundTaskAction>();
  for (const entry of value) {
    if (typeof entry === "string" && (ACTIONS as readonly string[]).includes(entry)) {
      seen.add(entry as BackgroundTaskAction);
    }
  }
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

/** One task view, or `undefined` when the row has no identity or a kind this
 *  build cannot draw. Normalising here keeps every view free of guards. */
export function normalizeBackgroundTaskView(value: unknown): BackgroundTaskView | undefined {
  const raw = record(value);
  if (raw === undefined) return undefined;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const kind = normalizeKind(raw.kind);
  if (id === "" || kind === undefined) return undefined;
  const detail = record(raw.detailRef);
  const detailKind = typeof detail?.kind === "string" && detail.kind !== "" ? detail.kind : kind;
  const detailId = typeof detail?.id === "string" && detail.id !== "" ? detail.id : id;
  const startedAt = isoTime(raw.startedAt) ?? "";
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
    title,
    status: normalizeStatus(raw.status),
    startedAt,
    ...(finishedAt === undefined ? {} : { finishedAt }),
    ...(elapsedMs === undefined ? {} : { elapsedMs: Math.max(0, elapsedMs) }),
    summary: typeof raw.summary === "string" ? raw.summary : "",
    ...(progress === undefined ? {} : { progress }),
    ...(target === undefined ? {} : { target }),
    actions: normalizeActions(raw.actions),
    detailRef: { kind: detailKind, id: detailId },
  };
}

export function normalizeWatchView(value: unknown): WatchView | undefined {
  const base = normalizeBackgroundTaskView(value);
  if (base === undefined) return undefined;
  const raw = record(value) ?? {};
  const deadlineAt = isoTime(raw.deadlineAt);
  const createdAt = isoTime(raw.createdAt);
  return {
    ...base,
    ...(deadlineAt === undefined ? {} : { deadlineAt }),
    ...(createdAt === undefined ? {} : { createdAt }),
    ...(typeof raw.lastStatus === "string" ? { lastStatus: raw.lastStatus } : {}),
    ...(typeof raw.finishReason === "string" ? { finishReason: raw.finishReason } : {}),
  };
}

function isActiveStatus(status: BackgroundTaskStatus): boolean {
  return ACTIVE_BACKGROUND_STATUSES.has(status);
}

function computedCounts(tasks: readonly BackgroundTaskView[]): BackgroundTaskCounts {
  let active = 0;
  let blocked = 0;
  let paused = 0;
  let completed = 0;
  for (const task of tasks) {
    if (!isActiveStatus(task.status)) {
      completed += 1;
      continue;
    }
    active += 1;
    if (task.status === "blocked") blocked += 1;
    if (task.status === "paused") paused += 1;
  }
  return { active, blocked, paused, completed };
}

export function normalizeBackgroundTaskListResponse(value: unknown): BackgroundTaskListResponse {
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
): Promise<BackgroundTaskListResponse> {
  const raw = await client.request<unknown>(
    `/api/sessions/${encodeURIComponent(sessionId)}/background-tasks`,
  );
  return normalizeBackgroundTaskListResponse(raw);
}

export async function actBackgroundTask(
  client: ApiClient,
  sessionId: string,
  kind: BackgroundTaskKind,
  id: string,
  action: BackgroundTaskAction,
): Promise<{ task?: BackgroundTaskView }> {
  const raw = await client.request<unknown>(
    `/api/sessions/${encodeURIComponent(sessionId)}/background-tasks/${encodeURIComponent(kind)}/${encodeURIComponent(id)}/actions/${encodeURIComponent(action)}`,
    { method: "POST" },
  );
  const body = record(raw);
  const task = body?.task === undefined ? undefined : normalizeBackgroundTaskView(body.task);
  return task === undefined ? {} : { task };
}

export async function getWatch(
  client: ApiClient,
  sessionId: string,
  watchId: string,
): Promise<WatchView | undefined> {
  const raw = await client.request<unknown>(
    `/api/sessions/${encodeURIComponent(sessionId)}/watches/${encodeURIComponent(watchId)}`,
  );
  return normalizeWatchView(raw);
}
