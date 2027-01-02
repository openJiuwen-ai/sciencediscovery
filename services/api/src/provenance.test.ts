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
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";


import {
  SYSTEM_SHELL_ENVIRONMENT_REVISION_ID,
  SYSTEM_SHELL_SEATBELT_ENVIRONMENT_REVISION_ID,
  type ComposerReference,
  type Environment,
  type EnvironmentRevision,
  type PythonExecutionRequest,
  type PythonExecutionResult,
  type ShellExecutionRequest,
  type ShellExecutionResult,
} from "@sciencediscovery/schema";

import { MemoryGraphClient, MemoryGraphSink } from "@sciencediscovery/memory";
import { prepareShellExecutionContext, ProvenanceRecorder } from "@sciencediscovery/provenance";
import type { RunnerClient } from "@sciencediscovery/executor";
import { committedWorkspaceSnapshot, VersionStore } from "@sciencediscovery/cas";
import { SessionStore } from "./store.js";

test("legacy managed no-result failure and cancellation settle provenance without replay", async context => {
  for (const state of ["failed", "cancelled"] as const) {
    const dataDir = resolve(process.cwd(), ".tmp", `legacy-managed-provenance-${process.pid}-${Date.now()}-${state}`);
    const store = new SessionStore(dataDir);
    context.after(async () => { await store.shellExecutions.close(); await rm(dataDir, { force: true, recursive: true }); });
    store.setAvailableSkillIds([]);
    await store.load();
    const model = await store.createModel({ apiToken: "test", baseUrl: "https://models.example.test/v1", model: "test", name: "Test" });
    const project = await store.createProject("Legacy managed failure");
    const session = await store.createSession(project.id, "Failure", { modelId: model.id });
    const permissionEpoch = store.getSessionPermissionEpoch(session.id)!;
    const owner = { sessionId: session.id, agentId: "main" };
    const identity = { runnerId: "local", workspaceId: session.id, turnId: "original-turn" };
    const recorder = new ProvenanceRecorder(dataDir, store);
    let submissions = 0;
    let adoptions = 0;
    store.shellExecutions.setOutcomeAdopter(async ({ execution, observed, status }) => {
      adoptions++;
      await recorder.adoptShellOutcome({ ...owner, executionId: execution.id, permissionEpoch,
        result: observed.result ?? {}, status, turnId: execution.turnId, runnerId: execution.runnerId });
    });
    const timestamp = new Date().toISOString();
    const runner = {
      health: async () => ({ sandbox: "bubblewrap" }),
      startShellExecution: async (request: ShellExecutionRequest) => {
        submissions++;
        return { ...owner, id: request.executionId, state, queuedAt: timestamp, finishedAt: timestamp,
          error: "Execution ended before process admission",
          receipt: { runnerInstanceId: "original-ledger", runnerBootId: "boot", revision: 1, requestDigest: "original-request", acceptedAt: timestamp },
          evidence: { runnerInstanceId: "original-ledger", runnerBootId: "boot", revision: 1,
            processTerminated: true, terminationReason: "not_started" } };
      },
    } as unknown as RunnerClient;
    // No recovery-context callback: retain the supported legacy managed path.
    const job = await store.shellExecutions.start(owner, identity, () => runner,
      (executionId, dispatch, completionStatus) => recorder.executeShell({ ...owner, ...identity,
        code: "one command", permissionEpoch, explicitHandoff: true, workspaceRoot: store.workspacePath(session.id),
        executionId, runnerClient: runner, dispatch, completionStatus }));
    const completed = await store.shellExecutions.wait(job.id, owner, 30_000);
    assert.equal(completed.state, state);
    assert.equal(completed.provenance, "committed");
    assert.deepEqual((await store.listExecutionRuns(session.id)).map(run => run.status), ["unconfirmed", state]);
    await store.shellExecutions.reconcile(job.id, owner, undefined, () => runner);
    const history = await store.listExecutionRuns(session.id);
    assert.equal(history.length, 2);
    assert.equal(new Set(history.map(run => run.id)).size, 1);
    assert.equal(history[1]!.exitCode, null);
    assert.equal(submissions, 1);
    assert.equal(adoptions, 1);
  }
});

test("managed lost ACK survives store recreation and adopts one same-ID provenance outcome", async context => {
  for (const exitCode of [0, 1, 127]) {
    const dataDir = resolve(process.cwd(), ".tmp", `managed-provenance-${process.pid}-${Date.now()}-${exitCode}`);
    context.after(() => rm(dataDir, { force: true, recursive: true }));
    const store = new SessionStore(dataDir);
    store.setAvailableSkillIds([]);
    await store.load();
    const model = await store.createModel({ apiToken: "test", baseUrl: "https://models.example.test/v1", model: "test", name: "Test" });
    const project = await store.createProject("Managed provenance recovery");
    const session = await store.createSession(project.id, "Recovery", { modelId: model.id });
    const permissionEpoch = store.getSessionPermissionEpoch(session.id)!;
    const owner = { sessionId: session.id, agentId: "main" };
    const identity = { runnerId: "local", workspaceId: session.id, turnId: "original-turn" };
    const original = { ...owner, ...identity, code: "one command", permissionEpoch, explicitHandoff: true,
      workspaceRoot: store.workspacePath(session.id), toolCallId: "original-tool-call" };
    const versions = new VersionStore(dataDir);
    const version = await versions.put("agent-state", "committed workspace");
    const timestamp = new Date().toISOString();
    let launches = 0;
    const runner = {
      health: async () => ({ sandbox: "bubblewrap", runnerInstanceId: "original-ledger" }),
      startShellExecution: async () => { launches++; throw new TypeError("lost acknowledgement"); },
      getShellExecution: async (id: string) => ({
        ...owner, id, state: "completed", queuedAt: timestamp, version,
        receipt: { runnerInstanceId: "original-ledger", runnerBootId: "boot", revision: 2, requestDigest: "original-request", acceptedAt: timestamp },
        evidence: { runnerInstanceId: "original-ledger", runnerBootId: "boot", revision: 2, processTerminated: true,
          terminationReason: "exited", resultDigest: "immutable-result", workspaceVersionDigest: version.digest },
        result: { executionId: id, exitCode, stdout: "original output", stderr: "", createdFiles: [], modifiedFiles: [],
          environmentRevisionId: SYSTEM_SHELL_ENVIRONMENT_REVISION_ID, environmentVariables: {}, cgroupMode: "none",
          kernelId: `ephemeral:${id}`, kernelMode: "ephemeral", language: "shell", networkPolicy: "none", runnerVersion: "test",
          sandbox: "bubblewrap", workingDirectory: "/workspace", startedAt: timestamp, finishedAt: timestamp },
      }),
    } as unknown as RunnerClient;
    const recorder = new ProvenanceRecorder(dataDir, store);
    const job = await store.shellExecutions.start(owner, identity, () => runner,
      (executionId, dispatch, completionStatus) => recorder.executeShell({ ...original, executionId, runnerClient: runner, dispatch, completionStatus }),
      executionId => prepareShellExecutionContext({ ...original, executionId, runnerClient: runner }));
    await store.shellExecutions.wait(job.id, owner, 1000);
    assert.deepEqual((await store.listExecutionRuns(session.id)).map(run => run.status), ["unconfirmed"]);
    await store.shellExecutions.close();
    const restarted = new SessionStore(dataDir);
    restarted.setAvailableSkillIds([]);
    await restarted.load();
    context.after(() => restarted.shellExecutions.close());
    const restoredRecorder = new ProvenanceRecorder(dataDir, restarted);
    const handlers = { runner: () => runner,
      finalize: restoredRecorder.commitExistingShellExecutionResult.bind(restoredRecorder) };
    const recovered = await restarted.shellExecutions.reconcile(job.id, owner, handlers);
    assert.equal(recovered.provenance, "committed");
    assert.equal(recovered.id, job.id);
    assert.equal(recovered.error, undefined);
    assert.equal(recovered.result?.stdout, "original output");
    assert.equal(recovered.result?.exitCode, exitCode);
    await restarted.shellExecutions.reconcile(job.id, owner, handlers);
    const history = await restarted.listExecutionRuns(session.id);
    assert.deepEqual(history.map(run => run.status), ["unconfirmed", exitCode === 0 ? "succeeded" : "failed"]);
    assert.equal(new Set(history.map(run => run.id)).size, 1);
    assert.equal(launches, 1);
  }
});

