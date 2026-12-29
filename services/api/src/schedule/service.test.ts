// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { ScheduleError, ScheduleTargetUnavailableError } from "./errors.js";
import {
  MAX_ACTIVE_SCHEDULES_PER_OWNER,
  MAX_SCHEDULE_HISTORY,
  ScheduleService,
  type ScheduleCreateInput,
  type ScheduleDeliveryRequest,
  type ScheduleDeliveryResult,
  type ScheduleServiceOptions,
  type ScheduleSessionAvailability,
} from "./service.js";

const BASE = Date.parse("2026-01-01T00:00:00Z");
const main = { sessionId: "session", agentId: "main" };
const other = { sessionId: "other-session", agentId: "main" };
const iso = (instant: number) => new Date(instant).toISOString();

function input(overrides: Partial<ScheduleCreateInput> = {}): ScheduleCreateInput {
  return {
    projectId: "project",
    title: "Check PR",
    prompt: "Check whether the PR merged and report.",
    timing: { kind: "every", seconds: 60 },
    target: "this_session",
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function countHistoryOf(db: DatabaseSync, scheduleId: string): number {
  return Number((db.prepare("SELECT COUNT(*) AS count FROM schedule_deliveries WHERE schedule = ?").get(scheduleId) as { count: number }).count);
}

function expectCode(run: () => unknown, code: string, status?: number) {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof ScheduleError, error instanceof Error ? error.message : String(error));
    assert.equal(error.code, code);
    if (status !== undefined) assert.equal(error.status, status);
    return true;
  });
}

function fixture(
  t: { after(fn: () => void): void },
  options: {
    maxHistory?: number;
    deliver?: (request: ScheduleDeliveryRequest) => Promise<ScheduleDeliveryResult>;
  } = {},
) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  let now = BASE;
  let counter = 0;
  const statuses = new Map<string, ScheduleSessionAvailability>();
  const delivered: ScheduleDeliveryRequest[] = [];
  const newSessionId = () => `reserved-${++counter}`;
  const makeService = (overrides: Partial<ScheduleServiceOptions> = {}) => new ScheduleService(db, {
    clock: () => now,
    ...(options.maxHistory !== undefined ? { maxHistory: options.maxHistory } : {}),
    newSessionId,
    sessionStatus: (id) => id === main.sessionId ? (statuses.get(id) ?? "active") : (statuses.get(id) ?? "missing"),
    deliver: async (request) => {
      delivered.push(request);
      if (options.deliver) return await options.deliver(request);
      if (request.createSession) statuses.set(request.targetSessionId, "active");
      return { sessionId: request.targetSessionId, runId: `run-${delivered.length}` };
    },
    ...overrides,
  });
  const service = makeService();
  return {
    db, service, delivered, statuses, makeService,
    advance: (ms: number) => { now += ms; },
    setTime: (ms: number) => { now = ms; },
    now: () => now,
  };
}

test("create validates fields, enforces the 60 second floor and caps active tasks per owner", (t) => {
  const { service } = fixture(t);
  expectCode(() => service.create(main, input({ title: "x".repeat(121) })), "SCHEDULE_INVALID_INPUT", 400);
  expectCode(() => service.create(main, input({ title: "   " })), "SCHEDULE_INVALID_INPUT", 400);
  expectCode(() => service.create(main, input({ prompt: "" })), "SCHEDULE_INVALID_INPUT", 400);
  expectCode(() => service.create(main, input({ target: "somewhere" as never })), "SCHEDULE_INVALID_TARGET", 400);
  expectCode(() => service.create(main, input({ timing: { kind: "every", seconds: 59 } })), "SCHEDULE_INTERVAL_TOO_SHORT", 400);
  expectCode(() => service.create(main, input({ timing: { kind: "after", seconds: 30 } })), "SCHEDULE_INTERVAL_TOO_SHORT", 400);
  expectCode(() => service.create(main, input({ timing: { kind: "cron", expression: "*/5 * * * *" } as never })), "SCHEDULE_INVALID_TIMING", 400);

  const created = service.create(main, input({ timing: { kind: "every", seconds: 60 } }));
  assert.equal(created.state, "active");
  assert.equal(created.timing.kind, "every");
  assert.equal(created.timing.intervalSeconds, 60);
  assert.equal(created.nextAt, iso(BASE + 60_000));
  assert.equal(created.createdAt, iso(BASE));
  assert.equal(created.updatedAt, iso(BASE));

  for (let index = 1; index < MAX_ACTIVE_SCHEDULES_PER_OWNER; index++) service.create(main, input());
  expectCode(() => service.create(main, input()), "SCHEDULE_QUOTA_EXCEEDED", 409);
  const paused = service.pause(main, created.id);
  assert.equal(paused.state, "paused");
  assert.equal(paused.nextAt, undefined);
  expectCode(() => service.create(main, input()), "SCHEDULE_QUOTA_EXCEEDED", 409);
  service.delete(main, created.id);
  assert.equal(service.create(main, input()).state, "active");
  // Another owner has an independent quota and cannot see these tasks.
  assert.equal(service.list(other).total, 0);
  assert.equal(service.create(other, input()).state, "active");
});

