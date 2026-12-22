// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";

import { AgentNotifications } from "./agent-notifications.js";
import { SessionStore } from "./store.js";
import { versioningAuthorities } from "./agent-run/versioning-authorities.js";
import { VersionStore } from "@sciencediscovery/cas";

const main = { sessionId: "session", agentId: "main" };
const child = { ...main, agentId: "child" };

function fixture(context: TestContext) {
  const db = new DatabaseSync(":memory:");
  context.after(() => db.close());
  let now = 1_000;
  let archived = false;
  const inbox = new AgentNotifications(db, () => archived, () => now);
  return { inbox, db, time: (value: number) => { now = value; }, archive: () => { archived = true; } };
}

test("completion is idempotent, scoped to its Agent, and retained until acknowledged", (context) => {
  const { inbox } = fixture(context);
  inbox.complete(main, "execution-1", "Execution completed; inspect the result");
  inbox.complete(main, "execution-1", "duplicate notification");
  assert.equal(inbox.unread(main).length, 1);
  assert.equal(inbox.unread(child).length, 0);
  const batch = inbox.prepareDelivery(main)!;
  assert.match(batch.notifications[0]!.message, /inspect the result/);
  // Reading is not delivery. A failed wake can read the same notice again.
  assert.deepEqual(inbox.prepareDelivery(main), batch);
  assert.equal(inbox.acknowledge(batch), true);
  assert.equal(inbox.prepareDelivery(main), undefined);
});

test("a result the owner already read is marked read by source, leaving other records and owners unread", (context) => {
  const { inbox, time } = fixture(context);
  inbox.complete(main, "seen", "Finished while the model was waiting");
  inbox.complete(main, "unseen", "Finished in the background");
  inbox.complete(child, "seen", "Same execution id, different owner");
  inbox.createTimer(main, { dueAt: 2_000, message: "Check later" });
  time(2_000);
  inbox.poll();
  assert.equal(inbox.markRead(main, "execution", "seen"), true);
  assert.equal(inbox.markRead(main, "execution", "seen"), false, "marking twice is idempotent");
  assert.equal(inbox.markRead(main, "execution", "never-recorded"), false);
  // The timer for the same owner and the child's own record are untouched.
  assert.deepEqual(inbox.unread(main).map((notice) => `${notice.kind}:${notice.sourceId}`).sort(), ["execution:unseen", "timer:" + inbox.timers(main)[0]!.id].sort());
  assert.equal(inbox.unread(child).length, 1);
  assert.deepEqual(inbox.pendingOwners().map((owner) => owner.agentId).sort(), ["child", "main"]);
  inbox.markRead(main, "execution", "unseen");
  inbox.markRead(main, "timer", inbox.timers(main)[0]!.id);
  assert.equal(inbox.prepareDelivery(main), undefined, "an owner with nothing unread is not woken");
  assert.deepEqual(inbox.pendingOwners().map((owner) => owner.agentId), ["child"]);
});

test("stop invalidates a prepared delivery and cancels timers but retains completion records", (context) => {
  const { inbox, time } = fixture(context);
  inbox.createTimer(main, { dueAt: 2_000, message: "Check progress" });
  inbox.createTimer(child, { dueAt: 2_000, message: "Check child progress" });
  inbox.complete(main, "execution-1", "Finished before stop");
  const stale = inbox.prepareDelivery(main)!;
  inbox.stop(main.sessionId);
  inbox.complete(main, "execution-2", "Finished after stop");
  assert.equal(inbox.deliveryAllowed(stale), false);
  assert.equal(inbox.acknowledge(stale), false);
  assert.equal(inbox.prepareDelivery(main), undefined);
  assert.throws(() => inbox.createTimer(main, { dueAt: 2_000, message: "Invalid" }), /stopped/);
  time(3_000);
  inbox.poll();
  assert.equal(inbox.timers(main)[0]!.state, "cancelled");
  assert.equal(inbox.timers(child)[0]!.state, "cancelled");
  inbox.resume(main.sessionId);
  assert.equal(inbox.acknowledge(stale), false, "resume must not validate a pre-stop batch");
  const resumed = inbox.prepareDelivery(main)!;
  assert.equal(resumed.notifications.length, 2);
  assert.ok(resumed.notifications.every((item) => item.kind === "execution"));
  assert.equal(inbox.acknowledge(resumed), true);
});

