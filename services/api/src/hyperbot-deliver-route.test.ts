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

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import type { TestContext } from "node:test";

import type { ModelProfile, Project, RunnerHealth, Session, SessionDetail, SessionRun, SessionRunEvent } from "@sciencediscovery/schema";

import { waitUntil } from "../../../test/helpers/wait-until.js";
import { closeApiServer, createApiServer, type ServerConfig } from "./server.js";
import { offlineMcpTransport } from "./mcp/offline-transport.fixture.js";
import { SessionStore } from "./store.js";

const authorization = { authorization: "Bearer test-token" };
const jsonHeaders = { ...authorization, "content-type": "application/json" };

const RUNNER_HEALTH: RunnerHealth = {
  cgroupDelegated: false,
  cgroupMode: "none",
  cgroupRoot: "",
  executionAuth: "bearer+hmac-sha256",
  executionUser: "test",
  executionTimeoutMs: 60_000,
  maxFileBytes: 0,
  maxOutputBytes: 1_000_000,
  maxWorkspaceBytes: 1024,
  maxCpuCores: 0,
  cpuCoreIds: [],
  availableCpuCores: 8,
  allowedCpuIds: [0, 1, 2, 3, 4, 5, 6, 7],
  networkPolicy: "none",
  noNewPrivileges: true,
  npuBroker: { enabled: false, queueConcurrency: 1, workloads: [] },
  platform: "linux",
  runnerVersion: "test",
  sandbox: "bubblewrap",
  sandboxNetwork: { available: true, modes: ["none", "domain-allowlist", "open"] },
  scientificEnvs: { available: false, enabled: false, languages: [], provisioner: "test", startersReady: false },
  seccompBaseline: "multiarch-v1-profile-aware",
  status: "ok",
  workerConcurrency: null,
};

function testConfig(dataDir: string, runnerUrl: string): ServerConfig {
  return {
    authToken: "test-token",
    dataDir,
    gatewayIdleTimeoutMs: 240_000,
    gatewayTurnTimeoutMs: 0,
    host: "127.0.0.1",
    kernelIdleTimeoutMs: 0,
    modelCatalogPath: resolve(dataDir, "model-catalog/absent.json"),
    paperPythonPath: resolve(process.cwd(), "../paper/.venv/bin/python"),
    paperWorkerPath: resolve(process.cwd(), "../paper/paper_worker.py"),
    permissionWaitTimeoutMs: 0,
    port: 0,
    runnerExecTimeoutMs: 0,
    runnerMaxOutputBytes: 1_000_000,
    runnerMaxWorkspaceBytes: 10_737_418_240,
    runnerToken: "runner-test-token",
    runnerUrl,
    sshConfigPath: resolve(dataDir, "ssh-config"),
    staticDir: resolve(dataDir, "missing-web-dist"),
    workspaceUpload: {
      maxFileBytes: 1_000_000,
      maxRequestBytes: 10_000_000,
      maxWorkspaceBytes: 10_737_418_240,
    },
    memoryGraph: { url: "http://127.0.0.1:17674", internalToken: "test" },
    evolve: { url: "http://127.0.0.1:4313", internalToken: "test" },
  };
}

