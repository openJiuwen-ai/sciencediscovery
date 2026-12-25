// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";

import type { ServerConfig } from "../bootstrap/config.js";
import { configureApiLogging } from "../logging.js";
import { offlineMcpTransport } from "../mcp/offline-transport.fixture.js";
import { SessionStore } from "../store.js";
import { cleanupTempDir } from "../testing/temp-dir.js";
import { closeApiServer, createApiServer } from "./index.js";

async function fixture(context: TestContext) {
  const root = await mkdtemp(resolve(tmpdir(), "session-move-http-"));
  const store = new SessionStore(root);
  await store.load();
  const teardown: { calls: Array<{ reason?: string; sessionId?: string }> } = { calls: [] };
  const runner = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      if (req.method === "POST" && req.url === "/kernels/teardown") {
        try { teardown.calls.push(JSON.parse(body) as { reason?: string; sessionId?: string }); }
        catch { teardown.calls.push({}); }
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ count: 0, reason: "test" }));
    });
  });
  await new Promise<void>((done) => runner.listen(0, "127.0.0.1", done));
  const runnerAddress = runner.address();
  const runnerPort = typeof runnerAddress === "object" && runnerAddress ? runnerAddress.port : 0;
  const config: ServerConfig = {
    authToken: "test-token",
    dataDir: root,
    evolve: { url: "http://127.0.0.1:1", internalToken: "test" },
    gatewayIdleTimeoutMs: 240_000,
    gatewayTurnTimeoutMs: 0,
    host: "127.0.0.1",
    kernelIdleTimeoutMs: 0,
    memoryGraph: { url: "http://127.0.0.1:1", internalToken: "test" },
    modelCatalogPath: resolve(root, "absent.json"),
    paperPythonPath: resolve(root, "no-python"),
    paperWorkerPath: resolve(root, "no-worker"),
    permissionWaitTimeoutMs: 0,
    port: 0,
    runnerExecTimeoutMs: 0,
    runnerMaxOutputBytes: 1_000_000,
    runnerMaxWorkspaceBytes: 10_737_418_240,
    runnerToken: "runner-test-token",
    runnerUrl: `http://127.0.0.1:${runnerPort}`,
    sampleSession: false,
    sshConfigPath: resolve(root, "ssh-config"),
    staticDir: resolve(root, "no-web"),
    workspaceUpload: { maxFileBytes: 1_000_000, maxRequestBytes: 10_000_000, maxWorkspaceBytes: 10_737_418_240 },
  };
  // Configuration requests require a configured same-run backend; the removed
  // native executor used to be the implicit default. No agent run is started
  // here, so a loopback adapter URL is enough to select JiuwenSwarm.
  const previousExecutor = process.env.SCIENCE_AGENT_EXECUTOR;
  const previousAdapterUrl = process.env.SCIENCE_AGENT_ADAPTER_URL;
  const previousSkillSelection = process.env.SCIENCE_AGENT_SKILL_SELECTION;
  context.after(() => {
    if (previousExecutor === undefined) delete process.env.SCIENCE_AGENT_EXECUTOR;
    else process.env.SCIENCE_AGENT_EXECUTOR = previousExecutor;
    if (previousAdapterUrl === undefined) delete process.env.SCIENCE_AGENT_ADAPTER_URL;
    else process.env.SCIENCE_AGENT_ADAPTER_URL = previousAdapterUrl;
    if (previousSkillSelection === undefined) delete process.env.SCIENCE_AGENT_SKILL_SELECTION;
    else process.env.SCIENCE_AGENT_SKILL_SELECTION = previousSkillSelection;
  });
  process.env.SCIENCE_AGENT_EXECUTOR = "jiuwenswarm";
  process.env.SCIENCE_AGENT_ADAPTER_URL = "http://127.0.0.1:4310";
  // Desktop-owned Skills keep per-session selections applicable on this backend.
  process.env.SCIENCE_AGENT_SKILL_SELECTION = "desktop";
  const server = createApiServer(config, { mcpTransport: offlineMcpTransport, sessionStore: store });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  configureApiLogging(root);
  const port = (server.address() as AddressInfo).port;
  context.after(async () => {
    await closeApiServer(server);
    await new Promise<void>((done) => runner.close(() => done()));
    await cleanupTempDir(root, { label: "session-move-http" });
  });
  const ready = await request(port, "GET", "/api/projects");
  assert.equal(ready.status, 200);
  return { port, store, teardown };
}

