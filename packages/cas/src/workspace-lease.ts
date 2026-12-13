// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join, toNamespacedPath } from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
// [windows-desktop] Shortened lock basename (win32) keeps the SQLite journal
// path under Windows MAX_PATH (260).
import { lockFileName } from "./platform/index.js";
import { isExternalWorkspaceRoot } from "./external-workspaces.js";
import { RefStore, snapshotWorkspace, type AgentStateRef, type SnapshotWorkspaceMetrics, type VersionStore } from "./versioning.js";
import { withWorkspaceAdmission } from "./workspace-lifecycle.js";

const owned = new AsyncLocalStorage<Map<string, { active: boolean }>>();
export const workspaceHeadName = (root: string) => `workspaces/${createHash("sha256").update(root).digest("hex")}/head`;
/**
 * Coordination files live under the application data directory, keyed by the
 * canonical root, never beside a user-chosen external folder. The old layout
 * (`dirname(root)/.workspace-coordination`) wrote application state into a
 * folder the user did not choose, failed for a writable folder under a
 * read-only parent, and could not be cleaned up with the Project.
 */
async function coordinationPath(root: string, dataDir?: string) {
  const canonical = await realpath(root);
  const locks = dataDir
    ? join(dataDir, ".workspace-coordination", createHash("sha256").update(canonical).digest("hex"))
    : join(dirname(canonical), ".workspace-coordination");
  await mkdir(locks, { recursive: true, mode: 0o700 });
  return { canonical, path: join(locks, lockFileName(canonical)) };
}
const poisoned = new Set<string>();
export async function poisonWorkspace(root: string, dataDir?: string): Promise<void> {
  // An external root is the user's own folder: a versioning failure must not
  // leave a durable marker that makes every later write fail. External roots
  // are not versioned as a whole tree, so there is no commit to repair.
  if (dataDir && await isExternalWorkspaceRoot(dataDir, root).catch(() => false)) return;
  const { canonical, path } = await coordinationPath(root, dataDir);
  poisoned.add(canonical);
  await writeFile(`${path}.failed`, "Workspace version commit failed; repair storage before resuming writes", { mode: 0o600 });
}

/** Shared by API and Runner processes. SQLite releases the OS lock on process exit;
 * no mtime expiry can steal a live writer's lease. The file is outside the sandbox. */
