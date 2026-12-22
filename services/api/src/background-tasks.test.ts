// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import type { AgentShellExecution, EvolveRun, IdeaResearchState, Subagent } from "@sciencediscovery/schema";

import type { AgentWatch } from "./agent-watches.js";
import {
  BACKGROUND_TASK_KINDS,
  MAX_TERMINAL_BACKGROUND_TASKS,
  backgroundTaskCounts,
  buildBackgroundTasks,
  executionTaskStatus,
  executionTaskView,
  evolveTaskStatus,
  evolveTaskView,
  ideaResearchStates,
  ideaTaskStatus,
  ideaTaskView,
  subagentTaskStatus,
  subagentTaskView,
  watchTaskStatus,
  watchTaskView,
} from "./background-tasks.js";

const NOW = Date.parse("2026-01-01T01:00:00.000Z");

function evolve(overrides: Partial<EvolveRun> = {}): EvolveRun {
  return {
    algorithm: "puct", candidates: 3, costCents: 0, createdAt: "2026-01-01T00:10:00.000Z",
    goal: { statement: "Improve binding affinity" } as EvolveRun["goal"], id: "run-1", lastSeq: 0,
    sessionId: "session-1", status: "running", tokens: 120, ...overrides,
  } as EvolveRun;
}

function idea(overrides: Partial<IdeaResearchState> = {}): IdeaResearchState {
  return {
    id: "research-1", status: "running", objective: "Explore allosteric pockets", phase: "ideate",
    round: 2, batch: ["a", "b"], batchCompleted: 1, tokens: 500, createdAt: "2026-01-01T00:20:00.000Z",
    updatedAt: "2026-01-01T00:50:00.000Z", ...overrides,
  } as IdeaResearchState;
}

function execution(overrides: Partial<AgentShellExecution> = {}): AgentShellExecution {
  return {
    id: "exec-1", sessionId: "session-1", agentId: "main", state: "running",
    queuedAt: "2026-01-01T00:30:00.000Z", startedAt: "2026-01-01T00:30:01.000Z",
    accepted: true, provenance: "pending", runnerId: "local", workspaceId: "ws", turnId: "turn", ...overrides,
  } as AgentShellExecution;
}

function subagent(overrides: Partial<Subagent> = {}): Subagent {
  return {
    id: "sub-1", sessionId: "session-1", status: "running", createdAt: "2026-01-01T00:40:00.000Z",
    input: { description: "Screen candidates", prompt: "Screen candidates" } as Subagent["input"],
    steps: [], turnCount: 2, parentTurnId: "turn", maxTurns: 10, timeoutSeconds: 60,
    ...overrides,
  } as Subagent;
}

function watch(overrides: Partial<AgentWatch> = {}): AgentWatch {
  return {
    id: "watch-1", sessionId: "session-1", agentId: "main", targetKind: "evolve_run", targetId: "run-1",
    state: "waiting", createdAt: 1_000, deadlineAt: 61_000, ...overrides,
  };
}