test("a due one-shot task delivers exactly once and is recorded in history", async (t) => {
  const fixtureState = fixture(t);
  const { service, delivered, advance } = fixtureState;
  const task = service.create(main, input({ title: "Remind me", prompt: "Check the deployment", timing: { kind: "after", seconds: 60 } }));
  advance(59_000);
  assert.equal(await service.tick(), 0);
  assert.equal(delivered.length, 0);
  advance(1_000);
  assert.equal(await service.tick(), 1);
  assert.equal(delivered.length, 1);
  const request = delivered[0]!;
  assert.equal(request.prompt, "Check the deployment");
  assert.equal(request.target, "this_session");
  assert.equal(request.targetSessionId, main.sessionId);
  assert.equal(request.createSession, false);
  assert.equal(request.dueAt, BASE + 60_000);
  const ended = service.get(main, task.id);
  assert.equal(ended.state, "ended");
  assert.equal(ended.nextAt, undefined);
  assert.equal(ended.lastDelivery?.state, "delivered");
  assert.equal(ended.lastDelivery?.runId, "run-1");
  assert.equal(ended.lastDelivery?.targetSessionId, main.sessionId);
  const history = service.history(main, task.id);
  assert.equal(history.length, 1);
  assert.equal(history[0]!.state, "delivered");
  assert.equal(history[0]!.dueAt, iso(BASE + 60_000));
  assert.equal(history[0]!.deliveredAt, iso(BASE + 60_000));
  assert.equal(await service.tick(), 0, "an ended task is never delivered again");
});

test("restart reloads tasks and missed occurrences deliver at most once before the next future slot", async (t) => {
  const state = fixture(t);
  const { service, delivered, advance } = state;
  const task = service.create(main, input({ timing: { kind: "every", seconds: 300 } }));
  advance(1_000_000); // several intervals missed while offline
  assert.equal(await service.tick(), 1);
  assert.equal(delivered.length, 1);
  const afterFirst = service.get(main, task.id);
  assert.equal(afterFirst.state, "active");
  assert.equal(afterFirst.nextAt, iso(BASE + 1_200_000));
  assert.equal(afterFirst.lastDelivery?.state, "delivered");

  // A fresh service on the same database is a restart: the stored task reloads.
  const restarted = state.makeService();
  advance(100_000); // t = 1_100_000, still before the next slot
  assert.equal(await restarted.tick(), 0);
  advance(200_000); // t = 1_300_000, one slot after the next
  assert.equal(await restarted.tick(), 1);
  assert.equal(delivered.length, 2, "one delivery, not a burst of missed slots");
  const afterSecond = restarted.get(main, task.id);
  assert.equal(afterSecond.nextAt, iso(BASE + 1_500_000));
  assert.equal(await restarted.tick(), 0);
  assert.equal(restarted.history(main, task.id).length, 2);
});

test("pause prevents delivery and resume computes a future occurrence", async (t) => {
  const { service, delivered, advance, now } = fixture(t);
  const task = service.create(main, input({ timing: { kind: "every", seconds: 60 } }));
  advance(30_000);
  const paused = service.pause(main, task.id);
  assert.equal(paused.state, "paused");
  assert.equal(paused.nextAt, undefined);
  assert.equal(service.pause(main, task.id).state, "paused", "pause is idempotent");
  advance(170_000); // t = 200_000, several slots passed while paused
  assert.equal(await service.tick(), 0);
  assert.equal(delivered.length, 0);
  const resumed = service.resume(main, task.id);
  assert.equal(resumed.state, "active");
  assert.equal(resumed.nextAt, iso(BASE + 240_000), "next cadence slot strictly after now");
  assert.ok(Date.parse(resumed.nextAt!) > now());
  advance(39_000);
  assert.equal(await service.tick(), 0);
  advance(1_000);
  assert.equal(await service.tick(), 1);
  assert.equal(delivered.length, 1);
  assert.equal(service.get(main, task.id).nextAt, iso(BASE + 300_000));
});

