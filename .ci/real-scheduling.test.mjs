// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { globSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { createTest } from '../test/support/tagged/compat.mjs';
import { nodeExtraSources, nodeSources, pythonProjects, pythonSources } from '../test/support/tagged/profiles.mjs';
import { normalizeTags } from '../test/support/tagged/tags.mjs';
import { gate, route } from './tier-policy.mjs';

const { test } = createTest(import.meta.url, { tags: ['category:ut', 'os:linux', 'arch:amd64', 'arch:arm64'] });
const readWorkflow = name => readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const repositoryRoot = fileURLToPath(new URL('../', import.meta.url));
const workflow = readWorkflow('ci');
const realWorkflow = readWorkflow('real-e2e');
const jobs = Object.fromEntries([workflow, realWorkflow].flatMap(text =>
  text.slice(text.indexOf('\njobs:\n')).split(/\n(?=  [\w-]+:\n)/).slice(1)
    .map(block => [block.match(/^  ([\w-]+):/)[1], block])));
const condition = block => block.match(/\bif: (?:>-\s*)?\$\{\{([\s\S]*?)\}\}/)?.[1].trim();
const dependencies = name => (jobs[name].match(/^    needs: (.+)/m)?.[1] ?? '').replace(/[\[\]]/g, '').split(', ').filter(Boolean);
const hermetic = ['l1', 'ut', 'st', 'desktop-system', 'desktop-mocked'];
const required = dependencies('merge-gate');
function results(profile, event = 'workflow_dispatch') {
  const needs = Object.fromEntries(required.map(name => [name, { result: 'success', outputs: {} }]));
  const desktopSpecFiles = ['system-mcp-oauth.spec.ts', 'system-git-swarm.spec.ts', 'system-swarm-skill-editor.spec.ts'];
  const policy = route(event, profile, 'jiuwenswarm', null, undefined, { desktopSpecFiles });
  needs.policy.outputs = Object.fromEntries(Object.entries(policy).map(([key, value]) => [key, String(value)]));
  for (const name of ['real-merge', 'real-scheduled']) {
    if (name !== (policy.profile === 'merge' ? 'real-merge' : policy.profile === 'pr' ? null : 'real-scheduled')) needs[name].result = 'skipped';
  }
  if (!policy.binary) needs.binary.result = 'skipped';
  if (!policy.docker) needs.docker.result = 'skipped';
  if (!policy.windows_desktop) needs['windows-desktop'].result = 'skipped';
  if (!policy.macos_desktop) needs['macos-desktop'].result = 'skipped';
  if (!['daily', 'release'].includes(policy.profile)) {
    needs['st-real'].result = 'skipped';
    needs['windows-installed-e2e'].result = 'skipped';
  }
  if (!policy.mocked) needs['desktop-mocked'].result = 'skipped';
  if (policy.st_suites === '[]') needs['st-legacy'].result = 'skipped';
  if (policy.desktop_system === '[]') needs['desktop-system'].result = 'skipped';
  return needs;
}