function request(port: number, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  return new Promise((done, fail) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = httpRequest({
      headers: {
        authorization: "Bearer test-token",
        ...(payload === undefined ? {} : { "content-length": Buffer.byteLength(payload), "content-type": "application/json" }),
      },
      host: "127.0.0.1",
      method,
      path,
      port,
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString();
        let parsed: unknown;
        try { parsed = text ? JSON.parse(text) : undefined; }
        catch { parsed = text; }
        done({ body: parsed, status: response.statusCode ?? 0 });
      });
    });
    req.on("error", fail);
    req.end(payload);
  });
}

test("POST /api/sessions/:id/move moves an inbox Session and returns it in the target Project", async (t) => {
  const { port, store, teardown } = await fixture(t);
  const inbox = await store.ensureInboxProject();
  const target = await store.createProject("Target");
  const session = await store.createSession(inbox.id, "Move over HTTP", {}, {}, { allowUnconfiguredModel: true });
  const moved = await request(port, "POST", `/api/sessions/${session.id}/move`, { projectId: target.id });
  assert.equal(moved.status, 200);
  assert.equal(moved.body.projectId, target.id);
  const listed = await request(port, "GET", `/api/projects/${target.id}/sessions?state=active`);
  assert.equal(listed.status, 200);
  assert.ok(listed.body.some((item: { id: string }) => item.id === session.id));
  const old = await request(port, "GET", `/api/projects/${inbox.id}/sessions?state=active`);
  assert.ok(!old.body.some((item: { id: string }) => item.id === session.id));
  assert.deepEqual(teardown.calls.map((call) => call.sessionId), [session.id]);
});

test("a refused move leaves persistent kernels untouched", async (t) => {
  const { port, store, teardown } = await fixture(t);
  const source = await store.createProject("Source");
  const target = await store.createProject("Target");
  const owner = await store.createSession(source.id, "Owner", {}, {}, { allowUnconfiguredModel: true });
  const editor = await store.createSession(source.id, "Editor", {}, {}, { allowUnconfiguredModel: true });
  const input = (sessionId: string, hash: string, extra: Record<string, unknown> = {}) => ({
    ...extra,
    content: { hash: hash.repeat(64), size: 4 },
    kind: "markdown" as const, logicalName: "report.md", mediaType: "text/markdown", origin: "llm_declared" as const,
    sessionId, sourcePath: "report.md", turnId: "turn-1",
  });
  const first = await store.createArtifactVersion(input(owner.id, "a"));
  await store.createArtifactVersion(input(editor.id, "b", { artifactId: first.artifact.id, baseVersionId: first.version.id }));
  const refused = await request(port, "POST", `/api/sessions/${owner.id}/move`, { projectId: target.id });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "SESSION_MOVE_SHARED_ARTIFACTS");
  assert.deepEqual(teardown.calls, [], "a refused move must not tear down kernels");
  assert.equal(store.getSession(owner.id)?.projectId, source.id);

  const archived = await store.createSession(source.id, "Archived", {}, {}, { allowUnconfiguredModel: true });
  await store.archiveSession(archived.id);
  const archivedMove = await request(port, "POST", `/api/sessions/${archived.id}/move`, { projectId: target.id });
  assert.equal(archivedMove.status, 409);
  assert.deepEqual(teardown.calls, [], "an archived Session refusal must not tear down kernels");
});

