// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { isDeepStrictEqual } from "node:util";
import type { PlanSnapshot, SessionRun, SessionRunEvent } from "../../packages/schema/src/index.js";
import { nativeArtifactFixture } from "../../services/api/src/native-artifact.fixture.js";
import { createTest } from "../support/tagged/compat.mjs";
import { verifySwarmRuntime } from "./swarm-runtime.fixture.js";

const { test, before } = createTest(import.meta.url, {
  tags: ["category:st", "tier:l2", "os:linux", "arch:amd64", "arch:arm64", "model:mock", "swarm:required", "status:external"],
});
before(verifySwarmRuntime);

type Call = { name: string; args: Record<string, unknown> };
const task = (id: string, content: string, status = "pending") => ({ id, content, status, activeForm: `Inspecting ${id}`, description: `Calibration task ${id}` });
const measure = task("measure", "Measure calibration α");
const record = task("record", "Record observed intensity");
const baseline = [{ step: measure.content, status: "in_progress" }, { step: record.content, status: "pending" }];
const create = (...tasks: Array<Record<string, unknown>>): Call => ({ name: "todo_create", args: { tasks } });
const modify = (action: string, input: Record<string, unknown>): Call => ({ name: "todo_modify", args: { action, ...input } });
const get = (id: string): Call => ({ name: "todo_get", args: { id } });
const list: Call = { name: "todo_list", args: {} };

