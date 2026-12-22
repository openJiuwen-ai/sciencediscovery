import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "agent:required", "model:mock", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import type { ChatMessage } from "@sciencediscovery/schema";
import { agentApiFixture } from "../../../test/helpers/agent-api-fixture.js";
import { deepReviewFixture } from "./deep-review.fixture.js";
const createAgentApi = (ctx: Parameters<typeof agentApiFixture>[0], overrides?: Parameters<typeof agentApiFixture>[2]) =>
  agentApiFixture(ctx, { model: "owned-review-model", token: "owned-review-token" }, overrides);

test("R2-CAPI-017 Deep missing credentials and real HTTP refusal retain diagnostic history and recover through an explicit new request", async context => {
  const f = await deepReviewFixture(context, { createApi: createAgentApi });
  const modelId = f.profile.id;
  const settingsBefore = await (await f.api.request(`/api/sessions/${f.session.id}/reviewer-specialist/settings`)).json();
  const updateModel = async (apiToken: string | null) => {
    const response = await f.api.json(`/api/models/${modelId}`, { name: f.profile.name, model: f.profile.model, baseUrl: f.profile.baseUrl, apiProtocol: f.profile.apiProtocol, apiVariant: f.profile.apiVariant, apiToken });
    assert.equal(response.status, 200, await response.text());
  };
  await updateModel(null);
  const missing = await f.review(); const failed = await f.settle(missing.task);
  assert.equal(failed.status, "failed", JSON.stringify(failed));
  assert.equal(failed.errorSummary, "The Session main Agent model is unavailable");
  assert.equal(f.modelCalls.filter(row => row.locatorIds.length).length, 0);
  assert.equal((await f.reviews()).length, 0);
  await updateModel("owned-review-token");
  f.modelControl.status = 503;
  const refused = await f.review(); const refusedResult = await f.settle(refused.task, 60_000);
  assert.ok(["completed", "failed"].includes(refusedResult.status), JSON.stringify(refusedResult));
  assert.ok(f.modelCalls.some(row => row.locatorIds.length > 0), "refusal reached the real semantic HTTP boundary");
  const unavailableReviews = await f.reviews();
  if (refusedResult.status === "completed") {
    assert.equal(unavailableReviews.length, 2);
    for (const review of unavailableReviews) {
      assert.equal(review.smartStatus, "inconclusive", JSON.stringify(review));
      assert.ok((review.sourceAssessments ?? []).every(row => row.assessment.assessment === "INCONCLUSIVE"));
      assert.ok(!JSON.stringify(review).includes('"assessment":"CONTRADICTED"'));
      assert.match(JSON.stringify(review), /unavailable|503|failed|incomplete/i);
    }
  }
  const detail = await (await f.api.request(`/api/sessions/${f.session.id}`)).json() as { messages: ChatMessage[] };
  assert.equal(detail.messages.find(row => row.id === missing.task.checkpointMessageId)?.reviewerCheckpoint?.status, "failed");
  f.modelControl.status = 200;
  const recovered = await f.review(); const recoveredResult = await f.settle(recovered.task);
  assert.equal(recoveredResult.status, "completed", JSON.stringify(recoveredResult));
  const restoredReviews = (await f.reviews()).filter(row => recoveredResult.reviewIds?.includes(row.id));
  assert.equal(restoredReviews.length, 2);
  assert.ok(restoredReviews.every(row => row.sourceAssessments?.every(source => source.assessment.assessment === "SUPPORTED")));
  assert.deepEqual(await (await f.api.request(`/api/sessions/${f.session.id}/reviewer-specialist/settings`)).json(), settingsBefore);
  assert.equal((await f.tasks()).find(row => row.id === missing.task.id)?.status, "failed");
  await f.api.stop(); await f.api.start();
  assert.equal((await f.tasks()).find(row => row.id === missing.task.id)?.status, "failed");
  assert.equal((await f.tasks()).find(row => row.id === recovered.task.id)?.status, "completed");
});
