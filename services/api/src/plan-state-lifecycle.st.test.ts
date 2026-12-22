// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type { PlanSnapshot, Session, SessionRun, SessionRunEvent } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { agentArtifactFixture } from "../../../test/helpers/agent-artifact-fixture.js";
import { nativeArtifactFixture } from "./native-artifact.fixture.js";
import { modelToolText } from "../../../test/helpers/swarm-model-result.fixture.js";

const { test, before, after } = createTest(import.meta.url, { runtimeCaseTags: true,
  tags: ["category:st", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:mock"],
});

const planning = "SCIENCE_AGENT_JIUWENSWARM_PLANNING";
let previousPlanning: string | undefined;
before(() => {
  previousPlanning = process.env[planning];
  process.env[planning] = "update_plan";
});
after(() => {
  if (previousPlanning === undefined) delete process.env[planning];
  else process.env[planning] = previousPlanning;
});

type Fixture = Awaited<ReturnType<typeof agentArtifactFixture>>;
type SnapshotEvent = { type: "plan.updated"; plan: PlanSnapshot };
type Item = PlanSnapshot["items"][number];

async function body<T>(response: Response, status = 200) {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

function plan(items: Item[], explanation?: string) {
  return { name: "update_plan", arguments: { plan: items, ...(explanation ? { explanation } : {}) } };
}

async function complete(f: Fixture, prompt: string) {
  const run = await f.start(prompt);
  const completed = await f.settle(run);
  assert.equal(completed.status, "completed", JSON.stringify(completed));
  assert.equal(f.planned.length, 0);
  return completed;
}

function bridge(f: Fixture, input: unknown, sessionId?: string) {
  const scope = { projectId: f.project.id, ...(sessionId ? { sessionId } : {}) };
  const suffix = sessionId ? "?sessionId=" + encodeURIComponent(sessionId) : "";
  return f.api.json(`/api/projects/${scope.projectId}/plugins/bridge${suffix}`, {
    apiVersion: 1, scope, pluginId: "plan", kind: "query", method: "state", input,
  }, "POST");
}

async function state(f: Fixture, run: SessionRun) {
  const reply = await body<{ apiVersion: number; result: SnapshotEvent[] }>(
    await bridge(f, { runId: run.id }, f.sessionId),
  );
  assert.equal(reply.apiVersion, 1);
  return reply.result.map(event => {
    assert.equal(event.type, "plan.updated");
    return event.plan;
  });
}

function events(f: Fixture, run: SessionRun, after = 0) {
  const url = `/api/sessions/${f.sessionId}/runs/${run.id}/events?after=${after}`;
  return f.api.request(url).then(response => body<SessionRunEvent[]>(response));
}

async function planReply(request: Record<string, unknown>, modelToolCallId: string) {
  const messages = request.messages as Array<{ role: string; content: string; tool_call_id?: string }>;
  const reply = messages.find(message => message.role === "tool" && message.tool_call_id === modelToolCallId);
  assert.ok(reply, `Missing model-visible plan receipt for ${modelToolCallId}`);
  return JSON.parse(await modelToolText(reply.content)) as PlanSnapshot;
}

test("successive planned steps replace the snapshot and the bridge replays the same ordered versions after restart", { tags: ["agent:required"] }, async t => {
  const f = await agentArtifactFixture(t);
  f.planned.push(
    plan([{ step: "Collect measurements", status: "in_progress" }, { step: "Stale planned step", status: "pending" }], "First proposal"),
    plan([{ step: "Compare the calibrated results", status: "completed" }], "Replaced proposal"),
  );
  const run = await complete(f, "Produce two full plan revisions.");
  const original = await state(f, run);
  assert.deepEqual(original.map(snapshot => snapshot.items.map(item => item.step)),
    [["Collect measurements", "Stale planned step"], ["Compare the calibrated results"]]);
  assert.deepEqual(original.map(snapshot => snapshot.explanation), ["First proposal", "Replaced proposal"]);
  assert.notEqual(original[0]?.toolCallId, original[1]?.toolCallId);
  await f.api.stop();
  await f.api.start();
  assert.deepEqual(await state(f, run), original);
});

test("clearing the plan persists an empty snapshot and returns it to the next Swarm model step", { tags: ["agent:required"] }, async t => {
  const f = await agentArtifactFixture(t);
  const proposed = { ...plan([{ step: "Owned temporary checklist", status: "in_progress" }]), id: "owned-plan-proposed" };
  const cleared = { ...plan([]), id: "owned-plan-cleared" };
  f.planned.push(proposed, cleared);
  const run = await complete(f, "Clear a finished checklist before answering.");
  const history = await state(f, run);
  assert.equal(history.length, 2);
  assert.deepEqual(history[1]?.items, []);
  const hasToolReply = (request: (typeof f.modelRequests)[number], id: string) =>
    (request.messages as Array<{ role?: string; tool_call_id?: string }>)
      .some(message => message.role === "tool" && message.tool_call_id === id);
  const proposedIndex = f.modelRequests.findIndex(request => hasToolReply(request, proposed.id));
  const clearedIndex = f.modelRequests.findIndex(request => hasToolReply(request, cleared.id));
  assert.ok(proposedIndex >= 0, "expected a model request carrying the proposed plan receipt");
  assert.ok(clearedIndex > proposedIndex, "expected a later model request carrying the cleared plan receipt");
  assert.deepEqual((await planReply(f.modelRequests[proposedIndex]!, proposed.id)).items, history[0]!.items);
  assert.deepEqual((await planReply(f.modelRequests[clearedIndex]!, cleared.id)).items, []);
});

test("a whitespace-only revision returns a model-visible error and leaves the last valid plan persisted", { tags: ["agent:required"] }, async t => {
  const f = await agentArtifactFixture(t);
  const proposed = { ...plan([{ step: "Durable valid step", status: "pending" }]), id: "owned-plan-valid" };
  f.planned.push(proposed, plan([{ step: "  ", status: "completed" }]));
  const run = await complete(f, "Try a malformed plan step after a valid one.");
  const snapshots = await state(f, run);
  assert.equal(snapshots.length, 1);
  assert.deepEqual(snapshots[0]?.items, [{ step: "Durable valid step", status: "pending" }]);
  const followup = f.modelRequests.at(-1)!;
  assert.deepEqual((await planReply(followup, proposed.id)).items, snapshots[0]!.items);
  assert.match(JSON.stringify(followup.messages), /non-whitespace characters/i);
  const stream = await events(f, run);
  assert.ok(stream.some(entry => entry.event.type === "tool.completed" && /non-whitespace characters/i.test(JSON.stringify(entry.event))));
});

test("the same session can start a new run without inheriting the prior run's captured plan state", { tags: ["agent:required"] }, async t => {
  const f = await agentArtifactFixture(t);
  f.planned.push(plan([{ step: "Prior run only checklist", status: "in_progress" }]));
  const first = await complete(f, "Only the first run needs a checklist.");
  const modelCallCount = f.modelRequests.length;
  const second = await complete(f, "This is a separately requested new operation.");
  assert.equal((await state(f, first))[0]?.items[0]?.step, "Prior run only checklist");
  assert.deepEqual(await state(f, second), []);
  assert.ok(f.modelRequests.length > modelCallCount);
  assert.equal((await events(f, second)).filter(entry => entry.event.type === "plan.updated").length, 0);
});

test("disabling the plan plugin hides it from future model tool offers and preserves previously saved plan state", { tags: ["agent:required"] }, async t => {
  const f = await agentArtifactFixture(t);
  f.planned.push(plan([{ step: "Saved before turning plugin off", status: "completed" }]));
  const first = await complete(f, "Write a plan while its plugin is enabled.");
  const saved = await state(f, first);
  assert.equal(saved.length, 1);
  await body(await f.api.json(`/api/sessions/${f.sessionId}/settings`, { plugins: { plan: { enabled: false } } }));
  await f.api.stop();
  await f.api.start();
  const modelCallCount = f.modelRequests.length;
  const next = await complete(f, "Finish a task after switching off the planning plugin.");
  assert.deepEqual(await state(f, first), saved);
  assert.deepEqual(await state(f, next), []);
  assert.ok(!JSON.stringify(f.modelRequests.slice(modelCallCount).map(request => request.tools)).includes('"update_plan"'));
});

test("resume using the last read stream sequence returns only newer plan versions while the bridge retains all", { tags: ["agent:required"] }, async t => {
  const f = await agentArtifactFixture(t);
  f.planned.push(plan([{ step: "Before cursor", status: "pending" }]), plan([{ step: "After cursor", status: "completed" }]));
  const run = await complete(f, "A reader reconnects partway through this plan.");
  const history = (await events(f, run)).filter(event => event.event.type === "plan.updated");
  assert.equal(history.length, 2);
  const first = history[0]!;
  const tail = await events(f, run, first.sequence);
  assert.ok(tail.every(event => event.sequence > first.sequence));
  assert.deepEqual(tail.filter(event => event.event.type === "plan.updated"), history.slice(1));
  assert.deepEqual((await state(f, run)).map(snapshot => snapshot.items[0]?.step), ["Before cursor", "After cursor"]);
});

test("a plan query for a sibling conversation never returns the run state of the owning conversation", { tags: ["agent:required"] }, async t => {
  const f = await agentArtifactFixture(t);
  f.planned.push(plan([{ step: "Only the owner can read this marker", status: "completed" }]));
  const run = await complete(f, "Project this plan only in its owning session.");
  const sibling = await body<Session>(await f.api.json(`/api/projects/${f.project.id}/sessions`, { title: "Another plan reader" }, "POST"), 201);
  const hidden = await bridge(f, { runId: run.id }, sibling.id);
  assert.equal(hidden.ok, false);
  assert.doesNotMatch(await hidden.text(), /Only the owner can read/);
  assert.equal((await state(f, run))[0]?.items[0]?.step, "Only the owner can read this marker");
});

test("one model response with two plan writes commits the last one while an ordinary tool in the batch still finishes", { tags: ["swarm:required"] }, async t => {
  const f = await nativeArtifactFixture(t);
  f.planned.push([
    plan([{ step: "Intermediate losing plan", status: "pending" }]),
    { name: "timer_list", arguments: {} },
    plan([{ step: "Final winning plan", status: "in_progress" }]),
  ]);
  const run = await complete(f, "Batch two competing plan writes with a normal timer view.");
  const snapshots = await state(f, run);
  assert.equal(snapshots.length, 1);
  assert.deepEqual(snapshots[0]?.items, [{ step: "Final winning plan", status: "in_progress" }]);
  const stream = await events(f, run);
  assert.ok(stream.some(entry => entry.event.type === "tool.completed" && JSON.stringify(entry.event).includes("timer_list")));
  const lastMessages = f.modelRequests.at(-1)!.messages as Array<{ role: string; content: string }>;
  const toolReceipt = lastMessages.findLast(message => message.role === "tool" && message.content.includes("Final winning plan"));
  assert.ok(toolReceipt);
  assert.deepEqual(JSON.parse(await modelToolText(toolReceipt.content)).items, snapshots[0]!.items);
  assert.equal(stream.filter(entry => entry.event.type === "plan.updated").length, 1);
});
