// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTest } from '../test/support/tagged/compat.mjs';
import { planGroups } from '../test/support/tagged/scheduler.mjs';
import { filterStIds, selectDesktopSt, selectLegacySt, selectMainSt } from './st-selection.mjs';
import { loadSourceTestMap } from './source-test-map.mjs';
import { buildDependencyGraph } from './dependency-graph.mjs';
import { gate, route } from './tier-policy.mjs';

const { test } = createTest(import.meta.url, { tags: ['category:ut', 'os:linux', 'arch:amd64', 'arch:arm64'] });
const entry = (source, id = source, runner = 'node', tags = []) => ({ source, id, key: id, runner, tags });
const smoke = entry('test/api/agent_loop_smoke.ts');
const command = entry('test/support/tagged/checks.mjs', 'guard', 'command');
const cases = Array.from({ length: 24 }, (_, index) => entry(`services/api/src/file-${index}.st.test.ts`));

test('affected main ST retains all high-priority groups without capping and keeps heuristic budget', () => {
  const entries = [smoke, command, ...cases];
  const sameProject = selectMainSt(entries, ['services/api/src/http/index.ts'], { entries: [] });
  assert.equal(sameProject.budget, 15);
  assert.equal(sameProject.groupCount, 15);
  assert.equal(sameProject.deferred.length, 10);
  const direct = selectMainSt(entries, cases.map(test => test.source), { entries: [] });
  assert.equal(direct.groupCount, 25);
  assert.equal(planGroups(direct.entries).length, 25);
  assert.equal(direct.deferred.length, 0);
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

test('background completion and wake source changes select child-process scientific journeys at default budget', async () => {
  const paired = entry('.ci/scientific-paired.test.mjs', '.ci/scientific-paired.test.mjs::R2-BPY-013');
  const lifecycle = entry(
    'test/api/evolve-lifecycle.st.test.ts',
    'test/api/evolve-lifecycle.st.test.ts::evolve%20run%20lifecycle%3A%20SSE%2C%20stop%2C%20resume%20and%20retry',
  );
  const sourceMap = await loadSourceTestMap(fileURLToPath(new URL('..', import.meta.url)));
  for (const path of [
    'packages/schema/src/session.ts',
    'services/api/src/agent-notifications.ts',
    'services/api/src/bootstrap/platform.ts',
    'services/api/src/http/background-tasks.ts',
    'services/api/src/idea-tree/research.ts',
    'services/api/src/notification-dispatch.ts',
    'services/api/src/shell-executions.ts',
    'services/api/src/store.ts',
  ]) {
    const result = selectMainSt([smoke, paired, lifecycle], [path], sourceMap);
    assert.equal(result.budget, 15, path);
    for (const expected of [paired, lifecycle]) {
      assert.ok(result.entries.includes(expected), `${path}: expected ${expected.source} selected; unrelated=${JSON.stringify(result.unrelated)}`);
    }
  }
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
      if (source === 'apps/desktop/src/App.tsx') {
        assert.equal(policy.desktop_specs, 'all', `${event}: ${source}`);
      } else {
        assert.ok(JSON.parse(policy.desktop_specs).includes('apps/desktop/e2e/reviewer.spec.ts'), `${event}: ${source}`);
      }
    }
  }
});

test('PR and merge gates select the full mocked suite for shared Desktop core modules', () => {
  const desktop = { desktopSpecFiles: ['attachments.spec.ts', 'reviewer.spec.ts', 'workspace.spec.ts', 'ui-st-smoke.spec.ts'] };
  const emptyGraph = { dependencyGraph: { directImports: new Map() } };
  for (const source of [
    'apps/desktop/src/app/use-workspace.ts',
    'apps/desktop/src/App.tsx',
    'apps/desktop/src/api/client.ts',
    'apps/desktop/src/api/sessions.ts',
    'apps/desktop/src/api/types.ts',
    'apps/desktop/src/text.ts',
    'apps/desktop/src/text/columns.ts',
  ]) {
    assert.equal(selectDesktopSt([source], desktop.desktopSpecFiles, emptyGraph).mocked, 'all', `selectDesktopSt: ${source}`);
    for (const [event, profile] of [['pull_request', 'pr'], ['merge_group', 'merge']]) {
      const policy = route(event, profile, 'jiuwenswarm', [source], undefined, desktop);
      assert.equal(policy.desktop_specs, 'all', `${event}: ${source}`);
    }
  }
});

test('shared Desktop core full-suite rule leaves ordinary view selection targeted', () => {
  const selected = selectDesktopSt(
    ['apps/desktop/src/views/WorkspacePanel.tsx'],
    ['attachments.spec.ts', 'workspace.spec.ts'],
    { dependencyGraph: { directImports: new Map() } },
  );
  assert.notEqual(selected.mocked, 'all');
  assert.deepEqual(JSON.parse(selected.mocked), ['apps/desktop/e2e/workspace.spec.ts']);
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
    assert.deepEqual(JSON.parse(present.desktop_system).map(row => row.slice), ['main']);
  }
});

