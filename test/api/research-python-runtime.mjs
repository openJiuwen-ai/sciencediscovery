// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
/**
 * Prepare a journey's Python service runtime safely across concurrent worker
 * processes. Base service environments stay in `services/<service>/.venv`
 * behind a cross-process lockfile and lockfile-digest stamp so concurrent ST
 * groups neither race on `uv sync` nor strip coverage hooks; callers needing
 * extra `requirements` get an isolated venv under `.tmp/research-python/` so
 * `uv sync` in other workers never uninstalls those packages.
 */
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const repo = fileURLToPath(new URL('../../', import.meta.url));
const prepared = new Map();
const COVERAGE_REQUIREMENT = 'coverage>=7.6,<8';
const STAMP_FILE = '.sd-research-python-stamp.json';

function pythonPath(venvDir) {
  return process.platform === 'win32'
    ? join(venvDir, 'Scripts', 'python.exe')
    : join(venvDir, 'bin', 'python');
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function lockInputDigest(repoRoot, service) {
  const hash = createHash('sha256');
  for (const rel of ['uv.lock', join('services', service, 'pyproject.toml')]) {
    const full = join(repoRoot, rel);
    hash.update(rel);
    hash.update('\0');
    if (existsSync(full)) hash.update(readFileSync(full));
    hash.update('\0');
  }
  return hash.digest('hex');
}

async function readStamp(stampPath) {
  try {
    return JSON.parse(await readFile(stampPath, 'utf8'));
  } catch {
    return null;
  }
}

async function writeStamp(stampPath, payload) {
  const tmpPath = `${stampPath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  await rename(tmpPath, stampPath);
}

async function isLockStale(lockPath, staleMs) {
  try {
    const info = await stat(lockPath);
    const ageMs = Date.now() - info.mtimeMs;
    const text = await readFile(lockPath, 'utf8').catch(() => '');
    if (text.trim()) {
      const parsed = JSON.parse(text);
      if (Number.isInteger(parsed?.pid) && parsed.pid > 0 && !isPidAlive(parsed.pid)) {
        return true;
      }
      return ageMs > staleMs;
    }
    return ageMs > Math.min(staleMs, 5_000);
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    return false;
  }
}

async function releaseOwnedLock(lockPath, token) {
  try {
    const text = await readFile(lockPath, 'utf8');
    const parsed = JSON.parse(text);
    if (parsed?.token === token) {
      await unlink(lockPath).catch(() => {});
    }
  } catch {
    // Lock was already gone or replaced by another owner; never remove another owner's lock.
  }
}

async function clearStaleLock(lockPath, staleMs) {
  // Serialize stale-lock cleanup behind a dedicated takeover guard so two
  // waiters inspecting a dead lock cannot both unlink and evict a newly
  // acquired live lock.
  const takeoverPath = `${lockPath}.takeover`;
  const takeoverToken = `${process.pid}-${randomUUID()}`;
  try {
    const guard = await open(takeoverPath, 'wx');
    try {
      await guard.writeFile(JSON.stringify({ pid: process.pid, token: takeoverToken, createdAt: Date.now() }));
    } finally {
      await guard.close();
    }
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    if (await isLockStale(takeoverPath, staleMs)) {
      const retired = `${takeoverPath}.retired.${process.pid}.${randomUUID()}`;
      try {
        await rename(takeoverPath, retired);
        await unlink(retired).catch(() => {});
      } catch (renameError) {
        if (renameError?.code !== 'ENOENT') throw renameError;
      }
    }
    return false;
  }

  try {
    if (await isLockStale(lockPath, staleMs)) {
      const retired = `${lockPath}.stale.${process.pid}.${randomUUID()}`;
      try {
        await rename(lockPath, retired);
        await unlink(retired).catch(() => {});
        return true;
      } catch (renameError) {
        if (renameError?.code !== 'ENOENT') throw renameError;
      }
    }
    return false;
  } finally {
    await releaseOwnedLock(takeoverPath, takeoverToken);
  }
}

async function withFileLock(lockPath, fn, { timeoutMs = 480_000, pollMs = 100, staleMs = 600_000 } = {}) {
  mkdirSync(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const token = `${process.pid}-${randomUUID()}`;
    try {
      const handle = await open(lockPath, 'wx');
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }));
      } finally {
        await handle.close();
      }
      try {
        return await fn();
      } finally {
        await releaseOwnedLock(lockPath, token);
      }
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      if (await isLockStale(lockPath, staleMs)) {
        if (await clearStaleLock(lockPath, staleMs)) continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for Python runtime lock ${lockPath}`);
      }
      await delay(pollMs);
    }
  }
}

