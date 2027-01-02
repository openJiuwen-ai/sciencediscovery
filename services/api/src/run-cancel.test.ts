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
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";


import type { CancelRunResult, ModelProfile, Project, RunnerHealth, Session, SessionDetail, SessionRun, SessionRunEvent, SessionUsageSummary, Subagent } from "@sciencediscovery/schema";

import { DEFAULT_WAIT_TIMEOUT_MS, waitUntil } from "../../../test/helpers/wait-until.js";
import { watchDataDirQuiet } from "./testing/data-dir-quiet.js";
import { AgentVersionRecorder } from "./native-agent/versioning.js";
import { offlineMcpTransport } from "./mcp/offline-transport.fixture.js";
import { closeApiServer, createApiServer, type ServerConfig } from "./server.js";

const authorization = { authorization: "Bearer test-token" };
const jsonHeaders = { ...authorization, "content-type": "application/json" };
const onJiuwenSwarm = process.env.SCIENCE_AGENT_EXECUTOR?.trim() === "jiuwenswarm";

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
    // No packaging snapshot in tests: the catalog stays empty unless a test installs one.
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

// Swarm's skill-index and title calls have no tools; they are not Session turns.
async function isSessionTurn(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const body = JSON.parse(Buffer.concat(chunks).toString()) as { tools?: unknown[]; stream?: boolean };
  if (body.tools?.length) return true;
  if (body.stream) {
    response.writeHead(200, { "content-type": "text/event-stream" });
    writeSseEvent(response, { choices: [{ delta: { content: "{}" } }] });
    writeSseEvent(response, { choices: [{ delta: {}, finish_reason: "stop" }] });
    response.end("data: [DONE]\n\n");
  } else {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "{}" }, finish_reason: "stop" }] }));
  }
  return false;
}

/**
 * Reproduces a stuck run: the model endpoint accepts `POST /chat/completions`
 * and never answers, so the agent turn hangs and the SSE stream produces no
 * terminal event until something aborts it.
 */
function startHangingGateway(context: TestContext): Promise<{ origin: string; runCount: () => number }> {
  let runCount = 0;
  const openRuns: ServerResponse[] = [];
  const server = createHttpServer(async (request, response) => {
    if (request.url === "/chat/completions" && request.method === "POST") {
      if (!await isSessionTurn(request, response)) return;
      runCount += 1;
      openRuns.push(response);
      return; // never respond
    }
    response.writeHead(404).end();
  });
  context.after(() => new Promise<void>((done) => {
    for (const open of openRuns) open.destroy();
    server.close(() => done());
    server.closeAllConnections();
  }));
  return new Promise((ready) => {
    server.listen(0, "127.0.0.1", () => ready({
      origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      runCount: () => runCount,
    }));
  });
}

