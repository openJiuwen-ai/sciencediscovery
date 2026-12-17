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
 * E2E-META
 * Purpose: Stopping the Runner cancels the execution it is running, leaves no writer behind, and the workspace accepts work again afterwards (#2278).
 * Steps: Start the production Runner; begin an execution that writes a file after three seconds; send SIGTERM; check that the file is never written; start the Runner again on the same data and submit a new execution.
 * Environment: Built task worktree (services/runner/dist); the Runner HTTP API on ephemeral loopback ports with a random token and a private data directory; sandbox provider `none`, so the journey needs no Bubblewrap or Seatbelt; no API, model or other service.
 * Type: mocked
 * LLM: none
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: The host's own shell, started by the Runner.
 * Credentials: Random local token, no external credentials.
 * CostSideEffects: A temporary data directory and Runner processes, removed and stopped in finally.
 * Run: node test/api/runner-shutdown-journey.mjs
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createExecutionSignature } from "../../services/runner/dist/request-auth.js";

const command = "node test/api/runner-shutdown-journey.mjs";
const sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const dirty = Boolean(execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], { encoding: "utf8" }).trim());
const root = resolve(".tmp", `runner-shutdown-${randomUUID()}`);
const dataDir = resolve(root, "data"), token = randomUUID(), steps = [], runners = [], logs = [];
let outcome = "FAIL";
const redact = (value) => String(value).replaceAll(token, "[redacted]").replaceAll(process.cwd(), "<worktree>");
const owner = "?sessionId=journey&agentId=main";

async function step(name, operation) {
  try {
    const detail = await operation();
    steps.push({ name, result: "PASS", detail });
    console.log(`PASS ${name}: ${detail}`);
  } catch (error) {
    steps.push({ name, result: "FAIL", detail: redact(error) });
    console.error(`FAIL ${name}: ${redact(error)}`);
    throw error;
  }
}

// The production Runner as the launcher starts it: its own process, port and
// token. More than one may run in turn on the same data directory.
async function startRunner() {
  const runner = spawn(process.execPath, ["services/runner/dist/server.js"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH, TMPDIR: root,
      SCIENCE_AGENT_DATA_DIR: dataDir,
      SCIENCE_AGENT_RUNNER_HOST: "127.0.0.1", SCIENCE_AGENT_RUNNER_PORT: "0",
      SCIENCE_AGENT_RUNNER_TOKEN: token, SCIENTIFIC_ENVS: "0", SCIENCE_AGENT_NPU_BROKER: "0",
      SCIENCE_AGENT_SANDBOX_PROVIDER: "none",
    },
  });
  runners.push(runner);
  const record = { runner, log: "", origin: undefined };
  logs.push(record);
  for (const stream of [runner.stdout, runner.stderr]) stream.on("data", (chunk) => {
    record.log += chunk.toString();
    record.origin ??= chunk.toString().match(/runner listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
  });
  for (let waited = 0; !record.origin && runner.exitCode === null && waited < 15_000; waited += 25) {
    await new Promise((done) => setTimeout(done, 25));
  }
  assert.ok(record.origin, redact(record.log));
  return record;
}

async function submit(origin, path, body) {
  const payload = JSON.stringify(body);
  const timestamp = String(Date.now());
  return fetch(`${origin}${path}`, { method: "POST", body: payload, headers: {
    authorization: `Bearer ${token}`, "content-type": "application/json",
    "x-science-execution-timestamp": timestamp,
    "x-science-execution-signature": createExecutionSignature(token, timestamp, payload),
  } });
}

const get = (origin, path) => fetch(`${origin}${path}`, { headers: { authorization: `Bearer ${token}` } });

function execution(executionId, code) {
  return {
    agentId: "main", executionId, code, runnerWorkspaceKey: "shutdown", workspaceRoot: "unused", executionTimeoutMs: 60_000,
    permissionEpoch: { id: "epoch", sessionId: "journey", createdAt: new Date().toISOString(),
      environmentRevisionId: "audit-only", mounts: [{ source: "workspace", mode: "read-write" }],
      networkPolicy: "none", secretRefs: [], reason: "test" },
  };
}

