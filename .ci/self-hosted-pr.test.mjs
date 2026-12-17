// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { createTest } from '../test/support/tagged/compat.mjs';
import { createPlan } from '../test/support/tagged/plan.mjs';
import { SELF_HOSTED_MOCKED_SHARDS, buildMockedMatrix } from './mocked-matrix.mjs';
import {
  SELF_HOSTED_LIGHT_RUNNER,
  SELF_HOSTED_PR_ARM64_RUNNER,
  SELF_HOSTED_PR_POLICY_RUNNER,
  SELF_HOSTED_HEAVY_RUNNER,
  SELF_HOSTED_PR_RUNNER,
  SELF_HOSTED_RUNNER,
  pullRequestTrust,
  route,
  routingOptions,
} from './tier-policy.mjs';

const { test } = createTest(import.meta.url, { tags: ['category:ut', 'os:linux', 'arch:amd64', 'arch:arm64'] });
const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const workflowsDir = join(repository, '.github/workflows');
const readWorkflow = name => readFileSync(join(workflowsDir, name), 'utf8').replaceAll('\r\n', '\n');
const jobsOf = text => Object.fromEntries(
  text.slice(text.indexOf('\njobs:\n')).split(/\n(?=  [\w-]+:\n)/).slice(1)
    .map(block => [block.match(/^  ([\w-]+):/)[1], block]),
);
const ci = jobsOf(readWorkflow('ci.yml'));
const runsOf = block => block.match(/^    runs-on: \$\{\{ (.+) \}\}$/m)?.[1];

// A member who opened the PR from their own fork and pushed the head themselves.
const prEvent = ({ author = 'alice', association = 'MEMBER', headOwner = author } = {}) => ({
  pull_request: {
    user: { login: author },
    author_association: association,
    head: { repo: headOwner === null ? null : { owner: { login: headOwner } } },
  },
});

const policyFor = (event, { trusted = true, mergeQueue = false } = {}) =>
  route(event, 'pr', 'jiuwenswarm', null, 'linux-windows', {
    selfHostedMergeQueue: mergeQueue, trustedPr: trusted,
  });

// Evaluates a workflow expression against the outputs the policy job would write.
const evaluate = (expression, { event = 'pull_request', policy, failed = false, matrix = {}, vars = {} }) =>
  runInNewContext(expression, {
    github: { event_name: event, actor: policy.self_hosted_pr ? 'alice' : 'mallory', event: prEvent() },
    contains: (items, value) => items.includes(value),
    vars,
    matrix,
    needs: {
      policy: {
        outputs: failed ? {} : Object.fromEntries(Object.entries(policy).map(([key, value]) => [key, String(value)])),
      },
    },
    fromJSON: JSON.parse,
  }, { timeout: 100 });

test('only an owner, member or collaborator pushing to their own fork is a trusted pull request', () => {
  for (const association of ['OWNER', 'MEMBER', 'COLLABORATOR']) {
    assert.equal(pullRequestTrust(prEvent({ association }), 'alice').trusted, true, association);
  }
  for (const association of ['CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', 'FIRST_TIMER', 'NONE', 'MANNEQUIN', null, 'member']) {
    assert.equal(pullRequestTrust(prEvent({ association }), 'alice').trusted, false, String(association));
  }
  // The head branch must be in the author's own fork, not someone else's.
  assert.equal(pullRequestTrust(prEvent({ headOwner: 'mallory' }), 'alice').trusted, false);
  assert.equal(pullRequestTrust(prEvent({ headOwner: 'openJiuwen-ai' }), 'alice').trusted, false);
  // A deleted head fork carries no repository.
  assert.equal(pullRequestTrust(prEvent({ headOwner: null }), 'alice').trusted, false);
  // Someone else pushed to the member's branch: a fork collaborator, or a
  // maintainer through "Allow edits by maintainers".
  for (const actor of ['mallory', 'bob', 'Alice', '', undefined]) {
    assert.equal(pullRequestTrust(prEvent(), actor).trusted, false, String(actor));
  }
  // Unreadable or non-PR event data.
  for (const payload of [undefined, null, {}, { pull_request: {} }, { pull_request: { user: { login: '' } } }]) {
    assert.equal(pullRequestTrust(payload, 'alice').trusted, false, JSON.stringify(payload));
  }
  assert.match(pullRequestTrust(prEvent({ association: 'CONTRIBUTOR' }), 'alice').reason, /CONTRIBUTOR/);
  assert.match(pullRequestTrust(prEvent(), 'mallory').reason, /mallory is not the author alice/);
});