function startStubRunner(context: TestContext): Promise<string> {
  const server = createHttpServer((request, response) => {
    if (request.url === "/health") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(RUNNER_HEALTH));
      return;
    }
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "not found" }));
  });
  context.after(() => new Promise<void>((done) => {
    server.close(() => done());
    server.closeAllConnections();
  }));
  return new Promise((ready) => {
    server.listen(0, "127.0.0.1", () => ready(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
  });
}

async function startApi(context: TestContext, name: string): Promise<{ origin: string; dataDir: string }> {
  const dataDir = resolve(process.cwd(), ".tmp", `${name}-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  const runnerUrl = await startStubRunner(context);
  const server = createApiServer(testConfig(dataDir, runnerUrl), { mcpTransport: offlineMcpTransport });
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await waitUntil(async () => {
    const response = await fetch(`${origin}/health`);
    return { status: response.status, body: await response.json() as { liveness?: string } };
  }, ({ body }) => body.liveness !== "starting", { description: "API startup" });
  context.after(async () => {
    await closeApiServer(server);
    await rm(dataDir, { force: true, recursive: true, maxRetries: 10, retryDelay: 50 });
  });
  return { origin, dataDir };
}

async function createModelAndSession(origin: string, modelBaseUrl: string): Promise<{ modelId: string; sessionId: string }> {
  const modelResponse = await fetch(`${origin}/api/models`, {
    body: JSON.stringify({ apiToken: "test-model-token", baseUrl: modelBaseUrl, model: "test-model", name: "Test model", vision: false }),
    headers: jsonHeaders,
    method: "POST",
  });
  assert.equal(modelResponse.status, 201);
  const model = await modelResponse.json() as ModelProfile;
  const projectResponse = await fetch(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Hyperbot deliver project" }),
    headers: jsonHeaders,
    method: "POST",
  });
  assert.equal(projectResponse.status, 201);
  const project = await projectResponse.json() as Project;
  const sessionResponse = await fetch(`${origin}/api/projects/${project.id}/sessions`, {
    body: JSON.stringify({ modelId: model.id, title: "Hyperbot deliver session" }),
    headers: jsonHeaders,
    method: "POST",
  });
  assert.equal(sessionResponse.status, 201);
  const session = await sessionResponse.json() as Session;
  return { modelId: model.id, sessionId: session.id };
}

async function listRuns(origin: string, sessionId: string): Promise<SessionRun[]> {
  const response = await fetch(`${origin}/api/sessions/${sessionId}/runs`, { headers: authorization });
  assert.equal(response.status, 200);
  return await response.json() as SessionRun[];
}

async function listRunEvents(origin: string, sessionId: string, runId: string): Promise<SessionRunEvent[]> {
  const response = await fetch(`${origin}/api/sessions/${sessionId}/runs/${runId}/events?after=0`, { headers: authorization });
  assert.equal(response.status, 200);
  return await response.json() as SessionRunEvent[];
}

async function getSession(origin: string, sessionId: string): Promise<SessionDetail> {
  const response = await fetch(`${origin}/api/sessions/${sessionId}`, { headers: authorization });
  assert.equal(response.status, 200);
  return await response.json() as SessionDetail;
}

async function waitForRunStatus(origin: string, sessionId: string, runId: string, status: SessionRun["status"]): Promise<SessionRun> {
  const observed = await waitUntil(
    () => listRuns(origin, sessionId),
    (runs) => runs.find((run) => run.id === runId)?.status === status,
    { description: `run ${runId} becoming ${status}`, describe: (runs) => JSON.stringify(runs.map((run) => [run.id, run.status])) },
  );
  return observed.find((run) => run.id === runId)!;
}

function setHyperbotEnv(previous: Record<string, string | undefined>, values: Record<string, string | undefined>) {
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

function hyperbotEnvSnapshot(): Record<string, string | undefined> {
  return Object.fromEntries([
    "SCIENCE_AGENT_EXECUTOR",
    "SCIENCE_AGENT_HYPERBOT_URL",
    "SCIENCE_AGENT_HYPERBOT_TOKEN",
    "SCIENCE_AGENT_HYPERBOT_OWNER_TOKEN",
    "SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN",
    "SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE",
    "SCIENCE_AGENT_HYPERBOT_MODEL",
    "SCIENCE_AGENT_HYPERBOT_BOT_ID",
    "SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG",
    "SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG_VERSION",
  ].map((key) => [key, process.env[key]]));
}

/** The steer-only (Hyperbot gateway) executor shape: deliverySupported=false,
 *  steerSupported=true. No server is needed for route tests that never submit
 *  an execution. */
function steerOnlyHyperbotEnv(url: string): Record<string, string | undefined> {
  return {
    SCIENCE_AGENT_EXECUTOR: "hyperbot",
    SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN: "science-hyperbot-gateway-fixture-token",
    SCIENCE_AGENT_HYPERBOT_MODEL: undefined,
    SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE: "science-gateway",
    SCIENCE_AGENT_HYPERBOT_OWNER_TOKEN: undefined,
    SCIENCE_AGENT_HYPERBOT_TOKEN: "science-hyperbot-fixture-token",
    SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG: undefined,
    SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG_VERSION: undefined,
    SCIENCE_AGENT_HYPERBOT_URL: url,
    SCIENCE_AGENT_HYPERBOT_BOT_ID: undefined,
  };
}

test("sending a queued message now steers a Hyperbot gateway turn instead of waiting for the next run", async (context) => {
  const token = "science-hyperbot-fixture-token";
  const gatewayToken = "science-hyperbot-gateway-fixture-token";
  const modelRequests: Array<Array<{ content?: unknown; role?: string }>> = [];
  let signalFirstModel: () => void = () => undefined;
  const firstModelRequested = new Promise<void>((resolve) => { signalFirstModel = resolve; });
  let releaseSecondModel: () => void = () => undefined;
  const allowSecondModel = new Promise<void>((resolve) => { releaseSecondModel = resolve; });

  const modelServer = createHttpServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { messages?: Array<{ content?: unknown; role?: string }> };
    const messages = body.messages ?? [];
    modelRequests.push(messages);
    const steered = messages.some((message) => message.role === "user" && message.content === "Steer into this turn.");
    signalFirstModel();
    if (!steered) await allowSecondModel;
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: steered ? "Steered answer." : "Holding the turn." } }] })}\n\n`);
    response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } })}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>((listening) => modelServer.listen(0, "127.0.0.1", listening));
  context.after(() => new Promise<void>((done) => {
    modelServer.close(() => done());
    modelServer.closeAllConnections();
  }));
  const modelBaseUrl = `http://127.0.0.1:${(modelServer.address() as AddressInfo).port}`;

  let apiOrigin = "";
  let externalId = "";
  let hostExecutionCount = 0;
  let acceptsImages: boolean | undefined;
  let state = "queued";
  let output: string | null = null;
  let error: string | undefined;
  const execution = () => ({
    externalId,
    run: { id: "host-run", attempt: 0, state, output, ...(error ? { error } : {}) },
  });
  const callModelGateway = async (input: string, history = false): Promise<void> => {
    const response = await fetch(`${apiOrigin}/internal/hyperbot-model/${externalId}/v1/chat/completions`, {
      body: JSON.stringify({
        stream: true,
        model: "test-model",
        messages: history
          ? [
            { role: "user", content: input },
            { role: "assistant", content: "Holding the turn." },
            { role: "user", content: "Continue with the steered instruction." },
          ]
          : [{ role: "user", content: input }],
      }),
      headers: { authorization: `Bearer ${gatewayToken}`, "content-type": "application/json" },
      method: "POST",
    });
    const text = await response.text();
    assert.equal(response.status, 200, `model gateway answered ${response.status}: ${text}`);
  };

  const hyperbotServer = createHttpServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/v1/host-executions" && request.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const submission = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { externalId: string; input: string; model: { acceptsImages: boolean } };
        acceptsImages = submission.model.acceptsImages;
        externalId = submission.externalId;
        hostExecutionCount += 1;
        state = "running";
        output = null;
        error = undefined;
        response.writeHead(202, { "content-type": "application/json" }).end(JSON.stringify(execution()));
        void (async () => {
          try {
            await callModelGateway(submission.input);
            await callModelGateway(submission.input, true);
            output = "Steered answer.";
            state = "succeeded";
          } catch (failure) {
            error = "execution_failed";
            state = "failed";
            console.error("fake hyperbot failed", failure);
          }
        })();
        return;
      }
      if (url.pathname === `/v1/host-executions/${externalId}/events`) {
        const cursor = Number(request.headers["last-event-id"] ?? "0");
        response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
        if (state === "succeeded" && cursor < 1) {
          response.end(`id: 1\ndata: ${JSON.stringify({ id: 1, runId: "host-run", attempt: 0, type: "run.state_changed", state: "succeeded" })}\n\n`);
        } else {
          response.end();
        }
        return;
      }
      if (url.pathname === `/v1/host-executions/${externalId}` && request.method === "GET") {
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(execution()));
        return;
      }
      if (url.pathname.endsWith("/cancel") && request.method === "POST") {
        state = "cancelled";
        response.writeHead(202, { "content-type": "application/json" }).end(JSON.stringify(execution()));
        return;
      }
      response.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "not_found" }));
    })().catch((failure: unknown) => {
      if (!response.headersSent) response.writeHead(500);
      response.end(String(failure));
    });
  });
  await new Promise<void>((listening) => hyperbotServer.listen(0, "127.0.0.1", listening));
  context.after(() => new Promise<void>((done) => {
    hyperbotServer.close(() => done());
    hyperbotServer.closeAllConnections();
  }));

  const previous = hyperbotEnvSnapshot();
  const restoreEnv = setHyperbotEnv(previous, {
    SCIENCE_AGENT_EXECUTOR: "hyperbot",
    SCIENCE_AGENT_HYPERBOT_URL: `http://127.0.0.1:${(hyperbotServer.address() as AddressInfo).port}`,
    SCIENCE_AGENT_HYPERBOT_TOKEN: token,
    SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN: gatewayToken,
    SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE: "science-gateway",
    SCIENCE_AGENT_HYPERBOT_MODEL: undefined,
    SCIENCE_AGENT_HYPERBOT_OWNER_TOKEN: undefined,
    SCIENCE_AGENT_HYPERBOT_BOT_ID: undefined,
    SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG: undefined,
    SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG_VERSION: undefined,
  });
  context.after(restoreEnv);

  const { origin } = await startApi(context, "hyperbot-steer-deliver");
  apiOrigin = origin;
  const { sessionId } = await createModelAndSession(origin, modelBaseUrl);

  const activeResponse = await fetch(`${origin}/api/sessions/${sessionId}/runs`, {
    body: JSON.stringify({ content: "First turn keeps running." }),
    headers: jsonHeaders,
    method: "POST",
  });
  assert.equal(activeResponse.status, 201);
  const active = await activeResponse.json() as SessionRun;
  await waitForRunStatus(origin, sessionId, active.id, "running");
  await firstModelRequested;

  const queuedResponse = await fetch(`${origin}/api/sessions/${sessionId}/runs`, {
    body: JSON.stringify({ content: "Steer into this turn." }),
    headers: jsonHeaders,
    method: "POST",
  });
  assert.equal(queuedResponse.status, 201);
  const queued = await queuedResponse.json() as SessionRun;
  assert.equal(queued.status, "queued");

  const deliveredResponse = await fetch(`${origin}/api/sessions/${sessionId}/runs/${queued.id}/deliver`, {
    headers: authorization,
    method: "POST",
  });
  const deliveredBody = await deliveredResponse.json() as SessionRun;
  assert.equal(deliveredResponse.status, 200, JSON.stringify(deliveredBody));
  assert.notEqual(deliveredBody.status, "queued", "the press is not left as a misleading queued request");
  assert.equal(deliveredBody.consumedByRunId, active.id, "the running turn consumes the queued message");
  assert.equal(deliveredBody.userMessageId !== undefined, true, "the steer message is named on the consumed row");
  assert.equal(deliveredBody.sendNowRequestedAt, undefined);

  releaseSecondModel();
  await waitForRunStatus(origin, sessionId, active.id, "completed");
  const settledQueued = (await listRuns(origin, sessionId)).find((run) => run.id === queued.id)!;
  assert.equal(settledQueued.status, "cancelled");
  assert.equal(settledQueued.consumedByRunId, active.id);
  assert.equal(settledQueued.startedAt, undefined, "the queued row never started a separate run");
  assert.equal(acceptsImages, false, "the session model profile disables image input");
  assert.equal(hostExecutionCount, 1, "only the active turn reached Hyperbot");

  assert.ok(modelRequests.length >= 2, "the running turn made a later model request");
  const carried = modelRequests.map((messages) => messages.filter((message) =>
    message.role === "user" && message.content === "Steer into this turn.").length);
  assert.equal(carried[0], 0, "the first model request predates the press");
  assert.equal(carried[carried.length - 1], 1, "the next model request carries the steer exactly once");
  assert.equal(carried.reduce((total, count) => total + count, 0), 1, "the steer is never duplicated");

  const events = await listRunEvents(origin, sessionId, active.id);
  assert.ok(events.some((record) => record.event.type === "run.steered"), "the steer is published on the running turn");
  assert.ok(events.some((record) => record.event.type === "run.steer.applied"), "the model request confirms the steer was carried");
  const detail = await getSession(origin, sessionId);
  const steered = detail.messages.filter((message) => message.role === "user" && message.content === "Steer into this turn.");
  assert.equal(steered.length, 1, "the transcript holds the steered sentence once");
  assert.equal(steered[0]?.kind, "steer");
  assert.equal(steered[0]?.runId, active.id);
});

