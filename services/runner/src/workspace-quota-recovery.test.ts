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
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "arch:amd64", "arch:arm64", "sandbox:bubblewrap"] });
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";

import type { PermissionEpoch } from "@sciencediscovery/schema";

import { EgressGatewayRegistry } from "./egress-gateway.js";
import { executeShell, workspaceLimitFor, workspaceUsageBytes } from "./executor.js";
import { SessionEnvProfileStore } from "./session-env-profile.js";
import { ShellSessionManager } from "./shell-session-manager.js";

// #2279: a workspace over its quota refused every execution before its command
// ran, including the one that would have removed the oversized file. Nothing
// could then run there until a person raised the quota or switched it off.
//
// It is now admitted as a recovery execution. Such an execution may remove
// content but may not leave the workspace larger than it was when the workspace
// first went over its quota, a size the Runner remembers. Otherwise every
// refused attempt to add content would raise the size the next one starts from.
const QUOTA = 1_000;
const OVERSIZED = 100_000;
const ALLOWED = /Workspace is above the 100000 bytes an execution may leave in a workspace that is over its quota/u;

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

function config(dataDir: string, sandboxProvider: "none" | "seatbelt" | "bubblewrap" = "none") {
  return {
    bwrapPath: process.env.SCIENCE_AGENT_BWRAP_PATH?.trim() || "bwrap", dataDir, execTimeoutMs: 30_000,
    maxOutputBytes: 1_000_000, maxWorkspaceBytes: 0, sandboxProvider, seatbeltPath: "/usr/bin/sandbox-exec",
  };
}

function shell(context: TestContext, paths: { dataDir: string; workspaceRoot: string }, code: string, signal?: AbortSignal) {
  return executeShell(config(paths.dataDir), {
    agentId: "main", code, executionId: "quota-recovery", maxWorkspaceBytes: QUOTA, permissionEpoch: epoch(),
    workspaceRoot: paths.workspaceRoot,
  }, signal, undefined, gatewaysFor(context, paths.dataDir));
}

/** The files in a workspace, as the Runner sees them when it applies the quota. */
async function files(paths: { workspaceRoot: string }): Promise<string[]> {
  const names: string[] = [];
  for (const entry of await readdir(paths.workspaceRoot)) {
    if ((await stat(join(paths.workspaceRoot, entry))).isFile()) names.push(entry);
  }
  return names.toSorted();
}

/**
 * Where the Runner remembered the size of a workspace, and what it remembered.
 * It has that once the workspace has been over its quota.
 */
async function rememberedSize(paths: { dataDir: string; workspaceRoot: string }): Promise<{ file: string; ceiling: number }> {
  const directory = join(paths.dataDir, "runner-runtime", "workspace-quota");
  const [name, ...others] = await readdir(directory);
  assert.ok(name, "the Runner has not remembered a size");
  // A write which did not finish must not leave a second file beside it.
  assert.deepEqual(others, []);
  const file = join(directory, name);
  return { file, ceiling: (JSON.parse(await readFile(file, "utf8")) as { ceiling: number }).ceiling };
}

test("a workspace within its quota is admitted with the quota as its limit", async (context) => {
  const paths = await fixture(context);
  await writeFile(join(paths.workspaceRoot, "note.txt"), "abc");
  assert.deepEqual(await workspaceLimitFor(paths.dataDir, paths.workspaceRoot, QUOTA),
    { ceiling: QUOTA, recovery: false, whileRunning: QUOTA, paths: new Set() });
  // No quota means no limit to recover from.
  assert.deepEqual(await workspaceLimitFor(paths.dataDir, paths.workspaceRoot, 0),
    { ceiling: 0, recovery: false, whileRunning: 0, paths: new Set() });
});

test("a workspace over its quota is admitted with its current size as its limit", async (context) => {
  const paths = await oversizedWorkspace(context);
  assert.deepEqual(await workspaceLimitFor(paths.dataDir, paths.workspaceRoot, QUOTA),
    { ceiling: OVERSIZED, recovery: true, whileRunning: OVERSIZED, paths: new Set(["big.bin"]) });
});

test("an over-quota workspace can be cleaned up from inside an execution", async (context) => {
  const paths = await oversizedWorkspace(context);
  // This used to be refused before the command ran, so the oversized file stayed.
  const cleanup = await shell(context, paths, "rm -f big.bin");
  assert.equal(cleanup.exitCode, 0, cleanup.stderr);
  assert.equal(existsSync(join(paths.workspaceRoot, "big.bin")), false);
  // Back within its quota, the workspace is admitted like any other.
  assert.equal((await workspaceLimitFor(paths.dataDir, paths.workspaceRoot, QUOTA)).recovery, false);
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
  await assert.rejects(shell(context, paths, "cp big.bin copy.bin"), ALLOWED);
  // The copy was removed again, so the workspace is exactly as large as before.
  assert.deepEqual(await files(paths), ["big.bin"]);
  assert.equal(await workspaceUsageBytes(paths.workspaceRoot), OVERSIZED);
});

