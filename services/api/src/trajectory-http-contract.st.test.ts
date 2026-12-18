// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type { SessionRun } from "@sciencediscovery/schema";
import type { TrajectoryDetail, TrajectoryIndex } from "@sciencediscovery/trajectory";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { agentArtifactFixture } from "../../../test/helpers/agent-artifact-fixture.js";
import { waitFor } from "./native-artifact.fixture.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "agent:required", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:mock"],
});

type Fixture = Awaited<ReturnType<typeof agentArtifactFixture>>;

async function body<T>(response: Response, expected = 200) {
  assert.equal(response.status, expected, await response.clone().text());
  return await response.json() as T;
}

function trajectory(sessionId: string) {
  return `/api/sessions/${sessionId}/trajectory`;
}

function index(fixture: Fixture, owner = fixture.sessionId) {
  return fixture.api.request(trajectory(owner)).then(response => body<TrajectoryIndex>(response));
}

function detail(fixture: Fixture, entry: string, owner = fixture.sessionId) {
  return fixture.api.request(`${trajectory(owner)}/detail?id=${encodeURIComponent(entry)}`);
}

function contextEntries(view: TrajectoryIndex, run: SessionRun) {
  return view.entries.filter(entry => entry.requestExecutionId === run.id && entry.kind === "input" && entry.contextId);
}

async function settled(fixture: Fixture, prompt: string) {
  const started = await fixture.start(prompt);
  const run = await fixture.settle(started);
  assert.equal(run.status, "completed", JSON.stringify(run));
  return run;
}

async function reopen(fixture: Fixture) {
  await fixture.api.stop();
  await fixture.api.start();
}

type ExportHeader = TrajectoryIndex & { type: "trajectory" };
type ExportEntry = TrajectoryDetail & { type: "entry" };
type ExportFooter = { type: "complete"; entries: number; capturedAt: string };

