// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { Session, SessionDetail, SessionRun } from "../../packages/schema/src/index.js";
import type { TrajectoryDetail, TrajectoryIndex } from "../../packages/trajectory/src/index.js";
import { waitFor } from "../../services/api/src/native-artifact.fixture.js";
import { createTest } from "../support/tagged/compat.mjs";
import { swarmArtifactFixture, verifySwarmRuntime } from "./swarm-runtime.fixture.js";

const { test, before } = createTest(import.meta.url, {
  tags: ["category:st", "tier:l2", "os:linux", "arch:amd64", "arch:arm64", "model:mock", "swarm:required", "status:external", "fixture:sdk"],
});
before(verifySwarmRuntime);

type Project = { id: string; firstSession: Session };

async function json<T>(response: Response, status = 200): Promise<T> {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

async function setup(t: TestContext) {
  const f = await swarmArtifactFixture(t);
  await json(await f.api.json("/api/memory/settings", { enabled: false }));
  const project = (name: string) => f.api.json("/api/projects", { name }, "POST").then(response => json<Project>(response, 201));
  const sibling = () => f.api.json(`/api/projects/${f.project.id}/sessions`, { title: "Parallel calibration record" }, "POST")
    .then(response => json<Session>(response, 201));
  const pkg = (id: string) => `/api/projects/${id}/research-package`;
  const session = (id: string) => `/api/sessions/${id}`;
  const runs = (id: string) => f.api.request(`${session(id)}/runs`).then(response => json<SessionRun[]>(response));
  const transcript = (id: string) => f.api.request(session(id)).then(response => json<SessionDetail>(response));
  const execute = async (text: string, id = f.sessionId) => {
    const run = await json<SessionRun>(await f.api.json(`${session(id)}/runs`, { content: text }, "POST"), 201);
    const completed = await waitFor(() => f.api.request(`${session(id)}/runs/${run.id}`).then(response => json<SessionRun>(response)),
      row => !["queued", "running", "blocked"].includes(row.status), 45_000);
    assert.equal(completed.status, "completed", JSON.stringify(completed));
    return completed;
  };
  const download = async ({ projectId = f.project.id, sessionId = f.sessionId, trajectory = true } = {}) => {
    const query = new URLSearchParams({ sessionId, level: "complete", includeFullTrajectory: trajectory ? "1" : "0", includeFullMemoryGraph: "0" });
    const response = await f.api.request(`${pkg(projectId)}?${query}`);
    assert.equal(response.status, 200, await response.clone().text());
    return Buffer.from(await response.arrayBuffer());
  };
  const restore = async (target: Project, body: Buffer<ArrayBuffer>) => {
    const id = target.firstSession.id;
    const receipt = await json<{ importedSessionIds: string[] }>(await f.api.request(`${pkg(target.id)}/import?sessionId=${id}`, { method: "POST", body }), 201);
    assert.deepEqual(receipt.importedSessionIds, [id]);
    return id;
  };
  const index = (id: string) => f.api.request(`${session(id)}/trajectory`).then(response => json<TrajectoryIndex>(response));
  const item = (id: string, entry: string) => f.api.request(`${session(id)}/trajectory/detail?${new URLSearchParams({ id: entry })}`);
  const input = async (id: string, invocation: string) => {
    const view = await index(id);
    const entry = view.entries.find(row => row.requestExecutionId === invocation && row.eventType === "context.captured");
    assert.ok(entry, JSON.stringify(view.entries.map(row => [row.eventType, row.requestExecutionId])));
    return json<TrajectoryDetail>(await item(id, entry.id));
  };
  return { ...f, download, execute, index, input, item, project, restore, runs, sibling, transcript };
}

test("a complete package relocates a Swarm run's navigation IDs while preserving the exact tool-fed model context", async t => {
  const f = await setup(t);
  const marker = "Original sensor sweep value 0.39";
  const file = await f.upload("sweep.txt", marker);
  f.planned.push({ id: "portable-sensor-read", name: "read_file", arguments: { path: file } });
  const original = await f.execute("Read the sensor sweep before comparing it.");
  const source = await f.index(f.sessionId);
  const context = source.entries.filter(row => row.requestExecutionId === original.id && row.eventType === "context.captured");
  assert.equal(context.length, 2);
  const sourceAnswer = await json<TrajectoryDetail>(await f.item(f.sessionId, context.at(-1)!.id));
  assert.match(JSON.stringify(sourceAnswer.context?.input), /Original sensor sweep value 0\.39/u);
  const target = await f.project("Restore measured tool evidence");
  const session = await f.restore(target, await f.download());
  const imported = (await f.runs(session)).find(row => row.prompt === original.prompt);
  assert.ok(imported);
  assert.notEqual(imported.id, original.id);
  const replay = (await f.index(session)).entries.filter(row => row.requestExecutionId === imported.id && row.eventType === "context.captured");
  assert.deepEqual(replay.map(row => row.turn), [0, 1]);
  assert.ok(replay.every(row => row.agentId === `main:${session}`));
  const answer = await json<TrajectoryDetail>(await f.item(session, replay.at(-1)!.id));
  assert.notEqual(answer.entry.contextId, sourceAnswer.entry.contextId);
  assert.deepEqual(answer.context, sourceAnswer.context);
  assert.equal((await f.item(session, sourceAnswer.entry.id)).status, 404);
});

test("excluding the full Swarm trajectory keeps the transcript, outcome and trajectory summaries", async t => {
  const f = await setup(t);
  const original = await f.execute("Keep the final instrument statement with no private working trace.");
  const originalAnswer = (await f.transcript(f.sessionId)).messages.find(row => row.id === original.assistantMessageId);
  assert.ok(originalAnswer?.role === "assistant" && originalAnswer.content);
  const source = (await f.index(f.sessionId)).entries.filter(row => row.requestExecutionId === original.id && row.eventType === "context.captured");
  assert.ok(source.length > 0);
  const target = await f.project("Transcript only calibration archive");
  const session = await f.restore(target, await f.download({ trajectory: false }));
  const stored = (await f.runs(session)).find(row => row.prompt === original.prompt);
  assert.equal(stored?.status, "completed");
  const copied = await f.transcript(session);
  assert.ok(copied.messages.some(row => row.content === original.prompt));
  assert.ok(copied.messages.some(row => row.role === "assistant" && row.content === originalAnswer.content));
  // The complete default is a superset of necessary: it keeps every trajectory
  // index entry and summarizes the details instead of dropping the inputs
  // (#1629), so the imported session retains the captured model inputs.
  const retained = (await f.index(session)).entries.filter(row => row.requestExecutionId === stored.id && row.eventType === "context.captured");
  assert.deepEqual(retained.map(entry => entry.turn), source.map(entry => entry.turn));
  for (const [offset, entry] of retained.entries()) {
    const originalEntry = source[offset]!;
    const [originalDetail, summary] = await Promise.all([
      f.item(f.sessionId, originalEntry.id).then(response => json<TrajectoryDetail>(response)),
      f.item(session, entry.id).then(response => json<TrajectoryDetail>(response)),
    ]);
    assert.ok(summary.context && originalDetail.context);
    assert.deepEqual(summary.context.input, originalDetail.context.input);
    assert.deepEqual(summary.context.assembly, {});
    assert.deepEqual(summary.context.state, {});
    assert.equal((summary.value as { exportSummary?: boolean } | null)?.exportSummary, true);
    assert.equal((await f.item(session, originalEntry.id)).status, 404);
  }
});

test("a single-session complete Swarm package excludes the sibling SDK trajectory while preserving the selected run", async t => {
  const f = await setup(t);
  const sibling = await f.sibling();
  const kept = await f.execute("Selected sensor chamber result A.");
  const dropped = await f.execute("Separate sensor chamber result B.", sibling.id);
  assert.ok((await f.input(sibling.id, dropped.id)).context);
  const target = await f.project("Chamber A only");
  const selected = await f.restore(target, await f.download());
  const runs = await f.runs(selected);
  assert.deepEqual(runs.map(row => row.prompt), [kept.prompt]);
  const context = await f.input(selected, runs[0]!.id);
  assert.match(JSON.stringify(context.context?.input), /Selected sensor chamber result A/u);
  assert.doesNotMatch(JSON.stringify(context.context?.input), /Separate sensor chamber result B/u);
  assert.ok((await f.index(selected)).agents.every(row => row.id !== `main:${sibling.id}`));
});

test("a Swarm trajectory re-exported from a snapshot stays readable after deleting the original and reopening Control", async t => {
  const f = await setup(t);
  const original = await f.execute("Preserve the original spectrometer calibration prompt in the archive.");
  const first = await f.project("First portable snapshot");
  const session = await f.restore(first, await f.download());
  const intermediate = (await f.runs(session)).find(row => row.prompt === original.prompt);
  assert.ok(intermediate);
  const copy = await f.input(session, intermediate.id);
  await json(await f.api.json(`/api/sessions/${f.sessionId}`, { confirmationId: f.sessionId }, "DELETE"));
  assert.equal((await f.api.request(`/api/sessions/${f.sessionId}`)).status, 404);
  await f.api.stop();
  await f.api.start();
  assert.deepEqual(await f.input(session, intermediate.id), copy);
  const second = await f.project("Second portable snapshot");
  const final = await f.restore(second, await f.download({ projectId: first.id, sessionId: session }));
  const restored = (await f.runs(final)).find(row => row.prompt === original.prompt);
  assert.ok(restored);
  const relocated = await f.input(final, restored.id);
  assert.notEqual(relocated.entry.id, copy.entry.id);
  assert.equal(relocated.entry.agentId, `main:${final}`);
  assert.deepEqual(relocated.context, copy.context);
});
