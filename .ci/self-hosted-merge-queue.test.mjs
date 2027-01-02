// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { createTest } from '../test/support/tagged/compat.mjs';
import { sharedCacheEnv } from '../test/support/tagged/shared.mjs';
import { SELF_HOSTED_ARM64_RUNNER, SELF_HOSTED_HEAVY_RUNNER, SELF_HOSTED_LIGHT_RUNNER, SELF_HOSTED_PR_ARM64_RUNNER, SELF_HOSTED_PR_RUNNER, route } from './tier-policy.mjs';

const { test } = createTest(import.meta.url, { tags: ['category:ut', 'os:linux', 'arch:amd64', 'arch:arm64'] });
const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const workflow = readFileSync(join(repository, '.github/workflows/ci.yml'), 'utf8').replaceAll('\r\n', '\n');
// Split from the newline before `jobs:` so the first job is kept even when no
// comment separates it from the `jobs:` key.
const jobsOf = text => Object.fromEntries(
  text.slice(text.indexOf('\njobs:\n')).split(/\n(?=  [\w-]+:\n)/).slice(1)
    .map(block => [block.match(/^  ([\w-]+):/)[1], block]),
);
const jobs = jobsOf(workflow);
const realJobs = jobsOf(readFileSync(join(repository, '.github/workflows/real-e2e.yml'), 'utf8').replaceAll('\r\n', '\n'));

test('merge_group policy supports x86_64 and ARM64 runner routing', () => {
  const priorArch = process.env.CI_RUNNER_ARCH;
  try {
    process.env.CI_RUNNER_ARCH = 'X64';
    const enabled = route('merge_group', 'pr', 'jiuwenswarm', null, 'linux-windows', { selfHostedMergeQueue: true });
    assert.equal(enabled.profile, 'merge');
    assert.equal(enabled.self_hosted_merge_queue, true);
    assert.equal(enabled.target_arch, 'amd64');
    assert.deepEqual(JSON.parse(enabled.ut_runner), [...SELF_HOSTED_HEAVY_RUNNER]);

    process.env.CI_RUNNER_ARCH = 'ARM64';
    const arm64 = route('merge_group', 'pr', 'jiuwenswarm', null, 'linux-windows', { selfHostedMergeQueue: true });
    assert.equal(arm64.self_hosted_merge_queue, true);
    assert.equal(arm64.target_arch, 'arm64');
    assert.deepEqual(JSON.parse(arm64.ut_runner), [...SELF_HOSTED_ARM64_RUNNER]);

    const trustedArmPr = route('pull_request', 'pr', 'jiuwenswarm', null, 'linux-windows', { trustedPr: true });
    assert.equal(trustedArmPr.self_hosted_pr, true);
    assert.equal(trustedArmPr.target_arch, 'arm64');
    assert.deepEqual(JSON.parse(trustedArmPr.ut_runner), [...SELF_HOSTED_PR_ARM64_RUNNER]);
    assert.deepEqual(JSON.parse(trustedArmPr.light_runner), [...SELF_HOSTED_PR_ARM64_RUNNER]);

    process.env.CI_RUNNER_ARCH = 'X64';
    const trustedX64Pr = route('pull_request', 'pr', 'jiuwenswarm', null, 'linux-windows', { trustedPr: true });
    assert.equal(trustedX64Pr.target_arch, 'amd64');
    assert.deepEqual(JSON.parse(trustedX64Pr.ut_runner), [...SELF_HOSTED_PR_RUNNER]);

    const untrustedPr = route('pull_request', 'pr', 'jiuwenswarm', null, 'linux-windows');
    assert.equal(untrustedPr.self_hosted_pr, false);
    assert.equal(JSON.parse(untrustedPr.ut_runner), 'ubuntu-latest');
  } finally {
    if (priorArch === undefined) delete process.env.CI_RUNNER_ARCH;
    else process.env.CI_RUNNER_ARCH = priorArch;
  }

  const disabled = route('merge_group', 'pr', 'jiuwenswarm', null, 'linux-windows', {
    selfHostedMergeQueue: false,
  });
  assert.equal(disabled.self_hosted_merge_queue, false);
  assert.equal(JSON.parse(disabled.ut_runner), 'ubuntu-latest');

  const defaultOff = route('merge_group');
  assert.equal(defaultOff.self_hosted_merge_queue, false);
  assert.equal(JSON.parse(defaultOff.ut_runner), 'ubuntu-latest');

  for (const event of ['workflow_dispatch', 'workflow_call', 'schedule', 'push']) {
    for (const profile of ['pr', 'merge', 'package']) {
      const policy = route(event, profile, 'jiuwenswarm', null, 'linux-windows', {
        selfHostedMergeQueue: true,
      });
      assert.equal(policy.self_hosted_merge_queue, false, `${event}/${profile}`);
      assert.equal(JSON.parse(policy.ut_runner), 'ubuntu-latest', `${event}/${profile}`);
    }
    for (const profile of ['daily', 'release']) {
      const policy = route(event, profile, 'jiuwenswarm', null, 'linux-windows');
      assert.equal(policy.self_hosted_merge_queue, true, `${event}/${profile}`);
      assert.deepEqual(JSON.parse(policy.ut_runner), [...SELF_HOSTED_HEAVY_RUNNER], `${event}/${profile}`);
      assert.deepEqual(JSON.parse(policy.light_runner), [...SELF_HOSTED_LIGHT_RUNNER], `${event}/${profile}`);
    }
  }
});

