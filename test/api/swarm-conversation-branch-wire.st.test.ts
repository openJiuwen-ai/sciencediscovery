// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import type { TestContext } from "node:test";
import type { ResearchContinuationOperation, SessionDetail, SessionRun, SessionRunEvent } from "../../packages/schema/src/index.js";
import { nativeArtifactFixture, waitFor } from "../../services/api/src/native-artifact.fixture.js";
import { modelToolText } from "../helpers/swarm-model-result.fixture.js";
import { createTest } from "../support/tagged/compat.mjs";
import { verifySwarmRuntime } from "./swarm-runtime.fixture.js";

const { test, before } = createTest(import.meta.url, {
  tags: ["category:st", "tier:l2", "os:linux", "arch:amd64", "arch:arm64", "model:mock", "swarm:required", "status:external"],
});
before(verifySwarmRuntime);

async function json<T>(response: Response, status: number): Promise<T> {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

async function setup(t: TestContext) {
  const f = await nativeArtifactFixture(t);
  await json(await f.api.json("/api/memory/settings", { enabled: false }), 200);
  const sessionPath = (session: string) => `/api/sessions/${session}`;
  const detail = async (session = f.sessionId) => json<SessionDetail>(await f.api.request(sessionPath(session)), 200);
  const runs = async (session = f.sessionId) => json<SessionRun[]>(await f.api.request(`${sessionPath(session)}/runs`), 200);
  const execute = async (session: string, prompt: string) => {
    const root = `${sessionPath(session)}/runs`;
    const queued = await json<SessionRun>(await f.api.json(root, { content: prompt }, "POST"), 201);
    const finished = await waitFor(async () => json<SessionRun>(await f.api.request(`${root}/${queued.id}`), 200),
      run => !["queued", "running", "blocked"].includes(run.status), 40_000);
    assert.equal(finished.status, "completed", JSON.stringify(finished));
    assert.ok(finished.assistantMessageId);
    return { ...finished, assistantMessageId: finished.assistantMessageId };
  };
  const branch = (messageId: string, requestId = randomUUID(), source = f.sessionId) =>
    f.api.json(`${sessionPath(source)}/conversation-branches`, { messageId, requestId }, "POST");
  const receipt = (source: string, id: string) => f.api.request(`${sessionPath(source)}/research-continuations/${id}`);
  const settle = async (request: Response, source = f.sessionId) => {
    const queued = await json<ResearchContinuationOperation>(request, 202);
    const done = await waitFor(async () => json<ResearchContinuationOperation>(await receipt(source, queued.id), 200),
      row => row.state !== "copying", 30_000);
    assert.equal(done.state, "ready", JSON.stringify(done));
    assert.ok(done.entrySessionId);
    return { ...done, entrySessionId: done.entrySessionId };
  };
  const userContent = async (session = f.sessionId) => (await detail(session)).messages.filter(row => row.role === "user").map(row => row.content);
  const events = async (session: string, run: string) => json<SessionRunEvent[]>(await f.api.request(`${sessionPath(session)}/runs/${run}/events`), 200);
  const journal = () => readdir(resolve(f.api.root, "research-continuations"));
  const putFile = async (name: string, text: string) => {
    const body = new FormData();
    body.append("files", new Blob([text], { type: "text/plain" }), name);
    await json(await f.api.request(`${sessionPath(f.sessionId)}/workspace/upload?conflict=overwrite`, { method: "POST", body }), 201);
  };
  return { ...f, branch, detail, events, execute, journal, putFile, receipt, runs, settle, userContent };
}

test("concurrent identical branch requests for one Swarm reply produce one persistent copy and one operation receipt", async t => {
  const f = await setup(t);
  const run = await f.execute(f.sessionId, "Freeze the shared calibration reply for two readers.");
  const request = randomUUID();
  const responses = await Promise.all([f.branch(run.assistantMessageId, request), f.branch(run.assistantMessageId, request)]);
  const results = await Promise.all(responses.map(response => f.settle(response)));
  assert.equal(results[0]?.id, results[1]?.id);
  assert.equal(results[0]?.entrySessionId, results[1]?.entrySessionId);
  assert.deepEqual(await f.journal(), [`${results[0]!.id}.json`]);
  const sessions = await json<SessionDetail[]>(await f.api.request(`/api/projects/${f.project.id}/sessions`), 200);
  assert.equal(sessions.filter(row => row.conversationBranch?.sourceMessageId === run.assistantMessageId).length, 1);
  assert.deepEqual(await f.userContent(results[0]!.entrySessionId), ["Freeze the shared calibration reply for two readers."]);
});

test("a Swarm branch continues from a copied historical workspace while the original reads its newer calibration", async t => {
  const f = await setup(t);
  const file = "calibration.txt";
  const old = "The historical coefficient was 0.31.";
  const next = "The current coefficient is now 0.58.";
  await f.putFile(file, old);
  const initial = await f.execute(f.sessionId, "Record the first calibration before revising its source file.");
  await f.putFile(file, next);
  const copy = await f.settle(await f.branch(initial.assistantMessageId));
  const read = async (session: string, id: string) => {
    f.planned.push({ id, name: "read_file", arguments: { path: file } });
    const turn = await f.execute(session, `Read the calibration file in the ${id} workspace.`);
    const history = f.modelRequests.at(-1)?.messages as Array<{ role: string; content: string; tool_call_id?: string }>;
    const receipt = history.find(row => row.role === "tool" && row.tool_call_id === id);
    assert.ok(receipt);
    assert.equal((await f.events(session, turn.id)).filter(row => row.event.type === "tool.completed" && row.event.trace?.name === "read_file").length, 1);
    return modelToolText(receipt.content);
  };
  const previous = await read(copy.entrySessionId, "historical-copy");
  assert.ok(previous.includes(old) && !previous.includes(next), previous);
  const current = await read(f.sessionId, "current-source");
  assert.ok(current.includes(next) && !current.includes(old), current);
});

test("a later Swarm turn stays outside the copied replay after an earlier conversation branch is reopened", async t => {
  const f = await setup(t);
  const earlyPrompt = "Use the baseline recorded before the second observation.";
  const laterPrompt = "This follow-up observation belongs only to the original conversation.";
  const early = await f.execute(f.sessionId, earlyPrompt);
  const later = await f.execute(f.sessionId, laterPrompt);
  const branch = await f.settle(await f.branch(early.assistantMessageId));
  const [copied] = await f.runs(branch.entrySessionId);
  assert.ok(copied && copied.id !== early.id);
  assert.equal((await f.runs(branch.entrySessionId)).length, 1);
  assert.ok((await f.events(branch.entrySessionId, copied.id)).some(row => row.event.type === "run.completed"));
  const foreign = await f.api.request(`/api/sessions/${branch.entrySessionId}/runs/${later.id}/events`);
  assert.equal(foreign.status, 404);
  await f.api.stop();
  await f.api.start();
  assert.deepEqual(await f.userContent(branch.entrySessionId), [earlyPrompt]);
  assert.deepEqual(await f.userContent(), [earlyPrompt, laterPrompt]);
  assert.equal((await f.detail(branch.entrySessionId)).conversationBranch?.sourceMessageId, early.assistantMessageId);
});

test("a user prompt ID is refused as a branch anchor and the Swarm assistant reply remains usable with the same request key", async t => {
  const f = await setup(t);
  const run = await f.execute(f.sessionId, "This input alone cannot be selected as the completed response.");
  assert.ok(run.userMessageId);
  const key = randomUUID();
  const refusal = await json<{ error: string }>(await f.branch(run.userMessageId, key), 409);
  assert.match(refusal.error, /只能从已完成的正式回复创建分支/u);
  await assert.rejects(f.journal, { code: "ENOENT" });
  const copy = await f.settle(await f.branch(run.assistantMessageId, key));
  assert.equal(copy.sourceMessageId, run.assistantMessageId);
  const detail = await f.detail(copy.entrySessionId);
  assert.equal(detail.messages.at(-1)?.role, "assistant");
  assert.equal(detail.messages.at(-1)?.content, "The owned task is complete.");
});

test("a ready branch remains writable and its operation verifiable after the original Swarm session is deleted", async t => {
  const f = await setup(t);
  const initial = "Preserve the calibration response before deleting its original session.";
  const run = await f.execute(f.sessionId, initial);
  const branch = await f.settle(await f.branch(run.assistantMessageId));
  await json(await f.api.json(`/api/sessions/${f.sessionId}`, { confirmationId: f.sessionId }, "DELETE"), 200);
  await f.api.stop();
  await f.api.start();
  assert.equal((await f.api.request(`/api/sessions/${f.sessionId}`)).status, 404);
  const durable = await json<ResearchContinuationOperation>(await f.receipt(f.sessionId, branch.id), 200);
  assert.equal(durable.entrySessionId, branch.entrySessionId);
  assert.equal((await f.receipt(branch.entrySessionId, branch.id)).status, 404);
  const next = "Continue the copied calibration without its deleted source.";
  await f.execute(branch.entrySessionId, next);
  assert.deepEqual(await f.userContent(branch.entrySessionId), [initial, next]);
});
