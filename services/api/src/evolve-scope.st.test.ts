import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "agent:required", "model:mock", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { EvolveGoal, SessionRun } from "@sciencediscovery/schema";
import { agentArtifactFixture } from "../../../test/helpers/agent-artifact-fixture.js";
import { waitFor } from "./native-artifact.fixture.js";
import { ownedHttp, ownedModelToolNames } from "./http.fixture.js";
import { EvolutionStore } from "./evolution/store.js";
import { CandidateSources } from "./evolution/candidates.js";

test("R2-SAPI-003 real Native get_evolve_run scopes explicit, prefixed and implicit IDs to its Session before reading candidate bytes", async context => {
  const sidecar = await ownedHttp((request, response) => { response.setHeader("content-type", "application/json"); response.end(request.url === "/health" ? '{"status":"healthy"}' : '{"stopped":false}'); }); context.after(sidecar.close);
  const f = await agentArtifactFixture(context, { evolve: { url: sidecar.url, internalToken: "owned-evolve-token" } });
  const second = await f.api.json(`/api/projects/${f.project.id}/sessions`, { title: "owned scope B" }, "POST"); assert.equal(second.status, 201); const b = await second.json() as { id: string };
  const evolution = new EvolutionStore(f.api.root); await evolution.initialize();
  const candidates = new CandidateSources(f.api.root);
  const goal: EvolveGoal = { schemaVersion: 2, algorithm: "puct", engine: "stub", baselineProgramCas: "sha256:owned-baseline", frozen: [], modelId: "owned-historical-model", statement: "owned scope evidence", budget: { candidateTimeoutSeconds: 60, expansions: 2, maxCostCents: 500, maxSeconds: 60, maxTokens: 200000, maxTokensPerCall: 16000, workers: 1 }, scorecard: { aggregate: "weighted_sum", confirmedAt: "2026-01-01T00:00:00Z", confirmedBy: "owned-fixture", constraints: [], criteria: [], derivedFrom: { draftRunId: "owned", statement: "scope" }, hash: "sha256:owned-card", schemaVersion: 1, solvedThreshold: 0.999 }, target: { kind: "program", entrypoint: "owned.py", programId: "owned-program" } };
  const seed = async (sessionId: string, marker: string, score: number) => {
    const run = await evolution.createRun({ sessionId, projectId: f.project.id, goal });
    const source = `print('${marker}')\n`; const hash = `sha256:${createHash("sha256").update(source).digest("hex")}`;
    assert.equal(await candidates.write(run.id, hash, source), true);
    await evolution.appendEvents(run.id, [
      { sequence: 1, createdAt: run.createdAt, event: { type: "seeded", nodeIndex: 0, baselineScore: 0.01 } },
      { sequence: 2, createdAt: run.createdAt, event: { type: "expanded", depth: 1, nodeIndex: 1, parentIndex: 0, score, valid: true, codeHash: hash } },
      { sequence: 3, createdAt: run.createdAt, event: { type: "search_finished", bestNodeIndex: 1, bestTestScore: score, candidates: 2, status: "succeeded" } },
    ]);
    await evolution.patchRun(run.id, { candidates: 2 }); await evolution.finishRun(run.id, "succeeded"); return run;
  };
  const aRun = await seed(f.sessionId, "FOREIGN_OWNED_CANDIDATE_A", 0.987654321);
  const invoke = async (sessionId: string, runId?: string) => {
    const before = f.modelRequests.length;
    f.planned.push({ name: "get_evolve_run", arguments: runId ? { runId } : {}, discover: true });
    const response = await f.api.json(`/api/sessions/${sessionId}/runs`, { content: "Read the owned evolution result through its tool." }, "POST"); assert.equal(response.status, 201); const run = await response.json() as SessionRun;
    const final = await waitFor(async () => await (await f.api.request(`/api/sessions/${sessionId}/runs/${run.id}`)).json() as SessionRun, value => !["queued", "running"].includes(value.status)); assert.equal(final.status, "completed");
    const sent = f.modelRequests.slice(before);
    assert.ok(sent.some(request => ownedModelToolNames(request).includes("get_evolve_run")));
    assert.equal(f.planned.length, 0);
    return JSON.stringify(sent);
  };
  for (const id of [aRun.id, `subtask:evolve:${aRun.id}`, undefined]) {
    const wire = await invoke(b.id, id); assert.ok(!wire.includes("FOREIGN_OWNED_CANDIDATE_A")); assert.ok(!wire.includes("0.987654321")); assert.match(wire, /no such search|no searches yet/i);
  }
  const ownA = await invoke(f.sessionId, aRun.id); assert.ok(ownA.includes("FOREIGN_OWNED_CANDIDATE_A"));
  const bRun = await seed(b.id, "OWNED_CANDIDATE_B", 0.23456789);
  for (const id of [bRun.id, `subtask:evolve:${bRun.id}`, undefined]) { const wire = await invoke(b.id, id); assert.ok(wire.includes("OWNED_CANDIDATE_B")); assert.ok(!wire.includes("FOREIGN_OWNED_CANDIDATE_A")); }
  const humanView = await f.api.request("/api/evolve/runs"); assert.equal(humanView.status, 200, "authenticated human HTTP is a separate global control surface");
  assert.ok((await humanView.json() as Array<{ id: string }>).some(row => row.id === aRun.id));
  assert.equal((await f.api.request(`/api/evolve/runs/${aRun.id}/events`)).status, 200);
  await f.api.stop(); await f.api.start(); assert.ok((await invoke(b.id)).includes("OWNED_CANDIDATE_B"));
});
