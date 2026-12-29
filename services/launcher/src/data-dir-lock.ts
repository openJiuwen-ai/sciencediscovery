// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

/**
 * Exclusive OS-owned lock for one ScienceDiscovery dataDir.
 *
 * Mirrors scripts/lib/data-dir-lock.mjs so the packaged launcher `serve` and
 * the start-stack launchers exclude each other. The lock is an OS endpoint
 * (Unix domain socket on POSIX, named pipe on Windows), released by the kernel
 * when the owning process exits, including after SIGKILL/power loss. Stale
 * Unix socket files are detected by probing before reclaiming.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const LOCK_FILE_NAME = ".sciencediscovery-stack.lock";
// sun_path is 108 bytes including the NUL terminator on macOS/Linux.
const MAX_UNIX_SOCKET_PATH_BYTES = 100;
const RECLAIM_STALE_MS = 60_000;

export class DataDirLockedError extends Error {
  readonly code = "DATA_DIR_LOCKED";
  readonly dataDir: string;
  readonly lockPath: string;

  constructor(dataDir: string, lockPath: string) {
    super(
      `ScienceDiscovery dataDir is already in use (dataDir lock busy): ${dataDir} is locked by another running ScienceDiscovery stack. `
      + "Stop the other stack first or use a different data directory.",
    );
    this.name = "DataDirLockedError";
    this.dataDir = dataDir;
    this.lockPath = lockPath;
  }
}

export interface DataDirLock {
  dataDir: string;
  lockPath: string;
  kind: "unix" | "pipe";
  release(): Promise<void>;
  releaseSync(): void;
}

interface LockInfo {
  kind: "unix" | "pipe";
  endpoint: string;
  canonical: string;
}

function canonicalDataDir(dataDir: string): string {
  const absolute = resolve(dataDir);
  mkdirSync(absolute, { recursive: true });
  try {
    return typeof realpathSync.native === "function" ? realpathSync.native(absolute) : realpathSync(absolute);
  } catch {
    return absolute;
  }
}

export function lockEndpointForDataDir(dataDir: string): LockInfo {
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

function listenExclusive(endpoint: string): Promise<Server> {
  return new Promise((resolveListen, rejectListen) => {
    const server = createServer((socket: Socket) => {
      socket.on("error", () => {});
      socket.end();
    });
    const onError = (error: Error) => {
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

function probeEndpoint(endpoint: string): Promise<"live" | "stale"> {
  return new Promise((resolveProbe) => {
    const socket = createConnection(endpoint);
    let settled = false;
    const finish = (state: "live" | "stale") => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolveProbe(state);
    };
    socket.setTimeout(1000, () => finish("live"));
    socket.once("connect", () => finish("live"));
    socket.once("error", (error: NodeJS.ErrnoException) => {
      if (error?.code === "ECONNREFUSED" || error?.code === "ENOENT") finish("stale");
      // Unknown errors fail closed instead of stealing a possibly live lock.
      else finish("live");
    });
  });
}

function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function reclaimGuardIsStale(dir: string): boolean {
  try {
    const pid = Number.parseInt(readFileSync(join(dir, "pid"), "utf8"), 10);
    if (Number.isInteger(pid) && pid > 0) return !pidIsAlive(pid);
  } catch {
    // Creator may be between mkdir and writing its pid.
  }
  try {
    return Date.now() - statSync(dir).mtimeMs > RECLAIM_STALE_MS;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code !== "ENOENT";
  }
}

function tryAcquireReclaimGuard(endpoint: string): boolean {
  const dir = `${endpoint}.reclaim`;
  try {
    mkdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") return false;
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

function releaseReclaimGuard(endpoint: string): void {
  const dir = `${endpoint}.reclaim`;
  try {
    if (readFileSync(join(dir, "pid"), "utf8").trim() === String(process.pid)) {
      rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    // Already gone.
  }
}

function lockedHandle(info: LockInfo, server: Server): DataDirLock {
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
      await new Promise<void>((resolveClose) => {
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

export async function acquireDataDirLock(
  dataDir: string,
  { reclaimWaitMs = 50, maxAttempts = 8 }: { reclaimWaitMs?: number; maxAttempts?: number } = {},
): Promise<DataDirLock> {
  const info = lockEndpointForDataDir(dataDir);
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      const server = await listenExclusive(info.endpoint);
      return lockedHandle(info, server);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EADDRINUSE") throw error;
      {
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
            if ((inner as NodeJS.ErrnoException)?.code === "EADDRINUSE") {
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
  }
  throw new DataDirLockedError(info.canonical, info.endpoint);
}