test('static reverse import graph and domain routes select targeted STs without full-plan fallback', async (context) => {
  const crossPackageSt = entry('services/api/src/agent-tools.st.test.ts');
  const nonSwarmHyperbotSt = entry('services/launcher/src/serve-lifecycle.st.test.ts');
  const swarmOnlySt = entry('services/api/src/swarm-tool-batch-lifecycle.st.test.ts', 'swarm-only', 'node', ['swarm:required']);
  const unrelatedSt = entry('services/api/src/paper-review-bounds.st.test.ts');

  const result = selectMainSt(
    [smoke, crossPackageSt, nonSwarmHyperbotSt, unrelatedSt],
    ['packages/tools/src/custom-helper.ts'],
    { entries: [] },
    {
      dependencyGraph: {
        reverseImports: new Map([['packages/tools/src/custom-helper.ts', new Set([crossPackageSt.source])]]),
        workspaceDependents: new Map(),
      },
    },
  );
  assert.ok(result.entries.includes(crossPackageSt));
  assert.ok(!result.entries.includes(unrelatedSt));

  const hyperbotResult = selectMainSt(
    [smoke, nonSwarmHyperbotSt, swarmOnlySt, unrelatedSt],
    ['vendor/hyperbot/server.py'],
    { entries: [] },
  );
  assert.ok(hyperbotResult.entries.includes(nonSwarmHyperbotSt));
  assert.ok(!hyperbotResult.entries.includes(swarmOnlySt));
  assert.ok(!hyperbotResult.entries.includes(unrelatedSt));

  // Type-only imports, mixed type specifiers, and comment fake imports must not pull unrelated STs.
  const tmp = await mkdtemp(join(tmpdir(), 'dep-graph-'));
  context.after(() => rm(tmp, { recursive: true, force: true }));
  await mkdir(join(tmp, 'packages/schema/src'), { recursive: true });
  await mkdir(join(tmp, 'packages/tools/src'), { recursive: true });
  await mkdir(join(tmp, 'services/api/src'), { recursive: true });
  await mkdir(join(tmp, 'services/evolve/tests'), { recursive: true });
  await mkdir(join(tmp, 'services/evolve/src/sub'), { recursive: true });
  await writeFile(join(tmp, 'packages/schema/src/types.ts'), 'export interface Foo { id: string; }\n');
  await writeFile(join(tmp, 'packages/schema/src/runtime.ts'), 'export const bar = 1;\n');
  await writeFile(join(tmp, 'tsconfig.base.json'), JSON.stringify({
    compilerOptions: {
      paths: {
        '@alias/*': ['packages/tools/src/*'],
        '@fallback/*': ['packages/tools/src/primary/*', 'packages/tools/src/secondary/*'],
      },
    },
  }));
  await mkdir(join(tmp, 'packages/tools/src/secondary'), { recursive: true });
  await writeFile(join(tmp, 'packages/tools/src/secondary/item.ts'), 'export const item = 1;\n');
  await writeFile(join(tmp, 'packages/tools/src/data.json'), '{"version":1}\n');
  await writeFile(join(tmp, 'packages/tools/src/a.ts'), 'export const toolA = 1;\n');
  await writeFile(join(tmp, 'packages/tools/src/b.ts'), 'export const toolB = 2;\n');
  await writeFile(join(tmp, 'packages/tools/src/sidefx.ts'), 'globalThis.__sidefx = true;\n');
  await writeFile(join(tmp, 'packages/tools/src/sidefx-b.ts'), 'globalThis.__sidefxB = 1;\nexport const sidefxB = 1;\n');
  await writeFile(join(tmp, 'packages/tools/src/sidefx-leaf.ts'), 'globalThis.__leaf = true;\n');
  await writeFile(join(tmp, 'packages/tools/src/mid.ts'), "import './sidefx-leaf.ts';\n");
  await writeFile(join(tmp, 'packages/tools/src/static-class.ts'), 'export class WithStatic { static { globalThis.__static = true; } }\n');
  await writeFile(join(tmp, 'packages/tools/src/static-field.ts'), 'export class WithStaticField { static flag = (globalThis.__staticField = true); }\n');
  await writeFile(join(tmp, 'packages/tools/src/cycle-a.ts'), "import './cycle-b.ts';\nexport const cycleA = 1;\n");
  await writeFile(join(tmp, 'packages/tools/src/cycle-b.ts'), "import './cycle-a.ts';\nimport './sidefx-leaf.ts';\nexport const cycleB = 2;\n");
  await writeFile(join(tmp, 'packages/tools/src/impl.ts'), 'export const marker = 1;\nexport function* chunks() { yield 1; }\n');
  await writeFile(
    join(tmp, 'packages/tools/src/index.ts'),
    "export * from './a.ts';\nexport * from './b.ts';\nexport * from './sidefx.ts';\nexport { sidefxB } from './sidefx-b.ts';\nexport * from './mid.ts';\nexport * from './static-class.ts';\nexport * from './static-field.ts';\nexport * from './deleted-leaf.ts';\nexport * from '../../schema/src/types.ts';\nexport { chunks as renamedChunks } from './impl.ts';\nexport { default as barrelData } from './data.json';\n",
  );
  await writeFile(
    join(tmp, 'packages/tools/src/cycle-barrel.ts'),
    "export { cycleA } from './cycle-a.ts';\nexport { cycleB } from './cycle-b.ts';\n",
  );
  await writeFile(
    join(tmp, 'services/api/src/cycle-only-a.st.test.ts'),
    "import { cycleA } from '../../../packages/tools/src/cycle-barrel.ts';\n",
  );
  await writeFile(
    join(tmp, 'services/api/src/cycle-only-b.st.test.ts'),
    "import { cycleB } from '../../../packages/tools/src/cycle-barrel.ts';\n",
  );
  await writeFile(
    join(tmp, 'services/api/src/alias-deleted.st.test.ts'),
    "import { x } from '@alias/deleted-alias';\nimport { item } from '@fallback/item';\nimport data from '../../../packages/tools/src/data.json';\n",
  );
  await writeFile(
    join(tmp, 'services/api/src/type-only.st.test.ts'),
    "// import { bar } from '../../../packages/schema/src/runtime.ts';\nimport { type Foo } from '../../../packages/schema/src/types.ts';\n",
  );
  await writeFile(
    join(tmp, 'services/api/src/runtime-dep.st.test.ts'),
    "const glob = ['**/*.test.ts'];\nconst url = 'https://example.com//path';\nimport { type Foo, bar } from '../../../packages/schema/src/runtime.ts';\n",
  );
  await writeFile(
    join(tmp, 'services/api/src/barrel-b.st.test.ts'),
    "import { toolB } from '../../../packages/tools/src/index.ts';\n",
  );
  await writeFile(
    join(tmp, 'services/api/src/barrel-multi-ab.st.test.ts'),
    "import { toolA } from '../../../packages/tools/src/index.ts';\nimport { toolB } from '../../../packages/tools/src/index.ts';\n",
  );
  await writeFile(
    join(tmp, 'services/api/src/barrel-multi-ba.st.test.ts'),
    "import { toolB } from '../../../packages/tools/src/index.ts';\nimport { toolA } from '../../../packages/tools/src/index.ts';\n",
  );
  await writeFile(
    join(tmp, 'services/api/src/barrel-renamed.st.test.ts'),
    "import { renamedChunks, barrelData } from '../../../packages/tools/src/index.ts';\n",
  );
  await writeFile(join(tmp, 'services/evolve/tests/conftest.py'), 'from . import helper_fixture\n');
  await writeFile(join(tmp, 'services/evolve/tests/helper_fixture.py'), 'VALUE = 1\n');
  await writeFile(join(tmp, 'services/evolve/src/sub/__init__.py'), '');
  await writeFile(join(tmp, 'services/evolve/src/sub/sibling.py'), 'SIB = 1\n');
  await writeFile(join(tmp, 'services/evolve/src/sub/mod.py'), 'from . import sibling\n');
  await writeFile(
    join(tmp, 'services/evolve/tests/test_py_graph.py'),
    'from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    from packages.schema.src import types\nfrom src.sub import mod\n',
  );
  const sources = [
    'services/api/src/type-only.st.test.ts',
    'services/api/src/runtime-dep.st.test.ts',
    'services/api/src/barrel-b.st.test.ts',
    'services/api/src/barrel-multi-ab.st.test.ts',
    'services/api/src/barrel-multi-ba.st.test.ts',
    'services/api/src/barrel-renamed.st.test.ts',
    'services/api/src/alias-deleted.st.test.ts',
    'services/evolve/tests/test_py_graph.py',
  ];
  const graph = buildDependencyGraph(tmp, sources, { requireBabel: true });
  const direct = buildDependencyGraph(tmp, sources, { requireBabel: true, includeTransitive: false });
  assert.deepEqual(direct.directImports, graph.directImports);
  assert.equal(direct.transitiveImports.size, 0);
  assert.ok(direct.stats.parsedFiles < graph.stats.parsedFiles);
  assert.equal(graph.stats.parserMode, 'babel');
  assert.equal(graph.stats.jsFallbackCount, 0);
  assert.equal(graph.stats.pythonStatus, 'ok');
  assert.equal(graph.stats.pythonErrors, 0);
  assert.ok(Array.isArray(graph.stats.unresolvedSamples));
  // F1: clean ESM type-only file (`types.ts`) re-exported via `export *` must not fan out to `barrel-b`.
  assert.equal(graph.reverseImports.has('packages/schema/src/types.ts'), false);
  assert.equal(graph.transitiveImports.has('packages/schema/src/types.ts'), false);
  // P0-1/P0-2: side-effectful `export *`, named re-export with side effects (`sidefx-b`),
  // transitive side-effect-only module (`mid` -> `sidefx-leaf`), class `static {}`,
  // deleted leaf (`deleted-leaf.ts`), and deleted `tsconfig paths` alias (`deleted-alias.ts`) are retained.
  assert.ok(graph.transitiveImports.get('packages/tools/src/sidefx.ts')?.has('services/api/src/barrel-b.st.test.ts'));
  assert.ok(graph.transitiveImports.get('packages/tools/src/sidefx-b.ts')?.has('services/api/src/barrel-b.st.test.ts'));
  assert.ok(graph.transitiveImports.get('packages/tools/src/mid.ts')?.has('services/api/src/barrel-b.st.test.ts'));
  assert.ok(graph.transitiveImports.get('packages/tools/src/sidefx-leaf.ts')?.has('services/api/src/barrel-b.st.test.ts'));
  assert.ok(graph.transitiveImports.get('packages/tools/src/static-class.ts')?.has('services/api/src/barrel-b.st.test.ts'));
  assert.ok(graph.transitiveImports.get('packages/tools/src/static-field.ts')?.has('services/api/src/barrel-b.st.test.ts'));
  assert.ok(graph.transitiveImports.get('packages/tools/src/deleted-leaf.ts')?.has('services/api/src/barrel-b.st.test.ts'));
  assert.ok(graph.directImports.get('packages/tools/src/deleted-alias.ts')?.has('services/api/src/alias-deleted.st.test.ts'));
  assert.ok(graph.directImports.get('packages/tools/src/primary/item.ts')?.has('services/api/src/alias-deleted.st.test.ts'));
  assert.ok(graph.directImports.get('packages/tools/src/data.json')?.has('services/api/src/alias-deleted.st.test.ts'));
  // Cyclic module execution effect must be invariant to test enumeration order.
  const orderAB = buildDependencyGraph(tmp, ['services/api/src/cycle-only-a.st.test.ts', 'services/api/src/cycle-only-b.st.test.ts'], { requireBabel: true });
  const orderBA = buildDependencyGraph(tmp, ['services/api/src/cycle-only-b.st.test.ts', 'services/api/src/cycle-only-a.st.test.ts'], { requireBabel: true });
  assert.deepEqual(
    [...(orderAB.transitiveImports.get('packages/tools/src/cycle-b.ts') ?? [])].sort(),
    [...(orderBA.transitiveImports.get('packages/tools/src/cycle-b.ts') ?? [])].sort(),
  );
  assert.equal(orderAB.transitiveImports.get('packages/tools/src/cycle-b.ts')?.size, 2);
  // P1-2: single-file Babel syntax failure reports `mixed` mode + `jsFallbackCount`.
  await writeFile(join(tmp, 'services/api/src/broken-syntax.st.test.ts'), "import { a } from '../../packages/tools/src/a.ts';\nconst x = ;\n");
  const mixedGraph = buildDependencyGraph(tmp, ['services/api/src/barrel-b.st.test.ts', 'services/api/src/broken-syntax.st.test.ts']);
  assert.equal(mixedGraph.stats.parserMode, 'mixed');
  assert.equal(mixedGraph.stats.jsFallbackCount, 1);
  assert.deepEqual(mixedGraph.stats.jsFallbackSamples, ['services/api/src/broken-syntax.st.test.ts']);
  // P0-2: multi-import from the same barrel works regardless of statement order.
  assert.ok(graph.transitiveImports.get('packages/tools/src/a.ts')?.has('services/api/src/barrel-multi-ab.st.test.ts'));
  assert.ok(graph.transitiveImports.get('packages/tools/src/b.ts')?.has('services/api/src/barrel-multi-ab.st.test.ts'));
  assert.ok(graph.transitiveImports.get('packages/tools/src/a.ts')?.has('services/api/src/barrel-multi-ba.st.test.ts'));
  assert.ok(graph.transitiveImports.get('packages/tools/src/b.ts')?.has('services/api/src/barrel-multi-ba.st.test.ts'));
  // F2: quote-aware comment/glob handling preserves `runtime.ts` edge.
  assert.deepEqual([...(graph.reverseImports.get('packages/schema/src/runtime.ts') ?? [])], ['services/api/src/runtime-dep.st.test.ts']);
  // Barrel filtering: `barrel-b` only imports `toolB`, so `a.ts` must not trigger it.
  assert.equal(graph.transitiveImports.get('packages/tools/src/a.ts')?.has('services/api/src/barrel-b.st.test.ts') ?? false, false);
  assert.ok(graph.transitiveImports.get('packages/tools/src/b.ts')?.has('services/api/src/barrel-b.st.test.ts'));
  // F2: aliased re-export (`export { chunks as renamedChunks }`) + `export function*` reaches `impl.ts`, and barrel-reexported JSON reaches `data.json`.
  assert.deepEqual([...(graph.transitiveImports.get('packages/tools/src/impl.ts') ?? [])], ['services/api/src/barrel-renamed.st.test.ts']);
  assert.ok(graph.transitiveImports.get('packages/tools/src/data.json')?.has('services/api/src/barrel-renamed.st.test.ts'));
  // Python `conftest.py` + `from . import` resolution:
  assert.ok(graph.reverseImports.get('services/evolve/tests/helper_fixture.py')?.has('services/evolve/tests/test_py_graph.py'));
  assert.ok(graph.reverseImports.get('services/evolve/src/sub/sibling.py')?.has('services/evolve/tests/test_py_graph.py'));
});