async function assertBackgroundRequestsIgnored(context: TestContext, startGateway: typeof startHangingGateway): Promise<void> {
  const gateway = await startGateway(context);
  const background = await fetch(`${gateway.origin}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: "Build the skill index" }] }),
    signal: AbortSignal.timeout(1_000),
  }).catch(() => undefined);
  assert.equal(gateway.runCount(), 0, "a background request is not a Session run turn");
  assert.ok(background?.ok, "housekeeping receives a response instead of hanging");

  const turn = fetch(`${gateway.origin}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ tools: [{ type: "function", function: { name: "run_shell" } }] }),
    signal: AbortSignal.timeout(1_000),
  }).catch(() => undefined);
  await turn;
  assert.equal(gateway.runCount(), 1, "a tool-enabled Session turn is still counted");
  const streamedBackground = await fetch(`${gateway.origin}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ tools: [], stream: true, messages: [{ role: "user", content: "Rebuild a subtree" }] }),
    signal: AbortSignal.timeout(1_000),
  });
  assert.match(await streamedBackground.text(), /data: \[DONE\]/);
  assert.equal(gateway.runCount(), 1, "background work after a Session turn is also excluded");
}

test("hanging gateway ignores background model requests", async (context) => {
  await assertBackgroundRequestsIgnored(context, startHangingGateway);
});

test("permission gateway ignores background model requests", async (context) => {
  await assertBackgroundRequestsIgnored(context, startBlockingPermissionGateway);
});

function writeSseEvent(response: ServerResponse, event: unknown): void {
  response.write(`data: ${JSON.stringify(event)}\n\n`);
}

/** The scripted model calls run_shell, so the REAL in-process tool execution
 *  hits the permission gate and the run blocks awaiting the user's decision. */
function startBlockingPermissionGateway(context: TestContext): Promise<{ origin: string; runCount: () => number }> {
  let runCount = 0;
  const server = createHttpServer(async (request, response) => {
    if (request.url === "/chat/completions" && request.method === "POST") {
      if (!await isSessionTurn(request, response)) return;
      runCount += 1;
      response.writeHead(200, { "content-type": "text/event-stream" });
      writeSseEvent(response, {
        choices: [{ delta: { tool_calls: [{ index: 0, id: `call-shell-${runCount}`, type: "function", function: { name: "run_shell", arguments: JSON.stringify({ command: "printf 1" }) } }] } }],
      });
      writeSseEvent(response, { choices: [{ delta: {}, finish_reason: "tool_calls" }] });
      response.write("data: [DONE]\n\n");
      response.end();
      return;
    }
    response.writeHead(404).end();
  });
  context.after(() => new Promise<void>((done) => {
    server.close(() => done());
    server.closeAllConnections();
  }));
  return new Promise((ready) => {
    server.listen(0, "127.0.0.1", () => ready({
      origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      runCount: () => runCount,
    }));
  });
}

/** The scripted model proposes a settings change, so the run parks on a real
 *  configuration decision instead of a permission question. */
function startBlockingConfigurationGateway(context: TestContext): Promise<{ origin: string; runCount: () => number }> {
  let runCount = 0;
  const server = createHttpServer(async (request, response) => {
    if (request.url === "/chat/completions" && request.method === "POST") {
      if (!await isSessionTurn(request, response)) return;
      runCount += 1;
      response.writeHead(200, { "content-type": "text/event-stream" });
      writeSseEvent(response, {
        choices: [{ delta: { tool_calls: [{ index: 0, id: `call-config-${runCount}`, type: "function", function: { name: "configuration", arguments: JSON.stringify({
          action: "propose",
          capabilityId: "timeouts.configure",
          values: { gatewayIdleTimeoutMs: 50 },
          reason: "Use the shorter gateway timeout the user asked for.",
        }) } }] } }],
      });
      writeSseEvent(response, { choices: [{ delta: {}, finish_reason: "tool_calls" }] });
      response.write("data: [DONE]\n\n");
      response.end();
      return;
    }
    response.writeHead(404).end();
  });
  context.after(() => new Promise<void>((done) => {
    server.close(() => done());
    server.closeAllConnections();
  }));
  return new Promise((ready) => {
    server.listen(0, "127.0.0.1", () => ready({
      origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      runCount: () => runCount,
    }));
  });
}

function startBlockingPermissionUsageGateway(context: TestContext): Promise<{ origin: string; runCount: () => number }> {
  let runCount = 0;
  const server = createHttpServer((request, response) => {
    if (request.url === "/chat/completions" && request.method === "POST") {
      runCount += 1;
      request.resume();
      request.on("end", () => {
        response.writeHead(200, { "content-type": "text/event-stream" });
        writeSseEvent(response, {
          choices: [{ delta: { tool_calls: [{ index: 0, id: `call-shell-${runCount}`, type: "function", function: { name: "run_shell", arguments: JSON.stringify({ command: "printf 1" }) } }] } }],
        });
        writeSseEvent(response, { choices: [], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } });
        writeSseEvent(response, { choices: [{ delta: {}, finish_reason: "tool_calls" }] });
        response.write("data: [DONE]\n\n");
        response.end();
      });
      return;
    }
    response.writeHead(404).end();
  });
  context.after(() => new Promise<void>((done) => {
    server.close(() => done());
    server.closeAllConnections();
  }));
  return new Promise((ready) => {
    server.listen(0, "127.0.0.1", () => ready({
      origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      runCount: () => runCount,
    }));
  });
}

function startRejectingGateway(context: TestContext): Promise<{ origin: string; runCount: () => number }> {
  let runCount = 0;
  const server = createHttpServer((request, response) => {
    if (request.url === "/chat/completions" && request.method === "POST") {
      runCount += 1;
      request.resume();
      request.on("end", () => {
        response.writeHead(401, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "invalid api key" } }));
      });
      return;
    }
    response.writeHead(404).end();
  });
  context.after(() => new Promise<void>((done) => {
    server.close(() => done());
    server.closeAllConnections();
  }));
  return new Promise((ready) => {
    server.listen(0, "127.0.0.1", () => ready({
      origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      runCount: () => runCount,
    }));
  });
}

function startUsageGateway(context: TestContext): Promise<{ origin: string; runCount: () => number }> {
  let runCount = 0;
  const server = createHttpServer((request, response) => {
    if (request.url === "/chat/completions" && request.method === "POST") {
      runCount += 1;
      request.resume();
      request.on("end", () => {
        response.writeHead(200, { "content-type": "text/event-stream" });
        writeSseEvent(response, { choices: [{ delta: { content: "Done" } }] });
        writeSseEvent(response, { choices: [], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } });
        writeSseEvent(response, { choices: [{ delta: {}, finish_reason: "stop" }] });
        response.write("data: [DONE]\n\n");
        response.end();
      });
      return;
    }
    response.writeHead(404).end();
  });
  context.after(() => new Promise<void>((done) => {
    server.close(() => done());
    server.closeAllConnections();
  }));
  return new Promise((ready) => {
    server.listen(0, "127.0.0.1", () => ready({
      origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      runCount: () => runCount,
    }));
  });
}

/**
 * Reproduces the shape a Stop interrupts with a message already sent: the
 * first Session turn hangs (the run the user stops), and every later turn
 * answers "Done" at once (a directly sent message, or a delivery that Stop
 * kept). The `runCount` tells how many turns actually reached the gateway.
 */
function startHoldFirstTurnGateway(context: TestContext): Promise<{
  origin: string;
  requests: Array<Array<{ content?: unknown; role?: string }>>;
  runCount: () => number;
}> {
  let runCount = 0;
  const openRuns: ServerResponse[] = [];
  const requests: Array<Array<{ content?: unknown; role?: string }>> = [];
  const server = createHttpServer(async (request, response) => {
    if (request.url === "/chat/completions" && request.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString()) as {
        messages?: Array<{ content?: unknown; role?: string }>;
        stream?: boolean;
        tools?: unknown[];
      };
      if (!body.tools?.length) {
        // Background calls (title, skill index) are answered, never held.
        if (body.stream) {
          response.writeHead(200, { "content-type": "text/event-stream" });
          writeSseEvent(response, { choices: [{ delta: { content: "{}" } }] });
          writeSseEvent(response, { choices: [{ delta: {}, finish_reason: "stop" }] });
          response.end("data: [DONE]\n\n");
        } else {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "{}" }, finish_reason: "stop" }] }));
        }
        return;
      }
      runCount += 1;
      requests.push(body.messages ?? []);
      if (runCount === 1) {
        openRuns.push(response);
        return; // never respond: the first run hangs until it is stopped
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      writeSseEvent(response, { choices: [{ delta: { content: "Done" } }] });
      writeSseEvent(response, { choices: [{ delta: {}, finish_reason: "stop" }] });
      response.write("data: [DONE]\n\n");
      response.end();
      return;
    }
    response.writeHead(404).end();
  });
  context.after(() => new Promise<void>((done) => {
    for (const open of openRuns) open.destroy();
    server.close(() => done());
    server.closeAllConnections();
  }));
  return new Promise((ready) => {
    server.listen(0, "127.0.0.1", () => ready({
      origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      requests,
      runCount: () => runCount,
    }));
  });
}

/** Two model turns: a tool call, then the final answer. */
function startMultiTurnUsageGateway(context: TestContext): Promise<{ origin: string; runCount: () => number }> {
  let runCount = 0;
  const server = createHttpServer((request, response) => {
    if (request.url === "/chat/completions" && request.method === "POST") {
      runCount += 1;
      const turn = runCount;
      request.resume();
      request.on("end", () => {
        response.writeHead(200, { "content-type": "text/event-stream" });
        if (turn === 1) {
          writeSseEvent(response, {
            choices: [{ delta: { tool_calls: [{ index: 0, id: "call-read", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "absent.txt" }) } }] } }],
          });
          writeSseEvent(response, { choices: [], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } });
          writeSseEvent(response, { choices: [{ delta: {}, finish_reason: "tool_calls" }] });
        } else {
          writeSseEvent(response, { choices: [{ delta: { content: "Done" } }] });
          writeSseEvent(response, { choices: [], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } });
          writeSseEvent(response, { choices: [{ delta: {}, finish_reason: "stop" }] });
        }
        response.write("data: [DONE]\n\n");
        response.end();
      });
      return;
    }
    response.writeHead(404).end();
  });
  context.after(() => new Promise<void>((done) => {
    server.close(() => done());
    server.closeAllConnections();
  }));
  return new Promise((ready) => {
    server.listen(0, "127.0.0.1", () => ready({
      origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      runCount: () => runCount,
    }));
  });
}

/** Delegates one `task` whose child is capped at one model turn. The child's
 *  first turn calls a tool, then the next turn start trips the turn budget, so
 *  the child terminates abnormally without a whole-loop `usage` summary.
 *  `reportChildUsage` controls whether that turn carries provider usage. */
function startTurnCappedDelegatedGateway(
  context: TestContext,
  options: { reportChildUsage: boolean },
): Promise<{ origin: string; runCount: () => number; childRunCount: () => number }> {
  let runCount = 0;
  let childRunCount = 0;
  const server = createHttpServer(async (request, response) => {
    if (request.url === "/chat/completions" && request.method === "POST") {
      runCount += 1;
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        messages?: Array<{ role?: string; content?: string; tool_call_id?: string }>;
        tools?: Array<{ function?: { name?: string } }>;
      };
      const isChild = body.messages?.some(message => message.role === "system"
        && message.content?.includes("Applied subagent preset general-purpose"));
      const hasTaskResult = body.messages?.some(message => message.role === "tool" && message.tool_call_id === "call-task");
      const hasTaskTool = body.tools?.some(tool => tool.function?.name === "task");
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (isChild) {
        childRunCount += 1;
        writeSseEvent(response, { choices: [{ delta: { tool_calls: [{ index: 0, id: "call-read", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "absent.txt" }) } }] } }] });
        if (options.reportChildUsage) {
          writeSseEvent(response, { choices: [], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } });
        }
        writeSseEvent(response, { choices: [{ delta: {}, finish_reason: "tool_calls" }] });
      } else if (!hasTaskResult && !hasTaskTool) {
        writeSseEvent(response, { choices: [{ delta: { tool_calls: [{ index: 0, id: "call-discover-task", type: "function",
          function: { name: "tool_search", arguments: JSON.stringify({ query: "select:task" }) } }] } }] });
        writeSseEvent(response, { choices: [], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } });
        writeSseEvent(response, { choices: [{ delta: {}, finish_reason: "tool_calls" }] });
      } else if (!hasTaskResult) {
        writeSseEvent(response, {
          choices: [{ delta: { tool_calls: [{ index: 0, id: "call-task", type: "function", function: {
            name: "task", arguments: JSON.stringify({
              description: "Cap the child at one turn",
              max_turns: 1,
              prompt: "Call a tool so the turn budget stops you.",
            }),
          } }] } }],
        });
        writeSseEvent(response, { choices: [], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } });
        writeSseEvent(response, { choices: [{ delta: {}, finish_reason: "tool_calls" }] });
      } else {
        writeSseEvent(response, { choices: [{ delta: { content: "Done" } }] });
        writeSseEvent(response, { choices: [], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } });
        writeSseEvent(response, { choices: [{ delta: {}, finish_reason: "stop" }] });
      }
      response.write("data: [DONE]\n\n");
      response.end();
      return;
    }
    response.writeHead(404).end();
  });
  context.after(() => new Promise<void>((done) => {
    server.close(() => done());
    server.closeAllConnections();
  }));
  return new Promise((ready) => {
    server.listen(0, "127.0.0.1", () => ready({
      origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      childRunCount: () => childRunCount,
      runCount: () => runCount,
    }));
  });
}

/** Discovers task when deferred, delegates once, then answers. */
function startDelegatedUsageGateway(context: TestContext): Promise<{ origin: string; runCount: () => number }> {
  let runCount = 0;
  const server = createHttpServer(async (request, response) => {
    if (request.url === "/chat/completions" && request.method === "POST") {
      runCount += 1;
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        messages?: Array<{ role?: string; content?: string; tool_call_id?: string }>;
        tools?: Array<{ function?: { name?: string } }>;
      };
      const isChild = body.messages?.some(message => message.role === "system"
        && message.content?.includes("Applied subagent preset general-purpose"));
      const hasTaskResult = body.messages?.some(message => message.role === "tool" && message.tool_call_id === "call-task");
      const discover = !isChild && !hasTaskResult && !body.tools?.some(tool => tool.function?.name === "task");
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (discover) {
        writeSseEvent(response, { choices: [{ delta: { tool_calls: [{ index: 0, id: "call-discover-task", type: "function",
          function: { name: "tool_search", arguments: JSON.stringify({ query: "select:task" }) } }] } }] });
        writeSseEvent(response, { choices: [], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } });
        writeSseEvent(response, { choices: [{ delta: {}, finish_reason: "tool_calls" }] });
      } else if (!isChild && !hasTaskResult) {
        writeSseEvent(response, {
          choices: [{ delta: { tool_calls: [{ index: 0, id: "call-task", type: "function", function: { name: "task", arguments: JSON.stringify({ description: "Check the workspace", prompt: "Reply with the word done and nothing else." }) } }] } }],
        });
        writeSseEvent(response, { choices: [], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } });
        writeSseEvent(response, { choices: [{ delta: {}, finish_reason: "tool_calls" }] });
      } else {
        writeSseEvent(response, { choices: [{ delta: { content: "Done" } }] });
        writeSseEvent(response, { choices: [], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } });
        writeSseEvent(response, { choices: [{ delta: {}, finish_reason: "stop" }] });
      }
      response.write("data: [DONE]\n\n");
      response.end();
      return;
    }
    response.writeHead(404).end();
  });
  context.after(() => new Promise<void>((done) => {
    server.close(() => done());
    server.closeAllConnections();
  }));
  return new Promise((ready) => {
    server.listen(0, "127.0.0.1", () => ready({
      origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      runCount: () => runCount,
    }));
  });
}

/** Only `/health` is reached in these tests; no Runner execution is started. */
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

/** Minimal managed Shell Runner: accepts executions, keeps them running until
 *  cancelled, and records every cancel request by execution ID. */
function startManagedShellRunner(context: TestContext): Promise<{
  origin: string;
  started: string[];
  cancelled: string[];
}> {
  const executions = new Map<string, Record<string, unknown> & { id: string; sessionId: string; agentId: string; state: string; queuedAt: string }>();
  const started: string[] = [];
  const cancelled: string[] = [];
  const server = createHttpServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const send = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
      return true;
    };
    if (request.method === "GET" && url.pathname === "/health") {
      return send(200, RUNNER_HEALTH);
    }
    if (request.method === "GET" && url.pathname === "/execution-capability") {
      return send(200, {
        checkedAt: new Date().toISOString(),
        ready: true,
        readyFor: { python: true, shell: true },
        sandbox: "bubblewrap",
        shell: { available: true },
      });
    }
    if (request.method === "POST" && url.pathname === "/shell-executions") {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const input = JSON.parse(Buffer.concat(chunks).toString()) as { executionId: string; agentId: string; permissionEpoch?: { sessionId?: string } };
      const record = { id: input.executionId, sessionId: input.permissionEpoch?.sessionId ?? "", agentId: input.agentId, state: "running", queuedAt: new Date().toISOString() };
      executions.set(record.id, record);
      started.push(record.id);
      return send(200, record);
    }
    const cancelMatch = url.pathname.match(/^\/shell-executions\/([^/]+)\/cancel$/);
    if (cancelMatch && request.method === "POST") {
      const id = decodeURIComponent(cancelMatch[1]!);
      const record = executions.get(id);
      if (!record) return send(404, { error: "not found" });
      cancelled.push(id);
      record.state = "cancelled";
      return send(202, record);
    }
    const getMatch = url.pathname.match(/^\/shell-executions\/([^/]+)$/);
    if (getMatch && request.method === "GET") {
      const id = decodeURIComponent(getMatch[1]!);
      const record = executions.get(id);
      if (!record) return send(404, { error: "not found" });
      return send(200, record);
    }
    return send(404, { error: "not found" });
  });
  context.after(() => new Promise<void>((done) => {
    server.close(() => done());
    server.closeAllConnections();
  }));
  return new Promise((ready) => {
    server.listen(0, "127.0.0.1", () => ready({
      origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      started, cancelled,
    }));
  });
}

/** First turn starts a background run_shell, the second model call hangs so the
 *  run stays active for Stop, and any later run answers its own question
 *  while recording the exact prompt the model received. */
function startStopExecutionsGateway(context: TestContext): Promise<{
  origin: string;
  runCount: () => number;
  prompts: () => Array<Array<{ role?: string; content?: unknown }>>;
}> {
  let turns = 0;
  const prompts: Array<Array<{ role?: string; content?: unknown }>> = [];
  const server = createHttpServer(async (request, response) => {
    if (request.url !== "/chat/completions" || request.method !== "POST") {
      response.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString()) as { tools?: unknown[]; messages?: Array<{ role?: string; content?: unknown }>; stream?: boolean };
    if (!body.tools?.length) {
      if (body.stream) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        writeSseEvent(response, { choices: [{ delta: { content: "{}" } }] });
        writeSseEvent(response, { choices: [{ delta: {}, finish_reason: "stop" }] });
        response.end("data: [DONE]\n\n");
      } else {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "{}" }, finish_reason: "stop" }] }));
      }
      return;
    }
    turns += 1;
    prompts.push(body.messages ?? []);
    response.writeHead(200, { "content-type": "text/event-stream" });
    if (turns === 1) {
      writeSseEvent(response, {
        choices: [{ delta: { tool_calls: [{ index: 0, id: "call-stop-shell", type: "function",
          function: { name: "run_shell", arguments: JSON.stringify({ command: "sleep 30", background: true }) } }] } }],
      });
      writeSseEvent(response, { choices: [{ delta: {}, finish_reason: "tool_calls" }] });
      response.write("data: [DONE]\n\n");
      response.end();
      return;
    }
    if (turns === 2) {
      // Keep the turn open so the run is active when Stop arrives.
      return;
    }
    writeSseEvent(response, { choices: [{ delta: { content: "2+2 等于 4。" } }] });
    writeSseEvent(response, { choices: [{ delta: {}, finish_reason: "stop" }] });
    response.write("data: [DONE]\n\n");
    response.end();
  });
  context.after(() => new Promise<void>((done) => {
    server.close(() => done());
    server.closeAllConnections();
  }));
  return new Promise((ready) => {
    server.listen(0, "127.0.0.1", () => ready({
      origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      runCount: () => turns,
      prompts: () => prompts,
    }));
  });
}

/** Run 1 starts a background shell and completes; run 2 starts another and
 *  hangs so Stop lands only on run 2. */
function startEarlierRunBackgroundGateway(context: TestContext): Promise<{ origin: string; runCount: () => number }> {
  let turns = 0;
  const server = createHttpServer(async (request, response) => {
    if (request.url !== "/chat/completions" || request.method !== "POST") {
      response.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString()) as { tools?: unknown[]; stream?: boolean; messages?: Array<{ role?: string }> };
    const toolMessages = body.messages?.filter((message) => message.role === "tool").length ?? 0;
    if (!body.tools?.length) {
      if (body.stream) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        writeSseEvent(response, { choices: [{ delta: { content: "{}" } }] });
        writeSseEvent(response, { choices: [{ delta: {}, finish_reason: "stop" }] });
        response.end("data: [DONE]\n\n");
      } else {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "{}" }, finish_reason: "stop" }] }));
      }
      return;
    }
    turns += 1;
    response.writeHead(200, { "content-type": "text/event-stream" });
    if (turns === 1 || turns === 3) {
      writeSseEvent(response, {
        choices: [{ delta: { tool_calls: [{ index: 0, id: `call-bg-${turns}`, type: "function",
          function: { name: "run_shell", arguments: JSON.stringify({ command: `sleep ${turns}`, background: true }) } }] } }],
      });
      writeSseEvent(response, { choices: [{ delta: {}, finish_reason: "tool_calls" }] });
      response.write("data: [DONE]\n\n");
      response.end();
      return;
    }
    if (turns === 2 && toolMessages >= 1) {
      writeSseEvent(response, { choices: [{ delta: { content: "后台任务已启动。" } }] });
      writeSseEvent(response, { choices: [{ delta: {}, finish_reason: "stop" }] });
      response.write("data: [DONE]\n\n");
      response.end();
      return;
    }
    // Run 2 after its tool result stays open for Stop.
    if (turns === 4) return;
    writeSseEvent(response, { choices: [{ delta: { content: "done" } }] });
    writeSseEvent(response, { choices: [{ delta: {}, finish_reason: "stop" }] });
    response.write("data: [DONE]\n\n");
    response.end();
  });
  context.after(() => new Promise<void>((done) => {
    server.close(() => done());
    server.closeAllConnections();
  }));
  return new Promise((ready) => {
    server.listen(0, "127.0.0.1", () => ready({
      origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      runCount: () => turns,
    }));
  });
}

interface TestApi {
  close: () => Promise<void>;
  dataDir: string;
  gatewayRunCount: () => number;
  modelId: string;
  origin: string;
  projectId: string;
}

async function startApi(
  context: TestContext,
  name: string,
  startGateway: (context: TestContext) => Promise<{ origin: string; runCount: () => number }> = startHangingGateway,
  options: { dataDir?: string; modelId?: string; projectId?: string; gateway?: { origin: string; runCount: () => number }; runnerUrl?: string } = {},
): Promise<TestApi> {
  // Only the call that creates the directory owns its teardown; a call that
  // reopens an existing data directory (a restart) closes its own server and
  // leaves the directory to the first call's cleanup.
  const ownsDataDir = options.dataDir === undefined;
  const dataDir = options.dataDir ?? resolve(process.cwd(), ".tmp", `${name}-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  let server: ReturnType<typeof createApiServer> | undefined;
  context.after(async () => {
    if (!ownsDataDir) {
      if (server) await closeApiServer(server);
      return;
    }
    const quiet = watchDataDirQuiet(dataDir);
    try {
      if (server) await closeApiServer(server);
      quiet.markQuiet();
      await quiet.assertQuiet(500);
    } finally { quiet.stop(); }
    await rm(dataDir, { force: true, recursive: true, maxRetries: 10, retryDelay: 100 });
  });
  const [runnerUrl, startedGateway] = await Promise.all([
    options.runnerUrl ? Promise.resolve(options.runnerUrl) : startStubRunner(context),
    options.gateway ? Promise.resolve(options.gateway) : startGateway(context),
  ]);
  const gateway = options.gateway ?? startedGateway;
  server = createApiServer(testConfig(dataDir, runnerUrl), { mcpTransport: offlineMcpTransport });
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const close = async () => { if (server) await closeApiServer(server); };

  if (options.modelId && options.projectId) {
    return { close, dataDir, gatewayRunCount: gateway.runCount, modelId: options.modelId, origin, projectId: options.projectId };
  }

  const modelResponse = await fetch(`${origin}/api/models`, {
    body: JSON.stringify({
      apiToken: "test-model-token",
      baseUrl: gateway.origin,
      model: "test-model",
      name: "Test model",
      vision: false,
    }),
    headers: jsonHeaders,
    method: "POST",
  });
  assert.equal(modelResponse.status, 201);
  const projectResponse = await fetch(`${origin}/api/projects`, {
    body: JSON.stringify({ name: `Project ${name}` }),
    headers: jsonHeaders,
    method: "POST",
  });
  assert.equal(projectResponse.status, 201);
  return {
    close,
    dataDir,
    gatewayRunCount: gateway.runCount,
    modelId: (await modelResponse.json() as ModelProfile).id,
    origin,
    projectId: (await projectResponse.json() as Project).id,
  };
}

