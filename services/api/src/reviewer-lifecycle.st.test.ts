import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "swarm:required", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { CasStore } from "@sciencediscovery/cas";
import type { ArtifactReviewRun, ReviewerAuditTask, ReviewFeedback, ChatMessage } from "@sciencediscovery/schema";
import { SessionStore } from "./store.js";
import { apiFixture } from "./http.fixture.js";

async function reviewerFixture(context: { after(fn: () => Promise<unknown>): void }) {
  const api = await apiFixture(context);
  const response = await api.json("/api/projects", { name: "owned review lifecycle" }, "POST"); assert.equal(response.status, 201);
  const project = await response.json() as { id: string; firstSession: { id: string } };
  const sessionId = project.firstSession.id;
  await api.stop();
  const edit = async <T>(operation: (store: SessionStore) => Promise<T>) => {
    const store = new SessionStore(api.root); await store.load();
    try { return await operation(store); } finally { store.close(); }
  };
  const publish = async (store: SessionStore, body: string, name = "report.md") => store.createArtifactVersion({
    sessionId, logicalName: name, kind: name.endsWith(".py") ? "other" : "markdown", mediaType: name.endsWith(".py") ? "text/x-python" : "text/markdown", origin: "llm_declared", content: await new CasStore(api.root).put(body),
  });
  const first = await edit(store => publish(store, "# Original report\nThe result is a preliminary observation.\n"));
  const latest = await edit(store => publish(store, "# Updated report\nThe updated result is a preliminary observation.\n"));
  await edit(store => publish(store, "print('not a report')\n", "helper.py"));
  await api.start();
  const tasks = async () => await (await api.request(`/api/sessions/${sessionId}/reviewer-audit-tasks`)).json() as ReviewerAuditTask[];
  const reviews = async () => await (await api.request(`/api/sessions/${sessionId}/artifact-reviews`)).json() as ArtifactReviewRun[];
  const feedback = async () => await (await api.request(`/api/sessions/${sessionId}/review-feedback`)).json() as ReviewFeedback[];
  const messages = async () => (await (await api.request(`/api/sessions/${sessionId}`)).json() as { messages: ChatMessage[] }).messages;
  const request = async () => {
    const messageId = randomUUID();
    const response = await api.json(`/api/sessions/${sessionId}/reviewer-specialist/review`, { messageId }, "POST");
    assert.equal(response.status, 202, await response.clone().text());
    return { task: (await response.json() as { task: ReviewerAuditTask }).task, messageId };
  };
  const terminal = async (id: string) => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const task = (await tasks()).find(row => row.id === id);
      if (task && !["queued", "running"].includes(task.status)) return task;
      await new Promise(done => setTimeout(done, 20));
    }
    throw new Error(`owned Reviewer did not settle: ${JSON.stringify(await tasks())}`);
  };
  return { api, sessionId, first, latest, edit, publish, tasks, reviews, feedback, messages, request, terminal };
}