test("a rejected steer is requeued as a fresh run that writes an ordinary message and keeps the question in prompt history", async (context) => {
  const token = "science-hyperbot-fixture-token";
  const gatewayToken = "science-hyperbot-gateway-fixture-token";
  const modelRequests: Array<Array<{ content?: unknown; role?: string }>> = [];
  const firstModelSeen = Promise.withResolvers<void>();
  const modelServer = createHttpServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { messages?: Array<{ content?: unknown; role?: string }> };
    const messages = body.messages ?? [];
    modelRequests.push(messages);
    firstModelSeen.resolve();
    const text = messages
      .filter((message) => message.role === "user")
      .map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content))
      .join("\n");
    const answer = text.includes("Follow-up after requeue")
      ? "Follow-up answer."
      : text.includes("Requeue after rejected steer")
        ? "Answered after requeue."
        : "Holding the turn.";
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: answer } }] })}\n\n`);
    response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } })}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>((listening) => modelServer.listen(0, "127.0.0.1", listening));
  context.after(() => new Promise<void>((done) => {
    modelServer.close(() => done());
    modelServer.closeAllConnections();
  }));
  const modelBaseUrl = `http://127.0.0.1:${(modelServer.address() as AddressInfo).port}`;

  let apiOrigin = "";
  const submissions: string[] = [];
  const executions = new Map<string, {
    error?: string;
    externalId: string;
    input: string;
    output: string | null;
    state: string;
  }>();
  const executionView = (record: { error?: string; externalId: string; output: string | null; state: string }) => ({
    externalId: record.externalId,
    run: { id: "host-run", attempt: 0, state: record.state, output: record.output, ...(record.error ? { error: record.error } : {}) },
  });
  const callModelGateway = async (
    externalId: string,
    input: string,
    history: Array<{ content?: unknown; role?: string; input?: unknown; output?: unknown }> = [],
  ): Promise<void> => {
    // Hyperbot carries its `context.history` as input/output turns; the real
    // host expands them into the model messages it forwards through the gateway.
    const messages = history.flatMap((entry) => {
      if (typeof entry.input === "string") {
        return [
          { role: "user", content: entry.input },
          { role: "assistant", content: typeof entry.output === "string" ? entry.output : "" },
        ];
      }
      return [{ role: entry.role, content: entry.content }];
    });
    const response = await fetch(`${apiOrigin}/internal/hyperbot-model/${externalId}/v1/chat/completions`, {
      body: JSON.stringify({
        stream: true,
        model: "test-model",
        messages: [...messages, { role: "user", content: input }],
      }),
      headers: { authorization: `Bearer ${gatewayToken}`, "content-type": "application/json" },
      method: "POST",
    });
    const text = await response.text();
    assert.equal(response.status, 200, `model gateway answered ${response.status}: ${text}`);
  };
  const hyperbotServer = createHttpServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/v1/host-executions" && request.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const submission = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          context?: { history?: Array<{ content?: unknown; role?: string; input?: unknown; output?: unknown }> };
          externalId: string;
          input: string;
        };
        submissions.push(submission.input);
        const record: {
          error?: string;
          externalId: string;
          input: string;
          output: string | null;
          state: string;
        } = {
          externalId: submission.externalId,
          input: submission.input,
          output: null,
          state: "running",
        };
        executions.set(submission.externalId, record);
        response.writeHead(202, { "content-type": "application/json" }).end(JSON.stringify(executionView(record)));
        void (async () => {
          try {
            await callModelGateway(submission.externalId, submission.input, submission.context?.history);
            if (submission.input.includes("First turn keeps running.")) return;
            record.output = submission.input.includes("Follow-up after requeue")
              ? "Follow-up answer."
              : "Answered after requeue.";
            record.state = "succeeded";
          } catch (failure) {
            record.error = "execution_failed";
            record.state = "failed";
            console.error("fake hyperbot requeue failed", failure);
          }
        })();
        return;
      }
      const match = /^\/v1\/host-executions\/([^/]+)(?:\/(events|cancel))?$/u.exec(url.pathname);
      if (match) {
        const externalId = decodeURIComponent(match[1]!);
        const action = match[2];
        const record = executions.get(externalId);
        if (!record) {
          response.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "not_found" }));
          return;
        }
        if (action === "events") {
          const cursor = Number(request.headers["last-event-id"] ?? "0");
          response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
          if (["succeeded", "failed", "cancelled"].includes(record.state) && cursor < 1) {
            response.end(`id: 1\ndata: ${JSON.stringify({ id: 1, runId: "host-run", attempt: 0, type: "run.state_changed", state: record.state })}\n\n`);
          } else {
            response.end();
          }
          return;
        }
        if (action === "cancel" && request.method === "POST") {
          record.state = "cancelled";
          response.writeHead(202, { "content-type": "application/json" }).end(JSON.stringify(executionView(record)));
          return;
        }
        if (action === undefined && request.method === "GET") {
          response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(executionView(record)));
          return;
        }
      }
      response.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "not_found" }));
    })().catch((failure: unknown) => {
      if (!response.headersSent) response.writeHead(500);
      response.end(String(failure));
    });
  });
  await new Promise<void>((listening) => hyperbotServer.listen(0, "127.0.0.1", listening));
  context.after(() => new Promise<void>((done) => {
    hyperbotServer.close(() => done());
    hyperbotServer.closeAllConnections();
  }));

  const previous = hyperbotEnvSnapshot();
  const restoreEnv = setHyperbotEnv(previous, {
    SCIENCE_AGENT_EXECUTOR: "hyperbot",
    SCIENCE_AGENT_HYPERBOT_URL: `http://127.0.0.1:${(hyperbotServer.address() as AddressInfo).port}`,
    SCIENCE_AGENT_HYPERBOT_TOKEN: token,
    SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN: gatewayToken,
    SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE: "science-gateway",
    SCIENCE_AGENT_HYPERBOT_MODEL: undefined,
    SCIENCE_AGENT_HYPERBOT_OWNER_TOKEN: undefined,
    SCIENCE_AGENT_HYPERBOT_BOT_ID: undefined,
    SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG: undefined,
    SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG_VERSION: undefined,
  });
  context.after(restoreEnv);

  const { origin } = await startApi(context, "hyperbot-steer-requeue");
  apiOrigin = origin;
  const { sessionId } = await createModelAndSession(origin, modelBaseUrl);

  const activeResponse = await fetch(`${origin}/api/sessions/${sessionId}/runs`, {
    body: JSON.stringify({ content: "First turn keeps running." }),
    headers: jsonHeaders,
    method: "POST",
  });
  assert.equal(activeResponse.status, 201);
  const active = await activeResponse.json() as SessionRun;
  await waitForRunStatus(origin, sessionId, active.id, "running");
  await firstModelSeen.promise;

  const queuedResponse = await fetch(`${origin}/api/sessions/${sessionId}/runs`, {
    body: JSON.stringify({ content: "Requeue after rejected steer" }),
    headers: jsonHeaders,
    method: "POST",
  });
  assert.equal(queuedResponse.status, 201);
  const queued = await queuedResponse.json() as SessionRun;
  assert.equal(queued.status, "queued");

  const deliveredResponse = await fetch(`${origin}/api/sessions/${sessionId}/runs/${queued.id}/deliver`, {
    headers: authorization,
    method: "POST",
  });
  const delivered = await deliveredResponse.json() as SessionRun;
  assert.equal(deliveredResponse.status, 200, JSON.stringify(delivered));
  assert.equal(delivered.consumedByRunId, active.id);
  const rejectedSteerId = delivered.userMessageId;
  assert.ok(rejectedSteerId, "the accepted steer is named before it can be rejected");

  // Stop the running turn before its next model request can carry the steer.
  const cancelResponse = await fetch(`${origin}/api/sessions/${sessionId}/runs/${active.id}/cancel`, {
    headers: authorization,
    method: "POST",
  });
  assert.ok([200, 202].includes(cancelResponse.status));
  await cancelResponse.text();
  await waitForRunStatus(origin, sessionId, active.id, "cancelled");
  const completedQueued = await waitForRunStatus(origin, sessionId, queued.id, "completed");

  assert.equal(completedQueued.directSend, true, "the requeued row runs even though Stop closed the wake gate");
  assert.equal(completedQueued.consumedByRunId, undefined, "it ran as its own turn, not as a consumed row");
  assert.notEqual(completedQueued.userMessageId, rejectedSteerId, "it wrote a fresh ordinary user message");
  assert.equal(submissions.length, 2, "the rejected steer produced no second host turn; the queued row started one");
  assert.ok(submissions[1]!.includes("Requeue after rejected steer"), "the requeued turn carries the reader's question");

  const detail = await getSession(origin, sessionId);
  const rejected = detail.messages.find((message) => message.id === rejectedSteerId)!;
  assert.equal(rejected.kind, "steer");
  assert.equal(rejected.steerStatus, "rejected", "the failed steer stays as a rejected notice");
  const fresh = detail.messages.find((message) => message.id === completedQueued.userMessageId)!;
  assert.equal(fresh.role, "user");
  assert.equal(fresh.kind, "message", "the requeued run writes an ordinary user message");
  assert.equal(fresh.content, "Requeue after rejected steer");

  const requeuedRequest = modelRequests[1]!;
  assert.equal(requeuedRequest.filter((message) =>
    message.role === "user" && typeof message.content === "string"
    && message.content.includes("Requeue after rejected steer")).length, 1,
  "the requeued turn's prompt carries the question exactly once");

  // A later turn reads the requeued question from prompt history; before the
  // fix the rejected steer was filtered out and no ordinary message replaced it.
  const followUpResponse = await fetch(`${origin}/api/sessions/${sessionId}/runs`, {
    body: JSON.stringify({ content: "Follow-up after requeue" }),
    headers: jsonHeaders,
    method: "POST",
  });
  assert.equal(followUpResponse.status, 201);
  const followUp = await followUpResponse.json() as SessionRun;
  await waitForRunStatus(origin, sessionId, followUp.id, "completed");
  const followUpRequest = modelRequests.at(-1)!;
  assert.ok(followUpRequest.some((message) =>
    message.role === "user" && typeof message.content === "string"
    && message.content.includes("Requeue after rejected steer")),
  "the next turn's prompt history retains the requeued question");
});