// Evaluate actual workflow expressions, including GitHub's implicit success().
// This suite uses the JS-compatible boolean/string subset; bracket access
// preserves GitHub job IDs containing hyphens.
function eligible(expression, needs, { event = 'workflow_dispatch', refType = 'branch', profile = 'daily', draft = false, cancelled = false, success = true } = {}) {
  if (!expression) return success;
  if (!/\b(?:always|cancelled|success|failure)\(/.test(expression) && !success) return false;
  const source = expression.replace(/needs\.([\w-]+)/g, (_, name) => `needs[${JSON.stringify(name)}]`);
  return runInNewContext(source, {
    needs, inputs: { profile }, github: { event_name: event, ref_type: refType, event: { pull_request: { draft } } }, always: () => true,
    cancelled: () => cancelled, success: () => success, failure: () => !success,
  }, { timeout: 100 });
}
function runnable(name, needs, options = {}) {
  const deps = dependencies(name).map(id => needs[id]?.result);
  if (deps.some(result => !['success', 'failure', 'skipped', 'cancelled'].includes(result))) return false;
  return eligible(condition(jobs[name]), needs, { ...options, success: deps.every(result => result === 'success') });
}

test('test backend honors the repository override without selecting the package or Docker backend', () => {
  const expression = jobs.policy.match(/CI_REQUESTED_BACKEND: \$\{\{ (.*?) \}\}/)?.[1];
  assert.ok(expression, 'the policy must receive a test backend');
  for (const [input, variable, expected] of [['', '', 'hyperbot'], ['', 'jiuwenswarm', 'jiuwenswarm'], ['legacy', 'jiuwenswarm', 'legacy']]) {
    assert.equal(runInNewContext(expression, { inputs: { backend: input }, vars: { CI_E2E_BACKEND: variable } }), expected);
  }
  for (const name of ['binary', 'windows-desktop', 'macos-desktop']) {
    const packageBackend = jobs[name].match(/SD_PACKAGE_BACKEND: \$\{\{ (.*?) \}\}/)?.[1];
    assert.ok(packageBackend, name);
    for (const [input, expected] of [['', 'hyperbot'], ['jiuwenswarm', 'jiuwenswarm']]) {
      assert.equal(runInNewContext(packageBackend, { inputs: { 'package-backend': input }, needs: { policy: { outputs: { backend: 'legacy' } } } }), expected, name);
    }
  }
  for (const profile of ['pr', 'daily', 'release']) {
    assert.equal(runnable('docker', results(profile)), true, profile);
  }
  assert.match(jobs.docker, /\.agentExecutor == "hyperbot" and \.hyperbotConfigured == true/);
  assert.equal(runnable('docker', results('merge')), false);
});

test('installed Windows suites run only after the daily or release installer succeeds', () => {
  for (const profile of ['pr', 'merge', 'daily', 'release']) {
    const needs = results(profile);
    const scheduled = ['daily', 'release'].includes(profile);
    assert.equal(runnable('windows-installed-e2e', needs), scheduled, profile);
    for (const result of ['failure', 'cancelled', 'skipped']) {
      const failedBuild = { ...needs, 'windows-desktop': { result } };
      assert.equal(runnable('windows-installed-e2e', failedBuild), false, profile);
    }
    if (scheduled) {
      const failedTests = { ...needs, 'windows-installed-e2e': { result: 'failure' } };
      assert.ok(gate(profile, failedTests).includes('windows-installed-e2e: failure'));
    }
  }
});

test('macOS installer artifact matches the Nightly summary and identifies explicit Package builds', () => {
  const uploadStep = jobs['macos-desktop'].split('- name: Upload the macOS installer')[1]?.split('\n      - ')[0];
  const artifact = uploadStep?.match(/name: \$\{\{ (.*?) \}\}/)?.[1];
  assert.ok(artifact, 'the macOS installer upload must name its artifact');
  const sha = 'abcd1234';
  const format = (template, ...values) => template.replace(/\{(\d+)\}/g, (_, index) => values[Number(index)]);
  const nightlyArtifact = readWorkflow('nightly').match(/The macOS DMG is in \\`(.*?)\\`/)?.[1];
  assert.ok(nightlyArtifact, 'the Nightly summary must identify the installer');
  for (const [profile, backend, expected] of [
    ['daily', undefined, nightlyArtifact.replace('${GITHUB_SHA}', sha)],
    ['release', undefined, `package-macos-arm64-${sha}`],
    ['package', undefined, `package-macos-hyperbot-arm64-${sha}`],
    ['package', 'hyperbot', `package-macos-hyperbot-arm64-${sha}`],
    ['package', 'jiuwenswarm', `package-macos-jiuwenswarm-arm64-${sha}`],
  ]) {
    const name = runInNewContext(artifact, {
      format, github: { sha }, inputs: { 'package-backend': backend }, needs: { policy: { outputs: { profile } } },
    });
    assert.equal(name, expected, `${profile}/${backend ?? 'default'}`);
  }
});

for (const profile of ['daily', 'release']) {
  test(`${profile}: real suite starts while L1/L2 are still running, even after failures`, () => {
    assert.deepEqual(dependencies('real-scheduled'), ['policy']);
    // No hidden wait inside the called workflow before planning or workers.
    assert.deepEqual(dependencies('real-plan'), []);
    assert.deepEqual(dependencies('real-e2e'), ['real-plan']);
    assert.deepEqual(dependencies('real-report'), ['real-plan', 'real-e2e']);
    for (const result of ['queued', 'in_progress', 'failure', 'skipped', 'cancelled']) {
      const needs = results(profile);
      for (const name of hermetic) needs[name].result = result;
      assert.equal(runnable('real-scheduled', needs), true, result);
      assert.equal(runnable('real-merge', needs), false, result);
    }
    assert.equal(runnable('real-scheduled', results(profile), { cancelled: true }), false);
    for (const result of ['in_progress', 'failure', 'skipped', 'cancelled']) {
      const needs = results(profile); needs.policy.result = result;
      assert.equal(runnable('real-scheduled', needs), false);
    }
  });
}

test('L3 starts once policy and L1 succeed and runs beside UT, ST and L2, including a one-PR merge group', () => {
  assert.deepEqual(dependencies('real-merge'), ['policy', 'l1']);
  for (const requested of ['pr', 'merge', 'daily', 'release']) {
    const needs = results(requested, 'merge_group');
    assert.equal(runnable('real-merge', needs, { event: 'merge_group' }), true);
    assert.equal(runnable('real-scheduled', needs, { event: 'merge_group' }), false);
  }
  // UT, ST and the L2 jobs may still be queued or running, or already failed.
  for (const name of hermetic.filter(name => name !== 'l1')) {
    for (const result of ['queued', 'in_progress', 'failure', 'skipped', 'cancelled']) {
      const needs = results('merge'); needs[name].result = result;
      assert.equal(runnable('real-merge', needs), true, `${name}: ${result}`);
    }
  }
  for (const name of ['policy', 'l1']) {
    for (const result of ['queued', 'in_progress', 'failure', 'skipped', 'cancelled']) {
      const needs = results('merge'); needs[name].result = result;
      assert.equal(runnable('real-merge', needs), false, `${name}: ${result}`);
    }
  }
  assert.equal(runnable('real-merge', results('merge'), { cancelled: true }), false);
  // Starting early does not weaken the gate: it still requires every layer and L3.
  for (const name of ['policy', ...hermetic, 'real-merge']) assert.ok(required.includes(name), name);
  for (const name of [...hermetic, 'real-merge']) {
    assert.ok(gate('merge', { ...results('merge'), [name]: { result: 'failure' } }).length, name);
  }
});

test('Desktop real smoke runs and reconciles only for L3 after the frozen plan', () => {
  assert.deepEqual(dependencies('desktop-real'), ['real-plan']);
  const needs = { 'real-plan': { result: 'success' } };
  for (const profile of ['pr', 'merge', 'daily', 'release']) {
    assert.equal(runnable('desktop-real', needs, { profile }), profile === 'merge');
  }
  assert.equal(runnable('desktop-real', needs, { profile: 'merge', event: 'pull_request' }), false);
  assert.equal(runnable('desktop-real', { 'real-plan': { result: 'failure' } }, { profile: 'merge' }), false);
  assert.match(jobs['desktop-real'], /run: node \.ci\/run-desktop-real-isolated\.mjs/);
  assert.match(jobs['desktop-real'], /run: node \.ci\/desktop-report\.mjs \.ci-desktop-real real/);
});

test('both entry points reuse the same suite and forward its configuration', () => {
  for (const name of ['real-merge', 'real-scheduled']) {
    assert.match(jobs[name], /uses: \.\/\.github\/workflows\/real-e2e.yml/);
    assert.match(jobs[name], /secrets: inherit/);
    assert.match(jobs[name], /profile: \$\{\{ needs.policy.outputs.profile \}\}/);
    assert.match(jobs[name], /backend: \$\{\{ needs.policy.outputs.backend \}\}/);
    assert.match(jobs[name], /e2e-model: \$\{\{ inputs.e2e-model \|\| '' \}\}/);
    assert.match(jobs[name], /max-parallel: \$\{\{ fromJSON\(format\('\{0\}', inputs.max-parallel \|\| 8\)\) \}\}/);
  }
  assert.match(realWorkflow, /on:\n  workflow_call:/);
  assert.doesNotMatch(realWorkflow, /^  (push|schedule|workflow_dispatch|pull_request):/m);
  assert.match(readWorkflow('release'), /e2e-model: \$\{\{ inputs.e2e-model \|\| '' \}\}/);
  for (const name of ['real-plan', 'real-e2e', 'desktop-real']) {
    assert.match(jobs[name], /E2E_LLM_MODEL: \$\{\{ inputs.e2e-model \|\| vars.E2E_LLM_MODEL \}\}/);
  }
});

test('real concurrency defaults to eight and manual CI and Release offer 1, 2, 4, or 8', () => {
  const release = readWorkflow('release');
  for (const text of [workflow, release]) {
    const dispatch = text.split('  workflow_dispatch:\n')[1].split(/\n(?:  workflow_call:|permissions:)/)[0];
    assert.match(dispatch, /max-parallel:\n[^]*?type: choice\n\s+options: \['1', '2', '4', '8'\]\n\s+default: '8'/);
  }
  for (const text of [workflow.split('  workflow_call:\n')[1].split('\njobs:\n')[0], realWorkflow]) {
    assert.match(text, /max-parallel:\n\s+description: .*\n\s+type: number\n\s+default: 8\n/);
  }
  assert.doesNotMatch(readWorkflow('nightly'), /max-parallel:/, 'nightly keeps the reusable default');
  assert.match(release, /max-parallel: \$\{\{ fromJSON\(inputs.max-parallel \|\| '8'\) \}\}/);
});

test('release profile has a separate concurrency group from branch CI', () => {
  const group = workflow.match(/^  group: (.+)$/m)[1];
  const cancel = workflow.match(/^  cancel-in-progress: (.+)$/m)[1];
  const evaluate = (template, profile, event, name = 'CI', ref = 'refs/heads/main') => {
    const context = {
      inputs: { profile }, github: { workflow: name, event_name: event, ref },
      format: (pattern, value) => pattern.replace('{0}', value),
    };
    return template.replace(/\$\{\{ (.*?) \}\}/g, (_, expression) => runInNewContext(expression, context, { timeout: 100 }));
  };
  const branch = evaluate(group, 'pr', 'workflow_dispatch');
  assert.notEqual(evaluate(group, 'release', 'workflow_dispatch'), branch);
  assert.notEqual(evaluate(group, 'release', 'workflow_dispatch', 'Release'), branch);
  assert.notEqual(evaluate(group, 'release', 'workflow_dispatch', 'Release', 'refs/tags/v0.4.0'),
    evaluate(group, 'release', 'push', 'Release', 'refs/tags/v0.4.0'));
  assert.equal(evaluate(cancel, 'pr', 'workflow_dispatch'), 'true');
  assert.equal(evaluate(cancel, 'release', 'workflow_dispatch'), 'false');
});

test('real plan rejects unsupported concurrency before any setup or worker runs', t => {
  const steps = jobs['real-plan'].split('\n    steps:\n')[1];
  assert.match(steps, /^      - name: Validate real worker concurrency\n/);
  const validation = steps.split('      - uses: actions/checkout@v4')[0];
  assert.match(validation, /CI_REAL_MAX_PARALLEL: \$\{\{ inputs.max-parallel \}\}/);
  const script = validation.split('        run: |\n')[1].replace(/^          /gm, '');
  const dir = mkdtempSync(join(tmpdir(), 'real-concurrency-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [i, value] of ['1', '2', '4', '8', '0', '-1', '3', '5', '9', '100', '1.5', '', '1 2', '2\n4'].entries()) {
    const output = join(dir, `output-${i}`);
    const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], {
      env: { ...process.env, CI_REAL_MAX_PARALLEL: value, GITHUB_OUTPUT: output }, encoding: 'utf8',
    });
    assert.ifError(result.error);
    if (['1', '2', '4', '8'].includes(value)) {
      assert.equal(result.status, 0, result.stderr);
      assert.equal(readFileSync(output, 'utf8'), `max-parallel=${value}\n`);
    } else {
      assert.equal(result.status, 1, JSON.stringify(value));
      assert.match(result.stdout, /::error::max-parallel must be 1, 2, 4, or 8/);
    }
  }
  assert.match(jobs['real-plan'], /max-parallel: \$\{\{ steps.concurrency.outputs.max-parallel \}\}/);
  assert.match(jobs['real-e2e'], /max-parallel: \$\{\{ fromJSON\(needs.real-plan.outputs.max-parallel \|\| '2'\) \}\}/);
  assert.doesNotMatch(jobs['real-e2e'], /max-parallel: .*inputs.max-parallel/);
  assert.equal(runnable('real-e2e', { 'real-plan': { result: 'failure' } }), false);
});

