import { createTest } from "../../../test/support/tagged/compat.mjs";
import { agentApiFixture } from "../../../test/helpers/agent-api-fixture.js";
const { test } = createTest(import.meta.url, { tags: ["category:st", "agent:required", "model:mock", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import type { SessionRun, SessionRunEvent } from "@sciencediscovery/schema";
import { ownedHttp } from "./http.fixture.js";
import { waitFor } from "./native-artifact.fixture.js";

test("R2-SVC-014 actual HTTP empty-turn replay is bounded, forwards reasoning once and cancels during backoff without another request", async context => {
  let mode: "recover" | "cancel" | "visible" = "recover";
  let calls = 0;
  let emptySent: (() => void) | undefined;
  const model = await ownedHttp(async (request, response) => {
    let input = ""; for await (const chunk of request) input += chunk;
    if ((JSON.parse(input) as { stream?: boolean }).stream === false) {
      response.setHeader("content-type", "application/json"); response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: '{"title":"Owned empty recovery"}' }, finish_reason: "stop" }] })); return;
    }
    calls++;
    const text = mode === "visible" ? "VISIBLE_OWNED_ANSWER" : mode === "recover" && calls === 3 ? "RECOVERED_OWNED_ANSWER" : "";
    const delta = { role: "assistant", reasoning_content: `OWNED_REASONING_ATTEMPT_${calls}`, ...(text ? { content: text } : {}) };
    response.setHeader("content-type", "text/event-stream");
    response.end(`data: ${JSON.stringify({ id: "owned-empty", object: "chat.completion.chunk", model: "owned-empty", choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
    if (!text) emptySent?.();
  }); context.after(model.close);
  const api = await agentApiFixture(context, { model: "owned-empty", token: "owned-token" });
  assert.equal((await api.json("/api/models", { name: "owned empty recovery", model: "owned-empty", apiProtocol: "openai-chat-completions", apiVariant: "openai", apiToken: "owned-token", baseUrl: `${model.url}/v1` }, "POST")).status, 201);
  const created = await api.json("/api/projects", { name: "owned empty recovery" }, "POST"); assert.equal(created.status, 201);
  const { firstSession: { id: sessionId } } = await created.json() as { firstSession: { id: string } };
  const start = async (content: string) => {
    const response = await api.json(`/api/sessions/${sessionId}/runs`, { content }, "POST"); assert.equal(response.status, 201); return await response.json() as SessionRun;
  };
  const settle = (run: SessionRun) => waitFor(async () => await (await api.request(`/api/sessions/${sessionId}/runs/${run.id}`)).json() as SessionRun, value => !["queued", "running"].includes(value.status));
  const events = async (run: SessionRun) => await (await api.request(`/api/sessions/${sessionId}/runs/${run.id}/events`)).json() as SessionRunEvent[];
  const recovered = await start("Recover this owned empty turn."); assert.equal((await settle(recovered)).status, "completed");
  assert.equal(calls, 3);
  const replay = await events(recovered);
  assert.equal(replay.filter(row => row.event.type === "assistant.response.started").length, 1);
  const serialized = JSON.stringify(replay);
  assert.ok(serialized.includes("OWNED_REASONING_ATTEMPT_1"));
  assert.ok(!serialized.includes("OWNED_REASONING_ATTEMPT_2")); assert.ok(!serialized.includes("OWNED_REASONING_ATTEMPT_3"));
  assert.ok(serialized.includes("RECOVERED_OWNED_ANSWER"));
  assert.equal(replay.filter(row => row.event.type === "tool.started").length, 0);
  mode = "cancel"; calls = 0;
  const sent = new Promise<void>(done => { emptySent = done; });
  const cancelled = await start("Cancel the owned replay during its real backoff.");
  await sent;
  const response = await api.json(`/api/sessions/${sessionId}/runs/${cancelled.id}/cancel`, {}, "POST");
  assert.equal(response.status, 202, await response.clone().text());
  assert.equal((await settle(cancelled)).status, "cancelled");
  // Exceed both unchanged production delays before checking provider count.
  await new Promise(done => setTimeout(done, 850)); assert.equal(calls, 1);
  const cancelledEvents = await events(cancelled);
  assert.equal(cancelledEvents.filter(row => row.event.type === "run.cancelled").length, 1);
  assert.ok(!cancelledEvents.some(row => row.event.type === "run.completed" || row.event.type === "tool.started"));
  // The Adapter may acknowledge cancellation before delivering the tentative reasoning event.
  assert.ok(cancelledEvents.filter(row => row.event.type === "assistant.response.started").length <= 1);
  mode = "visible"; calls = 0; emptySent = undefined;
  const visible = await start("This visible answer is never replayed."); assert.equal((await settle(visible)).status, "completed"); assert.equal(calls, 1);
  assert.ok(JSON.stringify(await events(visible)).includes("VISIBLE_OWNED_ANSWER"));
  await api.stop(); await api.start();
  assert.deepEqual(await events(recovered), replay); assert.deepEqual(await events(cancelled), cancelledEvents);
});