test("a backend that cannot steer or deliver refuses the press instead of answering queued", async (context) => {
  const previous = hyperbotEnvSnapshot();
  const restoreEnv = setHyperbotEnv(previous, {
    SCIENCE_AGENT_EXECUTOR: "hyperbot",
    SCIENCE_AGENT_HYPERBOT_URL: undefined,
    SCIENCE_AGENT_HYPERBOT_TOKEN: undefined,
    SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN: undefined,
    SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE: undefined,
    SCIENCE_AGENT_HYPERBOT_MODEL: undefined,
    SCIENCE_AGENT_HYPERBOT_OWNER_TOKEN: undefined,
    SCIENCE_AGENT_HYPERBOT_BOT_ID: undefined,
    SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG: undefined,
    SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG_VERSION: undefined,
  });
  context.after(restoreEnv);

  const { origin, dataDir } = await startApi(context, "hyperbot-unsteerable-deliver");
  const { sessionId } = await createModelAndSession(origin, "http://127.0.0.1:1");

  const store = new SessionStore(dataDir);
  await store.load();
  const settingsSnapshot = store.resolveRuntimeSettings(sessionId).effective;
  const queued = await store.createSessionRun({ prompt: "Leave this queued", sessionId, settingsSnapshot });
  store.close();

  const response = await fetch(`${origin}/api/sessions/${sessionId}/runs/${queued.id}/deliver`, {
    headers: authorization,
    method: "POST",
  });
  const body = await response.json() as { code?: string; details?: { reason?: string }; error?: string };
  assert.equal(response.status, 409);
  assert.equal(body.code, "DELIVER_NOT_ACCEPTED");
  assert.equal(body.details?.reason, "unsupported_backend");
  const after = (await listRuns(origin, sessionId)).find((run) => run.id === queued.id)!;
  assert.equal(after.status, "queued", "the refused press leaves the row in the queue");
  assert.equal(after.sendNowRequestedAt, undefined, "it is not marked as accepted");
  assert.equal(after.consumedByRunId, undefined);
  assert.equal(after.userMessageId, undefined);
  assert.equal(after.finishedAt, undefined);
  assert.equal((await getSession(origin, sessionId)).messages.length, 0, "no steer message was written");
});


