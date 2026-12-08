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
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

import { SessionStore } from "./store.js";
import { prepareSubagentHandoff } from "./subagents/index.js";

async function fixture(context: TestContext): Promise<{ store: SessionStore; outside: string }> {
  const dataDir = await mkdtemp(join(tmpdir(), "subagent-external-"));
  const outside = await mkdtemp(join(tmpdir(), "subagent-external-root-"));
  const store = new SessionStore(dataDir);
  await store.load();
  context.after(async () => {
    await store.whenDeletionsSettle();
    store.close();
    await rm(dataDir, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });
  return { outside, store };
}

test("a subagent handoff from an external workspace is refused instead of starting empty", async (context) => {
  const { outside, store } = await fixture(context);
  const project = await store.createProject("External", {}, undefined, undefined, undefined, outside);
  const session = await store.createSession(project.id, "One", {}, {}, { allowUnconfiguredModel: true });

  await assert.rejects(
    prepareSubagentHandoff(store, session.id, "child"),
    /Subagent handoff is not available.*local folder.*not versioned/i,
  );
});
