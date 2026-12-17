import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "swarm:required", "model:mock", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { ChatMessage, ReviewerAuditTask } from "@sciencediscovery/schema";
import { deepReviewFixture } from "./deep-review.fixture.js";
import { nativeArtifactFixture, waitFor } from "./native-artifact.fixture.js";
import { startRound2ApiProcess } from "./api-process.fixture.js";

test("R2-REV-003 actual API process crashes preserve automatic quiet deadlines and reuse a running Deep task's published checkpoint", { timeout: 220000 }, async context => {
  const automatic = await nativeArtifactFixture(context);
  const report = await automatic.publish("owned-restart-report.md");
  const queued = (await automatic.tasks()).find(row => row.artifactVersionIds.includes(report.version.id))!; assert.equal(queued.status, "queued");
  assert.ok(Date.parse(queued.notBefore!) - Date.now() > 50000);
  await automatic.api.stop();
  let processApi = await startRound2ApiProcess(automatic.api.root, "http://127.0.0.1:1", automatic.api.config);
  const taskPath = `/api/sessions/${automatic.sessionId}/reviewer-audit-tasks`;
  try {
    const reloaded = (await (await processApi.request(taskPath)).json() as ReviewerAuditTask[]).find(row => row.id === queued.id)!;
    assert.equal(reloaded.status, "queued"); assert.equal(reloaded.notBefore, queued.notBefore); assert.equal(reloaded.checkpointMessageId, queued.checkpointMessageId);
    const calls = automatic.modelRequests.length;
    await processApi.stop(); processApi = await startRound2ApiProcess(automatic.api.root, "http://127.0.0.1:1", automatic.api.config);
    const finished = (await waitFor(async () => await (await processApi.request(taskPath)).json() as ReviewerAuditTask[], rows => rows.some(row => row.id === queued.id && row.status === "completed"), 100000)).find(row => row.id === queued.id)!;
    assert.equal(finished.notBefore, queued.notBefore); assert.ok(Date.parse(finished.startedAt!) >= Date.parse(queued.notBefore!)); assert.equal(automatic.modelRequests.length, calls);
    const detail = await (await processApi.request(`/api/sessions/${automatic.sessionId}`)).json() as { messages: ChatMessage[] };
    assert.equal(detail.messages.filter(row => row.id === queued.checkpointMessageId).length, 1);
  } finally { await processApi.stop(); }
  const deep = await deepReviewFixture(context);
  await deep.api.stop(); deep.modelControl.holdSemantic = true;
  processApi = await startRound2ApiProcess(deep.api.root, "http://127.0.0.1:1", deep.api.config);
  try {
    const messageId = randomUUID();
    const response = await processApi.request(`/api/sessions/${deep.session.id}/reviewer-specialist/review`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messageId }) });
    assert.equal(response.status, 202); const { task } = await response.json() as { task: ReviewerAuditTask };
    await waitFor(async () => deep.pending.filter(row => row.semantic).length, value => value > 0);
    const readTasks = async () => await (await processApi.request(`/api/sessions/${deep.session.id}/reviewer-audit-tasks`)).json() as ReviewerAuditTask[];
    const running = (await readTasks()).find(row => row.id === task.id)!; assert.equal(running.status, "running"); assert.ok(running.checkpointPublishedAt);
    const before = await (await processApi.request(`/api/sessions/${deep.session.id}`)).json() as { messages: ChatMessage[] };
    assert.equal(before.messages.filter(row => row.id === running.checkpointMessageId).length, 1);
    const oldPid = processApi.pid; await processApi.stop(); deep.modelControl.holdSemantic = false;
    processApi = await startRound2ApiProcess(deep.api.root, "http://127.0.0.1:1", deep.api.config); assert.notEqual(processApi.pid, oldPid);
    const completed = (await waitFor(readTasks, rows => rows.some(row => row.id === task.id && row.status === "completed"), 30000)).find(row => row.id === task.id)!;
    assert.equal(completed.checkpointMessageId, running.checkpointMessageId); assert.equal(completed.checkpointPublishedAt, running.checkpointPublishedAt); assert.equal(completed.reviewIds?.length, 2);
    const detail = await (await processApi.request(`/api/sessions/${deep.session.id}`)).json() as { messages: ChatMessage[] };
    const checkpoints = detail.messages.filter(row => row.id === running.checkpointMessageId); assert.equal(checkpoints.length, 1); assert.equal(checkpoints[0]!.reviewerCheckpoint?.status, "completed");
    assert.ok(deep.modelCalls.filter(row => row.locatorIds.length).length >= 3, "the test permits a real restarted semantic request; no exactly-once inference");
  } finally { await processApi.stop(); }
});