test("multi-step persistent R executions create separate runs and an artifact derivation", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `r-provenance-${process.pid}-${Date.now()}`);
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  const store = new SessionStore(dataDir);
  store.setAvailableSkillIds([]);
  await store.load();
  const model = await store.createModel({
    apiToken: "test-token",
    baseUrl: "https://models.example.test/v1",
    model: "test-model",
    name: "Test model",
  });
  const project = await store.createProject("R provenance");
  const session = await store.createSession(project.id, "R analysis", { modelId: model.id });
  const permissionEpoch = store.getSessionPermissionEpoch(session.id)!;
  const workspaceRoot = store.workspacePath(session.id);
  await mkdir(workspaceRoot, { recursive: true });

  const snapshot = Buffer.from("{\"format\":\"test-r-environment\"}\n");
  const snapshotHash = createHash("sha256").update(snapshot).digest("hex");
  const environment: Environment = {
    createdAt: new Date().toISOString(),
    currentRevisionId: "rev-r-test",
    id: "starter-r",
    kind: "starter",
    language: "r",
    name: "Starter R",
    updatedAt: new Date().toISOString(),
  };
  const revision: EnvironmentRevision = {
    channels: ["conda-forge"],
    createdAt: new Date().toISOString(),
    environmentId: environment.id,
    id: environment.currentRevisionId,
    language: "r",
    languageVersion: "4.4",
    packages: ["r-base=4.4=test"],
    packageSpecHash: snapshotHash,
    platform: "linux-x64",
    provisioner: "test",
    runnerVersion: "test",
    snapshot: { hash: snapshotHash, size: snapshot.length },
  };
  let evaluations = 0;
  const runnerClient = {
    environmentSnapshot: async () => snapshot,
    execute: async (request: PythonExecutionRequest): Promise<PythonExecutionResult> => {
      evaluations += 1;
      const createdFiles = evaluations === 2 ? ["r-summary.csv"] : [];
      if (createdFiles.length) await writeFile(resolve(workspaceRoot, createdFiles[0]!), "metric,value\nanswer,42\n");
      const timestamp = new Date().toISOString();
      return {
        cgroupMode: "none",
        createdFiles,
        environmentRevisionId: revision.id,
        environmentVariables: { HOME: "/tmp", PATH: "/opt/science-env/bin:/usr/bin" },
        workspaceSnapshot: await committedWorkspaceSnapshot(new VersionStore(dataDir), request.workspaceRoot),
        executionId: request.executionId,
        exitCode: 0,
        finishedAt: timestamp,
        kernelId: "kernel-r-test",
        kernelMode: "persistent",
        language: "r",
        modifiedFiles: [],
        networkPolicy: "none",
        runnerVersion: "test",
        sandbox: "bubblewrap",
        startedAt: timestamp,
        workingDirectory: "/workspace",
        stderr: "",
        stdout: evaluations === 1 ? "stored state\n" : "42\n",
      };
    },
    listEnvironmentRevisions: async () => [revision],
    listEnvironments: async () => [environment],
  } as unknown as RunnerClient;
  const recorder = new ProvenanceRecorder(dataDir, store);
  for (const code of ["x <- 41", "write.csv(data.frame(metric='answer', value=x + 1), 'r-summary.csv')"]) {
    await recorder.executeScientific({
      agentId: "main",
      code,
      environmentRevisionId: revision.id,
      kernelMode: "persistent",
      language: "r",
      permissionEpoch,
      runnerClient,
      sessionId: session.id,
      turnId: "turn-r",
      workspaceRoot,
    });
  }

  const runs = await store.listExecutionRuns(session.id);
  assert.equal(runs.length, 2);
  assert.deepEqual(runs.map((run) => run.tool), ["run_r", "run_r"]);
  assert.deepEqual(runs.map((run) => run.kernelMode), ["persistent", "persistent"]);
  assert.deepEqual(runs.map((run) => run.environmentRevisionId), [revision.id, revision.id]);
  const derivations = await store.listArtifactDerivations(session.id);
  assert.equal(derivations.length, 1);
  assert.equal(derivations[0]?.path, "r-summary.csv");
  assert.deepEqual(derivations[0]?.executionRunIds, [runs[1]!.id]);
  assert.equal(await recorder.cas.verify(revision.snapshot.hash), true);
  const localEnvironment = { ...environment, name: "Local R", currentRevisionId: "rev-local-r" };
  await store.replaceScientificEnvironmentCatalog([localEnvironment], []);
  await recorder.executeScientific({
    agentId: "subagent:remote", code: "print(42)", language: "r", environmentRevisionId: revision.id,
    kernelMode: "persistent", permissionEpoch, runnerClient, runnerId: "remote-one",
    runnerWorkspaceKey: "project/session/agents/remote", sessionId: session.id, turnId: "turn-remote", workspaceRoot,
  });
  assert.deepEqual(store.listEnvironments(), [localEnvironment]);
  assert.ok(store.listEnvironmentRevisions().some((candidate) => candidate.id === revision.id));
  const remoteRun = (await store.listExecutionRuns(session.id)).at(-1)!;
  assert.equal(remoteRun.runnerId, "remote-one");
  assert.equal(remoteRun.workspaceSnapshot, undefined);

  runnerClient.executeShell = async (request) => {
    assert.equal(request.environmentId, environment.id);
    assert.equal(request.cwd, "analysis");
    const timestamp = new Date().toISOString();
    return {
      cgroupMode: "none", createdFiles: [], modifiedFiles: [],
      environmentRevisionId: revision.id, environmentVariables: { PATH: "/opt/science-env/bin:/usr/bin" },
      workspaceSnapshot: await committedWorkspaceSnapshot(new VersionStore(dataDir), request.workspaceRoot),
      executionId: request.executionId, exitCode: 0, finishedAt: timestamp,
      kernelId: `ephemeral:${request.executionId}`, kernelMode: "ephemeral", language: "shell",
      networkPolicy: "none", runnerVersion: "test", sandbox: "bubblewrap", startedAt: timestamp,
      workingDirectory: "/workspace/analysis", stdout: "42\n", stderr: "",
    };
  };
  await recorder.executeShell({
    agentId: "main", code: "Rscript analysis.R", environmentId: environment.id, cwd: "analysis",
    permissionEpoch, runnerClient, runnerId: "remote-one", runnerWorkspaceKey: "project/session",
    sessionId: session.id, turnId: "turn-shell-env", workspaceRoot,
  });
  const shellRun = (await store.listExecutionRuns(session.id)).at(-1)!;
  assert.equal(shellRun.environmentRevisionId, revision.id);
  assert.equal(shellRun.tool, "run_shell");
  assert.equal(await recorder.cas.verify(revision.snapshot.hash), true);
  assert.deepEqual(store.listEnvironments(), [localEnvironment], "remote catalog must not replace local environments");
  const verifiedRuns = await store.listExecutionRuns(session.id);
  runnerClient.environmentSnapshot = async () => Buffer.from("corrupt snapshot");
  await assert.rejects(recorder.executeShell({
    agentId: "main", code: "Rscript analysis.R", environmentId: environment.id, cwd: "analysis",
    permissionEpoch, runnerClient, sessionId: session.id, turnId: "turn-bad-snapshot", workspaceRoot,
  }), /snapshot/i);
  assert.deepEqual(await store.listExecutionRuns(session.id), verifiedRuns,
    "unverified environment snapshots must not commit successful shell provenance");
});

for (const direct of [false, true]) {
test(`${direct ? "direct" : "sandboxed"} shell execution records authoritative code, logs, environment, and generated files`, async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `shell-provenance-${process.pid}-${Date.now()}`);
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  const store = new SessionStore(dataDir);
  store.setAvailableSkillIds([]);
  await store.load();
  const model = await store.createModel({ apiToken: "test", baseUrl: "https://models.example.test/v1", model: "test", name: "Test" });
  const project = await store.createProject("Shell provenance");
  const session = await store.createSession(project.id, "Legacy pipeline", { modelId: model.id });
  const permissionEpoch = store.getSessionPermissionEpoch(session.id)!;
  const workspaceRoot = store.workspacePath(session.id);
  await mkdir(workspaceRoot, { recursive: true });

  const runnerClient = {
    executeShell: async (request: ShellExecutionRequest): Promise<ShellExecutionResult> => {
      await writeFile(resolve(workspaceRoot, "shell-output.txt"), "42\n");
      const workspaceSnapshot = await committedWorkspaceSnapshot(new VersionStore(dataDir), request.workspaceRoot);
      // A later writer may already have replaced the live file before the API consumes this result.
      await writeFile(resolve(workspaceRoot, "shell-output.txt"), "later execution\n");
      const timestamp = new Date().toISOString();
      return {
        cgroupMode: "none",
        createdFiles: ["shell-output.txt"],
        environmentRevisionId: SYSTEM_SHELL_ENVIRONMENT_REVISION_ID,
        environmentVariables: { HOME: "/tmp", PATH: "/usr/bin" },
        workspaceSnapshot,
        executionId: request.executionId,
        exitCode: 0,
        finishedAt: timestamp,
        kernelId: `ephemeral:${request.executionId}`,
        kernelMode: "ephemeral",
        language: "shell",
        modifiedFiles: [],
        networkPolicy: "none",
        runnerVersion: "test",
        sandbox: "bubblewrap",
        startedAt: timestamp,
        workingDirectory: "/workspace",
        stderr: "",
        stdout: "pipeline complete\n",
      };
    },
  } as unknown as RunnerClient;
  const executions: Array<{ toolName?: string; tool: string }> = [];
  class CapturingClient extends MemoryGraphClient {
    async observeExecution(payload: Parameters<MemoryGraphClient["observeExecution"]>[0]): Promise<void> {
      executions.push(payload);
    }
  }
  const sink = new MemoryGraphSink(new CapturingClient({ url: "http://127.0.0.1:1" }), () => true);
  const recorder = new ProvenanceRecorder(dataDir, store, sink);
  const toolName = direct ? "run_direct_shell" : "run_shell";
  const directAuthorization = direct ? {
    authorizationId: "consent", runId: "run", agentId: "main", target: "local:test",
    account: "test", cwd: "", workspaceRoot,
  } : undefined;
  await recorder.executeShell({
    directAuthorization,
    agentId: "main",
    code: "/usr/bin/bash run_all.sh",
    permissionEpoch,
    runnerClient,
    sessionId: session.id,
    toolCallId: "shell-tool-call",
    turnId: "turn-shell",
    workspaceRoot,
  });

  const [run] = await store.listExecutionRuns(session.id);
  assert.equal(run?.tool, toolName);
  assert.equal(executions.length, 1);
  assert.equal(executions[0]?.tool, toolName);
  assert.equal(executions[0]?.toolName, toolName);
  assert.equal(run?.language, "shell");
  assert.equal(run?.environmentRevisionId, SYSTEM_SHELL_ENVIRONMENT_REVISION_ID);
  assert.equal(await recorder.cas.verify(run!.code.hash), true);
  assert.equal(await recorder.cas.verify(run!.stdout.hash), true);
  assert.equal(run?.workingDirectory, "/workspace");
  assert.equal(run?.toolCallId, "shell-tool-call");
  assert.ok(run?.envSnapshot);
  assert.deepEqual(
    JSON.parse((await recorder.cas.read(run!.envSnapshot!.hash)).toString("utf8")),
    { HOME: "/tmp", PATH: "/usr/bin" },
  );
  const [derivation] = await store.listArtifactDerivations(session.id);
  assert.equal(derivation?.path, "shell-output.txt");
  assert.equal(derivation?.content.hash, createHash("sha256").update("42\n").digest("hex"));
  assert.deepEqual(derivation?.executionRunIds, [run!.id]);
  const fileProvenance = store.getWorkspaceFileProvenance(session.id, "shell-output.txt");
  assert.ok(fileProvenance);
  assert.equal(fileProvenance.currentRevision.origin, "tool");
  assert.equal(fileProvenance.currentRevision.executionRunId, run!.id);
  assert.equal(fileProvenance.currentRevision.runId, "turn-shell");
  assert.equal(fileProvenance.currentRevision.toolCallId, "shell-tool-call");
  assert.equal(fileProvenance.currentRevision.toolName, toolName);
  const executeWithReceipt = runnerClient.executeShell.bind(runnerClient);
  runnerClient.executeShell = async (request) => {
    const result = await executeWithReceipt(request);
    delete result.workspaceSnapshot;
    return result;
  };
  await assert.rejects(recorder.executeShell({
    agentId: "main", code: "echo output", permissionEpoch, runnerClient,
    sessionId: session.id, turnId: "missing-receipt", workspaceRoot,
  }), /committed Workspace snapshot/);
  assert.equal((await store.listArtifactDerivations(session.id)).length, 1, "missing receipt must not infer file provenance from the live path");
});

}

test("execution provenance distinguishes runs by working directory and env snapshot", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `env-provenance-${process.pid}-${Date.now()}`);
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  const store = new SessionStore(dataDir);
  store.setAvailableSkillIds([]);
  await store.load();
  const model = await store.createModel({ apiToken: "test", baseUrl: "https://models.example.test/v1", model: "test", name: "Test" });
  const project = await store.createProject("Env provenance");
  const session = await store.createSession(project.id, "Env continuity", { modelId: model.id });
  const permissionEpoch = store.getSessionPermissionEpoch(session.id)!;
  const workspaceRoot = store.workspacePath(session.id);
  await mkdir(workspaceRoot, { recursive: true });

  let calls = 0;
  const runnerClient = {
    executeShell: async (request: ShellExecutionRequest): Promise<ShellExecutionResult> => {
      calls += 1;
      const timestamp = new Date().toISOString();
      return {
        cgroupMode: "none", createdFiles: [],
        environmentRevisionId: SYSTEM_SHELL_ENVIRONMENT_REVISION_ID,
        environmentVariables: calls === 1
          ? { HOME: "/tmp", PATH: "/usr/bin" }
          : { FOO: "bar", HOME: "/tmp", PATH: "/usr/bin" },
        workspaceSnapshot: await committedWorkspaceSnapshot(new VersionStore(dataDir), request.workspaceRoot),
        executionId: request.executionId, exitCode: 0, finishedAt: timestamp,
        kernelId: "shell-session-1", kernelMode: request.kernelMode ?? "ephemeral", language: "shell",
        modifiedFiles: [], networkPolicy: "none", runnerVersion: "test",
        sandbox: "bubblewrap", startedAt: timestamp, stderr: "", stdout: "",
        workingDirectory: calls === 1 ? "/workspace" : "/workspace/subdir",
      };
    },
  } as unknown as RunnerClient;
  const recorder = new ProvenanceRecorder(dataDir, store);
  for (const code of ["echo one", "echo two"]) {
    await recorder.executeShell({
      agentId: "main",
      code, kernelMode: "persistent", permissionEpoch, runnerClient,
      sessionId: session.id, turnId: "turn-env", workspaceRoot,
    });
  }

  const runs = await store.listExecutionRuns(session.id);
  assert.equal(runs.length, 2);
  assert.deepEqual(runs.map((run) => run.kernelMode), ["persistent", "persistent"]);
  assert.deepEqual(runs.map((run) => run.workingDirectory), ["/workspace", "/workspace/subdir"]);
  assert.ok(runs[0]!.envSnapshot && runs[1]!.envSnapshot);
  assert.notEqual(runs[0]!.envSnapshot!.hash, runs[1]!.envSnapshot!.hash);
  assert.deepEqual(
    JSON.parse((await recorder.cas.read(runs[1]!.envSnapshot!.hash)).toString("utf8")),
    { FOO: "bar", HOME: "/tmp", PATH: "/usr/bin" },
  );
});