function wakeStopped(api: TestApi, sessionId: string): boolean {
  const db = new DatabaseSync(resolve(api.dataDir, "catalog.sqlite"), { readOnly: true });
  try { return Boolean(db.prepare("SELECT stopped FROM agent_wake_gates WHERE session = ?").get(sessionId)?.stopped); }
  finally { db.close(); }
}

async function createSession(api: TestApi, title: string, overrides: Partial<Pick<Session, "approvalMode">> = {}): Promise<string> {
  const response = await fetch(`${api.origin}/api/projects/${api.projectId}/sessions`, {
    body: JSON.stringify({ ...overrides, modelId: api.modelId, title }),
    headers: jsonHeaders,
    method: "POST",
  });
  assert.equal(response.status, 201);
  return (await response.json() as Session).id;
}

async function startRun(api: TestApi, sessionId: string, content: string): Promise<Response> {
  const response = await fetch(`${api.origin}/api/sessions/${sessionId}/messages`, {
    body: JSON.stringify({ content }),
    headers: jsonHeaders,
    method: "POST",
  });
  if (response.ok) {
    const acceptedRunId = response.headers.get("x-sciencediscovery-run-id");
    assert.ok(acceptedRunId, "An accepted POST exposes its durable run before any SSE frame is read");
    assert.ok((await listRuns(api, sessionId)).some(run => run.id === acceptedRunId));
  }
  return response;
}

async function createRun(api: TestApi, sessionId: string, content: string): Promise<SessionRun> {
  const response = await fetch(`${api.origin}/api/sessions/${sessionId}/runs`, {
    body: JSON.stringify({ content }),
    headers: jsonHeaders,
    method: "POST",
  });
  assert.equal(response.status, 201);
  return await response.json() as SessionRun;
}

function cancelRun(api: TestApi, sessionId: string): Promise<Response> {
  return fetch(`${api.origin}/api/sessions/${sessionId}/runs/current/cancel`, {
    headers: authorization,
    method: "POST",
  });
}

function cancelReviewer(api: TestApi, sessionId: string): Promise<Response> {
  return fetch(`${api.origin}/api/sessions/${sessionId}/reviewer-specialist/cancel`, {
    headers: authorization,
    method: "POST",
  });
}

function cancelRunById(api: TestApi, sessionId: string, runId: string): Promise<Response> {
  return fetch(`${api.origin}/api/sessions/${sessionId}/runs/${runId}/cancel`, {
    headers: authorization,
    method: "POST",
  });
}

function sendWaitingRowNow(api: TestApi, sessionId: string, runId: string): Promise<Response> {
  return fetch(`${api.origin}/api/sessions/${sessionId}/runs/${runId}/send-now`, {
    headers: authorization,
    method: "POST",
  });
}

function sessionWorkspace(api: TestApi, sessionId: string): string {
  return resolve(api.dataDir, "projects", api.projectId, "sessions", sessionId, "workspace");
}

interface PublishedArtifact {
  artifact: { id: string; kind: string; logicalName: string; origin?: string; originMeta?: Record<string, string> };
  version: { id: string; sourcePath: string; turnId?: string; version: number };
}

function publishWorkspaceFile(
  api: TestApi,
  sessionId: string,
  body: { path?: unknown; runId?: unknown },
): Promise<Response> {
  return fetch(`${api.origin}/api/sessions/${sessionId}/workspace/artifacts`, {
    body: JSON.stringify(body),
    headers: jsonHeaders,
    method: "POST",
  });
}

async function listRuns(api: TestApi, sessionId: string): Promise<SessionRun[]> {
  const response = await fetch(`${api.origin}/api/sessions/${sessionId}/runs`, { headers: authorization });
  assert.equal(response.status, 200);
  return await response.json() as SessionRun[];
}

async function listRunEvents(api: TestApi, sessionId: string, runId: string): Promise<SessionRunEvent[]> {
  const response = await fetch(`${api.origin}/api/sessions/${sessionId}/runs/${runId}/events?after=0`, { headers: authorization });
  assert.equal(response.status, 200);
  return await response.json() as SessionRunEvent[];
}

async function getSession(api: TestApi, sessionId: string): Promise<SessionDetail> {
  const response = await fetch(`${api.origin}/api/sessions/${sessionId}`, { headers: authorization });
  assert.equal(response.status, 200);
  return await response.json() as SessionDetail;
}

async function getUsage(api: TestApi, sessionId: string): Promise<SessionUsageSummary> {
  const response = await fetch(`${api.origin}/api/sessions/${sessionId}/usage`, { headers: authorization });
  assert.equal(response.status, 200);
  return await response.json() as SessionUsageSummary;
}

/** Collect SSE event bodies until the stream ends. */
async function readUntilTerminalEvents(response: Response): Promise<Array<Record<string, unknown>>> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const events: Array<Record<string, unknown>> = [];
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    buffer += decoder.decode(value, { stream: !done });
    const frames = buffer.split("\n\n");
    buffer = frames.pop() ?? "";
    for (const frame of frames) {
      const payload = frame.split("\n")
        .filter((line) => line.startsWith("data: "))
        .map((line) => line.slice(6))
        .join("\n");
      if (payload) events.push(JSON.parse(payload) as Record<string, unknown>);
    }
    if (done) return events;
  }
}

/** The event type names of one run, as the transcript reducer would read them. */
async function readUntilTerminal(response: Response): Promise<string[]> {
  return (await readUntilTerminalEvents(response)).map((event) => String(event.type));
}

/**
 * Give the hung gateway turn time to actually be in flight before stopping it.
 *
 * Under a real JiuwenSwarm + adapter (a test declaring `swarm:required`, which alone gets
 * SCIENCE_AGENT_EXECUTOR=jiuwenswarm) a single turn's round trip was measured at 5.0-5.4s in isolation, and
 * a 10s-bound wait was observed to miss by ~460ms when the whole workspace once shared that instance. The
 * declaring tests now take it one at a time, but the host is still busy with every other test file, so the
 * wait is the shared wall-clock deadline for either executor; it does not weaken what the assertion checks.
 */
async function waitForGatewayTurn(api: TestApi, expected: number): Promise<void> {
  await waitUntil(() => api.gatewayRunCount(), (count) => count >= expected, {
    description: `agent turn ${expected} reaching the gateway`,
    describe: (count) => `${count} turn(s) at the gateway`,
  });
  assert.equal(api.gatewayRunCount(), expected, "the agent turn reached the gateway and hung there");
}

/**
 * Wait until the run reports `status` and, with `requireReplay`, until its replay records it too.
 *
 * The wait is a wall-clock deadline, not a count of polls: each poll is two HTTP round trips whose
 * cost grows with the host's load. A run that delegates to a `task` child under the real JiuwenSwarm
 * adapter pays for the child's own model turn on top of the parent's, so the delegated case below
 * passes a longer deadline.
 */
async function waitForRunStatus(
  api: TestApi, sessionId: string, runId: string, status: SessionRun["status"], requireReplay = false,
  timeoutMs = DEFAULT_WAIT_TIMEOUT_MS,
): Promise<SessionRun> {
  const observed = await waitUntil(async () => {
    const run = (await listRuns(api, sessionId)).find((candidate) => candidate.id === runId);
    if (run?.status !== status || !requireReplay) return { run, replayed: false };
    // The scheduler persists the run status before appending the status event.
    // Tests that tear down the store must wait for that final write as well.
    const response = await fetch(`${api.origin}/api/sessions/${sessionId}/runs/${runId}/events`, { headers: authorization });
    assert.equal(response.status, 200);
    const events = await response.json() as SessionRunEvent[];
    return { run, replayed: events.some(({ event }) => event.type === "run.status" && event.status === status) };
  }, ({ run, replayed }) => run?.status === status && (replayed || !requireReplay), {
    timeoutMs,
    description: `run ${runId} becoming ${status}${requireReplay ? " in its replay" : ""}`,
    describe: ({ run, replayed }) => `status ${run?.status ?? "(run not listed)"}${requireReplay ? `, ${replayed ? "" : "not "}in replay` : ""}`,
  });
  return observed.run!;
}

