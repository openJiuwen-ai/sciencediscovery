// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "os:linux", "arch:amd64", "arch:arm64"] });

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { closeApiServer, createApiServer as createProductionApiServer, type ServerConfig } from "./server.js";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const token = "memory-recovery-token";

function testConfig(dataDir: string, memoryUrl: string): ServerConfig {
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
    port: 0,
    permissionWaitTimeoutMs: 0,
    runnerExecTimeoutMs: 0,
    runnerMaxOutputBytes: 1_000_000,
    runnerMaxWorkspaceBytes: 10_737_418_240,
    runnerToken: "runner-test-token",
    runnerUrl: "http://127.0.0.1:1",
    sshConfigPath: resolve(dataDir, "ssh-config"),
    staticDir: resolve(dataDir, "missing-web-dist"),
    workspaceUpload: {
      maxFileBytes: 1_000_000,
      maxRequestBytes: 10_000_000,
      maxWorkspaceBytes: 10_737_418_240,
    },
    memoryGraph: { url: memoryUrl, internalToken: token },
    evolve: { url: "", internalToken: "" },
  };
}

type Sidecar = { child: ChildProcess; log: string; origin: string; error: Error | undefined; closed: boolean };

const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));

async function until<T>(check: () => T | undefined | null | false, timeout: number, label: string): Promise<T> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const result = check();
    if (result) return result;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(25);
  }
}

function sidecarCommand(port = "0"): { command: string; args: string[] } {
  const args = ["-m", "uvicorn", "sciencediscovery_memory_graph.server:app", "--host", "127.0.0.1", "--port", port];
  if (process.env.SCIENCE_AGENT_MEMORY_GRAPH_PYTHON) {
    return { command: process.env.SCIENCE_AGENT_MEMORY_GRAPH_PYTHON, args };
  }
  return { command: "uv", args: ["run", "--frozen", "--project", "services/memory-graph", "--extra", "test", "python", ...args] };
}