async function exportTrace(fixture: Fixture, owner = fixture.sessionId) {
  const response = await fixture.api.request(`${trajectory(owner)}/export`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.match(response.headers.get("content-type") ?? "", /application\/x-ndjson/);
  const records = (await response.text()).trim().split("\n").map(line => JSON.parse(line));
  const header = records.shift() as ExportHeader;
  const footer = records.pop() as ExportFooter;
  assert.equal(header.type, "trajectory");
  assert.deepEqual(footer, { type: "complete", entries: records.length, capturedAt: header.capturedAt });
  assert.equal(records.length, header.entries.length + (header.untimedEntries?.length ?? 0));
  return { header, records: records as ExportEntry[], footer };
}

test("a second real turn references its own model context and retains already accepted conversation history", { timeout: 60_000 }, async t => {
  const fixture = await agentArtifactFixture(t);
  const original = "Owned first turn marker: a distinct observation.";
  const followup = "Owned second turn marker: refine that result.";
  const first = await settled(fixture, original);
  const second = await settled(fixture, followup);
  const view = await index(fixture);
  const oldEntries = contextEntries(view, first);
  const newEntries = contextEntries(view, second);
  assert.ok(oldEntries.length > 0 && newEntries.length > 0);
  assert.ok(!oldEntries.some(old => newEntries.some(next => next.contextId === old.contextId)));
  const originalContext = await body<TrajectoryDetail>(await detail(fixture, oldEntries[0]!.id));
  const nextContext = await body<TrajectoryDetail>(await detail(fixture, newEntries[0]!.id));
  assert.ok(JSON.stringify(originalContext.context?.input).includes(original));
  assert.ok(!JSON.stringify(originalContext.context?.input).includes(followup));
  assert.ok(JSON.stringify(nextContext.context?.input).includes(original));
  assert.ok(JSON.stringify(nextContext.context?.input).includes(followup));
});

test("a complete trajectory export repeats one independently readable context record per indexed entry after restart", { timeout: 60_000 }, async t => {
  const fixture = await agentArtifactFixture(t);
  const run = await settled(fixture, "Owned persistent trace for cross-entry verification.");
  const first = await exportTrace(fixture);
  const input = contextEntries(first.header, run)[0];
  assert.ok(input, JSON.stringify(first.header));
  const exported = first.records.find(row => row.entry.id === input.id);
  assert.ok(exported?.context);
  const { type, ...exportedDetail } = exported;
  assert.equal(type, "entry");
  assert.deepEqual(await body<TrajectoryDetail>(await detail(fixture, input.id)), exportedDetail);
  await reopen(fixture);
  const second = await exportTrace(fixture);
  assert.deepEqual(second.records, first.records);
  assert.deepEqual(second.header.entries, first.header.entries);
  assert.ok(!JSON.stringify(second).includes("owned-native-token"));
});

test("a sibling conversation cannot resolve another session's trajectory details or include those entries in its export", { timeout: 60_000 }, async t => {
  const fixture = await agentArtifactFixture(t);
  const run = await settled(fixture, "Owner-specific context for the written trajectory.");
  const owned = contextEntries(await index(fixture), run)[0];
  assert.ok(owned);
  const sibling = await body<{ id: string }>(await fixture.api.json(
    `/api/projects/${fixture.project.id}/sessions`, { title: "Other conversation in the same project" }, "POST",
  ), 201);
  assert.equal((await detail(fixture, owned.id, sibling.id)).status, 404);
  const siblingExport = await exportTrace(fixture, sibling.id);
  assert.equal(siblingExport.header.sessionId, sibling.id);
  assert.ok(!siblingExport.records.some(row => row.entry.id === owned.id
    || row.entry.runId === run.id || row.entry.requestExecutionId === run.id));
  assert.equal((await body<TrajectoryDetail>(await detail(fixture, owned.id))).entry.requestExecutionId, run.id);
});

test("an archived conversation still exports its last committed trajectory while calls that would add a run are rejected", { timeout: 60_000 }, async t => {
  const fixture = await agentArtifactFixture(t);
  const run = await settled(fixture, "Trajectory evidence maintained with the archived transcript.");
  const before = await exportTrace(fixture);
  const session = `/api/sessions/${fixture.sessionId}`;
  await body(await fixture.api.request(`${session}/archive`, { method: "POST" }));
  await reopen(fixture);
  const after = await exportTrace(fixture);
  assert.deepEqual(after.records, before.records);
  assert.ok(after.records.some(row => row.entry.runId === run.id));
  const refused = await fixture.api.json(`${session}/runs`, { content: "An archived transcript should not grow." }, "POST");
  assert.equal(refused.status, 409, await refused.clone().text());
  assert.deepEqual((await exportTrace(fixture)).records, after.records);
});

test("cancellation records the admitted context and terminal status without inventing model output", { timeout: 60_000 }, async t => {
  const fixture = await agentArtifactFixture(t);
  fixture.control.hold = true;
  try {
    const run = await fixture.start("Admitted prompt for a model call the user cancels.");
    await waitFor(async () => fixture.modelRequests.length, count => count > 0);
    const context = await waitFor(() => index(fixture), snapshot => contextEntries(snapshot, run).length > 0);
    const entries = contextEntries(context, run);
    const cancelled = await fixture.api.request(`/api/sessions/${fixture.sessionId}/runs/current/cancel`, { method: "POST" });
    assert.ok(cancelled.ok, await cancelled.clone().text());
    assert.equal((await fixture.settle(run)).status, "cancelled");
    const trace = await waitFor(() => index(fixture),
      snapshot => snapshot.entries.some(entry => entry.runId === run.id && entry.eventType === "run.cancelled"));
    assert.ok(entries.every(entry => trace.entries.some(other => other.id === entry.id)));
    assert.ok(!trace.entries.some(entry => entry.requestExecutionId === run.id && entry.eventType === "model.completed"));
    assert.equal(fixture.modelRequests.length, 1);
  } finally { fixture.release(); }
});

test("a real provider refusal stays as a failed-run event in export and never creates a successful assistant reply", { timeout: 60_000 }, async t => {
  const fixture = await agentArtifactFixture(t);
  fixture.control.fail = true;
  const run = await fixture.start("Trajectory of a model credential refusal.");
  assert.equal((await fixture.settle(run)).status, "failed");
  const trace = await waitFor(() => exportTrace(fixture), item =>
    item.records.some(row => row.entry.runId === run.id && row.entry.eventType === "run.failed"));
  const owned = trace.records.filter(row => row.entry.runId === run.id || row.entry.requestExecutionId === run.id);
  assert.ok(owned.some(row => row.entry.kind === "input"));
  assert.ok(!owned.some(row => row.entry.label === "model.completed"));
  assert.ok(JSON.stringify(owned).includes("owned credential refusal"));
  assert.ok(!JSON.stringify(owned).includes("The owned task is complete."));
});
