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
  LAST_PROJECT_STORAGE_KEY,
  type ReadableStorage,
} from "../src/state/storage.js";
import {
  readRememberedProject,
  resolveRememberedProject,
  writeRememberedProject,
} from "../src/app/last-project-memory.js";

function fakeStorage(seed?: string): ReadableStorage & { values: Map<string, string> } {
  const values = new Map<string, string>();
  if (seed !== undefined) values.set(LAST_PROJECT_STORAGE_KEY, seed);
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    removeItem: (key: string) => { values.delete(key); },
    setItem: (key: string, value: string) => { values.set(key, value); },
  };
}

const PROJECTS = [{ id: "project-a" }, { id: "project-b" }];

test("a remembered Project still in the list is used, including the inbox as an explicit choice", () => {
  assert.equal(resolveRememberedProject("project-b", PROJECTS, "inbox"), "project-b");
  assert.equal(resolveRememberedProject("inbox", PROJECTS, "inbox"), "inbox",
    "the inbox id is the explicit 无项目 marker, not a missing value");
});

test("an unknown remembered Project falls back to the inbox", () => {
  assert.equal(resolveRememberedProject("deleted-project", PROJECTS, "inbox"), "inbox",
    "a Project the user deleted cannot be the target of the next message");
});

test("nothing remembered means the inbox, so a fresh install behaves as before", () => {
  assert.equal(resolveRememberedProject(undefined, PROJECTS, "inbox"), "inbox");
  assert.equal(resolveRememberedProject(undefined, [], "inbox"), "inbox");
});

test("the stored value is the concrete id and an explicit clear removes it", () => {
  const storage = fakeStorage();
  assert.equal(readRememberedProject(storage), undefined);
  writeRememberedProject(storage, "project-a");
  assert.equal(readRememberedProject(storage), "project-a");
  assert.equal(storage.values.get(LAST_PROJECT_STORAGE_KEY), "project-a");
  writeRememberedProject(storage, "inbox");
  assert.equal(readRememberedProject(storage), "inbox");
  writeRememberedProject(storage, undefined);
  assert.equal(readRememberedProject(storage), undefined);
  assert.equal(storage.values.has(LAST_PROJECT_STORAGE_KEY), false);
});

test("a missing or blocked storage reads as no memory and writes nothing", () => {
  assert.equal(readRememberedProject(undefined), undefined);
  writeRememberedProject(undefined, "project-a");
  const blocked = {
    getItem: () => { throw new Error("blocked"); },
    setItem: () => { throw new Error("blocked"); },
    removeItem: () => { throw new Error("blocked"); },
  } satisfies ReadableStorage;
  assert.equal(readRememberedProject(blocked), undefined);
  writeRememberedProject(blocked, "project-a");
});
