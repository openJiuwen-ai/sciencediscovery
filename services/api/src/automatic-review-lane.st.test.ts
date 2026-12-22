import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "agent:required", "model:mock", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { ReviewerAuditTask } from "@sciencediscovery/schema";
import { agentApiFixture } from "../../../test/helpers/agent-api-fixture.js";
import { automaticDeepFixture } from "./automatic-deep.fixture.js";
const createAgentApi = (ctx: Parameters<typeof agentApiFixture>[0], overrides?: Parameters<typeof agentApiFixture>[2]) =>
  agentApiFixture(ctx, { model: "owned-review-model", token: "owned-review-token" }, overrides);
import { waitFor } from "./native-artifact.fixture.js";

test("R2-REV-001 an actual automatic Deep global lane holds B automatic work while B manual Deep reaches its own model and artifacts", { timeout: 240000 }, async context => {
  const f = await automaticDeepFixture(context, "deep", { createApi: createAgentApi });
  const a = await f.publish(f.session.id, "lane-owned-a.md");
  f.modelControl.holdSemanticVersionId = a.version.id;
  const b = await f.publish(f.otherId, "lane-owned-b.md");
  try {
    await waitFor(async () => f.pending.filter(row => row.semantic && !row.response.destroyed).length, count => count > 0, 150000);
    assert.equal((await f.allTasks(f.session.id)).find(row => row.id === a.task.id)?.status, "running");
    const remainingQuiet = Date.parse(b.task.notBefore!) - Date.now(); if (remainingQuiet > 0) await new Promise(done => setTimeout(done, remainingQuiet + 50));
    assert.equal((await f.allTasks(f.otherId)).find(row => row.id === b.task.id)?.status, "queued");
    const callsBeforeManual = f.semanticCalls().length;
    const request = await f.api.json(`/api/sessions/${f.otherId}/reviewer-specialist/review`, { messageId: randomUUID() }, "POST"); assert.equal(request.status, 202); const manual = (await request.json() as { task: ReviewerAuditTask }).task;
    const completed = (await waitFor(() => f.allTasks(f.otherId), rows => rows.some(row => row.id === manual.id && row.status === "completed"), 20000)).find(row => row.id === manual.id)!;
    assert.equal(completed.origin, "manual"); assert.ok(completed.artifactVersionIds.includes(b.version.id)); assert.ok(!completed.artifactVersionIds.includes(a.version.id));
    assert.equal(completed.reviewIds?.length, completed.artifactVersionIds.length);
    assert.ok(f.semanticCalls().length > callsBeforeManual, "B manual Deep reached the real semantic HTTP boundary while A is held");
    const reviews = await (await f.api.request(`/api/sessions/${f.otherId}/artifact-reviews`)).json() as Array<{ id: string; sessionId: string; artifactVersionId: string }>;
    assert.ok(completed.reviewIds!.every(id => reviews.some(row => row.id === id && row.sessionId === f.otherId && completed.artifactVersionIds.includes(row.artifactVersionId))));
    assert.equal((await f.allTasks(f.otherId)).find(row => row.id === b.task.id)?.status, "queued");
    f.modelControl.holdSemanticVersionId = ""; f.release(true);
    await waitFor(() => f.allTasks(f.session.id), rows => rows.some(row => row.id === a.task.id && row.status === "completed"), 20000);
    await waitFor(() => f.allTasks(f.otherId), rows => rows.some(row => row.id === b.task.id && row.status === "completed"), 30000);
    const tasksA = await f.allTasks(f.session.id), tasksB = await f.allTasks(f.otherId);
    await f.api.stop(); await f.api.start(); assert.deepEqual(await f.allTasks(f.session.id), tasksA); assert.deepEqual(await f.allTasks(f.otherId), tasksB);
  } finally { f.modelControl.holdSemanticVersionId = ""; f.release(true); }
});
