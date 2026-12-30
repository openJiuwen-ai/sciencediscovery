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
import { mkdtemp, rm } from "node:fs/promises";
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
  hostNetwork?: boolean;
  domains?: string[];
  configured?: boolean;
} = {}) {
  const root = await mkdtemp(resolve(tmpdir(), "github-read-token-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const queue = new ExecutionBlocks(); t.after(() => queue.close());
  const shellDispatches: Array<Record<string, unknown>> = [];
  const pythonDispatches: Array<Record<string, unknown>> = [];
  const contexts: Array<Record<string, unknown>> = [];
  const runnerClient = {
    executionCapability: async () => ({ ready: true, reason: "ready", platform: "macos",
      hostNetwork: options.hostNetwork, sandbox: options.hostHome ? "none" : "seatbelt", shellHome: options.hostHome ? "host" : "isolated" }),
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
    getGithubAccessSettings: () => ({ tokenConfigured: options.configured ?? Boolean(options.token) }),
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
        return { ...input, id: randomUUID(), outcome: "allowed" };
      } } as unknown as AgentPermissionRuntime,
    provenanceRecorder: {
      executeShell: async (input: Record<string, unknown>) => {
        shellDispatches.push(input); return { exitCode: 0, stdout: "ok", stderr: "" };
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
  return { bindings, shellDispatches, pythonDispatches, contexts, shell, approvals: () => approvals };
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
  await tool.execute("script", { command: "gh pr list | cat" });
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
