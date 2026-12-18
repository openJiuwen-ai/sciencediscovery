// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTest } from '../test/support/tagged/compat.mjs';

const { test } = createTest(import.meta.url, { tags: ['category:ut', 'os:linux', 'arch:amd64', 'arch:arm64'] });
const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const script = join(repository, '.ci/observe-real-shard.sh');
const observedCommand = 'bash .ci/observe-real-shard.sh -- pnpm ci:e2e:real -- --profile "$CI_PROFILE" --shard "$CI_REAL_SHARD"';
const realAwk = spawnSync('bash', ['-c', 'command -v awk'], { encoding: 'utf8' }).stdout.trim();

/**
 * A throwaway PATH whose sudo never works and whose journalctl and logger stand
 * in for the system journal. `unreadable` answers that there is none; otherwise
 * the follow prints two fixed lines and then whatever logger wrote, and stops
 * once the process reading it is gone, as a real follow does on a broken pipe.
 */
function host(t, journal = 'readable', slowSample = false) {
  mkdirSync(join(repository, '.tmp'), { recursive: true });
  const root = mkdtempSync(join(repository, '.tmp', 'observe-real-shard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bashEnv = join(root, 'bash-env');
  // Prove the observer subprocess does not inherit a runner's shell hook.
  writeFileSync(bashEnv, "trap 'exit 99' EXIT\n");
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const files = { MESSAGES: join(root, 'journal'), FOLLOW_PIDS: join(root, 'follow-pids'), LOGGER_CALLS: join(root, 'logger-calls') };
  const standIn = (name, lines) => writeFileSync(join(bin, name), lines.join('\n'), { mode: 0o755 });
  if (slowSample) {
    files.SLOW_MARK = join(root, 'slow-sample');
    files.RELEASE = join(root, 'release-sample');
    files.REAL_AWK = realAwk;
    standIn('awk', [
      '#!/usr/bin/env bash',
      'if [[ "${1:-}" == "-v" && "${2:-}" == "key=MemAvailable" && ! -e "$SLOW_MARK" ]]; then',
      ...(slowSample === 'ignored' ? [
        "  trap '' TERM HUP INT",
        '  : > "$SLOW_MARK"',
        '  while :; do sleep 0.2; done',
      ] : [
        '  : > "$SLOW_MARK"',
        '  for ((i = 0; i < 500; i++)); do [[ -e "$RELEASE" ]] && break; sleep 0.02; done',
      ]),
      'fi',
      'exec "$REAL_AWK" "$@"',
      '',
    ]);
  }
  standIn('sudo', ['#!/usr/bin/env bash', 'exit 1', '']);
  standIn('logger', [
    '#!/usr/bin/env bash',
    'printf \'%s\\n\' "$*" >> "$LOGGER_CALLS"',
    'printf \'%s ci-observe[%s]: %s\\n\' \'2026-12-11T00:00:01+0000 ci\' "$$" "$*" >> "$MESSAGES"',
    '',
  ]);
  standIn('journalctl', journal === 'unreadable'
    ? ['#!/usr/bin/env bash', 'echo "No journal files were found due to insufficient permissions."', '']
    : [
      '#!/usr/bin/env bash',
      '[[ "$1" == "-f" ]] || exit 0',
      'printf \'%s\\n\' "$$" >> "$FOLLOW_PIDS"',
      'printf \'%s\\n\' \'2026-12-11T00:00:00+0000 ci kernel: a message nothing selects\' \\',
      '  \'2026-12-11T00:00:00+0000 ci sudo[4242]: runner : TTY=unknown ; PWD=/w ; USER=root ; COMMAND=/bin/true\'',
      'parent=$PPID',
      'seen=0',
      'while kill -0 "$parent" 2>/dev/null; do',
      '  if [[ -f "$MESSAGES" ]] && (( $(wc -l < "$MESSAGES") > seen )); then',
      '    seen=$(wc -l < "$MESSAGES")',
      '    tail -n 1 "$MESSAGES"',
      '  fi',
      '  sleep 0.2',
      'done',
      '',
    ]);
  return {
    ...files,
    env: { ...process.env, ...files, BASH_ENV: bashEnv, PATH: `${bin}:${process.env.PATH ?? ''}`, CI_HOST_SAMPLE_SECONDS: '1', CI_REAL_SHARD: 'research-3' },
  };
}

const observeWithin = (timeout, env, ...command) => {
  // Non-interactive Bash reads BASH_ENV before executing the script. Runner
  // hosts may set it for their own jobs; a test subprocess must not inherit
  // shell startup code (which can install traps or alter execution).
  const isolated = { ...env };
  delete isolated.BASH_ENV;
  return spawnSync('bash', [script, '--', ...command], { cwd: repository, env: isolated, encoding: 'utf8', timeout });
};
const observe = (env, ...command) => observeWithin(60_000, env, ...command);

// Runs in the shard shell: its PPID is observe-real-shard.sh, and the only other
// child running that script is the background sampler observer.
const findSampler = [
  'target=',
  'for p in /proc/[0-9]*; do',
  '  pid="${p#/proc/}"',
  '  [[ "$pid" == "$$" ]] && continue',
  '  read -r _ _ _ ppid _ < "$p/stat" 2>/dev/null || continue',
  '  [[ "$ppid" == "$PPID" ]] || continue',
  '  grep -qa "observe-real-shard.sh" "$p/cmdline" 2>/dev/null || continue',
  '  target="$pid"',
  '  break',
  'done',
  '[[ -n "$target" ]] || { echo "no sampler observer found" >&2; exit 9; }',
].join('\n');

// A process that has exited but not been reaped still answers `kill 0`.
const running = pid => {
  try {
    return !readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]?.startsWith('Z');
  } catch { return false; }
};

test('observe-real-shard.sh keeps the shard status, streams samples and selected journal lines, then stops the follow', async t => {
  const h = host(t);
  const run = observe(h.env, 'bash', '-c', 'sleep 3; exit 7');
  assert.equal(run.status, 7, run.stderr);
  assert.match(run.stdout, /\[host-observe\] \S+ start shard=research-3 interval=1s command=bash -c sleep 3; exit 7\n/);
  assert.match(run.stdout, /\[host-observe\] \S+ host .*\bjournal=journalctl\n/);
  const samples = run.stdout.split('\n').filter(line => line.startsWith('[host-sample]'));
  assert.ok(samples.filter(line => line.includes(' periodic ')).length >= 2, run.stdout);
  assert.equal(samples.filter(line => line.includes(' final ')).length, 1, run.stdout);
  assert.match(samples.at(-1), / final elapsed=\d+s mem_avail_gib=[\d.]+\/[\d.]+ swap_used_mib=\d+ load=[\d.]+,[\d.]+,[\d.]+ procs=\d+ root_disk=used_pct=\d+ avail_gib=[\d.]+ workspace_disk=used_pct=\d+ avail_gib=[\d.]+ largest_rss=.+\n?$/);
  // Only the journal lines that name a cause are repeated, and a journal entry
  // written after the follow started does reach the output.
  assert.match(run.stdout, /\[host-journal\] 2026-12-11T00:00:00\+0000 ci sudo\[4242\]: runner : .*COMMAND=\/bin\/true\n/);
  assert.ok(!run.stdout.includes('a message nothing selects'), run.stdout);
  assert.match(run.stdout, /\[host-journal\] 2026-12-11T00:00:01\+0000 ci ci-observe\[\d+\]: -t ci-observe journal follow started for shard research-3\n/);
  assert.match(run.stdout, /\[host-observe\] \S+ end status=7\n$/);

  const follow = Number(readFileSync(h.FOLLOW_PIDS, 'utf8'));
  for (let waited = 0; waited < 50 && running(follow); waited++) await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(running(follow), false, 'the journal follow outlived the shard command');
});

test('observe-real-shard.sh samples a host without a readable journal and still returns the shard status', t => {
  const h = host(t, 'unreadable');
  const run = observe(h.env, 'true');
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /\[host-observe\] \S+ host .*\bjournal=unreadable\n/);
  assert.ok(!run.stdout.includes('[host-journal]'), run.stdout);
  assert.match(run.stdout, /\[host-sample\] \S+ final /);
  assert.match(run.stdout, /\[host-observe\] \S+ end status=0\n$/);
  assert.equal(existsSync(h.FOLLOW_PIDS), false);
});

