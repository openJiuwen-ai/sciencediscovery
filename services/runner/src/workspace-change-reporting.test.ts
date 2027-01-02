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
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";

import type { PermissionEpoch } from "@sciencediscovery/schema";

import { EgressGatewayRegistry } from "./egress-gateway.js";
import { executeShell, workspaceUsageBytes } from "./executor.js";

function epoch(): PermissionEpoch {
  return {
    createdAt: new Date().toISOString(),
    environmentRevisionId: "rev-report",
    id: "epoch-report",
    mounts: [{ mode: "read-write", source: "workspace" }],
    networkPolicy: "none",
    reason: "test",
    secretRefs: [],
    sessionId: "session-report",
  };
}

async function fixture(context: TestContext): Promise<{ dataDir: string; workspaceRoot: string }> {
  const dataDir = await mkdtemp(resolve(tmpdir(), "sd-report-filter-"));
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  const workspaceRoot = resolve(dataDir, "projects", "project", "sessions", "session", "workspace");
  await mkdir(workspaceRoot, { recursive: true });
  return { dataDir, workspaceRoot };
}

function runShell(context: TestContext, paths: { dataDir: string; workspaceRoot: string }, code: string,
  maxWorkspaceBytes = 0) {
  const gateways = new EgressGatewayRegistry(paths.dataDir, () => undefined);
  context.after(() => gateways.close());
  return executeShell({
    bwrapPath: "unused",
    dataDir: paths.dataDir,
    execTimeoutMs: 30_000,
    maxOutputBytes: 1_000_000,
    maxWorkspaceBytes,
    sandboxProvider: "none",
  }, {
    agentId: "main",
    code,
    executionId: "report-filter",
    maxWorkspaceBytes,
    permissionEpoch: epoch(),
    workspaceRoot: paths.workspaceRoot,
  }, undefined, undefined, gateways);
}

test("Runner change reporting filters vendored Python targets while quota accounting still counts them", async (context) => {
  const paths = await fixture(context);
  const metadata = "Metadata-Version: 2.1\n";
  await mkdir(join(paths.workspaceRoot, "pylib", "pkg.dist-info"), { recursive: true });
  await writeFile(join(paths.workspaceRoot, "pylib", "pkg.dist-info", "METADATA"), metadata);
  await writeFile(join(paths.workspaceRoot, "pylib", "vendored.py"), "old");
  await writeFile(join(paths.workspaceRoot, "notes.txt"), "old");

  const result = await runShell(context, paths, [
    "printf newer > pylib/vendored.py",
    "printf created > pylib/other.py",
    "printf updated > notes.txt",
    "printf deliverable > report.md",
  ].join("\n"));

  assert.equal(result.exitCode, 0, result.stderr);
  assert.deepEqual(result.createdFiles, ["report.md"],
    "files created under an arbitrary pip --target directory are not user changes");
  assert.deepEqual(result.modifiedFiles, ["notes.txt"],
    "modified files inside the vendored target are not reported either");
  assert.equal(await readFile(join(paths.workspaceRoot, "pylib", "other.py"), "utf8"), "created");

  const expectedBytes = Buffer.byteLength(metadata)
    + Buffer.byteLength("newer") + Buffer.byteLength("created")
    + Buffer.byteLength("updated") + Buffer.byteLength("deliverable");
  assert.equal(await workspaceUsageBytes(paths.workspaceRoot), expectedBytes,
    "the unfiltered workspace snapshot still drives quota accounting");
  assert.ok(expectedBytes > Buffer.byteLength("updated") + Buffer.byteLength("deliverable"));
});

test("Runner change reporting keeps a nested source project whose egg-info is project metadata", async (context) => {
  const paths = await fixture(context);
  await mkdir(join(paths.workspaceRoot, "project", "pkg"), { recursive: true });
  await mkdir(join(paths.workspaceRoot, "project", "pkg.egg-info"), { recursive: true });
  await mkdir(join(paths.workspaceRoot, "pylib", "pkg.egg-info"), { recursive: true });
  await writeFile(join(paths.workspaceRoot, "project", "setup.py"), "from setuptools import setup\n");
  await writeFile(join(paths.workspaceRoot, "project", "pkg", "__init__.py"), "VALUE = 1\n");
  await writeFile(join(paths.workspaceRoot, "pylib", "pkg.egg-info", "PKG-INFO"), "vendored\n");
  await writeFile(join(paths.workspaceRoot, "pylib", "vendor.py"), "old\n");

  const result = await runShell(context, paths, [
    "printf 'VALUE = 2' > project/pkg/__init__.py",
    "printf 'Metadata-Version: 2.1' > project/pkg.egg-info/PKG-INFO",
    "mkdir -p project/results",
    "printf deliverable > project/results/report.md",
    "printf new > pylib/vendor.py",
  ].join("\n"));

  assert.equal(result.exitCode, 0, result.stderr);
  assert.deepEqual(result.createdFiles, [
    "project/pkg.egg-info/PKG-INFO",
    "project/results/report.md",
  ], "a pre-existing nested project's setup.py keeps its files reportable");
  assert.deepEqual(result.modifiedFiles, [
    "project/pkg/__init__.py",
  ], "modified project files stay reported while the vendored target stays filtered");
  assert.ok(!result.createdFiles.some((path) => path.startsWith("pylib/")));
  assert.ok(!result.modifiedFiles.some((path) => path.startsWith("pylib/")));
});

test("Runner quota enforcement still counts files inside a vendored Python target", async (context) => {
  const paths = await fixture(context);
  await assert.rejects(runShell(context, paths, [
    "mkdir -p pylib/pkg.dist-info",
    "printf metadata > pylib/pkg.dist-info/METADATA",
    "head -c 1200 /dev/zero > pylib/blob.bin",
  ].join("\n"), 500), /Workspace exceeds the 500 byte execution quota/u);
});
