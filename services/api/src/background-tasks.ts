// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import {
  executionOutcome,
  type AgentShellExecution,
  type EvolveGoal,
  type EvolveRun,
  type IdeaResearchState,
} from "@sciencediscovery/schema";

export type BackgroundTaskKind = "evolve" | "idea" | "execution";
export type BackgroundTaskStatus = "queued" | "running" | "paused" | "blocked" | "completed" | "failed" | "stopped" | "interrupted";
export type BackgroundTaskAction = "stop";

export const BACKGROUND_TASK_KINDS: readonly BackgroundTaskKind[] = ["evolve", "idea", "execution"];
export const MAX_TERMINAL_BACKGROUND_TASKS = 20;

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

export interface BackgroundTaskView {
  id: string;
  kind: BackgroundTaskKind;
  /** The command text for managed background executions. */
  command?: string;
  /** Shell family (bash, pwsh, shell) for an execution. */
  shell?: string;
  /** Exit code for a finished managed execution. */
  exitCode?: number;
  /** Bounded stdout/stderr detail for completed executions. */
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
  detailRef: { kind: BackgroundTaskKind; id: string };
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

export interface BackgroundTaskSources {
  evolveRuns?: readonly EvolveRun[];
  ideaResearches?: readonly IdeaResearchState[];
  executions?: readonly AgentShellExecution[];
}

interface ViewOptions {
  now?: number;
}

const EPOCH_ISO = new Date(0).toISOString();

function toIso(value: string | number | undefined): string | undefined {
  if (value === undefined) return undefined;
  const time = typeof value === "number" ? value : Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

function elapsedMs(startedAt: string | undefined, finishedAt: string | undefined, now: number): number | undefined {
  const start = startedAt === undefined ? Number.NaN : Date.parse(startedAt);
  if (!Number.isFinite(start)) return undefined;
  const end = finishedAt === undefined ? now : Date.parse(finishedAt);
  return Number.isFinite(end) ? Math.max(0, end - start) : undefined;
}

function activeStatus(status: BackgroundTaskStatus): boolean {
  return status === "queued" || status === "running" || status === "paused" || status === "blocked";
}

/** Whether a normalized background task is still in progress. */
export function isBackgroundTaskActive(status: BackgroundTaskStatus): boolean {
  return activeStatus(status);
}

export function evolveTaskStatus(status: string): BackgroundTaskStatus {
  switch (status) {
    case "succeeded": return "completed";
    case "failed":
    case "budget_exhausted": return "failed";
    case "stopped": return "stopped";
    case "interrupted": return "interrupted";
    case "paused": return "paused";
    case "blocked": return "blocked";
    case "pending":
    case "running":
    default: return "running";
  }
}

export function ideaTaskStatus(status: string): BackgroundTaskStatus {
  switch (status) {
    case "running":
    case "pausing": return "running";
    case "paused": return "paused";
    case "blocked": return "blocked";
    case "interrupted": return "interrupted";
    case "failed":
    case "error":
    case "budget_exhausted": return "failed";
    case "ended":
    case "stopped":
    case "cancelled": return "stopped";
    case "completed":
    case "succeeded": return "completed";
    default: return "completed";
  }
}

export function executionTaskStatus(state: string): BackgroundTaskStatus {
  switch (state) {
    case "completed": return "completed";
    case "failed": return "failed";
    case "cancelled": return "stopped";
    case "interrupted": return "interrupted";
    case "paused": return "paused";
    case "blocked": return "blocked";
    case "queued": return "queued";
    case "running":
    case "unknown":
    default: return "running";
  }
}

function taskActions(status: BackgroundTaskStatus): BackgroundTaskAction[] {
  return activeStatus(status) ? ["stop"] : [];
}

function validGoalStatement(goal: EvolveGoal | undefined): string | undefined {
  const statement = typeof goal?.statement === "string" ? goal.statement.trim() : "";
  return statement || undefined;
}

export function evolveTaskView(run: EvolveRun, options: ViewOptions = {}): BackgroundTaskView {
  const now = options.now ?? Date.now();
  const startedAt = toIso(run.startedAt ?? run.createdAt) ?? toIso(run.createdAt) ?? EPOCH_ISO;
  const finishedAt = toIso(run.finishedAt);
  const status = evolveTaskStatus(run.status);
  const title = validGoalStatement(run.goal) ?? `Evolve run ${run.id}`;
  const bestScore = (run as EvolveRun & { bestScore?: unknown }).bestScore;
  const summary = [
    `generation ${run.candidates}`,
    `tokens ${run.tokens}`,
    ...(typeof bestScore === "number" ? [`best score ${bestScore}`] : []),
    ...(run.bestNodeIndex === undefined ? [] : [`best node ${run.bestNodeIndex}`]),
  ].join(" · ");
  const elapsed = elapsedMs(startedAt, finishedAt, now);
  return {
    id: run.id, kind: "evolve", title, status, startedAt,
    ...(finishedAt === undefined ? {} : { finishedAt }),
    ...(elapsed === undefined ? {} : { elapsedMs: elapsed }),
    summary,
    actions: taskActions(status),
    detailRef: { kind: "evolve", id: run.id },
  };
}

export function ideaTaskView(research: IdeaResearchState, options: ViewOptions = {}): BackgroundTaskView {
  const now = options.now ?? Date.now();
  const startedAt = toIso(research.createdAt ?? research.updatedAt) ?? EPOCH_ISO;
  const status = ideaTaskStatus(research.status);
  const finishedAt = activeStatus(status) ? undefined : toIso(research.updatedAt);
  const total = Array.isArray(research.batch) ? research.batch.length : 0;
  const current = typeof research.batchCompleted === "number" ? research.batchCompleted : undefined;
  const progress = total > 0 && current !== undefined
    ? { current, total, percent: Math.max(0, Math.min(100, Math.round((current / total) * 100))) }
    : undefined;
  const summary = `phase ${research.phase} · tokens ${research.tokens}`;
  const elapsed = elapsedMs(startedAt, finishedAt, now);
  return {
    id: research.id, kind: "idea", title: research.objective, status, startedAt,
    ...(finishedAt === undefined ? {} : { finishedAt }),
    ...(elapsed === undefined ? {} : { elapsedMs: elapsed }),
    summary,
    ...(progress ? { progress } : {}),
    actions: taskActions(status),
    detailRef: { kind: "idea", id: research.id },
  };
}

function shellName(command: string | undefined): string | undefined {
  if (!command) return undefined;
  if (/\b(?:pwsh|powershell)\b/iu.test(command)) return "pwsh";
  if (/\bbash\b/iu.test(command)) return "bash";
  return "shell";
}

export function executionTaskView(execution: AgentShellExecution, options: ViewOptions = {}): BackgroundTaskView {
  const now = options.now ?? Date.now();
  const status = executionTaskStatus(execution.state);
  // A queued execution has not started yet: never invent an execution start
  // from enqueue time, and do not grow an elapsed timer before the first
  // workspace lease admits it. Running and terminal records keep the legacy
  // queuedAt fallback for sparse older data.
  const startedAt = status === "queued"
    ? toIso(execution.startedAt)
    : toIso(execution.startedAt ?? execution.queuedAt) ?? EPOCH_ISO;
  const finishedAt = status === "queued" ? undefined : toIso(execution.finishedAt);
  const outcome = execution.outcome ?? executionOutcome(execution.state, execution.result);
  const summary = [
    `state ${execution.state}`,
    ...(outcome ? [`outcome ${outcome}`] : []),
    ...(execution.result?.exitCode === undefined ? [] : [`exit ${execution.result.exitCode}`]),
    ...(execution.error ? [execution.error] : []),
  ].join(" · ");
  const elapsed = status === "queued" ? undefined : elapsedMs(startedAt, finishedAt, now);
  return {
    id: execution.id, kind: "execution", title: execution.command ?? `Execution ${execution.id}`,
    ...(execution.command ? { command: execution.command } : {}),
    ...(shellName(execution.command) ? { shell: shellName(execution.command) } : {}), status,
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(finishedAt === undefined ? {} : { finishedAt }),
    ...(elapsed === undefined ? {} : { elapsedMs: elapsed }),
    summary,
    actions: taskActions(status),
    detailRef: { kind: "execution", id: execution.id },
  };
}

/** Extract research states from an idea-tree `list`/`get` answer. */
export function ideaResearchStates(payload: unknown): IdeaResearchState[] {
  const isState = (value: unknown): value is IdeaResearchState =>
    typeof value === "object" && value !== null
    && typeof (value as { id?: unknown }).id === "string"
    && typeof (value as { status?: unknown }).status === "string";
  const record = typeof payload === "object" && payload !== null ? payload as { items?: unknown; research?: unknown } : {};
  const items: unknown[] = Array.isArray(payload) ? payload
    : Array.isArray(record.items) ? record.items
    : record.research !== undefined ? [payload]
    : isState(payload) ? [payload]
    : [];
  const states: IdeaResearchState[] = [];
  for (const item of items) {
    if (typeof item !== "object" || item === null) continue;
    const candidate = (item as { research?: unknown }).research ?? item;
    if (isState(candidate)) states.push(candidate);
  }
  return states;
}

export function backgroundTaskCounts(tasks: readonly BackgroundTaskView[]): BackgroundTaskCounts {
  const counts: BackgroundTaskCounts = { active: 0, blocked: 0, paused: 0, completed: 0 };
  for (const task of tasks) {
    if (activeStatus(task.status)) {
      counts.active += 1;
      if (task.status === "blocked") counts.blocked += 1;
      if (task.status === "paused") counts.paused += 1;
    } else {
      counts.completed += 1;
    }
  }
  return counts;
}

function startedAtTime(task: BackgroundTaskView): number {
  const time = task.startedAt === undefined ? Number.NaN : Date.parse(task.startedAt);
  return Number.isFinite(time) ? time : 0;
}

function compareStartedAtDesc(left: BackgroundTaskView, right: BackgroundTaskView): number {
  const rightTime = startedAtTime(right);
  const leftTime = startedAtTime(left);
  if (rightTime !== leftTime) return rightTime - leftTime;
  return left.kind.localeCompare(right.kind) || left.id.localeCompare(right.id);
}

export function buildBackgroundTasks(
  sources: BackgroundTaskSources,
  options: { now?: number; limitCompleted?: number } = {},
): BackgroundTaskList {
  const now = options.now ?? Date.now();
  const limit = options.limitCompleted ?? MAX_TERMINAL_BACKGROUND_TASKS;
  const evolveViews = (sources.evolveRuns ?? []).map((run) => evolveTaskView(run, { now }));
  const ideaViews = (sources.ideaResearches ?? []).map((research) => ideaTaskView(research, { now }));
  // Only managed executions that explicitly asked for background delivery are
  // background tasks; a foreground run_shell belongs to the turn that waited.
  const executionViews = (sources.executions ?? [])
    .filter((execution) => execution.background === true)
    .map((execution) => executionTaskView(execution, { now }));

  const views = [...evolveViews, ...ideaViews, ...executionViews];
  const active = views.filter((view) => activeStatus(view.status)).sort(compareStartedAtDesc);
  const terminal = views.filter((view) => !activeStatus(view.status))
    .sort(compareStartedAtDesc)
    .slice(0, Math.max(0, limit));
  const tasks = [...active, ...terminal];
  return { tasks, counts: backgroundTaskCounts(tasks) };
}
