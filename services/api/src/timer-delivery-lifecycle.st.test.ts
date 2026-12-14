// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import { requireValue } from "../../../test/helpers/st-assertions.js";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import type { Session, SessionDetail, SessionRun } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import type { AgentTimer } from "./agent-notifications.js";
import { nativeArtifactFixture, waitFor } from "./native-artifact.fixture.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "swarm:required", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:mock"],
});

type Fixture = Awaited<ReturnType<typeof nativeArtifactFixture>>;
type Activity = { timers: AgentTimer[]; agents: Array<{ agentId: string; stopped: boolean }> };

async function body<T>(response: Response, expected = 200) {
  assert.equal(response.status, expected, await response.clone().text());
  return await response.json() as T;
}

function session(f: Fixture, sessionId = f.sessionId) {
  return `/api/sessions/${sessionId}`;
}

async function activity(f: Fixture, sessionId = f.sessionId) {
  return body<Activity>(await f.api.request(session(f, sessionId) + "/agent-activity"));
}

async function runs(f: Fixture) {
  return body<SessionRun[]>(await f.api.request(session(f) + "/runs"));
}

async function transcript(f: Fixture) {
  return body<SessionDetail>(await f.api.request(session(f)));
}

async function arm(f: Fixture, reminders: Array<{ message: string; after_ms?: number; at?: string; execution_id?: string }>) {
  for (const value of reminders) f.planned.push({ name: "timer_create", arguments: value });
  const asked = await f.start("Use the reminder tool for this owned observation.");
  assert.equal((await f.settle(asked)).status, "completed");
  assert.equal(f.planned.length, 0);
  const timers = (await activity(f)).timers;
  return reminders.map(reminder => timers.find(value => value.message === reminder.message));
}

async function delivered(f: Fixture, timer: AgentTimer) {
  const completed = await waitFor(() => runs(f), items => items.some(run => run.status === "completed"
    && run.notificationDelivery?.notifications.some(notice => notice.sourceId === timer.id)));
  const matching = completed.filter(run => run.notificationDelivery?.notifications.some(notice => notice.sourceId === timer.id));
  assert.equal(matching.length, 1, JSON.stringify(completed));
  const run = matching[0]!;
  const detail = await transcript(f);
  const message = detail.messages.find(message => message.runtimeNotice?.records?.some(record => record.sourceId === timer.id));
  assert.ok(message?.runtimeNotice?.records, JSON.stringify(detail.messages));
  assert.equal(message.content, "");
  assert.ok(f.modelRequests.some(request => JSON.stringify(request.messages).includes(timer.id)
    && JSON.stringify(request.messages).includes("[Execution notifications]")));
  return { run, receipt: message.runtimeNotice, records: message.runtimeNotice.records };
}

function cancel(f: Fixture, timer: AgentTimer, sessionId = f.sessionId) {
  return f.api.request(`${session(f, sessionId)}/agent-activity/timers/${timer.id}/cancel`, { method: "POST" });
}

const fixture = (t: Parameters<typeof nativeArtifactFixture>[0]) =>
  nativeArtifactFixture(t, {}, undefined, undefined, { discoverDeferredTools: true });

async function reopen(f: Fixture) {
  await f.api.stop();
  await f.api.start();
}

test("a timer given a non-UTC absolute offset fires for the saved UTC instant and reaches the structured transcript", async t => {
  const f = await fixture(t);
  const utc = Date.now() + 6500;
  const local = new Date(utc - 5 * 3_600_000).toISOString().replace(/Z$/u, "-05:00");
  const [timer] = await arm(f, [{ message: "Offset observation is ready", at: local }]);
  assert.ok(timer);
  assert.equal(timer.dueAt, utc);
  assert.equal(timer.state, "pending");
  const { run, records } = await delivered(f, timer);
  assert.ok(Date.parse(run.createdAt) >= utc);
  assert.deepEqual(records, [{ agentId: "main", kind: "timer", message: timer.message, sourceId: timer.id }]);
  assert.equal((await activity(f)).timers[0]?.state, "fired");
});

test("two simultaneously due reminders reach one wake and preserve both source ids across API restart", async t => {
  const f = await fixture(t);
  const at = new Date(Date.now() + 6500).toISOString();
  const [left, right] = await arm(f, [{ message: "First shared timestamp", at }, { message: "Second shared timestamp", at }]);
  assert.ok(left && right);
  const { run, receipt, records } = await delivered(f, left);
  assert.equal(receipt.timers, 2);
  assert.deepEqual(new Set(records.map(record => record.sourceId)), new Set([left.id, right.id]));
  assert.equal((await delivered(f, right)).run.id, run.id);
  await reopen(f);
  assert.deepEqual((await runs(f)).filter(item => item.automaticWake).map(item => item.id), [run.id]);
  assert.ok((await activity(f)).timers.every(timer => timer.state === "fired"));
});