test("subagent execution prefixes generated artifact paths with the private workspace path", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `subagent-artifact-prefix-${process.pid}-${Date.now()}`);
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  const store = new SessionStore(dataDir);
  store.setAvailableSkillIds([]);
  await store.load();
  const model = await store.createModel({ apiToken: "test", baseUrl: "https://models.example.test/v1", model: "test", name: "Test" });
  const project = await store.createProject("Subagent artifact prefix");
  const session = await store.createSession(project.id, "Subagent output", { modelId: model.id });
  const permissionEpoch = store.getSessionPermissionEpoch(session.id)!;
  const parentWorkspaceRoot = store.workspacePath(session.id);
  const subagentPath = "subagents/subagent-1";
  const subagentWorkspaceRoot = resolve(parentWorkspaceRoot, subagentPath);
  await mkdir(subagentWorkspaceRoot, { recursive: true });
  const recorder = new ProvenanceRecorder(dataDir, store);

  await writeFile(resolve(parentWorkspaceRoot, "report.md"), "# Parent report\n");
  const parentArtifact = await recorder.registerWorkspaceArtifact({
    path: "report.md",
    sessionId: session.id,
    turnId: "parent-turn",
    workspaceRoot: parentWorkspaceRoot,
  });
  assert.ok(parentArtifact);

  const runnerClient = {
    executeShell: async (request: ShellExecutionRequest): Promise<ShellExecutionResult> => {
      await writeFile(resolve(subagentWorkspaceRoot, "report.md"), "# Subagent report\n");
      const timestamp = new Date().toISOString();
      return {
        cgroupMode: "none",
        createdFiles: ["report.md"],
        environmentRevisionId: SYSTEM_SHELL_ENVIRONMENT_REVISION_ID,
        environmentVariables: { HOME: "/tmp", PATH: "/usr/bin" },
        workspaceSnapshot: await committedWorkspaceSnapshot(new VersionStore(dataDir), request.workspaceRoot),
        executionId: request.executionId,
        exitCode: 0,
        finishedAt: timestamp,
        kernelId: `ephemeral:${request.executionId}`,
        kernelMode: "ephemeral",
        language: "shell",
        modifiedFiles: [],
        networkPolicy: "none",
        runnerVersion: "test",
        sandbox: "bubblewrap",
        startedAt: timestamp,
        workingDirectory: "/workspace",
        stderr: "",
        stdout: "subagent complete\n",
      };
    },
  } as unknown as RunnerClient;

  await recorder.executeShell({
    agentId: "subagent:subagent-1",
    artifactPathPrefix: subagentPath,
    code: "cat > report.md",
    permissionEpoch,
    parentSubagentId: "subagent-1",
    runnerClient,
    sessionId: session.id,
    turnId: "subagent-turn",
    workspaceRoot: subagentWorkspaceRoot,
  });

  const derivations = await store.listArtifactDerivations(session.id);
  assert.equal(derivations.at(-1)?.path, "subagents/subagent-1/report.md");
  const generatedFile = store.getWorkspaceFileProvenance(session.id, "subagents/subagent-1/report.md");
  assert.equal(generatedFile?.currentRevision.origin, "subagent");
  assert.equal(generatedFile?.currentRevision.subagentId, "subagent-1");
  assert.equal(store.listArtifacts(session.id).length, 1, "execution output is not cataloged until declared");

  const declared = await recorder.declareWorkspaceArtifact({
    name: "subagent-report.md",
    path: "report.md",
    sessionId: session.id,
    sourcePath: "subagents/subagent-1/report.md",
    turnId: "subagent-turn",
    workspaceRoot: subagentWorkspaceRoot,
  });
  assert.equal(declared.artifact.origin, "llm_declared");
  assert.equal(declared.artifact.createdInSessionId, session.id);
  assert.equal(declared.artifact.kind, "markdown", "declare infers preview kind inside provenance");
  assert.equal(declared.version.sourcePath, "subagents/subagent-1/report.md");
  const [subagentVersion] = store.listArtifactVersions(session.id, declared.artifact.id);
  assert.equal((await recorder.cas.read(subagentVersion!.content.hash)).toString("utf8"), "# Subagent report\n");

  await writeFile(resolve(subagentWorkspaceRoot, "payload"), "extensionless\n");
  const extensionless = await recorder.declareWorkspaceArtifact({
    name: "payload",
    path: "payload",
    sessionId: session.id,
    sourcePath: "subagents/subagent-1/payload",
    turnId: "subagent-turn",
    workspaceRoot: subagentWorkspaceRoot,
  });
  assert.equal(extensionless.artifact.kind, "other", "extensionless declarations retain a preview fallback");
});

test("a report version drains the chip references + claim ids accumulated earlier in the run", async (context) => {
  // declare_claim runs in an EARLIER turn than the report-write run, so the
  // referencesProvider already holds the accumulated chip_map + claim ids by
  // the time the report version lands here. Verify the version carries the
  // references and the drain is destructive (a later report starts fresh).
  const dataDir = resolve(process.cwd(), ".tmp", `report-drain-${process.pid}-${Date.now()}`);
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  const store = new SessionStore(dataDir);
  store.setAvailableSkillIds([]);
  await store.load();
  const model = await store.createModel({ apiToken: "test", baseUrl: "https://models.example.test/v1", model: "test", name: "Test" });
  const project = await store.createProject("Report drain");
  const session = await store.createSession(project.id, "Brief", { modelId: model.id });
  const permissionEpoch = store.getSessionPermissionEpoch(session.id)!;
  const workspaceRoot = store.workspacePath(session.id);
  await mkdir(workspaceRoot, { recursive: true });

  const chipMap: ComposerReference[] = [{ id: "ev-id-1", kind: "evidence", label: "ev1" }, { id: "file-id-1", kind: "evidence", label: "sourcefile1" }];
  const claimIds: string[] = ["claim-id-1"];
  // No memory-graph sink here (states edges are fire-and-forget; the drain is
  // what matters). The provider mirrors server.ts: splice on drain so a later
  // report starts fresh.
  const recorder = new ProvenanceRecorder(dataDir, store);
  const referencesProvider = () => {
    const references = chipMap.splice(0, chipMap.length);
    const drained = claimIds.splice(0, claimIds.length);
    return { references, claimIds: drained };
  };

  const runnerClient = {
    executeShell: async (request: ShellExecutionRequest): Promise<ShellExecutionResult> => {
      await writeFile(resolve(workspaceRoot, "report.md"), "# Brief\n[ev1] [sourcefile1]\n");
      const timestamp = new Date().toISOString();
      return {
        cgroupMode: "none", createdFiles: ["report.md"], environmentRevisionId: SYSTEM_SHELL_ENVIRONMENT_REVISION_ID,
        environmentVariables: { HOME: "/tmp", PATH: "/usr/bin" },
        workspaceSnapshot: await committedWorkspaceSnapshot(new VersionStore(dataDir), request.workspaceRoot),
        executionId: request.executionId, exitCode: 0, finishedAt: timestamp, kernelId: `ephemeral:${request.executionId}`,
        kernelMode: "ephemeral", language: "shell", modifiedFiles: [], networkPolicy: "none", runnerVersion: "test",
        sandbox: "bubblewrap", startedAt: timestamp, stderr: "", stdout: "done\n", workingDirectory: "/workspace",
      } as ShellExecutionResult;
    },
  } as unknown as RunnerClient;
  await recorder.executeShell({
    agentId: "main",
    code: "cat > report.md", permissionEpoch, runnerClient, sessionId: session.id, turnId: "t1", workspaceRoot,
  });
  assert.equal(store.listArtifacts(session.id).length, 0, "generated report remains physical until declared");
  await recorder.declareWorkspaceArtifact({
    name: "report.md", path: "report.md", referencesProvider, sessionId: session.id,
    sourcePath: "report.md", turnId: "t1", workspaceRoot,
  });

  const reportArtifact = store.listArtifacts(session.id).find((a) => a.logicalName === "report.md");
  assert.ok(reportArtifact, "report artifact created");
  const [version] = store.listArtifactVersions(session.id, reportArtifact.id);
  assert.ok(version?.references?.length, "report version carries drained chip references");
  assert.equal(version!.references![0]!.label, "ev1");
  assert.equal(chipMap.length, 0, "chip buffer drained (destructive) so a later report starts fresh");
  assert.equal(claimIds.length, 0, "claim ids drained");
  // Current main retains mappings by the markers still present in a revision,
  // even after the original turn's provider has already drained its chips.
  await writeFile(resolve(workspaceRoot, "report.md"), "# Revised\n[sourcefile1]\n");
  await recorder.declareWorkspaceArtifact({
    artifactId: reportArtifact.id, baseVersionId: version!.id,
    name: "report.md", path: "report.md", referencesProvider, sessionId: session.id,
    sourcePath: "report.md", turnId: "revision", workspaceRoot,
  });
  const revised = store.listArtifactVersions(session.id, reportArtifact.id).at(-1)!;
  assert.deepEqual(revised.references, [{ id: "file-id-1", kind: "evidence", label: "sourcefile1" }]);
  // A non-report artifact never carries chips.
  const dataRecorder = new ProvenanceRecorder(dataDir, store);
  const dataProvider: (turnId?: string) => { references: ComposerReference[]; claimIds: string[] } = () =>
    ({ references: [{ id: "x", kind: "evidence", label: "evidence1" }], claimIds: [] });
  const dataRunner = {
    executeShell: async (request: ShellExecutionRequest): Promise<ShellExecutionResult> => {
      await writeFile(resolve(workspaceRoot, "data.csv"), "a,b\n1,2\n");
      const timestamp = new Date().toISOString();
      return {
        cgroupMode: "none", createdFiles: ["data.csv"], environmentRevisionId: SYSTEM_SHELL_ENVIRONMENT_REVISION_ID,
        environmentVariables: { HOME: "/tmp", PATH: "/usr/bin" },
        workspaceSnapshot: await committedWorkspaceSnapshot(new VersionStore(dataDir), request.workspaceRoot),
        executionId: request.executionId, exitCode: 0, finishedAt: timestamp, kernelId: `ephemeral:${request.executionId}`,
        kernelMode: "ephemeral", language: "shell", modifiedFiles: [], networkPolicy: "none", runnerVersion: "test",
        sandbox: "bubblewrap", startedAt: timestamp, stderr: "", stdout: "", workingDirectory: "/workspace",
      } as ShellExecutionResult;
    },
  } as unknown as RunnerClient;
  await dataRecorder.executeShell({
    agentId: "main",
    code: "cat > data.csv", permissionEpoch, runnerClient: dataRunner, sessionId: session.id, turnId: "t2", workspaceRoot,
  });
  await dataRecorder.declareWorkspaceArtifact({
    name: "data.csv", path: "data.csv", referencesProvider: dataProvider, sessionId: session.id,
    sourcePath: "data.csv", turnId: "t2", workspaceRoot,
  });
  const csvArtifact = store.listArtifacts(session.id).find((a) => a.logicalName === "data.csv");
  const [csvVersion] = store.listArtifactVersions(session.id, csvArtifact!.id);
  assert.ok(!csvVersion?.references?.length, "data artifacts never carry chip references");
});

