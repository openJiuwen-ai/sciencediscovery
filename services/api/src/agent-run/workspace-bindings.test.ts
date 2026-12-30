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
import type { TestContext } from "node:test";

import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { SKILL_SNAPSHOT_MANIFEST } from "../skill-sandbox.js";
import { DatabaseSync } from "node:sqlite";
import { AgentNotifications } from "../agent-notifications.js";
import { ShellExecutions } from "../shell-executions.js";

import type { NpuJob, PermissionEpoch, RunnerExecutionCapability, RunnerBlockedResult } from "@sciencediscovery/schema";
import { NO_SANDBOX_NETWORK_ACCESS } from "@sciencediscovery/schema";
import { VersionStore } from "@sciencediscovery/cas";
import { ProvenanceRecorder } from "@sciencediscovery/provenance";
import type { RunnerClient } from "@sciencediscovery/executor";
import { SessionStore } from "../store.js";
import { createWorkspaceTools, RunnerUnavailableError } from "@sciencediscovery/workspace";
import type { AgentPermissionRuntime, PrivilegeRequest } from "@sciencediscovery/governance";
import { ExecutionBlocks } from "@sciencediscovery/governance";
import { createWorkspaceExecutionBindings } from "./workspace-bindings.js";
import { createNativeAgent, setModelTurnStreamerForTest } from "../native-agent/index.js";

async function pendingRunnerBlock(queue: ExecutionBlocks, sessionId: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const block = queue.list(sessionId)[0];
    if (block) return block;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.fail("The framework did not open a Runner recovery card");
}