test("resume rejects exhausted one-shot and bounded rules, and delete removes history", async (t) => {
  const { service, advance } = fixture(t);
  const after = service.create(main, input({ timing: { kind: "after", seconds: 60 } }));
  advance(10_000);
  service.pause(main, after.id);
  advance(100_000);
  expectCode(() => service.resume(main, after.id), "SCHEDULE_RULE_EXHAUSTED", 409);
  assert.equal(service.get(main, after.id).state, "paused", "a refused resume leaves the task paused");

  const rrule = service.create(main, input({
    timing: { kind: "rrule", rrule: "DTSTART:20260101T010000Z\nRRULE:FREQ=DAILY;COUNT=1" },
  }));
  service.pause(main, rrule.id);
  advance(2 * 60 * 60 * 1000);
  expectCode(() => service.resume(main, rrule.id), "SCHEDULE_RULE_EXHAUSTED", 409);

  const delivered = service.create(main, input({ timing: { kind: "after", seconds: 60 } }));
  advance(60_000);
  assert.equal(await service.tick(), 1);
  assert.equal(service.history(main, delivered.id).length, 1);
  expectCode(() => service.resume(main, delivered.id), "SCHEDULE_RULE_EXHAUSTED", 409);
  assert.deepEqual(service.delete(main, delivered.id), { id: delivered.id, deleted: true });
  expectCode(() => service.get(main, delivered.id), "SCHEDULE_NOT_FOUND", 404);
  expectCode(() => service.history(main, delivered.id), "SCHEDULE_NOT_FOUND", 404);
});

test("tasks are scoped to their owner and expectedUpdatedAt rejects stale edits", (t) => {
  const { service } = fixture(t);
  const task = service.create(main, input());
  expectCode(() => service.get(other, task.id), "SCHEDULE_NOT_FOUND", 404);
  expectCode(() => service.pause(other, task.id), "SCHEDULE_NOT_FOUND", 404);
  expectCode(() => service.delete(other, task.id), "SCHEDULE_NOT_FOUND", 404);
  expectCode(() => service.view(other, task.id), "SCHEDULE_NOT_FOUND", 404);

  const stale = task.updatedAt;
  const updated = service.update(main, task.id, { title: "Renamed", prompt: "Updated prompt", expectedUpdatedAt: stale });
  assert.equal(updated.title, "Renamed");
  assert.equal(updated.prompt, "Updated prompt");
  assert.notEqual(updated.updatedAt, stale);
  expectCode(() => service.update(main, task.id, { title: "Lost update", expectedUpdatedAt: stale }), "SCHEDULE_CONFLICT", 409);
  expectCode(() => service.pause(main, task.id, stale), "SCHEDULE_CONFLICT", 409);
  expectCode(() => service.delete(main, task.id, stale), "SCHEDULE_CONFLICT", 409);
  assert.equal(service.get(main, task.id).title, "Renamed");
});

test("new_once reserves one Session and reuses it, while new creates one per delivery", async (t) => {
  const { service, delivered, advance, statuses } = fixture(t);
  const newOnce = service.create(main, input({ target: "new_once", timing: { kind: "every", seconds: 60 } }));
  assert.ok(newOnce.targetSessionId?.startsWith("reserved-"));
  const reserved = newOnce.targetSessionId!;
  advance(60_000);
  assert.equal(await service.tick(), 1);
  assert.equal(delivered[0]!.targetSessionId, reserved);
  assert.equal(delivered[0]!.createSession, true);
  advance(60_000);
  assert.equal(await service.tick(), 1);
  assert.equal(delivered[1]!.targetSessionId, reserved);
  assert.equal(delivered[1]!.createSession, false);
  assert.equal(statuses.get(reserved), "active");

  const fresh = service.create(main, input({ target: "new", prompt: "fresh run", timing: { kind: "every", seconds: 60 } }));
  assert.equal(fresh.targetSessionId, undefined);
  advance(60_000);
  assert.equal(await service.tick(), 2, "both recurring tasks are due");
  advance(60_000);
  assert.equal(await service.tick(), 2);
  const newDeliveries = delivered.filter((request) => request.prompt === "fresh run");
  assert.equal(newDeliveries.length, 2);
  assert.equal(newDeliveries[0]!.createSession, true);
  assert.equal(newDeliveries[1]!.createSession, true);
  assert.notEqual(newDeliveries[0]!.targetSessionId, newDeliveries[1]!.targetSessionId);
  assert.notEqual(newDeliveries[0]!.targetSessionId, reserved);
});

