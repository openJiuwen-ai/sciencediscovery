// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import type { AgentShellExecution, EvolveRun, IdeaResearchState } from "@sciencediscovery/schema";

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
    accepted: true, background: true, provenance: "pending", runnerId: "local", workspaceId: "ws", turnId: "turn", ...overrides,
  } as AgentShellExecution;
}

test("only evolve, idea and execution are background task kinds", () => {
  assert.deepEqual([...BACKGROUND_TASK_KINDS], ["evolve", "idea", "execution"]);
  const built = buildBackgroundTasks({
    evolveRuns: [evolve()],
    ideaResearches: [idea()],
    executions: [execution()],
  }, { now: NOW });
  assert.deepEqual([...new Set(built.tasks.map((task) => task.kind))].sort(), ["evolve", "execution", "idea"]);
  for (const task of built.tasks) {
    assert.ok(BACKGROUND_TASK_KINDS.includes(task.kind));
    assert.notEqual(task.kind as string, "watch");
    assert.notEqual(task.kind as string, "subagent");
  }
});

test("normalized status maps every supported source state", () => {
  assert.equal(evolveTaskStatus("succeeded"), "completed");
  assert.equal(evolveTaskStatus("failed"), "failed");
  assert.equal(evolveTaskStatus("budget_exhausted"), "failed");
  assert.equal(evolveTaskStatus("stopped"), "stopped");
  assert.equal(evolveTaskStatus("interrupted"), "interrupted");
  assert.equal(evolveTaskStatus("paused"), "paused");
  assert.equal(evolveTaskStatus("blocked"), "blocked");
  assert.equal(evolveTaskStatus("pending"), "running");
  assert.equal(evolveTaskStatus("running"), "running");

  assert.equal(ideaTaskStatus("running"), "running");
  assert.equal(ideaTaskStatus("pausing"), "running");
  assert.equal(ideaTaskStatus("paused"), "paused");
  assert.equal(ideaTaskStatus("blocked"), "blocked");
  assert.equal(ideaTaskStatus("completed"), "completed");
  assert.equal(ideaTaskStatus("ended"), "stopped");
  assert.equal(ideaTaskStatus("budget_exhausted"), "failed");
  assert.equal(ideaTaskStatus("failed"), "failed");
  assert.equal(ideaTaskStatus("error"), "failed");
  assert.equal(ideaTaskStatus("stopped"), "stopped");
  assert.equal(ideaTaskStatus("cancelled"), "stopped");
  assert.equal(ideaTaskStatus("interrupted"), "interrupted");

  assert.equal(executionTaskStatus("queued"), "queued");
  assert.equal(executionTaskStatus("running"), "running");
  assert.equal(executionTaskStatus("unknown"), "running");
  assert.equal(executionTaskStatus("completed"), "completed");
  assert.equal(executionTaskStatus("failed"), "failed");
  assert.equal(executionTaskStatus("cancelled"), "stopped");
  assert.equal(executionTaskStatus("interrupted"), "interrupted");
  assert.equal(executionTaskStatus("paused"), "paused");
  assert.equal(executionTaskStatus("blocked"), "blocked");
});

test("queued executions are distinct, active, stoppable and carry no queuedAt timing", () => {
  const queued = executionTaskView(execution({
    state: "queued", queuedAt: "2026-01-01T00:30:00.000Z", startedAt: undefined,
  }), { now: NOW });
  assert.equal(queued.status, "queued");
  assert.equal(queued.startedAt, undefined, "queued time is not an execution start");
  assert.equal(queued.elapsedMs, undefined, "a queued task has no growing running elapsed time");
  assert.deepEqual(queued.actions, ["stop"], "a queued task can still be stopped");
  assert.equal(queued.summary, "state queued");

  const started = executionTaskView(execution({
    state: "running", queuedAt: "2026-01-01T00:10:00.000Z", startedAt: "2026-01-01T00:50:00.000Z",
  }), { now: NOW });
  assert.equal(started.status, "running");
  assert.equal(started.startedAt, "2026-01-01T00:50:00.000Z");
  assert.equal(started.elapsedMs, 10 * 60_000, "elapsed time starts at the actual execution start, not queuedAt");
});

