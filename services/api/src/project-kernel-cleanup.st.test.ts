// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import { boundPort } from "../../../test/helpers/st-assertions.js";
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { Environment, PermissionEpoch, ScientificEnvironmentSetup } from "@sciencediscovery/schema";
import { RunnerClient } from "@sciencediscovery/executor";
import { createRunnerServer, EnvironmentStore, KernelManager } from "@sciencediscovery/runner/server";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { apiFixture, ownedHttp } from "./http.fixture.js";

const { test } = createTest(import.meta.url, { tags: ["category:st", "swarm:required", "os:linux", "arch:amd64", "arch:arm64", "sandbox:bubblewrap", "model:mock", "status:external"] });
// Tagged collection requires a static timeout. Allow 600s for a cold starter
// outside CI and keep the original 300s for real kernel execution and cleanup.
test("R2-HTTP-RUN-002 Project DELETE attempts every real persistent kernel cleanup despite health503 and logs a failed teardown", { timeout: 900_000 }, async context => {
  const provisioner = process.env.SCIENCE_AGENT_TEST_MICROMAMBA; assert.ok(provisioner, "provide actual pinned micromamba");
  const packageCacheDir = process.env.SCIENCE_AGENT_TEST_KERNEL_CACHE || undefined;
  const root = await mkdtemp(resolve(tmpdir(), "sd-project-kernel-st-")), token = "owned-project-kernel-runner";
  const config = { authToken: token, dataDir: root, host: "127.0.0.1", port: 0, sandboxProvider: "bubblewrap" as const, bwrapPath: "/usr/bin/bwrap",
    scientificEnvsEnabled: true, scientificAllowedChannels: ["conda-forge"], provisionerPath: provisioner, scientificKernelIdleMs: 0, execTimeoutMs: 30_000, maxOutputBytes: 1_000_000, maxWorkspaceBytes: 100_000_000, npuBrokerEnabled: false };
  const environmentsStore = new EnvironmentStore({
    root: resolve(root, "scientific-envs"), enabled: true, allowedChannels: config.scientificAllowedChannels,
    provisionerPath: provisioner, packageCacheDir, runnerVersion: "owned-kernel-cleanup-st",
  });
  try {
    await environmentsStore.initialize();
    await environmentsStore.setupManagedEnvironments();
    // A timed-out test must not start a server after its cleanup hooks have run.
    context.signal.throwIfAborted();
  } catch (error) {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
    throw error;
  }
  const kernels = new KernelManager({ ...config, idleTimeoutMs: 0 }, environmentsStore);
  // Public execution is now ephemeral-only. Seed genuine retained legacy
  // workers through the production manager, then exercise its real HTTP cleanup.
  const runner = createRunnerServer(config, environmentsStore, kernels);
  await new Promise<void>(done => runner.listen(0, "127.0.0.1", done));
  const runnerOrigin = `http://127.0.0.1:${boundPort(runner)}`, client = new RunnerClient(runnerOrigin, token), sessions: string[] = [];
  context.after(async () => {
    try {
      for (const sessionId of sessions) await client.teardownKernels(sessionId, "Owned ST cleanup", AbortSignal.timeout(10_000)).catch(() => undefined);
      await kernels.close();
    } finally {
      runner.closeAllConnections();
      await new Promise<void>(done => runner.close(() => done()));
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  // setupManagedEnvironments already awaited completion. Verify the HTTP view.
  const setup = await (await fetch(runnerOrigin + "/environment-setup", {
    headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000),
  })).json() as ScientificEnvironmentSetup;
  assert.equal(setup.state, "ready", JSON.stringify(setup));
  if (packageCacheDir) assert.equal(setup.networkPolicy, "offline-cache");
  const environments = await (await fetch(runnerOrigin + "/environments", { headers: { authorization: `Bearer ${token}` } })).json() as Environment[];
  const revision = environments.find(value => value.id === "starter-python")!.currentRevisionId;
  let failSession = "", stalledSession = "", healthCalls = 0; const teardowns: string[] = [];
  const proxy = await ownedHttp(async (request, response) => {
    if (request.url === "/health") { healthCalls++; response.writeHead(503, { "content-type": "application/json" }); response.end('{"error":"owned transient health outage"}'); return; }
    let bytes: Buffer | undefined;
    if (request.url === "/kernels/teardown" && request.method === "POST") {
      const chunks: Buffer[] = []; for await (const chunk of request) { chunks.push(Buffer.from(chunk)); } bytes = Buffer.concat(chunks);
      const input = JSON.parse(bytes.toString()); teardowns.push(input.sessionId);
      if (input.sessionId === failSession) { response.writeHead(503, { "content-type": "application/json" }); response.end('{"error":"owned teardown transport failure"}'); return; }
      if (input.sessionId === stalledSession) return;
    }
    const upstream = httpRequest(new URL(request.url!, runnerOrigin), { method: request.method, headers: request.headers }, actual => { response.writeHead(actual.statusCode!, actual.headers); actual.pipe(response); });
    upstream.on("error", error => { response.writeHead(502); response.end(String(error)); });
    if (bytes) upstream.end(bytes); else request.pipe(upstream);
  }); context.after(() => proxy.close());
  const api = await apiFixture(context, { runnerUrl: proxy.url, runnerToken: token });
  const project = async (name: string) => {
    const created = await api.json("/api/projects", { name }, "POST"); assert.equal(created.status, 201); const value = await created.json() as { id: string; firstSession: { id: string } };
    const second = await api.json(`/api/projects/${value.id}/sessions`, { title: name + " second" }, "POST"); assert.equal(second.status, 201, await second.clone().text());
    return { id: value.id, sessions: [value.firstSession.id, (await second.json() as { id: string }).id] };
  };
  const persistent = async (sessionId: string) => {
    sessions.push(sessionId);
    const workspace = resolve(root, "projects", "owned", "sessions", sessionId, "workspace"); await mkdir(workspace, { recursive: true });
    const epoch = await (await api.request(`/api/sessions/${sessionId}/permission-epoch`)).json() as PermissionEpoch;
    const request = { sessionId, agentId: "main", executionId: `kernel-${sessionId}`, language: "python" as const, kernelMode: "persistent" as const,
      workspaceRoot: workspace, environmentRevisionId: revision, permissionEpoch: epoch, kernelIdleTimeoutMs: 0, code: "owned_kernel_value = 73; print(owned_kernel_value)" };
    const started = await kernels.execute(request, context.signal); assert.equal(started.exitCode, 0); assert.equal(started.stdout, "73\n");
    const retained = await kernels.execute({ ...request, executionId: `retained-${sessionId}`, code: "print(owned_kernel_value + 1)" }, context.signal);
    assert.equal(retained.kernelId, started.kernelId); assert.equal(retained.stdout, "74\n");
  };
  const first = await project("Owned health outage project");
  for (const sessionId of first.sessions) await persistent(sessionId);
  assert.deepEqual((await client.listKernels()).map(value => value.sessionId).sort(), [...first.sessions].sort());
  assert.equal((await fetch(proxy.url + "/health")).status, 503);
  const deleted = await api.json(`/api/projects/${first.id}`, { confirmationId: first.id }, "DELETE"); assert.equal(deleted.status, 200, await deleted.clone().text());
  for (const sessionId of first.sessions) assert.equal((await api.request(`/api/sessions/${sessionId}`)).status, 404);
  assert.ok(first.sessions.every(sessionId => teardowns.includes(sessionId)), "Project deletion attempts each real kernel even though health is unavailable");
  assert.deepEqual(await client.listKernels(), []);
  const second = await project("Owned diagnosed cleanup failure"); for (const sessionId of second.sessions) await persistent(sessionId);
  failSession = second.sessions[0]!;
  assert.equal((await api.json(`/api/projects/${second.id}`, { confirmationId: second.id }, "DELETE")).status, 200);
  assert.ok(second.sessions.every(sessionId => teardowns.includes(sessionId)));
  assert.deepEqual((await client.listKernels()).map(value => value.sessionId), [failSession]);
  const log = await readFile(resolve(api.root, "logs", "run.log"), "utf8");
  assert.ok(log.split("\n").some(line => line.includes("event=session_kernel_teardown_failed") && line.includes(`sessionId=${failSession}`) && line.includes("errorMessage=")), log);
  for (const sessionId of second.sessions) assert.equal((await api.request(`/api/sessions/${sessionId}`)).status, 404);
  assert.ok(healthCalls > 0); failSession = "";

  const stalled = await project("Owned stalled cleanup");
  stalledSession = stalled.sessions[0]!;
  const stalledDelete = await api.request(`/api/projects/${stalled.id}`, {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ confirmationId: stalled.id }),
    signal: AbortSignal.timeout(12_000),
  });
  assert.equal(stalledDelete.status, 200);
  assert.ok(stalled.sessions.every(sessionId => teardowns.includes(sessionId)));
  assert.equal((await api.request(`/api/sessions/${stalledSession}`)).status, 404);
});