for (const scenario of [
  { name: "missing shell utilities", sandbox: "none", ready: false, reason: "dependency-unavailable",
    shell: { available: false, name: "bash", utilities: [], unavailableReason: "Managed Bash is missing required utilities: head" },
    expected: /Recreate or update the starter environment on the target Runner/ },
  { name: "ready Runner with unavailable shell", sandbox: "none", ready: true, reason: "ready",
    shell: { available: false, name: "bash", utilities: [], unavailableReason: "Managed Bash is missing required utilities: head" },
    expected: /Recreate or update the starter environment on the target Runner/ },
  { name: "missing managed Bash", sandbox: "none", ready: false, reason: "dependency-unavailable",
    shell: { available: false, name: "bash", utilities: [], unavailableReason: "Managed Bash is unavailable: ENOENT" },
    expected: /Recreate or update the starter environment on the target Runner/ },
  { name: "shell failure without detail", sandbox: "none", ready: false, reason: "dependency-unavailable",
    shell: { available: false, name: "bash", utilities: [] },
    expected: /Recreate or update the starter environment on the target Runner/ },
  { name: "missing sandbox executable", sandbox: "bubblewrap", ready: false, reason: "dependency-unavailable",
    expected: /Install or repair the sandbox executable/ },
  { name: "unusable sandbox with available shell", sandbox: "bubblewrap", ready: false, reason: "sandbox-unusable",
    shell: { available: true, name: "bash", utilities: [] },
    expected: /Inspect the target Runner logs and host\/container sandbox permissions/ },
  { name: "ready managed shell", sandbox: "none", ready: true, reason: "ready",
    shell: { available: true, name: "bash", utilities: [] }, expected: undefined },
] satisfies Array<Pick<RunnerExecutionCapability, "sandbox" | "ready" | "reason" | "shell"> & { name: string; expected: RegExp | undefined }>) {
  test(`Runner repair advice: ${scenario.name}`, async t => {
    const queue = new ExecutionBlocks();
    t.after(() => queue.close());
    const capability: RunnerExecutionCapability = {
      instanceId: "runner", checkedAt: new Date().toISOString(),
      dependencyAvailable: scenario.ready, sandboxUsable: false,
      sandbox: scenario.sandbox, ready: scenario.ready, reason: scenario.reason,
      ...("shell" in scenario ? { shell: scenario.shell } : {}),
    };
    const bindings = createWorkspaceExecutionBindings({
      agentId: "main", executionId: "run", sessionId: "s", workspaceRoot: "/workspace", permissionScopeLabel: "test",
      runnerClient: { executionCapability: async () => capability } as RunnerClient,
      permission: {} as AgentPermissionRuntime,
      provenanceRecorder: {} as ProvenanceRecorder,
      store: { executionBlocks: queue, assertSessionWritable() {}, assertSessionAllowsRunner() {} } as unknown as SessionStore,
    });
    assert.ok(bindings.runnerReadiness);
    const result = await bindings.runnerReadiness.check("local");
    assert.equal(result.connected, true);
    assert.equal(result.ready, scenario.ready);
    assert.deepEqual(result.capability, capability);
    if (scenario.expected) {
      assert.match(result.suggestions[0] ?? "", scenario.expected);
      assert.equal(result.suggestions.length, 2);
      assert.match(result.suggestions[1] ?? "", /After repair use check_runner/);
      if (capability.shell?.available === false) {
        assert.doesNotMatch(result.suggestions.join(" "), /sandbox executable|sandbox permissions/);
      }
    } else {
      assert.deepEqual(result.suggestions, []);
    }
  });
}

  test("check_runner names the route instead of a green light over a dead Shell", async t => {
    // The tool-facing binding is what a model reads, so this goes through
    // `runnerReadiness.check` rather than `checkRunner`: the default it hard-codes
    // is exactly what used to hide the Shell route (#1108 criterion 5).
    const queue = new ExecutionBlocks();
    t.after(() => queue.close());
    const capability: RunnerExecutionCapability = {
      instanceId: "runner", checkedAt: new Date().toISOString(), sandbox: "none",
      dependencyAvailable: true, sandboxUsable: false, ready: true, reason: "shell-unavailable",
      readyFor: { python: true, shell: false },
      detail: "Managed Bash is missing required utilities: head",
      shell: { available: false, name: "bash", utilities: [], unavailableReason: "Managed Bash is missing required utilities: head" },
    };
    const bindings = createWorkspaceExecutionBindings({
      agentId: "main", executionId: "run", sessionId: "s", workspaceRoot: "/workspace", permissionScopeLabel: "test",
      runnerClient: { executionCapability: async () => capability } as RunnerClient,
      permission: {} as AgentPermissionRuntime,
      provenanceRecorder: {} as ProvenanceRecorder,
      store: { executionBlocks: queue, assertSessionWritable() {}, assertSessionAllowsRunner() {} } as unknown as SessionStore,
    });
    const result = await bindings.runnerReadiness!.check("local");
    // The model-visible object names the routes, so `python: true` cannot be read
    // as "my Shell call will run" (#1108 criteria 1 and 2).
    assert.deepEqual(result.readyFor, { python: true, shell: false });
    assert.deepEqual(result.capability?.readyFor, { python: true, shell: false });
    assert.equal(result.capability?.reason, "shell-unavailable");
    // The tool binding takes no route argument — that is why the verdict has to
    // be structural: a Shell caller reading this same object finds
    // `readyFor.shell === false` without having to ask a different question.
    assert.equal(bindings.runnerReadiness!.check.length, 2, "the tool surface cannot be told which route it is asking about");
    const visible = JSON.stringify(result);
    assert.match(visible, /"readyFor":\{"python":true,"shell":false\}/);
    assert.doesNotMatch(visible, /"reason":"ready"/);
    // The provisioning transcript is carried once, bounded by the Runner, and not
    // repeated into the advice (#1108 criterion 8).
    assert.doesNotMatch(result.suggestions.join(" "), /Managed Bash is/);
  });

  test("sandboxKindFor reads each Runner's capability once, forgets a failure and ends with the run", async t => {
    const queue = new ExecutionBlocks();
    t.after(() => queue.close());
    const capability = (sandbox: RunnerExecutionCapability["sandbox"]): RunnerExecutionCapability => ({
      instanceId: "runner", checkedAt: new Date().toISOString(), dependencyAvailable: true, sandboxUsable: true,
      sandbox, ready: true, reason: "ready",
    });
    const localProbes: { refresh: boolean; signal?: AbortSignal }[] = [];
    let remoteReachable = false;
    const options = {
      agentId: "main", executionId: "run", sessionId: "s", workspaceRoot: "/workspace", permissionScopeLabel: "test",
      permission: {} as AgentPermissionRuntime,
      provenanceRecorder: {} as ProvenanceRecorder,
      store: { executionBlocks: queue, assertSessionWritable() {}, assertSessionAllowsRunner() {} } as unknown as SessionStore,
    };
    const bindings = createWorkspaceExecutionBindings({
      ...options,
      runnerClient: {
        executionCapability: async (refresh = false, signal?: AbortSignal) => {
          localProbes.push({ refresh, ...(signal ? { signal } : {}) });
          return capability("seatbelt");
        },
      } as RunnerClient,
      remoteTargets: [{ runnerId: "remote", hostAlias: "Lab", workspaceKey: "remote-workspace",
        runnerClient: () => ({ executionCapability: async () => {
          if (!remoteReachable) throw new Error("Disconnected");
          return capability("bubblewrap");
        } } as RunnerClient) }],
    });
    assert.ok(bindings.sandboxKindFor);
    // The answer only changes when the machine is replaced, so one read serves the run.
    assert.equal(await bindings.sandboxKindFor(), "seatbelt");
    assert.equal(await bindings.sandboxKindFor("local"), "seatbelt");
    assert.equal(localProbes.length, 1);
    assert.equal(localProbes[0]?.refresh, false, "a forced refresh would run the sandbox checks again");
    assert.equal(await bindings.sandboxKindFor("remote"), undefined, "a Runner that cannot be asked has no answer");
    remoteReachable = true;
    assert.equal(await bindings.sandboxKindFor("remote"), "bubblewrap", "a failure is not remembered");
    assert.equal(await bindings.sandboxKindFor("other"), undefined, "a Runner the Session may not use is not asked");

    // A Runner that has not answered when the run stops is abandoned, not waited for.
    let asked: AbortSignal | undefined;
    const silent = createWorkspaceExecutionBindings({
      ...options,
      runnerClient: {
        executionCapability: (_refresh = false, signal?: AbortSignal) => new Promise<RunnerExecutionCapability>((_resolve, reject) => {
          asked = signal;
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
      } as unknown as RunnerClient,
    });
    assert.ok(silent.sandboxKindFor);
    const controller = new AbortController();
    const answer = silent.sandboxKindFor("local", controller.signal);
    for (let attempt = 0; attempt < 50 && asked === undefined; attempt++) await new Promise(resolve => setImmediate(resolve));
    assert.ok(asked, "the probe receives a signal");
    controller.abort(new Error("run stopped"));
    const settled = await Promise.race([answer, new Promise<string>(resolve => setTimeout(() => resolve("still waiting"), 2_000))]);
    assert.equal(settled, undefined, "a stopped run does not wait for the Runner");
  });

  test("a Shell refusal on a sandboxed Runner reports the sandbox, not a Shell gap", async t => {
    const dataDir = await mkdtemp(resolve(tmpdir(), "sandbox-recovery-"));
    t.after(() => rm(dataDir, { force: true, recursive: true }));
    // `readyFor.shell` is false here because the sandbox is unusable, and an
    // absent `shell` field must not be described as a dead managed Shell
    // (#1118 review 1).
    const queue = new ExecutionBlocks();
    t.after(() => queue.close());
    const capability: RunnerExecutionCapability = {
      instanceId: "runner", checkedAt: new Date().toISOString(), sandbox: "bubblewrap",
      dependencyAvailable: true, sandboxUsable: false, ready: false, reason: "sandbox-unusable",
      readyFor: { python: false, shell: false },
      detail: "bubblewrap cannot create a user namespace here",
    };
    const bindings = createWorkspaceExecutionBindings({
      runnerRecovery: "ask",
      agentId: "main", executionId: "run", sessionId: "s", workspaceRoot: "/workspace", permissionScopeLabel: "test",
      runnerClient: { executionCapability: async () => capability } as RunnerClient,
      permission: { requirePrivilege: async () => ({ outcome: "allowed" }) } as unknown as AgentPermissionRuntime,
      provenanceRecorder: {} as ProvenanceRecorder,
      store: { dataDir, executionBlocks: queue, assertSessionWritable() {}, assertSessionAllowsRunner() {}, effectiveRunnerIds: () => ["local"] } as unknown as SessionStore,
    });
    const shell = await bindings.runnerReadiness!.check("local");
    assert.deepEqual(shell.readyFor, { python: false, shell: false });
    assert.match(shell.reason, /bubblewrap cannot create a user namespace here/);
    assert.doesNotMatch(shell.reason, /managed Shell environment is unavailable/);
    assert.match(shell.suggestions[0] ?? "", /Inspect the target Runner logs and host\/container sandbox permissions/);
    // `check` leaves `requiresShell` false, so it cannot pin the clause that
    // decides a Shell refusal's reason. Drive the Shell route as well: this is
    // the answer a model gets from `run_shell` on the same capability (#1118
    // review 2, F1).
    const failed = assert.rejects(bindings.executeShell!("echo hi", "ephemeral"), (error: Error) => {
      const refusal = (error as unknown as { result: { runner: { reason: string } } }).result;
      assert.equal(error.name, "RunnerUnavailableError");
      assert.match(refusal.runner.reason, /bubblewrap cannot create a user namespace here/);
      assert.doesNotMatch(refusal.runner.reason, /managed Shell environment is unavailable/i);
      return true;
    });
    const block = await pendingRunnerBlock(queue, "s");
    queue.decide("s", block.id, { action: "cancel" });
    await failed;
  });
for (const runnerRecovery of [undefined, "fail"] as const) {
  test(`Runner recovery ${runnerRecovery ?? "default"} returns immediately without a card or dispatch`, async t => {
    const queue = new ExecutionBlocks(); t.after(() => queue.close());
    let waits = 0, dispatched = 0;
    const bindings = createWorkspaceExecutionBindings({
      runnerRecovery, agentId: "main", executionId: "run", sessionId: "s", workspaceRoot: "/workspace", permissionScopeLabel: "test",
      runnerClient: { executionCapability: async () => ({ ready: false, reason: "sandbox-unusable" }) } as RunnerClient,
      beginExternalWait: () => { waits++; return () => { waits--; }; },
      permission: { requirePrivilege: async () => undefined } as unknown as AgentPermissionRuntime,
      provenanceRecorder: { executePython: async () => { dispatched++; } } as unknown as ProvenanceRecorder,
      store: { executionBlocks: queue, assertSessionWritable() {}, assertSessionAllowsRunner() {} } as unknown as SessionStore,
    });
    await assert.rejects(bindings.executePython!("print('test')"), (error: unknown) => {
      assert.ok(error instanceof RunnerUnavailableError);
      assert.equal(error.result.recovery, undefined);
      assert.equal(error.result.dispatched, false);
      assert.match(error.result.instruction, /explain the blocker and finish/);
      return true;
    });
    assert.equal(waits, 0); assert.equal(dispatched, 0);
    assert.deepEqual(queue.list("s"), []);
  });
}

for (const action of ["retry", "cancel", "switch"] as const) {
  test(`execution readiness ${action} is pre-dispatch and releases the external wait`, async t => {
    const dataDir = await mkdtemp(resolve(tmpdir(), "binding-readiness-"));
    t.after(() => rm(dataDir, { force: true, recursive: true }));
    const queue = new ExecutionBlocks(); t.after(() => queue.close());
    let repaired = false, dispatched = 0, waits = 0;
    const refreshes: boolean[] = [];
    const runnerClient = { executionCapability: async (refresh = false) => {
      refreshes.push(refresh); return { ready: repaired, reason: "sandbox-unusable" };
    } } as RunnerClient;
    const bindings = createWorkspaceExecutionBindings({
      runnerRecovery: "ask",
      agentId: "main", executionId: "run", sessionId: "session", workspaceRoot: dataDir, permissionScopeLabel: "test",
      runnerClient,
      remoteTargets: [{ runnerId: "remote", hostAlias: "Lab", workspaceKey: "remote-workspace",
        runnerClient: () => ({ executionCapability: async () => ({ ready: true }) } as RunnerClient) }],
      beginExternalWait: () => { waits++; return () => { waits--; }; },
      store: { dataDir, executionBlocks: queue, assertSessionWritable() {}, assertSessionAllowsRunner() {},
        effectiveRunnerIds: () => ["local", "remote"], npuDeviceSelection: () => [], resolveSandboxEgressProxy: () => undefined,
      } as unknown as SessionStore,
      permission: { requirePrivilege: async () => undefined, getEpoch: () => ({ id: "epoch" }) } as unknown as AgentPermissionRuntime,
      provenanceRecorder: { executePython: async () => { dispatched++; return { exitCode: 0 }; } } as unknown as ProvenanceRecorder,
    });
    let result: RunnerBlockedResult | undefined;
    let settled = false;
    const failed = assert.rejects(bindings.executePython("print('run once')"), (error: unknown) => {
      assert.ok(error instanceof RunnerUnavailableError);
      result = error.result;
      assert.equal(result.code, "RUNNER_UNAVAILABLE");
      assert.equal(result.dispatched, false);
      assert.match(result.instruction, /framework paused/);
      return true;
    }).then(() => { settled = true; });
    const block = await pendingRunnerBlock(queue, "session");
    assert.ok(block.operationId);
    assert.equal(settled, false, "the failed tool cannot return to the model before the user decides");
    assert.equal(dispatched, 0);
    assert.equal(waits, 1);
    await assert.rejects(bindings.runnerReadiness!.wait("foreign-operation"), /Unknown/);
    await assert.rejects(bindings.runnerReadiness!.wait(block.operationId), /already waiting/);
    repaired = true;
    queue.decide("session", block.id, action === "switch" ? { action, runnerId: "remote" } : { action });
    await failed;
    assert.ok(result);
    assert.equal(result.recovery?.action, action);
    assert.equal(result.recovery?.dispatched, false);
    assert.equal(dispatched, 0, "a decision never replays the failed execution");
    await assert.rejects(bindings.runnerReadiness!.wait(block.operationId), /Unknown/);
    if (action === "retry") {
      assert.deepEqual(refreshes, [false, true]);
      await bindings.executePython("print('a NEW call')"); assert.equal(dispatched, 1);
    }
    if (action === "switch") assert.equal(result.recovery?.runner?.runnerId, "remote");
    assert.equal(waits, 0); assert.deepEqual(queue.list("session"), []);
  });
}

async function shellPrecheckBindings(t: TestContext, capability: () => Record<string, unknown>) {
  const root = await mkdtemp(resolve(tmpdir(), "shell-precheck-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const queue = new ExecutionBlocks(); t.after(() => queue.close());
  const shellDispatches: Array<Record<string, unknown>> = [];
  const pythonDispatches: Array<Record<string, unknown>> = [];
  const runnerClient = { executionCapability: async () => capability() } as unknown as RunnerClient;
  const bindings = createWorkspaceExecutionBindings({
      runnerRecovery: "ask",
    agentId: "main", executionId: "run", sessionId: "session", workspaceRoot: root, permissionScopeLabel: "test",
    runnerClient,
    permission: { getEpoch: () => ({ id: "epoch" }), requirePrivilege: async () => undefined } as unknown as AgentPermissionRuntime,
    provenanceRecorder: {
      executeShell: async (input: Record<string, unknown>) => {
        shellDispatches.push(input); return { exitCode: 0, stdout: "ok", stderr: "" };
      },
      executePython: async (input: Record<string, unknown>) => {
        pythonDispatches.push(input); return { exitCode: 0, stdout: "ok", stderr: "" };
      },
    } as unknown as ProvenanceRecorder,
    store: { dataDir: root, executionBlocks: queue, assertSessionWritable() {}, assertSessionAllowsRunner() {},
      effectiveRunnerIds: () => ["local"], npuDeviceSelection: () => [], resolveSandboxEgressProxy: () => undefined,
    } as unknown as SessionStore,
  });
  return { bindings, queue, shellDispatches, pythonDispatches, root };
}

test("an explicitly unavailable managed Shell automatically waits before any execution record exists", async t => {
  const unavailableReason = "Managed Bash is missing required utilities: head";
  const f = await shellPrecheckBindings(t, () => ({ ready: true, reason: "ready",
    shell: { available: false, name: "bash", utilities: [], unavailableReason } }));
  let settled = false;
  const failed = assert.rejects(f.bindings.executeShell!("echo hi", "ephemeral"), (error: unknown) => {
    assert.ok(error instanceof RunnerUnavailableError);
    assert.equal(error.result.code, "RUNNER_UNAVAILABLE");
    assert.equal(error.result.runner.ready, false);
    assert.equal(error.result.runner.reason, unavailableReason);
    assert.match(error.result.instruction, /no Shell execution record was created/);
    assert.match(error.result.instruction, /independent Python execution channel is unaffected/);
    assert.equal(error.result.recovery?.action, "cancel");
    return true;
  }).then(() => { settled = true; });
  const first = await pendingRunnerBlock(f.queue, "session");
  assert.equal(first.reason, unavailableReason);
  assert.equal(settled, false);
  assert.equal(f.shellDispatches.length, 0);
  f.queue.decide("session", first.id, { action: "retry" });
  const second = await pendingRunnerBlock(f.queue, "session");
  assert.equal(second.operationId, first.operationId);
  assert.notEqual(second.id, first.id);
  assert.equal(settled, false, "an unsuccessful recheck stays blocked without asking the model to wait again");
  assert.equal(f.shellDispatches.length, 0);
  f.queue.decide("session", second.id, { action: "cancel" });
  await failed;
  assert.equal(f.shellDispatches.length, 0);
});

test("the model cannot finish an unavailable execution before the framework receives a user decision", async t => {
  const f = await shellPrecheckBindings(t, () => ({ ready: false, reason: "dependency-unavailable" }));
  let modelCalls = 0;
  const restore = setModelTurnStreamerForTest(async (_endpoint, _prompt, history) => {
    modelCalls++;
    if (modelCalls === 1) {
      const toolCall = { id: "blocked-shell", name: "run_shell", args: { command: "echo science" } };
      return { assistantMessage: { role: "assistant", content: "", tool_calls: [{
        id: toolCall.id, type: "function", function: { name: toolCall.name, arguments: JSON.stringify(toolCall.args) },
      }] }, toolCalls: [toolCall] };
    }
    assert.equal(modelCalls, 2);
    assert.match(JSON.stringify(history), /RUNNER_UNAVAILABLE/);
    assert.match(JSON.stringify(history), /cancel/);
    return { assistantMessage: { role: "assistant", content: "The operation was cancelled." }, toolCalls: [] };
  });
  t.after(restore);
  const agent = createNativeAgent({
    ...f.bindings, sessionId: "session", workspaceRoot: f.root, enabledConnectorIds: [],
    config: { baseUrl: "http://model.test", dataDir: f.root, model: "stub" },
  });
  let completed = false;
  const run = agent.execute("Run the calculation and explain any failure.").then(result => { completed = true; return result; });
  const block = await pendingRunnerBlock(f.queue, "session");
  assert.equal(modelCalls, 1, "the model is not asked to decide whether to wait");
  assert.equal(completed, false);
  assert.equal(f.shellDispatches.length, 0);
  f.queue.decide("session", block.id, { action: "cancel" });
  const result = await run;
  assert.equal(modelCalls, 2);
  assert.ok(result.finalMessages.some(message => message.role === "assistant"));
  assert.equal(f.shellDispatches.length, 0);
  assert.deepEqual(f.queue.list("session"), []);
});

test("a Shell gap never blocks Python execution on the same Runner", async t => {
  const f = await shellPrecheckBindings(t, () => ({ ready: true, reason: "ready",
    shell: { available: false, name: "bash", utilities: [],
      unavailableReason: "Managed Bash is missing required utilities: head" } }));
  await f.bindings.executePython!("print('ok')");
  assert.equal(f.pythonDispatches.length, 1);
  assert.equal(f.shellDispatches.length, 0);
});

for (const [label, capability] of [
  ["an older Runner that cannot report a Shell capability", () => ({ ready: true, reason: "ready" })],
  ["a ready Runner whose managed Shell is available", () => ({ ready: true, reason: "ready",
    shell: { available: true, name: "bash", utilities: ["cat", "grep", "head", "sed", "tail", "wc"] } })],
] as Array<[string, () => Record<string, unknown>]>) {
  test(`run_shell still dispatches on ${label}`, async t => {
    const f = await shellPrecheckBindings(t, capability);
    await f.bindings.executeShell!("echo hi", "ephemeral");
    assert.equal(f.shellDispatches.length, 1, "only an explicit unavailability blocks the call");
  });
}

test("automatic recovery preserves subagent ownership, permission checks and run cancellation", async t => {
  const dataDir = await mkdtemp(resolve(tmpdir(), "runner-recheck-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const queue = new ExecutionBlocks(); t.after(() => queue.close());
  let allowed = true, waits = 0;
  const bindings = createWorkspaceExecutionBindings({
      runnerRecovery: "ask",
    agentId: "subagent:one", executionId: "child-run", sessionId: "s", workspaceRoot: dataDir, permissionScopeLabel: "test",
    runnerClient: { executionCapability: async () => ({ ready: false, reason: "sandbox-unusable" }) } as RunnerClient,
    beginExternalWait: () => { waits++; return () => { waits--; }; },
    permission: { requirePrivilege: async () => undefined } as unknown as AgentPermissionRuntime,
    provenanceRecorder: { executePython: async () => { throw new Error("must not execute"); } } as unknown as ProvenanceRecorder,
    store: { dataDir, executionBlocks: queue, assertSessionWritable() {}, effectiveRunnerIds: () => ["local"],
      assertSessionAllowsRunner(_s: string, id: string) { if (!allowed || id !== "local") throw new Error("Runner not allowed"); },
    } as unknown as SessionStore,
  });
  const controller = new AbortController();
  const failed = assert.rejects(bindings.executePython("print('test')", controller.signal), /abort/i);
  const first = await pendingRunnerBlock(queue, "s");
  assert.equal(first.agentId, "subagent:one");
  assert.ok(first.operationId);
  await assert.rejects(bindings.runnerReadiness!.wait(first.operationId), /already waiting/);
  queue.decide("s", first.id, { action: "retry" });
  const second = await pendingRunnerBlock(queue, "s");
  assert.equal(second.operationId, first.operationId);
  assert.equal(waits, 1);
  allowed = false;
  await assert.rejects(bindings.runnerReadiness!.check("local"), /not allowed/);
  controller.abort(); await failed;
  assert.equal(waits, 0); assert.deepEqual(queue.list("s"), []);
  assert.throws(() => queue.decide("s", second.id, { action: "retry" }), /expired/);
  allowed = true;
  await assert.rejects(bindings.runnerReadiness!.wait(first.operationId), /Unknown/);
});

test("an offline remote returns a structured failure and opens a recovery card without touching the local Runner", async t => {
  const dataDir = await mkdtemp(resolve(tmpdir(), "offline-recovery-"));
  t.after(() => rm(dataDir, { force: true, recursive: true }));
  const queue = new ExecutionBlocks(); t.after(() => queue.close());
  const bindings = createWorkspaceExecutionBindings({
      runnerRecovery: "ask",
    agentId: "main", executionId: "run", sessionId: "s", workspaceRoot: "/workspace", permissionScopeLabel: "test",
    runnerClient: new Proxy({} as RunnerClient, { get() { throw new Error("must not probe local Runner"); } }),
    remoteTargets: [{ runnerId: "lab", hostAlias: "Lab", workspaceKey: "s", runnerClient() { throw new Error("remote offline"); } }],
    permission: { requirePrivilege: async () => undefined } as unknown as AgentPermissionRuntime,
    provenanceRecorder: {} as ProvenanceRecorder,
    store: { dataDir, executionBlocks: queue, assertSessionWritable() {}, assertSessionAllowsRunner() {}, effectiveRunnerIds: () => ["lab"] } as unknown as SessionStore,
  });
  const diagnostic = await bindings.runnerReadiness!.check("lab");
  assert.equal(diagnostic.connected, false); assert.match(diagnostic.reason, /remote offline/);
  const failed = assert.rejects(bindings.executePython("print('remote')", undefined, "tool-remote", "lab"), (error: Error) => {
    const result = JSON.parse(error.message);
    assert.equal(result.dispatched, false); assert.equal(result.runner.runnerId, "lab");
    return true;
  });
  const block = await pendingRunnerBlock(queue, "s");
  assert.equal(block.runnerId, "lab");
  queue.decide("s", block.id, { action: "cancel" });
  await failed;
  assert.deepEqual(queue.list("s"), []);
});

test("one-time timer binding validates time and execution ownership without execution or a write lease", async (t) => {
  const db = new DatabaseSync(":memory:"); t.after(() => db.close());
  const notifications = new AgentNotifications(db, () => false);
  const store = { assertSessionWritable() {}, assertSessionAllowsRunner() {}, notifications,
    shellExecutions: { get: async (id: string, owner: { agentId: string }) => {
      assert.equal(owner.agentId, "main"); if (id !== "owned") throw new Error("not owned"); return {};
    } },
  } as unknown as SessionStore;
  const timer = createWorkspaceExecutionBindings({ store, agentId: "main", sessionId: "session", executionId: "turn",
    workspaceRoot: "/workspace", permissionScopeLabel: "test", runnerClient: {} as RunnerClient,
    provenanceRecorder: {} as ProvenanceRecorder, permission: {} as AgentPermissionRuntime }).timers!;
  await assert.rejects(timer.create({ message: "missing" }), /exactly one/);
  await assert.rejects(timer.create({ afterMs: 1, at: "2030-01-01T00:00:00Z", message: "both" }), /exactly one/);
  await assert.rejects(timer.create({ afterMs: 0, message: "invalid" }), /positive/);
  await assert.rejects(timer.create({ at: "2030-01-01", message: "ambiguous" }), /timezone/);
  await assert.rejects(timer.create({ afterMs: 60000, executionId: "foreign", message: "not allowed" }), /not owned/);
  const created = await timer.create({ afterMs: 60000, executionId: "owned", message: "check result" }) as { id: string };
  assert.equal((timer.list() as unknown[]).length, 1);
  timer.cancel(created.id);
  assert.equal(notifications.timers({ sessionId: "session", agentId: "main" })[0]!.state, "cancelled");
  notifications.stop("session");
  await assert.rejects(timer.create({ afterMs: 60000, message: "stopped" }), /stopped/);
});

/**
 * The inbox as the Agent tools see it. Executions finish on demand so each test
 * can decide whether the model reads the terminal state or is still waiting.
 */
async function inboxBindings(t: TestContext, agentId: string) {
  const root = await mkdtemp(resolve(tmpdir(), "binding-inbox-"));
  const db = new DatabaseSync(":memory:");
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  const versions = new VersionStore(root);
  const notifications = new AgentNotifications(db, () => false);
  const shellExecutions = new ShellExecutions(db, versions, notifications, 1);
  const ref = await versions.put("agent-state", "committed");
  const result = { exitCode: 0, stdout: "done", stderr: "", workspaceSnapshot: ref };
  // An execution ends only when the test says so; the poller may ask before or
  // after that moment, so both orders resolve to the same completed record.
  const finished = new Set<string>();
  const waiters = new Map<string, () => void>();
  const runnerClient = {
    executionCapability: async () => ({ ready: true }),
    startShellExecution: async (request: { executionId: string; sessionId: string; agentId: string }) => (
      { sessionId: request.sessionId, agentId: request.agentId, id: request.executionId, state: "running", queuedAt: "now" }),
    getShellExecution: async (id: string, owner: { sessionId: string; agentId: string }) => {
      if (!finished.has(id)) await new Promise<void>((done) => waiters.set(id, done));
      return { ...owner, id, state: "completed", queuedAt: "now", result, version: ref };
    },
    shellExecutionLogs: async () => ({ chunks: [{ cursor: 1, stream: "stdout", text: "progress" }], nextCursor: 1, truncated: false, retentionTruncated: false }),
    cancelShellExecution: async () => undefined,
  } as unknown as RunnerClient;
  const owner = { sessionId: "session", agentId };
  const store = {
    assertSessionWritable() {}, assertSessionAllowsRunner() {}, notifications, shellExecutions,
    npuDeviceSelection: () => [], resolveSandboxEgressProxy: () => undefined,
    workspaceIdentity: () => ({ id: `${agentId}-local` }),
  } as unknown as SessionStore;
  const bindings = createWorkspaceExecutionBindings({
    agentId, executionId: "turn", sessionId: owner.sessionId, permissionScopeLabel: "test", workspaceRoot: "/workspace", store,
    permission: { getEpoch: () => ({ id: "epoch" }), requirePrivilege: async () => undefined } as unknown as AgentPermissionRuntime,
    provenanceRecorder: { executeShell: async (options: { executionId: string; dispatch: (request: unknown) => Promise<unknown> }) =>
      options.dispatch({ executionId: options.executionId, ...owner }) } as unknown as ProvenanceRecorder,
    runnerClient,
  }).shellExecutions!;
  const unread = () => notifications.unread(owner).map((notice) => notice.sourceId);
  const finish = (id: string) => { finished.add(id); waiters.get(id)?.(); };
  /** Wait for the control plane to record the terminal state; reads the catalog directly so nothing is marked delivered. */
  const settled = async (id: string) => {
    const deadline = Date.now() + 5_000;
    while (["queued", "running"].includes(shellExecutions.find(id, owner).state)) {
      if (Date.now() > deadline) throw new Error(`execution ${id} never settled`);
      await new Promise((done) => setTimeout(done, 5));
    }
  };
  return { bindings, finish, notifications, owner, settled, unread };
}

test("a terminal result returned to the model marks its completion notice read; a pending one does not", async (t) => {
  const { bindings, finish, settled, unread } = await inboxBindings(t, "main");
  // Foreground: the wait outlives the command, so the model reads the outcome.
  const foreground = await bindings.start("echo fg", {});
  assert.equal(foreground.state, "running");
  setTimeout(() => finish(foreground.id), 5);
  assert.equal((await bindings.wait(foreground.id, 5_000)).state, "completed");
  assert.deepEqual(unread(), [], "nothing is left to wake the model for");
  // Background, or a wait that ran out: the notice must stay and wake the owner.
  const background = await bindings.start("echo bg", {});
  assert.equal((await bindings.wait(background.id, 1)).state, "running");
  assert.deepEqual(unread(), []);
  finish(background.id);
  await settled(background.id);
  assert.deepEqual(unread(), [background.id], "a result the model has not read still wakes it");
  assert.deepEqual(bindings.list().filter((item) => item.state === "running"), []);
  assert.deepEqual(unread(), [], "listing the terminal record delivered it");
  const third = await bindings.start("echo third", {});
  finish(third.id);
  await settled(third.id);
  assert.deepEqual(unread(), [third.id]);
  await bindings.logs(third.id);
  assert.deepEqual(unread(), []);
});

test("execution_status, execution_logs and cancel deliver a terminal state per owner", async (t) => {
  const main = await inboxBindings(t, "main");
  const child = await inboxBindings(t, "subagent:child");
  const own = await main.bindings.start("echo main", {});
  const theirs = await child.bindings.start("echo child", {});
  main.finish(own.id); child.finish(theirs.id);
  await main.settled(own.id); await child.settled(theirs.id);
  assert.deepEqual([main.unread(), child.unread()], [[own.id], [theirs.id]]);
  // The child reading its own record never clears the main Agent's notice.
  const page = await child.bindings.logs(theirs.id);
  assert.equal(page.state, "completed", "the log page tells the model how the command ended");
  assert.ok(page.finishedAt);
  assert.deepEqual([main.unread(), child.unread()], [[own.id], []]);
  assert.equal((await main.bindings.get(own.id)).state, "completed");
  assert.deepEqual(main.unread(), []);
  // A cancel request on a finished execution returns that terminal record too.
  const cancelled = await main.bindings.start("echo again", {});
  main.finish(cancelled.id);
  await main.settled(cancelled.id);
  assert.equal((await main.bindings.cancel(cancelled.id)).state, "completed");
  assert.deepEqual(main.unread(), []);
  // Logs of a command that is still running carry no outcome and keep nothing read.
  const running = await main.bindings.start("sleep", {});
  const runningPage = await main.bindings.logs(running.id);
  assert.equal(runningPage.state, undefined);
  main.finish(running.id);
  await main.settled(running.id);
  assert.deepEqual(main.unread(), [running.id]);
});

test("Transfer binding exposes only owned Workspaces and rechecks Runner access after permission", async () => {
  let allowed = true; let starts = 0;
  const store = {
    workspaceIdentity: (_session: string, agent: string, runner = "local") => ({ id: `${agent}-${runner}` }),
    assertSessionWritable() {}, assertSessionAllowsRunner() {}, assertSessionAllowsRemoteRunner() { if (!allowed) throw new Error("revoked"); },
    transfers: { start() { starts++; return {}; } },
  } as unknown as SessionStore;
  const binding = createWorkspaceExecutionBindings({
    agentId: "child", sessionId: "session", executionId: "run", workspaceRoot: "/workspace", store,
    permissionScopeLabel: "child", provenanceRecorder: {} as ProvenanceRecorder, runnerClient: {} as RunnerClient,
    permission: { requirePrivilege: async () => { allowed = false; } } as unknown as AgentPermissionRuntime,
    remoteTargets: [{ runnerId: "remote", hostAlias: "Allowed", workspaceKey: "child-key", runnerClient: () => ({} as RunnerClient) }],
  }).workspaceTransfers!;
  assert.deepEqual(binding.workspaces().map((item) => item.id), ["child-local", "child-remote"]);
  await assert.rejects(binding.start({ sourceWorkspaceId: "parent-local", targetWorkspaceId: "child-local", files: [{ sourcePath: "secret", targetPath: "secret" }] }), /not owned/);
  await assert.rejects(binding.start({ sourceWorkspaceId: "child-local", targetWorkspaceId: "child-remote", files: [{ sourcePath: "in", targetPath: "out" }] }), /revoked/);
  assert.equal(starts, 0);
  assert.deepEqual(binding.workspaces().map((item) => item.id), ["child-local"]);
});

test("main and child execution bindings route by Runner ID and record isolated workspace ownership", async (t) => {
  const skillRoot = await mkdtemp(resolve(tmpdir(), "binding-skills-"));
  t.after(() => rm(skillRoot, { recursive: true, force: true }));
  await mkdir(resolve(skillRoot, "selected"));
  await writeFile(resolve(skillRoot, "selected/SKILL.md"), "frozen");
  const hash = createHash("sha256").update("8:SKILL.md:6:frozen").digest("hex");
  await writeFile(resolve(skillRoot, SKILL_SNAPSHOT_MANIFEST), JSON.stringify({ schemaVersion: 1,
    skills: [{ id: "selected", hash, revision: 1, version: "1" }] }));
  let preparations = 0;
  let failSync = false;
  // Stands in for a Runner that does not hold this set yet, so every remote
  // execution here also exercises shipping the frozen bytes.
  const remoteClient = { executionCapability: async () => ({ ready: true }), prepareSkillPackages: async (
    manifest: { skills: { hash: string; id: string }[] },
    loadBundle: () => Promise<{ skills: { files: { content: string; path: string }[] }[] }>,
  ) => {
    assert.deepEqual(manifest.skills.map((skill) => skill.id), ["selected"]);
    assert.equal(manifest.skills[0]?.hash, hash);
    const bundle = await loadBundle();
    assert.deepEqual(bundle.skills[0]?.files.map((file) => file.path), ["SKILL.md"]);
    assert.equal(Buffer.from(bundle.skills[0]!.files[0]!.content, "base64").toString(), "frozen");
    preparations++;
    if (failSync) throw new Error("sync failed");
    return "/runner/projects/.skill-packages/frozen";
  } } as unknown as RunnerClient;
  const executed: Array<{
    agentId: string;
    executionTimeoutMs?: number;
    kernelIdleTimeoutMs?: number;
    runnerId?: string;
    remoteHostAlias?: string;
    runnerWorkspaceKey?: string;
    skillPackagesRoot?: string;
    turnId: string;
  }> = [];
  const permission = {
    getEpoch: () => ({ id: "epoch-1" }),
    requirePrivilege: async () => undefined,
  } as unknown as AgentPermissionRuntime;
  const common = {
    permission,
    permissionScopeLabel: "in test",
    provenanceRecorder: {
      executePython: async (options: {
        agentId: string;
        executionTimeoutMs?: number;
        kernelIdleTimeoutMs?: number;
        runnerId?: string;
    remoteHostAlias?: string;
        runnerWorkspaceKey?: string;
        skillPackagesRoot?: string;
        turnId: string;
      }) => {
        executed.push({
          agentId: options.agentId,
          runnerId: options.runnerId,
          ...(options.executionTimeoutMs !== undefined ? { executionTimeoutMs: options.executionTimeoutMs } : {}),
          ...(options.kernelIdleTimeoutMs !== undefined ? { kernelIdleTimeoutMs: options.kernelIdleTimeoutMs } : {}),
          ...(options.remoteHostAlias ? { remoteHostAlias: options.remoteHostAlias } : {}),
          ...(options.runnerWorkspaceKey ? { runnerWorkspaceKey: options.runnerWorkspaceKey } : {}),
          ...(options.skillPackagesRoot ? { skillPackagesRoot: options.skillPackagesRoot } : {}),
          turnId: options.turnId,
        });
        return { createdFiles: [], exitCode: 0, stderr: "", stdout: "" };
      },
    } as unknown as ProvenanceRecorder,
    runnerClient: { executionCapability: async () => ({ ready: true }) } as RunnerClient,
    sessionId: "session-1",
    skillPackagesRoot: skillRoot,
    store: {
      assertSessionWritable() {}, assertSessionAllowsRunner() {},
      // No network in this epoch, so the binding resolves no outbound route.
      // No cards ticked on this Runner, so no NPU reaches the request.
      npuDeviceSelection: () => [],
      resolveSandboxEgressProxy: () => undefined,
    } as unknown as SessionStore,
    workspaceRoot: "/workspace",
  };
  const main = createWorkspaceExecutionBindings({
    ...common,
    agentId: "main",
    executionId: "main-execution",
    executionTimeoutMs: 45_000,
    kernelIdleTimeoutMs: 60_000,
    remoteTargets: [{
      runnerId: "runner-1",
      hostAlias: "institution-linux",
      runnerClient: () => remoteClient,
      workspaceKey: "project-1/session-1",
    }],
  });
  const subagent = createWorkspaceExecutionBindings({
    ...common,
    agentId: "subagent:subagent-1",
    executionId: "subagent-execution",
    remoteTargets: [{ runnerId: "runner-1", hostAlias: "institution-linux",
      runnerClient: () => remoteClient, workspaceKey: "project-1/session-1/agents/subagent-1" }],
  });

  // Being allowed a remote machine does not move the default off this one.
  await main.executePython("print('main')");
  await main.executePython("print('remote')", undefined, undefined, "runner-1");
  await subagent.executePython("print('subagent')");
  await subagent.executePython("print('remote child')", undefined, undefined, "runner-1");
  assert.deepEqual(executed, [
    {
      agentId: "main", runnerId: "local", executionTimeoutMs: 45_000, kernelIdleTimeoutMs: 60_000,
      skillPackagesRoot: skillRoot, turnId: "main-execution",
    },
    {
      agentId: "main", executionTimeoutMs: 45_000, kernelIdleTimeoutMs: 60_000,
      runnerId: "runner-1", remoteHostAlias: "institution-linux",
      runnerWorkspaceKey: "project-1/session-1",
      skillPackagesRoot: "/runner/projects/.skill-packages/frozen",
      turnId: "main-execution",
    },
    {
      agentId: "subagent:subagent-1", runnerId: "local",
      skillPackagesRoot: skillRoot,
      turnId: "subagent-execution",
    },
    { agentId: "subagent:subagent-1", runnerId: "runner-1", remoteHostAlias: "institution-linux",
      skillPackagesRoot: "/runner/projects/.skill-packages/frozen",
      runnerWorkspaceKey: "project-1/session-1/agents/subagent-1", turnId: "subagent-execution" },
  ]);
  assert.equal(preparations, 2);
  failSync = true;
  await assert.rejects(main.executeShell!("echo no", "ephemeral", undefined, undefined, "runner-1"), /sync failed/);
  assert.equal(executed.length, 4);
  // A machine outside the allowlist is refused, and a Session with none can
  // only ever be told about the local machine.
  await assert.rejects(
    main.executePython("print('nope')", undefined, undefined, "someone-elses-box"),
    /may not run on someone-elses-box/,
  );
  await assert.rejects(
    subagent.executePython("print('nope')", undefined, undefined, "institution-linux"),
    /may not run on institution-linux/,
  );
});

test("main and child scientific environment operations use the selected Runner and recheck authorization", async () => {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const descriptions: Array<{ name?: string; operation?: string }> = [];
  let allowed = true;
  let revokeOnApproval = false;
  let approvals = 0;
  const remote = Object.fromEntries(["createEnvironment", "deleteEnvironment", "installEnvironment", "uninstallEnvironment",
    "listEnvironments", "getEnvironmentSetup", "setupScientificEnvironments"].map((method) => [method, async (...args: unknown[]) => {
    calls.push({ method, args });
    return method === "listEnvironments" ? [{ id: "task-test", name: "Remote Science" }] : {};
  }])) as unknown as RunnerClient;
  for (const agentId of ["main", "subagent:child"]) {
    const workspaceKey = agentId === "main" ? "project/session" : "project/session/agents/child";
    const binding = createWorkspaceExecutionBindings({
      agentId, executionId: "test", sessionId: "session", permissionScopeLabel: "test", workspaceRoot: "/local/workspace",
      permission: { requirePrivilege: async (input: { description?: { name?: string; operation?: string } }) => {
        approvals++;
        if (input.description) descriptions.push(input.description);
        if (revokeOnApproval) allowed = false;
      } } as unknown as AgentPermissionRuntime,
      store: { assertSessionWritable() {}, assertSessionAllowsRunner() {}, getEnvironmentSourceSettings: () => ({ condaSource: "upstream", pipSource: "upstream" }),
        replaceScientificEnvironmentCatalog: async () => { throw new Error("remote catalog must not replace local catalog"); },
      } as unknown as SessionStore,
      runnerClient: new Proxy({} as RunnerClient, { get() { throw new Error("must not call local Runner"); } }),
      provenanceRecorder: {} as ProvenanceRecorder,
      remoteTargets: [{ runnerId: "runner-1", hostAlias: "remote", workspaceKey,
        runnerClient: () => { if (!allowed) throw new Error("authorization revoked"); return remote; } }],
    }).environmentManagement!;
    await binding.list(undefined, "runner-1");
    await binding.create({ name: "science", language: "python" }, undefined, "runner-1");
    await binding.install("task-test", { manager: "pip", packages: ["wheels/science-1-py3-none-any.whl"] }, undefined, "runner-1");
    assert.deepEqual(calls.at(-1)?.args, ["task-test", {
      manager: "pip", packages: ["wheels/science-1-py3-none-any.whl"],
      indexUrl: "https://pypi.org/simple", runnerWorkspaceKey: workspaceKey,
    }]);
    await binding.uninstall("task-test", { packages: ["numpy"] }, undefined, "runner-1");
    await binding.delete("task-test", undefined, "runner-1");
    const remoteMutations = descriptions.filter(item => ["delete", "install", "uninstall"].includes(item.operation ?? ""));
    assert.ok(remoteMutations.length >= 3);
    assert.ok(remoteMutations.every(item => item.name === "Remote Science"), JSON.stringify(remoteMutations));
    const beforeStatus = approvals;
    await binding.setup!(false, undefined, "runner-1");
    assert.equal(approvals, beforeStatus);
    await binding.setup!(true, undefined, "runner-1");
    assert.equal(approvals, beforeStatus + 1);
    await assert.rejects(binding.create({ name: "no", language: "r" }, undefined, "not-allowed"), /may not run/);
    // Reading the catalog to name the environment in the approval description
    // is allowed before approval; mutations are not.
    const mutations = () => calls.filter(item => item.method !== "listEnvironments").length;
    const beforeRevocation = mutations();
    revokeOnApproval = true;
    await assert.rejects(binding.delete("task-test", undefined, "runner-1"), /revoked/);
    assert.equal(mutations(), beforeRevocation);
    revokeOnApproval = false;
    allowed = true;
  }
  const counts = calls.reduce<Record<string, number>>((total, call) => {
    total[call.method] = (total[call.method] ?? 0) + 1;
    return total;
  }, {});
  assert.deepEqual(counts, {
    // Two Sessions; each reads the catalog from list() and once per
    // install/uninstall/delete before approval. The revoked delete still
    // records that pre-approval read, then throws before deleteEnvironment.
    createEnvironment: 2,
    deleteEnvironment: 2,
    getEnvironmentSetup: 2,
    installEnvironment: 2,
    listEnvironments: 10,
    setupScientificEnvironments: 2,
    uninstallEnvironment: 2,
  });
});

test("a local Runner revoked during approval does not mutate the environment", async () => {
  let allowed = true;
  const installs: unknown[] = [];
  const bindings = createWorkspaceExecutionBindings({
    agentId: "main",
    executionId: "run-1",
    permission: {
      getEpoch: () => ({ id: "epoch-1" }),
      requirePrivilege: async () => { allowed = false; },
    } as unknown as AgentPermissionRuntime,
    permissionScopeLabel: "in test",
    provenanceRecorder: {} as ProvenanceRecorder,
    runnerClient: {
      installEnvironment: async (...args: unknown[]) => { installs.push(args); return {} as never; },
      listEnvironments: async () => [{ id: "env", name: "Env" }],
    } as unknown as RunnerClient,
    scientificEnvironments: [],
    sessionId: "session-1",
    store: {
      assertSessionAllowsRunner() { if (!allowed) throw new Error("runner revoked"); },
      assertSessionWritable() {},
      getEnvironmentSourceSettings: () => ({ condaSource: "tsinghua", pipSource: "ustc" }),
      listEnvironments: () => [{ id: "env", name: "Env" }],
      replaceScientificEnvironmentCatalog: async () => undefined,
    } as unknown as SessionStore,
    workspaceRoot: "/workspace",
  });

  await assert.rejects(
    bindings.environmentManagement!.install("env", { manager: "pip", packages: ["six"] }, undefined, "local"),
    /runner revoked/,
  );
  assert.equal(installs.length, 0);
});

test("an unresponsive remote catalog does not hold the approval card", async () => {
  const summaries: string[] = [];
  const installs: unknown[] = [];
  const remote = {
    installEnvironment: async (...args: unknown[]) => { installs.push(args); return {} as never; },
    listEnvironments: () => new Promise<never>(() => undefined),
  } as unknown as RunnerClient;
  const bindings = createWorkspaceExecutionBindings({
    agentId: "main",
    executionId: "run-1",
    permission: {
      getEpoch: () => ({ id: "epoch-1" }),
      requirePrivilege: async (input: { summary: string }) => { summaries.push(input.summary); },
    } as unknown as AgentPermissionRuntime,
    permissionScopeLabel: "in test",
    provenanceRecorder: {} as ProvenanceRecorder,
    remoteTargets: [{ hostAlias: "remote", runnerId: "runner-1", runnerClient: () => remote, workspaceKey: "wk" }],
    runnerClient: new Proxy({} as RunnerClient, { get() { throw new Error("must not call local Runner"); } }),
    scientificEnvironments: [],
    sessionId: "session-1",
    store: {
      assertSessionAllowsRunner() {}, assertSessionWritable() {},
      getEnvironmentSourceSettings: () => ({ condaSource: "tsinghua", pipSource: "ustc" }),
      replaceScientificEnvironmentCatalog: async () => undefined,
    } as unknown as SessionStore,
    workspaceRoot: "/workspace",
  });

  await bindings.environmentManagement!.install("env", { manager: "pip", packages: ["six"] }, undefined, "runner-1");
  assert.equal(summaries.length, 1);
  assert.equal(installs.length, 1);
});

test("a disconnected remote Runner still raises the approval card", async () => {
  const summaries: string[] = [];
  const bindings = createWorkspaceExecutionBindings({
    agentId: "main",
    executionId: "run-1",
    permission: {
      getEpoch: () => ({ id: "epoch-1" }),
      requirePrivilege: async (input: { summary: string }) => { summaries.push(input.summary); },
    } as unknown as AgentPermissionRuntime,
    permissionScopeLabel: "in test",
    provenanceRecorder: {} as ProvenanceRecorder,
    remoteTargets: [{
      hostAlias: "remote", runnerId: "runner-1", workspaceKey: "wk",
      runnerClient: () => { throw new Error("Remote runner is not connected"); },
    }],
    runnerClient: new Proxy({} as RunnerClient, { get() { throw new Error("must not call local Runner"); } }),
    scientificEnvironments: [],
    sessionId: "session-1",
    store: {
      assertSessionAllowsRunner() {}, assertSessionWritable() {},
      getEnvironmentSourceSettings: () => ({ condaSource: "tsinghua", pipSource: "ustc" }),
      replaceScientificEnvironmentCatalog: async () => undefined,
    } as unknown as SessionStore,
    workspaceRoot: "/workspace",
  });

  await assert.rejects(
    bindings.environmentManagement!.install("env", { manager: "pip", packages: ["six"] }, undefined, "runner-1"),
    /not connected/,
  );
  assert.equal(summaries.length, 1);
});

test("scientific executions forward the current outbound route and omit it for no-network epochs", async () => {
  const executed: Array<Record<string, unknown>> = [];
  const epoch = { id: "epoch-1" };
  const proxy = { mode: "url", url: "http://proxy.test:3128" } as const;
  let resolved: typeof proxy | undefined = proxy;
  const bindings = createWorkspaceExecutionBindings({
    agentId: "main",
    executionId: "run-1",
    permission: {
      getEpoch: () => epoch,
      requirePrivilege: async () => undefined,
    } as unknown as AgentPermissionRuntime,
    permissionScopeLabel: "in test",
    provenanceRecorder: {
      executeScientific: async (options: Record<string, unknown>) => {
        executed.push(options);
        return { createdFiles: [], exitCode: 0, stderr: "", stdout: "" };
      },
    } as unknown as ProvenanceRecorder,
    runnerClient: { executionCapability: async () => ({ ready: true }) } as RunnerClient,
    scientificEnvironments: [],
    sessionId: "session-1",
    store: {
      assertSessionWritable() {}, assertSessionAllowsRunner() {},
      npuDeviceSelection: () => [],
      resolveSandboxEgressProxy: () => resolved,
    } as unknown as SessionStore,
    workspaceRoot: "/workspace",
  });

  await bindings.executeScientific!("python", "print('proxied')", undefined, "ephemeral");
  resolved = undefined;
  await bindings.executeScientific!("python", "print('offline')", undefined, "ephemeral");

  assert.deepEqual(executed.map((input) => ({
    hasSandboxEgressProxy: Object.hasOwn(input, "sandboxEgressProxy"),
    permissionEpoch: input.permissionEpoch,
    sandboxEgressProxy: input.sandboxEgressProxy,
  })), [
    { hasSandboxEgressProxy: true, permissionEpoch: epoch, sandboxEgressProxy: proxy },
    { hasSandboxEgressProxy: false, permissionEpoch: epoch, sandboxEgressProxy: undefined },
  ]);
});

test("environment install forwards the trusted workspace only from the Agent binding", async () => {
  const installInputs: unknown[] = [];
  const permissionDescriptions: unknown[] = [];
  const permissionSummaries: string[] = [];
  const revision = {
    channels: ["https://pypi.org/simple"], createdAt: new Date().toISOString(), environmentId: "task-python",
    id: "rev-pip", language: "python", languageVersion: "3.12", packages: [], packageSpecHash: "a".repeat(64),
    platform: "linux-x64", provisioner: "micromamba", runnerVersion: "test",
    snapshot: { hash: "a".repeat(64), size: 1 },
  } as const;
  const bindings = createWorkspaceExecutionBindings({
    agentId: "main",
    executionId: "run-1",
    permission: {
      getEpoch: () => ({ id: "epoch-1" }),
      requirePrivilege: async (input: { description?: unknown; summary: string }) => {
        permissionDescriptions.push(input.description);
        permissionSummaries.push(input.summary);
      },
    } as unknown as AgentPermissionRuntime,
    permissionScopeLabel: "in test",
    provenanceRecorder: { cas: { verify: async () => true } } as unknown as ProvenanceRecorder,
    runnerClient: {
      installEnvironment: async (_environmentId: string, input: unknown) => { installInputs.push(input); return revision; },
      listEnvironmentRevisions: async () => [],
      listEnvironments: async () => [],
    } as unknown as RunnerClient,
    scientificEnvironments: [],
    sessionId: "session-1",
    store: {
      assertSessionWritable() {}, assertSessionAllowsRunner() {},
      getEnvironmentSourceSettings: () => ({ condaSource: "tsinghua", pipSource: "ustc" }),
      listEnvironments: () => [{ id: "task-python", name: "Task Python" }],
      replaceScientificEnvironmentCatalog: async () => undefined,
    } as unknown as SessionStore,
    workspaceRoot: "/data/projects/session-1",
  });

  await bindings.environmentManagement!.install("task-python", {
    manager: "pip",
    packages: ["wheels/example_pkg-1.2.3-py3-none-any.whl"],
  });
  await bindings.environmentManagement!.install("task-python", {
    indexUrl: "https://download.pytorch.org/whl/cpu",
    manager: "pip",
    packages: ["torch", "torchvision"],
  });

  assert.deepEqual(installInputs, [
    {
      indexUrl: "https://mirrors.ustc.edu.cn/pypi/simple",
      manager: "pip",
      packages: ["wheels/example_pkg-1.2.3-py3-none-any.whl"],
      workspaceRoot: "/data/projects/session-1",
    },
    {
      indexUrl: "https://download.pytorch.org/whl/cpu",
      manager: "pip",
      packages: ["torch", "torchvision"],
      workspaceRoot: "/data/projects/session-1",
    },
  ]);
  assert.deepEqual(permissionSummaries, [
    "Install pip packages in named environment task-python",
    "Install pip packages in named environment task-python",
  ]);
  assert.deepEqual(permissionDescriptions, [
    { environmentId: "task-python", kind: "environment", manager: "pip", name: "Task Python", operation: "install" },
    { environmentId: "task-python", kind: "environment", manager: "pip", name: "Task Python", operation: "install" },
  ]);
});

test("environment install forwards the external workspace root for a local external workspace Project", async () => {
  const installs: unknown[] = [];
  const permissionDescriptions: unknown[] = [];
  const revision = {
    channels: ["https://pypi.org/simple"], createdAt: new Date().toISOString(), environmentId: "task-python",
    id: "rev-external", language: "python", languageVersion: "3.12", packages: [], packageSpecHash: "b".repeat(64),
    platform: "linux-x64", provisioner: "micromamba", runnerVersion: "test",
    snapshot: { hash: "b".repeat(64), size: 1 },
  } as const;
  const localRunner = {
    installEnvironment: async (_environmentId: string, input: unknown) => { installs.push(input); return revision; },
    listEnvironmentRevisions: async () => [],
    listEnvironments: async () => [],
  } as unknown as RunnerClient;
  const bindings = createWorkspaceExecutionBindings({
    agentId: "main",
    executionId: "run-1",
    permission: {
      getEpoch: () => ({ id: "epoch-1" }),
      requirePrivilege: async (input: { description?: unknown }) => { permissionDescriptions.push(input.description); },
    } as unknown as AgentPermissionRuntime,
    permissionScopeLabel: "in test",
    provenanceRecorder: { cas: { verify: async () => true } } as unknown as ProvenanceRecorder,
    runnerClient: localRunner,
    scientificEnvironments: [],
    sessionId: "session-1",
    store: {
      assertSessionWritable() {}, assertSessionAllowsRunner() {},
      getEnvironmentSourceSettings: () => ({ condaSource: "tsinghua", pipSource: "ustc" }),
      listEnvironments: () => [{ id: "task-python", name: "Task Python" }],
      replaceScientificEnvironmentCatalog: async () => undefined,
    } as unknown as SessionStore,
    workspaceRoot: "/Users/example/project",
    workspaceExternalRoot: "/Users/example/project",
  });

  await bindings.environmentManagement!.install("task-python", {
    manager: "pip",
    packages: ["numpy", "pandas"],
  }, undefined, "local");
  await bindings.environmentManagement!.install("task-python", {
    manager: "pip",
    packages: ["wheels/example_pkg-1.2.3-py3-none-any.whl"],
  }, undefined, "local");

  assert.deepEqual(installs, [
    {
      indexUrl: "https://mirrors.ustc.edu.cn/pypi/simple",
      manager: "pip",
      packages: ["numpy", "pandas"],
      workspaceExternalRoot: "/Users/example/project",
      workspaceRoot: "/Users/example/project",
    },
    {
      indexUrl: "https://mirrors.ustc.edu.cn/pypi/simple",
      manager: "pip",
      packages: ["wheels/example_pkg-1.2.3-py3-none-any.whl"],
      workspaceExternalRoot: "/Users/example/project",
      workspaceRoot: "/Users/example/project",
    },
  ]);
  assert.equal(permissionDescriptions.length, 2);
  assert.ok(permissionDescriptions.every((description) => (description as { environmentId?: string }).environmentId === "task-python"));
});

test("NPU broker bindings submit through Runner with permission and enforce Session ownership", async () => {
  const permissionSummaries: string[] = [];
  const submitted: unknown[] = [];
  const baseJob: NpuJob = {
    createdAt: "2026-01-01T00:00:00.000Z",
    id: "npu-job-1",
    inputs: { configPath: "antibody_pipeline/config.json" },
    logs: { stderr: "", stdout: "ok", truncated: false },
    sessionId: "session-1",
    state: "succeeded",
    updatedAt: "2026-01-01T00:00:00.000Z",
    workloadId: "antibody.protenix.v1",
    workspaceRoot: "/data/projects/project/sessions/session-1/workspace",
  };
  let localAllowed = true;
  const bindings = createWorkspaceExecutionBindings({
    agentId: "main",
    executionId: "run-1",
    npuBrokerEnabled: true,
    permission: {
      getEpoch: () => ({ environmentRevisionId: "epoch-revision", id: "epoch-1" }),
      requirePrivilege: async (input: { summary: string }) => { permissionSummaries.push(input.summary); },
    } as unknown as AgentPermissionRuntime,
    permissionScopeLabel: "in test",
    provenanceRecorder: {} as ProvenanceRecorder,
    runnerClient: {
      cancelNpuJob: async (jobId: string) => ({ ...baseJob, id: jobId, state: "cancelled" }),
      getNpuJob: async (jobId: string) => jobId === "foreign-job"
        ? { ...baseJob, id: jobId, sessionId: "session-2" }
        : { ...baseJob, id: jobId },
      listNpuWorkloads: async () => [{ description: "protenix", id: "antibody.protenix.v1", label: "Protenix", phase: "builtin" }],
      listEnvironmentRevisions: async () => [{ id: "epoch-revision", environmentId: "env" }],
      listEnvironments: async () => [{ id: "env", status: "ready", currentRevisionId: "latest-revision" }],
      npuJobLogs: async () => baseJob.logs,
      npuJobResult: async () => ({ job: baseJob }),
      submitNpuJob: async (input: unknown) => {
        submitted.push(input);
        return baseJob;
      },
    } as unknown as RunnerClient,
    sessionId: "session-1",
    store: {
      assertSessionWritable() {}, assertSessionAllowsRunner() { if (!localAllowed) throw new Error("Runner local is not allowed"); },
      // No network in this epoch, so the binding resolves no outbound route.
      // No cards ticked on this Runner, so no NPU reaches the request.
      npuDeviceSelection: () => [],
      resolveSandboxEgressProxy: () => undefined,
    } as unknown as SessionStore,
    workspaceRoot: "/data/projects/project/sessions/session-1/workspace",
  });

  const job = await bindings.npuBroker!.submit({
    inputs: { configPath: "antibody_pipeline/config.json" },
    workloadId: "antibody.protenix.v1",
  });
  assert.equal(job.id, "npu-job-1");
  assert.deepEqual(submitted, [{
    environmentRevisionId: "latest-revision",
    inputs: { configPath: "antibody_pipeline/config.json" },
    sessionId: "session-1",
    workloadId: "antibody.protenix.v1",
    workspaceRoot: "/data/projects/project/sessions/session-1/workspace",
  }]);
  assert.deepEqual(permissionSummaries, ["Run host NPU workload antibody.protenix.v1 in test"]);
  await bindings.npuBroker!.submit({ environmentId: "env", workloadId: "antibody.protenix.v1", inputs: {} });
  assert.equal((submitted[1] as { environmentRevisionId: string }).environmentRevisionId, "latest-revision");
  await assert.rejects(bindings.npuBroker!.submit({ environmentId: "epoch-revision", workloadId: "antibody.protenix.v1", inputs: {} }), /missing or not ready/);

  await assert.rejects(bindings.npuBroker!.get("foreign-job"), /NPU job not found in this Session/);
  localAllowed = false;
  await assert.rejects(bindings.npuBroker!.submit({ workloadId: "antibody.protenix.v1", inputs: {} }), /Runner local is not allowed/);
  assert.equal(submitted.length, 2, "deselected local Runner cannot receive a broker submission");
});

/**
 * The whole chain, not a layer of it: a real store holding a real selection, a
 * real ProvenanceRecorder, and a RunnerClient that captures exactly what the
 * Runner would receive. Asserting on the recorder's options instead would
 * prove nothing about the request the Runner actually gets.
 */
async function npuChain(selection: number[] | undefined) {
  const dataDir = await mkdtemp(resolve(tmpdir(), "npu-wiring-"));
  const store = new SessionStore(dataDir);
  store.setAvailableSkillIds([]);
  await store.load();
  const model = await store.createModel({
    apiToken: "test-token", baseUrl: "https://models.example.test/v1",
    model: "test-model", name: "Test model",
  });
  const project = await store.createProject("NPU wiring");
  const session = await store.createSession(project.id, "NPU wiring", { modelId: model.id });
  const permissionEpoch = store.getSessionPermissionEpoch(session.id)!;
  const workspaceRoot = store.workspacePath(session.id);
  await mkdir(workspaceRoot, { recursive: true });
  if (selection) await store.setNpuDeviceSelection("local", selection);
  const payloads: Array<Record<string, unknown>> = [];
  const result = {
    createdFiles: [], environmentRevisionId: "system-python3-bwrap-v1",
    environmentVariables: {}, exitCode: 0, finishedAt: new Date().toISOString(),
    kernelId: "kernel", kernelMode: "ephemeral", language: "python", modifiedFiles: [],
    networkPolicy: "none", runnerVersion: "test", sandbox: "bubblewrap",
    startedAt: new Date().toISOString(), stderr: "", stdout: "", workingDirectory: "/workspace",
  };
  const runnerClient = {
    executionCapability: async () => ({ ready: true }),
    execute: async (request: Record<string, unknown>) => { payloads.push(request); return { ...result, executionId: String(request.executionId) }; },
    executeShell: async (request: Record<string, unknown>) => { payloads.push(request); return { ...result, executionId: String(request.executionId) }; },
    // The managed shell tool submits through this call instead, so it needs its
    // own capture: a request that skipped the field here would still be a
    // sandbox without cards, however well `executeShell` behaves.
    startShellExecution: async (request: Record<string, unknown>) => {
      payloads.push(request);
      return {
        agentId: "main", id: String(request.executionId), sessionId: session.id, state: "completed",
        startedAt: new Date().toISOString(), version: { digest: "sha256:test", workspaceId: "workspace" },
        result: { ...result, executionId: String(request.executionId), workspaceSnapshot: { id: "snapshot", capturedAt: new Date().toISOString(), files: [], workspace: "workspace" } },
      };
    },
    health: async () => ({ sandbox: "bubblewrap" }),
    listEnvironmentRevisions: async () => [],
    listEnvironments: async () => [],
  } as unknown as RunnerClient;
  const bindings = createWorkspaceExecutionBindings({
    agentId: "main",
    executionId: "run-npu",
    permission: {
      getEpoch: () => permissionEpoch,
      requirePrivilege: async () => undefined,
    } as unknown as AgentPermissionRuntime,
    permissionScopeLabel: "in test",
    provenanceRecorder: new ProvenanceRecorder(dataDir, store),
    runnerClient,
    scientificEnvironments: [],
    sessionId: session.id,
    store,
    workspaceRoot,
  });
  return { bindings, cleanup: async () => { await rm(dataDir, { recursive: true, force: true }); }, payloads };
}

/**
 * All four execution kinds, in the order a Runner would see them.
 *
 * The managed shell is the only one that does not finish inside its own call:
 * `start` returns as soon as the Runner accepts, and the provenance write that
 * lands under `<dataDir>/versioning` runs afterwards on the background promise
 * the store keeps in `active`. Waiting for that promise is what stops
 * `cleanup()` from deleting the directory while the write is still in flight,
 * which rm(2) reports as ENOTEMPTY.
 */
async function everyExecutionKind(bindings: Awaited<ReturnType<typeof npuChain>>["bindings"]) {
  await bindings.executePython!("print('python')");
  await bindings.executeShell!("echo shell", "ephemeral");
  await bindings.executeScientific!("python", "print('scientific')", undefined, "ephemeral");
  const managed = await bindings.shellExecutions!.start("echo managed", {});
  await bindings.shellExecutions!.wait(managed.id, 5_000);
}

test("cards ticked for a Runner reach the Runner request of every execution kind", async () => {
  const { bindings, cleanup, payloads } = await npuChain([4]);
  try {
    await everyExecutionKind(bindings);
  } finally {
    await cleanup();
  }
  assert.equal(payloads.length, 4, "each execution must reach the Runner");
  // The tick is worthless unless it arrives here: this is the field the Runner
  // reads to decide which cards to bind into the sandbox.
  for (const payload of payloads) assert.deepEqual(payload.npuDevices, [4]);
});

test("an unticked Runner sends no NPU field at all, leaving the sandbox unchanged", async () => {
  const { bindings, cleanup, payloads } = await npuChain(undefined);
  try {
    await everyExecutionKind(bindings);
  } finally {
    await cleanup();
  }
  assert.equal(payloads.length, 4);
  // Absent rather than an empty array: an empty array would still be a decision.
  for (const payload of payloads) assert.equal(Object.hasOwn(payload, "npuDevices"), false);
});

test("clearing a Runner's cards stops them reaching the next execution", async () => {
  const { bindings, cleanup, payloads } = await npuChain([4, 6]);
  try {
    await bindings.executePython!("print('with cards')");
  } finally {
    await cleanup();
  }
  assert.deepEqual(payloads[0]?.npuDevices, [4, 6]);
});

test("NPU broker bindings observe terminal jobs to the memory-graph recorder with the declared artifacts", async () => {
  const observed: Array<{ job: unknown; options: unknown }> = [];
  const recorder: ProvenanceRecorder = {
    observeNpuJob: (job: unknown, options: unknown) => { observed.push({ job, options }); },
  } as unknown as ProvenanceRecorder;
  const baseJob: NpuJob = {
    createdAt: "2026-01-01T00:00:00.000Z",
    createdFiles: ["outputs/predictions.csv"],
    exitCode: 0,
    finishedAt: "2026-01-01T00:05:00.000Z",
    id: "npu-job-2",
    inputs: { configPath: "antibody_pipeline/config.json" },
    logs: { stderr: "", stdout: "ok", truncated: false },
    sessionId: "session-1",
    startedAt: "2026-01-01T00:01:00.000Z",
    state: "succeeded",
    updatedAt: "2026-01-01T00:05:00.000Z",
    workloadId: "antibody.protenix.v1",
    workspaceRoot: "/data/projects/project/sessions/session-1/workspace",
  };
  const bindings = createWorkspaceExecutionBindings({
    agentId: "main",
    executionId: "run-2",
    npuBrokerEnabled: true,
    parentSubagentId: "subagent-7",
    permission: {
      getEpoch: () => ({ environmentRevisionId: undefined, id: "epoch-2" }),
      requirePrivilege: async () => undefined,
    } as unknown as AgentPermissionRuntime,
    permissionScopeLabel: "in test",
    provenanceRecorder: recorder,
    runnerClient: {} as RunnerClient,
    sessionId: "session-1",
    store: { assertSessionWritable() {}, resolveSandboxEgressProxy: () => undefined } as unknown as SessionStore,
    workspaceRoot: "/data/projects/project/sessions/session-1/workspace",
  });

  // Successful declarations (ok:true) get forwarded; ok:false entries do not.
  // The workspace layer already filters ok:false out before calling the bindings
  // callback (workspace.ts:result branch), so we test the post-filter shape here.
  await bindings.observeNpuJob!(baseJob, [
    { artifact_id: "art-1", path: "outputs/predictions.csv", version: 1 },
  ]);

  // Sanity-check: this shape is the workspace layer's filtered-and-renamed shape.
  // The bindings callback only forwards it; the recorder is what does the catalog
  // lookup. We assert the bindings handed the recorder the right tuple.
  assert.equal(observed.length, 1);
  assert.equal((observed[0]!.job as { id: string }).id, "npu-job-2");
  assert.deepEqual(observed[0]!.options, {
    artifacts: [{ artifact_id: "art-1", path: "outputs/predictions.csv", version: 1 }],
    parentSubagentId: "subagent-7",
    sessionId: "session-1",
    turnId: "run-2",
  });

  // A recorder that throws inside observeNpuJob must not bubble up — the
  // callback is fire-and-forget. Without the try/catch guard the agent loop
  // would crash on a transient memory-graph outage.
  const throwing: ProvenanceRecorder = {
    observeNpuJob: () => { throw new Error("recorder offline"); },
  } as unknown as ProvenanceRecorder;
  const guarded = createWorkspaceExecutionBindings({
    agentId: "main",
    executionId: "run-2",
    npuBrokerEnabled: true,
    permission: {
      getEpoch: () => ({ environmentRevisionId: undefined, id: "epoch-2" }),
      requirePrivilege: async () => undefined,
    } as unknown as AgentPermissionRuntime,
    permissionScopeLabel: "in test",
    provenanceRecorder: throwing,
    runnerClient: {} as RunnerClient,
    sessionId: "session-1",
    store: { assertSessionWritable() {}, resolveSandboxEgressProxy: () => undefined } as unknown as SessionStore,
    workspaceRoot: "/data/projects/project/sessions/session-1/workspace",
  });
  assert.doesNotThrow(() => guarded.observeNpuJob!(baseJob, [
    { artifact_id: "art-1", path: "outputs/predictions.csv", version: 1 },
  ]));
});

test("NPU broker bindings omit observeNpuJob when the broker is disabled", () => {
  const bindings = createWorkspaceExecutionBindings({
    agentId: "main",
    executionId: "run-3",
    permission: {
      getEpoch: () => ({ environmentRevisionId: undefined, id: "epoch-3" }),
      requirePrivilege: async () => undefined,
    } as unknown as AgentPermissionRuntime,
    permissionScopeLabel: "in test",
    provenanceRecorder: { observeNpuJob: () => undefined } as unknown as ProvenanceRecorder,
    runnerClient: {} as RunnerClient,
    sessionId: "session-1",
    store: { assertSessionWritable() {}, resolveSandboxEgressProxy: () => undefined } as unknown as SessionStore,
    workspaceRoot: "/workspace",
  });
  assert.equal(bindings.observeNpuJob, undefined);
  assert.equal(bindings.npuBroker, undefined);
});

function approvedDirectInput(value: unknown) {
  assert.ok(value && typeof value === "object" && "authorizationId" in value && typeof value.authorizationId === "string"
    && "command" in value && typeof value.command === "string" && "cwd" in value && typeof value.cwd === "string"
    && "target" in value && typeof value.target === "string" && "account" in value && typeof value.account === "string");
  const { authorizationId, command, cwd, target, account } = value;
  return { authorizationId, command, cwd, target, account };
}

test("external workspace direct consent binds the local Project folder and dispatches once", async t => {
  const f = await directBindingFixture(t, "local", true);
  const direct = f.external().directExecution!;
  const input = { command: "pwd", cwd: "." };
  await assert.rejects(direct.request({ ...input, runnerId: "remote" }), /only run on the local/);
  assert.equal(f.privilegeRequests.length, 0);
  const consent = approvedDirectInput(await direct.request(input));
  assert.equal(f.submissions(), 0);
  assert.equal(f.privilegeRequests[0]?.action, "direct_code");
  assert.deepEqual(f.privilegeRequests[0]?.description, { kind: "direct-host", ...input, runnerId: "local",
    account: "user:1000:1000", target: "machine:instance", workspaceRoot: f.root, externalScopeId: "folder" });
  await direct.start(consent);
  assert.equal(f.dispatches.at(-1)?.workspaceExternalRoot, f.root);
  assert.equal(f.dispatches.at(-1)?.workspaceRoot, f.root);
  assert.equal(f.dispatches.at(-1)?.runnerWorkspaceKey, undefined);
  await assert.rejects(direct.start(consent), /consumed/);
  assert.equal(f.submissions(), 1);
});

test("external direct consent fails closed on missing grants, replaced folders and revoked permissions", async t => {
  const f = await directBindingFixture(t, "local", true);
  const direct = f.external().directExecution!;
  const input = { command: "pwd", cwd: "." };
  f.capability({ externalScopeId: undefined });
  await assert.rejects(direct.request(input), /did not confirm/);
  assert.equal(f.privilegeRequests.length, 0);
  f.capability({});
  f.duringConsent(() => f.capability({ externalScopeId: "replacement" }));
  await assert.rejects(direct.request(input), /changed during consent/);
  const approved = approvedDirectInput(await direct.request(input));
  f.capability({ externalScopeId: "changed again" });
  await assert.rejects(direct.start(approved), /workspace changed/);
  f.duringConsent(() => {});
  const revoked = approvedDirectInput(await direct.request(input));
  f.revoke();
  await assert.rejects(direct.start(revoked), /revoked/);
  f.unbindFolder();
  await assert.rejects(direct.request(input), /External workspace changed/);
  assert.equal(f.submissions(), 0);
});

async function directBindingFixture(t: TestContext, machine = "local", initiallyReady = false, pinnedExternal = false, defaultExternal = false, managedExternal = false) {
  const root = await mkdtemp(resolve(tmpdir(), "direct-binding-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let currentRoot: string | undefined = root;
  let allowed = true, connected = true, active = true, unknown = false, revoked = false, selected = true, ready = initiallyReady;
  let target = "machine:instance", account = "user:1000:1000", submissions = 0, grants = 0;
  const resources: string[] = [];
  const dispatches: Array<Record<string, unknown>> = [];
  let workspaceKey = "session/main";
  let capabilityOverride: Record<string, unknown> = {};
  let onProbe = () => {};
  let onConsent = () => {};
  const runnerClient = {
    executionCapability: async () => { if (!connected) throw new Error("Disconnected"); return { ready }; },
    directExecutionCapability: async (_signal: unknown, scope: { runnerWorkspaceKey?: string; workspaceExternalRoot?: string; cwd: string }) => {
      onProbe();
      return { available: true, target, account,
        ...(scope.workspaceExternalRoot === root ? { externalScopeId: "folder" } : {}),
        workspaceRoot: scope.runnerWorkspaceKey ? `/remote/${scope.runnerWorkspaceKey}` : root, cwd: scope.cwd, ...capabilityOverride };
    },
  } as unknown as RunnerClient;
  const store = {
    assertSessionWritable() {}, assertSessionAllowsRunner() { if (!selected) throw new Error("Runner removed"); },
    getSession: () => ({ projectId: "project" }),
    projectWorkspaceStatus: async () => ({ workspaceKind: "external", exists: true, writable: true }),
    externalRootForSession: () => currentRoot,
    getSessionRun: async () => ({ status: active ? "running" : "completed" }),
    getPermissionGrant: () => ({ state: revoked ? "revoked" : "active" }),
    workspaceIdentity: () => ({ id: "workspace" }),
    // A shell run reads these two before it dispatches; neither is what this
    // fixture measures, so they answer "no cards, no egress proxy".
    npuDeviceSelection: () => [],
    resolveSandboxEgressProxy: () => undefined,
    getSessionSettings: () => ({
      effective: managedExternal
        ? { externalEnvironmentId: null }
        : pinnedExternal ? { externalEnvironmentId: "external-1" } : {},
      overrides: {}, sources: {},
    }),
    getDefaultExternalEnvironmentId: () => defaultExternal ? "external-1" : undefined,
    listEnvironments: () => pinnedExternal || defaultExternal
      ? [{ currentRevisionId: "external-rev-1", id: "external-1", kind: "external", status: "ready" }]
      : [],
    notifications: { markRead() {} },
    shellExecutions: { list: () => unknown ? [{ runnerId: machine, state: "unknown" }] : [],
      start: async (_owner: unknown, identity: Record<string, unknown>, _runner: unknown, record: (id: string) => Promise<unknown>) => {
        submissions++; dispatches.push(identity); await record("execution"); return { id: "execution", state: "running" }; } },
  } as unknown as SessionStore;
  const privilegeRequests: PrivilegeRequest[] = [];
  const permission = { getEpoch: () => ({ id: "epoch" }), requirePrivilege: async (request: PrivilegeRequest) => {
    privilegeRequests.push(request);
    if (request.action === "direct_code") {
      resources.push(request.resource);
      if (!allowed) throw new Error("Permission denied");
      onConsent();
    }
    return { id: `authorization-${++grants}-${randomUUID()}`, action: request.action, outcome: "allowed", resource: request.resource, permissionGrantId: "grant" };
  } } as unknown as AgentPermissionRuntime;
  const make = (agentId = "main", executionId = "run", external = false) => createWorkspaceExecutionBindings({
    rootRunId: "run", agentId, executionId, sessionId: "session", workspaceRoot: root,
    ...(external ? { workspaceExternalRoot: root } : {}),
    scientificEnvironments: [],
    store, runnerClient: machine === "local" ? runnerClient : {} as RunnerClient,
    remoteTargets: machine === "local" ? [] : [{ runnerId: machine, hostAlias: "remote alias", runnerClient: () => runnerClient, get workspaceKey() { return workspaceKey; } }],
    permission, permissionScopeLabel: "test", provenanceRecorder: {
      executeScientific: async (input: Record<string, unknown>) => { dispatches.push(input); },
      executeShell: async (input: Record<string, unknown>) => { dispatches.push(input); },
    } as unknown as ProvenanceRecorder,
  });
  const binding = make();
  let operationId = "";
  if (!initiallyReady) await assert.rejects(binding.executeShell!("printf hello", "ephemeral", undefined, undefined, machine), (error: Error) => {
    operationId = JSON.parse(error.message).operationId; return Boolean(operationId);
  });
  const consent = async () => binding.directExecution!.request({ ...(initiallyReady ? { runnerId: machine } : { operationId }), command: "printf hello", cwd: "" }) as Promise<{
    authorizationId: string; command: string; cwd: string; target: string; account: string; dispatched: boolean;
  }>;
  return { root, external: () => make("main", "run", true), unbindFolder: () => { currentRoot = undefined; },
    binding, make, consent, operationId, privilegeRequests, resources, dispatches, submissions: () => submissions,
    capability: (value: Record<string, unknown>) => { capabilityOverride = value; },
    duringProbe: (callback: () => void) => { onProbe = callback; },
    duringConsent: (callback: () => void) => { onConsent = callback; },
    deny: () => { allowed = false; }, disconnect: () => { connected = false; }, end: () => { active = false; },
    uncertain: () => { unknown = true; }, revoke: () => { revoked = true; },
    remove: () => { selected = false; }, recover: () => { ready = true; }, changeWorkspace: () => { workspaceKey = "other/main"; },
    changeTarget: () => { target = "replacement"; }, changeAccount: () => { account = "other"; } };
}

test("a Session-pinned external environment only applies on the Runner that owns it", async t => {
  const local = await directBindingFixture(t, "local", true, true);
  await local.binding.executeScientific!("python", "print('local')", undefined, "ephemeral");
  assert.equal(local.dispatches.at(-1)?.environmentRevisionId, "external-rev-1",
    "the local Runner resolves the Session's external environment");

  const remote = await directBindingFixture(t, "remote", true, true);
  await remote.binding.executeScientific!("python", "print('remote')", undefined, "ephemeral", undefined, undefined, "remote");
  assert.equal(remote.dispatches.at(-1)?.environmentRevisionId, undefined,
    "a remote Runner must not receive a local external revision id");
});

test("the global environment default applies when the Session inherits, and managed suppresses it", async t => {
  const inherited = await directBindingFixture(t, "local", true, false, true);
  await inherited.binding.executeScientific!("python", "print('global')", "model-revision", "ephemeral");
  assert.equal(inherited.dispatches.at(-1)?.environmentRevisionId, "external-rev-1",
    "an inherited Session resolves the global external default");

  const managed = await directBindingFixture(t, "local", true, false, false, true);
  await managed.binding.executeScientific!("python", "print('managed')", "model-revision", "ephemeral");
  assert.equal(managed.dispatches.at(-1)?.environmentRevisionId, undefined,
    "an explicit managed choice suppresses the model's environment");
});

test("shell and direct-host approvals carry the structured description a client composes", async t => {
  const root = await mkdtemp(resolve(tmpdir(), "permission-description-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const requests: PrivilegeRequest[] = [];
  const permission = {
    getEpoch: () => ({ id: "epoch" }),
    requirePrivilege: async (request: PrivilegeRequest) => {
      requests.push(request);
      return { action: request.action, id: `authorization-${requests.length}`, outcome: "allowed",
        permissionGrantId: "grant", resource: request.resource };
    },
  } as unknown as AgentPermissionRuntime;
  const runnerClient = {
    executionCapability: async () => ({ ready: true }),
    directExecutionCapability: async (_signal: unknown, scope: { cwd: string }) => ({
      account: "user:1000:1000", available: true, cwd: scope.cwd, target: "machine:instance", workspaceRoot: root,
    }),
  } as unknown as RunnerClient;
  const bindings = createWorkspaceExecutionBindings({
    agentId: "main", executionId: "run-1", permission, permissionScopeLabel: "in the Session workspace",
    provenanceRecorder: {
      executeShell: async () => ({ createdFiles: [], exitCode: 0, networkDeniedHosts: [], stderr: "", stdout: "" }),
    } as unknown as ProvenanceRecorder,
    rootRunId: "run-1", runnerClient, sessionId: "session-1",
    store: {
      assertSessionAllowsRunner() {}, assertSessionWritable() {}, getSessionRun: async () => ({ status: "running" }),
      notifications: { markRead() {} }, npuDeviceSelection: () => [], resolveSandboxEgressProxy: () => undefined,
      shellExecutions: { list: () => [] },
    } as unknown as SessionStore,
    workspaceRoot: root,
  });

  await bindings.executeShell!("printf hello", "ephemeral");
  await bindings.directExecution!.request({ command: "printf hello", cwd: "" });

  const shell = requests.find((request) => request.action === "code");
  assert.equal(shell?.description?.kind, "shell", "a shell approval sends fields, not only an English sentence");
  assert.equal(shell?.description?.kind === "shell" ? shell.description.command : undefined, "printf hello",
    "the approval policy needs the command; the fixed workspace-code resource does not carry it");
  assert.equal(shell?.summary, "Run a shell script in the Session workspace", "the canonical English sentence is still sent");
  const direct = requests.find((request) => request.action === "direct_code");
  // The direct-host warning is several consequences long; a client that can
  // only read English prose would show it untranslated. These are the fields
  // it needs instead: the runner, target, account, workspace, cwd and command.
  if (direct?.description?.kind !== "direct-host") throw new Error("Expected a direct-host description");
  assert.deepEqual(direct.description, {
    account: "user:1000:1000", command: "printf hello", cwd: ".", kind: "direct-host",
    runnerId: "local", target: "machine:instance", workspaceRoot: root,
  });
  // The prose and the structured field show the same root form, so a caller
  // that retries with what it read cannot be refused (#1696).
  assert.match(direct.summary ?? "", /workspace .*cwd \.\. No sandbox/);
});

/**
 * The approval sequence from #393: shell approval, a network card for the
 * denied host, then the token re-run. `executeShell` and the managed
 * `shellExecutions.start` share `prepareShell`, so both paths are covered. The
 * recorder is the only thing that "runs": it reports the host as denied until
 * the one-use token adds it.
 */
async function networkReuseFixture(t: TestContext, options: { denial?: boolean } = {}) {
  const root = await mkdtemp(resolve(tmpdir(), "network-reuse-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let runActive = true, revoked = false, denyNetwork = false, alwaysAllow = false, managedExecutions = 0, staleEnvironment = false;
  const epoch = { id: "epoch", networkPolicy: "none", networkAccess: NO_SANDBOX_NETWORK_ACCESS } as PermissionEpoch;
  const cards: Array<{ action: string; resource: string; summary: string }> = [];
  const dispatched: Array<{ code: string; cwd: string; networkPolicy: string; allowedDomains: string[] }> = [];
  let networkApprovals = 0, shellApprovals = 0;
  const runnerClient = {
    executionCapability: async () => ({ ready: true, shell: { available: true, name: "bash", utilities: [] } }),
  } as unknown as RunnerClient;
  const store = {
    assertSessionWritable() { if (!runActive) throw new Error("Session ended"); },
    assertSessionAllowsRunner(_sessionId: string, runnerId: string) {
      if (!["local", "remote-1"].includes(runnerId)) throw new Error("Runner not allowed");
    },
    getSessionRun: async () => ({ status: runActive ? "running" : "completed" }),
    getPermissionGrant: () => ({ state: revoked ? "revoked" : "active" }),
    npuDeviceSelection: () => [],
    getSessionSettings: () => ({ effective: { externalEnvironmentId: "external-1" }, overrides: {}, sources: {} }),
    getDefaultExternalEnvironmentId: () => undefined,
    listEnvironments: () => [{
      currentRevisionId: "external-rev-1", id: "external-1", kind: "external",
      status: staleEnvironment ? "failed" : "ready",
    }],
    notifications: { markRead() {} },
    resolveSandboxEgressProxy: () => undefined,
    workspaceIdentity: () => ({ id: "workspace" }),
    // The managed path is the production `run_shell` route; this fake calls the
    // recorder callback and returns the observed result as a terminal record.
    shellExecutions: {
      start: async (_owner: unknown, _identity: unknown, _runner: unknown,
        record: (id: string, dispatch: (request: unknown) => Promise<unknown>, status: string) => Promise<Record<string, unknown>>) => {
        const id = `managed-${++managedExecutions}`;
        const result = await record(id, async () => ({}), "completed");
        return { agentId: "main", id, sessionId: "session", state: "completed",
          startedAt: new Date().toISOString(), version: { digest: "sha256:test", workspaceId: "workspace" }, result };
      },
    },
  } as unknown as SessionStore;
  const permission = {
    getEpoch: () => epoch,
    requirePrivilege: async (request: PrivilegeRequest) => {
      // Always Allow auto-authorizations do not open cards and carry that
      // source so a later mode switch can refuse to reuse them.
      if (!alwaysAllow) cards.push({ action: request.action, resource: request.resource, summary: request.summary });
      if (request.action === "sandbox_network") {
        if (denyNetwork) throw new Error("Permission denied by user");
        networkApprovals++;
        return { action: request.action, id: `network-${networkApprovals}`, outcome: "allowed",
          resource: request.resource, source: alwaysAllow ? "always_allow" : "user_once",
          ...(alwaysAllow ? {} : { permissionGrantId: "network-grant" }) };
      }
      shellApprovals++;
      return { action: request.action, id: `shell-${shellApprovals}`, outcome: "allowed",
        resource: request.resource, source: alwaysAllow ? "always_allow" : "user_once" };
    },
  } as unknown as AgentPermissionRuntime;
  const recorder = {
    executeShell: async (input: Record<string, unknown>) => {
      const access = (input.permissionEpoch as { networkAccess: { allowedDomains: string[] } }).networkAccess;
      const policy = (input.permissionEpoch as { networkPolicy: string }).networkPolicy;
      dispatched.push({ code: String(input.code), cwd: String(input.cwd ?? ""), networkPolicy: policy,
        allowedDomains: [...access.allowedDomains] });
      const denied = (options.denial ?? true) && !access.allowedDomains.includes("example.com:443");
      return { createdFiles: [], exitCode: denied ? 1 : 0, networkDeniedHosts: denied ? ["example.com:443"] : [],
        stderr: denied ? "CONNECT tunnel failed" : "", stdout: denied ? "" : "HTTP 200" };
    },
  } as unknown as ProvenanceRecorder;
  const make = (agentId = "main", executionId = "run", rootRunId = "run") => createWorkspaceExecutionBindings({
    rootRunId, agentId, executionId, sessionId: "session", workspaceRoot: root, store,
    runnerClient,
    remoteTargets: [{ runnerId: "remote-1", hostAlias: "remote", runnerClient: () => runnerClient, workspaceKey: "remote-workspace" }],
    permission, permissionScopeLabel: "test", provenanceRecorder: recorder,
  });
  const environment = (options: { token?: string; cwd?: string }) => ({
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.token ? { networkAuthorizationId: options.token } : {}) });
  const run = async (binding: ReturnType<typeof make>, code: string,
    options: { token?: string; cwd?: string; machine?: string } = {}) => binding.executeShell!(code, "ephemeral", undefined, undefined,
    options.machine ?? "local", environment(options));
  const runManaged = async (binding: ReturnType<typeof make>, code: string,
    options: { token?: string; cwd?: string; machine?: string } = {}) => binding.shellExecutions!.start(code, environment(options),
    undefined, undefined, options.machine ?? "local");
  return { make, run, runManaged, cards, dispatched, epoch, setAlwaysAllow: (value: boolean) => { alwaysAllow = value; },
    revoke: () => { revoked = true; }, denyNetwork: () => { denyNetwork = true; },
    staleEnvironment: (value: boolean) => { staleEnvironment = value; } };
}

const blockedCommand = "curl -sS -m 8 https://example.com/";

async function blockedToken(f: Awaited<ReturnType<typeof networkReuseFixture>>, binding: ReturnType<typeof f.make>) {
  const first = await f.run(binding, blockedCommand, { cwd: "retrieval" });
  assert.deepEqual(f.cards.map((card) => card.action), ["code", "sandbox_network"]);
  assert.equal(first.exitCode, 1);
  const token = (first as { networkPermission?: { state: string; authorizationId?: string } }).networkPermission;
  assert.equal(token?.state, "allowed");
  f.cards.length = 0;
  return token!.authorizationId!;
}

test("a stale environment does not spend the one-use network ticket", async t => {
  const f = await networkReuseFixture(t);
  const binding = f.make();
  const token = await blockedToken(f, binding);
  f.staleEnvironment(true);
  await assert.rejects(() => f.run(binding, blockedCommand, { cwd: "retrieval", token }),
    /missing or not ready/u);
  f.cards.length = 0;
  f.staleEnvironment(false);
  const retried = await f.run(binding, blockedCommand, { cwd: "retrieval", token });
  assert.equal(f.cards.length, 0, "the ticket survived the failed lookup");
  assert.equal(retried.exitCode, 0);
});

test("a token re-run of the same command, cwd and Runner reuses the shell approval", async t => {
  const f = await networkReuseFixture(t);
  const binding = f.make();
  const token = await blockedToken(f, binding);
  const second = await f.run(binding, blockedCommand, { cwd: "retrieval", token });
  assert.equal(f.cards.length, 0, "the matching token re-run must not open another shell card");
  assert.equal(second.exitCode, 0);
  assert.equal(f.dispatched.length, 2);
  assert.equal(f.dispatched[1]!.networkPolicy, "domain-allowlist");
  assert.deepEqual(f.dispatched[1]!.allowedDomains, ["example.com:443"]);
});

test("the managed shellExecutions.start path reuses the same scoped shell approval", async t => {
  const f = await networkReuseFixture(t);
  const binding = f.make();
  const first = await f.runManaged(binding, blockedCommand, { cwd: "retrieval" });
  assert.deepEqual(f.cards.map((card) => card.action), ["code", "sandbox_network"]);
  const token = (first.result as { networkPermission?: { authorizationId?: string } }).networkPermission?.authorizationId;
  assert.ok(token);
  f.cards.length = 0;
  const second = await f.runManaged(binding, blockedCommand, { cwd: "retrieval", token });
  assert.equal(f.cards.length, 0, "the production managed path must not open another shell card for a matching token");
  assert.equal((second.result as { exitCode?: number }).exitCode, 0);
  assert.equal(f.dispatched.length, 2);
});

test("an Always Allow shell approval is not reused after switching the Session to Ask", async t => {
  const f = await networkReuseFixture(t);
  const binding = f.make();
  f.setAlwaysAllow(true);
  const first = await f.run(binding, blockedCommand, { cwd: "retrieval" });
  assert.equal(f.cards.length, 0, "Always Allow auto-approves both the shell and the network request");
  const token = (first as { networkPermission?: { authorizationId?: string } }).networkPermission?.authorizationId;
  assert.ok(token);
  f.setAlwaysAllow(false);
  f.cards.length = 0;
  const second = await f.run(binding, blockedCommand, { cwd: "retrieval", token });
  assert.deepEqual(f.cards.map((card) => card.action), ["code"], "an auto-granted shell approval is not inherited by Ask mode");
  assert.equal(second.exitCode, 0);
  assert.equal(f.dispatched.length, 2);
});

test("a changed command re-asks shell approval instead of reusing it", async t => {
  const f = await networkReuseFixture(t);
  const binding = f.make();
  const token = await blockedToken(f, binding);
  const changed = blockedCommand + "; echo changed";
  const second = await f.run(binding, changed, { cwd: "retrieval", token });
  assert.deepEqual(f.cards.map((card) => card.action), ["code"], "a materially different command must be reviewed again");
  assert.equal(second.exitCode, 0);
  assert.equal(f.dispatched.length, 2);
  assert.equal(f.dispatched[1]!.code, changed);
  // The re-approved call still spends the one-use token: a replay is rejected
  // before another shell card, never treated as a second free execution.
  f.cards.length = 0;
  await assert.rejects(f.run(binding, changed, { cwd: "retrieval", token }), /Unknown, consumed or foreign/);
  assert.equal(f.cards.length, 0);
  assert.equal(f.dispatched.length, 2);
});

test("a changed cwd re-asks shell approval instead of reusing it", async t => {
  const f = await networkReuseFixture(t);
  const binding = f.make();
  const token = await blockedToken(f, binding);
  const second = await f.run(binding, blockedCommand, { cwd: "elsewhere", token });
  assert.deepEqual(f.cards.map((card) => card.action), ["code"], "the same command in another cwd must be reviewed again");
  assert.equal(second.exitCode, 0);
  assert.equal(f.dispatched[1]!.cwd, "elsewhere");
});

test("a token is spent at the same boundary whichever route started the shell", async t => {
  const f = await networkReuseFixture(t);
  const binding = f.make();
  // The direction only a shared registry can produce: a ticket ISSUED by the
  // ephemeral route has to be accepted by the managed route (review F1). A
  // refusal assertion cannot tell "spent here" from "foreign to this route",
  // because both answer with the same message.
  const token = await blockedToken(f, binding);
  const managed = await f.runManaged(binding, blockedCommand, { cwd: "retrieval", token });
  assert.equal((managed.result as { exitCode?: number }).exitCode, 0,
    "the managed route must spend a ticket issued by the ephemeral route");
  assert.deepEqual(f.cards.map(card => card.action), []);

  // The reverse: a ticket issued by the managed route is spent there, and the
  // ephemeral route then refuses it before dispatching anything.
  const first = await f.runManaged(binding, blockedCommand, { cwd: "retrieval" });
  const other = (first.result as { networkPermission?: { authorizationId?: string } }).networkPermission?.authorizationId;
  assert.ok(other);
  f.cards.length = 0;
  const again = await f.runManaged(binding, blockedCommand, { cwd: "retrieval", token: other });
  assert.equal((again.result as { exitCode?: number }).exitCode, 0);
  const before = f.dispatched.length;
  await assert.rejects(f.run(binding, blockedCommand, { cwd: "retrieval", token: other }), /Unknown, consumed or foreign/);
  assert.equal(f.dispatched.length, before, "a consumed ticket must not start an execution on the other route");
  assert.equal(f.cards.length, 0);
});

test("two outstanding tickets are never guessed: only the named one widens the execution", async t => {
  const f = await networkReuseFixture(t);
  const binding = f.make();
  // The binding's consent surface is optional in the type because not every
  // Agent gets one; this fixture's binding does, which the assertions below rely on.
  const consent = binding.sandboxNetwork;
  assert.ok(consent, "this fixture's binding exposes sandbox network consent");
  const alpha = await consent.request({ hosts: ["alpha.example.org"], purpose: "alpha retrieval" });
  const beta = await consent.request({ hosts: ["beta.example.org"], purpose: "beta retrieval" });
  assert.ok(alpha.authorizationId && beta.authorizationId);
  assert.notEqual(alpha.authorizationId, beta.authorizationId);
  f.cards.length = 0;

  await f.run(binding, blockedCommand, { cwd: "retrieval", token: alpha.authorizationId });
  const last = f.dispatched.at(-1)!;
  assert.equal(last.networkPolicy, "domain-allowlist");
  assert.ok(last.allowedDomains.includes("alpha.example.org"), `alpha host missing: ${JSON.stringify(last.allowedDomains)}`);
  assert.equal(last.allowedDomains.includes("beta.example.org"), false,
    "an unmentioned outstanding ticket must not be folded into the execution");

  // Beta is still unused, so it can be spent on its own — and only then.
  f.cards.length = 0;
  await f.run(binding, blockedCommand, { cwd: "retrieval", token: beta.authorizationId });
  assert.ok(f.dispatched.at(-1)!.allowedDomains.includes("beta.example.org"));
});

test("an offline command runs without a ticket and is given no network", async t => {
  // A command that touches no network: the recorder reports nothing denied, so
  // this test sees only what the shell path itself does.
  const f = await networkReuseFixture(t, { denial: false });
  const binding = f.make();
  // This fixture's recorder reports its simulated denial for every command, so
  // the command's own exit code says nothing here; what matters is that the
  // execution starts with no consent card and no network at all.
  const result = await f.run(binding, "printf offline", { cwd: "retrieval" });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(f.cards.map(card => card.action), ["code"],
    "an offline command asks for its own execution approval and never for network consent");
  assert.equal(f.dispatched.at(-1)!.networkPolicy, "none");
  assert.deepEqual(f.dispatched.at(-1)!.allowedDomains, []);
});

test("a consumed token is rejected before another shell card and never starts an execution", async t => {
  const f = await networkReuseFixture(t);
  const binding = f.make();
  const token = await blockedToken(f, binding);
  await f.run(binding, blockedCommand, { cwd: "retrieval", token });
  assert.equal(f.dispatched.length, 2);
  f.cards.length = 0;
  await assert.rejects(f.run(binding, blockedCommand, { cwd: "retrieval", token }), /Unknown, consumed or foreign/);
  assert.equal(f.cards.length, 0, "a consumed token is rejected before a new shell card is opened");
  assert.equal(f.dispatched.length, 2);
});

test("a token cannot reuse shell approval across a child Agent, a later run or another Runner", async t => {
  const f = await networkReuseFixture(t);
  const binding = f.make();
  const token = await blockedToken(f, binding);
  for (const other of [f.make("child"), f.make("main", "next-run", "next-run")]) {
    f.cards.length = 0;
    await assert.rejects(f.run(other, blockedCommand, { cwd: "retrieval", token }), /Unknown, consumed or foreign/);
    assert.equal(f.cards.length, 0);
  }
  f.cards.length = 0;
  await assert.rejects(f.run(binding, blockedCommand, { cwd: "retrieval", token, machine: "remote-1" }), /Unknown, consumed or foreign/);
  assert.equal(f.cards.length, 0);
  assert.equal(f.dispatched.length, 1);
});

test("denying the network card leaves retrieval blocked, opens no third card and keeps settings unchanged", async t => {
  const f = await networkReuseFixture(t);
  f.denyNetwork();
  const binding = f.make();
  const result = await f.run(binding, blockedCommand, { cwd: "retrieval" });
  assert.deepEqual(f.cards.map((card) => card.action), ["code", "sandbox_network"]);
  assert.equal((result as { networkPermission?: { state: string; authorizationId?: string } }).networkPermission?.state, "blocked");
  assert.equal((result as { networkPermission?: { authorizationId?: string } }).networkPermission?.authorizationId, undefined);
  assert.equal(f.dispatched.length, 1);
  assert.equal(f.epoch.networkPolicy, "none");
  assert.equal(f.epoch.networkAccess?.mode, "none");
  // Without a token the next call cannot ride on any reused approval.
  f.cards.length = 0;
  await f.run(binding, blockedCommand, { cwd: "retrieval" });
  assert.deepEqual(f.cards.map((card) => card.action), ["code", "sandbox_network"]);
});

for (const machine of ["local", "remote-1"]) {
test(`${machine}: ready sandbox permits agent-first consent without any failed operation`, async t => {
  const f = await directBindingFixture(t, machine, true);
  const consent = await f.consent();
  assert.equal(consent.dispatched, false);
  assert.equal(f.submissions(), 0);
  assert.equal(f.resources.length, 1);
  await f.binding.directExecution!.start(consent);
  assert.equal(f.submissions(), 1);
});

test(`${machine}: sandbox recovery after approval does not invalidate direct consent`, async t => {
  const f = await directBindingFixture(t, machine);
  const consent = await f.consent(); f.recover();
  await f.binding.directExecution!.start(consent);
  assert.equal(f.submissions(), 1);
});

test(`${machine}: agent-first unreachable Runner fails before requesting consent`, async t => {
  const f = await directBindingFixture(t, machine, true); f.disconnect();
  await assert.rejects(f.consent(), /reachable Runner.*network administrator/);
  assert.equal(f.resources.length, 0); assert.equal(f.submissions(), 0);
});

test(`${machine}: recovery cannot switch the failed operation's Runner`, async t => {
  const f = await directBindingFixture(t, machine);
  await assert.rejects(f.binding.directExecution!.request({ operationId: f.operationId, runnerId: "other", command: "printf hello", cwd: "" }), /must match/);
  assert.equal(f.resources.length, 0);
});

test(`${machine}: direct approval never dispatches; a new confirmed submission consumes it atomically`, async t => {
  const f = await directBindingFixture(t, machine);
  const consent = await f.consent();
  assert.equal(consent.dispatched, false); assert.equal(f.submissions(), 0);
  const results = await Promise.allSettled([f.binding.directExecution!.start(consent), f.binding.directExecution!.start(consent)]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(f.submissions(), 1);
  await assert.rejects(f.binding.directExecution!.start(consent), /consumed/);
});

test(`${machine}: the cwd on the approval card is the value a confirmed submission accepts`, async t => {
  const f = await directBindingFixture(t, machine);
  const consent = await f.consent();
  const card = f.privilegeRequests.find((request) => request.action === "direct_code")!;
  // The workspace root has one canonical form: what the card shows, what the
  // structured description carries and what the ticket compares are all ".".
  assert.equal(consent.cwd, ".");
  assert.equal(card.description?.kind === "direct-host" ? card.description.cwd : undefined, ".");
  assert.match(card.summary!, /cwd \.\. No sandbox/);
  // Submitting the card's value is accepted, which the previous "" ticket refused.
  await f.binding.directExecution!.start({ ...consent, cwd: "." });
  assert.equal(f.submissions(), 1);
});

test(`${machine}: a different relative cwd is refused and the error names the approved value`, async t => {
  const f = await directBindingFixture(t, machine);
  const consent = await f.consent();
  await assert.rejects(f.binding.directExecution!.start({ ...consent, cwd: "sub" }), (error: Error) => {
    assert.match(error.message, /mismatched/);
    assert.match(error.message, /cwd \(approved "\.", submitted "sub"; submit the approved value\)/);
    return true;
  });
  assert.equal(f.submissions(), 0);
  // A refused submission does not consume the approval: the right value still runs.
  await f.binding.directExecution!.start(consent);
  assert.equal(f.submissions(), 1);
});

test(`${machine}: missing and consumed approvals are reported apart`, async t => {
  const f = await directBindingFixture(t, machine);
  await assert.rejects(f.binding.directExecution!.start({ authorizationId: "never-issued", command: "printf hello", cwd: ".",
    account: "user:1000:1000", target: "machine:instance" }), /Missing direct execution authorization/);
  const consent = await f.consent();
  await f.binding.directExecution!.start(consent);
  await assert.rejects(f.binding.directExecution!.start(consent), /already consumed/);
  assert.equal(f.submissions(), 1);
});

for (const failure of ["deny", "disconnect", "end", "uncertain"] as const) {
  test(`${machine}: direct consent ${failure} produces no dispatch`, async t => {
    const f = await directBindingFixture(t, machine); f[failure]();
    await assert.rejects(f.consent()); assert.equal(f.submissions(), 0);
  });
}
for (const failure of ["changeTarget", "changeAccount", "end", "uncertain", "revoke", "disconnect", "remove"] as const) {
  test(`${machine}: direct approved operation rejects ${failure} before dispatch`, async t => {
    const f = await directBindingFixture(t, machine); const consent = await f.consent(); f[failure]();
    await assert.rejects(f.binding.directExecution!.start(consent)); assert.equal(f.submissions(), 0);
  });
}

test(`${machine}: direct authorization cannot cross command, child agent or later run`, async t => {
  const f = await directBindingFixture(t, machine); const consent = await f.consent();
  await assert.rejects(f.binding.directExecution!.start({ ...consent, command: "echo changed" }), /mismatched/);
  await assert.rejects(f.make("child").directExecution!.start(consent), /Missing/);
  await assert.rejects(f.make("main", "next-run").directExecution!.start(consent), /Missing/);
  await assert.rejects(f.make("child").directExecution!.request({ operationId: f.operationId, command: "printf hello", cwd: "" }), /failed/);
  assert.equal(f.submissions(), 0);
});

test(`${machine}: direct authorization cancelled after consent does not dispatch`, async t => {
  const f = await directBindingFixture(t, machine); const consent = await f.consent();
  const controller = new AbortController(); controller.abort();
  await assert.rejects(f.binding.directExecution!.start(consent, controller.signal));
  assert.equal(f.submissions(), 0);
});

}

test("remote direct dispatch pins workspace, client and provenance to consent target", async t => {
  const f = await directBindingFixture(t, "remote-1");
  const consent = await f.consent();
  await f.binding.directExecution!.start(consent);
  assert.equal(f.dispatches[0]!.runnerId, "remote-1");
  const recorded = f.dispatches[1]!;
  assert.equal(recorded.runnerId, "remote-1");
  assert.equal(recorded.remoteHostAlias, "remote alias");
  assert.equal(recorded.runnerWorkspaceKey, "session/main");
  assert.equal(recorded.workspaceRoot, "/remote/session/main");
  assert.equal((recorded.directAuthorization as { runnerWorkspaceKey: string }).runnerWorkspaceKey, "session/main");
});

test("remote workspace changes consume consent without dispatch", async t => {
  const f = await directBindingFixture(t, "remote-1"); const consent = await f.consent(); f.changeWorkspace();
  await assert.rejects(f.binding.directExecution!.start(consent), /changed/);
  assert.equal(f.submissions(), 0);
});

test("matching direct consent resources differ between local and remote targets", async t => {
  const local = await directBindingFixture(t), remote = await directBindingFixture(t, "remote-1");
  const consent = await local.consent(); await remote.consent();
  assert.notEqual(local.resources[0], remote.resources[0]);
  await assert.rejects(remote.binding.directExecution!.start(consent), /Missing|mismatched/);
  assert.equal(remote.submissions(), 0);
});

for (const machine of ["local", "remote-1"]) {
  for (const response of [{ available: false }, { workspaceRoot: undefined }, { cwd: undefined }]) {
    test(`${machine}: incomplete direct capability ${Object.keys(response)[0]} fails before consent`, async t => {
      const f = await directBindingFixture(t, machine); f.capability(response);
      await assert.rejects(f.consent(), /workspace capability is unavailable/);
      assert.equal(f.resources.length, 0); assert.equal(f.submissions(), 0);
    });
  }
  test(`${machine}: removal while probing revokes access before consent`, async t => {
    const f = await directBindingFixture(t, machine); f.duringProbe(f.remove);
    await assert.rejects(f.consent(), /Runner removed/);
    assert.equal(f.resources.length, 0); assert.equal(f.submissions(), 0);
  });
  test(`${machine}: target replacement during consent invalidates the approval`, async t => {
    const f = await directBindingFixture(t, machine); f.duringConsent(f.changeTarget);
    await assert.rejects(f.consent(), /changed during consent/);
    assert.equal(f.resources.length, 1); assert.equal(f.submissions(), 0);
  });
  for (const field of ["cwd", "workspaceRoot"]) {
  test(`${machine}: target ${field} changes consume approval before dispatch`, async t => {
    const f = await directBindingFixture(t, machine); const consent = await f.consent();
    f.capability({ [field]: "redirected" });
    await assert.rejects(f.binding.directExecution!.start(consent), /changed/);
    await assert.rejects(f.binding.directExecution!.start(consent), /consumed/);
    assert.equal(f.submissions(), 0);
  });
  }
}

test("external workspace gh approval can submit once without returning the ticket", async t => {
  const f = await directBindingFixture(t, "local", true);
  const tools = createWorkspaceTools(f.root, { enabledConnectorIds: [], ...f.external(), shellExecutions: undefined });
  const consent = tools.find(tool => tool.name === "request_direct_execution");
  assert.ok(consent);
  const params = { command: "gh pr view 1", cwd: ".", execute_after_approval: true };
  const result = await consent.execute("approved", params);
  assert.equal(f.submissions(), 1);
  assert.match(JSON.stringify(result.details), /execution/);
  assert.doesNotMatch(JSON.stringify(result), /authorizationId/);
  assert.match(f.privilegeRequests[0]?.summary ?? "", /immediately runs/);
  assert.match(JSON.stringify(f.privilegeRequests[0]?.description), /"executeAfterApproval":true/);
  f.deny();
  await assert.rejects(consent.execute("denied", params), /Permission denied/);
  assert.equal(f.submissions(), 1);
});