test("cancelling a queued run does not start it or append it to Session context", { tags: ["swarm:required"] }, async (context) => {
  const api = await startApi(context, "queued-cancel");
  const sessionId = await createSession(api, "Queued cancellation");

  const active = await createRun(api, sessionId, "Keep the gateway busy");
  try {
    await waitForGatewayTurn(api, 1);

    const queued = await createRun(api, sessionId, "Do not write this queued prompt");
    assert.equal(queued.status, "queued");

    const cancel = await cancelRunById(api, sessionId, queued.id);
    assert.equal(cancel.status, 200);
    assert.equal(((await cancel.json()) as SessionRun).status, "cancelled");

    await new Promise((wait) => setTimeout(wait, 150));
    assert.equal(api.gatewayRunCount(), 1, "the cancelled queued run was never admitted to the gateway");
    const detail = await getSession(api, sessionId);
    assert.deepEqual(detail.messages.map((message) => message.content), ["Keep the gateway busy"]);

    assert.equal((await cancelRunById(api, sessionId, active.id)).status, 202);
    await waitForRunStatus(api, sessionId, active.id, "cancelled", true);
  } finally {
    for (const run of (await listRuns(api, sessionId)).sort((a, b) => Number(b.status === "queued") - Number(a.status === "queued"))) {
      if (["queued", "running", "blocked"].includes(run.status)) {
        await cancelRunById(api, sessionId, run.id);
        await waitForRunStatus(api, sessionId, run.id, "cancelled", true);
      }
    }
  }
});

test("a blocked run holds its Session queue until the user decides permission", { tags: ["swarm:required"] }, async (context) => {
  const api = await startApi(context, "blocked-queue", startBlockingPermissionGateway);
  const sessionId = await createSession(api, "Blocked queue", { approvalMode: "ask_for_dangerous" });

  const blocked = await createRun(api, sessionId, "Run code and wait for approval");
  try {
    await waitForGatewayTurn(api, 1);
    const waiting = await waitForRunStatus(api, sessionId, blocked.id, "blocked");

    // The permission wait is on the record, with the request the user has to
    // decide, so GET /runs can explain the block without replaying events.
    const permission = (await listRunEvents(api, sessionId, blocked.id))
      .find((record) => record.event.type === "permission.required");
    assert.ok(permission !== undefined && permission.event.type === "permission.required");
    assert.deepEqual(waiting.blockedReason, { kind: "permission", requestId: permission.event.request.id });

    const queued = await createRun(api, sessionId, "This must not overtake the blocked run");
    assert.equal(queued.status, "queued");
    await new Promise((wait) => setTimeout(wait, 250));
    assert.equal(api.gatewayRunCount(), 1, "queued work did not overtake a blocked run in the same Session");
    const runs = await listRuns(api, sessionId);
    assert.equal(runs.find((run) => run.id === blocked.id)?.status, "blocked");
    assert.equal(runs.find((run) => run.id === queued.id)?.status, "queued");
    assert.deepEqual(runs.find((run) => run.id === blocked.id)?.blockedReason, waiting.blockedReason);

    assert.equal((await cancelRunById(api, sessionId, queued.id)).status, 200);
    assert.equal((await cancelRunById(api, sessionId, blocked.id)).status, 202);
    const cancelled = await waitForRunStatus(api, sessionId, blocked.id, "cancelled");
    assert.equal(cancelled.blockedReason, undefined, "a terminal run no longer claims to be waiting");
  } finally {
    for (const run of (await listRuns(api, sessionId)).sort((a, b) => Number(b.status === "queued") - Number(a.status === "queued"))) {
      if (["queued", "running", "blocked"].includes(run.status)) {
        await cancelRunById(api, sessionId, run.id);
        await waitForRunStatus(api, sessionId, run.id, "cancelled");
      }
    }
  }
});

test("a blocked configuration wait reports the request it waits for", async (context) => {
  const api = await startApi(context, "blocked-configuration", startBlockingConfigurationGateway);
  const sessionId = await createSession(api, "Blocked configuration");

  const run = await createRun(api, sessionId, "Change the timeout and wait for approval");
  try {
    await waitForGatewayTurn(api, 1);
    const waiting = await waitForRunStatus(api, sessionId, run.id, "blocked");
    assert.equal(waiting.configurationWait, true);
    assert.equal(waiting.blockedReason?.kind, "configuration");
    assert.ok(waiting.configurationCheckpoint?.requestId);
    assert.equal(waiting.blockedReason?.requestId, waiting.configurationCheckpoint.requestId,
      "the recorded reason names the pending configuration request");

    // The same record served by GET /runs distinguishes this wait from the
    // permission wait in the test above.
    const listed = (await listRuns(api, sessionId)).find((candidate) => candidate.id === run.id);
    assert.deepEqual(listed?.blockedReason, waiting.blockedReason);
    assert.notEqual(listed?.blockedReason?.kind, "permission");

    assert.equal((await cancelRunById(api, sessionId, run.id)).status, 200);
    const cancelled = await waitForRunStatus(api, sessionId, run.id, "cancelled");
    assert.equal(cancelled.blockedReason, undefined, "a terminal run no longer claims to be waiting");
  } finally {
    for (const current of await listRuns(api, sessionId)) {
      if (["queued", "running", "blocked"].includes(current.status)) {
        await cancelRunById(api, sessionId, current.id);
        await waitForRunStatus(api, sessionId, current.id, "cancelled");
      }
    }
  }
});

test("GET runs serves a blocked record written before blockedReason existed", { tags: ["swarm:required"] }, async (context) => {
  const api = await startApi(context, "legacy-blocked-record", startUsageGateway);
  const sessionId = await createSession(api, "Legacy blocked record");
  const run = await createRun(api, sessionId, "Finish once");
  await waitForRunStatus(api, sessionId, run.id, "completed");

  // Emulate a record from before the field existed: blocked, started, no
  // blockedReason. Reading it back must not fail or invent a reason.
  const path = resolve(api.dataDir, "session-runs", `${sessionId}.json`);
  const records = JSON.parse(await readFile(path, "utf8")) as SessionRun[];
  const legacy = records.find((candidate) => candidate.id === run.id);
  assert.ok(legacy);
  legacy.status = "blocked";
  legacy.startedAt = new Date().toISOString();
  delete legacy.finishedAt;
  delete legacy.blockedReason;
  await writeFile(path, JSON.stringify(records));

  const response = await fetch(`${api.origin}/api/sessions/${sessionId}/runs`, { headers: authorization });
  assert.equal(response.status, 200);
  const served = (await response.json() as SessionRun[]).find((candidate) => candidate.id === run.id);
  assert.equal(served?.status, "blocked");
  assert.equal(served?.blockedReason, undefined);
});

test("GET session usage reports gateway token usage for a completed run", { tags: ["swarm:required"] }, async (context) => {
  const api = await startApi(context, "usage-http", startUsageGateway);
  const sessionId = await createSession(api, "Usage HTTP");

  const run = await createRun(api, sessionId, "Measure usage");
  await waitForRunStatus(api, sessionId, run.id, "completed");

  const usage = await getUsage(api, sessionId);
  assert.equal(usage.sessionId, sessionId);
  assert.equal(usage.totals.invocationCount, 1);
  // One row per invocation, holding that invocation's spend (#1109). This
  // gateway answers with `finish_reason: "stop"` and no tool call, so the run is
  // a single model turn: the row is that turn's 7/3/10, not the whole-loop
  // summary counted on top of it.
  assert.equal(usage.totals.inputTokens, 7);
  assert.equal(usage.totals.outputTokens, 3);
  assert.equal(usage.totals.totalTokens, 10);
  assert.equal(usage.totals.unreportedInvocationCount, 0);
  assert.equal(usage.invocations[0]?.turnsRecorded, 1);
});

test("a multi-turn run's usage row is the sum of its turns", { tags: ["swarm:required"] }, async (context) => {
  const api = await startApi(context, "usage-multi-turn", startMultiTurnUsageGateway);
  const sessionId = await createSession(api, "Usage multi turn");

  // The first turn calls a tool and the second answers, so the loop reports
  // 7/3/10 and then 5/2/7, two reported turns, summed to 12/5/17 once.
  const run = await createRun(api, sessionId, "Measure a multi-turn run");
  await waitForRunStatus(api, sessionId, run.id, "completed");
  assert.equal(api.gatewayRunCount(), 2, "the run took two model turns");

  const usage = await getUsage(api, sessionId);
  assert.equal(usage.totals.invocationCount, 1);
  assert.equal(usage.totals.inputTokens, 12);
  assert.equal(usage.totals.outputTokens, 5);
  assert.equal(usage.totals.totalTokens, 17);
  assert.equal(usage.totals.reportedInvocationCount, 1);
  assert.equal(usage.invocations[0]?.turnsRecorded, 2);
});

// A delegated run is the only one here that pays for a whole extra agent turn, and under the real
// JiuwenSwarm adapter the shared status poll's old 5 s budget was not enough: in the merge queue (run
// 43170129650, group-551, backend jiuwenswarm) the parent was still `running` when those 5 s expired,
// the file's suite failed on that assertion, and the worker never exited, so the group was killed at
// its 600 s WORKER_TIMEOUT. The case does pass tagged when it has the time: PR #1119's UT job (run
// 43162635488, group-549, backend jiuwenswarm) ran this file 11/11 in 48.7 s. So the fix is a budget
// sized for a delegated turn, not a weaker gate: the case keeps `swarm:required` and takes the 90 s
// deadline below. JiuwenSwarm 0.2.6's documented nested-`task` stall (gap 10,
// `docs/en/reference/jiuwenswarm-migration-status.md`; `services/api/src/server.test.ts:192`) can still
// exceed that, so the wait can still fail; the `finally` cancel below then stops the run instead of
// leaving it `running` (with the default deadline, which a cancellation meets in moments).
test("a delegated child writes exactly one delegation-track usage row", { tags: ["swarm:required"] }, async (context) => {
  const api = await startApi(context, "usage-delegated", startDelegatedUsageGateway);
  const sessionId = await createSession(api, "Usage delegated");

  // Swarm-sized only for this case: the delegated child's extra turn needs more than the default.
  const statusTimeoutMs = onJiuwenSwarm ? 90_000 : DEFAULT_WAIT_TIMEOUT_MS;

  const run = await createRun(api, sessionId, "Delegate one task");
  try {
    await waitForRunStatus(api, sessionId, run.id, "completed", true, statusTimeoutMs);

    // Delegated spend belongs to the same run but a different invocation, so the
    // child's 5/2/7 is one `delegation-track` row of its own (#1109). The parent
    // row keeps the parent's turns (7/3/10 + 5/2/7). `task` is eager now, so
    // JiuwenSwarm no longer pays a discovery turn first.
    const usage = await getUsage(api, sessionId);
    const delegated = usage.invocations.filter((invocation) => invocation.invocationKind === "delegation-track");
    assert.equal(delegated.length, 1);
    assert.equal(delegated[0]?.runId, run.id);
    assert.equal(delegated[0]?.totalTokens, 7);
    assert.equal(delegated[0]?.turnsRecorded, 1);
    const parent = usage.invocations.find((invocation) => invocation.invocationKind === "task");
    assert.equal(parent?.totalTokens, 17);
    assert.equal(parent?.turnsRecorded, 2);
    assert.equal(usage.totals.invocationCount, 2);
    assert.equal(usage.totals.totalTokens, 24);
  } finally {
    const current = (await listRuns(api, sessionId)).find((candidate) => candidate.id === run.id);
    if (current && ["queued", "running", "blocked"].includes(current.status)) {
      await cancelRunById(api, sessionId, run.id);
      await waitForRunStatus(api, sessionId, run.id, "cancelled", true);
    }
  }
});

