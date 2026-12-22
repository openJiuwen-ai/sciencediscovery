import { createTest } from "../../../test/support/tagged/compat.mjs";
import { agentApiFixture } from "../../../test/helpers/agent-api-fixture.js";
const { test } = createTest(import.meta.url, { tags: ["category:st", "agent:required", "model:mock", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { CasStore } from "@sciencediscovery/cas";
import type { SessionRun } from "@sciencediscovery/schema";
import type { ServerResponse } from "node:http";
import { ownedHttp } from "./http.fixture.js";
import { SessionStore } from "./store.js";

test("R2-CAPI-020 corrected contract: runs are Session-scoped and artifacts remain shared only inside their Project", async context => {
  let calls = 0;
  const held: ServerResponse[] = [];
  const finish = (response: ServerResponse) => {
    if (response.destroyed || response.writableEnded) return;
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({ id: "chatcmpl-owned-r2", object: "chat.completion.chunk", model: "owned-r2", choices: [{ index: 0, delta: { role: "assistant", content: "Owned run completed without executing tools." }, finish_reason: null }] })}\n\n`);
    response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
  };
  const model = await ownedHttp(async (request, response) => {
    assert.equal(request.headers.authorization, "Bearer owned-model-token");
    assert.equal(request.url, "/v1/chat/completions");
    let input = ""; for await (const chunk of request) input += chunk;
    if ((JSON.parse(input) as { stream?: boolean }).stream === false) {
      response.setHeader("content-type", "application/json"); response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: '{"title":"Owned resource boundary"}' }, finish_reason: "stop" }] })); return;
    }
    calls += 1; held.push(response);
  }); context.after(async () => { held.forEach(finish); await model.close(); });
  const api = await agentApiFixture(context, { model: "owned-r2", token: "owned-model-token" });
  const created = await api.json("/api/projects", { name: "owned identity boundary" }, "POST"); assert.equal(created.status, 201);
  const project = await created.json() as { id: string; firstSession: { id: string } };
  await api.stop();
  const store = new SessionStore(api.root); await store.load();
  const profile = await store.createModel({ name: "owned local protocol fixture", model: "owned-r2", apiProtocol: "openai-chat-completions", apiVariant: "openai", apiToken: "owned-model-token", baseUrl: `${model.url}/v1` });
  await store.replaceGlobalSettings({ modelId: profile.id });
  const second = await store.createSession(project.id, "owned second Session", {}, {}, { allowUnconfiguredModel: true });
  const foreignProject = await store.createProject("owned foreign artifact Project");
  const foreignSession = await store.createSession(foreignProject.id, "owned foreign Session", {}, {}, { allowUnconfiguredModel: true });
  const sessions = [project.firstSession.id, second.id];
  const artifacts = [];
  for (const sessionId of sessions) artifacts.push(await store.createArtifactVersion({ sessionId, kind: "dataset", logicalName: "owned.csv", mediaType: "text/csv", origin: "user_upload", content: await new CasStore(api.root).put(`owned-session,${sessionId}\n`) }));
  store.close(); await api.start();
  const runPath = (sessionId: string, runId = "") => `/api/sessions/${sessionId}/runs${runId ? `/${runId}` : ""}`;
  const runs: SessionRun[] = [];
  for (const sessionId of sessions) {
    const response = await api.json(runPath(sessionId), { content: `Hold the owned task for ${sessionId}` }, "POST");
    assert.equal(response.status, 201, await response.clone().text()); runs.push(await response.json() as SessionRun);
  }
  const wait = async (predicate: () => Promise<boolean>, label: string) => {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) { if (await predicate()) { return; } await new Promise(done => setTimeout(done, 25)); }
    throw new Error(`${label}: ${JSON.stringify(await Promise.all(sessions.map(async (id, index) => (await api.request(runPath(id, runs[index]!.id))).json())))}`);
  };
  try {
  await wait(async () => calls >= 2 && (await Promise.all(sessions.map(async (id, index) => (await (await api.request(runPath(id, runs[index]!.id))).json() as SessionRun).status))).every(status => status === "running"), "real runs did not become active");
  for (const suffix of ["", "/events?format=json", "/events"]) {
    const response = await api.request(runPath(second.id, runs[0]!.id) + suffix, { headers: { accept: suffix === "/events" ? "text/event-stream" : "application/json" } });
    assert.equal(response.status, 404); assert.ok(!(await response.text()).includes(sessions[0]!));
  }
  const cancelled = await api.request(runPath(second.id, runs[0]!.id) + "/cancel", { method: "POST" }); assert.equal(cancelled.status, 404);
  const foreignStream = await api.request(runPath(second.id, runs[0]!.id) + "/streams/main/events"); assert.equal(foreignStream.status, 404);
  for (const suffix of ["content", "provenance", "diff"]) {
    const response = await api.request(`/api/sessions/${foreignSession.id}/artifact-versions/${artifacts[0]!.version.id}/${suffix}`);
    assert.equal(response.status, 404, await response.clone().text()); assert.ok(!(await response.text()).includes(`owned-session,${sessions[0]}`));
    const shared = await api.request(`/api/sessions/${second.id}/artifact-versions/${artifacts[0]!.version.id}/${suffix}${suffix === "diff" ? `?against=${artifacts[0]!.version.id}` : ""}`);
    assert.equal(shared.status, 200, `${suffix}: ${await shared.clone().text()}`);
    if (suffix === "content") assert.equal(await shared.text(), `owned-session,${sessions[0]}\n`); else await shared.arrayBuffer();
  }
  for (let index = 0; index < sessions.length; index++) {
    assert.equal((await (await api.request(runPath(sessions[index]!, runs[index]!.id))).json() as SessionRun).status, "running");
    const bytes = await api.request(`/api/sessions/${sessions[index]}/artifact-versions/${artifacts[index]!.version.id}/content`);
    assert.equal(bytes.status, 200); assert.equal(await bytes.text(), `owned-session,${sessions[index]}\n`);
  }
  } finally {
    held.forEach(finish);
    await wait(async () => (await Promise.all(sessions.map(async (id, index) => (await (await api.request(runPath(id, runs[index]!.id))).json() as SessionRun).status))).every(status => status === "completed"), "unaffected runs did not complete");
  }
  await api.stop(); await api.start();
  for (let index = 0; index < sessions.length; index++) {
    const run = await (await api.request(runPath(sessions[index]!, runs[index]!.id))).json() as SessionRun;
    assert.equal(run.status, "completed"); assert.ok(run.assistantMessageId);
  }
});
