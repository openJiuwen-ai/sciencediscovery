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
 * Local read-only context references (issue #2054).
 *
 * The Electron shell owns the dialogs, filesystem listing and file-manager
 * reveal behind the narrowed `window.sdShell.localContext` bridge. This module
 * holds the decisions the renderer makes around it: which bridge exists, how a
 * selected path becomes a `local_path` ComposerReference, how a second choice
 * merges without duplicates or exceeding the admission ceiling, and what the
 * reader is told when a referenced path is gone. It never imports Node fs.
 */

import { MAX_CONTEXT_REFERENCES } from "@sciencediscovery/schema";

import type { ComposerReference } from "../api/types.js";
import { TEXT } from "../text.js";

export const LOCAL_CONTEXT_REFERENCE_LIMIT = MAX_CONTEXT_REFERENCES;

export interface LocalContextEntry {
  kind: "file" | "directory";
  name: string;
  path: string;
  size?: number;
}

export interface LocalContextFolder {
  name: string;
  path: string;
}

export interface LocalContextPickFilesResult {
  canceled: boolean;
  files: LocalContextEntry[];
}

export interface LocalContextPickFolderResult {
  canceled: boolean;
  folder?: LocalContextFolder;
  message?: string;
  reason?: "invalid" | "missing" | "not-a-directory";
}

export interface LocalContextListFolderResult {
  entries?: LocalContextEntry[];
  message?: string;
  name?: string;
  ok: boolean;
  path?: string;
  reason?: "invalid" | "missing" | "not-authorized" | "not-a-directory" | "unreadable";
  truncated?: boolean;
}

export interface LocalContextRevealResult {
  message?: string;
  missing?: boolean;
  ok: boolean;
  reason?: "invalid" | "missing" | "not-authorized" | "unopenable";
}

export interface LocalContextBridge {
  listFolder(path: string): Promise<LocalContextListFolderResult>;
  pickFiles(): Promise<LocalContextPickFilesResult>;
  pickFolder(): Promise<LocalContextPickFolderResult>;
  reveal(path: string): Promise<LocalContextRevealResult>;
}

interface ShellLocalContextHost {
  sdShell?: {
    localContext?: Partial<LocalContextBridge>;
    platform?: string;
  };
}

/** The shell's local-context bridge, or undefined in a plain browser / an older
 *  shell. All four narrowed operations must exist before the menu offers it. */
export function localContextBridge(): LocalContextBridge | undefined {
  if (typeof window === "undefined") return undefined;
  const bridge = (window as unknown as ShellLocalContextHost).sdShell?.localContext;
  if (
    !bridge
    || typeof bridge.pickFiles !== "function"
    || typeof bridge.pickFolder !== "function"
    || typeof bridge.listFolder !== "function"
    || typeof bridge.reveal !== "function"
  ) return undefined;
  return bridge as LocalContextBridge;
}

/** The host platform reported by the preload ("win32", "darwin", "linux"). */
export function localContextPlatform(): string | undefined {
  if (typeof window === "undefined") return undefined;
  const platform = (window as unknown as ShellLocalContextHost).sdShell?.platform;
  return typeof platform === "string" ? platform : undefined;
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]+/u).filter((part) => part !== "");
  return parts.at(-1) ?? path;
}

/** Convert a main-process selection/listing entry into a persisted reference. */
export function toLocalPathReference(entry: Pick<LocalContextEntry, "kind" | "name" | "path">): ComposerReference | undefined {
  if (typeof entry.path !== "string" || entry.path.trim() === "" || entry.path.includes("\0")) return undefined;
  const label = typeof entry.name === "string" && entry.name.trim() !== "" ? entry.name.trim() : baseName(entry.path);
  return {
    id: entry.path,
    kind: "local_path",
    label,
    path: entry.path,
    pathKind: entry.kind === "directory" ? "directory" : "file",
  };
}

/**
 * Append selected references to the composer's list, keeping first-seen order,
 * dropping duplicates by absolute path, and capping at the message admission
 * limit. `overflow` is the count that did not fit so the caller can say so.
 */
export function mergeLocalReferences(
  current: readonly ComposerReference[],
  incoming: readonly ComposerReference[],
  limit = MAX_CONTEXT_REFERENCES,
): { overflow: number; references: ComposerReference[] } {
  const references: ComposerReference[] = [];
  const seen = new Set<string>();
  for (const reference of [...current, ...incoming]) {
    if (reference.kind !== "local_path") continue;
    const path = typeof reference.path === "string" && reference.path !== "" ? reference.path : reference.id;
    if (typeof path !== "string" || path === "" || seen.has(path)) continue;
    if (references.length >= limit) break;
    seen.add(path);
    const label = typeof reference.label === "string" && reference.label.trim() !== ""
      ? reference.label
      : baseName(path);
    references.push({
      ...reference,
      id: path,
      kind: "local_path",
      label,
      path,
      ...(reference.pathKind === "file" || reference.pathKind === "directory" ? { pathKind: reference.pathKind } : {}),
    });
  }
  const totalUnique = new Set<string>();
  for (const reference of [...current, ...incoming]) {
    if (reference.kind !== "local_path") continue;
    const path = typeof reference.path === "string" && reference.path !== "" ? reference.path : reference.id;
    if (typeof path === "string" && path !== "") totalUnique.add(path);
  }
  return { overflow: Math.max(0, totalUnique.size - references.length), references };
}

/**
 * Reveal one referenced path in the system file manager. A missing or refused
 * path is always named to the reader: a silent no-op would look like the press
 * did nothing.
 */
export async function revealLocalContext(
  bridge: LocalContextBridge | undefined,
  reference: Pick<ComposerReference, "id" | "label" | "path">,
  notify: (message: string, tone?: "error" | "info") => void,
): Promise<boolean> {
  if (!bridge) {
    notify(TEXT.localContext.noShell, "error");
    return false;
  }
  const path = reference.path ?? reference.id;
  const label = reference.label || baseName(path);
  try {
    const result = await bridge.reveal(path);
    if (result.ok) return true;
    if (result.missing || result.reason === "missing") {
      notify(TEXT.localContext.missing(label), "error");
      return false;
    }
    if (result.reason === "not-authorized") {
      notify(TEXT.localContext.notAuthorized, "error");
      return false;
    }
    if (result.reason === "invalid") {
      notify(TEXT.localContext.invalid, "error");
      return false;
    }
    notify(result.message ?? TEXT.localContext.unopenable, "error");
    return false;
  } catch {
    notify(TEXT.localContext.unopenable, "error");
    return false;
  }
}
