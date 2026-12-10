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
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";

import type { PermissionEpoch } from "@sciencediscovery/schema";

import { EgressGatewayRegistry } from "./egress-gateway.js";
import { executeShell, workspaceLimitFor } from "./executor.js";

// #2279: a workspace over its quota refused every execution before the command
// ran, including the one that would have removed the oversized file. Nothing
// could then run there until a person raised the quota or switched it off.
const QUOTA = 1_000;
const OVERSIZED = 100_000;

function epoch(): PermissionEpoch {
  return {
    createdAt: new Date().toISOString(),
    environmentRevisionId: "rev-quota",
    id: "epoch-quota",
    mounts: [{ mode: "read-write", source: "workspace" }],
    networkPolicy: "none",
    reason: "test",
    secretRefs: [],
    sessionId: "session-quota",
  };
}

/** The none provider fails closed even for the "none" network policy, so every run needs a real registry. */
function gatewaysFor(context: TestContext, dataDir: string): EgressGatewayRegistry {
  const gateways = new EgressGatewayRegistry(dataDir, () => undefined);
  context.after(() => gateways.close());
  return gateways;
}

async function fixture(context: TestContext): Promise<{ dataDir: string; workspaceRoot: string }> {
  const dataDir = await mkdtemp(resolve(tmpdir(), "sd-quota-recovery-"));
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  const workspaceRoot = resolve(dataDir, "projects", "project", "sessions", "session", "workspace");
  await mkdir(workspaceRoot, { recursive: true });
  return { dataDir, workspaceRoot };
}

/** A workspace that is already over `QUOTA`, as a failed execution leaves it. */
async function oversizedWorkspace(context: TestContext): Promise<{ dataDir: string; workspaceRoot: string }> {
  const paths = await fixture(context);
  await writeFile(join(paths.workspaceRoot, "big.bin"), Buffer.alloc(OVERSIZED, 1));
  return paths;
}

function config(dataDir: string) {
  return {
    bwrapPath: "unused", dataDir, execTimeoutMs: 30_000, maxOutputBytes: 1_000_000, maxWorkspaceBytes: 0,
    sandboxProvider: "none" as const,
  };
}

function shell(context: TestContext, paths: { dataDir: string; workspaceRoot: string }, code: string) {
  return executeShell(config(paths.dataDir), {
    agentId: "main", code, executionId: "quota-recovery", maxWorkspaceBytes: QUOTA, permissionEpoch: epoch(),
    workspaceRoot: paths.workspaceRoot,
  }, undefined, undefined, gatewaysFor(context, paths.dataDir));
}

test("a workspace within its quota is admitted with the quota as its limit", async (context) => {
  const paths = await fixture(context);
  await writeFile(join(paths.workspaceRoot, "note.txt"), "abc");
  assert.deepEqual(await workspaceLimitFor(paths.workspaceRoot, QUOTA), { ceiling: QUOTA, recovery: false });
  // No quota means no limit to recover from.
  assert.deepEqual(await workspaceLimitFor(paths.workspaceRoot, 0), { ceiling: 0, recovery: false });
});

test("a workspace over its quota is admitted with its current size as its limit", async (context) => {
  const paths = await oversizedWorkspace(context);
  assert.deepEqual(await workspaceLimitFor(paths.workspaceRoot, QUOTA), { ceiling: OVERSIZED, recovery: true });
});

test("an over-quota workspace can be cleaned up from inside an execution", async (context) => {
  const paths = await oversizedWorkspace(context);
  // This used to be refused before the command ran, so the oversized file stayed.
  const cleanup = await shell(context, paths, "rm -f big.bin");
  assert.equal(cleanup.exitCode, 0, cleanup.stderr);
  assert.equal(existsSync(join(paths.workspaceRoot, "big.bin")), false);
});

test("an execution in an over-quota workspace may inspect it without shrinking it", async (context) => {
  const paths = await oversizedWorkspace(context);
  // A recovery execution is not required to free space on every run: finding out
  // what takes the space comes first.
  const inspection = await shell(context, paths, "ls big.bin; wc -c < big.bin | tr -d ' '");
  assert.equal(inspection.exitCode, 0, inspection.stderr);
  assert.equal(inspection.stdout, `big.bin\n${OVERSIZED}\n`);
  assert.equal(existsSync(join(paths.workspaceRoot, "big.bin")), true);
});

test("an execution in an over-quota workspace cannot grow it", async (context) => {
  const paths = await oversizedWorkspace(context);
  await assert.rejects(shell(context, paths, "cp big.bin copy.bin"),
    /Workspace grew beyond its 100000 byte starting size during the execution/u);
  // The refusal says what to do about it, and that still works.
  const cleanup = await shell(context, paths, "rm -f copy.bin big.bin");
  assert.equal(cleanup.exitCode, 0, cleanup.stderr);
});

test("a workspace that grows past its quota during an execution still fails that execution", async (context) => {
  const paths = await fixture(context);
  await assert.rejects(shell(context, paths, "head -c 100000 /dev/zero > big.bin"),
    /Workspace exceeds the 1000 byte execution quota/u);
});
