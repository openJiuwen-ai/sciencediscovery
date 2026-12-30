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

import { realpath } from "node:fs/promises";
import { basename, dirname, relative, resolve, sep } from "node:path";

/**
 * OS trees where Seatbelt permits reading and executing system/toolchain
 * binaries. Single source of truth shared with `system-path.ts` so Seatbelt's
 * `PATH` never advertises a directory the profile refuses to execute.
 */
export const SEATBELT_EXECUTABLE_SUBPATHS = [
  "/System",
  "/usr",
  "/bin",
  "/sbin",
  "/Library",
  "/opt/homebrew",
  "/usr/local",
] as const;

export const SEATBELT_READ_SUBPATHS = [
  ...SEATBELT_EXECUTABLE_SUBPATHS,
  "/private/etc",
] as const;

/** Escape a value embedded in a Seatbelt Scheme string literal. */
export function seatbeltString(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

/**
 * Escape a value for the Seatbelt `(regex …)` operator. The operand is written
 * as a Scheme `#""` string, which passes backslashes through verbatim to ICU,
 * so only the characters that carry regular-expression meaning are escaped and
 * no second escaping pass is applied on top.
 */
export function seatbeltRegex(value: string): string {
  return `#"${value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&").replaceAll('"', '\\"')}"`;
}

export async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    // A result file may not exist yet. Resolve the nearest existing parent and
    // append the missing suffix so Seatbelt still sees the kernel's real path.
    const parent = dirname(path);
    if (parent === path) return resolve(path);
    return resolve(await canonicalPath(parent), path.slice(parent.length + 1));
  }
}

/**
 * The Xcode command line shims — `/usr/bin/python3`, `git`, `make`, `xcrun` —
 * keep a small developer-directory cache under the per-user temp directory.
 * They locate that directory with `confstr(_CS_DARWIN_USER_TEMP_DIR)`, which is
 * why honouring `TMPDIR` is not enough: an overridden `TMPDIR` still leaves the
 * shims writing to the `confstr` path.
 */
export interface ShimsCachePaths {
  /** The `confstr` directory, already canonicalised for Seatbelt matching. */
  directory: string;
  /** Cache file the shims rename into place. */
  file: string;
}

/** Cache file name the Xcode shims maintain inside their directory. */
const SHIMS_CACHE_FILE = "xcrun_db";

/**
 * Resolve the shim cache to the kernel's view of the path. `/var/folders` is a
 * symlink to `/private/var/folders`, and a Seatbelt rule naming the unresolved
 * form never matches, so canonicalisation is required rather than cosmetic.
 */
async function canonicalShimsCache(paths: ShimsCachePaths): Promise<ShimsCachePaths> {
  const directory = await canonicalPath(paths.directory);
  return { directory, file: resolve(directory, basename(paths.file)) };
}

/**
 * Locate the per-user temp directory the Xcode shims use. `confstr` is a C
 * library call, so the value comes from `getconf`; the shell fallback only
 * covers a `getconf` that is missing or silent, and an absent value simply
 * leaves the shim cache ungranted — the sandbox then behaves as it did before
 * #1799 rather than failing to build.
 */
export async function shimsCacheFromHost(
  darwinUserTempDir: string | undefined,
): Promise<ShimsCachePaths | undefined> {
  if (darwinUserTempDir === undefined || darwinUserTempDir.trim() === "") return undefined;
  return canonicalShimsCache({ directory: darwinUserTempDir.trim(), file: SHIMS_CACHE_FILE });
}

export interface SeatbeltProfileOptions {
  /** Host paths visible for reading (workspace, runtimes and packaged assets). */
  readPaths: string[];
  /**
   * Host directories granted through a D1 consent card. Each one is authorized
   * at BOTH the approved (literal) path and its canonical target, because
   * Seatbelt has no bind mount: bwrap shows the approved path by binding the
   * source there, so on macOS the sandbox has to be told about both names
   * separately. Without the literal entry, walking `/approved/link/file` needs
   * a lookup on `/approved/link` that the profile never granted, and the
   * documented "the sandbox sees the directory at the approved path" contract
   * silently fails. Without the canonical entry, a path whose own ancestors are
   * symlinks is not reachable at its resolved location.
   */
  directoryReadPaths?: string[];
  /** Host paths writable by the workload (normally workspace and its temp dir). */
  writePaths: string[];
  /**
   * The Xcode shim cache, granted narrowly. Both the read and the write rule
   * cover only the cache file and its temporary siblings: the rest of the
   * per-user temp directory stays unreadable and unwritable, because the shims
   * rename a `xcrun_db-XXXXXX` sibling over `xcrun_db` and that rename needs
   * write access to the *files* involved rather than to the directory.
   */
  shimsCache?: ShimsCachePaths;
  /** The sole permitted outbound proxy endpoint. Omit for an offline sandbox. */
  proxyPort?: number;
  /** Optional loopback port for the governed per-execution PTC bridge. */
  ptcPort?: number;
}

/**
 * Build a deny-by-default macOS Seatbelt profile.
 *
 * The process receives only the filesystem roots needed to execute system
 * tools plus the explicitly supplied workload paths. Network access is either
 * absent or limited to one runner-owned loopback proxy port.
 */
