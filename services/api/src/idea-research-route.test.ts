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

/**
 * The assistant turn the research route appends when it starts a research.
 *
 * No client sends `{operation: "create", content}`: both front ends reach the engine
 * through the agent's `create_idea_research` tool, which appends no message. That makes
 * the route's sentence the one piece of user-visible copy nothing else exercises, so it
 * is pinned here rather than through a journey that would stay green without it.
 */

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test, describe } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";

import type { ServerConfig } from "./bootstrap/config.js";
import { closeApiServer, createApiServer } from "./http/index.js";
import { cleanupTempDir } from "./testing/temp-dir.js";

const authorization = { authorization: "Bearer test-token", "content-type": "application/json" };

/** What the Python engine answers for a `create`; the route only reads `research.id`. */
const STARTED = {
  research: { id: "research-1", status: "running" },
  graph: { edges: [], nodes: [], objective: "", revision: 0, treeId: "research-1", updatedAt: "" },
};

function testConfig(dataDir: string, evolveUrl: string): ServerConfig {
  return {
    authToken: "test-token",
    dataDir,
    evolve: { internalToken: "engine-token", url: evolveUrl },
    gatewayIdleTimeoutMs: 240_000,
    gatewayTurnTimeoutMs: 0,
    host: "127.0.0.1",
    kernelIdleTimeoutMs: 0,
    memoryGraph: { internalToken: "test", url: "http://127.0.0.1:1" },
    modelCatalogPath: resolve(dataDir, "absent.json"),
    paperPythonPath: resolve(dataDir, "no-python"),
    paperWorkerPath: resolve(dataDir, "no-worker"),
    permissionWaitTimeoutMs: 0,
    port: 0,
    runnerExecTimeoutMs: 0,
    runnerMaxOutputBytes: 1_000_000,
    runnerMaxWorkspaceBytes: 10_737_418_240,
    runnerToken: "runner-test-token",
    runnerUrl: "http://127.0.0.1:1",
    sshConfigPath: resolve(dataDir, "ssh-config"),
    staticDir: resolve(dataDir, "no-web"),
    workspaceUpload: { maxFileBytes: 1_000_000, maxRequestBytes: 10_000_000, maxWorkspaceBytes: 10_737_418_240 },
  };
}

type RouteTestContext = { after: (hook: () => Promise<void>) => void };

/** The port a server is listening on, without asserting away the null/string
 *  cases `address()` allows. */
function listeningPort(server: Server): number {
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("the test server is not listening on a TCP port");
  return address.port;
}

function closeServer(server: Server): Promise<void> {
  return new Promise<void>((done) => {
    server.close(() => done());
    server.closeAllConnections();
  });
}

function afterClose(context: RouteTestContext, server: Server): void {
  context.after(() => closeServer(server));
}

function afterCloseAndRemove(context: RouteTestContext, server: Server, dataDir: string): void {
  context.after(async () => {
    await closeApiServer(server);
    await cleanupTempDir(dataDir, { label: "idea-research-route dataDir" });
  });
}

/** One isolated API + engine pair for a research command. The engine answers
 *  `/health` and `/stop`, records every command, and delegates the command
 *  itself to `answer`. */
