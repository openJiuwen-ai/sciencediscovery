import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "swarm:required", "tier:l2", "model:mock", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { GlobalModelUsageSummary, ModelUsageAnalyticsSummary, PaperAcquisition, PaperVisionRun, SessionUsageSummary } from "@sciencediscovery/schema";
import { apiFixture, ownedHttp } from "./http.fixture.js";
import { ownedPaperPdf } from "./real-paper.fixture.js";

test("R2-CAPI-021 actual PDF previews, vision HTTP and durable usage distinguish reported zero from missing usage", { timeout: 240_000 }, async context => {
  const pdf = await ownedPaperPdf(context, "vision");
  const requests: Array<{ images: Buffer[]; authorization?: string }> = [];
  const usages = [{ prompt_tokens: 11, completion_tokens: 5, total_tokens: 16, prompt_tokens_details: { cached_tokens: 2 }, completion_tokens_details: { reasoning_tokens: 2 } }, { prompt_tokens: 7, completion_tokens: 0, total_tokens: 7 }, undefined];
  const model = await ownedHttp(async (request, response) => {
    let raw = ""; for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw) as { messages: Array<{ content: Array<{ type: string; image_url?: { url: string } }> }> };
    const images = body.messages.flatMap(row => row.content.filter(part => part.type === "image_url").map(part => Buffer.from(part.image_url!.url.split(",")[1]!, "base64")));
    const index = requests.length; requests.push({ images, authorization: request.headers.authorization });
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "Owned visual observation " + index }, finish_reason: "stop" }], ...(usages[index] ? { usage: usages[index] } : {}) }));
  }); context.after(model.close);
  const api = await apiFixture(context, { paperPythonPath: pdf.python, paperWorkerPath: pdf.worker });
  const json = async <T>(path: string): Promise<T> => { const response = await api.request(path); assert.equal(response.status, 200, await response.clone().text()); return await response.json() as T; };
  const profileResponse = await api.json("/api/models", { name: "Owned PDF vision", model: "owned-paper-vision", vision: true, apiProtocol: "openai-chat-completions", apiVariant: "openai", apiToken: "owned-vision-only", proxyPolicy: "none", baseUrl: model.url + "/v1" }, "POST"); assert.equal(profileResponse.status, 201);
  const profile = await profileResponse.json() as { id: string };
  const projectResponse = await api.json("/api/projects", { name: "Actual PDF accounting" }, "POST"); assert.equal(projectResponse.status, 201);
  const project = await projectResponse.json() as { id: string; firstSession: { id: string } }; const sid = project.firstSession.id;
  const uploaded = await api.request(`/api/sessions/${sid}/papers/upload?title=Owned%20visual%20paper`, { method: "POST", headers: { "content-type": "application/pdf" }, body: pdf.bytes }); assert.equal(uploaded.status, 201, await uploaded.clone().text());
  const paper = await uploaded.json() as PaperAcquisition; assert.match(paper.extraction.parser, /^pdfplumber-/); assert.equal(paper.extraction.pageCount, 1); assert.equal(paper.sessionId, sid); assert.equal(paper.pdf.hash, createHash("sha256").update(pdf.bytes).digest("hex"));
  const previewPath = dirname(paper.manifestPath) + "/" + paper.extraction.pages[0]!.previewPath!;
  const previewResponse = await api.request(`/api/sessions/${sid}/file?path=${encodeURIComponent(previewPath)}`); assert.equal(previewResponse.status, 200); const preview = Buffer.from(await previewResponse.arrayBuffer());
  assert.equal(preview.subarray(0, 8).toString("hex"), "89504e470d0a1a0a"); assert.ok(preview.readUInt32BE(16) > 0 && preview.readUInt32BE(20) > 0);
  // Retain actual worker previews only when this run explicitly requests inspection artifacts.
  if (process.env.SCIENCE_ST_PAPER_ARTIFACT_DIR) await writeFile(resolve(process.env.SCIENCE_ST_PAPER_ARTIFACT_DIR, "vision-page-1.png"), preview);
  const runs: PaperVisionRun[] = [];
  for (let index = 0; index < usages.length; index++) {
    const response = await api.json(`/api/sessions/${sid}/papers/${paper.id}/vision`, { modelId: profile.id, prompt: "Read only the owned preview labels" }, "POST"); assert.equal(response.status, 201, await response.clone().text());
    const run = await response.json() as PaperVisionRun; runs.push(run); assert.equal(run.paperId, paper.id); assert.equal(run.sessionId, sid); assert.deepEqual(run.inputPaths, [previewPath]);
    assert.deepEqual(requests[index]!.images, [preview]); assert.equal(requests[index]!.authorization, "Bearer owned-vision-only");
    const result = await api.request(`/api/sessions/${sid}/file?path=${encodeURIComponent(run.resultPath)}`); assert.equal(result.status, 200); assert.match(await result.text(), new RegExp("Owned visual observation " + index));
    const storedRequest = await json<{ paperId: string; inputs: Array<{ content: { hash: string }; path: string }> }>(`/api/cas/${run.request.hash}`); assert.equal(storedRequest.paperId, paper.id); assert.equal(storedRequest.inputs[0]!.content.hash, createHash("sha256").update(preview).digest("hex"));
    const usage = await json<SessionUsageSummary>(`/api/sessions/${sid}/usage`); const row = usage.invocations.find(item => item.invocationId === run.id)!; assert.ok(row);
    assert.equal(row.invocationKind, "paper-vision"); assert.equal(row.sessionId, sid); assert.equal(row.modelProfileId, profile.id); assert.equal(row.costUsd, null);
    if (index < 2) { assert.equal(row.usageStatus, "reported"); assert.equal(row.inputTokens, index ? 7 : 11); assert.equal(row.outputTokens, index ? 0 : 5); assert.equal(row.totalTokens, index ? 7 : 16); }
    else { assert.equal(row.usageStatus, "provider-not-reported"); for (const field of ["inputTokens", "outputTokens", "totalTokens", "costUsd"] as const) { assert.equal(row[field], null); } assert.equal(run.modelUsage, undefined); }
    if (!index) { assert.equal(run.modelUsage?.cacheReadTokens, 2, JSON.stringify({ run, row })); assert.equal(row.cacheReadTokens, 2); assert.equal(row.reasoningTokens, 2); }
  }
  const before = await json<SessionUsageSummary>(`/api/sessions/${sid}/usage`); assert.equal(before.totals.invocationCount, 3); assert.equal(before.totals.reportedInvocationCount, 2); assert.equal(before.totals.unreportedInvocationCount, 1); assert.equal(before.totals.totalTokens, 23); assert.equal(before.totals.outputTokens, 5); assert.equal(before.totals.costUsd, null);
  const global = await json<GlobalModelUsageSummary>("/api/usage/models"); assert.deepEqual(global.totals, { ...before.totals, key: global.totals.key, label: global.totals.label });
  const date = before.invocations[0]!.startedAt.slice(0, 10); const filters = new URLSearchParams({ from: date, to: date, timeZone: "UTC", projectId: project.id, modelProfileId: profile.id });
  const analytics = await json<ModelUsageAnalyticsSummary>("/api/usage/analytics?" + filters); assert.equal(analytics.overview.inputTokens, 18); assert.equal(analytics.overview.outputTokens, 5); assert.equal(analytics.overview.totalTokens, 23); assert.equal(analytics.overview.cacheReadTokens, 2); assert.deepEqual(analytics.overview.estimatedCosts, []); assert.deepEqual(analytics.overview.reporting, { invocationCount: 3, reportedInputCount: 2, reportedOutputCount: 2, reportedTotalCount: 2 });
  const exported = await json<ModelUsageAnalyticsSummary>("/api/usage/analytics/export?format=json&" + filters); assert.deepEqual({ ...exported, generatedAt: "" }, { ...analytics, generatedAt: "" });
  const foreignResponse = await api.json(`/api/projects/${project.id}/sessions`, { title: "Foreign PDF session" }, "POST"); assert.equal(foreignResponse.status, 201); const foreign = await foreignResponse.json() as { id: string };
  const denied = await api.json(`/api/sessions/${foreign.id}/papers/${paper.id}/vision`, { modelId: profile.id }, "POST");
  const missing = await api.json(`/api/sessions/${sid}/papers/${randomUUID()}/vision`, { modelId: profile.id }, "POST");
  for (const refusal of [denied, missing]) {
    assert.equal(refusal.status, 404, await refusal.clone().text());
    assert.deepEqual(await refusal.json(), { error: "Paper not found" });
  }
  assert.deepEqual(await json(`/api/sessions/${foreign.id}/papers`), []);
  assert.deepEqual(await json(`/api/sessions/${foreign.id}/papers/vision-runs`), []);
  assert.deepEqual((await json<SessionUsageSummary>(`/api/sessions/${foreign.id}/usage`)).invocations, []);
  assert.equal(requests.length, 3);
  await api.stop(); await api.start(); assert.deepEqual(await json(`/api/sessions/${sid}/papers/vision-runs`), runs); assert.deepEqual(await json(`/api/sessions/${sid}/usage`), before); assert.deepEqual(await json("/api/usage/models"), global);
  const reopened = await json<ModelUsageAnalyticsSummary>("/api/usage/analytics?" + filters); assert.deepEqual({ ...reopened, generatedAt: "" }, { ...analytics, generatedAt: "" }); assert.equal(requests.length, 3);
});