test("a turn-capped delegated child writes one failed delegation-track row with its summed usage", async (context) => {
  const api = await startApi(context, "usage-delegated-turn-cap", ctx => startTurnCappedDelegatedGateway(ctx, { reportChildUsage: true }));
  const sessionId = await createSession(api, "Usage delegated turn cap");

  const run = await createRun(api, sessionId, "Delegate a child that spends its turn budget");
  try {
    await waitForRunStatus(api, sessionId, run.id, "completed", true);

    const subagentResponse = await fetch(`${api.origin}/api/sessions/${sessionId}/subagents`, { headers: authorization });
    assert.equal(subagentResponse.status, 200);
    const subagents = await subagentResponse.json() as Subagent[];
    assert.equal(subagents.length, 1);
    assert.equal(subagents[0]?.status, "timed_out");
    assert.equal(subagents[0]?.stopReason, "turn_capped");

    const usage = await getUsage(api, sessionId);
    const delegated = usage.invocations.filter(invocation => invocation.invocationKind === "delegation-track");
    assert.equal(delegated.length, 1, "the turn-capped child writes exactly one row");
    assert.equal(delegated[0]?.runId, run.id);
    assert.equal(delegated[0]?.outcome, "failed");
    assert.equal(delegated[0]?.usageStatus, "reported");
    assert.equal(delegated[0]?.inputTokens, 7);
    assert.equal(delegated[0]?.outputTokens, 3);
    assert.equal(delegated[0]?.totalTokens, 10);
    assert.equal(delegated[0]?.turnsRecorded, 1);
    assert.equal(usage.totals.reportedInvocationCount, 2);
    assert.equal(usage.totals.unreportedInvocationCount, 0);
  } finally {
    const current = (await listRuns(api, sessionId)).find(candidate => candidate.id === run.id);
    if (current && ["queued", "running", "blocked"].includes(current.status)) {
      await cancelRunById(api, sessionId, run.id);
      await waitForRunStatus(api, sessionId, run.id, "cancelled", true);
    }
  }
});

test("a turn-capped delegated child that reported no usage is counted as unreported", async (context) => {
  const api = await startApi(context, "usage-delegated-turn-cap-unreported", ctx => startTurnCappedDelegatedGateway(ctx, { reportChildUsage: false }));
  const sessionId = await createSession(api, "Usage delegated turn cap unreported");

  const run = await createRun(api, sessionId, "Delegate a child with unknown model spend");
  try {
    await waitForRunStatus(api, sessionId, run.id, "completed", true);

    const usage = await getUsage(api, sessionId);
    const delegated = usage.invocations.filter(invocation => invocation.invocationKind === "delegation-track");
    assert.equal(delegated.length, 1, "the turn-capped child writes exactly one row");
    assert.equal(delegated[0]?.runId, run.id);
    assert.equal(delegated[0]?.outcome, "failed");
    assert.equal(delegated[0]?.usageStatus, "provider-not-reported");
    for (const field of ["inputTokens", "outputTokens", "totalTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens"] as const) {
      assert.equal(delegated[0]?.[field], null, `${field} stays unknown`);
    }
    assert.equal(usage.totals.reportedInvocationCount, 1);
    assert.equal(usage.totals.unreportedInvocationCount, 1);
  } finally {
    const current = (await listRuns(api, sessionId)).find(candidate => candidate.id === run.id);
    if (current && ["queued", "running", "blocked"].includes(current.status)) {
      await cancelRunById(api, sessionId, run.id);
      await waitForRunStatus(api, sessionId, run.id, "cancelled", true);
    }
  }
});

test("cancelling a blocked run preserves reported model usage", { tags: ["swarm:required"] }, async (context) => {
  const api = await startApi(context, "blocked-cancel-usage", startBlockingPermissionUsageGateway);
  const sessionId = await createSession(api, "Blocked cancel usage", { approvalMode: "ask_for_dangerous" });

  const blocked = await createRun(api, sessionId, "Run code and keep usage");
  try {
    await waitForGatewayTurn(api, 1);
    await waitForRunStatus(api, sessionId, blocked.id, "blocked");

    assert.equal((await cancelRunById(api, sessionId, blocked.id)).status, 202);
    await waitForRunStatus(api, sessionId, blocked.id, "cancelled", true);

    const usage = await getUsage(api, sessionId);
    assert.equal(usage.totals.invocationCount, 1);
    assert.equal(usage.totals.reportedInvocationCount, 1);
    assert.equal(usage.totals.inputTokens, 7);
    assert.equal(usage.totals.outputTokens, 3);
    assert.equal(usage.totals.totalTokens, 10);
    assert.equal(usage.latestInvocation?.outcome, "cancelled");
    assert.equal(usage.latestInvocation?.usageStatus, "reported");
  } finally {
    const current = (await listRuns(api, sessionId)).find((run) => run.id === blocked.id);
    if (current && (current.status === "queued" || current.status === "running" || current.status === "blocked")) {
      await cancelRunById(api, sessionId, blocked.id);
      await waitForRunStatus(api, sessionId, blocked.id, "cancelled", true);
    }
  }
});

test("stopping a stuck run ends the stream as cancelled and holds the queue", { tags: ["swarm:required"] }, async (context) => {
  const api = await startApi(context, "run-cancel");
  const sessionId = await createSession(api, "Stuck session");

  const cancelBeforeRun = await cancelRun(api, sessionId);
  assert.equal(cancelBeforeRun.status, 200, "Stop closes automatic wakeups even without a foreground run");
  assert.deepEqual(await cancelBeforeRun.json(), { cancelled: false, sessionId });
  assert.equal(wakeStopped(api, sessionId), true);

  const run = await startRun(api, sessionId, "Analyze the dataset");
  assert.equal(run.status, 200);
  const firstRunId = run.headers.get("x-sciencediscovery-run-id");
  assert.ok(firstRunId);
  const streamed = readUntilTerminal(run);
  await waitForGatewayTurn(api, 1);
  assert.equal(wakeStopped(api, sessionId), false, "an explicit new user request resumes automatic wakeups");

  const queued = await startRun(api, sessionId, "Second run while the first is stuck");
  assert.equal(queued.status, 200, "a second prompt queues behind the active run");
  const queuedRunId = queued.headers.get("x-sciencediscovery-run-id");
  assert.ok(queuedRunId);
  const queuedStream = readUntilTerminal(queued);
  await waitForRunStatus(api, sessionId, queuedRunId, "queued");
  assert.equal((await getSession(api, sessionId)).queuePaused, false, "a running queue with the gate open is not held");

  const cancel = await cancelRun(api, sessionId);
  assert.equal(cancel.status, 200);
  const cancelResult = await cancel.json() as CancelRunResult;
  assert.equal(cancelResult.cancelled, true);
  assert.equal(cancelResult.runId, firstRunId, "Stop cancels the running turn, not the waiting row");
  assert.equal(cancelResult.sessionId, sessionId);
  assert.equal(wakeStopped(api, sessionId), true);

  const types = await streamed;
  assert.equal(types.at(0), "run.queued");
  assert.ok(types.includes("run.started"), `expected a started event, saw ${types.join(",")}`);
  assert.ok(types.includes("run.cancelled"), `expected a cancel terminal event, saw ${types.join(",")}`);
  assert.ok(!types.includes("run.failed"), "a user stop is not reported as a run failure");
  await waitForRunStatus(api, sessionId, firstRunId, "cancelled", true);

  // #2622: the waiting row stays a waiting row. Nothing promotes it, the
  // gateway is not called again, and the Session reports the queue as held.
  await new Promise((wait) => setTimeout(wait, 300));
  const waiting = (await listRuns(api, sessionId)).find((candidate) => candidate.id === queuedRunId)!;
  assert.equal(waiting.status, "queued", "Stop leaves the waiting row in the queue");
  assert.equal(waiting.startedAt, undefined, "and the waiting row never started");
  assert.equal(api.gatewayRunCount(), 1, "the waiting row was never admitted to the gateway");
  assert.equal(wakeStopped(api, sessionId), true, "the gate stays closed after Stop");
  assert.equal((await getSession(api, sessionId)).queuePaused, true, "a closed gate with a waiting row is a held queue");

  // An idle Stop is only the gate: it does not cancel the leading waiting row.
  const idleStop = await cancelRun(api, sessionId);
  assert.equal(idleStop.status, 200);
  assert.deepEqual(await idleStop.json(), { cancelled: false, sessionId });
  const stillWaiting = (await listRuns(api, sessionId)).find((candidate) => candidate.id === queuedRunId)!;
  assert.equal(stillWaiting.status, "queued", "an idle Stop leaves the queue as it is");
  assert.equal(api.gatewayRunCount(), 1);

  // Cancelling the single waiting row by id still cancels exactly that row.
  const queuedCancel = await cancelRunById(api, sessionId, queuedRunId);
  assert.equal(queuedCancel.status, 200);
  assert.equal(((await queuedCancel.json()) as SessionRun).status, "cancelled");
  assert.ok((await queuedStream).includes("run.cancelled"));
  await waitForRunStatus(api, sessionId, queuedRunId, "cancelled", true);
  assert.equal(api.gatewayRunCount(), 1, "a cancelled waiting row never ran");
  assert.equal((await getSession(api, sessionId)).queuePaused, false, "with no waiting row left the queue is no longer held");
  const cancelAfterRun = await cancelRun(api, sessionId);
  assert.equal(cancelAfterRun.status, 200, "a repeated Stop after the queue drains is a safe no-op");
  assert.deepEqual(await cancelAfterRun.json(), { cancelled: false, sessionId });
});

test("an idle Stop on an empty queue still lets the next message run", { tags: ["swarm:required"] }, async (context) => {
  const api = await startApi(context, "empty-queue-stop", startUsageGateway);
  const sessionId = await createSession(api, "Empty queue stop");

  const stop = await cancelRun(api, sessionId);
  assert.equal(stop.status, 200);
  assert.deepEqual(await stop.json(), { cancelled: false, sessionId });
  assert.equal(wakeStopped(api, sessionId), true, "Stop closes the gate even on an empty queue");
  assert.equal((await getSession(api, sessionId)).queuePaused, false, "no waiting row means the queue is not held");

  // With nothing waiting to hold, a new message is the ordinary path: it
  // resumes automatic wakeups and runs at once.
  const run = await startRun(api, sessionId, "After an empty stop");
  assert.equal(run.status, 200);
  const types = await readUntilTerminal(run);
  assert.ok(types.includes("run.completed"), `expected a completed run, saw ${types.join(",")}`);
  assert.equal(wakeStopped(api, sessionId), false, "the message resumed the gate");
  const detail = await getSession(api, sessionId);
  assert.equal(detail.messages.filter((message) => message.role === "user" && message.content === "After an empty stop").length, 1);
  assert.equal(detail.queuePaused, false);
  assert.equal(api.gatewayRunCount(), 1);
});

