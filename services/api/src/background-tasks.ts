// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import {
  executionOutcome,
  type AgentShellExecution,
  type EvolveGoal,
  type EvolveRun,
  type IdeaResearchState,
  type Subagent,
} from "@sciencediscovery/schema";

import type { AgentWatch, WatchState, WatchTargetKind } from "./agent-watches.js";

export type BackgroundTaskKind = "evolve" | "idea" | "execution" | "subagent" | "watch";
export type BackgroundTaskStatus = "running" | "paused" | "blocked" | "completed" | "failed" | "stopped" | "interrupted";
export type BackgroundTaskAction = "pause" | "resume" | "stop";

export const BACKGROUND_TASK_KINDS: readonly BackgroundTaskKind[] = ["evolve", "idea", "execution", "subagent", "watch"];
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
  title: string;
  status: BackgroundTaskStatus;
  startedAt: string;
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
  subagents?: readonly Subagent[];
  watches?: readonly AgentWatch[];
}

interface ViewOptions {
  now?: number;
  targets?: ReadonlyMap<string, BackgroundTaskTarget>;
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
  return status === "running" || status === "paused" || status === "blocked";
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
    case "interrupted": return "interrupted";
    case "failed":
    case "error": return "failed";
    case "stopped":
    case "cancelled": return "stopped";
    default: return "completed";
  }
}

export function executionTaskStatus(state: string): BackgroundTaskStatus {
  switch (state) {
    case "queued":
    case "running":
    case "unknown":
    default: return "running";
    case "completed": return "completed";
    case "failed": return "failed";
    case "cancelled": return "stopped";
  }
}

export function subagentTaskStatus(status: string): BackgroundTaskStatus {
  switch (status) {
    case "running":
    case "queued":
    default: return "running";
    case "blocked":
    case "waiting": return "blocked";
    case "completed": return "completed";
    case "failed":
    case "timed_out": return "failed";
    case "cancelled":
    case "stopped": return "stopped";
    case "paused": return "paused";
  }
}

export function watchTaskStatus(watch: Pick<AgentWatch, "state" | "finishReason">): BackgroundTaskStatus {
  switch (watch.state) {
    case "waiting": return "running";
    case "paused": return "paused";
    case "timed_out": return "failed";
    case "stopped": return "stopped";
    case "interrupted": return "interrupted";
    case "completed":
      return watch.finishReason === "timeout" ? "failed" : "completed";
    default: return "completed";
  }
}

function evolveActions(status: BackgroundTaskStatus): BackgroundTaskAction[] {
  return status === "running" ? ["stop"] : [];
}

function ideaActions(rawStatus: string): BackgroundTaskAction[] {
  if (rawStatus === "running") return ["pause", "stop"];
  if (rawStatus === "paused") return ["resume", "stop"];
  if (rawStatus === "pausing") return ["stop"];
  return [];
}

function executionActions(status: BackgroundTaskStatus): BackgroundTaskAction[] {
  return status === "running" ? ["stop"] : [];
}

function subagentActions(status: BackgroundTaskStatus): BackgroundTaskAction[] {
  return activeStatus(status) ? ["stop"] : [];
}

function watchActions(state: WatchState): BackgroundTaskAction[] {
  if (state === "waiting") return ["pause", "stop"];
  if (state === "paused") return ["resume", "stop"];
  return [];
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
  const summary = `candidates ${run.candidates} · tokens ${run.tokens}`
    + (run.bestNodeIndex === undefined ? "" : ` · best node ${run.bestNodeIndex}`);
  return {
    id: run.id, kind: "evolve", title, status, startedAt,
    ...(finishedAt === undefined ? {} : { finishedAt }),
    ...(elapsedMs(startedAt, finishedAt, now) === undefined ? {} : { elapsedMs: elapsedMs(startedAt, finishedAt, now) }),
    summary,
    actions: evolveActions(status),
    detailRef: { kind: "evolve", id: run.id },
  };
}