async function state(origin, executionId) {
  return (await (await get(origin, `/shell-executions/${executionId}${owner}`)).json()).state;
}

async function stop(runner) {
  const exited = once(runner, "exit");
  const started = Date.now();
  runner.kill("SIGTERM");
  const [code, signal] = await Promise.race([
    exited,
    new Promise((_, reject) => setTimeout(() => reject(new Error("The Runner did not leave after SIGTERM")), 15_000)),
  ]);
  return { code, signal, elapsedMs: Date.now() - started };
}

try {
  await mkdir(root, { recursive: true });
  let first;
  let runningSince;

  await step("1. The production Runner starts", async () => {
    first = await startRunner();
    const health = await (await get(first.origin, "/health")).json();
    assert.equal(health.status, "ok");
    return `sandbox ${health.sandbox}`;
  });

  await step("2. An execution is running when the Runner is stopped", async () => {
    const accepted = await submit(first.origin, "/shell-executions", execution("shutdown-running", "sleep 3; printf late > late.txt"));
    assert.equal(accepted.status, 202, await accepted.text());
    for (let waited = 0; waited < 10_000 && await state(first.origin, "shutdown-running") !== "running"; waited += 25) {
      await new Promise((done) => setTimeout(done, 25));
    }
    assert.equal(await state(first.origin, "shutdown-running"), "running");
    runningSince = Date.now();
    return "shutdown-running is running";
  });

  await step("3. SIGTERM stops the Runner within its grace period", async () => {
    const stopped = await stop(first.runner);
    // The Runner ends the stop itself; the signal does not carry it out of the process.
    assert.equal(stopped.signal, null);
    assert.equal(stopped.code, 0, redact(first.log));
    assert.ok(stopped.elapsedMs < 8_000, `${stopped.elapsedMs} ms`);
    return `exit ${stopped.code} after ${stopped.elapsedMs} ms`;
  });

  let restarted;
  await step("4. The stopped execution left no writer behind", async () => {
    // The command would have written its file three seconds after it started.
    const remaining = runningSince + 4_000 - Date.now();
    if (remaining > 0) await new Promise((done) => setTimeout(done, remaining));
    restarted = await startRunner();
    const files = await (await get(restarted.origin, "/remote-workspace/files?workspace=shutdown")).json();
    assert.equal(files.some((file) => file.path === "late.txt"), false, "the stopped command wrote its file after the stop");
    return "late.txt was never written";
  });

  await step("5. The execution is recorded as cancelled and the workspace accepts work again", async () => {
    assert.equal(await state(restarted.origin, "shutdown-running"), "cancelled");
    const next = await submit(restarted.origin, "/shell-executions", execution("shutdown-after-restart", "printf ok"));
    assert.equal(next.status, 202, `the workspace refused new work: ${await next.text()}`);
    return "shutdown-running is cancelled; a new execution was accepted";
  });
  outcome = "PASS";
} catch (error) {
  process.exitCode = 1;
} finally {
  await mkdir(root, { recursive: true });
  await writeFile(resolve(root, "report.md"), `# Runner shutdown journey\n\nResult: ${outcome}\n\nTarget: ${sha} (dirty: ${dirty})\n\nCommand: ${command}\n\nEnvironment: production Runner CLI with sandbox provider none, ephemeral loopback ports, one isolated data directory shared by two Runner processes in turn, no model\n\n${steps.map((item) => `- ${item.result} ${item.name}: ${item.detail}`).join("\n")}\n`);
  for (const record of logs) await writeFile(resolve(root, `runner-${logs.indexOf(record) + 1}.log`), redact(record.log));
  for (const runner of runners) {
    if (runner.exitCode !== null || runner.signalCode !== null) continue;
    const exited = once(runner, "exit");
    runner.kill("SIGTERM");
    const timer = setTimeout(() => runner.kill("SIGKILL"), 5000);
    await exited;
    clearTimeout(timer);
  }
  await rm(dataDir, { recursive: true, force: true });
  console.log(JSON.stringify({ outcome, passed: steps.filter((item) => item.result === "PASS").length, failed: steps.filter((item) => item.result === "FAIL").length,
    blocked: 0, report: resolve(root, "report.md") }));
}