test('tier-policy CLI propagates CI_SELF_HOSTED_MERGE_QUEUE accurately', t => {
  const parent = join(repository, '.tmp', 'self-hosted-merge-queue-tests');
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, 'cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const eventPath = join(root, 'event.json');
  writeFileSync(eventPath, JSON.stringify({}));
  for (const [name, eventName, flag, expectedSelfHosted, expectedUtRunner] of [
    ['mg-on', 'merge_group', 'true', 'true', JSON.stringify(SELF_HOSTED_HEAVY_RUNNER)],
    ['mg-off', 'merge_group', 'false', 'false', '"ubuntu-latest"'],
    ['dispatch-on', 'workflow_dispatch', 'true', 'false', '"ubuntu-latest"'],
  ]) {
    const out = join(root, `${name}.out`);
    const result = spawnSync(process.execPath, [join(repository, '.ci/tier-policy.mjs')], {
      cwd: repository,
      encoding: 'utf8',
      env: {
        ...process.env,
        GITHUB_EVENT_NAME: eventName,
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_OUTPUT: out,
        CI_REQUESTED_PROFILE: 'merge',
        CI_DIFF_ENABLED: 'false',
        CI_SELF_HOSTED_MERGE_QUEUE: flag,
        CI_RUNNER_ARCH: 'X64',
      },
    });
    assert.equal(result.status, 0, result.stderr);
    const text = readFileSync(out, 'utf8');
    assert.match(text, new RegExp(`^self_hosted_merge_queue=${expectedSelfHosted}$`, 'm'));
    assert.ok(text.includes(`ut_runner=${expectedUtRunner}\n`), text);
    assert.match(text, /^target_arch=amd64$/m);
  }
});

