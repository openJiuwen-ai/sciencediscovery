// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

import type { SessionRun } from "@sciencediscovery/schema";
import { AgentNotifications } from "./agent-notifications.js";
import { NotificationDispatcher, notificationPrompt, runtimeNotice } from "./notification-dispatch.js";
import type { SessionStore } from "./store.js";
import { messagePromptContent } from "./workbench/index.js";

test("busy inbox waits; idle dispatch persists context once without reopening stopped gates", async (t) => {
  const db = new DatabaseSync(":memory:"); t.after(() => db.close());
  let archived = false; let now = 1000; let busy = true; let enqueued = 0; let scheduled = 0;
  const notifications = new AgentNotifications(db, () => archived, () => now);
  const owner = { sessionId: "session", agentId: "main" };
  const runs: SessionRun[] = [];
  const store = { notifications, getSession: () => ({}), listSessionRuns: async () => busy ? [{ status: "running" }] : runs } as unknown as SessionStore;
  const dispatcher = new NotificationDispatcher(store, async (batch) => {
    enqueued++; const run = { status: "queued", notificationDelivery: batch } as SessionRun; runs.push(run); return run;
  }, () => { scheduled++; });
  notifications.complete(owner, "execution", "finished, inspect result");
  await dispatcher.tick(); assert.equal(enqueued, 0);
  busy = false; await dispatcher.tick(); await dispatcher.tick();
  assert.equal(enqueued, 1); assert.equal(scheduled, 1); assert.equal(notifications.unread(owner).length, 1);
  const batch = runs[0]!.notificationDelivery!;
  notifications.stop(owner.sessionId);
  assert.equal(notifications.pendingDelivery(batch), undefined);
  runs.length = 0; await dispatcher.tick(); assert.equal(enqueued, 1);
  notifications.resume(owner.sessionId);
  const restored = notifications.prepareDelivery(owner)!;
  assert.match(notificationPrompt(restored), /not commands to replay/);
  notifications.acknowledge(restored); assert.equal(notifications.pendingDelivery(restored), undefined);
  notifications.createTimer(owner, { dueAt: 2000, message: "check later" });
  archived = true; now = 3000; await dispatcher.tick();
  assert.equal(notifications.timers(owner)[0]!.state, "cancelled"); assert.equal(enqueued, 1);
});

test("failed enqueue retains unread; child notices are never redirected to Main", async (t) => {
  const db = new DatabaseSync(":memory:"); t.after(() => db.close());
  const notifications = new AgentNotifications(db, () => false);
  const main = { sessionId: "session", agentId: "main" };
  notifications.complete({ ...main, agentId: "subagent:child" }, "child-job", "child done");
  const store = { notifications, getSession: () => ({}), listSubagents: () => [], listSessionRuns: async () => [] } as unknown as SessionStore;
  let attempts = 0;
  const dispatcher = new NotificationDispatcher(store, async () => { attempts++; throw new Error("storage failed"); }, () => assert.fail());
  await dispatcher.tick(); assert.equal(attempts, 0);
  notifications.complete(main, "job", "done");
  await assert.rejects(dispatcher.tick(), /storage failed/);
  assert.equal(notifications.unread(main).length, 1);
  dispatcher.close(); await dispatcher.tick(); assert.equal(attempts, 1);
});

test("a delivery is counted for the transcript and re-attached only for the model", async (t) => {
  const db = new DatabaseSync(":memory:"); t.after(() => db.close());
  let now = 1000;
  const notifications = new AgentNotifications(db, () => false, () => now);
  const owner = { sessionId: "session", agentId: "main" };
  // Records are delivered in creation order, so each one gets its own instant.
  notifications.complete(owner, "job-one", "first execution done");
  now = 1500; notifications.complete(owner, "job-two", "second execution done");
  const timer = notifications.createTimer(owner, { dueAt: 2000, message: "check later" });
  now = 3000; notifications.poll();
  const notice = runtimeNotice(notifications.prepareDelivery(owner)!, [
    { id: "job-one", runnerId: "local", state: "completed" },
    { id: "job-two", runnerId: "hpc", state: "failed" },
  ]);
  assert.deepEqual({ executions: notice.executions, timers: notice.timers }, { executions: 2, timers: 1 });
  // The UI gets what finished and how, keyed for the activity panel; it never
  // has to parse the prompt to find that out.
  assert.deepEqual(notice.records, [
    { agentId: "main", kind: "execution", runnerId: "local", sourceId: "job-one", state: "completed" },
    { agentId: "main", kind: "execution", runnerId: "hpc", sourceId: "job-two", state: "failed" },
    { agentId: "main", kind: "timer", message: "check later", sourceId: timer.id },
  ]);
  const unknown = runtimeNotice(notifications.prepareDelivery(owner)!);
  assert.deepEqual(unknown.records![0], { agentId: "main", kind: "execution", sourceId: "job-one" }, "a record without a catalog entry carries no guessed outcome");

  // A wake carries no user-authored body, so the transcript body stays empty
  // while the model still receives the full record set.
  assert.equal(messagePromptContent({ content: "", runtimeNotice: notice }), notice.prompt);
  assert.match(messagePromptContent({ content: "", runtimeNotice: notice }), /^\[Execution notifications\]/);
  // A real request keeps its own text first and is never rewritten by the delivery.
  assert.equal(messagePromptContent({ content: "summarize the run", runtimeNotice: notice }),
    `summarize the run\n\n${notice.prompt}`);
});

