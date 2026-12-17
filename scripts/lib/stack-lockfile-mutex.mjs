// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
//
// Cross-process mkdir mutex over the mirror-sync lockfile window, shared by
// scripts/start-stack.mjs and its tests. The bash twin in
// scripts/start-stack.sh uses the same directory names and pid files, so the
// two launchers exclude each other and either can take over a lock left by a
// killed run.
//
// Kept in its own module (instead of top-level functions in start-stack.mjs)
// so the tests can exercise the real takeover logic directly: importing the
// launcher runs it.

import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// One threshold for both launchers. Bash cannot express sub-minute ages
// portably (`find -mmin` has minute granularity), so the shared fallback is one
// minute; it only applies to a directory with no pid file, i.e. a creator that
// died between mkdir and the pid write. A recorded owner is decided by pid
// liveness instead.
export const LOCKFILE_MUTEX_STALE_MS = 60_000;

function pidIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to another user; only ESRCH
    // (or another error that is not EPERM) proves it is gone.
    return error?.code === "EPERM";
  }
}

// True when the mkdir lock at `dir` is abandoned. A directory that no longer
// exists is NOT stale: its owner may be about to re-create it, and treating
// ENOENT as stale let a waiter inside .reclaim delete a fresh live lock that
// landed between its re-check and the rmSync.
export function lockfileMutexIsStale(dir) {
  try {
    const pid = Number.parseInt(readFileSync(join(dir, "pid"), "utf8"), 10);
    if (Number.isInteger(pid) && pid > 0) return !pidIsAlive(pid);
  } catch {
    // No pid file yet: its creator may be between mkdir and the write.
  }
  try {
    return Date.now() - statSync(dir).mtimeMs > LOCKFILE_MUTEX_STALE_MS;
  } catch (error) {
    return error?.code !== "ENOENT";
  }
}

export function tryBreakStaleLockfileMutex(dir) {
  const reclaim = `${dir}.reclaim`;
  try {
    mkdirSync(reclaim);
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    try {
      // Another breaker may be slow or wedged. Judge it by its recorded pid
      // rather than its age, so a live holder is never evicted while a dead
      // one is cleared immediately.
      if (lockfileMutexIsStale(reclaim)) rmSync(reclaim, { recursive: true, force: true });
    } catch {
      // Already gone.
    }
    return false;
  }
  try {
    writeFileSync(join(reclaim, "pid"), String(process.pid));
    // Re-check inside .reclaim so a waiter that raced past the outer check
    // cannot delete a fresh lock just created by the winner.
    if (!lockfileMutexIsStale(dir)) return false;
    rmSync(dir, { recursive: true, force: true });
    return true;
  } finally {
    rmSync(reclaim, { recursive: true, force: true });
  }
}

export async function acquireLockfileMutex(dir, {
  timeoutMs = Number(process.env.SCIENCE_STACK_LOCK_TIMEOUT_SECONDS || 900) * 1000,
  retryDelayMs = 500,
  onTimeout = (message) => { throw new Error(message); },
} = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      mkdirSync(dir);
      writeFileSync(join(dir, "pid"), String(process.pid));
      return;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
    if (lockfileMutexIsStale(dir) && tryBreakStaleLockfileMutex(dir)) {
      continue;
    }
    if (Date.now() > deadline) {
      onTimeout(`timed out waiting for another stack to finish syncing against ${dir}`);
      return;
    }
    await delay(retryDelayMs);
  }
}

export function releaseLockfileMutex(dir) {
  try {
    if (readFileSync(join(dir, "pid"), "utf8").trim() === String(process.pid)) {
      rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    // Already gone: nothing to release.
  }
}