test('real workers require their own plan and respect cancellation', () => {
  for (const result of ['success', 'queued', 'in_progress', 'failure', 'skipped', 'cancelled']) {
    const needs = { 'real-plan': { result } };
    assert.equal(runnable('real-e2e', needs), result === 'success');
    assert.equal(runnable('real-e2e', needs, { cancelled: true }), false);
  }
});

test('Desktop real planning and Desktop mocked reconciliation use independent evidence', () => {
  assert.match(jobs['real-plan'], /run: node \.ci\/run-real-e2e\.mjs plan \.ci-real-plan/);
  assert.match(jobs['real-e2e'], /run: bash \.ci\/observe-real-shard\.sh -- node \.ci\/run-real-e2e\.mjs run \.ci-real-plan\/plan\.json/);
  assert.doesNotMatch(jobs['real-plan'], /desktop-mocked-results/);
  const steps = jobs['merge-gate'].split(/\n      - /).filter(step => /name: desktop-mocked-results|run: \|\n[\s\S]*?node \.ci\/desktop-report\.mjs/.test(step));
  assert.equal(steps.length, 2, 'Desktop evidence and reconciliation');
  const needs = results('merge', 'merge_group');
  for (const step of steps) assert.equal(eligible(condition(step), needs, { event: 'merge_group', profile: 'merge' }), true);
});

