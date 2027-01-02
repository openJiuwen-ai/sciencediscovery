// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ManagedExecution, PermissionEpoch, ShellExecutionRequest } from "../../packages/schema/src/index.js";
import type { RunnerConfig } from "../../services/runner/src/server.js";
import { cleanupTempDir, type CleanupTempDirOptions } from "../../services/api/src/testing/temp-dir.js";
import { createExecutionSignature, EXECUTION_SIGNATURE_HEADER, EXECUTION_TIMESTAMP_HEADER } from "../../services/runner/src/request-auth.js";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const runnerToken = "owned-system-runner-token";
export const executionOwner = { sessionId: "system-session", agentId: "main" };
export function runnerSignatureHeaders(token: string, body: string) {
  const timestamp = String(Date.now());
  return {
    [EXECUTION_TIMESTAMP_HEADER]: timestamp,
    [EXECUTION_SIGNATURE_HEADER]: createExecutionSignature(token, timestamp, body),
  };
}
export function systemEpoch(overrides: Partial<PermissionEpoch> = {}): PermissionEpoch {
  return { createdAt: new Date().toISOString(), environmentRevisionId: "system-shell", id: "system-epoch",
    mounts: [{ source: "workspace", mode: "read-write" }], networkPolicy: "none", reason: "owned integration",
    secretRefs: [], sessionId: executionOwner.sessionId, ...overrides };
}
export async function observe<T>(read: () => Promise<T>, accept: (value: T) => boolean, description: string, timeoutMs = 30_000, intervalMs = 25): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value: T;
  do {
    value = await read();
    if (accept(value)) return value;
    await new Promise(resolveWait => setTimeout(resolveWait, intervalMs));
  } while (Date.now() < deadline);
  throw new Error(`${description}: ${JSON.stringify(value!)}`);
}

/** Non-fatal removal of a Runner fixture root; a leftover warns instead of failing an after hook. */
export function cleanupRunnerRoot(root: string, options: CleanupTempDirOptions = {}): Promise<boolean> {
  return cleanupTempDir(root, { label: "Runner fixture root", maxRetries: 3, retryDelay: 50, ...options });
}

/** Register the single after hook that stops one Runner and removes only the root it created. */
export function registerRunnerRootCleanup(
  context: { after(fn: () => Promise<unknown>): void },
  options: { root: string; ownsRoot: boolean; stop: () => Promise<unknown>; cleanupRoot?: (root: string) => Promise<unknown> },
) {
  const cleanupRoot = options.cleanupRoot ?? cleanupRunnerRoot;
  context.after(async () => {
    try {
      await options.stop();
    } finally {
      if (options.ownsRoot) await cleanupRoot(options.root);
    }
  });
}

/**
 * Clean up a Runner root shared by an API/model fixture and the Runner.
 *
 * API/model cleanups close their servers in reverse registration order first,
 * then the Runner stops, and only after every cleanup succeeds is the root
 * removed. A failed cleanup preserves the root for diagnosis, still runs the
 * remaining cleanups, and aggregates every error.
 */
