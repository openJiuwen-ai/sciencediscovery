import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "agent:required", "model:mock", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import type { SessionRun } from "@sciencediscovery/schema";
import { agentArtifactFixture } from "../../../test/helpers/agent-artifact-fixture.js";
import { waitFor } from "./native-artifact.fixture.js";

test("R2-CAPI-015 automatic feedback is read-only, survives a failed Lead turn and is consumed only by a successful new user task", { timeout: 130000 }, async context => {
  const f = await agentArtifactFixture(context);
  const published = await f.publish("feedback-report.md");
  const task = (await waitFor(f.tasks, rows => rows.some(row => row.artifactVersionIds.includes(published.version.id) && row.status === "completed"), 90000)).find(row => row.artifactVersionIds.includes(published.version.id))!;
  const feedback = await f.feedback(); assert.equal(feedback.length, 1); assert.equal(feedback[0]!.taskId, task.id); assert.equal(feedback[0]!.status, "ready");
  const runsBefore = await (await f.api.request(`/api/sessions/${f.sessionId}/runs`)).json() as SessionRun[];
  assert.equal(runsBefore.length, 1, "automatic review never wakes the Lead");
  f.control.fail = true;
  const failed = await f.start("First owned follow-up must retain delivery on failure.");
  assert.equal((await f.settle(failed)).status, "failed"); assert.equal((await f.feedback())[0]!.status, "ready");
  f.control.fail = false;
  const index = f.modelRequests.length;
  const success = await f.start("Second owned follow-up can use the diagnostic as data.");
  assert.equal((await f.settle(success)).status, "completed");
  const delivered = JSON.stringify(f.modelRequests.slice(index));
  assert.ok(delivered.includes(`Audit ${task.id}:`));
  assert.ok(delivered.includes("read-only diagnostic context"));
  assert.ok(delivered.includes("does not authorize file changes, tool calls, or other side effects"));
  assert.equal((await f.feedback())[0]!.status, "consumed");
  const nextIndex = f.modelRequests.length;
  const third = await f.start("Third independent task."); assert.equal((await f.settle(third)).status, "completed");
  const thirdRequests = f.modelRequests.slice(nextIndex);
  assert.ok(thirdRequests.length > 0);
  for (const request of thirdRequests) {
    const messages = (request.messages as Array<{ role: string; content: unknown }>) ?? [];
    const latestUser = messages.filter(message => message.role === "user").find(message => JSON.stringify(message.content).includes("Third independent task."));
    assert.ok(latestUser);
    assert.ok(!JSON.stringify(latestUser.content).includes(`Audit ${task.id}:`));
    assert.ok(!JSON.stringify(messages.filter(message => message.role === "system")).includes(`Audit ${task.id}:`));
  }
  assert.equal((await f.tasks()).length, 1);
  await f.api.stop(); await f.api.start(); assert.equal((await f.feedback())[0]!.status, "consumed");
});
