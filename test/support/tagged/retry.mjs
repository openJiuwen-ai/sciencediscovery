// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import { PROVIDER_FAULT } from './provider-fault.mjs';

/** Results that represent an executed case which did not pass. */
export function retryableCaseFailures(results = []) {
  return (Array.isArray(results) ? results : []).filter(result =>
    result?.outcome === 'FAIL' || result?.outcome === PROVIDER_FAULT);
}

/** Profiles that run paid validation can retry each failed case once. */
export const shouldRetryFailedCases = profile => profile === 'daily' || profile === 'release';

/** An executed retry did not produce a report. */
export const retryReportMissing = 'PROVIDER_FAULT_RETRY_REPORT_MISSING';

/** The retry process itself failed before producing a usable final result. */
export const retryFailed = code => `PROVIDER_FAULT_RETRY_FAILED: ${code}`;

/**
 * What the retry audit records for one retry.
 *
 * `reported` is the retry's own summary when it wrote one, and that summary is
 * the authoritative account: a non-zero exit code next to a report means the
 * cases in it failed, and those are recorded as `FAIL` on their own. Reading
 * the exit code alone put `PROVIDER_FAULT_RETRY_FAILED` on a case that had
 * produced a perfectly usable report, which the suite report then printed as a
 * provider fault (#1695). The code therefore stays for the retry *process*: no
 * usable report at all, or a report that claims every case passed while the
 * process still exited non-zero — an inconsistency worth naming.
 */
export function retryProblem({ code, reported }) {
  if (reported === undefined) return code !== 0 ? retryFailed(code) : retryReportMissing;
  return code !== 0 && reported.status === 'PASS' ? retryFailed(code) : undefined;
}
