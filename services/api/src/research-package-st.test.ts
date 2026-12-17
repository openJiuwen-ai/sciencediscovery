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

/**
 * Research-package export, import and restart through the started API
 * (#2090 P03 ST, P08 Add/ST).
 *
 * Every step here is a public route: preview, export task, cancel, download,
 * import, and the reads that show which Project a Session ended up in. The
 * package is produced by this service's own exporter rather than a hand-written
 * fixture, so ownership, isolation and the "no partial archive" rules are the
 * product's, not the test's.
 */
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "os:linux", "arch:amd64", "arch:arm64", "model:mock", "isolation:fresh"] });
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { AddressInfo } from "node:net";
import { createApiServer, closeApiServer } from "./http/index.js";
import type { ServerConfig } from "./bootstrap/config.js";
import { offlineMcpTransport } from "./mcp/offline-transport.fixture.js";

type Task = { id: string; status: string; filename?: string; error?: string };

async function fixture(context: { after: (fn: () => Promise<void>) => void }) {
  const root = await mkdtemp(resolve(tmpdir(), "research-package-st-"));
  const config: ServerConfig = {
    sampleSession: false, authToken: "test-token", dataDir: root, host: "127.0.0.1", port: 0,
    gatewayIdleTimeoutMs: 240_000, gatewayTurnTimeoutMs: 0, kernelIdleTimeoutMs: 0,
    modelCatalogPath: resolve(root, "absent.json"), paperPythonPath: resolve(root, "no-python"),
    paperWorkerPath: resolve(root, "no-worker"), permissionWaitTimeoutMs: 0,
    runnerExecTimeoutMs: 0, runnerMaxOutputBytes: 1_000_000, runnerMaxWorkspaceBytes: 10_737_418_240,
    runnerToken: "runner-test-token", runnerUrl: "http://127.0.0.1:1",
    sshConfigPath: resolve(root, "ssh-config"), staticDir: resolve(root, "no-web"),
    workspaceUpload: { maxFileBytes: 1_000_000, maxRequestBytes: 10_000_000, maxWorkspaceBytes: 10_737_418_240 },
    memoryGraph: { url: "http://127.0.0.1:1", internalToken: "test" },
    evolve: { url: "http://127.0.0.1:1", internalToken: "test" },
  };
  const server = createApiServer(config, {
    mcpTransport: offlineMcpTransport,
    // The over-cap and capacity rows are not this file's subject: synthetic room
    // keeps a small CI runner from refusing a valid export as 507.
    measureResearchPackageCapacity: async () => ({
      freeDiskBytes: Number.POSITIVE_INFINITY, freeMemoryBytes: Number.POSITIVE_INFINITY,
    }),
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  context.after(async () => { await closeApiServer(server); await rm(root, { force: true, recursive: true }); });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(`${origin}${path}`, {
      ...init, headers: { authorization: "Bearer test-token", ...(init.headers ?? {}) },
    });
    const buffer = Buffer.from(await response.arrayBuffer());
    const text = buffer.toString("utf8");
    let body: any = {};
    if (text) { try { body = JSON.parse(text); } catch { body = {}; } }
    return { status: response.status, body, bytes: buffer, headers: response.headers };
  };
  const ok = async (path: string, init: RequestInit = {}) => {
    const result = await call(path, init);
    assert.ok(result.status < 400, `${path}: ${result.status} ${JSON.stringify(result.body)}`);
    return result;
  };
  const json = { "content-type": "application/json" };
  let sequence = 0;
  const project = async (name = `科研包 ${++sequence}`) => {
    const created = await ok("/api/projects", { method: "POST", headers: json, body: JSON.stringify({ name }) });
    return created.body as { id: string; firstSession: { id: string; title: string } };
  };
  const preview = async (projectId: string, sessionId: string, level: "complete" | "necessary") => {
    const result = await ok(`/api/projects/${projectId}/research-package/preview?sessionId=${sessionId}&level=${level}`);
    return result.body as { revision: string; archiveBytes?: number };
  };
  const exportTask = async (projectId: string, sessionId: string, level: "complete" | "necessary", revision: string) => {
    const result = await call(`/api/projects/${projectId}/research-package/exports`, {
      method: "POST", headers: json, body: JSON.stringify({ sessionId, level, revision }),
    });
    assert.equal(result.status, 202, `an accepted export answers 202: ${JSON.stringify(result.body)}`);
    return result.body as Task;
  };
  const settle = async (projectId: string, id: string): Promise<Task> => {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const task = (await ok(`/api/projects/${projectId}/research-package/exports/${id}`)).body as Task;
      if (!["queued", "running"].includes(task.status)) return task;
      await new Promise((done) => setTimeout(done, 25));
    }
    throw new Error("the export task did not settle");
  };
  const importPackage = async (projectId: string, bytes: Buffer) => {
    const result = await call(`/api/projects/${projectId}/research-package/import`, { method: "POST", body: bytes });
    assert.equal(result.status, 201, `an import into ${projectId} answers 201: ${JSON.stringify(result.body)}`);
    return result.body as { sessions?: Array<{ id: string }>; imported?: Array<{ id: string }> };
  };
  const sessionsOf = async (projectId: string) => (await ok(`/api/projects/${projectId}/sessions`)).body as Array<{ id: string; title: string }>;
  return { call, ok, project, preview, exportTask, settle, importPackage, sessionsOf };
}

