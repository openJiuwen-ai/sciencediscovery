// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "os:linux", "os:windows", "arch:amd64", "arch:arm64", "model:mock", "isolation:fresh"] });
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve, sep } from "node:path";
import type { TestContext } from "node:test";

import { NativeWebProviderClient } from "@sciencediscovery/data-source";
import type { ModelProfile, Project, Session, SessionRun } from "@sciencediscovery/schema";

import { closeApiServer, createApiServer } from "../http/index.js";
import { startFakeSwarmAdapter } from "../testing/fake-swarm-adapter.fixture.js";
import { offlineMcpTransport } from "../mcp/offline-transport.fixture.js";
import type { ServerConfig } from "../bootstrap/config.js";
import { cleanupTempDir } from "../testing/temp-dir.js";

/**
 * The defect this pins down (#1899): a run captured its model token once when
 * it started. The desktop rotates the account access token on a timer and
 * writes the new one to the credits provider, but the running Agent kept
 * presenting the old JWT and failed with 401 invalid_token.
 *
 * The run must therefore read the token when each model request is made. The
 * fixture rotates the model token while the first tool is still waiting, so
 * the second request can only succeed if the run reads the current value.
 */

type ModelRequest = {
  stream?: boolean;
  tools?: Array<{ function?: { name?: string } }>;
};

