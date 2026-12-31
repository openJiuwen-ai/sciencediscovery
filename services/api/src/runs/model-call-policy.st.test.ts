// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
import type { ServerResponse } from "node:http";
import type { SessionRun } from "@sciencediscovery/schema";
import { UNTITLED_SESSION_TITLE } from "@sciencediscovery/schema";
import { apiFixture, ownedHttp } from "../http.fixture.js";
import { waitFor } from "../native-artifact.fixture.js";
import { SessionStore } from "../store.js";

/**
 * #3170: auxiliary calls are identifiable and resends are safe for RL rollouts.
 *
 * The issue's scenario: a training gateway records answer A, the connection
 * drops before the client sees it, and the resend produces B — two answers for
 * one turn, both rewarded. The fix is visible on the upstream wire, so this
 * case drives a real run through the public API against a loopback model that
 * records every request's purpose and turn id, and can drop a connection after
 * "recording" an answer exactly as that gateway did.
 */

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "swarm:required", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:none"],
});

type Seen = { purpose: string; requestId?: string; stream: boolean; body: string };

async function setup(t: Parameters<typeof apiFixture>[0], options: {
  /** Drop the socket before the first byte of the response, once per matching request. */
  drop?: (seen: Seen) => boolean;
} = {}) {
  const seen: Seen[] = [];
  // The training gateway records the first answer of each turn and then the
  // connection drops; a resend of that same turn goes through intact.
  const dropped = new Set<string>();
  const model = await ownedHttp(async (request, response) => {
    let input = ""; for await (const chunk of request) input += chunk;
    const body = JSON.parse(input) as Record<string, unknown>;
    const row: Seen = {
      purpose: String(request.headers["x-sd-request-purpose"] ?? ""),
      requestId: typeof request.headers["x-request-id"] === "string" ? request.headers["x-request-id"] : undefined,
      stream: body.stream !== false,
      body: input,
    };
    seen.push(row);
    const turnKey = row.requestId ?? input;
    if (options.drop?.(row) && !dropped.has(turnKey)) {
      dropped.add(turnKey);
      request.socket.destroy();
      return;
    }
    const content = row.purpose === "title" ? "Owned title" : "Owned answer";
    response.setHeader("content-type", row.stream ? "text/event-stream" : "application/json");
    if (!row.stream) {
      response.end(JSON.stringify({ id: "owned", object: "chat.completion", model: "owned-model",
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }] }));
      return;
    }
    response.write(`data: ${JSON.stringify({ id: "owned", object: "chat.completion.chunk", model: "owned-model",
      choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] })}\n\n`);
    response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  t.after(model.close);
  const api = await apiFixture(t);
  await api.stop();
  const store = new SessionStore(api.root); await store.load();
  const profile = await store.createModel({ name: "owned protocol", model: "owned-model", apiProtocol: "openai-chat-completions",
    apiVariant: "openai", apiToken: "owned-token", baseUrl: `${model.url}/v1` });
  await store.replaceGlobalSettings({ modelId: profile.id });
  const project = await store.createProject("owned rollouts");
  // An untitled Session gets a local provisional title on its first run and a
  // model-refined one right after — the auxiliary call this issue is about.
  const session = await store.createSession(project.id, UNTITLED_SESSION_TITLE, {}, {}, { allowUnconfiguredModel: true });
  store.close();
  await api.start();
  const read = async (id: string) => await (await api.request(`/api/sessions/${session.id}/runs/${id}`)).json() as SessionRun;
  const settle = async (id: string) => waitFor(() => read(id), row => !["queued", "running"].includes(row.status), 30_000);
  const send = async (content: string, modelCallPolicy?: Record<string, unknown>) => {
    const response = await api.json(`/api/sessions/${session.id}/runs`, { content, ...(modelCallPolicy ? { modelCallPolicy } : {}) }, "POST");
    const text = await response.text();
    return { status: response.status, text, run: response.status === 201 ? JSON.parse(text) as SessionRun : undefined };
  };
  // The title is refined after the run is queued, off the run's own path.
  const titleCalls = () => waitFor(() => Promise.resolve(seen.filter(row => row.purpose === "title").length),
    count => count > 0, 10_000).catch(() => 0);
  return { api, session, seen, read, settle, send, titleCalls };
}

test("#3170 the upstream wire names each call's purpose and a new turn gets a new request id", async t => {
  const f = await setup(t);
  const first = await f.send("first question");
  assert.equal(first.status, 201, first.text);
  const run1 = await f.settle(first.run!.id);
  assert.equal(run1.status, "completed", run1.error ?? "the first run did not complete");
  const second = await f.send("second question");
  assert.equal(second.status, 201, second.text);
  const run2 = await f.settle(second.run!.id);
  assert.equal(run2.status, "completed");

  assert.ok(await f.titleCalls() > 0, "the provisional title was refined by an auxiliary call");
  const main = f.seen.filter(row => row.purpose === "main");
  assert.ok(main.length >= 2, `expected a main turn per run, saw ${JSON.stringify(f.seen.map(row => row.purpose))}`);
  assert.equal(f.seen.length, main.length + f.seen.filter(row => row.purpose === "title").length,
    "a plain run makes main and title calls only");
  const firstTurn = main[0]!.requestId, secondTurn = main.at(-1)!.requestId;
  assert.ok(firstTurn && secondTurn, "each main turn carries a request id");
  assert.notEqual(firstTurn, secondTurn, "a new model turn is a new request id, not a resend of the old one");
  assert.ok(f.seen.filter(row => row.purpose === "title").every(row => row.requestId === undefined),
    "an auxiliary call is not part of the agent's turn and carries no turn id");
});