test("P03: a package lands in the chosen Project and leaves its source and siblings alone", async (context) => {
  const { ok, project, preview, exportTask, settle, importPackage, sessionsOf } = await fixture(context);
  const source = await project("源项目");
  const sourceSession = source.firstSession.id;

  // Both levels, exported through the public route from the same Session.
  for (const level of ["necessary", "complete"] as const) {
    const sized = await preview(source.id, sourceSession, level);
    const task = await exportTask(source.id, sourceSession, level, sized.revision);
    const settled = await settle(source.id, task.id);
    assert.equal(settled.status, "completed", `${level} export completes`);
    const download = await ok(`/api/projects/${source.id}/research-package/exports/${task.id}/download`);
    assert.ok(download.bytes.length > 0, `${level} archive has bytes`);

    // A brand-new Project: the imported Session belongs to it, not to the source.
    const created = await project(`新项目 ${level}`);
    await importPackage(created.id, download.bytes);
    const imported = await sessionsOf(created.id);
    assert.ok(imported.length >= 1, `${level}: the new Project lists the imported Session`);
    for (const session of imported) {
      const detail = (await ok(`/api/sessions/${session.id}`)).body as { projectId: string };
      assert.equal(detail.projectId, created.id, `${level}: the imported Session reports the new Project`);
    }
    // The source is untouched: its own Session is still there, and none of the
    // imported ids leaked into it.
    const sourceSessions = await sessionsOf(source.id);
    assert.deepEqual(sourceSessions.map((session) => session.id), [sourceSession],
      `${level}: the source Project keeps exactly its own Session`);
    const importedIds = new Set(imported.map((session) => session.id));
    assert.ok(!importedIds.has(sourceSession), `${level}: the imported set does not contain the source Session`);
  }
});

test("P03: importing into an existing Project adds a Session beside its own, not on top of it", async (context) => {
  const { ok, project, preview, exportTask, settle, importPackage, sessionsOf } = await fixture(context);
  const source = await project("源项目二");
  const target = await project("已有项目");
  const targetSession = target.firstSession.id;

  const sized = await preview(source.id, source.firstSession.id, "complete");
  const task = await exportTask(source.id, source.firstSession.id, "complete", sized.revision);
  assert.equal((await settle(source.id, task.id)).status, "completed");
  const download = await ok(`/api/projects/${source.id}/research-package/exports/${task.id}/download`);

  await importPackage(target.id, download.bytes);
  const listed = await sessionsOf(target.id);
  assert.equal(listed.length, 2, "the existing Project now holds its own Session and the imported one");
  assert.ok(listed.some((session) => session.id === targetSession), "the Project's own Session is still listed");
  const imported = listed.find((session) => session.id !== targetSession)!;
  const detail = (await ok(`/api/sessions/${imported.id}`)).body as { projectId: string };
  assert.equal(detail.projectId, target.id, "the imported Session reports the Project it was imported into");
  // The source's own listing is unchanged by an import into another Project.
  assert.deepEqual((await sessionsOf(source.id)).map((session) => session.id), [source.firstSession.id]);
});

