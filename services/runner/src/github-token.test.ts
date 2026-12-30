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
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { TestContext } from "node:test";

import type { PermissionEpoch, ShellExecutionRequest } from "@sciencediscovery/schema";

import { buildDirectLaunch, buildSandboxLaunch, githubCredentialSource, launchEnvironment } from "./executor.js";
import { sedimentableVariables } from "./session-env-profile.js";

const READ_TOKEN = "github_pat_11AAAAAA0exampleReadOnlyToken0123456789";
const PROFILE = {
  cwd: "/workspace",
  updatedAt: "2026-01-01T00:00:00.000Z",
  variables: { GH_TOKEN: "from-profile", FOO: "ok" },
};

function bubblewrap(githubReadToken?: string) {
  return buildSandboxLaunch({
    chdir: "/workspace",
    disableUserns: false,
    environmentBinds: [],
    envProfile: PROFILE,
    ...(githubReadToken ? { githubReadToken } : {}),
    hostInterpreterMasks: [],
    hostRuntimeSupport: { bindArgs: [], env: {} },
    language: "shell",
    pathEnv: "/usr/bin",
    procMode: "new",
    workspaceBindArgs: ["--bind", "/data/workspace", "/workspace"],
    workspaceMount: "/workspace",
  });
}

test("bubblewrap launch exports GH_TOKEN for the execution and no profile value can override it", () => {
  const withToken = bubblewrap(READ_TOKEN);
  assert.equal(withToken.env.GH_TOKEN, READ_TOKEN);
  // The launch passes --clearenv, so the only way the sandbox sees the token is
  // this --setenv pair; it must carry the runner-owned value, not the profile's.
  const index = withToken.args.indexOf("GH_TOKEN");
  assert.ok(index > 0, "GH_TOKEN must be present in the bwrap argv");
  assert.equal(withToken.args[index - 1], "--setenv");
  assert.equal(withToken.args[index + 1], READ_TOKEN);
  assert.equal(withToken.args.filter((arg) => arg === "GH_TOKEN").length, 1, "profile GH_TOKEN must not add a second entry");

  const withoutToken = bubblewrap();
  assert.equal(withoutToken.env.GH_TOKEN, undefined);
  assert.ok(!withoutToken.args.includes("GH_TOKEN"), "no token is injected when none is configured");
  assert.equal(withoutToken.env.FOO, "ok", "ordinary profile variables still apply");
});

test("seatbelt launch environment exports GH_TOKEN for the execution only", () => {
  const withToken = launchEnvironment({
    envProfile: PROFILE,
    githubReadToken: READ_TOKEN,
    home: "/tmp/private",
    language: "shell",
    pathEnv: "/usr/bin:/bin",
  });
  assert.equal(withToken.GH_TOKEN, READ_TOKEN);
  assert.equal(withToken.FOO, "ok");

  const withoutToken = launchEnvironment({
    envProfile: PROFILE,
    home: "/tmp/private",
    language: "shell",
    pathEnv: "/usr/bin:/bin",
  });
  assert.equal(withoutToken.GH_TOKEN, undefined);
  assert.equal(withoutToken.FOO, "ok");
});

test("direct launch exports GH_TOKEN for the execution only", () => {
  const base = {
    chdir: "/workspace",
    envProfile: PROFILE,
    executable: "/bin/bash",
    language: "shell" as const,
    pathEnv: "/usr/bin:/bin",
    workspaceRoot: "/workspace",
  };
  const withToken = buildDirectLaunch({ ...base, githubReadToken: READ_TOKEN });
  assert.equal(withToken.env.GH_TOKEN, READ_TOKEN);
  assert.equal(withToken.env.FOO, "ok");

  const withoutToken = buildDirectLaunch(base);
  assert.equal(withoutToken.env.GH_TOKEN, undefined);
  assert.equal(withoutToken.env.FOO, "ok");
});

test("session env profiles never sediment GitHub credential variables", () => {
  const variables = sedimentableVariables({
    FOO: "ok",
    GH_ENTERPRISE_TOKEN: "enterprise",
    GH_TOKEN: READ_TOKEN,
    GITHUB_TOKEN: "other",
  });
  assert.deepEqual(variables, { FOO: "ok" });
});

test("a persistent shell must not be reused once the GitHub read token changes", async () => {
  const { shellTokenChanged } = await import("./shell-session-manager.js");
  assert.equal(shellTokenChanged(undefined, undefined), false, "no token before or now keeps the shell");
  assert.equal(shellTokenChanged(READ_TOKEN, READ_TOKEN), false, "the same token keeps the shell");
  assert.equal(shellTokenChanged(undefined, READ_TOKEN), true, "adding a token retires the shell");
  assert.equal(shellTokenChanged(READ_TOKEN, undefined), true, "removing the token retires the shell");
  assert.equal(shellTokenChanged(READ_TOKEN, "github_pat_11AAAAAA0otherToken0123456789"), true, "replacing the token retires the shell");
});

test("executeDirectShell never injects the GitHub read token", async (context: TestContext) => {
  if (process.platform === "win32") {
    context.skip("direct host shell (/bin/bash) does not exist on Windows");
    return;
  }
  const dataDir = await mkdtemp(resolve(tmpdir(), "sd-direct-gh-token-"));
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  const workspaceRoot = resolve(dataDir, "projects", "workspace");
  await mkdir(workspaceRoot, { recursive: true });
  const { directExecutionCapability, executeDirectShell } = await import("./executor.js");
  const capability = await directExecutionCapability();
  if (!capability.available) {
    context.skip("host /bin/bash is unavailable");
    return;
  }
  const epoch: PermissionEpoch = {
    id: "epoch", sessionId: "session", createdAt: new Date().toISOString(), environmentRevisionId: "",
    mounts: [{ source: "workspace", mode: "read-write" }], networkPolicy: "none", reason: "test", secretRefs: [],
  };
  const request: ShellExecutionRequest = {
    agentId: "main",
    code: "printf 'GH=%s\\n' \"${GH_TOKEN-unset}\"",
    executionId: "execution-1",
    githubReadToken: READ_TOKEN,
    permissionEpoch: epoch,
    workspaceRoot,
    directAuthorization: {
      authorizationId: "consent", runId: "run", agentId: "main", target: capability.target,
      account: capability.account, cwd: ".", workspaceRoot,
    },
  };
  const config = { dataDir, bwrapPath: "/missing-bwrap", execTimeoutMs: 2000, maxWorkspaceBytes: 1000000, maxOutputBytes: 10000 };
  const result = await executeDirectShell(config, request, new AbortController().signal);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, /^GH=unset$/m);
  assert.equal(result.environmentVariables.GH_TOKEN, undefined);
  assert.ok(!JSON.stringify(result).includes(READ_TOKEN), "the token must never appear in the direct result");
});

test("gh result metadata names the offered credential source without the token", () => {
  const code = "gh pr list";
  assert.deepEqual(githubCredentialSource({ code }, false), { githubCredentialSource: "isolated" });
  assert.deepEqual(githubCredentialSource({ code }, true), { githubCredentialSource: "host" });
  assert.deepEqual(githubCredentialSource({ code, githubReadToken: READ_TOKEN }, true), { githubCredentialSource: "settings" });
  assert.deepEqual(githubCredentialSource({ code: "echo gh" }, false), {});
});
