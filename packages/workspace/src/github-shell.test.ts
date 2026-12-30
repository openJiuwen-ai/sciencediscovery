// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { githubFailure, planGithubShell, type GithubShell } from "./github-shell.js";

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

test("external project children hand blocked GitHub operations back to the parent", async () => {
  const github: GithubShell = {
    externalSubagent: true,
    operation: () => "write",
    status: () => ({ tokenConfigured: true, apiAllowed: true }),
    capability: async () => ({
      checkedAt: new Date().toISOString(), instanceId: "runner", dependencyAvailable: true,
      ready: true, reason: "ready", sandboxUsable: true, platform: "macos", sandbox: "seatbelt", shellHome: "isolated",
    }),
  };
  const plan = await planGithubShell(github, { direct: false, network: true }, "gh pr comment 1 -b hi", false, false);
  assert.match(plan?.blocked.instruction ?? "", /parent agent.*original Project folder/);
  assert.doesNotMatch(plan?.blocked.instruction ?? "", /run_direct_shell/);
});

test("wrapped gh failures use CLI evidence and avoid false positives and accidental replay", () => {
  const failure = (stderr: string, child = false) => githubFailure({ exitCode: 1, networkPolicy: "none", stderr },
    "bash review.sh", "local", !child, child);
  assert.equal(failure("HTTP 401: Bad credentials"), undefined);
  assert.equal(failure("gh: Bad credentials (HTTP 401)")?.code, "GITHUB_CREDENTIAL_INVALID");
  const message = "To get started with GitHub CLI, please run: gh auth login";
  assert.match(failure(message)?.instruction ?? "", /Verify any write.*request_direct_execution/);
  assert.match(failure(message, true)?.instruction ?? "", /parent agent/);
});

test("gh recovery separates connection, permission and account failures", () => {
  const github: GithubShell = {
    operation: command => command.includes("view") ? "read" : "write",
    status: () => ({ tokenConfigured: true, apiAllowed: true }),
    execution: { sandbox: "none", shellHome: "host", hostNetwork: false },
    capability: async () => undefined,
  };
  const failure = (stderr: string, command = "gh pr view 1", runner = "local", settings = false) =>
    githubFailure({ exitCode: 1, stderr, networkPolicy: "none", githubCredentialSource: settings ? "settings" : "host" },
      command, runner, true, false, github);
  const missing = "You are not logged into any GitHub hosts.";
  assert.match(failure(missing)?.instruction ?? "", /github_credentials=.*settings/);
  assert.doesNotMatch(failure(missing, "gh pr comment 1")?.instruction ?? "", /github_credentials/);
  assert.doesNotMatch(failure(missing, "gh pr view 1", "remote")?.instruction ?? "", /github_credentials/);
  assert.match(failure("gh: Bad credentials (HTTP 401)", "gh pr view 1", "local", true)?.instruction ?? "", /Omit github_credentials/);
  assert.equal(failure("The token in GH_TOKEN is invalid.")?.code, "GITHUB_CONNECTION_UNVERIFIED");
  assert.equal(failure("gh: Forbidden (HTTP 403)")?.code, "GITHUB_ACCESS_FORBIDDEN");
  assert.equal(githubFailure({ exitCode: 1, networkPolicy: "none",
    stderr: "GraphQL: Resource not accessible by personal access token (repository.pullRequest)" },
    "bash review.sh", "local", true)?.code, "GITHUB_TOKEN_PERMISSION_DENIED");
});
