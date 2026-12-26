import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "agent:required", "model:mock", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import type { ChatMessage } from "@sciencediscovery/schema";
import { agentArtifactFixture } from "../../../test/helpers/agent-artifact-fixture.js";
import { waitFor } from "./native-artifact.fixture.js";

test("R2-CAPI-013 global disable skips queued automatic review at admission and reenabling can review the same unreviewed version", { timeout: 200000 }, async context => {
  const f = await agentArtifactFixture(context);
  const path = await f.upload("admission-input.md", "# Admission report\nOwned preliminary observation.\n");
  const published = await f.declare(path, "admission-report.md");
  const queued = (await f.tasks()).find(row => row.artifactVersionIds.includes(published.version.id))!; assert.ok(queued); assert.equal(queued.status, "queued");
  assert.equal((await f.api.json("/api/reviewer-specialist/settings", { enabled: false })).status, 200);
  // The source Run froze automaticReviewEnabled=true; live Session opt-out
  // cannot rewrite its admission policy. Global disable remains authoritative.
  assert.equal((await f.api.json(`/api/sessions/${f.sessionId}/reviewer-specialist/settings`, { level: "quick", automaticReviewEnabled: false })).status, 200);
  const calls = f.modelRequests.length;
  const skipped = (await waitFor(f.tasks, rows => rows.some(row => row.id === queued.id && row.status === "skipped"), 90000)).find(row => row.id === queued.id)!;
  assert.equal(skipped.skipReason, "specialist_disabled"); assert.equal(f.modelRequests.length, calls);
  const detail = await (await f.api.request(`/api/sessions/${f.sessionId}`)).json() as { messages: ChatMessage[] };
  const checkpoint = detail.messages.find(row => row.id === skipped.checkpointMessageId);
  assert.ok(checkpoint); assert.equal(checkpoint.reviewerCheckpoint?.status, "skipped"); assert.equal(checkpoint.reviewerCheckpoint?.skipReason, "specialist_disabled");
  assert.deepEqual(await f.feedback(), []);
  assert.equal((await f.api.json("/api/reviewer-specialist/settings", { enabled: true })).status, 200);
  assert.equal((await f.api.json(`/api/sessions/${f.sessionId}/reviewer-specialist/settings`, { level: "quick", automaticReviewEnabled: true })).status, 200);
  const redeclared = await f.declare(path, "admission-report.md"); assert.equal(redeclared.version.id, published.version.id);
  const finished = (await waitFor(f.tasks, rows => rows.some(row => row.id !== skipped.id && row.artifactVersionIds.includes(published.version.id) && row.status === "completed"), 90000)).find(row => row.id !== skipped.id && row.status === "completed")!;
  assert.notEqual(finished.id, skipped.id); assert.equal(finished.reviewLevel, "quick");
  assert.equal((await f.feedback()).filter(row => row.taskId === finished.id && row.status === "ready").length, 1);
  await f.api.stop(); await f.api.start();
  assert.equal((await f.tasks()).find(row => row.id === skipped.id)?.status, "skipped");
  assert.equal((await f.tasks()).find(row => row.id === finished.id)?.status, "completed");
});
