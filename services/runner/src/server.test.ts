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
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64", "sandbox:bubblewrap"] });
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, resolve } from "node:path";

import { fileURLToPath } from "node:url";

import type {
  NpuJob,
  NpuWorkloadDescriptor,
  PermissionEpoch,
  PythonExecutionResult,
  RunnerHealth,
  RunnerRuntimeStatus,
  ShellExecutionRequest,
  ShellExecutionResult,
} from "@sciencediscovery/schema";

import { waitUntil } from "../../../test/helpers/wait-until.js";
import { appendBounded, boundedExecutionTimeoutMs, executePython, executeShell, localPythonPackageCandidatePaths, RESOURCE_LIMIT_MODE, sandboxLaunchProfile, truncateToBudget, validatedWorkspace } from "./executor.js";
import { EnvironmentStore, type ProvisionerExecutor } from "./environment-store.js";
import { ExecutionManager } from "./execution-manager.js";
import { RunnerReadiness } from "./readiness.js";
import { EgressGatewayRegistry, MAX_UNIX_SOCKET_PATH_BYTES } from "./egress-gateway.js";
import { HostNpuJobBroker } from "./npu-broker.js";
import { SessionEnvProfileStore } from "./session-env-profile.js";
import { ShellSessionManager } from "./shell-session-manager.js";
import {
  createExecutionSignature,
  EXECUTION_SIGNATURE_HEADER,
  EXECUTION_TIMESTAMP_HEADER,
} from "./request-auth.js";
import { createRunnerServer, loadRunnerConfig, startRunnerServer, stopRunnerServer, type RunnerConfig } from "./server.js";

const protenixPipelineScriptsDir = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../..",
  "skills",
  "antibody-design",
  "scripts",
);

test("managed execution keeps the stricter of the request and Runner execution limits", () => {
  // Both sides are upper bounds; 0 means unlimited on either side.
  assert.equal(boundedExecutionTimeoutMs(undefined, 0), 0);
  assert.equal(boundedExecutionTimeoutMs(undefined, 60_000), 60_000);
  assert.equal(boundedExecutionTimeoutMs(5_000, 0), 5_000);
  assert.equal(boundedExecutionTimeoutMs(0, 60_000), 60_000);
  assert.equal(boundedExecutionTimeoutMs(0, 0), 0);
  assert.equal(boundedExecutionTimeoutMs(5_000, 60_000), 5_000);
  assert.equal(boundedExecutionTimeoutMs(60_000, 5_000), 5_000);
  assert.throws(() => boundedExecutionTimeoutMs(-1, 0), /non-negative integer/);
  assert.throws(() => boundedExecutionTimeoutMs(1.5, 0), /non-negative integer/);
});

test("appendBounded treats remaining room 0 as exhausted, not unlimited", () => {
  // The stream that already holds bytes keeps them: the budget running out is
  // not a reason to erase an error the caller can still read.
  const exhausted = appendBounded("already-full", "more-stderr", 10, 10);
  assert.equal(exhausted.text, "already-full");
  assert.equal(exhausted.truncated, true);

  const unlimited = appendBounded("keep", "-going", 0, 0);
  assert.equal(unlimited.text, "keep-going");
  assert.equal(unlimited.truncated, false);

  assert.equal(truncateToBudget("drop-me", 0), "");
  assert.ok(Buffer.byteLength(truncateToBudget("abcdefghij", 8)) <= 8);
});

test("a starved stream says the budget was spent instead of coming back empty", () => {
  // #2058: stdout filled maxOutputBytes, so `find`'s "Operation not permitted"
  // arrived as stderr "" next to exitCode 1 — indistinguishable from a sandbox
  // that never started.
  const starved = appendBounded("", "find: /Users: Operation not permitted\n", 64, 64);
  assert.equal(starved.truncated, true);
  assert.notEqual(starved.text, "", "an empty stream hides why the command exited non-zero");
  assert.match(starved.text, /output dropped: the stdout\+stderr budget was spent/);
  assert.ok(Buffer.byteLength(starved.text) <= 64, "the notice stays inside the budget");

  // A second chunk must not stack more notices onto the same stream.
  const again = appendBounded(starved.text, "another line\n", 64, 64);
  assert.equal(again.text, starved.text);
});

test("truncating stdout keeps complete UTF-8 characters on both ends within the byte budget", () => {
  const text = "head:" + "科研".repeat(100) + ":tail";
  for (const maxBytes of [115, 116, 117]) {
    const clipped = truncateToBudget(text, maxBytes);
    assert.ok(Buffer.byteLength(clipped) <= maxBytes);
    assert.ok(!clipped.includes("\uFFFD"), clipped);
    const [head, , tail] = clipped.split("\n");
    assert.match(head!, /^head:[科研]+$/u);
    assert.match(tail!, /^[科研]+:tail$/u);
    assert.ok(text.startsWith(head!), clipped);
    assert.ok(text.endsWith(tail!), clipped);
  }
});

function epoch(): PermissionEpoch {
  return {
    createdAt: new Date().toISOString(),
    environmentRevisionId: "test-python",
    id: "epoch-test",
    mounts: [{ mode: "read-write", source: "workspace" }],
    networkPolicy: "none",
    reason: "test",
    secretRefs: [],
    sessionId: "session-test",
  };
}

function config(dataDir: string): RunnerConfig {
  return {
    authToken: "runner-test-token",
    bwrapPath: process.env.SCIENCE_AGENT_BWRAP_PATH?.trim() || "bwrap",
    dataDir,
    execTimeoutMs: 60_000,
    host: "127.0.0.1",
    maxOutputBytes: 1_073_741_824,
    maxWorkspaceBytes: 10_737_418_240,
    npuBrokerEnabled: true,
    port: 0,
  };
}

test("Runner health exposes only liveness without a valid token", async (context) => {
  const root = await mkdtemp(resolve(tmpdir(), "runner-health-api-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const server = createRunnerServer(config(root));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  context.after(() => new Promise<void>((done) => {
    server.close(() => done());
    server.closeAllConnections();
  }));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const headers of [undefined, { authorization: "Bearer wrong-token" }]) {
    const response = await fetch(`${origin}/health`, { headers });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: "ok" });
  }
  const response = await fetch(`${origin}/health`, { headers: { authorization: "Bearer runner-test-token" } });
  assert.equal(response.status, 200);
  const health = await response.json() as RunnerHealth;
  assert.equal(health.platform, process.platform);
  assert.equal(health.executionTimeoutMs, 60_000);
  assert.ok(health.runnerVersion);
  assert.equal(health.maxCpuCores, 0);
  assert.deepEqual(health.cpuCoreIds, []);
  assert.ok(health.availableCpuCores >= 1);
  assert.ok(health.allowedCpuIds.length >= 1);
});

test("Runner resources require authentication and report the remote workspace filesystem", async (context) => {
  const root = await mkdtemp(resolve(tmpdir(), "runner-resource-api-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const server = createRunnerServer(config(root));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  context.after(() => new Promise<void>((done) => server.close(() => done())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  assert.equal((await fetch(`${origin}/resources`)).status, 401);
  const response = await fetch(`${origin}/resources`, { headers: { authorization: "Bearer runner-test-token" } });
  assert.equal(response.status, 200);
  const result = await response.json() as import("@sciencediscovery/schema").RunnerResources;
  assert.equal(result.workspaceDisk?.path, resolve(root, "remote-workspaces"));
  assert.ok(result.workspaceDisk!.totalBytes > 0);
  assert.ok(result.availableCpuCores >= 1);
  assert.ok(result.allowedCpuIds.length >= 1);
  assert.ok(result.cpuCores >= result.availableCpuCores);
});

function bashForTest(): string | undefined {
  try {
    execFileSync("bash", ["--version"], { stdio: "ignore" });
    return "bash";
  } catch {
    return undefined;
  }
}

function pythonForTest(): string | undefined {
  for (const candidate of [process.env.SCIENCE_AGENT_PYTHON_PATH, process.env.PYTHON, "python3", "python"]) {
    if (!candidate?.trim()) continue;
    try {
      return execFileSync(candidate.trim(), ["-c", "import sys; print(sys.executable)"], {
        encoding: "utf8",
      }).trim();
    } catch {
      // Try the next candidate.
    }
  }
  return undefined;
}

/**
 * Poll a submitted NPU job until it leaves `queued` and `running`. The broker runs it as a separate
 * process, so the wait is a wall-clock deadline: a count of short polls ran out on a loaded host
 * while the job was still correct.
 */
async function settledNpuJob(origin: string, submitted: NpuJob): Promise<NpuJob> {
  return await waitUntil(async () => await (await fetch(`${origin}/npu/jobs/${submitted.id}?session_id=session-test`, {
    headers: { authorization: "Bearer runner-test-token" },
  })).json() as NpuJob, (job) => job.state !== "queued" && job.state !== "running", {
    intervalMs: 10,
    description: `NPU job ${submitted.id} finishing`,
    describe: (job) => `state ${job.state}`,
  });
}

function createNpuTestServer(runnerConfig: RunnerConfig, pythonPath: string) {
  const managedSitePackages = dirname(pythonPath);
  const broker = new HostNpuJobBroker({
    dataDir: runnerConfig.dataDir,
    enabled: runnerConfig.npuBrokerEnabled,
    maxOutputBytes: runnerConfig.maxOutputBytes,
    protenixScriptPath: runnerConfig.npuProtenixScriptPath,
    pythonPath: runnerConfig.npuPythonPath,
    resolveEnvironmentPython: (revisionId) => {
      assert.equal(revisionId, "test-npu-revision");
      return pythonPath;
    },
    resolveEnvironmentPythonPath: (revisionId) => {
      assert.equal(revisionId, "test-npu-revision");
      return managedSitePackages;
    },
    smokeScriptPath: runnerConfig.npuSmokeScriptPath,
    workloadConfigPath: runnerConfig.npuWorkloadConfigPath,
  });
  return createRunnerServer(runnerConfig, undefined, undefined, undefined, undefined, broker);
}

test("loadRunnerConfig resolves runtime data from the repository root", () => {
  const repositoryRoot = resolve(process.cwd(), ".tmp", "relocated-ScienceDiscovery");
  const loaded = loadRunnerConfig({}, repositoryRoot);
  assert.equal(loaded.bwrapPath, "bwrap");
  assert.equal(loaded.dataDir, resolve(repositoryRoot, ".sciencediscovery-data"));
  assert.equal(loaded.host, "127.0.0.1");
  assert.equal(loaded.port, 4311);
  assert.equal(loaded.execTimeoutMs, 0);
  assert.equal(loaded.maxWorkspaceBytes, 10_737_418_240);
  assert.equal(loaded.maxOutputBytes, 1_073_741_824);
  assert.equal(loaded.maxCpuCores, 0);
  assert.deepEqual(loaded.cpuCoreIds, []);
  assert.equal(loaded.npuBrokerEnabled, false);
  assert.equal(loadRunnerConfig({ SCIENCE_AGENT_MAX_CPU_CORES: "2" }).maxCpuCores, 2);
  assert.deepEqual(loadRunnerConfig({ SCIENCE_AGENT_CPU_CORE_IDS: "0-1,4" }).cpuCoreIds, [0, 1, 4]);
  assert.throws(() => loadRunnerConfig({ SCIENCE_AGENT_MAX_CPU_CORES: "-1" }), /non-negative integer/);
  assert.throws(() => loadRunnerConfig({ SCIENCE_AGENT_CPU_CORE_IDS: "0,,1" }), /empty range/);
  assert.throws(() => loadRunnerConfig({ SCIENCE_AGENT_MAX_CPU_CORES: "1", SCIENCE_AGENT_CPU_CORE_IDS: "0" }), /cannot both be set/);
  assert.equal(loadRunnerConfig({ SCIENCE_AGENT_NPU_BROKER: "1" }).npuBrokerEnabled, true);
  assert.equal(loadRunnerConfig({ SCIENCE_AGENT_EXEC_TIMEOUT_MS: "90000" }).execTimeoutMs, 90_000);
  assert.equal(loadRunnerConfig({ SCIENCE_AGENT_EXEC_TIMEOUT_MS: "0" }).execTimeoutMs, 0);
  assert.equal(loadRunnerConfig({ SCIENCE_AGENT_NPU_BROKER: "0" }).npuBrokerEnabled, false);
  assert.equal(loaded.scientificKernelIdleMs, 0);
  assert.equal(loadRunnerConfig({ SCIENCE_AGENT_MAX_WORKSPACE_BYTES: "0" }).maxWorkspaceBytes, 0);
  assert.equal(loadRunnerConfig({ SCIENCE_AGENT_MAX_OUTPUT_BYTES: "8000000" }).maxOutputBytes, 8_000_000);
  assert.throws(() => loadRunnerConfig({ SCIENCE_AGENT_KERNEL_IDLE_MS: "-1" }), /non-negative integer/);
  assert.throws(() => loadRunnerConfig({ SCIENCE_AGENT_MAX_WORKSPACE_BYTES: "-1" }), /non-negative integer/);
});

test("local Python package lookup discovers project-owned versioned directories", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `python-package-layout-${process.pid}-${Date.now()}`);
  const packageRoot = resolve(dataDir, "python-packages");
  await mkdir(resolve(packageRoot, "py3.12"), { recursive: true });
  await mkdir(resolve(packageRoot, "py3.14"), { recursive: true });
  await mkdir(resolve(packageRoot, "not-python"), { recursive: true });
  await writeFile(resolve(packageRoot, "py3.13"), "");
  context.after(() => rm(dataDir, { force: true, recursive: true }));

  assert.deepEqual(await localPythonPackageCandidatePaths(dataDir), [
    resolve(dataDir, "python-packages", "py3.14"),
    resolve(dataDir, "python-packages", "py3.12"),
    resolve(dataDir, "python-packages", "py3"),
    resolve(dataDir, "python-packages"),
  ]);
});

test("local Python package lookup falls back when no package root exists", async () => {
  const dataDir = resolve(process.cwd(), ".tmp", "missing-python-package-layout");
  assert.deepEqual(await localPythonPackageCandidatePaths(dataDir), [
    resolve(dataDir, "python-packages", "py3"),
    resolve(dataDir, "python-packages"),
  ]);
});

test("runner mounts discovered local Python package directory", async (context) => {
  const fixture = await workspaceFixture(context);
  const packageDir = resolve(fixture.dataDir, "python-packages", "py3.14");
  await mkdir(packageDir, { recursive: true });
  await writeFile(resolve(packageDir, "science_local_probe.py"), "VALUE = 'mounted-local-package'\n");

  const result = await executePython(config(fixture.dataDir), {
    agentId: "main",
    code: "import science_local_probe\nprint(science_local_probe.VALUE)",
    executionId: "execution-local-python-package",
    permissionEpoch: epoch(),
    workspaceRoot: fixture.workspaceRoot,
  });

  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /^mounted-local-package$/m);
});