test('domainRoutes table-driven selection and bounded direct/transitive hub budget', () => {
  const launcherSt = entry('services/launcher/src/serve-lifecycle.st.test.ts');
  const apiLauncherSt = entry('services/api/src/launcher-run-input-lifecycle.st.test.ts');
  const appSt = entry('application/test/startup.st.test.ts');
  const unrelatedSt = entry('services/api/src/paper-review-bounds.st.test.ts');
  const all = [smoke, launcherSt, apiLauncherSt, appSt, unrelatedSt];

  const cases = [
    { path: 'services/launcher/src/runtime-shim.mjs', expect: [launcherSt, apiLauncherSt], reject: [unrelatedSt] },
    { path: 'application/scripts/lib/assemble-platform.mjs', expect: [appSt], reject: [unrelatedSt] },
  ];
  for (const row of cases) {
    const res = selectMainSt(all, [row.path], { entries: [] });
    for (const exp of row.expect) assert.ok(res.entries.includes(exp), `${row.path} should select ${exp.source}`);
    for (const rej of row.reject) assert.ok(!res.entries.includes(rej), `${row.path} should not select ${rej.source}`);
  }

  // F3: both transitive and direct-import hubs stay bounded at <= 35 groups.
  const manyHub = Array.from({ length: 60 }, (_, index) => entry(`services/api/src/hub-${index}.st.test.ts`));
  const boundedTransitive = selectMainSt([smoke, ...manyHub], ['packages/tools/src/tool-visibility.ts'], { entries: [] }, {
    dependencyGraph: {
      directImports: new Map(),
      transitiveImports: new Map([['packages/tools/src/tool-visibility.ts', new Set(manyHub.map(e => e.source))]]),
      workspaceDependents: new Map(),
    },
  });
  assert.ok(boundedTransitive.groupCount <= 35, `expected <= 35 transitive groups, got ${boundedTransitive.groupCount}`);
  assert.ok(boundedTransitive.deferred.length > 0);

  const boundedDirect = selectMainSt([smoke, ...manyHub], ['services/api/src/http.fixture.ts'], { entries: [] }, {
    dependencyGraph: {
      directImports: new Map([['services/api/src/http.fixture.ts', new Set(manyHub.map(e => e.source))]]),
      transitiveImports: new Map(),
      workspaceDependents: new Map(),
    },
  });
  assert.ok(boundedDirect.groupCount <= 35, `expected <= 35 direct hub groups, got ${boundedDirect.groupCount}`);
  assert.ok(boundedDirect.deferred.length > 0);

  // P0-3: 1 smoke + 34 directImports + 1 explicit P0 mapping -> P0 mapping is never crowded out.
  const direct34 = Array.from({ length: 34 }, (_, index) => entry(`services/api/src/direct-${index}.st.test.ts`));
  const p0Mapped = entry('services/api/src/p0-critical.st.test.ts', 'p0-critical-case-id');
  const p0Preserved = selectMainSt(
    [smoke, ...direct34, p0Mapped],
    ['packages/tools/src/tool-visibility.ts'],
    { entries: [{ source: 'packages/tools/src/tool-visibility.ts', risk: 'P0', tests: [{ source: p0Mapped.source, layer: 'st' }] }] },
    {
      dependencyGraph: {
        directImports: new Map([['packages/tools/src/tool-visibility.ts', new Set(direct34.map(e => e.source))]]),
        transitiveImports: new Map(),
        workspaceDependents: new Map(),
      },
    },
  );
  assert.equal(p0Preserved.groupCount, 35);
  assert.ok(p0Preserved.entries.includes(p0Mapped), 'P0 mapped test must never be deferred by directImports');
  assert.equal(p0Preserved.deferred.length, 1);
  assert.ok(p0Preserved.selectedDetails.some(item => item.group === p0Mapped.source && item.reason === 'p0-map'));
  assert.ok(p0Preserved.deferredDetails.every(item => item.reason === 'direct-import'));

  // P1-1: file-level P0 mapping must beat identity-level P1 mapping when id !== source.
  const p0AndP1 = selectMainSt(
    [smoke, ...direct34, p0Mapped],
    ['packages/tools/src/tool-visibility.ts', 'packages/tools/src/other.ts'],
    {
      entries: [
        { source: 'packages/tools/src/tool-visibility.ts', risk: 'P0', tests: [{ source: p0Mapped.source, layer: 'st' }] },
        { source: 'packages/tools/src/other.ts', risk: 'P1', tests: [{ source: p0Mapped.source, identity: p0Mapped.id, layer: 'st' }] },
      ],
    },
    {
      dependencyGraph: {
        directImports: new Map([['packages/tools/src/tool-visibility.ts', new Set(direct34.map(e => e.source))]]),
        transitiveImports: new Map(),
        workspaceDependents: new Map(),
      },
    },
  );
  assert.equal(p0AndP1.groupCount, 35);
  assert.ok(p0AndP1.entries.includes(p0Mapped));
  assert.ok(p0AndP1.selectedDetails.some(item => item.group === p0Mapped.source && item.reason === 'p0-map'));
});

