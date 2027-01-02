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
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

import type { SessionRunEvent } from "@sciencediscovery/schema";

import { SessionStore } from "./store.js";

const PHASE_EVENT = { phase: "thinking", turn: 1, type: "agent.phase" } as SessionRunEvent["event"];

async function fixture(context: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "sd-run-event-persistence-"));
  const store = new SessionStore(root);
  await store.load();
  context.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const model = await store.createModel({
    apiToken: randomUUID(), baseUrl: "https://models.example.test/v1", model: "test-model", name: "Test model",
  });
  const project = await store.createProject("Run event persistence");
  const session = await store.createSession(project.id, "One", { modelId: model.id });
  const run = await store.createSessionRun({
    prompt: "Analyse the uploaded CSV",
    sessionId: session.id,
    settingsSnapshot: store.resolveRuntimeSettings(session.id).effective,
  });
  const index = join(root, "session-runs", `${session.id}.json`);
  return { root, store, session, run, index };
}

test("an append reaches the run's stream", async (context) => {
  const { store, session, run } = await fixture(context);

  const stored = await store.appendSessionRunEvent(session.id, run.id, PHASE_EVENT);

  assert.equal(stored.sequence, 1);
  assert.deepEqual(
    (await store.listRunStreamEvents(session.id, run.id, "main")).map((record) => record.sequence),
    [1],
  );
});

test("an unreadable run index is reported, not read as an empty history", async (context) => {
  // The tempting fallback — "the index could not be read, so there are no runs"
  // — turns a storage fault into a deleted session and rewrites its history.
  // A directory in the index's place is the deterministic version of any
  // non-ENOENT read failure: `EISDIR` cannot be retried into an answer.
  const { store, session, run, index } = await fixture(context);
  await store.appendSessionRunEvent(session.id, run.id, PHASE_EVENT);

  await rm(index);
  await mkdir(index);

  await assert.rejects(store.listSessionRuns(session.id), (error: NodeJS.ErrnoException) => error.code === "EISDIR");
  await assert.rejects(
    store.appendSessionRunEvent(session.id, run.id, PHASE_EVENT),
    (error: NodeJS.ErrnoException) => error.code === "EISDIR",
  );

  // The events already on disk are untouched: the failure cost the new event,
  // it did not erase the run's timeline.
  await rm(index, { recursive: true, force: true });
  await writeFile(index, JSON.stringify([run]));
  assert.deepEqual(
    (await store.listRunStreamEvents(session.id, run.id, "main")).map((record) => record.sequence),
    [1],
  );
});

test("an index that no longer names the run says so, distinguishably", async (context) => {
  // Same message a deleted run produces, so nothing that matches on it breaks —
  // plus a code the record of the lost event can carry.
  const { store, session, run, index } = await fixture(context);
  await writeFile(index, "[]\n");

  await assert.rejects(
    store.appendSessionRunEvent(session.id, run.id, PHASE_EVENT),
    (error: NodeJS.ErrnoException & { runId?: string; sessionId?: string }) => {
      assert.equal(error.message, "Run not found");
      assert.equal(error.code, "RUN_NOT_FOUND_FOR_EVENT");
      assert.equal(error.runId, run.id);
      assert.equal(error.sessionId, session.id);
      return true;
    },
  );
});