test("normalized status maps every supported source state", () => {
  assert.equal(evolveTaskStatus("succeeded"), "completed");
  assert.equal(evolveTaskStatus("failed"), "failed");
  assert.equal(evolveTaskStatus("budget_exhausted"), "failed");
  assert.equal(evolveTaskStatus("stopped"), "stopped");
  assert.equal(evolveTaskStatus("pending"), "running");
  assert.equal(evolveTaskStatus("running"), "running");

  assert.equal(ideaTaskStatus("running"), "running");
  assert.equal(ideaTaskStatus("pausing"), "running");
  assert.equal(ideaTaskStatus("paused"), "paused");
  assert.equal(ideaTaskStatus("completed"), "completed");
  assert.equal(ideaTaskStatus("ended"), "completed");
  assert.equal(ideaTaskStatus("budget_exhausted"), "completed");
  assert.equal(ideaTaskStatus("failed"), "failed");
  assert.equal(ideaTaskStatus("error"), "failed");
  assert.equal(ideaTaskStatus("stopped"), "stopped");
  assert.equal(ideaTaskStatus("cancelled"), "stopped");
  assert.equal(ideaTaskStatus("interrupted"), "interrupted");

  assert.equal(executionTaskStatus("queued"), "running");
  assert.equal(executionTaskStatus("running"), "running");
  assert.equal(executionTaskStatus("unknown"), "running");
  assert.equal(executionTaskStatus("completed"), "completed");
  assert.equal(executionTaskStatus("failed"), "failed");
  assert.equal(executionTaskStatus("cancelled"), "stopped");

  assert.equal(subagentTaskStatus("running"), "running");
  assert.equal(subagentTaskStatus("queued"), "running");
  assert.equal(subagentTaskStatus("blocked"), "blocked");
  assert.equal(subagentTaskStatus("waiting"), "blocked");
  assert.equal(subagentTaskStatus("completed"), "completed");
  assert.equal(subagentTaskStatus("failed"), "failed");
  assert.equal(subagentTaskStatus("timed_out"), "failed");
  assert.equal(subagentTaskStatus("cancelled"), "stopped");
  assert.equal(subagentTaskStatus("stopped"), "stopped");
  assert.equal(subagentTaskStatus("paused"), "paused");

  assert.equal(watchTaskStatus({ state: "waiting" }), "running");
  assert.equal(watchTaskStatus({ state: "paused" }), "paused");
  assert.equal(watchTaskStatus({ state: "completed" }), "completed");
  assert.equal(watchTaskStatus({ state: "completed", finishReason: "target_missing" }), "completed");
  assert.equal(watchTaskStatus({ state: "completed", finishReason: "timeout" }), "failed");
  assert.equal(watchTaskStatus({ state: "timed_out" }), "failed");
  assert.equal(watchTaskStatus({ state: "stopped" }), "stopped");
  assert.equal(watchTaskStatus({ state: "interrupted" }), "interrupted");
});

test("actions follow backend capability: everything active can stop, only idea and watch pause or resume", () => {
  const activeStopOnly = (actions: string[]) => assert.deepEqual(actions, ["stop"]);
  activeStopOnly(evolveTaskView(evolve(), { now: NOW }).actions);
  activeStopOnly(executionTaskView(execution({ state: "queued" }), { now: NOW }).actions);
  activeStopOnly(subagentTaskView(subagent(), { now: NOW }).actions);
  assert.deepEqual(subagentTaskView(subagent({ status: "blocked" as Subagent["status"] }), { now: NOW }).actions, ["stop"]);

  assert.deepEqual(ideaTaskView(idea({ status: "running" }), { now: NOW }).actions, ["pause", "stop"]);
  assert.deepEqual(ideaTaskView(idea({ status: "pausing" }), { now: NOW }).actions, ["stop"]);
  assert.deepEqual(ideaTaskView(idea({ status: "paused" }), { now: NOW }).actions, ["resume", "stop"]);
  assert.deepEqual(ideaTaskView(idea({ status: "completed" }), { now: NOW }).actions, []);
  assert.deepEqual(ideaTaskView(idea({ status: "interrupted" }), { now: NOW }).actions, []);

  assert.deepEqual(watchTaskView(watch(), { now: NOW }).actions, ["pause", "stop"]);
  assert.deepEqual(watchTaskView(watch({ state: "paused" }), { now: NOW }).actions, ["resume", "stop"]);
  for (const state of ["completed", "timed_out", "stopped", "interrupted"] as const) {
    assert.deepEqual(watchTaskView(watch({ state }), { now: NOW }).actions, [], state);
  }
  for (const task of [
    evolveTaskView(evolve({ status: "succeeded", finishedAt: "2026-01-01T00:55:00.000Z" }), { now: NOW }),
    executionTaskView(execution({ state: "completed" }), { now: NOW }),
    subagentTaskView(subagent({ status: "failed" as Subagent["status"] }), { now: NOW }),
  ]) assert.deepEqual(task.actions, []);
});

