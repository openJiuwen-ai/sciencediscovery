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
 * Local read-only context: the main-process side of the composer's
 * "Add context" menu.
 *
 * The renderer never receives Node fs and never supplies a path of its own
 * choosing to enumerate or reveal. A path enters this service only through the
 * native dialog, is resolved to its real path, and is remembered in a small
 * persisted registry so "open in file manager" still works for a reference
 * stored in an earlier conversation. Listing is bounded and non-recursive;
 * reveal reports a missing path explicitly rather than calling the shell with
 * a dead path.
 *
 * This registry only narrows the IPC surface. The sandbox-side read-only mount
 * authorization (realpath, sensitive roots, <=16 mounts, dedup) belongs to the
 * session mount chain and is deliberately not reimplemented here.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative, sep, win32 } from "node:path";

export const MAX_LOCAL_CONTEXT_FOLDER_ENTRIES = 500;
const REGISTRY_FILE = "local-context-paths.json";

export interface LocalContextFileEntry {
  kind: "file";
  name: string;
  path: string;
  size: number;
}

export interface LocalContextFolder {
  name: string;
  path: string;
}

export interface LocalContextPickFilesResult {
  canceled: boolean;
  files: LocalContextFileEntry[];
}

export interface LocalContextPickFolderResult {
  canceled: boolean;
  folder?: LocalContextFolder;
  reason?: "invalid" | "missing" | "not-a-directory";
  message?: string;
}

export interface LocalContextListFolderResult {
  entries?: LocalContextFileEntry[];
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

export interface LocalContextDialogResult {
  canceled: boolean;
  filePaths: string[];
}

export interface LocalContextDialog {
  showOpenDialog(window: unknown, options: { properties: string[] }): Promise<LocalContextDialogResult>;
}

export interface LocalContextServiceOptions {
  dialog: LocalContextDialog;
  getWindow: () => unknown;
  log?: (line: string) => void;
  registryDir: string;
  shell: { showItemInFolder(path: string): void };
}

/** A host path that is absolute on at least one supported desktop platform. */
export function validateLocalContextPath(value: unknown):
  | { ok: true; path: string }
  | { ok: false; reason: "invalid" | "not-absolute" | "nul" } {
  if (typeof value !== "string" || value.trim() === "") return { ok: false, reason: "invalid" };
  if (value.includes("\0")) return { ok: false, reason: "nul" };
  if (value.startsWith("file:")) return { ok: false, reason: "not-absolute" };
  if (!isAbsolute(value) && !win32.isAbsolute(value)) return { ok: false, reason: "not-absolute" };
  return { ok: true, path: value };
}

function pathIsInside(path: string, parent: string): boolean {
  const candidate = relative(parent, path);
  // A sibling named `..data.csv` is inside the folder: only an exact `..` or a
  // path beginning `../` (the platform separator) is outside.
  return candidate === ""
    || (candidate !== ".." && !candidate.startsWith(`..${sep}`) && !isAbsolute(candidate));
}

function registryFile(dir: string): string {
  return join(dir, REGISTRY_FILE);
}

function loadRegisteredPaths(dir: string): string[] {
  try {
    const parsed = JSON.parse(readFileSync(registryFile(dir), "utf8")) as { paths?: unknown };
    if (!Array.isArray(parsed.paths)) return [];
    return [...new Set(parsed.paths.flatMap((value) => {
      const valid = validateLocalContextPath(value);
      return valid.ok ? [valid.path] : [];
    }))];
  } catch {
    return [];
  }
}

function saveRegisteredPaths(dir: string, paths: readonly string[]): void {
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(registryFile(dir), JSON.stringify({ paths: [...paths], version: 1 }, null, 2), "utf8");
  } catch {
    // Persistence is best-effort; the in-memory registry still authorizes this
    // process's selections, and a restart only loses the reveal shortcut.
  }
}

export class LocalContextService {
  private readonly dialog: LocalContextDialog;
  private readonly getWindow: () => unknown;
  private readonly log: ((line: string) => void) | undefined;
  private readonly registryDir: string;
  private readonly shell: { showItemInFolder(path: string): void };
  private readonly registered: Set<string>;

  constructor(options: LocalContextServiceOptions) {
    this.dialog = options.dialog;
    this.getWindow = options.getWindow;
    this.log = options.log;
    this.registryDir = options.registryDir;
    this.shell = options.shell;
    this.registered = new Set(loadRegisteredPaths(options.registryDir));
  }

