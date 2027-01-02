// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

/**
 * Managed starter bootstrap timing, shared by the Runner that performs the
 * retries and the journeys that wait for it. Keep this module dependency-free:
 * the E2E helper imports it directly from source without a package build.
 */

/** Wall-clock limit of one `micromamba create` attempt. */
export const STARTER_BOOTSTRAP_COMMAND_TIMEOUT_MS = 180_000;

/** Total attempts before a retryable starter failure becomes terminal. */
export const STARTER_BOOTSTRAP_ATTEMPTS = 3;

/** First retry wait; each later wait doubles, jittered and capped below. */
export const STARTER_BOOTSTRAP_RETRY_BASE_MS = 1_000;
export const STARTER_BOOTSTRAP_RETRY_MAX_MS = 4_000;

/** Largest delay the Runner can choose after a failed attempt. */
export function starterBootstrapRetryDelayCeilingMs(attempt: number): number {
  return Math.min(
    STARTER_BOOTSTRAP_RETRY_MAX_MS,
    STARTER_BOOTSTRAP_RETRY_BASE_MS * 2 ** Math.max(0, attempt - 1),
  );
}

const STARTER_BOOTSTRAP_RETRY_DELAY_CEILINGS_MS = Array.from(
  { length: Math.max(0, STARTER_BOOTSTRAP_ATTEMPTS - 1) },
  (_, index) => starterBootstrapRetryDelayCeilingMs(index + 1),
);

/** Worst-case wall time of a full bootstrap: every attempt runs to its limit and every retry waits the longest jitter. */
export const STARTER_BOOTSTRAP_WORST_CASE_WINDOW_MS =
  STARTER_BOOTSTRAP_ATTEMPTS * STARTER_BOOTSTRAP_COMMAND_TIMEOUT_MS
  + STARTER_BOOTSTRAP_RETRY_DELAY_CEILINGS_MS.reduce((total, delay) => total + delay, 0);

/** Readiness budget for tests that install the real starter, including verification. */
export const STARTER_SETUP_TIMEOUT_MS = Math.max(600_000, STARTER_BOOTSTRAP_WORST_CASE_WINDOW_MS + 30_000);
