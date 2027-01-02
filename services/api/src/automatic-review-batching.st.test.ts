import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "agent:required", "model:mock", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import type { ArtifactReviewRun, ScientificArtifact, ScientificArtifactVersion } from "@sciencediscovery/schema";
import { SessionStore } from "./store.js";
import { agentArtifactFixture } from "../../../test/helpers/agent-artifact-fixture.js";
import { waitFor } from "./native-artifact.fixture.js";

test("R2-CAPI-018 actual Native declarations coalesce latest versions per source Run while a report published during review receives a later durable task", { timeout: 220000 }, async context => {
  const f = await agentArtifactFixture(context);
  const first = await f.upload("batch-input-a1.md", "# First report A\nOwned preliminary observation one.\n");
  const second = await f.upload("batch-input-a2.md", "# Latest report A\nOwned preliminary observation two.\n");
  const third = await f.upload("batch-input-b.md", "# Report B\nAn independent owned observation.\n");
  f.planned.push(
    { name: "declare_artifact", arguments: { path: first, name: "batch-report-a.md", force_new_version: true }, discover: true },
    { name: "declare_artifact", arguments: { path: second, name: "batch-report-a.md", force_new_version: true }, discover: true },
    { name: "declare_artifact", arguments: { path: third, name: "batch-report-b.md", force_new_version: true }, discover: true },
    { name: "declare_artifact", arguments: { path: second, name: "batch-report-a.md" }, discover: true },
  );
  const sourceRun = await f.start("Publish the prepared two report versions and the independent report; repeat the latest declaration."); assert.equal((await f.settle(sourceRun)).status, "completed"); assert.equal(f.planned.length, 0);
  const artifacts = await (await f.api.request(`/api/sessions/${f.sessionId}/artifacts`)).json() as ScientificArtifact[];
  const a = artifacts.find(row => row.logicalName === "batch-report-a.md")!, b = artifacts.find(row => row.logicalName === "batch-report-b.md")!; assert.ok(a); assert.ok(b);
  const versions = async (id: string) => await (await f.api.request(`/api/sessions/${f.sessionId}/artifacts/${id}/versions`)).json() as ScientificArtifactVersion[];
  const aVersions = await versions(a.id); assert.equal(aVersions.length, 2); const latestA = aVersions.at(-1)!; const bVersion = (await versions(b.id)).at(-1)!;
  const initial = await f.tasks(); const task = initial.find(row => row.sourceRunId === sourceRun.id)!; assert.ok(task); assert.equal(initial.length, 1); assert.equal(task.status, "queued");
  assert.deepEqual(task.artifactVersionIds.slice().sort(), [latestA.id, bVersion.id].sort()); assert.ok(!task.artifactVersionIds.includes(aVersions[0]!.id));
  const other = await f.publish("batch-independent-source.md");
  const otherTask = (await f.tasks()).find(row => row.sourceRunId === other.run.id)!; assert.ok(otherTask); assert.notEqual(otherTask.id, task.id); assert.deepEqual(otherTask.artifactVersionIds, [other.version.id]);
  const original = SessionStore.prototype.appendArtifactReview;
  let arrived = false; let release!: () => void; const held = new Promise<void>(done => { release = done; });
  SessionStore.prototype.appendArtifactReview = async function(review) {
    if (review.artifactVersionId === latestA.id && !arrived) { arrived = true; await held; }
    return original.call(this, review);
  };
  context.after(() => { release(); SessionStore.prototype.appendArtifactReview = original; });
  try {
    await waitFor(async () => arrived, Boolean, 90000);
    const running = (await f.tasks()).find(row => row.id === task.id)!; assert.equal(running.status, "running"); assert.deepEqual(running.artifactVersionIds, task.artifactVersionIds);
    const late = await f.publish("batch-report-a.md", "# Later report A\nA third owned version published while review is running.\n"); assert.equal(late.artifact.id, a.id); assert.equal(late.version.version, 3);
    const lateTask = (await f.tasks()).find(row => row.sourceRunId === late.run.id)!; assert.ok(lateTask); assert.notEqual(lateTask.id, task.id); assert.equal(lateTask.status, "queued"); assert.deepEqual(lateTask.artifactVersionIds, [late.version.id]);
    assert.deepEqual((await f.tasks()).find(row => row.id === task.id)?.artifactVersionIds, task.artifactVersionIds, "inflight input is immutable");
    release();
    const completed = await waitFor(f.tasks, rows => [task.id, otherTask.id, lateTask.id].every(id => rows.some(row => row.id === id && row.status === "completed")), 100000);
    assert.equal(completed.length, 3);
    const reviews = await (await f.api.request(`/api/sessions/${f.sessionId}/artifact-reviews`)).json() as ArtifactReviewRun[];
    for (const expected of [task, otherTask, lateTask]) {
      const terminal = completed.find(row => row.id === expected.id)!;
      assert.deepEqual(reviews.filter(row => terminal.reviewIds?.includes(row.id)).map(row => row.artifactVersionId).sort(), expected.artifactVersionIds.slice().sort());
      const feedback = (await f.feedback()).filter(row => row.taskId === expected.id); assert.equal(feedback.length, 1); assert.deepEqual(feedback[0]!.reviewIds.slice().sort(), terminal.reviewIds!.slice().sort());
    }
    await f.api.stop(); await f.api.start(); assert.deepEqual(await f.tasks(), completed);
  } finally { release(); SessionStore.prototype.appendArtifactReview = original; }
});
