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

import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { delimiter, posix } from "node:path";

/**
 * Core POSIX/BSD system directories on macOS, ordered ahead of third-party
 * entries so Homebrew or `/etc/paths.d` never silently shadows system binaries
 * (`python3`, `git`, `bash`, `curl`, etc.).
 */
export const MACOS_CORE_SYSTEM_PATHS = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"] as const;

/**
 * Well-known Homebrew prefixes on Apple Silicon and Intel Macs. Checked after
 * `/etc/paths` and `/etc/paths.d/*` because Homebrew is not always registered
 * in `/etc/paths.d`.
 */
export const MACOS_HOMEBREW_PATHS = [
  "/opt/homebrew/bin",
  "/opt/homebrew/sbin",
  "/usr/local/bin",
  "/usr/local/sbin",
] as const;

/** Linux sandbox default `PATH` entries (unchanged contract). */
export const LINUX_MINIMAL_SYSTEM_PATHS = ["/usr/bin", "/bin"] as const;

const MACOS_PATHS_FILE = "/etc/paths";
const MACOS_PATHS_DIR = "/etc/paths.d";

export interface PathDiscoveryOptions {
  /** Overrides `process.platform` for deterministic unit tests. */
  platform?: NodeJS.Platform;
  /** Only retain candidate directories inside these absolute path prefixes. */
  allowedSubpaths?: readonly string[];
  /** Reads a UTF-8 file; returns `undefined` if missing or unreadable. */
  readFile?: (filePath: string) => string | undefined;
  /** Lists filenames in a directory; returns `[]` if missing or unreadable. */
  readDir?: (dirPath: string) => readonly string[];
  /** Checks whether a candidate exists and is a directory (following symlinks). */
  isDirectory?: (dirPath: string) => boolean;
  /** Resolves symlinks for a candidate path; returns `undefined` on error. */
  realpath?: (dirPath: string) => string | undefined;
}