async function startSidecar(dataDir: string, port = "0"): Promise<Sidecar> {
  const { command, args } = sidecarCommand(port);
  const child = spawn(command, args, {
    cwd: repoRoot,
    env: {
      ...process.env,
      PYTHONPATH: join(repoRoot, "services/memory-graph/src"),
      SCIENCE_AGENT_MEMORY_GRAPH_BACKEND: "local",
      SCIENCE_AGENT_MEMORY_GRAPH_DATA_DIR: dataDir,
      SCIENCE_AGENT_MEMORY_GRAPH_INTERNAL_TOKEN: token,
      SCIENCE_AGENT_MEMORY_GRAPH_ENABLED: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const state: Sidecar = { child, log: "", origin: "", error: undefined, closed: false };
  child.on("error", error => { state.error = error; });
  child.on("close", () => { state.closed = true; });
  for (const stream of [child.stdout, child.stderr]) {
    stream?.setEncoding("utf8");
    stream?.on("data", (chunk: string) => {
      state.log = (state.log + chunk).slice(-20_000);
      state.origin ||= /Uvicorn running on (http:\/\/127\.0\.0\.1:\d+)/.exec(state.log)?.[1] ?? "";
    });
  }
  return until(() => {
    if (state.error) throw state.error;
    if (state.closed) throw new Error(`memory-graph sidecar exited before listening\n${tail(state.log)}`);
    return state.origin ? state : undefined;
  }, 60_000, "memory-graph sidecar startup");
}

async function stopSidecar(state: Sidecar | undefined): Promise<void> {
  if (!state || state.closed) return;
  state.child.kill("SIGTERM");
  const end = Date.now() + 10_000;
  while (!state.closed && Date.now() < end) await sleep(50);
  if (!state.closed) {
    state.child.kill("SIGKILL");
    await until(() => state.closed, 5_000, "memory-graph sidecar exit");
  }
}

function tail(log: string): string {
  return log.slice(-4_000);
}

async function sidecarJson<T = any>(origin: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(origin + path, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined
      ? { authorization: `Bearer ${token}` }
      : { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  assert.equal(response.status, 200, `${path}: ${response.status} ${text}`);
  return JSON.parse(text) as T;
}

const authorization = { authorization: "Bearer test-token", "content-type": "application/json" };

async function apiJson<T = any>(origin: string, path: string, init: { body?: unknown; method?: string } = {}): Promise<T> {
  const response = await fetch(origin + path, {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    headers: authorization,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  assert.equal(response.status, 200, `${path}: ${response.status} ${text}`);
  return JSON.parse(text) as T;
}

async function startApi(root: string, memoryUrl: string) {
  const server = createProductionApiServer(testConfig(root, memoryUrl));
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

async function seedGoal(sidecarOrigin: string, sessionId: string, objective: string): Promise<void> {
  await sidecarJson(sidecarOrigin, "/observe/session-first-message", {
    session_id: sessionId,
    goal_id: `goal:session:${sessionId}`,
    core_objective: objective,
    domain: "Biology",
    topic_scope: [],
    created_at: new Date().toISOString(),
  });
}

test("the API reports degraded while the sidecar is down and healthy again after it restarts", { timeout: 180_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "sd-memory-recovery-"));
  const dataDir = join(root, "data");
  const sessionId = `session-${randomUUID()}`;
  let sidecar: Sidecar | undefined;
  let api: Awaited<ReturnType<typeof startApi>> | undefined;

  try {
    sidecar = await startSidecar(dataDir);
    const sidecarPort = new URL(sidecar.origin).port;
    api = await startApi(join(root, "api"), sidecar.origin);
    await apiJson(api.origin, "/api/memory/settings", { body: { backend: "local", enabled: true }, method: "PUT" });
    await seedGoal(sidecar.origin, sessionId, "TP53 mutation frequency");
    assert.equal((await apiJson<any>(api.origin, "/api/memory/settings")).memoryGraphStatus, "healthy");
    const before = await apiJson<any>(api.origin, "/api/memory/query/match",
      { body: { query: "TP53", session_id: sessionId }, method: "POST" });
    assert.ok(before.hits.length > 0, "the enabled graph answers before the stop");

    await stopSidecar(sidecar);
    sidecar = undefined;
    const during = await apiJson<any>(api.origin, "/api/memory/settings");
    assert.notEqual(during.memoryGraphStatus, "healthy", "a stopped sidecar must not read as healthy");
    const queryDuring = await apiJson<any>(api.origin, "/api/memory/query/match",
      { body: { query: "TP53", session_id: sessionId }, method: "POST" });
    assert.deepEqual(queryDuring.hits, [], "a read during the outage returns nothing instead of throwing");
    assert.equal(queryDuring.reason, "memory_graph_unreachable");

    sidecar = await startSidecar(dataDir, sidecarPort);
    assert.equal((await apiJson<any>(api.origin, "/api/memory/settings")).memoryGraphStatus, "healthy",
      "a restarted sidecar on the same data directory is healthy again");
    const after = await apiJson<any>(api.origin, "/api/memory/query/match",
      { body: { query: "TP53", session_id: sessionId }, method: "POST" });
    assert.ok(after.hits.length > 0, "the data written before the stop is readable after the restart");
  } finally {
    await stopSidecar(sidecar);
    if (api) await closeApiServer(api.server);
    await rm(root, { recursive: true, force: true });
  }
});

test("turning memory off stops reads but keeps the graph for the next enable", { timeout: 180_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "sd-memory-toggle-"));
  const dataDir = join(root, "data");
  const sessionId = `session-${randomUUID()}`;
  let sidecar: Sidecar | undefined;
  let api: Awaited<ReturnType<typeof startApi>> | undefined;

  try {
    sidecar = await startSidecar(dataDir);
    api = await startApi(join(root, "api"), sidecar.origin);
    await apiJson(api.origin, "/api/memory/settings", { body: { backend: "local", enabled: true }, method: "PUT" });
    await seedGoal(sidecar.origin, sessionId, "CRISPR off-target effects");
    const before = await apiJson<any>(api.origin, "/api/memory/query/match",
      { body: { query: "CRISPR", session_id: sessionId }, method: "POST" });
    assert.ok(before.hits.length > 0);

    const off = await apiJson<any>(api.origin, "/api/memory/settings", { body: { enabled: false }, method: "PUT" });
    assert.equal(off.memoryGraphStatus, "disabled");
    const during = await apiJson<any>(api.origin, "/api/memory/query/match",
      { body: { query: "CRISPR", session_id: sessionId }, method: "POST" });
    assert.deepEqual(during.hits, []);
    assert.equal(during.reason, "memory_graph_disabled");

    const kept = await sidecarJson<any>(sidecar.origin, "/query/match", { query: "CRISPR", session_id: sessionId });
    assert.ok(kept.hits.length > 0, "the sidecar keeps the data while the product toggle is off");

    await apiJson(api.origin, "/api/memory/settings", { body: { enabled: true }, method: "PUT" });
    const after = await apiJson<any>(api.origin, "/api/memory/query/match",
      { body: { query: "CRISPR", session_id: sessionId }, method: "POST" });
    assert.ok(after.hits.length > 0, "re-enabling reads the same graph back");
  } finally {
    await stopSidecar(sidecar);
    if (api) await closeApiServer(api.server);
    await rm(root, { recursive: true, force: true });
  }
});