test("#3170 a run that disables auxiliary calls makes no title call", async t => {
  const f = await setup(t);
  const { status, text, run } = await f.send("rollout question", { disableAuxiliaryCalls: true });
  assert.equal(status, 201, text);
  const settled = await f.settle(run!.id);
  assert.equal(settled.status, "completed");
  assert.deepEqual(settled.modelCallPolicy, { disableAuxiliaryCalls: true }, "the run records the policy it was given");
  await new Promise(done => setTimeout(done, 500));
  assert.equal(await f.titleCalls(), 0, "no title call may reach the model");
  assert.deepEqual([...new Set(f.seen.map(row => row.purpose))], ["main"]);
  const session = await (await f.api.request(`/api/sessions/${f.session.id}`)).json() as { title: string };
  assert.notEqual(session.title, "Owned title", "the model-refined title must not be applied");
  assert.notEqual(session.title, UNTITLED_SESSION_TITLE, "the local provisional title is still set without a model call");
});

test("#3170 a dropped connection is not resent when the run pins zero retries", async t => {
  const f = await setup(t, { drop: row => row.purpose === "main" });
  const { status, text, run } = await f.send("recorded then dropped", { modelRequestRetries: 0 });
  assert.equal(status, 201, text);
  const settled = await f.settle(run!.id);
  assert.equal(settled.status, "failed", "the run fails fast instead of producing a second answer");
  const main = f.seen.filter(row => row.purpose === "main");
  assert.equal(main.length, 1, `exactly one request reaches the model, saw ${main.length}`);
  assert.ok(main[0]!.requestId, "the one attempt still names its turn, so the gateway can look up what it recorded");
});

test("#3170 a resend after a dropped connection reuses the turn's request id", async t => {
  const f = await setup(t, { drop: row => row.purpose === "main" });
  const { status, text, run } = await f.send("recorded then dropped", { modelRequestRetries: 2 });
  assert.equal(status, 201, text);
  const settled = await f.settle(run!.id);
  assert.equal(settled.status, "completed", settled.error ?? "the resend should complete the turn");
  const main = f.seen.filter(row => row.purpose === "main");
  assert.equal(main.length, 2, "the policy allows the resend");
  assert.ok(main[0]!.requestId, "the first attempt carries the turn's request id");
  assert.equal(main[0]!.requestId, main[1]!.requestId, "the resend is the same turn: the gateway can dedupe it");
  assert.equal(main[0]!.body, main[1]!.body, "and the same bytes");
});

test("#3170 a malformed policy is refused at enqueue with 400", async t => {
  const f = await setup(t);
  for (const policy of [{ modelRequestRetries: 9 }, { modelRequestRetries: -1 }, { disableAuxiliaryCalls: "yes" }, { surprises: true }, "none"]) {
    const { status, text } = await f.send("rollout", policy as Record<string, unknown>);
    assert.equal(status, 400, `${JSON.stringify(policy)} should be refused: ${text}`);
  }
  assert.deepEqual(f.seen, [], "a refused run never reaches the model");
});

/** Point the API at Hyperbot the way a deployment does; `gatewayToken` selects the gateway route. */
function hyperbotEnv(t: Parameters<typeof apiFixture>[0], gatewayToken?: string) {
  const names = ["SCIENCE_AGENT_EXECUTOR", "SCIENCE_AGENT_HYPERBOT_URL", "SCIENCE_AGENT_HYPERBOT_TOKEN",
    "SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE", "SCIENCE_AGENT_HYPERBOT_MODEL", "SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN"];
  const previous = names.map(name => [name, process.env[name]] as const);
  process.env.SCIENCE_AGENT_EXECUTOR = "hyperbot";
  process.env.SCIENCE_AGENT_HYPERBOT_URL = "http://127.0.0.1:1";
  process.env.SCIENCE_AGENT_HYPERBOT_TOKEN = "owned-hyperbot-token-0123456789";
  process.env.SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE = "owned-model-route";
  process.env.SCIENCE_AGENT_HYPERBOT_MODEL = "owned-model";
  if (gatewayToken) process.env.SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN = gatewayToken;
  else delete process.env.SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN;
  t.after(async () => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

test("#3170 a policy is refused at enqueue with 400 on Hyperbot's fixed route, which cannot honour it", async t => {
  hyperbotEnv(t);
  const f = await setup(t);
  for (const policy of [{ modelRequestRetries: 0 }, { disableAuxiliaryCalls: true }]) {
    const { status, text } = await f.send("rollout", policy);
    assert.equal(status, 400, `${JSON.stringify(policy)} should be refused on the fixed route: ${text}`);
    assert.match(text, /Hyperbot fixed executor/);
    assert.match(text, /SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN/);
  }
  // Without a policy the fixed route still accepts the run: the refusal names the
  // policy, not the executor.
  assert.equal((await f.send("plain rollout")).status, 201);
  assert.deepEqual(f.seen, [], "a refused run never reaches the model");
});

test("#3170 a policy is accepted on Hyperbot's gateway route, where the local gateway enforces it", async t => {
  hyperbotEnv(t, "owned-hyperbot-gateway-0123456789");
  const f = await setup(t);
  const { status, text, run } = await f.send("rollout", { modelRequestRetries: 0 });
  assert.equal(status, 201, `the gateway route enforces the policy, so the run is created: ${text}`);
  assert.deepEqual(run?.modelCallPolicy, { modelRequestRetries: 0 }, "the policy is stored on the run for the gateway to apply");
});