test("resuming a child reopens a stopped Session and leaves other individually stopped agents stopped", (context) => {
  const { inbox } = fixture(context);
  const sibling = { ...main, agentId: "subagent:sibling" };
  inbox.createTimer(child, { dueAt: 2_000, message: "Child reminder" });
  inbox.createTimer(main, { dueAt: 2_000, message: "Parent reminder" });
  inbox.stopAgent(child);
  inbox.stopAgent(sibling);
  inbox.complete(child, "child-execution", "Child result ready");
  assert.equal(inbox.prepareDelivery(child), undefined);
  assert.equal(inbox.canWakeAgent(main), true);
  assert.equal(inbox.timers(main)[0]!.state, "pending");
  inbox.stop(main.sessionId);
  inbox.resumeAgent(child);
  assert.equal(inbox.canWakeAgent(main), true);
  assert.equal(inbox.canWakeAgent(sibling), false);
  assert.equal(inbox.prepareDelivery(child)!.notifications.length, 1);
});

test("resuming the Session does not undo an individual child's Stop", (context) => {
  const { inbox } = fixture(context);
  inbox.stopAgent(child);
  inbox.stop(main.sessionId);
  inbox.resume(main.sessionId);
  assert.equal(inbox.canWakeAgent(main), true);
  assert.equal(inbox.canWakeAgent(child), false);
  inbox.resumeAgent(child);
  assert.equal(inbox.canWakeAgent(child), true);
});

test("resuming another child in an open Session preserves an acknowledged delivery batch", (context) => {
  const { inbox } = fixture(context);
  const sibling = { ...main, agentId: "subagent:sibling" };
  inbox.complete(main, "job", "done");
  const batch = inbox.prepareDelivery(main)!;
  inbox.stopAgent(sibling);
  assert.equal(inbox.acknowledge(batch), true, "the scheduler has marked the notice read before the model starts");
  const sessionEpoch = inbox.generation(main.sessionId);
  inbox.resumeAgent(sibling);
  assert.equal(inbox.generation(main.sessionId), sessionEpoch);
  assert.equal(inbox.deliveryAllowed(batch), true, "the already acknowledged notice can still start its model turn");
  assert.equal(inbox.unread(main).length, 0);
  assert.equal(inbox.canWakeAgent(sibling), true);
});

test("one-shot timers fire once and completion supersedes only its own pending reminder", (context) => {
  const { inbox, time } = fixture(context);
  inbox.createTimer(main, { dueAt: 2_000, message: "Check task", executionId: "one" });
  const timer = inbox.createTimer(main, { dueAt: 2_000, message: "Other task", executionId: "two" });
  inbox.createTimer(child, { dueAt: 2_000, message: "Child task", executionId: "one" });
  inbox.complete(main, "one", "Task one finished");
  assert.throws(() => inbox.createTimer(main, { dueAt: 2_000, message: "Too late", executionId: "one" }), /already completed/);
  time(2_000);
  inbox.poll();
  inbox.poll();
  assert.deepEqual(inbox.unread(main).map((notice) => notice.kind).sort(), ["execution", "timer"]);
  assert.equal(inbox.unread(main).find((notice) => notice.kind === "timer")!.sourceId, timer.id);
  assert.equal(inbox.unread(child).length, 1);
});

