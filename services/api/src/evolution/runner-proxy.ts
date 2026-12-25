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
 * Forwards one Evolve score onto the conversation's selected runner.
 *
 * The sidecar holds a run-scoped bearer for this path and nothing else. The
 * runner token and the clock offset stay in the API's RunnerClient. Cards,
 * the permission epoch, and the workspace come from the session at submission
 * time, not from the sidecar. Later status/cancel calls stay on that runner.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import type { ExecutionOwner, PermissionEpoch, ShellExecutionRequest } from "@sciencediscovery/schema";
import { RunnerHttpError } from "@sciencediscovery/executor";

import { readJson } from "../http/body.js";
import { sendError, sendJson } from "../http/response.js";
import { decodePathParam } from "../http/path-params.js";
import { remoteWorkspaceKey } from "../remote-runner.js";
import { CdrWorkers, CdrWorkerError, type CdrPlacement, type CdrWorkerClient } from "./cdr-workers.js";

interface RunnerGrant {
  workers?: CdrWorkers;
  executions: Map<string, string>;
  runId: string;
  sessionId: string;
  timeoutSeconds: number;
  token: string;
}

/** Tokens that may call the evolve-runner path. Separate from the model token. */
export class RunnerGrantRegistry {
  private readonly grants = new Map<string, RunnerGrant>();

  issue(runId: string, sessionId: string, timeoutSeconds: number): string {
    const token = randomBytes(32).toString("base64url");
    this.grants.set(runId, { executions: new Map(), runId, sessionId, timeoutSeconds, token });
    return token;
  }

  revoke(runId: string): void {
    const grant = this.grants.get(runId);
    this.grants.delete(runId);
    void grant?.workers?.close().catch(error => console.warn("CDR worker cleanup:", error instanceof Error ? error.message : "failed"));
  }

  resolve(runId: string, presented: string | undefined): RunnerGrant | undefined {
    if (!presented) return undefined;
    const grant = this.grants.get(runId);
    if (!grant) return undefined;
    const actual = Buffer.from(presented);
    const expected = Buffer.from(grant.token);
    if (expected.length !== actual.length) return undefined;
    return timingSafeEqual(expected, actual) ? grant : undefined;
  }
}

export interface EvolveRunnerSession {
  effectiveRunnerIds(sessionId: string): string[];
  externalRootForSession(sessionId: string): string | undefined;
  getRemoteHost(hostId: string): { workspaceNamespace?: string } | undefined;
  getSession(sessionId: string): { projectId: string } | undefined;
  getSessionPermissionEpoch(sessionId: string): PermissionEpoch | undefined;
  npuDeviceSelection(runnerId: string): number[];
  workspacePath(sessionId: string): string;
}

export interface EvolveRunnerCaller extends CdrWorkerClient {
  cancelShellExecution(id: string, owner: ExecutionOwner): Promise<unknown>;
  getShellExecution(id: string, owner: ExecutionOwner): Promise<unknown>;
  shellExecutionLogs(id: string, owner: ExecutionOwner, cursor?: number): Promise<unknown>;
  startShellExecution(request: ShellExecutionRequest): Promise<unknown>;
}

export interface EvolveRunnerDeps {
  grants: RunnerGrantRegistry;
  runnerClient(runnerId: string): EvolveRunnerCaller;
  sessions: EvolveRunnerSession;
}

/** Keep remote priority. A remote outage must never move work to the API host. */
export function connectedRunner(
  ids: readonly string[],
  connected: (id: string) => boolean,
): { runnerId: string } | { error: string } {
  const remote = ids.filter((id) => id !== "local");
  if (!ids.length) return { error: "this conversation has no runner selected" };
  for (const id of remote.length ? remote : ids) {
    if (connected(id)) return { runnerId: id };
  }
  return { error: "the selected runner is not connected" };
}

/** Shell that runs the fixed Python program. The candidate is already bound in the source. */
export function shellForFixedProgram(pythonSource: string): string {
  const encoded = Buffer.from(pythonSource, "utf8").toString("base64");
  // The Runner streams this shell over stdin. Keep Python's -c argument fixed
  // too: even compressed candidate histories can exceed Linux's argv limit.
  // An underscore cannot occur in standard base64, so the quoted delimiter
  // cannot collide with the source or expand candidate text as shell syntax.
  return "python3 -c 'import base64, sys; exec(compile(base64.b64decode(sys.stdin.buffer.read()), \"<evolve-program>\", \"exec\"))' <<'SCIENCEDISCOVERY_EVOLVE_SOURCE'\n"
    + encoded + "\nSCIENCEDISCOVERY_EVOLVE_SOURCE\n";
}

