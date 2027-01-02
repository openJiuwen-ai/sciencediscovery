// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0

import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

function readText(path: string): string | undefined {
  try { return readFileSync(path, "utf8"); } catch { return undefined; }
}

/** Wait until the product API answers authenticated requests. */
export async function waitForRealApi(timeoutMs = 180_000): Promise<void> {
  const base = (process.env.E2E_BASE_URL ?? process.env.E2E_API_URL ?? "").replace(/\/+$/u, "");
  const token = process.env.E2E_API_TOKEN?.trim() ?? "";
  if (!base || !token) throw new Error("E2E_BASE_URL and E2E_API_TOKEN are required to wait for the real API");
  const deadline = Date.now() + timeoutMs;
  let lastError = "";
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${base}/api/projects`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(5_000),
      });
      if (response.ok) return;
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await sleep(250);
  }
  throw new Error(`Real API did not become ready within ${timeoutMs}ms: ${lastError}`);
}

function processGroupExists(pid: number): boolean {
  try { process.kill(-pid, 0); return true; } catch { return false; }
}

async function stopStackGroup(pid: number, timeoutMs = 30_000): Promise<void> {
  try { process.kill(-pid, "SIGTERM"); } catch { /* already gone */ }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && processGroupExists(pid)) await sleep(100);
  if (processGroupExists(pid)) {
    try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
    await sleep(250);
  }
}

/**
 * Restart the isolated product stack used by the real Desktop workers,
 * preserving its data directory, ports and environment. The wrapper
 * `.ci/run-desktop-research.sh` starts the stack with `setsid` and exports the
 * process-group id file and the exact startup command; restarting the whole
 * group (API, Runner and sidecars) exercises boot recovery against the same
 * durable catalog without leaving orphaned processes behind.
 */
export async function restartRealApi(options: { timeoutMs?: number; stopTimeoutMs?: number } = {}): Promise<{ oldPid: number; newPid: number }> {
  const pidFile = process.env.E2E_STACK_PID_FILE;
  const startupCommand = process.env.E2E_STARTUP_COMMAND;
  if (!pidFile || !startupCommand) {
    throw new Error("Restart recovery requires the isolated stack wrapper (.ci/run-desktop-research.sh) with E2E_STACK_PID_FILE and E2E_STARTUP_COMMAND");
  }
  const pidText = readText(pidFile)?.trim() ?? "";
  const oldPid = Number(pidText);
  if (!Number.isSafeInteger(oldPid) || oldPid <= 0) throw new Error(`Invalid stack pid file ${pidFile}: ${pidText || "<empty>"}`);
  await stopStackGroup(oldPid, options.stopTimeoutMs ?? 30_000);
  const logDir = process.env.CI_RESULTS_DIR ?? resolve(REPO_ROOT, ".tmp");
  mkdirSync(logDir, { recursive: true });
  const logPath = process.env.E2E_STACK_LOG ?? join(logDir, "stack.log");
  let logFd: number;
  try { logFd = openSync(logPath, "a"); } catch { logFd = 2; }
  const child = spawn("bash", ["-c", startupCommand], {
    cwd: REPO_ROOT,
    env: process.env,
    detached: true,
    stdio: ["ignore", logFd, logFd],
  });
  if (logFd > 2) closeSync(logFd);
  child.unref();
  if (child.pid === undefined) throw new Error("Failed to spawn the replacement real stack");
  writeFileSync(pidFile, `${child.pid}\n`);
  await waitForRealApi(options.timeoutMs ?? 180_000);
  return { oldPid, newPid: child.pid };
}
