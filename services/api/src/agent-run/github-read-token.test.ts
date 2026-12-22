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
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { TestContext } from "node:test";

import type { RunnerClient } from "@sciencediscovery/executor";
import type { AgentPermissionRuntime } from "@sciencediscovery/governance";
import { ExecutionBlocks } from "@sciencediscovery/governance";
import type { ProvenanceRecorder } from "@sciencediscovery/provenance";
import type { SessionStore } from "../store.js";
import { createWorkspaceExecutionBindings } from "./workspace-bindings.js";

const TOKEN = "github_pat_11AAAAAA0exampleReadOnlyToken0123456789";

async function githubTokenBindings(t: TestContext, options: {
  token?: () => Promise<string | undefined>;
  remote?: boolean;
} = {}) {
  const root = await mkdtemp(resolve(tmpdir(), "github-read-token-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const queue = new ExecutionBlocks(); t.after(() => queue.close());
  const shellDispatches: Array<Record<string, unknown>> = [];
  const pythonDispatches: Array<Record<string, unknown>> = [];
  const contexts: Array<Record<string, unknown>> = [];
  const runnerClient = {
    executionCapability: async () => ({ ready: true, reason: "ready" }),
  } as unknown as RunnerClient;
  const store = {
    dataDir: root,
    executionBlocks: queue,
    assertSessionWritable() {},
    assertSessionAllowsRunner() {},
    effectiveRunnerIds: () => ["local"],
    npuDeviceSelection: () => [],
    resolveSandboxEgressProxy: () => undefined,
    workspaceIdentity: () => ({ id: "workspace" }),
    notifications: { markRead() {} },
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
  const bindings = createWorkspaceExecutionBindings({
    agentId: "main", executionId: "run", sessionId: "session", workspaceRoot: root, permissionScopeLabel: "test",
    runnerClient,
    remoteTargets: options.remote
      ? [{ runnerId: "runner-1", hostAlias: "Runner 1", workspaceKey: "session/main",
        runnerClient: () => ({ executionCapability: async () => ({ ready: true, reason: "ready" }) }) as unknown as RunnerClient }]
      : [],
    permission: { getEpoch: () => ({ id: "epoch" }), requirePrivilege: async () => undefined } as unknown as AgentPermissionRuntime,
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
  return { bindings, shellDispatches, pythonDispatches, contexts };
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