test('retains multi-hop barrel re-export edge when target is in changedPaths after removing side-effect import', async (context) => {
  const tmp = await mkdtemp(join(tmpdir(), 'removed-sidefx-'));
  context.after(() => rm(tmp, { recursive: true, force: true }));
  await mkdir(join(tmp, 'packages/tools/src'), { recursive: true });
  await mkdir(join(tmp, 'services/api/src'), { recursive: true });
  await writeFile(join(tmp, 'packages/tools/src/clean-b.ts'), 'export const cleanB = 1;\n');
  await writeFile(join(tmp, 'packages/tools/src/clean-c.ts'), 'export const cleanC = 1;\n');
  await writeFile(join(tmp, 'packages/tools/src/clean-mid.ts'), "export { cleanB } from './clean-b.ts';\n");
  await writeFile(join(tmp, 'packages/tools/src/clean-index.ts'), "export * from './clean-mid.ts';\nexport { cleanC } from './clean-c.ts';\n");
  await writeFile(join(tmp, 'services/api/src/clean-c-consumer.st.test.ts'), "import { cleanC } from '../../../packages/tools/src/clean-index.ts';\n");
  const consumerEntry = entry('services/api/src/clean-c-consumer.st.test.ts');
  const removedSidefx = selectMainSt(
    [smoke, consumerEntry],
    ['packages/tools/src/deleted-a.ts', 'packages/tools/src/clean-b.ts'],
    { entries: [] },
    { repositoryRoot: tmp },
  );
  assert.ok(removedSidefx.entries.includes(consumerEntry));

  // Even when B has only `export {}` left after removing `import './A'`,
  // changedSet propagation retains the execution edge through the barrel, while pure type-only files stay excluded.
  await writeFile(join(tmp, 'packages/tools/src/empty-b.mjs'), 'export {};\n');
  await writeFile(join(tmp, 'packages/tools/src/iface-b.mts'), 'export interface Marker { ok: boolean; }\n');
  await writeFile(join(tmp, 'packages/tools/src/clean-mid.ts'), "export * from './empty-b.mjs';\nexport * from './iface-b.mts';\n");
  const removedToEmpty = selectMainSt(
    [smoke, consumerEntry],
    ['packages/tools/src/deleted-a.ts', 'packages/tools/src/empty-b.mjs'],
    { entries: [] },
    { repositoryRoot: tmp },
  );
  assert.ok(removedToEmpty.entries.includes(consumerEntry));
  const removedToIface = selectMainSt(
    [smoke, consumerEntry],
    ['packages/tools/src/iface-b.mts'],
    { entries: [] },
    { repositoryRoot: tmp },
  );
  assert.ok(!removedToIface.entries.includes(consumerEntry));
});