test("a failed declare_artifact (missing path) does not swallow the chip buffer", async (context) => {
  // Regression: declareWorkspaceArtifact used to drain the chip/claim buffer
  // (referencesProvider → splice) BEFORE registerWorkspaceArtifact read the
  // file. When the LLM declared a path that didn't exist yet (ENOENT), the
  // drain had already emptied the buffer and nothing rolled it back. The LLM
  // then retried declare_artifact with the right path; the version landed,
  // but references=[] so every [alias] chip in the report degraded to plain
  // text — silently, with no error. Register-first/drain-after keeps the
  // buffer intact across the failed declaration.
  const dataDir = resolve(process.cwd(), ".tmp", `drain-then-fail-${process.pid}-${Date.now()}`);
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  const store = new SessionStore(dataDir);
  store.setAvailableSkillIds([]);
  await store.load();
  const model = await store.createModel({ apiToken: "test", baseUrl: "https://models.example.test/v1", model: "test", name: "Test" });
  const project = await store.createProject("Drain then fail");
  const session = await store.createSession(project.id, "EGCG report", { modelId: model.id });
  const workspaceRoot = store.workspacePath(session.id);
  await mkdir(workspaceRoot, { recursive: true });
  // Write the real report where the LLM eventually declares it; the first
  // declare uses a bare name that doesn't exist on disk (it's in a subagent
  // subdirectory the leader doesn't know about), mirroring the field case.
  await mkdir(resolve(workspaceRoot, "subagents", "6a0d4dae"), { recursive: true });
  await writeFile(resolve(workspaceRoot, "subagents/6a0d4dae/report.md"), "# Brief\n[ev1]\n");

  const chipMap: ComposerReference[] = [{ id: "ev-id-1", kind: "evidence", label: "ev1" }];
  const claimIds: string[] = ["claim-id-1"];
  const recorder = new ProvenanceRecorder(dataDir, store);
  const referencesProvider = () => {
    const references = chipMap.splice(0, chipMap.length);
    const drained = claimIds.splice(0, claimIds.length);
    return { references, claimIds: drained };
  };

  // 1. declare with a path that doesn't exist → ENOENT. Pre-fix this emptied
  //    the buffer; post-fix the drain never fires so the buffer survives.
  await assert.rejects(
    recorder.declareWorkspaceArtifact({
      name: "report.md", path: "report.md", referencesProvider, sessionId: session.id,
      sourcePath: "report.md", turnId: "t1", workspaceRoot,
    }),
    /ENOENT|no such file/i,
    "declare with a missing path fails before the version lands",
  );
  assert.equal(chipMap.length, 1, "failed declaration does NOT drain the chip buffer");
  assert.equal(claimIds.length, 1, "failed declaration does NOT drain the claim ids");

  // 2. retry with the correct subagent-prefixed path → version lands and now
  //    drains the surviving buffer onto itself.
  const { version } = await recorder.declareWorkspaceArtifact({
    name: "report.md", path: "subagents/6a0d4dae/report.md", referencesProvider, sessionId: session.id,
    sourcePath: "subagents/6a0d4dae/report.md", turnId: "t1", workspaceRoot,
  });
  assert.equal(version.references?.length, 1, "retried declaration carries the surviving chip references");
  assert.equal(version.references?.[0]?.label, "ev1");
  assert.equal(chipMap.length, 0, "successful declaration drains the chip buffer");
  assert.equal(claimIds.length, 0, "successful declaration drains the claim ids");

  // 3. the persisted catalog version also carries the references (the message
  //    reference back-fill in runs/index.ts reads latestReportReferences here).
  const reportArtifact = store.listArtifacts(session.id).find((a) => a.logicalName === "report.md");
  assert.ok(reportArtifact, "report artifact created");
  const [persisted] = store.listArtifactVersions(session.id, reportArtifact.id);
  assert.equal(persisted?.references?.length, 1, "persisted version carries the chip references");
  assert.equal(persisted!.references![0]!.label, "ev1");
});

test("drain is scoped by turnId: a report in one context does not absorb another context's chips", async (context) => {
  // Two execution contexts (leader turnId "leader", subagent turnId "sub")
  // both push chip references. declareWorkspaceArtifact for the leader's report
  // drains ONLY the leader's entries; the subagent's entries stay buffered and
  // are drained only when a report in the subagent context lands.
  const dataDir = resolve(process.cwd(), ".tmp", `turnid-drain-${process.pid}-${Date.now()}`);
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  const store = new SessionStore(dataDir);
  store.setAvailableSkillIds([]);
  await store.load();
  const model = await store.createModel({ apiToken: "test", baseUrl: "https://models.example.test/v1", model: "test", name: "Test" });
  const project = await store.createProject("TurnId drain");
  const session = await store.createSession(project.id, "Brief", { modelId: model.id });
  const permissionEpoch = store.getSessionPermissionEpoch(session.id)!;
  const workspaceRoot = store.workspacePath(session.id);
  await mkdir(workspaceRoot, { recursive: true });

  const buffer: Array<{ turnId: string; reference: ComposerReference }> = [
    { turnId: "leader", reference: { id: "leader-art", kind: "artifact", label: "l1" } },
    { turnId: "sub", reference: { id: "sub-art", kind: "artifact", label: "s1" } },
  ];
  const claimBuffer: Array<{ turnId: string; claimId: string }> = [
    { turnId: "leader", claimId: "claim-leader" },
    { turnId: "sub", claimId: "claim-sub" },
  ];
  const recorder = new ProvenanceRecorder(dataDir, store);
  const referencesProvider = (turnId?: string) => {
    const drainAll = turnId === undefined;
    const matching = (entry: { turnId: string }): boolean => drainAll || entry.turnId === turnId;
    const references = buffer.filter(matching).map((entry) => entry.reference);
    const claimIds = claimBuffer.filter(matching).map((entry) => entry.claimId);
    const keepRefs = buffer.filter((entry) => !matching(entry));
    const keepClaims = claimBuffer.filter((entry) => !matching(entry));
    buffer.length = 0;
    buffer.push(...keepRefs);
    claimBuffer.length = 0;
    claimBuffer.push(...keepClaims);
    return { references, claimIds };
  };

  const runnerClient = {
    executeShell: async (request: ShellExecutionRequest): Promise<ShellExecutionResult> => {
      await writeFile(resolve(workspaceRoot, "report.md"), "# Brief\n[l1]\n");
      const timestamp = new Date().toISOString();
      return {
        cgroupMode: "none", createdFiles: ["report.md"], environmentRevisionId: SYSTEM_SHELL_ENVIRONMENT_REVISION_ID,
        environmentVariables: { HOME: "/tmp", PATH: "/usr/bin" },
        workspaceSnapshot: await committedWorkspaceSnapshot(new VersionStore(dataDir), request.workspaceRoot),
        executionId: request.executionId, exitCode: 0, finishedAt: timestamp, kernelId: `ephemeral:${request.executionId}`,
        kernelMode: "ephemeral", language: "shell", modifiedFiles: [], networkPolicy: "none", runnerVersion: "test",
        sandbox: "bubblewrap", startedAt: timestamp, stderr: "", stdout: "done\n", workingDirectory: "/workspace",
      } as ShellExecutionResult;
    },
  } as unknown as RunnerClient;
  await recorder.executeShell({
    agentId: "main",
    code: "cat > report.md", permissionEpoch, runnerClient, sessionId: session.id, turnId: "leader", workspaceRoot,
  });
  // The leader declares its report — should drain ONLY the leader entry.
  await recorder.declareWorkspaceArtifact({
    name: "report.md", path: "report.md", referencesProvider, sessionId: session.id,
    sourcePath: "report.md", turnId: "leader", workspaceRoot,
  });
  const reportArtifact = store.listArtifacts(session.id).find((a) => a.logicalName === "report.md");
  const [version] = store.listArtifactVersions(session.id, reportArtifact!.id);
  assert.ok(version?.references?.length, "leader report carries drained references");
  assert.equal(version!.references!.length, 1, "only the leader's entry drained, not the subagent's");
  assert.equal(version!.references![0]!.label, "l1");
  // The subagent entry is still buffered — its report (if it declared one) would absorb it.
  assert.equal(buffer.length, 1, "subagent entry stays buffered");
  assert.equal(buffer[0]!.turnId, "sub");
  assert.equal(claimBuffer.length, 1);
  assert.equal(claimBuffer[0]!.turnId, "sub");
});

test("artifact saves create immutable versions, dependencies, and attachable annotations", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `artifact-versions-${process.pid}-${Date.now()}`);
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  const store = new SessionStore(dataDir);
  store.setAvailableSkillIds([]);
  await store.load();
  const model = await store.createModel({ apiToken: "test", baseUrl: "https://models.example.test/v1", model: "test", name: "Test" });
  const project = await store.createProject("Artifact versions");
  const session = await store.createSession(project.id, "Figure edits", { modelId: model.id });
  const workspaceRoot = store.workspacePath(session.id);
  await mkdir(workspaceRoot, { recursive: true });
  const recorder = new ProvenanceRecorder(dataDir, store);

  await writeFile(resolve(workspaceRoot, "input.csv"), "value\n1\n");
  const input = await recorder.registerWorkspaceArtifact({ path: "input.csv", sessionId: session.id, workspaceRoot });
  assert.ok(input);
  await writeFile(resolve(workspaceRoot, "plot.svg"), "<svg><text>v1</text></svg>");
  const first = await recorder.registerWorkspaceArtifact({
    inputArtifactVersionIds: [input.version.id],
    path: "plot.svg",
    sessionId: session.id,
    turnId: "turn-1",
    workspaceRoot,
  });
  await writeFile(resolve(workspaceRoot, "plot.svg"), "<svg><text>v2</text></svg>");
  const second = await recorder.registerWorkspaceArtifact({ path: "plot.svg", sessionId: session.id, turnId: "turn-2", workspaceRoot });
  assert.ok(first);
  assert.ok(second);
  assert.equal(first.artifact.id, second.artifact.id);
  assert.deepEqual(store.listArtifactVersions(session.id, first.artifact.id).map((version) => version.version), [1, 2]);
  assert.equal((await recorder.cas.read(first.version.content.hash)).toString("utf8"), "<svg><text>v1</text></svg>");
  assert.equal((await recorder.cas.read(second.version.content.hash)).toString("utf8"), "<svg><text>v2</text></svg>");
  assert.deepEqual(first.version.inputArtifactVersionIds, [input.version.id]);

  const annotation = await store.createArtifactAnnotation(session.id, second.version.id, { note: "Increase label contrast", x: 0.4, y: 0.65 });
  const message = await store.appendMessage(session.id, "user", "Please update the pinned label.", undefined, undefined, [annotation.id]);
  assert.equal(message.annotations?.[0]?.artifactLogicalName, "plot.svg");
  assert.equal(message.annotations?.[0]?.status, "attached");
  assert.equal(store.listArtifactAnnotations(session.id, second.version.id)[0]?.attachedMessageId, message.id);
  await assert.rejects(
    store.appendMessage(session.id, "user", "Reuse annotation", undefined, undefined, [annotation.id]),
    /already attached/,
  );
});