async function startResearchRoute(
  context: RouteTestContext,
  suffix: string,
  answer: (command: Record<string, unknown>) => { status: number; body: unknown },
) {
  const dataDir = resolve(process.cwd(), ".tmp", `idea-research-${suffix}-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  const now = "2026-01-01T00:00:00.000Z";
  const project = { createdAt: now, id: `project-idea-${suffix}`, name: `${suffix} Project`, updatedAt: now };
  const session = {
    approvalMode: "always_allow" as const,
    createdAt: now,
    id: `session-idea-${suffix}`,
    projectId: project.id,
    title: `${suffix} Session`,
    updatedAt: now,
  };
  await writeFile(resolve(dataDir, "catalog.json"), `${JSON.stringify({ projects: [project], sessions: [session] }, null, 2)}\n`, "utf8");

  const commands: Array<Record<string, unknown>> = [];
  const engine = createHttpServer((request, response) => {
    if (request.method === "GET" && request.url === "/health") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ status: "healthy" }));
      return;
    }
    if (request.method === "POST" && (request.url ?? "").endsWith("/stop")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{}");
      return;
    }
    if (request.method === "POST" && request.url === "/idea-tree/research/command") {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        const command = JSON.parse(body) as Record<string, unknown>;
        commands.push(command);
        const { body: answerBody, status } = answer(command);
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(answerBody));
      });
      return;
    }
    response.writeHead(404).end();
  });
  afterClose(context, engine);
  await new Promise<void>((listening) => engine.listen(0, "127.0.0.1", listening));
  const engineOrigin = `http://127.0.0.1:${listeningPort(engine)}`;

  const api = createApiServer(testConfig(dataDir, engineOrigin));
  afterCloseAndRemove(context, api, dataDir);
  await new Promise<void>((listening) => api.listen(0, "127.0.0.1", listening));
  const origin = `http://127.0.0.1:${listeningPort(api)}`;

  const model = await fetch(`${origin}/api/models`, {
    body: JSON.stringify({ apiToken: "stub-token", baseUrl: "http://127.0.0.1:1/v1", model: "stub-model", name: "Stub engine" }),
    headers: authorization,
    method: "POST",
  });
  assert.equal(model.status, 201, `the stub model is accepted: ${await model.text()}`);
  return { commands, origin, sessionId: session.id };
}

function interruptedResearch(round: number, maxRounds: number) {
  return {
    research: {
      id: "research-1", objective: "探索低成本铁锰催化剂", status: "interrupted", phase: "ideate",
      round, batch: [], batchCompleted: 0, tokens: 0, usageKnown: true, reason: null,
      currentNodeId: null,
      settings: { maxRounds, maxTokens: null },
    },
    graph: { edges: [], nodes: [], objective: "探索低成本铁锰催化剂", revision: 0, treeId: "research-1", updatedAt: "" },
  };
}

describe("starting a research through its route", () => {
  test("the assistant turn it appends names the feature in Chinese", async (context) => {
    const dataDir = resolve(process.cwd(), ".tmp", `idea-research-route-${Date.now()}-${process.pid}`);
    await mkdir(dataDir, { recursive: true });
    const now = "2026-01-01T00:00:00.000Z";
    const project = { createdAt: now, id: "project-idea-route", name: "Route Project", updatedAt: now };
    const session = {
      approvalMode: "always_allow" as const,
      createdAt: now,
      id: "session-idea-route",
      projectId: project.id,
      title: "Route Session",
      updatedAt: now,
    };
    await writeFile(resolve(dataDir, "catalog.json"), `${JSON.stringify({ projects: [project], sessions: [session] }, null, 2)}\n`, "utf8");

    // The engine the research client talks to. `connection()` probes `/health` and one
    // authenticated cancel before it will hand the client a URL, so both are answered.
    const commands: Array<Record<string, unknown>> = [];
    const engine = createHttpServer((request, response) => {
      if (request.method === "GET" && request.url === "/health") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ status: "healthy" }));
        return;
      }
      if (request.method === "POST" && (request.url ?? "").endsWith("/stop")) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end("{}");
        return;
      }
      if (request.method === "POST" && request.url === "/idea-tree/research/command") {
        let body = "";
        request.on("data", (chunk) => { body += chunk; });
        request.on("end", () => {
          commands.push(JSON.parse(body) as Record<string, unknown>);
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify(STARTED));
        });
        return;
      }
      response.writeHead(404).end();
    });
    context.after(() => new Promise<void>((done) => { engine.close(() => done()); engine.closeAllConnections(); }));
    await new Promise<void>((listening) => engine.listen(0, "127.0.0.1", listening));
    const engineOrigin = `http://127.0.0.1:${(engine.address() as AddressInfo).port}`;

    const api = createApiServer(testConfig(dataDir, engineOrigin));
    context.after(async () => {
      await closeApiServer(api);
      await cleanupTempDir(dataDir, { label: "idea-research-route dataDir" });
    });
    await new Promise<void>((listening) => api.listen(0, "127.0.0.1", listening));
    const origin = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;

    // A create needs a model with a token: that is what the engine is handed credentials for.
    const model = await fetch(`${origin}/api/models`, {
      body: JSON.stringify({ apiToken: "stub-token", baseUrl: "http://127.0.0.1:1/v1", model: "stub-model", name: "Stub engine" }),
      headers: authorization,
      method: "POST",
    });
    const modelBody = await model.text();
    assert.equal(model.status, 201, `the stub model is accepted: ${modelBody}`);

    const content = "/idea-tree 探索低成本铁锰催化剂";
    const started = await fetch(`${origin}/api/sessions/${session.id}/idea-tree/research`, {
      body: JSON.stringify({ content, operation: "create" }),
      headers: authorization,
      method: "POST",
    });
    const startedBody = await started.text();
    assert.equal(started.status, 200, `the route starts the research: ${startedBody}`);
    const view = JSON.parse(startedBody) as { research: { id: string } };
    assert.equal(view.research.id, STARTED.research.id);

    // The engine was asked to create, with the command stripped off the objective.
    assert.equal(commands.length, 1);
    assert.equal(commands[0]?.operation, "create");
    assert.equal(commands[0]?.objective, "探索低成本铁锰催化剂");

    const messages = JSON.parse(await readFile(resolve(dataDir, "messages", `${session.id}.json`), "utf8")) as Array<{ content: string; role: string }>;
    const assistant = messages.filter((message) => message.role === "assistant");
    assert.equal(assistant.length, 1, "the route appends exactly one assistant turn");
    assert.match(assistant[0]!.content, /^已启动研究思路树（research-1）/);
    assert.ok(assistant[0]!.content.includes("请在研究思路树卡片查看实时进度"));
    assert.ok(!assistant[0]!.content.includes("Idea Tree"), "a zh-CN reader does not meet the English name in this turn");
  });
});