test("sending a message while the queue is paused runs it directly and leaves the queue held", async (context) => {
  // #2622: a message sent while the queue is held is sent directly — it runs
  // on its own, it does not wait behind the old rows, and it does not reopen
  // the gate. The old waiting rows stay exactly where they are.
  const gateway = await startHoldFirstTurnGateway(context);
  const api = await startApi(context, "paused-queue-direct", startHangingGateway, { gateway });
  const sessionId = await createSession(api, "Paused queue direct");

  const first = await startRun(api, sessionId, "First turn hangs");
  assert.equal(first.status, 200);
  const firstId = first.headers.get("x-sciencediscovery-run-id");
  assert.ok(firstId);
  const firstStream = readUntilTerminal(first);
  await waitForGatewayTurn(api, 1);
  assert.equal(gateway.runCount(), 1);

  const waiting = await createRun(api, sessionId, "Old waiting row");
  assert.equal(waiting.status, "queued");

  assert.equal((await cancelRun(api, sessionId)).status, 200);
  assert.ok((await firstStream).includes("run.cancelled"));
  await waitForRunStatus(api, sessionId, firstId, "cancelled", true);
  assert.equal((await getSession(api, sessionId)).queuePaused, true);
  assert.equal((await listRuns(api, sessionId)).find((run) => run.id === waiting.id)?.status, "queued");
  assert.equal(gateway.runCount(), 1, "the waiting row never started");

  // A new message while the queue is held is sent directly. It runs at once
  // through the ordinary message path (the same SSE shape as any new turn),
  // reaches the gateway with its own prompt, and finishes on its own.
  const direct = await startRun(api, sessionId, "Direct message while held");
  assert.equal(direct.status, 200);
  const directId = direct.headers.get("x-sciencediscovery-run-id");
  assert.ok(directId);
  assert.notEqual(directId, waiting.id, "the new message is its own run, not the waiting row");
  const directTypes = await readUntilTerminal(direct);
  assert.ok(directTypes.includes("run.completed"), `expected the direct message to complete, saw ${directTypes.join(",")}`);
  await waitForRunStatus(api, sessionId, directId, "completed", true);

  // The old waiting row is untouched: still queued, never started, never sent
  // to the gateway, and the gate was never reopened for it.
  const after = await listRuns(api, sessionId);
  const oldRow = after.find((run) => run.id === waiting.id)!;
  assert.equal(oldRow.status, "queued", "the old waiting row stays in the queue");
  assert.equal(oldRow.startedAt, undefined, "and it never started");
  assert.equal(gateway.runCount(), 2, "only the first turn and the direct message reached the gateway");
  assert.equal(wakeStopped(api, sessionId), true, "sending while held leaves the gate closed");
  assert.equal((await getSession(api, sessionId)).queuePaused, true, "the queue is still held");

  const prompts = gateway.requests.map((messages) =>
    messages.filter((message) => message.role === "user").map((message) => String(message.content)).at(-1));
  assert.equal(prompts[0], "First turn hangs");
  assert.equal(prompts[1], "Direct message while held", "the second turn answers the message sent while held, not the queue");

  // The transcript holds the new message once, and the waiting row's prompt
  // was never written: it is still waiting, not answered.
  const detail = await getSession(api, sessionId);
  assert.equal(detail.messages.filter((message) => message.role === "user" && message.content === "Direct message while held").length, 1);
  assert.equal(detail.messages.filter((message) => message.role === "user" && message.content === "Old waiting row").length, 0);
  assert.equal(detail.messages.filter((message) => message.role === "assistant" && message.content === "Done").length, 1);
  assert.equal(detail.queuePaused, true);

  // Cancelling the waiting row ends the held state without touching anything else.
  assert.equal((await cancelRunById(api, sessionId, waiting.id)).status, 200);
  await waitForRunStatus(api, sessionId, waiting.id, "cancelled", true);
  assert.equal((await getSession(api, sessionId)).queuePaused, false);
});

test("sending a waiting row now runs it alone while the rest of the queue stays held", async (context) => {
  const gateway = await startHoldFirstTurnGateway(context);
  const api = await startApi(context, "paused-queue-send-now", startHangingGateway, { gateway });
  const sessionId = await createSession(api, "Send one row now");

  const first = await startRun(api, sessionId, "First turn hangs");
  assert.equal(first.status, 200);
  const firstId = first.headers.get("x-sciencediscovery-run-id");
  assert.ok(firstId);
  const firstStream = readUntilTerminal(first);
  await waitForGatewayTurn(api, 1);

  const head = await createRun(api, sessionId, "Head waiting row");
  const picked = await createRun(api, sessionId, "Row sent directly");
  assert.equal(head.status, "queued");
  assert.equal(picked.status, "queued");

  assert.equal((await cancelRun(api, sessionId)).status, 200);
  assert.ok((await firstStream).includes("run.cancelled"));
  await waitForRunStatus(api, sessionId, firstId, "cancelled", true);
  assert.equal((await getSession(api, sessionId)).queuePaused, true);
  assert.equal(gateway.runCount(), 1, "neither waiting row started after the Stop");

  // Pick the second waiting row, not the head: send-now sends exactly that
  // row directly, on its own, without reordering or reopening the gate.
  const sent = await sendWaitingRowNow(api, sessionId, picked.id);
  assert.equal(sent.status, 200);
  const sentRun = await sent.json() as SessionRun;
  assert.equal(sentRun.id, picked.id);
  assert.equal(sentRun.directSend, true, "the row is marked to run directly");
  assert.equal(sentRun.sendNowRequestedAt, undefined, "it is not the running-state press");
  await waitForRunStatus(api, sessionId, picked.id, "completed", true);
  assert.equal(gateway.runCount(), 2, "only the picked row reached the gateway");
  const prompts = gateway.requests.map((messages) =>
    messages.filter((message) => message.role === "user").map((message) => String(message.content)).at(-1));
  assert.equal(prompts[1], "Row sent directly", "the picked row is the turn the gateway answered");

  // The head row is still waiting and held; the gate was never reopened.
  const after = await listRuns(api, sessionId);
  const headRow = after.find((run) => run.id === head.id)!;
  assert.equal(headRow.status, "queued", "the un-picked waiting row stays in the queue");
  assert.equal(headRow.startedAt, undefined, "and it never started");
  assert.equal(wakeStopped(api, sessionId), true, "send-now leaves the gate closed");
  assert.equal((await getSession(api, sessionId)).queuePaused, true);
  const detail = await getSession(api, sessionId);
  assert.equal(detail.messages.filter((message) => message.role === "user" && message.content === "Row sent directly").length, 1);
  assert.equal(detail.messages.filter((message) => message.role === "user" && message.content === "Head waiting row").length, 0);
  assert.equal(detail.messages.filter((message) => message.role === "assistant" && message.content === "Done").length, 1);

  // A run that is no longer a waiting row is returned as it stands (idempotent).
  const again = await sendWaitingRowNow(api, sessionId, picked.id);
  assert.equal(again.status, 200);
  const againRun = await again.json() as SessionRun;
  assert.equal(againRun.status, "completed");
  assert.equal(againRun.directSend, true, "the returned row is the stored row, unchanged");

  // Unknown session or run is 404; an archived Session refuses the write (409).
  assert.equal((await sendWaitingRowNow(api, "no-such-session", head.id)).status, 404);
  assert.equal((await sendWaitingRowNow(api, sessionId, "no-such-run")).status, 404);
  const archivedSessionId = await createSession(api, "Archived before send-now");
  const archived = await fetch(`${api.origin}/api/sessions/${archivedSessionId}/archive`, {
    headers: authorization,
    method: "POST",
  });
  assert.equal(archived.status, 200);
  assert.equal((await sendWaitingRowNow(api, archivedSessionId, "any-run")).status, 409);

  // Leave nothing live behind.
  assert.equal((await cancelRunById(api, sessionId, head.id)).status, 200);
  await waitForRunStatus(api, sessionId, head.id, "cancelled", true);
});

test("Stop keeps sent deliveries and answers them once", async (context) => {
  // #2622: Stop never withdraws a message that was already sent. A delivered
  // row stays queued with its message in the transcript, and the scheduler
  // still answers it — exactly once and without writing the message again.
  // Another untouched waiting row behind it stays held.
  for (const via of ["current", "run-id"] as const) {
    const gateway = await startHoldFirstTurnGateway(context);
    const api = await startApi(context, `stop-keeps-delivery-${via}`, startHangingGateway, { gateway });
    const sessionId = await createSession(api, `Stop keeps delivery (${via})`);

    const first = await startRun(api, sessionId, "First turn hangs");
    assert.equal(first.status, 200);
    const firstId = first.headers.get("x-sciencediscovery-run-id");
    assert.ok(firstId);
    const firstStream = readUntilTerminal(first);
    await waitForGatewayTurn(api, 1);

    // Press 立即发送 on a queued row while the first turn is still running:
    // the running answer's collector writes the message and names it on the
    // run, which stays queued (delivered, not started).
    const delivered = await createRun(api, sessionId, "Delivered before the stop");
    assert.equal(delivered.status, "queued");
    const pressed = await fetch(`${api.origin}/api/sessions/${sessionId}/runs/${delivered.id}/deliver`, {
      headers: authorization,
      method: "POST",
    });
    assert.equal(pressed.status, 200);
    assert.ok((await pressed.json() as SessionRun).sendNowRequestedAt, "the press is recorded");
    const handedOver = await waitUntil(
      async () => (await listRuns(api, sessionId)).find((run) => run.id === delivered.id),
      (run) => run?.userMessageId !== undefined,
      { description: "the pressed row's message to be written and named" },
    );
    assert.ok(handedOver, "the pressed row still exists");
    assert.equal(handedOver.status, "queued", "written is not started");
    const messageId = handedOver.userMessageId!;
    assert.ok(messageId);
    const waitingBehind = await createRun(api, sessionId, "Waiting behind the delivered row");
    assert.equal(waitingBehind.status, "queued");

    if (via === "current") {
      assert.equal((await cancelRun(api, sessionId)).status, 200);
    } else {
      assert.equal((await cancelRunById(api, sessionId, firstId)).status, 202);
    }
    assert.ok((await firstStream).includes("run.cancelled"));
    await waitForRunStatus(api, sessionId, firstId, "cancelled", true);

    // The delivered row was not withdrawn: its message is still in the
    // transcript under the same id, and the run is still queued so it gets
    // its answer. It is treated as sent, so it runs even though the queue is
    // held; it answers once and writes no second copy of the message.
    await waitForRunStatus(api, sessionId, delivered.id, "completed", true);
    assert.equal(gateway.runCount(), 2, "the delivered row ran; the waiting row behind never did");
    assert.equal(wakeStopped(api, sessionId), true, "the gate stays closed");
    const runs = await listRuns(api, sessionId);
    const answered = runs.find((run) => run.id === delivered.id)!;
    assert.equal(answered.status, "completed");
    assert.equal(answered.userMessageId, messageId, "the delivered row was answered as its own message");
    const behind = runs.find((run) => run.id === waitingBehind.id)!;
    assert.equal(behind.status, "queued", "the waiting row behind stays in the queue");
    assert.equal(behind.startedAt, undefined, "and it never started");
    const detail = await getSession(api, sessionId);
    const asked = detail.messages.filter((message) => message.role === "user" && message.content === "Delivered before the stop");
    assert.equal(asked.length, 1, "Stop kept exactly one copy of the sent message");
    assert.equal(asked[0]?.id, messageId, "and it is the message the delivery named");
    const answers = detail.messages.filter((message) => message.role === "assistant" && message.content === "Done");
    assert.equal(answers.length, 1, "the sent message is answered exactly once");
    assert.equal(detail.messages.filter((message) => message.role === "user" && message.content === "Waiting behind the delivered row").length, 0);
    assert.equal(detail.queuePaused, true, "the waiting row behind keeps the queue held");

    assert.equal((await cancelRunById(api, sessionId, waitingBehind.id)).status, 200);
    await waitForRunStatus(api, sessionId, waitingBehind.id, "cancelled", true);
  }
});

test("a held queue stays held across a restart", async (context) => {
  const gateway = await startHoldFirstTurnGateway(context);
  const api = await startApi(context, "paused-queue-restart", startHangingGateway, { gateway });
  const sessionId = await createSession(api, "Held across restart");

  const first = await startRun(api, sessionId, "First turn hangs");
  assert.equal(first.status, 200);
  const firstId = first.headers.get("x-sciencediscovery-run-id");
  assert.ok(firstId);
  const firstStream = readUntilTerminal(first);
  await waitForGatewayTurn(api, 1);
  const waiting = await createRun(api, sessionId, "Waiting across the restart");
  assert.equal(waiting.status, "queued");
  assert.equal((await cancelRun(api, sessionId)).status, 200);
  assert.ok((await firstStream).includes("run.cancelled"));
  await waitForRunStatus(api, sessionId, firstId, "cancelled", true);
  assert.equal(wakeStopped(api, sessionId), true);

  // Close and reopen the same data directory: the gate and the waiting row
  // are both persisted, so the boot sweep must not start the waiting row.
  await api.close();
  const restarted = await startApi(context, "paused-queue-restart", startHangingGateway, {
    dataDir: api.dataDir,
    gateway,
    modelId: api.modelId,
    projectId: api.projectId,
  });
  await new Promise((wait) => setTimeout(wait, 750));
  assert.equal(restarted.gatewayRunCount(), 1, "booting a held queue does not admit the waiting row");
  const afterRestart = await listRuns(restarted, sessionId);
  const held = afterRestart.find((run) => run.id === waiting.id)!;
  assert.equal(held.status, "queued", "the waiting row is still queued after the restart");
  assert.equal(held.startedAt, undefined, "and it never started");
  assert.equal(wakeStopped(restarted, sessionId), true, "the gate is still closed after the restart");
  const detail = await getSession(restarted, sessionId);
  assert.equal(detail.queuePaused, true, "the restarted Session still reports the queue as held");
  assert.equal(detail.messages.filter((message) => message.role === "user" && message.content === "Waiting across the restart").length, 0);

  // And it still answers a direct message after the restart without freeing
  // the old waiting row.
  const direct = await startRun(restarted, sessionId, "Direct after the restart");
  assert.equal(direct.status, 200);
  const directTypes = await readUntilTerminal(direct);
  assert.ok(directTypes.includes("run.completed"), `expected the direct message to complete, saw ${directTypes.join(",")}`);
  await new Promise((wait) => setTimeout(wait, 250));
  assert.equal(restarted.gatewayRunCount(), 2, "only the direct message reached the gateway after the restart");
  assert.equal((await listRuns(restarted, sessionId)).find((run) => run.id === waiting.id)?.status, "queued");
  assert.equal(wakeStopped(restarted, sessionId), true);

  await restarted.close();
});

