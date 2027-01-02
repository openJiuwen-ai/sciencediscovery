import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "agent:required", "model:mock", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ChatMessage } from "@sciencediscovery/schema";
import { agentArtifactFixture } from "../../../test/helpers/agent-artifact-fixture.js";
import { waitFor } from "./native-artifact.fixture.js";

test("R2-REV-002 actual automatic review fails coherently on feedback disk failure and reregistering that same version after repair can complete", { timeout: 210000 }, async context => {
  const f = await agentArtifactFixture(context);
  const source = await f.upload("feedback-fault-input.md", "# Owned failure recovery report\nA preliminary observation.\n");
  const published = await f.declare(source, "feedback-fault-report.md");
  const queued = (await f.tasks()).find(row => row.artifactVersionIds.includes(published.version.id))!; assert.ok(queued); assert.equal(queued.status, "queued");
  const parent = join(f.api.root, "review-feedback");
  await rm(parent, { recursive: true, force: true }); await writeFile(parent, "OWNED_FEEDBACK_WRITE_FAILURE");
  const failed = (await waitFor(f.tasks, rows => rows.some(row => row.id === queued.id && row.status === "failed"), 90000)).find(row => row.id === queued.id)!;
  assert.match(failed.errorSummary ?? "", /ENOTDIR|EEXIST/); assert.equal(await readFile(parent, "utf8"), "OWNED_FEEDBACK_WRITE_FAILURE");
  // The coordinator persists the failed task before updating its transcript checkpoint.
  await waitFor(async () => {
    const response = await f.api.request(`/api/sessions/${f.sessionId}`);
    assert.equal(response.status, 200);
    const detail = await response.json() as { messages: ChatMessage[] };
    return detail.messages.find(row => row.id === queued.checkpointMessageId)?.reviewerCheckpoint?.status;
  }, status => status === "failed");
  await rm(parent); await mkdir(parent);
  assert.deepEqual(await f.feedback(), []);
  const same = await f.declare(source, "feedback-fault-report.md"); assert.equal(same.version.id, published.version.id);
  const retried = (await f.tasks()).find(row => row.id !== failed.id && row.artifactVersionIds.includes(published.version.id))!; assert.ok(retried); assert.equal(retried.status, "queued");
  const completed = (await waitFor(f.tasks, rows => rows.some(row => row.id === retried.id && row.status === "completed"), 90000)).find(row => row.id === retried.id)!;
  assert.equal(completed.artifactVersionIds[0], published.version.id);
  const feedback = await f.feedback(); assert.equal(feedback.length, 1); assert.equal(feedback[0]!.taskId, retried.id); assert.equal(feedback[0]!.status, "ready"); assert.deepEqual(feedback[0]!.reviewIds, completed.reviewIds);
  const tasks = await f.tasks(); assert.equal(tasks.find(row => row.id === failed.id)?.status, "failed");
  await f.api.stop(); await f.api.start(); assert.deepEqual(await f.tasks(), tasks); assert.deepEqual(await f.feedback(), feedback);
});
