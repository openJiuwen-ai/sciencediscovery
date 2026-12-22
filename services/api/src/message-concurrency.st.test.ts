import { requireValue, responseJson } from "../../../test/helpers/st-assertions.js";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { agentApiFixture } from "../../../test/helpers/agent-api-fixture.js";
const { test } = createTest(import.meta.url, { tags: ["category:st", "agent:required", "model:mock", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { CasStore } from "@sciencediscovery/cas";
import type { ChatMessage, ReviewerAuditTask, SessionRun } from "@sciencediscovery/schema";
import { SessionStore } from "./store.js";
import { ownedHttp } from "./http.fixture.js";

test("R2-STORE-002 actual API lead messages and Reviewer checkpoints remain durably visible under concurrent publication", async context => {
  const model = await ownedHttp(async (request, response) => {
    let input = ""; for await (const chunk of request) input += chunk;
    if ((JSON.parse(input) as { stream?: boolean }).stream === false) {
      response.setHeader("content-type", "application/json"); response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: '{"title":"Owned concurrent conversation"}' }, finish_reason: "stop" }] })); return;
    }
    response.setHeader("content-type", "text/event-stream");
    response.end(`data: ${JSON.stringify({ id: "owned-concurrent", object: "chat.completion.chunk", model: "owned-concurrent", choices: [{ index: 0, delta: { role: "assistant", content: "Owned concurrent reply persisted." }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
  }); context.after(model.close);
  const api = await agentApiFixture(context, { model: "owned-concurrent", token: "owned-concurrent-token" });
  const response = await api.json("/api/projects", { name: "owned concurrent publication" }, "POST"); assert.equal(response.status, 201);
  const project = await response.json() as { firstSession: { id: string } }; const sessionId = project.firstSession.id;
  await api.stop(); const store = new SessionStore(api.root); await store.load();
  const profile = await store.createModel({ name: "owned concurrent model", model: "owned-concurrent", apiProtocol: "openai-chat-completions", apiVariant: "openai", apiToken: "owned-concurrent-token", baseUrl: `${model.url}/v1` });
  await store.replaceGlobalSettings({ modelId: profile.id });
  await store.createArtifactVersion({ sessionId, logicalName: "report.md", mediaType: "text/markdown", kind: "markdown", origin: "llm_declared", content: await new CasStore(api.root).put("# Owned report\nA preliminary observation is recorded.\n") });
  store.close(); await api.start();
  const messages = async () => (await (await api.request(`/api/sessions/${sessionId}`)).json() as { messages: ChatMessage[] }).messages;
  const realRead = SessionStore.prototype.readMessages;
  let active = false, reads = 0; let secondRead!: () => void; let rendezvous = Promise.resolve();
  // Scheduling instrumentation only: every read still executes the real
  // filesystem operation and returns its exact bytes. Old unqueued writers
  // can both read the same snapshot before either writes; serialized writers
  // finish after one bounded observation instead of deadlocking at the gate.
  SessionStore.prototype.readMessages = async function (id) {
    const actual = await realRead.call(this, id);
    if (active && this.dataDir === api.root && id === sessionId) {
      reads += 1; if (reads === 2) secondRead();
      if (reads <= 2) await Promise.race([rendezvous, new Promise(done => setTimeout(done, 150))]);
    }
    return actual;
  };
  context.after(async () => { active = false; secondRead?.(); SessionStore.prototype.readMessages = realRead; });
  const expected = new Set<string>();
  for (let batch = 0; batch < 3; batch++) {
    reads = 0; rendezvous = new Promise<void>(done => { secondRead = done; }); active = true;
    const checkpointId = randomUUID(); const prompt = `owned concurrent user ${batch}`;
    const [leadResponse, reviewResponse] = await Promise.all([
      api.json(`/api/sessions/${sessionId}/runs`, { content: prompt }, "POST"),
      api.json(`/api/sessions/${sessionId}/reviewer-specialist/review`, { messageId: checkpointId }, "POST"),
    ]);
    assert.equal(leadResponse.status, 201, await leadResponse.clone().text()); assert.equal(reviewResponse.status, 202, await reviewResponse.clone().text());
    const run = await responseJson<SessionRun>(leadResponse); const task = (await responseJson<{ task: ReviewerAuditTask }>(reviewResponse)).task;
    const deadline = Date.now() + 15_000;
    let settled: SessionRun | undefined;
    while (Date.now() < deadline) {
      settled = await (await api.request(`/api/sessions/${sessionId}/runs/${run.id}`)).json() as SessionRun;
      const tasks = await (await api.request(`/api/sessions/${sessionId}/reviewer-audit-tasks`)).json() as ReviewerAuditTask[];
      if (settled.status === "completed" && tasks.find(row => row.id === task.id)?.status === "completed") break;
      await new Promise(done => setTimeout(done, 25));
    }
    active = false; secondRead();
    assert.equal(settled?.status, "completed", JSON.stringify(settled));
    const tasks = await (await api.request(`/api/sessions/${sessionId}/reviewer-audit-tasks`)).json() as ReviewerAuditTask[];
    assert.equal(tasks.find(row => row.id === task.id)?.status, "completed");
    assert.ok(settled?.userMessageId); assert.ok(settled?.assistantMessageId);
    expected.add(settled.userMessageId); expected.add(settled.assistantMessageId); expected.add(checkpointId);
    const visible = await messages();
    for (const id of expected) assert.equal(visible.filter(row => row.id === id).length, 1, `successfully confirmed message missing or duplicated: ${id}`);
    assert.equal(visible.find(row => row.id === checkpointId)?.reviewerCheckpoint?.status, "completed");
    assert.equal(visible.find(row => row.id === requireValue(settled, "settled").userMessageId)?.content, prompt);
    await api.stop(); await api.start(); assert.deepEqual(await messages(), visible, "a fresh API refresh retains the exact conversation and Reviewer cards");
  }
});
