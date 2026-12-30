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
 * Purpose: The Windows AppContainer shell contract end to end: the capability report only names utilities the container executed, a dispatched run_shell runs real cmd.exe code through the wrapper, failures carry the child's exit code, and a dead launcher makes the Runner fall back to direct execution with the attempt reported on /health instead of advertising the container shell.
 * Steps: Start the production Runner with SCIENCE_AGENT_SANDBOX_PROVIDER=appcontainer and the built sdbox.exe; read /execution-capability and verify the shell block reports cmd with container-executed utilities only; run a real shell command (echo, redirection, findstr filter) through /execute-shell; run a failing command and verify the nonzero exit code survives the wrapper sentinel; stop that Runner, start another with a missing launcher path and verify it falls back to the direct provider while /health keeps the failed AppContainer attempt (fallbackFrom) and its shell never claims the container cmd contract.
 * Environment: Built task worktree (services/runner/dist); Windows with the built native/sdbox/sdbox.exe, a provisioned starter Python environment at D:/tmp/scientific-envs and the pinned micromamba.exe from the checkout's development data directory (developer machine); the Runner HTTP API on an ephemeral loopback port with a random token and a private data directory; no API, model or other service.
 * Type: mocked
 * LLM: none
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: the built sdbox.exe launcher, the provisioned managed Python environment and its pinned micromamba provisioner only.
 * Credentials: Random local token, no external credentials.
 * CostSideEffects: A private data directory (under a UUID-namespaced root, removed in finally; the shared read-only environment is bridged in by a junction that is rmdir'd first so the recursive delete cannot cross it), two throwaway AppContainer profiles, and two Runner processes, removed and stopped in finally.
 * Run: node test/api/sandbox-appcontainer-shell-journey.mjs
 */
import assert from "node:assert/strict";
import { spawn, execFileSync, execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
const execFileAsync = promisify(execFileCb);
import { randomUUID } from "node:crypto";
import { access, mkdir, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createExecutionSignature } from "../../services/runner/dist/request-auth.js";

const command = "node test/api/sandbox-appcontainer-shell-journey.mjs";
const isWindows = process.platform === "win32";
const launcher = "D:/CodeFile/sd-issue1690/sciencediscovery/native/sdbox/sdbox.exe";
const sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const dirty = Boolean(execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], { encoding: "utf8" }).trim());
// Windows named-pipe/socket budgets are tight: the Runner's egress socket
// lives under the data directory, and the checkout's `.tmp` path plus a full
// UUID overshoots it (the runner then logs a warning instead of starting
// cleanly). A short root keeps the whole chain inside the budget.
const root = resolve("D:/tmp", `sdacj-${randomUUID().slice(0, 8)}`);
// The journey's data directory is private to this run (under root, removed in
// finally), so nothing it writes (runner-runtime, runner-executions, the
// ledger) survives it and no other Runner can contend for the same lock —
// the E2E contract of an isolated, removed data directory holds.
const dataDir = resolve(root, "data"), token = randomUUID(), steps = [];
let runner, origin, log = "", outcome = "FAIL", blocked = "";
const redact = (value) => String(value).replaceAll(token, "[redacted]").replaceAll(process.cwd(), "<worktree>");
const executable = (path) => access(path).then(() => true, () => false);

// The journey needs Windows, the built launcher and a provisioned managed
// Python environment (the AppContainer shell wrapper runs the environment's
// python.exe inside the container). Anything else reports BLOCKED rather
// than a pass, exactly like the Seatbelt/Bubblewrap idiom journeys gate on
// their own platform tooling.
const interpreter = "D:/tmp/scientific-envs/revisions/starter-python/rev-58c9c81db2a0/python.exe";
// The managed-environment gate validates the provisioner before the capability
// becomes available. The developer data directory (D:/tmp/scientific-envs)
// carries a condabin .bat wrapper whose MAMBA_EXE points at the installed
// product's resources, which this machine does not have; the checkout's own
// development data directory carries the real pinned exe. The journey injects
// it via SCIENCE_AGENT_PROVISIONER_PATH instead of creating files under the
// shared D:/tmp root (the default path the Runner would otherwise resolve).
const provisioner = "D:/CodeFile/sd-issue1690/sciencediscovery/.sciencediscovery-data/scientific-envs/bin/micromamba.exe";
if (!isWindows) blocked = `AppContainer shell journey runs on Windows only; this host is ${process.platform}`;
else if (!await executable(launcher)) blocked = `${launcher} is not built (node scripts/build-sdbox.mjs)`;
else if (!await executable(interpreter)) blocked = `${interpreter} is not provisioned (the managed starter Python environment is missing)`;
else if (!await executable(provisioner)) blocked = `${provisioner} is not available (the pinned micromamba provisioner is missing)`;
// The execution ledger is an OS-owned single-owner lock, but on a *private*
// data directory it cannot be contended: the journey's Runner is the only
// process that ever opens it, and step 5's kill-and-wait handles the only
// handoff that matters (this journey's own first Runner to its second). The
// shared-developer-data-dir variant of this gate was removed: an open error
// on a directory no Runner ever created is not ownership contention, it is
// a missing file (review finding 1 on the v0.35 precheck).