test("an unavailable or archived target records one failure and pauses instead of retrying", async (t) => {
  const state = fixture(t);
  const { service, delivered, advance, statuses } = state;
  const task = service.create(main, input({ timing: { kind: "every", seconds: 60 } }));
  statuses.set(main.sessionId, "archived");
  advance(60_000);
  assert.equal(await service.tick(), 1);
  assert.equal(delivered.length, 0);
  const paused = service.get(main, task.id);
  assert.equal(paused.state, "paused");
  assert.equal(paused.nextAt, undefined);
  assert.equal(paused.lastDelivery?.state, "failed");
  assert.match(paused.lastDelivery?.error ?? "", /target_session_archived/);
  assert.equal(service.history(main, task.id)[0]!.state, "failed");
  advance(600_000);
  assert.equal(await service.tick(), 0, "a paused task does not retry endlessly");
  assert.equal(delivered.length, 0);

  statuses.set(main.sessionId, "active");
  const newOnce = service.create(main, input({ target: "new_once", timing: { kind: "every", seconds: 60 } }));
  advance(60_000);
  assert.equal(await service.tick(), 1);
  assert.equal(delivered.length, 1, "the second task still delivered");
  assert.equal(delivered[0]!.targetSessionId, newOnce.targetSessionId);
  statuses.set(newOnce.targetSessionId!, "archived");
  advance(60_000);
  assert.equal(await service.tick(), 1);
  const pausedNewOnce = service.get(main, newOnce.id);
  assert.equal(pausedNewOnce.state, "paused");
  assert.match(pausedNewOnce.lastDelivery?.error ?? "", /target_session_archived/);
  assert.equal(delivered.length, 1, "an archived new_once target is not recreated");
});

test("a missing target or failed delivery is recorded and never retried at the same slot", async (t) => {
  const state = fixture(t, {
    deliver: async (request) => {
      if (request.prompt === "target gone") throw new ScheduleTargetUnavailableError("Target Project was not found");
      throw new Error("model unavailable");
    },
  });
  const { service, advance, statuses } = state;
  const missing = service.create(main, input({ prompt: "missing target", timing: { kind: "every", seconds: 60 } }));
  statuses.set(main.sessionId, "missing");
  advance(60_000);
  assert.equal(await service.tick(), 1);
  assert.equal(service.get(main, missing.id).state, "paused");
  assert.match(service.get(main, missing.id).lastDelivery?.error ?? "", /target_session_missing/);
  statuses.set(main.sessionId, "active");

  const gone = service.create(main, input({ prompt: "target gone", timing: { kind: "every", seconds: 60 } }));
  advance(60_000);
  assert.equal(await service.tick(), 1);
  assert.equal(service.get(main, gone.id).state, "paused");
  assert.equal(service.get(main, gone.id).lastDelivery?.state, "failed");
  assert.match(service.get(main, gone.id).lastDelivery?.error ?? "", /Target Project was not found/);

  const flaky = service.create(main, input({ prompt: "flaky", timing: { kind: "every", seconds: 60 } }));
  advance(60_000);
  assert.equal(await service.tick(), 1);
  const failedOnce = service.get(main, flaky.id);
  assert.equal(failedOnce.state, "active");
  assert.equal(failedOnce.lastDelivery?.state, "failed");
  assert.equal(failedOnce.lastDelivery?.error, "model unavailable");
  assert.equal(failedOnce.nextAt, iso(state.now() + 60_000));
  assert.equal(await service.tick(), 0, "the failed slot is not retried within the same tick");
  advance(60_000);
  assert.equal(await service.tick(), 1);
  assert.equal(service.history(main, flaky.id).length, 2, "the next occurrence is attempted normally");
  service.pause(main, flaky.id);

  const once = service.create(main, input({ prompt: "flaky", timing: { kind: "after", seconds: 60 } }));
  advance(60_000);
  assert.equal(await service.tick(), 1);
  assert.equal(service.get(main, once.id).state, "ended");
  assert.equal(service.history(main, once.id).length, 1);
});

