// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import type { ServerResponse } from "node:http";

import type { AgentShellExecution, EvolveRun, IdeaResearchState } from "@sciencediscovery/schema";
import type { RunnerClient } from "@sciencediscovery/executor";

import { CommandRefused } from "../idea-tree/research.js";
import { EvolutionStoreError, type EvolutionStore } from "../evolution/store.js";
import type { EvolveOrchestrator } from "../evolution/orchestrator.js";
import { stopSessionSubagent } from "../runs/index.js";
import type { SessionStore } from "../store.js";
import {
  BACKGROUND_TASK_KINDS,
  buildBackgroundTasks,
  executionTaskView,
  evolveTaskView,
  ideaResearchStates,
  ideaTaskView,
  subagentTaskView,
  watchTaskView,
  type BackgroundTaskAction,
  type BackgroundTaskKind,
  type BackgroundTaskSources,
  type BackgroundTaskView,
} from "../background-tasks.js";
import { sendError, sendJson } from "./response.js";

interface IdeaResearchCommandClient {
  command(sessionId: string, operation: string, input?: Record<string, unknown>): Promise<unknown>;
}

export interface BackgroundRouteDeps {
  store: SessionStore;
  evolutionStore: EvolutionStore;
  evolveOrchestrator: Pick<EvolveOrchestrator, "stop">;
  ideaResearch: IdeaResearchCommandClient;
  shellExecutionRunnerFor: (sessionId: string) => (runnerId: string) => RunnerClient;
}

function isSnapshotEvolveRun(run: EvolveRun): boolean {
  return Boolean(run.sourceRunId) || run.origin === "snapshot";
}

export async function loadSessionBackgroundSources(
  deps: Pick<BackgroundRouteDeps, "store" | "evolutionStore" | "ideaResearch">,
  sessionId: string,
  preloadedEvolveRuns?: readonly EvolveRun[],
): Promise<Required<BackgroundTaskSources>> {
  const subagents = deps.store.listSubagents(sessionId);
  const owners = [
    { sessionId, agentId: "main" },
    ...subagents.map((child) => ({ sessionId, agentId: `subagent:${child.id}` })),
  ];
  const evolveRuns = (preloadedEvolveRuns ?? await deps.evolutionStore.listRuns(sessionId))
    .filter((run) => !isSnapshotEvolveRun(run));
  let ideaResearches: IdeaResearchState[] = [];
  try {
    ideaResearches = ideaResearchStates(await deps.ideaResearch.command(sessionId, "list"));
  } catch {
    // An unavailable Idea Tree engine hides only its own tasks; local sources stay visible.
  }
  return {
    evolveRuns,
    ideaResearches,
    executions: owners.flatMap((owner) => deps.store.shellExecutions.list(owner)),
    subagents,
    watches: deps.store.watches.listSession(sessionId),
  };
}

function actionUnavailable(kind: BackgroundTaskKind, id: string, view: BackgroundTaskView): string {
  return `Action is not available for ${kind} ${id} (status: ${view.status})`;
}

export async function handleBackgroundTasksList(
  response: ServerResponse,
  deps: BackgroundRouteDeps,
  sessionId: string,
): Promise<void> {
  if (!deps.store.getSession(sessionId)) return sendError(response, 404, `Session not found: ${sessionId}`);
  const sources = await loadSessionBackgroundSources(deps, sessionId);
  sendJson(response, 200, buildBackgroundTasks(sources));
}

export async function handleWatchDetail(
  response: ServerResponse,
  deps: Pick<BackgroundRouteDeps, "store">,
  sessionId: string,
  watchId: string,
): Promise<void> {
  if (!deps.store.getSession(sessionId)) return sendError(response, 404, `Session not found: ${sessionId}`);
  const watch = deps.store.watches.listSession(sessionId).find((entry) => entry.id === watchId);
  if (!watch) return sendError(response, 404, `Watch not found: ${watchId}`);
  sendJson(response, 200, watchTaskView(watch));
}

async function handleIdeaAction(
  response: ServerResponse,
  deps: BackgroundRouteDeps,
  sessionId: string,
  id: string,
  action: BackgroundTaskAction,
): Promise<void> {
  let listing: unknown;
  try {
    listing = await deps.ideaResearch.command(sessionId, "list");
  } catch (error) {
    if (error instanceof CommandRefused) {
      const status = error.status === 401 || error.status === 403 ? 502 : error.status;
      return sendError(response, status, error.message);
    }
    return sendError(response, 502, error instanceof Error ? error.message : String(error));
  }
  const research = ideaResearchStates(listing).find((entry) => entry.id === id);
  if (!research) return sendError(response, 404, `Background task not found: idea ${id}`);
  const view = ideaTaskView(research);
  if (!view.actions.includes(action)) return sendError(response, 409, actionUnavailable("idea", id, view));
  // The engine calls a stop `end`; pause and continue keep their route names.
  const operation = action === "pause" ? "pause" : action === "resume" ? "continue" : "end";
  try {
    const result = await deps.ideaResearch.command(sessionId, operation, { researchId: id });
    const updated = ideaResearchStates(result).find((entry) => entry.id === id) ?? research;
    sendJson(response, 200, { task: ideaTaskView(updated) });
  } catch (error) {
    if (error instanceof CommandRefused) {
      if (error.status === 401 || error.status === 403) {
        return sendError(response, 502, "The Evolve service rejected the API's internal credentials; check the Evolve internal token configuration.");
      }
      return sendError(response, error.status, error.message);
    }
    sendError(response, 502, error instanceof Error ? error.message : String(error));
  }
}