async function startRunner(extra = {}) {
  let originFound;
  const child = spawn(process.execPath, ["services/runner/dist/server.js"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      // The full host environment (Windows profile variables like
      // SYSTEMROOT/LOCALAPPDATA are load-bearing: sdbox's environment block
      // keeps them for the child, and a probe without them fails with
      // ERROR_ENVVAR_NOT_FOUND). The journey only overrides what isolates
      // this Runner from the host's own services.
      ...process.env,
      TMPDIR: root,
      SCIENCE_AGENT_DATA_DIR: dataDir,
      SCIENCE_AGENT_RUNNER_HOST: "127.0.0.1", SCIENCE_AGENT_RUNNER_PORT: "0",
      SCIENCE_AGENT_RUNNER_TOKEN: token,
      SCIENCE_AGENT_SANDBOX_PROVIDER: "appcontainer",
      SCIENCE_AGENT_SDBOX_PATH: launcher,
      SCIENCE_AGENT_PROVISIONER_PATH: provisioner,
      SCIENCE_AGENT_NPU_BROKER: "0",
      ...extra,
    },
  });
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => {
    log += redact(chunk);
    originFound ??= chunk.toString().match(/runner listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
  });
  for (let waited = 0; !originFound && child.exitCode === null && waited < 15_000; waited += 25) {
    await new Promise((done) => setTimeout(done, 25));
  }
  return { child, origin: originFound };
}