test("views carry normalized fields, summaries, progress, targets and elapsed time", () => {
  const evolveView = evolveTaskView(evolve(), { now: NOW });
  assert.equal(evolveView.kind, "evolve");
  assert.equal(evolveView.title, "Improve binding affinity");
  assert.equal(evolveView.startedAt, "2026-01-01T00:10:00.000Z");
  assert.equal(evolveView.elapsedMs, 50 * 60_000);
  assert.match(evolveView.summary, /candidates 3 · tokens 120/);
  assert.deepEqual(evolveView.detailRef, { kind: "evolve", id: "run-1" });

  const ideaView = ideaTaskView(idea(), { now: NOW });
  assert.equal(ideaView.status, "running");
  assert.equal(ideaView.finishedAt, undefined);
  assert.equal(ideaView.summary, "phase ideate · tokens 500 · round 2");
  assert.deepEqual(ideaView.progress, { current: 1, total: 2, percent: 50 });
  assert.equal(ideaView.title, "Explore allosteric pockets");

  const executionView = executionTaskView(execution({ state: "failed", outcome: "infrastructure-failed", error: "spawn failed", finishedAt: "2026-01-01T00:31:00.000Z" }), { now: NOW });
  assert.equal(executionView.status, "failed");
  assert.equal(executionView.summary, "state failed · outcome infrastructure-failed · spawn failed");
  assert.equal(executionView.elapsedMs, 59_000);

  const subagentView = subagentTaskView(subagent(), { now: NOW });
  assert.equal(subagentView.title, "Screen candidates");
  assert.equal(subagentView.summary, "steps 0 · turns 2");

  const waiting = watchTaskView(watch({ lastStatus: "running" }), {
    now: NOW,
    targets: new Map([["evolve_run:run-1", { kind: "evolve_run", id: "run-1", title: "Improve binding affinity", status: "running" }]]),
  });
  assert.equal(waiting.status, "running");
  assert.equal(waiting.title, "Watch evolve_run Improve binding affinity");
  assert.equal(waiting.target?.title, "Improve binding affinity");
  assert.equal(waiting.target?.status, "running");
  assert.match(waiting.summary, /target running · deadline 1970-01-01T00:01:01\.000Z/);

  const paused = watchTaskView(watch({ state: "paused", pausedRemainingMs: 30_000 }), { now: NOW });
  assert.equal(paused.status, "paused");
  assert.match(paused.summary, /paused · watching evolve_run run-1 · deadline 2026-01-01T01:00:30\.000Z/);

  const missing = watchTaskView(watch({ state: "completed", finishReason: "target_missing", finishedAt: 2_000 }), { now: NOW });
  assert.equal(missing.status, "completed");
  assert.match(missing.summary, /target missing/);
  assert.equal(missing.finishedAt, "1970-01-01T00:00:02.000Z");

  const timedOut = watchTaskView(watch({ state: "timed_out", lastStatus: "running", finishedAt: 62_000 }), { now: NOW });
  assert.equal(timedOut.status, "failed");
  assert.match(timedOut.summary, /timed out .* last target status running/);
});

