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

import { ToolLoopGuard } from "./loop-guard.js";

test("identical arguments still warn and stop independently of outcome", () => {
  const guard = new ToolLoopGuard(2, 3);
  assert.equal(guard.inspect("run_shell", { command: "x" }).action, "allow");
  assert.equal(guard.inspect("run_shell", { command: "x" }).action, "warn");
  assert.equal(guard.inspect("run_shell", { command: "x" }).action, "stop");
  guard.observeResult("run_shell", false);
  assert.equal(guard.inspect("run_shell", { command: "x" }).action, "stop", "a success does not erase the argument loop");
});

test("varying arguments cannot hide a streak of failed attempts", () => {
  const guard = new ToolLoopGuard(10, 20, 2, 4);
  const actions: string[] = [];
  for (let attempt = 0; attempt < 5; attempt += 1) {
    actions.push(guard.inspect("web_fetch", { url: `https://example.org/${attempt}` }).action);
    guard.observeResult("web_fetch", true);
  }
  assert.deepEqual(actions, ["allow", "allow", "warn", "warn", "stop"]);

  guard.observeResult("web_fetch", false);
  assert.equal(guard.inspect("web_fetch", { url: "https://example.org/ok" }).action, "allow",
    "a success resets the failure streak");
  assert.deepEqual(guard.snapshot().failureCounts, []);
});

test("a failure streak for one tool does not block another", () => {
  const guard = new ToolLoopGuard(10, 20, 1, 2);
  guard.observeResult("web_fetch", true);
  guard.observeResult("web_fetch", true);
  assert.equal(guard.inspect("web_fetch", { url: "https://example.org/again" }).action, "stop");
  assert.equal(guard.inspect("run_shell", { command: "echo ok" }).action, "allow");
});
