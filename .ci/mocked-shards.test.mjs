// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createTest } from '../test/support/tagged/compat.mjs';
import { createPlan, subplan, verifyResults } from '../test/support/tagged/plan.mjs';
import { mockedBatches, mockedShards, assertMockedOrder, swarmChecks } from '../test/support/tagged/execution.mjs';
import { reconcileMocked } from './mocked-report.mjs';
const { test } = createTest(import.meta.url, { tags: ['category:ut', 'os:linux', 'arch:amd64', 'arch:arm64'] });
const descriptor = (id, extra = []) => ({ id, source: `test/${id}.spec.ts`, sourceHash: 'a'.repeat(64), runner: 'playwright', tags: ['category:e2e', 'os:linux', 'arch:amd64', 'arch:arm64', 'model:mock', ...extra] });
const catalog = [descriptor('fresh', ['isolation:fresh']), descriptor('settings', ['isolation:global']), descriptor('journey', ['isolation:session']), descriptor('research', ['fixture:research']), descriptor('literature', ['fixture:literature'])];
const plan = (entries = catalog, backend = 'jiuwenswarm') => createPlan(entries, { revision: 'candidate', profile: 'pr', targets: [{ os: 'linux', arch: 'amd64' }], execution: { backend } });
const pass = e => ({ key: e.key, outcome: 'PASS', actualTarget: e.target, actualBackend: e.backend });
function evidence(t, p = plan()) {
  const root = mkdtempSync(join(tmpdir(), 'mocked-shards-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const shard of mockedShards(p)) {
    const base = join(root, `mocked-e2e-results-${shard.name}`), dir = join(base, 'e2e/tagged');
    mkdirSync(dir, { recursive: true });
    const worker = subplan(p, p.entries.filter(e => shard.keys.includes(e.key)));
    writeFileSync(join(dir, 'plan.json'), JSON.stringify(worker));
    writeFileSync(join(dir, 'summary.json'), JSON.stringify(verifyResults(worker, worker.entries.map(pass))));
  }
  // The checks land where the run writes them: the batch key that carries
  // them, which is the same projection shared.mjs turns into CI_RESULTS_DIR.
  for (const batch of mockedBatches(p).filter(batch => batch.checks.length)) {
    const checkDir = join(root, `mocked-e2e-results-${batch.shard}`, batch.key, 'e2e'); mkdirSync(checkDir, { recursive: true });
    writeFileSync(join(checkDir, 'jiuwenswarm-checks.json'), JSON.stringify(batch.checks.map(name => ({ name, outcome: 'PASS' }))));
  }
  return root;
}
const file = (root, path) => join(root, 'mocked-e2e-results-standard-config', path);

test('mocked partitions keep standard fixtures and select the same cases for each backend', () => {
  const a = plan(), b = plan(catalog, 'legacy'), shards = mockedShards(a);
  assert.deepEqual(shards.map(s => [s.name, s.fixture, s.keys.length]), [
    ['literature', 'literature', 1], ['research', 'research', 1], ['standard-config', 'standard', 2], ['standard-journeys', 'standard', 1],
  ]);
  assert.deepEqual(shards.flatMap(s => s.keys).sort(), a.entries.map(e => e.key).sort());
  assert.deepEqual(a.entries.map(e => e.id), b.entries.map(e => e.id));
  assert.deepEqual(shards.flatMap(s => s.checks), swarmChecks);
  assert.deepEqual(mockedShards(b).flatMap(s => s.checks), []);
  assert.throws(() => mockedShards(plan([descriptor('new')])), /MOCKED_ISOLATION_REQUIRED/);
  assert.throws(() => mockedShards(plan([descriptor('one', ['isolation:global']), { ...descriptor('two', ['isolation:session']), source: 'test/one.spec.ts' } ])), /SPLIT_MOCKED_FILE/);
});

test('the complete local run can execute every mocked partition serially', () => {
  const p = plan(), batches = mockedBatches(p);
  assert.deepEqual(batches.flatMap(batch => batch.entries.map(entry => entry.key)).sort(), p.entries.map(entry => entry.key).sort());
  assert.equal(batches.filter(batch => batch.checks.length > 0).length, 1);
  assert.deepEqual(batches.map(batch => batch.key), [
    'mocked-literature', 'mocked-research', 'mocked-standard-config-fresh',
    'mocked-standard-config-global', 'mocked-standard-journeys',
  ]);
  assert.ok(batches.find(batch => batch.key === 'mocked-standard-config-fresh').entries.every(entry => entry.tags.includes('isolation:fresh')));
  assert.ok(batches.find(batch => batch.key === 'mocked-standard-config-global').entries.every(entry => entry.tags.includes('isolation:global')));
  assert.deepEqual(batches.find(batch => batch.key === 'mocked-standard-config-global').checks, swarmChecks);
  assert.deepEqual(batches.find(batch => batch.key === 'mocked-standard-journeys').checks, []);
});

test('fresh-library journeys precede global mutation and cannot run with multiple workers', () => {
  const fresh = catalog[0], global = catalog[1], session = catalog[2], config = { workers: 1, fullyParallel: false };
  assert.doesNotThrow(() => assertMockedOrder([session, fresh, global], config));
  assert.throws(() => assertMockedOrder([global, fresh], config), /MUST_RUN_FIRST/);
  assert.throws(() => assertMockedOrder([fresh], { ...config, workers: 2 }), /SERIAL_WORKER/);
  assert.throws(() => assertMockedOrder([fresh], { ...config, fullyParallel: true }), /SERIAL_WORKER/);
});

test('complete mocked browser and supplemental evidence passes for both backends', t => {
  for (const backend of ['jiuwenswarm', 'legacy']) {
    const p = plan(catalog, backend), root = evidence(t, p);
    const result = reconcileMocked(p, root);
    assert.equal(result.status, 'PASS'); assert.equal(result.planned, 5); assert.equal(result.passed, 5);
  }
});

test('Web UI-ST requires browser results without the full mocked suite supplemental checks', t => {
  const full = plan();
  const web = subplan({ ...full, suite: 'web-ui-st' }, full.entries.filter(entry => entry.id === 'settings'));
  assert.deepEqual(mockedShards(web).flatMap(shard => shard.checks), []);
  assert.deepEqual(mockedShards(full).flatMap(shard => shard.checks), swarmChecks);
  const root = evidence(t, web);
  assert.equal(reconcileMocked(web, root).status, 'PASS');
  const wrongSuite = subplan(full, web.entries);
  writeFileSync(file(root, 'e2e/tagged/plan.json'), JSON.stringify(wrongSuite));
  assert.ok(reconcileMocked(web, root).problems.some(problem => problem.includes('SHARD_IDENTITY_MISMATCH')));
});

test('missing worker, skipped case, duplicate result and failed driver cannot produce a green suite', t => {
  for (const mutation of ['missing', 'skipped', 'duplicate', 'driver']) {
    const p = plan(), root = evidence(t, p), path = file(root, 'e2e/tagged/summary.json');
    const summary = JSON.parse(readFileSync(path));
    if (mutation === 'missing') rmSync(path);
    else {
      if (mutation === 'skipped') summary.results[0].outcome = 'SKIPPED';
      if (mutation === 'duplicate') summary.results.push(summary.results[0]);
      if (mutation === 'driver') summary.status = 'FAIL';
      writeFileSync(path, JSON.stringify(summary));
    }
    assert.equal(reconcileMocked(p, root).exitCode, 1, mutation);
  }
});

test('mocked reconciliation rejects source, revision, backend and case-set drift', t => {
  for (const mutation of ['source', 'revision', 'backend', 'case-set']) {
    const p = plan(), root = evidence(t, p), path = file(root, 'e2e/tagged/plan.json');
    let worker = JSON.parse(readFileSync(path));
    if (mutation === 'source') worker.entries[0].sourceHash = 'b'.repeat(64);
    if (mutation === 'revision') worker.revision = 'other';
    if (mutation === 'backend') {
      const other = plan(catalog, 'legacy');
      worker = subplan(other, other.entries.filter(e => ['fresh', 'settings'].includes(e.id)));
    }
    if (mutation === 'case-set') worker.entries.pop();
    const drift = subplan(worker, worker.entries);
    writeFileSync(path, JSON.stringify(drift));
    writeFileSync(file(root, 'e2e/tagged/summary.json'), JSON.stringify(verifyResults(drift, drift.entries.map(pass))));
    assert.ok(reconcileMocked(p, root).problems.some(p => p.includes('SHARD_IDENTITY_MISMATCH')), mutation);
  }
});

test('a failed case remains executed and failed in the suite totals', t => {
  const p = plan(), root = evidence(t, p), path = file(root, 'e2e/tagged/summary.json');
  const summary = JSON.parse(readFileSync(path));
  summary.results[0].outcome = 'FAIL'; summary.status = 'FAIL';
  writeFileSync(path, JSON.stringify(summary));
  const result = reconcileMocked(p, root);
  assert.equal(result.status, 'FAIL'); assert.equal(result.executed, 5);
  assert.equal(result.passed, 4); assert.equal(result.failed, 1);
  assert.ok(!result.problems.some(p => p.startsWith('NOT_RUN:')));
});

test('a retried batch keeps reconciliation strict about a second checks artifact', t => {
  // A daily/release case failure repeats the failed cases in an isolated
  // worktree whose results directory is `<batch>-retry`, next to the batch
  // that ran the checks. The retry launch config turns the checks off
  // (retry-runner.mjs), so such a directory holds case results only. This is
  // an audit-invariance guard, not a reproduction of that configuration bug:
  // it holds before and after the retry fix, and it fails if the report ever
  // starts tolerating a stray checks file.
  const p = plan(), root = evidence(t, p);
  const checkKey = mockedBatches(p).find(batch => batch.checks.length).key;
  const retryDir = file(root, `${checkKey}-retry`);
  mkdirSync(join(retryDir, 'e2e/tagged'), { recursive: true });
  writeFileSync(join(retryDir, 'e2e/tagged/results.json'), JSON.stringify({ retried: true }));
  assert.equal(existsSync(join(retryDir, 'e2e/jiuwenswarm-checks.json')), false);
  assert.equal(reconcileMocked(p, root).status, 'PASS');

  // A checks artifact anywhere outside the one designated batch directory —
  // including a retry directory and a concurrent local sub-lane — still fails.
  for (const stray of [`${checkKey}-retry`, 'mocked-standard-config-global-2']) {
    const directory = file(root, join(stray, 'e2e'));
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'jiuwenswarm-checks.json'), JSON.stringify(swarmChecks.map(name => ({ name, outcome: 'PASS' }))));
    const verdict = reconcileMocked(p, root);
    assert.equal(verdict.exitCode, 1, stray);
    assert.ok(verdict.problems.some(problem => problem.includes('UNEXPECTED_SWARM_CHECKS')), stray);
    rmSync(join(directory, 'jiuwenswarm-checks.json'));
  }
  assert.equal(reconcileMocked(p, root).status, 'PASS');
});

