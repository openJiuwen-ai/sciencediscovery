import { createTest } from "../../../test/support/tagged/compat.mjs";
import { agentApiFixture } from "../../../test/helpers/agent-api-fixture.js";
const { test } = createTest(import.meta.url, { tags: ["category:st", "agent:required", "model:mock", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import type { ArtifactReviewRun, ChatMessage, ReviewFeedback, ReviewerAuditTask, ScientificArtifact, ScientificArtifactVersion, SessionRun } from "@sciencediscovery/schema";
import { discoverOwnedModelTool, ownedHttp } from "./http.fixture.js";

test("R2-CAPI-009 actual Native artifact declaration automatically admits a durable Quick review after the real quiet window", { timeout: 130_000 }, async context => {
  const planned: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = [];
  const discoveryAttempts = new WeakSet<object>();
  const modelRequests: string[] = [];
  const model = await ownedHttp(async (request, response) => {
    let input = ""; for await (const chunk of request) input += chunk;
    const body = JSON.parse(input) as { stream?: boolean };
    if (body.stream === false) { response.setHeader("content-type", "application/json"); response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: '{"title":"Owned automatic review"}' }, finish_reason: "stop" }] })); return; }
    modelRequests.push(input);
    const queued = planned[0];
    const discovery = queued ? discoverOwnedModelTool(body as unknown as Record<string, unknown>, queued, discoveryAttempts) : undefined;
    const tool = discovery ? { id: `owned-discover-${randomUUID()}`, ...discovery } : planned.shift();
    const delta = tool ? { role: "assistant", tool_calls: [{ index: 0, id: tool.id, type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.arguments) } }] } : { role: "assistant", content: "The owned report is published." };
    response.setHeader("content-type", "text/event-stream");
    response.end(`data: ${JSON.stringify({ id: "owned-auto", object: "chat.completion.chunk", model: "owned-auto-model", choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
  }); context.after(model.close);
  const api = await agentApiFixture(context, { model: "owned-auto-model", token: "owned-auto-token" });
  const profile = await api.json("/api/models", { name: "owned automatic review model", model: "owned-auto-model", apiProtocol: "openai-chat-completions", apiVariant: "openai", apiToken: "owned-auto-token", baseUrl: `${model.url}/v1` }, "POST"); assert.equal(profile.status, 201);
  const created = await api.json("/api/projects", { name: "owned automatic review" }, "POST"); assert.equal(created.status, 201);
  const project = await created.json() as { id: string; firstSession: { id: string } }; const sessionId = project.firstSession.id;
  assert.equal((await api.json(`/api/sessions/${sessionId}/reviewer-specialist/settings`, { level: "quick", automaticReviewEnabled: true })).status, 200);
  const content = "# Owned derived report\nA preliminary observation is reported for follow-up investigation.\n";
  const upload = new FormData(); upload.append("files", new Blob([content], { type: "text/markdown" }), "owned-input.md");
  const uploaded = await api.request(`/api/sessions/${sessionId}/workspace/upload?conflict=rename`, { method: "POST", body: upload }); assert.equal(uploaded.status, 201, await uploaded.clone().text());
  const sourcePath = (await uploaded.json() as { uploaded: Array<{ path: string }> }).uploaded[0]!.path;
  // The source upload remains user input. The actual Native tool publishes a
  // distinct named report, so this exercises the llm_declared admission path.
  planned.push({ id: `owned-declare-${randomUUID()}`, name: "declare_artifact", arguments: { path: sourcePath, name: "derived-report.md" } });
  const start = await api.json(`/api/sessions/${sessionId}/runs`, { content: "Publish the prepared owned report as derived-report.md" }, "POST"); assert.equal(start.status, 201);
  const run = await start.json() as SessionRun;
  const tasks = async () => await (await api.request(`/api/sessions/${sessionId}/reviewer-audit-tasks`)).json() as ReviewerAuditTask[];
  const wait = async <T>(read: () => Promise<T>, matches: (value: T) => boolean, timeoutMs = 10_000): Promise<T> => {
    const deadline = Date.now() + timeoutMs; let last: T | undefined;
    while (Date.now() < deadline) { last = await read(); if (matches(last)) { return last; } await new Promise(done => setTimeout(done, 100)); }
    throw new Error(`owned automatic review timed out: ${JSON.stringify(last)}`);
  };
  const completedRun = await wait(async () => await (await api.request(`/api/sessions/${sessionId}/runs/${run.id}`)).json() as SessionRun, value => value.status === "completed");
  assert.ok(completedRun.assistantMessageId); assert.equal(planned.length, 0);
  const artifacts = await (await api.request(`/api/sessions/${sessionId}/artifacts`)).json() as ScientificArtifact[];
  const artifact = artifacts.find(value => value.logicalName === "derived-report.md"); assert.ok(artifact, JSON.stringify(artifacts)); assert.equal(artifact.origin, "llm_declared");
  const versions = await (await api.request(`/api/sessions/${sessionId}/artifacts/${artifact.id}/versions`)).json() as ScientificArtifactVersion[];
  const version = versions.at(-1)!; assert.equal(version.turnId, run.id); assert.equal(version.content.hash, createHash("sha256").update(content).digest("hex"));
  const queued = (await wait(tasks, value => value.some(task => task.artifactVersionIds.includes(version.id)))).find(task => task.artifactVersionIds.includes(version.id))!;
  assert.equal(queued.status, "queued"); assert.equal(queued.origin, "artifact_registered"); assert.equal(queued.reviewLevel, "quick"); assert.equal(queued.sourceRunId, run.id);
  assert.ok(Date.parse(queued.notBefore!) - Date.parse(queued.createdAt) >= 59_000, "exercise the real production quiet period; do not shorten it");
  assert.deepEqual(await (await api.request(`/api/sessions/${sessionId}/review-feedback`)).json(), []);
  const finished = (await wait(tasks, value => value.some(task => task.id === queued.id && task.status === "completed"), 90_000)).find(task => task.id === queued.id)!;
  assert.ok(Date.parse(finished.startedAt!) >= Date.parse(queued.notBefore!)); assert.deepEqual(finished.artifactVersionIds, [version.id]);
  const reviews = await (await api.request(`/api/sessions/${sessionId}/artifact-reviews`)).json() as ArtifactReviewRun[];
  assert.equal(reviews.length, 1); assert.equal(reviews[0]?.artifactVersionId, version.id); assert.deepEqual(finished.reviewIds, [reviews[0]!.id]);
  const feedback = await (await api.request(`/api/sessions/${sessionId}/review-feedback`)).json() as ReviewFeedback[];
  assert.equal(feedback.length, 1); assert.equal(feedback[0]?.taskId, finished.id); assert.equal(feedback[0]?.policy, "record"); assert.equal(feedback[0]?.status, "ready"); assert.equal(feedback[0]!.findings.length, feedback[0]!.summary.critical + feedback[0]!.summary.warning);
  const detail = await (await api.request(`/api/sessions/${sessionId}`)).json() as { messages: ChatMessage[] };
  const checkpoint = detail.messages.filter(value => value.id === finished.checkpointMessageId); assert.equal(checkpoint.length, 1); assert.equal(checkpoint[0]?.reviewerCheckpoint?.status, "completed");
  assert.equal(detail.messages.filter(value => value.id === completedRun.userMessageId).length, 1); assert.equal(detail.messages.filter(value => value.id === completedRun.assistantMessageId).length, 1);
  assert.equal(modelRequests.length, 3, "Only the lead declaration turn plus its deferred-tool discovery and final answer call the model; Quick review spends no extra model turn and does not wake the lead Agent");
  await api.stop(); await api.start();
  assert.deepEqual(await (await api.request(`/api/sessions/${sessionId}/artifact-reviews`)).json(), reviews);
  assert.deepEqual(await (await api.request(`/api/sessions/${sessionId}/review-feedback`)).json(), feedback);
  assert.equal((await tasks()).filter(value => value.id === finished.id && value.status === "completed").length, 1);
});
