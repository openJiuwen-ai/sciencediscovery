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
 * Purpose: A workspace that is over its quota can be cleaned up from inside an execution, and an execution there cannot make it larger (#2279).
 * Steps: Start the production Runner; write a file that puts the workspace over a 1000-byte quota; remove it with a command; write an ordinary file; put the workspace over the quota again and try, twice, to add a copy of the oversized file.
 * Environment: Built task worktree (services/runner/dist); the Runner HTTP API on an ephemeral loopback port with a random token and a private data directory; sandbox provider `none`, so the journey needs no Bubblewrap or Seatbelt; no API, model or other service.
 * Type: mocked
 * LLM: none
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: The host's own shell, started by the Runner.
 * Credentials: Random local token, no external credentials.
 * CostSideEffects: A temporary data directory and one Runner process, removed and stopped in finally.
 * Run: node test/api/workspace-quota-recovery-journey.mjs
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createExecutionSignature } from "../../services/runner/dist/request-auth.js";

const command = "node test/api/workspace-quota-recovery-journey.mjs";
const sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const dirty = Boolean(execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], { encoding: "utf8" }).trim());
const root = resolve(".tmp", `workspace-quota-recovery-${randomUUID()}`);
const dataDir = resolve(root, "data"), token = randomUUID(), steps = [];
let runner, origin, log = "", outcome = "FAIL";
const redact = (value) => String(value).replaceAll(token, "[redacted]").replaceAll(process.cwd(), "<worktree>");
const quota = 1000;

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

// A synchronous Shell request under the journey's quota, signed the way the API signs one.
async function shell(id, code) {
  const payload = JSON.stringify({
    agentId: "main", code, executionId: id, maxWorkspaceBytes: quota, runnerWorkspaceKey: "quota", workspaceRoot: "unused", executionTimeoutMs: 60_000,
    permissionEpoch: { id: "epoch", sessionId: "journey", createdAt: new Date().toISOString(),
      environmentRevisionId: "audit-only", mounts: [{ source: "workspace", mode: "read-write" }],
      networkPolicy: "none", secretRefs: [], reason: "test" },
  });
  const timestamp = String(Date.now());
  const response = await fetch(`${origin}/execute-shell`, { method: "POST", body: payload, headers: {
    authorization: `Bearer ${token}`, "content-type": "application/json",
    "x-science-execution-timestamp": timestamp,
    "x-science-execution-signature": createExecutionSignature(token, timestamp, payload),
  } });
  return { body: await response.json(), status: response.status };
}

const files = async () => (await get("/remote-workspace/files?workspace=quota")).map((file) => file.path);

/** The workspace's file names and its size in bytes, as the Runner reports them. */
const workspace = async () => {
  const listing = await get("/remote-workspace/files?workspace=quota");
  return { bytes: listing.reduce((total, file) => total + file.size, 0), names: listing.map((file) => file.path) };
};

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

  await step("1. The production Runner starts", async () => {
    for (let waited = 0; !origin && runner.exitCode === null && waited < 15_000; waited += 25) {
      await new Promise((done) => setTimeout(done, 25));
    }
    assert.ok(origin, redact(log));
    assert.equal((await get("/health")).status, "ok");
    return "ready";
  });

  await step("2. A fast write puts the workspace over its quota and fails the execution", async () => {
    // The write finishes inside one sampling interval, so the check after the command is what catches it.
    const { body, status } = await shell("quota-overflow", "head -c 100000 /dev/zero > big.bin");
    assert.equal(status, 400);
    assert.match(body.error, /exceeds the 1000 byte execution quota/u);
    assert.deepEqual(await files(), ["big.bin"]);
    return "the execution failed and big.bin stayed";
  });

  await step("3. The command that removes the oversized file runs", async () => {
    const { body, status } = await shell("quota-cleanup", "rm -f big.bin");
    assert.equal(status, 200, body.error);
    assert.equal(body.exitCode, 0, body.stderr);
    assert.deepEqual(await files(), []);
    return "big.bin was removed";
  });

  await step("4. The workspace accepts ordinary work again", async () => {
    const { body, status } = await shell("quota-after-cleanup", "printf ok > note.txt");
    assert.equal(status, 200, body.error);
    assert.equal(body.exitCode, 0, body.stderr);
    assert.deepEqual(await files(), ["note.txt"]);
    return "note.txt was written";
  });

  await step("5. An execution cannot make an over-quota workspace larger", async () => {
    assert.equal((await shell("quota-overflow-again", "rm -f note.txt; head -c 100000 /dev/zero > big.bin")).status, 400);
    const { body, status } = await shell("quota-growth", "cp big.bin copy.bin");
    assert.equal(status, 400);
    assert.match(body.error, /above the 100000 bytes an execution may leave in a workspace that is over its quota/u);
    // The copy the refused execution created is removed, so the workspace is as large as before.
    assert.deepEqual(await workspace(), { names: ["big.bin"], bytes: 100000 });
    return "the copy was refused and removed; the workspace is still 100000 bytes";
  });

  await step("6. A second attempt starts from the same size", async () => {
    const { body, status } = await shell("quota-growth-again", "cp big.bin copy2.bin");
    assert.equal(status, 400);
    assert.match(body.error, /above the 100000 bytes an execution may leave/u);
    assert.deepEqual(await workspace(), { names: ["big.bin"], bytes: 100000 });
    // Cleaning it up still works.
    const cleanup = await shell("quota-cleanup-again", "rm -f big.bin");
    assert.equal(cleanup.status, 200, cleanup.body.error);
    assert.deepEqual(await workspace(), { names: [], bytes: 0 });
    return "the second copy was refused and removed; the workspace was then cleaned up";
  });
  outcome = "PASS";
} catch (error) {
  process.exitCode = 1;
} finally {
  await mkdir(root, { recursive: true });
  await writeFile(resolve(root, "report.md"), `# Workspace quota recovery journey\n\nResult: ${outcome}\n\nTarget: ${sha} (dirty: ${dirty})\n\nCommand: ${command}\n\nEnvironment: production Runner CLI with sandbox provider none, ephemeral loopback port, isolated data directory, a 1000-byte workspace quota on every request, no model\n\n${steps.map((item) => `- ${item.result} ${item.name}: ${item.detail}`).join("\n")}\n`);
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
