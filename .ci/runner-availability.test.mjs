// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { createTest } from '../test/support/tagged/compat.mjs';
import { pickRunnerArch, probeRunnerAvailability, summarizeRunnerAvailability } from './runner-availability.mjs';
import { SELF_HOSTED_HEAVY_RUNNER, SELF_HOSTED_LIGHT_RUNNER, SELF_HOSTED_PR_ARM64_RUNNER, SELF_HOSTED_PR_RUNNER, route } from './tier-policy.mjs';

const { test } = createTest(import.meta.url, { tags: ['category:ut', 'os:linux', 'arch:amd64', 'arch:arm64'] });

const runner = (status, labels) => ({
  status,
  labels: labels.map(name => ({ name })),
});

test('pickRunnerArch only accepts online Linux pool runners and prefers X64', () => {
  const runners = [
    runner('offline', ['self-hosted', 'Linux', 'X64', 'sciencediscovery-pr']),
    runner('online', ['self-hosted', 'Linux', 'ARM64', 'sciencediscovery-pr']),
  ];
  assert.equal(pickRunnerArch(runners, 'sciencediscovery-pr'), 'ARM64');

  const bothOnline = [
    ...runners,
    runner('online', ['self-hosted', 'Linux', 'X64', 'sciencediscovery-pr']),
  ];
  assert.equal(pickRunnerArch(bothOnline, 'sciencediscovery-pr'), 'X64');
  assert.equal(pickRunnerArch(bothOnline, 'sciencediscovery-light'), null);
});

test('summarizeRunnerAvailability maps all three self-hosted pools', () => {
  const summary = summarizeRunnerAvailability([
    runner('online', ['self-hosted', 'Linux', 'X64', 'sciencediscovery-pr']),
    runner('online', ['self-hosted', 'Linux', 'ARM64', 'sciencediscovery-light']),
    runner('offline', ['self-hosted', 'Linux', 'X64', 'sciencediscovery']),
  ]);
  // The trusted-PR pool is the shared light pool, so pr and light resolve alike.
  assert.deepEqual(summary, { pr: 'ARM64', light: 'ARM64', heavy: null });
});

test('probeRunnerAvailability falls back cleanly when token is missing or API returns 403', async () => {
  const noToken = await probeRunnerAvailability({ repository: 'alice/repo', token: '' });
  assert.equal(noToken.pr, null);
  assert.equal(noToken.light, null);
  assert.equal(noToken.heavy, null);

  const denied = await probeRunnerAvailability({
    repository: 'alice/repo',
    token: 'tok',
    fetchImpl: async () => ({ ok: false, status: 403, json: async () => ({}) }),
  });
  assert.equal(denied.pr, null);
  assert.equal(denied.light, null);
  assert.equal(denied.heavy, null);
  assert.match(denied.reason, /repo:HTTP_403/);
});

test('probeRunnerAvailability falls back to org runners when repo runners do not cover all pools', async () => {
  const calls = [];
  const result = await probeRunnerAvailability({
    repository: 'acme/sciencediscovery',
    token: 'tok',
    fetchImpl: async url => {
      calls.push(url);
      if (url.includes('/repos/')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            total_count: 1,
            runners: [runner('offline', ['self-hosted', 'Linux', 'X64', 'sciencediscovery-pr'])],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          total_count: 2,
          runners: [
            runner('online', ['self-hosted', 'Linux', 'X64', 'sciencediscovery-pr']),
            runner('online', ['self-hosted', 'Linux', 'X64', 'sciencediscovery-light']),
          ],
        }),
      };
    },
  });
  assert.equal(calls.length, 2);
  assert.equal(result.pr, 'X64');
  assert.equal(result.light, 'X64');
  assert.equal(result.heavy, null);
});

test('route falls back to ubuntu-latest when runnerAvailability reports pools unavailable', () => {
  const prFallback = route('pull_request', 'pr', 'jiuwenswarm', null, 'linux-windows', {
    trustedPr: true,
    runnerAvailability: { pr: null, light: null, heavy: null },
  });
  assert.equal(prFallback.self_hosted_pr, false);
  assert.equal(prFallback.self_hosted, false);
  assert.equal(JSON.parse(prFallback.ut_runner), 'ubuntu-latest');
  assert.equal(JSON.parse(prFallback.light_runner), 'ubuntu-latest');

  const prArm = route('pull_request', 'pr', 'jiuwenswarm', null, 'linux-windows', {
    trustedPr: true,
    runnerAvailability: { pr: 'ARM64', light: null, heavy: null },
  });
  assert.equal(prArm.self_hosted_pr, true);
  assert.equal(prArm.target_arch, 'arm64');
  assert.deepEqual(JSON.parse(prArm.ut_runner), [...SELF_HOSTED_PR_ARM64_RUNNER]);
  assert.deepEqual(JSON.parse(prArm.light_runner), [...SELF_HOSTED_PR_ARM64_RUNNER]);

  const prX64 = route('pull_request', 'pr', 'jiuwenswarm', null, 'linux-windows', {
    trustedPr: true,
    runnerAvailability: { pr: 'X64', light: null, heavy: null },
  });
  assert.deepEqual(JSON.parse(prX64.ut_runner), [...SELF_HOSTED_PR_RUNNER]);

  const dailyFallback = route('schedule', 'daily', 'jiuwenswarm', null, 'linux-windows', {
    runnerAvailability: { pr: null, light: null, heavy: null },
  });
  assert.equal(dailyFallback.self_hosted_merge_queue, false);
  assert.equal(dailyFallback.self_hosted, false);
  assert.equal(JSON.parse(dailyFallback.ut_runner), 'ubuntu-latest');
  assert.equal(JSON.parse(dailyFallback.light_runner), 'ubuntu-latest');

  const mqOnline = route('merge_group', 'merge', 'jiuwenswarm', null, 'linux-windows', {
    selfHostedMergeQueue: true,
    runnerAvailability: { pr: null, light: 'X64', heavy: 'X64' },
  });
  assert.equal(mqOnline.self_hosted_merge_queue, true);
  assert.deepEqual(JSON.parse(mqOnline.ut_runner), [...SELF_HOSTED_HEAVY_RUNNER]);
  assert.deepEqual(JSON.parse(mqOnline.light_runner), [...SELF_HOSTED_LIGHT_RUNNER]);
});

test('pickRunnerArch detects an online pool runner that carries no self-hosted label', () => {
  const runners = [runner('online', ['Linux', 'X64', 'sciencediscovery'])];
  assert.equal(pickRunnerArch(runners, 'sciencediscovery'), 'X64');
});

test('pickRunnerArch ignores online runners without the pool label', () => {
  const runners = [runner('online', ['Linux', 'X64', 'other-pool'])];
  assert.equal(pickRunnerArch(runners, 'sciencediscovery'), null);
});

test('probeRunnerAvailability derives the trusted-PR pool from the light pool label', async () => {
  const result = await probeRunnerAvailability({
    repository: 'acme/sciencediscovery',
    token: 'tok',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ total_count: 1, runners: [runner('online', ['Linux', 'X64', 'sciencediscovery-light'])] }),
    }),
  });
  assert.equal(result.pr, 'X64');
  assert.equal(result.light, 'X64');
  assert.equal(result.heavy, null);
});