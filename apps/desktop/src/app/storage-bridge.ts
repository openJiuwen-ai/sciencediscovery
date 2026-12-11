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
 * Shell bridge: storage locations and "open in the OS file manager" (#2134).
 *
 * The Electron preload installs `window.sdShell.storage`:
 *
 *   info()                          → { available, dataDir, logsDir }
 *   open(kind: "data" | "logs")     → { ok, missing?, reason? }
 *   revealSessionWorkspace(p, s)    → { ok, missing?, reason? }
 *
 * The renderer never receives or sends a path: the two `open` calls name a
 * kind or the ids of a session, and the main process derives and validates the
 * directory itself. The information it does show (`dataDir`, `logsDir`) comes
 * only from `info()`, so a directory that is never configured says "unknown"
 * instead of being guessed from the browser's location.
 *
 * In a plain browser there is no bridge at all — `storageShellBridge()` returns
 * null, the settings pane renders unknown/unavailable and the session menu
 * entry is disabled, and neither calls IPC. No Electron import: the app keeps
 * running outside the shell.
 */

/** What the shell says about where its files live. `dataDir` is null when the
 *  shell has no configured data directory (a half-finished wizard), which is a
 *  state to show, not an error. */
export interface StorageInfo {
  available: boolean;
  dataDir: string | null;
  logsDir: string | null;
}

/** The only two directories the settings pane can ask to open. */
export type StorageTarget = "data" | "logs";

/** The main process answers rather than throwing: `missing` means the
 *  directory no longer exists, `reason` names any other refusal. */
export interface StorageOpenResult {
  ok: boolean;
  missing?: boolean;
  reason?: string;
}

export interface StorageShellBridge {
  info: () => Promise<StorageInfo>;
  open: (target: StorageTarget) => Promise<StorageOpenResult>;
  revealSessionWorkspace: (projectId: string, sessionId: string) => Promise<StorageOpenResult>;
}

/** The storage bridge, or null when the app is not running inside a shell (or
 *  the shell's preload predates #2134). */
export function storageShellBridge(): StorageShellBridge | null {
  if (typeof window === "undefined") return null;
  const shell = (window as typeof window & { sdShell?: { storage?: StorageShellBridge } }).sdShell;
  const bridge = shell?.storage;
  if (!bridge
    || typeof bridge.info !== "function"
    || typeof bridge.open !== "function"
    || typeof bridge.revealSessionWorkspace !== "function") return null;
  return bridge;
}
