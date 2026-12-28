/**
 * E2E-META
 * Purpose: Verify the M10 Program evolution server contracts, boundary-run rendering and API edge cases through the Desktop System ST product fixture.
 * Steps:
 *   1. Exercise the evolve draft validation and direction-block refusal/create path against the real loopback API with a controlled model.
 *   2. Seed malformed/deep/unknown-failure historical runs into the real EvolutionStore and render them in the Desktop panel.
 *   3. Call the real evolve HTTP routes for auth, cursors, candidates, stop idempotency, retry refusals and deletion cleanup.
 * Environment: Desktop Chromium with a loopback Control API and an isolated Store. JiuwenSwarm is attached when the system fixture starts.
 * Type: mocked
 * LLM: Deterministic local model responses when a test sends a turn.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: Loopback evolve/stub endpoints only, owned by the test worker.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, app state and temporary files.
 */
// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

import { replyWithDiscovery } from "../../../test/helpers/tool-discovery.mjs";
import { seedEvolveScenario } from "./evolve-history.fixture.js";
import { expect, test as base, type Product } from "./system-fixture.js";

interface FakeEvolveSidecar {
  origin: string;
  token: string;
  stopCalls: () => number;
  runRequests: () => number;
}

const test = base.extend<{}, { evolveSidecar: FakeEvolveSidecar }>({
  evolveSidecar: [async ({}, use) => {
    const token = `evolve-internal-${randomUUID()}`;
    let stopCalls = 0;
    let runRequests = 0;
    const sendJson = (response: ServerResponse, status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
      const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
      if (request.method === "GET" && path === "/health") {
        sendJson(response, 200, { engine: "stub", running: false, sandbox_local: true, status: "healthy" });
        return;
      }
      if (request.method === "POST" && /^\/runs\/readiness-[^/]+\/stop$/.test(path)) {
        sendJson(response, 200, { stopped: false });
        return;
      }
      if (request.method === "POST" && /^\/runs\/[^/]+\/stop$/.test(path)) {
        stopCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 250));
        sendJson(response, 200, { stopped: false });
        return;
      }
      if (request.method === "POST" && path === "/probe") {
        sendJson(response, 200, { baseline: 0.5, flat: false, label: "fixture", worsened: 0.2 });
        return;
      }
      if (request.method === "POST" && path === "/runs") {
        runRequests += 1;
        response.writeHead(200, { "content-type": "application/x-ndjson" });
        const now = new Date().toISOString();
        const events = [
          { algorithm: body.algorithm ?? "puct", scorecardHash: body.scorecard_hash ?? "sha256:fixture", type: "search_started" },
          { baselineScore: 0.5, codeHash: "sha256:fixture-root", nodeIndex: 0, type: "seeded" },
          {
            changeSummary: "Fixture candidate",
            codeHash: "sha256:fixture-child",
            depth: 1,
            nodeIndex: 1,
            parentIndex: 0,
            score: 0.6,
            valid: true,
            type: "expanded",
          },
          { criteria: {}, gateScore: 0.6, nodeIndex: 1, reward: 0.6, rolloutScore: 0.6, type: "evaluated" },
          { accepted: true, nodeIndex: 1, type: "merged" },
          { bestNodeIndex: 1, candidates: 2, status: "succeeded", type: "search_finished" },
        ];
        for (let index = 0; index < events.length; index += 1) {
          response.write(`${JSON.stringify({ sequence: index + 1, createdAt: now, event: events[index] })}\n`);
        }
        response.end();
        return;
      }
      sendJson(response, 404, { detail: "not found" });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      await use({
        origin: `http://127.0.0.1:${port}`,
        runRequests: () => runRequests,
        stopCalls: () => stopCalls,
        token,
      });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, { scope: "worker" }],
  productEnvironment: [async ({ evolveSidecar }, use) => {
    await use({
      SCIENCE_AGENT_EVOLVE_INTERNAL_TOKEN: evolveSidecar.token,
      SCIENCE_AGENT_EVOLVE_URL: evolveSidecar.origin,
    });
  }, { scope: "worker" }],
});

const tags = [
  "@category:st",
  "@status:reviewed",
  "@isolation:global",
  "@os:linux",
  "@arch:amd64",
  "@arch:arm64",
  "@model:mock",
  "@mocked",
];

// The desktop copy assertions below are the zh-CN strings the product shows.
test.use({ desktopLanguage: "zh-CN" });

function sendJsonReply(response: ServerResponse, content: string) {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({
    choices: [{ message: { content, role: "assistant" }, finish_reason: "stop" }],
    usage: { completion_tokens: 6, prompt_tokens: 10, total_tokens: 16 },
  }));
}

/** A scripted OpenAI-compatible loopback provider for draft errors and the
 *  agent's create_evolve_run tool call. */
