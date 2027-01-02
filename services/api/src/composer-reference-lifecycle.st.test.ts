// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { ChatMessage, ComposerReference, ScientificArtifact, Session, SessionDetail, SessionRun } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { agentArtifactFixture } from "../../../test/helpers/agent-artifact-fixture.js";
import { waitFor } from "./native-artifact.fixture.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "agent:required", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:mock"],
});

async function body<T>(response: Response, status: number): Promise<T> {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

async function setup(t: TestContext) {
  const f = await agentArtifactFixture(t);
  const scope = `/api/sessions/${f.sessionId}`;
  const runPath = `${scope}/runs`;
  const list = async () => body<SessionRun[]>(await f.api.request(runPath), 200);
  const detail = async () => body<SessionDetail>(await f.api.request(scope), 200);
  const addSession = async (title: string) => body<Session>(await f.api.json(
    `/api/projects/${f.project.id}/sessions`, { title }, "POST",
  ), 201);
  const addArtifact = async (name: string) => {
    const filename = await f.upload(name, "A real stored input for the numerical report.");
    const artifacts = await body<ScientificArtifact[]>(await f.api.request(`/api/projects/${f.project.id}/artifacts`), 200);
    const found = artifacts.find(item => item.name === filename);
    assert.ok(found);
    return found;
  };
  const patch = async (id: string, value: unknown) => body<Session>(
    await f.api.json(`/api/sessions/${id}`, value, "PATCH"), 200,
  );
  const userMessages = async () => (await detail()).messages.filter(row => row.role === "user");
  const submit = (content: string, references: unknown) => f.api.json(runPath, { content, references }, "POST");
  const complete = async (content: string, references: ComposerReference[]) => {
    const queued = await body<SessionRun>(await submit(content, references), 201);
    assert.equal((await f.settle(queued)).status, "completed");
    const user = (await userMessages()).find(message => message.content === content);
    assert.ok(user);
    const turns = f.modelRequests.at(-1)?.messages as Array<Pick<ChatMessage, "role" | "content">> | undefined;
    assert.ok(turns);
    const final = turns.findLast(turn => turn.role === "user" && typeof turn.content === "string" && turn.content.includes(content));
    assert.ok(final, "The submitted prompt must reach a user message on the actual provider wire");
    return { queued, user, modelInput: final.content };
  };
  return { ...f, list, addSession, addArtifact, patch, userMessages, submit, complete };
}

const session = (id: string, label = "Unverified client label"): ComposerReference => ({ id, kind: "session", label });
const artifact = (id: string, path?: string): ComposerReference => ({ id, kind: "artifact", label: "Unverified path label", path });

test("duplicate references collapse in first-seen order in the queued record, saved transcript and provider request", async t => {
  const f = await setup(t);
  const a = await f.addSession("Initial estimates");
  const b = await f.addSession("Final estimates");
  const sheet = await f.addArtifact("calibration-evidence.txt");
  const completed = await f.complete("Compare the structured inputs.", [
    session(a.id), artifact(sheet.id), session(b.id), artifact(sheet.id), session(a.id),
  ]);
  const selected = [[a.id, "Initial estimates"], [sheet.id, sheet.name], [b.id, "Final estimates"]];
  assert.deepEqual(completed.queued.references.map(row => [row.id, row.label]), selected);
  assert.deepEqual(completed.user.references?.map(row => [row.id, row.label]), selected);
  // Hyperbot includes a protected copy of the request. Both copies must retain
  // the same reference order and contain each reference only once.
  const copies = completed.modelInput.split("\n\n<run_contract>\n");
  assert.ok(copies.length <= 2);
  for (const copy of copies) {
    assert.deepEqual([...copy.matchAll(/- (?:Session|Artifact): [^(\n]+(?= \()/gu)].map(match => match[0]), [
      "- Session: Initial estimates", "- Artifact: calibration-evidence.txt", "- Session: Final estimates",
    ]);
  }
});

test("a legacy artifact reference with a stale identifier is resolved from its durable workspace path", async t => {
  const f = await setup(t);
  const sheet = await f.addArtifact("historical-table.txt");
  await f.api.stop();
  await f.api.start();
  const completed = await f.complete("Use the recovered worksheet.", [artifact("stale-legacy-id", sheet.name)]);
  assert.deepEqual(completed.user.references?.map(row => [row.id, row.path, row.projectId]), [[sheet.id, sheet.name, f.project.id]]);
  assert.ok(completed.modelInput.includes(`artifact_id=${sheet.id}`));
  assert.ok(!completed.modelInput.includes("stale-legacy-id"));
});

test("an existing artifact identity takes precedence over a different valid path in the same workspace", async t => {
  const f = await setup(t);
  const chosen = await f.addArtifact("selected-table.txt");
  const other = await f.addArtifact("background-table.txt");
  const completed = await f.complete("Inspect the selected data table.", [artifact(chosen.id, other.name)]);
  assert.deepEqual(completed.user.references?.map(row => [row.id, row.label, row.path]), [[chosen.id, chosen.name, chosen.name]]);
  assert.ok(completed.modelInput.includes(`Artifact: ${chosen.name} (artifact_id=${chosen.id}`));
  assert.ok(!completed.modelInput.includes(other.name));
});

test("the sixteen-reference admission limit refuses an extra entry before allocating a run", async t => {
  const f = await setup(t);
  const first = await f.addSession("Primary benchmark");
  const refs = [session(first.id), ...Array.from({ length: 15 }, () => session(first.id))];
  const rejected = await body<{ error: string }>(await f.submit("Too many inputs.", [...refs, session(first.id)]), 400);
  assert.match(rejected.error, /at most 16 context references/);
  assert.deepEqual(await f.list(), []);
  assert.deepEqual(await f.userMessages(), []);
  assert.equal(f.modelRequests.length, 0);
  const accepted = await f.complete("Use the admitted inputs.", refs);
  assert.deepEqual(accepted.queued.references.map(row => row.id), [first.id]);
});

test("a mixed batch with an unsupported reference kind leaves a valid sibling and the transcript untouched", async t => {
  const f = await setup(t);
  const target = await f.addSession("Owned process discussion");
  const rejected = await body<{ error: string }>(await f.submit("Review the discussion.", [
    session(target.id), { id: target.id, kind: "project", label: "Unsupported context" },
  ]), 400);
  assert.match(rejected.error, /Unsupported Composer reference kind: project/);
  assert.deepEqual(await f.list(), []);
  assert.deepEqual(await f.userMessages(), []);
  assert.equal(f.modelRequests.length, 0);
  const corrected = await f.complete("Review the discussion.", [session(target.id)]);
  assert.equal(corrected.user.references?.[0]?.label, target.title);
});

test("a deleted reference target produces no user message until it is replaced by a different existing session", async t => {
  const f = await setup(t);
  const stale = await f.addSession("Retired measurements");
  const current = await f.addSession("Active measurements");
  const removed = await f.api.json(`/api/sessions/${stale.id}`, { confirmationId: stale.id }, "DELETE");
  assert.ok(removed.ok, await removed.text());
  const rejected = await body<{ error: string }>(await f.submit("Review recent measurements.", [session(stale.id)]), 400);
  assert.match(rejected.error, /Referenced Session is unavailable/);
  assert.deepEqual(await f.userMessages(), []);
  const accepted = await f.complete("Review recent measurements.", [session(current.id)]);
  assert.deepEqual(accepted.user.references?.map(row => row.id), [current.id]);
  assert.equal((await f.list()).length, 1);
});

test("later references use the renamed session while the older transcript preserves its original label", async t => {
  const f = await setup(t);
  const target = await f.addSession("Coarse resolution");
  const first = await f.complete("Read the initial context.", [session(target.id)]);
  assert.equal(first.user.references?.[0]?.label, "Coarse resolution");
  await f.patch(target.id, { title: "Refined resolution" });
  const next = await f.complete("Read the revised context.", [session(target.id, "Coarse resolution")]);
  assert.ok(next.modelInput.includes(`Session: Refined resolution (id: ${target.id})`));
  assert.ok(!next.modelInput.includes("Coarse resolution"));
  await f.api.stop();
  await f.api.start();
  assert.deepEqual((await f.userMessages()).map(row => row.references?.[0]?.label), ["Coarse resolution", "Refined resolution"]);
});

test("an explicit reference to an archived session carries its identity without copying unrelated transcript text", async t => {
  const f = await setup(t);
  const target = await f.addSession("Archived experimental notes");
  const result = await f.api.json(`/api/sessions/${target.id}/runs`, { content: "The archived sample held a count of fifty-six." }, "POST");
  const archivedRun = await body<SessionRun>(result, 201);
  const done = async () => body<SessionRun>(await f.api.request(`/api/sessions/${target.id}/runs/${archivedRun.id}`), 200);
  assert.equal((await waitFor(done, run => ["completed", "failed", "cancelled"].includes(run.status))).status, "completed");
  await body<Session>(await f.api.json(`/api/sessions/${target.id}/archive`, {}, "POST"), 200);
  const archive = await body<SessionDetail>(await f.api.request(`/api/sessions/${target.id}`), 200);
  assert.ok(archive.archivedAt);
  assert.ok(archive.messages.some(row => row.content.includes("count of fifty-six")));
  const accepted = await f.complete("Reference the archived notes.", [session(target.id)]);
  assert.match(accepted.modelInput, /Session: Archived experimental notes/);
  assert.ok(!accepted.modelInput.includes("count of fifty-six"));
  assert.equal(accepted.user.references?.[0]?.sessionId, target.id);
});
