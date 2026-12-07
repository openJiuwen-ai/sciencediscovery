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
 * The text a composer surface was holding, kept by the shell rather than by
 * the component.
 *
 * A composer is mounted per surface (an open Session, or one draft page), and
 * switching surfaces unmounts it. The component's own `useState` therefore
 * cannot outlive the switch: a sentence written in one Session and left for
 * another has to live somewhere the next mount can read. This store is that
 * somewhere — in memory for the life of the window, and in `localStorage` so a
 * reload does not take it either.
 *
 * The store is keyed by the same identity the shell gives the page:
 * `landingKey(state)` — a Session id, or `draft-<epoch>`. It is deliberately
 * not keyed by Project: a draft belongs to the page that held it, and moving
 * to another Project is the shell's call (`move`).
 */
import type { EvolveDirectionInput } from "@sciencediscovery/schema";

/** What a composer reports as its draft: the sentence, the command token a
 *  dialog placed before it, and the parameters that token carries. */
export interface ComposerDraft {
  command?: string;
  direction?: EvolveDirectionInput;
  text: string;
}

interface DraftStorage {
  getItem(key: string): string | null;
  removeItem(key: string): void;
  setItem(key: string, value: string): void;
}

/** Namespaced apart from every other desktop key: a saved draft is the
 *  reader's own text, not a preference another front end shares. */
export const DRAFT_STORAGE_PREFIX = "sciencediscovery-desktop:composer-draft";

function storageKey(owner: string): string {
  return `${DRAFT_STORAGE_PREFIX}.${encodeURIComponent(owner)}`;
}

function defaultStorage(): DraftStorage | undefined {
  try {
    return (globalThis as { localStorage?: DraftStorage }).localStorage;
  } catch {
    // A browser that refuses access reads as no storage at all.
    return undefined;
  }
}

function isDirection(value: unknown): value is EvolveDirectionInput {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const direction = value as { baseline?: unknown; editable?: unknown };
  return typeof direction.baseline === "string"
    && Array.isArray(direction.editable)
    && direction.editable.every((field) => typeof field === "string");
}

/** Read one saved record. Unusable data reads as no draft rather than as a
 *  crash: a storage that another version wrote must not stop the page. */
function parseDraft(raw: string): ComposerDraft | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const record = parsed as { command?: unknown; direction?: unknown; text?: unknown };
  if (typeof record.text !== "string") return undefined;
  const command = typeof record.command === "string" ? record.command : undefined;
  return {
    text: record.text,
    ...(command === undefined ? {} : { command }),
    // Parameters belong to the token; a record with one but no token is not a
    // draft this app wrote.
    ...(command !== undefined && isDirection(record.direction)
      ? { direction: { baseline: record.direction.baseline, editable: [...record.direction.editable] } }
      : {}),
  };
}

/** Whether a draft has nothing worth returning to. A command token with no
 *  sentence yet is still a draft: the reader picked a design and has not said
 *  what it is for. */
export function isEmptyDraft(draft: ComposerDraft): boolean {
  return draft.text.trim() === "" && draft.command === undefined;
}

export interface DraftStore {
  /** Move a surface's draft to another surface. The source is emptied, so a
   *  Project switch carries the sentence rather than copying it. */
  move(from: string, to: string): void;
  read(owner: string): ComposerDraft;
  remove(owner: string): void;
  write(owner: string, draft: ComposerDraft): void;
}

/**
 * Build a store over `storage`.
 *
 * The live map is the first answer — the window's own edits are newer than
 * anything on disk — and the storage is what survives a remount of the whole
 * app. A storage that refuses to work only makes the draft session-local.
 */
export function createDraftStore(
  storage: () => DraftStorage | undefined = defaultStorage,
): DraftStore {
  const live = new Map<string, ComposerDraft>();

  const read = (owner: string): ComposerDraft => {
    const held = live.get(owner);
    if (held !== undefined) return held;
    const target = storage();
    let draft: ComposerDraft = { text: "" };
    if (target !== undefined) {
      try {
        const raw = target.getItem(storageKey(owner));
        draft = raw === null ? draft : parseDraft(raw) ?? draft;
      } catch {
        // Treat an unreadable record as empty; the next write replaces it.
      }
    }
    live.set(owner, draft);
    return draft;
  };

  const write = (owner: string, draft: ComposerDraft): void => {
    const normalized: ComposerDraft = {
      text: draft.text,
      ...(draft.command === undefined ? {} : { command: draft.command }),
      ...(draft.command === undefined || draft.direction === undefined
        ? {}
        : { direction: { baseline: draft.direction.baseline, editable: [...draft.direction.editable] } }),
    };
    live.set(owner, isEmptyDraft(normalized) ? { text: "" } : normalized);
    const target = storage();
    if (target === undefined) return;
    try {
      if (isEmptyDraft(normalized)) target.removeItem(storageKey(owner));
      else target.setItem(storageKey(owner), JSON.stringify(normalized));
    } catch {
      // A refused write leaves the live copy in place; the draft is still
      // there for this window, which is the most the store can promise.
    }
  };

  const remove = (owner: string): void => {
    live.set(owner, { text: "" });
    const target = storage();
    if (target === undefined) return;
    try {
      target.removeItem(storageKey(owner));
    } catch {
      // The key staying behind is harmless: `live` already answers empty.
    }
  };

  const move = (from: string, to: string): void => {
    if (from === to) return;
    write(to, read(from));
    remove(from);
  };

  return { move, read, remove, write };
}

/** The store the window shares. A draft written by the shell and read by the
 *  composer has to be one record, so there is one store per document. */
const shared = createDraftStore();

export const readDraft = shared.read;
export const writeDraft = shared.write;
export const removeDraft = shared.remove;
export const moveDraft = shared.move;