test("archived Sessions fail closed even if a timer was created before an archive gate was written", (context) => {
  const { inbox, time, archive } = fixture(context);
  inbox.createTimer(main, { dueAt: 2_000, message: "Pending reminder" });
  inbox.complete(main, "one", "Finished");
  const batch = inbox.prepareDelivery(main)!;
  archive();
  time(3_000);
  inbox.poll();
  assert.equal(inbox.acknowledge(batch), false);
  assert.equal(inbox.prepareDelivery(main), undefined);
  assert.throws(() => inbox.resume(main.sessionId), /Archived/);
  assert.equal(inbox.timers(main)[0]!.state, "cancelled");
  assert.equal(inbox.unread(main).length, 1);
});

test("timer polling rollback cannot leave a fired timer without its notification", (context) => {
  const { inbox, time, db } = fixture(context);
  inbox.createTimer(main, { dueAt: 2_000, message: "Reminder" });
  db.exec("CREATE TRIGGER reject_notice BEFORE INSERT ON agent_notifications BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END;");
  time(3_000);
  assert.throws(() => inbox.poll(), /storage unavailable/);
  assert.equal(inbox.timers(main)[0]!.state, "pending");
  assert.equal(inbox.unread(main).length, 0);
  db.exec("DROP TRIGGER reject_notice");
  inbox.poll();
  assert.equal(inbox.timers(main)[0]!.state, "fired");
  assert.equal(inbox.unread(main).length, 1);
});

test("timer ownership and bounded message/time/page validation", (context) => {
  const { inbox } = fixture(context);
  const timer = inbox.createTimer(main, { dueAt: 2_000, message: "Reminder" });
  assert.throws(() => inbox.cancelTimer(child, timer.id), /not found/);
  inbox.cancelTimer(main, timer.id);
  inbox.cancelTimer(main, timer.id);
  assert.equal(inbox.timers(main)[0]!.state, "cancelled");
  for (const dueAt of [NaN, Infinity, 0, 1_000, 1_000.5]) assert.throws(() => inbox.createTimer(main, { dueAt, message: "Bad time" }), /timestamp/);
  assert.throws(() => inbox.createTimer(main, { dueAt: 2_000, message: "x".repeat(4_001) }), /characters/);
  assert.throws(() => inbox.unread(main, 101), /1-100/);
});

test("a delayed user request cannot reopen a gate closed by a later Stop", (context) => {
  const { inbox } = fixture(context);
  const generation = inbox.generation(main.sessionId);
  inbox.stop(main.sessionId);
  assert.equal(inbox.resume(main.sessionId, generation), false);
  assert.equal(inbox.canWake(main.sessionId), false);
  assert.equal(inbox.resume(main.sessionId, inbox.generation(main.sessionId)), true);
});

test("completion records, cancelled timers, and stop survive a database restart", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "inbox-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  let db = new DatabaseSync(join(root, "inbox.sqlite"));
  let inbox = new AgentNotifications(db, () => false, () => 1_000);
  inbox.createTimer(main, { dueAt: 2_000, message: "Old timer" });
  inbox.stop(main.sessionId);
  inbox.complete(main, "one", "Result retained");
  db.close();
  db = new DatabaseSync(join(root, "inbox.sqlite"));
  context.after(() => db.close());
  inbox = new AgentNotifications(db, () => false, () => 3_000);
  inbox.poll();
  assert.equal(inbox.prepareDelivery(main), undefined);
  assert.equal(inbox.unread(main).length, 1);
  assert.equal(inbox.timers(main)[0]!.state, "cancelled");
  inbox.resume(main.sessionId);
  assert.equal(inbox.prepareDelivery(main)!.notifications[0]!.sourceId, "one");
});

