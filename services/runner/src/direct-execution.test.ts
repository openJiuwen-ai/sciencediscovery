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
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm, readFile, realpath, rename, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { promisify } from "node:util";
import type { TestContext } from "node:test";
import type { ShellExecutionRequest, DirectExecutionCapability, ManagedExecution, ExecutionLogPage, ExecutionOwner, RunnerExecutionCapability } from "@sciencediscovery/schema";
import { createExecutionSignature, EXECUTION_SIGNATURE_HEADER, EXECUTION_TIMESTAMP_HEADER } from "./request-auth.js";
import type { AddressInfo } from "node:net";
import { startRunnerServer } from "./server.js";
import { directExecutionCapability, directExecutionWorkspace, executeDirectShell, type ExecutorConfig } from "./executor.js";

const execFileAsync = promisify(execFile);

async function fixture(t: TestContext) {
  const dataDir = await mkdtemp(resolve(tmpdir(), "direct-shell-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const workspaceRoot = resolve(dataDir, "projects", "workspace");
  await mkdir(workspaceRoot, { recursive: true });
  const capability = await directExecutionCapability();
  const config: ExecutorConfig = { dataDir, bwrapPath: "/missing-bwrap", execTimeoutMs: 2000, maxWorkspaceBytes: 1000000, maxOutputBytes: 10000 };
  const request: ShellExecutionRequest = { agentId: "main", code: "printf hello > result.txt; python3 -c 'print(6 * 7)'", executionId: "execution-1", workspaceRoot,
    permissionEpoch: { id: "epoch", sessionId: "session", createdAt: new Date().toISOString(), environmentRevisionId: "", mounts: [{ source: "workspace", mode: "read-write" }], networkPolicy: "none", reason: "test", secretRefs: [] },
    directAuthorization: { authorizationId: "consent", runId: "run", agentId: "main", target: capability.target, account: capability.account, cwd: ".", workspaceRoot } };
  return { config, request, workspaceRoot };
}

test("direct execution reports a same-size edit whose mtime was restored by touch -r", async t => {
  const { config, request, workspaceRoot } = await fixture(t);
  const edited = resolve(workspaceRoot, "edited.txt");
  const stamp = resolve(workspaceRoot, "stamp");
  await writeFile(edited, "AAAA");
  await writeFile(stamp, "");
  await execFileAsync("touch", ["-r", edited, stamp]);
  request.code = "printf BBBB > edited.txt; touch -r stamp edited.txt";

  const result = await executeDirectShell(config, request, new AbortController().signal);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(await readFile(edited, "utf8"), "BBBB");
  assert.deepEqual(result.modifiedFiles, ["edited.txt"]);
});

test("direct execution reports a symlink created by the run without dereferencing its target", async t => {
  const { config, request, workspaceRoot } = await fixture(t);
  await writeFile(resolve(workspaceRoot, "target.txt"), "0123456789");
  request.code = "ln -s target.txt linkfile";

  const result = await executeDirectShell(config, request, new AbortController().signal);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.deepEqual(result.createdFiles, ["linkfile"]);
  assert.deepEqual(result.modifiedFiles, []);
  assert.equal(await readFile(resolve(workspaceRoot, "linkfile"), "utf8"), "0123456789");
});

test("explicit direct shell and Python work with missing sandbox and retain output/artifacts/scope", async t => {
  const { config, request, workspaceRoot } = await fixture(t);
  const output: string[] = [];
  const result = await executeDirectShell(config, request, new AbortController().signal, (_, chunk) => output.push(chunk.toString()));
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout.trim(), "42");
  assert.match(output.join(""), /42/);
  assert.equal(await readFile(resolve(workspaceRoot, "result.txt"), "utf8"), "hello");
  assert.deepEqual(result.createdFiles, ["result.txt"]);
  assert.equal(result.sandbox, "none");
  assert.equal(result.networkPolicy, "host");
  assert.deepEqual(result.directAuthorization, request.directAuthorization);
  // Node forwards its coverage directory into explicit spawn environments in CI.
  const expectedKeys = ["HOME", "LANG", "PATH", "PYTHONUNBUFFERED"];
  assert.equal(result.environmentVariables.PYTHONUNBUFFERED, "1");
  if (process.env.NODE_V8_COVERAGE) {
    expectedKeys.push("NODE_V8_COVERAGE");
    assert.equal(result.environmentVariables.NODE_V8_COVERAGE, process.env.NODE_V8_COVERAGE);
  }
  assert.deepEqual(Object.keys(result.environmentVariables).sort(), expectedKeys.sort());
});

test("explicit direct shell keeps its background descendants alive after the shell exits", async t => {
  const { config, request, workspaceRoot } = await fixture(t);
  request.code = "sh -c 'sleep 0.4; printf late > late.txt' >/dev/null 2>&1 & exit 0";
  const result = await executeDirectShell(config, request, new AbortController().signal);
  assert.equal(result.exitCode, 0, result.stderr);
  await new Promise((resolveWait) => setTimeout(resolveWait, 800));
  assert.equal(await readFile(resolve(workspaceRoot, "late.txt"), "utf8"), "late");
});

for (const scope of ["missing", "target", "account", "agentId", "workspaceRoot", "cwd"] as const) {
  test(`direct execution rejects ${scope} scope before side effects`, async t => {
    const { config, request, workspaceRoot } = await fixture(t);
    if (scope === "missing") delete request.directAuthorization;
    else request.directAuthorization![scope] = scope === "cwd" ? "../../" : "wrong";
    await assert.rejects(executeDirectShell(config, request, new AbortController().signal));
    await assert.rejects(readFile(resolve(workspaceRoot, "result.txt")), { code: "ENOENT" });
  });
}

test("the direct workspace root has one canonical cwd form shared by the request and the authorization", async t => {
  const { config, request, workspaceRoot } = await fixture(t);
  // An empty value and the root traversal resolve to the same directory, and
  // "." is the form the approval card shows; storing it keeps them identical.
  const canonicalRoot = await realpath(workspaceRoot);
  assert.deepEqual(await directExecutionWorkspace(config, workspaceRoot, ""), { workspaceRoot: canonicalRoot, cwd: "." });
  assert.deepEqual(await directExecutionWorkspace(config, workspaceRoot, "./"), { workspaceRoot: canonicalRoot, cwd: "." });
  await mkdir(resolve(canonicalRoot, "sub"), { recursive: true });
  assert.equal((await directExecutionWorkspace(config, workspaceRoot, "sub")).cwd, "sub");
  // The authorization now carries "." and a request that omits cwd (the root)
  // still matches it exactly.
  assert.equal(request.directAuthorization!.cwd, ".");
  request.code = "printf ROOT_OK";
  const result = await executeDirectShell(config, request, new AbortController().signal);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout.trim(), "ROOT_OK");
  assert.equal(result.workingDirectory, canonicalRoot);
  // A different relative directory is still refused, not silently re-rooted.
  await assert.rejects(executeDirectShell(config, { ...request, cwd: "sub", executionId: "execution-2" }, new AbortController().signal),
    /requires current target\/account authorization/);
});

