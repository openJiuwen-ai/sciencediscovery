// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeTags, inheritTags, compileSelector } from '../tags.mjs';
import { createPlan, validatePlan, verifyResults, digest } from '../plan.mjs';
import { checks } from '../checks.mjs';
import { profiles, slices } from '../profiles.mjs';
import { assertManagedPythonDeclarations, preflight, hostPlatform, hostArch } from '../environment.mjs';
import { parse } from '../cli.mjs';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tags = ['category:ut', 'os:linux', 'os:macos', 'arch:amd64', 'npu:none', 'model:none', 'judge:none'];
const item = overrides => ({ id: 'one', source: 'one.test.mjs', sourceHash: 'a'.repeat(64), runner: 'node', tags, ...overrides });
const target = { os: 'linux', arch: 'amd64' };
const plan = (catalog = [item()], options = {}) => createPlan(catalog, { revision: 'abc123', targets: [target], ...options });
const pass = entry => ({ key: entry.key, outcome: 'PASS', actualTarget: entry.target });

test('tag schema validates all groups and multi-valued capabilities', () => {
  // Nothing declared is lost; the extra entries are the filled defaults.
  assert.deepEqual(normalizeTags(tags).filter(t => tags.includes(t)), [...tags].sort());
  // `category`, `os` and `arch` have no default, so omitting one is an error.
  assert.throws(() => normalizeTags(tags.filter(t => !t.startsWith('category:'))), /Missing tag group/);
  assert.throws(() => normalizeTags([...tags, 'model:mock']), /Conflicting/);
  assert.throws(() => normalizeTags([...tags, 'model:fake']), /Unknown tag/);
  assert.throws(() => normalizeTags([...tags, 'judge:none']), /Duplicate/);
  // The vocabulary is closed: a group this repository retired is not merely unused.
  assert.throws(() => normalizeTags([...tags, 'executor:native']), /Unknown tag/);
});
test('a group with a default is materialised on the identity, never on inheritance', () => {
  const declared = ['category:ut', 'os:linux', 'arch:amd64'];
  const complete = normalizeTags(declared);
  // The plan still carries a concrete value for every group.
  assert.deepEqual(complete, ['agent:none', 'arch:amd64', 'category:ut', 'fixture:standard', 'isolation:none', 'judge:none', 'model:none',
    'npu:none', 'os:linux', 'sandbox:none', 'status:reviewed', 'swarm:none', 'tier:l2']);
  // An explicit value wins over the default, and only that group changes.
  assert.ok(normalizeTags([...declared, 'status:external']).includes('status:external'));
  assert.ok(!normalizeTags([...declared, 'status:external']).includes('status:reviewed'));
  // Inheritance must not see a filled default, or a suite's own declaration
  // would be overridden by the child's implicit one.
  assert.deepEqual(inheritTags(declared, []), ['arch:amd64', 'category:ut', 'os:linux']);
  assert.ok(normalizeTags(inheritTags(['category:ut', 'os:linux', 'arch:amd64', 'model:real'], [])).includes('model:real'));
});
test('suite defaults are overridden by group, not accidentally unioned', () => {
  const actual = normalizeTags(inheritTags(tags, ['os:windows', 'model:real']));
  assert.deepEqual(actual.filter(t => t.startsWith('os:')), ['os:windows']);
  assert.ok(!actual.includes('model:none'));
});
test('selector boolean precedence, parentheses and negation', () => {
  assert.ok(compileSelector('category:ut and (model:none or model:mock) and not judge:llm')(tags));
  assert.ok(!compileSelector('category:st or category:ut and model:real')(tags));
  assert.throws(() => compileSelector('model:typo or category:ut'), /Unknown/);
  for (const bad of ['category:ut and', '(category:ut', 'category:ut blah', 'category:ut || model:real']) {
    assert.throws(() => compileSelector(bad));
  }
});
test('typecheck is an L1 check and excluded from the UT slice', () => {
  const typecheck = checks.find(check => check.id === 'check:typecheck');
  assert.ok(typecheck, 'the checks catalog declares check:typecheck');
  const declared = normalizeTags(typecheck.tags);
  assert.ok(declared.includes('tier:l1'));
  const selected = (profile, slice) => compileSelector(`(${profile.selector}) and (${slices[slice]})`)(declared);
  assert.equal(selected(profiles.l1, 'l1'), true, 'L1 selects check:typecheck');
  assert.equal(selected(profiles.pr, 'ut'), false, 'the UT slice excludes check:typecheck');
  assert.equal(compileSelector(slices.l1)(declared), true);
  assert.equal(compileSelector(slices.ut)(declared), false);
});
test('plan is independent of ambient environment and inventory ordering', () => {
  const first = plan([item(), item({ id: 'two' })]);
  const old = process.env.SCIENCE_AGENT_EXECUTOR;
  process.env.SCIENCE_AGENT_EXECUTOR = 'anything';
  try { assert.deepEqual(plan([item({ id: 'two' }), item()]), first); }
  finally { if (old === undefined) delete process.env.SCIENCE_AGENT_EXECUTOR; else process.env.SCIENCE_AGENT_EXECUTOR = old; }
  assert.ok(Object.isFrozen(first.entries[0].target));
  assert.throws(() => { first.entries.pop(); });
});
test('Hyperbot preserves the plan cases and accounts only for its observed backend', async () => {
  const browser = { runner: 'playwright', tags: ['category:e2e', 'os:linux', 'arch:amd64', 'model:mock'] };
  const catalog = [item({ ...browser, id: 'plain' }), item({ ...browser, id: 'research', tags: [...browser.tags, 'fixture:research'] })];
  const baseline = plan(catalog, { execution: { backend: 'jiuwenswarm' } });
  const selected = plan(catalog, { execution: { backend: 'hyperbot' } });
  assert.deepEqual(selected.entries.map(({ id }) => id), baseline.entries.map(({ id }) => id));
  assert(selected.entries.every(({ key }) => key.endsWith('/hyperbot')));
  const checked = await preflight(selected, { platform: 'linux', arch: 'x64', env: {} });
  assert.deepEqual(checked.problems.filter(({ code }) => code === 'MISSING_ENVIRONMENT').map(({ requirement }) => requirement),
    ['SCIENCE_E2E_HYPERBOT_HOME', 'SCIENCE_E2E_HYPERBOT_HOME']);
  assert(!checked.problems.some(({ code }) => code === 'UNSUPPORTED_BACKEND_FIXTURE'));
  const results = selected.entries.map(pass);
  assert.equal(verifyResults(selected, results).exitCode, 1);
  assert.equal(verifyResults(selected, results.map(result => ({ ...result, actualBackend: 'legacy' }))).exitCode, 1);
  assert.equal(verifyResults(selected, results.map(result => ({ ...result, actualBackend: 'hyperbot' }))).exitCode, 0);
});
test('Agent runtime cases bind only their own execution to the chosen backend', () => {
  const catalog = [item({ id: 'plain' }), item({ id: 'agent', tags: [...tags, 'agent:required'] })];
  assert.throws(() => plan(catalog), /Agent runtime requires --backend/);
  const selected = plan(catalog, { execution: { backend: 'hyperbot' } });
  const [agent, plain] = selected.entries;
  assert.equal(agent.key, 'agent@linux/amd64/hyperbot');
  assert.equal(plain.key, 'plain@linux/amd64');
  assert.equal(verifyResults(selected, [pass(agent), pass(plain)]).exitCode, 1);
  assert.equal(verifyResults(selected, [{ ...pass(agent), actualBackend: 'native' }, pass(plain)]).exitCode, 1);
  assert.equal(verifyResults(selected, [{ ...pass(agent), actualBackend: 'hyperbot' }, pass(plain)]).exitCode, 0);
});
test('concrete OS instance is selected correctly for multi-OS tests', () => {
  const actual = plan([item()], { targets: [target, { ...target, os: 'macos' }], selector: 'not os:linux' });
  assert.equal(actual.entries.length, 1);
  assert.equal(actual.entries[0].target.os, 'macos');
});
test('a repeated target produces one instance, not one per mention', () => {
  const actual = plan([item()], { targets: [target, target, { ...target }] });
  assert.equal(actual.entries.length, 1);
  assert.deepEqual(actual.entries[0].target, target);
  assert.equal(actual.targets.length, 1);
});
test('unsupported combination and empty selection fail explicitly', () => {
  assert.throws(() => plan([item()], { selector: 'npu:required' }), /EMPTY_SELECTION/);
  assert.throws(() => plan([item({ tags: tags.filter(t => !t.startsWith('os:')).concat('os:windows') })]), /EMPTY_SELECTION/);
  assert.throws(() => createPlan([item()], { revision: 'x' }), /explicit target/);
  assert.throws(() => plan([item(), item()]), /Duplicate/);
});
test('plan digest detects any accidental mutation', () => {
  const copy = JSON.parse(JSON.stringify(plan()));
  copy.entries[0].target.os = 'windows';
  assert.throws(() => validatePlan(copy), /PLAN_CHANGED/);
});
test('equal counts with wrong identities never pass', () => {
  const p = plan([item(), item({ id: 'two' })]);
  const result = verifyResults(p, [pass(p.entries[0]), pass(p.entries[0])]);
  assert.equal(result.status, 'FAIL');
  assert.ok(result.problems.some(p => p.startsWith('DUPLICATE')));
  assert.ok(result.problems.some(p => p.startsWith('NOT_RUN')));
});
test('skip, xfail, todo, missing and wrong-host outcomes fail the plan', () => {
  const p = plan();
  for (const outcome of ['FAIL', 'SKIPPED', 'XFAIL', 'XPASS', 'TODO', 'BLOCKED', 'NOT_RUN']) {
    assert.equal(verifyResults(p, [{ ...pass(p.entries[0]), outcome }]).exitCode, 1);
  }
  assert.equal(verifyResults(p, []).exitCode, 1);
  assert.equal(verifyResults(p, [{ ...pass(p.entries[0]), actualTarget: { ...target, os: 'macos' } }]).exitCode, 1);
  assert.equal(verifyResults(p, [pass(p.entries[0])]).exitCode, 0);
  assert.equal(verifyResults(p, [pass(p.entries[0])], ['after-hook failed']).exitCode, 1);
});
test('result accounting exposes collection, blocked and not-run counts separately', () => {
  const p = plan([item(), item({ id: 'two' }), item({ id: 'three' })]);
  const result = verifyResults(p, [pass(p.entries[0]), { ...pass(p.entries[1]), outcome: 'BLOCKED' }]);
  assert.equal(result.planned, 3);
  assert.equal(result.collected, 3);
  assert.equal(result.executed, 1);
  assert.equal(result.blocked, 1);
  assert.equal(result.notRun, 1);
  assert.equal(result.notExecuted, 1);
  assert.equal(result.passed, 1);
  assert.equal(result.failed, 0);
});
test('environment preflight never changes a plan', async () => {
  const p = plan();
  const snapshot = JSON.stringify(p);
  const bad = await preflight(p, { platform: 'darwin', arch: 'arm64', env: {} });
  assert.equal(bad.ok, false);
  assert.equal(JSON.stringify(p), snapshot);
  assert.equal((await preflight(p, { platform: 'linux', arch: 'x64', env: {} })).ok, true);
});
test('task delegation capability is backend-neutral while Swarm-native requirements stay specific', async () => {
  const requested = ['category:e2e', 'os:linux', 'arch:amd64', 'model:none'];
  const entry = item({ runner: 'playwright', requirements: ['task-delegation'], tags: requested });
  const hyperbot = plan([entry], { execution: { backend: 'hyperbot' } });
  const context = { platform: 'linux', arch: 'x64', env: { SCIENCE_E2E_HYPERBOT_HOME: '/tmp/hyperbot' } };
  assert.equal((await preflight(hyperbot, context)).ok, true);
  const swarmSpecific = plan([item({ ...entry, requirements: ['swarm-task'] })], { execution: { backend: 'hyperbot' } });
  assert.ok((await preflight(swarmSpecific, context)).problems.some(problem => problem.code === 'UNSUPPORTED_BACKEND_CAPABILITY'));
});
test('Desktop real capability annotations are gated by the launcher and backend', async () => {
  const check = (backend, requirements) => preflight(plan([item({ runner: 'playwright', requirements })], {
    execution: { backend },
  }), { platform: 'linux', arch: 'x64', env: {} });
  assert.equal((await check('jiuwenswarm', ['managed-python', 'swarm-task'])).ok, true);
  assert.equal((await check('legacy', ['managed-python'])).ok, true);
  const blocked = await check('legacy', ['swarm-task', 'unknown']);
  assert.deepEqual(blocked.problems.map(({ requirement }) => requirement), ['swarm-task', 'unknown']);
  assert.ok(blocked.problems.every(({ code }) => code === 'UNSUPPORTED_BACKEND_CAPABILITY'));

  const source = 'apps/desktop/e2e-real/biomnibench-da.real.spec.ts';
  const scheduled = requirements => plan([item({ source, runner: 'playwright', requirements })]);
  assert.throws(() => assertManagedPythonDeclarations(scheduled(['task-delegation'])), /MISSING_MANAGED_PYTHON_DECLARATION/);
  assert.doesNotThrow(() => assertManagedPythonDeclarations(scheduled(['task-delegation', 'managed-python'])));
});
test('real subject and live judge requirements remain orthogonal', async () => {
  const jt = tags.filter(t => t !== 'judge:none').concat('judge:llm');
  const p = plan([item({ tags: jt })]);
  const bad = await preflight(p, { platform: 'linux', arch: 'x64', env: {} });
  assert.ok(bad.problems.some(p => p.requirement === 'E2E_JUDGE_TOKEN'));
  assert.ok(!bad.problems.some(p => p.requirement === 'E2E_LLM_TOKEN'));
});
test('NPU is verified by a probe, never by the presence of an environment variable', async () => {
  const p = plan([item({ tags: tags.filter(t => t !== 'npu:none').concat('npu:required') })]);
  const context = { platform: 'linux', arch: 'x64', env: { NPU_AVAILABLE: '1' } };
  assert.equal((await preflight(p, context)).ok, false);
  assert.equal((await preflight(p, { ...context, probes: { npu: async () => true } })).ok, true);
});
test('CLI rejects changed policy, unknown flags and mixed frozen/new selections', () => {
  assert.throws(() => parse(['run', '--profile', 'pr', '--os', 'linux']), /cannot be overridden/);
  assert.throws(() => parse(['run', '--plan', 'a.json', '--select', 'category:ut']), /cannot be combined/);
  assert.throws(() => parse(['run', '--fake']), /Unknown/);
  assert.throws(() => parse(['run', '--os', 'linux', '--os', 'macos']), /Duplicate/);
});
test('the plan ignores the host platform while the compatibility shim honours it', async () => {
  const { createTest } = await import('../compat.mjs');
  const here = hostPlatform(process.platform);
  const elsewhere = ['linux', 'macos', 'windows'].find(name => name !== here);
  const base = tags.filter(t => !t.startsWith('os:'));
  // The frozen plan selects a foreign-platform case on the target it names, on
  // any machine; only `node --test` outside a plan declines to register it.
  const foreign = plan([item({ tags: [...base, `os:${elsewhere}`] })], {
    targets: [{ os: elsewhere, arch: 'amd64' }],
  });
  assert.equal(foreign.entries.length, 1);
  const inert = createTest(import.meta.url, { tags: [...base, `os:${elsewhere}`] });
  assert.notEqual(inert.test, test);
  // Registering would make this file fail: the body throws if it ever runs.
  assert.equal(inert.test('never registered on this host', () => { throw new Error('must not run'); }), undefined);
  const nativeTags = base.filter(tag => !tag.startsWith('arch:'));
  assert.equal(createTest(import.meta.url, { tags: [...nativeTags, `os:${here}`, `arch:${hostArch(process.arch)}`] }).test, test);
});

