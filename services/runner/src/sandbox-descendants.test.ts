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

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";

import type { PermissionEpoch } from "@sciencediscovery/schema";

import { EgressGatewayRegistry } from "./egress-gateway.js";
import { executeShell } from "./executor.js";

// #2278: with the Seatbelt and "none" providers an execution's process group was
// never its own, so a command that left a background process behind kept that
// process running after the execution returned: it held the output pipes open
// and went on writing the workspace whose version had just been committed.
// Bubblewrap already ended it with the PID namespace.
function epoch(): PermissionEpoch {
  return {
    createdAt: new Date().toISOString(),
    environmentRevisionId: "rev-descendants",
    id: "epoch-descendants",
    mounts: [{ mode: "read-write", source: "workspace" }],
    networkPolicy: "none",
    reason: "test",
    secretRefs: [],
    sessionId: "session-descendants",
  };
}

/** The none provider fails closed even for the "none" network policy, so every run needs a real registry. */
function gatewaysFor(context: TestContext, dataDir: string): EgressGatewayRegistry {
  const gateways = new EgressGatewayRegistry(dataDir, () => undefined);
  context.after(() => gateways.close());
  return gateways;
}

async function workspace(context: TestContext): Promise<{ dataDir: string; workspaceRoot: string }> {
  const dataDir = await mkdtemp(resolve(tmpdir(), "sd-sandbox-descendants-"));
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  const workspaceRoot = resolve(dataDir, "projects", "project", "sessions", "session", "workspace");
  await mkdir(workspaceRoot, { recursive: true });
  return { dataDir, workspaceRoot };
}

function run(context: TestContext, dataDir: string, workspaceRoot: string, executionId: string, code: string, signal?: AbortSignal) {
  return executeShell({
    bwrapPath: "unused", dataDir, execTimeoutMs: 30_000, maxOutputBytes: 1_000_000, maxWorkspaceBytes: 0,
    sandboxProvider: "none" as const,
  }, { agentId: "main", code, executionId, permissionEpoch: epoch(), workspaceRoot }, signal, undefined, gatewaysFor(context, dataDir));
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

/** Leaves a process that a failed assertion would otherwise keep running for the rest of the test. */
function forget(pid: number, context: TestContext): void {
  context.after(() => { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } });
}

async function settled(pid: number): Promise<void> {
  // The kill is asynchronous; give the system a moment to reap the process.
  for (let waited = 0; alive(pid) && waited < 2_000; waited += 10) {
    await new Promise((done) => setTimeout(done, 10));
  }
}

test("a background process started by an execution does not outlive the execution", async (context) => {
  const { dataDir, workspaceRoot } = await workspace(context);
  const result = await run(context, dataDir, workspaceRoot, "descendant-outlives", "sleep 30 >/dev/null 2>&1 & printf '%s' $!");
  assert.equal(result.exitCode, 0, result.stderr);
  const pid = Number(result.stdout.trim());
  assert.ok(Number.isInteger(pid) && pid > 1, `the command reported its background process as ${result.stdout}`);
  forget(pid, context);
  await settled(pid);
  assert.equal(alive(pid), false, "the background process was still running after the execution returned");
});

test("a background process cannot write the workspace after the execution has committed its version", async (context) => {
  const { dataDir, workspaceRoot } = await workspace(context);
  const result = await run(context, dataDir, workspaceRoot, "descendant-writer",
    "nohup sh -c 'sleep 1; printf late > late.txt' >/dev/null 2>&1 & printf started");
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout, "started");
  assert.deepEqual(result.createdFiles, []);
  // The command would have written the file one second after the execution returned.
  await new Promise((done) => setTimeout(done, 1_500));
  assert.equal(existsSync(join(workspaceRoot, "late.txt")), false, "the workspace changed after its version was committed");
});

test("a process that dies by a signal reports the signal, not an exit code", async (context) => {
  const { dataDir, workspaceRoot } = await workspace(context);
  // Nothing asked for this stop, so there is no exit code to report. Once the
  // rest of the group was killed with the command, the output pipes closed at
  // once, and a death like this one was settled as an ordinary exit 1.
  await assert.rejects(run(context, dataDir, workspaceRoot, "signalled", "kill -9 $$"),
    /Shell execution was terminated by signal SIGKILL/u);
});

test("cancelling an execution ends the processes it started", async (context) => {
  const { dataDir, workspaceRoot } = await workspace(context);
  const pidFile = join(workspaceRoot, "pid.txt");
  const controller = new AbortController();
  const running = run(context, dataDir, workspaceRoot, "descendant-cancel",
    "sleep 30 & printf '%s' $! > pid.txt; sleep 30", controller.signal);
  for (let waited = 0; !existsSync(pidFile) && waited < 10_000; waited += 10) {
    await new Promise((done) => setTimeout(done, 10));
  }
  const pid = Number((await readFile(pidFile, "utf8")).trim());
  assert.ok(Number.isInteger(pid) && pid > 1, `the command reported its background process as ${pid}`);
  forget(pid, context);

  controller.abort();
  await assert.rejects(running);

  await settled(pid);
  assert.equal(alive(pid), false, "the background process outlived the cancellation");
});
