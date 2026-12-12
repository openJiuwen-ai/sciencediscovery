// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createTest } from '../test/support/tagged/compat.mjs';
import { prepareResearchPython } from '../test/api/research-python-runtime.mjs';

const { test } = createTest(import.meta.url, { tags: ['category:ut', 'os:linux', 'arch:amd64'] });

function fixtureRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'research-py-runtime-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'uv.lock'), 'version = 1\n');
  for (const service of ['evolve', 'memory-graph']) {
    mkdirSync(join(root, 'services', service), { recursive: true });
    writeFileSync(join(root, 'services', service, 'pyproject.toml'), `[project]\nname = "${service}"\n`);
  }
  return root;
}

function fakePython(venvDir) {
  const bin = process.platform === 'win32' ? join(venvDir, 'Scripts', 'python.exe') : join(venvDir, 'bin', 'python');
  mkdirSync(dirname(bin), { recursive: true });
  writeFileSync(bin, '#!/usr/bin/env sh\n');
  return bin;
}

test('explicit runtime override bypasses uv sync and locking', async t => {
  const repoRoot = fixtureRepo(t);
  let calls = 0;
  const python = await prepareResearchPython('evolve', '/custom/bin/python', ['test'], ['duckdb==2.0.1'], {
    repoRoot,
    runCommand: async () => { calls++; },
  });
  assert.equal(python, '/custom/bin/python');
  assert.equal(calls, 0);
});

test('concurrent calls serialize behind the lockfile and reuse the locked stamp with --inexact', async t => {
  const repoRoot = fixtureRepo(t);
  let inFlight = 0, peak = 0;
  const invocations = [];
  const runCommand = async (cmd, args, opts) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    invocations.push({ cmd, args, venv: opts.env?.UV_PROJECT_ENVIRONMENT });
    await delay(25);
    fakePython(opts.env.UV_PROJECT_ENVIRONMENT);
    inFlight--;
  };

  const results = await Promise.all([
    prepareResearchPython('memory-graph', undefined, ['test'], [], { repoRoot, runCommand, pollMs: 5, coverage: false }),
    prepareResearchPython('memory-graph', undefined, ['test'], [], { repoRoot, runCommand, pollMs: 5, coverage: false }),
    prepareResearchPython('memory-graph', undefined, ['test'], [], { repoRoot, runCommand, pollMs: 5, coverage: false }),
  ]);

  assert.equal(peak, 1, 'uv sync must never overlap on the same service venv');
  assert.equal(invocations.length, 1, 'concurrent calls with identical extras must serialize and hit the stamp cache');
  assert.ok(invocations[0].args.includes('--inexact'), 'sync must keep --inexact so coverage hooks survive');
  assert.equal(new Set(results).size, 1);
  assert.ok(results[0].startsWith(join(repoRoot, 'services', 'memory-graph', '.venv')));

  // A subsequent call requesting a subset of already-synced extras reuses the stamp without re-syncing.
  const subset = await prepareResearchPython('memory-graph', undefined, [], [], { repoRoot, runCommand, pollMs: 5, coverage: false });
  assert.equal(subset, results[0]);
  assert.equal(invocations.length, 1);

  // Updating uv.lock invalidates the stamp and triggers a fresh sync.
  writeFileSync(join(repoRoot, 'uv.lock'), 'version = 2\n');
  await prepareResearchPython('memory-graph', undefined, ['test'], [], { repoRoot, runCommand, pollMs: 5, coverage: false });
  assert.equal(invocations.length, 2);
});

test('extra requirements use an isolated venv under .tmp and never touch services/<service>/.venv', async t => {
  const repoRoot = fixtureRepo(t);
  const calls = [];
  const runCommand = async (cmd, args, opts) => {
    calls.push({ cmd, args, venv: opts.env?.UV_PROJECT_ENVIRONMENT });
    if (args[0] === 'sync') fakePython(opts.env.UV_PROJECT_ENVIRONMENT);
  };

  const python = await prepareResearchPython(
    'evolve',
    undefined,
    ['test', 'candidates'],
    ['duckdb==2.0.1', 'openpyxl==3.1.5'],
    { repoRoot, runCommand, pollMs: 5, coverage: true },
  );

  assert.ok(python.startsWith(join(repoRoot, '.tmp', 'research-python', 'evolve-')));
  assert.equal(existsSync(join(repoRoot, 'services', 'evolve', '.venv')), false);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].args[0], 'sync');
  assert.equal(calls[1].args[0], 'pip');
  assert.ok(calls[1].args.includes('duckdb==2.0.1'));
  assert.ok(calls[1].args.includes('openpyxl==3.1.5'));
  assert.ok(calls[1].args.includes('coverage>=7.6,<8'));

  // A second call with the same requirements hits the isolated stamp cache.
  const cached = await prepareResearchPython(
    'evolve',
    undefined,
    ['candidates', 'test'],
    ['openpyxl==3.1.5', 'duckdb==2.0.1'],
    { repoRoot, runCommand, pollMs: 5, coverage: true },
  );
  assert.equal(cached, python);
  assert.equal(calls.length, 2);
});

test('concurrent waiters racing on a stale lock recover atomically and release only owned locks', async t => {
  const repoRoot = fixtureRepo(t);
  const lockPath = join(repoRoot, '.tmp', 'research-python', 'locks', 'evolve.lock');
  mkdirSync(dirname(lockPath), { recursive: true });
  // PID 99999999 does not exist on Linux; the lock must be treated as stale immediately.
  writeFileSync(lockPath, JSON.stringify({ pid: 99999999, token: 'dead-owner', createdAt: Date.now() }));

  let inFlight = 0, peak = 0, synced = 0;
  const runCommand = async (_cmd, _args, opts) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    synced++;
    await delay(25);
    fakePython(opts.env.UV_PROJECT_ENVIRONMENT);
    inFlight--;
  };

  const results = await Promise.all(
    Array.from({ length: 6 }, () => prepareResearchPython('evolve', undefined, ['test'], [], {
      repoRoot,
      pollMs: 5,
      lockTimeoutMs: 5000,
      coverage: false,
      runCommand,
    })),
  );
  assert.equal(peak, 1, 'atomic stale takeover must admit only one worker into the critical section');
  assert.equal(synced, 1);
  assert.equal(new Set(results).size, 1);
  assert.equal(existsSync(results[0]), true);
  assert.equal(existsSync(lockPath), false, 'lockfile must be removed after completion');
  assert.equal(existsSync(`${lockPath}.takeover`), false, 'takeover guard must be cleaned up');
  const stamp = JSON.parse(readFileSync(join(repoRoot, 'services', 'evolve', '.venv', '.sd-research-python-stamp.json'), 'utf8'));
  assert.deepEqual(stamp.extras, ['test']);

  // Verify release never deletes a lock owned by a different token.
  writeFileSync(join(repoRoot, 'uv.lock'), 'version = 3\n');
  await prepareResearchPython('evolve', undefined, ['test'], [], {
    repoRoot,
    pollMs: 5,
    lockTimeoutMs: 5000,
    coverage: false,
    runCommand: async (_cmd, _args, opts) => {
      fakePython(opts.env.UV_PROJECT_ENVIRONMENT);
      writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'successor-token', createdAt: Date.now() }));
    },
  });
  assert.equal(existsSync(lockPath), true, 'release must not delete a lock belonging to another owner');
  assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).token, 'successor-token');
});
