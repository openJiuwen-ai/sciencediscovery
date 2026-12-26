// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { SessionRun, SessionRunEvent } from "../../packages/schema/src/index.js";
import { object, type TrajectoryDetail, type TrajectoryIndex } from "../../packages/trajectory/src/index.js";
import { waitFor } from "../../services/api/src/native-artifact.fixture.js";
import { createTest } from "../support/tagged/compat.mjs";
import { currentTest } from "../support/tagged/context.mjs";
import { agentArtifactFixture } from "../helpers/agent-artifact-fixture.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "tier:l2", "os:linux", "arch:amd64", "arch:arm64", "model:mock", "agent:required", "status:external", "fixture:sdk"],
});

async function json<T>(response: Response, status = 200): Promise<T> {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

async function setup(t: TestContext) {
  const f = await agentArtifactFixture(t);
  await json(await f.api.json("/api/memory/settings", { enabled: false }));
  const session = `/api/sessions/${f.sessionId}`;
  const path = `${session}/trajectory`;
  const index = () => f.api.request(path).then(response => json<TrajectoryIndex>(response));
  const detail = (id: string) => f.api.request(`${path}/detail?${new URLSearchParams({ id })}`).then(response => json<TrajectoryDetail>(response));
  const events = (run: SessionRun) => f.api.request(`${session}/runs/${run.id}/events`).then(response => json<SessionRunEvent[]>(response));
  const perform = async (prompt: string) => {
    const run = await f.settle(await f.start(prompt));
    assert.equal(run.status, "completed", JSON.stringify(run));
    return run;
  };
  const invocation = async (run: SessionRun) => {
    const view = await waitFor(index, row => row.entries.some(entry => entry.requestExecutionId === run.id && entry.eventType === "state.committed"));
    return view.entries.filter(entry => entry.requestExecutionId === run.id || entry.runId === run.id);
  };
  return { ...f, detail, events, index, invocation, path, perform };
}

test("Swarm trajectory credits the exact assembled system prompt to the external executor", async t => {
  const f = await setup(t);
  const prompt = "Report how the transmission sensor was calibrated.";
  const run = await f.perform(prompt);
  const input = (await f.invocation(run)).find(entry => entry.eventType === "context.captured");
  assert.ok(input);
  assert.equal(input.turn, 0);
  const captured = await f.detail(input.id);
  const wire = f.modelRequests[0]?.messages as Array<{ role: string; content: string }>;
  const system = wire.filter(row => row.role === "system").map(row => row.content).join("\n");
  assert.ok(system);
  assert.equal(object(captured.context?.input).systemPrompt, system);
  assert.deepEqual(captured.context?.blocks.filter(row => row.kind === "system").map(({ source, attribution, content }) => ({ source, attribution, content })), [
    { source: currentTest()?.entry.backend, attribution: "recorded", content: system },
  ]);
  assert.ok(captured.context?.blocks.some(row => row.kind === "user" && row.content.includes(prompt)));
});

test("Swarm trajectory input state identifies runtime, workspace, tool registry and reference-only authority components", async t => {
  const f = await setup(t);
  const run = await f.perform("Record the instrument state for the trace.");
  const input = (await f.invocation(run)).find(entry => entry.eventType === "context.captured");
  assert.ok(input);
  const evidence = await f.detail(input.id);
  const state = object(evidence.context?.state);
  const components = object(state.checkpoint).components as Array<{ id: string; revision: string; fidelity: string }>;
  const revisions = new Map(components.map(row => [row.id, row]));
  for (const [id, fidelity] of [["workspace", "captured"], ["tools", "captured"], ["context.durable", "captured"], ["runtime", "captured"], ["authorities", "reference-only"]]) {
    assert.ok(id && fidelity);
    assert.equal(revisions.get(id)?.fidelity, fidelity);
    assert.match(revisions.get(id)?.revision ?? "", /^(?:sha256:)?[a-f0-9]{64}$/u);
  }
  assert.equal(revisions.size, components.length);
  assert.deepEqual(object(evidence.context?.assembly).checkpoint, state.checkpoint);
});

test("Swarm records tool-only and visible model responses under their own matching turn IDs and input digests", async t => {
  const f = await setup(t);
  await f.upload("sensor.txt", "Measured transmission was 0.37.");
  f.planned.push({ id: "owned-trace-read", name: "read_file", arguments: { path: "sensor.txt" } });
  const run = await f.perform("Read the sensor value before explaining the result.");
  const events = (await f.events(run)).map(row => row.event);
  const starts = events.filter(row => row.type === "assistant.response.started");
  const completed = events.filter(row => row.type === "agent.record" && row.name === "model.completed");
  assert.equal(completed.length, 2);
  assert.deepEqual(completed.map(row => row.evidence?.turn), [0, 1]);
  assert.equal(new Set(completed.map(row => row.evidence?.responseId)).size, 2);
  for (const reply of completed) {
    assert.ok(reply.evidence?.contextRef?.digest && reply.evidence.responseId);
    const announced = starts.find(row => row.responseId === reply.evidence?.responseId);
    assert.ok(announced);
    assert.equal(announced.evidence?.contextRef?.digest, reply.evidence.contextRef.digest);
  }
  const invocation = await f.invocation(run);
  const inputs = invocation.filter(row => row.eventType === "context.captured");
  const outputs = invocation.filter(row => row.eventType === "model.completed");
  assert.deepEqual(outputs.map(row => row.contextId), inputs.map(row => row.contextId));
  assert.equal(new Set(inputs.map(row => row.contextId)).size, 2);
});

test("a completed Swarm tool observation retains its model-visible result and its failed attempt remains distinguishable", async t => {
  const f = await setup(t);
  const marker = "Expected calibration strip 15B";
  await f.upload("present.txt", marker);
  f.planned.push({ id: "owned-trace-missing", name: "read_file", arguments: { path: "missing.txt" } });
  f.planned.push({ id: "owned-trace-existing", name: "read_file", arguments: { path: "present.txt" } });
  const run = await f.perform("Check the recording and correct the input if it is absent.");
  const view = await f.invocation(run);
  const reads = view.filter(row => row.eventType === "tool.completed" && row.label === "read_file");
  assert.equal(reads.length, 2);
  const details = await Promise.all(reads.map(row => f.detail(row.id)));
  assert.match(JSON.stringify(details[0]?.value), /missing\.txt/u);
  assert.doesNotMatch(JSON.stringify(details[0]?.value), /Expected calibration strip 15B/u);
  assert.match(JSON.stringify(details[1]?.value), /Expected calibration strip 15B/u);
  const lastInput = view.filter(row => row.eventType === "context.captured").at(-1);
  assert.ok(lastInput);
  const history = JSON.stringify((await f.detail(lastInput.id)).context?.input);
  assert.match(history, /owned-trace-missing/u);
  assert.match(history, /owned-trace-existing/u);
  assert.match(history, /Expected calibration strip 15B/u);
});

test("a live Swarm trajectory export can be stopped without cancelling the admitted model request", async t => {
  const f = await setup(t);
  f.control.hold = true;
  try {
    const run = await f.start("Let an observer disconnect without interrupting the measurement.");
    const current = await waitFor(f.index, row => row.entries.some(entry => entry.requestExecutionId === run.id && entry.eventType === "context.captured"));
    assert.ok(current.entries.every(entry => entry.eventType !== "run.completed"));
    const exportResponse = await f.api.request(`${f.path}/export`);
    assert.equal(exportResponse.status, 200);
    const reader = exportResponse.body!.getReader();
    const first = await reader.read();
    assert.match(Buffer.from(first.value ?? []).toString(), /"type":"trajectory"/u);
    await reader.cancel();
    const events = await f.events(run);
    assert.ok(events.every(row => row.event.type !== "run.cancelled"));
    f.control.hold = false;
    f.release();
    assert.equal((await f.settle(run)).status, "completed");
    assert.equal((await f.invocation(run)).filter(row => row.eventType === "run.completed").length, 1);
  } finally {
    f.control.hold = false;
    f.release();
  }
});

test("a workspace upload changes the next Swarm workspace revision and keeps both inputs readable after restart", async t => {
  const f = await setup(t);
  await f.upload("initial-reading.txt", "Initial measurement: 0.42");
  const first = await f.perform("Inspect the environment before the calibration correction.");
  const find = async (run: SessionRun) => {
    const row = (await f.invocation(run)).find(entry => entry.eventType === "context.captured");
    assert.ok(row);
    const read = await f.detail(row.id);
    const components = object(object(read.context?.state).checkpoint).components as Array<{ id: string; revision: string }>;
    return { row, read, components: new Map(components.map(item => [item.id, item.revision])) };
  };
  const before = await find(first);
  await f.upload("updated-reading.txt", "Confirmed measurement: 0.53");
  const second = await f.perform("Inspect the environment after the calibration correction.");
  const after = await find(second);
  assert.ok(before.components.get("workspace") && after.components.get("workspace"));
  assert.notEqual(before.components.get("workspace"), after.components.get("workspace"));
  assert.ok(before.components.get("runtime"));
  assert.equal(before.components.get("runtime"), after.components.get("runtime"));
  await f.api.stop();
  await f.api.start();
  assert.deepEqual(await f.detail(before.row.id), before.read);
  assert.deepEqual(await f.detail(after.row.id), after.read);
});