test('routingOptions reads CI_SELF_HOSTED_MERGE_QUEUE and GITHUB_ACTOR', () => {
  const env = { GITHUB_ACTOR: 'alice' };
  assert.deepEqual(
    { ...routingOptions(env, prEvent()), trustReason: undefined },
    { selfHostedMergeQueue: false, selfHostedManual: false, trustedPr: true, trustReason: undefined, signMacos: false },
  );
  assert.equal(routingOptions({ GITHUB_ACTOR: 'mallory' }, prEvent()).trustedPr, false);
  assert.equal(routingOptions({ CI_SELF_HOSTED_MERGE_QUEUE: 'true' }, {}).selfHostedMergeQueue, true);
  // A manual run joins a pool only when the repository opts in.
  assert.equal(routingOptions({ CI_SELF_HOSTED_MANUAL: 'true' }, {}).selfHostedManual, true);
  assert.equal(routingOptions({ CI_SELF_HOSTED_MANUAL: 'false' }, {}).selfHostedManual, false);
  // The signed-chain request arrives as an env var from ci.yml's policy job.
  assert.equal(routingOptions({ CI_REQUESTED_MACOS_SIGN: 'true' }, prEvent()).signMacos, true);
  assert.equal(routingOptions({ CI_REQUESTED_MACOS_SIGN: 'false' }, prEvent()).signMacos, false);
  assert.equal(routingOptions({}, prEvent()).signMacos, false);
});

test('a trusted pull request uses the self-hosted pool without a repo variable', () => {
  const policy = policyFor('pull_request');
  assert.equal(policy.profile, 'pr');
  assert.equal(policy.self_hosted_pr, true);
  assert.equal(policy.self_hosted, true);
  assert.equal(policy.self_hosted_merge_queue, false);
  for (const key of ['ut_runner', 'light_runner']) {
    assert.deepEqual(JSON.parse(policy[key]), [...SELF_HOSTED_PR_RUNNER], key);
  }

  // Untrusted pull request: everything stays GitHub-hosted.
  const hosted = policyFor('pull_request', { trusted: false });
  assert.equal(hosted.self_hosted_pr, false);
  assert.equal(hosted.self_hosted, false);
  for (const key of ['ut_runner', 'light_runner']) {
    assert.equal(JSON.parse(hosted[key]), 'ubuntu-latest', key);
  }
  // Defaults (no trustedPr) keep the PR pool off.
  assert.equal(route('pull_request').self_hosted_pr, false);
});

test('the architecture sampled by the policy job pins the PR pool, its target and the mocked matrix', () => {
  const priorArch = process.env.CI_RUNNER_ARCH;
  try {
    process.env.CI_RUNNER_ARCH = 'ARM64';
    const arm = policyFor('pull_request');
    assert.equal(arm.self_hosted_pr, true);
    assert.equal(arm.target_arch, 'arm64');
    for (const key of ['ut_runner', 'light_runner']) {
      assert.deepEqual(JSON.parse(arm[key]), [...SELF_HOSTED_PR_ARM64_RUNNER], key);
    }
    // The policy job samples the shared pool, so it never pins an architecture.
    assert.deepEqual(evaluate(runsOf(ci.policy), { policy: arm }), [...SELF_HOSTED_PR_POLICY_RUNNER]);

    const plan = createPlan([{
      id: 'fresh', source: 'test/fresh.spec.ts', sourceHash: 'a'.repeat(64), runner: 'playwright',
      tags: ['category:e2e', 'os:linux', 'arch:amd64', 'arch:arm64', 'model:mock', 'isolation:fresh'],
    }], {
      revision: 'candidate', profile: 'pr', targets: [{ os: 'linux', arch: 'arm64' }],
      execution: { backend: 'jiuwenswarm' },
    });
    const matrix = buildMockedMatrix(plan, { selfHostedPr: true, runnerArch: 'ARM64' });
    assert.ok(matrix.include.length > 0);
    for (const entry of matrix.include) {
      assert.deepEqual(entry.runner, [...SELF_HOSTED_PR_ARM64_RUNNER], entry.shard);
      assert.equal(entry.target_arch, 'arm64', entry.shard);
    }

    process.env.CI_RUNNER_ARCH = 'X64';
    const x64 = policyFor('pull_request');
    assert.equal(x64.target_arch, 'amd64');
    for (const key of ['ut_runner', 'light_runner']) {
      assert.deepEqual(JSON.parse(x64[key]), [...SELF_HOSTED_PR_RUNNER], key);
    }
  } finally {
    if (priorArch === undefined) delete process.env.CI_RUNNER_ARCH;
    else process.env.CI_RUNNER_ARCH = priorArch;
  }
});

