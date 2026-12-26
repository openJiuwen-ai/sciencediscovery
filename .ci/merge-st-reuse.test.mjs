// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { createTest } from '../test/support/tagged/compat.mjs';
import {
  buildStProof,
  canSkipMergeGroupSt,
  extractProofFromZip,
  parseQueuePrNumber,
  ST_PROOF_ARTIFACT,
  ST_PROOF_FILE,
  ST_PROOF_SCHEMA_VERSION,
} from './merge-st-reuse.mjs';
import { gate, route } from './tier-policy.mjs';

const { test } = createTest(import.meta.url, { tags: ['category:ut', 'os:linux', 'arch:amd64', 'arch:arm64'] });

const BASE_SHA = '1'.repeat(40);
const HEAD_SHA = '2'.repeat(40);
const PR_HEAD_SHA = '3'.repeat(40);
const TREE_SHA = '4'.repeat(40);
const OTHER_TREE_SHA = '5'.repeat(40);
const QUEUE_REF = `refs/heads/gh-readonly-queue/main/pr-42-${'a'.repeat(7)}`;

function makeZip(entries, { deflate = false } = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, content } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const raw = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const payload = deflate ? deflateRawSync(raw) : raw;
    const method = deflate ? 8 : 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + payload.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

function validProof(overrides = {}) {
  return {
    schema_version: ST_PROOF_SCHEMA_VERSION,
    event: 'pull_request',
    workflow: '.github/workflows/ci.yml',
    full_st: true,
    pr_number: 42,
    pr_head_sha: PR_HEAD_SHA,
    base_sha: BASE_SHA,
    tree_sha: TREE_SHA,
    run_id: '9001',
    run_attempt: '1',
    ...overrides,
  };
}