export async function withWorkspaceLease<T>(root: string, operation: () => Promise<T>, signal?: AbortSignal,
  onBusy?: () => Promise<T>, dataDir?: string): Promise<T> {
  const { canonical, path } = await coordinationPath(root, dataDir);
  if (owned.getStore()?.get(canonical)?.active) return operation();
  const db = new DatabaseSync(toNamespacedPath(`${path}.sqlite`));
  let acquired = false;
  let marked = false;
  const token = { active: true };
  try {
    db.exec("PRAGMA busy_timeout=0");
    while (!acquired) {
      signal?.throwIfAborted();
      try { db.exec("BEGIN IMMEDIATE"); acquired = true; }
      catch (error) {
        const code = (error as { errcode?: number }).errcode;
        if (code !== 5 && code !== 6) throw error; // SQLITE_BUSY / SQLITE_LOCKED
        if (onBusy) return await onBusy();
        await delay(20, undefined, { signal });
      }
    }
    signal?.throwIfAborted();
    if (poisoned.has(canonical)) throw new Error("Workspace version commit failed; repair storage before resuming writes");
    try {
      await realpath(`${path}.failed`);
      throw new Error("Workspace version commit failed; repair storage before resuming writes");
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    try { await writeFile(`${path}.active`, "Unfinished Workspace operation; verify processes and recover before resuming", { flag: "wx", mode: 0o600 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("Workspace has an interrupted operation; recover before resuming writes");
      throw error;
    }
    marked = true;
    return await owned.run(new Map([...(owned.getStore() ?? []), [canonical, token]]), operation);
  } finally {
    token.active = false;
    try { if (marked) await rm(`${path}.active`); }
    finally { try { if (acquired) db.exec("ROLLBACK"); } finally { db.close(); } }
  }
}

/** Must be called under admission, before changing any file. Observers can then
 * use this rooted tree while the writer runs without taking its write lease. */
export async function ensureWorkspaceBaseline(versions: VersionStore, root: string): Promise<void> {
  // External Projects are the user's own folder. They are never baseline-scanned
  // into the version store: that copied repositories (including `.git`/`dist`)
  // into the data directory and let a scan failure poison the folder.
  if (await isExternalWorkspaceRoot(versions.dataDir, root).catch(() => false)) return;
  const refs = await RefStore.open(versions);
  try {
    const name = workspaceHeadName(await realpath(root));
    if (refs.head(name)) return;
    const workspace = await snapshotWorkspace(versions, root);
    const version = await versions.putRecord("WorkspaceMutation", { kind: "baseline", workspace, status: "completed" });
    await refs.commit(versions, name, null, version);
  } catch (error) { await poisonWorkspace(root, versions.dataDir).catch(() => undefined); throw error; }
  finally { refs.close(); }
}

export interface CommittedSnapshotMetrics {
  reusedHead: boolean;
  external: boolean;
  busyFallback: boolean;
  lockWaitMs: number;
  snapshotMs: number;
  refCommitMs: number;
  totalMs: number;
  snapshot?: SnapshotWorkspaceMetrics;
}

export interface CommittedSnapshotOptions {
  onMetrics?: (metrics: CommittedSnapshotMetrics) => void;
}

/** Read a committed tree without waiting behind a long-running writer, and run
 *  `operation` while the workspace lease is still held (for example, so a
 *  state barrier can verify in-memory providers without re-hashing files). */
export async function withCommittedWorkspaceSnapshot<T>(
  versions: VersionStore,
  root: string,
  operation: (workspace: AgentStateRef) => Promise<T>,
  options: CommittedSnapshotOptions = {},
): Promise<T> {
  const startedAt = performance.now();
  const canonical = await realpath(root);
  if (await isExternalWorkspaceRoot(versions.dataDir, canonical).catch(() => false)) {
    // No committed whole-tree snapshot exists (and must not be created) for an
    // external folder. Consumers receive an empty, immutable tree reference so
    // they keep a valid AgentStateRef without scanning the user's files.
    const empty = await versions.putRecord("WorkspaceTree", { entries: [] });
    options.onMetrics?.({
      reusedHead: false, external: true, busyFallback: false,
      lockWaitMs: 0, snapshotMs: 0, refCommitMs: 0, totalMs: performance.now() - startedAt,
    });
    return await operation(empty);
  }
  const previous = async () => {
    const refs = await RefStore.open(versions);
    try {
      const head = refs.head(workspaceHeadName(canonical));
      if (!head) throw new Error("Workspace has no committed baseline yet; retry after admission completes");
      const record = await versions.readRecord<{ workspace: AgentStateRef }>(head);
      if (!["WorkspaceMutation", "WorkspaceExecution"].includes(record.kind)) throw new Error("Invalid Workspace head kind");
      await versions.readRecord(record.value.workspace, "WorkspaceTree");
      return record.value.workspace;
    } finally { refs.close(); }
  };
  const runBusy = async () => {
    const workspace = await previous();
    options.onMetrics?.({
      reusedHead: true, external: false, busyFallback: true,
      lockWaitMs: performance.now() - startedAt, snapshotMs: 0, refCommitMs: 0, totalMs: performance.now() - startedAt,
    });
    return await operation(workspace);
  };
  // A nested observer must not snapshot its caller's unfinished mutation.
  if (owned.getStore()?.get(canonical)?.active) return runBusy();
  return withWorkspaceAdmission(versions, canonical, () => withWorkspaceLease(canonical, async () => {
    const lockWaitMs = performance.now() - startedAt;
    let snapshotMetrics: SnapshotWorkspaceMetrics | undefined;
    const snapStarted = performance.now();
    const workspace = await snapshotWorkspace(versions, canonical, { onMetrics: (m) => { snapshotMetrics = m; } });
    const snapshotMs = performance.now() - snapStarted;
    let reusedHead = false;
    let refCommitMs = 0;
    const refs = await RefStore.open(versions);
    try {
      const name = workspaceHeadName(canonical);
      const head = refs.head(name);
      if (head) {
        const record = await versions.readRecord<{ workspace: AgentStateRef }>(head);
        if (record.value.workspace?.digest === workspace.digest) {
          reusedHead = true;
        }
      }
      if (!reusedHead) {
        const commitStarted = performance.now();
        const version = await versions.putRecord("WorkspaceMutation", { kind: "checkpoint", workspace, status: "completed" });
        await refs.commit(versions, name, head, version);
        refCommitMs = performance.now() - commitStarted;
      }
    } finally { refs.close(); }
    options.onMetrics?.({
      reusedHead, external: false, busyFallback: false,
      lockWaitMs, snapshotMs, refCommitMs, totalMs: performance.now() - startedAt,
      ...(snapshotMetrics ? { snapshot: snapshotMetrics } : {}),
    });
    return await operation(workspace);
  }, undefined, runBusy, versions.dataDir), undefined, runBusy);
}

/** Read a committed tree without waiting behind a long-running writer. Idle
 * workspaces can ingest user edits under admission; busy ones never get hashed. */
export function committedWorkspaceSnapshot(
  versions: VersionStore,
  root: string,
  options: CommittedSnapshotOptions = {},
): Promise<AgentStateRef> {
  return withCommittedWorkspaceSnapshot(versions, root, async (workspace) => workspace, options);
}

/** Record a tree that is already fenced off from every writer, without taking
 *  the Workspace lease again.
 *
 *  Deletion closes admission before it commits and the fence outlives the
 *  operation, so `withWorkspaceMutation` cannot follow it: the same fence that
 *  makes this safe would refuse it. The work is the same — baseline, snapshot,
 *  commit; what is dropped is a lock nobody is waiting on, because no writer
 *  was admitted after the retirement took the roots. */
export async function checkpointRetiredWorkspace(versions: VersionStore, root: string, kind: string): Promise<void> {
  if (await isExternalWorkspaceRoot(versions.dataDir, root).catch(() => false)) return;
  await ensureWorkspaceBaseline(versions, root);
  const workspace = await snapshotWorkspace(versions, root);
  const version = await versions.putRecord("WorkspaceMutation", { kind, workspace, status: "completed" });
  const refs = await RefStore.open(versions);
  try {
    const name = workspaceHeadName(await realpath(root));
    const head = refs.head(name);
    if (head) {
      const record = await versions.readRecord<{ workspace: AgentStateRef }>(head);
      if (record.value.workspace?.digest === workspace.digest) return;
    }
    await refs.commit(versions, name, head, version);
  } finally { refs.close(); }
}

/** Acquire both sides of a local copy in canonical order; opposite-direction
 * copies must never each hold one root while waiting for the other. */
export async function withWorkspaceLeases<T>(roots: string[], operation: () => Promise<T>, signal?: AbortSignal,
  dataDir?: string): Promise<T> {
  const ordered = [...new Set(await Promise.all(roots.map((root) => realpath(root))))].sort();
  const enter = (index: number): Promise<T> => index === ordered.length ? operation()
    : withWorkspaceLease(ordered[index]!, () => enter(index + 1), signal, undefined, dataDir);
  return enter(0);
}

/** Failed/cancelled operations still have real file effects. Commit those effects
 * before admitting the next writer, without masking the original operation error. */
export async function withWorkspaceMutation<T>(versions: VersionStore, root: string, operation: () => Promise<T>,
  metadata: { kind: string; id?: string; trackFiles?: boolean; onCommitted?: (workspace: AgentStateRef) => void }, signal?: AbortSignal): Promise<T> {
  const external = await isExternalWorkspaceRoot(versions.dataDir, root).catch(() => false);
  return withWorkspaceAdmission(versions, root, () => withWorkspaceLease(root, async () => {
    if (metadata.trackFiles !== false && !external) await ensureWorkspaceBaseline(versions, root);
    let value: T | undefined;
    let failure: unknown;
    let failed = false;
    try { value = await operation(); } catch (error) { failed = true; failure = error; }
    // An external root keeps its files out of the version store: the executor
    // reports the created/modified paths it observed, and per-file provenance
    // records those, without copying the user's whole repository into dataDir.
    if (metadata.trackFiles === false || external) {
      if (failed) throw failure;
      return value as T;
    }
    try {
      const workspace = await snapshotWorkspace(versions, root);
      const version = await versions.putRecord("WorkspaceMutation", {
        id: metadata.id ?? randomUUID(), kind: metadata.kind, workspace, status: failed ? "failed" : "completed",
      });
      const refs = await RefStore.open(versions);
      try {
        const name = workspaceHeadName(await realpath(root));
        await refs.commit(versions, name, refs.head(name), version);
      } finally { refs.close(); }
      metadata.onCommitted?.(workspace);
    } catch (error) { await poisonWorkspace(root, versions.dataDir).catch(() => undefined); throw error; }
    if (failed) throw failure;
    return value as T;
  }, signal, undefined, versions.dataDir), signal);
}
