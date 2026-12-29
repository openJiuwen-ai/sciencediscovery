// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
//
// Exclusive OS-owned lock for one ScienceDiscovery dataDir.
//
// A second stack sharing the same dataDir is not a supported concurrent mode:
// concurrent launchers, API/Runner/HyperBot children and SQLite catalogs corrupt
// each other. The lock is an OS endpoint (Unix domain socket on POSIX, named
// pipe on Windows) so the kernel releases it as soon as the owning process
// exits, even after SIGKILL/power loss. A stale Unix socket file left by a
// crashed owner is detected by probing it before reclaiming it.
//
// The packaged launcher (services/launcher/src/data-dir-lock.ts) mirrors this
// endpoint scheme so serve and start-stack exclude each other.

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const LOCK_FILE_NAME = ".sciencediscovery-stack.lock";
// sun_path is 108 bytes including the NUL terminator on macOS/Linux.
const MAX_UNIX_SOCKET_PATH_BYTES = 100;
const RECLAIM_STALE_MS = 60_000;

export class DataDirLockedError extends Error {
  constructor(dataDir, lockPath) {
    super(
      `ScienceDiscovery dataDir is already in use (dataDir lock busy): ${dataDir} is locked by another running ScienceDiscovery stack. `
      + "Stop the other stack first or use a different data directory.",
    );
    this.name = "DataDirLockedError";
    this.code = "DATA_DIR_LOCKED";
    this.dataDir = dataDir;
    this.lockPath = lockPath;
  }
}

function canonicalDataDir(dataDir) {
  const absolute = resolve(dataDir);
  mkdirSync(absolute, { recursive: true });
  try {
    return typeof realpathSync.native === "function" ? realpathSync.native(absolute) : realpathSync(absolute);
  } catch {
    return absolute;
  }
}

export function lockEndpointForDataDir(dataDir) {
  const canonical = canonicalDataDir(dataDir);
  if (process.platform === "win32") {
    const key = createHash("sha256").update(canonical.toLowerCase()).digest("hex").slice(0, 40);
    return { kind: "pipe", endpoint: `\\\\.\\pipe\\sciencediscovery-stack-${key}`, canonical };
  }
  let endpoint = join(canonical, LOCK_FILE_NAME);
  if (Buffer.byteLength(endpoint) > MAX_UNIX_SOCKET_PATH_BYTES) {
    const key = createHash("sha256").update(canonical).digest("hex").slice(0, 40);
    endpoint = join("/tmp", `sciencediscovery-stack-${key}.lock`);
  }
  return { kind: "unix", endpoint, canonical };
}

function listenExclusive(endpoint) {
  return new Promise((resolveListen, rejectListen) => {
    const server = createServer((socket) => {
      socket.on("error", () => {});
      socket.end();
    });
    const onError = (error) => {
      server.removeListener("listening", onListening);
      rejectListen(error);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      server.on("error", () => {});
      resolveListen(server);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(endpoint);
  });
}

function probeEndpoint(endpoint) {
  return new Promise((resolveProbe) => {
    const socket = createConnection(endpoint);
    let settled = false;
    const finish = (state) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolveProbe(state);
    };
    socket.setTimeout(1000, () => finish("live"));
    socket.once("connect", () => finish("live"));
    socket.once("error", (error) => {
      if (error?.code === "ECONNREFUSED" || error?.code === "ENOENT") finish("stale");
      // Unknown errors fail closed instead of stealing a possibly live lock.
      else finish("live");
    });
  });
}

function pidIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function reclaimGuardIsStale(dir) {
  try {
    const pid = Number.parseInt(readFileSync(join(dir, "pid"), "utf8"), 10);
    if (Number.isInteger(pid) && pid > 0) return !pidIsAlive(pid);
  } catch {
    // Creator may be between mkdir and writing its pid.
  }
  try {
    return Date.now() - statSync(dir).mtimeMs > RECLAIM_STALE_MS;
  } catch (error) {
    return error?.code !== "ENOENT";
  }
}

function tryAcquireReclaimGuard(endpoint) {
  const dir = `${endpoint}.reclaim`;
  try {
    mkdirSync(dir);
  } catch (error) {
    if (error?.code !== "EEXIST") return false;
    if (reclaimGuardIsStale(dir)) {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* already gone */ }
    }
    return false;
  }
  try {
    writeFileSync(join(dir, "pid"), String(process.pid));
    return true;
  } catch {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* already gone */ }
    return false;
  }
}