test("a cancelled run reports the workspace files it left behind", { tags: ["swarm:required"] }, async (context) => {
  const api = await startApi(context, "cancel-files");
  const sessionId = await createSession(api, "Cancel with files");
  const run = await startRun(api, sessionId, "Write the figure, then wait for me");
  assert.equal(run.status, 200);
  const streamed = readUntilTerminalEvents(run);
  await waitForGatewayTurn(api, 1);

  const workspace = sessionWorkspace(api, sessionId);
  await mkdir(workspace, { recursive: true });
  await writeFile(resolve(workspace, "stats.csv"), "value\n1\n");
  await writeFile(resolve(workspace, "box.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  assert.equal((await cancelRun(api, sessionId)).status, 200);
  const cancelled = (await streamed).find((event) => event.type === "run.cancelled");
  assert.ok(cancelled, "the live stream carries the terminal cancel");
  const files = cancelled.files as Array<{ path: string; size: number }> | undefined;
  assert.ok(Array.isArray(files), "the cancel event carries the workspace listing");
  assert.deepEqual(files.map((file) => file.path).sort(), ["box.png", "stats.csv"]);
  assert.equal(files.find((file) => file.path === "stats.csv")?.size, 8);

  // Nothing is declared at cancel time: 产物 stays empty until the reader says so.
  const outputs = await fetch(`${api.origin}/api/sessions/${sessionId}/artifact-outputs`, { headers: authorization });
  assert.equal(outputs.status, 200);
  assert.deepEqual(await outputs.json(), []);

  // The replay shows the same list, which is what a reload reads.
  const replay = await listRunEvents(api, sessionId, String(cancelled.runId));
  const replayed = replay.find((record) => record.event.type === "run.cancelled");
  assert.ok(replayed && replayed.event.type === "run.cancelled");
  assert.deepEqual(replayed.event.files?.map((file) => file.path).sort(), ["box.png", "stats.csv"]);
});

test("a run cancelled before it writes anything reports an empty file list", { tags: ["swarm:required"] }, async (context) => {
  // The queued cancel exit: the run never reached the model, so there is
  // nothing to offer and the transcript must stay quiet (no empty notice).
  const api = await startApi(context, "cancel-no-files");
  const sessionId = await createSession(api, "Cancel empty");
  const active = await startRun(api, sessionId, "Hold the queue");
  const activeId = active.headers.get("x-sciencediscovery-run-id");
  assert.ok(activeId);
  const activeStream = readUntilTerminal(active);
  await waitForGatewayTurn(api, 1);
  const queued = await createRun(api, sessionId, "Never executed");
  assert.equal(queued.status, "queued");

  assert.equal((await cancelRunById(api, sessionId, queued.id)).status, 200);
  const cancelled = (await listRunEvents(api, sessionId, queued.id))
    .find((record) => record.event.type === "run.cancelled");
  assert.ok(cancelled && cancelled.event.type === "run.cancelled");
  assert.deepEqual(cancelled.event.files, []);

  // Drain the run holding the queue so the fixture's teardown has nothing live.
  assert.equal((await cancelRunById(api, sessionId, activeId)).status, 202);
  assert.ok((await activeStream).includes("run.cancelled"));
});

test("a failed run reports the workspace files it left behind", async (context) => {
  // The issue's driver-cap case ends as a failure in this build, not as a
  // cancellation, so the same notice has to reach the reader from `run.failed`.
  const api = await startApi(context, "failed-files", startRejectingGateway);
  const sessionId = await createSession(api, "Failed with files");
  const workspace = sessionWorkspace(api, sessionId);
  await mkdir(workspace, { recursive: true });
  await writeFile(resolve(workspace, "notes.md"), "# notes\n");

  const run = await startRun(api, sessionId, "Start the analysis");
  assert.equal(run.status, 200);
  const failed = (await readUntilTerminalEvents(run)).find((event) => event.type === "run.failed");
  assert.ok(failed, "the refused credential ends the run as a failure");
  const files = failed.files as Array<{ path: string; size: number }> | undefined;
  assert.deepEqual(files?.map((file) => file.path), ["notes.md"]);
  assert.equal(files?.[0]?.size, 8);
});

test("the terminal listing stops at the same 500-file bound as a completed run", { tags: ["swarm:required"] }, async (context) => {
  // The event is written once per run, but it is written inside the Stop
  // request: a 5,000-file workspace must not turn one Stop into a 5,000-row
  // event that the desktop then draws. `run.completed` has always been capped;
  // the cancel notice shares that bound so the two terminal events agree.
  const api = await startApi(context, "cancel-bounded-files");
  const sessionId = await createSession(api, "Cancel in a large workspace");
  const run = await startRun(api, sessionId, "Write many files, then wait for me");
  assert.equal(run.status, 200);
  const streamed = readUntilTerminalEvents(run);
  await waitForGatewayTurn(api, 1);
  const workspace = sessionWorkspace(api, sessionId);
  await mkdir(workspace, { recursive: true });
  await Promise.all(Array.from({ length: 501 }, (_, index) =>
    writeFile(resolve(workspace, `row-${String(index).padStart(3, "0")}.csv`), `${index}\n`)));

  assert.equal((await cancelRun(api, sessionId)).status, 200);
  const cancelled = (await streamed).find((event) => event.type === "run.cancelled");
  assert.ok(cancelled, "the live stream carries the terminal cancel");
  const files = cancelled.files as Array<{ path: string }> | undefined;
  assert.equal(files?.length, 500, "the listing stops at the workspace bound");
  assert.ok(new Set(files?.map((file) => file.path)).has("row-000.csv"), "the first files are the ones listed");
});

test("a cancelled run's leftover file can be published as an artifact by the reader", { tags: ["swarm:required"] }, async (context) => {
  const api = await startApi(context, "publish-leftover-file");
  const sessionId = await createSession(api, "Publish leftover file");
  const run = await startRun(api, sessionId, "Write the results, then wait for me");
  assert.equal(run.status, 200);
  const streamed = readUntilTerminalEvents(run);
  await waitForGatewayTurn(api, 1);
  const workspace = sessionWorkspace(api, sessionId);
  await mkdir(workspace, { recursive: true });
  await writeFile(resolve(workspace, "stats.csv"), "value\n1\n");
  assert.equal((await cancelRun(api, sessionId)).status, 200);
  const cancelled = (await streamed).find((event) => event.type === "run.cancelled");
  assert.ok(cancelled);
  const runId = String(cancelled.runId);

  const published = await publishWorkspaceFile(api, sessionId, { path: "stats.csv", runId });
  assert.equal(published.status, 201);
  const { artifact, version } = await published.json() as PublishedArtifact;
  assert.equal(artifact.logicalName, "stats.csv");
  assert.equal(version.version, 1);
  assert.equal(version.sourcePath, "stats.csv");
  // `stats.csv` was written into the workspace while the run was in flight, so
  // the scan is its only attribution and the cancelled run is its producer.
  assert.equal(version.turnId, runId, "the producing run is the version's turnId");
  // The reader published it: the version keeps the declared origin the
  // reviewer workflow reads, but the artifact records who acted and from which
  // run, so it does not pass as a model declaration.
  assert.equal(artifact.origin, "llm_declared");
  assert.equal(artifact.originMeta?.publishedBy, "reader");
  assert.equal(artifact.originMeta?.publishedByRunId, runId);
  assert.equal(artifact.originMeta?.declaredPath, "stats.csv");

  // What 产物 lists is exactly the versions carrying a turnId; publishing is
  // what puts the file there, not the cancel.
  const outputs = await (await fetch(`${api.origin}/api/sessions/${sessionId}/artifact-outputs`, {
    headers: authorization,
  })).json() as Array<{ artifact: { id: string }; version: { id: string; turnId?: string; version: number } }>;
  assert.equal(outputs.length, 1);
  assert.equal(outputs[0]?.artifact.id, artifact.id);
  assert.equal(outputs[0]?.version.id, version.id);
  assert.equal(outputs[0]?.version.turnId, runId);

  // The route refuses what is not a real file inside this Session, and a run
  // that does not belong to the Session.
  // An uploaded file is already registered as an import. Publishing it from a
  // cancelled run's notice must not stamp that run on it.
  const upload = new FormData();
  upload.append("files", new Blob(["value\n2\n"], { type: "text/csv" }), "experiment.csv");
  const uploaded = await fetch(`${api.origin}/api/sessions/${sessionId}/workspace/upload`, {
    body: upload,
    headers: authorization,
    method: "POST",
  });
  assert.equal(uploaded.status, 201);
  const refusedImport = await publishWorkspaceFile(api, sessionId, { path: "experiment.csv", runId });
  assert.equal(refusedImport.status, 409);
  assert.equal((await refusedImport.json() as { code?: string }).code, "WORKSPACE_FILE_NOT_RUN_OUTPUT");
  assert.equal((await (await fetch(`${api.origin}/api/sessions/${sessionId}/artifact-outputs`, {
    headers: authorization,
  })).json() as unknown[]).length, 1, "the refusal adds no version to 产物");

  assert.equal((await publishWorkspaceFile(api, sessionId, { path: "../outside.csv", runId })).status, 400);
  assert.equal((await publishWorkspaceFile(api, sessionId, { path: "/etc/passwd", runId })).status, 400);
  assert.equal((await publishWorkspaceFile(api, sessionId, { path: "absent.csv", runId })).status, 404);
  assert.equal((await publishWorkspaceFile(api, sessionId, { path: "stats.csv", runId: "missing-run" })).status, 404);
  assert.equal((await publishWorkspaceFile(api, sessionId, { path: "stats.csv" })).status, 400);
  assert.equal((await fetch(`${api.origin}/api/sessions/missing/workspace/artifacts`, {
    body: JSON.stringify({ path: "stats.csv", runId }),
    headers: jsonHeaders,
    method: "POST",
  })).status, 404);
});

test("Reviewer stop has its own route and does not cancel an Agent run", { tags: ["swarm:required"] }, async (context) => {
  const api = await startApi(context, "reviewer-stop-isolation");
  const sessionId = await createSession(api, "Reviewer isolation");
  const run = await startRun(api, sessionId, "Analyze the dataset");
  const streamed = readUntilTerminal(run);
  await waitForGatewayTurn(api, 1);

  const reviewerCancel = await cancelReviewer(api, sessionId);
  assert.equal(reviewerCancel.status, 409, "the dedicated route is registered and only acts on reviews");
  assert.match((await reviewerCancel.json() as { error: string }).error, /No Reviewer Specialist review is active/);
  assert.equal((await listRuns(api, sessionId))[0]?.status, "running", "Reviewer Stop leaves the Agent run alone");

  assert.equal((await cancelRun(api, sessionId)).status, 200);
  assert.ok((await streamed).includes("run.cancelled"));
});

test("a stuck Session does not block runs in another Session", { tags: ["swarm:required"] }, async (context) => {
  const api = await startApi(context, "run-isolation");
  const stuckSessionId = await createSession(api, "Session A");
  const otherSessionId = await createSession(api, "Session B");

  const stuckRun = await startRun(api, stuckSessionId, "Hang here");
  assert.equal(stuckRun.status, 200);
  const stuckStream = readUntilTerminal(stuckRun);
  await waitForGatewayTurn(api, 1);

  const otherRun = await startRun(api, otherSessionId, "Run in the other Session");
  assert.equal(otherRun.status, 200, "the server isolates run admission per Session");
  const otherStream = readUntilTerminal(otherRun);
  await waitForGatewayTurn(api, 2);

  assert.equal((await cancelRun(api, otherSessionId)).status, 200, "each Session cancels its own run");
  assert.ok((await otherStream).includes("run.cancelled"));

  // Session A was never touched by Session B's cancel and is still running.
  assert.equal((await cancelRun(api, stuckSessionId)).status, 200);
  assert.ok((await stuckStream).includes("run.cancelled"));
});

test("cancelling a blocked run persists the approval's terminal state and the tool input in the replay", { tags: ["swarm:required"] }, async (context) => {
  const api = await startApi(context, "blocked-cancel-replay", startBlockingPermissionGateway);
  const sessionId = await createSession(api, "Blocked cancel replay", { approvalMode: "ask_for_dangerous" });

  const blocked = await createRun(api, sessionId, "Run code and wait for approval");
  await waitForGatewayTurn(api, 1);
  await waitForRunStatus(api, sessionId, blocked.id, "blocked");
  assert.equal((await cancelRunById(api, sessionId, blocked.id)).status, 202);
  assert.equal(wakeStopped(api, sessionId), true, "stopping the active run by ID closes the same gate");
  await waitForRunStatus(api, sessionId, blocked.id, "cancelled");

  const eventsResponse = await fetch(
    `${api.origin}/api/sessions/${sessionId}/runs/${blocked.id}/events`,
    { headers: authorization },
  );
  assert.equal(eventsResponse.status, 200);
  const events = await eventsResponse.json() as SessionRunEvent[];

  const requiredIndex = events.findIndex((record) => record.event.type === "permission.required");
  assert.ok(requiredIndex >= 0, "the approval request itself is part of the replay");

  if (onJiuwenSwarm) {
    // JiuwenSwarm's permission engine gates the call before it starts: with the run cancelled while
    // still waiting on a decision that never came, the call never actually began, so "tool.started"
    // (which the built-in loop emits as soon as the model asks for the call, ahead of any approval
    // gate) never fires here either. The call's arguments are still in the replay, in the approval
    // request's own summary text.
    const required = events[requiredIndex]!;
    assert.ok(required.event.type === "permission.required");
    assert.match(required.event.request.summary, /printf 1/, "the replayed approval request keeps the call's arguments");
  } else {
    const started = events.find((record) => record.event.type === "tool.started" && record.event.trace.name === "run_shell");
    assert.ok(started?.event.type === "tool.started");
    assert.match(JSON.stringify(started.event.trace.args ?? {}), /printf 1/, "the replayed tool call keeps its arguments");
  }

  const resolvedRecords = events.filter((record) => record.event.type === "permission.resolved");
  assert.equal(resolvedRecords.length, 1, "the terminal state is published exactly once");
  const resolved = resolvedRecords[0]!;
  assert.ok(resolved.event.type === "permission.resolved", "an undecided approval still reaches a terminal event");
  assert.equal(resolved.event.request.state, "cancelled");
  assert.ok(resolved.event.request.decidedAt, "the terminal state carries its decision time");
  assert.ok(resolved.sequence > events[requiredIndex]!.sequence);
});

test("run child stream endpoint serves empty streams and rejects invalid ids", { tags: ["swarm:required"] }, async (context) => {
  const api = await startApi(context, "stream-endpoint", startBlockingPermissionGateway);
  const sessionId = await createSession(api, "Stream endpoint", { approvalMode: "ask_for_dangerous" });
  const blocked = await createRun(api, sessionId, "Run code and wait for approval");
  await waitForGatewayTurn(api, 1);
  await waitForRunStatus(api, sessionId, blocked.id, "blocked");

  const empty = await fetch(
    `${api.origin}/api/sessions/${sessionId}/runs/${blocked.id}/streams/tool-missing/events`,
    { headers: authorization },
  );
  assert.equal(empty.status, 200);
  assert.deepEqual(await empty.json(), [], "a dangling stream reference reads as an empty stream");

  const invalid = await fetch(
    `${api.origin}/api/sessions/${sessionId}/runs/${blocked.id}/streams/..%2Fescape/events`,
    { headers: authorization },
  );
  assert.equal(invalid.status, 400);

  assert.equal((await cancelRunById(api, sessionId, blocked.id)).status, 202);
  await waitForRunStatus(api, sessionId, blocked.id, "cancelled", true);
});


test("API close joins cancelled-run trajectory writes before releasing its directory", { tags: ["swarm:required"], timeout: 90_000 }, async context => {
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const recordingStarted = new Promise<void>(resolve => { entered = resolve; });
  const original = AgentVersionRecorder.prototype.flushEvents;
  let holdFinish = false;
  let marker = "";
  let api: TestApi | undefined;
  AgentVersionRecorder.prototype.flushEvents = async function () {
    if (!holdFinish) return original.call(this);
    holdFinish = false;
    entered();
    await gate;
    await original.call(this);
    await writeFile(marker, "recording finished");
  };
  try {
    api = await startApi(context, "cancelled-recording-shutdown");
    marker = resolve(api.dataDir, "recording-finished.txt");
    const sessionId = await createSession(api, "Owned recording shutdown");
    const run = await startRun(api, sessionId, "Analyze the dataset");
    const streamed = readUntilTerminal(run);
    await waitForGatewayTurn(api, 1);
    holdFinish = true;
    assert.equal((await cancelRun(api, sessionId)).status, 200);
    assert.ok((await streamed).includes("run.cancelled"), "Stop stays responsive while recording is still in flight");
    await recordingStarted;
    let closed = false;
    const closing = api.close().then(() => { closed = true; });
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(closed, false, "close must join the actual recording work, not just its cancelled waiter");
    release();
    await closing;
    assert.equal(await readFile(marker, "utf8"), "recording finished", "the write is completed, not discarded");
    // No cleanup retries or grace sleep: close has transferred ownership back.
    await rm(api.dataDir, { force: true, recursive: true });
    const quiet = watchDataDirQuiet(api.dataDir);
    try {
      quiet.markQuiet();
      await quiet.assertQuiet(200);
      await assert.rejects(stat(api.dataDir), { code: "ENOENT" }, "closed work must not recreate the directory");
    } finally { quiet.stop(); }
  } finally {
    release();
    AgentVersionRecorder.prototype.flushEvents = original;
    await api?.close();
  }
});


test("Stop cancels the run's background Shell Execution silently and the next message is answered on its own", { tags: ["swarm:required"] }, async (context) => {
  const runner = await startManagedShellRunner(context);
  const gateway = await startStopExecutionsGateway(context);
  const api = await startApi(context, "stop-executions", startStopExecutionsGateway, { gateway, runnerUrl: runner.origin });
  const sessionId = await createSession(api, "Stop background shell", { approvalMode: "always_allow" });

  const run = await startRun(api, sessionId, "启动一个后台任务");
  assert.equal(run.status, 200);
  const runId = run.headers.get("x-sciencediscovery-run-id");
  assert.ok(runId);
  const streamed = readUntilTerminal(run);
  await waitUntil(() => gateway.prompts().length, (count) => count >= 2, { description: "the background run_shell call to return to the model" });
  await waitUntil(() => runner.started.length, (count) => count >= 1, { description: "the managed Shell Execution to start" });
  const executionId = runner.started[0]!;
  const activityBefore = await fetch(`${api.origin}/api/sessions/${sessionId}/agent-activity`, { headers: authorization });
  const before = await activityBefore.json() as { executions: Array<{ id: string; state: string; turnId: string }> };
  assert.equal(before.executions.find((entry) => entry.id === executionId)?.state, "running", JSON.stringify(before));
  assert.equal(before.executions.find((entry) => entry.id === executionId)?.turnId, runId);

  const stop = await cancelRun(api, sessionId);
  assert.equal(stop.status, 200);
  assert.ok((await streamed).includes("run.cancelled"));
  await waitUntil(() => runner.cancelled.length, (count) => count >= 1, { description: "the Runner cancel request" });
  assert.ok(runner.cancelled.includes(executionId), "Stop cancels the execution the run started");
  await waitUntil(async () => {
    const response = await fetch(`${api.origin}/api/sessions/${sessionId}/agent-activity`, { headers: authorization });
    return await response.json() as { executions: Array<{ id: string; state: string }> };
  }, (body) => body.executions.find((entry) => entry.id === executionId)?.state === "cancelled",
  { description: "the execution record to settle cancelled" });

  const db = new DatabaseSync(resolve(api.dataDir, "catalog.sqlite"), { readOnly: true });
  try {
    const unread = db.prepare("SELECT source FROM agent_notifications WHERE session = ? AND read_at IS NULL").all(sessionId);
    assert.deepEqual(unread, [], "the cancelled execution leaves no unread completion notice");
  } finally { db.close(); }
  const artifacts = await fetch(`${api.origin}/api/sessions/${sessionId}/artifact-outputs`, { headers: authorization });
  assert.deepEqual(await artifacts.json(), [], "cancellation declares no artifact");

  const next = await startRun(api, sessionId, "算了，2+2 等于几？");
  assert.equal(next.status, 200);
  assert.ok((await readUntilTerminal(next)).includes("run.completed"));
  const prompts = gateway.prompts();
  assert.ok(prompts.length >= 3, "a model request was made for the next user message");
  const promptText = JSON.stringify(prompts[2]);
  assert.match(promptText, /2\+2 等于几？/, "the new question is in the prompt");
  assert.doesNotMatch(promptText, /Execution [^ ]+ on Runner .*cancelled/, "no cancelled-execution notice is attached to the user's run");
  assert.doesNotMatch(promptText, /\[Execution notifications\]|\[Execution completion notices\]/, "no notice block is injected");
});


test("Stop leaves an earlier run's background Shell Execution running", { tags: ["swarm:required"] }, async (context) => {
  const runner = await startManagedShellRunner(context);
  const gateway = await startEarlierRunBackgroundGateway(context);
  const api = await startApi(context, "stop-scope", startEarlierRunBackgroundGateway, { gateway, runnerUrl: runner.origin });
  const sessionId = await createSession(api, "Stop scope", { approvalMode: "always_allow" });

  const firstRun = await startRun(api, sessionId, "第一轮后台任务");
  assert.equal(firstRun.status, 200);
  assert.ok((await readUntilTerminal(firstRun)).includes("run.completed"));
  await waitUntil(() => runner.started.length, (count) => count >= 1, { description: "the first background execution to start" });
  const firstExecution = runner.started[0]!;

  const secondRun = await startRun(api, sessionId, "第二轮后台任务");
  assert.equal(secondRun.status, 200);
  const secondStream = readUntilTerminal(secondRun);
  await waitUntil(() => runner.started.length, (count) => count >= 2, { description: "the second background execution to start" });
  const secondExecution = runner.started[1]!;
  await waitUntil(() => gateway.runCount(), (count) => count >= 4, { description: "the second run to wait on its tool result" });

  assert.equal((await cancelRun(api, sessionId)).status, 200);
  assert.ok((await secondStream).includes("run.cancelled"));
  await waitUntil(() => runner.cancelled.length, (count) => count >= 1, { description: "the second execution's cancel request" });
  assert.deepEqual(runner.cancelled, [secondExecution], "only the stopped run's execution is cancelled");
  const activity = await waitUntil(async () => {
    const response = await fetch(`${api.origin}/api/sessions/${sessionId}/agent-activity`, { headers: authorization });
    return await response.json() as { executions: Array<{ id: string; state: string }> };
  }, (body) => body.executions.find((entry) => entry.id === secondExecution)?.state === "cancelled",
  { description: "the second execution to settle cancelled" });
  assert.equal(activity.executions.find((entry) => entry.id === firstExecution)?.state, "running", "the earlier run's execution keeps running");

  // Clean up through the explicit per-execution route so the observer settles before teardown.
  const manualCancel = await fetch(`${api.origin}/api/sessions/${sessionId}/agent-activity/executions/${encodeURIComponent(firstExecution)}/cancel`, { headers: authorization, method: "POST" });
  assert.equal(manualCancel.status, 200);
  await waitUntil(async () => {
    const response = await fetch(`${api.origin}/api/sessions/${sessionId}/agent-activity`, { headers: authorization });
    return await response.json() as { executions: Array<{ id: string; state: string }> };
  }, (body) => body.executions.find((entry) => entry.id === firstExecution)?.state === "cancelled",
  { description: "the earlier execution to settle after explicit cancel" });
});
