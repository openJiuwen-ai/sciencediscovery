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

import { createDraftStore, DRAFT_STORAGE_PREFIX, isEmptyDraft } from "../src/app/draft-store.js";

class MemoryStorage {
  readonly items = new Map<string, string>();

  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }

  removeItem(key: string): void {
    this.items.delete(key);
  }

  setItem(key: string, value: string): void {
    this.items.set(key, value);
  }
}

function key(owner: string): string {
  return `${DRAFT_STORAGE_PREFIX}.${encodeURIComponent(owner)}`;
}

test("a draft comes back for the page it was written on, and only that page", () => {
  const storage = new MemoryStorage();
  const first = createDraftStore(() => storage);

  first.write("session-a", { text: "钙钛矿的带隙是多少" });
  first.write("session-b", { text: "另一段话" });

  // A remount of the whole window reads what was saved, not just the old
  // instance's map.
  const reloaded = createDraftStore(() => storage);
  assert.deepEqual(reloaded.read("session-a"), { text: "钙钛矿的带隙是多少" });
  assert.deepEqual(reloaded.read("session-b"), { text: "另一段话" });
  assert.deepEqual(reloaded.read("session-c"), { text: "" });
});

test("the command token and its parameters travel with the sentence", () => {
  const storage = new MemoryStorage();
  const store = createDraftStore(() => storage);
  const direction = { baseline: '{"ratio": 9}', editable: ["ratio"] };

  store.write("session-a", {
    command: "/evolve-design --algorithm puct",
    direction,
    text: "让压缩比更高",
  });

  const reloaded = createDraftStore(() => storage);
  assert.deepEqual(reloaded.read("session-a"), {
    command: "/evolve-design --algorithm puct",
    direction,
    text: "让压缩比更高",
  });
});

test("an empty draft leaves no record behind", () => {
  const storage = new MemoryStorage();
  const store = createDraftStore(() => storage);

  store.write("session-a", { text: "写过" });
  assert.notEqual(storage.getItem(key("session-a")), null);

  store.write("session-a", { text: "   " });
  assert.equal(storage.getItem(key("session-a")), null);
  assert.deepEqual(store.read("session-a"), { text: "" });
});

test("a command with no sentence yet is still a draft", () => {
  const storage = new MemoryStorage();
  const store = createDraftStore(() => storage);
  const draft = { command: "/evolve-design --algorithm puct", text: "" };

  assert.equal(isEmptyDraft(draft), false);
  store.write("draft-2", draft);
  assert.notEqual(storage.getItem(key("draft-2")), null);
});

test("moving a draft carries it to the new page and empties the old one", () => {
  const storage = new MemoryStorage();
  const store = createDraftStore(() => storage);

  store.write("session-a", { text: "跟着项目走" });
  store.write("draft-4", { text: "一句更旧的话" });
  store.move("session-a", "draft-4");

  assert.deepEqual(store.read("draft-4"), { text: "跟着项目走" });
  assert.deepEqual(store.read("session-a"), { text: "" });
  assert.equal(storage.getItem(key("session-a")), null);
});

test("moving an empty draft clears the destination rather than leaving an older sentence there", () => {
  const storage = new MemoryStorage();
  const store = createDraftStore(() => storage);

  store.write("draft-4", { text: "上一轮留下的" });
  store.move("session-a", "draft-4");

  assert.deepEqual(store.read("draft-4"), { text: "" });
  assert.equal(storage.getItem(key("draft-4")), null);
});

test("an unusable saved record reads as an empty draft", () => {
  const storage = new MemoryStorage();

  for (const raw of ["{invalid", "42", "[]", "null", JSON.stringify({ text: 7 })]) {
    storage.setItem(key("session-a"), raw);
    // A fresh store reads the record again; a live one keeps its first answer.
    assert.deepEqual(createDraftStore(() => storage).read("session-a"), { text: "" }, raw);
  }

  storage.setItem(key("session-a"), JSON.stringify({
    text: "句子还在",
    command: 7,
    direction: { baseline: 1, editable: "ratio" },
  }));
  assert.deepEqual(createDraftStore(() => storage).read("session-a"), { text: "句子还在" });
});

test("a storage that refuses access only makes the draft session-local", () => {
  const denied = {
    getItem(): string { throw new Error("denied"); },
    removeItem(): void { throw new Error("denied"); },
    setItem(): void { throw new Error("denied"); },
  };
  const store = createDraftStore(() => denied);

  store.write("session-a", { text: "还在这一页" });
  assert.deepEqual(store.read("session-a"), { text: "还在这一页" });
  store.move("session-a", "session-b");
  assert.deepEqual(store.read("session-b"), { text: "还在这一页" });
  assert.deepEqual(store.read("session-a"), { text: "" });
  store.remove("session-b");
  assert.deepEqual(store.read("session-b"), { text: "" });
});

test("no browser storage at all behaves like a working in-memory store", () => {
  const store = createDraftStore(() => undefined);
  store.write("draft-0", { text: "刷新前的一句话" });
  assert.deepEqual(store.read("draft-0"), { text: "刷新前的一句话" });
});