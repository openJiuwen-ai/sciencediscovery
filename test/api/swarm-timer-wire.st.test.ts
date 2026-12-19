// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type { SessionDetail, SessionRun } from "../../packages/schema/src/index.js";
import type { AgentTimer } from "../../services/api/src/agent-notifications.js";
import { waitFor } from "../../services/api/src/native-artifact.fixture.js";
import { modelToolText } from "../helpers/swarm-model-result.fixture.js";
import { createTest } from "../support/tagged/compat.mjs";
import { currentTest } from "../support/tagged/context.mjs";
import { agentArtifactFixture } from "../helpers/agent-artifact-fixture.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "tier:l2", "os:linux", "arch:amd64", "arch:arm64", "model:mock", "agent:required", "status:external"],
});

type Tool = "timer_create" | "timer_list" | "timer_cancel";
type Message = { role: string; content: string; tool_call_id?: string };

async function response<T>(reply: Response, status = 200): Promise<T> {
  assert.equal(reply.status, status, await reply.clone().text());
  return await reply.json() as T;
}

async function setup(t: Parameters<typeof agentArtifactFixture>[0]) {
  const f = await agentArtifactFixture(t);
  let calls = 0;
  const invoke = async (name: Tool, args: Record<string, unknown>, prompt: string, session = f.sessionId) => {
    const id = `owned-reminder-${++calls}`;
    f.planned.push({ id, name, arguments: args });
    const scope = `/api/sessions/${session}/runs`;
    const run = await response<SessionRun>(await f.api.json(scope, { content: prompt }, "POST"), 201);
    const finished = await waitFor(() => f.api.request(`${scope}/${run.id}`).then(reply => response<SessionRun>(reply)),
      row => !["queued", "running", "blocked"].includes(row.status));
    assert.equal(finished.status, "completed", finished.error ?? "");
    assert.deepEqual(f.planned, []);
    const message = f.modelRequests.flatMap(body => body.messages as Message[]).find(row => row.role === "tool" && row.tool_call_id === id);
    assert.ok(message, id);
    return await modelToolText(message.content);
  };
  const create = async (message: string, at: string) => JSON.parse(await invoke("timer_create", { message, at }, `Schedule this observation: ${message}`)) as AgentTimer;
  const activity = (session = f.sessionId) => f.api.request(`/api/sessions/${session}/agent-activity`).then(reply => response<{ timers: AgentTimer[] }>(reply));
  const wakeRuns = async () => (await response<SessionRun[]>(await f.api.request(`/api/sessions/${f.sessionId}/runs`))).filter(row => row.automaticWake);
  return { ...f, invoke, create, activity, wakeRuns };
}

const future = (delay = 2 * 60_000) => new Date(Date.now() + delay).toISOString();

test("Swarm receives the correction for conflicting timer clocks and the corrected relative timer persists", async t => {
  const f = await setup(t);
  const denied = await f.invoke("timer_create", { message: "Check the calibration", at: future(), after_ms: 120_000 }, "Try setting two clocks for one calibration reminder.");
  assert.match(denied, /exactly one of after_ms or at/u);
  assert.deepEqual((await f.activity()).timers, []);
  const then = Date.now();
  const timer = JSON.parse(await f.invoke("timer_create", { message: "Check the calibration", after_ms: 120_000 }, "Schedule the reminder using only the relative delay.")) as AgentTimer;
  assert.ok(timer.dueAt >= then + 120_000 && timer.dueAt <= Date.now() + 120_000);
  assert.deepEqual((await f.activity()).timers, [timer]);
});

test("a timezone-less timer is refused before storage and the explicit UTC reading stays exact", async t => {
  const f = await setup(t);
  const at = future();
  const denied = await f.invoke("timer_create", { message: "Review spectrum", at: at.slice(0, -1) }, "Try recording the spectrum reminder without a timezone.");
  assert.match(denied, /timestamp with timezone/u);
  assert.deepEqual((await f.activity()).timers, []);
  const timer = await f.create("Review spectrum", at);
  assert.equal(timer.dueAt, Date.parse(at));
  assert.equal(timer.state, "pending");
  assert.deepEqual((await f.activity()).timers, [timer]);
});

test("a Swarm timer in the past creates neither a reminder nor an automatic delivery", async t => {
  const f = await setup(t);
  const at = "2000-01-01T00:00:00.000Z";
  const denied = await f.invoke("timer_create", { message: "Obsolete observation", at }, "Report what happens if an archived observation date is used as a reminder.");
  assert.match(denied, /future timestamp/u);
  assert.deepEqual((await f.activity()).timers, []);
  assert.deepEqual(await f.wakeRuns(), []);
});

