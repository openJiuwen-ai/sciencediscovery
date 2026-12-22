// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { apiFixture } from "./http.fixture.js";

test("schedule HTTP routes create, list, view, pause, resume, update, delete and validate", async (context) => {
  const api = await apiFixture(context);
  const json = async (path: string, body: unknown, method: string) => {
    const response = await api.request(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) as Record<string, unknown> : undefined };
  };
  const get = async (path: string) => {
    const response = await api.request(path);
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) as Record<string, unknown> : undefined };
  };
  const project = await json("/api/projects", { name: "Schedule API" }, "POST");
  assert.equal(project.status, 201);
  const sessionId = (project.body!.firstSession as { id: string }).id;
  const base = `/api/sessions/${sessionId}/schedules`;

  const missingSession = await json("/api/sessions/no-such-session/schedules", {
    title: "Missing", prompt: "Check", every_seconds: 60, target: "this_session",
  }, "POST");
  assert.equal(missingSession.status, 404);

  const created = await json(base, {
    title: "Check PR", prompt: "Check whether the PR merged", every_seconds: 60, target: "this_session",
  }, "POST");
  assert.equal(created.status, 201);
  const task = created.body as {
    id: string; title: string; state: string; target: string; nextAt: string; updatedAt: string;
    timing: { kind: string; expression: string; intervalSeconds?: number };
  };
  assert.equal(task.title, "Check PR");
  assert.equal(task.state, "active");
  assert.equal(task.target, "this_session");
  assert.equal(task.timing.kind, "every");
  assert.equal(task.timing.expression, "60");
  assert.equal(task.timing.intervalSeconds, 60);
  assert.ok(task.nextAt && Date.parse(task.nextAt) > Date.now());

  const rrule = await json(base, {
    title: "New session task", prompt: "Summarize", target: "new_once",
    rrule: "DTSTART;TZID=Asia/Shanghai:20300101T090000\nRRULE:FREQ=DAILY;COUNT=2",
  }, "POST");
  assert.equal(rrule.status, 201);
  const rruleTask = rrule.body as { id: string; targetSessionId?: string; timing: { kind: string; timezone?: string } };
  assert.ok(rruleTask.targetSessionId);
  assert.equal(rruleTask.timing.kind, "rrule");
  assert.equal(rruleTask.timing.timezone, "Asia/Shanghai");

  const tooFast = await json(base, { title: "Too fast", prompt: "Check", every_seconds: 30, target: "this_session" }, "POST");
  assert.equal(tooFast.status, 400);
  assert.equal(tooFast.body!.code, "SCHEDULE_INTERVAL_TOO_SHORT");
  const noTimezone = await json(base, { title: "Cron", prompt: "Check", cron: "0 9 * * *", target: "this_session" }, "POST");
  assert.equal(noTimezone.status, 400);
  assert.equal(noTimezone.body!.code, "SCHEDULE_INVALID_TIMING");
  const badTarget = await json(base, { title: "Target", prompt: "Check", every_seconds: 60, target: "somewhere" }, "POST");
  assert.equal(badTarget.status, 400);
  assert.equal(badTarget.body!.code, "SCHEDULE_INVALID_TARGET");
  const noTiming = await json(base, { title: "No timing", prompt: "Check", target: "this_session" }, "POST");
  assert.equal(noTiming.status, 400);
  assert.equal(noTiming.body!.code, "SCHEDULE_INVALID_TIMING");

  const list = await get(base);
  assert.equal(list.status, 200);
  assert.equal(list.body!.total, 2);
  assert.equal((list.body!.schedules as unknown[]).length, 2);
  assert.equal((await get(`${base}?active=true&limit=1&offset=0`)).body!.schedules instanceof Array, true);
  assert.equal((await get(`${base}?limit=abc`)).status, 400);

  const detail = await get(`${base}/${task.id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.body!.id, task.id);
  assert.equal((await get(`${base}/missing-id`)).status, 404);

  const history = await get(`${base}/${task.id}/history`);
  assert.equal(history.status, 200);
  assert.deepEqual(history.body!.deliveries, []);

  const paused = await json(`${base}/${task.id}`, { action: "pause" }, "PATCH");
  assert.equal(paused.status, 200);
  assert.equal(paused.body!.state, "paused");
  assert.equal(paused.body!.nextAt, undefined);

  const resumed = await json(`${base}/${task.id}`, { active: true }, "PATCH");
  assert.equal(resumed.status, 200);
  assert.equal(resumed.body!.state, "active");
  assert.ok(Date.parse(resumed.body!.nextAt as string) > Date.now());

  const updated = await json(`${base}/${task.id}`, {
    title: "Renamed task", prompt: "Updated prompt", every_seconds: 120, expectedUpdatedAt: resumed.body!.updatedAt,
  }, "PATCH");
  assert.equal(updated.status, 200);
  assert.equal(updated.body!.title, "Renamed task");
  assert.equal(updated.body!.prompt, "Updated prompt");
  assert.equal((updated.body!.timing as { intervalSeconds?: number }).intervalSeconds, 120);
  assert.notEqual(updated.body!.updatedAt, resumed.body!.updatedAt);

  const conflict = await json(`${base}/${task.id}`, { title: "Stale", expectedUpdatedAt: resumed.body!.updatedAt }, "PATCH");
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body!.code, "SCHEDULE_CONFLICT");

  const deleted = await api.request(`${base}/${task.id}`, { method: "DELETE" });
  assert.equal(deleted.status, 200);
  assert.deepEqual(await deleted.json(), { id: task.id, deleted: true });
  const gone = await get(`${base}/${task.id}`);
  assert.equal(gone.status, 404);
  assert.equal(gone.body!.code, "SCHEDULE_NOT_FOUND");
  assert.equal((await get(`${base}/${task.id}/history`)).status, 404);

  // Archiving pauses active tasks; restoring does not revive them.
  const archived = await api.request(`/api/sessions/${sessionId}/archive`, { method: "POST" });
  assert.equal(archived.status, 200);
  const afterArchive = await get(`${base}/${rruleTask.id}`);
  assert.equal(afterArchive.status, 200);
  assert.equal(afterArchive.body!.state, "paused");
  const archivedMutation = await json(base, { title: "Blocked", prompt: "Check", every_seconds: 60 }, "POST");
  assert.equal(archivedMutation.status, 409);
});
