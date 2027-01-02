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

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { VersionStore, withWorkspaceRetirement } from "@sciencediscovery/cas";
import type { ModelInvocationUsage, ReviewerAuditTask } from "@sciencediscovery/schema";
import type { ServerConfig } from "../bootstrap/config.js";
import { configureApiLogging } from "../logging.js";
import { offlineMcpTransport } from "../mcp/offline-transport.fixture.js";
import { SessionStore } from "../store.js";
import { cleanupTempDir } from "../testing/temp-dir.js";
import { closeApiServer, createApiServer } from "./index.js";

async function fixture(context: TestContext) {
  const root = await mkdtemp(resolve(tmpdir(), "session-deletion-http-"));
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
    await store.whenDeletionsSettle();
    await cleanupTempDir(root, { label: "session-deletion-http" });
  });
  // Requests wait for the platform's asynchronous startup; this one also proves
  // the injected store is the store the HTTP handlers use.
  const ready = await request(port, "GET", "/api/projects");
  assert.equal(ready.status, 200);
  return { port, root, store };
}

function request(
  port: number,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  return new Promise((done, fail) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = httpRequest(
      {
        headers: {
          authorization: "Bearer test-token",
          ...(payload === undefined ? {} : {
            "content-length": Buffer.byteLength(payload),
            "content-type": "application/json",
          }),
        },
        host: "127.0.0.1",
        method,
        path,
        port,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString();
          let parsed: unknown;
          try { parsed = text ? JSON.parse(text) : undefined; }
          catch { parsed = text; }
          done({ body: parsed, status: response.statusCode ?? 0 });
        });
      },
    );
    req.on("error", fail);
    req.end(payload);
  });
}

async function seed(store: SessionStore, withAuditTask = true) {
  const project = await store.createProject("Deletion");
  const session = await store.createSession(project.id, "Cancelled", {}, {}, { allowUnconfiguredModel: true });
  const workspace = store.workspacePath(session.id);
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, "result.txt"), "cancelled task output\n", "utf8");
  const now = new Date().toISOString();
  const usage: ModelInvocationUsage = {
    attemptIndex: 0,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    costUsd: null,
    finishedAt: now,
    id: randomUUID(),
    inputTokens: 1,
    invocationId: randomUUID(),
    invocationKind: "task",
    model: "model",
    modelProfileId: "model",
    modelProfileName: "Model",
    outputTokens: 1,
    projectId: project.id,
    sessionId: session.id,
    startedAt: now,
    totalTokens: 2,
    usageStatus: "reported",
  };
  await store.appendModelInvocationUsage(usage);
  if (withAuditTask) {
    // Far-future `notBefore` keeps the coordinator from starting this Review
    // during the test; cancelling it is the side cleanup the deletion performs.
    const task: ReviewerAuditTask = {
      artifactVersionIds: ["artifact-version-1"],
      checkpointMessageId: randomUUID(),
      createdAt: now,
      feedbackPolicy: "record",
      id: randomUUID(),
      inputFingerprint: "deletion-http-test",
      notBefore: "2099-01-01T00:00:00.000Z",
      origin: "manual",
      reviewLevel: "quick",
      sessionId: session.id,
      status: "queued",
      toolCallId: `manual-review:${randomUUID()}`,
    };
    await store.createReviewerAuditTask(task);
  }
  return { project, session, workspace };
}

async function waitForLog(root: string, pattern: RegExp, timeoutMs = 5000): Promise<string> {
  const file = resolve(root, "logs", "api.log");
  const deadline = Date.now() + timeoutMs;
  let content = "";
  while (Date.now() < deadline) {
    content = await readFile(file, "utf8").catch(() => "");
    if (pattern.test(content)) return content;
    await delay(25);
  }
  assert.fail(`expected ${pattern} in ${file}; last content: ${content.slice(-2000)}`);
}

test("a cancelled Session with workspace files, usage and a pending review deletes idempotently", async (context) => {
  const { port, root, store } = await fixture(context);
  const { session, workspace } = await seed(store);
  const first = await request(port, "DELETE", `/api/sessions/${session.id}`, { confirmationId: session.id });
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, { deleted: session.id });
  const gone = await request(port, "GET", `/api/sessions/${session.id}`);
  assert.equal(gone.status, 404);
  // A second click after the catalog committed is still a success, not a 404.
  const again = await request(port, "DELETE", `/api/sessions/${session.id}`, { confirmationId: session.id });
  assert.equal(again.status, 200);
  assert.deepEqual(again.body, { deleted: session.id });
  await store.whenDeletionsSettle();
  await assert.rejects(stat(workspace), { code: "ENOENT" });
  await assert.rejects(stat(join(root, "model-usage", `${session.id}.json`)), { code: "ENOENT" });
});

