import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "agent:required", "model:mock", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { agentArtifactFixture } from "../../../test/helpers/agent-artifact-fixture.js";
import { waitFor } from "./native-artifact.fixture.js";
import { EvolutionStore } from "./evolution/store.js";
import { CandidateSources } from "./evolution/candidates.js";
import { ownedEvolveGoal } from "./evolve.fixture.js";
import type { EvolveRun, ResearchContinuationOperation } from "@sciencediscovery/schema";

test("R2-SVC-024 a public conversation branch excludes searches still active at its selected reply and carries only already-finished immutable evidence", async context => {
  const f = await agentArtifactFixture(context);
  assert.equal((await f.api.json("/api/memory/settings", { enabled: false })).status, 200);
  const store = new EvolutionStore(f.api.root); await store.initialize();
  const candidates = new CandidateSources(f.api.root);
  const create = async (statement: string, sessionId = f.sessionId) => store.createRun({ sessionId, projectId: f.project.id, goal: { ...ownedEvolveGoal(), statement } });
  const evidence = async (run: EvolveRun, marker: string) => {
    const source = `print('${marker}')\n`, hash = `sha256:${createHash("sha256").update(source).digest("hex")}`;
    assert.equal(await candidates.write(run.id, hash, source), true);
    await store.appendEvents(run.id, [{ sequence: 1, createdAt: new Date().toISOString(), event: { type: "log", level: "info", message: marker } }]);
    return hash;
  };
  const retained = await create("OWNED_FINISHED_BEFORE_REPLY"); const retainedHash = await evidence(retained, "OWNED_RETAINED_SOURCE"); await store.finishRun(retained.id, "succeeded");
  const active = await create("OWNED_ACTIVE_AT_REPLY"); await store.patchRun(active.id, { status: "running", startedAt: new Date().toISOString() });
  const after = await create("OWNED_FINISHED_AFTER_REPLY"); await store.patchRun(after.id, { status: "running", startedAt: new Date().toISOString() });
  const second = await f.api.json(`/api/projects/${f.project.id}/sessions`, { title: "owned foreign evolution Session" }, "POST"); assert.equal(second.status, 201); const other = await second.json() as { id: string };
  const foreign = await create("OWNED_FOREIGN_SEARCH", other.id); await evidence(foreign, "OWNED_FOREIGN_SOURCE"); await store.finishRun(foreign.id, "succeeded");
  const chat = await f.start("Complete the historical reply from which to branch."); const answer = await f.settle(chat); assert.equal(answer.status, "completed"); assert.ok(answer.assistantMessageId);
  const activeHash = await evidence(active, "OWNED_LATE_ACTIVE_SOURCE"); await evidence(after, "OWNED_LATE_FINISHED_SOURCE"); await store.finishRun(after.id, "succeeded");
  const sourceBefore = await store.readRun(active.id); assert.equal(sourceBefore?.finishedAt, undefined);
  const start = await f.api.json(`/api/sessions/${f.sessionId}/conversation-branches`, { messageId: answer.assistantMessageId, requestId: randomUUID() }, "POST"); assert.equal(start.status, 202, await start.clone().text());
  const operation = await start.json() as ResearchContinuationOperation;
  const terminal = await waitFor(async () => await (await f.api.request(`/api/sessions/${f.sessionId}/research-continuations/${operation.id}`)).json() as ResearchContinuationOperation, value => value.state !== "copying", 30000);
  assert.equal(terminal.state, "ready", JSON.stringify(terminal)); assert.ok(terminal.entrySessionId);
  const branchRuns = async () => await (await f.api.request(`/api/evolve/runs?sessionId=${terminal.entrySessionId}`)).json() as EvolveRun[];
  const kept = await branchRuns(); assert.deepEqual(kept.map(row => row.goal.statement), ["OWNED_FINISHED_BEFORE_REPLY"]);
  const restoredSources = await new CandidateSources(f.api.root).list(kept[0]!.id); assert.equal(restoredSources.length, 1); assert.equal(restoredSources[0]!.hash, retainedHash);
  assert.ok(!JSON.stringify(await (await f.api.request(`/api/sessions/${terminal.entrySessionId}`)).json()).includes("OWNED_LATE_ACTIVE_SOURCE"));
  assert.deepEqual(await store.readRun(active.id), sourceBefore); assert.ok(await candidates.read(active.id, activeHash));
  await f.api.stop(); await f.api.start(); assert.deepEqual(await branchRuns(), kept);
  // The branch itself left the source byte-identical above. A subsequent API
  // restart independently applies the existing active-search recovery policy.
  const restartedSource = await store.readRun(active.id); assert.equal(restartedSource?.id, active.id); assert.deepEqual(restartedSource?.goal, sourceBefore?.goal);
  assert.equal(restartedSource?.failure?.code, "service_restart"); assert.ok(await candidates.read(active.id, activeHash));
});
