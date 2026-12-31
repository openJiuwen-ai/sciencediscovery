// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createTest } from '../test/support/tagged/compat.mjs';
import {
  CODE_REVIEW_APP_ID,
  CODE_REVIEW_CHECK_NAME,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_TIMEOUT_MS,
  evaluateCodeReviewCheckRun,
  selectLatestCodeReviewCheckRun,
  waitForCodeReview,
} from './check-code-review.mjs';

const { test } = createTest(import.meta.url, {
  tags: ['category:ut', 'os:linux', 'os:windows', 'os:macos', 'arch:amd64', 'arch:arm64'],
});

function makeRun(overrides = {}) {
  return {
    id: 1,
    name: CODE_REVIEW_CHECK_NAME,
    app: { id: CODE_REVIEW_APP_ID, slug: 'sciencediscovery-bot' },
    status: 'completed',
    conclusion: 'success',
    started_at: '2026-12-31T01:00:00Z',
    completed_at: '2026-12-31T01:01:00Z',
    html_url: 'https://github.com/openJiuwen-ai/sciencediscovery/runs/1',
    output: { title: '通过' },
    ...overrides,
  };
}

test('selectLatestCodeReviewCheckRun ignores other apps and names and picks the newest run', () => {
  const wrongApp = makeRun({ id: 999, app: { id: 15368 }, completed_at: '2026-12-31T05:00:00Z' });
  const wrongName = makeRun({ id: 998, name: 'other-check', completed_at: '2026-12-31T05:00:00Z' });
  const older = makeRun({ id: 10, conclusion: 'action_required', completed_at: '2026-12-31T01:01:00Z' });
  const newer = makeRun({ id: 11, conclusion: 'success', completed_at: '2026-12-31T02:01:00Z' });

  const selected = selectLatestCodeReviewCheckRun([wrongApp, wrongName, older, newer]);
  assert.equal(selected?.id, 11);
  assert.equal(selectLatestCodeReviewCheckRun([wrongApp, wrongName]), null);
});

test('selectLatestCodeReviewCheckRun breaks timestamp ties by highest numeric id', () => {
  const first = makeRun({ id: 100, conclusion: 'action_required', completed_at: '2026-12-31T02:00:00Z' });
  const second = makeRun({ id: 101, conclusion: 'success', completed_at: '2026-12-31T02:00:00Z' });
  assert.equal(selectLatestCodeReviewCheckRun([first, second])?.id, 101);
});

test('evaluateCodeReviewCheckRun handles missing, pending, success, and action_required', () => {
  assert.equal(evaluateCodeReviewCheckRun(null).state, 'pending');
  assert.equal(evaluateCodeReviewCheckRun(makeRun({ status: 'in_progress', conclusion: null })).state, 'pending');

  const pass = evaluateCodeReviewCheckRun(makeRun({ status: 'completed', conclusion: 'success' }));
  assert.equal(pass.state, 'pass');
  assert.equal(pass.ok, true);

  const fail = evaluateCodeReviewCheckRun(makeRun({
    status: 'completed',
    conclusion: 'action_required',
    output: { title: '发现问题' },
  }));
  assert.equal(fail.state, 'fail');
  assert.equal(fail.ok, false);
  assert.match(fail.reason, /action_required/);
  assert.match(fail.reason, /发现问题/);
});

test('waitForCodeReview polls until completion and passes on success', async () => {
  const responses = [
    [],
    [makeRun({ status: 'in_progress', conclusion: null })],
    [makeRun({ status: 'completed', conclusion: 'success' })],
  ];
  let index = 0;
  let now = 0;
  const sleeps = [];

  const outcome = await waitForCodeReview({
    repository: 'openJiuwen-ai/sciencediscovery',
    headSha: 'abc123',
    token: 'tok',
    timeoutMs: 60_000,
    pollIntervalMs: 10_000,
    nowImpl: () => now,
    sleepImpl: async ms => {
      sleeps.push(ms);
      now += ms;
    },
    log: () => {},
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ check_runs: responses[index++] ?? [] }),
    }),
  });

  assert.equal(outcome.ok, true);
  assert.equal(outcome.result.state, 'pass');
  assert.equal(outcome.attempts, 3);
  assert.deepEqual(sleeps, [10_000, 10_000]);
});