export function ideaTaskView(research: IdeaResearchState, options: ViewOptions = {}): BackgroundTaskView {
  const now = options.now ?? Date.now();
  const startedAt = toIso(research.createdAt ?? research.updatedAt) ?? EPOCH_ISO;
  const status = ideaTaskStatus(research.status);
  const terminal = !activeStatus(status) && status !== "running";
  const finishedAt = terminal ? toIso(research.updatedAt) : undefined;
  const total = Array.isArray(research.batch) ? research.batch.length : 0;
  const current = typeof research.batchCompleted === "number" ? research.batchCompleted : undefined;
  const progress = total > 0 && current !== undefined
    ? { current, total, percent: Math.max(0, Math.min(100, Math.round((current / total) * 100))) }
    : undefined;
  const summary = `phase ${research.phase} · tokens ${research.tokens} · round ${research.round}`;
  return {
    id: research.id, kind: "idea", title: research.objective, status, startedAt,
    ...(finishedAt === undefined ? {} : { finishedAt }),
    ...(elapsedMs(startedAt, finishedAt, now) === undefined ? {} : { elapsedMs: elapsedMs(startedAt, finishedAt, now) }),
    summary,
    ...(progress ? { progress } : {}),
    actions: ideaActions(research.status),
    detailRef: { kind: "idea", id: research.id },
  };
}

export function executionTaskView(execution: AgentShellExecution, options: ViewOptions = {}): BackgroundTaskView {
  const now = options.now ?? Date.now();
  const startedAt = toIso(execution.startedAt ?? execution.queuedAt) ?? EPOCH_ISO;
  const finishedAt = toIso(execution.finishedAt);
  const status = executionTaskStatus(execution.state);
  const outcome = execution.outcome ?? executionOutcome(execution.state, execution.result);
  const summary = [
    `state ${execution.state}`,
    ...(outcome ? [`outcome ${outcome}`] : []),
    ...(execution.result?.exitCode === undefined ? [] : [`exit ${execution.result.exitCode}`]),
    ...(execution.error ? [execution.error] : []),
  ].join(" · ");
  const elapsed = elapsedMs(startedAt, finishedAt, now);
  return {
    id: execution.id, kind: "execution", title: `Execution ${execution.id}`, status, startedAt,
    ...(finishedAt === undefined ? {} : { finishedAt }),
    ...(elapsed === undefined ? {} : { elapsedMs: elapsed }),
    summary,
    actions: executionActions(status),
    detailRef: { kind: "execution", id: execution.id },
  };
}

export function subagentTaskView(subagent: Subagent, options: ViewOptions = {}): BackgroundTaskView {
  const now = options.now ?? Date.now();
  const startedAt = toIso(subagent.createdAt) ?? EPOCH_ISO;
  const finishedAt = toIso(subagent.finishedAt);
  const status = subagentTaskStatus(subagent.status);
  const title = subagent.input?.description?.trim() || `Subagent ${subagent.id}`;
  const summary = `steps ${subagent.steps?.length ?? 0} · turns ${subagent.turnCount ?? 0}`
    + (subagent.error ? ` · ${subagent.error}` : "");
  const elapsed = elapsedMs(startedAt, finishedAt, now);
  return {
    id: subagent.id, kind: "subagent", title, status, startedAt,
    ...(finishedAt === undefined ? {} : { finishedAt }),
    ...(elapsed === undefined ? {} : { elapsedMs: elapsed }),
    summary,
    actions: subagentActions(status),
    detailRef: { kind: "subagent", id: subagent.id },
  };
}

function targetKey(kind: WatchTargetKind, id: string): string {
  return `${kind}:${id}`;
}

function watchSummary(watch: AgentWatch, effectiveDeadline: string | undefined, targetRef: string): string {
  if (watch.state === "waiting") {
    return `watching ${targetRef} · target ${watch.lastStatus ?? "running"} · deadline ${effectiveDeadline ?? "unknown"}`;
  }
  if (watch.state === "paused") {
    return `paused · watching ${targetRef} · deadline ${effectiveDeadline ?? "unknown"}`;
  }
  if (watch.finishReason === "target_missing") return `target missing · ${targetRef}`;
  if (watch.state === "timed_out" || watch.finishReason === "timeout") {
    return `timed out · ${targetRef} · last target status ${watch.lastStatus ?? "unknown"}`;
  }
  if (watch.state === "completed") {
    return `target finished · ${targetRef} · status ${watch.lastStatus ?? watch.finishReason ?? "completed"}`;
  }
  if (watch.state === "stopped") return `stopped · ${targetRef}`;
  if (watch.state === "interrupted") return `interrupted · ${targetRef}`;
  return `${watch.state} · ${targetRef}`;
}

