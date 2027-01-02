// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Writable } from "node:stream";
import { apiLog } from "./logging.js";

export type ResearchPackageExportOptions = {
  projectId: string;
  sessionId?: string;
  level: "necessary" | "complete";
  selectedFiles?: string[];
  includeFullTrajectory: boolean;
  includeFullMemoryGraph: boolean;
  revision: string;
  /**
   * The revision the HTTP route just observed while sizing the request. Reusing
   * it removes a duplicate whole-tree walk before packaging (#1365); the
   * post-write check still re-reads the tree and refuses a stale archive.
   */
  observedRevision?: string;
  /** The user confirmed the over-cap warning; the task may then use the safe ceiling. */
  allowOverCap?: boolean;
};
export type ResearchPackageExportStatus = {
  id: string;
  status: "queued" | "running" | "completed" | "failed" | "canceled";
  filename: string;
  createdAt: string;
  updatedAt: string;
  error?: string;
  /**
   * Compressed bytes the task has written to its archive so far (#2174). For a
   * completed task this is the final archive size and survives a restart; for
   * an unfinished task it is runtime progress, and `persist` keeps it out of the
   * JSON so a restart cannot resurrect a stale count.
   */
  bytesWritten?: number;
};
type StoredTask = ResearchPackageExportStatus & { projectId: string; sessionId?: string; outputPath?: string };
const RETENTION_MS = 24 * 60 * 60 * 1000;
/** How often a running writer's byte count is copied onto the task. The status
 *  route is polled about once a second, so this only has to be finer than that. */
const PROGRESS_SAMPLE_MS = 100;

/** Runs heavyweight package creation independently of the browser request. */
export class ResearchPackageExports {
  private readonly tasks = new Map<string, StoredTask>();
  private queue: Promise<void> = Promise.resolve();
  private ready?: Promise<void>;

  constructor(
    private readonly root: string,
    private readonly currentRevision: (projectId: string, sessionId?: string) => Promise<string>,
    private readonly createPackage: (options: ResearchPackageExportOptions, destination: Writable) => Promise<void>,
    private readonly now: () => number = () => Date.now(),
  ) {}

  private timestamp(): string { return new Date(this.now()).toISOString(); }

  private isExpired(task: StoredTask): boolean {
    const updatedAt = Date.parse(task.updatedAt);
    return !Number.isFinite(updatedAt) || this.now() - updatedAt > RETENTION_MS;
  }

  private async removeTaskFiles(id: string): Promise<void> {
    await Promise.all([
      rm(resolve(this.root, `${id}.json`), { force: true }),
      rm(resolve(this.root, `${id}.sdresearch`), { force: true }),
    ]);
  }

  private async pruneExpiredTasks(): Promise<void> {
    for (const task of [...this.tasks.values()]) {
      if (!this.isExpired(task)) continue;
      this.tasks.delete(task.id);
      await this.removeTaskFiles(task.id);
    }
  }

  private initialize(): Promise<void> {
    return this.ready ??= (async () => {
      await mkdir(this.root, { recursive: true });
      for (const name of await readdir(this.root)) {
        if (!name.endsWith(".json")) continue;
        const metadataPath = resolve(this.root, name);
        let task: StoredTask;
        try { task = JSON.parse(await readFile(metadataPath, "utf8")) as StoredTask; }
        catch { await rm(metadataPath, { force: true }); continue; }
        if (!/^[a-f0-9-]{36}$/.test(task.id ?? "")) { await rm(metadataPath, { force: true }); continue; }
        if (this.isExpired(task)) {
          await this.removeTaskFiles(task.id);
          continue;
        }
        if (task.status === "queued" || task.status === "running") {
          task = { ...task, status: "failed", error: "服务重启时导出尚未完成，请重新导出。", updatedAt: this.timestamp() };
          await this.persist(task);
        }
        if (task.status === "completed") {
          const outputPath = resolve(this.root, `${task.id}.sdresearch`);
          try {
            task.bytesWritten = (await stat(outputPath)).size;
            task.outputPath = outputPath;
          } catch {
            // A failed row must not report bytes for a file that no longer exists.
            task = { ...task, status: "failed", error: "导出文件已过期，请重新导出。", bytesWritten: undefined };
          }
        }
        this.tasks.set(task.id, task);
      }
    })();
  }