test('PR events never enable real entry points or credentialed workers', () => {
  for (const name of ['real-merge', 'real-scheduled', 'real-plan', 'real-e2e', 'st-real']) {
    for (const profile of ['pr', 'merge', 'daily', 'release']) {
      const needs = { ...results(profile), 'real-plan': { result: 'success' } };
      // Exclude PRs even with a malformed paid routing output or direct child call.
      assert.equal(eligible(condition(jobs[name]), needs, { profile, event: 'pull_request' }), false);
    }
  }
  for (const name of ['real-merge', 'real-scheduled']) assert.equal(runnable(name, results('pr')), false);
});

test('the affected plan controls service and Desktop ST and scheduled profiles require real ST', () => {
  const jobsOnEveryProfile = ['st-legacy', 'desktop-system'];
  for (const [profile, event] of [
    ['pr', 'pull_request'], ['merge', 'merge_group'], ['daily', 'schedule'], ['release', 'push'],
  ]) {
    const needs = results(profile, event);
    for (const name of jobsOnEveryProfile) {
      assert.equal(runnable(name, needs, { event }), true, `${profile}: ${name}`);
      assert.equal(runnable(name, { ...needs, l1: { result: 'failure' } }, { event }), false);
    }
    assert.equal(runnable('st-real', needs, { event }), profile === 'daily' || profile === 'release');
    assert.equal(runnable('st-real', { ...needs, l1: { result: 'failure' } }, { event }), false);
  }
  for (const name of jobsOnEveryProfile) {
    assert.ok(required.includes(name));
    assert.equal(runnable(name, results('pr', 'pull_request'), { event: 'pull_request', draft: true }), false);
    assert.equal(runnable(name, results('package')), false);
  }
  assert.ok(required.includes('st-real'));
  assert.match(jobs['desktop-system'], /run: node \.ci\/run-desktop-e2e\.mjs round2-system/);
  assert.match(jobs['st-real'], /^    environment: nightly-research$/m);
  assert.match(jobs['st-real'], /SCIENCE_AGENT_LLM_API_TOKEN: \$\{\{ secrets\.E2E_LLM_TOKEN \}\}/);
  assert.match(jobs['st-real'], /run: pnpm ci:st:real/);
  for (const layer of ['ut', 'st']) {
    assert.ok(jobs[layer].includes('uses: ./.github/actions/provision-tagged-hyperbot'));
    assert.ok(jobs[layer].includes('pnpm ci:' + layer + ' -- --backend hyperbot --profile'));
  }
});