  private register(realPath: string): void {
    if (this.registered.has(realPath)) return;
    this.registered.add(realPath);
    saveRegisteredPaths(this.registryDir, [...this.registered]);
  }

  /** True for a selected path itself or any path inside a selected directory. */
  private isAuthorized(realPath: string): boolean {
    for (const root of this.registered) {
      if (root === realPath || pathIsInside(realPath, root)) return true;
    }
    return false;
  }

  async pickFiles(): Promise<LocalContextPickFilesResult> {
    const window = this.getWindow();
    if (!window) return { canceled: true, files: [] };
    const result = await this.dialog.showOpenDialog(window, { properties: ["openFile", "multiSelections"] });
    if (result.canceled || result.filePaths.length === 0) return { canceled: true, files: [] };
    const files: LocalContextFileEntry[] = [];
    for (const picked of result.filePaths) {
      try {
        const real = await realpath(picked);
        const info = await stat(real);
        if (!info.isFile()) continue;
        this.register(real);
        files.push({ kind: "file", name: basename(real), path: real, size: info.size });
      } catch {
        // A picked entry that vanished before the stat is skipped rather than
        // returning a chip whose path cannot be opened.
      }
    }
    return { canceled: false, files };
  }

  async pickFolder(): Promise<LocalContextPickFolderResult> {
    const window = this.getWindow();
    if (!window) return { canceled: true };
    const result = await this.dialog.showOpenDialog(window, { properties: ["openDirectory"] });
    const picked = result.canceled ? undefined : result.filePaths[0];
    if (!picked) return { canceled: true };
    const valid = validateLocalContextPath(picked);
    if (!valid.ok) return { canceled: false, reason: "invalid" };
    try {
      const real = await realpath(valid.path);
      const info = await stat(real);
      if (!info.isDirectory()) return { canceled: false, reason: "not-a-directory" };
      this.register(real);
      return { canceled: false, folder: { path: real, name: basename(real) } };
    } catch (error) {
      return { canceled: false, message: error instanceof Error ? error.message : String(error), reason: "missing" };
    }
  }

  /** List the direct regular files of a directory the user selected earlier. */
  async listFolder(target: unknown): Promise<LocalContextListFolderResult> {
    const valid = validateLocalContextPath(target);
    if (!valid.ok) return { ok: false, reason: "invalid" };
    let real: string;
    try {
      real = await realpath(valid.path);
    } catch {
      return { ok: false, reason: "missing" };
    }
    if (!this.isAuthorized(real)) return { ok: false, reason: "not-authorized" };
    try {
      const info = await stat(real);
      if (!info.isDirectory()) return { ok: false, reason: "not-a-directory" };
      const dirents = await readdir(real, { withFileTypes: true });
      // Direct regular files only: directories are not scanned recursively and
      // symlinks are not followed out of the selected tree.
      const names = dirents.filter((entry) => entry.isFile()).map((entry) => entry.name)
        .sort((left, right) => left.localeCompare(right));
      const truncated = names.length > MAX_LOCAL_CONTEXT_FOLDER_ENTRIES;
      const entries: LocalContextFileEntry[] = [];
      for (const name of names.slice(0, MAX_LOCAL_CONTEXT_FOLDER_ENTRIES)) {
        const path = join(real, name);
        try {
          const info = await stat(path);
          if (!info.isFile()) continue;
          entries.push({ kind: "file", name, path, size: info.size });
        } catch {
          // A file removed while the listing was being read is omitted.
        }
      }
      return { entries, name: basename(real), ok: true, path: real, ...(truncated ? { truncated: true } : {}) };
    } catch (error) {
      this.log?.(`local context folder unreadable: ${error instanceof Error ? error.message : String(error)}`);
      return { ok: false, message: error instanceof Error ? error.message : String(error), reason: "unreadable" };
    }
  }

  async reveal(target: unknown): Promise<LocalContextRevealResult> {
    const valid = validateLocalContextPath(target);
    if (!valid.ok) return { ok: false, missing: false, reason: "invalid" };
    let real: string;
    try {
      real = await realpath(valid.path);
    } catch {
      return { missing: true, ok: false, reason: "missing" };
    }
    if (!this.isAuthorized(real)) return { missing: false, ok: false, reason: "not-authorized" };
    try {
      this.shell.showItemInFolder(real);
      return { missing: false, ok: true };
    } catch (error) {
      return { message: error instanceof Error ? error.message : String(error), missing: false, ok: false, reason: "unopenable" };
    }
  }
}

export function createLocalContextService(options: LocalContextServiceOptions): LocalContextService {
  return new LocalContextService(options);
}