test("delivery history is bounded and update/pause/resume manage the task definition", async (t) => {
  const { service, advance } = fixture(t);
  assert.equal(MAX_SCHEDULE_HISTORY, 50);
  const task = service.create(main, input({ timing: { kind: "every", seconds: 60 } }));
  for (let index = 0; index < 55; index++) {
    advance(60_000);
    assert.equal(await service.tick(), 1);
  }
  const history = service.history(main, task.id);
  assert.equal(history.length, MAX_SCHEDULE_HISTORY);
  assert.equal(service.history(main, task.id, 5).length, 5);
  const current = service.get(main, task.id);
  assert.equal(current.lastDelivery?.state, "delivered");

  const paused = service.update(main, task.id, { active: false });
  assert.equal(paused.state, "paused");
  assert.equal(paused.nextAt, undefined);
  const resumed = service.update(main, task.id, { active: true });
  assert.equal(resumed.state, "active");
  assert.ok(resumed.nextAt && Date.parse(resumed.nextAt) > Date.parse(resumed.updatedAt) - 1);
  const retimed = service.update(main, task.id, { timing: { kind: "every", seconds: 120 }, prompt: "New prompt" });
  assert.equal(retimed.timing.intervalSeconds, 120);
  assert.equal(retimed.prompt, "New prompt");
  const switched = service.update(main, task.id, { target: "new_once" });
  assert.ok(switched.targetSessionId?.startsWith("reserved-"));
  const cleared = service.update(main, task.id, { target: "this_session" });
  assert.equal(cleared.targetSessionId, undefined);
  expectCode(() => service.update(main, task.id, { active: false, timing: { kind: "every", seconds: 60 } }), "SCHEDULE_INVALID_INPUT", 400);
  expectCode(() => service.list(main, { limit: 101 }), "SCHEDULE_INVALID_INPUT", 400);
  expectCode(() => service.list(main, { offset: -1 }), "SCHEDULE_INVALID_INPUT", 400);
});

test("list filters by active state with pagination", (t) => {
  const { service } = fixture(t);
  const first = service.create(main, input({ title: "One" }));
  const second = service.create(main, input({ title: "Two" }));
  const third = service.create(main, input({ title: "Three" }));
  service.pause(main, second.id);
  assert.equal(service.list(main).total, 3);
  assert.deepEqual(service.list(main, { active: true }).schedules.map((task) => task.id).sort(), [first.id, third.id].sort());
  assert.deepEqual(service.list(main, { active: false }).schedules.map((task) => task.id), [second.id]);
  const page = service.list(main, { limit: 1, offset: 1 });
  assert.equal(page.total, 3);
  assert.equal(page.schedules.length, 1);
  assert.equal(service.listSession(main.sessionId).total, 3);
  const history = service.historyForSession(main.sessionId, first.id);
  assert.deepEqual(history, []);
});

test("H4: pausing a task while its delivery handler is awaiting stops later slots and records one delivery", async (t) => {
  let gate: ReturnType<typeof deferred<ScheduleDeliveryResult>> | undefined;
  const state = fixture(t, {
    deliver: async (request) => await gate!.promise.then(() => ({ sessionId: request.targetSessionId, runId: "run-in-flight" })),
  });
  const { service, delivered, advance } = state;
  const task = service.create(main, input({ timing: { kind: "every", seconds: 60 } }));
  advance(60_000);
  gate = deferred();
  const pending = service.tick();
  assert.equal(delivered.length, 1, "the handler started and is awaiting its result");
  const paused = service.pause(main, task.id);
  assert.equal(paused.state, "paused");
  assert.equal(paused.nextAt, undefined);
  gate.resolve({ sessionId: main.sessionId });
  assert.equal(await pending, 1);
  const after = service.get(main, task.id);
  assert.equal(after.state, "paused");
  assert.equal(after.nextAt, undefined);
  assert.equal(after.lastDelivery?.state, "delivered");
  assert.equal(after.lastDelivery?.runId, "run-in-flight");
  assert.equal(service.history(main, task.id).length, 1, "the in-flight delivery is recorded once");
  advance(600_000);
  assert.equal(await service.tick(), 0, "the paused task delivers no further occurrence");
  assert.equal(delivered.length, 1);
  assert.equal(service.history(main, task.id).length, 1);
});