/** Run one generated file through `node --test` and return what the runner
 *  printed. The file imports the real shim, so this is the direct path the
 *  issue reports on — not the frozen-plan path. */
function runDirect(source) {
  const root = mkdtempSync(join(tmpdir(), 'science-compat-'));
  try {
    const file = join(root, 'probe.test.mjs');
    writeFileSync(file, source);
    // The parent is itself a `node --test` child here, and a nested run that
    // inherits NODE_TEST_CONTEXT reports into the parent instead of running
    // the file as its own suite.
    const childEnv = { ...process.env };
    delete childEnv.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, ['--test', file], { encoding: 'utf8', env: childEnv });
    return { status: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}` };
  } finally { rmSync(root, { recursive: true, force: true }); }
}
test('a file excluded by its host tag reports a skip instead of a silent pass', () => {
  const elsewhere = ['linux', 'macos', 'windows'].find(name => name !== hostPlatform(process.platform));
  const source = `import { createTest } from ${JSON.stringify(new URL('../compat.mjs', import.meta.url).href)};
const { test } = createTest(import.meta.url, { tags: ['category:ut', 'os:${elsewhere}'] });
test('would-run-on-another-host', () => { console.log('CASE_RAN'); });
`;
  const run = runDirect(source);
  assert.equal(run.status, 0);
  assert.equal(run.output.includes('CASE_RAN'), false, 'no case executes on this host');
  assert.match(run.output, /platform-inapplicable/);
  assert.match(run.output, /skipped 1/);
  assert.match(run.output, new RegExp(`host ${hostPlatform(process.platform)}/${hostArch(process.arch)} is not declared by os:${elsewhere}`));
});
test('a file that declares this host still registers its own cases', () => {
  const source = `import { createTest } from ${JSON.stringify(new URL('../compat.mjs', import.meta.url).href)};
const { test } = createTest(import.meta.url, { tags: ['category:ut', 'os:${hostPlatform(process.platform)}', 'arch:${hostArch(process.arch)}'] });
test('runs-here', () => { console.log('CASE_RAN'); });
`;
  const run = runDirect(source);
  assert.equal(run.status, 0);
  assert.equal(run.output.includes('CASE_RAN'), true, 'the matching host runs the case');
  assert.equal(run.output.includes('platform-inapplicable'), false);
});
test('the direct runner skips Agent cases in mixed files and still runs ordinary cases', () => {
  const source = `import { createTest } from ${JSON.stringify(new URL('../compat.mjs', import.meta.url).href)};
const { test } = createTest(import.meta.url, { runtimeCaseTags: true, tags: ['category:ut'] });
test('ordinary-case', () => { console.log('ORDINARY_CASE_RAN'); });
test('agent-case', { tags: ['agent:required'] }, () => { throw new Error('Agent case must use the plan'); });
`;
  const run = runDirect(source);
  assert.equal(run.status, 0, run.output);
  assert.match(run.output, /ORDINARY_CASE_RAN/);
  assert.match(run.output, /agent-case[^\r\n]*# (?:SKIP )?requires a tagged plan/);
});
test('a plan frozen from a CI profile records the profile inside its digest', () => {
  const daily = plan([item()], { profile: 'daily' });
  assert.equal(daily.profile, 'daily');
  assert.deepEqual(validatePlan(JSON.parse(JSON.stringify(daily))), daily);
  assert.notEqual(daily.digest, plan([item()]).digest);
  assert.equal('profile' in plan([item()]), false);
  assert.throws(() => validatePlan({ ...daily, profile: 'pr' }), /PLAN_CHANGED/);
  assert.throws(() => plan([item()], { profile: 'Daily run' }), /profile is a policy name/);
});