test('ci.yml wires merge-queue self-hosted routing, cache toggles and idempotent bwrap check', () => {
  assert.match(jobs.policy, /self_hosted_merge_queue: \$\{\{ steps\.policy\.outputs\.self_hosted_merge_queue \}\}/);
  assert.match(jobs.policy, /ut_runner: \$\{\{ steps\.policy\.outputs\.ut_runner \}\}/);
  assert.match(jobs.policy, /target_arch: \$\{\{ steps\.policy\.outputs\.target_arch \}\}/);
  assert.match(jobs.policy, /CI_SELF_HOSTED_MERGE_QUEUE: \$\{\{ vars\.CI_SELF_HOSTED_MERGE_QUEUE \}\}/);


  assert.match(jobs.ut, /runs-on: \$\{\{ fromJSON\(needs\.policy\.outputs\.ut_runner\) \}\}/);
  assert.match(jobs.ut, /cache: \$\{\{ needs\.policy\.outputs\.self_hosted != 'true' && 'pnpm' \|\| '' \}\}/);
  assert.match(jobs.ut, /enable-cache: \$\{\{ needs\.policy\.outputs\.self_hosted != 'true' \}\}/);
  assert.match(jobs.ut, /if ! bwrap --unshare-user --ro-bind \/ \/ --dev \/dev true 2>\/dev\/null; then/);
  assert.match(jobs.ut, /name: Cache the JiuwenSwarm install\n\s+if: \$\{\{ needs\.policy\.outputs\.self_hosted != 'true' \}\}/);
  assert.match(jobs.ut, /name: Use local JiuwenSwarm cache\n\s+if: \$\{\{ needs\.policy\.outputs\.self_hosted == 'true' \}\}[\s\S]*?run: bash \.ci\/use-local-swarm-cache\.sh/);


  for (const jobName of ['l1', 'coverage', 'merge-gate']) {
    assert.match(
      jobs[jobName],
      /runs-on: \$\{\{ fromJSON\(needs\.policy\.outputs\.light_runner \|\| '"ubuntu-latest"'\) \}\}/,
      jobName,
    );
  }
  // ST and Desktop share UT's pool, with the same cache and no-sudo adaptations.
  for (const jobName of ['st', 'desktop-mocked']) {
    assert.match(jobs[jobName], /runs-on: \$\{\{ fromJSON\(needs\.policy\.outputs\.ut_runner\) \}\}/, jobName);
    assert.match(jobs[jobName], /cache: \$\{\{ needs\.policy\.outputs\.self_hosted != 'true' && 'pnpm' \|\| '' \}\}/, jobName);
  }
  assert.match(jobs.st, /enable-cache: \$\{\{ needs\.policy\.outputs\.self_hosted != 'true' \}\}/);
  assert.match(jobs.st, /if ! bwrap --unshare-user --ro-bind \/ \/ --dev \/dev true 2>\/dev\/null; then/);
  assert.match(jobs.st, /name: Cache the pinned CPython archive\n\s+if: \$\{\{ needs\.policy\.outputs\.self_hosted != 'true' \}\}/);
  assert.match(jobs.st, /BINARY_CACHE_DIR: \$\{\{ needs\.policy\.outputs\.self_hosted == 'true' && '\/ci-cache\/binary-cache' \|\| format\('\{0\}\/binary-cache', runner\.temp\) \}\}/);
  assert.match(jobs['desktop-mocked'], /SELF_HOSTED: \$\{\{ needs\.policy\.outputs\.self_hosted \}\}/);
  assert.match(jobs['desktop-mocked'], /playwright install chromium\n\s+else\n\s+\.e2e\/node_modules\/\.bin\/playwright install --with-deps chromium/);
  assert.match(jobs.docker, /runs-on: ubuntu-latest/);
  assert.match(jobs.binary, /runner: ubuntu-latest/);
  assert.match(jobs.binary, /runner: ubuntu-24\.04-arm/);
  assert.doesNotMatch(jobs.binary, /self-hosted/);
});

