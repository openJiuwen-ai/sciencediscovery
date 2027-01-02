// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { createTest } from '../test/support/tagged/compat.mjs';
import { changedPaths, documentationOnly } from './changed-paths.mjs';
import { gate, route } from './tier-policy.mjs';

const { test } = createTest(import.meta.url, { tags: ['category:ut', 'os:linux', 'arch:amd64', 'arch:arm64'] });
const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const workflow = readFileSync(join(repository, '.github/workflows/ci.yml'), 'utf8').replaceAll('\r\n', '\n');
const jobs = Object.fromEntries(workflow.split('\njobs:\n')[1].split(/\n(?=  [\w-]+:\n)/).slice(1)
  .map(block => [block.match(/^  ([\w-]+):/)[1], block]));
const condition = block => block.match(/\bif: (?:>-\s*)?\$\{\{([\s\S]*?)\}\}/)?.[1].trim();
const dependencies = name => (jobs[name].match(/^    needs: (.+)/m)?.[1] ?? '').replace(/[\[\]]/g, '').split(', ').filter(Boolean);
const unaffected = ['client-e2e', 'ut', 'st', 'st-legacy', 'st-real', 'desktop-mocked', 'desktop-system', 'coverage', 'binary', 'docker', 'windows-desktop', 'windows-installed-e2e', 'macos-desktop', 'real-merge', 'real-scheduled'];
const desktopSpecFiles = [
  'ui-st-smoke.spec.ts', 'workspace.spec.ts', 'system-readiness.spec.ts',
  'system-git-swarm.spec.ts', 'system-swarm-skill-editor.spec.ts',
];

