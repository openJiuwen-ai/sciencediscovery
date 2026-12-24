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
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { resetSandboxCapabilityCache } from "@sciencediscovery/sandbox-capability";

import { defaultSettings, parseInvocation } from "./cli-options.js";
import { runPreflight } from "./preflight.js";

// The AppContainer preflight path (issue #1690): the launcher selects the
// bundled sdbox.exe on Windows, probes it the same way the runner will, and
// stays honest when it is missing instead of aborting serve.
const SDBOX_DIRECTORY = resolve(import.meta.dirname, "..", "..", "..", "native", "sdbox");
const SDBOX_PATH = join(SDBOX_DIRECTORY, "sdbox.exe");

test("serve options reject the appcontainer provider while forwarding the sdbox path", () => {
  // 层 1 inert 口径（issue #2884，PR #2896 评审必改项 1）：launcher 只投递
  // sdbox 路径，`appcontainer` provider 本身被显式拒绝并给出指引——转发一
  // 个 Runner 校验集不认识的值会让 Runner 在启动时崩（server.ts 只认
  // auto/bubblewrap/seatbelt/none）。层 2（issue #2885）接入后再放开。
  assert.throws(
    () => defaultSettings({ SCIENCE_AGENT_SANDBOX_PROVIDER: "appcontainer" }, "C:\\work"),
    /SCIENCE_AGENT_SANDBOX_PROVIDER=appcontainer is not enabled in this build/,
  );
  assert.throws(
    () => parseInvocation(["serve", "--sandbox-provider", "appcontainer"], {}, "C:\\work"),
    /--sandbox-provider appcontainer is not enabled in this build/,
  );

  // The sdbox path settings themselves stay accepted and forwarded: an
  // operator can still point SCIENCE_AGENT_SDBOX_PATH at a built launcher.
  const pathOnly = defaultSettings({ SCIENCE_AGENT_SDBOX_PATH: "C:\\build\\sdbox.exe" }, "C:\\work");
  assert.equal(pathOnly.sandboxProvider, "auto");
  assert.equal(pathOnly.sdboxPath, "C:\\build\\sdbox.exe");

  assert.throws(
    () => defaultSettings({ SCIENCE_AGENT_SANDBOX_PROVIDER: "hyper-v" }, "C:\\work"),
    /SCIENCE_AGENT_SANDBOX_PROVIDER must be auto, bubblewrap, seatbelt, or none/,
  );
  assert.throws(
    () => parseInvocation(["serve", "--sandbox-provider", "hyper-v"], {}, "C:\\work"),
    /--sandbox-provider must be auto, bubblewrap, seatbelt, or none/,
  );
});

test("auto selects AppContainer on Windows, and degrades honestly when the launcher is missing", async (context) => {
  // The installer carries sdbox.exe, so `auto` is the platform's own sandbox
  // on Windows exactly as it is on macOS and Linux (user requirement
  // 2026-12-24). What must NOT happen when the launcher is absent is a crash
  // or a silent claim of a sandbox: preflight reports the provider it wanted
  // and that it is unusable, and the Runner falls back to direct execution.
  const workspace = await mkdtemp(join(tmpdir(), "sd-preflight-auto-"));
  context.after(() => rm(workspace, { force: true, recursive: true }));
  await mkdir(join(workspace, "empty-bin"), { recursive: true });
  const warnings: string[] = [];
  const result = await runPreflight({
    bwrapPath: "unused",
    dataDir: join(workspace, "data"),
    env: { PATH: join(workspace, "empty-bin") },
    platform: "win32",
    sandboxProvider: "auto",
    sdboxPath: "sdbox.exe",
    skipSandboxCheck: false,
    warn: (message) => warnings.push(message),
  });
  assert.equal(result.sandboxProvider, "appcontainer");
  assert.equal(result.sandboxUsable, false);
  assert.equal(result.sdboxPath, undefined);
  assert.match(warnings.join("\n"), /Windows AppContainer launcher \(sdbox\.exe\) is missing/);
});