test('ST installs and checks the pinned native Codex dependency before pnpm can auto-install for ci:st', () => {
  const steps = jobs.st.split(/\n      - /u);
  const install = steps.findIndex(step => step.includes('pnpm install --frozen-lockfile'));
  const run = steps.findIndex(step => step.includes('pnpm ci:st '));
  assert.ok(install >= 0 && install < run, 'set the download budget on the first install');
  const timeout = steps[install].match(/PNPM_CONFIG_FETCH_TIMEOUT:\s*"?(\d+)/u);
  assert.ok(Number(timeout?.[1]) > 60_000, 'allow native tarballs more than the default minute');
  assert.match(steps[install], /pnpm install --frozen-lockfile[\s\S]*@openai\/codex-linux-\$\{process\.arch\}[\s\S]*constants\.X_OK/u);
});

test('merge-queue L3 workers use the heavy self-hosted pool only with both toggles, and clear their workspace', () => {
  // `queue` is CI_SELF_HOSTED_MERGE_QUEUE, `real` the separate opt-in CI_SELF_HOSTED_REAL_E2E.
  const evaluate = (expression, { event, queue, real, shard = 'basic', allowSelfHosted = true }) => runInNewContext(expression, {
    github: { event_name: event },
    inputs: { 'allow-self-hosted': allowSelfHosted },
    vars: {
      ...(queue === undefined ? {} : { CI_SELF_HOSTED_MERGE_QUEUE: queue }),
      ...(real === undefined ? {} : { CI_SELF_HOSTED_REAL_E2E: real }),
    },
    matrix: { shard },
    fromJSON: JSON.parse,
  }, { timeout: 100 });
  const hostedCases = [
    { event: 'merge_group', queue: 'true', real: 'true', allowSelfHosted: false },
    { event: 'merge_group', queue: 'true' }, { event: 'merge_group', queue: 'true', real: 'false' },
    { event: 'merge_group', queue: 'true', real: 'TRUE' }, { event: 'merge_group', real: 'true' },
    { event: 'merge_group', queue: 'false', real: 'true' }, { event: 'merge_group', queue: '', real: '' },
    ...['schedule', 'workflow_dispatch', 'push'].map(event => ({ event, queue: 'true', real: 'true' })),
  ];
  const both = { event: 'merge_group', queue: 'true', real: 'true' };
  for (const name of ['real-e2e', 'desktop-real']) {
    const block = realJobs[name];
    const runsOn = block.match(/^    runs-on: \$\{\{ (.+) \}\}$/m)[1];
    const selfHosted = block.match(/^      CI_SELF_HOSTED: \$\{\{ (.+) \}\}$/m)[1];
    assert.deepEqual(evaluate(runsOn, both), [...SELF_HOSTED_HEAVY_RUNNER], name);
    assert.equal(evaluate(selfHosted, both), true, name);
    for (const routing of hostedCases) {
      assert.equal(evaluate(runsOn, routing), 'ubuntu-latest', `${name} ${JSON.stringify(routing)}`);
      assert.equal(evaluate(selfHosted, routing), false, `${name} ${JSON.stringify(routing)}`);
    }
    assert.doesNotMatch(block, /sciencediscovery-light/, `${name} keeps credentials off the light slots`);
    assert.match(block, /cache: \$\{\{ env\.CI_SELF_HOSTED != 'true' && 'pnpm' \|\| '' \}\}/, name);
    const provision = name === 'real-e2e' ? readFileSync(join(repository, '.ci/provision-research-sandbox.sh'), 'utf8') : block;
    assert.match(provision, /if ! bwrap --unshare-user --ro-bind \/ \/ --dev \/dev true 2>\/dev\/null; then/, name);
    // Workspace cleanup is the last step, after every upload, and runs even on failure.
    const steps = block.split('\n      - ');
    assert.match(steps.at(-1), /^name: Remove credentialed state from the self-hosted workspace\n\s+if: \$\{\{ always\(\) && env\.CI_SELF_HOSTED == 'true' \}\}\n\s+run: rm -rf /, name);
  }
  // Long research shards stay on GitHub-hosted runners even in the merge queue.
  const workerRunsOn = realJobs['real-e2e'].match(/^    runs-on: \$\{\{ (.+) \}\}$/m)[1];
  assert.equal(evaluate(workerRunsOn, { ...both, shard: 'research-1' }), 'ubuntu-latest');
  assert.match(realJobs['real-e2e'], /enable-cache: \$\{\{ env\.CI_SELF_HOSTED != 'true' \}\}/);
  assert.match(realJobs['real-e2e'], /name: Use local JiuwenSwarm cache\n\s+if: \$\{\{ env\.CI_SELF_HOSTED == 'true' && inputs\.backend == 'jiuwenswarm' \}\}[\s\S]*?run: bash \.ci\/use-local-swarm-cache\.sh/);
  assert.match(realJobs['real-e2e'], /run: rm -rf \.ci-runtime \.ci-results \.ci-real-plan \.tmp$/m);
  assert.match(realJobs['desktop-real'], /playwright install chromium\n\s+else\n\s+\.e2e\/node_modules\/\.bin\/playwright install --with-deps chromium/);
  // Planning and accounting stay credential-free on the light slots.
  for (const name of ['real-plan', 'real-report']) assert.match(realJobs[name], /sciencediscovery-light/, name);
});

test('sharedCacheEnv falls back to workspace caches when unset and honors container cache env vars', () => {
  const fallback = sharedCacheEnv({}, '/workspace');
  assert.deepEqual(fallback, {
    UV_CACHE_DIR: '/workspace/.tmp/cache/uv',
    UV_PYTHON_INSTALL_DIR: '/workspace/.tmp/python',
    npm_config_cache: '/workspace/.tmp/cache/npm',
    PLAYWRIGHT_BROWSERS_PATH: '/workspace/.e2e/browsers',
  });

  const container = sharedCacheEnv({
    UV_CACHE_DIR: '/ci-cache/uv-cache',
    UV_PYTHON_INSTALL_DIR: '/opt/uv-python',
    npm_config_cache: '/ci-cache/npm-cache',
    PLAYWRIGHT_BROWSERS_PATH: '/ci-cache/ms-playwright',
  }, '/workspace');
  assert.deepEqual(container, {
    UV_CACHE_DIR: '/ci-cache/uv-cache',
    UV_PYTHON_INSTALL_DIR: '/opt/uv-python',
    npm_config_cache: '/ci-cache/npm-cache',
    PLAYWRIGHT_BROWSERS_PATH: '/ci-cache/ms-playwright',
  });
});

test('use-local-swarm-cache.sh populates once, reuses warm cache, cleans failures and rejects bad keys', t => {
  const parent = join(repository, '.tmp', 'self-hosted-merge-queue-tests');
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, 'swarm-cache-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(join(root, '.ci'), { recursive: true });
  mkdirSync(join(root, 'scripts'), { recursive: true });
  copyFileSync(join(repository, '.ci/use-local-swarm-cache.sh'), join(root, '.ci/use-local-swarm-cache.sh'));
  chmodSync(join(root, '.ci/use-local-swarm-cache.sh'), 0o755);

  const callsFile = join(root, 'setup-calls.log');
  const uvCallsFile = join(root, 'uv-calls.log');
  const binDir = join(root, 'bin');
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(binDir, 'uv'), `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "${uvCallsFile}"
`, { mode: 0o755 });
  const stubScript = join(root, 'scripts/jiuwenswarm.sh');
  writeFileSync(stubScript, `#!/usr/bin/env bash
set -euo pipefail
printf '%s|%s|%s\\n' "$1" "\${SCIENCE_AGENT_JIUWENSWARM_OVERRIDES:-}" "\${JIUWENSWARM_SRC:-}" >> "${callsFile}"
if [[ "\${FAIL_STUB:-0}" == "1" ]]; then
  mkdir -p "$JIUWENSWARM_SRC/.git"
  printf 'partial' > "$JIUWENSWARM_SRC/partial.txt"
  exit 1
fi
mkdir -p "$JIUWENSWARM_SRC/.git" "$JIUWENSWARM_SRC/.venv/bin"
cat <<'EOF' > "$JIUWENSWARM_SRC/.venv/bin/jiuwenswarm-start"
#!/usr/bin/env bash
exit 0
EOF
cat <<'EOF' > "$JIUWENSWARM_SRC/.venv/bin/python"
#!/usr/bin/env bash
exit 0
EOF
chmod +x "$JIUWENSWARM_SRC/.venv/bin/jiuwenswarm-start" "$JIUWENSWARM_SRC/.venv/bin/python"
`, { mode: 0o755 });

  const cacheDir = join(root, 'ci-cache');
  const expectedTarget = join(cacheDir, 'jiuwenswarm', 'test-key-01', 'src');
  const testPath = `${binDir}:${process.env.PATH ?? ''}`;

  // Cold cache populates target, removes .git, pre-installs pytest under lock,
  // creates .ready, and exports only JIUWENSWARM_SRC.
  const envCold = join(root, 'github-env-cold');
  writeFileSync(envCold, '');
  const cold = spawnSync('bash', [join(root, '.ci/use-local-swarm-cache.sh')], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: testPath,
      SD_CI_CACHE_DIR: cacheDir,
      CI_SWARM_CACHE_KEY: 'test-key-01',
      GITHUB_ENV: envCold,
    },
  });
  assert.equal(cold.status, 0, cold.stderr);
  assert.equal(readFileSync(callsFile, 'utf8').trim(), `setup|1|${expectedTarget}`);
  assert.equal(
    readFileSync(uvCallsFile, 'utf8').trim(),
    `pip install --python ${expectedTarget}/.venv/bin/python pytest>=8.3.5`,
  );
  assert.equal(existsSync(join(expectedTarget, '.git')), false);
  assert.equal(existsSync(join(expectedTarget, '.venv/bin/jiuwenswarm-start')), true);
  assert.equal(existsSync(join(cacheDir, 'jiuwenswarm', 'test-key-01', '.ready')), true);
  assert.equal(readFileSync(envCold, 'utf8'), `JIUWENSWARM_SRC=${expectedTarget}\n`);

  // Warm cache hits fast path without re-running setup or uv pip install.
  const envWarm = join(root, 'github-env-warm');
  writeFileSync(envWarm, '');
  const warm = spawnSync('bash', [join(root, '.ci/use-local-swarm-cache.sh')], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: testPath,
      SD_CI_CACHE_DIR: cacheDir,
      CI_SWARM_CACHE_KEY: 'test-key-01',
      GITHUB_ENV: envWarm,
    },
  });
  assert.equal(warm.status, 0, warm.stderr);
  assert.equal(readFileSync(callsFile, 'utf8').trim().split('\n').length, 1);
  assert.equal(readFileSync(uvCallsFile, 'utf8').trim().split('\n').length, 1);
  assert.equal(readFileSync(envWarm, 'utf8'), `JIUWENSWARM_SRC=${expectedTarget}\n`);

  // Failed cold build cleans partial target and leaves GITHUB_ENV untouched.
  const envFail = join(root, 'github-env-fail');
  writeFileSync(envFail, '');
  const failed = spawnSync('bash', [join(root, '.ci/use-local-swarm-cache.sh')], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      SD_CI_CACHE_DIR: cacheDir,
      CI_SWARM_CACHE_KEY: 'test-key-fail',
      FAIL_STUB: '1',
      GITHUB_ENV: envFail,
    },
  });
  assert.notEqual(failed.status, 0);
  assert.equal(existsSync(join(cacheDir, 'jiuwenswarm', 'test-key-fail', 'src')), false);
  assert.equal(existsSync(join(cacheDir, 'jiuwenswarm', 'test-key-fail', '.ready')), false);
  assert.equal(readFileSync(envFail, 'utf8'), '');

  // Path traversal keys are rejected before touching the cache directory.
  const badKey = spawnSync('bash', [join(root, '.ci/use-local-swarm-cache.sh')], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      SD_CI_CACHE_DIR: cacheDir,
      CI_SWARM_CACHE_KEY: '../escape',
    },
  });
  assert.notEqual(badKey.status, 0);
  assert.match(badKey.stderr, /Invalid CI_SWARM_CACHE_KEY/);
});
