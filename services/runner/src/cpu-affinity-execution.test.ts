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
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64", "sandbox:bubblewrap"] });
import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import { resolve } from "node:path";
import type { TestContext } from "node:test";

import type { PermissionEpoch } from "@sciencediscovery/schema";

import { currentCpuCapacity, formatCpuIdList } from "./cpu-affinity.js";
import { executeShell } from "./executor.js";
import { SessionEnvProfileStore } from "./session-env-profile.js";
import { ShellSessionManager } from "./shell-session-manager.js";

const BWRAP_PATH = process.env.SCIENCE_AGENT_BWRAP_PATH?.trim() || "bwrap";

function epoch(): PermissionEpoch {
  return {
    createdAt: new Date().toISOString(),
    environmentRevisionId: "rev-python",
    id: "epoch-test",
    mounts: [{ mode: "read-write", source: "workspace" }],
    networkPolicy: "none",
    reason: "test",
    secretRefs: [],
    sessionId: "session-test",
  };
}

async function fixture(context: TestContext) {
  const dataDir = resolve(process.cwd(), ".tmp", `cpu-affinity-${process.pid}-${Date.now()}-${Math.random()}`);
  const workspaceRoot = resolve(dataDir, "projects", "project", "sessions", "session", "workspace");
  await mkdir(workspaceRoot, { recursive: true });
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  const config = { bwrapPath: BWRAP_PATH, dataDir, execTimeoutMs: 60_000, maxOutputBytes: 1_000_000, maxWorkspaceBytes: 10_737_418_240 };
  return { config, dataDir, workspaceRoot };
}

/** Read the sandbox's effective CPU mask through the kernel status file. */
const MASK_CODE = "nproc; grep '^Cpus_allowed_list:' /proc/self/status";

function reportedMask(stdout: string): string {
  const line = stdout.split("\n").find((candidate) => candidate.startsWith("Cpus_allowed_list:"));
  assert.ok(line, stdout);
  return line.slice("Cpus_allowed_list:".length).trim();
}

test("count mode runs an execution on the first N allowed cores", async (context) => {
  const { config, workspaceRoot } = await fixture(context);
  const capacity = await currentCpuCapacity();
  const expected = formatCpuIdList(capacity.allowedCpuIds.slice(0, 2));
  const result = await executeShell(config, {
    agentId: "main",
    code: MASK_CODE,
    executionId: "cpu-count",
    maxCpuCores: 2,
    permissionEpoch: epoch(),
    workspaceRoot,
  });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.assignedCpuCores, 2);
  assert.equal(result.cpuAffinity, expected);
  assert.match(result.stdout, /^2$/m);
  assert.equal(reportedMask(result.stdout), expected);
});

test("list mode binds exactly the requested allowed cores, not just the first ones", async (context) => {
  const { config, workspaceRoot } = await fixture(context);
  const capacity = await currentCpuCapacity();
  const chosen = capacity.allowedCpuIds[capacity.allowedCpuIds.length - 1]!;
  const result = await executeShell(config, {
    agentId: "main",
    code: MASK_CODE,
    executionId: "cpu-list",
    cpuCoreIds: [chosen],
    permissionEpoch: epoch(),
    workspaceRoot,
  });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.assignedCpuCores, 1);
  assert.equal(result.cpuAffinity, String(chosen));
  assert.match(result.stdout, /^1$/m);
  assert.equal(reportedMask(result.stdout), String(chosen));
});

test("Runner configured defaults apply when the request omits CPU fields", async (context) => {
  const { config, workspaceRoot } = await fixture(context);
  const result = await executeShell({ ...config, maxCpuCores: 2 }, {
    agentId: "main",
    code: MASK_CODE,
    executionId: "cpu-default",
    permissionEpoch: epoch(),
    workspaceRoot,
  });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.assignedCpuCores, 2);
  assert.match(result.stdout, /^2$/m);
});

test("request 0 and an empty list override a configured default and stay unrestricted", async (context) => {
  const { config, workspaceRoot } = await fixture(context);
  const result = await executeShell({ ...config, maxCpuCores: 2 }, {
    agentId: "main",
    code: MASK_CODE,
    executionId: "cpu-unlimited",
    maxCpuCores: 0,
    cpuCoreIds: [],
    permissionEpoch: epoch(),
    workspaceRoot,
  });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.assignedCpuCores, undefined);
  assert.equal(result.cpuAffinity, undefined);
});

test("over-limit and disallowed core requests fail before spawning", async (context) => {
  const { config, workspaceRoot } = await fixture(context);
  await assert.rejects(executeShell(config, {
    agentId: "main", code: "true", executionId: "cpu-too-many", maxCpuCores: 100_000,
    permissionEpoch: epoch(), workspaceRoot,
  }), /exceeds the Runner's .* available cores/);
  await assert.rejects(executeShell(config, {
    agentId: "main", code: "true", executionId: "cpu-bad-id", cpuCoreIds: [100_000],
    permissionEpoch: epoch(), workspaceRoot,
  }), /CPU core 100000 is not available/);
  await assert.rejects(executeShell(config, {
    agentId: "main", code: "true", executionId: "cpu-both", maxCpuCores: 1, cpuCoreIds: [0],
    permissionEpoch: epoch(), workspaceRoot,
  }), /either maxCpuCores or cpuCoreIds/);
});

test("persistent shell sessions apply affinity and rebuild when it changes", async (context) => {
  const { config, workspaceRoot } = await fixture(context);
  const profiles = new SessionEnvProfileStore();
  const manager = new ShellSessionManager({ ...config, idleTimeoutMs: 0 }, profiles);
  context.after(() => manager.close());
  const first = await manager.execute({
    agentId: "main",
    code: MASK_CODE,
    executionId: "shell-cpu-one",
    kernelMode: "persistent",
    maxCpuCores: 2,
    permissionEpoch: epoch(),
    workspaceRoot,
  });
  assert.equal(first.exitCode, 0, first.stderr);
  assert.equal(first.assignedCpuCores, 2);
  assert.match(first.stdout, /^2$/m);
  const firstAffinity = first.cpuAffinity!;
  const capacity = await currentCpuCapacity();
  const chosen = capacity.allowedCpuIds[capacity.allowedCpuIds.length - 1]!;
  const second = await manager.execute({
    agentId: "main",
    code: MASK_CODE,
    executionId: "shell-cpu-two",
    kernelMode: "persistent",
    cpuCoreIds: [chosen],
    permissionEpoch: epoch(),
    workspaceRoot,
  });
  assert.equal(second.exitCode, 0, second.stderr);
  assert.equal(second.assignedCpuCores, 1);
  assert.equal(second.cpuAffinity, String(chosen));
  assert.notEqual(second.kernelId, first.kernelId);
  assert.notEqual(firstAffinity, formatCpuIdList([chosen]));
});
