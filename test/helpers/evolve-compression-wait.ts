// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

/** The parts of a Session Run the evolve wait loop needs. */
export interface EvolveWaitRun {
  id: string;
  status: string;
  createdAt?: string;
  queueOrder?: number;
  clientOrigin?: string;
  error?: string;
}

/** The parts of an evolve search the wait loop needs. */
export interface EvolveWaitSearch {
  status: string;
}

export type EvolveWaitDecision =
  | { action: "wait"; runId: string; run?: EvolveWaitRun; adopted: boolean }
  | { action: "send"; runId: string; run: EvolveWaitRun; adopted: boolean }
  | { action: "complete"; runId: string; run: EvolveWaitRun; adopted: boolean }
  | { action: "failed"; runId: string; run: EvolveWaitRun; adopted: boolean; error: string };

/** How long the Session has to stay idle before a manual continuation is safe. */
export const EVOLVE_CONTINUATION_QUIET_MS = 20_000;

const ACTIVE_RUN_STATUSES = new Set(["queued", "running", "blocked"]);
const FAILED_RUN_STATUSES = new Set(["failed", "cancelled"]);
const ACTIVE_SEARCH_STATUSES = new Set(["pending", "running"]);

function isNewer(candidate: EvolveWaitRun, current: EvolveWaitRun): boolean {
  const order = (candidate.queueOrder ?? 0) - (current.queueOrder ?? 0);
  if (order !== 0) return order > 0;
  const created = (candidate.createdAt ?? "").localeCompare(current.createdAt ?? "");
  if (created !== 0) return created > 0;
  // The API already sorts equal keys in insertion order; a later row wins.
  return true;
}

/** The newest Session Run, including Desktop's automatic continuations. */
export function newestEvolveWaitRun<T extends EvolveWaitRun>(runs: readonly T[]): T | undefined {
  let newest: T | undefined;
  for (const run of runs) {
    if (newest === undefined || isNewer(run, newest)) newest = run;
  }
  return newest;
}

/**
 * Follow the newest Session Run through Desktop auto-continue and decide when
 * the spec may send its own continuation.
 *
 * A manual send only happens after the newest Run completed with no active
 * Run in the Session, no evolve search, and the same state held for the whole
 * quiet window. That window leaves time for Desktop's passive-effect
 * auto-continue POST to arrive, so the loop adopts that Run instead of racing
 * the composer's Stop button.
 */
export class EvolveCompressionWait {
  private runId: string;
  private quietKey?: string;
  private quietSince?: number;

  constructor(initialRunId: string, private readonly quietMs = EVOLVE_CONTINUATION_QUIET_MS) {
    this.runId = initialRunId;
  }

  get trackedRunId(): string {
    return this.runId;
  }

  /** Bind a Run returned by a manual send, resetting the idle window. */
  adopt(runId: string): void {
    if (runId === this.runId) return;
    this.runId = runId;
    this.resetQuiet();
  }

  observe(runs: readonly EvolveWaitRun[], searches: readonly EvolveWaitSearch[], now: number): EvolveWaitDecision {
    const newest = newestEvolveWaitRun(runs);
    let adopted = false;
    if (newest !== undefined && newest.id !== this.runId) {
      this.runId = newest.id;
      adopted = true;
      this.resetQuiet();
    }
    const run = newest?.id === this.runId ? newest : runs.find((candidate) => candidate.id === this.runId);

    if (run !== undefined && FAILED_RUN_STATUSES.has(run.status)) {
      this.resetQuiet();
      return { action: "failed", runId: this.runId, run, adopted,
        error: `Main run ${run.status}: ${run.error ?? "see trajectory"}` };
    }

    if (searches.length > 0) {
      this.resetQuiet();
      if (run?.status === "completed" && searches.every((search) => !ACTIVE_SEARCH_STATUSES.has(search.status))) {
        return { action: "complete", runId: this.runId, run, adopted };
      }
      return { action: "wait", runId: this.runId, run, adopted };
    }

    const activeRun = runs.some((candidate) => ACTIVE_RUN_STATUSES.has(candidate.status));
    if (run?.status !== "completed" || activeRun) {
      this.resetQuiet();
      return { action: "wait", runId: this.runId, run, adopted };
    }

    const idleKey = `${run.id}\u0000${run.status}\u0000${runs.map((candidate) => `${candidate.id}:${candidate.status}`).join(",")}`;
    if (this.quietKey !== idleKey) {
      this.quietKey = idleKey;
      this.quietSince = now;
    }
    if (now - this.quietSince! < this.quietMs) {
      return { action: "wait", runId: this.runId, run, adopted };
    }
    this.resetQuiet();
    return { action: "send", runId: this.runId, run, adopted };
  }

  private resetQuiet(): void {
    this.quietKey = undefined;
    this.quietSince = undefined;
  }
}
