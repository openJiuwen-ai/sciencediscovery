// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { resolve } from "node:path";

import { apiFixture } from "./http.fixture.js";
import { SessionStore } from "./store.js";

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

test("a due new_once schedule creates its target session and delivers a queued run", async (context) => {
  const { DatabaseSync } = await import("node:sqlite");
  const { resolve } = await import("node:path");
  const api = await apiFixture(context);
  const createProject = await api.request("/api/projects", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Schedule delivery" }) });
  const project = await createProject.json() as { firstSession: { id: string } };
  const sessionId = project.firstSession.id;
  const profile = await api.json("/api/models", {
    name: "Schedule delivery model", model: "schedule-delivery", apiProtocol: "openai-chat-completions",
    apiVariant: "openai", apiToken: "schedule-delivery-token", baseUrl: "http://127.0.0.1:1/v1", proxyPolicy: "none",
  }, "POST");
  assert.equal(profile.status, 201, await profile.text());
  const base = `/api/sessions/${sessionId}/schedules`;
  const created = await api.request(base, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
    title: "Deliver once", prompt: "Report the scheduled check", after_seconds: 60, target: "new_once",
  }) });
  assert.equal(created.status, 201);
  const task = await created.json() as { id: string; targetSessionId: string };

  const db = new DatabaseSync(resolve(api.root, "catalog.sqlite"));
  context.after(() => db.close());
  db.prepare("UPDATE schedules SET next_at = ? WHERE id = ?").run(Date.now() - 1, task.id);

  let row: { target_session: string; target_session_created: number } | undefined;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    row = db.prepare("SELECT target_session, target_session_created FROM schedules WHERE id = ?").get(task.id) as typeof row;
    if (row?.target_session_created === 1) break;
    await new Promise((tick) => setTimeout(tick, 100));
  }
  assert.equal(row?.target_session_created, 1, "the first delivery created and recorded its target session");
  assert.notEqual(row?.target_session, task.targetSessionId, "the reserved id was replaced by the real Session id");
  const sessions = await (await api.request(`/api/projects/${project.firstSession.id}/schedules`)).text();
  assert.ok(sessions.length > 0);
  const history = await (await api.request(`${base}/${task.id}/history`)).json() as { deliveries?: Array<{ state: string }> };
  assert.equal(history.deliveries?.some((entry) => entry.state === "delivered"), true);
});


// M14 gap scan 2026-12-30: B1 HTTP boundaries and A1 evidence-snapshot zero write.
test("B1: schedule HTTP routes reject malformed JSON, wrong methods and extreme query values", async (context) => {
  const api = await apiFixture(context);
  const project = await api.request("/api/projects", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Schedule B1" }),
  });
  assert.equal(project.status, 201);
  const projectBody = await project.json() as { firstSession: { id: string } };
  const sessionId = projectBody.firstSession.id;
  const base = `/api/sessions/${sessionId}/schedules`;
  const post = (path: string, body: string, method = "POST") => api.request(path, {
    method, headers: { "content-type": "application/json" }, body,
  });

  for (const body of ["", "{", "null", "[1,2]", "\"text\""]) {
    const response = await post(base, body);
    assert.equal(response.status, 400, `malformed body ${JSON.stringify(body)}`);
    assert.match(await response.text(), /valid JSON|JSON object/u);
  }
  const created = await post(base, JSON.stringify({ title: "Boundary task", prompt: "Check", every_seconds: 60, target: "this_session" }));
  assert.equal(created.status, 201);
  const task = await created.json() as { id: string };

  for (const query of ["active=yes", "active=", "limit=0", "limit=101", "limit=1.5", "offset=-1", "offset=1.5", "limit=abc"]) {
    const response = await api.request(`${base}?${query}`);
    assert.equal(response.status, 400, `query ${query}`);
  }
  const page = await api.request(`${base}?limit=1&offset=999`);
  assert.equal(page.status, 200);
  assert.deepEqual((await page.json() as { schedules: unknown[] }).schedules, []);
  for (const query of ["limit=0", "limit=51", "limit=-1", "limit=1.5", "limit=abc"]) {
    const response = await api.request(`${base}/${task.id}/history?${query}`);
    assert.equal(response.status, 400, `history query ${query}`);
  }

  for (const [method, path] of [
    ["PUT", base],
    ["PUT", `${base}/${task.id}`],
    ["POST", `${base}/${task.id}`],
    ["DELETE", `${base}/${task.id}/history`],
    ["PATCH", `${base}/${task.id}/history`],
  ] as const) {
    const response = await api.request(path, { method });
    assert.equal(response.status, 405, `${method} ${path}`);
  }
  const malformedPatch = await post(`${base}/${task.id}`, "{\"title\":", "PATCH");
  assert.equal(malformedPatch.status, 400);
  const malformedDelete = await api.request(`${base}/${task.id}`, {
    method: "DELETE", headers: { "content-type": "application/json" }, body: "{",
  });
  assert.equal(malformedDelete.status, 200, "a malformed optional delete body is ignored and deletes the task");
  assert.equal((await api.request(`${base}/${task.id}`)).status, 404);
});