async function json<T>(response: Response, status = 200): Promise<T> {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

async function setup(t: TestContext) {
  const f = await nativeArtifactFixture(t);
  await json(await f.api.json("/api/memory/settings", { enabled: false }));
  const execute = async (prompt: string, ...calls: Call[]) => {
    const prefix = f.modelRequests.length;
    const ids = calls.map((call, i) => {
      const id = `owned-todo-${prefix}-${i}`;
      f.planned.push({ name: call.name, arguments: call.args, id });
      return id;
    });
    const run = await f.settle(await f.start(prompt));
    assert.equal(run.status, "completed", JSON.stringify(run));
    const messages = f.modelRequests.at(-1)?.messages as Array<{ role: string; tool_call_id?: string; content: string }>;
    const results = ids.map(id => {
      const matching = messages.filter(row => row.role === "tool" && row.tool_call_id === id);
      assert.equal(matching.length, 1, `Missing or duplicate SDK tool receipt ${id}`);
      return matching[0]!.content;
    });
    return { run, results, plans: await plans(run) };
  };
  const plans = async (run: SessionRun) => {
    const events = await json<SessionRunEvent[]>(await f.api.request(`/api/sessions/${f.sessionId}/runs/${run.id}/events`));
    const snapshots = events.map(row => row.event).filter(row => row.type === "plan.updated").map(row => row.plan.items);
    // The SDK can announce its current plan after read-only operations as well as writes.
    return snapshots.filter((value, index) => !isDeepStrictEqual(value, snapshots[index - 1]));
  };
  const bridge = async (run: SessionRun) => {
    const result = await json<{ result: Array<{ type: string; plan: PlanSnapshot }> }>(await f.api.json(
      `/api/projects/${f.project.id}/plugins/bridge?sessionId=${f.sessionId}`, {
        apiVersion: 1, scope: { projectId: f.project.id, sessionId: f.sessionId }, pluginId: "plan",
        kind: "query", method: "state", input: { runId: run.id },
      }, "POST"));
    return result.result;
  };
  return { ...f, bridge, execute, plans };
}

test("the Swarm todo compatibility update replaces the active task atomically while deleting its old ID", async t => {
  const f = await setup(t);
  const { run, results, plans } = await f.execute("Replace the completed measurement in a single plan decision.", create(measure, record),
    modify("update", { todos: [{ id: "measure", status: "deleted" }, { id: "record", status: "in_progress" }] }),
    get("measure"), get("record"));
  assert.match(results[1]!, /Successfully updated 1 task.*Successfully deleted 1 task/su);
  assert.match(results[2]!, /measure.*not found/u);
  assert.match(results[3]!, /in_progress/u);
  const current = [{ step: record.content, status: "in_progress" }];
  assert.deepEqual(plans, [baseline, current]);
  const replay = (await f.bridge(run)).at(-1);
  assert.equal(replay?.type, "plan.updated");
  assert.deepEqual(replay?.plan.items, current);
});

test("the Swarm todo compatibility update normalizes a legacy canceled state and the Control plan hides that item", async t => {
  const f = await setup(t);
  const { results, plans } = await f.execute("Cancel the optional recording using the legacy update format.", create(measure, record),
    modify("update", { todos: [{ id: "record", status: "canceled" }] }), get("record"));
  assert.match(results[1]!, /Successfully updated 1 task/u);
  assert.match(results[2]!, /cancelled/u);
  assert.match(results[2]!, /Record observed intensity/u);
  assert.deepEqual(plans.at(-1), [baseline[0]]);
});

test("a Swarm todo update with two active tasks cannot persist its accompanying edits and a later handoff succeeds", async t => {
  const f = await setup(t);
  const { results, plans } = await f.execute("Check and then repair an invalid simultaneous plan handoff.", create(measure, record),
    modify("update", { todos: [{ id: "measure", content: "Uncommitted rewrite" }, { id: "record", status: "in_progress" }] }),
    get("measure"), modify("update", { todos: [{ id: "measure", status: "completed" }, { id: "record", status: "in_progress" }] }));
  assert.match(results[1]!, /More than one task is marked as 'in_progress'/u);
  assert.match(results[2]!, /Measure calibration α/u);
  assert.doesNotMatch(results[2]!, /Uncommitted rewrite/u);
  assert.deepEqual(plans, [baseline, [{ step: measure.content, status: "completed" }, { step: record.content, status: "in_progress" }]]);
});

test("Swarm refuses a duplicate-ID append without adding the preceding candidate to its live plan", async t => {
  const f = await setup(t);
  const valid = task("verify", "Verify expected intensity");
  const { results, plans } = await f.execute("Append one valid follow-up after rejecting a duplicate batch.", create(measure, record),
    modify("append", { todos: [valid, task("record", "Duplicate recording")] }), get("verify"), modify("append", { todos: [valid] }));
  assert.match(results[1]!, /record.*duplicated/u);
  assert.match(results[2]!, /verify.*not found/u);
  assert.match(results[3]!, /Successfully appended 1 task/u);
  assert.deepEqual(plans, [baseline, [...baseline, { step: valid.content, status: "pending" }]]);
});

test("an empty Swarm create cannot erase an existing plan and the original active task stays readable", async t => {
  const f = await setup(t);
  const { results, plans } = await f.execute("Try an empty plan and verify the original checklist.", create(measure, record), create(), get("measure"));
  assert.match(results[1]!, /'tasks' parameter is required and must be a JSON array/u);
  assert.match(results[2]!, /Measure calibration α/u);
  assert.deepEqual(plans, [baseline]);
});

test("Swarm assigns an ID to a task without one and persists the exact metadata on its next turn", async t => {
  const f = await setup(t);
  const { id: _missing, ...unlabeled } = { ...task("unspecified", "Locate the reference sample"), selected_model_id: "owned-calibration-helper" };
  const first = await f.execute("Create one task without a caller-supplied ID.", create(unlabeled));
  const id = /task_id:\s*([a-f0-9-]{36})/u.exec(first.results[0]!)?.[1];
  assert.ok(id, first.results[0] ?? "No task ID in the Swarm tool receipt");
  assert.match(first.results[0]!, /owned-calibration-helper/u);
  const later = await f.execute("Recover the task by its generated identity.", get(id));
  assert.match(later.results[0]!, /Locate the reference sample/u);
  assert.match(later.results[0]!, /Calibration task unspecified/u);
  assert.match(later.results[0]!, /owned-calibration-helper/u);
  assert.ok(later.results[0]!.includes(id));
});

test("Swarm refuses an insertion next to a completed target and correctly applies a new pending anchor", async t => {
  const f = await setup(t);
  const inspect = task("inspect", "Inspect recovered reference");
  const later = task("confirm", "Confirm recovered reference");
  const { results, plans } = await f.execute("Do not rewrite the completed portion of the calibration schedule.", create(measure, record, inspect),
    modify("update", { todos: [{ id: "measure", status: "completed" }, { id: "record", status: "in_progress" }] }),
    modify("insert_before", { todo_data: { target_id: "measure", items: [later] } }),
    modify("insert_before", { todo_data: { target_id: "inspect", items: [later] } }));
  assert.match(results[2]!, /completed.*doesn't allow insertion/iu);
  assert.match(results[3]!, /before target task/u);
  assert.deepEqual(plans.at(-1), [
    { step: measure.content, status: "completed" }, { step: record.content, status: "in_progress" },
    { step: later.content, status: "pending" }, { step: inspect.content, status: "pending" },
  ]);
});

test("Swarm todo_list shows only active tasks while the Control snapshot retains a completed step after restart", async t => {
  const f = await setup(t);
  const optional = task("optional", "Discard the provisional reading");
  const { run, results, plans } = await f.execute("Finish one step, cancel one and read the remaining checklist.", create(measure, record, optional),
    modify("update", { todos: [{ id: "measure", status: "completed" }, { id: "record", status: "in_progress" }, { id: "optional", status: "cancelled" }] }), list);
  assert.match(results[2]!, /Record observed intensity/u);
  assert.doesNotMatch(results[2]!, /Measure calibration|Discard the provisional reading/u);
  const expected = [{ step: measure.content, status: "completed" }, { step: record.content, status: "in_progress" }];
  assert.deepEqual(plans.at(-1), expected);
  await f.api.stop();
  await f.api.start();
  assert.deepEqual((await f.plans(run)).at(-1), expected);
});
