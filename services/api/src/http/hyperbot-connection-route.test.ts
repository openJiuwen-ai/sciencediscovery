// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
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

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, stat } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import type { TestContext } from "node:test";

import { waitUntil } from "../../../../test/helpers/wait-until.js";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { closeApiServer, createApiServer } from "./index.js";
import { offlineMcpTransport } from "../mcp/offline-transport.fixture.js";
import type { ServerConfig } from "../bootstrap/config.js";
import { cleanupTempDir } from "../testing/temp-dir.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "arch:amd64", "arch:arm64"] });
const token = "science-hyperbot-fixture-token";

async function listen(context: TestContext) {
  const root = resolve(process.cwd(), ".tmp", `hyperbot-connection-${Date.now()}-${process.pid}`);
  await mkdir(root, { recursive: true });
  const config: ServerConfig = {
    authToken: "test-token", dataDir: root, host: "127.0.0.1", port: 0,
    gatewayIdleTimeoutMs: 240_000, gatewayTurnTimeoutMs: 0, kernelIdleTimeoutMs: 0,
    modelCatalogPath: resolve(root, "absent.json"), paperPythonPath: resolve(root, "no-python"), paperWorkerPath: resolve(root, "no-worker"),
    permissionWaitTimeoutMs: 0, runnerExecTimeoutMs: 0, runnerMaxOutputBytes: 1_000_000, runnerMaxWorkspaceBytes: 10_737_418_240,
    runnerToken: "runner-test-token", runnerUrl: "http://127.0.0.1:1", sshConfigPath: resolve(root, "ssh-config"), staticDir: resolve(root, "no-web"),
    workspaceUpload: { maxFileBytes: 1_000_000, maxRequestBytes: 10_000_000, maxWorkspaceBytes: 10_737_418_240 },
    memoryGraph: { url: "http://127.0.0.1:1", internalToken: "test" },
    evolve: { url: "http://127.0.0.1:1", internalToken: "test" },
  };
  const server = createApiServer(config, { mcpTransport: offlineMcpTransport });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  context.after(async () => {
    await closeApiServer(server);
    await cleanupTempDir(root, { label: "hyperbot-connection-route dataDir" });
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { origin, root, headers: { authorization: "Bearer test-token", "content-type": "application/json" } };
}

test("an unconfigured Hyperbot backend starts, reports its missing fields and accepts a saved connection", async (context) => {
  const previous = process.env.SCIENCE_AGENT_EXECUTOR;
  process.env.SCIENCE_AGENT_EXECUTOR = "hyperbot";
  context.after(() => {
    if (previous === undefined) delete process.env.SCIENCE_AGENT_EXECUTOR;
    else process.env.SCIENCE_AGENT_EXECUTOR = previous;
  });
  const { origin, root, headers } = await listen(context);

  // The service is up even though no connection exists; this is the startup
  // guarantee that replaced the "backend exited (code 1)" page (#2173).
  // Listening can precede API readiness. A failed startup is terminal.
  const { status, body: healthBody } = await waitUntil(async () => {
    const response = await fetch(`${origin}/api/health`, { headers });
    const body = await response.json() as {
      liveness?: string; agentExecutor?: string; hyperbotConfigured?: boolean; hyperbotMissing?: string[];
    };
    return { status: response.status, body };
  }, value => value.status !== 503 || value.body.liveness !== "starting", { description: "Hyperbot API startup" });
  assert.equal(status, 200, JSON.stringify(healthBody));
  assert.equal(healthBody.agentExecutor, "hyperbot");
  assert.equal(healthBody.hyperbotConfigured, false);
  assert.deepEqual(healthBody.hyperbotMissing, ["url", "token", "modelRoute", "model"]);

  const statusResponse = await fetch(`${origin}/api/hyperbot/connection`, { headers });
  assert.equal(statusResponse.status, 200);
  const statusBody = await statusResponse.json() as { enabled: boolean; configured: boolean; missing: string[] };
  assert.equal(statusBody.enabled, true);
  assert.equal(statusBody.configured, false);
  assert.deepEqual(statusBody.missing, ["url", "token", "modelRoute", "model"]);

  const saved = await fetch(`${origin}/api/hyperbot/connection`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      url: "https://hyperbot.example.test",
      token,
      modelRoute: "science-text",
      model: "fixture-model",
    }),
  });
  assert.equal(saved.status, 200);
  const savedBody = await saved.json() as Record<string, unknown>;
  assert.equal(savedBody.configured, true);
  assert.equal(savedBody.managed, undefined);
  assert.deepEqual(savedBody.missing, []);
  assert.ok(!JSON.stringify(savedBody).includes(token), "the token is never returned");

  const stored = resolve(root, "hyperbot", "connection.json");
  assert.equal((await stat(stored)).mode & 0o777, 0o600);

  const configuredHealth = await fetch(`${origin}/api/health`, { headers });
  const configuredBody = await configuredHealth.json() as { hyperbotConfigured: boolean; hyperbotMissing?: string[] };
  assert.equal(configuredBody.hyperbotConfigured, true);
  assert.equal(configuredBody.hyperbotMissing, undefined);

  // A malformed value is the caller's input, not a server fault.
  const invalid = await fetch(`${origin}/api/hyperbot/connection`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ url: "http://public.example.test" }),
  });
  assert.equal(invalid.status, 400);
  assert.match((await invalid.json() as { error: string }).error, /HTTPS or loopback/);
});

test("a bundled Hyperbot connection reports managed status and rejects edits", async (context) => {
  const env = {
    SCIENCE_AGENT_EXECUTOR: "hyperbot",
    SCIENCE_AGENT_HYPERBOT_CONNECTION_MANAGED: "1",
    SCIENCE_AGENT_HYPERBOT_URL: "http://127.0.0.1:30857",
    SCIENCE_AGENT_HYPERBOT_TOKEN: randomUUID(),
    SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN: randomUUID(),
    SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE: "science-gateway",
  };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    context.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const { origin, headers, root } = await listen(context);
  const url = `${origin}/api/hyperbot/connection`;
  const response = await fetch(url, { headers });
  assert.equal(response.status, 200);
  const status = await response.json() as Record<string, unknown>;
  assert.equal(status.managed, true);
  assert.equal(status.configured, true);
  assert.deepEqual(status.missing, []);
  assert.equal(status.token, undefined);
  assert.equal(status.gatewayToken, undefined);

  const update = await fetch(url, {
    method: "PUT", headers, body: JSON.stringify({ url: "https://external.example.test" }),
  });
  assert.equal(update.status, 409);
  assert.doesNotMatch(await update.text(), /Docker/i);
  await assert.rejects(stat(resolve(root, "hyperbot", "connection.json")), { code: "ENOENT" });
});
