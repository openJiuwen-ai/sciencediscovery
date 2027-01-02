// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

/**
 * One second: the shortest window a single poll request may be given.
 *
 * A real stack answers an isolated read in milliseconds, so a request given
 * less than a second cannot say anything about the work under test; it only
 * says the case ran out of budget while it was reading.
 */
export const MIN_REQUEST_TIMEOUT_MS = 1_000;

/**
 * The timeout for one request taken from what is left of a case's budget.
 *
 * The deadline decides whether polling continues, not how long a single
 * request may take. Handing the bare remainder to the last poll gives it a few
 * tens of milliseconds, so a healthy loopback read fails with
 * `apiRequestContext.fetch: Timeout 24ms exceeded` and the case reports a
 * transient read error where it really reports "this case ran out of budget".
 * Every request therefore keeps `MIN_REQUEST_TIMEOUT_MS`, and `capMs` keeps a
 * long budget from turning one read into an unbounded request.
 */
export function remainingRequestTimeout(
  deadline: number,
  now: () => number = Date.now,
  capMs = Number.POSITIVE_INFINITY,
): number {
  return Math.max(MIN_REQUEST_TIMEOUT_MS, Math.min(capMs, deadline - now()));
}
