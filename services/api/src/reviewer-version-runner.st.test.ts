// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { ArtifactReviewRun } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { agentApiFixture } from "../../../test/helpers/agent-api-fixture.js";
import { runnerReviewFixture } from "./runner-review.fixture.js";
const createAgentApi = (ctx: Parameters<typeof agentApiFixture>[0], overrides?: Parameters<typeof agentApiFixture>[2]) =>
  agentApiFixture(ctx, { model: "owned-review-model", token: "owned-review-token" }, overrides);
const { test } = createTest(import.meta.url, { tags: ["category:st", "agent:required", "model:mock", "os:linux", "arch:amd64", "arch:arm64", "sandbox:bubblewrap"] });

test("R2-CAPI-014 actual Runner report publication preserves historical verdicts while only its own new version becomes current across API reopen", { timeout: 180_000 }, async context => {
  const f = await runnerReviewFixture(context, { createApi: createAgentApi }); await f.configure(f.sessionId, "quick");
  const first = await f.publish("report.md", "# Original report\nA preliminary observation is recorded for follow-up.\n");
  const task1 = await f.review(), original = (await f.reviews()).find(item => item.artifactVersionId === first.version.id); assert.ok(original);
  assert.equal(original.stale, undefined); assert.deepEqual(task1.reviewIds, [original.id]);
  const feedback1 = (await f.feedback()).find(item => item.taskId === task1.id); assert.ok(feedback1); assert.deepEqual(feedback1.reviewIds, [original.id]);
  const reviewPath = resolve(f.api.root, "artifact-reviews", `${f.sessionId}.json`), durableBefore = await readFile(reviewPath, "utf8");
  await f.publish("other-report.md", "# Other report\nAn unrelated preliminary observation.\n");
  const otherLatest = await f.publish("other-report.md", "# Other revised report\nAn unrelated observation has changed.\n");
  assert.deepEqual(await f.reviews(), [original], "unrelated publication does not mark this report historical");
  await f.publish("helper.py", "print('owned source helper')\n");
  const foreignResponse = await f.api.json(`/api/projects/${f.project.id}/sessions`, { title: "owned foreign review Session" }, "POST"); assert.equal(foreignResponse.status, 201);
  const foreignSession = (await foreignResponse.json() as { id: string }).id; await f.configure(foreignSession, "quick");
  const foreign = await f.publish("foreign-report.md", "# Foreign report\nThis report belongs to an independent Session.\n", { sessionId: foreignSession });
  const foreignTask = await f.review(foreignSession); assert.deepEqual(foreignTask.artifactVersionIds, [foreign.version.id]);
  const foreignReviews = await f.reviews(foreignSession); assert.equal(foreignReviews.length, 1); assert.equal(foreignReviews[0]!.artifactVersionId, foreign.version.id);
  assert.deepEqual(await f.reviews(), [original]); assert.equal(await readFile(reviewPath, "utf8"), durableBefore);
  const second = await f.publish("report.md", "# Revised report\nA later observation updates this report's conclusion.\n");
  assert.equal(second.artifact.id, first.artifact.id); assert.equal(second.version.version, first.version.version + 1);
  const historical = (await f.reviews()).find(item => item.id === original.id)!;
  assert.equal(historical.stale, true); assert.equal(historical.staleSinceVersionId, second.version.id);
  const { stale, staleSinceVersionId, ...unmodified } = historical; assert.deepEqual(unmodified, original);
  assert.equal(await readFile(reviewPath, "utf8"), durableBefore, "staleness is computed without rewriting the persisted verdict");
  await f.api.stop(); await f.api.start(); assert.deepEqual((await f.reviews()).find(item => item.id === original.id), historical);
  const task2 = await f.review(); assert.deepEqual(task2.artifactVersionIds.slice().sort(), [second.version.id, otherLatest.version.id].sort());
  const after = await f.reviews(); assert.equal(after.length, 3);
  const current = after.find(item => item.artifactVersionId === second.version.id); assert.ok(current); assert.equal(current.stale, undefined);
  assert.equal(current.artifactId, original.artifactId); assert.notEqual(current.id, original.id); assert.ok(task2.reviewIds.includes(current.id));
  assert.ok(!task2.reviewIds.includes(original.id)); assert.deepEqual(after.find(item => item.id === original.id), historical);
  assert.ok(!after.some(item => item.artifactVersionId === foreign.version.id));
  assert.ok(after.every(item => [first.artifact.id, otherLatest.artifact.id].includes(item.artifactId)), "only qualifying report artifacts in this Session are exposed");
  const feedback2 = (await f.feedback()).find(item => item.taskId === task2.id); assert.ok(feedback2); assert.deepEqual(feedback2.reviewIds.slice().sort(), task2.reviewIds.slice().sort());
  const feedbackAfter = (await f.feedback()).find(item => item.id === feedback1.id); assert.ok(feedbackAfter);
  // Subsequent real generation runs consume ready feedback. Consumption does
  // not retarget the receipt to the new review or rewrite its original result.
  assert.equal(feedbackAfter.status, "consumed"); assert.ok(feedbackAfter.consumedAt);
  const { status: consumedStatus, consumedAt, delivery: consumedDelivery, ...stableFeedback } = feedbackAfter;
  const { status: originalStatus, consumedAt: originalConsumedAt, delivery: originalDelivery, ...originalFeedback } = feedback1;
  assert.deepEqual(stableFeedback, originalFeedback);
  assert.equal(originalDelivery?.status, "deferred");
  assert.equal(originalDelivery?.reason, "run_not_live");
  assert.equal(consumedDelivery?.status, "injected");
  assert.equal(consumedDelivery?.reason, "run_start");
  assert.equal(typeof consumedDelivery?.runId, "string");
  const durableAfter = JSON.parse(await readFile(reviewPath, "utf8")) as ArtifactReviewRun[];
  assert.deepEqual(durableAfter.find(item => item.id === original.id), original);
  await f.api.stop(); await f.api.start(); assert.deepEqual(await f.reviews(), after);
  assert.deepEqual((await f.tasks()).find(item => item.id === task1.id)?.reviewIds, [original.id]);
  assert.deepEqual((await f.tasks()).find(item => item.id === task2.id)?.reviewIds, task2.reviewIds);
  assert.deepEqual((await f.feedback()).find(item => item.id === feedback1.id), feedbackAfter);
});