export async function buildSeatbeltProfile(options: SeatbeltProfileOptions): Promise<string> {
  // The granted host directories keep their approved spelling as well as the
  // canonical one; everything else keeps the historical canonical-only rule.
  const literalReads = options.directoryReadPaths ?? [];
  const readPaths = [...new Set([
    ...literalReads.map((path) => path.replace(/\/+/g, "/").replace(/\/$/, "") || "/"),
    ...await Promise.all(options.readPaths.map(canonicalPath)),
    ...await Promise.all(literalReads.map(canonicalPath)),
  ])];
  const writePaths = [...new Set(await Promise.all(options.writePaths.map(canonicalPath)))];
  const pathRules = (operation: "file-read*" | "file-write*", paths: string[]) => paths
    .map((path) => `  (allow ${operation} (subpath ${seatbeltString(path)}))`)
    .join("\n");
  // The shim cache is matched by file rather than by directory: granting the
  // whole per-user temp directory would let the workload write anywhere in it,
  // and the shims do not need that (#1799).
  //
  // Read only, deliberately. Measured with this profile and the cache deleted
  // first: `/usr/bin/python3` exits 0 whether or not the write rules are
  // present, so the write grant buys nothing the user can observe — it only
  // silences a warning that `stripShimCacheWarnings` already keeps away from
  // the model. What it does buy is a way for sandboxed code to leave bytes in a
  // per-user cache that unsandboxed Xcode tools of the same account read, which
  // is host state changing outside the sandbox's lifetime. Do not add the write
  // rules back as a "fix" for the remaining stderr line: that line is the
  // intended trade, and it is stripped from the model-facing result.
  const shimsCache = options.shimsCache
    ? await canonicalShimsCache(options.shimsCache)
    : undefined;
  const shimsCacheRules = shimsCache === undefined ? "" : `
(allow file-read* (literal ${seatbeltString(shimsCache.file)}))
(allow file-read* (regex ${seatbeltRegex(`${shimsCache.file}-`)}))`;
  const networkRules = [
    ...(options.proxyPort === undefined ? [] : [`  (allow network-outbound (remote ip "localhost:${options.proxyPort}"))`]),
    ...(options.ptcPort === undefined ? [] : [`  (allow network-outbound (remote ip "localhost:${options.ptcPort}"))`]),
  ].join("\n");

  return `(version 1)
(deny default)

; Runtime primitives needed by Python, R and non-interactive shell tools.
(allow process-exec process-fork process-info*)
(allow signal (target same-sandbox))
(allow sysctl-read)
(allow mach-lookup)
(allow ipc-posix-shm ipc-posix-sem)

; Metadata only (stat/readlink, never contents). The /usr/bin/python3 and git
; shims resolve the active developer directory through the /var/select symlink;
; without this they report "no developer tools" inside the sandbox.
(allow file-read-metadata)

; Stable operating-system and toolchain files. Workload-specific paths follow.
(allow file-read*
  (literal "/")
${SEATBELT_READ_SUBPATHS.map((subpath) => `  (subpath ${seatbeltString(subpath)})`).join("\n")}
  (literal "/dev/null")
  (literal "/dev/random")
  (literal "/dev/urandom"))
; The devices a command routinely needs, and no others under /dev. /dev/fd/N
; names a descriptor the process already holds, so reading it (process
; substitution, cat /dev/stdin) and writing it (> /dev/stdout, which only
; reaches the pipe the Runner already captures) add no access the workload did
; not have. /dev/stdin, /dev/stdout and /dev/stderr are links to /dev/fd/0..2,
; and Seatbelt matches the resolved path, so they need no rule of their own.
; /dev/zero is read-only. /dev/tty and every other device stay denied: a rule
; for the whole of /dev would also name the disks (#2280). The pattern is a
; Scheme #"..." literal rather than seatbeltRegex, which would escape the
; characters that make it a pattern.
(allow file-read* (literal "/dev/zero") (literal "/dev/fd") (regex #"^/dev/fd/[0-9]+$"))
${pathRules("file-read*", [...readPaths, ...writePaths])}
(allow file-write* (literal "/dev/null") (regex #"^/dev/fd/[0-9]+$"))
${pathRules("file-write*", writePaths)}${shimsCacheRules}
${networkRules}
`;
}

function descendant(root: string, path: string): string | undefined {
  const result = relative(root, path);
  if (result === "") return "";
  if (result === ".." || result.startsWith(`..${sep}`)) return undefined;
  return result;
}

/**
 * The host directory a Seatbelt execution starts in.
 *
 * Seatbelt performs no mounts, so there is no `/workspace` to chdir into: the
 * cwd the API names has to be resolved against the real workspace root. A
 * configured read-only parent is what the bubblewrap bind exposes as
 * `/workspace`, so it is the root a logical cwd resolves against (#2071).
 */
export function seatbeltHostCwd(
  workspaceRoot: string,
  readOnlyWorkspaceRoot: string | undefined,
  cwd: string,
): string {
  const root = readOnlyWorkspaceRoot && descendant(readOnlyWorkspaceRoot, workspaceRoot) !== undefined
    ? readOnlyWorkspaceRoot
    : workspaceRoot;
  if (cwd === "/workspace") return root;
  // A cwd that already names a host path (the Runner reports those since #2071)
  // is resolved as it is; `resolve` keeps an absolute path absolute.
  if (cwd.startsWith("/workspace/")) return resolve(root, cwd.slice("/workspace/".length));
  return resolve(root, cwd);
}