function mockFetch({
  prHeadSha = PR_HEAD_SHA,
  prNumber = 42,
  runs,
  jobs = [{ name: 'ST', status: 'completed', conclusion: 'success' }],
  totalCount = jobs.length,
  artifacts,
  zip,
  proof = validProof(),
} = {}) {
  const defaultRuns = [{
    id: 9001,
    run_attempt: 1,
    event: 'pull_request',
    head_sha: prHeadSha,
    path: '.github/workflows/ci.yml',
    status: 'completed',
    created_at: '2026-12-26T00:00:00Z',
  }];
  const defaultArtifacts = [{
    name: ST_PROOF_ARTIFACT,
    expired: false,
    archive_download_url: 'https://api.github.com/repos/org/repo/actions/artifacts/7/zip',
  }];
  const archive = zip ?? makeZip([{ name: ST_PROOF_FILE, content: JSON.stringify(proof) }], { deflate: true });
  return async (url, init = {}) => {
    if (url.endsWith(`/pulls/${prNumber}`)) {
      return new Response(JSON.stringify({ number: prNumber, head: { sha: prHeadSha } }), { status: 200 });
    }
    if (url.includes('/actions/workflows/ci.yml/runs?')) {
      return new Response(JSON.stringify({ workflow_runs: runs ?? defaultRuns }), { status: 200 });
    }
    if (url.includes('/jobs?per_page=100')) {
      return new Response(JSON.stringify({ total_count: totalCount, jobs }), { status: 200 });
    }
    if (url.includes(`/artifacts?name=${ST_PROOF_ARTIFACT}`)) {
      return new Response(JSON.stringify({ artifacts: artifacts ?? defaultArtifacts }), { status: 200 });
    }
    if (url === 'https://api.github.com/repos/org/repo/actions/artifacts/7/zip') {
      assert.equal(init.redirect, 'manual');
      return new Response(null, { status: 302, headers: { location: 'https://blob.example/proof.zip' } });
    }
    if (url === 'https://blob.example/proof.zip') {
      assert.equal(init.headers?.authorization, undefined, 'must not leak GITHUB_TOKEN to blob redirect');
      return new Response(archive, { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };
}

const baseOptions = (overrides = {}) => ({
  eventName: 'merge_group',
  payload: { merge_group: { base_sha: BASE_SHA, head_sha: HEAD_SHA, head_ref: QUEUE_REF } },
  paths: ['services/api/src/server.ts'],
  env: { GITHUB_REPOSITORY: 'org/repo', GITHUB_TOKEN: 'ghs_test' },
  git: args => args[0] === 'rev-parse' ? `${TREE_SHA}\n` : '',
  fetchImpl: mockFetch(),
  ...overrides,
});

test('parseQueuePrNumber extracts PR numbers only from GitHub merge queue refs', () => {
  assert.equal(parseQueuePrNumber(QUEUE_REF), 42);
  assert.equal(parseQueuePrNumber('refs/heads/main'), null);
  assert.equal(parseQueuePrNumber('refs/heads/gh-readonly-queue/main/pr-0-abc1234'), null);
  assert.equal(parseQueuePrNumber(undefined), null);
});

test('buildStProof records tree SHA only for matching two-parent PR merge commits', () => {
  const payload = { pull_request: { number: 42, head: { sha: PR_HEAD_SHA } } };
  const proof = buildStProof({
    eventName: 'pull_request',
    payload,
    runId: 9001,
    runAttempt: 2,
    git: args => args[0] === 'rev-list' ? `${HEAD_SHA} ${BASE_SHA} ${PR_HEAD_SHA}\n` : `${TREE_SHA}\n`,
  });
  assert.deepEqual(proof, validProof({ run_attempt: '2' }));
  assert.equal(buildStProof({
    eventName: 'pull_request',
    payload,
    runId: 9001,
    runAttempt: 1,
    git: () => `${HEAD_SHA} ${BASE_SHA}\n`,
  }), null);
  assert.equal(buildStProof({
    eventName: 'merge_group',
    payload,
    runId: 9001,
    runAttempt: 1,
    git: () => '',
  }), null);
});

test('extractProofFromZip supports stored and deflated single-file proof archives and rejects invalid zips', () => {
  const sample = validProof();
  assert.deepEqual(extractProofFromZip(makeZip([{ name: ST_PROOF_FILE, content: JSON.stringify(sample) }], { deflate: false })), sample);
  assert.deepEqual(extractProofFromZip(makeZip([{ name: ST_PROOF_FILE, content: JSON.stringify(sample) }], { deflate: true })), sample);
  assert.throws(() => extractProofFromZip(makeZip([
    { name: ST_PROOF_FILE, content: '{}' },
    { name: 'extra.txt', content: 'x' },
  ])), /expected 1 entry/);
  assert.throws(() => extractProofFromZip(makeZip([{ name: 'other.json', content: '{}' }])), /unexpected file/);
  assert.throws(() => extractProofFromZip(Buffer.from('not a zip')), /unexpected proof zip size|missing zip/);
});

test('canSkipMergeGroupSt skips only when a single PR passed full ST on the exact candidate tree', async () => {
  const ok = await canSkipMergeGroupSt(baseOptions());
  assert.equal(ok.skip, true);
  assert.match(ok.reason, /reused full ST from PR #42 run 9001/);

  // Fail closed on every discrepancy.
  const cases = [
    ['tree mismatch (main moved or batch merge)', { fetchImpl: mockFetch({ proof: validProof({ tree_sha: OTHER_TREE_SHA }) }) }],
    ['non-full ST proof', { fetchImpl: mockFetch({ proof: validProof({ full_st: false }) }) }],
    ['ST job failed', { fetchImpl: mockFetch({ jobs: [{ name: 'ST', status: 'completed', conclusion: 'failure' }] }) }],
    ['ST job skipped', { fetchImpl: mockFetch({ jobs: [{ name: 'ST', status: 'completed', conclusion: 'skipped' }] }) }],
    ['too many jobs', { fetchImpl: mockFetch({ totalCount: 101 }) }],
    ['expired artifact', { fetchImpl: mockFetch({ artifacts: [{ name: ST_PROOF_ARTIFACT, expired: true, archive_download_url: 'https://api.github.com/x' }] }) }],
    ['workflow change', { paths: ['.github/workflows/ci.yml'] }],
    ['.ci change', { paths: ['.ci/merge-st-reuse.mjs'] }],
    ['tagged harness change', { paths: ['test/support/tagged/shared.mjs'] }],
    ['non-queue ref', { payload: { merge_group: { base_sha: BASE_SHA, head_sha: HEAD_SHA, head_ref: 'refs/heads/main' } } }],
    ['missing token', { env: { GITHUB_REPOSITORY: 'org/repo' } }],
    ['feature disabled', { env: { GITHUB_REPOSITORY: 'org/repo', GITHUB_TOKEN: 'ghs_test', CI_MERGE_ST_REUSE_ENABLED: 'false' } }],
    ['api error', { fetchImpl: async () => new Response('boom', { status: 500 }) }],
    ['docs only', { paths: ['docs/guide.md'] }],
    ['non-merge_group event', { eventName: 'pull_request' }],
  ];
  for (const [label, overrides] of cases) {
    const verdict = await canSkipMergeGroupSt(baseOptions(overrides));
    assert.equal(verdict.skip, false, label);
  }
});

test('route and gate apply PR-ST reuse only to the st job without altering other ST suites', () => {
  const paths = ['apps/desktop/src/views/WorkspacePanel.tsx'];
  const desktopSpecFiles = ['workspace.spec.ts', 'ui-st-smoke.spec.ts'];
  const pr = route('pull_request', 'pr', 'hyperbot', paths, undefined, { desktopSpecFiles });
  assert.equal(pr.run_st, true);
  assert.deepEqual(JSON.parse(pr.desktop_specs), ['apps/desktop/e2e/ui-st-smoke.spec.ts', 'apps/desktop/e2e/workspace.spec.ts']);

  const mergeReuse = route('merge_group', 'merge', 'hyperbot', paths, undefined, { desktopSpecFiles, skipMergeSt: true });
  assert.equal(mergeReuse.run_st, false);
  assert.deepEqual(JSON.parse(mergeReuse.desktop_specs), ['apps/desktop/e2e/ui-st-smoke.spec.ts', 'apps/desktop/e2e/workspace.spec.ts']);

  const needs = Object.fromEntries(
    ['policy', 'l1', 'client-e2e', 'ut', 'st', 'st-legacy', 'st-real', 'desktop-mocked', 'desktop-system',
      'real-merge', 'real-scheduled', 'binary', 'docker', 'windows-desktop', 'windows-installed-e2e', 'macos-desktop']
      .map(name => [name, { result: 'success' }]),
  );
  for (const name of ['st', 'real-scheduled', 'st-real', 'binary', 'docker', 'windows-desktop', 'windows-installed-e2e', 'macos-desktop']) {
    needs[name] = { result: 'skipped' };
  }
  if (mergeReuse.st_suites === '[]') needs['st-legacy'] = { result: 'skipped' };
  if (mergeReuse.desktop_system === '[]') needs['desktop-system'] = { result: 'skipped' };
  needs.policy = { result: 'success', outputs: Object.fromEntries(Object.entries(mergeReuse).map(([k, v]) => [k, String(v)])) };
  assert.deepEqual(gate('merge', needs), []);
  assert.ok(gate('merge', { ...needs, st: { result: 'success' } }).includes('st: expected skipped in merge policy'));

  const mergeFallback = route('merge_group', 'merge', 'hyperbot', paths, undefined, { desktopSpecFiles, skipMergeSt: false });
  assert.equal(mergeFallback.run_st, true);
  needs.policy.outputs = Object.fromEntries(Object.entries(mergeFallback).map(([k, v]) => [k, String(v)]));
  assert.ok(gate('merge', needs).includes('st: skipped'));
  assert.deepEqual(gate('merge', { ...needs, st: { result: 'success' } }), []);
});