async function listen(server: Server): Promise<string> {
  await new Promise<void>((done, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", done);
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((done) => {
    server.close(() => done());
    server.closeAllConnections();
  });
}

async function readBody(request: IncomingMessage): Promise<ModelRequest> {
  const parts: Buffer[] = [];
  for await (const part of request) parts.push(Buffer.from(part));
  return parts.length ? JSON.parse(Buffer.concat(parts).toString("utf8")) as ModelRequest : {};
}

async function within(promise: Promise<void>, timeoutMs: number, message: string): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<never>((_done, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

test("a run follows a model token rotated while its first tool is still running", async (context: TestContext) => {
  const tmp = resolve(process.cwd(), ".tmp");
  await mkdir(tmp, { recursive: true });
  const root = await mkdtemp(resolve(tmp, "model-token-rotation-"));
  const adapter = await startFakeSwarmAdapter();
  const previousEnv = {
    SCIENCE_AGENT_EXECUTOR: process.env.SCIENCE_AGENT_EXECUTOR,
    SCIENCE_AGENT_ADAPTER_URL: process.env.SCIENCE_AGENT_ADAPTER_URL,
    SCIENCE_AGENT_JIUWENSWARM_TOOLS: process.env.SCIENCE_AGENT_JIUWENSWARM_TOOLS,
    SCIENCE_AGENT_JIUWENSWARM_SKILLS: process.env.SCIENCE_AGENT_JIUWENSWARM_SKILLS,
    SCIENCE_AGENT_JIUWENSWARM_SUBAGENTS: process.env.SCIENCE_AGENT_JIUWENSWARM_SUBAGENTS,
  };
  Object.assign(process.env, {
    SCIENCE_AGENT_EXECUTOR: "jiuwenswarm",
    SCIENCE_AGENT_ADAPTER_URL: adapter.url,
    SCIENCE_AGENT_JIUWENSWARM_TOOLS: "ours",
    SCIENCE_AGENT_JIUWENSWARM_SKILLS: "ours",
    SCIENCE_AGENT_JIUWENSWARM_SUBAGENTS: "task",
  });

  // The first tool waits here until the fixture has rotated the token.
  let releaseSearch!: () => void;
  const searchGate = new Promise<void>((release) => { releaseSearch = release; });
  let markSearchStarted!: () => void;
  const searchStarted = new Promise<void>((started) => { markSearchStarted = started; });
  const webProvider = new NativeWebProviderClient();
  webProvider.invoke = async () => {
    markSearchStarted();
    await searchGate;
    return { content: JSON.stringify({ results: [] }), durationMs: 1, isError: false };
  };

  const taskAuthorizations: Array<string | undefined> = [];
  let tasks = 0;
  let markFirstTask!: () => void;
  const firstTask = new Promise<void>((seen) => { markFirstTask = seen; });
  const provider = createServer(async (request, response) => {
    const input = await readBody(request);
    if (!input.tools?.length) {
      // A title or summary call; it does not consume a task turn.
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        id: "rotation-title",
        choices: [{ message: { role: "assistant", content: "Token rotation fixture" }, finish_reason: "stop" }],
      }));
      return;
    }
    tasks += 1;
    taskAuthorizations.push(request.headers.authorization);
    if (tasks === 1) {
      markFirstTask();
      respond(response, input, {
        role: "assistant",
        tool_calls: [{
          index: 0,
          id: "rotation-search",
          type: "function",
          function: { name: "web_search", arguments: JSON.stringify({ query: "token rotation" }) },
        }],
      }, "tool_calls");
      return;
    }
    if (request.headers.authorization !== "Bearer rotated-token") {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "stale model token" } }));
      return;
    }
    respond(response, input, { role: "assistant", content: "ROTATION_FOLLOWED" }, "stop");
  });
  const runner = createServer((request, response) => {
    request.resume();
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(request.url === "/health"
      ? { npuBroker: { enabled: false }, scientificEnvs: { available: false, enabled: false }, sandbox: { available: false } }
      : {}));
  });

  let api: Server | undefined;
  context.after(async () => {
    try {
      if (api) await closeApiServer(api);
    } finally {
      await adapter.close();
      await close(provider);
      await close(runner);
      for (const [k, v] of Object.entries(previousEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      assert.ok(root.startsWith(tmp + sep));
      await cleanupTempDir(root, { label: "model-token-rotation dataDir" });
    }
  });

  const providerOrigin = await listen(provider);
  const runnerOrigin = await listen(runner);
  const config: ServerConfig = {
    authToken: "model-token-rotation-token",
    dataDir: root,
    host: "127.0.0.1",
    port: 0,
    gatewayIdleTimeoutMs: 60_000,
    gatewayTurnTimeoutMs: 0,
    kernelIdleTimeoutMs: 0,
    modelCatalogPath: resolve(root, "absent-models.json"),
    paperPythonPath: resolve(root, "no-python"),
    paperWorkerPath: resolve(root, "no-worker"),
    permissionWaitTimeoutMs: 0,
    runnerExecTimeoutMs: 0,
    runnerMaxOutputBytes: 1_000_000,
    runnerMaxWorkspaceBytes: 10_737_418_240,
    runnerToken: "runner-token",
    runnerUrl: runnerOrigin,
    sshConfigPath: resolve(root, "ssh-config"),
    staticDir: resolve(root, "no-web"),
    workspaceUpload: { maxFileBytes: 1_000_000, maxRequestBytes: 10_000_000, maxWorkspaceBytes: 10_737_418_240 },
    memoryGraph: { url: "", internalToken: "" },
    evolve: { url: "", internalToken: "" },
  };
  api = createApiServer(config, { mcpTransport: offlineMcpTransport, webProvider });
  const origin = await listen(api);

  async function call(path: string, input?: unknown, method = input === undefined ? "GET" : "POST") {
    let response: Response;
    try {
      response = await fetch(origin + path, {
        method,
        headers: { authorization: "Bearer model-token-rotation-token", "content-type": "application/json", "Idempotency-Key": randomUUID() },
        ...(input === undefined ? {} : { body: JSON.stringify(input) }),
        signal: AbortSignal.timeout(60_000),
      });
    } catch {
      throw new Error(`Fixture HTTP timeout: ${method} ${path}`);
    }
    const text = await response.text();
    return { status: response.status, value: JSON.parse(text) as unknown, text };
  }
  async function ok<T>(path: string, input?: unknown, method?: string, status = input === undefined ? 200 : 201): Promise<T> {
    const result = await call(path, input, method);
    assert.equal(result.status, status, `${path}: ${result.text}`);
    return result.value as T;
  }
  async function waitRun(path: string, id: string, status: SessionRun["status"], timeoutMs = 60_000): Promise<SessionRun> {
    const deadline = Date.now() + timeoutMs;
    let last: SessionRun | undefined;
    while (Date.now() < deadline) {
      last = (await ok<SessionRun[]>(`${path}/runs`)).find((item) => item.id === id);
      if (last?.status === status) return last;
      if (last && ["failed", "cancelled", "completed"].includes(last.status)) {
        throw new Error(`Run ended as ${last.status}: ${last.error ?? ""}`);
      }
      await new Promise((done) => setTimeout(done, 50));
    }
    throw new Error(`Timed out waiting for ${status}; latest=${JSON.stringify(last)}`);
  }

  const modelBody = {
    name: "Token rotation fixture",
    model: "rotation-fixture",
    baseUrl: `${providerOrigin}/v1`,
  };
  const model = await ok<ModelProfile>("/api/models", { ...modelBody, apiToken: "fixture-token" });
  await ok("/api/settings", { modelId: model.id, enabledConnectorIds: ["web"], semanticReviewEnabled: false }, "PUT", 200);
  const project = await ok<Project>("/api/projects", { name: "Token rotation", settingsOverrides: { enabledSkillIds: [], skillSelectionMode: "selected" } });
  const session = await ok<Session>(`/api/projects/${project.id}/sessions`, { title: "Token rotation", approvalMode: "always_allow" });
  const path = `/api/sessions/${session.id}`;

  const run = await ok<SessionRun>(`${path}/runs`, { content: "Search the web, then answer." });
  await within(firstTask, 30_000, "the run never made its first model request");
  await within(searchStarted, 30_000, "the run never started the first tool");

  // The desktop's timer would do this while the run is in flight.
  await ok<ModelProfile>(`/api/models/${model.id}`, { ...modelBody, apiToken: "rotated-token" }, "PUT", 200);
  releaseSearch();

  const finished = await waitRun(path, run.id, "completed");
  assert.equal(finished.status, "completed");
  assert.deepEqual(taskAuthorizations, ["Bearer fixture-token", "Bearer rotated-token"]);
});

function respond(
  response: import("node:http").ServerResponse,
  input: ModelRequest,
  message: Record<string, unknown>,
  finish: "stop" | "tool_calls",
): void {
  if (!input.stream) {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      id: "rotation-fixture",
      choices: [{ message, finish_reason: finish }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    }));
    return;
  }
  const chunk = (delta: Record<string, unknown>, reason: string | null) => ({
    id: "rotation-fixture",
    object: "chat.completion.chunk",
    created: 1,
    model: "rotation-fixture",
    choices: [{ index: 0, delta, finish_reason: reason }],
  });
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.write(`data: ${JSON.stringify(chunk(message, null))}\n\n`);
  response.write(`data: ${JSON.stringify(chunk({}, finish))}\n\n`);
  response.end("data: [DONE]\n\n");
}
