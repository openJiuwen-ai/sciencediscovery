// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { createTest } from '../test/support/tagged/compat.mjs';
import { planGroups } from '../test/support/tagged/scheduler.mjs';
import { filterStIds, selectMainSt } from './st-selection.mjs';
import { gate, route } from './tier-policy.mjs';

const { test } = createTest(import.meta.url, { tags: ['category:ut', 'os:linux', 'arch:amd64'] });
const entry = (source, id = source, runner = 'node', tags = []) => ({ source, id, key: id, runner, tags });
const smoke = entry('test/api/agent_loop_smoke.ts');
const command = entry('test/support/tagged/checks.mjs', 'guard', 'command');
const cases = Array.from({ length: 24 }, (_, index) => entry(`services/api/src/file-${index}.st.test.ts`));

test('affected main ST caps worker groups and retains smoke and exact deferred identities', () => {
  const entries = [smoke, command, ...cases];
  const sameProject = selectMainSt(entries, ['services/api/src/http/index.ts'], { entries: [] });
  assert.equal(sameProject.budget, 15);
  assert.equal(sameProject.groupCount, 15);
  const direct = selectMainSt(entries, cases.map(test => test.source), { entries: [] });
  assert.equal(direct.groupCount, 20);
  assert.equal(planGroups(direct.entries).length, 20);
  assert.equal(direct.deferred.length, 5);
  assert.ok(direct.entries.includes(smoke) && direct.entries.includes(command));
  assert.deepEqual(new Set([...direct.entries.map(test => test.key), ...direct.deferred]), new Set(entries.map(test => test.key)));
});

test('source maps select cross-module regressions and Python uses the actual scheduler groups', () => {
  const mapped = entry('packages/feedback-worker/src/feedback-concurrency.st.test.ts');
  const python = [entry('services/evolve/tests/test_one.py', 'one', 'python'), entry('services/evolve/tests/test_two.py', 'two', 'python')];
  const source = 'services/api/src/feedback.ts';
  const result = selectMainSt([smoke, mapped, ...python], [source, ...python.map(test => test.source)], {
    entries: [{ source, risk: 'P0', tests: [{ source: mapped.source, layer: 'st' }] }],
  });
  assert.equal(result.groupCount, 3);
  assert.deepEqual(result.entries, [smoke, mapped, ...python]);
});

test('PR and merge select the same Desktop slice and verify only affected service ST identities', () => {
  const paths = ['apps/desktop/e2e/system-git-swarm.spec.ts', 'services/api/src/mcp/oauth.ts'];
  for (const [event, profile] of [['pull_request', 'pr'], ['merge_group', 'merge']]) {
    const policy = route(event, profile, 'jiuwenswarm', paths);
    const desktop = JSON.parse(policy.desktop_system);
    assert.deepEqual(JSON.parse(desktop.find(row => row.slice === 'git').specs), [paths[0]]);
    assert.ok(JSON.parse(desktop.find(row => row.slice === 'main').specs).includes('apps/desktop/e2e/system-mcp-oauth.spec.ts'));
    assert.ok(!desktop.some(row => row.slice === 'skills'));
    const suites = JSON.parse(policy.st_suites);
    assert.equal(suites.length, 2);
    assert.ok(suites.some(row => row.suite === 'research-mcp' && JSON.parse(row.ids).length < 499));
    assert.equal(policy.desktop_specs, 'none');
    assert.ok(gate(profile, { policy: { result: 'success', outputs: { ...policy } }, 'desktop-system': { result: 'skipped' } })
      .includes('desktop-system: skipped'));
  }
  for (const profile of ['daily', 'release']) {
    const policy = route('workflow_dispatch', profile, 'jiuwenswarm', paths);
    assert.equal(policy.st_paths, 'null');
    assert.deepEqual(JSON.parse(policy.desktop_system).map(row => row.specs), ['all', 'all', 'all']);
    assert.deepEqual(JSON.parse(policy.st_suites).map(row => row.ids), ['all', 'all', 'all', 'all']);
  }
  assert.deepEqual(filterStIds(['a', 'b'], '["b"]'), ['b']);
  assert.throws(() => filterStIds(['a'], '["missing"]'), /Invalid ST case selection/u);
});
