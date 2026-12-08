// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "arch:amd64", "arch:arm64"] });

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

import { isExternalWorkspaceRoot, markExternalWorkspaceRoot, unmarkExternalWorkspaceRoot } from "./external-workspaces.js";
import { RefStore, VersionStore } from "./versioning.js";
import { committedWorkspaceSnapshot, withWorkspaceMutation, workspaceHeadName } from "./workspace-lease.js";

async function fixture(t: TestContext) {
  const dataDir = await mkdtemp(join(tmpdir(), "external-workspace-cas-data-"));
  const parent = await mkdtemp(join(tmpdir(), "external-workspace-cas-parent-"));
  const root = join(parent, "repo");
  await mkdir(root);
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  t.after(() => { void chmod(parent, 0o700).catch(() => undefined); return rm(parent, { recursive: true, force: true }); });
  const versions = new VersionStore(dataDir);
  await markExternalWorkspaceRoot(dataDir, root);
  return { dataDir, parent, root, versions };
}

async function listing(root: string): Promise<string[]> {
  const result: string[] = [];
  const walk = async (directory: string, prefix: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      result.push(path);
      if (entry.isDirectory()) await walk(join(directory, entry.name), path);
    }
  };
  await walk(root, "");
  return result;
}

test("the registry marks a root without writing beside it, and can forget it", async (context) => {
  const { dataDir, parent, root } = await fixture(context);
  assert.equal(await isExternalWorkspaceRoot(dataDir, root), true);
  assert.equal(await isExternalWorkspaceRoot(dataDir, parent), false);
  await unmarkExternalWorkspaceRoot(dataDir, root);
  assert.equal(await isExternalWorkspaceRoot(dataDir, root), false);
});

test("an external root is neither baseline-snapshotted nor copied into the data directory", async (context) => {
  const { dataDir, root, versions } = await fixture(context);
  // A user repository shape that the old whole-tree versioning copied: `.git`,
  // build output and something large-ish. None of it belongs in dataDir.
  await mkdir(join(root, ".git", "objects"), { recursive: true });
  await mkdir(join(root, "dist"));
  await mkdir(join(root, "build"));
  await writeFile(join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
  await writeFile(join(root, "dist", "bundle.js"), "export const x = 1;\n");
  await writeFile(join(root, "build", "out.bin"), Buffer.alloc(64 * 1024, 7));

  await withWorkspaceMutation(versions, root, async () => {
    await writeFile(join(root, "analysis.py"), "print('ok')\n");
  }, { kind: "external-execution" });

  assert.equal(await readFile(join(root, "analysis.py"), "utf8"), "print('ok')\n");
  // No version store was touched for this root at all.
  assert.equal(existsSync(join(dataDir, "versioning")), false, "external files must not be copied into the version store");
  const refs = await RefStore.open(versions);
  try { assert.equal(refs.head(workspaceHeadName(root)), null, "no whole-tree head is committed for an external root"); }
  finally { refs.close(); }
  // Coordination is application state, and lives under dataDir.
  assert.ok(await readdir(join(dataDir, ".workspace-coordination")).then((entries) => entries.length > 0));
});

test("a writable external folder works under a read-only parent", async (context) => {
  const { parent, root, versions } = await fixture(context);
  if (typeof process.getuid === "function" && process.getuid() === 0) return; // root ignores mode bits
  await chmod(parent, 0o500);
  await withWorkspaceMutation(versions, root, async () => {
    await writeFile(join(root, "result.txt"), "written\n");
  }, { kind: "external-readonly-parent" });
  assert.equal(await readFile(join(root, "result.txt"), "utf8"), "written\n");
  const beside = await listing(parent);
  assert.ok(!beside.some((path) => path.includes(".workspace-coordination")), `nothing may be written beside the folder: ${beside.join(",")}`);
});

test("a special file or a concurrent edit does not poison later external writes", async (context) => {
  const { root, versions } = await fixture(context);
  const fifo = join(root, "pipe");
  try { execFileSync("mkfifo", [fifo]); }
  catch { return; } // mkfifo is absent; nothing to prove on this host
  await withWorkspaceMutation(versions, root, async () => {
    await writeFile(join(root, "first.txt"), "one");
    // The old whole-tree snapshot read this tree while it changed and failed
    // permanently. A path-based, external-aware mutation must not.
    await writeFile(join(root, "editing.txt"), "changed during the operation");
  }, { kind: "external-special-file" });
  await rm(fifo);
  await withWorkspaceMutation(versions, root, async () => {
    await writeFile(join(root, "second.txt"), "two");
  }, { kind: "external-after-failure" });
  assert.equal(await readFile(join(root, "second.txt"), "utf8"), "two");
});

test("an external snapshot is an empty reference rather than a scan of the user's folder", async (context) => {
  const { root, versions } = await fixture(context);
  await writeFile(join(root, "huge-dataset.csv"), "a,b\n1,2\n");
  const snapshot = await committedWorkspaceSnapshot(versions, root);
  const record = await versions.readRecord<{ entries: unknown[] }>(snapshot, "WorkspaceTree");
  assert.deepEqual(record.value.entries, []);
});

test("a managed workspace keeps its baseline and committed tree", async (context) => {
  const { dataDir, versions } = await fixture(context);
  const managed = join(dataDir, "projects", "p", "sessions", "s", "workspace");
  await mkdir(managed, { recursive: true });
  await withWorkspaceMutation(versions, managed, async () => { await writeFile(join(managed, "file"), "x"); }, { kind: "managed" });
  const refs = await RefStore.open(versions);
  try { assert.ok(refs.head(workspaceHeadName(managed))); } finally { refs.close(); }
});