test('repeated dependency graph builds reuse parsed modules and reparse edits', async (context) => {
  const tmp = await mkdtemp(join(tmpdir(), 'dep-graph-cache-'));
  context.after(() => rm(tmp, { recursive: true, force: true }));
  await mkdir(join(tmp, 'services/api/src'), { recursive: true });
  await writeFile(join(tmp, 'services/api/src/shared.ts'), 'export const value = 1;\n');
  await writeFile(join(tmp, 'services/api/src/cached.st.test.ts'), "import { value } from './shared.ts';\n");
  const sources = ['services/api/src/cached.st.test.ts'];
  const changedPaths = ['services/api/src/shared.ts'];
  const readShared = graph => [...(graph.directImports.get('services/api/src/shared.ts') ?? [])];

  const first = buildDependencyGraph(tmp, sources, { changedPaths });
  assert.equal(first.stats.parseCacheMisses, 2);
  assert.deepEqual(readShared(first), ['services/api/src/cached.st.test.ts']);

  // The docs-only test loops call route() hundreds of times; the second build
  // must reuse the parsed modules instead of re-running Babel over every file.
  const second = buildDependencyGraph(tmp, sources, { changedPaths });
  assert.equal(second.stats.parseCacheHits, 2);
  assert.equal(second.stats.parseCacheMisses, 0);
  assert.deepEqual(readShared(second), ['services/api/src/cached.st.test.ts']);

  // A fixture that edits a module must not keep using its old parse.
  await writeFile(join(tmp, 'services/api/src/shared.ts'), 'export const value = 2;\nexport const extra = 3;\n');
  const edited = buildDependencyGraph(tmp, sources, { changedPaths });
  assert.equal(edited.stats.parseCacheHits, 1);
  assert.equal(edited.stats.parseCacheMisses, 1);
  assert.deepEqual(readShared(edited), ['services/api/src/cached.st.test.ts']);
});