test("a timer that comes due with the API offline fires once when the stored schedule reopens", async t => {
  const f = await fixture(t);
  const [timer] = await arm(f, [{ message: "Recover after process downtime", after_ms: 3700 }]);
  assert.ok(timer && timer.state === "pending");
  await f.api.stop();
  await delay(Math.max(0, timer.dueAt + 30 - Date.now()));
  await f.api.start();
  const { run, receipt } = await delivered(f, timer);
  assert.equal(receipt.timers, 1);
  await reopen(f);
  assert.deepEqual((await runs(f)).filter(item => item.automaticWake).map(item => item.id), [run.id]);
  assert.equal((await transcript(f)).messages.filter(message =>
    message.runtimeNotice?.records?.some(record => record.sourceId === timer.id)).length, 1);
});

test("a fired timer waits behind a busy manual turn and wakes the same session after that turn completes", async t => {
  const f = await fixture(t);
  const [timer] = await arm(f, [{ message: "Wait behind active analysis", after_ms: 4500 }]);
  assert.ok(timer);
  const originalCalls = f.modelRequests.length;
  f.control.hold = true;
  let active: SessionRun;
  try {
    active = await f.start("Active owned analysis is held at the model boundary.");
    await waitFor(async () => f.modelRequests.length, count => count > originalCalls);
    await waitFor(() => activity(f), state => state.timers.find(value => value.id === timer.id)?.state === "fired");
    assert.ok(!(await runs(f)).some(run => run.automaticWake));
  } finally {
    f.control.hold = false;
    f.release();
  }
  const prior = await f.settle(requireValue(active, "active"));
  assert.equal(prior.status, "completed");
  const { run } = await delivered(f, timer);
  assert.ok(run.queueOrder > prior.queueOrder);
  assert.ok(Date.parse(run.startedAt!) >= Date.parse(prior.finishedAt!));
});

test("cancelling one timer twice through HTTP keeps its due sibling as the only delivered notification", async t => {
  const f = await fixture(t);
  const at = new Date(Date.now() + 6500).toISOString();
  const [drop, keep] = await arm(f, [{ message: "Retire this reminder", at }, { message: "Keep this reminder", at }]);
  assert.ok(drop && keep);
  assert.deepEqual(await body(await cancel(f, drop)), { cancelled: true });
  assert.deepEqual(await body(await cancel(f, drop)), { cancelled: true });
  const { records } = await delivered(f, keep);
  assert.deepEqual(records.map(record => record.sourceId), [keep.id]);
  assert.equal((await activity(f)).timers.find(timer => timer.id === drop.id)?.state, "cancelled");
});

test("a sibling session cannot cancel the owning session timer through its activity route", async t => {
  const f = await fixture(t);
  const sibling = await body<Session>(await f.api.json(`/api/projects/${f.project.id}/sessions`, { title: "Other timer owner" }, "POST"), 201);
  const [timer] = await arm(f, [{ message: "Deliver to the owning session", after_ms: 3500 }]);
  assert.ok(timer);
  const refused = await body<{ error: string }>(await cancel(f, timer, sibling.id), 404);
  assert.match(refused.error, /Timer not found/);
  const { run } = await delivered(f, timer);
  assert.equal(run.sessionId, f.sessionId);
  assert.deepEqual((await activity(f, sibling.id)).timers, []);
  assert.deepEqual(await body<SessionRun[]>(await f.api.request(session(f, sibling.id) + "/runs")), []);
});

test("restoring an archived session preserves cancelled reminder history without reviving the old timer", async t => {
  const f = await fixture(t);
  const [old] = await arm(f, [{ message: "Retire on archive", after_ms: 5200 }]);
  assert.ok(old && old.state === "pending");
  await body(await f.api.request(session(f) + "/archive", { method: "POST" }));
  assert.equal((await activity(f)).timers[0]?.state, "cancelled");
  await reopen(f);
  await body(await f.api.request(session(f) + "/restore", { method: "POST" }));
  assert.equal((await activity(f)).agents[0]?.stopped, true);
  const [fresh] = await arm(f, [{ message: "New timer after explicit user turn", after_ms: 5900 }]);
  assert.ok(fresh && fresh.dueAt > old.dueAt);
  const { records } = await delivered(f, fresh);
  assert.deepEqual(records.map(record => record.sourceId), [fresh.id]);
  assert.equal((await activity(f)).timers.find(timer => timer.id === old.id)?.state, "cancelled");
});

test("a reminder referring to an unknown execution reports a real tool error and creates no timed work", async t => {
  const f = await fixture(t);
  const [result] = await arm(f, [{ message: "Missing execution reminder", after_ms: 5200, execution_id: "owned-missing-execution" }]);
  assert.equal(result, undefined);
  assert.deepEqual((await activity(f)).timers, []);
  const toolResults = f.modelRequests.flatMap(request => (request.messages as Array<{ role: string; content: unknown }>))
    .filter(message => message.role === "tool").map(message => JSON.stringify(message.content));
  assert.ok(toolResults.some(content => /execution.*not found/iu.test(content)), JSON.stringify(toolResults));
  const [fresh] = await arm(f, [{ message: "Ordinary later reminder", after_ms: 5200 }]);
  assert.ok(fresh && fresh.state === "pending");
});
