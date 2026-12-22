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
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

import type { RunnerClient } from "@sciencediscovery/executor";
import type {
  ArtifactDerivation,
  EnvironmentRevision,
  ExecutionRun,
  ShellExecutionResult,
  WorkspaceFileRevision,
} from "@sciencediscovery/schema";
import {
  prepareShellExecutionContext,
  ProvenanceRecorder,
  type ProvenanceStore,
  type ShellExecutionContext,
} from "./recorder.js";

const timestamp = "2026-10-20T01:00:00.000Z";
const TOKEN = "github_pat_11SENTINEL0readOnlyToken0123456789";

function storeFixture() {
  const runs = new Map<string, ExecutionRun>();
  const store: ProvenanceStore = {
    async appendExecutionRun(run) { runs.set(run.id, structuredClone(run)); },
    async listExecutionRuns() { return [...runs.values()]; },
    async appendArtifactDerivations(_sessionId: string, additions: ArtifactDerivation[]) { void additions; },
    async listArtifactDerivations() { return [] as ArtifactDerivation[]; },
    async recordWorkspaceFileRevisions(sessionId: string, inputs) {
      return inputs.map((input) => ({ ...input, id: `${input.executionRunId}:${input.path}:${sessionId}`,
        sessionId, artifactVersionIds: [], createdAt: timestamp, fileId: input.path, projectId: "project" })) as WorkspaceFileRevision[];
    },
    async recordWorkspaceFileRevision(sessionId: string, input) {
      return (await store.recordWorkspaceFileRevisions(sessionId, [input]))[0]!;
    },
    listArtifacts() { return []; },
    listArtifactVersions() { return []; },
    listEnvironmentRevisions() { return [] as EnvironmentRevision[]; },
    async replaceScientificEnvironmentCatalog() {},
    async createArtifactVersion() { throw new Error("implicit artifact creation is forbidden"); },
    updateArtifactVersionReferences() { throw new Error("unexpected artifact mutation"); },
  };
  return { store, runs };
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "github-token-recorder-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceRoot = join(root, "workspace");
  await mkdir(workspaceRoot);
  const catalog = storeFixture();
  const context: ShellExecutionContext = {
    agentId: "main", code: "echo done", executionId: "execution-1", sessionId: "session-1",
    turnId: "turn-1", toolCallId: "tool-call-1", runnerId: "local", workspaceRoot,
    permissionEpoch: { id: "epoch-1", createdAt: timestamp, environmentRevisionId: "system-shell-bwrap-v1",
      mounts: [], networkPolicy: "none", reason: "test", secretRefs: [], sessionId: "session-1" },
  };
  const result: ShellExecutionResult = {
    cgroupMode: "none", createdFiles: [], modifiedFiles: [], environmentRevisionId: "system-shell-bwrap-v1",
    environmentVariables: { LANG: "C.UTF-8", HOME: "/home/sandbox", GH_TOKEN: TOKEN },
    executionId: context.executionId, exitCode: 0, finishedAt: timestamp, startedAt: timestamp,
    kernelId: `ephemeral:${context.executionId}`, kernelMode: "ephemeral", language: "shell",
    networkPolicy: "none", runnerVersion: "test", sandbox: "bubblewrap", stdout: "done\n", stderr: "",
    workingDirectory: "/workspace",
  };
  // This dependency exposes no computation/dispatch capability at all.
  const reader = {
    async listEnvironments() { throw new Error("unexpected environment fetch"); },
    async listEnvironmentRevisions() { throw new Error("unexpected environment fetch"); },
    async environmentSnapshot() { throw new Error("unexpected environment fetch"); },
  };
  return { root, context, result, reader, ...catalog, recorder: new ProvenanceRecorder(root, catalog.store) };
}