test("list keeps every active task, bounds terminal tasks to the newest 20 across sources, and sorts active first", () => {
  assert.equal(MAX_TERMINAL_BACKGROUND_TASKS, 20);
  const evolveRuns: EvolveRun[] = [];
  const executions: AgentShellExecution[] = [];
  const subagents: Subagent[] = [];
  for (let index = 0; index < 15; index += 1) {
    evolveRuns.push(evolve({ id: `evolve-done-${index}`, status: "succeeded",
      startedAt: new Date(Date.parse("2026-01-01T00:00:00.000Z") + index * 60_000).toISOString(),
      finishedAt: new Date(Date.parse("2026-01-01T00:00:30.000Z") + index * 60_000).toISOString() }));
  }
  for (let index = 0; index < 10; index += 1) {
    executions.push(execution({ id: `exec-done-${index}`, state: "completed",
      queuedAt: new Date(Date.parse("2026-01-01T00:00:30.000Z") + index * 60_000).toISOString(),
      startedAt: new Date(Date.parse("2026-01-01T00:00:30.000Z") + index * 60_000).toISOString() }));
  }
  const activeEvolve = evolve({ id: "active-evolve", startedAt: "2026-01-01T00:05:00.000Z" });
  const blockedSubagent = subagent({ id: "blocked-subagent", status: "blocked" as Subagent["status"], createdAt: "2026-01-01T00:01:00.000Z" });
  const pausedWatch = watch({ id: "paused-watch", state: "paused",
    createdAt: Date.parse("2026-01-01T00:02:00.000Z"), deadlineAt: Date.parse("2026-01-01T02:00:00.000Z") });
  subagents.push(blockedSubagent);

  const result = buildBackgroundTasks({ evolveRuns: [...evolveRuns, activeEvolve], executions, subagents, watches: [pausedWatch] }, { now: NOW });
  const terminalIds = result.tasks.filter((task) => ["completed", "failed", "stopped", "interrupted"].includes(task.status)).map((task) => task.id);
  assert.equal(terminalIds.length, 20, "only 20 terminal items are returned");
  // The newest four evolve completions (indices 11-14) and all ten newer executions remain.
  assert.equal(terminalIds.includes("evolve-done-0"), false);
  assert.equal(terminalIds.includes("exec-done-0"), false);
  assert.equal(terminalIds.includes("evolve-done-1"), false);
  assert.equal(terminalIds.includes("exec-done-1"), false);
  assert.equal(terminalIds.includes("evolve-done-2"), false);
  assert.equal(terminalIds.includes("evolve-done-3"), true);
  assert.equal(terminalIds.includes("evolve-done-11"), true);
  assert.equal(terminalIds.includes("exec-done-2"), true);
  assert.equal(terminalIds.includes("exec-done-9"), true);
  assert.equal(result.tasks.length, 23, "three active tasks plus 20 terminal items");
  assert.deepEqual(result.tasks.slice(0, 3).map((task) => task.id), ["active-evolve", "paused-watch", "blocked-subagent"],
    "active tasks sort newest first; their order ignores kind");
  assert.deepEqual(result.counts, { active: 3, blocked: 1, paused: 1, completed: 20 });
  assert.deepEqual(backgroundTaskCounts(result.tasks), result.counts);
});

test("idea list projection extracts nested, flat and single research states", () => {
  const running = idea({ id: "research-1" });
  const paused = idea({ id: "research-2", status: "paused" });
  assert.deepEqual(ideaResearchStates({ items: [{ research: running }, paused] }).map((entry) => entry.id), ["research-1", "research-2"]);
  assert.deepEqual(ideaResearchStates({ research: running }).map((entry) => entry.id), ["research-1"]);
  assert.deepEqual(ideaResearchStates(running).map((entry) => entry.id), ["research-1"]);
  assert.deepEqual(ideaResearchStates({ items: [] }), []);
  assert.deepEqual(ideaResearchStates(null), []);
});

test("the unified task list contains all five kinds and keeps watches linked to their target", () => {
  const built = buildBackgroundTasks({
    evolveRuns: [evolve()],
    ideaResearches: [idea()],
    executions: [execution()],
    subagents: [subagent()],
    watches: [watch()],
  }, { now: NOW });
  assert.deepEqual([...new Set(built.tasks.map((task) => task.kind))].sort(), [...BACKGROUND_TASK_KINDS].sort());
  const watchView = built.tasks.find((task) => task.kind === "watch")!;
  assert.deepEqual(watchView.target, { kind: "evolve_run", id: "run-1", title: "Improve binding affinity", status: "running" });
  assert.equal(built.counts.active, 5);
  assert.equal(built.counts.completed, 0);
});
