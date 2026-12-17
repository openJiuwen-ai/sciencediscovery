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
 * Idea Tree settings and control through the started API and a local sidecar
 * stand-in (#2090 I01, I05, I06).
 *
 * The API is booted for real: `createApiServer` over a temporary data
 * directory, authenticated HTTP on a loopback port, and the evolve sidecar it
 * talks to is a local server this file owns. That sidecar records every
 * `/idea-tree/research/command` payload and answers the views a research would,
 * so what is asserted is what the product sends and shows, not a unit's idea
 * of it.
 */
import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "os:linux", "arch:amd64", "arch:arm64", "model:mock", "isolation:fresh"] });
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createApiServer, closeApiServer } from "../http/index.js";
import type { ServerConfig } from "../bootstrap/config.js";
import { offlineMcpTransport } from "../mcp/offline-transport.fixture.js";

type Command = Record<string, any>;

/** The sidecar stand-in: it records what the product sent and answers with the
 *  views a research would answer with. Every knob is set per test. */
function sidecar() {
  const commands: Command[] = [];
  const views = new Map<string, any>();
  let healthy = true;
  let nextRefusal: { status: number; detail: string } | undefined;
  let commandsFail: number | undefined;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    if (request.url === "/health") {
      response.writeHead(healthy ? 200 : 503, { "content-type": "application/json" });
      response.end(JSON.stringify(healthy ? { status: "healthy" } : {}));
      return;
    }
    if (request.url?.startsWith("/runs/")) { response.writeHead(200); response.end("{}"); return; }
    if (request.url !== "/idea-tree/research/command") { response.writeHead(404); response.end("{}"); return; }
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) as Command : {};
    commands.push(body);
    if (commandsFail !== undefined) {
      // The connection answered but the command itself failed: the shape of a
      // lost answer, which the client reads back rather than treating as a verdict.
      const status = commandsFail;
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify({ detail: "sidecar command failed" }));
      return;
    }
    if (body.operation === "get") {
      const view = views.get(String(body.researchId));
      response.writeHead(view ? 200 : 404, { "content-type": "application/json" });
      response.end(JSON.stringify(view ?? { detail: "unknown research" }));
      return;
    }
    if (nextRefusal) {
      const refusal = nextRefusal;
      nextRefusal = undefined;
      response.writeHead(refusal.status, { "content-type": "application/json" });
      response.end(JSON.stringify({ detail: refusal.detail }));
      return;
    }
    if (!healthy) {
      // The connection answered, so the command may have taken effect: a 5xx is
      // the "answer lost" shape the client reads back.
      response.writeHead(503, { "content-type": "application/json" });
      response.end(JSON.stringify({ detail: "sidecar down" }));
      return;
    }
    if (body.operation === "list") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ items: [...views.values()] }));
      return;
    }
    if (body.operation === "defaults") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({}));
      return;
    }
    const researchId = String(body.researchId);
    const previous = views.get(researchId)?.research;
    const status = body.operation === "pause" ? "paused"
      : body.operation === "end" ? "stopped"
        : "running";
    const view = {
      research: {
        id: researchId,
        status,
        round: (previous?.round ?? 0) + (body.operation === "continue" ? 1 : 0),
        tokens: previous?.tokens ?? 0,
        modelId: String(body.modelId ?? previous?.modelId ?? "model-1"),
      },
    };
    views.set(researchId, view);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(view));
  });
  return {
    commands,
    views,
    server,
    failNext: (status: number, detail: string) => { nextRefusal = { status, detail }; },
    setHealthy: (value: boolean) => { healthy = value; },
    failCommands: (status: number) => { commandsFail = status; },
    recover: () => { commandsFail = undefined; },
    created: () => commands.filter((command) => command.operation === "create"),
  };
}

async function fixture(context: { after: (fn: () => Promise<void>) => void }) {
  const root = await mkdtemp(resolve(tmpdir(), "idea-tree-st-"));
  const stub = sidecar();
  await new Promise<void>((done) => stub.server.listen(0, "127.0.0.1", done));
  const sidecarOrigin = `http://127.0.0.1:${(stub.server.address() as AddressInfo).port}`;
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
    evolve: { url: sidecarOrigin, internalToken: "test" },
  };
  const server = createApiServer(config, { mcpTransport: offlineMcpTransport });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  context.after(async () => {
    await closeApiServer(server);
    await new Promise<void>((done) => stub.server.close(() => done()));
    await rm(root, { force: true, recursive: true });
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(`${origin}${path}`, {
      ...init, headers: { authorization: "Bearer test-token", ...(init.headers ?? {}) },
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) as Record<string, any> : {} };
  };
  const ok = async (path: string, init: RequestInit = {}) => {
    const result = await call(path, init);
    assert.ok(result.status < 400, `${path}: ${result.status} ${JSON.stringify(result.body)}`);
    return result.body as any;
  };
  const json = { "content-type": "application/json" };
  const project = async () => await ok("/api/projects", {
    method: "POST", headers: json, body: JSON.stringify({ name: "研究思路树" }),
  }) as { id: string; firstSession: { id: string } };
  // A research needs a model with a token before it may be created.
  await ok("/api/models", {
    method: "POST", headers: json,
    body: JSON.stringify({ name: "Stub", baseUrl: "http://127.0.0.1:1/v1", model: "stub-model", apiToken: "stub-token" }),
  });
  return { call, ok, project, stub };
}