test('supplemental checks must run once, in order, on their designated stack', t => {
  for (const mutation of ['missing', 'omitted', 'duplicate', 'failed', 'order', 'wrong-worker', 'wrong-batch']) {
    const p = plan(), root = evidence(t, p), path = file(root, 'mocked-standard-config-global/e2e/jiuwenswarm-checks.json');
    const checks = JSON.parse(readFileSync(path));
    if (mutation === 'missing') rmSync(path);
    else if (mutation === 'wrong-worker') {
      // A sibling shard's own batch directory, which is where a checks run on
      // that stack would actually write.
      const dest = join(root, 'mocked-e2e-results-standard-journeys/mocked-standard-journeys/e2e'); mkdirSync(dest, { recursive: true });
      writeFileSync(join(dest, 'jiuwenswarm-checks.json'), JSON.stringify(checks));
    } else if (mutation === 'wrong-batch') {
      // The other standard-config stack: the checks belong to the global one.
      const dest = file(root, 'mocked-standard-config-fresh/e2e'); mkdirSync(dest, { recursive: true });
      writeFileSync(join(dest, 'jiuwenswarm-checks.json'), JSON.stringify(checks));
    } else {
      if (mutation === 'omitted') checks.pop();
      if (mutation === 'duplicate') checks.push(checks[0]);
      if (mutation === 'failed') checks[0].outcome = 'FAIL';
      if (mutation === 'order') checks.reverse();
      writeFileSync(path, JSON.stringify(checks));
    }
    assert.equal(reconcileMocked(p, root).exitCode, 1, mutation);
  }
});