test("direct execution cancellation before dispatch has no side effects", async t => {
  const { config, request, workspaceRoot } = await fixture(t);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(executeDirectShell(config, request, controller.signal));
  await assert.rejects(readFile(resolve(workspaceRoot, "result.txt")), { code: "ENOENT" });
});

for (const mode of ["timeout", "cancel"] as const) {
  test(`direct execution ${mode} stops its process group and reports failure`, async t => {
    const { config, request, workspaceRoot } = await fixture(t);
    request.code = "printf started; sleep 10; printf late > result.txt";
    request.executionTimeoutMs = mode === "timeout" ? 100 : 0;
    const controller = new AbortController();
    await assert.rejects(executeDirectShell(config, request, controller.signal, () => { if (mode === "cancel") controller.abort(); }), /timed out|aborted/);
    await assert.rejects(readFile(resolve(workspaceRoot, "result.txt")), { code: "ENOENT" });
  });
}

async function remoteFixture(t: TestContext, sandboxReady = false) {
  const f = await fixture(t);
  const server = await startRunnerServer({ ...f.config, ...(sandboxReady ? { bwrapPath: process.env.SCIENCE_AGENT_BWRAP_PATH || "bwrap" } : {}), authToken: "test-token", host: "127.0.0.1", port: 0,
    scientificEnvsEnabled: false, npuBrokerEnabled: false });
  t.after(async () => { server.closeAllConnections(); await new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done())); });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const json = async <T>(path: string, input?: unknown, signed = false): Promise<T> => {
    const body = input === undefined ? undefined : JSON.stringify(input);
    const timestamp = String(Date.now());
    const response = await fetch(`${origin}${path}`, { method: body ? "POST" : "GET", body,
      headers: { authorization: "Bearer test-token", "content-type": "application/json",
        ...(signed ? { [EXECUTION_TIMESTAMP_HEADER]: timestamp,
          [EXECUTION_SIGNATURE_HEADER]: createExecutionSignature("test-token", timestamp, body!) } : {}) },
      signal: AbortSignal.timeout(5000) });
    const value = await response.json();
    if (!response.ok) throw new Error((value as { error: string }).error);
    return value as T;
  };
  const client = {
    executionCapability: () => json<RunnerExecutionCapability>("/execution-capability"),
    directExecutionCapability: (_signal: undefined, scope: { runnerWorkspaceKey: string; cwd: string }) =>
      json<DirectExecutionCapability>(`/direct-execution-capability?${new URLSearchParams(scope)}`),
    startShellExecution: (request: ShellExecutionRequest) => json<ManagedExecution>("/direct-shell-executions", request, true),
    getShellExecution: (id: string, owner: ExecutionOwner) => json<ManagedExecution>(`/shell-executions/${id}?${new URLSearchParams({ ...owner })}`),
    shellExecutionLogs: (id: string, owner: ExecutionOwner) => json<ExecutionLogPage>(`/shell-executions/${id}/logs?${new URLSearchParams({ ...owner })}`),
    cancelShellExecution: (id: string, owner: ExecutionOwner) => json<ManagedExecution>(`/shell-executions/${id}/cancel?${new URLSearchParams({ ...owner })}`, {}),
  };
  const key = "session/main";
  const scope = await client.directExecutionCapability(undefined, { runnerWorkspaceKey: key, cwd: "" });
  assert.ok(scope.workspaceRoot);
  const request: ShellExecutionRequest = { ...f.request, workspaceRoot: "control-plane-path-is-unused", runnerWorkspaceKey: key,
    directAuthorization: { ...f.request.directAuthorization!, ...scope, workspaceRoot: scope.workspaceRoot, cwd: scope.cwd!, runnerWorkspaceKey: key } };
  const owner = { agentId: request.agentId, sessionId: request.permissionEpoch.sessionId };
  const wait = async (id: string) => {
    const deadline = Date.now() + 5000;
    while (true) {
      const value = await client.getShellExecution(id, owner);
      if (!["queued", "running"].includes(value.state)) return value;
      if (Date.now() > deadline) throw new Error("Remote execution did not terminate");
      await new Promise(done => setTimeout(done, 10));
    }
  };
  return { ...f, client, request, owner, wait, remoteRoot: scope.workspaceRoot, json };
}