test("pre-start terminal executions omit fabricated start/elapsed and keep finishedAt", () => {
  for (const [state, expected] of [
    ["cancelled", "stopped"],
    ["failed", "failed"],
    ["completed", "completed"],
  ] as const) {
    const view = executionTaskView(execution({
      state,
      queuedAt: "2026-01-01T00:30:00.000Z",
      startedAt: undefined,
      finishedAt: "2026-01-01T00:32:00.000Z",
    }), { now: NOW });
    assert.equal(view.status, expected, state);
    assert.equal(view.startedAt, undefined, `${state}: queuedAt is not an execution start`);
    assert.equal(view.elapsedMs, undefined, `${state}: no elapsed without an actual start`);
    assert.equal(view.finishedAt, "2026-01-01T00:32:00.000Z", `${state}: recorded finish time is retained`);
    assert.deepEqual(view.actions, []);
  }

  const sparseRunning = executionTaskView(execution({
    state: "running", queuedAt: "2026-01-01T00:30:00.000Z", startedAt: undefined,
  }), { now: NOW });
  assert.equal(sparseRunning.status, "running");
  assert.equal(sparseRunning.startedAt, undefined, "legacy sparse running records do not use queuedAt as start");
  assert.equal(sparseRunning.elapsedMs, undefined, "legacy sparse running records do not grow elapsed from queuedAt");

  const built = buildBackgroundTasks({
    executions: [execution({
      id: "pre-start-stop", state: "cancelled", queuedAt: "2026-01-01T00:30:00.000Z",
      startedAt: undefined, finishedAt: "2026-01-01T00:32:00.000Z",
    })],
  }, { now: NOW });
  assert.equal(built.tasks[0]?.id, "pre-start-stop");
  assert.equal(built.tasks[0]?.startedAt, undefined);
  assert.equal(built.tasks[0]?.elapsedMs, undefined);
});

test("actions are stop only while a task is active, and never pause or resume", () => {
  for (const status of ["running", "paused", "blocked"] as const) {
    assert.deepEqual(ideaTaskView(idea({ status: status as IdeaResearchState["status"] }), { now: NOW }).actions, ["stop"], status);
  }
  assert.deepEqual(evolveTaskView(evolve(), { now: NOW }).actions, ["stop"]);
  assert.deepEqual(executionTaskView(execution({ state: "queued", startedAt: undefined }), { now: NOW }).actions, ["stop"]);
  for (const task of [
    evolveTaskView(evolve({ status: "succeeded", finishedAt: "2026-01-01T00:55:00.000Z" }), { now: NOW }),
    evolveTaskView(evolve({ status: "failed", finishedAt: "2026-01-01T00:55:00.000Z" }), { now: NOW }),
    ideaTaskView(idea({ status: "completed" }), { now: NOW }),
    ideaTaskView(idea({ status: "interrupted" }), { now: NOW }),
    executionTaskView(execution({ state: "completed", finishedAt: "2026-01-01T00:31:00.000Z" }), { now: NOW }),
    executionTaskView(execution({ state: "cancelled", finishedAt: "2026-01-01T00:31:00.000Z" }), { now: NOW }),
  ]) assert.deepEqual(task.actions, []);
});