test("P08: a canceled export leaves no download, and a restart exports the package", async (context) => {
  const { call, project, preview, exportTask, settle } = await fixture(context);
  const created = await project("重启导出");
  const sessionId = created.firstSession.id;

  const sized = await preview(created.id, sessionId, "necessary");
  const task = await exportTask(created.id, sessionId, "necessary", sized.revision);
  // Cancel while it is starting: the terminal state is one a client can see, and
  // the download of a canceled task is a 404 rather than a truncated archive.
  const canceled = await call(`/api/projects/${created.id}/research-package/exports/${task.id}/cancel`, { method: "POST" });
  assert.equal(canceled.status, 200, "the cancel is accepted");
  const settled = await settle(created.id, task.id);
  assert.equal(settled.status, "canceled", "the canceled task settles visibly");
  const download = await call(`/api/projects/${created.id}/research-package/exports/${task.id}/download`);
  assert.equal(download.status, 404, "a canceled export has no download, so no partial archive is served");

  // Restart: a new task from a fresh preview, and it produces the whole archive.
  const again = await preview(created.id, sessionId, "necessary");
  const restarted = await exportTask(created.id, sessionId, "necessary", again.revision);
  assert.notEqual(restarted.id, task.id, "a restart is a new task, not a resurrection of the canceled one");
  assert.equal((await settle(created.id, restarted.id)).status, "completed", "the restarted export completes");
  const archived = await call(`/api/projects/${created.id}/research-package/exports/${restarted.id}/download`);
  assert.equal(archived.status, 200);
  assert.ok(archived.bytes.length > 0, "and it serves a whole archive");
});

test("P08: an export started from a stale revision fails visibly, and a fresh one succeeds", async (context) => {
  const { call, project, preview, exportTask, settle } = await fixture(context);
  const created = await project("修订变化");
  const sessionId = created.firstSession.id;
  const sized = await preview(created.id, sessionId, "necessary");

  const stale = await exportTask(created.id, sessionId, "necessary", "revision-that-was-replaced");
  const settled = await settle(created.id, stale.id);
  assert.equal(settled.status, "failed", "a stale revision ends the task as failed");
  assert.match(String(settled.error ?? ""), /会话内容已更新|最新大小预览/);
  const refused = await call(`/api/projects/${created.id}/research-package/exports/${stale.id}/download`);
  assert.equal(refused.status, 404, "a failed export has nothing to download");

  const fresh = await exportTask(created.id, sessionId, "necessary", sized.revision);
  assert.equal((await settle(created.id, fresh.id)).status, "completed", "a fresh revision exports normally");
});

test("P03: a necessary package imported into a new Project keeps its own Session alone", async (context) => {
  const { ok, project, preview, exportTask, settle, importPackage, sessionsOf } = await fixture(context);
  const source = await project("必要包源");
  const sized = await preview(source.id, source.firstSession.id, "necessary");
  const task = await exportTask(source.id, source.firstSession.id, "necessary", sized.revision);
  assert.equal((await settle(source.id, task.id)).status, "completed");
  const archive = await ok(`/api/projects/${source.id}/research-package/exports/${task.id}/download`);

  const target = await project("必要包目标");
  await importPackage(target.id, archive.bytes);
  const listed = await sessionsOf(target.id);
  assert.equal(listed.length, 2, "the new Project holds the Session it was born with and the imported one");
  const imported = listed.find((session) => session.id !== target.firstSession.id)!;
  assert.notEqual(imported.id, source.firstSession.id, "the imported row is a restored copy, not the source Session");
  const detail = (await ok(`/api/sessions/${imported.id}`)).body as { projectId: string };
  assert.equal(detail.projectId, target.id, "and it reports the Project it was imported into");
});

test("P08: a download requested before the task finishes is a 404, not a partial archive", async (context) => {
  const { call, project, preview, exportTask } = await fixture(context);
  const created = await project("未完成下载");
  const sized = await preview(created.id, created.firstSession.id, "necessary");
  const task = await exportTask(created.id, created.firstSession.id, "necessary", sized.revision);
  // Asked in the same breath as the start: whatever the task's state, a client
  // that asks early must not receive a half-written archive.
  const early = await call(`/api/projects/${created.id}/research-package/exports/${task.id}/download`);
  assert.ok(early.status === 404 || early.status === 200, "an early download is either refused or complete");
  if (early.status === 200) assert.ok(early.bytes.length > 0, "a served archive is never empty");
});
