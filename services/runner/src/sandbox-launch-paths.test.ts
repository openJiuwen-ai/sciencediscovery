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
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";


import { spawnSandboxProcess, type SandboxRuntimeConfig, type SandboxLaunch } from "./executor.js";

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

test("a bare executable name is left to the spawn's own PATH lookup, not prechecked", async (context) => {
  // Linux bubblewrap configurations spawn the bare `bwrap` command name. The
  // precheck's `access()` resolves a bare name against the runner's own CWD
  // while the spawn resolves it against the child environment's PATH — two
  // different lookups, so prechecking reported a missing binary on CI hosts
  // where every execution succeeds. The bare name must reach the spawn.
  // Hosts without a `bwrap` on PATH (macOS) emit an ENOENT error event
  // instead of a close; waiting for whichever event fires settles every
  // host without kill(), which would block forever on the child that never
  // spawned (pid undefined).
  const dataDir = await mkdtemp(join(tmpdir(), "launch-paths-"));
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  const config: SandboxRuntimeConfig = { bwrapPath: "bwrap", dataDir };
  const child = await spawnSandboxProcess(config, launch("bwrap"), [], "baseline");
  child.stdout.resume();
  child.stderr.resume();
  const timer = setTimeout(() => { child.kill(); }, 10_000);
  try {
    await new Promise<void>((done) => {
      child.once("error", () => done());
      child.once("close", () => done());
    });
  } finally {
    clearTimeout(timer);
  }
});

test("an absolute executable path is still prechecked, and a missing one is reported", async (context) => {
  const dataDir = await mkdtemp(join(tmpdir(), "launch-paths-"));
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  const config: SandboxRuntimeConfig = { bwrapPath: "bwrap", dataDir };
  await assert.rejects(
    spawnSandboxProcess(config, launch("/nonexistent/sandbox-binary"), [], "baseline"),
    /Sandbox executable is missing or not executable: \/nonexistent\/sandbox-binary/,
  );
});