test("direct HTTP capability validates local roots, rejects ambiguous identity and requires directory cwd", async t => {
  const f = await remoteFixture(t);
  const unscoped = await f.json<DirectExecutionCapability>("/direct-execution-capability");
  assert.equal(unscoped.available, true); assert.equal(unscoped.workspaceRoot, undefined);
  const local = await f.json<DirectExecutionCapability>(`/direct-execution-capability?${new URLSearchParams({ workspaceRoot: f.workspaceRoot })}`);
  assert.equal(local.workspaceRoot, f.workspaceRoot); assert.equal(local.cwd, ".");
  await assert.rejects(f.json(`/direct-execution-capability?${new URLSearchParams({ workspaceRoot: f.workspaceRoot, runnerWorkspaceKey: "session/main" })}`), /Choose one/);
  await writeFile(resolve(f.remoteRoot, "file.txt"), "not a directory");
  await assert.rejects(f.client.directExecutionCapability(undefined, { runnerWorkspaceKey: "session/main", cwd: "file.txt" }), /inside the approved workspace/);
});

test("remote direct Shell/Python retains durable output, workspace version and exact target audit", async t => {
  const f = await remoteFixture(t);
  assert.equal((await f.client.executionCapability()).ready, false);
  await f.client.startShellExecution(f.request);
  const execution = await f.wait(f.request.executionId);
  assert.equal(execution.state, "completed");
  assert.equal(execution.result!.stdout.trim(), "42");
  assert.ok(execution.result!.workspaceSnapshot);
  assert.ok(execution.version);
  assert.equal(execution.result!.sandbox, "none");
  assert.equal(execution.result!.networkPolicy, "host");
  assert.deepEqual(execution.result!.directAuthorization, f.request.directAuthorization);
  assert.equal(await readFile(resolve(f.remoteRoot, "result.txt"), "utf8"), "hello");
  await assert.rejects(readFile(resolve(f.workspaceRoot, "result.txt")), { code: "ENOENT" });
  assert.match((await f.client.shellExecutionLogs(execution.id, f.owner)).chunks.map(c => c.text).join(""), /42/);
  // A lost submit response may safely be retried with the same request: the
  // existing durable outcome is returned, not a second direct execution.
  await writeFile(resolve(f.remoteRoot, "result.txt"), "after-completion");
  const repeated = await f.client.startShellExecution(f.request);
  assert.deepEqual(repeated, execution);
  assert.equal(await readFile(resolve(f.remoteRoot, "result.txt"), "utf8"), "after-completion");
  // Identity reuse with a different command must still fail closed.
  await assert.rejects(f.client.startShellExecution({ ...f.request, code: "printf changed > result.txt" }), /Execution ID conflicts with an existing submission/);
  assert.deepEqual(await f.client.getShellExecution(execution.id, f.owner), execution);
  assert.equal(await readFile(resolve(f.remoteRoot, "result.txt"), "utf8"), "after-completion");
});

