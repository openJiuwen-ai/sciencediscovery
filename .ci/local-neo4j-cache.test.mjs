// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTest } from '../test/support/tagged/compat.mjs';

const { test } = createTest(import.meta.url, { tags: ['category:ut', 'os:linux', 'arch:amd64', 'arch:arm64'] });
const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const script = join(repository, '.ci/use-local-neo4j-cache.sh');
const unreachable = 'http://127.0.0.1:9';

const run = env => spawnSync('bash', [script], {
  cwd: repository,
  encoding: 'utf8',
  env: { ...process.env, GITHUB_ENV: '', ...env },
});

const seedExtracted = cacheRoot => {
  const extracted = join(cacheRoot, 'neo4j', 'neo4j-community-5.26.18');
  mkdirSync(join(extracted, 'bin'), { recursive: true });
  const launcher = join(extracted, 'bin', 'neo4j');
  writeFileSync(launcher, '#!/usr/bin/env bash\necho neo4j\n');
  chmodSync(launcher, 0o755);
  writeFileSync(join(extracted, 'lib.txt'), 'payload\n');
};

test('uses the pre-extracted distribution from the local cache', () => {
  const cacheRoot = mkdtempSync(join(tmpdir(), 'neo4j-cache-'));
  const runnerTemp = mkdtempSync(join(tmpdir(), 'neo4j-runner-'));
  try {
    seedExtracted(cacheRoot);
    const result = run({ SD_CI_CACHE_DIR: cacheRoot, RUNNER_TEMP: runnerTemp, NEO4J_DOWNLOAD_BASE_URL: unreachable });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /Using the local Neo4j distribution/);
    assert.match(result.stdout, /SCIENCE_ST_NEO4J_HOME=/);
  } finally {
    rmSync(cacheRoot, { recursive: true, force: true });
    rmSync(runnerTemp, { recursive: true, force: true });
  }
});

test('provisions from the download when the cache directory is unavailable', () => {
  const runnerTemp = mkdtempSync(join(tmpdir(), 'neo4j-runner-'));
  try {
    const blocker = join(runnerTemp, 'blocker');
    writeFileSync(blocker, 'not a directory\n');
    const result = run({ SD_CI_CACHE_DIR: join(blocker, 'ci-cache'), RUNNER_TEMP: runnerTemp, NEO4J_DOWNLOAD_BASE_URL: unreachable });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /is unavailable/);
    assert.match(result.stderr, /Populating Neo4j from/);
  } finally {
    rmSync(runnerTemp, { recursive: true, force: true });
  }
});