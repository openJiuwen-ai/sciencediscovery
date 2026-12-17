// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Session } from "@sciencediscovery/schema";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { apiFixture } from "../http.fixture.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"],
});

test("archive returns the committed session when configuration cleanup fails, while restore still fails before committing", { timeout: 60_000 }, async t => {
  const api = await apiFixture(t);
  const created = await api.json("/api/projects", { name: "archive configuration failure" }, "POST");
  assert.equal(created.status, 201, await created.clone().text());
  const project = await created.json() as { firstSession: { id: string } };
  const sessionId = project.firstSession.id;
  const route = `/api/sessions/${sessionId}`;
  // Initialize the actual configuration repository before corrupting one row.
  const configuration = await api.request(`${route}/configuration-requests`);
  assert.equal(configuration.status, 200, await configuration.clone().text());
  const database = new DatabaseSync(resolve(api.root, "catalog.sqlite"));
  try {
    database.prepare(`INSERT INTO configuration_requests_v2
      (id,session_id,fingerprint,state,revision,state_version,record_json)
      VALUES (?,?,?,?,?,?,?)`).run("corrupt-archive-request", sessionId, "owned", "awaiting_confirmation", 1, 1, "{}");
    const archived = await api.request(`${route}/archive`, { method: "POST" });
    assert.equal(archived.status, 200, await archived.clone().text());
    const committed = await archived.json() as Session;
    assert.ok(committed.archivedAt);
    const stored = await api.request(route);
    assert.equal(stored.status, 200, await stored.clone().text());
    assert.equal((await stored.json() as Session).archivedAt, committed.archivedAt);

    // Restore cleanup runs before the restore commit and must still fail hard.
    const refused = await api.request(`${route}/restore`, { method: "POST" });
    assert.equal(refused.status, 500, await refused.clone().text());
    const stillArchived = await api.request(route);
    assert.equal((await stillArchived.json() as Session).archivedAt, committed.archivedAt);
  } finally {
    database.prepare("DELETE FROM configuration_requests_v2 WHERE id = ?").run("corrupt-archive-request");
    database.close();
  }
  await api.stop();
  await api.start();
  const afterRestart = await api.request(route);
  assert.ok((await afterRestart.json() as Session).archivedAt, "archive remains committed after restart");
  const restored = await api.request(`${route}/restore`, { method: "POST" });
  assert.equal(restored.status, 200, await restored.clone().text());
  assert.equal((await restored.json() as Session).archivedAt, undefined);
});
