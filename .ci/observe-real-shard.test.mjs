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
const observedCommands = {
  'real-e2e.yml': 'bash .ci/observe-real-shard.sh -- node .ci/run-real-e2e.mjs run .ci-real-plan/plan.json',
  'full-hyperbot-e2e.yml': 'bash .ci/observe-real-shard.sh -- node .ci/run-real-e2e.mjs run .ci-real-plan/plan.json',
};

/**
 * A throwaway PATH whose sudo never works and whose journalctl and logger stand
 * in for the system journal. `unreadable` answers that there is none; otherwise
 * the follow prints two fixed lines and then whatever logger wrote, and stops
 * once the process reading it is gone, as a real follow does on a broken pipe.
 */
function host(t, journal = 'readable') {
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

const observe = (env, ...command) => {
  // Non-interactive Bash reads BASH_ENV before executing the script. Runner
  // hosts may set it for their own jobs; a test subprocess must not inherit
  // shell startup code (which can install traps or alter execution).
  const isolated = { ...env };
  delete isolated.BASH_ENV;
  return spawnSync('bash', [script, '--', ...command], { cwd: repository, env: isolated, encoding: 'utf8', timeout: 60_000 });
};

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

test('observe-real-shard.sh refuses to run without a shard command', () => {
  const run = spawnSync('bash', [script], { encoding: 'utf8' });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /usage: observe-real-shard\.sh -- <command>/);
});

test('every real shard workflow runs its shard command through the host observation', () => {
  for (const [workflow, observedCommand] of Object.entries(observedCommands)) {
    const text = readFileSync(join(repository, '.github/workflows', workflow), 'utf8').replaceAll('\r\n', '\n');
    assert.ok(text.includes(`run: ${observedCommand}\n`), `${workflow} does not observe its real shards`);
    assert.ok(!text.includes('\n        run: pnpm ci:e2e:real -- --profile "$CI_PROFILE"'), `${workflow} runs a real shard without observation`);
  }
});
