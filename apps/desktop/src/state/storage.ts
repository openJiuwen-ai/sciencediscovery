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
 * Browser-side storage, tolerating a storage that refuses to work.
 *
 * Private windows and a full quota both make `localStorage` throw rather than
 * return null. That must degrade to "the setting did not stick", never to a
 * blank screen, so every access goes through here.
 */

export interface ReadableStorage {
  getItem(key: string): string | null;
  removeItem?(key: string): void;
  setItem(key: string, value: string): void;
}

const LEGACY_PREFIX = "science-agent";
const CURRENT_PREFIX = "sciencediscovery";

/**
 * The token key is not this app's to choose: `test/e2e-auth.ts` hardcodes it,
 * and the Electron shell injects the credential through the same fragment. It
 * is also the one key shared with the legacy browser client, which is what lets a user move
 * between the two front ends on the same origin without signing in twice.
 */
export const TOKEN_STORAGE_KEY = `${CURRENT_PREFIX}-token`;

/** Everything else this app stores is namespaced separately, so a future shape
 *  change cannot collide with a key the legacy browser client already owns. */

export const RIGHT_PANEL_STORAGE_KEY = `${CURRENT_PREFIX}-desktop:right-panel`;
/** Whether the task column is open ("1") or folded away ("0"). Unlike the
 *  panel, which starts closed, this starts open: folding it is a request for
 *  more room, so only an explicit "0" hides the column on the next start
 *  (#1291). */
export const SIDEBAR_STORAGE_KEY = `${CURRENT_PREFIX}-desktop:sidebar`;
/** The interface language picked in 设置 › 通用. Namespaced rather than shared
 *  with the legacy browser client: the two front ends may be read on the same origin, and a
 *  choice made here should not reword the other one without being asked. */
export const LOCALE_STORAGE_KEY = `${CURRENT_PREFIX}-desktop:locale`;
/** How wide the user dragged the workspace panel, in CSS pixels. */
export const PANEL_WIDTH_STORAGE_KEY = `${CURRENT_PREFIX}-desktop:panel-width`;
/** How wide the user dragged the task column, in CSS pixels. Read by
 *  `use-sidebar-width.ts`; unlike the panel's key, this one has a default the
 *  first render falls back to when it is absent. */
export const SIDEBAR_WIDTH_STORAGE_KEY = `${CURRENT_PREFIX}-desktop:sidebar-width`;
/** The workspace directory recorded in the first-run wizard. This is a note to
 *  self, not a setting: the live data directory is fixed by the launcher, so
 *  writing this never moves existing data. */
export const DATA_DIR_STORAGE_KEY = `${CURRENT_PREFIX}-desktop:data-dir`;
/** Set once the first-run guide has been read or skipped. It stays set after
 *  the guide is replayed from 设置, so a replay that is abandoned half-way does
 *  not bring it back on the next start. */
export const GUIDE_STORAGE_KEY = `${CURRENT_PREFIX}-desktop:guide`;
/** The permission mode new conversations start in (#1204). Unlike the guide flag,
 *  this is a live preference: the shell writes it on every selection and reads it
 *  when a conversation is created, including after a restart. */
export const APPROVAL_MODE_STORAGE_KEY = `${CURRENT_PREFIX}-desktop:approval-mode`;

/** The type size the full-screen reader uses for Markdown and plain text, in
 *  CSS pixels. It is a preference of the person reading, not of a document, so
 *  it is written once and read on every reader that opens afterwards. */
export const READER_FONT_STORAGE_KEY = `${CURRENT_PREFIX}-desktop:reader-font`;

/** The model the user last picked, so a conversation created after a restart starts
 *  from it (#1205). Only an explicit pick writes it. */
export const REMEMBERED_MODEL_STORAGE_KEY = `${CURRENT_PREFIX}-desktop:last-model`;
/** A developer switch, not a preference: "1" turns on the front end's chat-turn
 *  timing records (`app/chat-timing.ts`). Unset by default, like the service's
 *  own `SCIENCE_AGENT_TRACE_CHAT_TIMING`. */
export const CHAT_TIMING_STORAGE_KEY = `${CURRENT_PREFIX}-desktop:chat-timing`;

/** The Project the last conversation was in, so a conversation created after a
 *  restart starts there (#2267). The inbox id is stored when the user chose
 *  无项目, which is a choice; the key being absent means no choice was made. */
export const LAST_PROJECT_STORAGE_KEY = `${CURRENT_PREFIX}-desktop:last-project`;

function safeRead(storage: ReadableStorage, key: string): string | null {
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function safeWrite(storage: ReadableStorage, key: string, value: string): void {
  try {
    storage.setItem(key, value);
  } catch {
    // A rejected write means the preference is ephemeral, not that the app is broken.
  }
}

/**
 * Read a key that was renamed from the `science-agent` prefix, importing the
 * old value once. Only the token has a legacy spelling; it is the one that
 * existed before the rename.
 */
export function readRenamedStorageItem(storage: ReadableStorage, key: string): string | null {
  const current = safeRead(storage, key);
  if (current !== null) return current;
  if (!key.startsWith(`${CURRENT_PREFIX}-`)) return null;
  const legacy = `${LEGACY_PREFIX}${key.slice(CURRENT_PREFIX.length)}`;
  const value = safeRead(storage, legacy);
  if (value === null) return null;
  safeWrite(storage, key, value);
  try {
    storage.removeItem?.(legacy);
  } catch {
    // Keeping the stale key is harmless; it is never read again once the new one exists.
  }
  return value;
}

export function readStoredText(storage: ReadableStorage, key: string): string | null {
  return readRenamedStorageItem(storage, key);
}

export function writeStoredText(storage: ReadableStorage, key: string, value: string): void {
  safeWrite(storage, key, value);
}

export function readStoredFlag(storage: ReadableStorage, key: string): boolean {
  return safeRead(storage, key) === "1";
}

/** A flag whose default is on: only an explicit "0" turns it off, so a first
 *  run, a cleared store, or a storage that refuses to answer all keep it on. */
export function readStoredFlagOnByDefault(storage: ReadableStorage, key: string): boolean {
  return safeRead(storage, key) !== "0";
}

export function writeStoredFlag(storage: ReadableStorage, key: string, value: boolean): void {
  safeWrite(storage, key, value ? "1" : "0");
}

/** Read a JSON-valued preference, falling back when it is absent or damaged. */
export function readStoredJson<T>(storage: ReadableStorage, key: string, fallback: T): T {
  const raw = safeRead(storage, key);
  if (raw === null) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function writeStoredJson(storage: ReadableStorage, key: string, value: unknown): void {
  safeWrite(storage, key, JSON.stringify(value));
}
