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
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { TestContext } from "node:test";

import { ExecutionManager } from "./execution-manager.js";
import { createExecutionSignature } from "./request-auth.js";
import { loadRunnerConfig, startRunnerServer, stopRunnerServer } from "./server.js";

// #2278: a service stop used to end the process and nothing else. A running
// execution stayed `running`, and the next start quarantined its workspace
// because it could not tell whether the process was still alive.
const token = "shutdown-test-token";
const owner = { agentId: "main", sessionId: "journey" };
const ownerQuery = "?sessionId=journey&agentId=main";

function execution(executionId: string, code: string) {
  return {
    agentId: "main", code, executionId, executionTimeoutMs: 60_000, runnerWorkspaceKey: "shutdown", workspaceRoot: "unused",
    permissionEpoch: { id: "epoch", sessionId: "journey", createdAt: new Date().toISOString(),
      environmentRevisionId: "audit-only", mounts: [{ source: "workspace", mode: "read-write" }],
      networkPolicy: "none", secretRefs: [], reason: "test" },
  };
}

function signed(value: unknown): RequestInit {
  const body = JSON.stringify(value);
  const timestamp = Date.now().toString();
  return { body, method: "POST", headers: {
    authorization: `Bearer ${token}`, "content-type": "application/json",
    "x-science-execution-timestamp": timestamp,
    "x-science-execution-signature": createExecutionSignature(token, timestamp, body),
  } };
}

const get = (origin: string, path: string) => fetch(`${origin}${path}`, { headers: { authorization: `Bearer ${token}` } });

async function until(check: () => Promise<boolean> | boolean, budgetMs: number, what: string): Promise<void> {
  const deadline = Date.now() + budgetMs;
  while (!await check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 25));
  }
}

async function dataDirectory(context: TestContext): Promise<string> {
  const dataDir = await mkdtemp(resolve(tmpdir(), "sd-runner-shutdown-"));
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  return dataDir;
}

function config(dataDir: string) {
  return { ...loadRunnerConfig(), bwrapPath: "unused", dataDir, sandboxProvider: "none" as const,
    authToken: token, host: "127.0.0.1", port: 0, scientificEnvsEnabled: false, npuBrokerEnabled: false };
}

async function runningExecution(origin: string, executionId: string) {
  const submitted = await fetch(`${origin}/shell-executions`, signed(execution(executionId, "sleep 30")));
  assert.equal(submitted.status, 202, await submitted.text());
  await until(async () => ((await (await get(origin, `/shell-executions/${executionId}${ownerQuery}`)).json()) as { state: string }).state === "running",
    10_000, "the execution to start");
}

test("stopping the server cancels its running execution and records the outcome", async (context) => {
  const dataDir = await dataDirectory(context);
  const server = await startRunnerServer(config(dataDir));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await runningExecution(origin, "stop-in-process");

  await stopRunnerServer(server);

  // The stop closed the ledger; a fresh reader sees what was recorded.
  const ledger = new ExecutionManager(dataDir);
  try {
    const record = ledger.get("stop-in-process", owner);
    assert.equal(record.state, "cancelled");
    assert.equal(record.evidence?.processTerminated, true);
    assert.equal(record.evidence?.terminationReason, "cancelled");
  } finally {
    await ledger.close();
  }
});

test("stopping the server also ends a synchronous execution in flight and frees its workspace", async (context) => {
  const dataDir = await dataDirectory(context);
  const server = await startRunnerServer(config(dataDir));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // The legacy route runs for as long as the client waits; a stop has to end it
  // the way a disconnect does, and the lease it holds has to be released.
  const pending = fetch(`${origin}/execute-shell`, signed(execution("stop-legacy", "sleep 30")))
    .then((response) => response.status, () => "disconnected");
  await until(async () => ((await (await get(origin, "/status")).json()) as { activeExecutions: { executionId: string; status: string }[] })
    .activeExecutions.some((item) => item.executionId === "stop-legacy" && item.status === "running"),
  10_000, "the synchronous execution to start");

  await stopRunnerServer(server);

  // The request is answered with the refusal or cut off. It never reports success.
  assert.notEqual(await pending, 200);
  const next = await startRunnerServer(config(dataDir));
  const response = await fetch(`http://127.0.0.1:${(next.address() as AddressInfo).port}/execute-shell`, signed(execution("after-stop", "printf ok")));
  assert.equal(response.status, 200, await response.text());
  await stopRunnerServer(next);
});

test("SIGTERM stops the Runner only after its running execution is cancelled and recorded", async (context) => {
  const dataDir = await dataDirectory(context);
  // The signal handlers belong to the process entry point, so the Runner runs
  // as a child process here; an in-process server cannot prove them.
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
    'const { startRunnerServer } = await import("./src/server.ts"); await startRunnerServer();'], {
    env: {
      PATH: process.env.PATH, TMPDIR: tmpdir(),
      SCIENCE_AGENT_DATA_DIR: dataDir, SCIENCE_AGENT_RUNNER_HOST: "127.0.0.1", SCIENCE_AGENT_RUNNER_PORT: "0",
      SCIENCE_AGENT_RUNNER_TOKEN: token, SCIENTIFIC_ENVS: "0", SCIENCE_AGENT_NPU_BROKER: "0",
      SCIENCE_AGENT_SANDBOX_PROVIDER: "none",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  let origin: string | undefined;
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => {
    log += chunk.toString();
    origin ??= chunk.toString().match(/runner listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
  });
  try {
    await until(() => {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`The Runner left before listening:\n${log}`);
      return Boolean(origin);
    }, 20_000, "the Runner to listen");
    await runningExecution(origin!, "stop-on-signal");

    const exited = once(child, "exit");
    child.kill("SIGTERM");
    const [code, signal] = await Promise.race([
      exited,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("The Runner did not leave after SIGTERM")), 15_000)),
    ]);
    // The Runner ends the stop itself; it is not carried out of the process by the signal.
    assert.equal(signal, null);
    assert.equal(code, 0, log);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }

  const ledger = new ExecutionManager(dataDir);
  try {
    const record = ledger.get("stop-on-signal", owner);
    assert.equal(record.state, "cancelled", "a stop is recorded like a cancellation, not left as unknown");
    assert.equal(record.evidence?.processTerminated, true);
  } finally {
    await ledger.close();
  }

  // The workspace is not quarantined: the next execution there is accepted.
  const restarted = await startRunnerServer(config(dataDir));
  const next = await fetch(`http://127.0.0.1:${(restarted.address() as AddressInfo).port}/shell-executions`,
    signed(execution("after-restart", "printf ok")));
  assert.equal(next.status, 202, await next.text());
  await stopRunnerServer(restarted);
});
