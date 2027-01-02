import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "agent:required", "model:mock", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { importResearchPackage } from "@sciencediscovery/research-package";
import { agentArtifactFixture } from "../../../test/helpers/agent-artifact-fixture.js";
import { waitFor } from "./native-artifact.fixture.js";
import { EvolutionStore } from "./evolution/store.js";
import { CandidateSources } from "./evolution/candidates.js";
import { ownedEvolveGoal } from "./evolve.fixture.js";

test("R2-EVR-003 independent Evolve run, event and candidate changes invalidate actual export previews and stale background export revisions", async context => {
  const f = await agentArtifactFixture(context);
  const chat = await f.start("Complete this owned conversation before the separate evolution search changes."); assert.equal((await f.settle(chat)).status, "completed");
  assert.equal((await f.api.json("/api/memory/settings", { enabled: false })).status, 200);
  assert.equal((await (await f.api.request("/api/memory/settings")).json() as { enabled: boolean }).enabled, false);
  const store = new EvolutionStore(f.api.root); await store.initialize();
  const run = await store.createRun({ sessionId: f.sessionId, projectId: f.project.id, goal: ownedEvolveGoal() });
  await store.patchRun(run.id, { status: "running", startedAt: new Date().toISOString() });
  const base = `/api/projects/${f.project.id}/research-package`;
  const preview = async () => { const response = await f.api.request(`${base}/preview?sessionId=${f.sessionId}&level=complete`); assert.equal(response.status, 200, await response.clone().text()); return await response.json() as { revision: string }; };
  let prior = await preview(); assert.ok(prior.revision);
  const rejectOld = async (revision: string) => {
    const response = await f.api.json(`${base}/exports`, { sessionId: f.sessionId, level: "complete", revision }, "POST");
    if (response.status === 409) return;
    assert.equal(response.status, 202, await response.clone().text());
    const task = await response.json() as { id: string };
    const terminal = await waitFor(async () => await (await f.api.request(`${base}/exports/${task.id}`)).json() as { status: string; error?: string }, value => !["queued", "running"].includes(value.status));
    assert.equal(terminal.status, "failed"); assert.match(terminal.error ?? "", /内容已更新|最新.*预览/);
    assert.equal((await f.api.request(`${base}/exports/${task.id}/download`)).status, 404, "an asynchronously refused revision publishes no archive");
  };
  for (const change of ["status", "events", "candidate"] as const) {
    const calls = f.modelRequests.length;
    if (change === "status") await store.finishRun(run.id, "failed", "Owned independent evolution failure");
    else if (change === "events") await store.appendEvents(run.id, [{ sequence: 1, createdAt: new Date().toISOString(), event: { type: "log", level: "info", message: "OWNED_EVENT_ONLY_EVIDENCE" } }]);
    else { const source = "print('OWNED_CANDIDATE_ONLY_EVIDENCE')\n"; assert.equal(await new CandidateSources(f.api.root).write(run.id, `sha256:${createHash("sha256").update(source).digest("hex")}`, source), true); }
    const current = await preview(); assert.notEqual(current.revision, prior.revision, `${change} alone must invalidate preview`);
    await rejectOld(prior.revision); prior = current; assert.equal(f.modelRequests.length, calls);
  }
  await f.api.stop(); await f.api.start();
  assert.ok((await preview()).revision);
  const download = await f.api.request(`${base}?sessionId=${f.sessionId}&level=complete`); assert.equal(download.status, 200);
  const pkg = importResearchPackage(new Uint8Array(await download.arrayBuffer()));
  const evidence = pkg.records as { evolve: { runs: Array<{ run: { id: string; status: string }; events: unknown[] }>; candidates: Array<{ runId: string; objectPath: string }> } };
  const restored = evidence.evolve.runs.find(row => row.run.id === run.id); assert.equal(restored?.run.status, "failed"); assert.ok(JSON.stringify(restored?.events).includes("OWNED_EVENT_ONLY_EVIDENCE"));
  const candidate = evidence.evolve.candidates.find(row => row.runId === run.id); assert.ok(candidate);
  assert.equal(Buffer.from(pkg.objects.get(candidate.objectPath.replace(/^objects\//, ""))!).toString(), "print('OWNED_CANDIDATE_ONLY_EVIDENCE')\n");
});