test("shell execution forwards the GitHub read token to the Runner but strips it from the persisted context", async (t) => {
  const f = await fixture(t);
  let dispatched: Record<string, unknown> | undefined;
  const runner = { ...f.reader, async health() { return { sandbox: "bubblewrap" }; },
    async executeShell(request: Record<string, unknown>) { dispatched = request; return f.result; } } as unknown as RunnerClient;
  await f.recorder.executeShell({ ...f.context, runnerClient: runner, githubReadToken: TOKEN });
  assert.equal(dispatched?.githubReadToken, TOKEN, "the one-execution request carries the token to the Runner");
  const run = f.runs.get(f.context.executionId)!;
  assert.ok(!JSON.stringify(run).includes(TOKEN), "the recorded run must never contain the token");

  const prepared = prepareShellExecutionContext({ ...f.context, runnerClient: f.reader as unknown as RunnerClient,
    githubReadToken: TOKEN });
  assert.deepEqual(JSON.parse(JSON.stringify(prepared)), f.context);
  assert.equal("githubReadToken" in prepared, false, "the restart-safe context does not carry the token");
});

test("an execution without a token sends no githubReadToken field to the Runner", async (t) => {
  const f = await fixture(t);
  let dispatched: Record<string, unknown> | undefined;
  const runner = { ...f.reader, async health() { return { sandbox: "bubblewrap" }; },
    async executeShell(request: Record<string, unknown>) { dispatched = request; return f.result; } } as unknown as RunnerClient;
  await f.recorder.executeShell({ ...f.context, runnerClient: runner });
  assert.equal(Object.hasOwn(dispatched!, "githubReadToken"), false, "absent rather than an empty field");
});

test("a recorded shell run never persists the GitHub token in output, env snapshot or returned result", async (t) => {
  const f = await fixture(t);
  const leaked = {
    ...f.result,
    stdout: `echo ${TOKEN}\n`,
    stderr: `warn ${TOKEN}\n`,
    environmentVariables: { LANG: "C.UTF-8", HOME: "/home/sandbox", GH_TOKEN: TOKEN },
  };
  const runner = { ...f.reader, async health() { return { sandbox: "bubblewrap" }; },
    async executeShell() { return leaked; } } as unknown as RunnerClient;
  const result = await f.recorder.executeShell({ ...f.context, runnerClient: runner, githubReadToken: TOKEN });
  assert.ok(!JSON.stringify(result).includes(TOKEN), "the returned result carries no token");
  assert.equal(result.stdout, "echo [REDACTED]\n");
  assert.equal(result.stderr, "warn [REDACTED]\n");
  assert.equal(result.environmentVariables.GH_TOKEN, "[REDACTED]");

  const run = f.runs.get(f.context.executionId)!;
  assert.equal(await f.recorder.cas.read(run.stdout.hash).then((value) => value.toString("utf8")), "echo [REDACTED]\n");
  assert.equal(await f.recorder.cas.read(run.stderr.hash).then((value) => value.toString("utf8")), "warn [REDACTED]\n");
  assert.ok(run.envSnapshot, "the environment snapshot is recorded");
  const snapshot = JSON.parse(await f.recorder.cas.read(run.envSnapshot!.hash).then((value) => value.toString("utf8"))) as Record<string, string>;
  assert.equal(snapshot.GH_TOKEN, "[REDACTED]");
  assert.equal(snapshot.LANG, "C.UTF-8");
  assert.ok(!JSON.stringify(snapshot).includes(TOKEN));
});

test("recovered shell results redact GitHub credential environment keys without knowing the token", async (t) => {
  const f = await fixture(t);
  const recovered = {
    ...f.result,
    environmentVariables: { LANG: "C.UTF-8", HOME: "/home/sandbox", GH_TOKEN: "unknown-value-from-old-run" },
  };
  await f.recorder.commitExistingShellExecutionResult(f.context, recovered, f.reader as never);
  const run = f.runs.get(f.context.executionId)!;
  const snapshot = JSON.parse(await f.recorder.cas.read(run.envSnapshot!.hash).then((value) => value.toString("utf8"))) as Record<string, string>;
  assert.equal(snapshot.GH_TOKEN, "[REDACTED]");
  assert.equal(snapshot.HOME, "/home/sandbox");
});