test("H4: updating a task while its delivery handler is awaiting keeps the edit and records one delivery", async (t) => {
  let gate: ReturnType<typeof deferred<ScheduleDeliveryResult>> | undefined;
  const state = fixture(t, {
    deliver: async (request) => await gate!.promise.then(() => ({ sessionId: request.targetSessionId, runId: "run-edited" })),
  });
  const { service, delivered, advance } = state;
  const task = service.create(main, input({ timing: { kind: "every", seconds: 60 } }));
  advance(60_000);
  gate = deferred();
  const pending = service.tick();
  assert.equal(delivered.length, 1);
  const edited = service.update(main, task.id, { prompt: "Edited prompt", timing: { kind: "every", seconds: 120 } });
  assert.equal(edited.prompt, "Edited prompt");
  assert.equal(edited.timing.intervalSeconds, 120);
  assert.equal(edited.state, "active");
  assert.equal(edited.nextAt, iso(BASE + 180_000));
  gate.resolve({ sessionId: main.sessionId });
  assert.equal(await pending, 1);
  const after = service.get(main, task.id);
  assert.equal(after.prompt, "Edited prompt");
  assert.equal(after.state, "active");
  assert.equal(after.nextAt, iso(BASE + 180_000), "recording the in-flight delivery does not overwrite the edited next time");
  assert.equal(after.lastDelivery?.state, "delivered");
  assert.equal(after.lastDelivery?.runId, "run-edited");
  assert.equal(service.history(main, task.id).length, 1);
  advance(60_000); // t = 120 s, the old cadence slot
  assert.equal(await service.tick(), 0, "the superseded cadence slot is not delivered");
  advance(60_000); // t = 180 s, the edited cadence slot
  assert.equal(await service.tick(), 1);
  assert.equal(delivered.length, 2);
  assert.equal(delivered[1]!.prompt, "Edited prompt");
  assert.equal(service.get(main, task.id).nextAt, iso(BASE + 300_000));
  assert.equal(service.history(main, task.id).length, 2);
});

test("H4: concurrent tick calls deliver a due occurrence exactly once", async (t) => {
  let gate: ReturnType<typeof deferred<ScheduleDeliveryResult>> | undefined;
  const state = fixture(t, {
    deliver: async (request) => await gate!.promise.then(() => ({ sessionId: request.targetSessionId, runId: "run-once" })),
  });
  const { service, delivered, advance, db } = state;
  const task = service.create(main, input({ timing: { kind: "every", seconds: 60 } }));
  advance(60_000);
  gate = deferred();
  const first = service.tick();
  const second = service.tick();
  assert.equal(await second, 0, "a concurrent tick skips while a delivery pass is in flight");
  assert.equal(delivered.length, 1);
  gate.resolve({ sessionId: main.sessionId });
  assert.equal(await first, 1);
  assert.equal(delivered.length, 1);
  assert.equal(await service.tick(), 0, "the claimed slot is not delivered again after the pass finishes");
  assert.equal(delivered.length, 1);
  const after = service.get(main, task.id);
  assert.equal(after.state, "active");
  assert.equal(after.nextAt, iso(BASE + 120_000));
  assert.equal(after.lastDelivery?.state, "delivered");
  const historyRows = Number((db.prepare("SELECT COUNT(*) AS count FROM schedule_deliveries WHERE schedule = ?").get(task.id) as { count: number }).count);
  assert.equal(historyRows, 1, "exactly one history entry exists for the occurrence");
  assert.equal(service.history(main, task.id).length, 1);
});

test("H5: deleting a task while its delivery handler is awaiting leaves no orphan history", async (t) => {
  let gate: ReturnType<typeof deferred<ScheduleDeliveryResult>> | undefined;
  const state = fixture(t, {
    deliver: async (request) => await gate!.promise.then(() => ({ sessionId: request.targetSessionId, runId: "run-orphan" })),
  });
  const { service, delivered, advance, db } = state;
  const task = service.create(main, input({ timing: { kind: "every", seconds: 60 } }));
  advance(60_000);
  gate = deferred();
  const pending = service.tick();
  assert.equal(delivered.length, 1);
  assert.deepEqual(service.delete(main, task.id), { id: task.id, deleted: true });
  gate.resolve({ sessionId: main.sessionId });
  assert.equal(await pending, 1);
  expectCode(() => service.get(main, task.id), "SCHEDULE_NOT_FOUND", 404);
  expectCode(() => service.history(main, task.id), "SCHEDULE_NOT_FOUND", 404);
  assert.equal(countHistoryOf(db, task.id), 0, "a successful in-flight delivery leaves no orphan history after delete");
  advance(600_000);
  assert.equal(await service.tick(), 0);
  assert.equal(delivered.length, 1);
  assert.equal(countHistoryOf(db, task.id), 0);

  // A failing in-flight delivery after delete also leaves no orphan history.
  let failingGate: ReturnType<typeof deferred<ScheduleDeliveryResult>> | undefined;
  const failing = fixture(t, {
    deliver: async () => {
      await failingGate!.promise;
      throw new Error("handler exploded");
    },
  });
  const second = failing.service.create(main, input({ prompt: "Fails after delete", timing: { kind: "every", seconds: 60 } }));
  failing.advance(60_000);
  failingGate = deferred();
  const failingPending = failing.service.tick();
  assert.equal(failing.delivered.length, 1);
  failing.service.delete(main, second.id);
  failingGate.resolve({ sessionId: main.sessionId });
  assert.equal(await failingPending, 1);
  expectCode(() => failing.service.history(main, second.id), "SCHEDULE_NOT_FOUND", 404);
  assert.equal(countHistoryOf(failing.db, second.id), 0, "a failed in-flight delivery leaves no orphan history after delete");
});

