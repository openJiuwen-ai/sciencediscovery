// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

import type { SessionRun } from "@sciencediscovery/schema";
import { AgentNotifications } from "./agent-notifications.js";
import { AgentWatches, type WatchTargetStatus } from "./agent-watches.js";
import { NotificationDispatcher, runtimeNotice } from "./notification-dispatch.js";
import type { SessionStore } from "./store.js";

const main = { sessionId: "session", agentId: "main" };

function fixture(t: { after(fn: () => void): void }) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  let now = 1_000;
  const notifications = new AgentNotifications(db, () => false, () => now);
  const watches = new AgentWatches(db, notifications, { clock: () => now });
  const targets = new Map<string, WatchTargetStatus>();
  watches.setTargetResolver("evolve_run", async (_owner, id) => targets.get(id) ?? { status: "missing", terminal: true, missing: true });
  return { db, notifications, watches, targets, time: (value: number) => { now = value; } };
}

test("a watch is validated, idempotent per target, paused and cancelled", async (t) => {
  const { watches, notifications, targets, time } = fixture(t);
  targets.set("run-1", { status: "running", terminal: false });
  await assert.rejects(watches.create(main, { targetKind: "evolve_run", targetId: "missing" }), /not found/);
  targets.set("done", { status: "succeeded", terminal: true });
  await assert.rejects(watches.create(main, { targetKind: "evolve_run", targetId: "done" }), /already ended/);
  const created = await watches.create(main, { targetKind: "evolve_run", targetId: "run-1", timeoutSeconds: 60 });
  assert.equal(created.state, "waiting");
  assert.equal(created.lastStatus, "running");
  assert.equal(created.deadlineAt, 61_000);
  const duplicate = await watches.create(main, { targetKind: "evolve_run", targetId: "run-1" });
  assert.equal(duplicate.id, created.id, "registering the same target returns the active watch");
  assert.equal(watches.list(main).length, 1);

  time(11_000);
  const paused = watches.pause(main, created.id);
  assert.equal(paused.state, "paused");
  assert.equal(paused.pausedRemainingMs, 50_000);
  time(21_000);
  const resumed = await watches.resume(main, created.id);
  assert.equal(resumed.state, "waiting");
  assert.equal(resumed.deadlineAt, 71_000, "pausing keeps the remaining time");

  const stopped = watches.cancel(main, created.id);
  assert.equal(stopped.state, "stopped");
  assert.equal(notifications.unread(main).length, 0, "cancelling a watch writes no wake notice");
  assert.throws(() => watches.pause(main, created.id), /not running/);
});

test("active watches are capped per Agent", async (t) => {
  const { watches, targets } = fixture(t);
  for (let i = 0; i < 5; i++) {
    targets.set(`run-${i}`, { status: "running", terminal: false });
    await watches.create(main, { targetKind: "evolve_run", targetId: `run-${i}` });
  }
  targets.set("run-5", { status: "running", terminal: false });
  await assert.rejects(watches.create(main, { targetKind: "evolve_run", targetId: "run-5" }), /At most 5 active watches/);
});

test("settling a target writes one watch notice and wakes an idle owner once", async (t) => {
  const { watches, notifications, targets } = fixture(t);
  targets.set("run-1", { status: "running", terminal: false });
  const watch = await watches.create(main, { targetKind: "evolve_run", targetId: "run-1" });
  assert.equal(watches.settleTarget("evolve_run", "run-1", "succeeded"), 1);
  assert.equal(watches.settleTarget("evolve_run", "run-1", "succeeded"), 0, "a second settle is a no-op");
  const notice = notifications.unread(main);
  assert.equal(notice.length, 1);
  assert.equal(notice[0]!.kind, "watch");
  assert.equal(notice[0]!.sourceId, watch.id);
  assert.match(notice[0]!.message, /evolve_run run-1 finished with status succeeded/);
  const records = runtimeNotice(notifications.prepareDelivery(main)!).records!;
  assert.deepEqual(records, [{ agentId: "main", kind: "watch", message: notice[0]!.message, sourceId: watch.id }]);
  assert.equal(runtimeNotice(notifications.prepareDelivery(main)!).watches, 1);
  assert.equal(watches.get(main, watch.id)!.state, "completed");

  let enqueued = 0; const runs: SessionRun[] = [];
  const store = { notifications, watches, getSession: () => ({}), listSessionRuns: async () => runs } as unknown as SessionStore;
  const dispatcher = new NotificationDispatcher(store, async () => { enqueued++; const run = { status: "queued" } as SessionRun; runs.push(run); return run; }, () => {});
  await dispatcher.tick();
  await dispatcher.tick();
  assert.equal(enqueued, 1, "exactly one wake for the watch notice");
});