async function research(ok: (path: string, init?: RequestInit) => Promise<any>, sessionId: string, operation: string, extra: Record<string, unknown> = {}) {
  return await ok(`/api/sessions/${sessionId}/idea-tree/research`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ operation, ...extra }),
  });
}

test("I01: the engine receives the effective settings, and only an edited field is pinned", async (context) => {
  const { ok, project, stub } = await fixture(context);
  const created = await project();
  const sessionId = created.firstSession.id;

  // The deployment defaults, changed through the settings route.
  await ok("/api/settings/idea-tree", {
    method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify({ maxDepth: 4, explorationIntensity: "deep" }),
  });
  await research(ok, sessionId, "create", { content: "/idea-tree 研究主题" });
  const first = stub.created().at(-1)!;
  assert.equal(first.settings.maxDepth, 4, "a research is created with the deployment depth");
  assert.equal(first.settings.explorationIntensity, "deep", "and the deployment intensity");
  const settings = (await ok("/api/settings/idea-tree")).settings ?? (await ok("/api/settings/idea-tree"));
  assert.equal(first.settings.maxNodes, settings.maxNodes, "the fields nobody edited still come from the deployment");

  // A Session override: only the field it names is pinned.
  const session = await ok(`/api/projects/${created.id}/sessions`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "覆盖会话", settingsOverrides: { ideaTreeOverride: { maxDepth: 9 } } }),
  }) as { id: string };
  await research(ok, session.id, "create", { content: "/idea-tree 覆盖主题" });
  const pinned = stub.created().at(-1)!;
  assert.equal(pinned.settings.maxDepth, 9, "the Session's own depth wins");
  assert.equal(pinned.settings.explorationIntensity, "deep",
    "the field the Session did not edit keeps the deployment value");

  // Reset releases the pin: the same Session inherits the deployment value again.
  await ok(`/api/sessions/${session.id}`, {
    method: "PATCH", headers: { "content-type": "application/json" },
    body: JSON.stringify({ ideaTreeOverride: null }),
  });
  await research(ok, session.id, "create", { content: "/idea-tree 重置主题" });
  const reset = stub.created().at(-1)!;
  assert.equal(reset.settings.maxDepth, 4, "after a reset the deployment depth is effective again");
});

test("I05: start, pause, continue and end move through the public API, and a refusal can be retried", async (context) => {
  const { call, ok, project, stub } = await fixture(context);
  const created = await project();
  const sessionId = created.firstSession.id;

  const started = await research(ok, sessionId, "create", { content: "/idea-tree 状态转移" });
  assert.equal(started.research.status, "running", "a created research is running");
  const researchId = started.research.id as string;

  const paused = await research(ok, sessionId, "pause", { researchId });
  assert.equal(paused.research.status, "paused", "pause is answered with the paused view");

  const resumed = await research(ok, sessionId, "continue", { researchId });
  assert.equal(resumed.research.status, "running", "continue resumes it");
  assert.equal(resumed.research.round, paused.research.round + 1,
    "the read-back moves past the state the command found, so a resume that ended where it started is still reported");

  const ended = await research(ok, sessionId, "end", { researchId });
  assert.equal(ended.research.status, "stopped", "end reaches a terminal state");

  // A create the engine refuses is a visible failure with the engine's own
  // status, and the retry after the engine accepts succeeds.
  stub.failNext(409, "A research is already running in this Session");
  const refused = await call(`/api/sessions/${sessionId}/idea-tree/research`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ operation: "create", content: "/idea-tree 重复" }),
  });
  assert.equal(refused.status, 409, "the engine's 409 reaches the client instead of a flat 400");
  assert.equal(refused.body.code, undefined, "a refusal that carries no numbers adds no code");
  assert.match(String(refused.body.message ?? refused.body.error ?? ""), /already running/);
  const retried = await research(ok, sessionId, "create", { content: "/idea-tree 重复" });
  assert.equal(retried.research.status, "running", "the retry after the refusal is accepted");

  // The spent-round refusal is the one whose numbers the panel cannot derive
  // from the message alone: the route answers the engine's own 409 with a stable
  // code and {round, maxRounds}, taken from the state the refusal was decided on.
  const spentId = retried.research.id as string;
  stub.views.set(spentId, {
    research: { id: spentId, status: "interrupted", round: 3, batch: [], tokens: 0, settings: { maxRounds: 3 } },
  });
  stub.failNext(409, "Research has spent its round budget (3 of 3 rounds) with no pending batch; start a new research");
  const spent = await call(`/api/sessions/${sessionId}/idea-tree/research`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ operation: "continue", researchId: spentId }),
  });
  assert.equal(spent.status, 409, "the spent-round refusal keeps the engine's status");
  assert.equal(spent.body.code, "IDEA_RESEARCH_ROUND_BUDGET_SPENT", "a client can switch on the refusal");
  assert.deepEqual(spent.body.details, { round: 3, maxRounds: 3 }, "the numbers the panel explains survive the route");
  assert.match(String(spent.body.error ?? ""), /spent its round budget/, "the engine's own sentence is preserved");
});

