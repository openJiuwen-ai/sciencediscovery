// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import { pathToFileURL } from 'node:url';

export const CODE_REVIEW_CHECK_NAME = 'launchpad/code-review';
export const CODE_REVIEW_APP_ID = 5016872;
export const DEFAULT_TIMEOUT_MS = 60 * 60 * 1000;
export const DEFAULT_POLL_INTERVAL_MS = 30 * 1000;

export class RetryableApiError extends Error {
  constructor(message, { status = null, retryAfterMs = null } = {}) {
    super(message);
    this.name = 'RetryableApiError';
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

function parseRetryAfterMs(headerValue) {
  if (!headerValue) return null;
  const seconds = Number(headerValue);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  return null;
}

function isRetryableStatus(status) {
  return status === 429 || status >= 500;
}

function timestampOf(value) {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Select the most recent launchpad/code-review check run emitted by sciencediscovery-bot.
 */
export function selectLatestCodeReviewCheckRun(
  checkRuns,
  { checkName = CODE_REVIEW_CHECK_NAME, appId = CODE_REVIEW_APP_ID } = {},
) {
  if (!Array.isArray(checkRuns)) return null;
  const matches = checkRuns.filter(run => run?.name === checkName && run?.app?.id === appId);
  if (!matches.length) return null;
  matches.sort((a, b) => {
    const timeDiff = (timestampOf(b.completed_at) || timestampOf(b.started_at))
      - (timestampOf(a.completed_at) || timestampOf(a.started_at));
    if (timeDiff !== 0) return timeDiff;
    return (Number(b.id) || 0) - (Number(a.id) || 0);
  });
  return matches[0];
}

/**
 * Evaluate whether a launchpad/code-review check run passes, fails, or is still pending.
 */
export function evaluateCodeReviewCheckRun(checkRun) {
  if (!checkRun) {
    return {
      state: 'pending',
      ok: false,
      reason: `${CODE_REVIEW_CHECK_NAME} check run from app ${CODE_REVIEW_APP_ID} not found yet`,
    };
  }
  if (checkRun.status !== 'completed') {
    return {
      state: 'pending',
      ok: false,
      reason: `${CODE_REVIEW_CHECK_NAME} is still ${checkRun.status}`,
    };
  }
  if (checkRun.conclusion === 'success') {
    const ref = checkRun.html_url || checkRun.id || '';
    return {
      state: 'pass',
      ok: true,
      reason: `${CODE_REVIEW_CHECK_NAME} succeeded${ref ? ` (${ref})` : ''}`,
    };
  }
  const title = typeof checkRun.output?.title === 'string' && checkRun.output.title.trim()
    ? `: ${checkRun.output.title.trim()}`
    : '';
  const url = checkRun.html_url ? ` (${checkRun.html_url})` : '';
  return {
    state: 'fail',
    ok: false,
    reason: `${CODE_REVIEW_CHECK_NAME} completed with conclusion=${checkRun.conclusion ?? 'null'}${title}${url}`,
  };
}

export async function fetchCodeReviewCheckRuns({
  repository,
  headSha,
  token,
  fetchImpl = fetch,
  apiBaseUrl = 'https://api.github.com',
  checkName = CODE_REVIEW_CHECK_NAME,
}) {
  const base = apiBaseUrl.replace(/\/+$/, '');
  const url = `${base}/repos/${repository}/commits/${headSha}/check-runs?check_name=${encodeURIComponent(checkName)}&per_page=100`;
  const response = await fetchImpl(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'sciencediscovery-ci-merge-gate',
    },
  });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    const message = `GitHub check-runs API failed (${response.status}): ${body.slice(0, 300)}`;
    if (isRetryableStatus(response.status)) {
      const retryAfterMs = parseRetryAfterMs(response.headers?.get?.('retry-after'));
      throw new RetryableApiError(message, { status: response.status, retryAfterMs });
    }
    throw new Error(message);
  }
  const payload = await response.json();
  return Array.isArray(payload?.check_runs) ? payload.check_runs : [];
}

function defaultSleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export async function waitForCodeReview({
  repository,
  headSha,
  token,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  fetchImpl = fetch,
  sleepImpl = defaultSleep,
  nowImpl = () => Date.now(),
  apiBaseUrl = 'https://api.github.com',
  log = console.log,
}) {
  const deadline = nowImpl() + timeoutMs;
  let lastCheckRun = null;
  let lastResult = null;
  let attempt = 0;

  while (true) {
    attempt += 1;
    let retryDelayMs = null;
    try {
      const checkRuns = await fetchCodeReviewCheckRuns({
        repository,
        headSha,
        token,
        fetchImpl,
        apiBaseUrl,
      });
      lastCheckRun = selectLatestCodeReviewCheckRun(checkRuns);
      lastResult = evaluateCodeReviewCheckRun(lastCheckRun);

      if (lastResult.state === 'pass' || lastResult.state === 'fail') {
        return { ok: lastResult.ok, checkRun: lastCheckRun, result: lastResult, attempts: attempt };
      }
    } catch (error) {
      if (error instanceof RetryableApiError || error?.name === 'TypeError') {
        lastResult = {
          state: 'pending',
          ok: false,
          reason: `transient API error: ${error.message}`,
        };
        if (error instanceof RetryableApiError && error.retryAfterMs !== null) {
          retryDelayMs = error.retryAfterMs;
        }
      } else {
        throw error;
      }
    }

    const remainingMs = deadline - nowImpl();
    if (remainingMs <= 0) {
      return {
        ok: false,
        checkRun: lastCheckRun,
        result: {
          state: 'timeout',
          ok: false,
          reason: `Timed out after ${timeoutMs}ms waiting for ${CODE_REVIEW_CHECK_NAME} on ${headSha} (${lastResult.reason})`,
        },
        attempts: attempt,
      };
    }

    const waitMs = Math.min(Math.max(retryDelayMs ?? pollIntervalMs, 0), remainingMs);
    log(`WAIT [attempt ${attempt}]: ${lastResult.reason}; retrying in ${Math.round(waitMs / 1000)}s`);
    await sleepImpl(waitMs);
  }
}

async function main() {
  const eventName = process.env.GITHUB_EVENT_NAME || '';
  if (eventName === 'merge_group') {
    console.log(`PASS (merge_group): ${CODE_REVIEW_CHECK_NAME} is enforced during the pull_request merge-gate.`);
    return;
  }
  if (eventName !== 'pull_request') {
    console.log(`SKIP (${eventName || 'unknown'}): ${CODE_REVIEW_CHECK_NAME} check only runs on pull_request events.`);
    return;
  }

  const repository = process.env.GITHUB_REPOSITORY || '';
  const headSha = process.env.PR_HEAD_SHA || '';
  const token = process.env.GITHUB_TOKEN || '';
  if (!repository) throw new Error('Missing GITHUB_REPOSITORY');
  if (!headSha) throw new Error('Missing PR_HEAD_SHA');
  if (!token) throw new Error('Missing GITHUB_TOKEN');

  const timeoutMs = Number(process.env.CODE_REVIEW_TIMEOUT_MS || DEFAULT_TIMEOUT_MS);
  const pollIntervalMs = Number(process.env.CODE_REVIEW_POLL_INTERVAL_MS || DEFAULT_POLL_INTERVAL_MS);
  const apiBaseUrl = process.env.GITHUB_API_URL || 'https://api.github.com';

  const outcome = await waitForCodeReview({
    repository,
    headSha,
    token,
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs >= 0 ? timeoutMs : DEFAULT_TIMEOUT_MS,
    pollIntervalMs: Number.isFinite(pollIntervalMs) && pollIntervalMs > 0 ? pollIntervalMs : DEFAULT_POLL_INTERVAL_MS,
    apiBaseUrl,
  });

  if (!outcome.ok) {
    throw new Error(`CI code-review gate failed on ${headSha}: ${outcome.result.reason}`);
  }
  console.log(`PASS: ${outcome.result.reason} on ${headSha}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
