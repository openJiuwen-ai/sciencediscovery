// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type { PlanSnapshot, SessionRun, SessionRunEvent } from "../../packages/schema/src/index.js";
import { agentArtifactFixture } from "../helpers/agent-artifact-fixture.js";
import { modelToolText } from "../helpers/swarm-model-result.fixture.js";
import { createTest } from "../support/tagged/compat.mjs";
import { currentTest } from "../support/tagged/context.mjs";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "tier:l2", "os:linux", "arch:amd64", "arch:arm64", "model:mock", "agent:required", "status:external"],
});

type Item = PlanSnapshot["items"][number];
type Message = { role: string; content: string; tool_call_id?: string };
type OfferedTool = { function: { name: string } };

function plan(id: string, items: Item[], explanation?: string) {
  return { id, name: "update_plan", arguments: { plan: items, ...(explanation !== undefined ? { explanation } : {}) } };
}

async function json<T>(response: Response) {
  assert.equal(response.status, 200, await response.clone().text());
  return await response.json() as T;
}

async function setup(t: Parameters<typeof agentArtifactFixture>[0]) {
  if (currentTest()?.entry.backend === "jiuwenswarm") {
    const previous = process.env.SCIENCE_AGENT_JIUWENSWARM_PLANNING;
    process.env.SCIENCE_AGENT_JIUWENSWARM_PLANNING = "update_plan";
    t.after(() => {
      if (previous === undefined) delete process.env.SCIENCE_AGENT_JIUWENSWARM_PLANNING;
      else process.env.SCIENCE_AGENT_JIUWENSWARM_PLANNING = previous;
    });
  }
  const f = await agentArtifactFixture(t);
  const run = async (prompt: string) => {
    const completed = await f.settle(await f.start(prompt));
    assert.equal(completed.status, "completed", completed.error ?? "");
    assert.deepEqual(f.planned, []);
    return completed;
  };
  const snapshots = async (run: SessionRun) => {
    const url = `/api/projects/${f.project.id}/plugins/bridge?sessionId=${f.sessionId}`;
    const reply = await json<{ result: Array<{ type: string; plan: PlanSnapshot }> }>(await f.api.json(url, {
      apiVersion: 1, scope: { projectId: f.project.id, sessionId: f.sessionId }, pluginId: "plan", kind: "query", method: "state", input: { runId: run.id },
    }, "POST"));
    assert.ok(reply.result.every(event => event.type === "plan.updated"));
    return reply.result.map(event => event.plan);
  };
  const events = async (run: SessionRun) => json<SessionRunEvent[]>(await f.api.request(`/api/sessions/${f.sessionId}/runs/${run.id}/events?after=0`));
  const offered = (index: number) => (f.modelRequests[index]?.tools as OfferedTool[]).map(tool => tool.function.name);
  const result = async (id: string) => {
    const message = f.modelRequests.flatMap(request => request.messages as Message[]).find(row => row.role === "tool" && row.tool_call_id === id);
    assert.ok(message, id);
    return await modelToolText(message.content);
  };
  return { ...f, run, snapshots, events, offered, result };
}

test("explicit Swarm platform planning offers update_plan instead of SDK todo and commits its normalized receipt", async t => {
  const f = await setup(t);
  f.planned.push(plan("platform-main", [{ step: "  Compare measured spectra  ", status: "in_progress" }], "  Use the optical reference  "));
  const run = await f.run("Plan the measurements with the configured planning tool.");
  assert.ok(f.offered(0).includes("update_plan"));
  assert.equal(f.offered(0).some(name => name.startsWith("todo_")), false);
  const rows = await f.snapshots(run);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0]?.items, [{ step: "Compare measured spectra", status: "in_progress" }]);
  assert.equal(rows[0]?.explanation, "Use the optical reference");
  assert.deepEqual(JSON.parse(await f.result("platform-main")).items, rows[0]?.items);
});

test("a live Swarm platform planner returns an explicit empty snapshot after clearing its previous draft", async t => {
  const f = await setup(t);
  f.planned.push(plan("platform-created", [{ step: "Finish the prepared reading", status: "in_progress" }]), plan("platform-cleared", []));
  const run = await f.run("Clear the platform checklist after completing the reading.");
  const rows = await f.snapshots(run);
  assert.deepEqual(rows.map(row => row.items), [[{ step: "Finish the prepared reading", status: "in_progress" }], []]);
  assert.notEqual(rows[0]?.toolCallId, rows[1]?.toolCallId);
  assert.deepEqual(JSON.parse(await f.result("platform-cleared")).items, []);
  await f.api.stop();
  await f.api.start();
  assert.deepEqual(await f.snapshots(run), rows);
});

test("a rejected Swarm platform plan revision leaves no snapshot and the next valid revision can commit", async t => {
  const f = await setup(t);
  f.planned.push(
    plan("platform-original", [{ step: "Read the original observation", status: "pending" }]),
    plan("platform-rejected", [{ step: "Do not publish this partial revision", status: "in_progress" }, { step: "    ", status: "pending" }]),
    plan("platform-corrected", [{ step: "Record the verified observation", status: "completed" }]),
  );
  const run = await f.run("Revise the report plan and correct the invalid revision.");
  const rows = await f.snapshots(run);
  assert.deepEqual(rows.map(row => row.items.map(item => item.step)), [["Read the original observation"], ["Record the verified observation"]]);
  assert.match(await f.result("platform-rejected"), /non-whitespace characters/u);
  assert.deepEqual(JSON.parse(await f.result("platform-corrected")).items, rows[1]?.items);
});

test("disabling platform planning before a Swarm run retains the older plan without offering either planner", async t => {
  const f = await setup(t);
  f.planned.push(plan("platform-before-off", [{ step: "Saved platform plan", status: "completed" }]));
  const before = await f.run("Report the result with a platform plan.");
  const previous = await f.snapshots(before);
  await json(await f.api.json(`/api/sessions/${f.sessionId}/settings`, { plugins: { plan: { enabled: false } } }));
  await f.api.stop();
  await f.api.start();
  const firstNewRequest = f.modelRequests.length;
  const after = await f.run("Confirm the terminal result without a planning tool.");
  assert.equal(f.offered(firstNewRequest).some(name => name === "update_plan" || name.startsWith("todo_")), false);
  assert.deepEqual(await f.snapshots(before), previous);
  assert.equal((await f.events(after)).filter(event => event.event.type === "plan.updated").length, 0);
});

test("a Swarm platform plan receipt follows the model order during a multi-step revision", async t => {
  const f = await setup(t);
  const pending = { step: "Calibrate the detector", status: "pending" } as const;
  const active = { step: "Record the first measurement", status: "in_progress" } as const;
  f.planned.push(plan("platform-order-old", [pending, active]), plan("platform-order-new", [active, pending]));
  const run = await f.run("Move the current measurement above the pending calibration.");
  assert.deepEqual((await f.snapshots(run)).map(row => row.items), [[pending, active], [active, pending]]);
  const published = (await f.events(run)).filter(event => event.event.type === "plan.updated");
  assert.equal(published.length, 2);
  assert.ok(published[0]!.sequence < published[1]!.sequence);
  assert.deepEqual(JSON.parse(await f.result("platform-order-new")).items, [active, pending]);
});