async function startLoopbackProvider() {
  let pendingToolId: string | undefined;
  let lastToolResult = "";
  const calls: string[] = [];
  const proposal = {
    algorithm: "puct",
    expansions: 4,
    howScored: "Judge clarity from 0 to 1",
    mode: "llm_judge",
    rubric: "Score clarity from 0 to 1.",
    scaleMax: 1,
    split: { gateShards: 4, rolloutShards: 4, seed: 13, shardRows: 1, testShards: 0, trainRows: null },
    statement: "Tune policy from a selected JSON scope",
    workers: 1,
  };
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = raw ? JSON.parse(raw) as {
      messages?: Array<{ role?: string; content?: unknown; tool_call_id?: string }>;
      model?: string;
      stream?: boolean;
      tools?: unknown[];
    } : {};
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    calls.push(path);
    const mode = path.split("/")[1];
    if (mode === "valid") {
      sendJsonReply(response, JSON.stringify({ baseline: { fixed: 32, weight: 1 }, editable: ["weight", "missing"] }));
      return;
    }
    if (mode === "nonjson") {
      sendJsonReply(response, "Not a JSON draft");
      return;
    }
    if (mode === "status401") {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "unauthorized" } }));
      return;
    }
    if (mode === "status429") {
      response.writeHead(429, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "rate limited" } }));
      return;
    }
    if (mode === "agent") {
      const messages = body.messages ?? [];
      const last = messages.at(-1);
      if (last?.role === "user") {
        pendingToolId = undefined;
        lastToolResult = "";
      }
      const createResult = pendingToolId === undefined
        ? undefined
        : messages.find((message) => message.role === "tool" && message.tool_call_id === pendingToolId);
      if (createResult) {
        lastToolResult = typeof createResult.content === "string"
          ? createResult.content
          : JSON.stringify(createResult.content ?? "");
      }
      if (createResult) {
        if (body.stream) {
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "工具调用已结束。" }, finish_reason: null, index: 0 }] })}\n\n`);
          response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop", index: 0 }], usage: { completion_tokens: 4, prompt_tokens: 5, total_tokens: 9 } })}\n\n`);
          response.end("data: [DONE]\n\n");
        } else {
          sendJsonReply(response, "工具调用已结束。");
        }
        return;
      }
      if (replyWithDiscovery(body, ["create_evolve_run"], response)) return;
      pendingToolId = `create-evolve-${randomUUID()}`;
      const call = {
        function: { arguments: JSON.stringify(proposal), name: "create_evolve_run" },
        id: pendingToolId,
        index: 0,
        type: "function",
      };
      if (body.stream) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(`data: ${JSON.stringify({ choices: [{ delta: { role: "assistant", tool_calls: [call] }, finish_reason: "tool_calls", index: 0 }] })}\n\n`);
        response.end("data: [DONE]\n\n");
      } else {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({
          choices: [{ finish_reason: "tool_calls", message: { content: "", role: "assistant", tool_calls: [call] } }],
          usage: { completion_tokens: 4, prompt_tokens: 5, total_tokens: 9 },
        }));
      }
      return;
    }
    sendJsonReply(response, "ok");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: (mode: string) => `http://127.0.0.1:${port}/${mode}/v1`,
    calls,
    lastToolResult: () => lastToolResult,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function rawFetch(
  product: Product,
  path: string,
  init: { auth?: boolean; body?: unknown; headers?: Record<string, string>; method?: string } = {},
) {
  const method = init.method ?? (init.body === undefined ? "GET" : "POST");
  const response = await fetch(product.origin + path, {
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    headers: {
      ...(init.auth === false ? {} : { authorization: `Bearer ${product.token}` }),
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      ...(init.headers ?? {}),
    },
    method,
    signal: AbortSignal.timeout(60_000),
  });
  const text = await response.text();
  let body: any;
  try { body = JSON.parse(text); } catch { body = undefined; }
  return { body, status: response.status, text };
}

async function createModel(product: Product, name: string, baseUrl: string, apiToken: string) {
  return await product.api("/api/models", {
    apiProtocol: "openai-chat-completions",
    apiToken,
    apiVariant: "openai",
    baseUrl,
    model: name,
    name,
  }, "POST", 201) as { id: string };
}

async function createOwnedProject(product: Product) {
  const created = await product.api("/api/projects", { name: `M10 owned ${randomUUID()}` }, "POST", 201) as {
    firstSession: { id: string };
    id?: string;
    project?: { id: string };
  };
  const projectId = created.project?.id ?? created.id!;
  return { projectId, sessionId: created.firstSession.id };
}

async function sendAgentTurn(product: Product, sessionId: string, content: string) {
  const run = await product.api(`/api/sessions/${sessionId}/runs`, { content }, "POST", 201) as { id: string };
  await expect.poll(async () => {
    const state = await product.api(`/api/sessions/${sessionId}/runs/${run.id}`) as { status: string };
    return state.status;
  }, { message: "agent turn settles", timeout: 90_000 }).toBe("completed");
  return run;
}

/** E2E-M10-14 (边): the real draft endpoint validates task and model, turns
 *  unusable provider replies into 502, and the assistant's create tool refuses
 *  an invalid direction block without writing a run. */
