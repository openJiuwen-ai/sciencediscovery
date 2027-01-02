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
import { resolve } from "node:path";

import { closeApiServer, createApiServer } from "./http/index.js";
import type { ServerConfig } from "./http/index.js";
import { selectSessionActiveRun, SessionStore } from "./store.js";
import { cleanupTempDir } from "./testing/temp-dir.js";

// The sidebar reads one project listing for every row's run state. These cases
// pin the join itself: the field is present, selection follows
// blocked > running > queued, and the route performs one batch read rather than
// asking session-runs once per Session (the N+1 #2167 asked to avoid).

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

test("the session list carries each session's active run without a per-row run read", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `session-list-active-run-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  const now = "2026-01-01T00:00:00.000Z";
  const project = { createdAt: now, id: "project-active-run", name: "Active run project", updatedAt: now };
  const sessions = ["blocked-and-running", "running-and-terminal", "idle"].map((id) => ({
    approvalMode: "always_allow" as const,
    createdAt: now,
    id,
    projectId: project.id,
    title: id,
    updatedAt: now,
  }));
  await writeFile(
    resolve(dataDir, "catalog.json"),
    `${JSON.stringify({ projects: [project], sessions }, null, 2)}\n`,
    "utf8",
  );

  // Seed before the API loads: the store builds its active-run index once at
  // load, so the listing below is a map lookup rather than N run reads. The
  // statuses are not `queued`, which the startup recovery scan would dispatch.
  const store = new SessionStore(dataDir);
  await store.load();
  const settingsSnapshot = store.resolveRuntimeSettings(sessions[0]!.id).effective;
  const addRun = async (sessionId: string, prompt: string) =>
    await store.createSessionRun({ prompt, sessionId, settingsSnapshot });
  const running = await addRun(sessions[0]!.id, "running");
  await store.updateSessionRunStatus(sessions[0]!.id, running.id, "running", { startedAt: now });
  const blocked = await addRun(sessions[0]!.id, "blocked");
  await store.updateSessionRunStatus(sessions[0]!.id, blocked.id, "blocked", {
    blockedReason: { kind: "permission", requestId: "request-1" },
  });
  // A terminal run is history, never the row's active mark.
  const terminal = await addRun(sessions[1]!.id, "finished");
  await store.updateSessionRunStatus(sessions[1]!.id, terminal.id, "completed", { finishedAt: now });
  const stillRunning = await addRun(sessions[1]!.id, "still running");
  await store.updateSessionRunStatus(sessions[1]!.id, stillRunning.id, "running", { startedAt: now });
  await store.appendSessionRunEvent(terminal.sessionId, terminal.id, { type: "turn.continued" });
  // Read-only evidence Sessions are skipped by the boot run-recovery pass, so
  // the active rows seeded above keep the statuses this case asserts on. Flip
  // them only after the runs exist: a read-only Session cannot create one.
  await store.setResearchSnapshots(sessions.map((session) => ({
    sessionId: session.id,
    snapshot: {
      createdAt: now,
      operationId: `operation-${session.id}`,
      packageChecksum: `checksum-${session.id}`,
      role: "imported_snapshot" as const,
      sessionIds: [session.id],
      state: "ready" as const,
    },
  })));
  // The index is built at load and every run write above has maintained it.
  const indexed = await store.listActiveSessionRuns(sessions.map((session) => session.id));
  assert.deepEqual(indexed.get(sessions[0]!.id), { id: blocked.id, status: "blocked" });
  assert.deepEqual(indexed.get(sessions[1]!.id), { id: stillRunning.id, status: "running" });
  assert.equal(indexed.has(sessions[2]!.id), false);

  const originalJoin = SessionStore.prototype.listActiveSessionRuns;
  let joins = 0;
  SessionStore.prototype.listActiveSessionRuns = async function (this: SessionStore, sessionIds: readonly string[]) {
    joins += 1;
    return await originalJoin.call(this, sessionIds);
  };
  const storePrototype = SessionStore.prototype as unknown as {
    readArray<T>(path: string): Promise<T[]>;
  };
  const originalReadArray = storePrototype.readArray;
  let runFileReads = 0;
  storePrototype.readArray = async function <T>(this: SessionStore, path: string): Promise<T[]> {
    if (path.includes("session-runs")) runFileReads += 1;
    return await originalReadArray.call(this, path) as T[];
  };
  context.after(() => {
    SessionStore.prototype.listActiveSessionRuns = originalJoin;
    storePrototype.readArray = originalReadArray;
  });

  const api = createApiServer(testConfig(dataDir));
  context.after(async () => {
    await closeApiServer(api);
    await cleanupTempDir(dataDir, { label: "session-list-active-run dataDir" });
  });
  await new Promise<void>((listening) => api.listen(0, "127.0.0.1", listening));
  const origin = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
  const headers = { authorization: "Bearer test-token" };

  for (let attempt = 0; ; attempt += 1) {
    const probe = await fetch(`${origin}/api/health`, { headers });
    await probe.body?.cancel();
    if (probe.status === 200) break;
    if (attempt >= 100) throw new Error("api server never reported healthy");
    await new Promise((tick) => setTimeout(tick, 50));
  }
  // The store's startup index build is allowed to read the runs files once; the
  // listing request below must not.
  runFileReads = 0;

  const response = await fetch(`${origin}/api/projects/${project.id}/sessions?state=all`, { headers });
  assert.equal(response.status, 200);
  assert.equal(runFileReads, 0, "the listing read a session-runs file instead of using the store's index");
  const listed = await response.json() as Array<{ activeRun?: { id: string; status: string }; id: string }>;
  const byId = new Map(listed.map((session) => [session.id, session]));

  assert.deepEqual(byId.get(sessions[0]!.id)?.activeRun, { id: blocked.id, status: "blocked" });
  assert.deepEqual(byId.get(sessions[1]!.id)?.activeRun, { id: stillRunning.id, status: "running" });
  assert.equal(byId.get(sessions[2]!.id)?.activeRun, undefined, "a Session with no run carries no icon data");
  assert.equal(joins, 1, "the listing must join run state once, not read it per Session");

  // A sidebar watcher asks for status transitions only. A finished run answers
  // with its terminal status immediately and does not replay the turn's event
  // history — the point of the `statusOnly` flag on the existing events route.
  const statusStream = await fetch(
    `${origin}/api/sessions/${terminal.sessionId}/runs/${terminal.id}/events?after=0&statusOnly=1`,
    { headers: { ...headers, accept: "text/event-stream" } },
  );
  assert.equal(statusStream.status, 200);
  const body = await statusStream.text();
  const frames = body.split("\n\n").filter((frame) => frame.trim() !== "");
  assert.equal(frames.length, 1, "a status-only subscription replayed the run's execution history");
  const event = JSON.parse(frames[0]!.replace(/^data: /u, "")) as { status?: string; type?: string };
  assert.equal(event.type, "run.status");
  assert.equal(event.status, "completed");
  assert.doesNotMatch(body, /turn\.continued/u);
});

test("one Session's active-run priority is blocked > running > queued", () => {
  const run = (id: string, status: "blocked" | "queued" | "running" | "completed") => ({ id, status } as never);
  assert.deepEqual(
    selectSessionActiveRun([run("queued", "queued"), run("running", "running"), run("blocked", "blocked")]),
    { id: "blocked", status: "blocked" },
  );
  assert.deepEqual(
    selectSessionActiveRun([run("queued", "queued"), run("running", "running"), run("done", "completed")]),
    { id: "running", status: "running" },
  );
  assert.deepEqual(
    selectSessionActiveRun([run("done", "completed"), run("queued", "queued")]),
    { id: "queued", status: "queued" },
  );
});

test("a terminal run reveals the queued run behind it in the active-run index", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `active-run-index-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  const now = "2026-01-01T00:00:00.000Z";
  const project = { createdAt: now, id: "project-index", name: "Index project", updatedAt: now };
  const session = {
    approvalMode: "always_allow" as const,
    createdAt: now,
    id: "session-index",
    projectId: project.id,
    title: "Index session",
    updatedAt: now,
  };
  await writeFile(
    resolve(dataDir, "catalog.json"),
    `${JSON.stringify({ projects: [project], sessions: [session] }, null, 2)}\n`,
    "utf8",
  );
  context.after(async () => {
    await cleanupTempDir(dataDir, { label: "active-run-index dataDir" });
  });

  const store = new SessionStore(dataDir);
  await store.load();
  const settingsSnapshot = store.resolveRuntimeSettings(session.id).effective;
  const addRun = async (prompt: string) => await store.createSessionRun({ prompt, sessionId: session.id, settingsSnapshot });
  const selected = async () => (await store.listActiveSessionRuns([session.id])).get(session.id);

  const running = await addRun("running");
  await store.updateSessionRunStatus(session.id, running.id, "running", { startedAt: now });
  // A second message waits behind the executing turn.
  const queued = await addRun("queued");
  assert.deepEqual(await selected(), { id: running.id, status: "running" });

  const blocked = await addRun("blocked");
  await store.updateSessionRunStatus(session.id, blocked.id, "blocked", {
    blockedReason: { kind: "permission", requestId: "request-1" },
  });
  assert.deepEqual(await selected(), { id: blocked.id, status: "blocked" }, "blocked outranks the others");

  await store.updateSessionRunStatus(session.id, blocked.id, "completed", { finishedAt: now });
  assert.deepEqual(await selected(), { id: running.id, status: "running" }, "the running turn is still there");

  // The regression: finishing the indexed run must expose the queued run, not
  // empty the Session's entry until the next list read.
  await store.updateSessionRunStatus(session.id, running.id, "completed", { finishedAt: now });
  assert.deepEqual(await selected(), { id: queued.id, status: "queued" }, "the queued run behind the finished turn was lost");

  await store.updateSessionRunStatus(session.id, queued.id, "running", { startedAt: now });
  assert.deepEqual(await selected(), { id: queued.id, status: "running" });
});
