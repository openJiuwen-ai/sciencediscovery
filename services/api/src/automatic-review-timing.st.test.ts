import { requireValue } from "../../../test/helpers/st-assertions.js";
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

test("R2-CAPI-019 real Lead activity yields to Quick after quiet, defers Deep until idle, and preserves the production Deep cooldown", { timeout: 270000 }, async context => {
  const f = await automaticDeepFixture(context, "quick", { createApi: createAgentApi });
  try {
    const deep = await f.publish(f.session.id, "quiet-owned-deep.md", true);
    const quick = await f.publish(f.otherId, "quiet-owned-quick.md", true);
    await waitFor(async () => f.pending.filter(row => !row.semantic && !row.response.destroyed && !row.response.writableEnded).length, count => count === 2);
    assert.ok(Date.parse(deep.task.notBefore!) - Date.parse(deep.task.createdAt) >= 119000);
    assert.ok(Date.parse(quick.task.notBefore!) - Date.parse(quick.task.createdAt) >= 59000);
    assert.equal(f.semanticCalls().length, 0);
    for (const [sessionId, taskId] of [[f.session.id, deep.task.id], [f.otherId, quick.task.id]]) assert.equal((await f.allTasks(requireValue(sessionId, "sessionId"))).find(row => row.id === taskId)?.status, "queued");
    // A user-requested local review runs immediately, before automatic quiet.
    const manualResponse = await f.api.json(`/api/sessions/${f.otherId}/reviewer-specialist/review`, { messageId: randomUUID() }, "POST"); assert.equal(manualResponse.status, 202); const manual = (await manualResponse.json() as { task: ReviewerAuditTask }).task;
    const manualDone = (await waitFor(() => f.allTasks(f.otherId), rows => rows.some(row => row.id === manual.id && row.status === "completed"))).find(row => row.id === manual.id)!;
    assert.ok(Date.parse(manualDone.startedAt!) < Date.parse(quick.task.notBefore!));
    const quickDone = (await waitFor(() => f.allTasks(f.otherId), rows => rows.some(row => row.id === quick.task.id && row.status === "completed"), 90000)).find(row => row.id === quick.task.id)!;
    assert.ok(Date.parse(quickDone.startedAt!) >= Date.parse(quick.task.notBefore!));
    assert.equal((await f.readRun(f.otherId, quick.run.id)).status, "running"); assert.equal(f.semanticCalls().length, 0);
    const untilDeepQuiet = Date.parse(deep.task.notBefore!) - Date.now(); if (untilDeepQuiet > 0) await new Promise(done => setTimeout(done, untilDeepQuiet + 150));
    assert.equal((await f.allTasks(f.session.id)).find(row => row.id === deep.task.id)?.status, "queued"); assert.equal(f.semanticCalls().length, 0, "automatic Deep cannot charge the model while its real Lead is active");
    f.modelControl.holdLeadAfterTools = false; f.release(false);
    for (const [sessionId, runId] of [[f.session.id, deep.run.id], [f.otherId, quick.run.id]]) assert.equal((await waitFor(() => f.readRun(requireValue(sessionId, "sessionId"), requireValue(runId, "runId")), row => !["running", "queued"].includes(row.status))).status, "completed");
    const deepDone = (await waitFor(() => f.allTasks(f.session.id), rows => rows.some(row => row.id === deep.task.id && row.status === "completed"), 30000)).find(row => row.id === deep.task.id)!;
    assert.ok(f.semanticCalls().length > 0); assert.ok(Date.parse(deepDone.startedAt!) >= Date.parse(deep.task.notBefore!));
    const next = await f.publish(f.session.id, "quiet-owned-next-deep.md");
    const cooldown = Date.parse(next.task.notBefore!);
    assert.ok(cooldown >= Date.parse(deepDone.finishedAt!) + 300000, "the unchanged production cooldown is at least five minutes after completed Deep");
    assert.equal(next.task.status, "queued");
    const manualDeepResponse = await f.api.json(`/api/sessions/${f.session.id}/reviewer-specialist/review`, { messageId: randomUUID() }, "POST"); assert.equal(manualDeepResponse.status, 202); const manualDeep = (await manualDeepResponse.json() as { task: ReviewerAuditTask }).task;
    const manualDeepDone = (await waitFor(() => f.allTasks(f.session.id), rows => rows.some(row => row.id === manualDeep.id && row.status === "completed"), 30000)).find(row => row.id === manualDeep.id)!;
    assert.ok(Date.parse(manualDeepDone.startedAt!) < cooldown, "manual Deep is not postponed by automatic cooldown");
    assert.equal((await f.allTasks(f.session.id)).find(row => row.id === next.task.id)?.status, "queued");
    // Auditable Date-only clock control crosses the persisted production
    // deadline. Real timeout durations and all model/network operations stay
    // live; no quiet/cooldown policy constant or worker timeout is replaced.
    const calls = f.semanticCalls().length;
    context.mock.timers.enable({ apis: ["Date"], now: cooldown - 1000 });
    await f.api.stop(); await f.api.start();
    assert.equal((await f.allTasks(f.session.id)).find(row => row.id === next.task.id)?.notBefore, next.task.notBefore);
    assert.equal((await f.allTasks(f.session.id)).find(row => row.id === next.task.id)?.status, "queued"); assert.equal(f.semanticCalls().length, calls);
    context.mock.timers.setTime(cooldown + 1);
    const final = (await waitFor(() => f.allTasks(f.session.id), rows => rows.some(row => row.id === next.task.id && row.status === "completed"), 30000)).find(row => row.id === next.task.id)!;
    assert.ok(Date.parse(final.startedAt!) >= cooldown);
  } finally { context.mock.timers.reset(); f.modelControl.holdLeadAfterTools = false; f.release(false); f.release(true); }
});
