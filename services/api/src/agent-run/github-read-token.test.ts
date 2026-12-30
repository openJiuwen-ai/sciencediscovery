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

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { TestContext } from "node:test";

import type { RunnerClient } from "@sciencediscovery/executor";
import type { AgentPermissionRuntime } from "@sciencediscovery/governance";
import { ExecutionBlocks } from "@sciencediscovery/governance";
import type { ProvenanceRecorder } from "@sciencediscovery/provenance";
import type { SessionStore } from "../store.js";
import { createWorkspaceTools } from "@sciencediscovery/workspace";
import { createWorkspaceExecutionBindings } from "./workspace-bindings.js";

const TOKEN = `github_pat_${randomUUID()}`;

async function githubTokenBindings(t: TestContext, options: {
  token?: () => Promise<string | undefined>;
  remote?: boolean;
  hostHome?: boolean;
  fallback?: boolean;
  hostNetwork?: boolean;
  domains?: string[];
  configured?: boolean;
  unreadable?: boolean;
  result?: () => Record<string, unknown>;
} = {}) {
  const root = await mkdtemp(resolve(tmpdir(), "github-read-token-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const queue = new ExecutionBlocks(); t.after(() => queue.close());
  const shellDispatches: Array<Record<string, unknown>> = [];
  const pythonDispatches: Array<Record<string, unknown>> = [];
  const contexts: Array<Record<string, unknown>> = [];
  const runnerClient = {
    executionCapability: async () => ({ ready: true, reason: "ready", platform: "macos",
      hostNetwork: options.hostNetwork, sandbox: options.hostHome || options.fallback ? "none" : "seatbelt", shellHome: options.hostHome ? "host" : "isolated" }),
  } as unknown as RunnerClient;
  const store = {
    dataDir: root,
    executionBlocks: queue,
    assertSessionWritable() {},
    getSessionRun: async () => ({ status: "running" }),
    assertSessionAllowsRunner() {},
    effectiveRunnerIds: () => ["local"],
    npuDeviceSelection: () => [],
    resolveSandboxEgressProxy: () => {
      if (options.hostNetwork) throw new Error("Unused sandbox proxy must not be resolved");
      return undefined;
    },
    workspaceIdentity: () => ({ id: "workspace" }),
    notifications: { markRead() {} },
    getGithubAccessSettings: () => ({ tokenConfigured: options.configured ?? Boolean(options.token), tokenUnreadable: options.unreadable }),
    ...(options.token ? { getGithubSandboxToken: options.token } : {}),
    shellExecutions: {
      start: async (_owner: unknown, _identity: unknown, _runner: unknown,
        recordExecution: (id: string, dispatch: unknown, completionStatus: () => string) => Promise<unknown>,
        context: (id: string) => Record<string, unknown>) => {
        contexts.push(context("execution"));
        await recordExecution("execution", async (request: Record<string, unknown>) => request, () => "completed");
        return { id: "execution", state: "completed" };
      },
    },
  } as unknown as SessionStore;
  let approvals = 0;
  const bindings = createWorkspaceExecutionBindings({
    rootRunId: "run", agentId: "main", executionId: "run", sessionId: "session", workspaceRoot: root, permissionScopeLabel: "test",
    runnerClient,
    remoteTargets: options.remote
      ? [{ runnerId: "runner-1", hostAlias: "Runner 1", workspaceKey: "session/main",
        runnerClient: () => ({ executionCapability: async () => ({ ready: true, reason: "ready" }) }) as unknown as RunnerClient }]
      : [],
    permission: { getEpoch: () => ({ id: "epoch", networkPolicy: "domain-allowlist",
      networkAccess: { mode: "domain-allowlist", allowedDomains: options.domains ?? [] } }),
      requirePrivilege: async (input: { action: string; resource: string }) => {
        approvals++;
        return { ...input, id: randomUUID(), outcome: "allowed", source: "user_once" };
      } } as unknown as AgentPermissionRuntime,
    provenanceRecorder: {
      executeShell: async (input: Record<string, unknown>) => {
        shellDispatches.push(input); return options.result?.() ?? { exitCode: 0, stdout: "ok", stderr: "" };
      },
      executePython: async (input: Record<string, unknown>) => {
        pythonDispatches.push(input); return { exitCode: 0, stdout: "ok", stderr: "" };
      },
    } as unknown as ProvenanceRecorder,
    store,
  });
  const shell = (disallowed: string[] = [], managed = false) => {
    const tool = createWorkspaceTools(root, { enabledConnectorIds: [], ...bindings, toolPolicy: { disallowed },
      shellExecutions: managed ? bindings.shellExecutions : undefined, executePython: async () => { throw new Error("not called"); } })
      .find(item => item.name === "run_shell");
    assert.ok(tool);
    return tool;
  };
  return { root, bindings, shellDispatches, pythonDispatches, contexts, shell, approvals: () => approvals };
}

test("the local Runner shell request carries the stored GitHub read token", async (t) => {
  const f = await githubTokenBindings(t, { token: async () => TOKEN });
  await f.bindings.executeShell!("echo hi", "ephemeral");
  assert.equal(f.shellDispatches.length, 1);
  assert.equal(f.shellDispatches[0]!.githubReadToken, TOKEN, "the local shell dispatch carries the token for the Runner");
});

test("no configured token leaves the shell request without the field", async (t) => {
  const f = await githubTokenBindings(t, { token: async () => undefined });
  await f.bindings.executeShell!("echo hi", "ephemeral");
  assert.equal(f.shellDispatches.length, 1);
  assert.equal(Object.hasOwn(f.shellDispatches[0]!, "githubReadToken"), false, "absent rather than undefined");
});

test("a store without a token reader leaves the shell request unchanged", async (t) => {
  const f = await githubTokenBindings(t);
  await f.bindings.executeShell!("echo hi", "ephemeral");
  assert.equal(f.shellDispatches.length, 1);
  assert.equal(Object.hasOwn(f.shellDispatches[0]!, "githubReadToken"), false);
});

test("a remote Runner shell request never receives the local GitHub token", async (t) => {
  const f = await githubTokenBindings(t, { token: async () => TOKEN, remote: true });
  await f.bindings.executeShell!("echo hi", "ephemeral", undefined, undefined, "runner-1");
  assert.equal(f.shellDispatches.length, 1);
  assert.equal(f.shellDispatches[0]!.runnerId, "runner-1");
  assert.equal(Object.hasOwn(f.shellDispatches[0]!, "githubReadToken"), false, "the token belongs to this host and is not shipped");
});

test("a token that cannot be read degrades to no injection instead of failing the shell", async (t) => {
  const f = await githubTokenBindings(t, { token: async () => { throw new Error("secret key unreadable"); } });
  const result = await f.bindings.executeShell!("echo hi", "ephemeral");
  assert.equal(result.exitCode, 0);
  assert.equal(f.shellDispatches.length, 1, "the shell still runs when the stored token cannot be read");
  assert.equal(Object.hasOwn(f.shellDispatches[0]!, "githubReadToken"), false);
});

test("Python execution never receives the GitHub token", async (t) => {
  const f = await githubTokenBindings(t, { token: async () => TOKEN });
  await f.bindings.executePython!("print('ok')");
  assert.equal(f.pythonDispatches.length, 1);
  assert.equal(Object.hasOwn(f.pythonDispatches[0]!, "githubReadToken"), false);
});

test("the managed shell path forwards the token to the Runner but keeps it out of the persisted context", async (t) => {
  const f = await githubTokenBindings(t, { token: async () => TOKEN });
  await f.bindings.shellExecutions!.start("echo managed", {});
  assert.equal(f.shellDispatches.length, 1);
  assert.equal(f.shellDispatches[0]!.githubReadToken, TOKEN, "the managed shell dispatch carries the token");
  assert.equal(f.contexts.length, 1);
  assert.equal(Object.hasOwn(f.contexts[0]!, "githubReadToken"), false, "the restart-safe context never carries the token");
  assert.ok(!JSON.stringify(f.contexts[0]).includes(TOKEN), "the persisted context never contains the token value");
});

test("gh preflight uses live credential and network status without creating failed executions", async t => {
  const options = { token: async () => TOKEN, domains: ["api.github.com:80"], configured: false };
  const f = await githubTokenBindings(t, options);
  const shell = f.shell();
  assert.match(shell.description, /No Settings read token/);
  const read = { command: "gh pr view 42 -R org/repo" };
  const missing = await shell.execute("missing", read);
  assert.match(JSON.stringify(missing.details), /GITHUB_AUTH_REQUIRED.*"dispatched":false/);
  if (process.platform !== "win32") assert.match(JSON.stringify(missing.details), /request_direct_execution.*run_direct_shell/);
  options.configured = true;
  const restricted = await shell.execute("blocked", read);
  assert.match(JSON.stringify(restricted.details), /GITHUB_NETWORK_REQUIRED.*request_sandbox_network/);
  options.domains = ["*.github.com:443"];
  const write = await shell.execute("comment", { command: "gh pr comment 42 -b hello" });
  assert.match(JSON.stringify(write.details), /GITHUB_WRITE_ACCESS_REQUIRED/);
  assert.equal(f.approvals(), 0);
  assert.equal(f.shellDispatches.length, 0);
  const result = await shell.execute("allowed", read);
  assert.equal(f.shellDispatches.length, 1);
  assert.equal(f.shellDispatches[0]?.githubReadToken, TOKEN);
  assert.ok(!JSON.stringify([shell.description, missing, restricted, write, result]).includes(TOKEN));
});

test("gh host mode leaves the host login unshadowed and supports explicit Settings reads", async t => {
  const f = await githubTokenBindings(t, { hostHome: true, domains: ["api.github.com"], token: async () => TOKEN });
  const tool = f.shell();
  await tool.execute("write", { command: "gh issue create --title test" });
  await tool.execute("host", { command: "gh pr list" });
  await tool.execute("settings", { command: "gh pr list", github_credentials: "settings" });
  await tool.execute("local", { command: "gh --version" });
  assert.deepEqual(f.shellDispatches.map(row => Boolean(row.githubReadToken)), [false, false, true, false]);
});

test("gh respects the effective network even with an empty sandbox allowlist", async t => {
  for (const hostNetwork of [false, true]) {
    const f = await githubTokenBindings(t, { hostHome: true, hostNetwork, domains: [], token: async () => TOKEN });
    const tool = f.shell();
    const result = await tool.execute("write", { command: "gh issue create --title test" });
    await tool.execute("settings", { command: "gh pr list", github_credentials: "settings" });
    if (!hostNetwork) assert.match(JSON.stringify(result.details), /GITHUB_NETWORK_REQUIRED/);
    else {
      await f.bindings.executePython!("print(1)");
      assert.equal(f.pythonDispatches.length, 1);
    }
    assert.deepEqual(f.shellDispatches.map(row => Boolean(row.githubReadToken)), hostNetwork ? [false, true] : []);
  }
});

test("gh preflight respects hidden tools and preserves existing remote and script routes", async t => {
  const f = await githubTokenBindings(t, { remote: true });
  const tool = f.shell(["request_direct_execution"]);
  const missing = await tool.execute("missing", { command: "gh pr list" });
  assert.doesNotMatch(JSON.stringify([tool.description, missing.details]), /request_direct_execution|run_direct_shell/);
  await tool.execute("remote", { command: "gh pr list", runner_id: "runner-1" });
  const pipeline = await tool.execute("pipeline", { command: "gh pr list | cat" });
  assert.match(JSON.stringify(pipeline.details), /GITHUB_AUTH_REQUIRED/);
  await tool.execute("script", { command: "bash list.sh" });
  assert.deepEqual(f.shellDispatches.map(row => row.runnerId), ["runner-1", "local"]);
});

test("a managed gh read uses a one-use network ticket and cannot replay it", async t => {
  const f = await githubTokenBindings(t, { token: async () => TOKEN });
  const tool = f.shell([], true);
  const input = { command: "gh pr list", background: true };
  const blocked = await tool.execute("blocked", input);
  assert.match(JSON.stringify(blocked.details), /GITHUB_NETWORK_REQUIRED/);
  assert.equal(f.contexts.length, 0);
  const grant = await f.bindings.sandboxNetwork?.request({ hosts: ["api.github.com"], purpose: "List PRs" });
  assert.ok(grant?.state === "allowed" && grant.authorizationId);
  const approved = { ...input, network_authorization_id: grant.authorizationId };
  await tool.execute("approved", approved);
  assert.equal(f.shellDispatches[0]?.githubReadToken, TOKEN);
  assert.match(JSON.stringify(f.shellDispatches[0]?.permissionEpoch), /api.github.com/);
  assert.ok(!JSON.stringify(f.contexts).includes(TOKEN));
  const replay = await tool.execute("replay", approved);
  assert.equal(replay.isError, true);
  assert.equal(f.shellDispatches.length, 1);
});

test("host HOME keeps a single account across auth checks, writes, pipelines and scripts", async t => {
  let reads = 0;
  const f = await githubTokenBindings(t, { hostHome: true, domains: ["api.github.com"],
    token: async () => { reads++; return TOKEN; } });
  await writeFile(resolve(f.root, "list.sh"), "#!/bin/bash\ngh pr list\n");
  const inputs = [
    { command: "gh auth status" },
    { command: "gh pr list" },
    { command: "gh pr list | head" },
    { command: 'gh pr comment 1 -b "see https://example.com"' },
    { command: "gh api repos/a/b/issues/1/comments -f body=hello" },
    { command: "cd repo && gh pr list" },
    { scriptPath: "list.sh" },
  ];
  for (const managed of [false, true]) {
    const shell = f.shell([], managed);
    for (const input of inputs) {
      await shell.execute(randomUUID(), { ...input, background: managed });
    }
  }
  assert.equal(f.shellDispatches.length, inputs.length * 2);
  assert.equal(reads, 0);
  assert.ok(f.shellDispatches.every(row => !Object.hasOwn(row, "githubReadToken")));
  const tool = f.shell([], true);
  await tool.execute("override", { command: "gh pr list | head", github_credentials: "settings", background: true });
  assert.equal(f.shellDispatches.at(-1)?.githubReadToken, TOKEN);
  assert.equal(reads, 1);
  assert.ok(!JSON.stringify(f.contexts).includes(TOKEN));
});

test("isolated shells including automatic fallback use Settings consistently", async t => {
  for (const fallback of [false, true]) {
    const f = await githubTokenBindings(t, { fallback, domains: ["api.github.com"], token: async () => TOKEN });
    const tool = f.shell();
    for (const command of ["gh auth status", "gh pr list", "gh pr list | head"]) {
      await tool.execute(randomUUID(), { command });
    }
    assert.deepEqual(f.shellDispatches.map(row => row.githubReadToken), [TOKEN, TOKEN, TOKEN]);
  }
});

test("an explicit Settings request fails before dispatch and preserves a one-use network ticket", async t => {
  let available = false;
  const f = await githubTokenBindings(t, { hostHome: true, token: async () => available ? TOKEN : undefined });
  const grant = await f.bindings.sandboxNetwork?.request({ hosts: ["api.github.com"], purpose: "List PRs" });
  assert.ok(grant?.state === "allowed" && grant.authorizationId);
  const tool = f.shell([], true);
  const input = { command: "gh pr list", github_credentials: "settings" as const,
    network_authorization_id: grant.authorizationId, background: true };
  const failure = await tool.execute("missing", input);
  assert.equal(failure.isError, true);
  assert.match(JSON.stringify(failure.details), /GITHUB_SETTINGS_UNAVAILABLE.*"dispatched":false/);
  assert.equal(f.contexts.length, 0);
  assert.equal(f.shellDispatches.length, 0);
  available = true;
  await tool.execute("retry", input);
  assert.equal(f.shellDispatches.length, 1);
  assert.equal(f.shellDispatches[0]?.githubReadToken, TOKEN);
});

test("explicit Settings never falls through on a reader error or a remote target", async t => {
  const f = await githubTokenBindings(t, { remote: true, hostHome: true, hostNetwork: true,
    token: async () => { throw new Error(TOKEN); } });
  const shell = f.shell();
  const input = { command: "gh auth status", github_credentials: "settings" as const };
  const failed = await shell.execute("failed", input);
  assert.match(JSON.stringify(failed.details), /GITHUB_SETTINGS_UNAVAILABLE/);
  assert.ok(!JSON.stringify(failed).includes(TOKEN));
  const remote = await shell.execute("remote", { ...input, runner_id: "runner-1" });
  assert.equal(remote.isError, true);
  assert.match(JSON.stringify(remote.details), /github_credentials/);
  assert.equal(f.shellDispatches.length, 0);
});

test("gh write routing handles body URLs, pipelines and implied POST before approval", async t => {
  const f = await githubTokenBindings(t, { token: async () => TOKEN, domains: ["api.github.com"] });
  for (const command of ["gh pr -R org/repo comment 1 -b ok", "gh pr comment 1 -b 'first\nsecond'",
    "gh api graphql -f 'query=mutation { addComment }'", "gh api repos/o/r/issues -f title=test -H 'Accept: application/json'",
    "gh pr comment 1 -b 'see https://example.org'", "gh pr comment 1 -b hi | cat",
    "gh api repos/o/r/issues/1/comments -f body=ok", "gh pr update-branch 1"]) {
    const result = await f.shell().execute("write", { command });
    assert.match(JSON.stringify(result.details), /GITHUB_WRITE_ACCESS_REQUIRED/);
  }
  assert.equal(f.approvals(), 0);
  assert.equal(f.shellDispatches.length, 0);
});

test("gh default read preserves network consent when a configured token is unreadable", async t => {
  let readable = false;
  const f = await githubTokenBindings(t, { configured: true, token: async () => readable ? TOKEN : undefined });
  const grant = await f.bindings.sandboxNetwork?.request({ hosts: ["api.github.com"], purpose: "Read PR" });
  assert.ok(grant?.state === "allowed" && grant.authorizationId);
  const input = { command: "gh pr view 1", network_authorization_id: grant.authorizationId, background: true };
  const tool = f.shell([], true);
  const failure = await tool.execute("missing", input);
  assert.match(JSON.stringify(failure.details), /GITHUB_SETTINGS_UNAVAILABLE/);
  assert.equal(f.shellDispatches.length, 0);
  readable = true;
  await tool.execute("ok", input);
  assert.equal(f.shellDispatches[0]?.githubReadToken, TOKEN);
});

test("gh dispatch rejects known Settings writes even without tool preflight", async t => {
  const f = await githubTokenBindings(t, { token: async () => TOKEN });
  await assert.rejects(f.bindings.shellExecutions!.start("gh pr comment 1 -b hi | cat", {}), /cannot be used for this write/);
  assert.equal(f.shellDispatches.length, 0);
});

test("gh network retry preserves identity and ticket across omitted Settings and rotated credentials", async t => {
  let token = TOKEN;
  let blocked = true;
  const f = await githubTokenBindings(t, { hostHome: true, token: async () => token, domains: ["api.github.com"],
    result: () => blocked ? { exitCode: 1, stdout: "", stderr: "blocked", networkDeniedHosts: ["github.com"] }
      : { exitCode: 0, stdout: "ok", stderr: "" } });
  const tool = f.shell();
  const command = "gh run view 123 --log";
  const first = await tool.execute("a", { command, github_credentials: "settings" });
  const text = first.content[0];
  assert.ok(text?.type === "text");
  const grant = JSON.parse(text.text.split("\n")[0]!).networkPermission;
  assert.match(grant.instruction, /github_credentials="settings"/);
  assert.ok(grant.authorizationId);
  const retry = { command, network_authorization_id: grant.authorizationId };
  blocked = false;
  const changed = await tool.execute("b", retry);
  assert.match(JSON.stringify(changed.details), /credential changed/);
  token = randomUUID();
  const original = { ...retry, github_credentials: "settings" as const };
  assert.equal((await tool.execute("c", original)).isError, true);
  assert.equal(f.shellDispatches.length, 1);
  token = TOKEN;
  await tool.execute("d", original);
  assert.deepEqual(f.shellDispatches.map(row => row.githubReadToken), [TOKEN, TOKEN]);
  assert.equal(f.approvals(), 2);
});

test("gh unverified operations and unreadable credentials never fall through to the Settings shell", async t => {
  for (const unreadable of [true, false]) {
    const f = await githubTokenBindings(t, { unreadable, token: async () => TOKEN, domains: ["api.github.com"] });
    const tool = f.shell();
    if (unreadable) {
      assert.match(tool.description, /token is unreadable/);
      assert.doesNotMatch(tool.description, /read token configured/);
      assert.match(JSON.stringify((await tool.execute("read", { command: "gh pr list" })).details), /GITHUB_SETTINGS_UNAVAILABLE/);
    }
    for (const command of ["gh pr list && gh pr view 1", "gh pr list | gh api graphql -f query=abc", "gh pr list | tee out"]) {
      assert.match(JSON.stringify((await tool.execute("unknown", { command })).details), /GITHUB_OPERATION_UNVERIFIED/);
    }
    assert.equal(f.approvals(), 0);
    assert.equal(f.shellDispatches.length, 0);
  }
});

test("gh recovery respects pending checks, completed auth checks and available host login", async t => {
  let exitCode = 8;
  const f = await githubTokenBindings(t, { hostHome: true, hostNetwork: true, token: async () => TOKEN,
    result: () => ({ exitCode, stdout: "", stderr: exitCode === 8 ? "" : "You are not logged into any GitHub hosts.",
      networkPolicy: "host", githubCredentialSource: "host" }) });
  const tool = f.shell();
  const checks = await tool.execute("checks", { command: "gh pr checks 1 --json state" });
  assert.match(JSON.stringify(checks.details), /checks-pending.*GITHUB_CHECKS_PENDING/);
  assert.doesNotMatch(JSON.stringify(checks.details), /command-failed|do not retry/);
  assert.doesNotMatch(JSON.stringify((await tool.execute("other", { command: "gh pr view 1" })).details), /CHECKS_PENDING/);
  exitCode = 1;
  const auth = await tool.execute("auth", { command: "gh auth status" });
  assert.match(JSON.stringify(auth.details), /gh auth login/);
  assert.doesNotMatch(JSON.stringify(auth.details), /Check gh auth status/);
  const write = await tool.execute("write", { command: "gh pr comment 1 -b hi", github_credentials: "settings" });
  assert.match(JSON.stringify(write.details), /omit github_credentials.*run_shell/);
  assert.doesNotMatch(JSON.stringify(write.details), /request_direct_execution/);
  assert.equal(f.shellDispatches.length, 3);
});
