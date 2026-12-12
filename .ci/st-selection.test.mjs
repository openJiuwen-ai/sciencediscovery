// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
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

test('the ST job summary reports deferred identities without failing the selected plan', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'affected-st-summary-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const tagged = join(root, 'st', 'tagged');
  await mkdir(tagged, { recursive: true });
  const summaryPath = join(root, 'step-summary.md');
  const deferred = Array.from({ length: 51 }, (_, index) => `services/api/file.st.test.ts::deferred-${index}@linux/amd64`);
  await writeFile(join(tagged, 'affected-selection.json'), JSON.stringify({ groupCount: 20, budget: 20, affectedGroups: 21, deferred }));
  await writeFile(join(tagged, 'summary.json'), JSON.stringify({ status: 'PASS', planned: 20, executed: 20, passed: 20 }));
  const run = spawnSync(process.execPath, [fileURLToPath(new URL('./tagged-summary.mjs', import.meta.url))], {
    encoding: 'utf8', env: { ...process.env, CI_RESULTS_DIR: root, GITHUB_STEP_SUMMARY: summaryPath },
  });
  assert.equal(run.status, 0, run.stderr);
  const report = await readFile(summaryPath, 'utf8');
  assert.match(report, /Scheduled 20 of 21 affected worker groups \(budget 20\)/u);
  assert.match(report, /51 affected test identities deferred/u);
  assert.ok(report.includes(deferred[49]));
  assert.ok(!report.includes(deferred[50]));
  assert.match(report, /Showing 50 of 51 deferred identities/u);
  assert.ok(report.includes('The `st-results` artifact contains the full list in `st/tagged/affected-selection.json`.'));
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
  const withDesktop = { desktopSpecFiles: ['system-git-swarm.spec.ts', 'system-mcp-oauth.spec.ts', 'system-swarm-skill-editor.spec.ts'] };
  for (const [event, profile] of [['pull_request', 'pr'], ['merge_group', 'merge']]) {
    const policy = route(event, profile, 'jiuwenswarm', paths, undefined, withDesktop);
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
    const policy = route('workflow_dispatch', profile, 'jiuwenswarm', paths, undefined, withDesktop);
    assert.equal(policy.st_paths, 'null');
    assert.deepEqual(JSON.parse(policy.desktop_system).map(row => row.specs), ['all', 'all', 'all']);
    assert.deepEqual(JSON.parse(policy.st_suites).map(row => row.ids), ['all', 'all', 'all', 'all']);
  }
  assert.deepEqual(filterStIds(['a', 'b'], '["b"]'), ['b']);
  assert.throws(() => filterStIds(['a'], '["missing"]'), /Invalid ST case selection/u);
});

test('PR and merge gates include first-run setup when model display dependencies change', () => {
  const desktop = { desktopSpecFiles: ['setup.spec.ts', 'settings.spec.ts', 'ui-st-smoke.spec.ts'] };
  for (const source of ['apps/desktop/src/views/provider-name.ts', 'apps/desktop/src/views/Composer.tsx', 'apps/desktop/src/views/settings/ModelSettings.tsx']) {
    for (const [event, profile] of [['pull_request', 'pr'], ['merge_group', 'merge']]) {
      const policy = route(event, profile, 'jiuwenswarm', [source], undefined, desktop);
      assert.ok(JSON.parse(policy.desktop_specs).includes('apps/desktop/e2e/setup.spec.ts'), `${event}: ${source}`);
    }
  }
});

test('PR and merge gates include reviewer when shared capability navigation changes', () => {
  const desktop = { desktopSpecFiles: ['reviewer.spec.ts', 'ui-st-smoke.spec.ts'] };
  for (const source of ['apps/desktop/src/App.tsx', 'apps/desktop/src/views/Rail.tsx',
    'apps/desktop/src/views/SystemSettingsDialog.tsx', 'apps/desktop/e2e/capability-navigation.ts']) {
    for (const [event, profile] of [['pull_request', 'pr'], ['merge_group', 'merge']]) {
      const policy = route(event, profile, 'jiuwenswarm', [source], undefined, desktop);
      assert.ok(JSON.parse(policy.desktop_specs).includes('apps/desktop/e2e/reviewer.spec.ts'), `${event}: ${source}`);
    }
  }
});

test('Desktop gate selects system suites only when the suite files are installed', () => {
  const paths = ['package.json'];
  const desktopAbsent = { desktopSpecFiles: ['ui-st-smoke.spec.ts'] };
  const desktopPresent = { desktopSpecFiles: ['ui-st-smoke.spec.ts', 'system-mcp-oauth.spec.ts'] };
  for (const [event, profile] of [['pull_request', 'pr'], ['schedule', 'daily'], ['workflow_dispatch', 'release']]) {
    const absent = route(event, profile, 'jiuwenswarm', paths, undefined, desktopAbsent);
    assert.deepEqual(JSON.parse(absent.desktop_system), []);
    assert.equal(absent.desktop_specs, 'all');
    const present = route(event, profile, 'jiuwenswarm', paths, undefined, desktopPresent);
    assert.deepEqual(JSON.parse(present.desktop_system).map(row => row.slice), ['main', 'git', 'skills']);
  }
});