test('observe-real-shard.sh stops a sampler interrupted inside sample() without a trap parse error', t => {
  const h = host(t, 'unreadable', true);
  const interruptSampler = [
    'for i in $(seq 1 100); do [[ -e "$SLOW_MARK" ]] && break; sleep 0.05; done',
    findSampler,
    'pkill -TERM -P "$target" 2>/dev/null',
    'kill -TERM "$target" 2>/dev/null',
    'sleep 0.2',
    ': > "$RELEASE"',
    'exit 7',
  ].join('\n');
  const started = Date.now();
  const run = observe(h.env, 'bash', '-c', interruptSampler);
  const elapsed = Date.now() - started;
  assert.equal(run.status, 7, run.stderr);
  assert.doesNotMatch(run.stderr, /trap:/, run.stderr);
  assert.doesNotMatch(run.stderr, /unexpected EOF/, run.stderr);
  assert.ok(elapsed < 15_000, `cleanup blocked for ${elapsed} ms`);
  assert.match(run.stdout, /\[host-observe\] \S+ end status=7\n$/);
});

test('observe-real-shard.sh kills a sampling grandchild that outlives TERM', t => {
  const h = host(t, 'unreadable', 'ignored');
  const shard = [
    'for i in $(seq 1 100); do [[ -e "$SLOW_MARK" ]] && break; sleep 0.05; done',
    'exit 7',
  ].join('\n');
  const started = Date.now();
  const run = observeWithin(15_000, h.env, 'bash', '-c', shard);
  const elapsed = Date.now() - started;
  assert.equal(existsSync(h.SLOW_MARK), true, 'the slow sampling stub did not run');
  assert.equal(run.error, undefined, run.error?.message);
  assert.equal(run.status, 7, run.stderr);
  assert.ok(elapsed < 10_000, `spawnSync did not return promptly: ${elapsed} ms`);
  assert.doesNotMatch(run.stderr, /trap:/, run.stderr);
  assert.match(run.stdout, /\[host-observe\] \S+ end status=7\n$/);
});