test("ready sandbox accepts a separately authorized direct HTTP submission", async t => {
  const f = await remoteFixture(t, true);
  assert.equal((await f.client.executionCapability()).ready, true);
  await f.client.startShellExecution(f.request);
  const execution = await f.wait(f.request.executionId);
  assert.equal(execution.state, "completed");
  assert.equal(execution.result!.sandbox, "none");
  assert.equal(execution.result!.stdout.trim(), "42");
  assert.deepEqual(execution.result!.directAuthorization, f.request.directAuthorization);
});

for (const changed of ["key", "root", "account", "target", "agent"] as const) {
  test(`remote direct execution rejects changed ${changed} without side effects`, async t => {
    const f = await remoteFixture(t);
    if (changed === "key") f.request.runnerWorkspaceKey = "session/other";
    if (changed === "root") f.request.directAuthorization!.workspaceRoot = f.workspaceRoot;
    if (changed === "account") f.request.directAuthorization!.account = "other";
    if (changed === "target") f.request.directAuthorization!.target = "restarted-runner";
    if (changed === "agent") f.request.directAuthorization!.agentId = "child";
    await f.client.startShellExecution(f.request);
    const execution = await f.wait(f.request.executionId);
    assert.equal(execution.state, "failed");
    await assert.rejects(readFile(resolve(f.remoteRoot, "result.txt")), { code: "ENOENT" });
  });
}