test('same-length module rewrites invalidate the parse cache', async (context) => {
  const tmp = await mkdtemp(join(tmpdir(), 'dep-graph-cache-same-size-'));
  context.after(() => rm(tmp, { recursive: true, force: true }));
  await mkdir(join(tmp, 'services/api/src'), { recursive: true });
  await writeFile(join(tmp, 'services/api/src/a.ts'), 'export const a = 1;\n');
  await writeFile(join(tmp, 'services/api/src/b.ts'), 'export const b = 1;\n');
  const specPath = join(tmp, 'services/api/src/cache.st.test.ts');
  await writeFile(specPath, "import { a } from './a.ts';\n");
  const sources = ['services/api/src/cache.st.test.ts'];

  const first = buildDependencyGraph(tmp, sources, { changedPaths: [] });
  assert.deepEqual([...(first.directImports.get('services/api/src/a.ts') ?? [])], ['services/api/src/cache.st.test.ts']);

  // Same byte length, immediately rewritten: mtime/ctime ticks can be equal,
  // so invalidation must not rely on stat timestamps alone.
  await writeFile(specPath, "import { b } from './b.ts';\n");
  const second = buildDependencyGraph(tmp, sources, { changedPaths: [] });
  assert.ok(second.stats.parseCacheMisses >= 1);
  assert.deepEqual([...(second.directImports.get('services/api/src/b.ts') ?? [])], ['services/api/src/cache.st.test.ts']);
  assert.equal(second.directImports.get('services/api/src/a.ts')?.size ?? 0, 0);
});