function bearer(request: IncomingMessage): string | undefined {
  const header = request.headers.authorization;
  if (!header) return undefined;
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  return match?.[1];
}

function ownerOf(grant: RunnerGrant, search: URLSearchParams): ExecutionOwner | { error: string } {
  const sessionId = search.get("sessionId") ?? grant.sessionId;
  const agentId = search.get("agentId") ?? "evolve";
  if (sessionId !== grant.sessionId || agentId !== "evolve") {
    return { error: "this token does not belong to that session" };
  }
  return { agentId, sessionId };
}

function placement(deps: EvolveRunnerDeps, grant: RunnerGrant): {
  cards: number[];
  epoch: PermissionEpoch;
  runnerId: string;
  workspaceExternalRoot?: string;
  workspaceKey?: string;
  workspaceRoot: string;
} | { error: string } {
  const session = deps.sessions.getSession(grant.sessionId);
  if (!session) return { error: "this conversation no longer exists" };
  const picked = connectedRunner(deps.sessions.effectiveRunnerIds(grant.sessionId), (id) => {
    try {
      deps.runnerClient(id);
      return true;
    } catch {
      return false;
    }
  });
  if ("error" in picked) return picked;
  const local = picked.runnerId === "local";
  const host = local ? undefined : deps.sessions.getRemoteHost(picked.runnerId);
  if (!local && !host) return { error: "the selected runner is not connected" };
  const cards = deps.sessions.npuDeviceSelection(picked.runnerId);
  if (!cards.length) return { error: "tick at least one NPU card on the selected runner" };
  const epoch = deps.sessions.getSessionPermissionEpoch(grant.sessionId);
  if (!epoch) return { error: "this conversation has no permission epoch" };
  const externalRoot = local ? deps.sessions.externalRootForSession(grant.sessionId) : undefined;
  return {
    cards,
    epoch,
    runnerId: picked.runnerId,
    ...(externalRoot ? { workspaceExternalRoot: externalRoot } : {}),
    ...(host ? { workspaceKey: remoteWorkspaceKey(session.projectId, grant.sessionId, host.workspaceNamespace) } : {}),
    workspaceRoot: deps.sessions.workspacePath(grant.sessionId),
  };
}

function cdrPlacement(where: {
  cards: number[];
  epoch: PermissionEpoch;
  runnerId: string;
  workspaceKey?: string;
  workspaceRoot: string;
}): CdrPlacement {
  return {
    cards: where.cards,
    epoch: where.epoch,
    runnerId: where.runnerId,
    workspaceKey: where.workspaceKey ?? where.workspaceRoot,
    workspaceRoot: where.workspaceRoot,
  };
}

/**
 * Handle `/internal/evolve-runner/{runId}/shell-executions...`.
 * Returns false when the path is not this proxy.
 */