test("R2-CAPI-010 manual Quick HTTP audit reviews only the latest report and persists the task, checkpoint and read-only feedback", async context => {
  const f = await reviewerFixture(context);
  await f.api.stop();
  const otherFirst = await f.edit(store => f.publish(store, "# Other original report\nAn independent preliminary observation.\n", "other-report.md"));
  const otherLatest = await f.edit(store => f.publish(store, "# Other latest report\nAn updated independent observation.\n", "other-report.md"));
  await f.edit(async store => { await store.createArtifactVersion({ sessionId: f.sessionId, logicalName: "data.csv", kind: "dataset", mediaType: "text/csv", origin: "llm_declared", content: await new CasStore(f.api.root).put("x,y\n1,2\n") }); });
  await f.api.start();
  const { task, messageId } = await f.request();
  assert.deepEqual(task.artifactVersionIds.sort(), [f.latest.version.id, otherLatest.version.id].sort());
  assert.equal((await f.terminal(task.id)).status, "completed");
  const reviews = await f.reviews(); assert.equal(reviews.length, 2); assert.deepEqual(reviews.map(row => row.artifactVersionId).sort(), [f.latest.version.id, otherLatest.version.id].sort());
  assert.ok(!reviews.some(row => [f.first.version.id, otherFirst.version.id].includes(row.artifactVersionId)));
  const feedback = await f.feedback(); assert.equal(feedback.length, 1); assert.equal(feedback[0]?.policy, "record"); assert.equal(feedback[0]?.status, "ready");
  assert.deepEqual(feedback[0]?.reviewIds.slice().sort(), reviews.map(row => row.id).sort());
  const messages = await f.messages(); const checkpoints = messages.filter(row => row.id === messageId);
  assert.equal(checkpoints.length, 1); assert.equal(checkpoints[0]?.reviewerCheckpoint?.status, "completed");
  const duplicate = await f.api.json(`/api/sessions/${f.sessionId}/reviewer-specialist/review`, { messageId }, "POST"); assert.equal(duplicate.status, 202);
  assert.equal((await duplicate.json() as { task: ReviewerAuditTask }).task.id, task.id); assert.deepEqual(await f.reviews(), reviews); assert.deepEqual(await f.messages(), messages);
  await f.api.stop(); await f.api.start();
  assert.deepEqual(await f.reviews(), reviews); assert.deepEqual(await f.feedback(), feedback); assert.deepEqual(await f.messages(), messages);
  assert.equal((await f.tasks()).filter(row => row.id === task.id && row.status === "completed").length, 1);
  const taskCount = (await f.tasks()).length;
  assert.equal((await f.api.json("/api/reviewer-specialist/settings", { enabled: false })).status, 200);
  const disabled = await f.api.json(`/api/sessions/${f.sessionId}/reviewer-specialist/review`, { messageId: randomUUID() }, "POST"); assert.equal(disabled.status, 409); assert.equal((await f.tasks()).length, taskCount);
  assert.equal((await f.api.json("/api/reviewer-specialist/settings", { enabled: true })).status, 200);
  await f.api.stop();
  const empty = await f.edit(store => store.createSession(store.getSession(f.sessionId)!.projectId, "owned no report", {}, {}, { allowUnconfiguredModel: true }));
  await f.api.start();
  const refused = await f.api.json(`/api/sessions/${empty.id}/reviewer-specialist/review`, { messageId: randomUUID() }, "POST"); assert.equal(refused.status, 400);
  assert.deepEqual(await (await f.api.request(`/api/sessions/${empty.id}/reviewer-audit-tasks`)).json(), []);
  assert.deepEqual((await (await f.api.request(`/api/sessions/${empty.id}`)).json() as { messages: ChatMessage[] }).messages, []);
});

test("R2-CAPI-010b manual review of declared JSON at Deep Session level completes at Quick without Deep model credentials", async context => {
  const api = await apiFixture(context);
  const created = await api.json("/api/projects", { name: "owned json review" }, "POST");
  assert.equal(created.status, 201);
  const project = await created.json() as { id: string; firstSession: { id: string } };
  const sessionId = project.firstSession.id;
  await api.stop();
  const store = new SessionStore(api.root); await store.load();
  let versionId: string;
  try {
    await store.updateReviewerSpecialistSettings({ enabled: true });
    await store.updateSessionReviewerSpecialistSettings(sessionId, { automaticReviewEnabled: false, level: "deep" });
    const json = await store.createArtifactVersion({
      sessionId,
      kind: "json",
      logicalName: "deliverable.json",
      mediaType: "application/json",
      origin: "llm_declared",
      sourcePath: "deliverable.json",
      content: await new CasStore(api.root).put(JSON.stringify({ summary: "ready", rows: [1, 2] })),
    });
    versionId = json.version.id;
  } finally { store.close(); }
  await api.start();
  const messageId = randomUUID();
  const response = await api.json(`/api/sessions/${sessionId}/reviewer-specialist/review`, { messageId }, "POST");
  assert.equal(response.status, 202, await response.clone().text());
  const { task } = await response.json() as { task: ReviewerAuditTask };
  assert.deepEqual(task.artifactVersionIds, [versionId]);
  assert.equal(task.reviewLevel, "quick");
  const deadline = Date.now() + 10_000;
  let terminal: ReviewerAuditTask | undefined;
  while (Date.now() < deadline) {
    const rows = await (await api.request(`/api/sessions/${sessionId}/reviewer-audit-tasks`)).json() as ReviewerAuditTask[];
    terminal = rows.find(row => row.id === task.id);
    if (terminal && !["queued", "running"].includes(terminal.status)) break;
    await new Promise(done => setTimeout(done, 20));
  }
  assert.equal(terminal?.status, "completed", JSON.stringify(terminal));
  const reviews = await (await api.request(`/api/sessions/${sessionId}/artifact-reviews`)).json() as ArtifactReviewRun[];
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0]?.artifactVersionId, versionId);
  assert.equal(reviews[0]?.reviewLevel, "quick");
  assert.ok(reviews[0]?.checks?.includes("structure"));
  assert.ok(!reviews[0]?.checks?.includes("citation"));
  assert.equal(reviews[0]?.decision, "ACCEPT_AND_PROCEED");
  const messages = (await (await api.request(`/api/sessions/${sessionId}`)).json() as { messages: ChatMessage[] }).messages;
  assert.equal(messages.find(row => row.id === messageId)?.reviewerCheckpoint?.status, "completed");
});