test("declaring an execution output links the input version captured in the local snapshot", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `derived-from-${process.pid}-${Date.now()}`);
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  const store = new SessionStore(dataDir);
  store.setAvailableSkillIds([]);
  await store.load();
  const model = await store.createModel({ apiToken: "test", baseUrl: "https://models.example.test/v1", model: "test", name: "Test" });
  const project = await store.createProject("Derived from");
  const session = await store.createSession(project.id, "Plot from squares", { modelId: model.id });
  const permissionEpoch = store.getSessionPermissionEpoch(session.id)!;
  const workspaceRoot = store.workspacePath(session.id);
  await mkdir(workspaceRoot, { recursive: true });

  const recorder = new ProvenanceRecorder(dataDir, store);
  const inputPath = "downloads/squares.csv";
  const logicalName = "Tabular regression input";
  await mkdir(resolve(workspaceRoot, "downloads"), { recursive: true });
  await writeFile(resolve(workspaceRoot, inputPath), "x,y\n1,1\n2,4\n");
  const input = await recorder.registerWorkspaceArtifact({
    logicalName, path: inputPath, sourcePath: inputPath, sessionId: session.id, workspaceRoot,
  });
  assert.ok(input);

  const runnerClient = {
    executeShell: async (request: ShellExecutionRequest): Promise<ShellExecutionResult> => {
      await writeFile(resolve(workspaceRoot, "plot.svg"), "<svg/>");
      const timestamp = new Date().toISOString();
      return {
        cgroupMode: "none",
        createdFiles: ["plot.svg"],
        environmentRevisionId: SYSTEM_SHELL_ENVIRONMENT_REVISION_ID,
        environmentVariables: { HOME: "/tmp", PATH: "/usr/bin" },
        workspaceSnapshot: await committedWorkspaceSnapshot(new VersionStore(dataDir), request.workspaceRoot),
        executionId: request.executionId,
        exitCode: 0,
        finishedAt: timestamp,
        kernelId: `ephemeral:${request.executionId}`,
        kernelMode: "ephemeral",
        language: "shell",
        modifiedFiles: [],
        networkPolicy: "none",
        runnerVersion: "test",
        sandbox: "bubblewrap",
        startedAt: timestamp,
        workingDirectory: "/workspace",
        stderr: "",
        stdout: "plotted\n",
      };
    },
  } as unknown as RunnerClient;

  const result = await recorder.executeShell({
    agentId: "main",
    code: "python plot.py " + inputPath + " > plot.svg",
    permissionEpoch,
    runnerClient,
    sessionId: session.id,
    turnId: "turn-1",
    workspaceRoot,
  });

  assert.equal(result.producedArtifacts, undefined);
  assert.equal(store.listArtifacts(session.id).length, 1, "only the explicit input is cataloged");
  await writeFile(resolve(workspaceRoot, inputPath), "x,y\n3,9\n");
  const newerInput = await recorder.registerWorkspaceArtifact({
    artifactId: input.artifact.id, baseVersionId: input.version.id, logicalName,
    path: inputPath, sourcePath: inputPath, sessionId: session.id, workspaceRoot,
  });
  assert.notEqual(newerInput.version.id, input.version.id);

  const plot = await recorder.declareWorkspaceArtifact({
    name: "plot.svg", path: "plot.svg", sessionId: session.id,
    sourcePath: "plot.svg", turnId: "turn-1", workspaceRoot,
  });
  assert.deepEqual(plot.version.inputArtifactVersionIds, [input.version.id]);
  assert.deepEqual(plot.version.executionRunIds, [(await store.listExecutionRuns(session.id))[0]!.id]);
});

test("an execution that produces two artifacts in one run does not wire them as inputs to each other", async (context) => {
  // Regression: after two files from one run are explicitly declared, the
  // second declaration can see the first in the catalog. Because the code text
  // names both output paths, provenance must use their shared execution id to
  // avoid misclassifying the first declaration as an input to the second.
  const dataDir = resolve(process.cwd(), ".tmp", `sibling-outputs-${process.pid}-${Date.now()}`);
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  const store = new SessionStore(dataDir);
  store.setAvailableSkillIds([]);
  await store.load();
  const model = await store.createModel({ apiToken: "test", baseUrl: "https://models.example.test/v1", model: "test", name: "Test" });
  const project = await store.createProject("Sibling outputs");
  const session = await store.createSession(project.id, "Two files one run", { modelId: model.id });
  const permissionEpoch = store.getSessionPermissionEpoch(session.id)!;
  const workspaceRoot = store.workspacePath(session.id);
  await mkdir(workspaceRoot, { recursive: true });

  const recorder = new ProvenanceRecorder(dataDir, store);
  const runnerClient = {
    executeShell: async (request: ShellExecutionRequest): Promise<ShellExecutionResult> => {
      await writeFile(resolve(workspaceRoot, "fig.svg"), "<svg/>");
      await writeFile(resolve(workspaceRoot, "data.csv"), "x,y\n1,2\n");
      const timestamp = new Date().toISOString();
      return {
        cgroupMode: "none",
        createdFiles: ["fig.svg", "data.csv"],
        environmentRevisionId: SYSTEM_SHELL_ENVIRONMENT_REVISION_ID,
        environmentVariables: {},
        workspaceSnapshot: await committedWorkspaceSnapshot(new VersionStore(dataDir), request.workspaceRoot),
        executionId: request.executionId,
        exitCode: 0,
        finishedAt: timestamp,
        kernelId: `ephemeral:${request.executionId}`,
        kernelMode: "ephemeral",
        language: "shell",
        modifiedFiles: [],
        networkPolicy: "none",
        runnerVersion: "test",
        sandbox: "bubblewrap",
        startedAt: timestamp,
        stderr: "",
        stdout: "done\n",
        workingDirectory: "/workspace",
      };
    },
  } as unknown as RunnerClient;

  // Code names both files — the pre-fix heuristic would have matched either.
  const result = await recorder.executeShell({
    agentId: "main",
    code: `python plot.py --out fig.svg --data data.csv`,
    permissionEpoch,
    runnerClient,
    sessionId: session.id,
    turnId: "turn-1",
    workspaceRoot,
  });

  assert.equal(result.producedArtifacts, undefined);
  assert.equal(store.listArtifacts(session.id).length, 0, "execution outputs remain uncataloged until declared");

  const fig = await recorder.declareWorkspaceArtifact({
    name: "fig.svg", path: "fig.svg", sessionId: session.id,
    sourcePath: "fig.svg", turnId: "turn-1", workspaceRoot,
  });
  const data = await recorder.declareWorkspaceArtifact({
    name: "data.csv", path: "data.csv", sessionId: session.id,
    sourcePath: "data.csv", turnId: "turn-1", workspaceRoot,
  });
  assert.deepEqual(fig.version.inputArtifactVersionIds, [], "first declared output has no sibling input");
  assert.deepEqual(data.version.inputArtifactVersionIds, [], "same-run sibling is not wired as an input");
  assert.deepEqual(fig.version.executionRunIds, data.version.executionRunIds, "both declarations retain the shared execution");
});

test("an execution interrupted by a run abort is recorded as cancelled, not failed", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `cancelled-provenance-${process.pid}-${Date.now()}`);
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  const store = new SessionStore(dataDir);
  store.setAvailableSkillIds([]);
  await store.load();
  const model = await store.createModel({ apiToken: "test", baseUrl: "https://models.example.test/v1", model: "test", name: "Test" });
  const project = await store.createProject("Cancelled provenance");
  const session = await store.createSession(project.id, "Stopped run", { modelId: model.id });
  const permissionEpoch = store.getSessionPermissionEpoch(session.id)!;
  const workspaceRoot = store.workspacePath(session.id);
  await mkdir(workspaceRoot, { recursive: true });

  // Stopping the run aborts the shared signal, so the in-flight Runner call rejects.
  const stop = new AbortController();
  const runnerClient = {
    executeShell: async (_request: ShellExecutionRequest): Promise<ShellExecutionResult> => {
      stop.abort();
      throw new Error("This operation was aborted");
    },
  } as unknown as RunnerClient;
  const recorder = new ProvenanceRecorder(dataDir, store);
  await assert.rejects(recorder.executeShell({
    agentId: "main",
    code: "/usr/bin/bash long_job.sh",
    permissionEpoch,
    runnerClient,
    sessionId: session.id,
    signal: stop.signal,
    turnId: "turn-cancelled",
    workspaceRoot,
  }));

  const [run] = await store.listExecutionRuns(session.id);
  assert.equal(run?.status, "cancelled");
  assert.equal(run?.exitCode, null);

  // A Runner call that throws without an abort never observed the outcome:
  // the command may have run, so the row is unconfirmed rather than failed.
  const brokenRunner = {
    health: async () => ({ sandbox: "seatbelt" }),
    executeShell: async (): Promise<ShellExecutionResult> => { throw new Error("Runner is unavailable"); },
  } as unknown as RunnerClient;
  await assert.rejects(recorder.executeShell({
    agentId: "main",
    code: "/usr/bin/bash other_job.sh",
    permissionEpoch,
    runnerClient: brokenRunner,
    sessionId: session.id,
    turnId: "turn-unconfirmed",
    workspaceRoot,
  }));
  const runs = await store.listExecutionRuns(session.id);
  assert.equal(runs.at(-1)?.status, "unconfirmed");
  assert.equal(runs.at(-1)?.sandbox, "seatbelt");
  assert.equal(runs.at(-1)?.environmentRevisionId, SYSTEM_SHELL_SEATBELT_ENVIRONMENT_REVISION_ID);
});

