// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createHash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";

/** Files at or above this size are hashed in a bounded worker pool so multi-GB
 *  datasets (e.g. multiple .h5ad files) saturate multiple CPU cores instead of
 *  serializing SHA-256 on the main Node.js event loop. */
export const WORKER_HASH_MIN_BYTES = 8 * 1024 * 1024;
const MAX_HASH_WORKERS = Math.min(4, Math.max(1, availableParallelism()));
const WORKER_CHUNK_BYTES = 4 * 1024 * 1024;

/** Size is only an allocation hint: always read through EOF and hash the bytes.
 * Large inputs amortize read scheduling; small files keep the usual 64 KiB buffer. */
export function fileContentStream(file: FileHandle, sizeHint: number | bigint) {
  return file.createReadStream({
    autoClose: false,
    start: 0,
    highWaterMark: Math.min(1024 * 1024, Math.max(64 * 1024, Number(sizeHint))),
  });
}

const WORKER_SCRIPT = `
import { createHash } from "node:crypto";
import { readSync } from "node:fs";
import { parentPort } from "node:worker_threads";

const buffer = Buffer.allocUnsafe(${WORKER_CHUNK_BYTES});
parentPort.on("message", ({ id, fd }) => {
  try {
    const digest = createHash("sha256");
    let offset = 0;
    while (true) {
      let bytesRead = 0;
      try {
        bytesRead = readSync(fd, buffer, 0, buffer.length, offset);
      } catch (error) {
        if (error && (error.code === "EINTR" || error.code === "EAGAIN")) continue;
        throw error;
      }
      if (bytesRead === 0) break;
      digest.update(bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
    parentPort.postMessage({ id, hex: digest.digest("hex"), size: offset });
  } catch (error) {
    parentPort.postMessage({
      id,
      error: error && error.message ? String(error.message) : String(error),
      code: error && error.code ? String(error.code) : undefined,
    });
  }
});
`;

interface PendingTask {
  fd: number;
  resolve: (result: { hex: string; size: number }) => void;
  reject: (error: Error) => void;
}

interface PoolWorker {
  worker: Worker;
  busy: boolean;
  current?: PendingTask & { id: number };
}

class FileHashWorkerPool {
  private readonly workers: PoolWorker[] = [];
  private readonly queue: PendingTask[] = [];
  private nextId = 1;

  hash(fd: number): Promise<{ hex: string; size: number }> {
    return new Promise((resolve, reject) => {
      this.queue.push({ fd, resolve, reject });
      this.pump();
    });
  }

  private acquireWorker(): PoolWorker | undefined {
    const idle = this.workers.find((entry) => !entry.busy);
    if (idle) return idle;
    if (this.workers.length >= MAX_HASH_WORKERS) return undefined;
    const worker = new Worker(WORKER_SCRIPT, { eval: true });
    const slot: PoolWorker = { worker, busy: false };
    worker.on("message", (message: { id: number; hex?: string; size?: number; error?: string; code?: string }) => {
      const task = slot.current;
      if (!task || task.id !== message.id) return;
      slot.current = undefined;
      slot.busy = false;
      worker.unref();
      if (message.error !== undefined) {
        const err = new Error(message.error) as NodeJS.ErrnoException;
        if (message.code) err.code = message.code;
        task.reject(err);
      } else {
        task.resolve({ hex: message.hex!, size: message.size! });
      }
      this.pump();
    });
    worker.on("error", (error) => {
      this.dropWorker(slot, error instanceof Error ? error : new Error(String(error)));
    });
    worker.on("exit", (code) => {
      if (slot.current) {
        this.dropWorker(slot, new Error(`Hash worker exited unexpectedly (${code})`));
      } else {
        const index = this.workers.indexOf(slot);
        if (index >= 0) this.workers.splice(index, 1);
      }
    });
    worker.unref();
    this.workers.push(slot);
    return slot;
  }

  private dropWorker(slot: PoolWorker, error: Error): void {
    const index = this.workers.indexOf(slot);
    if (index >= 0) this.workers.splice(index, 1);
    const task = slot.current;
    slot.current = undefined;
    slot.busy = false;
    if (task) task.reject(error);
    this.pump();
  }

  private pump(): void {
    while (this.queue.length > 0) {
      const slot = this.acquireWorker();
      if (!slot) return;
      const task = this.queue.shift()!;
      const id = this.nextId++;
      slot.busy = true;
      slot.current = { ...task, id };
      slot.worker.ref();
      slot.worker.postMessage({ id, fd: task.fd });
    }
  }
}

let pool: FileHashWorkerPool | undefined;

export interface HashOpenFileResult {
  hex: string;
  size: number;
  usedWorker: boolean;
}

/** Hash an already-opened regular file handle without re-opening its path. */
export async function hashOpenFile(
  file: FileHandle,
  sizeHint: number | bigint,
  workerMinBytes = WORKER_HASH_MIN_BYTES,
): Promise<HashOpenFileResult> {
  if (
    process.platform !== "win32"
    && typeof file.fd === "number"
    && file.fd >= 0
    && Number(sizeHint) >= workerMinBytes
  ) {
    pool ??= new FileHashWorkerPool();
    const { hex, size } = await pool.hash(file.fd);
    return { hex, size, usedWorker: true };
  }
  const digest = createHash("sha256");
  let size = 0;
  for await (const chunk of fileContentStream(file, sizeHint)) {
    const bytes = chunk as Buffer;
    digest.update(bytes);
    size += bytes.length;
  }
  return { hex: digest.digest("hex"), size, usedWorker: false };
}
