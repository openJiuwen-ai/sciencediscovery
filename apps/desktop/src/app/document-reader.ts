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
 * Reading a document full screen: the type sizes it offers, the preference
 * they are stored in, and the one key that enters it.
 *
 * The rules live here rather than in a component because the right panel and
 * the artifact dialog draw the same document — a report read in the panel and
 * the same report read behind a citation must offer the same sizes and answer
 * the same shortcut.
 */

import { detectStructureFormat } from "../molecular.js";
import {
  READER_FONT_STORAGE_KEY,
  readStoredText,
  writeStoredText,
  type ReadableStorage,
} from "../state/storage.js";
import { documentKind } from "./preview-kind.js";

/** The three body sizes the reader can choose between, in CSS pixels. 15px is
 *  the size the panel's prose already used, so the default changes nothing;
 *  the two steps above it are for a long report read at a distance. */
export const READER_FONT_SIZES = [15, 17, 20] as const;

export type ReaderFont = (typeof READER_FONT_SIZES)[number];

export const DEFAULT_READER_FONT: ReaderFont = 15;

export function isReaderFont(value: unknown): value is ReaderFont {
  return READER_FONT_SIZES.some((size) => size === value);
}

/**
 * The stored size, or the default.
 *
 * A stored value that is not one of the three — a hand-edited store, a key left
 * by an older build — reads as the default rather than as a font the page
 * cannot draw, the same way every other preference here degrades.
 */
export function readReaderFont(storage: ReadableStorage): ReaderFont {
  const raw = readStoredText(storage, READER_FONT_STORAGE_KEY);
  const size = raw === null ? Number.NaN : Number(raw);
  return isReaderFont(size) ? size : DEFAULT_READER_FONT;
}

export function writeReaderFont(storage: ReadableStorage, font: ReaderFont): void {
  writeStoredText(storage, READER_FONT_STORAGE_KEY, String(font));
}

/**
 * The chosen size, kept where every surface reads it.
 *
 * Each surface mounts its own `useDocumentReader` — the panel's lives as long
 * as the app does — so a size held in component state reaches only the surface
 * that picked it. A reader who enlarges a cited report in the dialog would come
 * back to a panel still painting the old size while storage already said the
 * new one, and the bar's active marker would contradict both (review round 4).
 * The store is the single value: `get` for the render, `subscribe` for the
 * update, and `set` writes the preference through to storage.
 */
export interface ReaderFontStore {
  get(): ReaderFont;
  set(font: ReaderFont): void;
  subscribe(listener: () => void): () => void;
}

/** A store over one storage, or over no storage at all (a host that has none):
 *  the size still applies to the session, it just does not outlive it. */
export function createReaderFontStore(storage: ReadableStorage | undefined): ReaderFontStore {
  let font = storage === undefined ? DEFAULT_READER_FONT : readReaderFont(storage);
  const listeners = new Set<() => void>();
  return {
    get: () => font,
    set: (next) => {
      if (next === font) return;
      font = next;
      if (storage !== undefined) writeReaderFont(storage, next);
      for (const listener of [...listeners]) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** The browser's storage, or none: a test or a restricted host has neither. */
function browserStorage(): ReadableStorage | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

let sharedReaderFont: ReaderFontStore | undefined;

/** The store the panel and the dialog share: one per page, created on first use
 *  so it reads the storage this page actually has. */
export function sharedReaderFontStore(): ReaderFontStore {
  sharedReaderFont ??= createReaderFontStore(browserStorage());
  return sharedReaderFont;
}

/** The custom property the document body reads its body text size from, so one
 *  inline value covers paragraphs, lists and headings. */
export function readerFontStyle(font: ReaderFont): Record<string, string> {
  return { "--doc-font-size": `${font}px` };
}

/**
 * Whether the reader's type size changes anything in this document.
 *
 * A Markdown report and a plain-text page are set in the reading face, so the
 * size applies to them. A table, a PDF, a picture, a workbook or a code
 * listing is not: a table's type is its columns' and a source line's is the
 * file's own, so the size group is left out rather than offered and ignored
 * (review 6164255610).
 */
export function readerScalesText(slot: {
  content?: string;
  label: string;
  mediaType?: string;
  path: string;
}): boolean {
  const name = slot.path === "" ? slot.label : slot.path;
  if (detectStructureFormat({ content: slot.content ?? "", name }) !== undefined) return false;
  const kind = documentKind(name, slot.mediaType);
  return kind === "markdown" || kind === "prose";
}

/** Ctrl/Cmd+Shift+F, and nothing on its own.
 *
 *  A bare letter would have to know whether the reader is typing — the
 *  composer is where the caret usually sits, and this app has no
 *  "is an editable target" rule to share (review F5). The combination does not
 *  collide with a text field, and it is the only way in besides the button. */
export function isReaderShortcut(event: {
  altKey: boolean;
  ctrlKey: boolean;
  key: string;
  metaKey: boolean;
  shiftKey: boolean;
}): boolean {
  if (!event.shiftKey || event.altKey) return false;
  if (!event.ctrlKey && !event.metaKey) return false;
  return event.key.toLowerCase() === "f";
}

/**
 * Whether something other than this surface's own layers is in front.
 *
 * The reading layer paints at 380 and dialogs at 1300, so a layer opened while
 * a dialog stands over the surface is invisible while its Escape token sits on
 * top of that dialog: the next Escape would close something nobody saw. The
 * surface therefore refuses both the key and the visible control while this is
 * true (review round 4/5). `host` is the surface's own dialog when it lives in
 * one, and `reader` is the layer already open on this surface — neither is
 * "above" it, and both have to be asked about because the stack changes while
 * the surface is mounted.
 */
export function blocksReaderEntry(top: symbol | null, host: symbol | null, reader: symbol | null): boolean {
  if (top === null) return false;
  return top !== host && top !== reader;
}

/**
 * Which mounted surface answers the shortcut.
 *
 * The right panel and the artifact dialog can both be open, and the dialog is
 * the document in front. Only the surface opened last acts on the key, so one
 * press does not put two overlays on the screen at once; the next press, after
 * the dialog closes, reaches the panel again. This is the same last-in-wins
 * shape `dialog-escape` uses for Escape, kept apart because a shortcut is not a
 * dismissable layer.
 */
const shortcutOwners: symbol[] = [];

export function enterReaderSurface(): symbol {
  const token = Symbol("reader-surface");
  shortcutOwners.push(token);
  return token;
}

export function leaveReaderSurface(token: symbol): void {
  const index = shortcutOwners.lastIndexOf(token);
  if (index >= 0) shortcutOwners.splice(index, 1);
}

export function ownsReaderShortcut(token: symbol): boolean {
  return shortcutOwners.at(-1) === token;
}
