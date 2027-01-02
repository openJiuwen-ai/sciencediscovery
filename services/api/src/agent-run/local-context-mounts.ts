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

import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import {
  containsDeniedDirectoryMountRoot,
  epochDirectoryMounts,
  homeContextPathDenial,
  isDeniedDirectoryMountRoot,
  isReservedSandboxMountPath,
  LOCAL_RUNNER_ID,
  MAX_PATH,
  type ComposerReference,
  type PermissionDirectoryMount,
  type PermissionEpoch,
} from "@sciencediscovery/schema";

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200e\u200f\u061c\u202a-\u202e\u2066-\u2069]/u;

function relativeSegments(path: string): string[] {
  return process.platform === "win32" ? path.split(/[\\/]/u) : path.split("/");
}

/**
 * Check a selected path against the same sandbox and sensitive-tree boundaries
 * the Runner enforces. The path is checked both as the user approved it and at
 * its canonical target, so a symlink whose target is denied cannot get past
 * the admission check and rely on the Runner alone to fail the run.
 */
function assertAllowedContextPath(path: string): void {
  if (isReservedSandboxMountPath(path)) {
    throw new Error(`Local context path collides with a sandbox-reserved path: ${path}`);
  }
  if (isDeniedDirectoryMountRoot(path)) {
    throw new Error(`Local context path is a sensitive root: ${path}`);
  }
  if (containsDeniedDirectoryMountRoot(path)) {
    throw new Error(`Local context path contains a sensitive root: ${path}`);
  }
  const homeDenial = homeContextPathDenial(homedir(), path);
  if (homeDenial) throw new Error(`Local context path is ${homeDenial}: ${path}`);
}

/**
 * Validate the local_path references on one message and turn them into the
 * read-only mounts added to the Session's Permission Epoch. Admission
 * (resolveComposerReferences) deliberately checks only the reference shape;
 * this is where the Session-level authorization runs, with the realpath,
 * sensitive-root, home exception and file-or-folder type checks.
 */
export async function localContextMountsFromReferences(
  references: readonly ComposerReference[],
): Promise<PermissionDirectoryMount[]> {
  const mounts: PermissionDirectoryMount[] = [];
  for (const reference of references) {
    if (reference.kind !== "local_path") continue;
    const requested = reference.path ?? reference.id;
    if (typeof requested !== "string" || requested.trim() === "") {
      throw new Error("Local context path is missing or malformed");
    }
    const raw = requested.trim();
    if (raw.length > MAX_PATH) throw new Error(`Local context path is longer than ${MAX_PATH} characters`);
    if (CONTROL_CHARACTERS.test(raw)) throw new Error("Local context path contains control characters");
    if (!isAbsolute(raw)) throw new Error("Local context path must be absolute");
    if (relativeSegments(raw).some((segment) => segment === "." || segment === "..")) {
      throw new Error(`Local context path has relative segments: ${raw}`);
    }
    if (reference.pathKind !== undefined && reference.pathKind !== "file" && reference.pathKind !== "directory") {
      throw new Error("Local context path kind must be file or directory");
    }
    assertAllowedContextPath(raw);
    const real = await realpath(raw).catch((error: NodeJS.ErrnoException) => {
      throw new Error(`Local context path does not exist: ${raw}${error.code === "ENOENT" ? "" : ` (${error.code})`}`);
    });
    assertAllowedContextPath(real);
    const info = await stat(real);
    const actualKind = info.isFile() ? "file" : info.isDirectory() ? "directory" : undefined;
    if (!actualKind) throw new Error(`Local context path is neither a file nor a folder: ${raw}`);
    if (reference.pathKind !== undefined && reference.pathKind !== actualKind) {
      throw new Error(`Local context path is not a ${reference.pathKind === "file" ? "file" : "folder"}: ${raw}`);
    }
    // Keep the approved spelling as the mount path: the Runner binds the
    // canonical target there, so a selected symlink still exists at the path
    // the session prompt shows. The Runner re-validates both spellings.
    mounts.push({ kind: actualKind, path: raw });
  }
  return mounts;
}

/**
 * Read-only context mounts name paths on the user's own machine, so only the
 * local Runner may receive them. Remote Runners still receive D1 ticket mounts
 * (which have no `kind`), and the local Runner receives the epoch unchanged.
 */
export function permissionEpochForRunner(epoch: PermissionEpoch, runnerId: string): PermissionEpoch {
  if (runnerId === LOCAL_RUNNER_ID) return epoch;
  const mounts = epochDirectoryMounts(epoch);
  if (!mounts.some((mount) => mount.kind !== undefined)) return epoch;
  return {
    ...epoch,
    directoryMounts: mounts.filter((mount) => mount.kind === undefined),
  };
}
