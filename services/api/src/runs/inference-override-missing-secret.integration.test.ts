// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "os:linux", "os:windows", "arch:amd64", "arch:arm64", "model:mock", "isolation:fresh"] });
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { resolve } from "node:path";

import { NativeWebProviderClient } from "@sciencediscovery/data-source";
import type { ModelProfile, Project, Session, SessionRun } from "@sciencediscovery/schema";

import { apiFixture } from "../http.fixture.js";
import type { ServerConfig } from "../bootstrap/config.js";
import { SessionStore } from "../store.js";
import { offlineMcpTransport } from "../mcp/offline-transport.fixture.js";

/**
 * Issue #3167 review F5 — fail closed when a run declared a per-run credential
 * but its stored secret is missing.
 *
 * The run record says `hasApiToken: true`, yet the encrypted row in
 * `run_inference_secrets` is absent (a tampered store, a restored backup).
 * The run must fail before any model request and must never send the session
 * model's saved token to the caller-supplied override endpoint: the override
 * provider in this test records every request it receives, so a fail-open
 * fallback shows up as a request carrying the session credential.
 */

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

test("an override run whose stored credential is missing fails closed and never sends the session token", async (context: TestContext) => {
  const previousExecutor = process.env.SCIENCE_AGENT_EXECUTOR;
  process.env.SCIENCE_AGENT_EXECUTOR = "native";

  // The override endpoint records every request it receives: any Authorization
  // header here would be a credential leak.
  const overrideRequests: Array<{ authorization: string | undefined; model: string }> = [];
  const overrideProvider = createServer((request, response) => {
    overrideRequests.push({ authorization: request.headers.authorization, model: "unknown" });
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "unexpected" }, finish_reason: "stop" }] }));
  });
  const overrideOrigin = await listen(overrideProvider);

  const runner = createServer((request, response) => {
    request.resume();
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(request.url === "/health"
      ? { npuBroker: { enabled: false }, scientificEnvs: { available: false, enabled: false }, sandbox: { available: false } }
      : {}));
  });
  const runnerOrigin = await listen(runner);

  // A model provider the run must never reach either (the session model is
  // still configured to a real-looking endpoint so a fail-open would succeed).
  const sessionModelRequests: string[] = [];
  const sessionModel = createServer((request, response) => {
    sessionModelRequests.push(request.headers.authorization ?? "");
    request.resume();
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "should not run" }, finish_reason: "stop" }] }));
  });
  const sessionModelOrigin = await listen(sessionModel);

  const webProvider = new NativeWebProviderClient();
  webProvider.invoke = async () => ({ content: JSON.stringify({ results: [] }), durationMs: 1, isError: false });

  let store: SessionStore | undefined;
  let api: Awaited<ReturnType<typeof apiFixture>> | undefined;
  context.after(async () => {
    try {
      await close(overrideProvider);
      await close(runner);
      await close(sessionModel);
      if (previousExecutor === undefined) delete process.env.SCIENCE_AGENT_EXECUTOR;
      else process.env.SCIENCE_AGENT_EXECUTOR = previousExecutor;
    } finally {
      // apiFixture closes its own server and removes its temp root.
      void api;
    }
  });

  api = await apiFixture(context, {
    runnerUrl: runnerOrigin,
    runnerToken: "runner-token",
  }, {
    mcpTransport: offlineMcpTransport,
    webProvider,
  }, {
    createSessionStore: (root: string, config: ServerConfig) => {
      store = new SessionStore(root, {
        gatewayIdleTimeoutMs: config.gatewayIdleTimeoutMs,
        gatewayTurnTimeoutMs: config.gatewayTurnTimeoutMs,
        kernelIdleTimeoutMs: config.kernelIdleTimeoutMs,
        permissionWaitTimeoutMs: config.permissionWaitTimeoutMs,
        runnerExecTimeoutMs: config.runnerExecTimeoutMs,
      }, {
        runnerMaxOutputBytes: config.runnerMaxOutputBytes,
        runnerMaxWorkspaceBytes: config.runnerMaxWorkspaceBytes,
        uploadMaxFileBytes: config.workspaceUpload.maxFileBytes,
        uploadMaxRequestBytes: config.workspaceUpload.maxRequestBytes,
      }, config.memoryGraph.neo4jPassword, config.memoryGraph.available !== false, config.accountsBaseUrl);
      return store;
    },
  });
  assert.ok(store, "the fixture captured the production SessionStore");
  const origin = api.origin;
  const auth = { authorization: `Bearer ${api.config.authToken}` };

  async function call(path: string, input: unknown, method = "POST") {
    const response = await fetch(origin + path, {
      method,
      headers: { ...auth, "content-type": "application/json", "Idempotency-Key": randomUUID() },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await response.text();
    return { status: response.status, text, value: JSON.parse(text) as unknown };
  }
  async function ok<T>(path: string, input: unknown, method = "POST", status = 201): Promise<T> {
    const result = await call(path, input, method);
    assert.equal(result.status, status, `${path}: ${result.text}`);
    return result.value as T;
  }

  const model = await ok<ModelProfile>("/api/models", {
    name: "Credential fixture", model: "credential-fixture",
    baseUrl: `${sessionModelOrigin}/default/v1`, apiToken: "session-fixture-token",
  });
  await ok("/api/settings", { modelId: model.id, enabledConnectorIds: [], semanticReviewEnabled: false }, "PUT", 200);
  const project = await ok<Project>("/api/projects", { name: "Missing secret", settingsOverrides: { enabledSkillIds: [], skillSelectionMode: "selected" } });
  const session = await ok<Session>(`/api/projects/${project.id}/sessions`, { title: "Missing secret", approvalMode: "always_allow" });
  const path = `/api/sessions/${session.id}`;

  // Enqueue a run that declares a per-run credential on a separate endpoint.
  const run = await ok<SessionRun>(`${path}/runs`, {
    content: "Override with a stored secret.",
    inferenceOverride: { baseUrl: `${overrideOrigin}/sessions/A/v1`, model: "model-A", apiToken: "token-A" },
  });
  assert.equal(run.inferenceOverride?.hasApiToken, true);

  // Simulate the broken state under review: the encrypted row disappears while
  // the durable run record still claims hasApiToken: true.
  const databasePath = resolve(api.root, "catalog.sqlite");
  const database = new DatabaseSync(databasePath);
  try {
    database.prepare("DELETE FROM run_inference_secrets WHERE run_id = ?").run(run.id);
  } finally {
    database.close();
  }

  // Enqueue a second, ordinary run so the scheduler wakes and drains the queue
  // (the first run is ahead of it in queue order).
  const follower = await ok<SessionRun>(`${path}/runs`, { content: "Follower." });

  let finished: SessionRun | undefined;
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const runs = (await (await fetch(`${origin}${path}/runs`, { headers: auth })).json()) as SessionRun[];
    const current = runs.find((item) => item.id === run.id);
    if (current && ["failed", "completed", "cancelled"].includes(current.status)) {
      finished = current;
      break;
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  assert.ok(finished, "the override run did not settle");
  assert.equal(finished.status, "failed", `expected a fail-closed run, got ${finished.status}: ${finished.error ?? ""}`);
  assert.match(finished.error ?? "", /per-run inference credential/i, "the failure names the missing per-run credential");

  // The override endpoint received no model request at all — in particular none
  // carrying the session model's saved credential.
  assert.equal(overrideRequests.length, 0, `a model request reached the override endpoint: ${JSON.stringify(overrideRequests)}`);
  assert.equal(sessionModelRequests.length, 0, "a model request reached the session endpoint for the failed override run");

  // The follower still runs normally on the session model (the override's
  // failure did not take the queue down with it).
  const followerDone = await (async () => {
    const until = Date.now() + 60_000;
    while (Date.now() < until) {
      const runs = (await (await fetch(`${origin}${path}/runs`, { headers: auth })).json()) as SessionRun[];
      const current = runs.find((item) => item.id === follower.id);
      if (current && ["failed", "completed", "cancelled"].includes(current.status)) return current;
      await new Promise((done) => setTimeout(done, 100));
    }
    return undefined;
  })();
  assert.ok(followerDone, "the follower run did not settle");
});
