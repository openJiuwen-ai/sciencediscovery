import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "agent:required", "tier:l2", "model:mock", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { ArtifactReviewRun, PermissionAuthorization, ReviewerAuditTask, ScientificArtifact, ScientificArtifactVersion, SessionRun } from "@sciencediscovery/schema";
import { waitFor } from "./native-artifact.fixture.js";
import { agentApiFixture } from "../../../test/helpers/agent-api-fixture.js";
import { reviewSourceHttpFixture } from "./review-source-http.fixture.js";
const createAgentApi = (ctx: Parameters<typeof agentApiFixture>[0], overrides?: Parameters<typeof agentApiFixture>[2], dependencies?: Parameters<typeof agentApiFixture>[3]) =>
  agentApiFixture(ctx, { model: "owned-review-model", token: "owned-review-token" }, overrides, dependencies);

test("R2-CAPI-012 automatic Deep uses frozen source model and connector over actual HTTP while manual review uses current Session", { timeout: 260_000 }, async context => {
  const f = await reviewSourceHttpFixture(context, { createApi: createAgentApi }); const { api, sessionId } = f;
  const json = async <T>(path: string): Promise<T> => { const response = await api.request(path); assert.equal(response.status, 200, await response.clone().text()); return await response.json() as T; };
  const tasks = () => json<ReviewerAuditTask[]>(`/api/sessions/${sessionId}/reviewer-audit-tasks`);
  const reviews = () => json<ArtifactReviewRun[]>(`/api/sessions/${sessionId}/artifact-reviews`);
  const settings = async (modelId: string, enabledConnectorIds: string[]) => { assert.equal((await api.json(`/api/sessions/${sessionId}/settings`, { modelId, enabledConnectorIds, plugins: { mcp: { enabled: true } } })).status, 200); };
  await settings(f.profiles.A!.id, ["pubmed"]);
  assert.equal((await api.json(`/api/sessions/${sessionId}`, { approvalMode: "always_allow" }, "PATCH")).status, 200);
  assert.equal((await api.json(`/api/sessions/${sessionId}/reviewer-specialist/settings`, { level: "deep", automaticReviewEnabled: true })).status, 200);
  const report = "# Owned prospective enrollment report\nThe study assessed feasibility of prospective enrollment.\n\nOwned prospective enrollment. PMID: 12345678\n";
  const form = new FormData(); form.append("files", new Blob([report], { type: "text/markdown" }), "input-report.md");
  const upload = await api.request(`/api/sessions/${sessionId}/workspace/upload?conflict=rename`, { method: "POST", body: form }); assert.equal(upload.status, 201);
  const sourcePath = (await upload.json() as { uploaded: Array<{ path: string }> }).uploaded[0]!.path;
  f.planned.push({ name: "declare_artifact", arguments: { path: sourcePath, name: "report.md" } });
  const started = await api.json(`/api/sessions/${sessionId}/runs`, { content: "Publish the prepared owned report." }, "POST"); assert.equal(started.status, 201); const run = await started.json() as SessionRun;
  const queued = (await waitFor(tasks, rows => rows.some(row => row.sourceRunId === run.id && row.status === "queued"), 30_000)).find(row => row.sourceRunId === run.id)!;
  await waitFor(async () => f.leadHeld.length, count => count === 1);
  assert.equal(queued.reviewLevel, "deep"); assert.equal(queued.origin, "artifact_registered"); assert.ok(queued.notBefore); assert.ok(Date.parse(queued.notBefore!) > Date.now());
  const frozen = await json<SessionRun>(`/api/sessions/${sessionId}/runs/${run.id}`);
  assert.equal(frozen.settingsSnapshot.modelId, f.profiles.A!.id); assert.deepEqual(frozen.settingsSnapshot.enabledConnectorIds, ["pubmed"]); assert.equal(frozen.settingsSnapshot.sessionReviewer?.level, "deep"); assert.equal(frozen.settingsSnapshot.sessionReviewer?.automaticReviewEnabled, true);
  await settings(f.profiles.B!.id, ["europe-pmc"]);
  assert.equal((await api.json(`/api/sessions/${sessionId}/reviewer-specialist/settings`, { level: "quick", automaticReviewEnabled: false })).status, 200);
  const profileA = f.profiles.A!;
  const rotated = await api.json(`/api/models/${profileA.id}`, { name: profileA.name, model: profileA.model, baseUrl: profileA.baseUrl, apiProtocol: profileA.apiProtocol, apiVariant: profileA.apiVariant, apiToken: "owned-model-A-current" });
  assert.equal(rotated.status, 200, await rotated.clone().text());
  assert.equal(f.modelWire.filter(row => row.semantic).length, 0); assert.equal(f.mcpWire.length, 0);
  // Use the real two-minute quiet deadline, then allow one scheduling check to
  // observe a genuinely active lead model request. No clock/scheduler patch.
  await waitFor(async () => Date.now(), now => now >= Date.parse(queued.notBefore!) + 1_000, 135_000);
  assert.equal((await tasks()).find(row => row.id === queued.id)!.status, "queued");
  assert.equal((await json<SessionRun>(`/api/sessions/${sessionId}/runs/${run.id}`)).status, "running");
  assert.equal(f.modelWire.filter(row => row.semantic).length, 0); assert.equal(f.mcpWire.length, 0);
  f.releaseLead();
  await waitFor(() => json<SessionRun>(`/api/sessions/${sessionId}/runs/${run.id}`), value => value.status === "completed", 20_000);
  const automatic = (await waitFor(tasks, rows => rows.some(row => row.id === queued.id && !["queued", "running"].includes(row.status)), 40_000)).find(row => row.id === queued.id)!;
  assert.equal(automatic.status, "completed", JSON.stringify(automatic)); assert.equal(automatic.sourceRunId, run.id); assert.equal(automatic.reviewLevel, "deep"); assert.deepEqual(automatic.artifactVersionIds, queued.artifactVersionIds);
  const autoCalls = f.modelWire.filter(row => row.semantic); assert.ok(autoCalls.some(row => row.locatorIds.length > 0), "automatic Deep reaches actual evidence assessment HTTP");
  assert.ok(autoCalls.every(row => row.identity === "A" && row.authorization === "Bearer owned-model-A-current" && row.body.model === "owned-source-A"));
  assert.ok(f.mcpWire.length > 0); assert.ok(f.mcpWire.every(row => row.source === "pubmed" && row.name === "pubmed_search" && row.authorization === "Bearer owned-mcp-current"));
  assert.ok(f.mcpWire.every(row => row.arguments.query === "12345678[uid]"));
  const automaticReviews = await reviews(); assert.equal(automaticReviews.length, 1); assert.equal(automaticReviews[0]!.artifactVersionId, automatic.artifactVersionIds[0]); assert.ok(automaticReviews[0]!.sourceAssessments?.length);
  const artifacts = await json<ScientificArtifact[]>(`/api/sessions/${sessionId}/artifacts`); const reportArtifact = artifacts.find(row => row.logicalName === "report.md"); assert.ok(reportArtifact);
  const versions = await json<ScientificArtifactVersion[]>(`/api/sessions/${sessionId}/artifacts/${reportArtifact.id}/versions`); assert.equal(versions.length, 1); assert.equal(versions[0]!.turnId, run.id);
  const beforeManual = { models: f.modelWire.length, mcp: f.mcpWire.length };
  // Explicit manual Deep uses the now-current B/Europe PMC preferences.
  assert.equal((await api.json(`/api/sessions/${sessionId}/reviewer-specialist/settings`, { level: "deep", automaticReviewEnabled: false })).status, 200);
  const manualResponse = await api.json(`/api/sessions/${sessionId}/reviewer-specialist/review`, { messageId: randomUUID() }, "POST"); assert.equal(manualResponse.status, 202); const manual = (await manualResponse.json() as { task: ReviewerAuditTask }).task;
  assert.equal(manual.origin, "manual"); assert.equal(manual.sourceRunId, undefined); assert.ok(manual.artifactVersionIds.includes(versions[0]!.id));
  const manualTerminal = (await waitFor(tasks, rows => rows.some(row => row.id === manual.id && !["queued", "running"].includes(row.status)), 30_000)).find(row => row.id === manual.id)!; assert.equal(manualTerminal.status, "completed", JSON.stringify(manualTerminal));
  const manualCalls = f.modelWire.slice(beforeManual.models); assert.ok(manualCalls.some(row => row.locatorIds.length > 0)); assert.ok(manualCalls.every(row => row.semantic && row.identity === "B" && row.authorization === "Bearer owned-model-B-initial"));
  const manualSources = f.mcpWire.slice(beforeManual.mcp); assert.ok(manualSources.length > 0); assert.ok(manualSources.every(row => row.source === "europe-pmc" && row.name === "europe-pmc_search" && row.arguments.query === "EXT_ID:12345678"));
  const allReviews = await reviews(); assert.equal(allReviews.length, automaticReviews.length + manual.artifactVersionIds.length);
  const manualReviews = allReviews.filter(row => manualTerminal.reviewIds?.includes(row.id)); assert.equal(manualReviews.length, manual.artifactVersionIds.length);
  assert.ok(manualReviews.every(row => manual.artifactVersionIds.includes(row.artifactVersionId))); assert.ok(manualReviews.some(row => row.artifactVersionId === versions[0]!.id && row.sourceAssessments?.length));
  const permissions = await json<PermissionAuthorization[]>(`/api/sessions/${sessionId}/permission-authorizations`);
  const reviewPermissions = permissions.filter(row => row.action === "connector"); assert.ok(reviewPermissions.some(row => row.resource.includes("pubmed"))); assert.ok(reviewPermissions.some(row => row.resource.includes("europe-pmc"))); assert.ok(reviewPermissions.every(row => row.outcome === "allowed"));
  assert.deepEqual((await json<SessionRun>(`/api/sessions/${sessionId}/runs/${run.id}`)).settingsSnapshot, frozen.settingsSnapshot);
});
