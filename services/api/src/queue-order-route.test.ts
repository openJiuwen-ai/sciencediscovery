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
import { mkdir, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { resolve } from "node:path";

import { closeApiServer, createApiServer } from "./http/index.js";
import type { ServerConfig } from "./http/index.js";
import { cleanupTempDir } from "./testing/temp-dir.js";

// The queue-order route's own answers (F20): 200 with the reordered queue,
// 400 for a body that is not `{ orderedRunIds: string[] }`, 404 for an
// unknown session, and 409 for a list the queue does not match — the typed
// conflict the desktop's snap-back path reads, proven here against the real
// store the route writes through.

function testConfig(dataDir: string): ServerConfig {
  return {
    authToken: "test-token",
    dataDir,
    evolve: { internalToken: "engine-token", url: "http://127.0.0.1:1" },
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

test("the queue-order route answers 200/400/404/409 (F20)", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `queue-order-route-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  const now = "2026-01-01T00:00:00.000Z";
  const project = { createdAt: now, id: "project-qo", name: "Route Project", updatedAt: now };
  const session = {
    approvalMode: "always_allow" as const,
    createdAt: now,
    id: "session-qo",
    projectId: project.id,
    title: "Route Session",
    updatedAt: now,
  };
  await writeFile(resolve(dataDir, "catalog.json"), `${JSON.stringify({ projects: [project], sessions: [session] }, null, 2)}\n`, "utf8");

  const api = createApiServer(testConfig(dataDir));
  context.after(async () => {
    await closeApiServer(api);
    await cleanupTempDir(dataDir, { label: "queue-order-route dataDir" });
  });
  await new Promise<void>((listening) => api.listen(0, "127.0.0.1", listening));
  const origin = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
  const headers = { authorization: "Bearer test-token", "content-type": "application/json" };

  // The startup chain ends with a recovery scan that dispatches every queued
  // run it finds (initializePlatformServices' final loop). Seeding before the
  // server reports healthy hands those rows to that scan — they leave for an
  // unreachable runner and turn failed, so every later assertion races the
  // scheduler. Waiting for health first keeps the seed after the scan: the
  // rows stay queued exactly as the desktop's drag PUT finds them.
  const probeHeaders = { authorization: "Bearer test-token" };
  for (let attempt = 0; ; attempt += 1) {
    const probe = await fetch(`${origin}/api/health`, { headers: probeHeaders });
    if (probe.status === 200) { await probe.body?.cancel(); break; }
    await probe.body?.cancel();
    if (attempt >= 100) throw new Error("api server never reported healthy");
    await new Promise((tick) => setTimeout(tick, 50));
  }

  // Seed the queue through the store's own file: two queued rows, orders 1
  // and 2 — the shape the drag PUT rewrites.
  const { SessionStore } = await import("./store.js");
  const store = new SessionStore(dataDir);
  await store.load();
  const settingsSnapshot = store.resolveRuntimeSettings(session.id).effective;
  const one = await store.createSessionRun({ prompt: "one", sessionId: session.id, settingsSnapshot });
  const two = await store.createSessionRun({ prompt: "two", sessionId: session.id, settingsSnapshot });
  void one;

  // 409: a list the queue does not match is refused as the typed conflict
  // the snap-back path reads. A fresh session's queue is empty, so any list
  // names a run the queue does not hold — a deterministic mismatch that
  // never races the server's own scheduler for a seeded row.
  const emptyQueue = await fetch(`${origin}/api/sessions/${session.id}/queue-order`, {
    body: JSON.stringify({ orderedRunIds: [two.id] }),
    headers,
    method: "PUT",
  });
  assert.equal(emptyQueue.status, 409, "a list the queue does not match answers 409");
  const refused = await emptyQueue.json() as { error?: string };
  assert.ok(
    typeof refused.error === "string" && refused.error.includes("only queued runs"),
    "the 409 names the queue-mismatch contract",
  );

  // 200: the committed drag writes the dragged order.
  const ok = await fetch(`${origin}/api/sessions/${session.id}/queue-order`, {
    body: JSON.stringify({ orderedRunIds: [two.id, one.id] }),
    headers,
    method: "PUT",
  });
  assert.equal(ok.status, 200, "a matched list answers 200");
  const answered = await ok.json() as Array<{ id: string; queueOrder: number }>;
  assert.deepEqual(
    answered.map((run) => [run.id, run.queueOrder]),
    [[two.id, 1], [one.id, 2]],
    "the answer is the queue in the dragged order, renumbered",
  );

  // 400: a body that is not the contract.
  const badBody = await fetch(`${origin}/api/sessions/${session.id}/queue-order`, {
    body: JSON.stringify({ orderedRunIds: "not-a-list" }),
    headers,
    method: "PUT",
  });
  assert.equal(badBody.status, 400, "a malformed body answers 400");
  const badIds = await fetch(`${origin}/api/sessions/${session.id}/queue-order`, {
    body: JSON.stringify({ orderedRunIds: [two.id, 42] }),
    headers,
    method: "PUT",
  });
  assert.equal(badIds.status, 400, "a non-string id answers 400");

  // 404: an unknown session.
  const missing = await fetch(`${origin}/api/sessions/no-such-session/queue-order`, {
    body: JSON.stringify({ orderedRunIds: [two.id] }),
    headers,
    method: "PUT",
  });
  assert.equal(missing.status, 404, "an unknown session answers 404");

  // 409: a list the queue does not match — the drag raced the scheduler.
  const raced = await fetch(`${origin}/api/sessions/${session.id}/queue-order`, {
    body: JSON.stringify({ orderedRunIds: [two.id] }),
    headers,
    method: "PUT",
  });
  assert.equal(raced.status, 409, "a list that misses a queued run answers 409");
  const racedBody = await raced.json() as { error?: string };
  assert.ok(
    typeof racedBody.error === "string" && racedBody.error.includes("only queued runs"),
    "the 409 names the queue-mismatch contract",
  );
});