test("a project-scoped pending configuration request is cancelled across an HTTP move", async (t) => {
  const { port, store } = await fixture(t);
  store.setAvailableSkillIds(["literature", "statistics"]);
  store.setConfigurationSkillLibrarySource(() => []);
  const source = await store.createProject("Source");
  const target = await store.createProject("Target");
  await store.replaceProjectSettings(source.id, { skillSelectionMode: "all" });
  await store.replaceProjectSettings(target.id, { skillSelectionMode: "all" });
  const session = await store.createSession(source.id, "Configuration", {}, {}, { allowUnconfiguredModel: true });
  const proposed = await request(port, "POST", `/api/sessions/${session.id}/configuration-requests`, {
    capabilityId: "skill.select",
    protocolVersion: 3,
    scope: { kind: "project", id: source.id },
    values: { skillSelectionMode: "selected", enabledSkillIds: ["literature"] },
  });
  assert.equal(proposed.status, 201, JSON.stringify(proposed.body));
  const moved = await request(port, "POST", `/api/sessions/${session.id}/move`, { projectId: target.id });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  const listed = await request(port, "GET", `/api/sessions/${session.id}/configuration-requests`);
  assert.equal(listed.status, 200);
  const item = listed.body.items.find((entry: { id: string }) => entry.id === proposed.body.id);
  assert.equal(item?.state, "cancelled");
  assert.equal(item?.error?.code, "SESSION_PROJECT_CHANGED");
  assert.equal(item?.projectId, source.id);
  assert.deepEqual(item?.scope, { kind: "project", id: source.id });
});

test("PATCH with projectId answers 400 and points at the move route instead of a 500", async (t) => {
  const { port, store } = await fixture(t);
  const project = await store.createProject("Project");
  const session = await store.createSession(project.id, "Patch", {}, {}, { allowUnconfiguredModel: true });
  const response = await request(port, "PATCH", `/api/sessions/${session.id}`, { projectId: project.id });
  assert.equal(response.status, 400);
  assert.equal(response.body.code, "SESSION_MOVE_REQUIRED");
  assert.match(response.body.error, /\/move/);
});

test("move refuses an archived Session, a read-only snapshot and an active run with 409", async (t) => {
  const { port, store } = await fixture(t);
  const inbox = await store.ensureInboxProject();
  const project = await store.createProject("Target");
  const archived = await store.createSession(inbox.id, "Archived", {}, {}, { allowUnconfiguredModel: true });
  await store.archiveSession(archived.id);
  const archivedMove = await request(port, "POST", `/api/sessions/${archived.id}/move`, { projectId: project.id });
  assert.equal(archivedMove.status, 409);

  const snapshot = await store.createSession(inbox.id, "Snapshot", {}, {}, { allowUnconfiguredModel: true });
  await store.setResearchSnapshots([{
    sessionId: snapshot.id,
    snapshot: {
      createdAt: new Date().toISOString(),
      operationId: "operation-http",
      packageChecksum: "checksum",
      role: "imported_snapshot",
      sessionIds: [snapshot.id],
      state: "ready",
    },
  }]);
  const snapshotMove = await request(port, "POST", `/api/sessions/${snapshot.id}/move`, { projectId: project.id });
  assert.equal(snapshotMove.status, 409);
  assert.equal(snapshotMove.body.code, "SESSION_EVIDENCE_LOCKED");

  const running = await store.createSession(inbox.id, "Running", {}, {}, { allowUnconfiguredModel: true });
  await store.createSessionRun({
    prompt: "Work",
    sessionId: running.id,
    settingsSnapshot: store.resolveRuntimeSettings(running.id).effective,
  });
  const runningMove = await request(port, "POST", `/api/sessions/${running.id}/move`, { projectId: project.id });
  assert.equal(runningMove.status, 409);
  assert.match(runningMove.body.error, /active run/);
  assert.equal(store.getSession(running.id)?.projectId, inbox.id);
});
