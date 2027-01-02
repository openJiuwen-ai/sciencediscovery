// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SessionStore } from "../store.js";
import { cleanupTempDir } from "../testing/temp-dir.js";

test("the SessionStore owns schedule storage and archive/delete lifecycle", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "schedule-store-"));
  const store = new SessionStore(root);
  t.after(async () => {
    store.close();
    await cleanupTempDir(root, { label: "schedule-store dataDir" });
  });
  await store.load();
  const project = await store.createProject("Schedules");
  const session = await store.createSession(project.id, "Owned session", {}, {}, { allowUnconfiguredModel: true });
  const owner = { sessionId: session.id, agentId: "main" };
  const task = store.schedules.create(owner, {
    projectId: project.id, title: "Persisted task", prompt: "Check the status",
    timing: { kind: "every", seconds: 60 }, target: "this_session",
  });
  assert.equal(store.schedules.list(owner).total, 1);

  await store.archiveSession(session.id);
  assert.equal(store.schedules.get(owner, task.id).state, "paused");
  await store.restoreSession(session.id);
  assert.equal(store.schedules.get(owner, task.id).state, "paused", "restore does not revive schedules");

  await store.deleteSession(session.id, session.id);
  await store.whenDeletionsSettle();
  assert.equal(store.schedules.listSession(session.id).total, 0);
});