test('selectDesktopSt uses static dependency graph for mocked and system specs', async (context) => {
  const tmp = await mkdtemp(join(tmpdir(), 'desktop-graph-'));
  context.after(() => rm(tmp, { recursive: true, force: true }));
  await mkdir(join(tmp, 'apps/desktop/e2e'), { recursive: true });
  await mkdir(join(tmp, 'packages/schema/src'), { recursive: true });
  await writeFile(join(tmp, 'packages/schema/src/shared-helper.ts'), 'export const helper = 1;\n');
  await writeFile(join(tmp, 'apps/desktop/e2e/custom-flow.spec.ts'), "import { helper } from '../../../packages/schema/src/shared-helper.ts';\n");
  await writeFile(join(tmp, 'apps/desktop/e2e/system-flow.spec.ts'), "import { helper } from '../../../packages/schema/src/shared-helper.ts';\n");
  await writeFile(join(tmp, 'apps/desktop/e2e/unrelated.spec.ts'), 'export const ok = true;\n');

  const selected = selectDesktopSt(
    ['packages/schema/src/shared-helper.ts'],
    ['custom-flow.spec.ts', 'system-flow.spec.ts', 'unrelated.spec.ts'],
    { repositoryRoot: tmp },
  );
  assert.deepEqual(JSON.parse(selected.mocked), ['apps/desktop/e2e/custom-flow.spec.ts']);
  assert.deepEqual(JSON.parse(selected.system[0].specs), ['apps/desktop/e2e/system-flow.spec.ts']);

  const apiServer = selectDesktopSt(
    ['services/api/src/server.ts'],
    ['system-readiness.spec.ts', 'system-mcp-oauth.spec.ts'],
    { repositoryRoot: tmp },
  );
  assert.equal(apiServer.system[0].specs, 'all');
});