test("auto with a launcher on PATH resolves it, exactly like the explicit provider", async (context) => {
  // Same inputs as the explicit "bundled sdbox.exe" case below, reached through
  // `auto`: the default must not be a second, weaker code path.
  const workspace = await mkdtemp(join(tmpdir(), "sd-preflight-auto-"));
  context.after(() => rm(workspace, { force: true, recursive: true }));
  const warnings: string[] = [];
  const result = await runPreflight({
    bwrapPath: "unused",
    dataDir: join(workspace, "data"),
    env: { PATH: SDBOX_DIRECTORY },
    platform: "win32",
    sandboxProvider: "auto",
    sdboxPath: "sdbox.exe",
    skipSandboxCheck: false,
    warn: (message) => warnings.push(message),
  });
  assert.equal(result.sandboxProvider, "appcontainer");
  if (result.sdboxPath === undefined) {
    // sdbox.exe is a build artifact that never travels through git; on a
    // checkout without it the launcher is honestly reported missing.
    assert.equal(result.sandboxUsable, false);
    assert.match(warnings.join("\n"), /is missing/);
    return;
  }
  assert.equal(result.sdboxPath, SDBOX_PATH);
  assert.deepEqual(warnings, []);
});

test("runPreflight probes the bundled sdbox.exe and reports it usable", async (context) => {
  // The probe case needs the local zig/mingw build (node scripts/build-sdbox.mjs);
  // sdbox.exe is a build artifact and never travels through git, so a fresh
  // checkout skips honestly instead of failing on a missing binary.
  const { access } = await import("node:fs/promises");
  let built = true;
  try {
    await access(SDBOX_PATH);
  } catch {
    built = false;
  }
  if (!built) {
    context.skip("sdbox.exe not built locally; run node scripts/build-sdbox.mjs first");
    return;
  }
  const workspace = await mkdtemp(join(tmpdir(), "sd-preflight-appcontainer-"));
  context.after(() => rm(workspace, { force: true, recursive: true }));
  resetSandboxCapabilityCache();
  const warnings: string[] = [];
  const result = await runPreflight({
    bwrapPath: "unused",
    dataDir: join(workspace, "data"),
    env: { PATH: SDBOX_DIRECTORY },
    platform: "win32",
    sandboxProvider: "appcontainer",
    sdboxPath: "sdbox.exe",
    skipSandboxCheck: false,
    warn: (message) => warnings.push(message),
  });
  assert.equal(result.sandboxProvider, "appcontainer");
  assert.equal(result.sandboxUsable, true);
  // PATH resolution happened once, here: the runner receives the absolute
  // path the probe verified instead of searching PATH again.
  assert.equal(result.sdboxPath, SDBOX_PATH);
  assert.deepEqual(warnings, []);
});

test("runPreflight warns and continues when sdbox.exe is missing", async (context) => {
  const workspace = await mkdtemp(join(tmpdir(), "sd-preflight-appcontainer-"));
  context.after(() => rm(workspace, { force: true, recursive: true }));
  await mkdir(join(workspace, "empty-bin"), { recursive: true });
  const warnings: string[] = [];
  const result = await runPreflight({
    bwrapPath: "unused",
    dataDir: join(workspace, "data"),
    env: { PATH: join(workspace, "empty-bin") },
    platform: "win32",
    sandboxProvider: "appcontainer",
    sdboxPath: "sdbox.exe",
    skipSandboxCheck: false,
    warn: (message) => warnings.push(message),
  });
  // A missing launcher degrades sandboxed execution but must not take the
  // management UI down with it; the runner re-checks at startup.
  assert.equal(result.sandboxProvider, "appcontainer");
  assert.equal(result.sandboxUsable, false);
  assert.equal(result.sdboxPath, undefined);
  assert.match(warnings.join("\n"), /Windows AppContainer launcher \(sdbox\.exe\) is missing/);
});

test("runPreflight refuses the appcontainer provider off Windows", async (context) => {
  const workspace = await mkdtemp(join(tmpdir(), "sd-preflight-appcontainer-"));
  context.after(() => rm(workspace, { force: true, recursive: true }));
  await assert.rejects(
    runPreflight({
      bwrapPath: "unused",
      dataDir: join(workspace, "data"),
      env: {},
      platform: "linux",
      sandboxProvider: "appcontainer",
      sdboxPath: SDBOX_PATH,
      skipSandboxCheck: false,
      warn: () => {},
    }),
    /AppContainer sandbox is available only on Windows/,
  );
});