export function watchTaskView(watch: AgentWatch, options: ViewOptions = {}): BackgroundTaskView {
  const now = options.now ?? Date.now();
  const startedAt = toIso(watch.createdAt) ?? EPOCH_ISO;
  const finishedAt = toIso(watch.finishedAt);
  const status = watchTaskStatus(watch);
  const targetRef = `${watch.targetKind} ${watch.targetId}`;
  const matched = options.targets?.get(targetKey(watch.targetKind, watch.targetId));
  const targetTitle = matched?.title;
  const targetStatus = matched?.status ?? watch.lastStatus;
  const effectiveDeadline = watch.state === "paused" && watch.pausedRemainingMs !== undefined
    ? toIso(now + watch.pausedRemainingMs)
    : toIso(watch.deadlineAt);
  const elapsed = elapsedMs(startedAt, finishedAt, now);
  return {
    id: watch.id, kind: "watch",
    title: targetTitle ? `Watch ${watch.targetKind} ${targetTitle}` : `Watch ${targetRef}`,
    status, startedAt,
    ...(finishedAt === undefined ? {} : { finishedAt }),
    ...(elapsed === undefined ? {} : { elapsedMs: elapsed }),
    summary: watchSummary(watch, effectiveDeadline, targetRef),
    target: {
      kind: watch.targetKind, id: watch.targetId,
      ...(targetTitle ? { title: targetTitle } : {}),
      ...(targetStatus ? { status: targetStatus } : {}),
    },
    actions: watchActions(watch.state),
    detailRef: { kind: "watch", id: watch.id },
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
    if (task.status === "running" || task.status === "blocked" || task.status === "paused") {
      counts.active += 1;
      if (task.status === "blocked") counts.blocked += 1;
      if (task.status === "paused") counts.paused += 1;
    } else {
      counts.completed += 1;
    }
  }
  return counts;
}

function compareStartedAtDesc(left: BackgroundTaskView, right: BackgroundTaskView): number {
  const rightTime = Date.parse(right.startedAt);
  const leftTime = Date.parse(left.startedAt);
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
  const executionViews = (sources.executions ?? []).map((execution) => executionTaskView(execution, { now }));
  const subagentViews = (sources.subagents ?? []).map((subagent) => subagentTaskView(subagent, { now }));

  // A watch can name a target already loaded for this Session; reuse its title
  // and normalized status instead of leaving the card with only an id.
  const targets = new Map<string, BackgroundTaskTarget>();
  for (const run of sources.evolveRuns ?? []) {
    const view = evolveViews.find((candidate) => candidate.id === run.id);
    if (view) targets.set(targetKey("evolve_run", run.id), { kind: "evolve_run", id: run.id, title: view.title, status: view.status });
  }
  for (const view of ideaViews) targets.set(targetKey("idea_research", view.id), { kind: "idea_research", id: view.id, title: view.title, status: view.status });
  for (const view of executionViews) targets.set(targetKey("execution", view.id), { kind: "execution", id: view.id, title: view.title, status: view.status });
  const watchViews = (sources.watches ?? []).map((watch) => watchTaskView(watch, { now, targets }));

  const views = [...evolveViews, ...ideaViews, ...executionViews, ...subagentViews, ...watchViews];
  const active = views.filter((view) => activeStatus(view.status)).sort(compareStartedAtDesc);
  const terminal = views.filter((view) => !activeStatus(view.status))
    .sort(compareStartedAtDesc)
    .slice(0, Math.max(0, limit));
  const tasks = [...active, ...terminal];
  return { tasks, counts: backgroundTaskCounts(tasks) };
}