test("a paused watch records the terminal status but settles only on resume", async (t) => {
  const { watches, notifications, targets, time } = fixture(t);
  targets.set("run-1", { status: "running", terminal: false });
  const watch = await watches.create(main, { targetKind: "evolve_run", targetId: "run-1" });
  watches.pause(main, watch.id);
  targets.set("run-1", { status: "failed", terminal: true });
  assert.equal(watches.settleTarget("evolve_run", "run-1", "failed"), 0);
  assert.equal(notifications.unread(main).length, 0);
  assert.equal(watches.get(main, watch.id)!.state, "paused");
  time(20_000);
  const resumed = await watches.resume(main, watch.id);
  assert.equal(resumed.state, "completed");
  assert.equal(notifications.unread(main).length, 1);
  assert.match(notifications.unread(main)[0]!.message, /finished with status failed/);
});

test("deadline writes a timeout notice with the last known status, or settles a finished target", async (t) => {
  const { watches, notifications, targets, time } = fixture(t);
  targets.set("run-1", { status: "running", terminal: false });
  const first = await watches.create(main, { targetKind: "evolve_run", targetId: "run-1", timeoutSeconds: 10 });
  time(11_000);
  assert.equal(await watches.pollDeadlines(), 1);
  const timedOut = watches.get(main, first.id)!;
  assert.equal(timedOut.state, "timed_out");
  assert.match(notifications.unread(main)[0]!.message, /timed out.*last known status: running/);

  notifications.acknowledge(notifications.prepareDelivery(main)!);
  targets.set("run-2", { status: "running", terminal: false });
  const second = await watches.create(main, { targetKind: "evolve_run", targetId: "run-2", timeoutSeconds: 10 });
  targets.set("run-2", { status: "succeeded", terminal: true });
  time(22_000);
  assert.equal(await watches.pollDeadlines(), 1);
  assert.equal(watches.get(main, second.id)!.state, "completed");
  assert.match(notifications.unread(main)[0]!.message, /finished with status succeeded/);
});

test("boot reconciliation settles finished targets, stops gone sessions and keeps running ones", async (t) => {
  const { watches, notifications, targets } = fixture(t);
  const states = new Map<string, "active" | "archived" | "missing">();
  watches.setSessionAvailable((sessionId) => states.get(sessionId) ?? "active");
  targets.set("running", { status: "running", terminal: false });
  targets.set("finished", { status: "running", terminal: false });
  targets.set("gone", { status: "running", terminal: false });
  const running = await watches.create(main, { targetKind: "evolve_run", targetId: "running" });
  const finished = await watches.create(main, { targetKind: "evolve_run", targetId: "finished" });
  const gone = await watches.create(main, { targetKind: "evolve_run", targetId: "gone" });
  const archivedOwner = { sessionId: "archived-session", agentId: "main" };
  targets.set("archived-run", { status: "running", terminal: false });
  const archived = await watches.create(archivedOwner, { targetKind: "evolve_run", targetId: "archived-run" });
  states.set("archived-session", "archived");
  targets.set("finished", { status: "failed", terminal: true });
  targets.set("gone", { status: "missing", terminal: true, missing: true });

  await watches.reconcile();
  assert.equal(watches.get(main, running.id)!.state, "waiting");
  assert.equal(watches.get(main, finished.id)!.state, "completed");
  assert.equal(watches.get(main, gone.id)!.state, "completed");
  assert.equal(watches.get(main, gone.id)!.finishReason, "target_missing");
  assert.equal(watches.get(archivedOwner, archived.id)!.state, "stopped");
  const ownerNotices = notifications.unread(main);
  assert.equal(ownerNotices.filter((item) => item.kind === "watch").length, 2);
  assert.equal(notifications.unread(archivedOwner).length, 0, "an archived session is never woken");
});