export async function cleanupSharedRunnerRoot(options: {
  root: string;
  apiCleanup: Array<() => Promise<unknown>>;
  runnerCleanup: Array<() => Promise<unknown>>;
  cleanupRoot?: (root: string) => Promise<unknown>;
}): Promise<void> {
  const errors: unknown[] = [];
  const cleanups = [...options.apiCleanup.slice().reverse(), ...options.runnerCleanup];
  for (const cleanup of cleanups) {
    try { await cleanup(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors,
    `Shared Runner fixture did not shut down cleanly; preserved ${options.root}: ${errors.map(String).join("; ")}`);
  await (options.cleanupRoot ?? cleanupRunnerRoot)(options.root);
}

/** Register one owner for the shared Runner root so root removal cannot precede API close. */
export function registerSharedRunnerCleanup(
  context: { after(fn: () => Promise<unknown>): void },
  options: Parameters<typeof cleanupSharedRunnerRoot>[0],
) {
  context.after(() => cleanupSharedRunnerRoot(options));
}

/** A separate production Runner, with actual SQLite/CAS and OS sandbox children. */
export async function runnerProcess(context: { after(fn: () => Promise<unknown>): void }, overrides: Partial<RunnerConfig> = {}, existingRoot?: string,
  prepare?: (root: string) => Promise<Partial<RunnerConfig>>, processEnv: NodeJS.ProcessEnv = {}, { requireGracefulShutdown = false } = {}) {
  const root = existingRoot ?? await mkdtemp(resolve(tmpdir(), "sd-runner-system-"));
  const workspace = resolve(root, "projects", "project", "sessions", executionOwner.sessionId, "workspace");
  await mkdir(workspace, { recursive: true });
  const prepared = await prepare?.(root);
  const configuration = { authToken: runnerToken, dataDir: root, bwrapPath: "/usr/bin/bwrap", sandboxProvider: "bubblewrap",
    host: "127.0.0.1", port: 0, execTimeoutMs: 0, maxOutputBytes: 1_000_000, maxWorkspaceBytes: 100_000_000,
    scientificEnvsEnabled: false, npuBrokerEnabled: false, ...overrides, ...prepared };
  const source = `import { startRunnerServer } from './services/runner/src/server.ts';
const server = await startRunnerServer(JSON.parse(process.argv[1]));
if(process.env.SD_ST_RECORD_HTTP==='1')server.on('request',request=>console.log('OBSERVED_ROUTE='+request.url));
console.log('RUNNER_ORIGIN=' + 'http://127.0.0.1:' + server.address().port);
${requireGracefulShutdown ? "" : "for (const signal of ['SIGTERM','SIGINT']) process.once(signal, () => { server.close(); server.closeAllConnections(); });"}`;
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", source, JSON.stringify(configuration)],
    { cwd: repository, env: { ...process.env, ...processEnv }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout!.on("data", chunk => { output += chunk; });
  child.stderr!.on("data", chunk => { output += chunk; });
  const beforeStop: Array<() => Promise<void>> = [];
  let stopped = false;
  const stop = async (signal: NodeJS.Signals = "SIGTERM") => {
    if (stopped) return;
    if (signal !== "SIGKILL") for (const cleanup of beforeStop) await cleanup();
    stopped = true;
    if (child.exitCode === null && child.signalCode === null) {
      const exit = once(child, "exit");
      child.kill(signal);
      // The service has its own 8s shutdown deadline. Allow it to report
      // whether shutdown completed before resorting to a forced kill.
      const timer = setTimeout(() => child.kill("SIGKILL"), requireGracefulShutdown ? 12_000 : 5_000);
      try { await exit; } finally { clearTimeout(timer); }
    }
    if (requireGracefulShutdown) {
      assert.equal(child.signalCode, null, `Runner shutdown was interrupted: ${output}`);
      assert.equal(child.exitCode, 0, `Runner did not complete shutdown: ${output}`);
    }
  };
  registerRunnerRootCleanup(context, { root, ownsRoot: !existingRoot, stop });
  await observe(async () => output, text => text.includes("RUNNER_ORIGIN=") || child.exitCode !== null,
    "production Runner starts", 60_000);
  const origin = /RUNNER_ORIGIN=(http:\/\/127\.0\.0\.1:\d+)/u.exec(output)?.[1];
  assert.ok(origin, `Runner exited before ready: ${output}`);
  const request = async (path: string, method = "GET", value?: unknown): Promise<Response> => {
    const body = value === undefined ? undefined : JSON.stringify(value);
    return fetch(origin + path, { method, headers: { authorization: `Bearer ${runnerToken}`, "content-type": "application/json", connection: "close",
      ...(body === undefined ? {} : runnerSignatureHeaders(runnerToken, body)) }, ...(body === undefined ? {} : { body }) });
  };
  const owner = new URLSearchParams(executionOwner);
  const permissionEpoch = systemEpoch();
  const get = async (id: string) => await (await request(`/shell-executions/${id}?${owner}`)).json() as ManagedExecution;
  const terminal = async (id: string) => observe(() => get(id), value => !["queued", "running"].includes(value.state), `execution ${id} settles`);
  const submit = async (id: string, code: string, rest: Partial<ShellExecutionRequest> = {}) => request("/shell-executions", "POST", {
    ...executionOwner, executionId: id, workspaceRoot: workspace, code, permissionEpoch, ...rest });
  return { root, workspace, permissionEpoch, beforeStop, child: child as ChildProcess, origin, request, submit, get, terminal, stop, output: () => output };
}