test("recorder mirrors provenance addressing fields to the memory graph on shell execution", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `mirror-provenance-${process.pid}-${Date.now()}`);
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  const store = new SessionStore(dataDir);
  store.setAvailableSkillIds([]);
  await store.load();
  const model = await store.createModel({ apiToken: "test", baseUrl: "https://models.example.test/v1", model: "test", name: "Test" });
  const project = await store.createProject("Mirror provenance");
  const session = await store.createSession(project.id, "Mirror", { modelId: model.id });
  const permissionEpoch = store.getSessionPermissionEpoch(session.id)!;
  const workspaceRoot = store.workspacePath(session.id);
  await mkdir(workspaceRoot, { recursive: true });

  const runnerClient = {
    executeShell: async (request: ShellExecutionRequest): Promise<ShellExecutionResult> => {
      await writeFile(resolve(workspaceRoot, "mirror-output.csv"), "v\n1\n");
      const timestamp = new Date().toISOString();
      return {
        cgroupMode: "none", createdFiles: ["mirror-output.csv"],
        environmentRevisionId: SYSTEM_SHELL_ENVIRONMENT_REVISION_ID,
        environmentVariables: { HOME: "/tmp", PATH: "/usr/bin" },
        workspaceSnapshot: await committedWorkspaceSnapshot(new VersionStore(dataDir), request.workspaceRoot),
        executionId: request.executionId, exitCode: 0, finishedAt: timestamp,
        kernelId: `ephemeral:${request.executionId}`, kernelMode: "ephemeral",
        language: "shell", modifiedFiles: [], networkPolicy: "none",
        runnerVersion: "test", sandbox: "bubblewrap", startedAt: timestamp,
        stderr: "warn", stdout: "ok", workingDirectory: "/workspace",
      };
    },
  } as unknown as RunnerClient;

  let captured: Record<string, unknown> | null = null;
  const fake = http.createServer((_req, res) => {
    let data = "";
    _req.on("data", (chunk) => { data += chunk; });
    _req.on("end", () => {
      if (_req.url === "/observe/execution") captured = JSON.parse(data) as Record<string, unknown>;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "healthy", written: 2 }));
    });
  });
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
  const port = (fake.address() as AddressInfo).port;
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${port}`, token: "t" });
    const sink = new MemoryGraphSink(client, () => true);
    const recorder = new ProvenanceRecorder(dataDir, store, sink);
    await writeFile(resolve(workspaceRoot, "source.csv"), "v\n1\n");
    await recorder.registerWorkspaceArtifact({
      origin: "user_upload", path: "source.csv", sessionId: session.id, workspaceRoot,
    });
    await recorder.executeShell({
      agentId: "main",
      code: "cat source.csv > mirror-output.csv", permissionEpoch, runnerClient,
      sessionId: session.id, turnId: "turn-mirror", workspaceRoot,
    });
    // The sink is fire-and-forget; poll briefly until the POST lands.
    for (let i = 0; i < 50 && !captured; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(captured, "memory graph received observeExecution");
    // The client posts snake_case to the Python sidecar. SubTask messages
    // addressing uses turn_id (manifest_ids was dropped — it raced manifest
    // persistence at mirror time).
    const body = captured as unknown as Record<string, unknown>;
    assert.equal(body.turn_id, "turn-mirror");
    assert.deepEqual(body.input_source_files, [{ file_id: `source_file:session:${session.id}:source.csv` }]);
    assert.ok(body.stdout_hash, "stdout_hash mirrored");
    assert.ok(body.stderr_hash, "stderr_hash mirrored");
    assert.ok(body.env_hash === null, "env_hash null for shell runs");
    const arts = body.produced_artifacts as Array<Record<string, unknown>>;
    assert.deepEqual(arts, [], "execution alone does not create a graph Artifact");
    assert.equal(body.env_hash, null);  // shell runs have no env snapshot

    captured = null;
    await recorder.declareWorkspaceArtifact({
      name: "mirror-output.csv", path: "mirror-output.csv", sessionId: session.id,
      sourcePath: "mirror-output.csv", turnId: "turn-mirror", workspaceRoot,
    });
    for (let i = 0; i < 50 && !captured; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const declaredBody = captured as unknown as Record<string, unknown>;
    const declaredArtifacts = declaredBody.produced_artifacts as Array<Record<string, unknown>>;
    assert.equal(declaredArtifacts[0]!.turn_id, "turn-mirror");
    assert.equal(declaredArtifacts[0]!.project_id, project.id);
    assert.ok(declaredArtifacts[0]!.content_hash, "declared artifact content_hash mirrored");
    assert.deepEqual(declaredBody.input_source_files, body.input_source_files,
      "declaring a committed Shell output retains uploaded SourceFile inputs");
  } finally {
    await new Promise<void>((r) => fake.close(() => r()));
  }
});


test("a run-less artifact registration reconciles its Artifact node from the catalog record", async (context) => {
  // Uploads, MCP downloads and other versions with no execution run never
  // reach the execution mirror, so their Artifact node used to be absent from
  // the graph forever and a later declare_claim could not cite it. The
  // recorder now posts the catalog record to the compensating mirror.
  const dataDir = resolve(process.cwd(), ".tmp", `reconcile-artifact-${process.pid}-${Date.now()}`);
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  const store = new SessionStore(dataDir);
  store.setAvailableSkillIds([]);
  await store.load();
  const project = await store.createProject("Reconcile artifact");
  const session = await store.createSession(project.id, "Owner", {}, {}, { allowUnconfiguredModel: true });
  const workspaceRoot = store.workspacePath(session.id);
  await mkdir(workspaceRoot, { recursive: true });
  await writeFile(resolve(workspaceRoot, "source.csv"), "v\n1\n");

  let captured: Record<string, unknown> | null = null;
  const fake = http.createServer((req, res) => {
    let data = "";
    req.on("data", (chunk) => { data += chunk; });
    req.on("end", () => {
      if (req.url === "/observe/artifact-version") captured = JSON.parse(data) as Record<string, unknown>;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "healthy", created: true }));
    });
  });
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
  const port = (fake.address() as AddressInfo).port;
  try {
    const sink = new MemoryGraphSink(new MemoryGraphClient({ url: `http://127.0.0.1:${port}`, token: "t" }), () => true);
    const recorder = new ProvenanceRecorder(dataDir, store, sink);
    const registered = await recorder.registerWorkspaceArtifact({
      origin: "user_upload", path: "source.csv", sessionId: session.id, workspaceRoot,
    });
    for (let i = 0; i < 50 && !captured; i += 1) await new Promise((r) => setTimeout(r, 10));
    assert.ok(captured, "the compensating mirror received the catalog record");
    const body = captured as unknown as Record<string, unknown>;
    assert.equal(body.artifact_id, registered.artifact.id);
    assert.equal(body.version, registered.version.version);
    assert.equal(body.session_id, session.id, "the owning Session travels with the node");
    assert.equal(body.project_id, project.id);
    assert.equal(body.logical_name, "source.csv");
    assert.equal(body.media_type, "text/csv");
    assert.equal(body.content_hash, registered.version.content.hash);
    assert.equal("execution_id" in body, false, "no execution produced this version");
  } finally {
    await new Promise<void>((r) => fake.close(() => r()));
  }
});

test("pulled child Runner artifacts retain private paths and immutable versions", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `runner-child-versions-${process.pid}-${Date.now()}`);
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const store = new SessionStore(dataDir);
  await store.load();
  const project = await store.createProject("Runner versions");
  const session = await store.createSession(project.id, "Analysis", {}, {}, { allowUnconfiguredModel: true });
  const root = resolve(store.workspacePath(session.id), "subagents", "child-a");
  await mkdir(root, { recursive: true });
  const recorder = new ProvenanceRecorder(dataDir, store);
  const options = {
    path: "result.txt", sourcePath: "subagents/child-a/result.txt",
    logicalName: "subagents/child-a/result.txt", workspaceRoot: root, sessionId: session.id,
    parentSubagentId: "child-a", turnId: "child-execution",
    originMeta: { runnerId: "runner-1", agentId: "child-a", source: "runner_pull" },
  };
  await writeFile(resolve(root, "result.txt"), "first");
  const first = await recorder.registerWorkspaceArtifact(options);
  await writeFile(resolve(root, "result.txt"), "second");
  const second = await recorder.registerWorkspaceArtifact(options);
  assert.equal(first.artifact.id, second.artifact.id);
  assert.notEqual(first.version.id, second.version.id);
  assert.equal(store.listArtifactVersions(session.id, first.artifact.id).length, 2);
  const history = store.getWorkspaceFileProvenance(session.id, options.sourcePath);
  assert.ok(history);
  assert.equal(store.getWorkspaceFileProvenance(session.id, "result.txt"), undefined);
});

