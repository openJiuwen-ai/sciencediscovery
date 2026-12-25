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
 * Bounded start and cleanup for the V01 desktop HTTP helper.
 * Stdout is parsed by line so a split chunk cannot throw, and a timeout or
 * failed health check always reaps the child that this call started.
 */

import { spawn, type ChildProcess } from "node:child_process";
import type { EvolveGoal, EvolveRun } from "@sciencediscovery/schema";

export interface V01HelperServer {
  origin: string;
  startRun: (input: { sessionId: string; projectId: string; goal: EvolveGoal }) => Promise<EvolveRun>;
  stop: () => Promise<void>;
}

export interface StartV01HelperOptions {
  helperPath: string;
  root: string;
  mode: string;
  env?: NodeJS.ProcessEnv;
  startTimeoutMs?: number;
  healthAttempts?: number;
  healthTimeoutMs?: number;
  stopTimeoutMs?: number;
}

async function readHealth(origin: string, timeoutMs: number): Promise<{ ok: boolean; status: number; text: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${origin}/health`, { signal: controller.signal });
    const text = await response.text();
    return { ok: response.ok, status: response.status, text };
  } finally {
    clearTimeout(timer);
  }
}

async function waitForHealth(origin: string, attempts: number, timeoutMs: number): Promise<void> {
  let last = "no health response";
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const health = await readHealth(origin, timeoutMs);
      last = `${health.status} ${health.text}`;
      if (health.ok) return;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
  throw new Error(`helper health did not become ready: ${last}`);
}

async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  return await new Promise((resolveWait) => {
    const timer = setTimeout(() => resolveWait(false), timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolveWait(true);
    });
  });
}

export async function stopV01Helper(child: ChildProcess, stderr: () => string, timeoutMs = 15_000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  if (await waitForExit(child, timeoutMs)) return;
  child.kill("SIGKILL");
  if (await waitForExit(child, timeoutMs)) return;
  throw new Error(`helper did not exit: ${stderr()}`);
}

export async function startV01Helper(options: StartV01HelperOptions): Promise<V01HelperServer> {
  const child = spawn(process.execPath, ["--import", "tsx", options.helperPath, "start", options.root, options.mode], {
    env: options.env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  let stdout = "";
  let nextRequestId = 1;
  const pending = new Map<number, { resolve: (run: EvolveRun) => void; reject: (error: Error) => void }>();
  child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
  const readStderr = () => stderr;
  const consumeStdout = (onOrigin?: (origin: string) => void, onFail?: (error: Error) => void) => {
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      const lines = stdout.split(/\r?\n/);
      stdout = lines.pop() ?? "";
      for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        try {
          const parsed = JSON.parse(line) as { origin?: string; id?: number; run?: EvolveRun; error?: string };
          if (parsed.origin && onOrigin) {
            onOrigin(parsed.origin);
            onOrigin = undefined;
            continue;
          }
          if (typeof parsed.id === "number") {
            const waiter = pending.get(parsed.id);
            if (!waiter) continue;
            pending.delete(parsed.id);
            if (parsed.error || !parsed.run) waiter.reject(new Error(parsed.error ?? "helper start-run returned no run"));
            else waiter.resolve(parsed.run);
            continue;
          }
          onFail?.(new Error(`helper start line has no origin: ${line}`));
        } catch (error) {
          onFail?.(new Error(`helper start line is not JSON: ${error instanceof Error ? error.message : String(error)}`));
        }
      }
    });
  };
  try {
    const origin = await new Promise<string>((resolveOrigin, reject) => {
      const timer = setTimeout(() => reject(new Error(`helper did not start: ${stderr}`)), options.startTimeoutMs ?? 30_000);
      const fail = (error: Error) => {
        clearTimeout(timer);
        reject(error);
      };
      consumeStdout((started) => {
        clearTimeout(timer);
        resolveOrigin(started);
      }, fail);
      child.once("exit", (code) => fail(new Error(`helper exited ${code}: ${stderr}`)));
    });
    await waitForHealth(origin, options.healthAttempts ?? 120, options.healthTimeoutMs ?? 2_000);
    return {
      origin,
      startRun: async (input) => {
        const id = nextRequestId;
        nextRequestId += 1;
        const run = await new Promise<EvolveRun>((resolveRun, rejectRun) => {
          pending.set(id, { resolve: resolveRun, reject: rejectRun });
          child.stdin?.write(`${JSON.stringify({ id, command: "start-run", ...input })}\n`);
        });
        return run;
      },
      stop: () => stopV01Helper(child, readStderr, options.stopTimeoutMs ?? 15_000),
    };
  } catch (error) {
    await stopV01Helper(child, readStderr, options.stopTimeoutMs ?? 15_000).catch(() => undefined);
    throw error;
  }
}
