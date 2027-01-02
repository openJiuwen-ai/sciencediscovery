// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

import type { SessionRun } from "@sciencediscovery/schema";
import { AgentNotifications } from "../agent-notifications.js";
import { NotificationDispatcher } from "../notification-dispatch.js";
import type { SessionStore } from "../store.js";
import { ScheduleService } from "./service.js";

test("the dispatcher delivers a due scheduled prompt once through the run enqueue path", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  let now = Date.parse("2026-01-01T00:00:00Z");
  const notifications = new AgentNotifications(db, () => false, () => now);
  const enqueued: Array<{ sessionId: string; prompt: string }> = [];
  const schedules = new ScheduleService(db, {
    clock: () => now,
    newSessionId: () => "reserved-session",
    sessionStatus: () => "active",
    deliver: async (request) => {
      enqueued.push({ sessionId: request.targetSessionId, prompt: request.prompt });
      return { sessionId: request.targetSessionId, runId: `run-${enqueued.length}` };
    },
  });
  const store = {
    notifications, schedules,
    getSession: (id: string) => id === "session" ? { id } : undefined,
    listSessionRuns: async () => [] as SessionRun[],
  } as unknown as SessionStore;
  let notificationWakes = 0;
  const dispatcher = new NotificationDispatcher(store, async () => { notificationWakes++; return {} as SessionRun; }, () => {});
  const owner = { sessionId: "session", agentId: "main" };

  const task = schedules.create(owner, {
    projectId: "project", title: "Check PR", prompt: "Check whether the PR merged",
    timing: { kind: "after", seconds: 60 }, target: "this_session",
  });
  await dispatcher.tick();
  assert.equal(enqueued.length, 0, "nothing is enqueued before the due time");
  now += 60_000;
  await dispatcher.tick();
  await dispatcher.tick();
  assert.equal(enqueued.length, 1, "one due occurrence enqueues one prompt turn");
  assert.deepEqual(enqueued[0], { sessionId: "session", prompt: "Check whether the PR merged" });
  assert.equal(notificationWakes, 0, "no extra model wake is started for the schedule itself");
  assert.equal(schedules.get(owner, task.id).state, "ended");
  assert.equal(schedules.history(owner, task.id)[0]!.runId, "run-1");

  const recurring = schedules.create(owner, {
    projectId: "project", title: "Recurring", prompt: "Recurring check",
    timing: { kind: "every", seconds: 60 }, target: "new_once",
  });
  schedules.pause(owner, recurring.id);
  now += 10 * 60_000;
  await dispatcher.tick();
  assert.equal(enqueued.length, 1, "a paused task delivers nothing");
  const resumed = schedules.resume(owner, recurring.id);
  assert.ok(Date.parse(resumed.nextAt!) > now);
  const nextAt = Date.parse(resumed.nextAt!);
  now = nextAt;
  await dispatcher.tick();
  assert.equal(enqueued.length, 2);
  assert.equal(enqueued[1]!.sessionId, "reserved-session");
  assert.equal(schedules.history(owner, recurring.id)[0]!.state, "delivered");
  dispatcher.close();
});

test("H4: concurrent dispatcher ticks enqueue a due scheduled prompt once while delivery awaits", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  let now = Date.parse("2026-01-01T00:00:00Z");
  const notifications = new AgentNotifications(db, () => false, () => now);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const enqueued: Array<{ sessionId: string; prompt: string }> = [];
  const schedules = new ScheduleService(db, {
    clock: () => now,
    newSessionId: () => "reserved-session",
    sessionStatus: () => "active",
    deliver: async (request) => {
      enqueued.push({ sessionId: request.targetSessionId, prompt: request.prompt });
      await gate;
      return { sessionId: request.targetSessionId, runId: `run-${enqueued.length}` };
    },
  });
  const store = {
    notifications, schedules,
    getSession: (id: string) => id === "session" ? { id } : undefined,
    listSessionRuns: async () => [] as SessionRun[],
  } as unknown as SessionStore;
  let notificationWakes = 0;
  const dispatcher = new NotificationDispatcher(store, async () => { notificationWakes++; return {} as SessionRun; }, () => {});
  const owner = { sessionId: "session", agentId: "main" };
  const task = schedules.create(owner, {
    projectId: "project", title: "Recurring", prompt: "Check the deployment",
    timing: { kind: "every", seconds: 60 }, target: "this_session",
  });
  now += 60_000;

  const first = dispatcher.tick();
  const second = dispatcher.tick();
  assert.equal(enqueued.length, 1, "the first pass is awaiting the delivery handler");
  await second;
  assert.equal(await schedules.tick(), 0, "a direct schedule tick also skips the in-flight pass");
  release();
  await first;
  await dispatcher.tick();

  assert.equal(enqueued.length, 1, "concurrent ticks enqueue the due occurrence once");
  assert.deepEqual(enqueued[0], { sessionId: "session", prompt: "Check the deployment" });
  assert.equal(notificationWakes, 0, "no extra model wake is started for the schedule itself");
  assert.equal(schedules.history(owner, task.id).length, 1);
  const after = schedules.get(owner, task.id);
  assert.equal(after.state, "active");
  assert.equal(after.nextAt, new Date(now + 60_000).toISOString());
  assert.equal(after.lastDelivery?.state, "delivered");
  assert.equal(after.lastDelivery?.runId, "run-1");
  dispatcher.close();
});
