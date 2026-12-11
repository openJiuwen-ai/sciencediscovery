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
 * Purpose: A command's background process does not outlive the execution, so the workspace stops changing once the execution has committed its version (#2278).
 * Steps: Start the production Runner; run a command that leaves a background process writing a file two seconds later; check that the process is gone when the execution completes; check that the file is never written.
 * Environment: Built task worktree (services/runner/dist); the Runner HTTP API on an ephemeral loopback port with a random token and a private data directory; sandbox provider `none`, so the journey needs no Bubblewrap or Seatbelt; no API, model or other service.
 * Type: mocked
 * LLM: none
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: The host's own shell, started by the Runner.
 * Credentials: Random local token, no external credentials.
 * CostSideEffects: A temporary data directory and one Runner process, removed and stopped in finally.
 * Run: node test/api/sandbox-descendants-journey.mjs
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createExecutionSignature } from "../../services/runner/dist/request-auth.js";

const command = "node test/api/sandbox-descendants-journey.mjs";
const sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const dirty = Boolean(execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], { encoding: "utf8" }).trim());
const root = resolve(".tmp", `sandbox-descendants-${randomUUID()}`);
const dataDir = resolve(root, "data"), token = randomUUID(), steps = [];
let runner, origin, log = "", outcome = "FAIL", background = 0;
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

async function get(path) {
  const response = await fetch(`${origin}${path}`, { headers: { authorization: `Bearer ${token}` } });
  if (!response.ok) assert.fail(`${path}: ${response.status}`);
  return response.json();
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

try {
  await mkdir(root, { recursive: true });
  runner = spawn(process.execPath, ["services/runner/dist/server.js"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH, TMPDIR: root,
      SCIENCE_AGENT_DATA_DIR: dataDir,
      SCIENCE_AGENT_RUNNER_HOST: "127.0.0.1", SCIENCE_AGENT_RUNNER_PORT: "0",
      SCIENCE_AGENT_RUNNER_TOKEN: token, SCIENTIFIC_ENVS: "0", SCIENCE_AGENT_NPU_BROKER: "0",
      SCIENCE_AGENT_SANDBOX_PROVIDER: "none",
    },
  });
  for (const stream of [runner.stdout, runner.stderr]) stream.on("data", (chunk) => {
    log += chunk.toString();
    origin ??= chunk.toString().match(/runner listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
  });

  let record;
  await step("1. The production Runner starts", async () => {
    for (let waited = 0; !origin && runner.exitCode === null && waited < 15_000; waited += 25) {
      await new Promise((done) => setTimeout(done, 25));
    }
    assert.ok(origin, redact(log));
    assert.equal((await get("/health")).status, "ok");
    return `sandbox ${(await get("/health")).sandbox}`;
  });

  await step("2. A command that leaves a background process behind completes", async () => {
    const payload = JSON.stringify({
      agentId: "main", executionId: "descendants", runnerWorkspaceKey: "descendants", workspaceRoot: "unused", executionTimeoutMs: 60_000,
      code: "nohup sh -c 'sleep 2; printf late > late.txt' >/dev/null 2>&1 & printf '%s' $!",
      permissionEpoch: { id: "epoch", sessionId: "journey", createdAt: new Date().toISOString(),
        environmentRevisionId: "audit-only", mounts: [{ source: "workspace", mode: "read-write" }],
        networkPolicy: "none", secretRefs: [], reason: "test" },
    });
    const timestamp = String(Date.now());
    const accepted = await fetch(`${origin}/shell-executions`, { method: "POST", body: payload, headers: {
      authorization: `Bearer ${token}`, "content-type": "application/json",
      "x-science-execution-timestamp": timestamp,
      "x-science-execution-signature": createExecutionSignature(token, timestamp, payload),
    } });
    assert.equal(accepted.status, 202, await accepted.text());
    for (let waited = 0; waited < 30_000; waited += 50) {
      record = await get(`/shell-executions/descendants${owner}`);
      if (!["queued", "running"].includes(record.state)) break;
      await new Promise((done) => setTimeout(done, 50));
    }
    assert.equal(record.state, "completed", record.error);
    background = Number(record.result.stdout.trim());
    assert.ok(Number.isInteger(background) && background > 1, `the command reported its background process as ${record.result.stdout}`);
    assert.deepEqual(record.result.createdFiles, []);
    return `completed; the command reported background process ${background}`;
  });

  await step("3. The background process is gone once the execution has returned", async () => {
    assert.equal(alive(background), false, "the background process was still running after the execution completed");
    return "no process left behind";
  });

  await step("4. The workspace does not change afterwards", async () => {
    // The background command would have written its file two seconds after it started.
    await new Promise((done) => setTimeout(done, 3_000));
    const files = await get("/remote-workspace/files?workspace=descendants");
    assert.equal(files.some((file) => file.path === "late.txt"), false, "the workspace changed after the execution completed");
    return "late.txt was never written";
  });
  outcome = "PASS";
} catch (error) {
  process.exitCode = 1;
} finally {
  // A failed run must not leave the background process behind.
  if (background && alive(background)) { try { process.kill(background, "SIGKILL"); } catch { /* gone */ } }
  await mkdir(root, { recursive: true });
  await writeFile(resolve(root, "report.md"), `# Sandbox descendants journey\n\nResult: ${outcome}\n\nTarget: ${sha} (dirty: ${dirty})\n\nCommand: ${command}\n\nEnvironment: production Runner CLI with sandbox provider none, ephemeral loopback port, isolated data directory, no model\n\n${steps.map((item) => `- ${item.result} ${item.name}: ${item.detail}`).join("\n")}\n`);
  if (runner) {
    await writeFile(resolve(root, "runner.log"), redact(log));
    if (runner.exitCode === null && runner.signalCode === null) {
      const exited = once(runner, "exit");
      runner.kill("SIGTERM");
      const timer = setTimeout(() => runner.kill("SIGKILL"), 5000);
      await exited;
      clearTimeout(timer);
    }
  }
  await rm(dataDir, { recursive: true, force: true });
  console.log(JSON.stringify({ outcome, passed: steps.filter((item) => item.result === "PASS").length, failed: steps.filter((item) => item.result === "FAIL").length,
    blocked: 0, report: resolve(root, "report.md") }));
}