test("a `./`-prefixed sourcePath still mirrors the artifact to the memory graph", async (context) => {
  // Regression: declareWorkspaceArtifact matched the artifact-derivation by
  // string equality `item.path === options.sourcePath`. The derivation path is
  // stored normalised (the runner writes `createdFiles` as clean relative
  // paths, e.g. `report.md`), but an LLM-style declare passes `./report.md`.
  // The mismatch left `run` unset, the gated second observe never fired, and
  // the Artifact node was never written to the memory graph — silently, with
  // the declare itself succeeding (registerWorkspaceArtifact normalises `./`
  // when reading the file). Both the recorder's filter and the binding layer
  // in runs/index.ts now normalise, so a `./`-prefixed sourcePath still lands
  // the second observe carrying the produced_artifacts entry.
  const dataDir = resolve(process.cwd(), ".tmp", `dot-slash-${process.pid}-${Date.now()}`);
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  const store = new SessionStore(dataDir);
  store.setAvailableSkillIds([]);
  await store.load();
  const model = await store.createModel({ apiToken: "test", baseUrl: "https://models.example.test/v1", model: "test", name: "Test" });
  const project = await store.createProject("Dot-slash prefix");
  const session = await store.createSession(project.id, "Dot-slash", { modelId: model.id });
  const permissionEpoch = store.getSessionPermissionEpoch(session.id)!;
  const workspaceRoot = store.workspacePath(session.id);
  await mkdir(workspaceRoot, { recursive: true });

  const runnerClient = {
    executeShell: async (request: ShellExecutionRequest): Promise<ShellExecutionResult> => {
      await writeFile(resolve(workspaceRoot, "report.md"), "# hi\n");
      const timestamp = new Date().toISOString();
      return {
        cgroupMode: "none", createdFiles: ["report.md"],
        environmentRevisionId: SYSTEM_SHELL_ENVIRONMENT_REVISION_ID,
        environmentVariables: { HOME: "/tmp", PATH: "/usr/bin" },
        workspaceSnapshot: await committedWorkspaceSnapshot(new VersionStore(dataDir), request.workspaceRoot),
        executionId: request.executionId, exitCode: 0, finishedAt: timestamp,
        kernelId: `ephemeral:${request.executionId}`, kernelMode: "ephemeral",
        language: "shell", modifiedFiles: [], networkPolicy: "none",
        runnerVersion: "test", sandbox: "bubblewrap", startedAt: timestamp,
        stderr: "", stdout: "ok", workingDirectory: "/workspace",
      };
    },
  } as unknown as RunnerClient;

  let captured: Record<string, unknown> | null = null;
  const fake = http.createServer((_req, res) => {
    let data = "";
    _req.on("data", (chunk) => { data += chunk; });
    _req.on("end", () => {
      if (_req.url === "/observe/execution") captured = JSON.parse(data) as Record<string, unknown>;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "healthy", written: 2 }));
    });
  });
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
  const port = (fake.address() as AddressInfo).port;
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${port}`, token: "t" });
    const sink = new MemoryGraphSink(client, () => true);
    const recorder = new ProvenanceRecorder(dataDir, store, sink);
    await recorder.executeShell({
      agentId: "main",
      code: "cat > report.md", permissionEpoch, runnerClient,
      sessionId: session.id, turnId: "turn-dot", workspaceRoot,
    });
    // First observe (from executeShell) carries no produced_artifacts — fine.
    for (let i = 0; i < 50 && !captured; i += 1) await new Promise((r) => setTimeout(r, 10));
    assert.ok(captured, "first observe landed");
    assert.deepEqual((captured as { produced_artifacts: unknown[] }).produced_artifacts, []);

    // The LLM declares with a `./`-prefixed path — the case that used to drop
    // the Artifact node. The declare must still land the second observe WITH a
    // produced_artifacts entry (the Artifact), because the recorder normalises
    // the sourcePath before matching the derivation.
    captured = null;
    await recorder.declareWorkspaceArtifact({
      name: "report.md", path: "./report.md", sessionId: session.id,
      sourcePath: "./report.md", turnId: "turn-dot", workspaceRoot,
    });
    for (let i = 0; i < 50 && !captured; i += 1) await new Promise((r) => setTimeout(r, 10));
    assert.ok(captured, "second observe fired despite `./`-prefixed sourcePath");
    const declaredArtifacts = (captured as { produced_artifacts: Array<Record<string, unknown>> }).produced_artifacts;
    assert.equal(declaredArtifacts.length, 1, "the produced Artifact is mirrored to the graph");
    assert.equal(declaredArtifacts[0]!.logical_name, "report.md");
  } finally {
    await new Promise<void>((r) => fake.close(() => r()));
  }
});

test("concurrent runs drain their own chip buffer: a later run's provider never clobbers the earlier run's drain", async (context) => {
  // Regression: the recorder used to hold referencesProvider as a singleton
  // instance field set by setReferencesProvider at the start of each run. When
  // two runs overlapped, the later run's setReferencesProvider overwrote the
  // earlier run's provider, so the earlier run's declareWorkspaceArtifact
  // drained the later run's (empty) buffer → report refs=null. Now the
  // provider is passed per-call into declareWorkspaceArtifact, so each run
  // drains its own closure-scoped buffer regardless of what other runs do.
  const dataDir = resolve(process.cwd(), ".tmp", `concurrent-drain-${process.pid}-${Date.now()}`);
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  const store = new SessionStore(dataDir);
  store.setAvailableSkillIds([]);
  await store.load();
  const model = await store.createModel({ apiToken: "test", baseUrl: "https://models.example.test/v1", model: "test", name: "Test" });
  const project = await store.createProject("Concurrent drain");
  const sessionA = await store.createSession(project.id, "Run A", { modelId: model.id });
  const sessionB = await store.createSession(project.id, "Run B", { modelId: model.id });
  const permissionEpochA = store.getSessionPermissionEpoch(sessionA.id)!;
  const permissionEpochB = store.getSessionPermissionEpoch(sessionB.id)!;
  const workspaceRootA = store.workspacePath(sessionA.id);
  const workspaceRootB = store.workspacePath(sessionB.id);
  await mkdir(workspaceRootA, { recursive: true });
  await mkdir(workspaceRootB, { recursive: true });

  // Two independent recorder instances share the same backing store, mirroring
  // the production singleton. Each run owns its own chipMapBuffer + drain
  // closure (exactly what runs/index.ts now wires per-run).
  const recorder = new ProvenanceRecorder(dataDir, store);
  const chipMapA: Array<{ turnId: string; reference: ComposerReference }> = [];
  const claimIdsA: Array<{ turnId: string; claimId: string }> = [];
  const drainA = (turnId?: string) => {
    const drainAll = turnId === undefined;
    const matching = (entry: { turnId: string }): boolean => drainAll || entry.turnId === turnId;
    const references = chipMapA.filter(matching).map((entry) => entry.reference);
    const claimIds = claimIdsA.filter(matching).map((entry) => entry.claimId);
    const keepRefs = chipMapA.filter((entry) => !matching(entry));
    const keepClaims = claimIdsA.filter((entry) => !matching(entry));
    chipMapA.length = 0;
    chipMapA.push(...keepRefs);
    claimIdsA.length = 0;
    claimIdsA.push(...keepClaims);
    return { references, claimIds };
  };
  const chipMapB: Array<{ turnId: string; reference: ComposerReference }> = [];
  const claimIdsB: Array<{ turnId: string; claimId: string }> = [];
  const drainB = (turnId?: string) => {
    const drainAll = turnId === undefined;
    const matching = (entry: { turnId: string }): boolean => drainAll || entry.turnId === turnId;
    const references = chipMapB.filter(matching).map((entry) => entry.reference);
    const claimIds = claimIdsB.filter(matching).map((entry) => entry.claimId);
    const keepRefs = chipMapB.filter((entry) => !matching(entry));
    const keepClaims = claimIdsB.filter((entry) => !matching(entry));
    chipMapB.length = 0;
    chipMapB.push(...keepRefs);
    claimIdsB.length = 0;
    claimIdsB.push(...keepClaims);
    return { references, claimIds };
  };

  // Run A pushes 4 chip references (turnId "runA"), then pauses before draining.
  for (const label of ["a1", "a2", "a3", "a4"]) {
    chipMapA.push({ turnId: "runA", reference: { id: `art-${label}`, kind: "artifact", label } });
  }
  // Run B starts AFTER run A has pushed — under the old singleton design this
  // is the exact window where B's provider would overwrite A's. B pushes its
  // own 3 references under turnId "runB".
  for (const label of ["b1", "b2", "b3"]) {
    chipMapB.push({ turnId: "runB", reference: { id: `art-${label}`, kind: "artifact", label } });
  }

  const runnerA = {
    executeShell: async (request: ShellExecutionRequest): Promise<ShellExecutionResult> => {
      await writeFile(resolve(workspaceRootA, "reportA.md"), "# A\n[a1]\n");
      const timestamp = new Date().toISOString();
      return {
        cgroupMode: "none", createdFiles: ["reportA.md"], environmentRevisionId: SYSTEM_SHELL_ENVIRONMENT_REVISION_ID,
        environmentVariables: { HOME: "/tmp", PATH: "/usr/bin" },
        workspaceSnapshot: await committedWorkspaceSnapshot(new VersionStore(dataDir), request.workspaceRoot),
        executionId: request.executionId, exitCode: 0, finishedAt: timestamp, kernelId: `ephemeral:${request.executionId}`,
        kernelMode: "ephemeral", language: "shell", modifiedFiles: [], networkPolicy: "none", runnerVersion: "test",
        sandbox: "bubblewrap", startedAt: timestamp, stderr: "", stdout: "done\n", workingDirectory: "/workspace",
      } as ShellExecutionResult;
    },
  } as unknown as RunnerClient;
  await recorder.executeShell({
    agentId: "main",
    code: "cat > reportA.md", permissionEpoch: permissionEpochA, runnerClient: runnerA,
    sessionId: sessionA.id, turnId: "runA", workspaceRoot: workspaceRootA,
  });

  // Run A declares its report AFTER B has started/pushed. Per-call provider
  // injection means A drains its own 4-entry buffer, not B's.
  const { version: versionA } = await recorder.declareWorkspaceArtifact({
    name: "reportA.md", path: "reportA.md", referencesProvider: drainA,
    sessionId: sessionA.id, sourcePath: "reportA.md", turnId: "runA", workspaceRoot: workspaceRootA,
  });
  assert.equal(versionA.references?.length, 4, "run A drains its own 4 chip references, not run B's empty buffer");
  assert.deepEqual(
    (versionA.references ?? []).map((r) => r.label).sort(),
    ["a1", "a2", "a3", "a4"],
    "run A's references are its own, not run B's",
  );
  assert.equal(chipMapA.length, 0, "run A's buffer drained");
  assert.equal(chipMapB.length, 3, "run B's buffer is untouched — provider isolation holds");

  // Run B then drains its own buffer onto its own report.
  const runnerB = {
    executeShell: async (request: ShellExecutionRequest): Promise<ShellExecutionResult> => {
      await writeFile(resolve(workspaceRootB, "reportB.md"), "# B\n[b1]\n");
      const timestamp = new Date().toISOString();
      return {
        cgroupMode: "none", createdFiles: ["reportB.md"], environmentRevisionId: SYSTEM_SHELL_ENVIRONMENT_REVISION_ID,
        environmentVariables: { HOME: "/tmp", PATH: "/usr/bin" },
        workspaceSnapshot: await committedWorkspaceSnapshot(new VersionStore(dataDir), request.workspaceRoot),
        executionId: request.executionId, exitCode: 0, finishedAt: timestamp, kernelId: `ephemeral:${request.executionId}`,
        kernelMode: "ephemeral", language: "shell", modifiedFiles: [], networkPolicy: "none", runnerVersion: "test",
        sandbox: "bubblewrap", startedAt: timestamp, stderr: "", stdout: "done\n", workingDirectory: "/workspace",
      } as ShellExecutionResult;
    },
  } as unknown as RunnerClient;
  await recorder.executeShell({
    agentId: "main",
    code: "cat > reportB.md", permissionEpoch: permissionEpochB, runnerClient: runnerB,
    sessionId: sessionB.id, turnId: "runB", workspaceRoot: workspaceRootB,
  });
  const { version: versionB } = await recorder.declareWorkspaceArtifact({
    name: "reportB.md", path: "reportB.md", referencesProvider: drainB,
    sessionId: sessionB.id, sourcePath: "reportB.md", turnId: "runB", workspaceRoot: workspaceRootB,
  });
  assert.equal(versionB.references?.length, 3, "run B drains its own 3 chip references");
  assert.deepEqual(
    (versionB.references ?? []).map((r) => r.label).sort(),
    ["b1", "b2", "b3"],
  );
  assert.equal(chipMapB.length, 0, "run B's buffer drained");
  assert.equal(chipMapA.length, 0, "run A's buffer remains empty (no cross-contamination)");
});

test("a report declare without a referencesProvider degrades gracefully to empty references", async (context) => {
  // The provider is now optional: callers that don't wire a chip accumulator
  // (e.g. non-report paths, or a future caller) get a no-op drain instead of
  // a crash. Verifies the ?? fallback in declareWorkspaceArtifact.
  const dataDir = resolve(process.cwd(), ".tmp", `no-provider-${process.pid}-${Date.now()}`);
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  const store = new SessionStore(dataDir);
  store.setAvailableSkillIds([]);
  await store.load();
  const model = await store.createModel({ apiToken: "test", baseUrl: "https://models.example.test/v1", model: "test", name: "Test" });
  const project = await store.createProject("No provider");
  const session = await store.createSession(project.id, "Brief", { modelId: model.id });
  const permissionEpoch = store.getSessionPermissionEpoch(session.id)!;
  const workspaceRoot = store.workspacePath(session.id);
  await mkdir(workspaceRoot, { recursive: true });

  const recorder = new ProvenanceRecorder(dataDir, store);
  const runnerClient = {
    executeShell: async (request: ShellExecutionRequest): Promise<ShellExecutionResult> => {
      await writeFile(resolve(workspaceRoot, "report.md"), "# Brief\n[ev1]\n");
      const timestamp = new Date().toISOString();
      return {
        cgroupMode: "none", createdFiles: ["report.md"], environmentRevisionId: SYSTEM_SHELL_ENVIRONMENT_REVISION_ID,
        environmentVariables: { HOME: "/tmp", PATH: "/usr/bin" },
        workspaceSnapshot: await committedWorkspaceSnapshot(new VersionStore(dataDir), request.workspaceRoot),
        executionId: request.executionId, exitCode: 0, finishedAt: timestamp, kernelId: `ephemeral:${request.executionId}`,
        kernelMode: "ephemeral", language: "shell", modifiedFiles: [], networkPolicy: "none", runnerVersion: "test",
        sandbox: "bubblewrap", startedAt: timestamp, stderr: "", stdout: "done\n", workingDirectory: "/workspace",
      } as ShellExecutionResult;
    },
  } as unknown as RunnerClient;
  await recorder.executeShell({
    agentId: "main",
    code: "cat > report.md", permissionEpoch, runnerClient, sessionId: session.id, turnId: "t1", workspaceRoot,
  });
  // No referencesProvider passed — drain degrades to empty, no throw.
  const { version } = await recorder.declareWorkspaceArtifact({
    name: "report.md", path: "report.md", sessionId: session.id,
    sourcePath: "report.md", turnId: "t1", workspaceRoot,
  });
  assert.ok(!version.references?.length, "report without a provider carries no chip references and does not throw");
});

test("parentSubagentId threads through executeShell and declareWorkspaceArtifact; absent in main-agent context", async (context) => {
  // Regression guard for the subagent write chain. The Python sidecar
  // builds a child SubTask only when parent_subagent_id is non-null, so this
  // value must survive every hop of the TS passthrough: RecordExecutionOptions
  // → execute* → observeExecution (first call, on execution), AND
  // declareWorkspaceArtifact → observeExecution (second call, on product
  // upsert). The second call was the gap the feat branch missed — products
  // would have hung off a per-execution SubTask instead of the subagent's
  // child. Also assert the main-agent context omits the field entirely (null)
  // so the main path keeps building subtask:<execId>.
  const dataDir = resolve(process.cwd(), ".tmp", `parent-subagent-${process.pid}-${Date.now()}`);
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  const store = new SessionStore(dataDir);
  store.setAvailableSkillIds([]);
  await store.load();
  const model = await store.createModel({ apiToken: "test", baseUrl: "https://models.example.test/v1", model: "test", name: "Test" });
  const project = await store.createProject("Parent subagent passthrough");
  const session = await store.createSession(project.id, "Subagent passthrough", { modelId: model.id });
  const permissionEpoch = store.getSessionPermissionEpoch(session.id)!;
  const workspaceRoot = store.workspacePath(session.id);
  await mkdir(workspaceRoot, { recursive: true });

  const subagentId = "subagent-passthrough-1";
  const writes: Array<Record<string, unknown>> = [];
  const fake = http.createServer((_req, res) => {
    let data = "";
    _req.on("data", (chunk) => { data += chunk; });
    _req.on("end", () => {
      if (_req.url === "/observe/execution") writes.push(JSON.parse(data) as Record<string, unknown>);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "healthy", written: 1 }));
    });
  });
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
  const port = (fake.address() as AddressInfo).port;
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${port}`, token: "t" });
    const sink = new MemoryGraphSink(client, () => true);
    const recorder = new ProvenanceRecorder(dataDir, store, sink);

    const runnerClient = {
      executeShell: async (request: ShellExecutionRequest): Promise<ShellExecutionResult> => {
        await writeFile(resolve(workspaceRoot, "out.csv"), "x\n1\n");
        const timestamp = new Date().toISOString();
        return {
          cgroupMode: "none", createdFiles: ["out.csv"], environmentRevisionId: SYSTEM_SHELL_ENVIRONMENT_REVISION_ID,
          environmentVariables: { HOME: "/tmp", PATH: "/usr/bin" },
          workspaceSnapshot: await committedWorkspaceSnapshot(new VersionStore(dataDir), request.workspaceRoot),
          executionId: request.executionId, exitCode: 0, finishedAt: timestamp, kernelId: `ephemeral:${request.executionId}`,
          kernelMode: "ephemeral", language: "shell", modifiedFiles: [], networkPolicy: "none", runnerVersion: "test",
          sandbox: "bubblewrap", startedAt: timestamp, stderr: "", stdout: "ok\n", workingDirectory: "/workspace",
        } as ShellExecutionResult;
      },
    } as unknown as RunnerClient;

    // --- Subagent context: parentSubagentId set. Must land on BOTH calls. ---
    await recorder.executeShell({
      agentId: `subagent:${subagentId}`,
      code: "echo ok", permissionEpoch, runnerClient,
      parentSubagentId: subagentId,
      sessionId: session.id, turnId: "turn-sub", workspaceRoot,
    });
    await recorder.declareWorkspaceArtifact({
      name: "out.csv", path: "out.csv", parentSubagentId: subagentId,
      sessionId: session.id, sourcePath: "out.csv", turnId: "turn-sub", workspaceRoot,
    });
    for (let i = 0; i < 50 && writes.length < 2; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(writes.length, 2, "two observeExecution calls: execution + product declare");
    assert.equal(
      writes[0]!.parent_subagent_id, subagentId,
      "first observeExecution (execution) carries parentSubagentId",
    );
    assert.equal(
      writes[1]!.parent_subagent_id, subagentId,
      "second observeExecution (declareWorkspaceArtifact) carries parentSubagentId — the feat gap",
    );

    // --- Main-agent context: parentSubagentId absent. Must be null on both
    // calls so the Python sidecar builds the unchanged subtask:<execId> shell. ---
    writes.length = 0;
    const mainRunner = {
      executeShell: async (request: ShellExecutionRequest): Promise<ShellExecutionResult> => {
        await writeFile(resolve(workspaceRoot, "out2.csv"), "y\n2\n");
        const timestamp = new Date().toISOString();
        return {
          cgroupMode: "none", createdFiles: ["out2.csv"], environmentRevisionId: SYSTEM_SHELL_ENVIRONMENT_REVISION_ID,
          environmentVariables: { HOME: "/tmp", PATH: "/usr/bin" },
          workspaceSnapshot: await committedWorkspaceSnapshot(new VersionStore(dataDir), request.workspaceRoot),
          executionId: request.executionId, exitCode: 0, finishedAt: timestamp, kernelId: `ephemeral:${request.executionId}`,
          kernelMode: "ephemeral", language: "shell", modifiedFiles: [], networkPolicy: "none", runnerVersion: "test",
          sandbox: "bubblewrap", startedAt: timestamp, stderr: "", stdout: "ok\n", workingDirectory: "/workspace",
        } as ShellExecutionResult;
      },
    } as unknown as RunnerClient;
    await recorder.executeShell({
      agentId: "main",
      code: "echo ok", permissionEpoch, runnerClient: mainRunner,
      sessionId: session.id, turnId: "turn-main", workspaceRoot,
    });
    await recorder.declareWorkspaceArtifact({
      name: "out2.csv", path: "out2.csv",
      sessionId: session.id, sourcePath: "out2.csv", turnId: "turn-main", workspaceRoot,
    });
    for (let i = 0; i < 50 && writes.length < 2; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(writes.length, 2, "main-agent: two observeExecution calls");
    assert.equal(writes[0]!.parent_subagent_id, null, "main-agent execution: parentSubagentId null (unchanged path)");
    assert.equal(writes[1]!.parent_subagent_id, null, "main-agent product declare: parentSubagentId null (unchanged path)");
  } finally {
    await new Promise<void>((r) => fake.close(() => r()));
  }
});

