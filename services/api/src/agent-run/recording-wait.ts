// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { resolve } from "node:path";

// Cancellation stops the caller's wait, not a CAS/trajectory write already in
// progress. Keep ownership until that work really settles so API shutdown can
// join it before closing SQLite or releasing its data directory.
const recordingWork = new Map<string, Set<Promise<unknown>>>();
export function trackRecordingWork<T>(dataDir: string, work: Promise<T>): Promise<T> {
  const key = resolve(dataDir);
  const tasks = recordingWork.get(key) ?? new Set<Promise<unknown>>();
  recordingWork.set(key, tasks);
  tasks.add(work);
  const settled = () => {
    tasks.delete(work);
    if (!tasks.size && recordingWork.get(key) === tasks) recordingWork.delete(key);
  };
  void work.then(settled, settled);
  return work;
}

/** Call after stopping producers. Includes work queued by a finishing task. */
export async function drainRecordingWork(dataDir: string): Promise<void> {
  const key = resolve(dataDir);
  while (recordingWork.get(key)?.size) {
    await Promise.allSettled([...recordingWork.get(key)!]);
  }
}

/** Stop waiting, not the underlying write. Keep handlers attached for late failures.
 * Server-owned writes must also be registered with trackRecordingWork: aborting
 * this waiter does not release the server's responsibility for their teardown. */
export function waitForRecording<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason ?? new Error("Recording wait cancelled"));
    signal.addEventListener("abort", abort, { once: true });
    work.then(value => {
      signal.removeEventListener("abort", abort);
      if (signal.aborted) abort(); else resolve(value);
    }, error => {
      signal.removeEventListener("abort", abort);
      reject(error);
    });
    if (signal.aborted) { signal.removeEventListener("abort", abort); abort(); }
  });
}

export interface RecordingIdentity {
  sessionId?: string;
  agentId?: string;
  trajectoryId?: string;
  requestId?: string;
  turn?: number;
}

/** Observe actual completion even when the caller has stopped waiting. No research payloads. */
export async function recordingStage<T>(stage: string, identity: RecordingIdentity,
  operation: () => Promise<T>, signal?: AbortSignal, slowAfterMs = 30_000): Promise<T> {
  const started = performance.now();
  const operationId = randomUUID();
  const tracing = process.env.SCIENCE_AGENT_TRACE_GATEWAY_PROGRESS === "1";
  let slow = false;
  const log = (event: string) => {
    const record = { at: new Date().toISOString(), event, stage, operationId, ...identity,
      elapsedMs: Math.round(performance.now() - started), aborted: signal?.aborted ?? false };
    console.warn(`[recording-progress] ${JSON.stringify(record)}`);
  };
  if (tracing) log("started");
  const timer = setInterval(() => { slow = true; log("pending"); }, slowAfterMs);
  timer.unref();
  const abort = () => log("abort_requested");
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  try {
    const result = await operation();
    if (tracing || slow || signal?.aborted) log("completed");
    return result;
  } catch (error) {
    log("failed");
    throw error;
  } finally {
    clearInterval(timer);
    signal?.removeEventListener("abort", abort);
  }
}