export async function handleEvolveRunner(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  deps: EvolveRunnerDeps,
): Promise<boolean> {
  const match = url.pathname.match(
    /^\/internal\/evolve-runner\/([^/]+)\/shell-executions(?:\/([^/]+)(?:\/(logs|cancel|publish))?)?$/,
  );
  const capacity = url.pathname.match(/^\/internal\/evolve-runner\/([^/]+)\/capacity$/);
  if (!match && !capacity) return false;
  const runId = decodePathParam((match ?? capacity)![1]!, "runId");
  const executionId = match?.[2] ? decodePathParam(match[2], "executionId") : undefined;
  const logs = match?.[3] === "logs";
  const cancel = match?.[3] === "cancel";
  const publish = match?.[3] === "publish";
  const grant = deps.grants.resolve(runId, bearer(request));
  if (!grant) {
    sendError(response, 401, "Unauthorized");
    return true;
  }
  const owner = ownerOf(grant, url.searchParams);
  if ("error" in owner) {
    sendError(response, 403, owner.error);
    return true;
  }
  try {
    if (capacity && request.method === "GET") {
      const where = placement(deps, grant);
      if ("error" in where) throw new CdrWorkerError(where.error);
      const cdrWhere = cdrPlacement(where);
      grant.workers ??= new CdrWorkers(runId, cdrWhere, deps.runnerClient(where.runnerId));
      grant.workers.assertCurrent(cdrWhere);
      sendJson(response, 200, { workers: grant.workers.capacity });
      return true;
    }
    if (capacity) { sendError(response, 405, "CDR capacity requires GET"); return true; }
    if (!executionId && request.method === "POST") {
      const body = await readJson<{ code?: unknown; executionId?: unknown; cdrDeviceSlot?: unknown }>(request);
      if (deps.grants.resolve(runId, bearer(request)) !== grant) {
        sendError(response, 401, "The run token was revoked before submission"); return true;
      }
      if (typeof body.code !== "string" || !body.code.trim() || typeof body.executionId !== "string" || !body.executionId) {
        sendError(response, 400, "an NPU execution needs code and a new execution id");
        return true;
      }
      if (grant.executions.has(body.executionId)) {
        sendError(response, 409, "this execution id was already submitted");
        return true;
      }
      const where = placement(deps, grant);
      if ("error" in where) {
        sendError(response, 409, grant.workers ? `CDR placement changed: ${where.error}` : where.error);
        return true;
      }
      const caller = deps.runnerClient(where.runnerId);
      let target = { cards: where.cards, workspaceKey: where.workspaceKey };
      const cdrWhere = cdrPlacement(where);
      grant.workers?.assertCurrent(cdrWhere);
      if (body.cdrDeviceSlot !== undefined) {
        grant.workers ??= new CdrWorkers(runId, cdrWhere, caller);
        target = grant.workers.bind(body.executionId, body.cdrDeviceSlot);
      }
      // Bind before sending: a lost response does not prove the runner never
      // accepted the job. Keep its status/cancel route even after an error.
      grant.executions.set(body.executionId, where.runnerId);
      const submitted = await caller.startShellExecution({
        agentId: "evolve",
        code: shellForFixedProgram(body.code),
        executionId: body.executionId,
        executionTimeoutMs: Math.max(1, grant.timeoutSeconds) * 1000,
        kernelMode: "ephemeral",
        npuDevices: target.cards,
        permissionEpoch: where.epoch,
        ...(where.workspaceExternalRoot ? { workspaceExternalRoot: where.workspaceExternalRoot } : {}),
        ...(target.workspaceKey ? { runnerWorkspaceKey: target.workspaceKey } : {}),
        workspaceRoot: where.workspaceRoot,
      });
      sendJson(response, 202, submitted);
      return true;
    }
    if (executionId && ((!(cancel || publish) && request.method === "GET") || ((cancel || publish) && request.method === "POST"))) {
      const runnerId = grant.executions.get(executionId);
      if (!runnerId) {
        sendError(response, 404, "this execution does not belong to this run");
        return true;
      }
      const caller = deps.runnerClient(runnerId);
      if (publish) {
        const body = await readJson<{ structureId?: unknown }>(request);
        if (!grant.workers) throw new CdrWorkerError("This execution has no CDR worker artifacts");
        await grant.workers.publish(executionId, body.structureId, owner);
        sendJson(response, 200, { published: true });
      } else if (cancel) {
        const state = await caller.cancelShellExecution(executionId, owner);
        grant.workers?.observe(executionId, state);
        sendJson(response, 202, state);
      }
      else if (logs) {
        const cursor = Number(url.searchParams.get("cursor") ?? "0");
        sendJson(response, 200, await caller.shellExecutionLogs(
          executionId, owner, Number.isFinite(cursor) && cursor > 0 ? cursor : 0,
        ));
      } else {
        const state = await caller.getShellExecution(executionId, owner);
        grant.workers?.observe(executionId, state);
        sendJson(response, 200, state);
      }
      return true;
    }
    sendError(response, 404, "Not found");
  } catch (error) {
    if (error instanceof CdrWorkerError) {
      sendError(response, 409, error.message);
    } else if (error instanceof RunnerHttpError) {
      // A refusal is the Runner's own answer about this machine, not a proxy
      // fault. Reporting every failure as a 502 with a generic message hid the
      // reason: a 409 quarantine arrived at the sidecar as "the Runner failed",
      // it read that as a lost Runner, and abandoned a search whose card was
      // merely quarantined. Forward the status and its allowlisted code.
      sendError(response, error.statusCode, error.message, error.code);
    } else {
      sendError(response, 502, error instanceof Error ? error.message : "the runner call failed");
    }
  }
  return true;
}