test("SessionStore archive closes the gate; restoring the Session retains records without auto-resume", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "inbox-store-"));
  // The delete below answers before it has reclaimed the tree; the directory
  // must not be removed under the work it queued.
  context.after(async () => { await store.whenDeletionsSettle(); await rm(root, { recursive: true, force: true }); });
  const store = new SessionStore(root);
  await store.load();
  const project = await store.createProject("Inbox lifecycle");
  const session = await store.createSession(project.id, "Archive lifecycle", {}, {}, { allowUnconfiguredModel: true });
  const owner = { ...main, sessionId: session.id };
  store.notifications.createTimer(owner, { dueAt: Date.now() + 60_000, message: "Reminder" });
  await store.archiveSession(session.id);
  store.notifications.complete(owner, "one", "Background result retained");
  await store.restoreSession(session.id);
  assert.equal(store.notifications.prepareDelivery(owner), undefined);
  assert.equal(store.notifications.timers(owner)[0]!.state, "cancelled");
  store.notifications.resume(session.id);
  assert.equal(store.notifications.prepareDelivery(owner)!.notifications.length, 1);
  const versions = new VersionStore(root);
  const ref = await versions.putRecord("NotificationAuthorityTest", await versioningAuthorities(store, { sessionId: session.id, executionId: "request" })());
  await versions.validateClosure(ref);
  const captured = (await versions.readRecord<{ notifications: { notifications: unknown[]; timers: { state: string }[] } }>(ref, "NotificationAuthorityTest")).value;
  assert.equal(captured.notifications.notifications.length, 1);
  assert.equal(captured.notifications.timers[0]!.state, "cancelled");
  await store.deleteSession(session.id, session.id);
  assert.equal(store.notifications.unread(owner).length, 0);
  assert.equal(store.notifications.timers(owner).length, 0);
});

test("execution watches are scoped to the Agent that owns the execution", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "watch-store-"));
  context.after(async () => { await store.whenDeletionsSettle(); await rm(root, { recursive: true, force: true }); });
  const store = new SessionStore(root);
  await store.load();
  const project = await store.createProject("Watch scope");
  const session = await store.createSession(project.id, "Watch scope", {}, {}, { allowUnconfiguredModel: true });
  const main = { sessionId: session.id, agentId: "main" };
  const child = { sessionId: session.id, agentId: "subagent:child" };
  await store.shellExecutions.restoreHistorical({
    id: "exec-child", ...child, runnerId: "local", workspaceId: "workspace", turnId: "turn",
    state: "running", queuedAt: new Date().toISOString(), accepted: true, provenance: "unconfirmed",
  });
  await assert.rejects(store.watches.create(main, { targetKind: "execution", targetId: "exec-child" }), /was not found/);
  await assert.rejects(store.watches.create(child, { targetKind: "execution", targetId: "exec-child" }), /already ended \(status: cancelled\)/);
  await store.deleteSession(session.id, session.id);
  assert.equal(store.watches.listSession(session.id).length, 0);
});

test("archiving a session stops waiting and paused watches and emits no notice", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "watch-archive-"));
  context.after(async () => { await store.whenDeletionsSettle(); await rm(root, { recursive: true, force: true }); });
  const store = new SessionStore(root);
  await store.load();
  const project = await store.createProject("Watch archive");
  const session = await store.createSession(project.id, "Watch archive", {}, {}, { allowUnconfiguredModel: true });
  const owner = { sessionId: session.id, agentId: "main" };
  store.watches.setTargetResolver("evolve_run", async () => ({ status: "running", terminal: false }));
  store.watches.setTargetResolver("idea_research", async () => ({ status: "running", terminal: false }));
  const waiting = await store.watches.create(owner, { targetKind: "evolve_run", targetId: "run-1" });
  const paused = await store.watches.create(owner, { targetKind: "idea_research", targetId: "research-1" });
  store.watches.pause(owner, paused.id);
  await store.archiveSession(session.id);
  assert.equal(store.watches.get(owner, waiting.id)!.state, "stopped");
  assert.equal(store.watches.get(owner, paused.id)!.state, "stopped");
  assert.equal(store.watches.settleTarget("evolve_run", "run-1", "succeeded"), 0);
  assert.equal(store.notifications.unread(owner).length, 0);
  await store.restoreSession(session.id);
  assert.equal(store.watches.get(owner, waiting.id)!.state, "stopped", "restore does not revive a stopped watch");
});
