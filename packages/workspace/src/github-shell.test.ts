// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { planGithubShell, type GithubShell } from "./github-shell.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"] });

test("gh planning respects Runner capability, actual tool visibility and sandbox networking", async () => {
  const github: GithubShell = {
    operation: () => "read",
    status: () => ({ tokenConfigured: false, apiAllowed: false }),
    capability: async () => ({
      checkedAt: new Date().toISOString(), instanceId: "runner", dependencyAvailable: true,
      ready: true, reason: "ready", sandboxUsable: true, platform: "windows", sandbox: "none", shellHome: "isolated",
    }),
  };
  const plan = () => planGithubShell(github, { direct: true, network: false }, "gh issue list", false, false);
  const windows = await plan();
  assert.equal(windows, undefined, "Windows can use credentials outside HOME");
  const settings = await planGithubShell(github, { direct: true, network: false }, "gh issue list", false, true);
  assert.ok(settings && "blocked" in settings);
  assert.equal(settings.blocked.code, "GITHUB_AUTH_REQUIRED");
  assert.doesNotMatch(settings.blocked.instruction, /run_direct_shell/);
  const capability = await github.capability();
  assert.ok(capability);
  github.capability = async () => ({ ...capability, platform: "macos", shellHome: "host" });
  const offline = await plan();
  assert.ok(offline && "blocked" in offline);
  assert.equal(offline.blocked.code, "GITHUB_NETWORK_REQUIRED");
  assert.doesNotMatch(offline.blocked.instruction, /request_sandbox_network/);
  github.capability = async () => ({ ...capability, platform: "linux", shellHome: undefined });
  assert.equal(await plan(), undefined);
  github.capability = async () => undefined;
  assert.equal(await plan(), undefined);
});
