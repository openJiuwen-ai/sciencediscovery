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
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { TestContext } from "node:test";
import type { RunnerClient } from "@sciencediscovery/executor";
import type { AgentPermissionRuntime } from "@sciencediscovery/governance";
import type { ProvenanceRecorder } from "@sciencediscovery/provenance";
import { createWorkspaceExecutionBindings } from "../agent-run/workspace-bindings.js";
import { buildTools, composeSystemPrompt, type AgentRuntimeOptions } from "../agent-run/agent-runtime.js";
import type { SessionStore } from "../store.js";
import { subagentExternalWorkspaceOptions } from "./index.js";

test("a subagent in an external-workspace Project hides direct tools and keeps its managed binding", async (context: TestContext) => {
  const managedRoot = await mkdtemp(resolve(tmpdir(), "subagent-external-project-"));
  context.after(() => rm(managedRoot, { recursive: true, force: true }));
  const externalRoot = "/Users/example/project";
  const inherited = subagentExternalWorkspaceOptions(externalRoot);
  assert.deepEqual(inherited.bindings, { externalWorkspaceProject: true });
  assert.deepEqual(subagentExternalWorkspaceOptions(undefined), { workspace: {}, bindings: {} });

  const agentOptions = {
    config: { baseUrl: "http://model.test", dataDir: managedRoot, model: "stub" },
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not called"); },
    executeShell: async () => { throw new Error("not called"); },
    sessionId: "session-1",
    workspaceRoot: managedRoot,
    subagent: { name: "child", instructions: "Inspect data." },
    directExecution: {
      request: async () => { throw new Error("must not request direct execution"); },
      start: async () => { throw new Error("must not run direct execution"); },
    },
    ...inherited.workspace,
  } as AgentRuntimeOptions;
  const tools = buildTools(agentOptions);
  const toolNames = new Set(tools.map((tool) => tool.name));
  assert.equal(toolNames.has("request_direct_execution"), false);
  assert.equal(toolNames.has("run_direct_shell"), false);
  assert.equal(toolNames.has("run_shell"), true);
  const { systemPrompt } = composeSystemPrompt(agentOptions, toolNames, []);
  assert.match(systemPrompt, /external host workspace folder/);
  assert.match(systemPrompt, /Direct host execution \(request_direct_execution \/ run_direct_shell\) is not available for an external workspace Project/);
  assert.doesNotMatch(systemPrompt, /Sandbox and direct tools are peers/);

  let privileges = 0;
  const dispatches: Array<Record<string, unknown>> = [];
  const bindings = createWorkspaceExecutionBindings({
    rootRunId: "run",
    agentId: "subagent:child",
    executionId: "child",
    sessionId: "session-1",
    workspaceRoot: managedRoot,
    permissionSubagentId: "child",
    permissionScopeLabel: "in subagent child",
    ...inherited.bindings,
    permission: {
      getEpoch: () => ({ id: "epoch" }),
      requirePrivilege: async () => {
        privileges++;
        return { action: "code", id: "grant", outcome: "allowed", resource: "workspace-code" };
      },
    } as unknown as AgentPermissionRuntime,
    provenanceRecorder: {
      executeShell: async (input: Record<string, unknown>) => {
        dispatches.push(input);
        return { createdFiles: [], exitCode: 0, networkDeniedHosts: [], stderr: "", stdout: "" };
      },
    } as unknown as ProvenanceRecorder,
    runnerClient: { executionCapability: async () => ({ ready: true }) } as unknown as RunnerClient,
    store: {
      assertSessionAllowsRunner() {},
      assertSessionWritable() {},
      npuDeviceSelection: () => [],
      resolveSandboxEgressProxy: () => undefined,
      getSessionSettings: () => ({ effective: {}, overrides: {}, sources: {} }),
      getDefaultExternalEnvironmentId: () => undefined,
      listEnvironments: () => [],
      notifications: { markRead() {} },
      shellExecutions: { list: () => [] },
    } as unknown as SessionStore,
  });
  await assert.rejects(
    bindings.directExecution!.request({ command: "ls -1", cwd: "" }),
    /Direct host execution is not available for an external workspace Project; run the command in the sandboxed workspace instead/,
  );
  assert.equal(privileges, 0, "direct execution is refused before consent");
  await assert.rejects(
    bindings.executeShell!("printf hi", "ephemeral", undefined, undefined, "remote"),
    /An external workspace Project can only run on the local machine/,
  );
  assert.equal(privileges, 0, "a remote Runner is refused before consent");
  await bindings.executeShell!("printf hi", "ephemeral");
  assert.equal(privileges, 1, "managed sandbox execution still asks its normal shell approval");
  assert.equal(dispatches[0]?.workspaceRoot, managedRoot);
  assert.equal("workspaceExternalRoot" in dispatches[0]!, false,
    "managed subagent workspace is not forwarded as the external Project folder");
});