test("a file move refused by the OS answers a readable 409 and a retry succeeds", async (context) => {
  const { port, store } = await fixture(context);
  const { session, workspace } = await seed(store, false);
  const moveFile = store.moveFile;
  let refused = true;
  store.moveFile = async (from, to) => {
    if (refused) throw Object.assign(new Error("EBUSY: resource busy or locked, rename"), { code: "EBUSY" });
    return await moveFile.call(store, from, to);
  };
  const busy = await request(port, "DELETE", `/api/sessions/${session.id}`, { confirmationId: session.id });
  assert.equal(busy.status, 409);
  assert.equal(busy.body.code, "SESSION_DELETION_FILES_BUSY");
  assert.match(busy.body.error, /still in use/);
  assert.match(busy.body.error, /try again/i);
  const still = await request(port, "GET", `/api/sessions/${session.id}`);
  assert.equal(still.status, 200);
  assert.equal(await readFile(join(workspace, "result.txt"), "utf8"), "cancelled task output\n");
  refused = false;
  const retry = await request(port, "DELETE", `/api/sessions/${session.id}`, { confirmationId: session.id });
  assert.equal(retry.status, 200);
  await store.whenDeletionsSettle();
  await assert.rejects(stat(workspace), { code: "ENOENT" });
});

test("a failing reviewer audit cancel does not block deletion and is retried in the background", async (context) => {
  const { port, root, store } = await fixture(context);
  const { session } = await seed(store);
  const original = store.updateReviewerAuditTask.bind(store);
  let attempts = 0;
  store.updateReviewerAuditTask = async (...args: Parameters<SessionStore["updateReviewerAuditTask"]>) => {
    attempts += 1;
    if (attempts === 1) throw new Error("injected reviewer audit write failure");
    return await original(...args);
  };
  const deleted = await request(port, "DELETE", `/api/sessions/${session.id}`, { confirmationId: session.id });
  assert.equal(deleted.status, 200);
  assert.ok(attempts >= 1, "the failing audit write was actually attempted");
  const log = await waitForLog(root, /session_delete_side_cleanup_retry_settled/);
  assert.match(log, /session_delete_side_cleanup_failed/);
  assert.match(log, /reviewer_audit_cancel/);
  assert.match(log, /session_removed/);
  assert.equal(attempts, 1, "the retry settles once the Session is gone instead of writing again");
  await store.whenDeletionsSettle();
  await assert.rejects(stat(join(root, "model-usage", `${session.id}.json`)), { code: "ENOENT" });
});

test("a legacy run file without settingsSnapshot does not break deletion", async (context) => {
  const { port, root, store } = await fixture(context);
  const { session } = await seed(store, false);
  await mkdir(join(root, "session-runs"), { recursive: true });
  await writeFile(
    join(root, "session-runs", `${session.id}.json`),
    JSON.stringify([{
      createdAt: new Date().toISOString(),
      id: "legacy-run",
      queueOrder: 0,
      sessionId: session.id,
      status: "completed",
    }]),
    "utf8",
  );
  const deleted = await request(port, "DELETE", `/api/sessions/${session.id}`, { confirmationId: session.id });
  assert.equal(deleted.status, 200);
  const gone = await request(port, "GET", `/api/sessions/${session.id}`);
  assert.equal(gone.status, 404);
});

test("a live deletion fence answers a readable 409 and keeps the Session", async (context) => {
  const { port, root, store } = await fixture(context);
  const { session, workspace } = await seed(store, false);
  const scope = dirname(workspace);
  const liveOwner = join(root, ".trash", "live-owner");
  await mkdir(liveOwner, { recursive: true });
  await writeFile(join(liveOwner, "operation.json"), JSON.stringify({
    entries: [],
    root: liveOwner,
    scopes: [scope],
    sessionIds: ["other-session"],
  }));
  await assert.rejects(withWorkspaceRetirement(new VersionStore(root), [scope], liveOwner, async () => {
    throw new Error("simulated live owner");
  }), /simulated live owner/);
  const held = await request(port, "DELETE", `/api/sessions/${session.id}`, { confirmationId: session.id });
  assert.equal(held.status, 409);
  assert.equal(held.body.code, "SESSION_DELETION_FENCE_HELD");
  assert.match(held.body.error, /Another deletion is still holding/);
  const still = await request(port, "GET", `/api/sessions/${session.id}`);
  assert.equal(still.status, 200);
});

test("a dangling deletion fence without a live journal is taken over", async (context) => {
  const { port, root, store } = await fixture(context);
  const { session, workspace } = await seed(store, false);
  const scope = dirname(workspace);
  const danglingOwner = join(root, ".trash", "crashed-before-journal");
  await assert.rejects(withWorkspaceRetirement(new VersionStore(root), [scope], danglingOwner, async () => {
    throw new Error("simulated crash");
  }), /simulated crash/);
  const deleted = await request(port, "DELETE", `/api/sessions/${session.id}`, { confirmationId: session.id });
  assert.equal(deleted.status, 200);
  const gone = await request(port, "GET", `/api/sessions/${session.id}`);
  assert.equal(gone.status, 404);
  await store.whenDeletionsSettle();
  await assert.rejects(stat(workspace), { code: "ENOENT" });
});

test("an unwritable deletion journal answers a readable 503 without removing the Session", async (context) => {
  const { port, root, store } = await fixture(context);
  const { session } = await seed(store, false);
  await writeFile(join(root, ".trash"), "not a directory", "utf8");
  const failed = await request(port, "DELETE", `/api/sessions/${session.id}`, { confirmationId: session.id });
  assert.equal(failed.status, 503);
  assert.equal(failed.body.code, "SESSION_DELETION_JOURNAL_FAILED");
  assert.match(failed.body.error, /Could not write the deletion record/);
  const still = await request(port, "GET", `/api/sessions/${session.id}`);
  assert.equal(still.status, 200);
});