test("a repeated settled shell receipt leaves execution-runs bytes, inode and timestamps untouched", async context => {
  const dataDir = resolve(process.cwd(), ".tmp", `settled-shell-receipt-${process.pid}-${Date.now()}`);
  const store = new SessionStore(dataDir);
  store.setAvailableSkillIds([]);
  await store.load();
  context.after(async () => { await store.shellExecutions.close(); await rm(dataDir, { force: true, recursive: true }); });
  const model = await store.createModel({ apiToken: "test", baseUrl: "https://models.example.test/v1", model: "test", name: "Test" });
  const project = await store.createProject("Settled shell receipt");
  const session = await store.createSession(project.id, "Receipt", { modelId: model.id });
  const permissionEpoch = store.getSessionPermissionEpoch(session.id)!;
  const workspaceRoot = store.workspacePath(session.id);
  await mkdir(workspaceRoot, { recursive: true });
  const timestamp = new Date().toISOString();
  const contextFor = (executionId: string, toolCallId: string) => ({
    agentId: "main", code: "echo done", executionId, sessionId: session.id, turnId: "turn-1",
    toolCallId, runnerId: "runner-1", workspaceRoot, permissionEpoch,
  });
  const resultFor = (executionId: string) => ({
    cgroupMode: "none", createdFiles: [], modifiedFiles: [],
    environmentRevisionId: SYSTEM_SHELL_ENVIRONMENT_REVISION_ID, environmentVariables: { LANG: "C.UTF-8" },
    executionId, exitCode: 0, finishedAt: timestamp, startedAt: timestamp, kernelId: `ephemeral:${executionId}`,
    kernelMode: "ephemeral", language: "shell", networkPolicy: "none", runnerVersion: "test",
    sandbox: "bubblewrap", stdout: "done\n", stderr: "", workingDirectory: "/workspace",
  } as ShellExecutionResult);
  // No environment is named, so the recorder never calls the Runner.
  const reader = {
    async listEnvironments() { throw new Error("unexpected environment fetch"); },
    async listEnvironmentRevisions() { throw new Error("unexpected environment fetch"); },
    async environmentSnapshot() { throw new Error("unexpected environment fetch"); },
  };
  const recorder = new ProvenanceRecorder(dataDir, store);
  await recorder.commitExistingShellExecutionResult(contextFor("execution-1", "tool-call-1"), resultFor("execution-1"), reader);
  const ledger = resolve(dataDir, "execution-runs", `${session.id}.json`);
  const before = await stat(ledger);
  const beforeBytes = await readFile(ledger);
  // A retry with the same immutable receipt must not replace the ledger: the
  // bytes, inode, mtime and ctime all have to stay exactly as committed.
  await new ProvenanceRecorder(dataDir, store)
    .commitExistingShellExecutionResult(contextFor("execution-1", "tool-call-1"), resultFor("execution-1"), reader);
  const after = await stat(ledger);
  assert.deepEqual(await readFile(ledger), beforeBytes, "a duplicate append must not alter the ledger bytes");
  assert.equal(after.ino, before.ino, "a duplicate append must not replace the ledger file");
  assert.equal(after.mtimeMs, before.mtimeMs, "a duplicate append must not move the ledger mtime");
  assert.equal(after.ctimeMs, before.ctimeMs, "a duplicate append must not move the ledger ctime");
  // Control: a genuinely new run in the same session still lands on disk.
  await recorder.commitExistingShellExecutionResult(contextFor("execution-2", "tool-call-2"), resultFor("execution-2"), reader);
  const grown = await stat(ledger);
  assert.notEqual(grown.ino, before.ino, "a new run must still write the ledger");
  assert.deepEqual((await store.listExecutionRuns(session.id)).map(run => run.id).sort(), ["execution-1", "execution-2"]);
});

test("a declare result discloses the Session whose Artifact chain it continued", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `continued-from-${process.pid}-${Date.now()}`);
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  const store = new SessionStore(dataDir);
  store.setAvailableSkillIds([]);
  await store.load();
  const project = await store.createProject("Continuation disclosure");
  const first = await store.createSession(project.id, "Report writer", {}, {}, { allowUnconfiguredModel: true });
  const second = await store.createSession(project.id, "Run log", {}, {}, { allowUnconfiguredModel: true });
  const recorder = new ProvenanceRecorder(dataDir, store);
  const workspaceRoot = store.workspacePath(second.id);
  await mkdir(workspaceRoot, { recursive: true });
  await writeFile(resolve(workspaceRoot, "report.md"), "# First\n", "utf8");
  const declare = (sessionId: string, extra: { artifactId?: string; baseVersionId?: string } = {}) =>
    recorder.declareWorkspaceArtifact({
      ...extra, name: "report.md", path: "report.md", sessionId, sourcePath: "report.md", workspaceRoot,
    });

  const own = await declare(first.id);
  assert.equal(own.version.version, 1);
  assert.equal(own.continuedFrom, undefined, "a chain's own first version is not a continuation");

  // Only the path, from another Session: refused, with the identity the model
  // needs to answer the conflict in the same turn.
  await assert.rejects(declare(second.id), /ARTIFACT_SESSION_CONFLICT/);

  // The deliberate continuation reports where the chain came from, so the
  // model can say "v2 of the report started in ..." instead of presenting it
  // as its own first product. Change the bytes first: an explicit republish of
  // unchanged content is now a no-op that returns the newest version.
  await writeFile(resolve(workspaceRoot, "report.md"), "# Revised\n", "utf8");
  const continued = await declare(second.id, { artifactId: own.artifact.id, baseVersionId: own.version.id });
  assert.deepEqual(continued.continuedFrom, {
    sessionId: first.id,
    sessionTitle: "Report writer",
    version: 1,
  });
  assert.equal(continued.version.version, 2);
  assert.equal(continued.artifact.createdInSessionId, first.id);
});
