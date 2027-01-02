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
 * Purpose: A command's non-ASCII output reaches the result and the streamed log exactly as it was written, and an output over its byte budget is cut on character boundaries (#2215, item 3).
 * Steps: Start the production Runner; run a command that prints 131,072 three-byte characters; compare the result with the streamed log of the same execution; run it again under a 150-byte output budget.
 * Environment: Built task worktree (services/runner/dist); the Runner HTTP API on an ephemeral loopback port with a random token and a private data directory; the host's default sandbox provider; no API, model or other service.
 * Type: mocked
 * LLM: none
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: The host's own shell inside its sandbox only.
 * Credentials: Random local token, no external credentials.
 * CostSideEffects: A temporary data directory and one Runner process, removed and stopped in finally.
 * Run: node test/api/shell-output-encoding-journey.mjs
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createExecutionSignature } from "../../services/runner/dist/request-auth.js";

const command = "node test/api/shell-output-encoding-journey.mjs";
const sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const dirty = Boolean(execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], { encoding: "utf8" }).trim());
const root = resolve(".tmp", `shell-output-encoding-${randomUUID()}`);
const dataDir = resolve(root, "data"), token = randomUUID(), steps = [];
let runner, origin, log = "", outcome = "FAIL";
const redact = (value) => String(value).replaceAll(token, "[redacted]").replaceAll(process.cwd(), "<worktree>");
// 2^17 characters of three bytes each: 384 KB, so several pipe reads end
// inside a character. Only shell built-ins are used, in any sandbox.
const characters = 2 ** 17;
const expected = "汉".repeat(characters);
const printing = ["s=汉", `for _ in ${Array.from({ length: 17 }, (_, index) => index + 1).join(" ")}; do s="$s$s"; done`, 'printf %s "$s"'].join("\n");
const summary = (text) => `${text.length} characters, ${Buffer.byteLength(text)} bytes, ${(text.match(/�/gu) ?? []).length} U+FFFD`;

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

function execution(id, code, maxOutputBytes) {
  return {
    agentId: "main", executionId: id, code, runnerWorkspaceKey: "encoding", workspaceRoot: "unused", executionTimeoutMs: 60_000,
    ...(maxOutputBytes === undefined ? {} : { maxOutputBytes }),
    permissionEpoch: { id: "epoch", sessionId: "journey", createdAt: new Date().toISOString(),
      environmentRevisionId: "audit-only", mounts: [{ source: "workspace", mode: "read-write" }],
      networkPolicy: "none", secretRefs: [], reason: "test" },
  };
}

// A signed request to the Runner, the way the API submits one.
async function request(path, body) {
  const payload = JSON.stringify(body);
  const timestamp = String(Date.now());
  const response = await fetch(`${origin}${path}`, { method: "POST", body: payload, headers: {
    authorization: `Bearer ${token}`, "content-type": "application/json",
    "x-science-execution-timestamp": timestamp,
    "x-science-execution-signature": createExecutionSignature(token, timestamp, payload),
  } });
  if (!response.ok) assert.fail(`${path}: ${response.status} ${redact(await response.text())}`);
  return response;
}

async function get(path) {
  const response = await fetch(`${origin}${path}`, { headers: { authorization: `Bearer ${token}` } });
  if (!response.ok) assert.fail(`${path}: ${response.status}`);
  return response.json();
}

try {
  await mkdir(root, { recursive: true });
  runner = spawn(process.execPath, ["services/runner/dist/server.js"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH, TMPDIR: root,
      SCIENCE_AGENT_DATA_DIR: dataDir,
      SCIENCE_AGENT_RUNNER_HOST: "127.0.0.1", SCIENCE_AGENT_RUNNER_PORT: "0",
      SCIENCE_AGENT_RUNNER_TOKEN: token, SCIENTIFIC_ENVS: "0", SCIENCE_AGENT_NPU_BROKER: "0",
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
    const health = await get("/health");
    assert.equal(health.status, "ok");
    return `sandbox ${health.sandbox}`;
  });

  await step("2. A long non-ASCII output reaches the result exactly as it was written", async () => {
    const result = await (await request("/execute-shell", execution("encoding-sync", printing))).json();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout, expected, summary(result.stdout));
    return summary(result.stdout);
  });

  await step("3. The result matches the streamed log of the same execution", async () => {
    await request("/shell-executions", execution("encoding-managed", printing));
    const owner = "?sessionId=journey&agentId=main";
    let record;
    // Wait for a terminal state rather than for a fixed time.
    for (let waited = 0; waited < 60_000; waited += 50) {
      record = await get("/shell-executions/encoding-managed" + owner);
      if (!["queued", "running"].includes(record.state)) break;
      await new Promise((done) => setTimeout(done, 50));
    }
    assert.equal(record.state, "completed", record.error);
    // The log is served a few rows at a time; follow the cursor to the end.
    const streamed = [];
    let cursor = 0, more = true, pages = 0;
    while (more) {
      const page = await get(`/shell-executions/encoding-managed/logs${owner}&cursor=${cursor}`);
      streamed.push(...page.chunks.filter((chunk) => chunk.stream === "stdout").map((chunk) => chunk.text));
      assert.equal(page.retentionTruncated, false, "the whole output fits the log's retention budget");
      more = page.truncated;
      cursor = page.nextCursor;
      assert.ok(++pages < 10_000, "the log cursor does not advance");
    }
    const text = streamed.join("");
    assert.equal(text, expected, summary(text));
    assert.equal(record.result.stdout, text);
    return `result and log agree over ${pages} pages: ${summary(text)}`;
  });

  await step("4. An output over its byte budget is cut on character boundaries", async () => {
    const result = await (await request("/execute-shell", execution("encoding-budget", printing, 150))).json();
    assert.equal(result.exitCode, 0, result.stderr);
    const marker = "\n...[output truncated: exceeded 150 bytes; set SCIENCE_AGENT_MAX_OUTPUT_BYTES=0 to disable]...\n";
    assert.equal(result.stdout, `${"汉".repeat(9)}${marker}${"汉".repeat(9)}`, summary(result.stdout));
    assert.equal(result.stdout.includes("�"), false);
    return summary(result.stdout);
  });
  outcome = "PASS";
} catch (error) {
  process.exitCode = 1;
} finally {
  await mkdir(root, { recursive: true });
  await writeFile(resolve(root, "report.md"), `# Shell output encoding journey\n\nResult: ${outcome}\n\nTarget: ${sha} (dirty: ${dirty})\n\nCommand: ${command}\n\nEnvironment: production Runner CLI with the host's default sandbox provider, ephemeral loopback port, isolated data directory, no model\n\n${steps.map((item) => `- ${item.result} ${item.name}: ${item.detail}`).join("\n")}\n`);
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
