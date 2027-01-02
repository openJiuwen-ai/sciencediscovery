// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type { ServerResponse } from "node:http";
import type { TestContext } from "node:test";
import { createLocalSessionTitle, type ModelInvocationUsage, type SessionDetail, type SessionRun, type SessionUsageSummary } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { agentApiFixture } from "../../../test/helpers/agent-api-fixture.js";
import { ownedHttp } from "./http.fixture.js";
import { waitFor } from "./native-artifact.fixture.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "agent:required", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:mock"],
});

type Body = { stream?: boolean; messages: Array<{ role: string; content: string }>; temperature?: number; thinking?: { type: string } };
type Reply = { status: number; data: unknown };
const completion = (title: string | undefined, finish = "stop", tokens?: [number, number], reasoning?: string): Reply => ({
  status: 200,
  data: { choices: [{ finish_reason: finish, message: { role: "assistant", content: title, reasoning_content: reasoning } }],
    ...(tokens ? { usage: { prompt_tokens: tokens[0], completion_tokens: tokens[1], total_tokens: tokens[0] + tokens[1] } } : {}) },
});
const reject = (status: number): Reply => ({ status, data: { error: { message: "Owned provider refused these parameters" } } });

async function read<T>(response: Response, status = 200): Promise<T> {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

async function setup(t: TestContext, modelName: string, replies: Reply[]) {
  const naming: Array<{ input: Body; auth?: string }> = [];
  const unexpected: Body[] = [];
  const payloads = [...replies];
  let pending: { response: ServerResponse; reply: Reply } | undefined;
  const control = { hold: false };
  const finish = (response: ServerResponse, reply: Reply) => {
    if (!response.destroyed) response.writeHead(reply.status, { "content-type": "application/json" }).end(JSON.stringify(reply.data));
  };
  const model = await ownedHttp(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Body;
    if (input.stream) {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end('data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"Owned research result."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
      return;
    }
    if (input.messages.some(message => message.role === "user" && message.content.includes("<first_message>"))) {
      naming.push({ input, auth: request.headers.authorization });
      const reply = payloads.shift();
      if (reply) {
        if (control.hold) pending = { response, reply };
        else finish(response, reply);
        return;
      }
    }
    unexpected.push(input);
    finish(response, reject(500));
  });
  const release = () => {
    control.hold = false;
    if (pending) {
      finish(pending.response, pending.reply);
      pending = undefined;
    }
  };
  t.after(async () => { release(); await model.close(); });
  const api = await agentApiFixture(t, { model: modelName, token: "owned-naming-key" });
  await read(await api.json("/api/models", {
    name: "Owned naming gateway", model: modelName, apiProtocol: "openai-chat-completions",
    apiVariant: "openai", apiToken: "owned-naming-key", baseUrl: model.url + "/v1",
  }, "POST"), 201);
  const project = await read<{ firstSession: { id: string; title: string; createdAt: string } }>(
    await api.json("/api/projects", { name: "Owned automatic titles" }, "POST"), 201);
  const { id, createdAt } = project.firstSession;
  const scope = `/api/sessions/${id}`;
  const detail = async () => read<SessionDetail>(await api.request(scope));
  const start = async (content: string) => read<SessionRun>(await api.json(`${scope}/runs`, { content }, "POST"), 201);
  const settled = (run: SessionRun) => waitFor(async () => read<SessionRun>(await api.request(`${scope}/runs/${run.id}`)),
    record => !["queued", "running"].includes(record.status));
  const usage = async () => (await read<SessionUsageSummary>(await api.request(`${scope}/usage`))).invocations
    .filter(row => row.invocationKind === "session-naming");
  async function named(run: SessionRun, title: string) {
    assert.equal((await settled(run)).status, "completed");
    assert.equal((await waitFor(detail, value => value.title === title)).title, title);
    const entries = await waitFor(usage, rows => rows.length > 0);
    const entry = entries.find(row => row.runId === run.id);
    assert.ok(entry);
    assert.equal(entries.length, 1);
    assert.deepEqual(unexpected, []);
    return entry as ModelInvocationUsage;
  }
  return { api, scope, createdAt, control, release, detail, start, settled, usage, named, naming };
}

test("a strict DeepSeek-compatible gateway receives the bounded title request then the compatible fallback", async t => {
  const f = await setup(t, "family/deepseek-chat", [reject(422), completion("Summary of local notes", "stop", [12, 4])]);
  const run = await f.start("Review observations in these local notes.");
  const usage = await f.named(run, "Summary of local notes");
  assert.equal(f.naming.length, 2);
  assert.ok(f.naming[0]!.input.thinking);
  assert.equal(f.naming[1]!.input.thinking, undefined);
  assert.ok(f.naming.every(call => call.auth === "Bearer owned-naming-key"));
  assert.equal(usage.totalTokens, 16);
});

test("a gateway which only accepts its default temperature gets one corrected naming request", async t => {
  const f = await setup(t, "owned-model", [reject(400), completion("Local writing objectives", "stop", [5, 2])]);
  const run = await f.start("Establish the main writing objectives for this session.");
  const usage = await f.named(run, "Local writing objectives");
  assert.deepEqual(f.naming.map(call => call.input.temperature), [0, undefined]);
  assert.ok(f.naming.every(call => !call.input.thinking));
  assert.equal(usage.inputTokens, 5);
  assert.equal(usage.outputTokens, 2);
});

test("provider reasoning without a visible title retries once and records the two successful HTTP responses together", async t => {
  const f = await setup(t, "deepseek-chat", [
    completion(undefined, "length", [7, 20], "Owned internal scratchpad"), completion("Notes for comparisons", "stop", [7, 5]),
  ]);
  const run = await f.start("Compare sample notes and summarize the differences.");
  const usage = await f.named(run, "Notes for comparisons");
  assert.deepEqual(f.naming.map(call => call.input.thinking?.type), ["disabled", undefined]);
  assert.deepEqual([usage.inputTokens, usage.outputTokens, usage.totalTokens], [14, 25, 39]);
  assert.ok(!(await f.detail()).title.includes("scratchpad"));
});

test("a provider-truncated title is resummarized as a complete phrase that stays after restart", async t => {
  const f = await setup(t, "owned-model", [
    completion("A title beginning but truncated…", "length", [9, 6]), completion("Baseline comparison summary", "stop", [13, 5]),
  ]);
  const prompt = "Review the baseline comparison from our notes.";
  const run = await f.start(prompt);
  const usage = await f.named(run, "Baseline comparison summary");
  assert.equal(f.naming.length, 2);
  const user = f.naming[1]!.input.messages.find(message => message.role === "user");
  assert.match(user?.content ?? "", /previous response was too long or incomplete/);
  assert.ok(user?.content.includes(prompt));
  assert.equal(usage.totalTokens, 33);
  await f.api.stop(); await f.api.start();
  assert.equal((await f.detail()).title, "Baseline comparison summary");
  assert.equal((await f.usage())[0]?.invocationId, usage.invocationId);
});

test("a valid rewrite with incomplete provider accounting keeps its title and reports unknown naming usage", async t => {
  const f = await setup(t, "owned-model", [
    completion("The start of a whole paragraph rather than an appropriate heading", "stop"),
    completion("Evidence log summary", "stop", [13, 6]),
  ]);
  const run = await f.start("Give a topic to the new evidence log.");
  const usage = await f.named(run, "Evidence log summary");
  assert.equal(f.naming.length, 2);
  assert.equal(usage.usageStatus, "provider-not-reported");
  assert.deepEqual([usage.inputTokens, usage.outputTokens, usage.totalTokens], [null, null, null]);
});

test("if both title attempts are incomplete the local provisional title and run remain durable", async t => {
  const messages: string[] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => { messages.push(args.join(" ")); });
  const f = await setup(t, "owned-model", [
    completion("First unfinished heading…", "length", [7, 18]),
    completion("Second unfinished heading…", "length", [7, 18]),
  ]);
  const prompt = "A short user-authored starting point";
  const run = await f.start(prompt);
  assert.equal((await f.settled(run)).status, "completed");
  await waitFor(async () => messages, rows => rows.some(message => message.includes("over-budget or incomplete title after resummarizing")));
  assert.equal(f.naming.length, 2);
  const provisional = createLocalSessionTitle(prompt, f.createdAt);
  assert.equal((await f.detail()).title, provisional);
  assert.deepEqual(await f.usage(), []);
  await f.api.stop(); await f.api.start();
  assert.equal((await f.detail()).title, provisional);
});

test("archiving after the task finishes preserves the provisional title when its pending model response arrives", async t => {
  const warnings: string[] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => { warnings.push(args.join(" ")); });
  const f = await setup(t, "owned-model", [completion("Late automatic name", "stop", [6, 3])]);
  f.control.hold = true;
  const prompt = "Owned notes awaiting a title";
  const run = await f.start(prompt);
  try {
    await waitFor(async () => f.naming, asks => asks.length > 0);
    assert.equal((await f.settled(run)).status, "completed");
    const archived = await read<SessionDetail>(await f.api.json(`${f.scope}/archive`, {}, "POST"));
    assert.ok(archived.archivedAt);
    f.release();
    await waitFor(async () => warnings.some(message => /refined Session title.*archived/i.test(message))
      || (await f.usage()).some(row => row.runId === run.id), Boolean);
    const detail = await f.detail();
    assert.ok(detail.archivedAt);
    assert.equal(detail.title, createLocalSessionTitle(prompt, f.createdAt));
  } finally { f.release(); }
});