test("remote direct probe rejects invalid workspace keys and escaping cwd before consent", async t => {
  const f = await remoteFixture(t);
  for (const key of ["../outside", "/absolute", "session//main"]) {
    await assert.rejects(f.client.directExecutionCapability(undefined, { runnerWorkspaceKey: key, cwd: "" }));
  }
  await symlink(f.workspaceRoot, resolve(f.remoteRoot, "escape"));
  for (const cwd of ["/tmp", "..", "escape"]) {
    await assert.rejects(f.client.directExecutionCapability(undefined, { runnerWorkspaceKey: "session/main", cwd }));
  }
});

for (const mode of ["timeout", "cancel"] as const) {
  test(`remote direct ${mode} retains progress, final error and version without late effects`, async t => {
    const f = await remoteFixture(t);
    f.request.code = "printf started; sleep 10; printf late > result.txt";
    f.request.executionTimeoutMs = mode === "timeout" ? 100 : 0;
    await f.client.startShellExecution(f.request);
    const deadline = Date.now() + 5000;
    while (!(await f.client.shellExecutionLogs(f.request.executionId, f.owner)).chunks.length) {
      if (Date.now() > deadline) throw new Error("Remote progress missing");
      await new Promise(done => setTimeout(done, 5));
    }
    if (mode === "cancel") await f.client.cancelShellExecution(f.request.executionId, f.owner);
    const execution = await f.wait(f.request.executionId);
    assert.equal(execution.state, mode === "cancel" ? "cancelled" : "failed");
    assert.match(execution.error!, /aborted|timed out/);
    assert.ok(execution.version);
    await assert.rejects(readFile(resolve(f.remoteRoot, "result.txt")), { code: "ENOENT" });
  });
}

test("remote direct execution rejects a cwd redirected after consent", async t => {
  const f = await remoteFixture(t);
  await mkdir(resolve(f.remoteRoot, "approved"));
  await mkdir(resolve(f.remoteRoot, "other"));
  const scope = await f.client.directExecutionCapability(undefined, { runnerWorkspaceKey: "session/main", cwd: "approved" });
  f.request.cwd = scope.cwd!;
  f.request.directAuthorization!.cwd = scope.cwd!;
  await rm(resolve(f.remoteRoot, "approved"), { recursive: true });
  await symlink(resolve(f.remoteRoot, "other"), resolve(f.remoteRoot, "approved"));
  await f.client.startShellExecution(f.request);
  assert.equal((await f.wait(f.request.executionId)).state, "failed");
  await assert.rejects(readFile(resolve(f.remoteRoot, "other/result.txt")), { code: "ENOENT" });
});

