// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import { remainingRequestTimeout } from "./request-budget.ts";
import { RunChainSettler, type RunChainExecution, type RunChainRun, type RunChainTimer } from "./run-chain.ts";
import { RunPollRecovery } from "./run-poll-recovery.js";

/** The whole generation budget expired while the main-Agent Run chain was still active. */
export class RunChainTimeoutError extends Error {
  constructor(rootRunId: string, timeoutMs: number, cause?: unknown) {
    const detail = cause === undefined ? "" : `; the last read failed: ${cause instanceof Error ? cause.message : String(cause)}`;
    super(`Run chain rooted at ${rootRunId} did not settle within ${timeoutMs} ms${detail}`, { cause });
    this.name = "RunChainTimeoutError";
  }
}

/** The two reads one poll needs, both bounded by the same request timeout. */
export interface RunChainPollRead<R extends RunChainRun> {
  runs: R[];
  activity: { executions?: RunChainExecution[]; timers?: RunChainTimer[] };
}

export interface RunChainPollOptions<R extends RunChainRun> {
  /** How long the settled state has to stay unchanged before it counts. */
  quietMs?: number;
  /** Wall-clock budget for the whole chain. */
  timeout?: number;
  /** Replaces the wall clock, so a test can reach the end of the budget at once. */
  now?: () => number;
  /** Replaces the poll pause, for the same reason. */
  sleep?: (ms: number) => Promise<void>;
  /** One read-only observation of the Session, given the timeout it may use. */
  read: (timeoutMs: number) => Promise<RunChainPollRead<R>>;
  /** Lets the journey process pending test permissions after a successful read. */
  afterRead?: () => Promise<unknown>;
}

export interface RunChainPollResult<R extends RunChainRun> {
  run: R;
  runs: R[];
}

/** Longest pause between two polls, and the longest single poll request. */
const POLL_INTERVAL_MS = 250;
const MAX_REQUEST_TIMEOUT_MS = 5_000;
export const DEFAULT_RUN_CHAIN_TIMEOUT_MS = 420_000;

/**
 * Follow one foreground Run through deferred shell work and automatic
 * main-Agent wake Runs until its Session Runs, main-Agent executions and timers
 * have stayed quiet, or the budget ends.
 *
 * The reads are supplied by the caller, so the loop is executed here once for a
 * real E2E and once by a deterministic unit test. When the budget ends the
 * result is always a `RunChainTimeoutError`, with the last read failure as its
 * cause: a case that ran out of time has to stay distinguishable from one whose
 * last read happened to fail first.
 */
export async function waitForRunChainSettled<R extends RunChainRun>(
  rootRunId: string,
  options: RunChainPollOptions<R>,
): Promise<RunChainPollResult<R>> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const timeout = options.timeout ?? DEFAULT_RUN_CHAIN_TIMEOUT_MS;
  const quietMs = options.quietMs ?? 3_000;
  const deadline = now() + timeout;
  const settler = new RunChainSettler<R>();
  const recovery = new RunPollRecovery();
  let lastReadError: unknown;
  while (now() < deadline) {
    try {
      const requestTimeout = remainingRequestTimeout(deadline, now, MAX_REQUEST_TIMEOUT_MS);
      const { runs, activity } = await options.read(requestTimeout);
      recovery.succeeded();
      lastReadError = undefined;
      await options.afterRead?.();
      const settled = settler.observe(runs, activity.executions ?? [], rootRunId, now(), quietMs, activity.timers ?? []);
      if (settled) return settled;
    } catch (error) {
      settler.resetQuiet();
      lastReadError = error;
      const failures = recovery.failed(error);
      console.warn(`[run-chain-poll] root=${rootRunId} transient failure ${failures}/3: ${error instanceof Error ? error.message : String(error)}`);
    }
    await sleep(Math.min(POLL_INTERVAL_MS, Math.max(1, deadline - now())));
  }
  throw new RunChainTimeoutError(rootRunId, timeout, lastReadError);
}