  private async persist(task: StoredTask): Promise<void> {
    // A unique temp name: `cancel` and the in-flight `run` may both persist the
    // same task concurrently, and a shared `.tmp` name would let one writer's
    // rename consume the other's temp file (ENOENT).
    const temporary = resolve(this.root, `${task.id}.${randomUUID()}.json.tmp`);
    // Progress is live state for an unfinished task: a persisted count would
    // survive a restart and report bytes for an archive the interrupted task no
    // longer has. A completed task's archive is on disk, so keep its final size
    // and the status record has the same shape before and after a restart.
    const bytesWritten = task.status === "completed" ? task.bytesWritten : undefined;
    await writeFile(temporary, JSON.stringify({ ...task, outputPath: undefined, bytesWritten }), "utf8");
    await rename(temporary, resolve(this.root, `${task.id}.json`));
  }

  async start(options: ResearchPackageExportOptions, filename: string): Promise<ResearchPackageExportStatus> {
    await this.initialize();
    await this.pruneExpiredTasks();
    const now = this.timestamp(), id = randomUUID();
    const active = [...this.tasks.values()].filter((task) => task.status === "queued" || task.status === "running").length;
    if (active >= 8) throw new Error("后台证据包导出任务较多，请稍后重试。");
    const task: StoredTask = { id, status: "queued", projectId: options.projectId, ...(options.sessionId ? { sessionId: options.sessionId } : {}), filename, createdAt: now, updatedAt: now, bytesWritten: 0 };
    this.tasks.set(id, task);
    await this.persist(task);
    const work = this.queue.then(() => this.run(task, structuredClone(options)));
    this.queue = work.catch(() => undefined);
    return this.publicTask(task);
  }

