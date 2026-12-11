// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.

import { resolve } from "node:path";
import type { RemoteComputeClient, RunnerClient } from "@sciencediscovery/executor";
import { effectiveRunnerIds, type RunnerTarget, type RemoteRunnerStatus, type CreateEnvironmentRequest, type InstallEnvironmentRequest } from "@sciencediscovery/schema";
import type { SessionStore } from "./store.js";
import { resolveEnvironmentInstallRequest } from "./environment-sources.js";
import { remoteWorkspaceKey } from "./remote-runner.js";
import { decodePathParam } from "./http/path-params.js";

/**
 * The built-in endpoint and registered endpoints share one observable catalog.
 *
 * `reachability: "now"` is for the reads that paint a page: it answers with the
 * last known state (or `checking`) and refreshes behind the answer, so one
 * unreachable machine cannot hold the whole catalog for a connect timeout.
 */
export async function runnerTarget(
  store: SessionStore, local: RunnerClient, remote: RemoteComputeClient, id: string,
  options: { reachability?: "await" | "now" } = {},
): Promise<RunnerTarget> {
  if (id !== "local") {
    const host = store.getRemoteHost(id);
    if (!host) throw new Error("Runner not found");
    const status = await remote.runnerStatusWithResources(id);
    const reachability = status.state === "ready"
      ? undefined
      : options.reachability === "now" ? remote.reachabilityNow(host) : await remote.reachability(host);
    return { ...host, location: "remote", runnerStatus: status, workspaceRoot: status.resources?.workspaceDisk?.path,
      ...(reachability ? { reachability } : {}) };
  }
  const now = new Date().toISOString();
  let status: RemoteRunnerStatus;
  try {
    const health = await local.health();
    status = { hostId: id, state: "ready", remoteVersion: health.runnerVersion, localVersion: health.runnerVersion };
    try { status.resources = await local.resources(); }
    catch (error) { status.resourcesError = error instanceof Error ? error.message : "Runner resource query failed"; }
  } catch (error) {
    status = { hostId: id, state: "error", error: error instanceof Error ? error.message : "Runner connection failed" };
  }
  return { id, alias: "local", runnerName: "Local Runner", location: "local", connectionKind: "direct",
    runnerCommand: "sciencediscovery-runner", createdAt: now, updatedAt: now,
    status: status.state === "ready" ? "ready" : "error", runnerStatus: status,
    workspaceRoot: resolve(store.dataDir, "projects") };
}

function readEnvironmentPackages(body: unknown): string[] {
  if (typeof body !== "object" || body === null || Array.isArray(body)
    || !Array.isArray((body as { packages?: unknown }).packages)
    || (body as { packages: unknown[] }).packages.some((value) => typeof value !== "string")) {
    throw new Error("packages must be an array of strings");
  }
  return (body as { packages: string[] }).packages;
}

/** Remote catalogs stay on their Runner: IDs may overlap the local catalog. */
export async function manageRunnerEnvironment(runner: RunnerClient, store: SessionStore, path: string, method: string, body: unknown): Promise<unknown> {
  if (path === "environment-setup" && method === "GET") return runner.getEnvironmentSetup();
  if (path === "environment-setup" && method === "POST") return runner.setupScientificEnvironments();
  if (path === "environment-revisions" && method === "GET") return runner.listEnvironmentRevisions();
  if (path === "environments" && method === "GET") return runner.listEnvironments();
  if (path === "environments/validate-external" && method === "POST") {
    const interpreterPath = (body as { interpreterPath?: unknown } | null)?.interpreterPath;
    if (typeof interpreterPath !== "string" || !interpreterPath.trim()) throw new Error("interpreterPath is required");
    return runner.validateExternalEnvironment(interpreterPath);
  }
  if (path === "environments" && method === "POST") return runner.createEnvironment(body as CreateEnvironmentRequest);
  const match = path.match(/^environments\/([^/]+)(?:\/(install|uninstall|authorization))?$/);
  if (match) {
    const id = decodePathParam(match[1]!, "environmentId");
    if (!match[2] && method === "DELETE") { await runner.deleteEnvironment(id); return { deleted: id }; }
    if (match[2] === "authorization" && method === "PUT") {
      const authorized = (body as { authorized?: unknown } | null)?.authorized;
      if (typeof authorized !== "boolean") throw new Error("authorized must be a boolean");
      return runner.setExternalEnvironmentAuthorization(id, authorized);
    }
    if (match[2] && method === "POST") {
      let revision;
      if (match[2] === "install") {
        const input = body as InstallEnvironmentRequest;
        const packages = readEnvironmentPackages(input);
        if (packages.some((value) => value.trim().toLowerCase().endsWith(".whl"))) throw new Error("Local wheel paths require an Agent Session workspace");
        revision = await runner.installEnvironment(id, resolveEnvironmentInstallRequest({ ...input, packages }, store.getEnvironmentSourceSettings()));
      } else {
        const packages = readEnvironmentPackages(body);
        revision = await runner.uninstallEnvironment(id, { packages });
      }
      const environment = (await runner.listEnvironments()).find((item) => item.id === id);
      if (!environment) throw new Error("Updated environment disappeared from the Runner catalog");
      return { environment, revision, status: "succeeded" };
    }
  }
  throw new Error("Unsupported Runner environment operation");
}

/** Catalog known Session workspaces, including historical references after deselection. */
export async function runnerWorkspaceBindings(store: SessionStore, hostId: string) {
  const local = hostId === "local";
  const host = local ? undefined : store.getRemoteHost(hostId);
  if (!local && !host) throw new Error("Runner not found");
  const result = [];
  for (const project of store.listProjects()) {
    for (const session of store.listSessions(project.id, "all")) {
      const records = store.listRemoteWorkspaceSyncs(session.id).filter((record) => record.hostId === hostId);
      // Availability through the default catalog is not evidence of a workspace.
      // Only explicit selections or the sync/execution records below bind one.
      const selected = local || effectiveRunnerIds(project, session, []).includes(hostId);
      const executions = selected || records.length ? [] : await store.listExecutionRuns(session.id);
      if (!selected && !records.length && !executions.some((run) => run.runnerId === hostId)) continue;
      result.push({ sessionId: session.id, sessionTitle: session.title, projectName: project.name,
        workspaceKey: local ? store.workspacePath(session.id) : remoteWorkspaceKey(project.id, session.id, host?.workspaceNamespace),
        runnerId: hostId, location: local ? "local" : "remote", projectId: project.id, records });
    }
  }
  return result;
}
