// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import type { ServerResponse } from "node:http";

import type { AgentShellExecution, EvolveRun, IdeaResearchState } from "@sciencediscovery/schema";
import type { RunnerClient } from "@sciencediscovery/executor";

import { CommandRefused } from "../idea-tree/research.js";
import { EvolutionStoreError, type EvolutionStore } from "../evolution/store.js";
import type { EvolveOrchestrator } from "../evolution/orchestrator.js";
import { SessionStoreHttpError, type SessionStore } from "../store.js";
import {
  BACKGROUND_TASK_KINDS,
  buildBackgroundTasks,
  executionTaskView,
  evolveTaskView,
  ideaResearchStates,
  ideaTaskView,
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
  // Subagents are awaited by the parent turn and are not background tasks,
  // but background executions they started still belong to this Session.
  const subagents = deps.store.listSubagents(sessionId);
  const owners = [
    { sessionId, agentId: "main" },
    ...subagents.map((child) => ({ sessionId, agentId: `subagent:${child.id}` })),
  ];
  const evolveRuns: EvolveRun[] = (preloadedEvolveRuns ?? await deps.evolutionStore.listRuns(sessionId))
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
  const result = buildBackgroundTasks(sources);
  // Terminal executions keep their result in CAS; read the small set of
  // background rows so the popover can show what the command produced.
  for (const task of result.tasks) {
    if (task.kind !== "execution") continue;
    const execution = sources.executions.find((entry) => entry.id === task.id);
    if (!execution || task.status === "queued" || task.status === "running" || task.status === "paused" || task.status === "blocked") continue;
    try {
      const full = await deps.store.shellExecutions.get(task.id, { sessionId, agentId: execution.agentId });
      if (typeof full.result?.exitCode === "number") task.exitCode = full.result.exitCode;
      const output = [full.result?.stdout, full.result?.stderr].filter((value): value is string => Boolean(value?.trim())).join("\n").trim();
      if (output !== "") task.output = output.slice(-4_000);
      else if (full.error) task.output = full.error;
    } catch {
      // The row still carries its state/summary if the stored result is unreadable.
    }
  }
  sendJson(response, 200, result);
}

async function handleIdeaStop(
  response: ServerResponse,
  deps: BackgroundRouteDeps,
  sessionId: string,
  id: string,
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
  if (!view.actions.includes("stop")) return sendError(response, 409, actionUnavailable("idea", id, view));
  // The engine calls a stop `end`.
  try {
    const result = await deps.ideaResearch.command(sessionId, "end", { researchId: id });
    const updated = ideaResearchStates(result).find((entry) => entry.id === id) ?? research;
    sendJson(response, 200, { task: ideaTaskView(updated) });
  } catch (error) {
    if (error instanceof SessionStoreHttpError) {
      return sendError(response, error.statusCode, error.message);
    }
    if (error instanceof CommandRefused) {
      if (error.status === 401 || error.status === 403) {
        return sendError(response, 502, "The Evolve service rejected the API's internal credentials; check the Evolve internal token configuration.");
      }
      return sendError(response, error.status, error.message);
    }
    sendError(response, 502, error instanceof Error ? error.message : String(error));
  }
}

async function handleEvolveStop(
  response: ServerResponse,
  deps: BackgroundRouteDeps,
  sessionId: string,
  id: string,
): Promise<void> {
  let run: EvolveRun | undefined;
  try {
    run = await deps.evolutionStore.readRun(id);
  } catch (error) {
    if (!(error instanceof EvolutionStoreError)) throw error;
  }
  if (!run || run.sessionId !== sessionId || isSnapshotEvolveRun(run)) {
    return sendError(response, 404, `Background task not found: evolve ${id}`);
  }
  const view = evolveTaskView(run);
  if (!view.actions.includes("stop")) return sendError(response, 409, actionUnavailable("evolve", id, view));
  await deps.evolveOrchestrator.stop(run.id);
  const updated = await deps.evolutionStore.readRun(run.id) ?? run;
  sendJson(response, 200, { task: evolveTaskView(updated) });
}

async function handleExecutionStop(
  response: ServerResponse,
  deps: BackgroundRouteDeps,
  sessionId: string,
  id: string,
): Promise<void> {
  const record = (deps.store.shellExecutions.snapshot(sessionId) as unknown as AgentShellExecution[])
    .find((entry) => entry.id === id && entry.background === true);
  if (!record) return sendError(response, 404, `Background task not found: execution ${id}`);
  const view = executionTaskView(record);
  if (!view.actions.includes("stop")) return sendError(response, 409, actionUnavailable("execution", id, view));
  try {
    const updated = await deps.store.shellExecutions.cancel(id, { sessionId, agentId: record.agentId },
      deps.shellExecutionRunnerFor(sessionId), { suppressNotice: true });
    sendJson(response, 200, { task: executionTaskView(updated) });
  } catch (error) {
    sendError(response, 502, error instanceof Error ? error.message : String(error));
  }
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
  if (rawAction !== "stop") {
    return sendError(response, 409, `Action is not supported for background tasks: ${rawAction}`);
  }
  if (!BACKGROUND_TASK_KINDS.includes(rawKind as BackgroundTaskKind)) {
    return sendError(response, 404, `Background task not found: ${rawKind} ${id}`);
  }
  const kind = rawKind as BackgroundTaskKind;
  if (kind === "idea") return await handleIdeaStop(response, deps, sessionId, id);
  if (kind === "evolve") return await handleEvolveStop(response, deps, sessionId, id);
  return await handleExecutionStop(response, deps, sessionId, id);
}