test("A1: read-only evidence snapshot sessions refuse every schedule write with zero rows", async (context) => {
  let store: SessionStore | undefined;
  const api = await apiFixture(context, {}, {}, {
    createSessionStore: (root) => {
      const created = new SessionStore(root);
      store = created;
      return created;
    },
  });
  const project = await api.request("/api/projects", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Evidence snapshot" }),
  });
  assert.equal(project.status, 201);
  const projectBody = await project.json() as { firstSession: { id: string } };
  const sessionId = projectBody.firstSession.id;
  const base = `/api/sessions/${sessionId}/schedules`;
  const writable = await api.request(base, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "Readable task", prompt: "Check", every_seconds: 120, target: "this_session" }),
  });
  assert.equal(writable.status, 201);
  const task = await writable.json() as { id: string; updatedAt: string; title: string };

  await store!.setResearchSnapshots([{
    sessionId,
    snapshot: {
      createdAt: new Date().toISOString(),
      operationId: "evidence-operation",
      packageChecksum: "evidence-checksum",
      role: "imported_snapshot",
      sessionIds: [sessionId],
      state: "ready",
    },
  }]);
  const db = new DatabaseSync(resolve(api.root, "catalog.sqlite"));
  context.after(() => db.close());
  const rows = () => Number((db.prepare("SELECT COUNT(*) AS count FROM schedules WHERE session = ?").get(sessionId) as { count: number }).count);
  const before = rows();
  assert.equal(before, 1);

  // Reads remain available on the read-only snapshot.
  assert.equal((await api.request(base)).status, 200);
  assert.equal((await api.request(`${base}/${task.id}`)).status, 200);
  assert.equal((await api.request(`${base}/${task.id}/history`)).status, 200);

  const write = async (path: string, method: string, body?: Record<string, unknown>) => {
    const response = await api.request(path, {
      method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    assert.equal(response.status, 409, `${method} ${path}`);
    const payload = await response.json() as { code?: string; error?: string };
    assert.equal(payload.code, "SESSION_EVIDENCE_LOCKED", `${method} ${path}`);
    assert.match(String(payload.error), /只读|read-only|evidence/u);
    return payload;
  };
  await write(base, "POST", { title: "Blocked create", prompt: "p", every_seconds: 60 });
  await write(`${base}/${task.id}`, "PATCH", { action: "pause", expectedUpdatedAt: task.updatedAt });
  await write(`${base}/${task.id}`, "PATCH", { title: "Blocked rename", expectedUpdatedAt: task.updatedAt });
  await write(`${base}/${task.id}`, "DELETE");
  assert.equal(rows(), before, "no schedule row was created, changed or removed");
  const current = await (await api.request(`${base}/${task.id}`)).json() as { state: string; title: string; nextAt: string };
  assert.equal(current.state, "active");
  assert.equal(current.title, task.title);
  assert.ok(current.nextAt);
});
