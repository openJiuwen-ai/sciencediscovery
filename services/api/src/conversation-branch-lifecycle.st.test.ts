// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { TestContext } from "node:test";
import type { ResearchContinuationOperation, SessionDetail, SessionRun } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { agentArtifactFixture } from "../../../test/helpers/agent-artifact-fixture.js";
import { waitFor } from "./native-artifact.fixture.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "agent:required", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:mock"],
});

type BranchOperation = ResearchContinuationOperation;

async function json<T>(response: Response, status = 200): Promise<T> {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

async function setup(t: TestContext) {
  const f = await agentArtifactFixture(t);
  await json(await f.api.json("/api/memory/settings", { enabled: false }));
  const branch = (messageId: string, requestId: string = randomUUID(), source = f.sessionId) =>
    f.api.json(`/api/sessions/${source}/conversation-branches`, { messageId, requestId }, "POST");
  const operation = (id: string, source = f.sessionId) =>
    f.api.request(`/api/sessions/${source}/research-continuations/${id}`);
  const status = async (id: string) => json<BranchOperation>(await operation(id));
  const settleBranch = (id: string) => waitFor(() => status(id), value => value.state !== "copying", 20_000);
  const detail = async (id = f.sessionId) => json<SessionDetail>(await f.api.request(`/api/sessions/${id}`));
  async function reply(content: string) {
    const turn = await f.settle(await f.start(content));
    assert.equal(turn.status, "completed");
    assert.ok(turn.assistantMessageId);
    return turn.assistantMessageId;
  }
  async function ready(messageId: string, requestId: string = randomUUID()) {
    const started = await json<BranchOperation>(await branch(messageId, requestId), 202);
    const done = await settleBranch(started.id);
    assert.equal(done.state, "ready", JSON.stringify(done));
    assert.ok(done.entrySessionId);
    return { ...done, entrySessionId: done.entrySessionId };
  }
  const journal = resolve(f.api.root, "research-continuations");
  async function editOperationOnDisk(record: BranchOperation) {
    await mkdir(journal, { recursive: true });
    await writeFile(resolve(journal, `${record.id}.json`), JSON.stringify(record));
  }
  const file = (id: string, path: string) => f.api.request(`/api/sessions/${id}/file?` + new URLSearchParams({ path }));
  async function overwrite(name: string, bytes: string) {
    const form = new FormData();
    form.append("files", new Blob([bytes], { type: "text/markdown" }), name);
    const response = await f.api.request(`/api/sessions/${f.sessionId}/workspace/upload?conflict=overwrite`,
      { method: "POST", body: form });
    return (await json<{ uploaded: Array<{ path: string }> }>(response, 201)).uploaded[0]!.path;
  }
  return { ...f, branch, operation, status, settleBranch, ready, detail, reply, journal, editOperationOnDisk, file, overwrite };
}

test("an active source prevents a first branch and the same request can proceed once the next turn settles", async t => {
  const f = await setup(t);
  const early = await f.reply("First completed turn to use as the cutoff.");
  f.control.hold = true;
  const running = await f.start("The loopback model is still working on this later turn.");
  try {
    await waitFor(async () => f.pending.length, value => value > 0);
    const key = randomUUID();
    const blocked = await json<{ error: string }>(await f.branch(early, key), 409);
    assert.match(blocked.error, /仍有任务执行中/);
    await assert.rejects(readdir(f.journal), { code: "ENOENT" });
    f.control.hold = false;
    f.release();
    assert.equal((await f.settle(running)).status, "completed");
    const done = await f.ready(early, key);
    assert.equal((await f.detail(done.entrySessionId)).conversationBranch?.sourceMessageId, early);
  } finally {
    f.control.hold = false;
    f.release();
  }
});

test("replaying a ready branch returns its durable receipt while a later source turn is running", async t => {
  const f = await setup(t);
  const first = await f.reply("Create one durable branch before later editing.");
  const key = randomUUID();
  const initial = await f.ready(first, key);
  f.control.hold = true;
  const running = await f.start("Later work stays active during receipt polling.");
  try {
    await waitFor(async () => f.pending.length, value => value > 0);
    const resumed = await json<BranchOperation>(await f.branch(first, key), 202);
    assert.deepEqual(resumed, initial);
    assert.deepEqual(await readdir(f.journal), [`${initial.id}.json`]);
  } finally {
    f.control.hold = false;
    f.release();
    assert.equal((await f.settle(running)).status, "completed");
  }
});

test("one request key with two distinct selected replies creates separate durable cutoffs", async t => {
  const f = await setup(t);
  const first = await f.reply("First owned question.");
  const second = await f.reply("Second owned question.");
  const key = randomUUID();
  const early = await f.ready(first, key);
  const late = await f.ready(second, key);
  assert.notEqual(early.id, late.id);
  assert.notEqual(early.entrySessionId, late.entrySessionId);
  const earlyMessages = (await f.detail(early.entrySessionId)).messages;
  const lateMessages = (await f.detail(late.entrySessionId)).messages;
  assert.deepEqual(earlyMessages.map(row => row.content), lateMessages.slice(0, 2).map(row => row.content));
  assert.ok(lateMessages.some(row => row.content === "Second owned question."));
  assert.ok(!earlyMessages.some(row => row.content === "Second owned question."));
});

test("a reply from another real session cannot establish a branch in the selected source", async t => {
  const f = await setup(t);
  const own = await f.reply("A reply belonging to the source.");
  const other = await json<{ id: string }>(
    await f.api.json(`/api/projects/${f.project.id}/sessions`, { title: "Independent conversation" }, "POST"), 201);
  const turn = await json<SessionRun>(await f.api.json(`/api/sessions/${other.id}/runs`, { content: "Separate discussion" }, "POST"), 201);
  const foreign = await waitFor(async () =>
    json<SessionRun>(await f.api.request(`/api/sessions/${other.id}/runs/${turn.id}`)), value => value.status === "completed");
  assert.ok(foreign.assistantMessageId);
  const key = randomUUID();
  assert.equal((await f.branch(foreign.assistantMessageId, key)).status, 409);
  await assert.rejects(readdir(f.journal), { code: "ENOENT" });
  const corrected = await f.ready(own, key);
  assert.equal((await f.detail(corrected.entrySessionId)).conversationBranch?.sourceSessionId, f.sessionId);
});

test("invalid branch identity leaves no durable receipt and a valid identity creates the expected operation", async t => {
  const f = await setup(t);
  const first = await f.reply("A valid completed reply.");
  const rejected = await json<{ error: string }>(await f.branch(first, "too-short"), 400);
  assert.equal(rejected.error, "Invalid branch request");
  await assert.rejects(readdir(f.journal), { code: "ENOENT" });
  const ready = await f.ready(first);
  assert.deepEqual(await readdir(f.journal), [`${ready.id}.json`]);
  assert.equal(ready.sourceMessageId, first);
});

test("branch status distinguishes an invalid operation ID from a valid absent receipt without affecting the copy", async t => {
  const f = await setup(t);
  const first = await f.reply("Prepare a readable branch operation.");
  const ready = await f.ready(first);
  const malformed = await json<{ error: string }>(await f.operation("not-a-digest"), 400);
  const absent = await json<{ error: string }>(await f.operation("0".repeat(64)), 404);
  assert.equal(malformed.error, "Invalid operation id");
  assert.equal(absent.error, "Operation not found");
  assert.equal((await f.status(ready.id)).entrySessionId, ready.entrySessionId);
});

test("branch reads the historical workspace bytes and keeps the later source file revision intact", async t => {
  const f = await setup(t);
  const path = await f.overwrite("notes.md", "old observations\n");
  const first = await f.reply("These first observations precede the historical reply.");
  assert.equal(await f.overwrite("notes.md", "updated observations\n"), path);
  const done = await f.ready(first);
  const historical = await f.file(done.entrySessionId, path);
  const current = await f.file(f.sessionId, path);
  assert.equal(historical.status, 200, await historical.clone().text());
  assert.equal(current.status, 200, await current.clone().text());
  assert.equal(await historical.text(), "old observations\n");
  assert.equal(await current.text(), "updated observations\n");
});

test("a file first created after the reply remains available only in the original workspace", async t => {
  const f = await setup(t);
  const first = await f.reply("There are no files yet at this cutoff.");
  const after = await f.upload("later-notes.md", "later observations only");
  const done = await f.ready(first);
  assert.equal((await f.file(done.entrySessionId, after)).status, 404);
  assert.equal(await (await f.file(f.sessionId, after)).text(), "later observations only");
});

test("restart reconstructs the ready receipt for a copy already published before the journal was advanced", async t => {
  const f = await setup(t);
  const first = await f.reply("Publish a durable copy once.");
  const done = await f.ready(first);
  await f.api.stop();
  const { sessionIds: _sessions, entrySessionId: _entry, ...record } = done;
  await f.editOperationOnDisk({ ...record, state: "copying" });
  await f.api.start();
  const recovered = await f.settleBranch(done.id);
  assert.equal(recovered.state, "ready", JSON.stringify(recovered));
  assert.equal(recovered.entrySessionId, done.entrySessionId);
  assert.deepEqual(recovered.sessionIds, done.sessionIds);
  assert.equal((await f.detail(done.entrySessionId)).conversationBranch?.sourceMessageId, first);
});

test("restart turns an acknowledged branch with no copies into a durable failure and a new request can retry", async t => {
  const f = await setup(t);
  const first = await f.reply("Preserve this reply across an interrupted copy.");
  const requestId = randomUUID();
  const id = createHash("sha256").update(JSON.stringify(["conversation-branch", f.sessionId, first, requestId])).digest("hex");
  await f.api.stop();
  await f.editOperationOnDisk({ id, sourceSessionId: f.sessionId, sourceMessageId: first, state: "copying",
    createdAt: new Date().toISOString() });
  await f.api.start();
  const failed = await f.settleBranch(id);
  assert.equal(failed.state, "failed");
  assert.match(failed.error ?? "", /服务重启中断了复制/);
  assert.equal(failed.entrySessionId, undefined);
  assert.deepEqual(await json<BranchOperation>(await f.branch(first, requestId), 202), failed);
  const corrected = await f.ready(first);
  assert.equal((await f.detail(corrected.entrySessionId)).conversationBranch?.sourceMessageId, first);
});
