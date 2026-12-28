// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

const GITHUB_API_BASE = 'https://api.github.com';
const MAX_PAGES = 5;
const REQUEST_TIMEOUT_MS = 10_000;

export const POOL_LABELS = Object.freeze({
  pr: 'sciencediscovery-pr',
  light: 'sciencediscovery-light',
  heavy: 'sciencediscovery',
});

function hasLabel(runner, target) {
  const lowered = target.toLowerCase();
  return Array.isArray(runner?.labels)
    && runner.labels.some(label => String(label?.name ?? label).toLowerCase() === lowered);
}

/**
 * Picks an online Linux runner architecture for the given pool label.
 * Prefers X64 when both architectures are online; returns null when none match.
 */
export function pickRunnerArch(runners, poolLabel) {
  const matching = (Array.isArray(runners) ? runners : []).filter(runner =>
    runner?.status === 'online'
    && hasLabel(runner, 'self-hosted')
    && hasLabel(runner, 'Linux')
    && hasLabel(runner, poolLabel));
  if (matching.some(runner => hasLabel(runner, 'X64'))) return 'X64';
  if (matching.some(runner => hasLabel(runner, 'ARM64'))) return 'ARM64';
  return null;
}

/**
 * Summarizes pool availability from a list of GitHub Actions runner objects.
 */
export function summarizeRunnerAvailability(runners) {
  return {
    pr: pickRunnerArch(runners, POOL_LABELS.pr),
    light: pickRunnerArch(runners, POOL_LABELS.light),
    heavy: pickRunnerArch(runners, POOL_LABELS.heavy),
  };
}

function emptyAvailability(reason) {
  return { pr: null, light: null, heavy: null, reason };
}

async function fetchRunners(url, token, fetchImpl) {
  const runners = [];
  let page = 1;
  while (page <= MAX_PAGES) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    let response;
    try {
      response = await fetchImpl(`${url}?per_page=100&page=${page}`, {
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'X-GitHub-Api-Version': '2022-11-28',
        },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) {
      return { ok: false, status: response.status, runners: [] };
    }
    const data = await response.json();
    const batch = Array.isArray(data?.runners) ? data.runners : [];
    runners.push(...batch);
    if (batch.length < 100 || (typeof data?.total_count === 'number' && runners.length >= data.total_count)) {
      break;
    }
    page += 1;
  }
  return { ok: true, status: 200, runners };
}

/**
 * Probes GitHub Actions self-hosted runners for the repository (and falls back
 * to the owner organization when needed). Fails closed to GitHub-hosted runners
 * (`pr/light/heavy = null`) whenever the token is missing, denied, or no runner
 * is online.
 */
export async function probeRunnerAvailability({
  repository = process.env.GITHUB_REPOSITORY,
  token = process.env.RUNNER_PROBE_TOKEN,
  apiBase = GITHUB_API_BASE,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!token) return emptyAvailability('missing RUNNER_PROBE_TOKEN');
  if (!repository || !repository.includes('/')) return emptyAvailability('missing or invalid GITHUB_REPOSITORY');
  if (typeof fetchImpl !== 'function') return emptyAvailability('fetch is unavailable');

  const [owner] = repository.split('/');
  const notes = [];
  const collected = [];

  try {
    const repoResult = await fetchRunners(`${apiBase}/repos/${repository}/actions/runners`, token, fetchImpl);
    if (repoResult.ok) {
      collected.push(...repoResult.runners);
      notes.push(`repo:${repoResult.runners.length}`);
    } else {
      notes.push(`repo:HTTP_${repoResult.status}`);
    }

    const fromRepo = summarizeRunnerAvailability(collected);
    const allFound = fromRepo.pr !== null && fromRepo.light !== null && fromRepo.heavy !== null;
    if (!allFound) {
      const orgResult = await fetchRunners(`${apiBase}/orgs/${owner}/actions/runners`, token, fetchImpl);
      if (orgResult.ok) {
        collected.push(...orgResult.runners);
        notes.push(`org:${orgResult.runners.length}`);
      } else if (orgResult.status !== 404) {
        notes.push(`org:HTTP_${orgResult.status}`);
      }
    }
  } catch (error) {
    return emptyAvailability(`probe error: ${error?.message ?? String(error)}`);
  }

  const summary = summarizeRunnerAvailability(collected);
  const onlineCount = collected.filter(runner => runner?.status === 'online').length;
  return {
    ...summary,
    reason: `${notes.join(', ')}, online:${onlineCount}`,
  };
}
