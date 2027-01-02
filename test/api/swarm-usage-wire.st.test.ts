// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { ModelProfile, ModelUsageAnalyticsSummary, Session, SessionRun, SessionRunEvent, SessionUsageSummary } from "../../packages/schema/src/index.js";
import { nativeArtifactFixture, waitFor } from "../../services/api/src/native-artifact.fixture.js";
import { createTest } from "../support/tagged/compat.mjs";
import { verifySwarmRuntime } from "./swarm-runtime.fixture.js";

const { test, before } = createTest(import.meta.url, {
  tags: ["category:st", "tier:l2", "os:linux", "arch:amd64", "arch:arm64", "model:mock", "swarm:required", "status:external"],
});
before(verifySwarmRuntime);

type Reply = { usage?: object; read?: boolean; status?: number; hold?: boolean };
const answer = "The recorded concentration is stable.";

function usage(prompt: number, completion: number, details: { cached?: number; written?: number; reasoning?: number } = {}) {
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion,
    prompt_tokens_details: { cached_tokens: details.cached, cache_write_tokens: details.written },
    completion_tokens_details: { reasoning_tokens: details.reasoning } };
}

async function json<T>(response: Response, status = 200): Promise<T> {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

async function setup(t: TestContext) {
  const replies: Reply[] = [];
  const calls: Array<{ model: unknown; reply: Reply }> = [];
  let held = false;
  const f = await nativeArtifactFixture(t, {}, (body, response) => {
    if (body.stream === false) return false;
    const reply = replies.shift();
    assert.ok(reply, "An unexpected task request reached the loopback provider");
    calls.push({ model: body.model, reply });
    if (reply.hold) {
      held = true;
      response.once("close", () => { held = false; });
      return true;
    }
    if (reply.status) {
      response.writeHead(reply.status, { "content-type": "application/json" }).end('{"error":{"message":"Owned provider rejected the follow-up"}}');
      return true;
    }
    const delta = reply.read
      ? { role: "assistant", tool_calls: [{ index: 0, id: `owned-reading-${calls.length}`, type: "function", function: { name: "read_file", arguments: '{"path":"calibration-input.txt"}' } }] }
      : { role: "assistant", content: answer };
    const first = { choices: [{ index: 0, delta, finish_reason: null }] };
    const last = { choices: [{ index: 0, delta: {}, finish_reason: reply.read ? "tool_calls" : "stop" }], usage: reply.usage };
    response.writeHead(200, { "content-type": "text/event-stream" }).end(`data: ${JSON.stringify(first)}\n\ndata: ${JSON.stringify(last)}\n\ndata: [DONE]\n\n`);
    return true;
  });
  await json(await f.api.json("/api/memory/settings", { enabled: false }));
  const root = (id: string) => `/api/sessions/${id}`;
  const start = (id: string, prompt: string) => f.api.json(`${root(id)}/runs`, { content: prompt }, "POST").then(response => json<SessionRun>(response, 201));
  const settle = (run: SessionRun) => waitFor(() => f.api.request(`${root(run.sessionId)}/runs/${run.id}`).then(response => json<SessionRun>(response)),
    row => !["queued", "running", "blocked"].includes(row.status), 40_000);
  const run = async (id: string, prompt: string, ...next: Reply[]) => {
    replies.push(...next);
    const terminal = await settle(await start(id, prompt));
    assert.equal(replies.length, 0);
    return terminal;
  };
  const summary = (id: string) => f.api.request(`${root(id)}/usage`).then(response => json<SessionUsageSummary>(response));
  const task = async (run: SessionRun) => {
    const read = () => summary(run.sessionId);
    const found = await waitFor(read, result => result.invocations.some(row => row.runId === run.id && row.invocationKind === "task"));
    const tasks = found.invocations.filter(row => row.runId === run.id && row.invocationKind === "task");
    assert.equal(tasks.length, 1);
    return tasks[0]!;
  };
  const seed = () => f.upload("calibration-input.txt", "Initial calibration reference 0.48.");
  const events = (run: SessionRun) => f.api.request(`${root(run.sessionId)}/runs/${run.id}/events`).then(response => json<SessionRunEvent[]>(response));
  const analyticsPath = (values: Record<string, string> = {}, format?: string) => `/api/usage/analytics${format ? "/export" : ""}?${new URLSearchParams({
    projectId: f.project.id, includeExchangeRates: "false", ...values, ...(format ? { format } : {}),
  })}`;
  const analytics = (values?: Record<string, string>) => f.api.request(analyticsPath(values)).then(response => json<ModelUsageAnalyticsSummary>(response));
  return { ...f, analytics, analyticsPath, calls, events, held: () => held, replies, root, run, seed, settle, start, summary, task };
}

test("actual Swarm combines provider-reported tool and final turn usage into one invocation with distinct cache and reasoning sums", async t => {
  const f = await setup(t);
  await f.seed();
  const run = await f.run(f.sessionId, "Read the calibration and account for both model steps.",
    { read: true, usage: usage(15, 5, { cached: 3, written: 4, reasoning: 2 }) }, { usage: usage(20, 7, { cached: 8, reasoning: 3 }) });
  assert.equal(run.status, "completed");
  const used = await f.task(run);
  assert.deepEqual([used.inputTokens, used.outputTokens, used.totalTokens], [35, 12, 47]);
  assert.deepEqual([used.cacheReadTokens, used.cacheWriteTokens, used.reasoningTokens], [11, 4, 5]);
  assert.equal(used.turnsRecorded, 2);
  assert.equal(used.usageStatus, "reported");
  const rows = (await f.events(run)).filter(row => row.event.type === "model.usage");
  assert.equal(rows.length, 2);
  await f.api.stop();
  await f.api.start();
  assert.deepEqual(await f.task(run), used);
});

test("an unreported final Swarm model turn preserves the already reported tool spend and unknown optional fields", async t => {
  const f = await setup(t);
  await f.seed();
  const run = await f.run(f.sessionId, "Read the reference before the provider omits its final usage.", { read: true, usage: usage(8, 3) }, {});
  assert.equal(run.status, "completed");
  const row = await f.task(run);
  assert.deepEqual([row.inputTokens, row.outputTokens, row.totalTokens], [8, 3, 11]);
  assert.equal(row.cacheReadTokens, null);
  assert.equal(row.reasoningTokens, null);
  assert.equal(row.usageStatus, "reported");
  assert.equal(f.calls.length, 2);
});

test("a Swarm invocation with wholly missing token counts remains unknown in the usage report", async t => {
  const f = await setup(t);
  const run = await f.run(f.sessionId, "Let the provider omit the complete usage block.", {});
  assert.equal(run.status, "completed");
  const row = await f.task(run);
  assert.deepEqual([row.inputTokens, row.outputTokens, row.totalTokens], [null, null, null]);
  assert.equal(row.usageStatus, "provider-not-reported");
  const report = await f.analytics({ modelProfileId: row.modelProfileId });
  assert.equal(report.overview.reporting?.reportedTotalCount, 0);
  const related = (await f.summary(f.sessionId)).invocations.filter(item => item.modelProfileId === row.modelProfileId);
  assert.equal(report.overview.reporting?.invocationCount, related.length);
  assert.ok(related.some(item => item.id === row.id));
});

test("explicit zero-token counts from Swarm stay reported in the analytics instead of being marked as missing", async t => {
  const f = await setup(t);
  const run = await f.run(f.sessionId, "Observe an explicitly zero-metered provider response.", { usage: usage(0, 0, { cached: 0 }) });
  assert.equal(run.status, "completed");
  const row = await f.task(run);
  assert.deepEqual([row.inputTokens, row.outputTokens, row.totalTokens, row.cacheReadTokens], [0, 0, 0, 0]);
  assert.equal(row.usageStatus, "reported");
  const report = await f.analytics({ modelProfileId: row.modelProfileId });
  assert.equal(report.overview.reporting?.reportedTotalCount, 1);
  assert.equal(report.overview.reporting?.reportedInputCount, 1);
  assert.equal(report.overview.totalTokens, 0);
});

test("a provider rejection after a successful Swarm tool turn keeps that spend in the failed invocation", async t => {
  const f = await setup(t);
  await f.seed();
  const run = await f.run(f.sessionId, "Keep the cost of the completed tool step when the follow-up is refused.",
    { read: true, usage: usage(6, 4) }, { status: 401 });
  assert.equal(run.status, "failed");
  assert.equal(run.assistantMessageId, undefined);
  const row = await f.task(run);
  assert.equal(row.outcome, "failed");
  assert.equal(row.totalTokens, 10);
  const report = await f.analytics({ modelProfileId: row.modelProfileId });
  assert.equal(report.overview.totalTokens, 10);
});

test("cancelling a live Swarm follow-up preserves the earlier model spend without billing the unfinished turn", async t => {
  const f = await setup(t);
  await f.seed();
  f.replies.push({ read: true, usage: usage(10, 5) }, { hold: true });
  const run = await f.start(f.sessionId, "Keep the completed reading and cancel while the next response waits.");
  await waitFor(async () => f.held(), ready => ready);
  await json(await f.api.request(`${f.root(f.sessionId)}/runs/current/cancel`, { method: "POST" }));
  assert.equal((await f.settle(run)).status, "cancelled");
  const row = await f.task(run);
  assert.equal(row.outcome, "cancelled");
  assert.equal(row.totalTokens, 15);
  assert.equal((await f.events(run)).filter(item => item.event.type === "run.cancelled").length, 1);
  assert.equal(f.calls.length, 2);
});

test("the analytics CSV quotes the actual Swarm model profile label and honors its profile filter", async t => {
  const f = await setup(t);
  const label = 'Calibration, "primary"';
  const selected = await json<ModelProfile>(await f.api.json("/api/models", { name: label, model: "csv-calibration", baseUrl: f.modelUrl,
    apiProtocol: "openai-chat-completions", apiVariant: "openai", apiToken: "owned-csv-key" }, "POST"), 201);
  const sibling = await json<Session>(await f.api.json(`/api/projects/${f.project.id}/sessions`, { title: "Unrelated comparison profile" }, "POST"), 201);
  await json(await f.api.json(`${f.root(f.sessionId)}/settings`, { modelId: selected.id }));
  assert.equal((await f.run(f.sessionId, "Record usage for the CSV named profile.", { usage: usage(22, 8) })).status, "completed");
  assert.equal((await f.run(sibling.id, "Record usage for the unrelated comparison profile.", { usage: usage(2, 3) })).status, "completed");
  const filter = { modelProfileId: selected.id };
  const data = await f.analytics(filter);
  assert.equal(data.overview.totalTokens, 30);
  assert.equal(data.dailyByModel.length, 1);
  const csv = await f.api.request(f.analyticsPath(filter, "csv"));
  assert.equal(csv.status, 200);
  const lines = (await csv.text()).trimEnd().split(/\r?\n/u);
  assert.equal(lines.length, 2);
  assert.ok(lines[1]?.includes(`"Calibration, ""primary""","${selected.id}","csv-calibration","22","8"`), lines[1] ?? "No usage row in the CSV");
});