test('workflow freezes before dispatch and the merge gate reconciles every mocked shard', () => {
  const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const job = name => workflow.split(`  ${name}:\n`)[1].split(/\n  [a-z][a-z-]*:\n/)[0];
  assert.match(job('e2e'), /needs: \[policy, l1, e2e-plan\]/);
  assert.match(job('e2e'), /max-parallel: 5/);
  assert.match(job('e2e'), /fail-fast: false/);
  assert.match(job('e2e'), /runs-on: \$\{\{ matrix\.runner \}\}/);
  assert.match(job('e2e'), /--shard \$\{\{ matrix.shard \}\}/);
  // The summary step reads the stack that actually runs the checks, named by
  // the same batch key the run writes under.
  const checkKey = mockedBatches(plan()).find(batch => batch.checks.length).key;
  assert.ok(job('e2e').includes(`checks=.ci-results/${checkKey}/e2e/jiuwenswarm-checks.log`));
  assert.match(job('merge-gate'), /path: \.ci-mocked-results\n/);
  assert.match(job('merge-gate'), /node \.ci\/mocked-report.mjs \.ci-mocked-plan\/plan.json \.ci-mocked-results/);
  // L3 runs beside L2, so the real suite no longer reconciles mocked shards itself.
  const real = readFileSync(new URL('../.github/workflows/real-e2e.yml', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  assert.doesNotMatch(real, /\.ci-mocked-results|mocked-report\.mjs/);
});
