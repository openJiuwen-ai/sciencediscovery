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
 * The one place an external Project folder is judged.
 *
 * A Project's workspace is the single writable root the agent gets, so a
 * directory chosen as an external workspace must be a real, writable
 * directory that is neither a system root nor the application's own data
 * directory. The renderer never decides any of this: it only asks the native
 * dialog for a candidate, and the server rejects or accepts it here.
 *
 * `externalRoot` is always stored as the resolved real path, so a later
 * rename, deletion or symlink swap is detected by comparing against it
 * instead of silently following the new target.
 */

import { access, realpath, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, parse as parsePath, resolve as resolvePath, sep } from "node:path";

export const EXTERNAL_WORKSPACE_INVALID = "EXTERNAL_WORKSPACE_INVALID";

export class ExternalWorkspaceError extends Error {
  readonly code = EXTERNAL_WORKSPACE_INVALID;
  readonly statusCode = 400 as const;
  constructor(message: string) {
    super(message);
    this.name = "ExternalWorkspaceError";
  }
}

/** Roots that must never become the one writable workspace the agent has. */
const SENSITIVE_ROOTS = [
  "/etc",
  "/proc",
  "/sys",
  "/dev",
  "/boot",
  "/private",
  "/System",
  "/Library",
  "/usr",
  "/bin",
  "/sbin",
];

/** Windows system roots, compared case-insensitively like the OS does. */
const SENSITIVE_WINDOWS_ROOTS = [
  "C:\\Windows",
  "C:\\Program Files",
  "C:\\Program Files (x86)",
  "C:\\ProgramData",
];

function isSameOrInside(path: string, parent: string, foldCase: boolean): boolean {
  const candidate = foldCase ? path.toLowerCase() : path;
  const root = foldCase ? parent.toLowerCase() : parent;
  return candidate === root || candidate.startsWith(`${root}${sep}`);
}

function isWindowsSensitive(path: string): boolean {
  return SENSITIVE_WINDOWS_ROOTS.some((root) => isSameOrInside(path, root, true));
}

/**
 * Why a *resolved* directory may not be an external workspace, or `undefined`
 * when it may. Reads only the path itself, never the directory's contents.
 */
export function externalWorkspaceRejection(
  resolved: string,
  dataDir: string,
  options: { home?: string } = {},
): string | undefined {
  if (parsePath(resolved).root === resolved) {
    return `cannot use a filesystem root (${resolved}) as an external workspace`;
  }
  const home = options.home ?? homedir();
  if (home && home !== parsePath(home).root && resolved === resolvePath(home)) {
    return "cannot use your home directory itself as an external workspace; choose a folder inside it";
  }
  for (const root of SENSITIVE_ROOTS) {
    if (isSameOrInside(resolved, root, false)) {
      return `cannot use ${root} (or a folder inside it) as an external workspace`;
    }
  }
  if (isWindowsSensitive(resolved)) {
    return `cannot use a system folder (${resolved}) as an external workspace`;
  }
  const data = resolvePath(dataDir);
  if (isSameOrInside(resolved, data, process.platform === "win32") || isSameOrInside(data, resolved, process.platform === "win32")) {
    return "cannot use the application data directory, a folder inside it, or a folder that contains it as an external workspace";
  }
  return undefined;
}

/**
 * Validate a candidate external workspace and return its canonical real path.
 * Throws `ExternalWorkspaceError` with a sentence a person can act on.
 */
export async function resolveExternalWorkspaceRoot(candidate: unknown, dataDir: string, options: { home?: string } = {}): Promise<string> {
  if (typeof candidate !== "string" || !candidate.trim()) {
    throw new ExternalWorkspaceError("Choose a folder to use as the external workspace");
  }
  const requested = candidate.trim();
  if (!isAbsolute(requested)) {
    throw new ExternalWorkspaceError("The external workspace must be an absolute folder path");
  }
  let resolved: string;
  try {
    resolved = await realpath(requested);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new ExternalWorkspaceError(`The folder ${requested} does not exist`);
    }
    throw new ExternalWorkspaceError(`The folder ${requested} cannot be resolved: ${error instanceof Error ? error.message : String(error)}`);
  }
  let info;
  try {
    info = await stat(resolved);
  } catch {
    throw new ExternalWorkspaceError(`The folder ${requested} does not exist`);
  }
  if (!info.isDirectory()) {
    throw new ExternalWorkspaceError(`${resolved} is a file, not a folder`);
  }
  const rejection = externalWorkspaceRejection(resolved, dataDir, options);
  if (rejection) throw new ExternalWorkspaceError(rejection[0]!.toUpperCase() + rejection.slice(1));
  try {
    await access(resolved, constants.W_OK);
  } catch {
    throw new ExternalWorkspaceError(`The folder ${resolved} is not writable`);
  }
  return resolved;
}

export interface ExternalWorkspaceStatus {
  externalRoot?: string;
  exists: boolean;
  reason?: string;
  writable: boolean;
}

/**
 * Current state of an already-registered external root. It never creates or
 * repairs the directory: a missing folder is reported so the UI can offer to
 * point the Project at another one.
 */
export async function externalWorkspaceStatus(root: string | undefined, dataDir: string): Promise<ExternalWorkspaceStatus> {
  if (!root) return { exists: false, reason: "No external folder is recorded for this Project", writable: false };
  let current: string;
  try {
    current = await realpath(root);
  } catch {
    return { exists: false, externalRoot: root, reason: `The external folder ${root} no longer exists or cannot be reached`, writable: false };
  }
  if (current !== root) {
    return { exists: false, externalRoot: root, reason: `The external folder ${root} no longer resolves to the folder that was selected`, writable: false };
  }
  try {
    if (!(await stat(current)).isDirectory()) {
      return { exists: false, externalRoot: root, reason: `${root} is no longer a folder`, writable: false };
    }
    await access(current, constants.W_OK);
  } catch {
    return { exists: true, externalRoot: root, reason: `The external folder ${root} is not writable`, writable: false };
  }
  const rejection = externalWorkspaceRejection(current, dataDir);
  if (rejection) return { exists: true, externalRoot: root, reason: rejection[0]!.toUpperCase() + rejection.slice(1), writable: false };
  return { exists: true, externalRoot: root, writable: true };
}