async function shell(id, code) {
  const payload = JSON.stringify({
    agentId: "main", executionId: id, code, runnerWorkspaceKey: "appcontainer-shell", workspaceRoot: "unused", executionTimeoutMs: 60_000,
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
  if (response.status !== 200) assert.fail(`${response.status}: ${redact(await response.text())}`);
  return response.json();
}

try {
  if (blocked) outcome = "BLOCKED";
  else {
    await mkdir(root, { recursive: true });
    // Bridge the shared, provisioned environment into the private data
    // directory: the Runner resolves the managed Python environment at
    // <dataDir>/scientific-envs, and a junction keeps that contract without
    // provisioning a whole second environment (and without letting the
    // journey's writes land under the shared root). The junction is the
    // exact one directory the cleanup below removes explicitly first, so
    // the recursive delete of root never crosses it (rmdir on a junction
    // removes the link, never the target's contents).
    await mkdir(dataDir, { recursive: true });
    await execFileAsync("cmd.exe", ["/c", "mklink", "/j",
      resolve(dataDir, "scientific-envs"), "D:\\tmp\\scientific-envs"]);

    await step("1. The production Runner starts with the AppContainer sandbox", async () => {
      ({ child: runner, origin } = await startRunner());
      assert.ok(origin, redact(log));
      const response = await fetch(`${origin}/health`, { headers: { authorization: `Bearer ${token}` } });
      const report = await response.json();
      assert.equal(report.status, "ok");
      assert.equal(report.sandbox, "appcontainer");
      return `sandbox ${report.sandbox}`;
    });

    await step("2. The capability report names cmd with only container-executed utilities (W19+W21)", async () => {
      const response = await fetch(`${origin}/execution-capability`, { headers: { authorization: `Bearer ${token}` } });
      const capability = await response.json();
      assert.equal(capability.sandbox, "appcontainer");
      const shell = capability.shell;
      assert.ok(shell, "the capability must carry a shell block on AppContainer");
      assert.equal(shell.name, "cmd");
      // The utilities are container evidence: every reported entry is one of
      // the Windows-native probe set, and the report never claims MSYS2
      // tools (they cannot start in the container at all, W15).
      for (const utility of shell.utilities ?? []) {
        assert.ok(["echo", "type", "findstr", "where", "sort", "more", "dir"].includes(utility),
          `${utility} must be a Windows-native utility, not an MSYS2 one`);
      }
      // A live container with a real interpreter runs at least the internal
      // commands; an empty list here would mean the probe failed closed
      // without a reason — a regression of the W19 report, not an honest
      // verdict.
      assert.ok((shell.utilities ?? []).length > 0,
        `the container probe must report runnable utilities (shell: ${JSON.stringify(shell)})`);
      return `shell=${shell.name} utilities=[${shell.utilities.join(", ")}]`;
    });

    await step("3. A dispatched run_shell executes real cmd.exe code through the wrapper", async () => {
      const result = await shell("appcontainer-shell-echo", "echo journey-ok > out.tmp & type out.tmp & echo done");
      assert.equal(result.exitCode, 0, JSON.stringify(result));
      assert.match(result.stdout, /journey-ok/);
      assert.match(result.stdout, /done/);
      return `stdout carries the command's own output (${JSON.stringify(result.stdout.trim().slice(0, 60))})`;
    });

    await step("4. A failing command carries its nonzero exit code through the wrapper sentinel", async () => {
      const result = await shell("appcontainer-shell-exit", "exit /b 7");
      assert.equal(result.exitCode, 7, `the child's exit code must survive the sentinel (got ${JSON.stringify(result)})`);
      return `exitCode=${result.exitCode}`;
    });

    await step("5. A dead launcher falls back to direct execution with the attempt on /health (W21 + #1690 item 8)", async () => {
      // The execution ledger is a single-owner OS lock (SQLite BEGIN IMMEDIATE
      // under the shared data directory): a second Runner on the same data
      // directory refuses to start (RUNNER_ALREADY_ACTIVE, 503). Stop the
      // first Runner and wait for the lock release before starting the
      // launcher-less one.
      runner.kill();
      await new Promise((done) => {
        runner.once("exit", done);
        setTimeout(done, 2000);
      });
      runner = undefined;
      const broken = await startRunner({ SCIENCE_AGENT_SDBOX_PATH: resolve(root, "missing-sdbox.exe") });
      runner = broken.child;
      try {
        assert.ok(broken.origin, redact(log));
        const response = await fetch(`${broken.origin}/health`, { headers: { authorization: `Bearer ${token}` } });
        const report = await response.json();
        assert.equal(report.status, "ok");
        // With no usable launcher the Runner falls back to the direct
        // provider (#1690 item 8) and records what it attempted; the shell
        // block then reports the direct-execution m2-bash contract, never
        // the container cmd one.
        assert.equal(report.sandbox, "none");
        assert.equal(report.execution?.fallbackFrom?.provider, "appcontainer", "the failed AppContainer attempt must survive the fallback on /health");
        const capability = await (await fetch(`${broken.origin}/execution-capability`, { headers: { authorization: `Bearer ${token}` } })).json();
        assert.equal(capability.sandbox, "none");
        if (capability.shell) {
          assert.notEqual(capability.shell.name, "cmd", "a dead launcher must never leave the container cmd shell advertised");
        }
        return `fallback sandbox=${report.sandbox} (attempted ${report.execution?.fallbackFrom?.provider}: ${(report.execution?.fallbackFrom?.reason ?? "").slice(0, 60)}…)`;
      } finally {
        broken.child.kill();
      }
    });

    outcome = "PASS";
  }
} catch (error) {
  console.error(`JOURNEY FAILED: ${redact(error.stack)}`);
  process.exitCode = 1;
} finally {
  await mkdir(root, { recursive: true });
  await writeFile(resolve(root, "report.md"), `# Sandbox AppContainer shell journey\n\nResult: ${outcome}\n\nTarget: ${sha} (dirty: ${dirty})\n\nCommand: ${command}\n\nEnvironment: production Runner CLI with the AppContainer sandbox provider, built sdbox.exe launcher, provisioned managed Python environment, ephemeral loopback port, isolated data directory, no model\n\n${blocked ? `Blocked: ${blocked}\n\n` : ""}${steps.map((item) => `- ${item.status} ${item.name}: ${typeof item.detail === "string" ? item.detail : JSON.stringify(item.detail)}`).join("\n")}\n`);
  if (runner) {
    runner.kill();
    await new Promise((done) => {
      runner.once("exit", done);
      setTimeout(done, 2000);
    });
  }
  // Remove the junction explicitly BEFORE the recursive delete: rmdir on a
  // junction removes the link itself, so the shared environment's contents
  // are never touched and rm -r on root stays inside this run's own files.
  // (Node's recursive rm is link-aware, but the explicit rmdir makes the
  // boundary deterministic rather than implementation-dependent.)
  await execFileAsync("cmd.exe", ["/c", "rmdir", resolve(dataDir, "scientific-envs")]).catch(() => undefined);
  await rm(root, { force: true, recursive: true }).catch(() => undefined);
  console.log(log ? `runner log tail: ${log.slice(-400)}` : "");
}

async function step(name, operation) {
  try { steps.push({ name, status: "PASS", detail: await operation() }); console.log(`PASS: ${name}`); }
  catch (error) { steps.push({ name, status: "FAIL", detail: redact(error.stack) }); throw error; }
}
