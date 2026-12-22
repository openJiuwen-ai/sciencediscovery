// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { SessionDetail, SessionRun, SessionRunEvent } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { agentArtifactFixture } from "../../../test/helpers/agent-artifact-fixture.js";
import { waitFor } from "./native-artifact.fixture.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "agent:required", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:mock"],
});

type Frame = Pick<SessionRunEvent, "sequence" | "event">;
const frame = ({ sequence, event }: SessionRunEvent): Frame => ({ sequence, event });
const active = new Set(["queued", "running", "blocked"]);

function serverFrames(text: string): Frame[] {
  return text.split("\n\n").flatMap(block => {
    const id = /^id: (\d+)$/m.exec(block);
    const data = /^data: (.+)$/m.exec(block);
    return id && data ? [{ sequence: Number(id[1]), event: JSON.parse(data[1]!) }] : [];
  });
}

async function success<T>(response: Response): Promise<T> {
  assert.equal(response.status, 200, await response.clone().text());
  return await response.json() as T;
}

async function setup(t: TestContext) {
  const f = await agentArtifactFixture(t);
  const root = `/api/sessions/${f.sessionId}`;
  const runPath = (id: string) => `${root}/runs/${id}`;
  const detail = async () => success<SessionDetail>(await f.api.request(root));
  const events = async (id: string) => success<SessionRunEvent[]>(await f.api.request(`${runPath(id)}/events`));
  const settledEvents = (id: string) => waitFor(() => events(id), records =>
    records.some(({ event }) => event.type === "run.status" && !active.has(event.status)));
  const stream = (id: string, query = "", headers: Record<string, string> = {}, signal?: AbortSignal) =>
    f.api.request(`${runPath(id)}/events${query}`, { headers: { accept: "text/event-stream", ...headers }, signal });
  const complete = async (prompt = "Produce a reproducible owned result.") => {
    const run = await f.start(prompt);
    assert.equal((await f.settle(run)).status, "completed");
    return { run, stored: await settledEvents(run.id) };
  };
  const beginHeld = async (prompt: string) => {
    f.control.hold = true;
    const run = await f.start(prompt);
    await waitFor(async () => f.pending.length, count => count > 0);
    return run;
  };
  const release = () => { f.control.hold = false; f.release(); };
  return { ...f, detail, events, settledEvents, stream, complete, beginHeld, release, runPath };
}

test("the explicit fractional cursor takes precedence over the original EventSource header", async t => {
  const f = await setup(t);
  const { run, stored } = await f.complete();
  const cursor = stored[0]!.sequence;
  const response = await f.stream(run.id, `?after=${cursor + 0.75}`, { "Last-Event-ID": String(stored.at(-1)!.sequence) });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-sciencediscovery-run-id"), run.id);
  assert.equal(response.headers.get("cache-control"), "no-cache, no-transform");
  assert.deepEqual(serverFrames(await response.text()), stored.filter(row => row.sequence > cursor).map(frame));
});

test("a completed run terminates the event stream immediately when the cursor is already at or past its end", async t => {
  const f = await setup(t);
  const { run, stored } = await f.complete();
  const latest = stored.at(-1)!.sequence;
  for (const after of [latest, latest + 20]) {
    const response = await f.stream(run.id, `?after=${after}`);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "");
  }
  assert.deepEqual(await f.events(run.id), stored);
});

test("an invalid live cursor refuses the subscription while the actual held model run remains unmodified", async t => {
  const f = await setup(t);
  const run = await f.beginHeld("Keep the valid live task during cursor correction.");
  try {
    const malformed = await f.stream(run.id, "?after=Infinity");
    const negative = await f.stream(run.id, "", { "Last-Event-ID": "-1" });
    assert.equal(malformed.status, 400);
    assert.equal(negative.status, 400);
    assert.deepEqual(await malformed.json(), await negative.json());
    assert.equal((await success<SessionRun>(await f.api.request(f.runPath(run.id)))).status, "running");
    const corrected = await f.stream(run.id, "?after=0");
    assert.equal(corrected.status, 200);
    f.release();
    assert.deepEqual(serverFrames(await corrected.text()), (await f.settledEvents(run.id)).map(frame));
  } finally { f.release(); }
});

test("disconnecting one active event reader leaves the sibling reader and model invocation in progress", async t => {
  const f = await setup(t);
  const run = await f.beginHeld("Maintain two readers of the same owned execution.");
  const disconnect = new AbortController();
  try {
    const first = await f.stream(run.id, "", {}, disconnect.signal);
    assert.equal(first.status, 200);
    const sibling = await f.stream(run.id);
    assert.equal(sibling.status, 200);
    assert.ok(first.body);
    const reader = first.body.getReader();
    assert.equal((await reader.read()).done, false);
    disconnect.abort();
    assert.equal((await success<SessionRun>(await f.api.request(f.runPath(run.id)))).status, "running");
    f.release();
    const frames = serverFrames(await sibling.text());
    const journal = (await f.settledEvents(run.id)).map(frame);
    assert.ok(frames.length > 2);
    assert.deepEqual(frames, journal);
    assert.equal(f.modelRequests.length, 1);
  } finally {
    disconnect.abort();
    f.release();
  }
});

test("a cancelled live run has a single durable terminal record that is replayable after service restart", async t => {
  const f = await setup(t);
  const run = await f.beginHeld("Close this sample run while the model is waiting.");
  try {
    const prefix = await f.events(run.id);
    const cursor = prefix.at(-1)!.sequence;
    const cancelled = await f.api.json(`${f.runPath(run.id)}/cancel`, {}, "POST");
    assert.ok(cancelled.ok, await cancelled.clone().text());
    assert.equal((await f.settle(run)).status, "cancelled");
    const stored = await f.settledEvents(run.id);
    const end = stored.filter(row => row.event.type === "run.status" && row.event.status === "cancelled");
    assert.equal(end.length, 1);
    const expected = stored.filter(row => row.sequence > cursor).map(frame);
    f.release();
    await f.api.stop(); await f.api.start();
    const resumed = await f.stream(run.id, "", { "Last-Event-ID": String(cursor) });
    assert.equal(resumed.status, 200);
    assert.deepEqual(serverFrames(await resumed.text()), expected);
  } finally { f.release(); }
});

test("the legacy messages response and durable replay preserve the same UTF-8 run events through restart", async t => {
  const f = await setup(t);
  const title = "Owned bilingual publication";
  await f.api.json(`/api/sessions/${f.sessionId}`, { title }, "PATCH");
  const original = "Original notes\n两份结果";
  const response = await f.api.request(`/api/sessions/${f.sessionId}/messages`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ content: original }),
  });
  assert.equal(response.status, 200);
  const runId = response.headers.get("x-sciencediscovery-run-id");
  assert.ok(runId);
  const initial = serverFrames(await response.text());
  assert.ok(initial.length > 3);
  assert.deepEqual(initial, (await f.settledEvents(runId)).map(frame));
  assert.ok((await f.detail()).messages.some(message => message.role === "user" && message.content === original));
  await f.api.stop(); await f.api.start();
  const replayed = await f.stream(runId);
  assert.equal(replayed.status, 200);
  assert.deepEqual(serverFrames(await replayed.text()), initial);
  assert.equal((await f.detail()).title, title);
});
