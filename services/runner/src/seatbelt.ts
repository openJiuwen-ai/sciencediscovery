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
  /** The sole permitted outbound endpoint. Omit for an offline sandbox. */
  proxyPort?: number;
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
  const networkRules = options.proxyPort === undefined ? "" : `
  (allow network-outbound (remote ip "localhost:${options.proxyPort}"))`;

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
  (subpath "/System")
  (subpath "/usr")
  (subpath "/bin")
  (subpath "/sbin")
  (subpath "/Library")
  (subpath "/opt/homebrew")
  (subpath "/usr/local")
  (subpath "/private/etc")
  (literal "/dev/null")
  (literal "/dev/random")
  (literal "/dev/urandom"))
${pathRules("file-read*", [...readPaths, ...writePaths])}
(allow file-write* (literal "/dev/null"))
${pathRules("file-write*", writePaths)}${shimsCacheRules}
${networkRules}
`;
}

export interface WorkspacePathMapping {
  hostCwd: string;
  logicalCwd: string;
  toHostPath(logicalPath: string): string;
  toLogicalPath(hostPath: string): string;
}

function descendant(root: string, path: string): string | undefined {
  const result = relative(root, path);
  if (result === "") return "";
  if (result === ".." || result.startsWith(`..${sep}`)) return undefined;
  return result;
}

/** Translate the stable `/workspace` API path to the real macOS host path. */
export function seatbeltWorkspaceMapping(
  workspaceRoot: string,
  readOnlyWorkspaceRoot: string | undefined,
  logicalCwd: string,
): WorkspacePathMapping {
  const logicalRoot = readOnlyWorkspaceRoot && descendant(readOnlyWorkspaceRoot, workspaceRoot) !== undefined
    ? readOnlyWorkspaceRoot
    : workspaceRoot;
  const relativeCwd = logicalCwd === "/workspace" ? "" : logicalCwd.slice("/workspace/".length);
  const hostCwd = resolve(logicalRoot, relativeCwd);
  return {
    hostCwd,
    logicalCwd,
    toHostPath(logicalPath: string): string {
      if (logicalPath === "/workspace") return logicalRoot;
      if (logicalPath.startsWith("/workspace/")) return resolve(logicalRoot, logicalPath.slice(11));
      return logicalPath;
    },
    toLogicalPath(hostPath: string): string {
      const relativePath = descendant(logicalRoot, resolve(hostPath));
      if (relativePath === undefined) return logicalCwd;
      return relativePath ? `/workspace/${relativePath.split(sep).join("/")}` : "/workspace";
    },
  };
}

/**
 * Bash prelude that makes `pwd` report — and `cd` accept — the stable
 * `/workspace` path.
 *
 * Seatbelt cannot mount a workspace at `/workspace`, so the shell really runs
 * in the host directory. Commands that print or compare their cwd (`pwd -P`)
 * would otherwise disagree with the path the API and the agent were told
 * about; and a model-generated `cd /workspace` — the Linux/bubblewrap
 * convention the prompt suggests — would fail against a path that does not
 * exist on the host. The shim keeps `pwd` translating host paths back to
 * `/workspace` and rewrites a `cd /workspace...` argument to the host root,
 * leaving every other `cd` untouched — including a bare `cd`, which still
 * goes to `$HOME`.
 *
 * Path arguments are rebuilt from the same single-quoted `root` the `pwd`
 * half uses: single quotes disable command substitution and every other
 * expansion, so a host root containing backticks or backslashes cannot
 * break out of the generated prelude. Dot segments after the prefix are
 * normalized the way the kernel would resolve them — under the bubblewrap
 * convention `/workspace/..` is `/` and `/workspace/../x` is `/x`, not the
 * host parent of the workspace root — so the rewrite can never smuggle a
 * path that escapes to the host directory holding the workspace.
 */
export function seatbeltPwdShim(hostRoot: string): string {
  const root = `'${hostRoot.replaceAll("'", "'\\''")}'`;
  return `pwd() { local __p; __p=$(builtin pwd "$@") || return; `
    + `case "$__p" in ${root}) __p=/workspace;; ${root}/*) __p=/workspace\${__p#${root}};; esac; `
    + `printf '%s\\n' "$__p"; }\n`
    + `cd() { local __a __s __seg __out __above; local -a __w=(); for __a in "$@"; do `
    + `case "$__a" in `
    + `/workspace) __w+=(${root});; `
    + `/workspace/*) __out=""; __above=0; __s=\${__a#/workspace}; `
    + `while [[ -n "\$__s" ]]; do __s=\${__s#/}; __seg=\${__s%%/*}; `
    + `if [[ "\$__seg" == ".." ]]; then `
    + `if [[ "\$__above" == 1 ]]; then `
    + `if [[ "\$__out" == /*/* ]]; then __out=\${__out%/*}; else __out=/; fi; `
    + `elif [[ -n "\$__out" ]]; then `
    + `if [[ "\$__out" == */* ]]; then __out=\${__out%/*}; else __out=""; fi; `
    + `else __above=1; __out=/; fi; `
    + `elif [[ -n "\$__seg" && "\$__seg" != "." ]]; then `
    + `if [[ -z "\$__out" ]]; then `
    + `if [[ "\$__above" == 1 ]]; then __out="/\$__seg"; else __out="\$__seg"; fi; `
    + `elif [[ "\$__out" == "/" ]]; then __out="/\$__seg"; `
    + `else __out="\$__out/\$__seg"; fi; fi; `
    + `if [[ "\$__s" == */* ]]; then __s=\${__s#*/}; else __s=""; fi; done; `
    // A normalization that leaves the prefix and re-enters it (e.g.
    // /workspace/../workspace or /workspace/sub/../../workspace/x) lands on
    // the logical name again; translate that back through the root so the
    // cd never targets a literal /workspace (F6).
    + `if [[ "\$__above" == 1 ]]; then `
    + `case "\$__out" in `
    + `/workspace) __w+=(${root});; `
    + `/workspace/*) __w+=(${root}/"\${__out#/workspace}");; `
    + `*) __w+=("\$__out");; esac; `
    + `elif [[ -z "\$__out" ]]; then __w+=(${root}); `
    + `else __w+=(${root}/"\$__out"); fi;; `
    + `*) __w+=("\$__a");; esac; done; `
    + `if [[ \${#__w[@]} -eq 0 ]]; then builtin cd; else builtin cd "\${__w[@]}"; fi; }\n`;
}
