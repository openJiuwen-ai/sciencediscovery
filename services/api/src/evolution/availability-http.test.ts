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
import { mkdtemp, rm } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApiServer, closeApiServer } from "../http/index.js";
import { loadServerConfig, repositoryRoot } from "../bootstrap/config.js";
import { createPlatformServices } from "../bootstrap/platform.js";
import { EvolutionStore } from "./store.js";
import type { EvolveGoal } from "@sciencediscovery/schema";

/** The minimum a restored run needs; the goal's detail does not matter here. */
function restoredGoal(): EvolveGoal {
  return { algorithm: "puct", schemaVersion: 2, statement: "restored search" } as unknown as EvolveGoal;
}

test("public status/init require API auth; uninitialized Tasks/API paths refuse with no sidecar transport", async () => {
  const data = await mkdtemp(join(tmpdir(), "evolve-api-test-"));
  // What a research-package restore leaves behind: a run record on disk for a
  // session that has never talked to the Evolve service.
  const restored = new EvolutionStore(data);
  await restored.initialize();
  await restored.createRun({ createdAt: "2026-11-12T00:00:00.000Z", goal: restoredGoal(), id: "restored-run", sessionId: "imported" });
  await restored.patchRun("restored-run", { status: "succeeded" });
  const original = globalThis.fetch; let origin = ""; let sidecarRequests = 0;
  globalThis.fetch = async (url, init) => {
    if (origin && String(url).startsWith(origin + "/")) return original(url, init);
    sidecarRequests++; throw new Error("Unexpected outbound fixture request");
  };
  const config = loadServerConfig({ SCIENCE_AGENT_AUTH_TOKEN: "synthetic-access", SCIENCE_AGENT_RUNNER_TOKEN: "synthetic-runner", SCIENCE_AGENT_DATA_DIR: data,
    SCIENCE_AGENT_MEMORY_GRAPH_AVAILABLE: "0", SCIENCE_AGENT_PORT: "0" });
  const server = createApiServer(config);
  try {
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    for (const path of ["status", "init"]) assert.equal((await fetch(`${origin}/api/evolve/${path}`, { method: path === "init" ? "POST" : "GET" })).status, 401);
    const headers = { authorization: "Bearer synthetic-access" };
    // The body also reports the isolation backend, which is a property of this
    // host rather than of the uninitialized service — so the assertion pins
    // the availability fields and only insists that the backend is one of the
    // values the client understands.
    const availability = (body: { canInitialize?: unknown; state?: unknown }) => ({
      canInitialize: body.canInitialize,
      state: body.state,
    });
    const backends: unknown[] = [null, "bwrap", "seatbelt", "direct"];
    const status = await fetch(`${origin}/api/evolve/status`, { headers });
    const statusBody = await status.json() as {
      canInitialize?: unknown; sandbox?: unknown; state?: unknown;
    };
    assert.deepEqual(availability(statusBody), { state: "not_initialized", canInitialize: false });
    assert.ok(backends.includes(statusBody.sandbox),
      `the status did not name a sandbox backend: ${String(statusBody.sandbox)}`);
    const initBody = await (await fetch(`${origin}/api/evolve/init`, { headers, method: "POST" })).json() as {
      canInitialize?: unknown; state?: unknown;
    };
    assert.deepEqual(availability(initBody), { state: "not_initialized", canInitialize: false });
    assert.equal((await fetch(`${origin}/api/settings/idea-tree`, { headers })).status, 200);
    const before = sidecarRequests;
    // The read route is exempted for the reason it exists: serving the run a
    // restore wrote to disk. A session with no runs still answers empty rather
    // than 503, and neither read reaches the sidecar.
    const emptyRuns = await fetch(`${origin}/api/evolve/runs?sessionId=absent`, { headers });
    assert.equal(emptyRuns.status, 200);
    assert.deepEqual(await emptyRuns.json(), []);
    const savedRuns = await fetch(`${origin}/api/evolve/runs?sessionId=imported`, { headers });
    assert.equal(savedRuns.status, 200);
    const runs = await savedRuns.json() as Array<{ id: string; sessionId: string; status: string }>;
    assert.deepEqual(runs.map((run) => [run.id, run.sessionId, run.status]), [["restored-run", "imported", "succeeded"]],
      "the restored run is served while the service is not initialized");
    const savedEvents = await fetch(`${origin}/api/evolve/runs/restored-run/events`, { headers });
    assert.equal(savedEvents.status, 200);
    for (const path of ["/api/evolve/runs/fake/stop", "/api/sessions/fake/idea-tree/research", "/api/sessions/fake/idea-tree/graph"]) {
      const response = await fetch(origin + path, { headers });
      assert.equal(response.status, 503); assert.match(await response.text(), /not initialized/);
    }
    assert.equal(sidecarRequests, before);
  } finally { await closeApiServer(server); globalThis.fetch = original; await rm(data, { recursive: true, force: true }); }
});
test("unready Evolve draft returns 503 before session/model work with no model call or usage side effect", async () => {
  const data = await mkdtemp(join(tmpdir(), "evolve-draft-unready-"));
  let modelCalls = 0;
  const provider = createHttpServer((request, response) => {
    request.resume();
    modelCalls++;
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      choices: [{ message: { role: "assistant", content: JSON.stringify({ baseline: { weight: 1 }, editable: ["weight"] }) } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }));
  });
  await new Promise<void>(done => provider.listen(0, "127.0.0.1", done));
  const providerOrigin = `http://127.0.0.1:${(provider.address() as { port: number }).port}`;
  const config = loadServerConfig({
    SCIENCE_AGENT_AUTH_TOKEN: "synthetic-access",
    SCIENCE_AGENT_RUNNER_TOKEN: "synthetic-runner",
    SCIENCE_AGENT_DATA_DIR: data,
    SCIENCE_AGENT_MEMORY_GRAPH_AVAILABLE: "0",
    SCIENCE_AGENT_PORT: "0",
  });
  const server = createApiServer(config);
  try {
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const headers = { authorization: "Bearer synthetic-access", "content-type": "application/json" };
    const modelResponse = await fetch(`${origin}/api/models`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        apiToken: "synthetic-model-token",
        baseUrl: `${providerOrigin}/v1`,
        model: "fixture",
        name: "Unready draft fixture model",
      }),
    });
    assert.equal(modelResponse.status, 201);
    const model = await modelResponse.json() as { id: string };
    const projectResponse = await fetch(`${origin}/api/projects`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Unready Evolve draft" }),
    });
    assert.equal(projectResponse.status, 201);
    const project = await projectResponse.json() as { id: string };
    const sessionResponse = await fetch(`${origin}/api/projects/${project.id}/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "Unready Evolve draft", modelId: model.id }),
    });
    assert.equal(sessionResponse.status, 201);
    const session = await sessionResponse.json() as { id: string };

    const draft = await fetch(`${origin}/api/sessions/${session.id}/evolve/draft`, {
      method: "POST",
      headers,
      body: JSON.stringify({ task: "Tune the policy" }),
    });
    assert.equal(draft.status, 503);
    assert.match(await draft.text(), /not initialized/);
    assert.equal(modelCalls, 0, "the unready draft route must not call the model provider");

    const usageResponse = await fetch(`${origin}/api/sessions/${session.id}/usage`, {
      headers: { authorization: "Bearer synthetic-access" },
    });
    assert.equal(usageResponse.status, 200);
    const usage = await usageResponse.json() as { invocations: unknown[] };
    assert.deepEqual(usage.invocations, [], "the unready draft route must not record draft usage");
  } finally {
    await closeApiServer(server);
    await new Promise<void>(done => {
      provider.close(() => done());
      provider.closeAllConnections();
    });
    await rm(data, { recursive: true, force: true });
  }
});
test("native Evolve/research tools are absent until the launcher reports authenticated readiness", async () => {
  const data = await mkdtemp(join(tmpdir(), "evolve-native-test-")); const original = globalThis.fetch;
  let ready = false;
  globalThis.fetch = async () => Response.json({ state: ready ? "ready" : "not_initialized", canInitialize: true,
    ...(ready ? { connection: { url: "http://owned.invalid", internalToken: "synthetic-owned" } } : {}) });
  const config = loadServerConfig({ SCIENCE_AGENT_AUTH_TOKEN: "synthetic", SCIENCE_AGENT_RUNNER_TOKEN: "synthetic", SCIENCE_AGENT_DATA_DIR: data,
    SCIENCE_AGENT_EVOLVE_CONTROL_URL: "http://launcher.invalid", SCIENCE_AGENT_EVOLVE_CONTROL_TOKEN: "synthetic-control" });
  const platform = createPlatformServices(config, repositoryRoot, {});
  try {
    await platform.evolveAvailability.refresh();
    assert.equal(platform.evolveRuntimeFactory({} as never), undefined);
    ready = true; await platform.evolveAvailability.refresh();
    const runtime = platform.evolveRuntimeFactory({} as never)!;
    assert(runtime.createEvolveRun);
    ready = false;
    await assert.rejects(runtime.createEvolveRun({} as never), /not initialized/); await platform.evolveAvailability.refresh();
    assert.equal(platform.evolveRuntimeFactory({} as never), undefined);
  } finally { platform.ideaResearch.close(); globalThis.fetch = original; await rm(data, { recursive: true, force: true }); }
});