test("an execution record carries the command verdict beside the lifecycle state", (t) => {
  const db = new DatabaseSync(":memory:"); t.after(() => db.close());
  const notifications = new AgentNotifications(db, () => false);
  const owner = { sessionId: "session", agentId: "main" };
  notifications.complete(owner, "job", "Execution job on Runner local: completed; the command exited non-zero; provenance committed.");
  notifications.poll();
  // #2058: the execution completed, so the lifecycle state alone would file a
  // failed command with the finished work.
  const notice = runtimeNotice(notifications.prepareDelivery(owner)!, [
    { id: "job", outcome: "command-failed", runnerId: "local", state: "completed" },
  ]);
  assert.deepEqual(notice.records, [
    { agentId: "main", kind: "execution", outcome: "command-failed", runnerId: "local", sourceId: "job", state: "completed" },
  ]);
  // The model reads the same verdict in the notice text rather than "completed" alone.
  assert.match(notice.prompt, /completed; the command exited non-zero/);
  assert.match(notice.prompt, /do not reopen its research, re-audit citations, edit or republish/);
  assert.match(notice.prompt, /Preserve work explicitly left pending on an execution/);
});

test("child dispatch preserves owner and requires a saved idle context", async (t) => {
  const db = new DatabaseSync(":memory:"); t.after(() => db.close());
  const notifications = new AgentNotifications(db, () => false);
  const owner = { sessionId: "session", agentId: "subagent:child" };
  const child = { id: "child", status: "running", contextRef: {} };
  const store = { notifications, getSession: () => ({}), listSubagents: () => [child], listSessionRuns: async () => [] } as unknown as SessionStore;
  let count = 0;
  const dispatcher = new NotificationDispatcher(store, async (batch) => {
    assert.equal(batch.agentId, owner.agentId); count++; return {} as SessionRun;
  }, () => {});
  notifications.complete(owner, "job", "done");
  await dispatcher.tick(); assert.equal(count, 0);
  child.status = "completed"; await dispatcher.tick(); assert.equal(count, 1);
  notifications.stopAgent(owner); await dispatcher.tick(); assert.equal(count, 1);
});

test("resuming one child after Session Stop admits Main and other unstopped children", async (t) => {
  const db = new DatabaseSync(":memory:"); t.after(() => db.close());
  const notifications = new AgentNotifications(db, () => false);
  const owners = ["main", "subagent:a", "subagent:b"].map((agentId) => ({ sessionId: "session", agentId }));
  const children = ["a", "b"].map((id) => ({ id, status: "completed", contextRef: {} }));
  const admitted: string[] = [];
  const store = { notifications, getSession: () => ({}), listSubagents: () => children,
    listSessionRuns: async () => [] } as unknown as SessionStore;
  const dispatcher = new NotificationDispatcher(store, async (batch) => {
    admitted.push(batch.agentId); return {} as SessionRun;
  }, () => {});
  notifications.stop("session");
  for (const owner of owners) notifications.complete(owner, `job-${owner.agentId}`, "done");
  await dispatcher.tick();
  assert.deepEqual(admitted, []);
  notifications.resumeAgent(owners[1]!);
  await dispatcher.tick();
  assert.deepEqual(admitted.sort(), owners.map((owner) => owner.agentId).sort());
});

