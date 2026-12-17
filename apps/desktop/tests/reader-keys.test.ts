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

import { isReaderShortcut, isTypingTarget } from "../src/views/use-dialog-escape.js";

const key = (overrides: Partial<{ altKey: boolean; ctrlKey: boolean; key: string; metaKey: boolean; shiftKey: boolean }>) => ({
  altKey: false,
  ctrlKey: false,
  key: "f",
  metaKey: false,
  shiftKey: false,
  ...overrides,
});

test("the reading shortcut is Ctrl/Cmd+Shift+F", () => {
  assert.equal(isReaderShortcut(key({ ctrlKey: true, shiftKey: true, key: "F" })), true);
  assert.equal(isReaderShortcut(key({ metaKey: true, shiftKey: true, key: "f" })), true);
});

test("a bare F, Ctrl+F, and Alt variants are not the reading shortcut", () => {
  assert.equal(isReaderShortcut(key({ key: "f" })), false);
  assert.equal(isReaderShortcut(key({ ctrlKey: true, key: "f" })), false);
  assert.equal(isReaderShortcut(key({ ctrlKey: true, shiftKey: true, key: "f", altKey: true })), false);
  assert.equal(isReaderShortcut(key({ ctrlKey: true, shiftKey: true, key: "g" })), false);
});

test("a held key is one press, so its auto-repeat is not the shortcut again", () => {
  assert.equal(isReaderShortcut(key({ ctrlKey: true, shiftKey: true, key: "F", repeat: true })), false);
  assert.equal(isReaderShortcut(key({ metaKey: true, shiftKey: true, key: "f", repeat: true })), false);
});

test("a press inside a field is typed, not a shortcut", () => {
  const target = (tagName: string): EventTarget => ({ tagName } as unknown as EventTarget);
  assert.equal(isTypingTarget(target("INPUT")), true);
  assert.equal(isTypingTarget(target("textarea")), true);
  assert.equal(isTypingTarget(target("SELECT")), true);
  assert.equal(isTypingTarget({ isContentEditable: true } as unknown as EventTarget), true);
  assert.equal(isTypingTarget(target("BUTTON")), false);
  assert.equal(isTypingTarget(target("DIV")), false);
  assert.equal(isTypingTarget(null), false);
});