test("H5: without a delivery handler due occurrences stay unclaimed and a later process delivers at most once", async (t) => {
  const state = fixture(t);
  const { delivered, advance } = state;
  const headless = state.makeService({ deliver: undefined });
  const task = headless.create(main, input({ title: "Offline", prompt: "Offline delivery", timing: { kind: "every", seconds: 60 } }));
  advance(1_000_000); // many intervals missed with no delivery channel
  assert.equal(await headless.tick(), 0);
  assert.equal(delivered.length, 0);
  const unclaimed = headless.get(main, task.id);
  assert.equal(unclaimed.state, "active");
  assert.equal(unclaimed.nextAt, iso(BASE + 60_000), "the pending occurrence is restored, not claimed");
  assert.equal(unclaimed.updatedAt, iso(BASE), "leaving the occurrence unclaimed leaves updatedAt unchanged");
  assert.equal(unclaimed.lastDelivery, undefined);
  assert.equal(headless.history(main, task.id).length, 0);

  // Restart into a process with a delivery handler: one catch-up delivery, not a burst.
  const restarted = state.makeService();
  assert.equal(await restarted.tick(), 1);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0]!.dueAt, BASE + 60_000);
  const afterRestart = restarted.get(main, task.id);
  assert.equal(afterRestart.state, "active");
  assert.equal(afterRestart.nextAt, iso(BASE + 1_020_000), "nextAt is the first future slot, not a missed one");
  assert.equal(afterRestart.lastDelivery?.state, "delivered");
  assert.equal(afterRestart.lastDelivery?.dueAt, iso(BASE + 60_000));
  assert.equal(restarted.history(main, task.id).length, 1);
  assert.equal(await restarted.tick(), 0);
  assert.equal(delivered.length, 1);

  // Attaching a handler later with setDelivery behaves the same way at the next slot.
  advance(20_000); // t = 1 020 000, exactly the next slot
  const late = state.makeService({ deliver: undefined });
  assert.equal(await late.tick(), 0);
  assert.equal(late.get(main, task.id).nextAt, iso(BASE + 1_020_000), "the second process also leaves the occurrence unclaimed");
  assert.equal(delivered.length, 1);
  late.setDelivery(async (request) => {
    delivered.push(request);
    return { sessionId: request.targetSessionId, runId: "run-late" };
  });
  assert.equal(await late.tick(), 1);
  assert.equal(delivered.length, 2);
  const afterLate = late.get(main, task.id);
  assert.equal(afterLate.state, "active");
  assert.equal(afterLate.nextAt, iso(BASE + 1_080_000));
  assert.equal(afterLate.lastDelivery?.runId, "run-late");
  assert.equal(late.history(main, task.id).length, 2);
  assert.equal(await late.tick(), 0);
  assert.equal(delivered.length, 2);
});

