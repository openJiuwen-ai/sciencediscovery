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
 * The type size the full-screen reader uses for prose.
 *
 * Three sizes rather than a variable slider: a report is read at a desk, on a
 * projector, or for a long time, and each of those wants a different size
 * without wanting to tune one. The line height follows the size so the
 * paragraph keeps its rhythm; 15px keeps the 26px the document body has always
 * had, so a reader who never touches the control sees no change.
 *
 * Kept apart from the hook that applies it for the same reason `panel-width.ts`
 * is apart from its hook: this is arithmetic with a right answer, and the test
 * for it should not need a DOM.
 */

import { READER_FONT_STORAGE_KEY, readStoredText, type ReadableStorage } from "../state/storage.js";

export const READER_FONT_SIZES = [15, 17, 20] as const;

export type ReaderFontSize = (typeof READER_FONT_SIZES)[number];

/** What a document has always been set at. */
export const READER_FONT_DEFAULT: ReaderFontSize = 15;

/** A stored or handed-in value, or the default when it is not one of the three.
 *  Storage is user-editable and survives older builds, so an unknown value is
 *  read rather than trusted. */
export function normalizeReaderFontSize(value: unknown): ReaderFontSize {
  return READER_FONT_SIZES.find((size) => size === value) ?? READER_FONT_DEFAULT;
}

/** The preference as last written, or the default without a store. */
export function storedReaderFontSize(storage: ReadableStorage | undefined): ReaderFontSize {
  const raw = storage === undefined ? null : readStoredText(storage, READER_FONT_STORAGE_KEY);
  return raw === null ? READER_FONT_DEFAULT : normalizeReaderFontSize(Number(raw));
}

/** The line height that goes with a size: the document's own 26px at 15, and
 *  the same proportion above it, rounded to a whole pixel. */
export function readerLineHeight(size: ReaderFontSize): number {
  return Math.round(size * (26 / 15));
}