test("missing targets stop a watch; deleting a session drops its watches", async (t) => {
  const { watches, notifications, targets } = fixture(t);
  targets.set("run-1", { status: "running", terminal: false });
  const watch = await watches.create(main, { targetKind: "evolve_run", targetId: "run-1" });
  assert.equal(watches.settleMissing("evolve_run", "run-1"), 1);
  assert.equal(watches.get(main, watch.id)!.finishReason, "target_missing");
  assert.match(notifications.unread(main)[0]!.message, /no longer exists/);
  assert.equal(watches.snapshot("session", "main") instanceof Array, true);
  watches.deleteSession("session");
  assert.equal(watches.list(main).length, 0);
});

test("parallel creates for the same target stay idempotent and respect the cap", async (t) => {
  const db = new DatabaseSync(":memory:"); t.after(() => db.close());
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const notifications = new AgentNotifications(db, () => false);
  const watches = new AgentWatches(db, notifications);
  let calls = 0;
  watches.setTargetResolver("evolve_run", async () => {
    calls += 1;
    await gate;
    return { status: "running", terminal: false };
  });
  const creates = Promise.all([
    watches.create(main, { targetKind: "evolve_run", targetId: "run-1" }),
    watches.create(main, { targetKind: "evolve_run", targetId: "run-1" }),
  ]);
  await new Promise((resolve) => setTimeout(resolve, 5));
  release!();
  const [a, b] = await creates;
  assert.equal(a.id, b.id);
  assert.equal(watches.list(main).length, 1);
  assert.ok(calls >= 1);
});

test("cancelling while a deadline resolver is in flight keeps the watch stopped and writes no notice", async (t) => {
  const db = new DatabaseSync(":memory:"); t.after(() => db.close());
  let now = 1_000;
  const notifications = new AgentNotifications(db, () => false, () => now);
  const watches = new AgentWatches(db, notifications, { clock: () => now });
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let creates = 0;
  watches.setTargetResolver("evolve_run", async () => {
    creates += 1;
    if (creates > 1) await gate;
    return { status: "running", terminal: false };
  });
  const watch = await watches.create(main, { targetKind: "evolve_run", targetId: "run-1", timeoutSeconds: 10 });
  now = 11_000;
  const polling = watches.pollDeadlines();
  await new Promise((resolve) => setTimeout(resolve, 5));
  watches.cancel(main, watch.id);
  release!();
  assert.equal(await polling, 0);
  assert.equal(watches.get(main, watch.id)!.state, "stopped");
  assert.equal(notifications.unread(main).length, 0);
});

test("a restarted watch re-checks an out-of-process research and wakes when it finishes", async (t) => {
  const db = new DatabaseSync(":memory:"); t.after(() => db.close());
  let now = 1_000;
  const notifications = new AgentNotifications(db, () => false, () => now);
  const first = new AgentWatches(db, notifications, { clock: () => now });
  first.setTargetResolver("idea_research", async () => ({ status: "running", terminal: false }));
  const watch = await first.create(main, { targetKind: "idea_research", targetId: "research-1", timeoutSeconds: 3600 });
  // A new process has no in-memory grant; the periodic re-check observes the end.
  const restarted = new AgentWatches(db, notifications, { clock: () => now });
  restarted.setTargetResolver("idea_research", async () => ({ status: "completed", terminal: true }));
  now = 1_000 + 16_000;
  await restarted.pollDeadlines();
  assert.equal(restarted.get(main, watch.id)!.state, "completed");
  assert.equal(notifications.unread(main).length, 1);
  assert.match(notifications.unread(main)[0]!.message, /finished with status completed/);
});