test("views carry normalized fields, titles, summaries, progress and elapsed time", () => {
  const evolveView = evolveTaskView(evolve({ bestNodeIndex: 2 }), { now: NOW });
  assert.equal(evolveView.kind, "evolve");
  assert.equal(evolveView.title, "Improve binding affinity");
  assert.equal(evolveView.status, "running");
  assert.equal(evolveView.startedAt, "2026-01-01T00:10:00.000Z");
  assert.equal(evolveView.finishedAt, undefined);
  assert.equal(evolveView.elapsedMs, 50 * 60_000);
  assert.equal(evolveView.summary, "generation 3 · tokens 120 · best node 2");
  const scored = evolveTaskView({ ...evolve({ bestNodeIndex: 2 }), bestScore: 0.75 } as EvolveRun, { now: NOW });
  assert.equal(scored.summary, "generation 3 · tokens 120 · best score 0.75 · best node 2");
  assert.deepEqual(evolveView.detailRef, { kind: "evolve", id: "run-1" });
  assert.deepEqual(evolveView.actions, ["stop"]);

  const ideaView = ideaTaskView(idea(), { now: NOW });
  assert.equal(ideaView.kind, "idea");
  assert.equal(ideaView.title, "Explore allosteric pockets");
  assert.equal(ideaView.status, "running");
  assert.equal(ideaView.finishedAt, undefined);
  assert.equal(ideaView.summary, "phase ideate · tokens 500");
  assert.deepEqual(ideaView.progress, { current: 1, total: 2, percent: 50 });
  assert.deepEqual(ideaView.detailRef, { kind: "idea", id: "research-1" });
  const finishedIdea = ideaTaskView(idea({ status: "ended" }), { now: NOW });
  assert.equal(finishedIdea.status, "stopped");
  assert.equal(finishedIdea.finishedAt, "2026-01-01T00:50:00.000Z");
  assert.equal(finishedIdea.elapsedMs, 30 * 60_000);

  const failedExecution = executionTaskView(execution({
    state: "failed", outcome: "infrastructure-failed", error: "spawn failed",
    finishedAt: "2026-01-01T00:31:00.000Z",
  }), { now: NOW });
  assert.equal(failedExecution.kind, "execution");
  assert.equal(failedExecution.title, "Execution exec-1");
  assert.equal(failedExecution.status, "failed");
  assert.equal(failedExecution.summary, "state failed · outcome infrastructure-failed · spawn failed");
  assert.equal(failedExecution.elapsedMs, 59_000);
  assert.deepEqual(failedExecution.detailRef, { kind: "execution", id: "exec-1" });
  assert.deepEqual(failedExecution.actions, []);

  const exited = executionTaskView(execution({
    state: "completed", result: { exitCode: 0 } as AgentShellExecution["result"],
    finishedAt: "2026-01-01T00:31:00.000Z",
  }), { now: NOW });
  assert.match(exited.summary, /outcome succeeded/);
  assert.match(exited.summary, /exit 0/);
});

test("execution views name the shell family from the command", () => {
  assert.equal(executionTaskView(execution({ command: "/bin/bash -lc 'echo hi'" }), { now: NOW }).shell, "bash");
  assert.equal(executionTaskView(execution({ command: "powershell -NoProfile -Command 'dir'" }), { now: NOW }).shell, "pwsh");
  assert.equal(executionTaskView(execution({ command: "sleep 30" }), { now: NOW }).shell, "shell");
  assert.equal(executionTaskView(execution({ command: undefined }), { now: NOW }).shell, undefined);
});

test("only executions that explicitly set background true are background tasks", () => {
  const built = buildBackgroundTasks({
    executions: [
      execution({ id: "bg-true", background: true }),
      execution({ id: "bg-false", background: false }),
      execution({ id: "bg-omitted", background: undefined }),
    ],
  }, { now: NOW });
  assert.deepEqual(built.tasks.map((task) => task.id), ["bg-true"]);
  assert.deepEqual(built.counts, { active: 1, blocked: 0, paused: 0, completed: 0 });
});