test("a steer-only backend refuses deliver with waiting on a blocked configuration-wait turn and leaves the row queued", async (context) => {
  const restoreEnv = setHyperbotEnv(hyperbotEnvSnapshot(), steerOnlyHyperbotEnv("http://127.0.0.1:1"));
  context.after(restoreEnv);

  const { origin, dataDir } = await startApi(context, "hyperbot-waiting-deliver");
  const { sessionId } = await createModelAndSession(origin, "http://127.0.0.1:1");

  const store = new SessionStore(dataDir);
  await store.load();
  const settingsSnapshot = store.resolveRuntimeSettings(sessionId).effective;
  const blocked = await store.createSessionRun({ prompt: "Blocked configuration turn", sessionId, settingsSnapshot });
  await store.updateSessionRun(sessionId, blocked.id, {
    configurationCheckpoint: {
      committedAt: new Date().toISOString(),
      requestId: "req-blocked-deliver",
      stopGeneration: store.notifications.generation(sessionId),
    },
    configurationWait: true,
    status: "blocked",
  });
  const queued = await store.createSessionRun({ prompt: "Stay queued while blocked", sessionId, settingsSnapshot });
  const messagesBefore = await store.readMessages(sessionId);
  store.close();

  const response = await fetch(`${origin}/api/sessions/${sessionId}/runs/${queued.id}/deliver`, {
    headers: authorization,
    method: "POST",
  });
  const body = await response.json() as { code?: string; details?: { reason?: string } };
  assert.equal(response.status, 409);
  assert.equal(body.code, "DELIVER_NOT_ACCEPTED");
  assert.equal(body.details?.reason, "waiting", "the blocked turn reports waiting, not not_deliverable");

  const runs = await listRuns(origin, sessionId);
  const afterBlocked = runs.find((run) => run.id === blocked.id)!;
  assert.equal(afterBlocked.status, "blocked");
  assert.equal(afterBlocked.configurationWait, true);
  const afterQueued = runs.find((run) => run.id === queued.id)!;
  assert.equal(afterQueued.status, "queued");
  assert.equal(afterQueued.consumedByRunId, undefined);
  assert.equal(afterQueued.userMessageId, undefined);
  assert.equal(afterQueued.finishedAt, undefined);
  assert.equal(afterQueued.sendNowRequestedAt, undefined);
  assert.equal(afterQueued.directSend, undefined);
  const detail = await getSession(origin, sessionId);
  assert.equal(detail.messages.length, messagesBefore.length, "waiting refusal writes no steer message");
  const events = await listRunEvents(origin, sessionId, queued.id);
  assert.equal(events.some((record) =>
    record.event.type === "run.status" && record.event.status === "cancelled"), false,
  "the row was not claimed and released");
});