test.describe("system-m10-evolve.spec", { tag: tags }, () => {
  test("E2E-M10-14 the draft endpoint validates task/model and an invalid direction block is refused", {
    annotation: [{ type: "case", description: "E2E-M10-14" }],
    timeout: 240_000,
  }, async ({ product, workspace }) => {
    const provider = await startLoopbackProvider();
    const owned = await createOwnedProject(product);
    try {
      const sessionId = workspace.sessionId;
      // Task validation precedes any model lookup.
      for (const bad of ["", "   ", "x".repeat(8001)]) {
        const response = await rawFetch(product, `/api/sessions/${sessionId}/evolve/draft`, { body: { task: bad } });
        expect(response.status).toBe(400);
        expect(response.text).toContain("Enter a task of 1–8000 characters.");
      }

      // A model with no API token refuses the draft with 409 and calls no provider.
      const tokenless = await product.api("/api/models", {
        apiProtocol: "openai-chat-completions",
        apiVariant: "openai",
        baseUrl: provider.baseUrl("valid"),
        model: "tokenless-model",
        name: "Tokenless draft model",
      }, "POST", 201) as { id: string };
      // A new Session requires a saved API token on its model, so create the
      // Session first and bind the tokenless model as its Session override.
      const noTokenSession = await product.api(`/api/projects/${workspace.id}/sessions`, {
        title: "Draft without token",
      }, "POST", 201) as { id: string };
      const noTokenSettings = await product.api(`/api/sessions/${noTokenSession.id}/settings`, {
        modelId: tokenless.id,
      }, "PUT", 200) as { effective: { modelId: string } };
      expect(noTokenSettings.effective.modelId).toBe(tokenless.id);
      const noToken = await rawFetch(product, `/api/sessions/${noTokenSession.id}/evolve/draft`, { body: { task: "Tune policy" } });
      expect(noToken.status).toBe(409);
      expect(noToken.text).toContain("Configure a model for this session to generate a draft.");
      expect(provider.calls).toHaveLength(0);

      // Valid model + usable JSON: 8000 characters is accepted.
      const validModel = await createModel(product, "valid-draft-model", provider.baseUrl("valid"), "loopback-key");
      const validSession = await product.api(`/api/projects/${owned.projectId}/sessions`, {
        modelId: validModel.id,
        title: "Valid draft session",
      }, "POST", 201) as { id: string };
      const ok = await rawFetch(product, `/api/sessions/${validSession.id}/evolve/draft`, { body: { task: "x".repeat(8000) } });
      expect(ok.status).toBe(200);
      expect(JSON.parse(ok.body.baseline)).toEqual({ fixed: 32, weight: 1 });
      expect(ok.body.editable).toEqual(["weight"]);
      const messagesAfterDraft = await product.api(`/api/sessions/${validSession.id}`) as { messages: unknown[] };
      expect(messagesAfterDraft.messages).toHaveLength(0);
      const usage = await product.api(`/api/sessions/${validSession.id}/usage`) as {
        invocations: Array<{ invocationKind?: string; outcome?: string }>;
      };
      expect(usage.invocations.some((record) => record.invocationKind === "evolve" && record.outcome === "completed")).toBe(true);

      // Unusable provider replies: non-JSON, upstream 401 and 429 all map to 502.
      for (const [mode, token] of [["nonjson", "draft-token"], ["status401", "draft-token"], ["status429", "draft-token"]] as const) {
        const model = await createModel(product, `${mode}-draft-model`, provider.baseUrl(mode), token);
        const session = await product.api(`/api/projects/${owned.projectId}/sessions`, {
          modelId: model.id,
          title: `${mode} draft session`,
        }, "POST", 201) as { id: string };
        const response = await rawFetch(product, `/api/sessions/${session.id}/evolve/draft`, { body: { task: "Tune policy" } });
        expect(response.status, mode).toBe(502);
        expect(response.text).toContain("The model did not return a usable JSON draft.");
        const detail = await product.api(`/api/sessions/${session.id}`) as { messages: unknown[] };
        expect(detail.messages, `${mode} draft writes no message`).toHaveLength(0);
        expect((await product.api(`/api/evolve/runs?sessionId=${session.id}`)) as unknown[]).toHaveLength(0);
        if (mode === "nonjson") {
          const failedUsage = await product.api(`/api/sessions/${session.id}/usage`) as {
            invocations: Array<{ invocationKind?: string; outcome?: string }>;
          };
          expect(failedUsage.invocations.some((record) => record.invocationKind === "evolve" && record.outcome === "failed")).toBe(true);
        }
      }

      // Agent turn: a direction block with duplicate editable fields is refused
      // before anything is stored, and the original message keeps the block.
      expect(await product.api("/api/evolve/status")).toMatchObject({ state: "ready" });
      const agentModel = await createModel(product, "agent-model", provider.baseUrl("agent"), "agent-key");
      await product.api(`/api/sessions/${sessionId}`, { modelId: agentModel.id }, "PATCH", 200);
      await product.api(`/api/sessions/${sessionId}`, { approvalMode: "always_allow" }, "PATCH", 200);
      const invalidBlock = '```evolve-input\n{"baseline":"{\\"weight\\":1}","editable":["weight","weight"]}\n```';
      const invalidContent = `/evolve-design 优化任务\n\n${invalidBlock}`;
      await sendAgentTurn(product, sessionId, invalidContent);
      // The real JiuwenSwarm path can dispatch a bridged tool before the
      // adapter reports its model call, so the product's stored modelContext
      // may drop that unclosed tool segment. Read the tool receipt the model
      // actually received on the following request instead.
      expect(provider.lastToolResult()).toContain(
        "The user-selected JSON or field list is invalid. Reopen the Evolve direction card to confirm it again.",
      );
      expect((await product.api(`/api/evolve/runs?sessionId=${sessionId}`)) as unknown[]).toHaveLength(0);
      const afterInvalid = await product.api(`/api/sessions/${sessionId}`) as {
        messages: Array<{ content: string; role: string }>;
      };
      expect(afterInvalid.messages.some((message) => message.role === "user" && message.content.includes(invalidBlock))).toBe(true);

      // A valid direction block replaces the starting point and creates the run.
      const validBlock = '```evolve-input\n{"baseline":"{\\"weight\\":1}","editable":["weight"]}\n```';
      await sendAgentTurn(product, sessionId, `/evolve-design 优化任务\n\n${validBlock}`);
      const runs = () => product.api(`/api/evolve/runs?sessionId=${sessionId}`) as Promise<Array<{
        goal: { scorecard?: { direction?: { editable?: string[] } }; statement?: string; baselineProgramCas?: string };
        id: string;
        status: string;
      }>>;
      await expect.poll(async () => (await runs()).length, { message: "direction block creates a run", timeout: 30_000 }).toBe(1);
      const created = (await runs())[0]!;
      expect(created.goal.statement).toBe("Tune policy from a selected JSON scope");
      expect(created.goal.scorecard?.direction?.editable).toEqual(["weight"]);
      const baselineHash = createHash("sha256").update('{"weight":1}').digest("hex");
      expect(created.goal.baselineProgramCas).toContain(baselineHash);
      await expect.poll(async () => (await runs())[0]!.status, { message: "run settles", timeout: 30_000 }).toBe("succeeded");
      expect(provider.lastToolResult()).not.toContain("The user-selected JSON or field list is invalid.");
    } finally {
      await provider.close();
      await product.api(`/api/projects/${owned.projectId}`, { confirmationId: owned.projectId }, "DELETE").catch(() => undefined);
    }
  });

  /** E2E-M10-35 (边): torn, unknown, duplicated and out-of-order events still
   *  render the legal records; a deep tree, a missing source, an over-budget
   *  run and an unknown failure code render their states. */
  test("E2E-M10-35 corrupted historical events, deep trees, missing candidate source and unknown failure codes render consistently", {
    annotation: [{ type: "case", description: "E2E-M10-35" }],
    timeout: 240_000,
  }, async ({ product, page, workspace }) => {
    const sessionId = workspace.sessionId;
    const projectId = workspace.id;
    await product.api(`/api/sessions/${sessionId}`, { title: "M10 极端历史" }, "PATCH", 200);
    const modelCallsBefore = product.calls.length;

    // Deep tree: 150 nodes, depth 20, one missing candidate source, tokens over budget.
    const deepSources = Array.from({ length: 150 }, (_, index) => ({
      hash: `sha256:${createHash("sha256").update(`def solve(x):\n    return x + ${index}\n`).digest("hex")}`,
      source: `def solve(x):\n    return x + ${index}\n`,
    }));
    const deepEvents: unknown[] = [
      { algorithm: "puct", scorecardHash: "sha256:owned", type: "search_started" },
      { baselineScore: 0.1, codeHash: deepSources[0]!.hash, nodeIndex: 0, type: "seeded" },
    ];
    for (let index = 1; index <= 20; index += 1) {
      const score = 0.1 + index * 0.01;
      deepEvents.push(
        {
          changeSummary: `node ${index}`,
          codeHash: deepSources[index]!.hash,
          depth: index,
          nodeIndex: index,
          parentIndex: index - 1,
          score,
          valid: true,
          type: "expanded",
        },
        { gateScore: score, nodeIndex: index, rolloutScore: score, type: "evaluated" },
        { accepted: true, nodeIndex: index, type: "merged" },
      );
    }
    for (let index = 21; index < 150; index += 1) {
      const score = 0.1 + index * 0.001;
      deepEvents.push(
        {
          changeSummary: `node ${index}`,
          codeHash: deepSources[index]!.hash,
          depth: 20,
          nodeIndex: index,
          parentIndex: 19,
          score,
          valid: true,
          type: "expanded",
        },
        { gateScore: score, nodeIndex: index, rolloutScore: score, type: "evaluated" },
        { accepted: true, nodeIndex: index, type: "merged" },
      );
    }
    deepEvents.push(
      { cents: 20, tokens: 150, type: "cost" },
      { bestNodeIndex: 20, candidates: 150, status: "succeeded", type: "search_finished" },
    );
    await seedEvolveScenario(product, sessionId, projectId, {
      events: deepEvents,
      finish: { status: "succeeded" },
      goal: {
        algorithm: "puct",
        budget: {
          candidateTimeoutSeconds: 60,
          expansions: 150,
          maxCostCents: 100,
          maxSeconds: 60,
          maxTokens: 100,
          maxTokensPerCall: 100,
          workers: 1,
        },
        modelId: product.model.id,
        statement: "深层节点实验",
      },
      id: "m10-35-deep",
      missingSources: [deepSources[100]!.hash],
      modelId: product.model.id,
      patch: { candidates: 150, tokens: 150 },
      sources: deepSources,
    });

    // Corrupt log: reordered, duplicated, unknown event type and a torn tail.
    const corruptSources = [0, 1, 2, 3].map((index) => ({
      hash: `sha256:${createHash("sha256").update(`def solve(x):\n    return x + ${index} # corrupt\n`).digest("hex")}`,
      source: `def solve(x):\n    return x + ${index} # corrupt\n`,
    }));
    const record = (sequence: number, event: unknown) => JSON.stringify({
      createdAt: "2026-10-01T08:00:00.000Z",
      event,
      sequence,
    });
    // Producer order is ascending for the node events, as the SSE bridge only
    // forwards increasing sequences; out-of-order delivery is exercised by the
    // existing R2-APPC-080 transport test. Here the log also carries a repeated
    // sequence, an unknown event type after it and a torn trailing line.
    const rawEvents = [
      record(1, { algorithm: "puct", scorecardHash: "sha256:owned", type: "search_started" }),
      record(2, { baselineScore: 0.3, codeHash: corruptSources[0]!.hash, nodeIndex: 0, type: "seeded" }),
      record(3, {
        changeSummary: "first node",
        codeHash: corruptSources[1]!.hash,
        depth: 1,
        nodeIndex: 1,
        parentIndex: 0,
        score: 0.5,
        valid: true,
        type: "expanded",
      }),
      record(4, {
        changeSummary: "second node",
        codeHash: corruptSources[2]!.hash,
        depth: 1,
        nodeIndex: 2,
        parentIndex: 0,
        score: 0.6,
        valid: true,
        type: "expanded",
      }),
      record(4, {
        changeSummary: "duplicate node",
        codeHash: corruptSources[2]!.hash,
        depth: 1,
        nodeIndex: 2,
        parentIndex: 0,
        score: 0.6,
        valid: true,
        type: "expanded",
      }),
      record(5, { payload: 42, type: "future_unknown_event" }),
      record(6, {
        changeSummary: "after unknown",
        codeHash: corruptSources[3]!.hash,
        depth: 1,
        nodeIndex: 3,
        parentIndex: 0,
        score: 0.7,
        valid: true,
        type: "expanded",
      }),
      record(7, { bestNodeIndex: 3, candidates: 4, status: "succeeded", type: "search_finished" }),
      '{"sequence":8,"createdAt":"2026-10-01T08:00:00.000Z","event":{"type":"expanded"',
    ].join("\n") + "\n";
    const corrupt = await seedEvolveScenario(product, sessionId, projectId, {
      finish: { status: "succeeded" },
      goal: { algorithm: "puct", modelId: product.model.id, statement: "损坏事件实验" },
      id: "m10-35-corrupt",
      lastSeq: 7,
      modelId: product.model.id,
      patch: { candidates: 4 },
      rawEvents,
      sources: corruptSources,
    });

    // Unknown failure code: translated to the explicit unknown label.
    await seedEvolveScenario(product, sessionId, projectId, {
      events: [
        { algorithm: "puct", scorecardHash: "sha256:owned", type: "search_started" },
        { baselineScore: 0.2, codeHash: corruptSources[0]!.hash, nodeIndex: 0, type: "seeded" },
      ],
      finish: {
        failure: { code: "future_unknown_code", message: "future detail" },
        status: "failed",
      },
      goal: { algorithm: "puct", modelId: product.model.id, statement: "未知失败码实验" },
      id: "m10-35-unknown",
      modelId: product.model.id,
    });

    await page.reload();
    await expect(page.locator(".app-shell")).toBeVisible();
    await page.locator(".side-session").filter({ hasText: "M10 极端历史" }).click();
    await expect(page.locator(".evolve-run-card")).toHaveCount(3);

    // Deep tree: every node renders, the missing source says so, tokens over budget.
    await page.locator(".evolve-run-card").filter({ hasText: "深层节点实验" }).locator(".evolve-run-open").click();
    await expect(page.locator(".evolve-node-row")).toHaveCount(150, { timeout: 30_000 });
    await expect(page.locator(".evolve-tree-node")).toHaveCount(150);
    await expect(page.locator(".evolve-tree-viewport")).toBeVisible();
    const treeBox = await page.locator(".evolve-tree-viewport").boundingBox();
    expect(treeBox).not.toBeNull();
    if (treeBox) {
      await page.mouse.move(treeBox.x + treeBox.width / 2, treeBox.y + treeBox.height / 2);
      await page.mouse.wheel(0, -120);
      await page.mouse.down();
      await page.mouse.move(treeBox.x + treeBox.width / 2 + 30, treeBox.y + treeBox.height / 2 + 20);
      await page.mouse.up();
    }
    await expect(page.locator(".evolve-tree-node")).toHaveCount(150);
    const budgetRow = page.locator(".evolve-budget-row").nth(0);
    await expect(budgetRow.locator(".evolve-budget-track")).toHaveClass(/is-over/);
    await expect(budgetRow.locator("[role='progressbar']")).toHaveAttribute("aria-valuetext", "150 / 100");
    await page.locator(".evolve-node-row").filter({ hasText: "Node #100" }).click();
    await expect(page.locator(".evolve-drawer")).toContainText("源码不可用（可能已被清理）。");
    await expect(page.locator(".evolve-drawer").getByRole("button", { name: "展开代码变更" })).toBeDisabled();
    await page.locator(".evolve-drawer-close").first().click();

    // Corrupt log: legal events render, unknown/duplicate/torn lines do not crash.
    const apiEvents = await product.api(`/api/evolve/runs/${corrupt.runId}/events`) as Array<{
      event: { type: string };
      sequence: number;
    }>;
    expect(apiEvents.length).toBe(8);
    expect(apiEvents.some((entry) => entry.event.type === "future_unknown_event")).toBe(true);
    await page.locator(".evolve-run-card").filter({ hasText: "损坏事件实验" }).locator(".evolve-run-open").click();
    await expect(page.locator("#evolve-panel-title")).toHaveText("损坏事件实验");
    await expect(page.locator(".evolve-node-row")).toHaveCount(4);
    await expect(page.locator(".evolve-node-row").filter({ hasText: "Node #3" }).locator(".evolve-node-score"))
      .toHaveText("0.7000");
    await expect(page.locator(".evolve-overview-value").first()).toContainText("0.7000");

    // Unknown failure code: explicit unknown translation, not blank or raw.
    const unknownCard = page.locator(".evolve-run-card").filter({ hasText: "未知失败码实验" });
    await expect(unknownCard.locator(".evolve-run-state")).toHaveText("失败");
    await expect(unknownCard.locator(".evolve-run-reason")).toHaveText("未记录失败原因");
    await unknownCard.locator(".evolve-run-open").click();
    await expect(page.locator(".evolve-notice.is-error")).toContainText("未记录失败原因");
    await expect(page.locator(".evolve-notice.is-error")).toContainText("future detail");

    // Reload keeps the same counts and the panel still opens with all nodes.
    await page.reload();
    await expect(page.locator(".app-shell")).toBeVisible();
    await page.locator(".side-session").filter({ hasText: "M10 极端历史" }).click();
    await page.locator(".evolve-run-card").filter({ hasText: "深层节点实验" }).locator(".evolve-run-open").click();
    await expect(page.locator(".evolve-node-row")).toHaveCount(150);
    expect(product.calls.length, "seeded views call no model").toBe(modelCallsBefore);
  });

  /** E2E-M10-45 (边): the public evolve API enforces auth, cursor/hash
   *  validation, stop idempotency, retry refusals, concurrent retry single-run
   *  and deletion cleanup. */
  test("E2E-M10-45 evolve API routes enforce auth, invalid ids, stop idempotency, retry 409 and deletion cleanup", {
    annotation: [{ type: "case", description: "E2E-M10-45" }],
    timeout: 240_000,
  }, async ({ product, evolveSidecar }) => {
    const owned = await product.api("/api/projects", { name: `M10 45 contract ${randomUUID()}` }, "POST", 201) as {
      firstSession: { id: string };
      id?: string;
      project?: { id: string };
    };
    const projectId = owned.project?.id ?? owned.id!;
    const sessionA = owned.firstSession.id;
    const createSession = async (title: string) => await product.api(`/api/projects/${projectId}/sessions`, {
      title,
    }, "POST", 201) as { id: string };
    const sessionB = await createSession("M10 45 active");
    const sessionC = await createSession("M10 45 snapshot");
    const sessionD = await createSession("M10 45 archived");
    const sessionE = await createSession("M10 45 delete");

    // Attach the imported-snapshot role while the API is down (no runs yet, so
    // the reboot's orphan adoption cannot touch any seeded active state).
    await product.migrateOfflineStore(
      `await store.setResearchSnapshots([{sessionId:${JSON.stringify(sessionC.id)}, snapshot:{`
      + `operationId:"m10-45-op", packageChecksum:"m10-checksum", role:"imported_snapshot",`
      + `state:"ready", sessionIds:[${JSON.stringify(sessionC.id)}], createdAt:${JSON.stringify(new Date().toISOString())}}}]) ;`,
    );

    const succeededSource = "def solve(x):\n    return x\n";
    const succeeded = await seedEvolveScenario(product, sessionA, projectId, {
      events: [
        { algorithm: "puct", scorecardHash: "sha256:owned", type: "search_started" },
        { baselineScore: 0.4, codeHash: `sha256:${createHash("sha256").update(succeededSource).digest("hex")}`, nodeIndex: 0, type: "seeded" },
      ],
      finish: { status: "succeeded" },
      goal: { algorithm: "puct", modelId: product.model.id, statement: "E2E-M10-45 succeeded" },
      id: "m10-45-succeeded",
      modelId: product.model.id,
      sources: [{ source: succeededSource }],
    });
    const sourceHash = `sha256:${createHash("sha256").update(succeededSource).digest("hex")}`;
    await seedEvolveScenario(product, sessionA, projectId, {
      events: [{ algorithm: "puct", scorecardHash: "sha256:owned", type: "search_started" }],
      finish: { status: "stopped" },
      goal: { algorithm: "puct", modelId: product.model.id, statement: "E2E-M10-45 stopped" },
      id: "m10-45-stopped",
      modelId: product.model.id,
    });
    await seedEvolveScenario(product, sessionA, projectId, {
      events: [{ algorithm: "puct", scorecardHash: "sha256:owned", type: "search_started" }],
      finish: { status: "budget_exhausted" },
      goal: { algorithm: "puct", modelId: product.model.id, statement: "E2E-M10-45 budget" },
      id: "m10-45-budget",
      modelId: product.model.id,
    });
    const failed = await seedEvolveScenario(product, sessionA, projectId, {
      events: [{ algorithm: "puct", scorecardHash: "sha256:owned", type: "search_started" }],
      finish: { failure: { code: "search_failed", message: "fixture failed" }, status: "failed" },
      goal: { algorithm: "puct", modelId: product.model.id, statement: "E2E-M10-45 failed" },
      id: "m10-45-failed",
      modelId: product.model.id,
    });
    const running = await seedEvolveScenario(product, sessionB.id, projectId, {
      events: [{ algorithm: "puct", scorecardHash: "sha256:owned", type: "search_started" }],
      goal: { algorithm: "puct", modelId: product.model.id, statement: "E2E-M10-45 running" },
      id: "m10-45-running",
      modelId: product.model.id,
      patch: { startedAt: new Date().toISOString(), status: "running" },
    });
    const snapshot = await seedEvolveScenario(product, sessionC.id, projectId, {
      events: [{ algorithm: "puct", scorecardHash: "sha256:owned", type: "search_started" }],
      finish: { failure: { code: "search_failed", message: "snapshot failed" }, status: "failed" },
      goal: { algorithm: "puct", modelId: product.model.id, statement: "E2E-M10-45 snapshot" },
      id: "m10-45-snapshot",
      modelId: product.model.id,
      origin: "snapshot",
      sourceRunId: "original-run-45",
    });
    const archivedFailed = await seedEvolveScenario(product, sessionD.id, projectId, {
      events: [{ algorithm: "puct", scorecardHash: "sha256:owned", type: "search_started" }],
      finish: { failure: { code: "search_failed", message: "archived failed" }, status: "failed" },
      goal: { algorithm: "puct", modelId: product.model.id, statement: "E2E-M10-45 archived failed" },
      id: "m10-45-archived-failed",
      modelId: product.model.id,
    });
    const deleted = await seedEvolveScenario(product, sessionE.id, projectId, {
      events: [{ algorithm: "puct", scorecardHash: "sha256:owned", type: "search_started" }],
      goal: { algorithm: "puct", modelId: product.model.id, statement: "E2E-M10-45 delete active" },
      id: "m10-45-delete-running",
      modelId: product.model.id,
      patch: { startedAt: new Date().toISOString(), status: "running" },
    });
    await product.api(`/api/sessions/${sessionD.id}/archive`, {}, "POST", 200);

    // 1) Authentication and cross-session listing.
    const unauthenticated = await rawFetch(product, "/api/evolve/runs", { auth: false });
    expect(unauthenticated.status).toBe(401);
    const allRuns = await rawFetch(product, "/api/evolve/runs");
    expect(allRuns.status).toBe(200);
    const allIds = new Set((allRuns.body as Array<{ id: string }>).map((run) => run.id));
    expect(allIds.has(succeeded.runId)).toBe(true);
    expect(allIds.has(snapshot.runId)).toBe(false);
    const ownSession = await rawFetch(product, `/api/evolve/runs?sessionId=${sessionC.id}`);
    expect(ownSession.status).toBe(200);
    expect((ownSession.body as Array<{ id: string }>).map((run) => run.id)).toContain(snapshot.runId);

    // 2) Events cursor validation.
    expect((await rawFetch(product, "/api/evolve/runs/missing-run-45/events")).status).toBe(404);
    for (const bad of ["abc", "-1"]) {
      const response = await rawFetch(product, `/api/evolve/runs/${succeeded.runId}/events?after=${bad}`);
      expect(response.status).toBe(400);
      expect(response.text).toContain("after must be a non-negative number");
    }
    const eventsJson = await rawFetch(product, `/api/evolve/runs/${succeeded.runId}/events?after=0`);
    expect(eventsJson.status).toBe(200);
    expect(eventsJson.body).toHaveLength(2);
    expect(eventsJson.body[0].sequence).toBe(1);
    const eventsSse = await rawFetch(product, `/api/evolve/runs/${succeeded.runId}/events?after=0`, {
      headers: { accept: "text/event-stream" },
    });
    expect(eventsSse.status).toBe(200);
    expect(eventsSse.text).toContain("id: 1");

    // 3) Candidate hash validation and traversal refusal.
    const validCandidate = await rawFetch(product, `/api/evolve/runs/${succeeded.runId}/candidates/${sourceHash}`);
    expect(validCandidate.status).toBe(200);
    expect(validCandidate.body.source).toBe(succeededSource);
    for (const bad of [
      `sha256:${"0".repeat(64)}`,
      "sha256:zzzz",
      "%2e%2e%2fetc%2fpasswd",
      "..",
    ]) {
      const response = await rawFetch(product, `/api/evolve/runs/${succeeded.runId}/candidates/${bad}`);
      expect([400, 404], `candidate hash ${bad}`).toContain(response.status);
    }

    // 4) Stop: unknown 404, terminal 200 unchanged with no sidecar call,
    // active repeated stop 202 without a second terminal.
    expect((await rawFetch(product, "/api/evolve/runs/missing-run-45/stop", { body: {} })).status).toBe(404);
    const invalidIdStop = await rawFetch(product, "/api/evolve/runs/bad%2Fid/stop", { body: {} });
    expect([400, 404]).toContain(invalidIdStop.status);
    const runFile = join(product.data, "evolution", "runs", succeeded.runId, "run.json");
    const beforeBytes = await readFile(runFile, "utf8");
    const stopCallsBeforeTerminal = evolveSidecar.stopCalls();
    const terminalStop = await rawFetch(product, `/api/evolve/runs/${succeeded.runId}/stop`, { body: {} });
    expect(terminalStop.status).toBe(200);
    expect(terminalStop.body).toMatchObject({ id: succeeded.runId, status: "succeeded" });
    expect(await readFile(runFile, "utf8")).toBe(beforeBytes);
    expect(evolveSidecar.stopCalls()).toBe(stopCallsBeforeTerminal);

    const runningFile = join(product.data, "evolution", "runs", running.runId, "run.json");
    const runningBefore = await readFile(runningFile, "utf8");
    const stopCallsBeforeActive = evolveSidecar.stopCalls();
    const firstStop = await rawFetch(product, `/api/evolve/runs/${running.runId}/stop`, { body: {} });
    const secondStop = await rawFetch(product, `/api/evolve/runs/${running.runId}/stop`, { body: {} });
    expect(firstStop.status).toBe(202);
    expect(firstStop.body).toEqual({ runId: running.runId, stopping: true });
    expect(secondStop.status).toBe(202);
    expect(secondStop.body).toEqual({ runId: running.runId, stopping: true });
    expect(await readFile(runningFile, "utf8")).toBe(runningBefore);
    expect(evolveSidecar.stopCalls()).toBe(stopCallsBeforeActive);

    // 5) Retry refusals and the single live replacement.
    expect((await rawFetch(product, "/api/evolve/runs/missing-run-45/retry", { body: {} })).status).toBe(404);
    for (const runId of [succeeded.runId, "m10-45-stopped", "m10-45-budget"]) {
      const response = await rawFetch(product, `/api/evolve/runs/${runId}/retry`, { body: {} });
      expect(response.status, runId).toBe(409);
      expect(response.body.error).toBe("Only a failed search can be retried.");
    }
    const archivedRetry = await rawFetch(product, `/api/evolve/runs/${archivedFailed.runId}/retry`, { body: {} });
    expect(archivedRetry.status).toBe(409);
    const snapshotRetry = await rawFetch(product, `/api/evolve/runs/${snapshot.runId}/retry`, { body: {} });
    expect(snapshotRetry.status).toBe(409);
    expect(snapshotRetry.body.code).toBe("SESSION_EVIDENCE_LOCKED");

    const beforeRetryIds = new Set((await product.api(`/api/evolve/runs?sessionId=${sessionA}`) as Array<{ id: string }>).map((run) => run.id));
    const runRequestsBeforeRetry = evolveSidecar.runRequests();
    const [retryOne, retryTwo] = await Promise.all([
      rawFetch(product, `/api/evolve/runs/${failed.runId}/retry`, { body: {} }),
      rawFetch(product, `/api/evolve/runs/${failed.runId}/retry`, { body: {} }),
    ]);
    const retryStatuses = [retryOne.status, retryTwo.status].sort();
    expect(retryStatuses).toEqual([201, 409]);
    const retryResponse = retryOne.status === 201 ? retryOne : retryTwo;
    expect(retryResponse.body.retryOfRunId).toBe(failed.runId);
    expect(retryResponse.body.id).not.toBe(failed.runId);
    const afterRetry = await product.api(`/api/evolve/runs?sessionId=${sessionA}`) as Array<{
      id: string;
      retryOfRunId?: string;
      status: string;
    }>;
    const newRuns = afterRetry.filter((run) => !beforeRetryIds.has(run.id));
    expect(newRuns).toHaveLength(1);
    expect(newRuns[0]!.retryOfRunId).toBe(failed.runId);
    await expect.poll(async () => {
      const list = await product.api(`/api/evolve/runs?sessionId=${sessionA}`) as Array<{ id: string; status: string }>;
      return list.find((run) => run.id === newRuns[0]!.id)?.status;
    }, { message: "retried run settles", timeout: 30_000 }).toBe("succeeded");
    const oldRun = (await product.api(`/api/evolve/runs?sessionId=${sessionA}`) as Array<{ id: string; status: string }>)
      .find((run) => run.id === failed.runId);
    expect(oldRun?.status).toBe("failed");

    // 6) Deleting a Session settles its live run to a terminal record.
    const deletedResponse = await product.api(`/api/sessions/${sessionE.id}`, { confirmationId: sessionE.id }, "DELETE", 200);
    expect(deletedResponse).toMatchObject({ deleted: sessionE.id });
    const settled = (await product.api("/api/evolve/runs") as Array<{ id: string; status: string }>)
      .find((run) => run.id === deleted.runId);
    expect(settled?.status).toBe("stopped");
    expect(evolveSidecar.runRequests() - runRequestsBeforeRetry).toBe(1);
  });
});