test('observe-real-shard.sh bounds cleanup when an observer is stopped and cannot act on TERM', t => {
  const h = host(t, 'unreadable');
  const stopSampler = [findSampler, 'kill -STOP "$target"', 'exit 7'].join('\n');
  const started = Date.now();
  const run = observeWithin(15_000, h.env, 'bash', '-c', stopSampler);
  const elapsed = Date.now() - started;
  assert.equal(run.status, 7, run.stderr);
  assert.ok(elapsed < 10_000, `cleanup blocked for ${elapsed} ms`);
  assert.match(run.stdout, /\[host-observe\] \S+ end status=7\n$/);
});

test('observe-real-shard.sh refuses to run without a shard command', () => {
  const run = spawnSync('bash', [script], { encoding: 'utf8' });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /usage: observe-real-shard\.sh -- <command>/);
});

test('every real shard workflow runs its shard command through the host observation', () => {
  for (const workflow of ['real-e2e.yml', 'manual-validation.yml', 'full-hyperbot-e2e.yml']) {
    const text = readFileSync(join(repository, '.github/workflows', workflow), 'utf8').replaceAll('\r\n', '\n');
    assert.ok(text.includes(`run: ${observedCommand}\n`), `${workflow} does not observe its real shards`);
    assert.ok(!text.includes('\n        run: pnpm ci:e2e:real -- --profile "$CI_PROFILE"'), `${workflow} runs a real shard without observation`);
  }
});