test("idle send-now on a steer-only backend still starts the queued row", async (context) => {
  const hyperbotServer = createHttpServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/v1/host-executions" && request.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const submission = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { externalId: string };
        response.writeHead(202, { "content-type": "application/json" }).end(JSON.stringify({
          externalId: submission.externalId,
          run: { id: "host-run", attempt: 0, state: "succeeded", output: "done" },
        }));
        return;
      }
      const match = /^\/v1\/host-executions\/([^/]+)(?:\/(events))?$/u.exec(url.pathname);
      if (match) {
        const externalId = decodeURIComponent(match[1]!);
        if (match[2] === "events") {
          const cursor = Number(request.headers["last-event-id"] ?? "0");
          response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
          if (cursor < 1) {
            response.end(`id: 1\ndata: ${JSON.stringify({ id: 1, runId: "host-run", attempt: 0, type: "run.state_changed", state: "succeeded" })}\n\n`);
          } else {
            response.end();
          }
          return;
        }
        if (request.method === "GET") {
          response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
            externalId,
            run: { id: "host-run", attempt: 0, state: "succeeded", output: "done" },
          }));
          return;
        }
      }
      response.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "not_found" }));
    })().catch((failure: unknown) => {
      if (!response.headersSent) response.writeHead(500);
      response.end(String(failure));
    });
  });
  await new Promise<void>((listening) => hyperbotServer.listen(0, "127.0.0.1", listening));
  context.after(() => new Promise<void>((done) => {
    hyperbotServer.close(() => done());
    hyperbotServer.closeAllConnections();
  }));
  const restoreEnv = setHyperbotEnv(hyperbotEnvSnapshot(),
    steerOnlyHyperbotEnv(`http://127.0.0.1:${(hyperbotServer.address() as AddressInfo).port}`));
  context.after(restoreEnv);

  const { origin, dataDir } = await startApi(context, "hyperbot-idle-send-now");
  const { sessionId } = await createModelAndSession(origin, "http://127.0.0.1:1");

  const store = new SessionStore(dataDir);
  await store.load();
  const settingsSnapshot = store.resolveRuntimeSettings(sessionId).effective;
  const queued = await store.createSessionRun({ prompt: "Send me now while idle", sessionId, settingsSnapshot });
  store.close();

  const response = await fetch(`${origin}/api/sessions/${sessionId}/runs/${queued.id}/send-now`, {
    headers: authorization,
    method: "POST",
  });
  assert.equal(response.status, 200);
  const marked = await response.json() as SessionRun;
  assert.equal(marked.id, queued.id);
  assert.equal(marked.directSend, true, "send-now marks the waiting row direct-send");

  const starting = await waitUntil(
    () => listRunEvents(origin, sessionId, queued.id),
    (records) => records.some((record) => record.event.type === "run.status" && record.event.status === "running"),
    { description: "idle send-now row starting" },
  );
  assert.ok(starting.some((record) => record.event.type === "run.status" && record.event.status === "running"),
    "the scheduler started the idle queued row");
  const settled = await waitUntil(
    () => listRuns(origin, sessionId),
    (runs) => {
      const run = runs.find((entry) => entry.id === queued.id);
      return run !== undefined && !["queued", "running", "blocked"].includes(run.status);
    },
    { description: "idle send-now row leaving the queue" },
  );
  const after = settled.find((run) => run.id === queued.id)!;
  assert.notEqual(after.status, "queued", "the row left the idle queue and ran");
  assert.equal(after.directSend, true);
});