test('hardened desktop and legacy selection covers core modules, transitive imports, configs and backend routes', async (context) => {
  const emptyGraph = { dependencyGraph: { directImports: new Map(), transitiveImports: new Map() } };
  const specs = [
    'ui-st-smoke.spec.ts',
    'workspace.spec.ts',
    'system-readiness.spec.ts',
    'system-models.spec.ts',
    'system-runs.spec.ts',
    'system-first-session.spec.ts',
    'system-mcp-oauth.spec.ts',
  ];

  const repoRoot = fileURLToPath(new URL('..', import.meta.url));
  for (const path of [
    'apps/desktop/src/main.tsx',
    'apps/desktop/src/state/storage.ts',
    'apps/desktop/src/styles/index.css',
    'apps/desktop/src/app/bootstrap.ts',
    'apps/desktop/src/app/use-language.ts',
    'apps/desktop/src/api/stream.ts',
    'apps/desktop/src/api/settings.ts',
    'apps/desktop/package.json',
    '.github/workflows/ci.yml',
  ]) {
    assert.ok(existsSync(join(repoRoot, path)), `expected real repo path: ${path}`);
    const selected = selectDesktopSt([path], specs, emptyGraph);
    assert.equal(selected.mocked, 'all', `mocked full for ${path}`);
    assert.equal(selected.system[0].specs, 'all', `system full for ${path}`);
  }

  for (const path of [
    'services/api/src/index.ts',
    'services/api/src/store.ts',
    'services/api/src/http/index.ts',
    'services/api/src/agent-run/hyperbot-agent.ts',
    'services/api/src/runs/index.ts',
    'services/api/package.json',
    'vendor/hyperbot/server-skills.patch',
    '.ci/desktop-system-lanes.mjs',
  ]) {
    assert.ok(existsSync(join(repoRoot, path)), `expected real repo path: ${path}`);
    const selected = selectDesktopSt([path], specs, emptyGraph);
    assert.equal(selected.system[0].specs, 'all', `system full for ${path}`);
  }

  const gatewayPath = 'services/gateway/src/sciencediscovery_gateway/http_errors.py';
  const launcherPath = 'services/launcher/src/serve.ts';
  const memoryPath = 'services/memory-graph/src/sciencediscovery_memory_graph/backend.py';
  const evolvePath = 'services/evolve/src/sciencediscovery_evolve/acceptance.py';
  for (const path of [gatewayPath, launcherPath, memoryPath, evolvePath]) {
    assert.ok(existsSync(join(repoRoot, path)), `expected real repo path: ${path}`);
  }
  assert.deepEqual(
    JSON.parse(selectDesktopSt([gatewayPath], specs, emptyGraph).system[0].specs),
    ['apps/desktop/e2e/system-models.spec.ts', 'apps/desktop/e2e/system-readiness.spec.ts'],
  );
  assert.deepEqual(
    JSON.parse(selectDesktopSt([launcherPath], specs, emptyGraph).system[0].specs),
    ['apps/desktop/e2e/system-readiness.spec.ts', 'apps/desktop/e2e/system-runs.spec.ts'],
  );
  assert.deepEqual(
    JSON.parse(selectDesktopSt([memoryPath], specs, emptyGraph).system[0].specs),
    ['apps/desktop/e2e/system-first-session.spec.ts', 'apps/desktop/e2e/system-readiness.spec.ts'],
  );

  // Transitive helper import (2 hops) must reach Desktop specs, and syntax fallback fails safe to full suite.
  const tmp = await mkdtemp(join(tmpdir(), 'desktop-transitive-'));
  context.after(() => rm(tmp, { recursive: true, force: true }));
  await mkdir(join(tmp, 'apps/desktop/e2e'), { recursive: true });
  await mkdir(join(tmp, 'packages/tools/src'), { recursive: true });
  await writeFile(join(tmp, 'packages/tools/src/leaf.ts'), 'export const leaf = 1;\n');
  await writeFile(join(tmp, 'apps/desktop/e2e/mid-helper.ts'), "export { leaf } from '../../../packages/tools/src/leaf.ts';\n");
  await writeFile(join(tmp, 'apps/desktop/e2e/flow.spec.ts'), "import { leaf } from './mid-helper.ts';\nexport const v = leaf;\n");
  await writeFile(join(tmp, 'apps/desktop/e2e/system-flow.spec.ts'), "import { leaf } from './mid-helper.ts';\nexport const v = leaf;\n");
  const transitive = selectDesktopSt(
    ['packages/tools/src/leaf.ts'],
    ['flow.spec.ts', 'system-flow.spec.ts', 'unrelated.spec.ts'],
    { repositoryRoot: tmp, includeTransitive: true },
  );
  assert.deepEqual(JSON.parse(transitive.mocked), ['apps/desktop/e2e/flow.spec.ts']);
  assert.deepEqual(JSON.parse(transitive.system[0].specs), ['apps/desktop/e2e/system-flow.spec.ts']);

  const fallback = selectDesktopSt(['apps/desktop/src/views/WorkspacePanel.tsx'], specs, {
    dependencyGraph: { directImports: new Map(), transitiveImports: new Map(), stats: { jsFallbackCount: 1 } },
  });
  assert.equal(fallback.mocked, 'all');
  assert.equal(fallback.system[0].specs, 'all');

  // Legacy ST config/harness/service fallbacks.
  const inv = [];
  const map = {};
  for (const path of ['.github/workflows/ci.yml', '.ci/st-selection.mjs', 'services/api/package.json', 'tsconfig.json']) {
    const res = selectLegacySt([path], inv, map);
    assert.deepEqual(res.map(r => r.ids), ['all', 'all', 'all', 'all'], path);
  }
  const gatewayLegacy = selectLegacySt([gatewayPath], inv, map);
  assert.deepEqual(gatewayLegacy.map(r => [r.suite, r.ids]), [['api-reviewer', 'all'], ['agent-runner', 'all'], ['research-mcp', 'all']]);
  assert.deepEqual(selectLegacySt([evolvePath], inv, map).map(r => [r.suite, r.ids]), [['research-mcp', 'all']]);
  assert.deepEqual(selectLegacySt([launcherPath], inv, map).map(r => [r.suite, r.ids]), [['agent-runner', 'all']]);
});
