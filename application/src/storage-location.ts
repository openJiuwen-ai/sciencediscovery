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
 * Where a Session's workspace lives on disk, and whether a path is allowed to
 * leave the data dir (issue #2134).
 *
 * The shell is the only process that knows the data dir, and the renderer is
 * deliberately kept out of it: the storage IPC takes ids and a `"data"|"logs"`
 * kind, never a path (application/src/preload.ts). What still has to be proven
 * is that a path built here cannot point anywhere else — `shell.openPath` on a
 * wrong path is an arbitrary-directory opener.
 *
 * Two rules do that:
 *
 * 1. Every id is exactly one safe path segment. `/`, `\`, `.`, `..`, NUL,
 *    whitespace and any other punctuation are refused, so joining cannot climb
 *    out even before the containment check.
 * 2. The result must be the data dir itself or sit below it, compared with the
 *    repository's one containment helper (`isPathWithin` in
 *    wizard-data-dir.ts — the one #2054 also builds on). That helper folds
 *    `/` and `\`, drops trailing separators and compares case-insensitively,
 *    which is the right identity for both shipped platforms (win32 paths are
 *    case-insensitive; the macOS default volume is too). It does NOT normalize
 *    `..`, so traversal is refused here first — otherwise `/data/sd/../etc`
 *    would pass a literal prefix test.
 *
 * The join dialect follows the SHAPE of the data dir (`C:\…`/`\\server\…` use
 * path.win32, everything else path.posix) instead of the host's, so a Windows
 * data dir resolves identically on a Linux test runner and the packaged
 * Windows shell opens the same string it validated.
 */
import { posix, win32 } from "node:path";

import { isFullyQualifiedPath, isPathWithin } from "./wizard-data-dir.ts";
import { effectiveDataDir, type WizardState } from "./wizard-state.ts";

/** Longest accepted project/session id. Real ids are UUIDs or short slugs; the
 *  bound only stops a caller from feeding a path-length payload. */
export const MAX_STORAGE_ID_LENGTH = 128;

/** One safe id: starts alphanumeric, then alphanumerics plus `.`, `_`, `-`.
 *  Leading `.` is excluded with the first character class, which is also what
 *  keeps `.` and `..` out without a special case. */
const STORAGE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

/** True only for a string that can be used as exactly one path segment. */
export function isStorageId(value: unknown): value is string {
  return typeof value === "string"
    && value.length <= MAX_STORAGE_ID_LENGTH
    && STORAGE_ID.test(value);
}

/** True when any component of `path` is `.` or `..`. Both separators count:
 *  a POSIX host treats `\` as a filename character, but folding it here can
 *  only over-refuse, never let an escape through. */
function hasTraversalSegment(path: string): boolean {
  return path.split(/[\\/]+/u).some((segment) => segment === "." || segment === "..");
}

/** The path dialect a data dir is written in. Drive-letter and UNC shapes are
 *  win32 on every host; a POSIX root uses posix. `isFullyQualifiedPath` (also
 *  win32-dialect) accepts both shapes, so this only decides the separators. */
function joinInDataDirDialect(root: string, ...segments: string[]): string {
  const api = /^(?:[A-Za-z]:[\\/]|\\\\)/u.test(root) ? win32 : posix;
  return api.join(root, ...segments);
}

/**
 * Whether `target` is `dataDir` itself or a directory below it.
 *
 * Used as the last gate before `shell.openPath`/`showItemInFolder`, and by the
 * unit tests on hostile shapes. It deliberately accepts no relative path and
 * no `..` in either argument; a POSIX filesystem root (`/`) is refused as a
 * parent because its comparison key is empty (over-refusing is the safe side).
 */
export function isWithinDataDir(target: unknown, dataDir: unknown): boolean {
  if (typeof target !== "string" || typeof dataDir !== "string") return false;
  const child = target.trim();
  const parent = dataDir.trim();
  if (!child || !parent) return false;
  if (child.includes("\u0000") || parent.includes("\u0000")) return false;
  if (!isFullyQualifiedPath(child) || !isFullyQualifiedPath(parent)) return false;
  if (hasTraversalSegment(child) || hasTraversalSegment(parent)) return false;
  return isPathWithin(child, parent);
}

/** The payload of `sd-shell:storage-info`. `available` is true because the
 *  handler only exists inside the shell; a plain browser has no bridge. */
export interface StorageLocations {
  available: boolean;
  dataDir: string | null;
  logsDir: string | null;
}

/**
 * The directories the running stack actually uses.
 *
 * `dataDir` goes through `effectiveDataDir` — the same rule the stack spawn and
 * the uninstall dialog follow — so the `SCIENCE_DISCOVERY_DATA_DIR` override is
 * shown instead of the wizard's recorded value (the wizard returns null when the
 * env var is what configured the run). `logsDir` is the shell's own log folder,
 * resolved by the caller because it needs Electron's app paths.
 */
export function storageLocations(
  env: NodeJS.ProcessEnv,
  wizard: WizardState | null,
  logsDir: string | null,
): StorageLocations {
  return { available: true, dataDir: effectiveDataDir(env, wizard), logsDir };
}

/** Why a workspace path could not be resolved. Distinct values so the IPC can
 *  answer "no data dir configured" differently from a refused id. */
export type SessionWorkspaceRefusal =
  | "data-dir-missing"
  | "data-dir-invalid"
  | "invalid-id"
  | "outside-data-dir";

export type SessionWorkspaceResolution =
  | { ok: true; workspace: string }
  | { ok: false; reason: SessionWorkspaceRefusal };

/**
 * `<dataDir>/projects/<projectId>/sessions/<sessionId>/workspace` — the layout
 * services/api writes (`store.ts` workspacePath). Both ids are validated and
 * the result is checked for containment, so a caller cannot get a path that
 * `openPath` would use outside the configured data dir.
 *
 * The workspace directory may legitimately not exist yet (it is created on the
 * first write); existence is the caller's check, not this function's.
 */
export function resolveSessionWorkspace(
  dataDir: unknown,
  projectId: unknown,
  sessionId: unknown,
): SessionWorkspaceResolution {
  if (!isStorageId(projectId) || !isStorageId(sessionId)) return { ok: false, reason: "invalid-id" };
  if (typeof dataDir !== "string" || !dataDir.trim()) return { ok: false, reason: "data-dir-missing" };
  const root = dataDir.trim();
  if (!isFullyQualifiedPath(root) || hasTraversalSegment(root)) return { ok: false, reason: "data-dir-invalid" };
  const workspace = joinInDataDirDialect(root, "projects", projectId, "sessions", sessionId, "workspace");
  if (!isWithinDataDir(workspace, root)) return { ok: false, reason: "outside-data-dir" };
  return { ok: true, workspace };
}