function defaultReadFile(filePath: string): string | undefined {
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

function defaultReadDir(dirPath: string): readonly string[] {
  try {
    return readdirSync(dirPath);
  } catch {
    return [];
  }
}

function defaultIsDirectory(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function defaultRealpath(dirPath: string): string | undefined {
  try {
    return realpathSync(dirPath);
  } catch {
    return undefined;
  }
}

function isWithinPrefix(candidate: string, prefix: string): boolean {
  const normalizedPrefix = posix.resolve(prefix);
  if (normalizedPrefix === "/") return candidate.startsWith("/");
  return candidate === normalizedPrefix || candidate.startsWith(`${normalizedPrefix}/`);
}

/**
 * Parse a `/etc/paths`-style file into clean, absolute, non-empty directory
 * entries. Relative entries, comments, empty lines, control characters, and
 * values containing `:` (which would split into extra `PATH` segments) are
 * ignored.
 */
export function parsePathsFile(contents: string): string[] {
  const entries: string[] = [];
  for (const rawLine of contents.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (!line.startsWith("/")) continue;
    if (line.includes(":") || /[\0-\x1f\x7f]/u.test(line)) continue;
    entries.push(posix.resolve(line));
  }
  return entries;
}

/**
 * Returns `true` when both `candidate` and (when resolvable) its real target
 * fall within one of `allowedSubpaths`. Checking the resolved target prevents
 * a symlink inside an allowed directory from pointing outside Seatbelt's read
 * scope.
 */
export function isPathWithinAllowedSubpaths(
  candidate: string,
  allowedSubpaths: readonly string[],
  resolveRealpath: (dirPath: string) => string | undefined = defaultRealpath,
): boolean {
  const normalized = posix.resolve(candidate);
  if (!allowedSubpaths.some((prefix) => isWithinPrefix(normalized, prefix))) {
    return false;
  }
  const real = resolveRealpath(normalized);
  if (real === undefined) return false;
  const normalizedReal = posix.resolve(real);
  return allowedSubpaths.some((prefix) => isWithinPrefix(normalizedReal, prefix));
}

/** Deduplicate non-empty `PATH` entries while preserving first-seen order. */
export function deduplicatePathEntries(entries: readonly (string | undefined)[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of entries) {
    if (!entry || seen.has(entry)) continue;
    seen.add(entry);
    result.push(entry);
  }
  return result;
}

/** Join non-empty `PATH` entries uniquely, preserving first-seen order. */
export function joinPathEntries(
  entries: readonly (string | undefined)[],
  sep: string = ":",
): string {
  return deduplicatePathEntries(entries).join(sep);
}

/**
 * Discover macOS system/installer/Homebrew directories beyond
 * `MACOS_CORE_SYSTEM_PATHS` without spawning a shell:
 * 1. `/etc/paths`
 * 2. `/etc/paths.d/*` (sorted lexicographically, matching `path_helper`)
 * 3. `MACOS_HOMEBREW_PATHS` (`/opt/homebrew/{bin,sbin}`, `/usr/local/{bin,sbin}`)
 *
 * Only existing directories are returned, optionally restricted to
 * `options.allowedSubpaths` (used by Seatbelt so `PATH` never widens or
 * contradicts the sandbox profile).
 */
export function readMacosExtraPathEntries(options: PathDiscoveryOptions = {}): string[] {
  const readFile = options.readFile ?? defaultReadFile;
  const readDir = options.readDir ?? defaultReadDir;
  const isDirectory = options.isDirectory ?? defaultIsDirectory;
  // When a caller injects a mock `isDirectory` without a mock `realpath`, do
  // not hit the host filesystem for symlink resolution of synthetic test paths.
  const resolveRealpath = options.realpath ?? (options.isDirectory ? (path) => path : defaultRealpath);

  const candidates: string[] = [];
  const mainPaths = readFile(MACOS_PATHS_FILE);
  if (mainPaths !== undefined) {
    candidates.push(...parsePathsFile(mainPaths));
  }
  const dropIns = [...readDir(MACOS_PATHS_DIR)]
    .filter((name) => name && !name.startsWith("."))
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  for (const name of dropIns) {
    const content = readFile(posix.join(MACOS_PATHS_DIR, name));
    if (content !== undefined) {
      candidates.push(...parsePathsFile(content));
    }
  }
  candidates.push(...MACOS_HOMEBREW_PATHS);

  const core = new Set<string>(MACOS_CORE_SYSTEM_PATHS);
  const filtered: string[] = [];
  for (const candidate of deduplicatePathEntries(candidates)) {
    if (core.has(candidate)) continue;
    if (!isDirectory(candidate)) continue;
    if (options.allowedSubpaths && !isPathWithinAllowedSubpaths(candidate, options.allowedSubpaths, resolveRealpath)) {
      continue;
    }
    filtered.push(candidate);
  }
  return filtered;
}

/**
 * Whether discovery should inspect the filesystem for macOS directories.
 * Skipped on non-darwin hosts unless a unit test injects `isDirectory`, so
 * Linux CI never leaks host `/usr/local/bin` into Seatbelt unit-test results.
 */
export function shouldDiscoverMacosPaths(options: PathDiscoveryOptions = {}): boolean {
  const platform = options.platform ?? process.platform;
  return platform === "darwin" || options.isDirectory !== undefined;
}

/**
 * `PATH` entries for one-time direct execution (`executeDirectShell`).
 *
 * On macOS, keeps core system directories first so bare `python3`/`git`/`bash`
 * remain predictable, then appends existing `/etc/paths`, `/etc/paths.d/*`,
 * and Homebrew directories without Seatbelt filtering (the host command is
 * already user-authorized and unrestricted). On other platforms, keeps the
 * minimal `/usr/bin:/bin` contract.
 */
export function directShellPathEntries(options: PathDiscoveryOptions = {}): readonly string[] {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") {
    return LINUX_MINIMAL_SYSTEM_PATHS;
  }
  return deduplicatePathEntries([
    ...MACOS_CORE_SYSTEM_PATHS,
    ...readMacosExtraPathEntries(options),
  ]);
}

/**
 * `PATH` entries for global unsandboxed host execution (`executeHostShell`).
 *
 * Preserves the caller's inherited `PATH` order (including terminal or
 * login-shell entries such as `~/.local/bin`, `~/.cargo/bin`, `nvm`, `mise`)
 * and on macOS appends any missing core system, `/etc/paths*`, and Homebrew
 * directories so standalone macOS `.app` or `launchd` Runners still resolve
 * system and Homebrew CLIs by name.
 */
export function hostShellPathEntries(
  existingPath: string | undefined,
  options: PathDiscoveryOptions = {},
): readonly string[] {
  const platform = options.platform ?? process.platform;
  const sep = platform === "win32" ? ";" : delimiter;
  const inherited = (existingPath ?? "").split(sep).filter(Boolean);
  if (platform !== "darwin") {
    return inherited;
  }
  return deduplicatePathEntries([
    ...inherited,
    ...MACOS_CORE_SYSTEM_PATHS,
    ...readMacosExtraPathEntries(options),
  ]);
}
