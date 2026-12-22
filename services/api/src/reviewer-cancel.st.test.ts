import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "agent:required", "model:mock", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { CasStore } from "@sciencediscovery/cas";
import type { ChatMessage, ReviewerAuditTask, SessionRun } from "@sciencediscovery/schema";
import { SessionStore } from "./store.js";
import { agentApiFixture } from "../../../test/helpers/agent-api-fixture.js";
import { deepReviewFixture } from "./deep-review.fixture.js";
const createAgentApi = (ctx: Parameters<typeof agentApiFixture>[0], overrides?: Parameters<typeof agentApiFixture>[2]) =>
  agentApiFixture(ctx, { model: "owned-review-model", token: "owned-review-token" }, overrides);

test("R2-CAPI-011 cancelling active and queued Reviewer work aborts its HTTP request while Lead and another Session complete", async context => {
  const f = await deepReviewFixture(context, { createApi: createAgentApi });
  await f.api.stop();
  const store = new SessionStore(f.api.root); await store.load();
  const other = await store.createSession(f.project.id, "unaffected review", {}, {}, { allowUnconfiguredModel: true });
  await store.updateSessionReviewerSpecialistSettings(other.id, { level: "quick", automaticReviewEnabled: false });
  await store.createArtifactVersion({ sessionId: other.id, logicalName: "other-report.md", kind: "markdown", mediaType: "text/markdown", origin: "llm_declared", content: await new CasStore(f.api.root).put("# Independent report\nAn owned preliminary observation.\n") });
  store.close(); await f.api.start();
  const wait = async (predicate: () => Promise<boolean>, label: string) => {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) { if (await predicate()) { return; } await new Promise(done => setTimeout(done, 30)); }
    throw new Error(`Timeout: ${label}; tasks=${JSON.stringify(await f.tasks())}; reviews=${JSON.stringify(await f.reviews())}; modelCalls=${JSON.stringify(f.modelCalls.map(row => ({ locators: row.locatorIds, stream: row.body.stream })))}`);
  };
  f.modelControl.holdLead = true; f.modelControl.holdSemantic = true;
  const started = await f.api.json(`/api/sessions/${f.session.id}/runs`, { content: "Hold this independent main Agent task." }, "POST");
  assert.equal(started.status, 201); const lead = await started.json() as SessionRun;
  await wait(async () => f.pending.some(row => !row.semantic), "actual Lead HTTP started");
  const active = await f.review();
  await wait(async () => f.pending.some(row => row.semantic), "actual Reviewer HTTP started");
  const queued = await f.review();
  assert.equal((await f.tasks()).find(row => row.id === queued.task.id)?.status, "queued");
  const otherResponse = await f.api.json(`/api/sessions/${other.id}/reviewer-specialist/review`, { messageId: randomUUID() }, "POST");
  assert.equal(otherResponse.status, 202); const otherTask = (await otherResponse.json() as { task: ReviewerAuditTask }).task;
  const cancel = await f.api.json(`/api/sessions/${f.session.id}/reviewer-specialist/cancel`, {}, "POST");
  assert.equal(cancel.status, 200, await cancel.clone().text());
  await wait(async () => f.modelControl.abortedSemantic > 0, "Reviewer HTTP abort propagated");
  assert.equal((await f.settle(active.task)).status, "cancelled");
  assert.equal((await f.settle(queued.task)).status, "cancelled");
  const stillActive = await (await f.api.request(`/api/sessions/${f.session.id}/runs/${lead.id}`)).json() as SessionRun;
  assert.ok(["queued", "running"].includes(stillActive.status), JSON.stringify(stillActive));
  f.release(true); // A late provider result cannot complete cancelled work.
  f.modelControl.holdLead = false; f.release(false);
  await wait(async () => (await (await f.api.request(`/api/sessions/${f.session.id}/runs/${lead.id}`)).json() as SessionRun).status === "completed", "same Lead completes");
  await wait(async () => (await (await f.api.request(`/api/sessions/${other.id}/reviewer-audit-tasks`)).json() as ReviewerAuditTask[]).some(row => row.id === otherTask.id && row.status === "completed"), "other Session review completes");
  assert.deepEqual(await f.reviews(), []);
  assert.deepEqual(await (await f.api.request(`/api/sessions/${f.session.id}/review-feedback`)).json(), []);
  const detail = await (await f.api.request(`/api/sessions/${f.session.id}`)).json() as { messages: ChatMessage[] };
  assert.equal(detail.messages.find(row => row.id === active.task.checkpointMessageId)?.reviewerCheckpoint?.status, "failed");
  assert.match(detail.messages.find(row => row.id === active.task.checkpointMessageId)?.content ?? "", /cancel/i);
  const repeated = await f.api.json(`/api/sessions/${f.session.id}/reviewer-specialist/cancel`, {}, "POST");
  assert.equal(repeated.status, 409);
  await f.api.stop(); await f.api.start();
  for (const original of [active.task, queued.task]) assert.equal((await f.tasks()).find(row => row.id === original.id)?.status, "cancelled");
  assert.deepEqual(await f.reviews(), []);
});