test('trustedPr never routes other events, and the merge queue keeps its own pools', () => {
  for (const event of ['workflow_dispatch', 'workflow_call', 'schedule', 'push']) {
    for (const profile of ['pr', 'merge', 'daily', 'release', 'package']) {
      const policy = route(event, profile, 'jiuwenswarm', null, 'linux-windows', {
        selfHostedMergeQueue: true, trustedPr: true,
      });
      assert.equal(policy.self_hosted_pr, false, `${event}/${profile}`);
      assert.equal(policy.self_hosted, false, `${event}/${profile}`);
      for (const key of ['ut_runner', 'light_runner']) {
        assert.equal(JSON.parse(policy[key]), 'ubuntu-latest', `${event}/${profile} ${key}`);
      }
    }
  }
  const queue = policyFor('merge_group', { mergeQueue: true });
  assert.equal(queue.self_hosted_pr, false);
  assert.equal(queue.self_hosted, true);
  assert.deepEqual(JSON.parse(queue.ut_runner), [...SELF_HOSTED_HEAVY_RUNNER]);
  assert.deepEqual(JSON.parse(queue.light_runner), [...SELF_HOSTED_LIGHT_RUNNER]);
  // The PR pool shares no pool label with either merge-queue pool, so a PR
  // runner can never pick up a merge-queue job or the other way round.
  const poolLabel = runner => runner.filter(label => !['self-hosted', 'Linux', 'X64'].includes(label));
  assert.deepEqual(poolLabel([...SELF_HOSTED_PR_RUNNER]), ['sciencediscovery-pr']);
  for (const other of [SELF_HOSTED_RUNNER, SELF_HOSTED_LIGHT_RUNNER]) {
    assert.ok(!poolLabel([...other]).includes('sciencediscovery-pr'));
    assert.ok(!poolLabel([...SELF_HOSTED_PR_RUNNER]).includes(poolLabel([...other])[0]));
  }
});

test('mocked E2E shards of a trusted pull request run on the PR pool', () => {
  const descriptor = (id, extra) => ({
    id,
    source: `test/${id}.spec.ts`,
    sourceHash: 'a'.repeat(64),
    runner: 'playwright',
    tags: ['category:e2e', 'os:linux', 'arch:amd64', 'model:mock', ...extra],
  });
  const plan = createPlan([
    descriptor('fresh', ['isolation:fresh']),
    descriptor('journey', ['isolation:session']),
    descriptor('research', ['fixture:research']),
  ], { revision: 'candidate', profile: 'pr', targets: [{ os: 'linux', arch: 'amd64' }], execution: { backend: 'jiuwenswarm' } });

  const pr = buildMockedMatrix(plan, { selfHostedPr: true });
  assert.ok(pr.include.length > 0);
  for (const entry of pr.include) {
    assert.ok(SELF_HOSTED_MOCKED_SHARDS.has(entry.shard), entry.shard);
    assert.deepEqual(entry.runner, [...SELF_HOSTED_PR_RUNNER], entry.shard);
    assert.equal(entry.self_hosted, true, entry.shard);
  }
  for (const entry of buildMockedMatrix(plan, {}).include) {
    assert.equal(entry.runner, 'ubuntu-latest', entry.shard);
    assert.equal(entry.self_hosted, false, entry.shard);
  }
  // The merge-queue pool wins if both were ever set.
  for (const entry of buildMockedMatrix(plan, { selfHostedMergeQueue: true, selfHostedPr: true }).include) {
    assert.deepEqual(entry.runner, [...SELF_HOSTED_HEAVY_RUNNER], entry.shard);
  }
});

