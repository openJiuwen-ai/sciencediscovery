import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "agent:required", "model:mock", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { agentApiFixture } from "../../../test/helpers/agent-api-fixture.js";
import { deepReviewFixture } from "./deep-review.fixture.js";
const createAgentApi = (ctx: Parameters<typeof agentApiFixture>[0], overrides?: Parameters<typeof agentApiFixture>[2]) =>
  agentApiFixture(ctx, { model: "owned-review-model", token: "owned-review-token" }, overrides);
import type { ChatMessage } from "@sciencediscovery/schema";

test("R2-CAPI-010 Deep counterpart: two latest reports, same-message retry and real HTTP model results survive API reopen", async context => {
  const f = await deepReviewFixture(context, { createApi: createAgentApi });
  const { task, messageId } = await f.review();
  assert.deepEqual(task.artifactVersionIds.sort(), [f.versions[1]!.version.id, f.versions[3]!.version.id].sort());
  const terminal = await f.settle(task); assert.equal(terminal.status, "completed", JSON.stringify(terminal));
  const reviews = await f.reviews(); assert.equal(reviews.length, 2);
  assert.ok(f.modelCalls.filter(call => call.locatorIds.length > 0).length >= 2, "each report reached the actual model HTTP boundary with issued evidence");
  assert.ok(f.modelCalls.every(call => call.authorization === "Bearer owned-review-token"));
  const calls = f.modelCalls.length; const retried = await f.review(messageId); assert.equal(retried.task.id, task.id);
  assert.deepEqual(await f.reviews(), reviews); assert.equal(f.modelCalls.length, calls);
  await f.api.stop(); await f.api.start(); assert.deepEqual(await f.reviews(), reviews);
  assert.equal((await f.tasks()).filter(row => row.id === task.id).length, 1);
});

test("R2-SVC-021 completed supported Deep claims and exact reuse drop the Quick source gap from persisted review and feedback", async context => {
  const f = await deepReviewFixture(context, { graph: true, completeDeliverables: true, createApi: createAgentApi });
  const first = await f.review(); assert.equal((await f.settle(first.task)).status, "completed");
  const reviews = await f.reviews(); assert.equal(reviews.length, 2);
  for (const review of reviews) {
    assert.equal(review.smartStatus, "completed"); assert.deepEqual(review.findings, []);
    assert.ok(review.sourceAssessments?.length); assert.ok(review.sourceAssessments.every(row => row.assessment.assessment === "SUPPORTED"));
    assert.ok(!review.notChecked?.some(row => row.check === "claim_support"), JSON.stringify(review.notChecked));
    assert.equal(review.notChecked?.length ?? 0, 0, "the fixture declares and publishes all required deliverables");
  }
  const detail = await (await f.api.request(`/api/sessions/${f.session.id}`)).json() as { messages: ChatMessage[] };
  const checkpoint = detail.messages.find(row => row.id === first.messageId); assert.equal(checkpoint?.reviewerCheckpoint?.status, "completed"); assert.ok(!checkpoint?.content.includes("SCOPE_LIMITED"));
  const calls = f.modelCalls.length; const reused = await f.review(); assert.equal((await f.settle(reused.task)).status, "completed");
  assert.equal(f.modelCalls.length, calls, "exact reuse does not ask the model again");
  const after = await f.reviews(); assert.equal(after.length, 4);
  for (const review of after) assert.ok(!review.notChecked?.some(row => row.check === "claim_support"));
  assert.equal(after.filter(row => row.reusedFromReviewId && reviews.some(original => original.id === row.reusedFromReviewId)).length, 2);
  await f.api.stop(); await f.api.start(); assert.deepEqual(await f.reviews(), after);
});

test("R2-CAPI-016 Deep uses matching recorded Paper CAS evidence while connectors are offline and ignores mutable replacement text", async context => {
  const marker = "MUTABLE_OWNED_REPLACEMENT_MUST_NOT_ENTER_REVIEW";
  const f = await deepReviewFixture(context, { mutateLiveText: marker, createApi: createAgentApi });
  const { task } = await f.review(); assert.equal((await f.settle(task)).status, "completed");
  assert.ok(f.modelCalls.length >= 2); assert.ok(f.modelCalls.every(call => !JSON.stringify(call.body).includes(marker)));
  const reviews = await f.reviews(); assert.equal(reviews.length, 2);
  for (const review of reviews) {
    assert.ok(review.sourceAssessments?.some(row => row.assessment.assessment === "SUPPORTED"));
    assert.ok(JSON.stringify(review.sourceAssessments).includes("prospective enrollment"));
  }
  await f.api.stop(); await f.api.start(); assert.deepEqual(await f.reviews(), reviews);
});
