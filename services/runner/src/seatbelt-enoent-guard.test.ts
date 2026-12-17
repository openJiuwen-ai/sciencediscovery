// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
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
const { after, before, test } = createTest(import.meta.url, { tags: ["category:ut", "os:macos", "arch:amd64", "arch:arm64", "sandbox:seatbelt"] });
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";


import type { PermissionEpoch } from "@sciencediscovery/schema";

import { executeShell, prepareSandboxLaunch, spawnSandboxProcess, type ExecutorConfig, type PreparedSandboxOptions } from "./executor.js";

let testRoot = "";
let dataDir = "";

before(async () => {
  testRoot = resolve(process.cwd(), ".tmp");
  await mkdir(testRoot, { recursive: true });
  dataDir = await mkdtemp(join(testRoot, "seatbelt-enoent-"));
});

after(async () => {
  if (dataDir) await rm(dataDir, { force: true, recursive: true });
});

function epoch(id: string): PermissionEpoch {
  return {
    createdAt: new Date().toISOString(),
    environmentRevisionId: "enoent-test",
    id,
    mounts: [{ mode: "read-write", source: "workspace" }],
    networkPolicy: "none",
    reason: "workspace ENOENT guard tests",
    secretRefs: [],
    sessionId: "enoent-session",
  };
}

function config(): ExecutorConfig {
  return {
    bwrapPath: "bwrap",
    dataDir,
    execTimeoutMs: 10_000,
    maxOutputBytes: 1_000_000,
    maxWorkspaceBytes: 10_000_000,
    sandboxProvider: "seatbelt",
    seatbeltPath: "/usr/bin/sandbox-exec",
  };
}

test("prepareSandboxLaunch recreates a workspace directory that vanished before the launch, and names the loss", async () => {
  if (process.platform !== "darwin") return;
  const workspaceRoot = join(dataDir, "projects", "project", "session-a", "workspace");
  await mkdir(workspaceRoot, { recursive: true });
  await rm(workspaceRoot, { recursive: true, force: true });
  const options: PreparedSandboxOptions = {
    chdir: "/workspace",
    environmentBinds: [],
    environmentPaths: [],
    hostInterpreterMasks: [],
    hostRuntimeSupport: { bindArgs: [], env: {} },
    language: "shell",
    pathEnv: "/usr/bin:/bin",
    workspaceBindArgs: [],
    workspaceRoot,
  };
  // The recreation is a loss signal: an externally deleted tree must stay
  // observable from the runner log, not silently become an empty workspace.
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (message: string) => { warnings.push(message); };
  try {
    const launch = await prepareSandboxLaunch(config(), options);
    assert.equal(launch.sandbox, "seatbelt");
    assert.equal((await stat(workspaceRoot)).isDirectory(), true);
    assert.equal(warnings.filter((message) => message.includes(workspaceRoot)).length, 1);
  } finally {
    console.warn = originalWarn;
  }
});

test("spawnSandboxProcess reports the missing workspace directory, not the executable", async () => {
  if (process.platform !== "darwin") return;
  const workspaceRoot = join(dataDir, "projects", "project", "session-b", "workspace");
  await mkdir(workspaceRoot, { recursive: true });
  const options: PreparedSandboxOptions = {
    chdir: "/workspace",
    environmentBinds: [],
    environmentPaths: [],
    hostInterpreterMasks: [],
    hostRuntimeSupport: { bindArgs: [], env: {} },
    language: "shell",
    pathEnv: "/usr/bin:/bin",
    workspaceBindArgs: [],
    workspaceRoot,
  };
  const launch = await prepareSandboxLaunch(config(), options);
  // Simulate an external cleaner removing the tree after the launch was built.
  await rm(join(dataDir, "projects", "project", "session-b"), { recursive: true, force: true });
  await assert.rejects(
    spawnSandboxProcess(config(), launch, ["/bin/bash"], "baseline"),
    /Sandbox workspace directory does not exist: .*session-b.*workspace/,
  );
});

test("spawnSandboxProcess reports a missing sandbox executable separately from a missing cwd", async () => {
  if (process.platform !== "darwin") return;
  const workspaceRoot = join(dataDir, "projects", "project", "session-c", "workspace");
  await mkdir(workspaceRoot, { recursive: true });
  const options: PreparedSandboxOptions = {
    chdir: "/workspace",
    environmentBinds: [],
    environmentPaths: [],
    hostInterpreterMasks: [],
    hostRuntimeSupport: { bindArgs: [], env: {} },
    language: "shell",
    pathEnv: "/usr/bin:/bin",
    workspaceBindArgs: [],
    workspaceRoot,
  };
  const broken = { ...config(), seatbeltPath: "/nonexistent/sandbox-exec" };
  const launch = await prepareSandboxLaunch(broken, options);
  await assert.rejects(
    spawnSandboxProcess(broken, launch, ["/bin/bash"], "baseline"),
    /Sandbox executable is missing or not executable: \/nonexistent\/sandbox-exec/,
  );
});

test("spawnSandboxProcess still prechecks an absolute seatbelt executable that exists", async () => {
  if (process.platform !== "darwin") return;
  // /bin/echo is absolute and executable, so the precheck passes and the
  // spawn itself runs — proving the isAbsolute gate kept the real check for
  // the seatbelt shape rather than skipping everything.
  const workspaceRoot = join(dataDir, "projects", "project", "session-e", "workspace");
  await mkdir(workspaceRoot, { recursive: true });
  const options: PreparedSandboxOptions = {
    chdir: "/workspace",
    environmentBinds: [],
    environmentPaths: [],
    hostInterpreterMasks: [],
    hostRuntimeSupport: { bindArgs: [], env: {} },
    language: "shell",
    pathEnv: "/usr/bin:/bin",
    workspaceBindArgs: [],
    workspaceRoot,
  };
  const echoConfig = { ...config(), seatbeltPath: "/bin/echo" };
  const built = await prepareSandboxLaunch(echoConfig, options);
  const launch = { ...built, executable: "/bin/echo", hostCwd: workspaceRoot, sandbox: "none" as const };
  const child = await spawnSandboxProcess(echoConfig, launch, [], "baseline");
  child.stdout.resume();
  child.stderr.resume();
  // /bin/echo exits by itself; waiting without kill() avoids blocking on a
  // child whose spawn never completed.
  await new Promise<void>((done) => {
    child.once("error", () => done());
    child.once("close", () => done());
  });
});

test("executeShell rejects a workspace missing at admission with the workspace path, not the executable", async () => {
  if (process.platform !== "darwin") return;
  // The incident's misleading shape was "spawn /usr/bin/sandbox-exec ENOENT"
  // for a missing workspace. A workspace that is already gone when the
  // execution starts must fail at the admission guard with the real path.
  const workspaceRoot = join(dataDir, "projects", "project", "session-d", "workspace");
  await assert.rejects(
    executeShell({ ...config(), dataDir }, {
      agentId: "main",
      code: "printf survived > ok.txt",
      executionId: "seatbelt-enoent-shell",
      permissionEpoch: epoch("enoent-shell"),
      workspaceRoot,
    }),
    (error: Error & { code?: string }) => {
      assert.equal(error.code, "ENOENT");
      assert.match(error.message, /session-d.*workspace/);
      assert.doesNotMatch(error.message, /sandbox-exec/);
      return true;
    },
  );
});