test("repeated attempts to grow an over-quota workspace never leave it larger than it was", async (context) => {
  const paths = await oversizedWorkspace(context);
  // Each attempt starts from the same size. A refused attempt used to leave its
  // copy behind, and the next one was then admitted with that larger size.
  for (const name of ["copy1.bin", "copy2.bin"]) {
    await assert.rejects(shell(context, paths, `cp big.bin ${name}`), ALLOWED);
    assert.equal(await workspaceUsageBytes(paths.workspaceRoot), OVERSIZED, `${name} stayed behind`);
  }
  assert.deepEqual(await files(paths), ["big.bin"]);
});

test("when an execution makes an existing file larger, the workspace accepts no execution until the excess is removed", async (context) => {
  const paths = await oversizedWorkspace(context);
  await assert.rejects(shell(context, paths, "head -c 50000 /dev/zero >> big.bin"), ALLOWED);
  // The Runner has no copy of the file's earlier content, so the appended bytes
  // stay. The workspace is then above the size an execution may leave, and no
  // execution starts in it until the excess is gone.
  assert.equal(await workspaceUsageBytes(paths.workspaceRoot), OVERSIZED * 1.5);
  await assert.rejects(shell(context, paths, "ls"),
    /An earlier execution left the workspace larger than the 100000 bytes allowed there/u);
  await writeFile(join(paths.workspaceRoot, "big.bin"), Buffer.alloc(OVERSIZED, 1));
  assert.equal((await shell(context, paths, "ls big.bin")).exitCode, 0);
});

test("the remembered size does not rise when the workspace grows outside an execution", async (context) => {
  const paths = await oversizedWorkspace(context);
  assert.equal((await workspaceLimitFor(paths.dataDir, paths.workspaceRoot, QUOTA)).recovery, true);
  // Something other than an execution adds content. The next execution is
  // admitted only once the workspace is back at the remembered size.
  await writeFile(join(paths.workspaceRoot, "extra.bin"), Buffer.alloc(OVERSIZED / 2, 1));
  await assert.rejects(shell(context, paths, "ls"),
    /An earlier execution left the workspace larger than the 100000 bytes allowed there/u);
  await rm(join(paths.workspaceRoot, "extra.bin"));
  assert.equal((await shell(context, paths, "ls big.bin")).exitCode, 0);
});

test("a remembered size which cannot be read is treated as none", async (context) => {
  const paths = await oversizedWorkspace(context);
  await workspaceLimitFor(paths.dataDir, paths.workspaceRoot, QUOTA);
  const { file } = await rememberedSize(paths);
  // An empty file is what a write leaves when it stops before its content, and
  // a cut-short one is what it leaves when it stops within it. Neither could be
  // read, so no execution started in the workspace, not even the cleanup.
  for (const content of ["", '{"ceiling":1000', "null"]) {
    await writeFile(file, content);
    // Admitted as if no size was remembered, with the current size as its limit.
    assert.deepEqual(await workspaceLimitFor(paths.dataDir, paths.workspaceRoot, QUOTA),
      { ceiling: OVERSIZED, recovery: true, whileRunning: OVERSIZED, paths: new Set(["big.bin"]) });
    // The Runner has then written the size whole again.
    assert.equal((await rememberedSize(paths)).ceiling, OVERSIZED);
  }
  // So an execution still runs there, including the one that cleans it up.
  await writeFile(file, "");
  assert.equal((await shell(context, paths, "rm -f big.bin")).exitCode, 0);
});

test("a recovery execution that is stopped keeps nothing it created", async (context) => {
  const paths = await oversizedWorkspace(context);
  const controller = new AbortController();
  const running = shell(context, paths, "cp big.bin copy.bin && sleep 30", controller.signal);
  for (let waited = 0; !existsSync(join(paths.workspaceRoot, "copy.bin")) && waited < 10_000; waited += 10) {
    await new Promise((done) => setTimeout(done, 10));
  }
  controller.abort();
  await assert.rejects(running);
  assert.deepEqual(await files(paths), ["big.bin"]);
});

test("a workspace that grows past its quota during an execution still fails that execution", async (context) => {
  const paths = await fixture(context);
  await assert.rejects(shell(context, paths, "head -c 100000 /dev/zero > big.bin"),
    /Workspace exceeds the 1000 byte execution quota/u);
});

// The persistent Shell session has its own sampler and its own check after the
// run, so it is driven through the host's sandbox as well.
test("a persistent Shell session in an over-quota workspace can remove content but not add it", async (context) => {
  const paths = await oversizedWorkspace(context);
  const gateways = gatewaysFor(context, paths.dataDir);
  const manager = new ShellSessionManager({ ...config(paths.dataDir, process.platform === "darwin" ? "seatbelt" : "bubblewrap"), idleTimeoutMs: 0 },
    new SessionEnvProfileStore(), gateways);
  const request = (executionId: string, code: string) => ({
    agentId: "main", code, executionId, kernelMode: "persistent" as const, maxWorkspaceBytes: QUOTA,
    permissionEpoch: epoch(), workspaceRoot: paths.workspaceRoot,
  });
  try {
    await assert.rejects(manager.execute(request("quota-session-growth", "cp big.bin copy.bin")), ALLOWED);
    assert.deepEqual(await files(paths), ["big.bin"]);
    const cleanup = await manager.execute(request("quota-session-cleanup", "rm -f big.bin"));
    assert.equal(cleanup.exitCode, 0, cleanup.stderr);
    assert.equal(existsSync(join(paths.workspaceRoot, "big.bin")), false);
  } finally {
    await manager.close();
  }
});