function releaseReclaimGuard(endpoint) {
  const dir = `${endpoint}.reclaim`;
  try {
    if (readFileSync(join(dir, "pid"), "utf8").trim() === String(process.pid)) {
      rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    // Already gone.
  }
}

function lockedHandle(info, server) {
  let released = false;
  // Drop the pathname before closing the listener. Once unlinked, a contender
  // can bind a fresh socket immediately; this owner's deferred close callback
  // must never unlink that new socket. (Unlinking after awaiting close let the
  // old owner delete the next owner's live socket and admit a third stack.)
  const releaseSocketPath = () => {
    if (info.kind === "unix") {
      try { rmSync(info.endpoint, { force: true }); } catch { /* already gone */ }
    }
  };
  return {
    dataDir: info.canonical,
    lockPath: info.endpoint,
    kind: info.kind,
    async release() {
      if (released) return;
      released = true;
      releaseSocketPath();
      await new Promise((resolveClose) => {
        try { server.close(() => resolveClose()); } catch { resolveClose(); }
      });
    },
    releaseSync() {
      if (released) return;
      released = true;
      releaseSocketPath();
      try { server.close(); } catch { /* already closed */ }
    },
  };
}

export async function acquireDataDirLock(dataDir, { reclaimWaitMs = 50, maxAttempts = 8 } = {}) {
  const info = lockEndpointForDataDir(dataDir);
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      const server = await listenExclusive(info.endpoint);
      return lockedHandle(info, server);
    } catch (error) {
      if (error?.code !== "EADDRINUSE") throw error;
      if (info.kind === "pipe") {
        const state = await probeEndpoint(info.endpoint);
        if (state === "live") throw new DataDirLockedError(info.canonical, info.endpoint);
        await delay(reclaimWaitMs);
        continue;
      }
      const state = await probeEndpoint(info.endpoint);
      if (state === "live") throw new DataDirLockedError(info.canonical, info.endpoint);
      if (!tryAcquireReclaimGuard(info.endpoint)) {
        await delay(reclaimWaitMs);
        continue;
      }
      try {
        const recheck = await probeEndpoint(info.endpoint);
        if (recheck === "live") throw new DataDirLockedError(info.canonical, info.endpoint);
        rmSync(info.endpoint, { force: true });
        try {
          const server = await listenExclusive(info.endpoint);
          return lockedHandle(info, server);
        } catch (inner) {
          if (inner?.code === "EADDRINUSE") {
            await delay(reclaimWaitMs);
            continue;
          }
          throw inner;
        }
      } finally {
        releaseReclaimGuard(info.endpoint);
      }
    }
  }
  throw new DataDirLockedError(info.canonical, info.endpoint);
}

/** CLI holder used by scripts/start-stack.sh: acquire, print LOCKED, and hold
 *  until stdin closes (parent exit) or a signal arrives. */
async function runHolder(dataDir) {
  let lock;
  try {
    lock = await acquireDataDirLock(dataDir);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
  process.stdout.write(`LOCKED ${lock.lockPath}\n`);
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await lock.release();
    process.exit(0);
  };
  process.stdin.resume();
  process.stdin.on("end", () => { void stop(); });
  process.stdin.on("close", () => { void stop(); });
  process.on("SIGTERM", () => { void stop(); });
  process.on("SIGINT", () => { void stop(); });
}

function physicalPath(filePath) {
  const absolute = resolve(filePath);
  try {
    return typeof realpathSync.native === "function" ? realpathSync.native(absolute) : realpathSync(absolute);
  } catch {
    return absolute;
  }
}

// Node resolves import.meta.url through symlinks while process.argv[1] keeps
// the symlinked checkout path; compare physical paths so start-stack.sh still
// runs the CLI holder when invoked through a symlinked repository root.
const invokedDirectly = Boolean(process.argv[1])
  && physicalPath(fileURLToPath(import.meta.url)) === physicalPath(process.argv[1]);
if (invokedDirectly) {
  const dataDir = process.argv[2];
  if (!dataDir) {
    process.stderr.write("Usage: node scripts/lib/data-dir-lock.mjs <dataDir>\n");
    process.exit(2);
  }
  await runHolder(dataDir);
}
