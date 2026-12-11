// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import type { ArtifactReviewRun, ReviewerAuditTask, ReviewFeedback, ScientificArtifact, ScientificArtifactVersion, SessionDetail } from "../../packages/schema/src/index.js";
import { nativeArtifactFixture, waitFor } from "../../services/api/src/native-artifact.fixture.js";
import { createTest } from "../support/tagged/compat.mjs";
import { verifySwarmRuntime } from "./swarm-runtime.fixture.js";

const { test, before } = createTest(import.meta.url, {
  tags: ["category:st", "tier:l2", "os:linux", "arch:amd64", "arch:arm64", "model:mock", "swarm:required", "status:external", "fixture:sdk"],
});
before(verifySwarmRuntime);

async function json<T>(response: Response, status = 200): Promise<T> {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

const note = "# Owned measurement\nThe calibrated instrument recorded the same reference on all three observations.\n";

async function setup(t: TestContext) {
  const f = await nativeArtifactFixture(t);
  const path = `/api/sessions/${f.sessionId}`;
  const settings = async (level: "quick" | "deep", automaticReviewEnabled: boolean) =>
    json(await f.api.json(`${path}/reviewer-specialist/settings`, { level, automaticReviewEnabled }));
  const audits = async () => json<ReviewerAuditTask[]>(await f.api.request(`${path}/reviewer-audit-tasks`));
  const reviews = async () => json<ArtifactReviewRun[]>(await f.api.request(`${path}/artifact-reviews`));
  const feedback = async () => json<ReviewFeedback[]>(await f.api.request(`${path}/review-feedback`));
  const detail = async () => json<SessionDetail>(await f.api.request(path));
  const uploadedReport = async () => {
    const artifacts = await json<ScientificArtifact[]>(await f.api.request(`${path}/artifacts`));
    const uploads = artifacts.filter(row => row.origin === "user_upload");
    assert.equal(uploads.length, 1);
    const versions = await json<ScientificArtifactVersion[]>(await f.api.request(`${path}/artifacts/${uploads[0]!.id}/versions`));
    assert.equal(versions.length, 1);
    return versions[0]!;
  };
  const auditFor = async (version: string) => {
    const tasks = await waitFor(audits, rows => rows.some(row => row.artifactVersionIds.includes(version)));
    return tasks.find(row => row.artifactVersionIds.includes(version))!;
  };
  const terminal = async (id: string, timeout = 20_000) => waitFor(async () => (await audits()).find(row => row.id === id),
    row => row !== undefined && !["queued", "running"].includes(row.status), timeout);
  const request = (messageId = randomUUID(), session = f.sessionId) =>
    f.api.json(`/api/sessions/${session}/reviewer-specialist/review`, { messageId }, "POST");
  const cancel = () => f.api.json(`${path}/reviewer-specialist/cancel`, {}, "POST");
  return { ...f, auditFor, audits, cancel, detail, feedback, request, reviews, settings, terminal, uploadedReport };
}

test("a manual audit can review an actual Swarm report while its automatic audit is still in the quiet window", async t => {
  const f = await setup(t);
  const published = await f.publish("paired-review.md", note);
  const automatic = await f.auditFor(published.version.id);
  assert.equal(automatic.origin, "artifact_registered");
  assert.equal(automatic.sourceRunId, published.run.id);
  assert.deepEqual(automatic.artifactVersionIds, [published.version.id]);
  assert.equal(published.version.content.hash, createHash("sha256").update(note).digest("hex"));
  const uploaded = await f.uploadedReport();
  const messageId = randomUUID();
  const { task: manual } = await json<{ task: ReviewerAuditTask }>(await f.request(messageId), 202);
  assert.equal((await f.terminal(manual.id))?.status, "completed");
  assert.equal((await f.audits()).find(row => row.id === automatic.id)?.status, "queued");
  assert.deepEqual(new Set((await f.reviews()).map(row => row.artifactVersionId)), new Set([uploaded.id, published.version.id]));
  assert.deepEqual((await f.feedback()).map(row => row.taskId), [manual.id]);
  const messages = (await f.detail()).messages;
  assert.equal(messages.find(row => row.id === messageId)?.reviewerCheckpoint?.status, "completed");
  assert.ok(messages.every(row => row.id !== automatic.checkpointMessageId));
});

test("cancelling a queued review leaves the completed Swarm publication and its next conversation turn intact", async t => {
  const f = await setup(t);
  const published = await f.publish("keep-cancelled-review.md", note);
  const original = await f.settle(published.run);
  const task = await f.auditFor(published.version.id);
  assert.equal(task.status, "queued");
  await json(await f.cancel());
  assert.equal((await f.cancel()).status, 409);
  const durable = await f.terminal(task.id);
  assert.equal(durable?.status, "cancelled");
  assert.deepEqual(await f.reviews(), []);
  assert.deepEqual(await f.feedback(), []);
  await f.api.stop();
  await f.api.start();
  assert.equal((await f.terminal(task.id))?.status, "cancelled");
  const next = await f.settle(await f.start("Continue the calibration after opting out of the queued review."));
  assert.equal(next.status, "completed");
  assert.ok(original.assistantMessageId && next.assistantMessageId);
  const messages = (await f.detail()).messages;
  assert.ok(messages.some(row => row.id === original.assistantMessageId));
  assert.ok(messages.some(row => row.id === next.assistantMessageId));
  const artifactBytes = await f.api.request(`/api/sessions/${f.sessionId}/artifact-versions/${published.version.id}/content`);
  assert.equal(artifactBytes.status, 200);
  assert.equal(await artifactBytes.text(), note);
});

test("with automatic review off, a manual audit reviews both the uploaded source and the actual Swarm publication", async t => {
  const f = await setup(t);
  await f.settings("quick", false);
  const original = await f.publish("user-selected-review.md", note);
  const uploaded = await f.uploadedReport();
  assert.deepEqual(await f.audits(), []);
  assert.deepEqual(await f.feedback(), []);
  const { task } = await json<{ task: ReviewerAuditTask }>(await f.request(), 202);
  assert.equal(task.origin, "manual");
  assert.deepEqual(task.artifactVersionIds, [uploaded.id, original.version.id]);
  assert.equal((await f.terminal(task.id))?.status, "completed");
  assert.deepEqual((await f.audits()).map(row => row.origin), ["manual"]);
  assert.deepEqual(new Set((await f.reviews()).map(row => row.artifactVersionId)), new Set(task.artifactVersionIds));
  assert.equal((await f.feedback())[0]?.policy, "record");
});

test("a sibling session cannot pick up an actual Swarm report in another session's manual audit", async t => {
  const f = await setup(t);
  const published = await f.publish("owner-only-review.md", note);
  const uploaded = await f.uploadedReport();
  const sibling = await json<{ id: string }>(await f.api.json(`/api/projects/${f.project.id}/sessions`, { title: "Sibling with no report" }, "POST"), 201);
  const rejected = await json<{ error: string }>(await f.request(randomUUID(), sibling.id), 400);
  assert.match(rejected.error, /No report artifacts to review/u);
  assert.deepEqual(await json(await f.api.request(`/api/sessions/${sibling.id}/reviewer-audit-tasks`)), []);
  const { task } = await json<{ task: ReviewerAuditTask }>(await f.request(), 202);
  assert.deepEqual(task.artifactVersionIds, [uploaded.id, published.version.id]);
  assert.equal((await f.terminal(task.id))?.status, "completed");
  const reviews = await f.reviews();
  assert.deepEqual(new Set(reviews.map(row => row.artifactVersionId)), new Set(task.artifactVersionIds));
  assert.ok(reviews.every(row => row.sessionId === f.sessionId));
});

test("an old automatic audit of a superseded Swarm report stays historical while the current version receives its own verdict", { timeout: 120_000 }, async t => {
  const f = await setup(t);
  const first = await f.publish("revised-review.md", note);
  const original = await f.auditFor(first.version.id);
  const path = await f.upload("revised-review-input.md", `${note}The later check recorded a confirmed correction.\n`);
  f.planned.push({ id: "owned-revise-auditable-report", name: "declare_artifact", arguments: {
    path, artifact_id: first.artifact.id, base_version_id: first.version.id,
  } });
  const run = await f.settle(await f.start("Publish the corrected calibration as a new version of the same report."));
  assert.equal(run.status, "completed");
  const versions = await json<Array<{ id: string; version: number }>>(await f.api.request(`/api/sessions/${f.sessionId}/artifacts/${first.artifact.id}/versions`));
  const next = versions.find(row => row.version === first.version.version + 1);
  assert.ok(next);
  const current = await f.auditFor(next.id);
  assert.notEqual(current.id, original.id);
  assert.equal(current.sourceRunId, run.id);
  const superseded = await f.terminal(original.id, 90_000);
  assert.equal(superseded?.status, "superseded");
  assert.equal((await f.terminal(current.id, 20_000))?.status, "completed");
  assert.deepEqual((await f.reviews()).map(row => row.artifactVersionId), [next.id]);
  assert.deepEqual((await f.feedback()).map(row => row.taskId), [current.id]);
});