describe("refusing a resume through its route", () => {
  test("a spent round budget keeps the engine's 409, a stable code and its numbers", async (context) => {
    const dataDir = resolve(process.cwd(), ".tmp", `idea-research-refusal-${Date.now()}-${process.pid}`);
    await mkdir(dataDir, { recursive: true });
    const now = "2026-01-01T00:00:00.000Z";
    const project = { createdAt: now, id: "project-idea-refusal", name: "Refusal Project", updatedAt: now };
    const session = {
      approvalMode: "always_allow" as const,
      createdAt: now,
      id: "session-idea-refusal",
      projectId: project.id,
      title: "Refusal Session",
      updatedAt: now,
    };
    await writeFile(resolve(dataDir, "catalog.json"), `${JSON.stringify({ projects: [project], sessions: [session] }, null, 2)}\n`, "utf8");

    const refusal = "Research has spent its round budget (3 of 3 rounds) with no pending batch; start a new research";
    const exhausted = {
      research: {
        id: "research-1", objective: "探索低成本铁锰催化剂", status: "interrupted", phase: "ideate",
        round: 3, batch: [], batchCompleted: 0, tokens: 0, usageKnown: true,
        reason: "ideate: invalid model result after one correction: empty or truncated model output; stage cannot continue",
        currentNodeId: null,
        settings: { maxRounds: 3, maxTokens: null },
      },
      graph: { edges: [], nodes: [], objective: "探索低成本铁锰催化剂", revision: 0, treeId: "research-1", updatedAt: "" },
    };
    const commands: Array<Record<string, unknown>> = [];
    const engine = createHttpServer((request, response) => {
      if (request.method === "GET" && request.url === "/health") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ status: "healthy" }));
        return;
      }
      if (request.method === "POST" && (request.url ?? "").endsWith("/stop")) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end("{}");
        return;
      }
      if (request.method === "POST" && request.url === "/idea-tree/research/command") {
        let body = "";
        request.on("data", (chunk) => { body += chunk; });
        request.on("end", () => {
          const command = JSON.parse(body) as Record<string, unknown>;
          commands.push(command);
          if (command.operation === "get") {
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify(exhausted));
            return;
          }
          // The engine refuses the resume: nothing was started, and its own status
          // and sentence are the whole answer.
          response.writeHead(409, { "content-type": "application/json" });
          response.end(JSON.stringify({ detail: refusal }));
        });
        return;
      }
      response.writeHead(404).end();
    });
    afterClose(context, engine);
    await new Promise<void>((listening) => engine.listen(0, "127.0.0.1", listening));
    const engineOrigin = `http://127.0.0.1:${listeningPort(engine)}`;

    const api = createApiServer(testConfig(dataDir, engineOrigin));
    afterCloseAndRemove(context, api, dataDir);
    await new Promise<void>((listening) => api.listen(0, "127.0.0.1", listening));
    const origin = `http://127.0.0.1:${listeningPort(api)}`;

    const model = await fetch(`${origin}/api/models`, {
      body: JSON.stringify({ apiToken: "stub-token", baseUrl: "http://127.0.0.1:1/v1", model: "stub-model", name: "Stub engine" }),
      headers: authorization,
      method: "POST",
    });
    assert.equal(model.status, 201, `the stub model is accepted: ${await model.text()}`);

    const refused = await fetch(`${origin}/api/sessions/${session.id}/idea-tree/research`, {
      body: JSON.stringify({ operation: "continue", researchId: "research-1" }),
      headers: authorization,
      method: "POST",
    });
    const refusedBody = await refused.text();
    assert.equal(refused.status, 409, `the engine's 409 reaches the client instead of a flat 400: ${refusedBody}`);
    const body = JSON.parse(refusedBody) as { code?: string; details?: Record<string, unknown>; error?: string };
    assert.equal(body.code, "IDEA_RESEARCH_ROUND_BUDGET_SPENT", "a client can switch on the refusal");
    assert.deepEqual(body.details, { maxRounds: 3, round: 3 }, "the numbers the panel needs survive the proxy");
    assert.equal(body.error, refusal, "the engine's own sentence is preserved for the client");
    assert.deepEqual(commands.map((command) => command.operation), ["get", "continue"], "the read that decides resumability is the only work before the refusal");
  });

  test("an engine refusal without numbers keeps its 409 and adds no code", async (context) => {
    const route = await startResearchRoute(context, "ended", (command) => command.operation === "get"
      ? { status: 200, body: interruptedResearch(1, 3) }
      : { status: 409, body: { detail: "Research has ended; create a new research" } });
    const refused = await fetch(`${route.origin}/api/sessions/${route.sessionId}/idea-tree/research`, {
      body: JSON.stringify({ operation: "continue", researchId: "research-1" }),
      headers: authorization,
      method: "POST",
    });
    const refusedBody = await refused.text();
    assert.equal(refused.status, 409, `a numberless refusal keeps the engine's status: ${refusedBody}`);
    const body = JSON.parse(refusedBody) as { code?: string; details?: unknown; error?: string };
    assert.equal(body.code, undefined, "only the spent-round refusal carries the stable code");
    assert.equal(body.details, undefined);
    assert.equal(body.error, "Research has ended; create a new research");
  });

  test("a sidecar internal-auth refusal is a 502, not the reader's 401", async (context) => {
    const route = await startResearchRoute(context, "auth", () => ({
      status: 401, body: { detail: "invalid internal token" },
    }));
    const refused = await fetch(`${route.origin}/api/sessions/${route.sessionId}/idea-tree/research`, {
      body: JSON.stringify({ operation: "continue", researchId: "research-1" }),
      headers: authorization,
      method: "POST",
    });
    const refusedBody = await refused.text();
    assert.equal(refused.status, 502, `the sidecar's auth failure is a service fault, not the reader's token: ${refusedBody}`);
    const body = JSON.parse(refusedBody) as { error?: string };
    assert.match(body.error ?? "", /internal credentials/);
    assert.equal((body.error ?? "").includes("invalid internal token"), false, "the sidecar's sentence is not reused as an auth verdict");

    const listed = await fetch(`${route.origin}/api/sessions/${route.sessionId}/idea-tree/research`, { headers: authorization });
    assert.equal(listed.status, 502, "a read path cannot sign the reader out either");
  });
});