test("a whitespace-only reminder is refused while multiline Unicode survives both model and Control readback", async t => {
  const f = await setup(t);
  const at = future();
  const denied = await f.invoke("timer_create", { message: " \t ", at }, "Check that a blank observation is rejected.");
  assert.match(denied, /Notification message must contain/u);
  assert.deepEqual((await f.activity()).timers, []);
  const message = "测量 α\nCompare the reference sample";
  const timer = await f.create(message, at);
  assert.equal(timer.message, message);
  assert.deepEqual((await f.activity()).timers, [timer]);
});

test("Swarm lists timer history by due time after Control restart, including cancelled and duplicate-message records", async t => {
  const f = await setup(t);
  const late = await f.create("Repeat the reference observation", future(240_000));
  const early = await f.create("Repeat the reference observation", future(120_000));
  assert.notEqual(late.id, early.id);
  const cancelled = JSON.parse(await f.invoke("timer_cancel", { timer_id: late.id }, "Cancel only the later observation window.")) as AgentTimer;
  assert.deepEqual(cancelled, { ...late, state: "cancelled" });
  await f.api.stop();
  await f.api.start();
  const listed = JSON.parse(await f.invoke("timer_list", {}, "Read the pending and cancelled observation windows.")) as AgentTimer[];
  assert.deepEqual(listed, [early, cancelled]);
  assert.deepEqual(listed, (await f.activity()).timers);
});

test("a fired reminder cannot be rewritten as cancelled when Swarm handles an old reminder identity", async t => {
  const f = await setup(t);
  const timer = await f.create("The detector reading is ready", future(9000));
  const settled = await waitFor(f.wakeRuns, runs => runs.some(row => row.status === "completed"));
  assert.equal(settled.length, 1);
  assert.equal(settled[0]?.notificationDelivery?.notifications[0]?.sourceId, timer.id);
  const cancelled = JSON.parse(await f.invoke("timer_cancel", { timer_id: timer.id }, "Inspect cancellation of the already delivered reminder.")) as AgentTimer;
  assert.deepEqual(cancelled, { ...timer, state: "fired" });
  assert.deepEqual((await f.activity()).timers, [cancelled]);
  assert.deepEqual((await f.wakeRuns()).map(run => run.id), [settled[0]?.id]);
  const detail = await response<SessionDetail>(await f.api.request(`/api/sessions/${f.sessionId}`));
  assert.equal(detail.messages.filter(row => row.runtimeNotice?.records?.some(record => record.sourceId === timer.id)).length, 1);
});

test("an unknown timer ID leaves the known pending Swarm reminder available to cancel", async t => {
  const f = await setup(t);
  const timer = await f.create("Keep the calibration reminder", future());
  const denied = await f.invoke("timer_cancel", { timer_id: "missing-owned-reminder" }, "Cancel a reminder that is no longer in this catalog.");
  assert.match(denied, /Timer not found/u);
  assert.deepEqual((await f.activity()).timers, [timer]);
  const cancelled = await f.invoke("timer_cancel", { timer_id: timer.id }, "Cancel the existing calibration reminder.");
  assert.deepEqual(JSON.parse(cancelled), { ...timer, state: "cancelled" });
});

test("a Swarm reminder with an unparseable date carrying a valid timezone suffix leaves no scheduled work", async t => {
  const f = await setup(t);
  const denied = await f.invoke("timer_create", { message: "Review the spectrum", at: "invalid-date+02:00" }, "Test an incomplete calendar value.");
  assert.match(denied, /future timestamp/u);
  assert.deepEqual((await f.activity()).timers, []);
  assert.deepEqual(await f.wakeRuns(), []);
});

test("Swarm stores a reminder at the accepted message-length limit and refuses a longer replacement", async t => {
  const f = await setup(t);
  const at = future();
  const message = "测".repeat(4000);
  const accepted = await f.create(message, at);
  assert.equal(accepted.message, message);
  assert.equal(accepted.dueAt, Date.parse(at));
  const denied = await f.invoke("timer_create", { message: message + "量", at }, "Try a reminder one character over the limit.");
  assert.match(denied, currentTest()?.entry.backend === "hyperbot"
    ? /^Tool unavailable or arguments invalid\./u
    : /4000|message/u);
  assert.deepEqual((await f.activity()).timers, [accepted]);
});

test("a Swarm timer list keeps the database tie-break order on equal deadlines across a Control restart", async t => {
  const f = await setup(t);
  const at = future();
  const initial = [await f.create("First calibration station", at), await f.create("Second calibration station", at)];
  const expected = initial.toSorted((left, right) => left.id.localeCompare(right.id));
  await f.api.stop();
  await f.api.start();
  const listed = JSON.parse(await f.invoke("timer_list", {}, "List the simultaneous station checks.")) as AgentTimer[];
  assert.deepEqual(listed, expected);
  assert.deepEqual((await f.activity()).timers, expected);
  assert.ok(listed.every(row => row.dueAt === Date.parse(at) && row.state === "pending"));
});