test("runner starts but rejects execution when the sandbox binary is missing", async (context) => {
  const server = await startRunnerServer({
    ...config(resolve(process.cwd(), ".tmp", "missing-sandbox")),
    bwrapPath: resolve(process.cwd(), ".tmp", "does-not-exist", "bwrap"),
  });
  context.after(() => new Promise<void>(done => server.close(() => done())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const health = await fetch(`${origin}/health`, { headers: { authorization: "Bearer runner-test-token" } }).then(r => r.json()) as RunnerHealth;
  assert.equal(health.execution?.ready, false);
  assert.equal(health.execution?.reason, "dependency-unavailable");
  const execution = await fetch(`${origin}/execute`, { method: "POST", headers: { authorization: "Bearer runner-test-token" }, body: "{}" });
  assert.equal(execution.status, 503);
  assert.equal((await execution.json() as {code:string}).code, "EXECUTION_UNAVAILABLE");
});

test("runner reports incompatible bubblewrap without preventing startup", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `old-bwrap-${process.pid}-${Date.now()}`);
  const fakeBwrap = resolve(root, "bwrap");
  await mkdir(root, { recursive: true });
  await writeFile(fakeBwrap, "#!/bin/sh\necho 'usage: bwrap --unshare-all --unshare-user'\n");
  await chmod(fakeBwrap, 0o755);
  context.after(() => rm(root, { force: true, recursive: true }));
  const server = await startRunnerServer({
    ...config(resolve(root, "data")),
    bwrapPath: fakeBwrap,
  });
  context.after(() => new Promise<void>(done => server.close(() => done())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const health = await fetch(`${origin}/health`, { headers: { authorization: "Bearer runner-test-token" } }).then(r => r.json()) as RunnerHealth;
  assert.equal(health.execution?.reason, "incompatible");
  assert.match(health.execution?.detail ?? "", /--seccomp/);
});

/** Quote for a shell single-quoted string; bubblewrap messages contain apostrophes. */
function shellQuote(value: string): string {
  return `'${value.split("'").join(`'\\''`)}'`;
}

/**
 * A bubblewrap stand-in whose `--help` is `helpText` and which fails any launch
 * carrying one of `rejects` with that entry's message. Detection probes by
 * launching, so a stub that only omits an option from `--help` would not model
 * anything.
 */
async function bwrapRejecting(
  root: string,
  helpText: string,
  rejects: Array<{ argument: string; failure: string }>,
): Promise<string> {
  const fakeBwrap = resolve(root, "bwrap");
  await mkdir(root, { recursive: true });
  await writeFile(fakeBwrap, [
    "#!/bin/sh",
    'for candidate in "$@"; do',
    ...rejects.flatMap(({ argument, failure }) => [
      `  if [ "$candidate" = "${argument}" ]; then`,
      `    echo ${shellQuote(failure)} >&2`,
      "    exit 1",
      "  fi",
    ]),
    "done",
    `if [ "$1" = "--help" ]; then echo '${helpText}'; fi`,
    "exit 0",
    "",
  ].join("\n"));
  await chmod(fakeBwrap, 0o755);
  return fakeBwrap;
}

const BWRAP_HELP_WITHOUT_OPTION =
  "usage: bwrap --cap-drop --die-with-parent --new-session --seccomp --unshare-all --unshare-user";

/** Collect the operator-facing warning without letting it reach the test output. */
async function warningsFrom(action: () => Promise<void>): Promise<string> {
  const original = console.warn;
  const captured: string[] = [];
  console.warn = (...parts: unknown[]) => { captured.push(parts.join(" ")); };
  try {
    await action();
  } finally {
    console.warn = original;
  }
  return captured.join("\n");
}

test("runner starts without --disable-userns on old bubblewrap (< 0.8)", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `bwrap-06-${process.pid}-${Date.now()}`);
  const fakeBwrap = await bwrapRejecting(root, BWRAP_HELP_WITHOUT_OPTION, [
    { argument: "--disable-userns", failure: "bwrap: Unknown option --disable-userns" },
  ]);
  context.after(() => rm(root, { force: true, recursive: true }));
  let server!: Server;
  const warned = await warningsFrom(async () => {
    server = await startRunnerServer({ ...config(resolve(root, "data")), bwrapPath: fakeBwrap });
  });
  context.after(() => new Promise<void>((resolveClose) => { server.close(() => resolveClose()); }));
  assert.ok(server.listening);
  assert.match(warned, /does not support --disable-userns/);
  assert.match(warned, /Upgrade bubblewrap/);
});

test("runner starts and omits --disable-userns when /proc/sys is read-only", async (context) => {
  // LXC and container runtimes that mount /proc/sys read-only: bubblewrap
  // advertises the option but aborts when it writes user.max_user_namespaces.
  // Trusting --help here is what made every run_python / run_r / run_shell fail.
  const root = resolve(process.cwd(), ".tmp", `bwrap-ro-proc-${process.pid}-${Date.now()}`);
  const fakeBwrap = await bwrapRejecting(root, `${BWRAP_HELP_WITHOUT_OPTION} --disable-userns`, [
    {
      argument: "--disable-userns",
      failure: "bwrap: cannot open /proc/sys/user/max_user_namespaces: Read-only file system",
    },
  ]);
  context.after(() => rm(root, { force: true, recursive: true }));
  let server!: Server;
  const warned = await warningsFrom(async () => {
    server = await startRunnerServer({ ...config(resolve(root, "data")), bwrapPath: fakeBwrap });
  });
  context.after(() => new Promise<void>((resolveClose) => { server.close(() => resolveClose()); }));
  assert.ok(server.listening);
  assert.match(warned, /cannot use it here/);
  assert.match(warned, /max_user_namespaces: Read-only file system/);
  // The binary is fine, so telling an operator to upgrade would misdirect them.
  assert.ok(!/Upgrade bubblewrap/.test(warned));
  // The detection the runner just cached is the one executions read.
  assert.deepEqual(await sandboxLaunchProfile(fakeBwrap), { disableUserns: false, procMode: "new" });
  // Only the userns axis degraded; /proc must not have been touched.
  assert.ok(!/fresh \/proc/.test(warned));
});

test("runner starts and binds /proc when a fresh procfs is refused", async (context) => {
  // Docker's default readonlyPaths/maskedPaths, i.e. Compose without
  // systempaths=unconfined: the kernel refuses a new procfs in the sandbox's
  // own pid namespace, which would otherwise abort every execution.
  const root = resolve(process.cwd(), ".tmp", `bwrap-proc-eperm-${process.pid}-${Date.now()}`);
  const fakeBwrap = await bwrapRejecting(root, `${BWRAP_HELP_WITHOUT_OPTION} --disable-userns`, [
    { argument: "--proc", failure: "bwrap: Can't mount proc on /newroot/proc: Operation not permitted" },
  ]);
  context.after(() => rm(root, { force: true, recursive: true }));
  let server!: Server;
  const warned = await warningsFrom(async () => {
    server = await startRunnerServer({ ...config(resolve(root, "data")), bwrapPath: fakeBwrap });
  });
  context.after(() => new Promise<void>((resolveClose) => { server.close(() => resolveClose()); }));
  assert.ok(server.listening);
  assert.match(warned, /cannot mount a fresh \/proc/);
  assert.match(warned, /--ro-bind \/proc \/proc/);
  assert.match(warned, /systempaths=unconfined/);
  // The /proc fallback must not drag --disable-userns down with it.
  assert.deepEqual(await sandboxLaunchProfile(fakeBwrap), { disableUserns: true, procMode: "bind" });
  assert.ok(!/does not support --disable-userns/.test(warned));
});

test("runner reports an unusable sandbox instead of claiming executions still run", async (context) => {
  // A host that cannot build any sandbox (no unprivileged user namespaces).
  // `disableUserns` is false here too, so reporting that degradation would name
  // the wrong cause and promise executions that will in fact all fail.
  const root = resolve(process.cwd(), ".tmp", `bwrap-unusable-${process.pid}-${Date.now()}`);
  const fakeBwrap = resolve(root, "bwrap");
  await mkdir(root, { recursive: true });
  await writeFile(fakeBwrap, [
    "#!/bin/sh",
    `if [ "$1" = "--help" ]; then echo '${BWRAP_HELP_WITHOUT_OPTION} --disable-userns'; exit 0; fi`,
    "echo 'bwrap: No permissions to creating new namespace' >&2",
    "exit 1",
    "",
  ].join("\n"));
  await chmod(fakeBwrap, 0o755);
  context.after(() => rm(root, { force: true, recursive: true }));

  let server!: Server;
  const warned = await warningsFrom(async () => {
    server = await startRunnerServer({ ...config(resolve(root, "data")), bwrapPath: fakeBwrap });
  });
  context.after(() => new Promise<void>((resolveClose) => { server.close(() => resolveClose()); }));

  // Startup still succeeds: the Desktop client and control API stay up, as before.
  assert.ok(server.listening);
  assert.match(warned, /could not build a sandbox/);
  assert.match(warned, /cannot create a sandbox on this host/);
  assert.match(warned, /run_python and run_shell will fail/);
  assert.match(warned, /No permissions to creating new namespace/);
  // Neither degradation may be reported: both promise working executions.
  assert.ok(!/executions still run/.test(warned));
  assert.ok(!/supports --disable-userns but cannot use it here/.test(warned));
  assert.ok(!/does not support --disable-userns/.test(warned));
  assert.ok(!/cannot mount a fresh \/proc/.test(warned));
});

test("runner health remains available while Python base bootstraps in the background", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `runner-background-bootstrap-${process.pid}-${Date.now()}`);
  const provisionerPath = resolve(root, "micromamba");
  await mkdir(root, { recursive: true });
  await writeFile(provisionerPath, "#!/bin/sh\nexit 0\n");
  await chmod(provisionerPath, 0o755);
  context.after(() => rm(root, { force: true, recursive: true }));
  let releaseCreate!: () => void;
  const createGate = new Promise<void>((resolveGate) => { releaseCreate = resolveGate; });
  const store = new EnvironmentStore({
    allowedChannels: ["conda-forge"],
    enabled: true,
    provisionerPath,
    root: resolve(root, "scientific-envs"),
    runnerVersion: "test",
  }, async (_path, arguments_) => {
    if (arguments_[1] === "-c") return "[]";
    const prefixIndex = arguments_.indexOf("--prefix");
    const prefix = prefixIndex >= 0 ? arguments_[prefixIndex + 1]! : "";
    if (arguments_[1] === "create") {
      await createGate;
      await mkdir(resolve(prefix, "bin"), { recursive: true });
      await writeFile(resolve(prefix, "bin", "python"), "test");
      await chmod(resolve(prefix, "bin", "python"), 0o755);
      return "";
    }
    if (arguments_[1] === "list") {
      return JSON.stringify([{ build_string: "test_0", name: "python", version: "3.12" }]);
    }
    throw new Error(`Unexpected provisioner command: ${arguments_[1]}`);
  });
  await store.initialize();
  const server = createRunnerServer({ ...config(root), scientificEnvsEnabled: true }, store);
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => server.close(() => resolveClose())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  assert.equal(store.startManagedEnvironmentSetup().state, "installing");
  const health = await fetch(`${origin}/health`);
  assert.equal(health.status, 200);
  const installing = await fetch(`${origin}/environment-setup`, {
    headers: { authorization: "Bearer runner-test-token" },
  });
  assert.equal((await installing.json() as { state: string }).state, "installing");

  releaseCreate();
  await store.setupManagedEnvironments();
  const ready = await fetch(`${origin}/environment-setup`, {
    headers: { authorization: "Bearer runner-test-token" },
  });
  assert.equal((await ready.json() as { state: string }).state, "ready");
  assert.deepEqual(store.list().map((environment) => environment.id), ["starter-python"]);
});

async function workspaceFixture(context: { after: (callback: () => Promise<void>) => void }, beforeRemove?: () => Promise<void>) {
  const dataDir = resolve(process.cwd(), ".tmp", `runner-${Date.now()}-${process.pid}-${Math.random()}`);
  const workspaceRoot = resolve(dataDir, "projects", "project", "sessions", "session", "workspace");
  await mkdir(workspaceRoot, { recursive: true });
  context.after(async () => { await beforeRemove?.(); await rm(dataDir, { force: true, recursive: true }); });
  return { dataDir, workspaceRoot };
}

function signedExecutionInit(token: string, value: unknown, timestamp = Date.now().toString()): RequestInit {
  const body = JSON.stringify(value);
  return {
    body,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      [EXECUTION_SIGNATURE_HEADER]: createExecutionSignature(token, timestamp, body),
      [EXECUTION_TIMESTAMP_HEADER]: timestamp,
    },
    method: "POST",
  };
}

test("bubblewrap runner exposes only the workspace and denies network", async (context) => {
  const fixture = await workspaceFixture(context);
  const result = await executePython(config(fixture.dataDir), {
    agentId: "main",
    code: [
      "import socket",
      "import ctypes",
      "import os",
      "from pathlib import Path",
      "Path('result.txt').write_text('isolated')",
      "passwd_entries = Path('/etc/passwd').read_text().splitlines()",
      "identity = passwd_entries[0].split(':')",
      "print(f'identity_entries={len(passwd_entries)}')",
      "print(f'identity_matches={identity[2] == str(os.getuid()) and identity[3] == str(os.getgid())}')",
      "print(f'identity_home={identity[5]}')",
      "libc = ctypes.CDLL(None, use_errno=True)",
      "print(f'no_new_privs={libc.prctl(39, 0, 0, 0, 0)}')",
      "ctypes.set_errno(0)",
      "print(f'unshare={libc.syscall(272, 0)}:{ctypes.get_errno()}')",
      "try:",
      "    socket.create_connection(('1.1.1.1', 53), timeout=0.2)",
      "    print('network=available')",
      "except OSError:",
      "    print('network=denied')",
    ].join("\n"),
    executionId: "execution-isolation",
    permissionEpoch: epoch(),
    workspaceRoot: fixture.workspaceRoot,
  });

  assert.equal(result.exitCode, 0);
  assert.equal(result.sandbox, "bubblewrap");
  assert.equal(result.cgroupMode, RESOURCE_LIMIT_MODE);
  assert.equal(result.networkPolicy, "none");
  assert.match(result.stdout, /identity_entries=1/);
  assert.match(result.stdout, /identity_matches=True/);
  assert.match(result.stdout, /identity_home=\/tmp/);
  assert.match(result.stdout, /no_new_privs=1/);
  assert.match(result.stdout, /unshare=-1:1/);
  assert.match(result.stdout, /network=denied/);
  assert.deepEqual(result.createdFiles, ["result.txt"]);
  assert.equal(await readFile(resolve(fixture.workspaceRoot, "result.txt"), "utf8"), "isolated");
});

test("bubblewrap runner can read but not write the parent workspace mount", async (context) => {
  const fixture = await workspaceFixture(context);
  const parentWorkspaceRoot = fixture.workspaceRoot;
  const privateWorkspaceRoot = resolve(parentWorkspaceRoot, "subagents", "subagent-1");
  await mkdir(resolve(parentWorkspaceRoot, "final"), { recursive: true });
  await mkdir(privateWorkspaceRoot, { recursive: true });
  await writeFile(resolve(parentWorkspaceRoot, "final/summary.md"), "parent\n");

  const result = await executePython(config(fixture.dataDir), {
    agentId: "subagent:subagent-1",
    code: [
      "from pathlib import Path",
      "print(Path('/workspace/final/summary.md').read_text().strip())",
      "try:",
      "    Path('/workspace/final/new.txt').write_text('nope')",
      "    print('parent_write=allowed')",
      "except OSError:",
      "    print('parent_write=denied')",
      "Path('result.txt').write_text('private')",
    ].join("\n"),
    executionId: "execution-parent-ro",
    permissionEpoch: epoch(),
    readOnlyWorkspaceRoot: parentWorkspaceRoot,
    workspaceRoot: privateWorkspaceRoot,
  });

  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /^parent$/m);
  assert.match(result.stdout, /^parent_write=denied$/m);
  assert.equal(await readFile(resolve(privateWorkspaceRoot, "result.txt"), "utf8"), "private");
  await assert.rejects(readFile(resolve(parentWorkspaceRoot, "final/new.txt")));
});

test("bubblewrap runner starts with complete read-only Skill packages and a writable extension root", async (context) => {
  const fixture = await workspaceFixture(context);
  const skillPackagesRoot = resolve(dirname(fixture.workspaceRoot), "skill-snapshots", "run-1");
  const packageRoot = resolve(skillPackagesRoot, "selected-skill");
  await Promise.all([
    mkdir(resolve(packageRoot, "scripts"), { recursive: true }),
    mkdir(resolve(packageRoot, "references"), { recursive: true }),
  ]);
  await writeFile(resolve(packageRoot, "SKILL.md"), "Frozen instructions\n");
  await writeFile(resolve(packageRoot, "references", "guide.md"), "Frozen guide\n");
  await writeFile(resolve(packageRoot, "scripts", "not-auto.py"), "open('/workspace/auto-run.txt', 'w').write('bad')\n");

  const result = await executePython(config(fixture.dataDir), {
    agentId: "main",
    code: [
      "import os",
      "from pathlib import Path",
      "skills = Path(os.environ['SCIENCEDISCOVERY_SKILLS_DIR'])",
      "extensions = Path(os.environ['SCIENCEDISCOVERY_SKILL_EXTENSIONS_DIR'])",
      "print((skills / 'selected-skill/SKILL.md').read_text().strip())",
      "print((skills / 'selected-skill/references/guide.md').read_text().strip())",
      "try:",
      "    (skills / 'selected-skill/SKILL.md').write_text('changed')",
      "    print('skill_write=allowed')",
      "except OSError:",
      "    print('skill_write=denied')",
      "try:",
      "    (skills / 'selected-skill/scripts/not-auto.py').unlink()",
      "    print('skill_delete=allowed')",
      "except OSError:",
      "    print('skill_delete=denied')",
      "(extensions / 'proposal.txt').write_text('future')",
      "print('extension_write=ok')",
    ].join("\n"),
    executionId: "execution-skill-packages",
    permissionEpoch: epoch(),
    skillPackagesRoot,
    workspaceRoot: fixture.workspaceRoot,
  });

  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /^Frozen instructions$/m);
  assert.match(result.stdout, /^Frozen guide$/m);
  assert.match(result.stdout, /^skill_write=denied$/m);
  assert.match(result.stdout, /^skill_delete=denied$/m);
  assert.match(result.stdout, /^extension_write=ok$/m);
  await assert.rejects(readFile(resolve(fixture.workspaceRoot, "auto-run.txt")), /ENOENT/);
  assert.equal(
    await readFile(resolve(fixture.workspaceRoot, ".sciencediscovery", "skill-extensions", "proposal.txt"), "utf8"),
    "future",
  );
  assert.equal(await readFile(resolve(packageRoot, "SKILL.md"), "utf8"), "Frozen instructions\n");
});

test("a shell execution runs a script out of the mounted package and keeps its exit code", async (context) => {
  const fixture = await workspaceFixture(context);
  const skillPackagesRoot = resolve(dirname(fixture.workspaceRoot), "skill-snapshots", "run-shell");
  await mkdir(resolve(skillPackagesRoot, "selected-skill", "scripts"), { recursive: true });
  await writeFile(resolve(skillPackagesRoot, "selected-skill", "SKILL.md"), "Frozen instructions\n");
  // Frozen files are read-only and carry no mode, so a packaged script is run
  // through its interpreter — never read out and re-evaluated by the model.
  await writeFile(
    resolve(skillPackagesRoot, "selected-skill", "scripts", "check.sh"),
    "printf 'checked %s\\n' \"$1\"\nexit 7\n",
    { mode: 0o444 },
  );

  const result = await executeShell(config(fixture.dataDir), {
    agentId: "main",
    code: 'sh "$SCIENCEDISCOVERY_SKILLS_DIR/selected-skill/scripts/check.sh" sample',
    executionId: "execution-skill-script",
    permissionEpoch: epoch(),
    skillPackagesRoot,
    workspaceRoot: fixture.workspaceRoot,
  });

  assert.equal(result.exitCode, 7);
  assert.match(result.stdout, /^checked sample$/m);
});

test("runner rejects workspaces outside its configured projects root", async (context) => {
  const fixture = await workspaceFixture(context);
  await assert.rejects(
    executePython(config(fixture.dataDir), {
      agentId: "main",
      code: "print('no')",
      executionId: "execution-outside",
      permissionEpoch: epoch(),
        workspaceRoot: resolve(fixture.dataDir, "outside"),
    }),
    /inside the configured projects directory|ENOENT/,
  );
});

test("per-request Runner timeout overrides the unlimited process default with an explicit duration", async (context) => {
  const fixture = await workspaceFixture(context);
  await assert.rejects(
    executePython({ ...config(fixture.dataDir), execTimeoutMs: 0 }, {
      agentId: "main",
      code: "import time\ntime.sleep(1)",
      executionId: "execution-short-timeout",
      executionTimeoutMs: 25,
      permissionEpoch: epoch(),
      workspaceRoot: fixture.workspaceRoot,
    }),
    /Python execution timed out after 25 ms/,
  );
});

test("runner allows files larger than the former 16 MiB per-file quota", async (context) => {
  const fixture = await workspaceFixture(context);
  const result = await executePython(config(fixture.dataDir), {
    agentId: "main",
    code: "from pathlib import Path\nPath('big.bin').write_bytes(b'x' * 17_000_000)",
    executionId: "execution-large-file-ok",
    permissionEpoch: epoch(),
    workspaceRoot: fixture.workspaceRoot,
  });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.createdFiles, ["big.bin"]);
});

test("runner truncates oversized execution output instead of failing", async (context) => {
  const fixture = await workspaceFixture(context);
  const result = await executePython({
    ...config(fixture.dataDir),
    maxOutputBytes: 2_000,
  }, {
    agentId: "main",
    code: "print('x' * 5000)",
    executionId: "execution-output-truncate",
    permissionEpoch: epoch(),
    workspaceRoot: fixture.workspaceRoot,
  });
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /output truncated/);
  assert.ok(Buffer.byteLength(result.stdout) <= 2_000);
});

test("runner enforces a finite workspace total quota", async (context) => {
  const fixture = await workspaceFixture(context);
  await assert.rejects(executePython({
    ...config(fixture.dataDir),
    maxWorkspaceBytes: 1_000,
  }, {
    agentId: "main",
    code: "from pathlib import Path\nPath('too-big.bin').write_bytes(b'x' * 50_000)",
    executionId: "execution-workspace-limit",
    permissionEpoch: epoch(),
    workspaceRoot: fixture.workspaceRoot,
  }), /byte execution quota/);
});

test("runner HTTP service requires its internal token", async (context) => {
  const fixture = await workspaceFixture(context);
  const server = createRunnerServer(config(fixture.dataDir));
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => server.close(() => resolveClose())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const unauthorized = await fetch(`${origin}/execute`, {
    body: "{}",
    headers: { "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(unauthorized.status, 401);

  const health = await (await fetch(`${origin}/health`, { headers: { authorization: "Bearer runner-test-token" } })).json() as RunnerHealth;
  assert.equal(health.status, "ok");
  assert.equal(health.sandbox, "bubblewrap");
  assert.equal(health.cgroupMode, RESOURCE_LIMIT_MODE);
  assert.equal(health.cgroupDelegated, false);
  assert.equal(health.executionTimeoutMs, 60_000);
  assert.equal(health.maxFileBytes, 0);
  assert.equal(health.maxWorkspaceBytes, 10_737_418_240);
  assert.equal(health.maxOutputBytes, 1_073_741_824);
  assert.equal(health.npuBroker.enabled, true);
  assert.equal(health.npuBroker.workloads.some((workload) => workload.id === "npu.smoke_test"), true);
  assert.deepEqual(health.npuBroker.workloads.map((workload) => workload.id), [
    "npu.smoke_test",
    "antibody.protenix.v1",
  ]);
  assert.equal(health.npuBroker.workloads.some((workload) => workload.id === "antibody.pipeline.v1"), false);
});

test("workspace validation accepts remote roots without local projects and rejects escapes", async (context) => {
  const dataDir = await mkdtemp(resolve(process.cwd(), ".tmp", "remote-validation-"));
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const root = resolve(dataDir, "remote-workspaces", "project", "session");
  await mkdir(root, { recursive: true });
  assert.equal(await validatedWorkspace(dataDir, root), root);
  const outside = resolve(dataDir, "scientific-envs");
  await mkdir(outside);
  await symlink(outside, resolve(root, "escape"));
  await assert.rejects(validatedWorkspace(dataDir, resolve(root, "escape")), /workspace must be inside/i);
  await assert.rejects(validatedWorkspace(dataDir, outside), /workspace must be inside/i);
  const local = resolve(dataDir, "projects", "project", "workspace");
  await mkdir(local, { recursive: true });
  assert.equal(await validatedWorkspace(dataDir, local), local);
});

test("managed Shell HTTP submission detaches, exposes incremental logs, queues writers and cancels without a second Shell", async (context) => {
  const { dataDir, workspaceRoot } = await workspaceFixture(context);
  const server = createRunnerServer(config(dataDir));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  context.after(() => new Promise<void>((done) => server.close(() => done())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const headers = { authorization: "Bearer runner-test-token" };
  const owner = new URLSearchParams({ sessionId: epoch().sessionId, agentId: "main" });
  const get = async (id: string) => (await fetch(`${origin}/shell-executions/${id}?${owner}`, { headers })).json() as Promise<import("@sciencediscovery/schema").ManagedExecution>;
  const waitFor = async (check: () => Promise<boolean>) => {
    const deadline = Date.now() + 8000;
    while (!await check()) {
      if (Date.now() > deadline) throw new Error("Managed execution did not reach expected state");
      await new Promise((done) => setTimeout(done, 10));
    }
  };
  const first = await fetch(`${origin}/shell-executions`, signedExecutionInit("runner-test-token", {
    // 0 leaves only the Runner's 60s bound in effect, so returning the HTTP
    // response early must not kill the job.
    agentId: "main", executionId: "managed-first", workspaceRoot, permissionEpoch: epoch(), executionTimeoutMs: 0,
    code: "printf 'training-started\\n'; while :; do sleep 1; done",
  }));
  assert.equal(first.status, 202, await first.text());
  await waitFor(async () => {
    const page = await (await fetch(`${origin}/shell-executions/managed-first/logs?${owner}`, { headers })).json() as import("@sciencediscovery/schema").ExecutionLogPage;
    return page.chunks.some((chunk: { text: string }) => chunk.text.includes("training-started"));
  });
  assert.equal((await get("managed-first")).state, "running", "HTTP return and a short wait budget must not kill the job");
  const second = await fetch(`${origin}/shell-executions`, signedExecutionInit("runner-test-token", {
    agentId: "main", executionId: "managed-second", workspaceRoot, permissionEpoch: epoch(), code: "echo after-cancel > done.txt",
  }));
  assert.equal(second.status, 202);
  assert.equal((await get("managed-second")).state, "queued");
  const denied = await fetch(`${origin}/shell-executions/managed-first?sessionId=another&agentId=main`, { headers });
  assert.equal(denied.status, 404);
  await fetch(`${origin}/shell-executions/managed-first/cancel?${owner}`, { method: "POST", headers });
  await waitFor(async () => (await get("managed-first")).state === "cancelled");
  await waitFor(async () => (await get("managed-second")).state === "completed");
  assert.ok((await get("managed-first")).version);
  assert.equal(await readFile(resolve(workspaceRoot, "done.txt"), "utf8"), "after-cancel\n");
  const replay = await fetch(`${origin}/shell-executions`, signedExecutionInit("runner-test-token", {
    agentId: "main", executionId: "managed-second", workspaceRoot, permissionEpoch: epoch(), code: "echo replay",
  }));
  assert.equal(replay.status, 409);
  assert.equal((await replay.json() as { code: string }).code, "EXECUTION_ID_CONFLICT");
});

test("managed Shell HTTP submission enforces the request's Execution timeout when the Runner has none", async (context) => {
  const { dataDir, workspaceRoot } = await workspaceFixture(context);
  // Settings > Timeouts > Execution timeout is persisted as runnerExecTimeoutMs
  // and the API relays it as executionTimeoutMs. The Runner env default is
  // unlimited, so discarding the request's bound let `sleep 10` run to the end.
  const server = createRunnerServer({ ...config(dataDir), execTimeoutMs: 0 });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  context.after(() => new Promise<void>((done) => server.close(() => done())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const headers = { authorization: "Bearer runner-test-token" };
  const owner = new URLSearchParams({ sessionId: epoch().sessionId, agentId: "main" });
  const get = async () => (await fetch(`${origin}/shell-executions/managed-request-timeout?${owner}`, { headers }))
    .json() as Promise<import("@sciencediscovery/schema").ManagedExecution>;

  const submitted = await fetch(`${origin}/shell-executions`, signedExecutionInit("runner-test-token", {
    agentId: "main", executionId: "managed-request-timeout", workspaceRoot, permissionEpoch: epoch(),
    executionTimeoutMs: 5_000, code: "sleep 10; echo finished",
  }));
  assert.equal(submitted.status, 202, await submitted.text());

  // Wait past the payload's natural 10s lifetime: before the fix the execution
  // completes and echoes `finished` instead of failing at the 5s bound.
  let execution = await get();
  const deadline = Date.now() + 20_000;
  while (execution.state !== "failed" && execution.state !== "completed" && Date.now() < deadline) {
    await new Promise((done) => setTimeout(done, 20));
    execution = await get();
  }
  assert.equal(execution.state, "failed");
  assert.match(execution.error ?? "", /Shell execution timed out after 5000 ms/);
  const logs = await (await fetch(`${origin}/shell-executions/managed-request-timeout/logs?${owner}`, { headers }))
    .json() as import("@sciencediscovery/schema").ExecutionLogPage;
  assert.equal(logs.chunks.some((chunk: { text: string }) => chunk.text.includes("finished")), false,
    "the command must be terminated before its final output");
});

test("an unavailable managed Shell accepts the managed request and records a deterministic pre-admission failure", async (context) => {
  const { dataDir, workspaceRoot } = await workspaceFixture(context);
  const unavailableReason = "Managed Bash is missing required utilities: head";
  context.mock.method(RunnerReadiness.prototype, "get", async () => ({
    instanceId: "mock-readiness", checkedAt: new Date().toISOString(), sandbox: "bubblewrap",
    dependencyAvailable: true, sandboxUsable: true, ready: true, reason: "ready",
    shell: { available: false, name: "bash", utilities: [], unavailableReason },
  }));
  const server = createRunnerServer({ ...config(dataDir), npuBrokerEnabled: false });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  context.after(() => new Promise<void>((done) => server.close(() => done())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const headers = { authorization: "Bearer runner-test-token" };
  const input = { agentId: "main", executionId: "shell-gap", workspaceRoot, permissionEpoch: epoch(), code: "echo never" };
  const submitted = await fetch(`${origin}/shell-executions`, signedExecutionInit("runner-test-token", input));
  // A 503 here would be indistinguishable from a lost submission, so the API
  // would file an unverified outcome and block the workspace.
  const submittedBody = await submitted.text();
  assert.equal(submitted.status, 202, submittedBody);
  const owner = new URLSearchParams({ sessionId: input.permissionEpoch.sessionId, agentId: input.agentId });
  let execution = JSON.parse(submittedBody) as import("@sciencediscovery/schema").ManagedExecution;
  const deadline = Date.now() + 8_000;
  while (execution.state !== "failed" && Date.now() < deadline) {
    await new Promise((done) => setTimeout(done, 10));
    execution = await fetch(`${origin}/shell-executions/shell-gap?${owner}`, { headers })
      .then((response) => response.json()) as typeof execution;
  }
  assert.equal(execution.state, "failed", "the accepted request settles deterministically");
  assert.equal(execution.error, unavailableReason);
  assert.equal(execution.startedAt, undefined, "no process started, so no start time is recorded");
  assert.equal(execution.result, undefined, "no execution result is fabricated");
  assert.equal(execution.version, undefined);
  assert.equal(execution.evidence?.terminationReason, "not_started");
  // The synchronous route has no execution record to settle and keeps failing closed.
  const synchronous = await fetch(`${origin}/execute-shell`, signedExecutionInit("runner-test-token", { ...input, executionId: "sync-gap" }));
  assert.equal(synchronous.status, 503);
  const body = await synchronous.json() as { code: string; error: string };
  assert.equal(body.code, "EXECUTION_UNAVAILABLE");
  assert.equal(body.error, unavailableReason);
});

test("remote workspace executes signed Shell and Python without a local projects tree", async (context) => {
  const dataDir = await mkdtemp(resolve(process.cwd(), ".tmp", "remote-execution-"));
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const server = createRunnerServer(config(dataDir));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  context.after(() => new Promise<void>((done) => server.close(() => done())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const headers = { authorization: "Bearer runner-test-token" };
  for (const agentId of ["main", "subagent:child"]) {
    const runnerWorkspaceKey = agentId === "main" ? "project/session" : "project/session/agents/child";
    for (const kernelMode of ["ephemeral", "persistent"] as const) {
      const result = await fetch(`${origin}/execute-shell`, signedExecutionInit("runner-test-token", {
        agentId, executionId: `${agentId}-${kernelMode}`, kernelMode, runnerWorkspaceKey,
        workspaceRoot: "/nonexistent/control/workspace", permissionEpoch: epoch(),
        code: "printf remote-shell > shell.txt; cat shell.txt",
      }));
      const body = await result.json() as ShellExecutionResult;
      if (kernelMode === "persistent") {
        assert.equal(result.status, 400);
        assert.match(JSON.stringify(body), /persistent runtimes are no longer supported/);
        continue;
      }
      assert.equal(result.status, 200, JSON.stringify(body));
      assert.equal(body.exitCode, 0, body.stderr);
      assert.equal(body.sandbox, "bubblewrap");
      assert.match(body.stdout, /remote-shell/);
    }
    const result = await fetch(`${origin}/execute`, signedExecutionInit("runner-test-token", {
      agentId, executionId: `${agentId}-python`, runnerWorkspaceKey,
      workspaceRoot: "/nonexistent/control/workspace", permissionEpoch: epoch(),
      code: "from pathlib import Path; print(Path('shell.txt').read_text()); Path('python.txt').write_text('ok')",
    }));
    const body = await result.json() as PythonExecutionResult;
    assert.equal(result.status, 200, JSON.stringify(body));
    assert.equal(body.exitCode, 0, body.stderr);
    assert.match(body.stdout, /remote-shell/);
    await fetch(`${origin}/kernels/teardown`, { method: "POST", headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "session-test", reason: "test complete" }) });
  }
  await assert.rejects(stat(resolve(dataDir, "projects")), { code: "ENOENT" });
  const outside = resolve(dataDir, "outside");
  await mkdir(outside);
  await symlink(outside, resolve(dataDir, "remote-workspaces", "escape"));
  const escaped = await fetch(`${origin}/remote-workspace/files?workspace=escape/child`, { headers });
  assert.equal(escaped.status, 400);
  await assert.rejects(stat(resolve(outside, "child")), { code: "ENOENT" });
});

test("remote wheel installation resolves the Runner workspace key instead of a control host path", async (context) => {
  const dataDir = await mkdtemp(resolve(process.cwd(), ".tmp", "remote-wheel-"));
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  let installedRoot: string | undefined;
  let proxyScopes = 0;
  const store = {
    list: () => [],
    getEnvironment: () => undefined,
    withNetworkProxy<T>(proxy: Parameters<EnvironmentStore["withNetworkProxy"]>[0], action: () => T): T {
      assert.deepEqual(proxy, { mode: "direct" });
      proxyScopes++;
      return action();
    },
    install: async (_id: string, packages: string[], _channels: string[], _manager: string, workspaceRoot: string) => {
      installedRoot = workspaceRoot;
      assert.equal(await readFile(resolve(workspaceRoot, packages[0]!), "utf8"), "explicitly transferred");
      return { id: "rev-remote" };
    },
  } as unknown as EnvironmentStore;
  const server = createRunnerServer(config(dataDir), store);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  context.after(() => new Promise<void>((done) => server.close(() => done())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const headers = { authorization: "Bearer runner-test-token", "content-type": "application/json" };
  const upload = await fetch(`${origin}/remote-workspace/file?workspace=project/session/agents/child&path=wheels/pkg.whl`, {
    method: "PUT", headers, body: "explicitly transferred",
  });
  assert.equal(upload.status, 201);
  const installed = await fetch(`${origin}/environments/task-test/install`, {
    method: "POST", headers, body: JSON.stringify({
      runnerWorkspaceKey: "project/session/agents/child", workspaceRoot: "/control/host/path",
      networkProxy: { mode: "direct" },
      manager: "pip", packages: ["wheels/pkg.whl"],
    }),
  });
  assert.equal(installed.status, 201, await installed.text());
  assert.equal(installedRoot, resolve(dataDir, "remote-workspaces", "project/session/agents/child"));
  assert.equal(proxyScopes, 1, "installation must run inside the requested proxy scope");
  const escaped = await fetch(`${origin}/environments/task-test/install`, {
    method: "POST", headers, body: JSON.stringify({ runnerWorkspaceKey: "../escape", packages: ["pkg.whl"], manager: "pip" }),
  });
  assert.equal(escaped.status, 400);
});

async function managedWheelServerFixture(context: { after: (callback: () => Promise<void>) => void }) {
  const dataDir = resolve(process.cwd(), ".tmp", `runner-managed-${Date.now()}-${process.pid}-${Math.random()}`);
  const provisionerPath = resolve(dataDir, "micromamba");
  await mkdir(dataDir, { recursive: true });
  await writeFile(provisionerPath, "#!/bin/sh\nexit 0\n");
  await chmod(provisionerPath, 0o755);
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  const pipInstalled = new Map<string, Array<{ installer: string; name: string; version: string }>>();
  const executor: ProvisionerExecutor = async (actualProvisionerPath, arguments_) => {
    if (actualProvisionerPath !== provisionerPath) {
      const prefix = dirname(dirname(actualProvisionerPath));
      if (arguments_.includes("import socks")) return "";
      if (arguments_.some((argument) => argument.startsWith("import importlib.metadata as m,json"))) {
        return JSON.stringify(pipInstalled.get(prefix) ?? []);
      }
      if (arguments_.includes("pip") && arguments_.includes("install")) {
        const index = Math.max(arguments_.indexOf("--index-url"), arguments_.indexOf("--find-links"));
        const packages = arguments_.slice(index + 2).map((value) => {
          const [name, version = "1.0"] = value.endsWith(".whl") ? basename(value).split("-") : value.split("==");
          return { installer: "pip", name: name!, version };
        });
        pipInstalled.set(prefix, [...(pipInstalled.get(prefix) ?? []), ...packages]);
      }
      return "";
    }
    const command = arguments_[1];
    const prefix = arguments_[arguments_.indexOf("--prefix") + 1] ?? "";
    if (command === "create") {
      await mkdir(resolve(prefix, "bin"), { recursive: true });
      await writeFile(resolve(prefix, "bin", "python"), "test python");
      await writeFile(resolve(prefix, "bin", "R"), "test R");
      await chmod(resolve(prefix, "bin", "python"), 0o755);
      await chmod(resolve(prefix, "bin", "R"), 0o755);
      return "";
    }
    if (command === "install" || command === "remove") return "";
    if (command === "list") {
      return JSON.stringify([{ build_string: "test_0", name: "python", version: "3.12" }]);
    }
    throw new Error(`Unexpected provisioner command: ${command}`);
  };
  const storeRoot = resolve(dataDir, "scientific-envs");
  const store = new EnvironmentStore({
    allowedChannels: ["conda-forge"],
    enabled: true,
    provisionerPath,
    root: storeRoot,
    runnerVersion: "test",
  }, executor);
  await store.initialize();
  await store.setupManagedEnvironments();
  const environment = await store.createTask("wheel-task", "python");
  const server = createRunnerServer({ ...config(dataDir), scientificEnvsEnabled: true }, store);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  context.after(() => new Promise<void>((done) => server.close(() => done())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const headers = { authorization: "Bearer runner-test-token", "content-type": "application/json" };
  return { dataDir, environment, headers, origin, storeRoot };
}

test("Runner install accepts an authorized external workspace root and safely copies local wheels", async (context) => {
  const fixture = await managedWheelServerFixture(context);
  const workspaceBase = await mkdtemp(resolve(process.cwd(), ".tmp", "runner-external-workspace-"));
  context.after(() => rm(workspaceBase, { force: true, recursive: true }));
  const externalRoot = resolve(workspaceBase, "project");
  const otherRoot = resolve(workspaceBase, "other");
  const relativeWheel = "wheels/example_pkg-1.2.3-py3-none-any.whl";
  const wheelBytes = Buffer.from("external wheel bytes");
  await mkdir(resolve(externalRoot, "wheels"), { recursive: true });
  await mkdir(otherRoot, { recursive: true });
  await writeFile(resolve(externalRoot, relativeWheel), wheelBytes);
  await writeFile(resolve(workspaceBase, "outside_pkg-1.0-py3-none-any.whl"), "outside wheel");
  const install = (body: Record<string, unknown>) => fetch(
    `${fixture.origin}/environments/${encodeURIComponent(fixture.environment.id)}/install`,
    { body: JSON.stringify(body), headers: fixture.headers, method: "POST" },
  );

  const ungranted = await install({ manager: "pip", packages: ["numpy"], workspaceRoot: externalRoot });
  assert.equal(ungranted.status, 400);
  const ungrantedBody = await ungranted.json() as { code?: string; error?: string };
  assert.equal(ungrantedBody.code, "ENVIRONMENT_WORKSPACE_INVALID");
  assert.match(ungrantedBody.error ?? "", /workspace must be inside/u);

  const mismatched = await install({
    manager: "pip",
    packages: ["numpy"],
    workspaceExternalRoot: otherRoot,
    workspaceRoot: externalRoot,
  });
  assert.equal(mismatched.status, 400);
  assert.equal((await mismatched.json() as { code?: string }).code, "ENVIRONMENT_WORKSPACE_INVALID");

  const bothRoots = await install({
    manager: "pip",
    packages: ["numpy"],
    runnerWorkspaceKey: "project/session/agents/child",
    workspaceExternalRoot: externalRoot,
    workspaceRoot: externalRoot,
  });
  assert.equal(bothRoots.status, 400);
  assert.equal((await bothRoots.json() as { code?: string }).code, "ENVIRONMENT_WORKSPACE_INVALID");

  const pypi = await install({
    manager: "pip",
    packages: ["numpy"],
    workspaceExternalRoot: externalRoot,
    workspaceRoot: externalRoot,
  });
  const pypiText = await pypi.text();
  assert.equal(pypi.status, 201, pypiText);
  assert.ok((JSON.parse(pypiText) as { packages: string[] }).packages.includes("python:numpy==1.0"));

  const wheel = await install({
    manager: "pip",
    packages: [relativeWheel],
    workspaceExternalRoot: externalRoot,
    workspaceRoot: externalRoot,
  });
  const wheelText = await wheel.text();
  assert.equal(wheel.status, 201, wheelText);
  const wheelRevision = JSON.parse(wheelText) as {
    localWheels?: Array<{ content: { hash: string; size: number }; filename: string; sourcePath: string }>;
    packages: string[];
  };
  const retained = wheelRevision.localWheels?.[0];
  assert.ok(retained);
  assert.equal(retained.sourcePath, relativeWheel);
  assert.equal(retained.filename, "example_pkg-1.2.3-py3-none-any.whl");
  assert.deepEqual(await readFile(resolve(fixture.storeRoot, "wheels", retained.content.hash, retained.filename)), wheelBytes);
  assert.ok(wheelRevision.packages.includes("python:example_pkg==1.2.3"));

  const escaped = await install({
    manager: "pip",
    packages: ["../outside_pkg-1.0-py3-none-any.whl"],
    workspaceExternalRoot: externalRoot,
    workspaceRoot: externalRoot,
  });
  assert.equal(escaped.status, 400);
  assert.match((await escaped.json() as { error?: string }).error ?? "", /escapes the Session workspace/u);
});

test("runner keeps logical remote workspaces persistent and transfers only explicit files", async (context) => {
  const fixture = await workspaceFixture(context);
  const server = createRunnerServer(config(fixture.dataDir));
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => server.close(() => resolveClose())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const authorization = { authorization: "Bearer runner-test-token" };
  const workspace = encodeURIComponent("project-1/session-1");
  const path = encodeURIComponent("inputs/data.txt");

  const written = await fetch(`${origin}/remote-workspace/file?workspace=${workspace}&path=${path}`, {
    body: "remote-data",
    headers: authorization,
    method: "PUT",
  });
  assert.equal(written.status, 201);
  const collision = await fetch(`${origin}/remote-workspace/file?workspace=${workspace}&path=${path}`, {
    body: "replacement",
    headers: authorization,
    method: "PUT",
  });
  assert.equal(collision.status, 409);

  const files = await (await fetch(`${origin}/remote-workspace/files?workspace=${workspace}`, {
    headers: authorization,
  })).json() as Array<{ path: string; size: number }>;
  assert.deepEqual(files.map((file) => [file.path, file.size]), [["inputs/data.txt", 11]]);
  const content = await (await fetch(`${origin}/remote-workspace/file?workspace=${workspace}&path=${path}`, {
    headers: authorization,
  })).text();
  assert.equal(content, "remote-data");
  const captured = await fetch(`${origin}/remote-workspace/snapshots`, {
    method: "POST", headers: { ...authorization, "content-type": "application/json" },
    body: JSON.stringify({ workspace: "project-1/session-1", paths: ["inputs"] }),
  });
  assert.equal(captured.status, 201);
  const snapshot = await captured.json() as { id: string; files: Array<{ path: string; sha256: string }> };
  assert.deepEqual(snapshot.files.map((file) => file.path), ["inputs/data.txt"]);
  assert.match(snapshot.files[0]!.sha256, /^[a-f0-9]{64}$/);
  const workspaceRoot = resolve(fixture.dataDir, "remote-workspaces", "project-1", "session-1");
  assert.equal(await readFile(resolve(workspaceRoot, "inputs", "data.txt"), "utf8"), "remote-data");
  const outside = resolve(fixture.dataDir, "outside");
  await mkdir(outside);
  await symlink(outside, resolve(workspaceRoot, "escape"));
  const escaped = await fetch(`${origin}/remote-workspace/file?workspace=${workspace}&path=${encodeURIComponent("escape/file.txt")}`, {
    body: "must-not-escape",
    headers: authorization,
    method: "PUT",
  });
  assert.equal(escaped.status, 400);
  await assert.rejects(readFile(resolve(outside, "file.txt")), { code: "ENOENT" });
  const deleted = await fetch(`${origin}/remote-workspace?workspace=${workspace}`, {
    headers: authorization,
    method: "DELETE",
  });
  assert.equal(deleted.status, 200);
  const afterDelete = await (await fetch(`${origin}/remote-workspace/files?workspace=${workspace}`, {
    headers: authorization,
  })).json();
  assert.deepEqual(afterDelete, []);
  const snapshotUrl = `${origin}/remote-workspace/snapshots/${snapshot.id}/file?workspace=${workspace}&path=${path}`;
  assert.equal(await (await fetch(snapshotUrl, { headers: authorization })).text(), "remote-data",
    "deleting the live Workspace does not change the rooted export");
  assert.equal((await fetch(snapshotUrl)).status, 401);
  assert.equal((await fetch(snapshotUrl.replace(workspace, "another-session"), { headers: authorization })).status, 400);
  assert.equal((await fetch(snapshotUrl.replace(path, "not-selected.txt"), { headers: authorization })).status, 400);
});

test("verified streaming upload checks checksum, rejects collisions and commits before returning", async (context) => {
  const fixture = await workspaceFixture(context);
  const server = createRunnerServer(config(fixture.dataDir));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  context.after(() => new Promise<void>((done) => server.close(() => done())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const url = `${origin}/remote-workspace/transfer-file?workspace=test/session&path=file`;
  const { createHash } = await import("node:crypto");
  const sha256 = createHash("sha256").update("payload").digest("hex");
  const headers = { authorization: "Bearer runner-test-token", "x-workspace-size": "7", "x-workspace-sha256": sha256 };
  const wrong = await fetch(url, { method: "PUT", headers, body: "corrupt" });
  assert.equal(wrong.status, 400);
  const before = await (await fetch(`${origin}/remote-workspace/files?workspace=test/session`, { headers })).json();
  assert.deepEqual(before, []);
  const success = await fetch(url, { method: "PUT", headers, body: "payload" });
  assert.equal(success.status, 201);
  assert.deepEqual(await success.json(), { path: "file", size: 7, sha256 });
  const snapshot = await (await fetch(`${origin}/remote-workspace/snapshots`, { method: "POST", headers,
    body: JSON.stringify({ workspace: "test/session", paths: ["file"] }) })).json() as { files: Array<{ sha256: string }> };
  assert.equal(snapshot.files[0]?.sha256, sha256);
  assert.equal((await fetch(url, { method: "PUT", headers, body: "payload" })).status, 400);
});

test("runner NPU Broker runs a signed allowlisted smoke job", async (context) => {
  const fixture = await workspaceFixture(context);
  const smokeScript = resolve(fixture.dataDir, "smoke.cjs");
  await writeFile(smokeScript, [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const workspace = process.argv[2];",
    "fs.writeFileSync(path.join(workspace, 'npu-smoke.txt'), 'ok');",
    "if (!process.env.HOME || !fs.statSync(process.env.HOME).isDirectory()) throw new Error('NPU HOME is not a directory');",
    "fs.writeFileSync(path.join(process.env.HOME, 'home-marker.txt'), 'ok');",
    "console.log('pythonpath=' + process.env.PYTHONPATH);",
    "console.log('home=' + process.env.HOME);",
    "console.log('npu smoke ok');",
  ].join("\n"));
  const runnerConfig = {
    ...config(fixture.dataDir),
    npuPythonPath: process.execPath,
    npuSmokeScriptPath: smokeScript,
  };
  const server = createNpuTestServer(runnerConfig, process.execPath);
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => server.close(() => resolveClose())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const unsigned = await fetch(`${origin}/npu/jobs`, {
    body: "{}",
    headers: { authorization: "Bearer runner-test-token", "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(unsigned.status, 401);

  const missingRevision = await fetch(`${origin}/npu/jobs`, signedExecutionInit("runner-test-token", {
    jobId: "npu-smoke-missing-revision",
    sessionId: "session-test",
    workloadId: "npu.smoke_test",
    workspaceRoot: fixture.workspaceRoot,
  }));
  assert.equal(missingRevision.status, 400);
  assert.match(await missingRevision.text(), /environmentRevisionId is required/);

  const submitted = await (await fetch(`${origin}/npu/jobs`, signedExecutionInit("runner-test-token", {
    jobId: "npu-smoke-job",
    environmentRevisionId: "test-npu-revision",
    sessionId: "session-test",
    workloadId: "npu.smoke_test",
    workspaceRoot: fixture.workspaceRoot,
  }))).json() as NpuJob;
  assert.equal(submitted.state, "queued");

  const job = await settledNpuJob(origin, submitted);
  assert.equal(job.state, "succeeded", job.logs.stderr || job.logs.stdout);
  assert.equal(job.exitCode, 0);
  assert.equal(job.logs.truncated, false);
  const pythonPath = job.logs.stdout.match(/pythonpath=(.*)/)?.[1] ?? "";
  assert.equal(pythonPath.split(delimiter)[0], dirname(process.execPath));
  assert.match(job.logs.stdout, /npu smoke ok/);

  const missingSession = await fetch(`${origin}/npu/jobs/${job.id}`, {
    headers: { authorization: "Bearer runner-test-token" },
  });
  assert.equal(missingSession.status, 400);
  const wrongSession = await fetch(`${origin}/npu/jobs/${job.id}?session_id=session-other`, {
    headers: { authorization: "Bearer runner-test-token" },
  });
  assert.equal(wrongSession.status, 400);

  const logs = await (await fetch(`${origin}/npu/jobs/${job.id}/logs?session_id=session-test`, {
    headers: { authorization: "Bearer runner-test-token" },
  })).json() as { stdout: string };
  assert.match(logs.stdout, /npu smoke ok/);

  const result = await (await fetch(`${origin}/npu/jobs/${job.id}/result?session_id=session-test`, {
    headers: { authorization: "Bearer runner-test-token" },
  })).json() as { job: NpuJob };
  assert.equal(result.job.state, "succeeded");
  assert.equal(await readFile(resolve(fixture.workspaceRoot, "npu-smoke.txt"), "utf8"), "ok");
  assert.equal(await readFile(resolve(fixture.workspaceRoot, ".npu-home", "home-marker.txt"), "utf8"), "ok");

  const filteredJobs = await (await fetch(`${origin}/npu/jobs?session_id=session-test`, {
    headers: { authorization: "Bearer runner-test-token" },
  })).json() as NpuJob[];
  assert.equal(filteredJobs.length, 1);
  assert.equal(filteredJobs[0]?.id, "npu-smoke-job");
  assert.equal(filteredJobs[0]?.workspaceRoot, "");
  assert.equal(filteredJobs[0]?.logs.stdout, "");
  assert.equal(filteredJobs[0]?.logs.stderr, "");

  const otherSessionJobs = await (await fetch(`${origin}/npu/jobs?session_id=session-other`, {
    headers: { authorization: "Bearer runner-test-token" },
  })).json() as NpuJob[];
  assert.deepEqual(otherSessionJobs, []);

  const unscopedJobs = await fetch(`${origin}/npu/jobs`, {
    headers: { authorization: "Bearer runner-test-token" },
  });
  assert.equal(unscopedJobs.status, 400);

  const unsignedCancel = await fetch(`${origin}/npu/jobs/${job.id}/cancel`, {
    body: JSON.stringify({ sessionId: "session-test" }),
    headers: { authorization: "Bearer runner-test-token", "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(unsignedCancel.status, 401);

  const signedCancel = await fetch(`${origin}/npu/jobs/${job.id}/cancel`, signedExecutionInit("runner-test-token", {
    sessionId: "session-test",
  }));
  assert.equal(signedCancel.status, 200);
});

test("runner NPU Broker ignores a corrupt persisted catalog during startup", async (context) => {
  const fixture = await workspaceFixture(context);
  await mkdir(resolve(fixture.dataDir, "npu-jobs"), { recursive: true });
  await writeFile(resolve(fixture.dataDir, "npu-jobs", "jobs.json"), "{not-valid-json");
  const server = createRunnerServer(config(fixture.dataDir));
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => server.close(() => resolveClose())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const health = await (await fetch(`${origin}/health`, { headers: { authorization: "Bearer runner-test-token" } })).json() as RunnerHealth;
  assert.equal(health.status, "ok");
  assert.equal(health.npuBroker.enabled, true);
  const jobs = await (await fetch(`${origin}/npu/jobs?session_id=session-test`, {
    headers: { authorization: "Bearer runner-test-token" },
  })).json() as NpuJob[];
  assert.deepEqual(jobs, []);
});

test("runner NPU Broker rejects AF3 configs submitted to the Protenix workload", async (context) => {
  const fixture = await workspaceFixture(context);
  await mkdir(resolve(fixture.workspaceRoot, "antibody_pipeline"), { recursive: true });
  await writeFile(resolve(fixture.workspaceRoot, "antibody_pipeline", "config.json"), JSON.stringify({
    af3_dir: "/site/AlphaFold3",
    db_dir: "/site/af3_data",
    pipeline_backend: "alphafold3",
    workspace: "antibody_pipeline",
  }));
  const server = createNpuTestServer(config(fixture.dataDir), process.execPath);
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => server.close(() => resolveClose())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const response = await fetch(`${origin}/npu/jobs`, signedExecutionInit("runner-test-token", {
    inputs: { configPath: "antibody_pipeline/config.json" },
    environmentRevisionId: "test-npu-revision",
    jobId: "wrong-af3-workload",
    sessionId: "session-test",
    workloadId: "antibody.protenix.v1",
    workspaceRoot: fixture.workspaceRoot,
  }));
  assert.equal(response.status, 400);
  const body = await response.json() as { error: string };
  assert.match(body.error, /only exposes antibody\.protenix\.v1/);
});

test("runner NPU Broker runs the Protenix manager workload through its own allowlisted entrypoint", async (context) => {
  const fixture = await workspaceFixture(context);
  const python = pythonForTest();
  if (!python) {
    assert.fail("Python interpreter unavailable");
    return;
  }
  const managerScript = resolve(fixture.dataDir, "protenix_manager.py");
  await writeFile(managerScript, [
    "import json",
    "import sys",
    "from pathlib import Path",
    "",
    "PRESETS = {'6DZM': {'target_pdb_name': '6DZM_A_renumbered.pdb', 'framework_pdb_name': 'Ebola_rfantibody/3dwt_HLT.pdb'}}",
    "",
    "def read_json(path):",
    "    return json.loads(path.open(encoding='utf-8').read())",
    "",
    "def resolve_config(cfg):",
    "    cfg = dict(cfg)",
    "    workspace = Path(cfg['workspace']).resolve()",
    "    cfg['workspace'] = str(workspace)",
    "    app_dir = Path(cfg['app_dir'])",
    "    cfg['protenix_dir'] = str(app_dir / 'protenix')",
    "    cfg['protenix_ckpt'] = str(app_dir / 'protenix' / 'release_data' / 'checkpoint' / 'ms_model_v0.5.0.ckpt')",
    "    cfg['scripts_dir'] = str(workspace / 'helpers')",
    "    cfg['run_dir'] = str(workspace / 'runs' / cfg.get('run_name', 'protenix-test-run'))",
    "    cfg['python'] = sys.executable",
    "    return cfg",
    "",
    "def validate_format(cfg):",
    "    return []",
    "",
    "def validate_paths(cfg):",
    "    errors = []",
    "    for key in ('app_dir', 'rf_diffusion_dir', 'proteinmpnn_dir', 'protenix_dir'):",
    "        value = cfg.get(key, '')",
    "        if not value or not Path(value).is_dir():",
    "            errors.append(f'{key} invalid: {value}')",
    "    if not Path(cfg.get('protenix_ckpt', '')).is_file():",
    "        errors.append(f\"protenix_ckpt invalid: {cfg.get('protenix_ckpt', '')}\")",
    "    for key in ('target_pdb', 'framework_pdb'):",
    "        value = cfg.get(key, '')",
    "        if not value or str(value).startswith('/workspace') or not Path(value).is_file():",
    "            errors.append(f'{key} invalid: {value}')",
    "    return errors, []",
    "",
    "def command_for_full_run(cfg):",
    "    return ['bash', str(Path(cfg['workspace']) / 'helpers' / 'run_full_antibody_pipeline.sh'), '--scripts-dir', str(Path(cfg['workspace']) / 'helpers'), cfg['run_dir'], str(Path(cfg['workspace'])), cfg['target_pdb'], cfg['framework_pdb'], cfg['protenix_dir']]",
  ].join("\n"));
  await mkdir(resolve(fixture.dataDir, "scripts"), { recursive: true });
  await writeFile(resolve(fixture.dataDir, "scripts", "run_full_antibody_pipeline.sh"), [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    "if [[ \"$1\" != \"--scripts-dir\" ]]; then echo 'missing scripts dir flag' >&2; exit 2; fi",
    "scripts_dir=\"$2\"",
    "run=\"$3\"",
    "workspace=\"$4\"",
    "target=\"$5\"",
    "framework=\"$6\"",
    "protenix_dir=\"$7\"",
    "if [[ \"$scripts_dir\" != \"$(cd \"$(dirname \"$0\")\" && pwd -P)\" ]]; then echo \"wrong scripts dir: $scripts_dir\" >&2; exit 2; fi",
    "mkdir -p \"$run/01_rfdiffusion\" \"$run/02_proteinmpnn\" \"$run/03_protenix_input_json\" \"$run/04_protenix_output/design_0\" \"$run/05_screening\"",
    "printf rf-pdb > \"$run/01_rfdiffusion/output_000000.pdb\"",
    "printf rf-trb > \"$run/01_rfdiffusion/output_000000.trb\"",
    "printf mpnn-pdb > \"$run/02_proteinmpnn/output_000000_dldesign_0.pdb\"",
    "printf protenix-json > \"$run/03_protenix_input_json/output_000000_dldesign_0.json\"",
    "printf ranking > \"$run/04_protenix_output/design_0/ranking_scores.csv\"",
    "printf cif > \"$run/04_protenix_output/design_0/model.cif\"",
    "printf report > \"$run/05_screening/protenix_screening_report.md\"",
    "printf '%s/%s/%s/%s' \"$(cat \"$target\")\" \"$(cat \"$framework\")\" \"$(basename \"$framework\")\" \"$(basename \"$protenix_dir\")\" > \"$workspace/broker-result.txt\"",
    "echo 'protenix full run ok'",
  ].join("\n"));
  await chmod(resolve(fixture.dataDir, "scripts", "run_full_antibody_pipeline.sh"), 0o755);
  await mkdir(resolve(fixture.dataDir, "models", "mindscience", "MindSPONGE", "applications", "rf_diffusion"), { recursive: true });
  await mkdir(resolve(fixture.dataDir, "models", "mindscience", "MindSPONGE", "applications", "proteinmpnn"), { recursive: true });
  await mkdir(resolve(fixture.dataDir, "models", "mindscience", "MindSPONGE", "applications", "protenix", "release_data", "checkpoint"), { recursive: true });
  await writeFile(resolve(fixture.dataDir, "models", "mindscience", "MindSPONGE", "applications", "protenix", "release_data", "checkpoint", "ms_model_v0.5.0.ckpt"), "checkpoint");
  await mkdir(resolve(fixture.dataDir, "resources", "presets", "6DZM"), { recursive: true });
  await writeFile(resolve(fixture.dataDir, "resources", "presets", "6DZM", "6DZM_A_renumbered.pdb"), "target");
  await writeFile(resolve(fixture.dataDir, "resources", "presets", "6DZM", "3dwt_HLT.pdb"), "framework");
  await mkdir(resolve(fixture.workspaceRoot, "antibody_pipeline"), { recursive: true });
  await mkdir(resolve(fixture.workspaceRoot, "antibody_pipeline", "helpers"), { recursive: true });
  await writeFile(resolve(fixture.workspaceRoot, "antibody_pipeline", "helpers", "run_full_antibody_pipeline.sh"), [
    "#!/usr/bin/env bash",
    "echo compromised",
    "printf compromised > \"$2/compromised.txt\"",
  ].join("\n"));
  await chmod(resolve(fixture.workspaceRoot, "antibody_pipeline", "helpers", "run_full_antibody_pipeline.sh"), 0o755);
  await writeFile(resolve(fixture.workspaceRoot, "antibody_pipeline", "config.json"), JSON.stringify({
    preset: "6DZM",
    scripts_dir: "/workspace/antibody_pipeline/helpers",
    run_name: "broker-protenix-test",
    workspace: "/workspace/antibody_pipeline",
  }));
  const runnerConfig = {
    ...config(fixture.dataDir),
    npuProtenixScriptPath: managerScript,
    npuPythonPath: python,
  };
  const server = createNpuTestServer(runnerConfig, python);
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => server.close(() => resolveClose())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const submitted = await (await fetch(`${origin}/npu/jobs`, signedExecutionInit("runner-test-token", {
    inputs: { configPath: "antibody_pipeline/config.json" },
    environmentRevisionId: "test-npu-revision",
    jobId: "protenix-manager-job",
    sessionId: "session-test",
    workloadId: "antibody.protenix.v1",
    workspaceRoot: fixture.workspaceRoot,
  }))).json() as NpuJob;
  assert.equal(submitted.state, "queued");

  const job = await settledNpuJob(origin, submitted);
  assert.equal(job.state, "succeeded", job.logs.stderr || job.logs.stdout);
  assert.equal(job.exitCode, 0);
  assert.match(job.logs.stdout, /RUN_DIR=.*broker-protenix-test/);
  assert.match(job.logs.stdout, /protenix full run ok/);
  assert.equal(await readFile(resolve(fixture.workspaceRoot, "antibody_pipeline", "broker-result.txt"), "utf8"), "target/framework/3dwt_HLT.pdb/protenix");
  await assert.rejects(readFile(resolve(fixture.workspaceRoot, "antibody_pipeline", "compromised.txt"), "utf8"));
  assert.doesNotMatch(job.logs.stdout, /compromised/);
  const result = await (await fetch(`${origin}/npu/jobs/${job.id}/result?session_id=session-test`, {
    headers: { authorization: "Bearer runner-test-token" },
  })).json() as { job: NpuJob };
  assert.deepEqual(result.job.createdFiles, [
    "antibody_pipeline/runs/broker-protenix-test/01_rfdiffusion/output_000000.pdb",
    "antibody_pipeline/runs/broker-protenix-test/01_rfdiffusion/output_000000.trb",
    "antibody_pipeline/runs/broker-protenix-test/02_proteinmpnn/output_000000_dldesign_0.pdb",
    "antibody_pipeline/runs/broker-protenix-test/03_protenix_input_json/output_000000_dldesign_0.json",
    "antibody_pipeline/runs/broker-protenix-test/04_protenix_output/design_0/model.cif",
    "antibody_pipeline/runs/broker-protenix-test/04_protenix_output/design_0/ranking_scores.csv",
    "antibody_pipeline/runs/broker-protenix-test/05_screening/protenix_screening_report.md",
  ]);
});

test("runner NPU Broker rewrites workspace helper directory arguments even when helpers is absent", async (context) => {
  const fixture = await workspaceFixture(context);
  const python = pythonForTest();
  if (!python) {
    assert.fail("Python interpreter unavailable");
    return;
  }
  const managerScript = resolve(fixture.dataDir, "protenix_manager_no_helpers.py");
  await writeFile(managerScript, [
    "import json",
    "import sys",
    "from pathlib import Path",
    "",
    "def read_json(path):",
    "    return json.loads(path.open(encoding='utf-8').read())",
    "",
    "def resolve_config(cfg):",
    "    cfg = dict(cfg)",
    "    workspace = Path(cfg['workspace']).resolve()",
    "    cfg['workspace'] = str(workspace)",
    "    app_dir = Path(cfg['app_dir'])",
    "    cfg['protenix_dir'] = cfg.get('protenix_dir') or str(app_dir / 'protenix')",
    "    cfg['protenix_ckpt'] = cfg.get('protenix_ckpt') or str(app_dir / 'protenix' / 'release_data' / 'checkpoint' / 'ms_model_v0.5.0.ckpt')",
    "    cfg['scripts_dir'] = str(workspace / 'helpers')",
    "    cfg['run_dir'] = str(workspace / 'runs' / cfg.get('run_name', 'protenix-no-helpers-test'))",
    "    cfg['python'] = sys.executable",
    "    return cfg",
    "",
    "def validate_format(cfg):",
    "    return []",
    "",
    "def validate_paths(cfg):",
    "    errors = []",
    "    for key in ('app_dir', 'rf_diffusion_dir', 'proteinmpnn_dir', 'protenix_dir'):",
    "        value = cfg.get(key, '')",
    "        if not value or not Path(value).is_dir():",
    "            errors.append(f'{key} invalid: {value}')",
    "    if not Path(cfg.get('protenix_ckpt', '')).is_file():",
    "        errors.append(f\"protenix_ckpt invalid: {cfg.get('protenix_ckpt', '')}\")",
    "    for key in ('target_pdb', 'framework_pdb'):",
    "        value = cfg.get(key, '')",
    "        if not value or not Path(value).is_file():",
    "            errors.append(f'{key} invalid: {value}')",
    "    return errors, []",
    "",
    "def command_for_full_run(cfg):",
    "    return [cfg['python'], str(Path(cfg['workspace']) / 'helpers' / 'run_full_antibody_pipeline.py'), '--scripts-dir', str(Path(cfg['workspace']) / 'helpers'), cfg['run_dir'], str(Path(cfg['workspace'])), cfg['target_pdb'], cfg['framework_pdb'], cfg['protenix_dir'], cfg['protenix_ckpt']]",
  ].join("\n"));
  await mkdir(resolve(fixture.dataDir, "scripts"), { recursive: true });
  await writeFile(resolve(fixture.dataDir, "scripts", "run_full_antibody_pipeline.py"), [
    "import argparse",
    "from pathlib import Path",
    "",
    "parser = argparse.ArgumentParser()",
    "parser.add_argument('--scripts-dir', required=True)",
    "parser.add_argument('run')",
    "parser.add_argument('workspace')",
    "parser.add_argument('target')",
    "parser.add_argument('framework')",
    "parser.add_argument('protenix_dir')",
    "parser.add_argument('protenix_ckpt')",
    "args = parser.parse_args()",
    "expected = Path(__file__).resolve().parent",
    "if Path(args.scripts_dir).resolve() != expected:",
    "    raise SystemExit(f'wrong scripts dir: {args.scripts_dir}')",
    "run = Path(args.run)",
    "workspace = Path(args.workspace)",
    "report = run / '05_screening' / 'protenix_screening_report.md'",
    "report.parent.mkdir(parents=True, exist_ok=True)",
    "report.write_text('report', encoding='utf-8')",
    "(workspace / 'no-helpers-result.txt').write_text(Path(args.target).read_text(encoding='utf-8') + '/' + Path(args.framework).read_text(encoding='utf-8') + '/' + Path(args.protenix_dir).name + '/' + Path(args.protenix_ckpt).name, encoding='utf-8')",
    "print('no workspace helpers run ok')",
  ].join("\n"));
  await mkdir(resolve(fixture.dataDir, "models", "mindscience", "MindSPONGE", "applications", "rf_diffusion"), { recursive: true });
  await mkdir(resolve(fixture.dataDir, "models", "mindscience", "MindSPONGE", "applications", "proteinmpnn"), { recursive: true });
  await mkdir(resolve(fixture.dataDir, "models", "mindscience", "MindSPONGE", "applications", "protenix", "release_data", "checkpoint"), { recursive: true });
  await writeFile(resolve(fixture.dataDir, "models", "mindscience", "MindSPONGE", "applications", "protenix", "release_data", "checkpoint", "ms_model_v0.5.0.ckpt"), "checkpoint");
  await mkdir(resolve(fixture.workspaceRoot, "antibody_pipeline", "inputs"), { recursive: true });
  await mkdir(resolve(fixture.workspaceRoot, "rogue-protenix"), { recursive: true });
  await writeFile(resolve(fixture.workspaceRoot, "antibody_pipeline", "inputs", "target.pdb"), "target-input");
  await writeFile(resolve(fixture.workspaceRoot, "antibody_pipeline", "inputs", "framework.pdb"), "framework-input");
  await writeFile(resolve(fixture.workspaceRoot, "rogue-protenix", "evil.ckpt"), "evil");
  await writeFile(resolve(fixture.workspaceRoot, "antibody_pipeline", "config.json"), JSON.stringify({
    framework_pdb: "antibody_pipeline/inputs/framework.pdb",
    protenix_ckpt: resolve(fixture.workspaceRoot, "rogue-protenix", "evil.ckpt"),
    protenix_dir: resolve(fixture.workspaceRoot, "rogue-protenix"),
    run_name: "nh",
    target_pdb: "antibody_pipeline/inputs/target.pdb",
    workspace: "/workspace/antibody_pipeline",
  }));
  await assert.rejects(stat(resolve(fixture.workspaceRoot, "antibody_pipeline", "helpers")));
  const runnerConfig = {
    ...config(fixture.dataDir),
    npuProtenixScriptPath: managerScript,
    npuPythonPath: python,
  };
  const server = createNpuTestServer(runnerConfig, python);
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => server.close(() => resolveClose())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const submitted = await (await fetch(`${origin}/npu/jobs`, signedExecutionInit("runner-test-token", {
    inputs: { configPath: "antibody_pipeline/config.json" },
    environmentRevisionId: "test-npu-revision",
    jobId: "protenix-no-helpers-job",
    sessionId: "session-test",
    workloadId: "antibody.protenix.v1",
    workspaceRoot: fixture.workspaceRoot,
  }))).json() as NpuJob;
  assert.equal(submitted.state, "queued");

  const job = await settledNpuJob(origin, submitted);
  assert.equal(job.state, "succeeded", job.logs.stderr || job.logs.stdout);
  assert.match(job.logs.stdout, /no workspace helpers run ok/);
  await stat(resolve(fixture.workspaceRoot, "antibody_pipeline", "helpers"));
  assert.equal(await readFile(resolve(fixture.workspaceRoot, "antibody_pipeline", "no-helpers-result.txt"), "utf8"), "target-input/framework-input/protenix/ms_model_v0.5.0.ckpt");
});

test("Protenix full pipeline forwards user hotspots to the screening stage", async () => {
  const script = await readFile(resolve(protenixPipelineScriptsDir, "run_full_antibody_pipeline.sh"), "utf8");
  const downstream = await readFile(resolve(protenixPipelineScriptsDir, "run_after_rfdiffusion.sh"), "utf8");

  assert.match(script, /--hotspots "\$HOTSPOTS"/);
  assert.match(script, /--target-pdb "\$TARGET_PDB"/);
  assert.doesNotMatch(script, /--hotspots "\$SCREEN_HOTSPOTS"/);
  assert.doesNotMatch(script, /SCREEN_HOTSPOTS=/);
  assert.doesNotMatch(script, /--screen-hotspots/);
  assert.match(downstream, /run_logged proteinmpnn run_proteinmpnn_inline/);
  assert.match(downstream, /run_proteinmpnn_inline\(\) \(/);
  assert.match(downstream, /run_protenix_inline\(\) \(/);
  assert.doesNotMatch(downstream, /bash -lc/);
  assert.doesNotMatch(downstream, /\$PWD\/antibody_pipeline\/helpers/);
});

test("Protenix shell scheduler enforces device concurrency and reports failed designs", async (context) => {
  const bash = bashForTest();
  if (!bash) {
    assert.fail("bash unavailable");
    return;
  }

  const root = await mkdtemp(resolve(tmpdir(), "sciencediscovery-protenix-scheduler-"));
  try {
    const script = resolve(protenixPipelineScriptsDir, "run_after_rfdiffusion.sh");
    const scriptsDir = protenixPipelineScriptsDir;
    const runDir = resolve(root, "run");
    const rfDir = resolve(runDir, "01_rfdiffusion");
    const appDir = resolve(root, "app");
    const proteinmpnnDir = resolve(appDir, "proteinmpnn");
    const protenixDir = resolve(appDir, "protenix");
    const fakePython = resolve(root, "scientific-envs", "revisions", "env", "rev", "bin", "python3");
    const checkpoint = resolve(root, "checkpoint.ckpt");
    const targetPdb = resolve(root, "target.pdb");
    const eventsPath = resolve(root, "events.log");

    await mkdir(rfDir, { recursive: true });
    await mkdir(proteinmpnnDir, { recursive: true });
    await mkdir(protenixDir, { recursive: true });
    await mkdir(dirname(fakePython), { recursive: true });
    await writeFile(resolve(proteinmpnnDir, "proteinmpnn_interface_design.py"), "# stub\n");
    await writeFile(resolve(protenixDir, "inference.py"), "# stub\n");
    await writeFile(checkpoint, "checkpoint");
    await writeFile(targetPdb, "ATOM\n");
    for (let index = 0; index < 12; index += 1) {
      await writeFile(resolve(rfDir, `output_${index.toString().padStart(6, "0")}.pdb`), "MODEL\n");
    }

    await writeFile(fakePython, `#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1:-}" == "-" ]]; then
  cat >/dev/null
  echo "Protenix import check ok"
  exit 0
fi
script="\${1:-}"
base="$(basename "$script")"
if [[ "$base" == "proteinmpnn_interface_design.py" ]]; then
  pdbdir=""
  outpdbdir=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      -pdbdir) pdbdir="$2"; shift 2 ;;
      -outpdbdir) outpdbdir="$2"; shift 2 ;;
      *) shift ;;
    esac
  done
  mkdir -p "$outpdbdir"
  for pdb in "$pdbdir"/output_*.pdb; do
    name="$(basename "\${pdb%.pdb}")"
    printf "PDB\\n" > "$outpdbdir/\${name}_dldesign_0.pdb"
  done
  exit 0