function eligible(expression, needs, { event = 'pull_request', draft = false, success = true, inputs = {} } = {}) {
  if (!expression) return success;
  if (!/\b(?:always|cancelled|success|failure)\(/.test(expression) && !success) return false;
  const source = expression.replace(/needs\.([\w-]+)/g, (_, name) => `needs[${JSON.stringify(name)}]`);
  return runInNewContext(source, {
    needs, inputs, github: { event_name: event, event: { pull_request: { draft } }, workflow: 'CI' },
    always: () => true, cancelled: () => false, success: () => success, failure: () => !success,
    contains: (value, search) => value.includes(search), toJSON: value => JSON.stringify(value),
  }, { timeout: 100 });
}

function selection(event, paths, { draft = false, profile = 'pr', packagePlatform, failures = {} } = {}) {
  const policy = route(event, profile, 'jiuwenswarm', paths, packagePlatform, { desktopSpecFiles });
  const needs = { policy: { result: 'success', outputs: Object.fromEntries(Object.entries(policy).map(([k, v]) => [k, String(v)])) } };
  const pending = new Set(['l1', ...unaffected, 'merge-gate']);
  while (pending.size) {
    const ready = [...pending].filter(name => dependencies(name).every(id => needs[id]));
    assert.ok(ready.length, 'the workflow dependency graph must make progress');
    for (const name of ready) {
      const success = dependencies(name).every(id => needs[id].result === 'success');
      const jobHeader = jobs[name].split('\n    steps:\n')[0];
      needs[name] = { result: eligible(condition(jobHeader), needs, { event, draft, success }) ? (failures[name] ?? 'success') : 'skipped' };
      pending.delete(name);
    }
  }
  return needs;
}

function gateName(event, inputs = {}) {
  const expression = jobs['merge-gate'].match(/^    name: \$\{\{ (.+) \}\}$/m)[1];
  return runInNewContext(expression, { inputs, github: { event_name: event } });
}

function fixture(t) {
  const parent = join(repository, '.tmp', 'docs-only-tests');
  mkdirSync(parent, { recursive: true });
  const cwd = mkdtempSync(join(parent, 'repository-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = args => execFileSync('git', args, { cwd, encoding: 'utf8' });
  git(['init', '--initial-branch=main', '--quiet']);
  const write = (path, text = path) => { mkdirSync(dirname(join(cwd, path)), { recursive: true }); writeFileSync(join(cwd, path), text); };
  const commit = () => {
    git(['add', '.']);
    git(['-c', 'user.name=HongyeZhou', '-c', 'user.email=HongyeZhou@users.noreply.github.com',
      'commit', '--quiet', '--no-gpg-sign', '-m', 'fixture']);
    return git(['rev-parse', 'HEAD']).trim();
  };
  write('docs/guide.md'); write('services/README.md');
  const base = commit();
  return { cwd, git, write, commit, base };
}

const payload = (event, base, head) => event === 'pull_request' ? { pull_request: { base: { sha: base }, head: { sha: head } } }
  : event === 'merge_group' ? { merge_group: { base_sha: base, head_sha: head } } : { before: base, after: head };

test('only allowed documentation paths qualify; skill documentation requires lowercase .md', () => {
  const allowed = ['AGENTS.md', 'README.md', 'README_zh.md', 'CONTRIBUTING.md', 'LICENSE', 'Third_Party_Open_Source_Software_Notice.txt',
    'docs/guide.md', 'docs/en/reference/nested.md', 'docs/images/example.png',
    '.agents/skills/foo/SKILL.md', '.agents/skills/foo/references/note.md'];
  assert.equal(documentationOnly(allowed), true);
  for (const path of ['skills/example.md', 'test/README.md', '.github/workflows/ci.yml', '.ci/README.md', 'packages/example.md',
    'services/README.md', 'apps/desktop/AGENTS.md', 'README.txt', 'docs-other/guide.md', 'Docs/guide.md',
    '.agents/skills.md', '.agents/skills/foo.json', '.agents/skills/script.mjs', '.agents/skills/foo/note.MD',
    '.agents/Skills/foo/note.md', '.Agents/skills/foo/note.md', '.agents/README.md', '.agents/other/note.md']) {
    assert.equal(documentationOnly(['docs/guide.md', path]), false, path);
  }
  for (const paths of [null, undefined, [], [''], [null]]) assert.equal(documentationOnly(paths), false);
});

test('PR, push and merge-group read actual history and retain unusual filenames', t => {
  const f = fixture(t);
  const names = ['docs/with spaces.md', 'docs/with\nnewline.md', 'docs/中文.md',
    '.agents/skills/foo/SKILL.md', '.agents/skills/foo/references/note.md'];
  for (const name of names) f.write(name);
  const head = f.commit();
  for (const event of ['pull_request', 'push', 'merge_group']) {
    const paths = changedPaths(event, payload(event, f.base, head), { git: f.git });
    assert.deepEqual(paths.sort(), [...names].sort());
    assert.equal(route(event, 'pr', 'jiuwenswarm', paths).docs_only, true);
  }
});

test('PR compares against the merge base while push and merge-group compare exact endpoints', t => {
  const f = fixture(t);
  f.git(['checkout', '--quiet', '-b', 'documentation']);
  f.write('docs/guide.md', 'updated'); const head = f.commit();
  f.git(['checkout', '--quiet', 'main']);
  f.write('services/README.md', 'base moved'); const base = f.commit();
  assert.equal(documentationOnly(changedPaths('pull_request', payload('pull_request', base, head), { git: f.git })), true);
  for (const event of ['push', 'merge_group']) {
    assert.equal(documentationOnly(changedPaths(event, payload(event, base, head), { git: f.git })), false);
  }
});

test('renames check both old and new paths and deletions remain visible', t => {
  const f = fixture(t);
  renameSync(join(f.cwd, 'services/README.md'), join(f.cwd, 'docs/moved.md'));
  const head = f.commit();
  for (const event of ['pull_request', 'push', 'merge_group']) {
    const paths = changedPaths(event, payload(event, f.base, head), { git: f.git });
    assert.deepEqual(paths.sort(), ['docs/moved.md', 'services/README.md']);
    assert.equal(documentationOnly(paths), false);
  }
  mkdirSync(join(f.cwd, 'skills'));
  renameSync(join(f.cwd, 'docs/moved.md'), join(f.cwd, 'skills/moved.md'));
  const outside = f.commit();
  assert.equal(documentationOnly(changedPaths('push', payload('push', head, outside), { git: f.git })), false);
  renameSync(join(f.cwd, 'docs/guide.md'), join(f.cwd, 'docs/renamed.md'));
  const renamed = f.commit();
  assert.equal(documentationOnly(changedPaths('push', payload('push', outside, renamed), { git: f.git })), true);
  rmSync(join(f.cwd, 'docs/renamed.md'));
  assert.deepEqual(changedPaths('push', payload('push', renamed, f.commit()), { git: f.git }), ['docs/renamed.md']);
});

test('renaming between skill Markdown and product paths checks both endpoints', t => {
  const f = fixture(t);
  f.write('.agents/skills/foo/SKILL.md');
  const base = f.commit();
  const rename = (from, to, previous, expected) => {
    mkdirSync(dirname(join(f.cwd, to)), { recursive: true });
    renameSync(join(f.cwd, from), join(f.cwd, to));
    const head = f.commit();
    for (const event of ['pull_request', 'push', 'merge_group']) {
      const paths = changedPaths(event, payload(event, previous, head), { git: f.git });
      assert.deepEqual(paths.sort(), [from, to].sort());
      assert.equal(documentationOnly(paths), expected);
    }
    return head;
  };
  const renamed = rename('.agents/skills/foo/SKILL.md', '.agents/skills/foo/references/note.md', base, true);
  const product = rename('.agents/skills/foo/references/note.md', 'skills/foo/note.md', renamed, false);
  rename('skills/foo/note.md', '.agents/skills/foo/SKILL.md', product, false);
});

test('unavailable or malformed diffs are distinct from a valid empty diff', () => {
  const event = payload('push', 'a'.repeat(40), 'b'.repeat(40));
  for (const git of [() => { throw new Error('history unavailable'); }, () => 'docs/guide.md', () => 'docs/guide.md\0\0']) {
    const paths = changedPaths('push', event, { git });
    assert.equal(paths, null);
    assert.equal(route('push', 'pr', 'jiuwenswarm', paths).docs_only, false);
  }
  assert.deepEqual(changedPaths('push', event, { git: () => '' }), []);
  for (const invalid of [null, {}, payload('push', '0'.repeat(40), 'b'.repeat(40)), payload('push', '--bad-revision', 'b'.repeat(40))]) {
    assert.equal(changedPaths('push', invalid, { git: () => assert.fail('invalid revisions must not reach git') }), null);
  }
});

test('dispatch and reusable calls never inspect diffs or change the requested profile', () => {
  for (const event of ['workflow_dispatch', 'workflow_call', 'schedule']) {
    assert.equal(changedPaths(event, {}, { git: () => assert.fail('not a diff event') }), null);
    for (const profile of ['pr', 'merge', 'daily', 'release']) {
      for (const paths of [['docs/guide.md'], ['.agents/skills/foo/SKILL.md']]) {
        const policy = route(event, profile, 'jiuwenswarm', paths);
        assert.equal(policy.docs_only, false); assert.equal(policy.profile, profile);
      }
    }
  }
  // Reusable workflows inherit the caller's event_name. The profile input is
  // always defaulted for dispatch/call, and absent for direct diff events.
  const enabled = jobs.policy.match(/CI_DIFF_ENABLED: \$\{\{([^]*?)\}\}/)[1];
  for (const event of ['pull_request', 'push', 'merge_group']) {
    for (const profile of ['', 'pr', 'merge', 'daily', 'release']) {
      assert.equal(eligible(enabled, {}, { event, inputs: { profile } }), false);
    }
    assert.equal(eligible(enabled, {}, { event, inputs: {} }), true);
    assert.equal(changedPaths(event, {}, { enabled: false, git: () => assert.fail('disabled diff') }), null);
  }
  const call = workflow.split('  workflow_call:\n')[1].split('\njobs:\n')[0];
  assert.match(call, /profile:[^]*?default: pr/);
  assert.match(jobs.policy, /fetch-depth: 0/);
});

test('policy CLI fails closed on unreadable events and disables inherited caller diffs', t => {
  const f = fixture(t);
  f.write('docs/guide.md', 'updated'); const head = f.commit();
  const eventPath = join(f.cwd, 'event.json');
  writeFileSync(eventPath, JSON.stringify(payload('push', f.base, head)));
  for (const [name, enabled, event, expected] of [
    ['docs', 'true', eventPath, 'true'], ['call', 'false', eventPath, 'false'],
    ['unreadable', 'true', join(f.cwd, 'missing.json'), 'false'],
  ]) {
    const output = join(f.cwd, `${name}.output`);
    const result = spawnSync(process.execPath, [join(repository, '.ci/tier-policy.mjs')], { cwd: f.cwd, encoding: 'utf8',
      env: { ...process.env, GITHUB_EVENT_NAME: 'push', GITHUB_EVENT_PATH: event, GITHUB_OUTPUT: output,
        CI_REQUESTED_PROFILE: 'merge', CI_DIFF_ENABLED: enabled } });
    assert.equal(result.status, 0, result.stderr);
    assert.match(readFileSync(output, 'utf8'), new RegExp(`docs_only=${expected}\\n`));
  }
});

test('documentation-only PR, push and queue run docs and merge-gate without heavy jobs or artifacts', () => {
  const l1Steps = jobs.l1.split(/\n      - /);
  const full = l1Steps.find(step => step.includes('run: pnpm ci:l1'));
  const docs = l1Steps.find(step => step.includes('pnpm docs:check'));
  assert.ok(full); assert.ok(docs);
  assert.match(docs, /pnpm install --frozen-lockfile/);
  const artifacts = jobs['merge-gate'].split(/\n      - /).filter(step => /download-artifact|desktop-report|upload-artifact/.test(step));
  assert.equal(artifacts.length, 3);
  for (const paths of [['AGENTS.md'], ['docs/en/guide.md'], ['.agents/skills/foo/SKILL.md', '.agents/skills/foo/references/note.md']]) {
    for (const event of ['pull_request', 'push', 'merge_group']) {
      const needs = selection(event, paths);
      for (const name of ['policy', 'l1', 'merge-gate']) assert.equal(needs[name].result, 'success', `${event}: ${name}`);
      for (const name of unaffected) assert.equal(needs[name].result, 'skipped', `${event}: ${name}`);
      assert.deepEqual(gate(needs.policy.outputs.profile, needs), []);
      assert.equal(eligible(condition(docs), needs), true);
      assert.equal(eligible(condition(full), needs), false);
      for (const step of artifacts) assert.equal(eligible(condition(step), needs), false);
      for (const name of unaffected.filter(name => name !== 'coverage')) {
        for (const result of ['success', 'failure', 'cancelled', undefined]) {
          assert.ok(gate(needs.policy.outputs.profile, { ...needs, [name]: { result } }).length);
        }
      }
      for (const name of ['policy', 'l1']) {
        for (const result of ['failure', 'cancelled', 'skipped', undefined]) {
          assert.ok(gate(needs.policy.outputs.profile, { ...needs, [name]: { ...needs[name], result } }).length);
        }
      }
    }
  }
  const gateStep = jobs['merge-gate'].split(/\n      - /).find(step => step.includes('node .ci/tier-policy.mjs gate'));
  assert.match(gateStep, /if: always\(\)/);
  assert.match(gateStep, /CI_JOB_RESULTS: \$\{\{ toJSON\(needs\) \}\}/);
  assert.equal(gateName('pull_request'), 'merge-gate');
  assert.equal(gateName('merge_group'), 'merge-gate');
  const upload = artifacts.find(step => step.includes('upload-artifact'));
  const normal = selection('merge_group', ['services/api/src/main.ts']);
  assert.equal(eligible(condition(upload), normal, { success: false }), true, 'failed tests must still upload evidence');
  for (const step of artifacts.filter(step => step !== upload)) {
    assert.equal(eligible(condition(step), normal), true, 'download the expected result artifacts');
  }
});

test('the merge gate does not request Desktop evidence when L1 prevented the producer from running', () => {
  const artifactSteps = jobs['merge-gate'].split(/\n      - /)
    .filter(step => /download-artifact|desktop-report/.test(step));
  assert.equal(artifactSteps.length, 2);
  const needs = selection('workflow_dispatch', null, { profile: 'daily', failures: { l1: 'failure' } });
  assert.equal(needs['desktop-mocked'].result, 'skipped');
  for (const step of artifactSteps) assert.equal(eligible(condition(step), needs), false);
  assert.ok(gate('daily', needs).includes('l1: failure'));
});

test('a root AGENTS.md-only diff is documentation while a nested AGENTS.md stays code', () => {
  const docs = selection('pull_request', ['AGENTS.md']);
  assert.equal(docs.policy.outputs.docs_only, 'true');
  for (const name of ['policy', 'l1', 'merge-gate']) assert.equal(docs[name].result, 'success', name);
  for (const name of unaffected) assert.equal(docs[name].result, 'skipped', name);
  assert.equal(route('pull_request', 'pr', 'jiuwenswarm', ['AGENTS.md']).docs_only, true);

  // Only the root file is documentation routing: a nested AGENTS.md keeps the
  // full profile.
  assert.equal(route('pull_request', 'pr', 'jiuwenswarm', ['apps/desktop/AGENTS.md']).docs_only, false);
  const nested = selection('pull_request', ['apps/desktop/AGENTS.md']);
  assert.equal(nested.policy.outputs.docs_only, 'false');
  for (const name of ['policy', 'l1', 'ut', 'st', 'coverage', 'merge-gate']) {
    assert.equal(nested[name].result, 'success', name);
  }
});

test('documentation-only drafts still check docs and keep the heavy jobs and gate skipped', () => {
  for (const paths of [['docs/guide.md'], ['.agents/skills/foo/SKILL.md']]) {
    const needs = selection('pull_request', paths, { draft: true });
    assert.equal(needs.l1.result, 'success');
    const docs = jobs.l1.split(/\n      - /).find(step => step.includes('pnpm docs:check'));
    assert.equal(eligible(condition(docs), needs, { draft: true }), true);
    for (const name of [...unaffected, 'merge-gate']) assert.equal(needs[name].result, 'skipped', name);
  }
});

test('code-changing drafts run L1 without builds, E2E or the aggregate gate', () => {
  const needs = selection('pull_request', ['services/api/src/main.ts'], { draft: true });
  assert.equal(needs.l1.result, 'success');
  for (const name of [...unaffected, 'merge-gate']) assert.equal(needs[name].result, 'skipped', name);
});

test('mixed, non-documentation and unknown diffs preserve all existing profile selections and gate rules', () => {
  for (const event of ['pull_request', 'push', 'merge_group', 'workflow_dispatch', 'workflow_call']) {
    for (const profile of ['pr', 'merge', 'daily', 'release']) {
      for (const paths of [null, ['docs/guide.md', 'services/api/src/main.ts'], ['skills/guide.md'],
        ['.agents/skills/foo/SKILL.md', 'services/api/src/main.ts'],
        ...['.agents/skills.md', '.agents/skills/foo.json', '.agents/skills/script.mjs', '.agents/README.md',
          '.agents/other/note.md', '.agents/skills/foo/note.MD', '.agents/Skills/foo/note.md']
          .map(path => ['.agents/skills/foo/SKILL.md', path])]) {
        const needs = selection(event, paths, { profile });
        const selectedProfile = needs.policy.outputs.profile;
        for (const name of ['l1', 'ut', 'st', 'coverage', 'merge-gate']) assert.equal(needs[name].result, 'success', `${event}: ${name}`);
        for (const name of ['desktop-mocked']) assert.equal(needs[name].result, needs.policy.outputs.mocked === 'true' ? 'success' : 'skipped');
        for (const name of ['binary', 'docker']) assert.equal(needs[name].result, selectedProfile === 'merge' ? 'skipped' : 'success');
        for (const name of ['windows-desktop', 'windows-installed-e2e', 'macos-desktop']) {
          assert.equal(needs[name].result, ['daily', 'release'].includes(selectedProfile) ? 'success' : 'skipped', name);
        }
        assert.equal(needs['real-merge'].result, selectedProfile === 'merge' ? 'success' : 'skipped');
        assert.equal(needs['real-scheduled'].result, ['daily', 'release'].includes(selectedProfile) ? 'success' : 'skipped');
        assert.deepEqual(gate(selectedProfile, needs), []);
        const artifacts = jobs['merge-gate'].split(/\n      - /).filter(step => /download-artifact|desktop-report|upload-artifact/.test(step));
        for (const step of artifacts) assert.equal(eligible(condition(step), needs), needs['desktop-mocked'].result !== 'skipped', `${selectedProfile}: E2E artifacts`);
        for (const name of ['ut', 'st', 'st-legacy', 'st-real', 'desktop-mocked', 'desktop-system']) {
          const result = needs[name].result === 'skipped' ? 'success' : 'skipped';
          assert.ok(gate(selectedProfile, { ...needs, [name]: { result } }).length, `${event}: ${name}`);
        }
      }
    }
  }
});


test('only a dispatch that asks for it turns the signed macOS chain on', () => {
  const signed = { signMacos: true };
  const plain = {};
  // daily is the profile a nightly runs: ad-hoc unless the dispatch says
  // otherwise, because the signed chain needs the repo's signing secrets.
  assert.equal(route('workflow_dispatch', 'daily', 'jiuwenswarm', null, undefined, plain).macos_signed, false);
  assert.equal(route('workflow_dispatch', 'daily', 'jiuwenswarm', null, undefined, signed).macos_signed, true);
  // Credentials never follow an input: pull_request and merge_group are routed
  // to profiles with no desktop job, so the flag cannot switch the chain on.
  assert.equal(route('pull_request', 'daily', 'jiuwenswarm', null, undefined, signed).macos_signed, false);
  assert.equal(route('merge_group', 'daily', 'jiuwenswarm', null, undefined, signed).macos_signed, false);
  assert.equal(route('workflow_dispatch', 'pr', 'jiuwenswarm', null, undefined, signed).macos_signed, false);
  // A release build has the desktop job too, and still only signs on request.
  assert.equal(route('workflow_dispatch', 'release', 'jiuwenswarm', null, undefined, plain).macos_signed, false);
  assert.equal(route('workflow_dispatch', 'release', 'jiuwenswarm', null, undefined, signed).macos_signed, true);
  // Package keeps its platform-driven answer: the flag cannot override it.
  assert.equal(route('workflow_dispatch', 'package', 'jiuwenswarm', null, 'macos', signed).macos_signed, false);
  assert.equal(route('workflow_dispatch', 'package', 'jiuwenswarm', null, 'macos-signed', plain).macos_signed, true);
  // And the flag may move that one bit only: a different job set would change
  // what the gate expects to have run.
  const a = route('workflow_dispatch', 'daily', 'jiuwenswarm', null, undefined, plain);
  const b = route('workflow_dispatch', 'daily', 'jiuwenswarm', null, undefined, signed);
  assert.deepEqual(Object.keys(a).filter(key => String(a[key]) !== String(b[key])), ['macos_signed']);
});

test('package policy selects the coupled installers, macOS, or all without test layers', () => {
  const cases = [
    [undefined, ['binary', 'windows-desktop']],
    ['linux-windows', ['binary', 'windows-desktop']],
    ['macos', ['binary', 'macos-desktop']],
    // Same job set as 'macos'; 'macos-signed' and 'all' set the signed flag
    // that the workflow reads, not the gate (gate semantics are identical —
    // only the job's mode differs). The binary job supplies the Linux-built
    // Runner SEA the macOS payload ships (#2940).
    ['macos-signed', ['binary', 'macos-desktop']],
    ['all', ['binary', 'windows-desktop', 'macos-desktop']],
  ];
  for (const event of ['workflow_dispatch', 'push']) {
    for (const [packagePlatform, platforms] of cases) {
      const selected = ['policy', 'l1', ...platforms, 'merge-gate'];
      const needs = selection(event, ['docs/en/guide.md'], { profile: 'package', packagePlatform });
      assert.equal(needs.policy.outputs.docs_only, 'false');
      assert.equal(needs.policy.outputs.package_platform, packagePlatform ?? 'linux-windows');
      const expectedSigned = packagePlatform === 'macos-signed' || packagePlatform === 'all';
      assert.equal(needs.policy.outputs.macos_signed, String(expectedSigned), `${packagePlatform}: macos_signed`);
      assert.equal(gateName(event, { profile: 'package' }), 'package-gate');
      for (const [name, { result }] of Object.entries(needs)) {
        assert.equal(result, selected.includes(name) ? 'success' : 'skipped', `${packagePlatform}: ${name}`);
      }
      assert.deepEqual(gate('package', needs), []);
      for (const name of platforms) {
        for (const result of ['failure', 'cancelled', 'skipped', undefined]) {
          const problems = gate('package', { ...needs, [name]: { result } });
          assert.ok(problems.some(problem => problem.startsWith(`${name}:`)), `${packagePlatform}: ${name}: ${result}`);
        }
      }
      assert.ok(gate('package', { ...needs, docker: { result: 'success' } }).some(problem => problem.startsWith('docker:')));
    }
  }
  assert.throws(() => route('workflow_dispatch', 'package', 'jiuwenswarm', null, 'windows'), /Unknown package platform/);
  for (const [event, profile] of [['pull_request', 'pr'], ['merge_group', 'merge']]) {
    const needs = selection(event, ['src/file.ts'], { profile: 'package', packagePlatform: 'all' });
    assert.equal(needs.policy.outputs.profile, profile);
    assert.equal(needs['macos-desktop'].result, 'skipped');
    assert.equal(gateName(event, { profile: 'package' }), 'merge-gate');
  }
});

test('a failed Linux binary blocks both desktop installers in package/all (#2940)', () => {
  const needs = selection('workflow_dispatch', null, {
    profile: 'package', packagePlatform: 'all', failures: { binary: 'failure' },
  });
  assert.equal(needs['windows-desktop'].result, 'skipped');
  assert.equal(needs['macos-desktop'].result, 'skipped');
  assert.equal(needs['merge-gate'].result, 'success', 'the aggregate still runs');
  assert.deepEqual(gate('package', needs), [
    'binary: failure', 'windows-desktop: skipped', 'macos-desktop: skipped',
  ]);
});

test('Desktop browser coverage uses the same affected specs for the PR and merge candidate', () => {
  const paths = ['apps/desktop/src/views/WorkspacePanel.tsx'];
  for (const [event, profile] of [['pull_request', 'pr'], ['merge_group', 'merge']]) {
    const needs = selection(event, paths, { profile });
    const specs = JSON.parse(needs.policy.outputs.desktop_specs);
    assert.ok(specs.includes('apps/desktop/e2e/workspace.spec.ts'));
    assert.equal(needs.policy.outputs.desktop_ui_st, String(profile === 'merge'));
    assert.equal(needs['desktop-mocked'].result, 'success');
    assert.deepEqual(gate(profile, needs), []);
    assert.ok(gate(profile, { ...needs, 'desktop-mocked': { result: 'skipped' } }).includes('desktop-mocked: skipped'));
  }
  for (const [event, profile] of [['workflow_dispatch', 'merge'], ['schedule', 'daily'], ['push', 'release']]) {
    const needs = selection(event, paths, { profile });
    assert.equal(needs.policy.outputs.desktop_specs, 'all');
    assert.equal(needs['desktop-mocked'].result, 'success');
    assert.deepEqual(gate(profile, needs), []);
    assert.ok(gate(profile, { ...needs, 'desktop-mocked': { result: 'skipped' } }).includes('desktop-mocked: skipped'));
  }
  const manual = selection('workflow_dispatch', null, { profile: 'pr' });
  assert.equal(manual.policy.outputs.desktop_specs, 'all');
  assert.equal(manual['desktop-mocked'].result, 'success');
  assert.deepEqual(gate('pr', manual), []);
});

test('merge candidates without affected Desktop specs still require deterministic UI-ST evidence', () => {
  const needs = selection('merge_group', ['services/api/src/main.ts']);
  assert.equal(needs.policy.outputs.desktop_specs, 'none');
  assert.equal(needs.policy.outputs.desktop_ui_st, 'true');
  assert.equal(needs['desktop-mocked'].result, 'success');
  const steps = jobs['desktop-mocked'].split(/\n      - /);
  assert.equal(eligible(condition(steps.find(step => step.includes('Run deterministic UI-ST'))), needs), true);
  assert.equal(eligible(condition(steps.find(step => step.includes('Run selected Desktop mocked specs'))), needs), false);
  assert.deepEqual(gate('merge', needs), []);
  assert.ok(gate('merge', { ...needs, 'desktop-mocked': { result: 'skipped' } }).includes('desktop-mocked: skipped'));
});

test('merge queue supplies both candidate SHAs to changed-path enforcement', () => {
  assert.match(jobs.l1, /CI_BASE_SHA: \$\{\{ github\.event\.merge_group\.base_sha \|\|/u);
  assert.match(jobs.l1, /CI_HEAD_SHA: \$\{\{ github\.event\.merge_group\.head_sha \|\|/u);
});

test('Desktop shared harness changes require the full mocked suite in PRs', () => {
  for (const path of [
    'apps/desktop/e2e/fixtures.ts',
    'apps/desktop/e2e/playwright.config.ts',
    'apps/desktop/e2e-real/support.ts',
    'apps/desktop/e2e-real/playwright.config.ts',
  ]) {
    const needs = selection('pull_request', [path]);
    assert.equal(needs.policy.outputs.desktop_specs, 'all', path);
    assert.equal(needs['desktop-mocked'].result, 'success', path);
    assert.equal(needs['real-merge'].result, 'skipped', path);
    assert.equal(needs['real-scheduled'].result, 'skipped', path);
    assert.deepEqual(gate('pr', needs), []);
    assert.ok(gate('pr', { ...needs, 'desktop-mocked': { result: 'skipped' } }).includes('desktop-mocked: skipped'));
  }
});

test('browser-spec-only PRs require their affected mocked job', () => {
  const desktop = 'apps/desktop/e2e/ui-st-smoke.spec.ts';
  const desktopNeeds = selection('pull_request', [desktop, 'apps/desktop/e2e/deleted.spec.ts']);
  assert.deepEqual(JSON.parse(desktopNeeds.policy.outputs.desktop_specs), [desktop]);
  assert.equal(desktopNeeds['desktop-mocked'].result, 'success');
  assert.deepEqual(gate('pr', desktopNeeds), []);
  assert.ok(gate('pr', { ...desktopNeeds, 'desktop-mocked': { result: 'skipped' } }).includes('desktop-mocked: skipped'));
});

test('CI workflow omits direct branch push trigger while keeping PR, queue, dispatch and call entry points', () => {
  const triggerBlock = workflow.split('\non:\n')[1].split('\nconcurrency:\n')[0];
  assert.doesNotMatch(triggerBlock, /^  push:/m, 'post-merge pushes to main/master must not repeat the PR workflow');
  for (const trigger of ['pull_request', 'merge_group', 'workflow_dispatch', 'workflow_call']) {
    assert.match(triggerBlock, new RegExp(`^  ${trigger}:`, 'm'), `missing ${trigger} trigger`);
  }
  // Tag-push Release calls arrive via workflow_call with event_name=push,
  // CI_DIFF_ENABLED=false (paths=null), and profile=release.
  const releaseNeeds = selection('push', null, { profile: 'release' });
  assert.equal(releaseNeeds.policy.outputs.profile, 'release');
  assert.equal(releaseNeeds.ut.result, 'success');
  assert.equal(releaseNeeds['real-merge'].result, 'skipped');
  assert.equal(releaseNeeds['real-scheduled'].result, 'success');
  assert.deepEqual(gate('release', releaseNeeds), []);
});

test('Nightly and release inherit the same real gate and run independently of L1', () => {
  assert.deepEqual(dependencies('real-scheduled'), ['policy']);
  assert.deepEqual(dependencies('real-merge'), ['policy', 'l1']);
  const real = readFileSync(join(repository, '.github/workflows/real-e2e.yml'), 'utf8');
  assert.ok(real.includes('name: Real E2E (${{ matrix.shard }})'));
  assert.ok(real.includes("success() && inputs.profile == 'merge'"));
  for (const profile of ['merge', 'daily', 'release']) {
    const needs = selection('workflow_dispatch', null, { profile, failures: { l1: 'failure' } });
    assert.equal(needs['real-merge'].result, 'skipped', profile);
    assert.equal(needs['real-scheduled'].result, profile === 'merge' ? 'skipped' : 'success', profile);
  }
  const release = selection('push', null, { profile: 'release', failures: { 'real-scheduled': 'failure' } });
  assert.ok(gate('release', release).includes('real-scheduled: failure'), 'a failed real suite blocks release');
});