test('ci.yml routes trusted PR jobs to the PR pool after sampling the shared runner pool', () => {
  const trusted = policyFor('pull_request');
  const untrusted = policyFor('pull_request', { trusted: false });
  const pool = [...SELF_HOSTED_PR_RUNNER];

  // Only a trusted PR can sample the shared runner pool.
  const policyRuns = runsOf(ci.policy);
  assert.deepEqual(evaluate(policyRuns, { policy: trusted }), [...SELF_HOSTED_PR_POLICY_RUNNER]);
  assert.equal(evaluate(policyRuns, { policy: untrusted }), 'ubuntu-latest');
  assert.doesNotMatch(ci.policy, /CI_SELF_HOSTED_PR/);
  for (const output of ['self_hosted_pr', 'self_hosted', 'light_runner']) {
    assert.match(ci.policy, new RegExp(`${output}: \\$\\{\\{ steps\\.policy\\.outputs\\.${output} \\}\\}`), output);
  }
  assert.match(ci['e2e-plan'], /CI_SELF_HOSTED_PR: \$\{\{ needs\.policy\.outputs\.self_hosted_pr \}\}/);

  for (const name of ['l1', 'e2e-plan', 'coverage', 'merge-gate', 'ut', 'st', 'desktop-mocked']) {
    const expression = runsOf(ci[name]);
    assert.ok(expression, `${name} has a dynamic runs-on`);
    assert.deepEqual(evaluate(expression, { policy: trusted }), pool, `${name} trusted`);
    assert.equal(evaluate(expression, { policy: untrusted }), 'ubuntu-latest', `${name} untrusted`);
  }
  // merge-gate runs with always(): a failed policy falls back to GitHub-hosted.
  assert.equal(evaluate(runsOf(ci['merge-gate']), { policy: trusted, failed: true }), 'ubuntu-latest');

  // Self-hosted runs use the local cache instead of the remote caches.
  for (const name of ['l1', 'e2e-plan', 'ut', 'st', 'desktop-mocked']) {
    const cache = ci[name].match(/^          cache: \$\{\{ (.+) \}\}$/m)[1];
    assert.equal(evaluate(cache, { policy: trusted }), '', name);
    assert.equal(evaluate(cache, { policy: untrusted }), 'pnpm', name);
  }
});

test('binary, Docker and desktop installers never leave GitHub-hosted runners', () => {
  assert.match(ci.binary, /^    runs-on: \$\{\{ matrix\.runner \}\}$/m);
  assert.match(ci.binary, /runner: ubuntu-latest/);
  assert.match(ci.binary, /runner: ubuntu-24\.04-arm/);
  assert.doesNotMatch(ci.binary, /self-hosted|self_hosted|build_runner/);

  assert.match(ci.docker, /^    runs-on: ubuntu-latest$/m);
  assert.match(ci['windows-desktop'], /^    runs-on: windows-latest$/m);
  assert.match(ci['macos-desktop'], /^    runs-on: macos-15$/m);
});

test('no credentialed job or other workflow can reach the PR pool', () => {
  // Pool labels are produced by tier-policy.mjs only.
  for (const file of readdirSync(workflowsDir).filter(name => name.endsWith('.yml'))) {
    if (file !== 'ci.yml') assert.doesNotMatch(readWorkflow(file), /sciencediscovery-pr/, file);
  }
  // The real (credentialed) suite has no PR routing at all.
  assert.doesNotMatch(readWorkflow('real-e2e.yml'), /self_hosted_pr|CI_SELF_HOSTED_PR|light_runner|ut_runner/);
  // Jobs in ci.yml that read secrets keep fixed GitHub-hosted runners.
  for (const [name, block] of Object.entries(ci)) {
    if (!/\bsecrets\./.test(block)) continue;
    assert.doesNotMatch(block, /^    runs-on: .*needs\.policy/m, name);
  }
});