export function prepareResearchPython(service, override, extras = [], requirements = [], options = {}) {
  // An explicit runtime is caller managed and never modified by the fixture.
  if (override) return Promise.resolve(override);
  const repoRoot = options.repoRoot ?? repo;
  const runCommand = options.runCommand ?? execute;
  const needCoverage = options.coverage ?? Boolean(process.env.COVERAGE_PROCESS_START);
  const sortedExtras = [...new Set(extras)].sort();
  const sortedRequirements = [...new Set(requirements)].sort();
  const isolated = sortedRequirements.length > 0;
  const sigHash = isolated
    ? createHash('sha256')
      .update(JSON.stringify({ service, extras: sortedExtras, requirements: sortedRequirements }))
      .digest('hex')
      .slice(0, 12)
    : null;
  const venvDir = isolated
    ? join(repoRoot, '.tmp', 'research-python', `${service}-${sigHash}`)
    : join(repoRoot, 'services', service, '.venv');
  const python = pythonPath(venvDir);
  const lockKey = isolated ? `${service}-${sigHash}` : service;
  const lockPath = join(repoRoot, '.tmp', 'research-python', 'locks', `${lockKey}.lock`);
  const useMemo = !options.repoRoot && !options.runCommand && options.coverage === undefined;
  const memoKey = `${venvDir}\0${sortedExtras.join(',')}\0${sortedRequirements.join(',')}\0${needCoverage}`;
  if (useMemo && prepared.has(memoKey)) return prepared.get(memoKey);

  const preparation = withFileLock(lockPath, async () => {
    const stampPath = join(venvDir, STAMP_FILE);
    const lockDigest = lockInputDigest(repoRoot, service);
    const stamp = await readStamp(stampPath);
    const stampMatchesLock = stamp && stamp.service === service && stamp.lockDigest === lockDigest;
    const haveExtras = stampMatchesLock && Array.isArray(stamp.extras) ? stamp.extras : [];
    const haveRequirements = stampMatchesLock && Array.isArray(stamp.requirements) ? stamp.requirements : [];
    const haveCoverage = stampMatchesLock && Boolean(stamp.coverage);
    const needsExtraCoverage = isolated && needCoverage && !haveCoverage;
    if (
      stampMatchesLock
      && existsSync(python)
      && sortedExtras.every(extra => haveExtras.includes(extra))
      && sortedRequirements.every(req => haveRequirements.includes(req))
      && !needsExtraCoverage
    ) {
      return python;
    }

    mkdirSync(dirname(venvDir), { recursive: true });
    await runCommand(
      'uv',
      ['sync', '--project', `services/${service}`, '--locked', '--inexact', ...sortedExtras.flatMap(extra => ['--extra', extra])],
      { cwd: repoRoot, env: { ...process.env, UV_PROJECT_ENVIRONMENT: venvDir }, timeout: 240000, maxBuffer: 1024 * 1024 },
    );
    const pipPackages = [
      ...sortedRequirements,
      ...(isolated && needCoverage ? [COVERAGE_REQUIREMENT] : []),
    ];
    if (pipPackages.length) {
      await runCommand(
        'uv',
        ['pip', 'install', '--python', python, ...pipPackages],
        { cwd: repoRoot, timeout: 240000, maxBuffer: 1024 * 1024 },
      );
    }
    await writeStamp(stampPath, {
      service,
      lockDigest,
      extras: [...new Set([...haveExtras, ...sortedExtras])].sort(),
      requirements: [...new Set([...haveRequirements, ...sortedRequirements])].sort(),
      coverage: haveCoverage || (isolated && needCoverage),
    });
    return python;
  }, {
    timeoutMs: options.lockTimeoutMs,
    pollMs: options.pollMs,
    staleMs: options.staleMs,
  });

  if (useMemo) {
    prepared.set(memoKey, preparation);
    preparation.catch(() => {
      if (prepared.get(memoKey) === preparation) prepared.delete(memoKey);
    });
  }
  return preparation;
}