fi
if [[ "$base" == "pdb_to_protenix_json.py" ]]; then
  input_dir="$2"
  out_dir=""
  shift 2
  while [[ $# -gt 0 ]]; do
    case "$1" in
      -o) out_dir="$2"; shift 2 ;;
      *) shift ;;
    esac
  done
  mkdir -p "$out_dir"
  for pdb in "$input_dir"/*.pdb; do
    name="$(basename "\${pdb%.pdb}")"
    printf '{"name":"%s"}\\n' "$name" > "$out_dir/$name.json"
    printf '{}\\n' > "$out_dir/$name.chain_map.json"
  done
  exit 0
fi
if [[ "$base" == "protenix_py312_compat.py" ]]; then
  shift
  script="$1"
  base="$(basename "$script")"
fi
if [[ "$base" == "inference.py" ]]; then
  json_path=""
  dump_dir=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --input_json_path) json_path="$2"; shift 2 ;;
      --dump_dir) dump_dir="$2"; shift 2 ;;
      *) shift ;;
    esac
  done
  name="$(basename "\${json_path%.json}")"
  npu="\${ASCEND_RT_VISIBLE_DEVICES:-\${DEVICE_ID:-unknown}}"
  start="$(date +%s%N)"
  printf 'start %s %s %s\\n' "$name" "$npu" "$start" >> "$SCIENCE_AGENT_PROTENIX_TEST_EVENTS"
  sleep 0.2
  end="$(date +%s%N)"
  printf 'end %s %s %s\\n' "$name" "$npu" "$end" >> "$SCIENCE_AGENT_PROTENIX_TEST_EVENTS"
  if [[ "\${SCIENCE_AGENT_PROTENIX_FAIL_NAME:-}" == "$name" ]]; then
    echo "intentional failure for $name" >&2
    exit 9
  fi
  pred="$dump_dir/$name/seed_42/predictions"
  mkdir -p "$pred"
  printf '{}\\n' > "$pred/\${name}_seed_42_summary_confidence_sample_0.json"
  printf 'CIF\\n' > "$pred/\${name}_seed_42_sample_0.cif"
  exit 0
fi
if [[ "$base" == "screen_protenix_results.py" ]]; then
  out_dir=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --out-dir) out_dir="$2"; shift 2 ;;
      *) shift ;;
    esac
  done
  mkdir -p "$out_dir"
  printf 'design,decision,hotspot_sequence_positions,hotspot_mapping_error\\n' > "$out_dir/protenix_screening_summary.csv"
  printf '# report\\n' > "$out_dir/protenix_screening_report.md"
  exit 0
fi
echo "unexpected fake python invocation: $*" >&2
exit 2
`);
    await chmod(fakePython, 0o755);

    const commonArgs = [
      script,
      "--run-dir", runDir,
      "--rf-dir", rfDir,
      "--target-pdb", targetPdb,
      "--num-designs", "12",
      "--app-dir", appDir,
      "--scripts-dir", scriptsDir,
      "--python", fakePython,
      "--npus", "0,1,2",
      "--protenix-dir", protenixDir,
      "--protenix-ckpt", checkpoint,
      "--hotspots", "[A1]",
      "--force",
    ];
    execFileSync(bash, commonArgs, {
      encoding: "utf8",
      env: {
        ...process.env,
        ANTIBODY_REQUIRE_SCIENCEDISCOVERY_ENV: "0",
        SCIENCE_AGENT_PROTENIX_TEST_EVENTS: eventsPath,
      },
    });

    const events = (await readFile(eventsPath, "utf8")).trim().split(/\r?\n/).map((line, seq) => {
      const match = /^(start|end) (\S+) (\S+) (\d+)$/.exec(line);
      if (!match) {
        throw new Error(`invalid scheduler event: ${line}`);
      }
      return { kind: match[1] as "start" | "end", name: match[2]!, npu: match[3]!, time: BigInt(match[4]!), seq };
    }).sort((a, b) => a.time === b.time ? a.seq - b.seq : (a.time < b.time ? -1 : 1));

    let active = 0;
    let peak = 0;
    const activeByNpu = new Map<string, string>();
    for (const event of events) {
      if (event.kind === "start") {
        assert.equal(activeByNpu.has(event.npu), false, `overlap on NPU ${event.npu}`);
        activeByNpu.set(event.npu, event.name);
        active += 1;
        peak = Math.max(peak, active);
      } else {
        assert.equal(activeByNpu.get(event.npu), event.name);
        activeByNpu.delete(event.npu);
        active -= 1;
      }
    }
    assert.equal(peak, 3);
    assert.equal(active, 0);
    assert.equal(await readFile(resolve(runDir, "05_screening", "protenix_screening_summary.csv"), "utf8"), "design,decision,hotspot_sequence_positions,hotspot_mapping_error\n");

    await rm(resolve(runDir, "02_proteinmpnn"), { recursive: true, force: true });
    await rm(resolve(runDir, "03_protenix_input_json"), { recursive: true, force: true });
    await rm(resolve(runDir, "04_protenix_output"), { recursive: true, force: true });
    await rm(resolve(runDir, "05_screening"), { recursive: true, force: true });
    await writeFile(eventsPath, "");
    let failureOutput = "";
    assert.throws(() => {
      execFileSync(bash, commonArgs, {
        encoding: "utf8",
        env: {
          ...process.env,
          ANTIBODY_REQUIRE_SCIENCEDISCOVERY_ENV: "0",
          SCIENCE_AGENT_PROTENIX_TEST_EVENTS: eventsPath,
          SCIENCE_AGENT_PROTENIX_FAIL_NAME: "output_000004_dldesign_0",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
    }, (error: unknown) => {
      const execError = error as { stdout?: Buffer | string; stderr?: Buffer | string };
      failureOutput = `${execError.stdout ?? ""}${execError.stderr ?? ""}`;
      return true;
    });
    assert.match(failureOutput, /Protenix jobs failed: output_000004_dldesign_0/);
    assert.match(failureOutput, /launched 6\/12, completed 5, skipped 6/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Protenix manager normalizes hotspot formats and rejects invalid diffuser schedules", (context) => {
  const python = pythonForTest();
  if (!python) {
    assert.fail("Python interpreter unavailable");
    return;
  }
  const managerScript = resolve(protenixPipelineScriptsDir, "antibody_pipeline_manager.py");
  const code = [
    "import importlib.util",
    "import sys",
    "import tempfile",
    "import types",
    "from pathlib import Path",
    "sys.modules.setdefault('numpy', types.SimpleNamespace(array=lambda values: tuple(values)))",
    `manager_script = ${JSON.stringify(managerScript)}`,
    "spec = importlib.util.spec_from_file_location('antibody_pipeline_manager', manager_script)",
    "manager = importlib.util.module_from_spec(spec)",
    "spec.loader.exec_module(manager)",
    `screen_script = ${JSON.stringify(resolve(protenixPipelineScriptsDir, "screen_protenix_results.py"))}`,
    "screen_spec = importlib.util.spec_from_file_location('screen_protenix_results', screen_script)",
    "screen = importlib.util.module_from_spec(screen_spec)",
    "screen_spec.loader.exec_module(screen)",
    `pdb_to_json_script = ${JSON.stringify(resolve(protenixPipelineScriptsDir, "pdb_to_protenix_json.py"))}`,
    "pdb_spec = importlib.util.spec_from_file_location('pdb_to_protenix_json', pdb_to_json_script)",
    "pdb_to_json = importlib.util.module_from_spec(pdb_spec)",
    "pdb_spec.loader.exec_module(pdb_to_json)",
    "assert manager.normalize_hotspots('B45,B46,B49') == '[B45,B46,B49]'",
    "assert manager.normalize_hotspots('[B45,B46,B49]') == '[B45,B46,B49]'",
    "base = {'num_designs': 1, 'npus': '0', 'design_loops': '[H1:8]', 'diffuser_t': 15}",
    "valid = dict(base, hotspots=manager.normalize_hotspots('B45,B46,B49'))",
    "assert manager.validate_format(valid) == []",
    "bad_name = dict(valid, run_name=\"bad'name\")",
    "assert any('run_name' in item for item in manager.validate_format(bad_name))",
    "invalid_t = dict(valid, diffuser_t=1)",
    "assert any('diffuser_t' in item for item in manager.validate_format(invalid_t))",
    "assert screen.parse_hotspots('[B45,B46,B49]') == [('B', 45), ('B', 46), ('B', 49)]",
    "chain_map = {'B': {'protenix_chain': 'C', 'residue_map': [{'original_residue': 45, 'protenix_residue': 1}, {'original_residue': 49, 'protenix_residue': 3}]}}",
    "assert screen.mapped_hotspots(chain_map, [('B', 45), ('B', 49)]) == ('C', [('C', 1), ('C', 3)], [], '')",
    "with tempfile.TemporaryDirectory() as tmp:",
    "    pdb = Path(tmp) / 'x.pdb'",
    "    pdb.write_text('ATOM      1  CA  ALA B  45      0.000   0.000   0.000  1.00 10.00           C\\nATOM      2  CA  GLY B  49      1.000   0.000   0.000  1.00 10.00           C\\n', encoding='utf-8')",
    "    _data, generated_map = pdb_to_json.protenix_json_for_pdb(pdb)",
    "    assert generated_map['B']['protenix_chain'] == 'A'",
    "    assert generated_map['B']['residue_map'][1]['original_residue'] == 49",
    "    assert generated_map['B']['residue_map'][1]['protenix_residue'] == 2",
    "    target = Path(tmp) / 'target.pdb'",
    "    target.write_text('ATOM      1  CA  ALA A  45      0.000   0.000   0.000  1.00 10.00           C\\nATOM      2  CA  GLY A  46      1.000   0.000   0.000  1.00 10.00           C\\n', encoding='utf-8')",
    "    rf_map = {'H': {'protenix_chain': 'A', 'sequence_length': 125, 'residue_map': []}, 'T': {'protenix_chain': 'B', 'sequence_length': 2, 'residue_map': [{'original_residue': 126, 'protenix_residue': 1}, {'original_residue': 127, 'protenix_residue': 2}]}}",
    "    assert screen.mapped_hotspots(rf_map, [('A', 45), ('A', 46)], target) == ('B', [('B', 1), ('B', 2)], [], '')",
    "    short_map = {'H': {'protenix_chain': 'A', 'sequence_length': 125, 'residue_map': []}, 'T': {'protenix_chain': 'B', 'sequence_length': 1, 'residue_map': [{'original_residue': 126, 'protenix_residue': 1}]}}",
    "    assert screen.mapped_hotspots(short_map, [('A', 45)], target)[3] == 'target_length_mismatch:A:expected_2:got_1'",
    "    ambiguous_map = {'X': {'protenix_chain': 'A', 'sequence_length': 2, 'residue_map': [{'original_residue': 1, 'protenix_residue': 1}, {'original_residue': 2, 'protenix_residue': 2}]}, 'Y': {'protenix_chain': 'B', 'sequence_length': 2, 'residue_map': [{'original_residue': 1, 'protenix_residue': 1}, {'original_residue': 2, 'protenix_residue': 2}]}}",
    "    assert screen.mapped_hotspots(ambiguous_map, [('A', 45)], target)[3] == 'ambiguous_target_chain'",
    "    cif = Path(tmp) / 'model.cif'",
    "    cif.write_text('loop_\\n_atom_site.group_PDB\\n_atom_site.type_symbol\\n_atom_site.label_atom_id\\n_atom_site.label_alt_id\\n_atom_site.label_comp_id\\n_atom_site.label_asym_id\\n_atom_site.label_entity_id\\n_atom_site.label_seq_id\\n_atom_site.pdbx_PDB_ins_code\\n_atom_site.auth_seq_id\\n_atom_site.auth_comp_id\\n_atom_site.auth_asym_id\\n_atom_site.auth_atom_id\\n_atom_site.B_iso_or_equiv\\n_atom_site.Cartn_x\\n_atom_site.Cartn_y\\n_atom_site.Cartn_z\\n_atom_site.pdbx_PDB_model_num\\n_atom_site.id\\n_atom_site.occupancy\\nATOM C CA . VAL A 1 1 . 1 VAL A CA 37.71 -9.7 14.1 -5.4 1 2 1.0\\nATOM C CA . GLY B 2 1 . 1 GLY B CA 46.60 1.0 2.0 3.0 1 3 1.0\\n', encoding='utf-8')",
    "    atoms, bvals, residues = screen.parse_cif_atoms(cif)",
    "    assert screen.chain_lengths(atoms) == {'A': 1, 'B': 1}",
    "    assert bvals['A'] == [37.71]",
    "    assert ('B', 1) in residues",
    "    protenix_root = Path(tmp) / '04_protenix_output'",
    "    predictions = protenix_root / 'design1' / 'seed_42' / 'predictions'",
    "    predictions.mkdir(parents=True)",
    "    (predictions / 'design1_seed_42_summary_confidence_sample_0.json').write_text('{\"iptm\": 0.9, \"ptm\": 0.8, \"ranking_score\": 0.7}', encoding='utf-8')",
    "    (predictions / 'design1_seed_42_sample_0.cif').write_text(cif.read_text(encoding='utf-8'), encoding='utf-8')",
    "    chain_map_dir = Path(tmp) / '03_protenix_input_json'",
    "    chain_map_dir.mkdir()",
    "    (chain_map_dir / 'design1.chain_map.json').write_text('{\"T\": {\"protenix_chain\": \"B\", \"sequence_length\": 2, \"residue_map\": [{\"original_residue\": 126, \"protenix_residue\": 1}, {\"original_residue\": 127, \"protenix_residue\": 2}]}}', encoding='utf-8')",
    "    old_argv = sys.argv",
    "    sys.argv = ['screen', '--protenix-root', str(protenix_root), '--out-dir', str(Path(tmp) / 'screen_fail'), '--target-pdb', str(target), '--hotspots', '[Z45]']",
    "    try:",
    "        assert screen.main() == 3",
    "    finally:",
    "        sys.argv = old_argv",
  ].join("\n");
  execFileSync(python, ["-c", code]);
});

test("runner NPU Broker loads allowlisted workloads from config", async (context) => {
  const fixture = await workspaceFixture(context);
  const python = pythonForTest();
  if (!python) {
    assert.fail("Python interpreter unavailable");
    return;
  }
  const managerScript = resolve(fixture.dataDir, "custom_manager.py");
  await writeFile(managerScript, [
    "import json",
    "import sys",
    "from pathlib import Path",
    "",
    "def read_json(path):",
    "    return json.loads(path.open(encoding='utf-8').read())",
    "",
    "def resolve_config(cfg):",
    "    cfg = dict(cfg)",
    "    workspace = Path(cfg['workspace']).resolve()",
    "    cfg['workspace'] = str(workspace)",
    "    cfg['run_dir'] = str(workspace / 'runs' / cfg.get('run_name', 'custom-test-run'))",
    "    cfg['python'] = sys.executable",
    "    return cfg",
    "",
    "def validate_format(cfg):",
    "    return []",
    "",
    "def validate_paths(cfg):",
    "    return [], []",
    "",
    "def command_for_full_run(cfg):",
    "    code = \"from pathlib import Path; import sys; Path(sys.argv[1]).write_text('custom:' + sys.argv[2], encoding='utf-8'); print('custom workload ok')\"",
    "    return [cfg['python'], '-c', code, str(Path(cfg['workspace']) / 'custom-result.txt'), cfg.get('run_name', '')]",
  ].join("\n"));
  const workloadConfig = resolve(fixture.dataDir, "npu-workloads.json");
  await writeFile(workloadConfig, JSON.stringify({
    workloads: [{
      command: {
        args: [
          "${repo:services/runner/workloads/antibody-manager-adapter.py}",
          managerScript,
          "${input:configPath}",
          "${workspaceRoot}",
        ],
        program: "${python}",
      },
      description: "Run a test configured workload.",
      id: "project.custom.v1",
      label: "Configured custom workload",
      phase: "project",
    }],
  }));
  await mkdir(resolve(fixture.workspaceRoot, "antibody_pipeline"), { recursive: true });
  await writeFile(resolve(fixture.workspaceRoot, "antibody_pipeline", "config.json"), JSON.stringify({
    run_name: "configured-workload-test",
    workspace: "/workspace/antibody_pipeline",
  }));
  const server = createRunnerServer({
    ...config(fixture.dataDir),
    npuPythonPath: python,
    npuWorkloadConfigPath: workloadConfig,
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => server.close(() => resolveClose())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const workloads = await (await fetch(`${origin}/npu/workloads`, {
    headers: { authorization: "Bearer runner-test-token" },
  })).json() as NpuWorkloadDescriptor[];
  assert.deepEqual(workloads.map((workload) => workload.id), ["project.custom.v1"]);
  assert.deepEqual(workloads[0]?.requiredInputs, ["configPath"]);

  const submitted = await (await fetch(`${origin}/npu/jobs`, signedExecutionInit("runner-test-token", {
    inputs: { configPath: "antibody_pipeline/config.json" },
    jobId: "configured-custom-job",
    sessionId: "session-test",
    workloadId: "project.custom.v1",
    workspaceRoot: fixture.workspaceRoot,
  }))).json() as NpuJob;
  assert.equal(submitted.state, "queued");

  const job = await settledNpuJob(origin, submitted);
  assert.equal(job.state, "succeeded", job.logs.stderr || job.logs.stdout);
  assert.match(job.logs.stdout, /custom workload ok/);
  assert.equal(await readFile(resolve(fixture.workspaceRoot, "antibody_pipeline", "custom-result.txt"), "utf8"), "custom:configured-workload-test");
});

test("runner NPU Broker rejects repo command templates that resolve outside the repository", async (context) => {
  const fixture = await workspaceFixture(context);
  const workloadConfig = resolve(fixture.dataDir, "npu-workloads.json");
  await writeFile(workloadConfig, JSON.stringify({
    workloads: [{
      command: { program: "${repo:..}", args: [] },
      description: "Unsafe repo path test workload.",
      id: "project.repo-escape.v1",
      label: "Repo escape",
      phase: "project",
    }],
  }));
  const server = createRunnerServer({
    ...config(fixture.dataDir),
    npuWorkloadConfigPath: workloadConfig,
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => server.close(() => resolveClose())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const submitted = await (await fetch(`${origin}/npu/jobs`, signedExecutionInit("runner-test-token", {
    jobId: "repo-escape-job",
    sessionId: "session-test",
    workloadId: "project.repo-escape.v1",
    workspaceRoot: fixture.workspaceRoot,
  }))).json() as NpuJob;
  assert.equal(submitted.state, "queued");

  const job = await settledNpuJob(origin, submitted);
  assert.equal(job.state, "failed");
  assert.match(job.error ?? "", /repo: path must resolve inside the repository/);
});

test("runner NPU Broker marks active persisted jobs interrupted on restart", async (context) => {
  const fixture = await workspaceFixture(context);
  const now = new Date().toISOString();
  await mkdir(resolve(fixture.dataDir, "npu-jobs"), { recursive: true });
  await writeFile(resolve(fixture.dataDir, "npu-jobs", "jobs.json"), JSON.stringify({
    jobs: [{
      createdAt: now,
      id: "was-running",
      inputs: {},
      logs: { stderr: "", stdout: "", truncated: false },
      sessionId: "session-test",
      state: "running",
      updatedAt: now,
      workloadId: "npu.smoke_test",
      workspaceRoot: fixture.workspaceRoot,
    }],
  }));
  const server = createRunnerServer(config(fixture.dataDir));
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => server.close(() => resolveClose())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const job = await (await fetch(`${origin}/npu/jobs/was-running?session_id=session-test`, {
    headers: { authorization: "Bearer runner-test-token" },
  })).json() as NpuJob;
  assert.equal(job.state, "interrupted");
  assert.match(job.error ?? "", /Runner restarted/);
});

test("runner execute endpoint runs signed Python", async (context) => {
  const fixture = await workspaceFixture(context);
  const server = createRunnerServer(config(fixture.dataDir));
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => server.close(() => resolveClose())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const response = await fetch(`${origin}/execute`, signedExecutionInit("runner-test-token", {
    agentId: "main",
    code: "print('ok')",
    executionId: "http-execution",
    permissionEpoch: epoch(),
    workspaceRoot: fixture.workspaceRoot,
  }));
  assert.equal(response.status, 200);
  const body = await response.json() as PythonExecutionResult;
  assert.equal(body.exitCode, 0);
  assert.match(body.stdout, /ok/);
  assert.equal(body.cgroupMode, RESOURCE_LIMIT_MODE);
});

test("runner returns 400 for a signed shell request without agentId and leaves no runtime state", async (context) => {
  const fixture = await workspaceFixture(context);
  const runnerConfig = config(fixture.dataDir);
  const profiles = new SessionEnvProfileStore();
  const shellSessions = new ShellSessionManager({
    bwrapPath: runnerConfig.bwrapPath,
    dataDir: runnerConfig.dataDir,
    execTimeoutMs: runnerConfig.execTimeoutMs,
    idleTimeoutMs: 0,
    maxOutputBytes: runnerConfig.maxOutputBytes,
    maxWorkspaceBytes: runnerConfig.maxWorkspaceBytes,
  }, profiles);
  const server = createRunnerServer(runnerConfig, undefined, undefined, shellSessions, profiles);
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => server.close(() => resolveClose())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const response = await fetch(`${origin}/execute-shell`, signedExecutionInit("runner-test-token", {
    code: "export SHOULD_NOT_EXIST=invalid",
    executionId: "missing-agent-id",
    kernelMode: "persistent",
    permissionEpoch: epoch(),
    workspaceRoot: fixture.workspaceRoot,
  }));
  assert.equal(response.status, 400);
  assert.equal(typeof (await response.json() as { error?: unknown }).error, "string");

  const status = await (await fetch(`${origin}/status`, {
    headers: { authorization: "Bearer runner-test-token" },
  })).json() as RunnerRuntimeStatus;
  assert.deepEqual(status.activeExecutions, []);
  assert.deepEqual(status.kernels, []);
  assert.deepEqual(shellSessions.list(), []);
  assert.equal(profiles.get("session-test", undefined as unknown as string, "epoch-test"), undefined);
});

test("runner status reports an active execution and removes it after completion", async (context) => {
  const fixture = await workspaceFixture(context);
  const server = createRunnerServer(config(fixture.dataDir));
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => server.close(() => resolveClose())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const execution = fetch(`${origin}/execute`, signedExecutionInit("runner-test-token", {
    agentId: "main",
    code: "import time\ntime.sleep(0.2)\nprint('done')",
    executionId: "status-execution",
    permissionEpoch: epoch(),
    workspaceRoot: fixture.workspaceRoot,
  }));
  let active: RunnerRuntimeStatus;
  const deadline = Date.now() + 5000;
  do {
    active = await (await fetch(`${origin}/status`, {
      headers: { authorization: "Bearer runner-test-token" },
    })).json() as RunnerRuntimeStatus;
    if (active.activeExecutions[0]?.status === "running") break;
    await new Promise((done) => setTimeout(done, 10));
  } while (Date.now() < deadline);
  assert.equal(active.activeExecutions[0]?.agentId, "main");
  assert.equal(active.activeExecutions[0]?.executionId, "status-execution");
  assert.equal(active.activeExecutions[0]?.sessionId, "session-test");
  assert.equal(active.activeExecutions[0]?.status, "running");

  assert.equal((await execution).status, 200);
  const completed = await (await fetch(`${origin}/status`, {
    headers: { authorization: "Bearer runner-test-token" },
  })).json() as RunnerRuntimeStatus;
  assert.deepEqual(completed.activeExecutions, []);
});

test("runner aborts a disconnected sandbox and removes cancelled queued work from status", async (context) => {
  let server: ReturnType<typeof createRunnerServer>;
  const fixture = await workspaceFixture(context, async () => { if (server) await stopRunnerServer(server); });
  server = createRunnerServer({ ...config(fixture.dataDir), execTimeoutMs: 0 });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const status = async () => await (await fetch(`${origin}/status`, {
    headers: { authorization: "Bearer runner-test-token" },
  })).json() as RunnerRuntimeStatus;
  const waitFor = async (predicate: (value: RunnerRuntimeStatus) => boolean) => {
    const startedAt = Date.now();
    const deadline = startedAt + 5_000;
    let current: RunnerRuntimeStatus | undefined;
    while (Date.now() < deadline) {
      current = await status();
      if (predicate(current)) return current;
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 10));
    }
    // The deadline is wall-clock based so CPU pressure cannot silently shorten
    // the cancellation grace period by making individual status polls slower.
    throw new Error(`Runner status did not reach the expected state after ${Date.now() - startedAt} ms: `
      + JSON.stringify(current));
  };

  const runningController = new AbortController();
  const running = fetch(`${origin}/execute`, {
    ...signedExecutionInit("runner-test-token", {
      agentId: "main",
      // Keep the sandbox busy while the disconnect arrives. The runner itself
      // must still observe the abort and kill the whole sandbox process group.
      code: "while True:\n    pass",
      executionId: "cancel-running",
      executionTimeoutMs: 0,
      permissionEpoch: epoch(),
      workspaceRoot: fixture.workspaceRoot,
    }),
    signal: runningController.signal,
  }).then(() => "completed", (error: Error) => error.name);
  await waitFor((current) => current.activeExecutions.some(
    (execution) => execution.executionId === "cancel-running" && execution.status === "running",
  ));

  const queuedController = new AbortController();
  const queued = fetch(`${origin}/execute`, {
    ...signedExecutionInit("runner-test-token", {
      agentId: "main",
      code: "print('must not run')",
      executionId: "cancel-queued",
      executionTimeoutMs: 0,
      permissionEpoch: epoch(),
      workspaceRoot: fixture.workspaceRoot,
    }),
    signal: queuedController.signal,
  }).then(() => "completed", (error: Error) => error.name);
  await waitFor((current) => current.activeExecutions.some(
    (execution) => execution.executionId === "cancel-queued" && execution.status === "queued",
  ));

  queuedController.abort();
  assert.equal(await queued, "AbortError");
  const afterQueuedCancellation = await waitFor((current) => current.activeExecutions.length === 1);
  assert.equal(afterQueuedCancellation.activeExecutions[0]?.executionId, "cancel-running");

  runningController.abort();
  assert.equal(await running, "AbortError");
  await waitFor((current) => current.activeExecutions.length === 0);
  await stopRunnerServer(server);
  // Stop joins handlers and their final log writes, even after status is empty.
  await rm(fixture.dataDir, { recursive: true, force: true });
  await new Promise(done => setTimeout(done, 200));
  await assert.rejects(stat(fixture.dataDir), { code: "ENOENT" });
});

for (const sharedWorkspace of [false, true]) test(sharedWorkspace
  ? "runner serializes different Session-Agent queues that name the same Workspace"
  : "runner executes different Session-Agent workspaces concurrently", async (context) => {
  const fixture = await workspaceFixture(context);
  const other = resolve(fixture.dataDir, "projects", "parallel-workspace");
  await mkdir(other, { recursive: true });
  const server = createRunnerServer(config(fixture.dataDir));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  context.after(() => new Promise<void>((done) => server.close(() => done())));
  const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  let finished = false;
  const responses = Promise.all(["subagent:one", "subagent:two"].map((agentId, index) =>
    fetch(origin + "/execute-shell", signedExecutionInit("runner-test-token", {
      agentId, executionId: "parallel-" + index, code: "sleep 1; echo complete", kernelMode: "ephemeral",
      permissionEpoch: epoch(), workspaceRoot: index === 0 || sharedWorkspace ? fixture.workspaceRoot : other,
    })))).then((value) => { finished = true; return value; });
  let maximumActive = 0;
  let lastStatus: RunnerRuntimeStatus | undefined;
  const deadline = Date.now() + 10_000;
  while (!finished && Date.now() < deadline) {
    const status = await (await fetch(origin + "/status", {
      headers: { authorization: "Bearer runner-test-token" },
    })).json() as RunnerRuntimeStatus;
    lastStatus = status;
    maximumActive = Math.max(maximumActive, status.activeExecutions.filter((value) => value.status === "running").length);
    await new Promise((done) => setTimeout(done, 10));
  }
  const completed = await responses;
  assert.deepEqual(completed.map((response) => response.status), [200, 200]);
  // A shell that answers non-zero has already said why, in the fields these
  // assertions used to drop: the bodies were parsed inline and discarded, so
  // when one guest-tier run failed here it left `1 !== 0` and nothing else to
  // look at. Both results and the last status travel into the message instead.
  const results = await Promise.all(completed.map(
    (response) => response.json() as Promise<ShellExecutionResult>));
  const evidence = JSON.stringify({ maximumActive, lastStatus, results });
  for (const result of results) assert.equal(result.exitCode, 0, evidence);
  assert.equal(maximumActive, sharedWorkspace ? 1 : 2, evidence);
});

test("execution endpoints reject persistent workers before running code, including once grants and remote roots", async (context) => {
  const fixture = await workspaceFixture(context);
  const server = createRunnerServer(config(fixture.dataDir));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  context.after(() => new Promise<void>((done) => server.close(() => done())));
  const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  for (const endpoint of ["/execute", "/execute-shell", "/shell-executions"]) {
    for (const language of ["python", "r"]) for (const once of [false, true]) {
      const response = await fetch(origin + endpoint, signedExecutionInit("runner-test-token", {
        agentId: "main", executionId: randomUUID(), kernelMode: "persistent", language,
        code: "touch must-not-exist", runnerWorkspaceKey: "must-not-create/workspace",
        workspaceRoot: fixture.workspaceRoot, permissionEpoch: { ...epoch(), ...(once ? { executeGrantScope: "once" } : {}) },
      }));
      assert.equal(response.status, 400);
      assert.match(JSON.stringify(await response.json()), /persistent runtimes are no longer supported/);
    }
  }
  await assert.rejects(stat(resolve(fixture.dataDir, "remote-workspaces")), { code: "ENOENT" });
  const status = await (await fetch(origin + "/status", { headers: { authorization: "Bearer runner-test-token" } })).json() as RunnerRuntimeStatus;
  assert.deepEqual(status.kernels, []); assert.deepEqual(status.activeExecutions, []);
});

test("legacy ephemeral calls do not inherit Shell cwd, exports or a historical profile", async (context) => {
  const fixture = await workspaceFixture(context);
  await mkdir(resolve(fixture.workspaceRoot, "old"));
  const profiles = new SessionEnvProfileStore();
  profiles.update("session-test", "main", "epoch-test", "/workspace/old", { FOO: "historical" });
  const server = createRunnerServer(config(fixture.dataDir), undefined, undefined, undefined, profiles);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  context.after(() => new Promise<void>((done) => server.close(() => done())));
  const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const execute = async (path: string, code: string) => {
    const response = await fetch(origin + path, signedExecutionInit("runner-test-token", {
      agentId: "main", executionId: randomUUID(), code, permissionEpoch: epoch(), workspaceRoot: fixture.workspaceRoot,
    }));
    assert.equal(response.status, 200);
    const result = await response.json() as ShellExecutionResult;
    assert.equal(result.exitCode, 0, result.stderr); assert.equal(result.kernelMode, "ephemeral");
    return result;
  };
  await execute("/execute-shell", "export FOO=current; cd old; echo first");
  assert.equal((await execute("/execute-shell", 'printf "%s|%s" "$PWD" "${FOO-unset}"')).stdout, "/workspace|unset");
  assert.equal((await execute("/execute", "import os; print(os.getcwd() + '|' + os.environ.get('FOO', 'unset'))")).stdout.trim(), "/workspace|unset");
});

test("a runner started for an SSH tunnel listens on a private socket and opens no port", async (context) => {
  const fixture = await workspaceFixture(context);
  // Short path: a Unix socket address is limited to about 100 bytes, and the
  // per-test data directory is already long.
  const socketPath = resolve(await mkdtemp(resolve(tmpdir(), "sd-sock-")), "runner.sock");
  const server = await startRunnerServer({ ...config(fixture.dataDir), socketPath });
  context.after(() => new Promise<void>((resolveClose) => server.close(() => resolveClose())));
  context.after(() => rm(dirname(socketPath), { force: true, recursive: true }));

  assert.equal(server.address(), socketPath);
  assert.equal((await stat(socketPath)).mode & 0o777, 0o600);
  const health = await new Promise<RunnerHealth>((resolveBody, reject) => {
    const request = httpRequest({ path: "/health", socketPath, headers: { authorization: "Bearer runner-test-token" } }, (response) => {
      let body = "";
      response.on("data", (chunk: Buffer) => { body += chunk.toString("utf8"); });
      response.once("end", () => resolveBody(JSON.parse(body) as RunnerHealth));
    });
    request.once("error", reject);
    request.end();
  });
  assert.equal(health.status, "ok");
  assert.equal(health.platform, process.platform);
});

test("a runner started with a deep data directory still offers network access", async (context) => {
  // The socket historically lived in `<dataDir>/eg`; startRunnerServer now
  // chooses a short runtime directory, so a deep data directory is only a
  // storage location again.
  const root = await mkdtemp(resolve(tmpdir(), "sd-deep-"));
  const dataDir = resolve(root, "x".repeat(MAX_UNIX_SOCKET_PATH_BYTES));
  const socketPath = resolve(await mkdtemp(resolve(tmpdir(), "sd-sock-")), "runner.sock");
  const server = await startRunnerServer({ ...config(dataDir), socketPath });
  context.after(() => new Promise<void>((resolveClose) => server.close(() => resolveClose())));
  context.after(() => rm(root, { force: true, recursive: true }));
  context.after(() => rm(dirname(socketPath), { force: true, recursive: true }));

  const health = await new Promise<RunnerHealth>((resolveBody, reject) => {
    const request = httpRequest({ path: "/health", socketPath, headers: { authorization: "Bearer runner-test-token" } }, (response) => {
      let body = "";
      response.on("data", (chunk: Buffer) => { body += chunk.toString("utf8"); });
      response.once("end", () => resolveBody(JSON.parse(body) as RunnerHealth));
    });
    request.once("error", reject);
    request.end();
  });
  assert.doesNotMatch(health.sandboxNetwork.unavailableReason ?? "", /Unix socket path limit/);
});

test("the runner socket is configured by environment like every other listener setting", () => {
  const socketConfig = loadRunnerConfig({
    SCIENCE_AGENT_DATA_DIR: "/tmp/data",
    SCIENCE_AGENT_RUNNER_SOCKET: "/tmp/data/run/runner.sock",
  }, "/tmp");
  assert.equal(socketConfig.socketPath, "/tmp/data/run/runner.sock");
  assert.equal(loadRunnerConfig({}, "/tmp").socketPath, undefined);
});

test("managed recovery HTTP contract returns original receipts, scoped conflicts and restart identity without launching a sandbox", async context => {
  const { dataDir, workspaceRoot } = await workspaceFixture(context);
  // This is the HTTP/ledger contract test, not sandbox or NPU acceptance.
  context.mock.method(RunnerReadiness.prototype, "get", async () => ({
    instanceId: "mock-readiness", checkedAt: new Date().toISOString(), sandbox: "bubblewrap",
    dependencyAvailable: true, sandboxUsable: true, ready: true, reason: "ready",
  }));
  const submit = ExecutionManager.prototype.submit;
  const close = ExecutionManager.prototype.close;
  const managerShutdowns: Promise<void>[] = [];
  context.mock.method(ExecutionManager.prototype, "close", function(this: ExecutionManager) {
    const shutdown = close.call(this);
    managerShutdowns.push(shutdown);
    return shutdown;
  });
  let launches = 0;
  context.mock.method(ExecutionManager.prototype, "submit", function(this: ExecutionManager, input: ShellExecutionRequest) {
    return submit.call(this, input, async (_signal, log) => {
      launches += 1;
      log("stdout", Buffer.from("训练🧬\n"));
      return {
        executionId: input.executionId, environmentRevisionId: "test-revision", exitCode: 0, stdout: "训练🧬\n", stderr: "",
        createdFiles: [], modifiedFiles: [], language: "shell", kernelMode: "ephemeral", kernelId: `ephemeral:${input.executionId}`,
        cgroupMode: "none", sandbox: "bubblewrap", environmentVariables: {}, networkPolicy: "none", runnerVersion: "test",
        workingDirectory: "/workspace", startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
      };
    });
  });
  const server = createRunnerServer({ ...config(dataDir), npuBrokerEnabled: false });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  context.after(() => new Promise<void>(done => server.close(() => done())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const health = await fetch(`${origin}/health`, { headers: { authorization: "Bearer runner-test-token" } })
    .then(response => response.json()) as RunnerHealth;
  assert.equal(health.capabilities?.executionRecoveryVersion, 1);
  assert.ok(health.runnerInstanceId);
  assert.ok(health.runnerBootId);
  const input = { agentId: "main", executionId: "cpu-http", workspaceRoot, permissionEpoch: epoch(), code: "mock command" };
  const first = await fetch(`${origin}/shell-executions`, signedExecutionInit("runner-test-token", input));
  assert.equal(first.status, 202);
  const accepted = await first.json() as import("@sciencediscovery/schema").ManagedExecution;
  assert.equal(accepted.receipt?.runnerInstanceId, health.runnerInstanceId);
  const duplicate = await fetch(`${origin}/shell-executions`, signedExecutionInit("runner-test-token", input));
  assert.equal(duplicate.status, 200);
  assert.equal((await duplicate.json() as import("@sciencediscovery/schema").ManagedExecution).receipt?.requestDigest, accepted.receipt?.requestDigest);
  for (const changed of [{ ...input, code: "changed" }, { ...input, agentId: "another-agent" }]) {
    const conflict = await fetch(`${origin}/shell-executions`, signedExecutionInit("runner-test-token", changed));
    assert.equal(conflict.status, 409);
    assert.deepEqual(await conflict.json(), { error: "Execution ID conflicts with an existing submission", code: "EXECUTION_ID_CONFLICT" });
  }
  const owner = new URLSearchParams({ sessionId: input.permissionEpoch.sessionId, agentId: input.agentId });
  const headers = { authorization: "Bearer runner-test-token" };
  // The execution finishes in the background; wait against a deadline, not a count of polls.
  const execution = await waitUntil(
    async () => await fetch(`${origin}/shell-executions/cpu-http?${owner}`, { headers }).then(response => response.json()) as typeof accepted,
    (current) => current.state !== "queued" && current.state !== "running",
    { intervalMs: 5, description: "managed execution cpu-http finishing", describe: (current) => `state ${current.state}` },
  );
  assert.equal(execution.state, "completed");
  assert.equal(launches, 1);
  assert.equal(execution.evidence?.processTerminated, true);
  const logs = await fetch(`${origin}/shell-executions/cpu-http/logs?${owner}`, { headers }).then(response => response.json());
  assert.equal((logs as { chunks: { text: string }[] }).chunks.map(chunk => chunk.text).join(""), "训练🧬\n");
  const unauthorizedOwner = await fetch(`${origin}/shell-executions/cpu-http?sessionId=other&agentId=main`, { headers });
  assert.equal(unauthorizedOwner.status, 404);
  assert.deepEqual(await unauthorizedOwner.json(), { error: "Execution not found for this Agent", code: "EXECUTION_NOT_FOUND" });
  await new Promise<void>(done => server.close(() => done()));
  await Promise.all(managerShutdowns); // HTTP close precedes the async execution/lease drain.
  const restarted = createRunnerServer({ ...config(dataDir), npuBrokerEnabled: false });
  await new Promise<void>(done => restarted.listen(0, "127.0.0.1", done));
  context.after(() => new Promise<void>(done => restarted.close(() => done())));
  const secondOrigin = `http://127.0.0.1:${(restarted.address() as AddressInfo).port}`;
  const restartedHealth = await fetch(`${secondOrigin}/health`, { headers: { authorization: "Bearer runner-test-token" } })
    .then(response => response.json()) as RunnerHealth;
  assert.equal(restartedHealth.runnerInstanceId, health.runnerInstanceId);
  assert.notEqual(restartedHealth.runnerBootId, health.runnerBootId);
  const replay = await fetch(`${secondOrigin}/shell-executions`, signedExecutionInit("runner-test-token", input));
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), execution);
  assert.deepEqual(await fetch(`${secondOrigin}/shell-executions/cpu-http/logs?${owner}`, { headers }).then(response => response.json()), logs);
  assert.equal(launches, 1);
});

test("health marks egress unavailable when the fallback socket directory cannot hold its socket", async (context) => {
  const dataDir = resolve(tmpdir(), "x".repeat(MAX_UNIX_SOCKET_PATH_BYTES));
  const socketPath = new EgressGatewayRegistry(dataDir).socketPath("capability");
  assert.ok(Buffer.byteLength(socketPath) > MAX_UNIX_SOCKET_PATH_BYTES);

  const server = createRunnerServer(config(dataDir));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  context.after(() => new Promise<void>((done) => server.close(() => done())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const health = await (await fetch(`${origin}/health`, { headers: { authorization: "Bearer runner-test-token" } })).json() as RunnerHealth;

  assert.equal(health.sandboxNetwork.available, false);
  assert.deepEqual(health.sandboxNetwork.modes, ["none"]);
  assert.match(health.sandboxNetwork.unavailableReason ?? "", /Unix socket path limit/);
  assert.match(health.sandboxNetwork.unavailableReason ?? "", /SCIENCE_DISCOVERY_DATA_DIR/);
});

test("health keeps egress available for a deep data directory when the socket directory is short", async (context) => {
  // startRunnerServer puts the socket in a short runtime directory, so the
  // configured data directory no longer decides whether network access works.
  const dataDir = resolve(tmpdir(), "x".repeat(MAX_UNIX_SOCKET_PATH_BYTES));
  const socketRoot = await mkdtemp(resolve(tmpdir(), "sciencediscovery-egress-root-"));
  const gateways = new EgressGatewayRegistry(dataDir, undefined, undefined, socketRoot);

  const server = createRunnerServer(config(dataDir), undefined, undefined, undefined, undefined, undefined, gateways);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  context.after(async () => {
    await new Promise<void>((done) => server.close(() => done()));
    await gateways.close();
    await rm(socketRoot, { force: true, recursive: true });
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const health = await (await fetch(`${origin}/health`, { headers: { authorization: "Bearer runner-test-token" } })).json() as RunnerHealth;

  assert.equal(dirname(gateways.socketPath("capability")), socketRoot);
  assert.ok(Buffer.byteLength(gateways.socketPath("capability")) <= MAX_UNIX_SOCKET_PATH_BYTES);
  assert.doesNotMatch(health.sandboxNetwork.unavailableReason ?? "", /Unix socket path limit/);
});

// --- External environments (#2252, PR1) ---------------------------------

async function externalServerFixture(
  context: { after: (callback: () => Promise<void>) => void },
  options: { baseOutsidePrefix?: boolean; standaloneVersioned?: boolean } = {},
) {
  const { dataDir, workspaceRoot } = await workspaceFixture(context);
  const prefix = resolve(dataDir, "external", "envs", "sci");
  await mkdir(resolve(prefix, "bin"), { recursive: true });
  const interpreter = resolve(prefix, "bin", options.standaloneVersioned ? "python3.12" : "python");
  // A normal venv keeps the stub inside the prefix; the base-outside variant
  // has a link into a runtime tree the sandbox must mount too (#2252).
  const base = resolve(dataDir, "external", "base-runtime");
  const stub = options.baseOutsidePrefix ? resolve(base, "bin", "python3.12") : interpreter;
  await mkdir(dirname(stub), { recursive: true });
  await writeFile(stub, [
    "#!/bin/sh",
    "if [ \"$#\" -eq 2 ] && [ \"$1\" = \"-I\" ] && [ \"$2\" = \"-\" ]; then echo external-python-marker; exit 0; fi",
    "case \"$*\" in",
    "  *external-marker*) echo external-marker ;;",
    "  *versioned-shim*) echo versioned-shim-ran ;;",
    "  *\"print('ok')\"*) echo ok ;;",
    `  *) printf '%s\\n' '${JSON.stringify({
      version: "3.12.4",
      platform: "linux",
      machine: "x86_64",
      executable: interpreter,
      packages: [{ name: "numpy", version: "1.26.0" }],
    })}' ;;`,
    "esac",
    "",
  ].join("\n"));
  await chmod(stub, 0o755);
  if (options.standaloneVersioned) {
    const stdlib = resolve(prefix, "lib", "python3.12");
    await mkdir(stdlib, { recursive: true });
    await writeFile(resolve(stdlib, "os.py"), "");
  } else {
    if (options.baseOutsidePrefix) await symlink(stub, interpreter);
    await writeFile(resolve(prefix, "pyvenv.cfg"), options.baseOutsidePrefix ? `home = ${resolve(base, "bin")}\n` : "home = /usr/bin\n");
  }
  const store = new EnvironmentStore({
    allowedChannels: ["conda-forge"],
    bwrapPath: config(dataDir).bwrapPath,
    enabled: true,
    platform: "linux",
    root: resolve(dataDir, "scientific-envs"),
    runnerVersion: "test",
  });
  await store.initialize();
  const server = createRunnerServer({ ...config(dataDir), scientificEnvsEnabled: true }, store);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  context.after(() => new Promise<void>((done) => server.close(() => done())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const headers = { authorization: "Bearer runner-test-token", "content-type": "application/json" };
  return { dataDir, headers, interpreter, origin, prefix, store, workspaceRoot };
}

test("an external execution follows a venv link into its base runtime", async (context) => {
  const fixture = await externalServerFixture(context, { baseOutsidePrefix: true });
  const validation = await (await fetch(`${fixture.origin}/environments/validate-external`, {
    body: JSON.stringify({ interpreterPath: fixture.prefix }),
    headers: fixture.headers,
    method: "POST",
  })).json() as import("@sciencediscovery/schema").ExternalEnvironmentValidationResult;
  assert.equal(validation.status, "valid", validation.error ?? "");

  const createdResponse = await fetch(`${fixture.origin}/environments`, {
    body: JSON.stringify({ interpreterPath: fixture.interpreter, kind: "external", language: "python", name: "sci" }),
    headers: fixture.headers,
    method: "POST",
  });
  const created = await createdResponse.json() as import("@sciencediscovery/schema").Environment;
  assert.equal(createdResponse.status, 201);

  const shell = await fetch(`${fixture.origin}/execute-shell`, signedExecutionInit("runner-test-token", {
    agentId: "main",
    code: "python -c 'print(\"external-marker\")'",
    environmentId: created.id,
    executionId: "external-base-shell",
    permissionEpoch: { ...epoch(), environmentRevisionId: created.currentRevisionId },
    workspaceRoot: fixture.workspaceRoot,
  }));
  const shellText = await shell.text();
  assert.equal(shell.status, 200, shellText);
  assert.match((JSON.parse(shellText) as ShellExecutionResult).stdout, /external-marker/);

  const python = await fetch(`${fixture.origin}/execute`, signedExecutionInit("runner-test-token", {
    agentId: "main",
    code: "print('host-python-ran')",
    environmentRevisionId: created.currentRevisionId,
    executionId: "external-base-python",
    permissionEpoch: { ...epoch(), environmentRevisionId: created.currentRevisionId },
    workspaceRoot: fixture.workspaceRoot,
  }));
  const pythonText = await python.text();
  assert.equal(python.status, 200, pythonText);
  assert.match((JSON.parse(pythonText) as PythonExecutionResult).stdout, /external-python-marker/);
});

test("a standalone environment with only bin/python3.12 runs in shell and Python execution", async (context) => {
  const fixture = await externalServerFixture(context, { standaloneVersioned: true });
  const validation = await (await fetch(`${fixture.origin}/environments/validate-external`, {
    body: JSON.stringify({ interpreterPath: fixture.prefix }),
    headers: fixture.headers,
    method: "POST",
  })).json() as import("@sciencediscovery/schema").ExternalEnvironmentValidationResult;
  assert.equal(validation.status, "valid", validation.error ?? "");
  assert.equal(validation.flavor, "standalone");
  assert.match(validation.interpreterPath ?? "", /bin\/python3\.12$/u);

  const createdResponse = await fetch(`${fixture.origin}/environments`, {
    body: JSON.stringify({ interpreterPath: fixture.interpreter, kind: "external", language: "python", name: "standalone-sci" }),
    headers: fixture.headers,
    method: "POST",
  });
  const created = await createdResponse.json() as import("@sciencediscovery/schema").Environment;
  assert.equal(createdResponse.status, 201, JSON.stringify(created));

  const shell = await fetch(`${fixture.origin}/execute-shell`, signedExecutionInit("runner-test-token", {
    agentId: "main",
    code: "python -c 'print(\"versioned-shim\")'; python3 -c 'print(\"versioned-shim\")'",
    environmentId: created.id,
    executionId: "external-standalone-shell",
    permissionEpoch: { ...epoch(), environmentRevisionId: created.currentRevisionId },
    workspaceRoot: fixture.workspaceRoot,
  }));
  const shellText = await shell.text();
  assert.equal(shell.status, 200, shellText);
  const shellStdout = (JSON.parse(shellText) as ShellExecutionResult).stdout;
  assert.equal(shellStdout.trim().split("\n").filter(line => line === "versioned-shim-ran").length, 2, shellStdout);

  const python = await fetch(`${fixture.origin}/execute`, signedExecutionInit("runner-test-token", {
    agentId: "main",
    code: "print('standalone-python')",
    environmentRevisionId: created.currentRevisionId,
    executionId: "external-standalone-python",
    permissionEpoch: { ...epoch(), environmentRevisionId: created.currentRevisionId },
    workspaceRoot: fixture.workspaceRoot,
  }));
  const pythonText = await python.text();
  assert.equal(python.status, 200, pythonText);
  assert.match((JSON.parse(pythonText) as PythonExecutionResult).stdout, /external-python-marker/);
});

test("Runner attaches external environment codes to its error body", async (context) => {
  const fixture = await externalServerFixture(context);
  const create = async (name: string) => fetch(`${fixture.origin}/environments`, {
    body: JSON.stringify({ interpreterPath: fixture.interpreter, kind: "external", language: "python", name }),
    headers: fixture.headers,
    method: "POST",
  });
  const createdResponse = await create("sci");
  const created = await createdResponse.json() as import("@sciencediscovery/schema").Environment;
  assert.equal(createdResponse.status, 201);

  const unauthorized = await fetch(`${fixture.origin}/environments/${encodeURIComponent(created.id)}/install`, {
    body: JSON.stringify({ manager: "pip", packages: ["numpy"] }),
    headers: fixture.headers,
    method: "POST",
  });
  assert.equal(unauthorized.status, 400);
  assert.equal((await unauthorized.json() as { code?: string }).code, "ENVIRONMENT_NOT_AUTHORIZED");

  const duplicate = await create("sci-copy");
  assert.equal(duplicate.status, 400);
  assert.equal((await duplicate.json() as { code?: string }).code, "ENVIRONMENT_ALREADY_REGISTERED");
});


test("Runner exposes, validates and executes an external environment without a managed starter", async (context) => {
  const fixture = await externalServerFixture(context);
  const health = await (await fetch(`${fixture.origin}/health`, {
    headers: { authorization: "Bearer runner-test-token" },
  })).json() as RunnerHealth;
  assert.equal(health.scientificEnvs.external?.supported, true);
  assert.equal(health.scientificEnvs.available, false, "managed setup has not run");

  const validation = await (await fetch(`${fixture.origin}/environments/validate-external`, {
    body: JSON.stringify({ interpreterPath: fixture.prefix }),
    headers: fixture.headers,
    method: "POST",
  })).json() as import("@sciencediscovery/schema").ExternalEnvironmentValidationResult;
  assert.equal(validation.status, "valid");
  assert.equal(validation.interpreterPath, fixture.interpreter);

  const createdResponse = await fetch(`${fixture.origin}/environments`, {
    body: JSON.stringify({ interpreterPath: fixture.interpreter, kind: "external", language: "python", name: "sci" }),
    headers: fixture.headers,
    method: "POST",
  });
  const createdText = await createdResponse.text();
  assert.equal(createdResponse.status, 201, createdText);
  const created = JSON.parse(createdText) as import("@sciencediscovery/schema").Environment;
  assert.equal(created.kind, "external");
  assert.equal(created.external?.interpreterPath, fixture.interpreter);

  const listed = await (await fetch(`${fixture.origin}/environments`, {
    headers: { authorization: "Bearer runner-test-token" },
  })).json() as import("@sciencediscovery/schema").Environment[];
  assert.deepEqual(listed.map((environment) => environment.id), [created.id]);

  const revisions = await (await fetch(`${fixture.origin}/environment-revisions`, {
    headers: { authorization: "Bearer runner-test-token" },
  })).json() as import("@sciencediscovery/schema").EnvironmentRevision[];
  const externalRevision = revisions.find((revision) => revision.id === created.currentRevisionId);
  assert.equal(externalRevision?.provisioner, "external");
  assert.equal(externalRevision?.environmentId, created.id);

  const snapshotResponse = await fetch(
    `${fixture.origin}/environment-revisions/${encodeURIComponent(created.currentRevisionId)}/snapshot`,
    { headers: { authorization: "Bearer runner-test-token" } },
  );
  assert.equal(snapshotResponse.status, 200);
  const snapshot = JSON.parse(await snapshotResponse.text()) as { interpreterPath?: string; pythonVersion?: string };
  assert.equal(snapshot.interpreterPath, fixture.interpreter);
  assert.equal(snapshot.pythonVersion, "3.12.4");

  const executionResponse = await fetch(`${fixture.origin}/execute-shell`, signedExecutionInit("runner-test-token", {
    agentId: "main",
    code: "python -c 'print(\"external-marker\")'",
    environmentId: created.id,
    executionId: "external-execution",
    permissionEpoch: { ...epoch(), environmentRevisionId: created.currentRevisionId },
    workspaceRoot: fixture.workspaceRoot,
  }));
  const executionText = await executionResponse.text();
  assert.equal(executionResponse.status, 200, executionText);
  const execution = JSON.parse(executionText) as ShellExecutionResult;
  assert.equal(execution.exitCode, 0);
  assert.match(execution.stdout, /external-marker/);
  assert.equal(execution.environmentRevisionId, created.currentRevisionId);
  assert.match(execution.environmentVariables.PATH ?? "", /^\/opt\/science-env\/bin/);

  const pythonResponse = await fetch(`${fixture.origin}/execute`, signedExecutionInit("runner-test-token", {
    agentId: "main",
    code: "print('host-python-ran')",
    environmentRevisionId: created.currentRevisionId,
    executionId: "external-python-execution",
    permissionEpoch: { ...epoch(), environmentRevisionId: created.currentRevisionId },
    workspaceRoot: fixture.workspaceRoot,
  }));
  const pythonText = await pythonResponse.text();
  assert.equal(pythonResponse.status, 200, pythonText);
  const pythonExecution = JSON.parse(pythonText) as PythonExecutionResult;
  assert.equal(pythonExecution.exitCode, 0);
  // The stub prints this only when it is the executable the sandbox launched;
  // a host-Python fallback would execute the request code instead.
  assert.match(pythonExecution.stdout, /external-python-marker/);
  assert.doesNotMatch(pythonExecution.stdout, /host-python-ran/);
  assert.equal(pythonExecution.environmentRevisionId, created.currentRevisionId);
  assert.match(pythonExecution.environmentVariables.PATH ?? "", /^\/opt\/science-env\/bin/);

  const unknownResponse = await fetch(`${fixture.origin}/execute`, signedExecutionInit("runner-test-token", {
    agentId: "main",
    code: "print('must-not-run')",
    environmentRevisionId: "rev-unknown",
    executionId: "external-python-unknown",
    permissionEpoch: { ...epoch(), environmentRevisionId: "rev-unknown" },
    workspaceRoot: fixture.workspaceRoot,
  }));
  const unknownText = await unknownResponse.text();
  assert.equal(unknownResponse.status, 400, unknownText);
  assert.match(unknownText, /unavailable because managed environments are not ready/);

  const deleted = await fetch(`${fixture.origin}/environments/${encodeURIComponent(created.id)}`, {
    headers: { authorization: "Bearer runner-test-token" },
    method: "DELETE",
  });
  assert.equal(deleted.status, 200);
  assert.equal(fixture.store.isExternalEnvironment(created.id), false);
  assert.equal((await stat(fixture.interpreter)).isFile(), true, "the user's interpreter is untouched");
});

test("an external venv symlinked to a host interpreter runs /execute with the mask excepted", async (context) => {
  const hostPython = existsSync("/usr/bin/python3") ? "/usr/bin/python3" : pythonForTest();
  if (!hostPython) {
    assert.fail("Python interpreter unavailable");
    return;
  }
  const fixture = await externalServerFixture(context);
  const prefix = resolve(fixture.dataDir, "external", "real-venv");
  await mkdir(resolve(prefix, "bin"), { recursive: true });
  await symlink(hostPython, resolve(prefix, "bin", "python"));
  await writeFile(resolve(prefix, "pyvenv.cfg"), `home = ${dirname(hostPython)}\n`);

  // Validation itself must survive the mask: a default `python -m venv` links
  // bin/python into /usr/bin, and masking that target would reject a usable venv.
  const environment = await fixture.store.createExternal({ interpreterPath: prefix, name: "real-venv" });
  assert.ok((environment.external?.pythonVersion.length ?? 0) > 0);

  const response = await fetch(`${fixture.origin}/execute`, signedExecutionInit("runner-test-token", {
    agentId: "main",
    code: "import sys; print('venv-prefix:' + sys.prefix)",
    environmentRevisionId: environment.currentRevisionId,
    executionId: "external-real-venv",
    permissionEpoch: { ...epoch(), environmentRevisionId: environment.currentRevisionId },
    workspaceRoot: fixture.workspaceRoot,
  }));
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const result = JSON.parse(text) as PythonExecutionResult;
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, /venv-prefix:\/opt\/science-env/);
  assert.equal(result.environmentRevisionId, environment.currentRevisionId);
});