test('waitForCodeReview fails immediately on action_required', async () => {
  let called = 0;
  const outcome = await waitForCodeReview({
    repository: 'openJiuwen-ai/sciencediscovery',
    headSha: 'def456',
    token: 'tok',
    timeoutMs: 60_000,
    pollIntervalMs: 10_000,
    log: () => {},
    fetchImpl: async () => {
      called += 1;
      return {
        ok: true,
        json: async () => ({ check_runs: [makeRun({ conclusion: 'action_required', output: { title: '发现问题' } })] }),
      };
    },
  });

  assert.equal(outcome.ok, false);
  assert.equal(outcome.result.state, 'fail');
  assert.equal(called, 1);
});

test('waitForCodeReview times out when check run stays pending', async () => {
  let now = 0;
  const outcome = await waitForCodeReview({
    repository: 'openJiuwen-ai/sciencediscovery',
    headSha: 'ghi789',
    token: 'tok',
    timeoutMs: 25_000,
    pollIntervalMs: 15_000,
    nowImpl: () => now,
    sleepImpl: async ms => {
      now += ms;
    },
    log: () => {},
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ check_runs: [] }),
    }),
  });

  assert.equal(outcome.ok, false);
  assert.equal(outcome.result.state, 'timeout');
  assert.match(outcome.result.reason, /Timed out/);
});

test('waitForCodeReview retries transient 5xx and 429 responses before succeeding', async () => {
  let index = 0;
  let now = 0;
  const sleeps = [];
  const responses = [
    {
      ok: false,
      status: 502,
      headers: new Headers(),
      text: async () => 'Bad Gateway',
    },
    {
      ok: false,
      status: 429,
      headers: new Headers({ 'retry-after': '5' }),
      text: async () => 'Rate limited',
    },
    {
      ok: true,
      json: async () => ({ check_runs: [makeRun({ conclusion: 'success' })] }),
    },
  ];

  const outcome = await waitForCodeReview({
    repository: 'openJiuwen-ai/sciencediscovery',
    headSha: 'jkl012',
    token: 'tok',
    timeoutMs: 60_000,
    pollIntervalMs: 10_000,
    nowImpl: () => now,
    sleepImpl: async ms => {
      sleeps.push(ms);
      now += ms;
    },
    log: () => {},
    fetchImpl: async () => responses[index++],
  });

  assert.equal(outcome.ok, true);
  assert.equal(outcome.attempts, 3);
  assert.deepEqual(sleeps, [10_000, 5_000]);
});

test('waitForCodeReview fails immediately on non-retryable 4xx responses', async () => {
  let called = 0;
  await assert.rejects(
    () => waitForCodeReview({
      repository: 'openJiuwen-ai/sciencediscovery',
      headSha: 'mno345',
      token: 'tok',
      timeoutMs: 60_000,
      pollIntervalMs: 10_000,
      log: () => {},
      fetchImpl: async () => {
        called += 1;
        return {
          ok: false,
          status: 404,
          headers: new Headers(),
          text: async () => 'Not Found',
        };
      },
    }),
    /404/,
  );
  assert.equal(called, 1);
});

test('merge-gate workflow wires checks: read, polling step, and sufficient timeout', () => {
  const ciYml = readFileSync(resolve(import.meta.dirname, '../.github/workflows/ci.yml'), 'utf8');
  const mergeGateStart = ciYml.indexOf('\n  merge-gate:\n');
  assert.ok(mergeGateStart >= 0, 'merge-gate job must exist in ci.yml');
  const mergeGate = ciYml.slice(mergeGateStart);

  assert.match(mergeGate, /checks:\s*read/);
  assert.match(mergeGate, /node \.ci\/check-code-review\.mjs/);

  const timeoutMatch = mergeGate.match(/^\s*timeout-minutes:\s*(\d+)/m);
  assert.ok(timeoutMatch, 'merge-gate must declare timeout-minutes');
  const jobTimeoutMinutes = Number(timeoutMatch[1]);
  const scriptTimeoutMinutes = DEFAULT_TIMEOUT_MS / 60_000;
  assert.ok(
    jobTimeoutMinutes > scriptTimeoutMinutes,
    `merge-gate timeout-minutes (${jobTimeoutMinutes}) must exceed DEFAULT_TIMEOUT_MS (${scriptTimeoutMinutes}m)`,
  );
  assert.ok(scriptTimeoutMinutes >= 60, `DEFAULT_TIMEOUT_MS (${scriptTimeoutMinutes}m) should be at least 60m`);
  assert.ok(DEFAULT_POLL_INTERVAL_MS >= 30_000, 'DEFAULT_POLL_INTERVAL_MS should be at least 30s');
});
