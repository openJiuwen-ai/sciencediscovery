// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { request as httpRequest } from "node:http";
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
    runnerUrl: "http://127.0.0.1:1",
    sampleSession: false,
    sshConfigPath: resolve(root, "ssh-config"),
    staticDir: resolve(root, "no-web"),
    workspaceUpload: { maxFileBytes: 1_000_000, maxRequestBytes: 10_000_000, maxWorkspaceBytes: 10_737_418_240 },
  };
  const server = createApiServer(config, { mcpTransport: offlineMcpTransport, sessionStore: store });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  configureApiLogging(root);
  const port = (server.address() as AddressInfo).port;
  context.after(async () => {
    await closeApiServer(server);
    await cleanupTempDir(root, { label: "session-move-http" });
  });
  const ready = await request(port, "GET", "/api/projects");
  assert.equal(ready.status, 200);
  return { port, store };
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
  const { port, store } = await fixture(t);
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