test("R2-CAPI-014 publishing a new version makes an actual public review historical without rewriting its verdict", async context => {
  const f = await reviewerFixture(context); const { task } = await f.request();
  assert.equal((await f.terminal(task.id)).status, "completed");
  const before = await f.reviews(); assert.equal(before[0]?.stale, undefined);
  await f.api.stop();
  const rawPath = resolve(f.api.root, "artifact-reviews", `${f.sessionId}.json`); const durableBefore = await readFile(rawPath, "utf8");
  const newer = await f.edit(store => f.publish(store, "# New report\nA later publication changes the conclusion.\n"));
  await f.api.start();
  const after = await f.reviews(); assert.equal(after.length, before.length);
  assert.equal(after[0]?.stale, true); assert.equal(after[0]?.staleSinceVersionId, newer.version.id);
  const { stale, staleSinceVersionId, ...original } = after[0]!;
  assert.deepEqual(original, before[0]); assert.equal(await readFile(rawPath, "utf8"), durableBefore);
  await f.api.stop(); await f.api.start(); assert.deepEqual(await f.reviews(), after);
});

test("R2-REV-002 a real feedback file write failure fails the task and a repaired retry durably completes", async context => {
  const f = await reviewerFixture(context);
  // A regular file occupies the parent directory, making the actual feedback
  // write fail on every platform without mocking the scheduler or the store.
  const parent = resolve(f.api.root, "review-feedback");
  await rm(parent, { recursive: true, force: true });
  const { writeFile } = await import("node:fs/promises"); await writeFile(parent, "owned write fault");
  const failed = await f.request(); const terminal = await f.terminal(failed.task.id);
  assert.equal(terminal.status, "failed"); assert.match(terminal.errorSummary ?? "", /ENOTDIR|EEXIST/);
  assert.equal((await f.messages()).find(row => row.id === failed.messageId)?.reviewerCheckpoint?.status, "failed");
  const firstReviews = await f.reviews(); assert.equal(firstReviews.length, 1);
  await rm(parent); await mkdir(parent);
  const retried = await f.request(); assert.notEqual(retried.task.id, failed.task.id);
  assert.equal((await f.terminal(retried.task.id)).status, "completed");
  const feedback = await f.feedback(); assert.equal(feedback.length, 1); assert.equal(feedback[0]?.taskId, retried.task.id);
  const reviews = await f.reviews();
  // A new manual request deliberately creates a new audit. The failed
  // handoff's already persisted verdict remains intact as independent history.
  assert.equal(reviews.length, 2); assert.deepEqual(reviews.find(row => row.id === firstReviews[0]!.id), firstReviews[0]);
  assert.ok(feedback[0]!.reviewIds.every(id => id !== firstReviews[0]!.id && reviews.some(row => row.id === id)));
  await f.api.stop(); await f.api.start();
  assert.deepEqual(await f.feedback(), feedback);
  assert.equal((await f.tasks()).find(row => row.id === failed.task.id)?.status, "failed");
  assert.equal((await f.tasks()).find(row => row.id === retried.task.id)?.status, "completed");
});