  private async run(task: StoredTask, options: ResearchPackageExportOptions): Promise<void> {
    // Read through a helper: assigning `status` narrows the property's type
    // inside this method, which would make later "canceled" checks a
    // no-overlap comparison (TS2367). Cancellation is written by `cancel()`
    // from another tick, so the narrowed type is simply wrong here.
    const canceled = (): boolean => task.status === "canceled";
    const stopCanceled = (): void => { task.updatedAt = this.timestamp(); };
    let outputPath: string | undefined;
    try {
      // A queued task cancelled before it reached the head of the queue must
      // not spend work on packaging: it was already answered "canceled".
      if (canceled()) return;
      task.status = "running"; task.updatedAt = this.timestamp(); await this.persist(task);
      const revisionStarted = performance.now();
      const before = options.observedRevision ?? await this.currentRevision(options.projectId, options.sessionId);
      apiLog.info("research-package.stage", { projectId: options.projectId, sessionId: options.sessionId, level: options.level,
        mode: "export-task", phase: "preflight", ms: Math.round((performance.now() - revisionStarted) * 10) / 10,
        reusedObservedRevision: options.observedRevision !== undefined });
      if (canceled()) { stopCanceled(); return; }
      if (before !== options.revision) throw new Error("会话内容已更新，请使用最新大小预览重新导出。");
      // Stream straight into the task's own file: the archive is never held in memory,
      // so a cancellation drops a partial file instead of discarding a buffer.
      outputPath = resolve(this.root, `${task.id}.sdresearch`);
      const destination = createWriteStream(outputPath, { flags: "wx" });
      const writeStarted = performance.now();
      // The status route must answer where the pack is while it is still packing
      // (#2174). The writer itself has no progress hook, but the file stream's
      // own `bytesWritten` is exactly the compressed bytes that reached disk.
      task.bytesWritten = 0;
      const progressSampler = setInterval(() => { task.bytesWritten = destination.bytesWritten; }, PROGRESS_SAMPLE_MS);
      progressSampler.unref();
      let writeOk = false;
      try {
        await this.createPackage(options, destination);
        writeOk = true;
      } finally {
        clearInterval(progressSampler);
        task.bytesWritten = destination.bytesWritten;
        apiLog.info("research-package.stage", { projectId: options.projectId, sessionId: options.sessionId, level: options.level,
          mode: "export-task", phase: "write", ms: Math.round((performance.now() - writeStarted) * 10) / 10,
          bytes: destination.bytesWritten, ok: writeOk });
      }
      // Cancellation requested while createPackage was running: drop the produced
      // archive instead of persisting it.
      if (canceled()) { await rm(outputPath, { force: true }); stopCanceled(); return; }
      const after = await this.currentRevision(options.projectId, options.sessionId);
      if (canceled()) { await rm(outputPath, { force: true }); stopCanceled(); return; }
      if (after !== options.revision) {
        await rm(outputPath, { force: true });
        throw new Error("导出期间会话内容发生变化，请基于最新内容重新导出。");
      }
      // A cancel can land while the final write is in flight; committing
      // "completed" unconditionally would keep and advertise an archive the
      // user cancelled, so drop it and stay cancelled.
      if (canceled()) { await rm(outputPath, { force: true }); stopCanceled(); return; }
      task.status = "completed"; task.outputPath = outputPath; task.updatedAt = this.timestamp();
    } catch (reason) {
      if (outputPath) await rm(outputPath, { force: true }).catch(() => undefined);
      // A partial archive is never a download: a streaming writer that failed halfway
      // leaves a truncated file, so drop it before reporting the failure.
      // A user cancellation wins over a packaging failure (the failure may be
      // the direct result of tearing the work down).
      if (canceled()) { stopCanceled(); }
      else { task.status = "failed"; task.error = reason instanceof Error ? reason.message : "证据包导出失败，请重试。"; task.updatedAt = this.timestamp(); }
    }
    try { await this.persist(task); } catch { /* Task result remains available for this process. */ }
  }

  /** Whether a live export task would be invalidated by moving this Session:
   *  its own export, or a Project-wide export that packages it. */
  async hasActiveExport(projectId: string, sessionId: string): Promise<boolean> {
    await this.initialize();
    await this.pruneExpiredTasks();
    return [...this.tasks.values()].some((task) =>
      (task.status === "queued" || task.status === "running")
      && task.projectId === projectId && (task.sessionId === undefined || task.sessionId === sessionId));
  }

  /** Cancel a queued/running export; a terminal task is returned unchanged. */
  async cancel(id: string, projectId: string): Promise<ResearchPackageExportStatus | undefined> {
    await this.initialize();
    await this.pruneExpiredTasks();
    const task = this.tasks.get(id);
    if (!task || task.projectId !== projectId) return undefined;
    if (task.status === "queued" || task.status === "running") {
      task.status = "canceled"; task.updatedAt = this.timestamp();
      await this.persist(task);
    }
    return this.publicTask(task);
  }

  async get(id: string, projectId: string): Promise<ResearchPackageExportStatus | undefined> {
    await this.initialize();
    await this.pruneExpiredTasks();
    const task = this.tasks.get(id);
    return task?.projectId === projectId ? this.publicTask(task) : undefined;
  }

  async download(id: string, projectId: string): Promise<{ path: string; filename: string } | undefined> {
    await this.initialize();
    await this.pruneExpiredTasks();
    const task = this.tasks.get(id);
    if (!task || task.projectId !== projectId || task.status !== "completed" || !task.outputPath) return undefined;
    return { path: task.outputPath, filename: task.filename };
  }

  async close(): Promise<void> { await this.queue; }

  private publicTask(task: StoredTask): ResearchPackageExportStatus {
    const { id, status, filename, createdAt, updatedAt, error, bytesWritten } = task;
    return { id, status, filename, createdAt, updatedAt, ...(error ? { error } : {}),
      ...(bytesWritten !== undefined ? { bytesWritten } : {}) };
  }
}
