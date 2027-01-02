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

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import {
  READER_FONT_DEFAULT,
  READER_FONT_SIZES,
  normalizeReaderFontSize,
  readerLineHeight,
  storedReaderFontSize,
} from "../src/app/reader-font.js";
import { READER_FONT_STORAGE_KEY, type ReadableStorage } from "../src/state/storage.js";

function storageWith(value: string | null): ReadableStorage {
  return {
    getItem: (key) => (key === READER_FONT_STORAGE_KEY ? value : null),
    setItem: () => {},
  };
}

test("the three sizes are the ones the reader offers", () => {
  assert.deepEqual([...READER_FONT_SIZES], [15, 17, 20]);
  assert.equal(READER_FONT_DEFAULT, 15);
});

test("a stored size is read back when it is one of the three", () => {
  assert.equal(storedReaderFontSize(storageWith("17")), 17);
  assert.equal(storedReaderFontSize(storageWith("20")), 20);
});

test("an unknown or damaged value falls back to the default", () => {
  assert.equal(storedReaderFontSize(storageWith("18")), READER_FONT_DEFAULT);
  assert.equal(storedReaderFontSize(storageWith("seventeen")), READER_FONT_DEFAULT);
  assert.equal(storedReaderFontSize(storageWith("")), READER_FONT_DEFAULT);
  assert.equal(storedReaderFontSize(storageWith(null)), READER_FONT_DEFAULT);
  assert.equal(storedReaderFontSize(undefined), READER_FONT_DEFAULT);
});

test("normalize keeps only the three sizes", () => {
  assert.equal(normalizeReaderFontSize(15), 15);
  assert.equal(normalizeReaderFontSize(17), 17);
  assert.equal(normalizeReaderFontSize(20), 20);
  assert.equal(normalizeReaderFontSize(0), READER_FONT_DEFAULT);
  assert.equal(normalizeReaderFontSize(undefined), READER_FONT_DEFAULT);
});

test("the line height follows the size and keeps the body's own at 15px", () => {
  assert.equal(readerLineHeight(15), 26);
  assert.equal(readerLineHeight(17), 29);
  assert.equal(readerLineHeight(20), 35);
});