test("an interruption resume narrows the wake prompt and rides in the transcript record", (t) => {
  const db = new DatabaseSync(":memory:"); t.after(() => db.close());
  const notifications = new AgentNotifications(db, () => false);
  const owner = { sessionId: "session", agentId: "main" };
  notifications.complete(owner, "job", "execution done");
  const batch = notifications.prepareDelivery(owner)!;
  const plain = notificationPrompt(batch);
  const resume = { attempt: 2, runId: "5a925b47-run" };
  const narrowed = notificationPrompt(batch, resume);
  // The delivery itself is unchanged; the interruption frame is appended to it.
  assert.ok(narrowed.startsWith(plain));
  assert.match(narrowed, /5a925b47-run/);
  assert.match(narrowed, /automatic wake attempt 2/);
  assert.match(narrowed, /Do not continue, restart or redo the interrupted task/);
  assert.match(narrowed, /ask whether they want to continue/);
  assert.equal(notificationPrompt(batch), plain, "a normal delivery is byte-identical to before");

  const notice = runtimeNotice(batch, [], resume);
  assert.equal(notice.wakeAfterRunId, resume.runId);
  assert.equal(notice.wakeAttempt, resume.attempt);
  assert.equal(notice.prompt, narrowed);
  const ordinary = runtimeNotice(batch);
  assert.equal(ordinary.wakeAfterRunId, undefined);
  assert.equal(ordinary.wakeAttempt, undefined);
  assert.equal(ordinary.prompt, plain);
});

test("a background completion rides the same inbox as executions and timers", (t) => {
  const db = new DatabaseSync(":memory:"); t.after(() => db.close());
  const notifications = new AgentNotifications(db, () => false);
  const owner = { sessionId: "session", agentId: "main" };
  notifications.background(owner, "evolve-run-1", "evolve run finished");
  const notice = runtimeNotice(notifications.prepareDelivery(owner)!);
  assert.deepEqual(notice.records, [
    { agentId: "main", kind: "background", message: "evolve run finished", sourceId: "evolve-run-1" },
  ]);
  assert.equal(notice.backgrounds, 1);
  assert.equal(notice.timers, 0);
});


// M14 gap scan 2026-12-30: F5 retains unread notices across an enqueue that
// returns no run (model unavailable), retries once when idle, and merges one
// owner's notices into a single wake run.
test("F5: an enqueue that returns no run keeps notices unread and retries once when idle", async (t) => {
  const db = new DatabaseSync(":memory:"); t.after(() => db.close());
  let now = 1_000;
  const notifications = new AgentNotifications(db, () => false, () => now);
  const owner = { sessionId: "session", agentId: "main" };
  const runs: SessionRun[] = [];
  const store = {
    notifications, getSession: () => ({}), listSessionRuns: async () => runs,
  } as unknown as SessionStore;
  const attempts: string[][] = [];
  let scheduled = 0;
  const dispatcher = new NotificationDispatcher(store, async (batch) => {
    attempts.push(batch.notifications.map((notice) => notice.sourceId));
    if (attempts.length === 1) return undefined;
    const run = { status: "queued", notificationDelivery: batch } as SessionRun;
    runs.push(run);
    return run;
  }, () => { scheduled += 1; });

  notifications.background(owner, "bg-fail", "background task finished");
  now = 2_000;
  notifications.complete(owner, "exec-fail", "execution failed");
  await dispatcher.tick();
  assert.deepEqual(attempts, [["bg-fail", "exec-fail"]], "both notices are offered as one batch");
  assert.equal(notifications.unread(owner).length, 2, "an admission that returns no run acknowledges nothing");
  assert.equal(scheduled, 0);
  await dispatcher.tick();
  assert.equal(attempts.length, 2, "the next idle tick retries the same retained batch once");
  assert.deepEqual(attempts[1], ["bg-fail", "exec-fail"]);
  assert.equal(scheduled, 1);
  assert.equal(notifications.unread(owner).length, 2, "enqueue alone does not mark the notices read");
  await dispatcher.tick();
  assert.equal(attempts.length, 2, "the queued wake run keeps the owner busy until it settles");

  const delivered = runs[0]!.notificationDelivery!;
  assert.equal(notifications.acknowledge(delivered), true);
  assert.equal(notifications.unread(owner).length, 0);
  runs.length = 0;
  await dispatcher.tick();
  assert.equal(attempts.length, 2, "an acknowledged batch is never woken again");
  dispatcher.close();
});