test("counts treat queued, running, blocked and paused as active and expose blocked and paused subsets", () => {
  const built = buildBackgroundTasks({
    evolveRuns: [evolve({ id: "evolve-running" })],
    ideaResearches: [
      idea({ id: "idea-blocked", status: "blocked" as IdeaResearchState["status"] }),
      idea({ id: "idea-paused", status: "paused" }),
      idea({ id: "idea-done", status: "completed" }),
    ],
    executions: [execution({ id: "exec-queued", state: "queued", startedAt: undefined })],
  }, { now: NOW });
  assert.deepEqual(built.counts, { active: 4, blocked: 1, paused: 1, completed: 1 });
  assert.deepEqual(backgroundTaskCounts(built.tasks), built.counts);
  const queued = built.tasks.find((task) => task.id === "exec-queued")!;
  assert.equal(queued.status, "queued");
  assert.equal(queued.startedAt, undefined);
  assert.equal(queued.elapsedMs, undefined);
  assert.deepEqual(built.tasks.slice(0, 4).map((task) => task.id).sort(), ["evolve-running", "exec-queued", "idea-blocked", "idea-paused"],
    "active tasks include queued work and sort before terminal tasks");
});

test("list keeps every active task, bounds terminal tasks to the newest 20 across sources, and sorts active first", () => {
  assert.equal(MAX_TERMINAL_BACKGROUND_TASKS, 20);
  const evolveRuns: EvolveRun[] = [];
  const executions: AgentShellExecution[] = [];
  for (let index = 0; index < 15; index += 1) {
    evolveRuns.push(evolve({
      id: `evolve-done-${index}`, status: "succeeded",
      startedAt: new Date(Date.parse("2026-01-01T00:00:00.000Z") + index * 60_000).toISOString(),
      finishedAt: new Date(Date.parse("2026-01-01T00:00:30.000Z") + index * 60_000).toISOString(),
    }));
  }
  for (let index = 0; index < 10; index += 1) {
    executions.push(execution({
      id: `exec-done-${index}`, state: "completed",
      queuedAt: new Date(Date.parse("2026-01-01T00:00:30.000Z") + index * 60_000).toISOString(),
      startedAt: new Date(Date.parse("2026-01-01T00:00:30.000Z") + index * 60_000).toISOString(),
      finishedAt: new Date(Date.parse("2026-01-01T00:01:00.000Z") + index * 60_000).toISOString(),
    }));
  }
  const activeEvolve = evolve({ id: "active-evolve", startedAt: "2026-01-01T00:05:00.000Z" });
  const pausedIdea = idea({
    id: "paused-idea", status: "paused",
    createdAt: "2026-01-01T00:02:00.000Z", updatedAt: "2026-01-01T00:03:00.000Z",
  });

  const result = buildBackgroundTasks(
    { evolveRuns: [...evolveRuns, activeEvolve], executions, ideaResearches: [pausedIdea] },
    { now: NOW },
  );
  const terminalIds = result.tasks
    .filter((task) => ["completed", "failed", "stopped", "interrupted"].includes(task.status))
    .map((task) => task.id);
  assert.equal(terminalIds.length, 20, "only 20 terminal items are returned");
  // The newest four evolve completions (indices 11-14) and the ten newest executions remain.
  for (const id of ["evolve-done-0", "evolve-done-1", "evolve-done-2", "exec-done-0", "exec-done-1"]) {
    assert.equal(terminalIds.includes(id), false, id);
  }
  for (const id of ["evolve-done-3", "evolve-done-11", "exec-done-2", "exec-done-9"]) {
    assert.equal(terminalIds.includes(id), true, id);
  }
  assert.equal(result.tasks.length, 22, "two active tasks plus 20 terminal items");
  assert.deepEqual(result.tasks.slice(0, 2).map((task) => task.id), ["active-evolve", "paused-idea"],
    "active tasks sort newest first; their order ignores kind");
  assert.ok(Date.parse(result.tasks[2]!.startedAt ?? "") >= Date.parse(result.tasks[3]!.startedAt ?? ""));
  assert.deepEqual(result.counts, { active: 2, blocked: 0, paused: 1, completed: 20 });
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