test("I05: a research whose budget is spent cannot be resumed", async (context) => {
  const { call, ok, project, stub } = await fixture(context);
  const created = await project();
  const sessionId = created.firstSession.id;
  const started = await research(ok, sessionId, "create", { content: "/idea-tree 预算" });
  const researchId = started.research.id as string;
  // The engine reports the terminal budget state; continue must refuse it
  // before sending anything, because the same ceiling would stop the next run.
  stub.views.set(researchId, {
    research: { id: researchId, status: "budget_exhausted", round: 3, tokens: 1000, modelId: "stub-model" },
  });
  const before = stub.commands.length;
  const refused = await call(`/api/sessions/${sessionId}/idea-tree/research`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ operation: "continue", researchId }),
  });
  assert.equal(refused.status, 400, "an API-side guard is a validation error, not an engine refusal");
  assert.match(String(refused.body.message ?? refused.body.error ?? ""), /exhausted its token budget/);
  assert.equal(stub.commands.length - before, 1, "only the read that found the spent budget was sent; nothing was resumed");
  assert.equal(stub.commands.at(-1)!.operation, "get");
});

test("I06: a sidecar outage keeps the credential and a later retry recovers", async (context) => {
  const { call, ok, project, stub } = await fixture(context);
  const created = await project();
  const sessionId = created.firstSession.id;

  // The command is sent but the answer is lost (5xx), and the read-back cannot
  // reach the engine either: the run may have started, so the credential stays
  // and the caller is told which research to watch.
  stub.failCommands(503);
  const lost = await call(`/api/sessions/${sessionId}/idea-tree/research`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ operation: "create", content: "/idea-tree 断线" }),
  });
  assert.equal(lost.status, 400);
  assert.match(String(lost.body.message ?? lost.body.error ?? ""), /credential was kept/i);

  // Nothing was created while the sidecar was down, so the recovery path is a
  // plain retry once it answers again.
  stub.recover();
  const recovered = await research(ok, sessionId, "create", { content: "/idea-tree 断线" });
  assert.equal(recovered.research.status, "running", "a retry after the outage starts the research");

  // The visible list still answers after the recovery: the reader sees the
  // research they started rather than an error about the outage.
  const listed = await ok(`/api/sessions/${sessionId}/idea-tree/research?operation=list`);
  assert.ok(Array.isArray(listed.items));
});

test("I01: changing the deployment after a Session pinned a field leaves the pin alone", async (context) => {
  const { ok, project, stub } = await fixture(context);
  const created = await project();
  await ok("/api/settings/idea-tree", {
    method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify({ maxDepth: 4, explorationIntensity: "deep" }),
  });
  const pinned = await ok(`/api/projects/${created.id}/sessions`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "固定会话", settingsOverrides: { ideaTreeOverride: { maxDepth: 9 } } }),
  }) as { id: string };
  await research(ok, pinned.id, "create", { content: "/idea-tree 固定" });
  assert.equal(stub.created().at(-1)!.settings.maxDepth, 9);

  // The deployment moves on: the pinned field stays where the Session put it,
  // and the fields it never pinned follow the new deployment values.
  await ok("/api/settings/idea-tree", {
    method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify({ maxDepth: 6, explorationIntensity: "quick" }),
  });
  await research(ok, pinned.id, "create", { content: "/idea-tree 固定二" });
  const after = stub.created().at(-1)!;
  assert.equal(after.settings.maxDepth, 9, "the pinned depth is not moved by the deployment write");
  assert.equal(after.settings.explorationIntensity, "quick",
    "the unpinned field follows the deployment");
});

test("I05: end is a control of its own and reaches a terminal state", async (context) => {
  const { ok, project, stub } = await fixture(context);
  const created = await project();
  const started = await research(ok, created.firstSession.id, "create", { content: "/idea-tree 结束" });
  const ended = await research(ok, created.firstSession.id, "end", { researchId: started.research.id });
  assert.equal(ended.research.status, "stopped");
  assert.equal(stub.commands.at(-1)!.operation, "end", "the control that was asked for is what reached the engine");
});

test("I06: an answered refusal gives the credential back, so the Session can start again", async (context) => {
  const { call, ok, project, stub } = await fixture(context);
  const created = await project();
  const sessionId = created.firstSession.id;
  stub.failNext(400, "This goal is not accepted by the engine");
  const refused = await call(`/api/sessions/${sessionId}/idea-tree/research`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ operation: "create", content: "/idea-tree 拒绝" }),
  });
  assert.equal(refused.status, 400);
  assert.match(String(refused.body.message ?? refused.body.error ?? ""), /not accepted by the engine/);
  // The refusal is a verdict, not a lost answer: the grant is returned, so a
  // corrected request goes out at once rather than being held by a stuck one.
  const retried = await research(ok, sessionId, "create", { content: "/idea-tree 拒绝" });
  assert.equal(retried.research.status, "running");
});
