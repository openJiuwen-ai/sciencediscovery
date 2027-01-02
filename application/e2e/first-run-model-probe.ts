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

/**
 * Transient-failure retry policy for the Desktop first-run model probe.
 *
 * Deliberately dependency-free so the retry predicate and bounds can be tested
 * under node:test without Playwright or Electron.
 */

export const FIRST_RUN_MODEL_PROBE_MAX_ATTEMPTS = 6;
export const FIRST_RUN_MODEL_PROBE_RETRY_DELAY_MS = 5_000;

export interface FirstRunModelProbeVerdict {
  ok?: boolean;
  category?: string;
  providerStatus?: number | string;
}

const TRANSIENT_PROVIDER_ERROR_STATUSES = new Set([429, 502, 503, 504]);

/**
 * Whether a failed first-run model probe verdict is transient. The API
 * classifies HTTP 429 as `rate_limited`, so that status must be matched by
 * category as well as the generic transient provider_error statuses.
 */
export function isTransientFirstRunModelProbeVerdict(
  verdict: FirstRunModelProbeVerdict,
): boolean {
  const status = Number(verdict.providerStatus);
  return (verdict.category === "provider_error" && TRANSIENT_PROVIDER_ERROR_STATUSES.has(status))
    || (verdict.category === "rate_limited" && status === 429)
    || verdict.category === "network"
    || verdict.category === "timeout";
}

/**
 * Whether the bounded first-run probe loop should wait and try again after
 * `attemptIndex` (zero-based). Successful or non-transient verdicts stop
 * immediately, and the final allowed attempt never sleeps after itself.
 */
export function shouldRetryFirstRunModelProbe(
  verdict: FirstRunModelProbeVerdict,
  attemptIndex: number,
): boolean {
  if (verdict.ok) return false;
  if (!Number.isInteger(attemptIndex) || attemptIndex < 0) return false;
  if (attemptIndex + 1 >= FIRST_RUN_MODEL_PROBE_MAX_ATTEMPTS) return false;
  return isTransientFirstRunModelProbeVerdict(verdict);
}
