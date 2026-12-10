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
 * Purpose: A researcher's routine shell idioms work inside both the macOS Seatbelt and Linux Bubblewrap sandboxes, and no other device becomes reachable under Seatbelt (#2280).
 * Steps: Start the production Runner with the default sandbox provider; run a command that substitutes a process, redirects to /dev/stdout and reads /dev/stdin; read from /dev/zero; have Python read /dev/stdin; on macOS Seatbelt, verify /dev/zero stays read-only and /dev cannot be listed.
 * Environment: Built task worktree (services/runner/dist); macOS with /usr/bin/sandbox-exec and Command Line Tools, or Linux with bubblewrap (bwrap) and /usr/bin/python3; the Runner HTTP API on an ephemeral loopback port with a random token and a private data directory; no API, model or other service.
 * Type: mocked
 * LLM: none
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: /usr/bin/sandbox-exec (macOS) or bwrap (Linux) and the command's own standard descriptors only.
 * Credentials: Random local token, no external credentials.
 * CostSideEffects: A temporary data directory and one Runner process, removed and stopped in finally.
 * Run: node test/api/sandbox-shell-idioms-journey.mjs
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import { access, mkdir, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createExecutionSignature } from "../../services/runner/dist/request-auth.js";

const command = "node test/api/sandbox-shell-idioms-journey.mjs";
const isMac = process.platform === "darwin";
const isLinux = process.platform === "linux";
const expectedSandbox = isMac ? "seatbelt" : isLinux ? "bubblewrap" : "";
const seatbeltPath = "/usr/bin/sandbox-exec";
const bwrapPath = process.env.SCIENCE_AGENT_BWRAP_PATH?.trim() || "bwrap";
const sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const dirty = Boolean(execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], { encoding: "utf8" }).trim());
const root = resolve(".tmp", `sandbox-shell-idioms-${randomUUID()}`);
const dataDir = resolve(root, "data"), token = randomUUID(), steps = [];
let runner, origin, log = "", outcome = "FAIL", blocked = "";
const redact = (value) => String(value).replaceAll(token, "[redacted]").replaceAll(process.cwd(), "<worktree>");
const executable = (path) => access(path, constants.X_OK).then(() => true, () => false);
const available = (file, args) => execFileSync(file, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

// Seatbelt exists on macOS only and Bubblewrap on Linux only, and the Python
// step uses /usr/bin/python3: a host without its platform sandbox or python3
// cannot run this journey, which is reported as BLOCKED rather than as a pass.
if (!isMac && !isLinux) blocked = `Seatbelt/Bubblewrap journey runs on macOS or Linux only; this host is ${process.platform}`;
else if (isMac && !await executable(seatbeltPath)) blocked = `${seatbeltPath} is not executable`;
else if (isLinux) {
  try { available(bwrapPath, ["--ro-bind", "/", "/", "--dev", "/dev", "/bin/true"]); }
  catch { blocked = `${bwrapPath} cannot create a Bubblewrap sandbox on this host`; }
}
if (!blocked) {
  try { available("/usr/bin/python3", ["-c", "print(1)"]); }
  catch { blocked = "/usr/bin/python3 does not run on this host"; }
}

async function step(name, operation) {
  try {
    const detail = await operation();
    steps.push({ name, result: "PASS", detail });
    console.log(`PASS ${name}: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
  } catch (error) {
    steps.push({ name, result: "FAIL", detail: redact(error) });
    console.error(`FAIL ${name}: ${redact(error)}`);
    throw error;
  }
}

// A signed request to the Runner's synchronous Shell route, the way the API
// submits one. The Runner owns the workspace through `runnerWorkspaceKey`.
async function shell(id, code) {
  const payload = JSON.stringify({
    agentId: "main", executionId: id, code, runnerWorkspaceKey: "idioms", workspaceRoot: "unused", executionTimeoutMs: 30_000,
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
  // The body is read for the error message only, so a successful one stays
  // available to the caller.
  if (response.status !== 200) assert.fail(`${response.status}: ${redact(await response.text())}`);
  return response.json();
}

try {
  if (blocked) outcome = "BLOCKED";
  else {
    await mkdir(root, { recursive: true });
    runner = spawn(process.execPath, ["services/runner/dist/server.js"], {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH, TMPDIR: root,
        SCIENCE_AGENT_DATA_DIR: dataDir,
        SCIENCE_AGENT_RUNNER_HOST: "127.0.0.1", SCIENCE_AGENT_RUNNER_PORT: "0",
        SCIENCE_AGENT_RUNNER_TOKEN: token, SCIENTIFIC_ENVS: "0", SCIENCE_AGENT_NPU_BROKER: "0",
        ...(process.env.SCIENCE_AGENT_BWRAP_PATH ? { SCIENCE_AGENT_BWRAP_PATH: process.env.SCIENCE_AGENT_BWRAP_PATH } : {}),
      },
    });
    for (const stream of [runner.stdout, runner.stderr]) stream.on("data", (chunk) => {
      log += chunk.toString();
      origin ??= chunk.toString().match(/runner listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
    });
    const health = async () => (await fetch(`${origin}/health`, { headers: { authorization: `Bearer ${token}` } })).json();

    await step(`1. The production Runner starts with the ${expectedSandbox} sandbox`, async () => {
      for (let waited = 0; !origin && runner.exitCode === null && waited < 15_000; waited += 25) {
        await new Promise((done) => setTimeout(done, 25));
      }
      assert.ok(origin, redact(log));
      const report = await health();
      assert.equal(report.status, "ok");
      assert.equal(report.sandbox, expectedSandbox);
      return `sandbox ${report.sandbox}`;
    });

    await step("2. A command substitutes a process, redirects to /dev/stdout and reads /dev/stdin", async () => {
      // Node.js stdio pipes are AF_UNIX socketpairs on Linux, and opening
      // /dev/stdout (/proc/self/fd/1) on a socket returns ENXIO on Linux; piping
      // through `cat` gives /dev/stdout a kernel pipe while still exercising
      // Bubblewrap's /dev/stdout -> /dev/fd/1 -> /proc/self/fd/1 resolution.
      const stdoutRedirect = isMac ? "printf out > /dev/stdout" : "{ printf out > /dev/stdout; } | cat";
      const result = await shell("idioms-descriptors", [
        "printf here > input.txt",
        `cat <(printf substitute); ${stdoutRedirect}; printf .`,
        "cat /dev/stdin < input.txt; printf .",
      ].join("\n"));
      assert.equal(result.exitCode, 0, result.stderr);
      assert.equal(result.stdout, "substituteout.here.");
      assert.equal(result.stderr, "");
      return result.stdout;
    });

    await step("3. A command reads from /dev/zero", async () => {
      const result = await shell("idioms-zero", "dd if=/dev/zero of=zeros.bin bs=1024 count=2 2>/dev/null; wc -c < zeros.bin | tr -d ' \\n'");
      assert.equal(result.exitCode, 0, result.stderr);
      assert.equal(result.stdout, "2048");
      assert.equal(result.stderr, "");
      return `${result.stdout} bytes written from /dev/zero`;
    });

    await step("4. Python reads its standard input through /dev/stdin", async () => {
      const result = await shell("idioms-python", "/usr/bin/python3 -c \"print(open('/dev/stdin').read().strip())\" < input.txt");
      assert.equal(result.exitCode, 0, result.stderr);
      assert.equal(result.stdout.trim(), "here");
      assert.equal(result.stderr, "");
      return result.stdout.trim();
    });

    if (isMac) {
      await step("5. No other device becomes reachable", async () => {
        const result = await shell("idioms-denied", [
          // The shell reports a refused redirection on its own stderr.
          "if { printf x > /dev/zero; } 2>/dev/null; then printf wrote-zero; fi",
          "if ls /dev > /dev/null 2>&1; then printf listed-dev; fi",
          "printf checked",
        ].join("\n"));
        assert.equal(result.exitCode, 0, result.stderr);
        assert.equal(result.stdout, "checked", "writing /dev/zero or listing /dev must stay denied");
        return "/dev/zero is not writable and /dev cannot be listed";
      });
    }
    outcome = "PASS";
  }
} catch (error) {
  process.exitCode = 1;
} finally {
  await mkdir(root, { recursive: true });
  await writeFile(resolve(root, "report.md"), `# Sandbox shell idioms journey\n\nResult: ${outcome}\n\nTarget: ${sha} (dirty: ${dirty})\n\nCommand: ${command}\n\nEnvironment: production Runner CLI with the default sandbox provider (${expectedSandbox || process.platform}), ephemeral loopback port, isolated data directory, no model\n\n${blocked ? `Blocked: ${blocked}\n\n` : ""}${steps.map((item) => `- ${item.result} ${item.name}: ${typeof item.detail === "string" ? item.detail : JSON.stringify(item.detail)}`).join("\n")}\n`);
  if (runner) {
    log = redact(log);
    await writeFile(resolve(root, "runner.log"), log);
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
    blocked: blocked ? 1 : 0, report: resolve(root, "report.md") }));
  if (outcome === "BLOCKED") process.exitCode = 2;
}