test("external direct HTTP execution binds the approved directory and skips workspace versioning", async t => {
  const f = await remoteFixture(t);
  const root = await realpath(await mkdtemp(resolve(tmpdir(), "direct-external-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = "working dir";
  await mkdir(resolve(root, cwd));
  await writeFile(resolve(root, "existing.bin"), Buffer.alloc(4096));
  const probe = (scope: Record<string, string>) =>
    f.json<DirectExecutionCapability>(`/direct-execution-capability?${new URLSearchParams(scope)}`);
  const local = { workspaceRoot: root, workspaceExternalRoot: root, cwd };
  await assert.rejects(probe({ workspaceRoot: root, cwd }), /workspace must be inside/i);
  await assert.rejects(probe({ ...local, runnerWorkspaceKey: "session/main" }), /local workspace root/);
  await assert.rejects(probe({ ...local, workspaceExternalRoot: f.workspaceRoot }), /local workspace root/);
  await assert.rejects(probe({ ...local, cwd: ".." }), /inside the approved workspace/);
  await symlink(f.workspaceRoot, resolve(root, "escape"));
  await assert.rejects(probe({ ...local, cwd: "escape" }), /inside the approved workspace/);
  const scope = await probe(local);
  assert.ok(scope.externalScopeId);
  assert.equal(scope.workspaceRoot, root);
  assert.equal(scope.cwd, cwd);
  const request: ShellExecutionRequest = {
    ...f.request, ...local, runnerWorkspaceKey: undefined, maxWorkspaceBytes: 1024,
    code: "printf approved > result.txt",
    directAuthorization: { authorizationId: "approval", runId: "run", agentId: f.request.agentId,
      account: scope.account, target: scope.target, workspaceRoot: root, cwd, externalScopeId: scope.externalScopeId },
  };
  await assert.rejects(f.client.startShellExecution({ ...request, workspaceExternalRoot: f.workspaceRoot }),
    /matching local authorization/);
  await assert.rejects(f.client.startShellExecution({ ...request, runnerWorkspaceKey: "session/main" }),
    /matching local authorization/);
  await f.client.startShellExecution(request);
  const execution = await f.wait(request.executionId);
  assert.equal(execution.state, "completed", execution.error ?? "Expected the approved execution to complete");
  assert.equal(execution.result?.exitCode, 0);
  assert.equal(execution.result?.workspaceSnapshot, undefined);
  assert.equal(execution.result?.networkPolicy, "host");
  assert.deepEqual(execution.result?.directAuthorization, request.directAuthorization);
  assert.equal(await readFile(resolve(root, cwd, "result.txt"), "utf8"), "approved");

  await rename(resolve(root, cwd), resolve(root, "previous"));
  await mkdir(resolve(root, cwd));
  await assert.rejects(executeDirectShell(f.config, request, new AbortController().signal), /scope changed/);
  await assert.rejects(readFile(resolve(root, cwd, "result.txt")), { code: "ENOENT" });
});

test("approved host gh inherits its config and proxy without persisting them", async t => {
  const { config, request, workspaceRoot } = await fixture(t);
  const previous = { GH_CONFIG_DIR: process.env.GH_CONFIG_DIR, HTTPS_PROXY: process.env.HTTPS_PROXY,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, SSL_CERT_FILE: process.env.SSL_CERT_FILE, SSL_CERT_DIR: process.env.SSL_CERT_DIR };
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  process.env.GH_CONFIG_DIR = resolve(workspaceRoot, "custom-gh");
  process.env.XDG_CONFIG_HOME = resolve(workspaceRoot, "xdg");
  process.env.SSL_CERT_FILE = resolve(workspaceRoot, "ca.pem");
  process.env.SSL_CERT_DIR = "relative";
  process.env.HTTPS_PROXY = `http://user:${randomUUID()}@proxy.test:3128`;
  request.code = 'test "$XDG_CONFIG_HOME" = "$PWD/xdg" && test "$SSL_CERT_FILE" = "$PWD/ca.pem" && test -z "${SSL_CERT_DIR-}" && '
    + '[[ ":$PATH:" == *":$HOME/.local/bin:"* ]] && test "$GH_CONFIG_DIR" = "$PWD/custom-gh" && test "${HTTPS_PROXY##*@}" = proxy.test:3128 && printf "%s" "$HTTPS_PROXY"';
  const chunks: string[] = [];
  const result = await executeDirectShell(config, request, new AbortController().signal, (_, chunk) => chunks.push(chunk.toString()));
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout, "[REDACTED]");
  assert.equal(chunks.join(""), "[REDACTED]");
  assert.equal(result.environmentVariables.GH_CONFIG_DIR, undefined);
  assert.equal(result.environmentVariables.SSL_CERT_FILE, undefined);
  assert.equal(result.environmentVariables.XDG_CONFIG_HOME, undefined);
  assert.equal(result.environmentVariables.HTTPS_PROXY, undefined);
});