test('Nightly and Release call all external ST groups outside the PR and merge queue workflow', () => {
  assert.doesNotMatch(workflow, /st-external|external-st\.yml/);
  const dispatch = workflow.split('  workflow_dispatch:\n')[1].split('  workflow_call:\n')[0];
  assert.match(dispatch, /options: \[pr, merge, release\]/);

  const external = readWorkflow('external-st');
  assert.match(external, /^on:\n  workflow_call:\n    secrets:\n      RUNNER_PROBE_TOKEN:\n/m);
  assert.match(external, /args=\(--category st --tier l2 --status external/);
  const fixturesBlock = external.match(/\bfixture:\n((?:\s+-\s+\w+\n)+)/);
  assert.ok(fixturesBlock, 'external-st matrix must list fixtures');
  const fixtures = [...fixturesBlock[1].matchAll(/-\s+(\w+)/g)].map(([, value]) => value);
  assert.deepEqual(fixtures, ['standard', 'sdk', 'privileged']);
  assert.match(external, /--backend hyperbot/);
  assert.match(external, /entry\.actualBackend === 'hyperbot'/);
  assert.match(external, /agent:required/);
  const worker = external.split('\n  st-external:\n')[1];
  for (const [event, refType, expected] of [
    ['pull_request', 'branch', false], ['merge_group', 'branch', false],
    ['schedule', 'branch', true], ['workflow_dispatch', 'branch', true],
    ['push', 'branch', false], ['push', 'tag', true],
  ]) assert.equal(eligible(condition(worker), {}, { event, refType }), expected);

  const nightly = readWorkflow('nightly');
  const release = readWorkflow('release');
  for (const caller of [nightly, release]) {
    assert.match(caller, /\n  st-external:\n[^]*?    uses: \.\/\.github\/workflows\/external-st\.yml\n    secrets:\n      RUNNER_PROBE_TOKEN: \$\{\{ secrets\.RUNNER_PROBE_TOKEN \}\}\n/u);
  }
  // Anchored on the report job, not on the file: the GitCode upload now also
  // declares `needs: [guard, stamp, gate, st-external]`, so a bare substring
  // match would keep passing while the report's own dependency went stale. The
  // OBS archive is part of what the report waits for, like the GitCode upload.
  const report = nightly.slice(nightly.indexOf('\n  report:\n'));
  assert.ok(report.startsWith('\n  report:\n'), 'the report job is missing from nightly.yml');
  assert.match(report, /^    needs: \[guard, stamp, gate, st-external, publish-gitcode, publish-obs\]$/m);
  assert.match(report, /EXTERNAL_ST_RESULT: \$\{\{ needs\.st-external\.result \}\}/);
  assert.match(report, /\[\[ "\$\{RESULT\}" == "success" && "\$\{EXTERNAL_ST_RESULT\}" == "success" \]\]/);
});

/**
 * Every tag array a tagged source declares. Both the node harness
 * (`createTest(..., { tags: [...] })`) and Playwright (`{ tag: [...] }`) spell it
 * this way; opt-in command sources carry `science-tags: [...]` in a comment.
 * Python sources declare the same vocabulary through `pytest.mark.science_tags`.
 * Only complete `group:value` tokens count, so prose or selector strings are
 * not mistaken for a declaration.
 */
function declaredTagArrays(text, source) {
  const arrays = [];
  if (source.endsWith('.py')) {
    const marker = 'science_tags(';
    for (let start = text.indexOf(marker); start >= 0; start = text.indexOf(marker, start + marker.length)) {
      let depth = 1;
      let end = start + marker.length;
      for (; end < text.length && depth; end++) {
        if (text[end] === '(') depth++;
        else if (text[end] === ')') depth--;
      }
      const args = text.slice(start + marker.length, end - 1);
      const tags = [];
      for (const match of args.matchAll(/\b([a-z]+)\s*=\s*(?:\(([^)]*)\)|\[([^\]]*)\]|(['"])([^'"]*)\4)/gu)) {
        const group = match[1];
        const body = match[2] ?? match[3];
        const values = body === undefined
          ? [match[5]]
          : [...body.matchAll(/['"]([^'"]+)['"]/gu)].map(value => value[1]);
        for (const value of values) tags.push(`${group}:${value}`);
      }
      arrays.push(tags);
    }
    return arrays;
  }
  for (const match of text.matchAll(/\btags?\s*:\s*\[([^\]]*)\]/gu)) {
    arrays.push([...match[1].matchAll(/["']@?([a-z]+:[a-z0-9]+)["']/gu)].map(token => token[1]));
  }
  for (const match of text.matchAll(/science-tags:\s*(\[[^\n]*\])/gu)) {
    try { arrays.push(JSON.parse(match[1])); } catch { /* a malformed comment is not a declaration */ }
  }
  return arrays;
}

/**
 * The external-ST selector is the query in `external-st.yml`: category st,
 * tier l2, external status, Linux/amd64, no NPU, a mock/none model and no judge.
 * Only a source that the selector can actually pick may satisfy a fixture. The
 * `fixture` group has a schema default (`standard`), materialised on every
 * identity by `normalizeTags`; a source that never names the group therefore
 * still selects `fixture:standard`, which a guard that merely grepped for
 * `fixture:` would miss.
 */
const externalStTags = ['category:st', 'tier:l2', 'status:external', 'os:linux', 'arch:amd64', 'arch:arm64', 'npu:none', 'judge:none'];

function isExternalSt(tags) {
  const set = new Set(tags);
  return externalStTags.every(tag => set.has(tag)) && (set.has('model:none') || set.has('model:mock'));
}

test('every external ST matrix fixture still selects at least one external-ST source', () => {
  const external = readWorkflow('external-st');
  const fixturesBlock = external.match(/\bfixture:\n((?:\s+-\s+\w+\n)+)/);
  const fixtures = fixturesBlock ? [...fixturesBlock[1].matchAll(/-\s+(\w+)/g)].map(([, value]) => value) : [];
  assert.ok(fixtures.length > 0, 'the fixture matrix must not be empty');

  const sources = [...new Set([
    ...globSync(nodeSources, { cwd: repositoryRoot }).map(path => path.replaceAll('\\', '/')),
    ...nodeExtraSources,
    ...pythonProjects.flatMap(project => globSync(pythonSources(project), { cwd: repositoryRoot }).map(path => path.replaceAll('\\', '/'))),
  ])].sort();
  const selectedBy = new Map(fixtures.map(fixture => [fixture, new Set()]));
  for (const source of sources) {
    for (const tags of declaredTagArrays(readFileSync(join(repositoryRoot, source), 'utf8'), source)) {
      // Only an external ST declaration can be selected by the query; other
      // `tags:` arrays in the tree (such as a helper's own catalog fixture) are
      // not test identities and need not carry the complete vocabulary.
      if (!tags.includes('category:st') || !tags.includes('status:external')) continue;
      const normalized = normalizeTags(tags);
      if (!isExternalSt(normalized)) continue;
      const fixture = normalized.find(tag => tag.startsWith('fixture:'))?.slice('fixture:'.length) ?? 'standard';
      selectedBy.get(fixture)?.add(source);
    }
  }
  for (const fixture of fixtures) {
    assert.ok(selectedBy.get(fixture).size > 0,
      `external-st.yml matrix fixture '${fixture}' selects no external-ST source; `
      + `declared fixtures are ${[...selectedBy].filter(([, rows]) => rows.size).map(([value]) => value).join(', ') || '(none)'}`);
  }
});

test('policy does not depend on L1 and other checks retain their original L1 prerequisite', () => {
  assert.doesNotMatch(jobs.policy, /^    needs:|pnpm ci:l1/m);
  assert.match(jobs.policy, /^    runs-on: \[Linux, X64, sciencediscovery-light\]$/m);
  // The availability probe is disabled repo-wide, so the policy job injects no
  // secret at all: the unused probe token env is gone.
  const policySecrets = [...jobs.policy.matchAll(/\bsecrets\.([A-Za-z0-9_]+)/g)].map(match => match[1]);
  assert.deepEqual(policySecrets, []);
  assert.match(jobs.policy, /run: node \.ci\/tier-policy.mjs/);
  assert.doesNotMatch(workflow, /needs\.l1\.outputs\./);
  for (const name of required) {
    if (jobs[name].includes('needs.policy.')) assert.ok(dependencies(name).includes('policy'), name);
  }
  for (const name of ['ut', 'st', 'binary', 'docker']) {
    assert.ok(dependencies(name).includes('l1'), name);
    assert.equal(eligible(condition(jobs[name]), results('daily'), { success: false }), false);
  }
});

test('accounting and the final gate reject failures and unexpected paid jobs', () => {
  assert.equal(eligible(condition(jobs['real-report']), {}, { success: false }), true);
  for (const profile of ['pr', 'merge', 'daily', 'release']) {
    const needs = results(profile);
    assert.deepEqual(gate(profile, needs), []);
    for (const name of required) {
      const invalid = needs[name].result === 'skipped' ? ['success', 'failure', 'cancelled'] : ['failure', 'skipped', 'cancelled'];
      for (const result of [...invalid, undefined]) {
        assert.ok(gate(profile, { ...needs, [name]: { result } }).length, `${profile}: ${name}: ${result}`);
      }
    }
  }
  const publish = readWorkflow('release').split('  publish:\n')[1];
  assert.match(publish, /^    needs: \[version, gate, st-external\]/m);
  const tagPush = { event: 'push', refType: 'tag' };
  const signed = { version: { result: 'success', outputs: { sign_macos: 'true' } } };
  const unsigned = { version: { result: 'success', outputs: { sign_macos: 'false' } } };
  // A tag push publishes its draft (first-install DMG + uninstaller; no feed).
  assert.equal(eligible(condition(publish), unsigned, tagPush), true);
  assert.equal(eligible(condition(publish), unsigned, { ...tagPush, success: false }), false);
  assert.equal(eligible(condition(publish), unsigned, { ...tagPush, refType: 'branch' }), false);
  // A Release dispatch publishes at its tag only when it asked for the signed
  // macOS build — the one build whose feed Squirrel.Mac can install. A dispatch
  // on a branch, or without sign-macos, neither publishes nor builds a draft
  // for a version no tag names.
  const dispatchAtTag = { event: 'workflow_dispatch', refType: 'tag' };
  assert.equal(eligible(condition(publish), signed, dispatchAtTag), true);
  assert.equal(eligible(condition(publish), unsigned, dispatchAtTag), false);
  assert.equal(eligible(condition(publish), signed, { event: 'workflow_dispatch', refType: 'branch' }), false);
});