async function handleEvolveAction(
  response: ServerResponse,
  deps: BackgroundRouteDeps,
  sessionId: string,
  id: string,
  action: BackgroundTaskAction,
): Promise<void> {
  let run: EvolveRun | undefined;
  try {
    run = await deps.evolutionStore.readRun(id);
  } catch (error) {
    if (!(error instanceof EvolutionStoreError)) throw error;
  }
  if (!run || run.sessionId !== sessionId) return sendError(response, 404, `Background task not found: evolve ${id}`);
  const view = evolveTaskView(run);
  if (!view.actions.includes(action)) return sendError(response, 409, actionUnavailable("evolve", id, view));
  await deps.evolveOrchestrator.stop(run.id);
  const updated = await deps.evolutionStore.readRun(run.id) ?? run;
  sendJson(response, 200, { task: evolveTaskView(updated) });
}

async function handleExecutionAction(
  response: ServerResponse,
  deps: BackgroundRouteDeps,
  sessionId: string,
  id: string,
  action: BackgroundTaskAction,
): Promise<void> {
  const record = (deps.store.shellExecutions.snapshot(sessionId) as unknown as AgentShellExecution[])
    .find((entry) => entry.id === id);
  if (!record) return sendError(response, 404, `Background task not found: execution ${id}`);
  const view = executionTaskView(record);
  if (!view.actions.includes(action)) return sendError(response, 409, actionUnavailable("execution", id, view));
  const updated = await deps.store.shellExecutions.cancel(id, { sessionId, agentId: record.agentId },
    deps.shellExecutionRunnerFor(sessionId));
  sendJson(response, 200, { task: executionTaskView(updated) });
}

async function handleSubagentAction(
  response: ServerResponse,
  deps: BackgroundRouteDeps,
  sessionId: string,
  id: string,
  action: BackgroundTaskAction,
): Promise<void> {
  const child = deps.store.listSubagents(sessionId).find((entry) => entry.id === id);
  if (!child) return sendError(response, 404, `Background task not found: subagent ${id}`);
  const view = subagentTaskView(child);
  if (!view.actions.includes(action)) return sendError(response, 409, actionUnavailable("subagent", id, view));
  if (!await stopSessionSubagent(deps.store, sessionId, id, deps.shellExecutionRunnerFor(sessionId))) {
    return sendError(response, 404, `Background task not found: subagent ${id}`);
  }
  const updated = deps.store.getSubagent(sessionId, id) ?? child;
  sendJson(response, 200, { task: subagentTaskView(updated) });
}

export async function handleBackgroundTaskAction(
  response: ServerResponse,
  deps: BackgroundRouteDeps,
  sessionId: string,
  rawKind: string,
  id: string,
  rawAction: string,
): Promise<void> {
  if (!deps.store.getSession(sessionId)) return sendError(response, 404, `Session not found: ${sessionId}`);
  if (rawAction !== "pause" && rawAction !== "resume" && rawAction !== "stop") {
    return sendError(response, 409, `Unsupported action: ${rawAction}`);
  }
  if (!BACKGROUND_TASK_KINDS.includes(rawKind as BackgroundTaskKind)) {
    return sendError(response, 404, `Background task not found: ${rawKind} ${id}`);
  }
  const kind = rawKind as BackgroundTaskKind;
  const action = rawAction as BackgroundTaskAction;
  if (kind === "watch") {
    const watch = deps.store.watches.listSession(sessionId).find((entry) => entry.id === id);
    if (!watch) return sendError(response, 404, `Background task not found: watch ${id}`);
    const view = watchTaskView(watch);
    if (!view.actions.includes(action)) return sendError(response, 409, actionUnavailable("watch", id, view));
    const owner = { sessionId, agentId: watch.agentId };
    try {
      const updated = action === "pause" ? deps.store.watches.pause(owner, id)
        : action === "resume" ? await deps.store.watches.resume(owner, id)
        : deps.store.watches.cancel(owner, id);
      sendJson(response, 200, { task: watchTaskView(updated) });
    } catch (error) {
      sendError(response, 409, error instanceof Error ? error.message : String(error));
    }
    return;
  }
  if (kind === "idea") return await handleIdeaAction(response, deps, sessionId, id, action);
  if (kind === "evolve") return await handleEvolveAction(response, deps, sessionId, id, action);
  if (kind === "execution") return await handleExecutionAction(response, deps, sessionId, id, action);
  return await handleSubagentAction(response, deps, sessionId, id, action);
}
