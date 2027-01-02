// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import { PROVIDER_FAULT } from './provider-fault.mjs';

export const MANAGED_ENVIRONMENT_DISABLED = 'MANAGED_ENVIRONMENT_DISABLED';

/** Executed failures that can benefit from a fresh stack. */
export function retryableCaseFailures(results = []) {
  return (Array.isArray(results) ? results : []).filter(result =>
    !result?.desktopUiPrerequisite && !result?.managedEnvironmentDisabled
    && (result?.outcome === 'FAIL' || result?.outcome === PROVIDER_FAULT));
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
 * `reported` is the file the retry's reporter writes
 * (`test/support/tagged/playwright-reporter.mjs`): `{ results, errors }`, with
 * no verdict of its own — the verdict is what the reporter returns to
 * Playwright. The cases in that file are the account of what ran, so a non-zero
 * exit code beside a non-passing result is explained by that result and is
 * already recorded as `FAIL`; reading the exit code alone is what put
 * `PROVIDER_FAULT_RETRY_FAILED` on a case that had produced a usable report,
 * which the suite report then printed as a provider fault (#1695).
 *
 * The code therefore stays for the exit code the report cannot explain: no
 * usable report at all, or a report whose every result passed (or that
 * reported none) while the process still exited non-zero — a Playwright global
 * error, which the reporter writes a report for and then fails on.
 */
export function retryProblem({ code, reported }) {
  if (reported === undefined) return code !== 0 ? retryFailed(code) : retryReportMissing;
  if (code === 0) return undefined;
  const results = Array.isArray(reported.results) ? reported.results : [];
  return results.some(result => result?.outcome !== 'PASS') ? undefined : retryFailed(code);
}
