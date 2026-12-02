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
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";


import { spawnSandboxProcess, type ExecutorConfig, type SandboxLaunch } from "./executor.js";

let dataDir = "";

function config(): ExecutorConfig {
  return {
    bwrapPath: "bwrap",
    dataDir: dataDir || "/tmp/sandbox-launch-paths",
    execTimeoutMs: 10_000,
    maxOutputBytes: 1_000_000,
    maxWorkspaceBytes: 10_000_000,
  };
}

function launch(executable: string): SandboxLaunch {
  return {
    args: [],
    chdir: "",
    commandPrefix: [],
    env: {},
    sandbox: "none",
    executable,
  };
}

test("a bare executable name is left to the spawn's own PATH lookup, not prechecked", async () => {
  // Linux bubblewrap configurations spawn the bare `bwrap` command name. The
  // precheck's `access()` resolves a bare name against the runner's own CWD
  // while the spawn resolves it against the child environment's PATH — two
  // different lookups, so prechecking reported a missing binary on CI hosts
  // where every execution succeeds. The bare name must reach the spawn.
  // macos hosts have no `bwrap`: the child then emits an ENOENT error event
  // instead of exiting, and waiting for either event settles both platforms
  // without depending on which one the binary exists on.
  dataDir = await mkdtemp(join(tmpdir(), "launch-paths-"));
  try {
    const child = await spawnSandboxProcess(config(), launch("bwrap"), []);
    child.stdout.resume();
    child.stderr.resume();
    // On Linux the binary exists and runs until the timeout below ends it; on
    // macOS it is missing and the child emits error + close immediately.
    // Waiting for whichever event comes first settles both without kill(),
    // which blocks forever on the not-yet-spawned ENOENT child (pid undefined).
    const timer = setTimeout(() => child.kill(), 5_000);
    await new Promise<void>((done) => {
      child.once("error", () => done());
      child.once("close", () => done());
      child.once("exit", () => done());
    });
    clearTimeout(timer);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
    dataDir = "";
  }
});

test("an absolute executable path is still prechecked, and a missing one is reported", async () => {
  dataDir = await mkdtemp(join(tmpdir(), "launch-paths-"));
  try {
    await assert.rejects(
      spawnSandboxProcess(config(), launch("/nonexistent/sandbox-binary"), []),
      /Sandbox executable is missing or not executable: \/nonexistent\/sandbox-binary/,
    );
  } finally {
    await rm(dataDir, { force: true, recursive: true });
    dataDir = "";
  }
});