test("two processes sharing one SQLite catalog deliver a due slot at most once", { timeout: 30_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "sd-schedule-cas-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dbPath = join(root, "catalog.sqlite");
  const dueAt = BASE + 60_000;
  const seed = new DatabaseSync(dbPath);
  try {
    seed.exec("PRAGMA busy_timeout = 5000");
    const setup = new ScheduleService(seed, {
      clock: () => BASE,
      newSessionId: () => "reserved",
      sessionStatus: () => "active",
    });
    setup.create(main, input({ title: "CAS", prompt: "CAS prompt", timing: { kind: "every", seconds: 60 } }));
  } finally {
    seed.close();
  }

  const readyDir = join(root, "ready");
  mkdirSync(readyDir);
  const goFile = join(root, "go");
  const deliveriesFile = join(root, "deliveries.txt");
  const serviceUrl = new URL("./service.ts", import.meta.url).href;
  const repositoryRoot = fileURLToPath(new URL("../../../../", import.meta.url));
  const driver = `
import { existsSync, appendFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { ScheduleService } from ${JSON.stringify(serviceUrl)};
const dbPath = process.env.CAS_DB_PATH;
const slotId = process.env.CAS_SLOT;
const peerId = process.env.CAS_PEER;
const readyDir = process.env.CAS_READY_DIR;
const goFile = process.env.CAS_GO_FILE;
const deliveriesFile = process.env.CAS_DELIVERIES;
const dueAt = Number(process.env.CAS_DUE_AT);
const db = new DatabaseSync(dbPath);
db.exec("PRAGMA busy_timeout = 5000");
const sleepCell = new Int32Array(new SharedArrayBuffer(4));
function waitUntil(check, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    Atomics.wait(sleepCell, 0, 0, 10);
  }
  return false;
}
const wrapped = new Proxy(db, {
  get(target, prop) {
    if (prop === "prepare") {
      return (sql) => {
        const stmt = target.prepare(sql);
        if (/^\\s*UPDATE schedules SET next_at = \\?, rrule_index = \\?, state = \\?, updated = \\? WHERE id = \\?/.test(sql)) {
          return new Proxy(stmt, {
            get(statement, key) {
              if (key === "run") {
                return (...args) => {
                  writeFileSync(readyDir + "/" + slotId, "ready");
                  if (!waitUntil(() => existsSync(readyDir + "/" + slotId) && existsSync(readyDir + "/" + peerId) && existsSync(goFile))) {
                    throw new Error("claim barrier timed out");
                  }
                  return statement.run(...args);
                };
              }
              const value = statement[key];
              return typeof value === "function" ? value.bind(statement) : value;
            },
          });
        }
        return stmt;
      };
    }
    const value = target[prop];
    return typeof value === "function" ? value.bind(target) : value;
  },
});
const service = new ScheduleService(wrapped, {
  clock: () => dueAt,
  newSessionId: () => "reserved",
  sessionStatus: () => "active",
  deliver: async (request) => {
    appendFileSync(deliveriesFile, slotId + "\\n");
    return { sessionId: request.targetSessionId, runId: "run-" + slotId };
  },
});
const attempts = await service.tick();
process.stdout.write(JSON.stringify({ attempts }) + "\\n");
db.close();
`;

  const spawnWorker = (slotId: string, peerId: string) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", driver], {
      cwd: repositoryRoot,
      env: {
        ...process.env,
        CAS_DB_PATH: dbPath,
        CAS_SLOT: slotId,
        CAS_PEER: peerId,
        CAS_READY_DIR: readyDir,
        CAS_GO_FILE: goFile,
        CAS_DELIVERIES: deliveriesFile,
        CAS_DUE_AT: String(dueAt),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    const exited = new Promise<{ code: number | null; stdout: string; output: string }>((resolveExit) => {
      child.once("exit", (code) => resolveExit({ code, stdout, output: `${stdout}\n${stderr}` }));
    });
    return { child, exited };
  };

  const first = spawnWorker("A", "B");
  const second = spawnWorker("B", "A");
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && !(existsSync(join(readyDir, "A")) && existsSync(join(readyDir, "B")))) {
    await delay(10);
  }
  assert.ok(existsSync(join(readyDir, "A")) && existsSync(join(readyDir, "B")), "both processes read the due slot before claiming");
  writeFileSync(goFile, "go");
  const [firstResult, secondResult] = await Promise.all([first.exited, second.exited]);
  assert.equal(firstResult.code, 0, firstResult.output);
  assert.equal(secondResult.code, 0, secondResult.output);
  assert.equal(
    JSON.parse(firstResult.stdout.trim()).attempts + JSON.parse(secondResult.stdout.trim()).attempts,
    1,
    `exactly one process claims and delivers: ${firstResult.output} ${secondResult.output}`,
  );
  const deliveries = existsSync(deliveriesFile) ? readFileSync(deliveriesFile, "utf8").trim().split("\n").filter(Boolean) : [];
  assert.equal(deliveries.length, 1, "the delivery handler runs exactly once across both processes");
  const finalDb = new DatabaseSync(dbPath);
  try {
    const history = finalDb.prepare("SELECT COUNT(*) AS count FROM schedule_deliveries").get() as { count: number };
    assert.equal(Number(history.count), 1, "at most one delivery row exists for the due slot");
    const row = finalDb.prepare("SELECT next_at FROM schedules").get() as { next_at: number };
    assert.ok(Number(row.next_at) > dueAt, "the claimed slot advanced to the next future occurrence");
  } finally {
    finalDb.close();
  }
});

test("archiving and deleting a Session pauses or removes its scheduled tasks", (t) => {
  const { service } = fixture(t);
  const task = service.create(main, input());
  assert.equal(service.pauseSession(main.sessionId), 1);
  assert.equal(service.get(main, task.id).state, "paused");
  assert.equal(service.pauseSession(main.sessionId), 0);
  assert.equal(service.create(other, input()).state, "active");
  service.deleteSession(main.sessionId);
  assert.equal(service.listSession(main.sessionId).total, 0);
  assert.equal(service.listSession(other.sessionId).total, 1);
});
