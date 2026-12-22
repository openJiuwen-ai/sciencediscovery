// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";

import type { EvolveGoal } from "@sciencediscovery/schema";

import type { ServerConfig } from "./bootstrap/config.js";
import { closeApiServer, createApiServer } from "./http/index.js";
import { EvolutionStore } from "./evolution/store.js";
import { offlineMcpTransport } from "./mcp/offline-transport.fixture.js";
import { SessionStore } from "./store.js";
import { cleanupTempDir } from "./testing/temp-dir.js";

const NOW = "2026-01-01T00:00:00.000Z";
const headers = { authorization: "Bearer test-token", "content-type": "application/json" };
const executionId = "exec-active";

function testConfig(dataDir: string, evolveUrl: string): ServerConfig {
  return {
    authToken: "test-token",
    dataDir,
    evolve: { internalToken: "engine-token", url: evolveUrl },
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

function researchState(id: string, objective: string, status: string) {
  return {
    id, objective, status, phase: "ideate", round: 1, batch: ["a", "b"], batchCompleted: 1,
    tokens: 250, usageKnown: true, reason: null, currentNodeId: null,
    createdAt: "2026-01-01T00:10:00.000Z", updatedAt: "2026-01-01T00:40:00.000Z",
    modelId: undefined as string | undefined,
    settings: { maxRounds: 5, maxTokens: null },
  };
}

interface Fixture {
  origin: string;
  projectId: string;
  sessionId: string;
  watchId: string;
  subagentId: string;
  evolveRunId: string;
  ideaCommands: Array<Record<string, unknown>>;
  setIdeaModel(modelId: string): void;
}

async function startFixture(context: TestContext): Promise<Fixture> {
  const dataDir = resolve(process.cwd(), ".tmp", `background-tasks-http-${Date.now()}-${process.pid}-${Math.random().toString(16).slice(2)}`);
  await mkdir(dataDir, { recursive: true });
  const project = { createdAt: NOW, id: "project-bg", name: "Background project", updatedAt: NOW };
  const session = {
    approvalMode: "always_allow" as const, createdAt: NOW, id: "session-bg",
    projectId: project.id, title: "Background session", updatedAt: NOW,
  };
  await writeFile(resolve(dataDir, "catalog.json"), `${JSON.stringify({ projects: [project], sessions: [session] }, null, 2)}\n`, "utf8");

  const research = researchState("research-1", "Explore allosteric pockets", "running");
  const watchedResearch = researchState("research-watch", "Watched research", "running");
  const ideaCommands: Array<Record<string, unknown>> = [];
  const view = (state: ReturnType<typeof researchState>) => ({
    research: { ...state },
    graph: { edges: [], nodes: [], objective: state.objective, revision: 0, treeId: state.id, updatedAt: state.updatedAt },
  });
  const engine = createHttpServer((request, response) => {
    if (request.method === "GET" && request.url === "/health") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ status: "healthy" }));
      return;
    }
    if (request.method === "POST" && (request.url ?? "").endsWith("/stop")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{}");
      return;
    }
    if (request.method === "POST" && request.url === "/idea-tree/research/command") {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        const command = JSON.parse(body) as Record<string, unknown>;
        ideaCommands.push(command);
        const operation = String(command.operation);
        if (operation === "list") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ items: [{ research: { ...research } }] }));
          return;
        }
        if (operation === "get") {
          if (command.researchId === "research-watch") {
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify(view(watchedResearch)));
            return;
          }
          if (command.researchId === research.id) {
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify(view(research)));
            return;
          }
          response.writeHead(404, { "content-type": "application/json" });
          response.end(JSON.stringify({ detail: "Research not found" }));
          return;
        }
        if (command.researchId !== research.id) {
          response.writeHead(404, { "content-type": "application/json" });
          response.end(JSON.stringify({ detail: "Research not found" }));
          return;
        }
        if (operation === "pause") research.status = "paused";
        else if (operation === "continue") research.status = "running";
        else if (operation === "end") research.status = "ended";
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(view(research)));
      });
      return;
    }
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ detail: "Not found" }));
  });
  context.after(() => new Promise<void>((done) => {
    engine.close(() => done());
    engine.closeAllConnections();
  }));
  await new Promise<void>((listening) => engine.listen(0, "127.0.0.1", listening));
  const engineOrigin = `http://127.0.0.1:${(engine.address() as AddressInfo).port}`;

  const pre = new SessionStore(dataDir);
  await pre.load();
  const child = await pre.createSubagent(session.id, "turn-1", { description: "Screen papers", prompt: "Screen papers" });
  await pre.updateSubagent({ ...child, status: "completed", finishedAt: NOW, turnCount: 2 });
  const watch = await pre.watches.create({ sessionId: session.id, agentId: "main" },
    { targetKind: "idea_research", targetId: "research-watch", timeoutSeconds: 3600 });
  pre.close();

  const db = new DatabaseSync(resolve(dataDir, "catalog.sqlite"));
  db.prepare("INSERT INTO shell_executions VALUES (?, ?, ?, ?)").run(executionId, session.id, "main", JSON.stringify({
    sessionId: session.id, agentId: "main", id: executionId, runnerId: "local", workspaceId: "ws", turnId: "turn-1",
    state: "unknown", queuedAt: NOW, startedAt: NOW, accepted: true, background: true, provenance: "unconfirmed", error: "outcome unconfirmed",
  }));
  db.close();

  const api: Server = createApiServer(testConfig(dataDir, engineOrigin), { mcpTransport: offlineMcpTransport });
  context.after(async () => {
    await closeApiServer(api);
    await cleanupTempDir(dataDir, { label: "background-tasks-http dataDir" });
  });
  await new Promise<void>((listening) => api.listen(0, "127.0.0.1", listening));
  const origin = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  for (let attempt = 0; ; attempt += 1) {
    const probe = await fetch(`${origin}/api/health`, { headers });
    await probe.body?.cancel();
    if (probe.status === 200) break;
    if (attempt >= 150) throw new Error("api server never reported healthy");
    await new Promise((tick) => setTimeout(tick, 50));
  }

  // Deliver an in-flight evolve run after boot so orphan recovery has already run.
  const evolveRunId = "evolve-active";
  const evolution = new EvolutionStore(dataDir);
  await evolution.initialize();
  const goal = {
    algorithm: "puct", baselineProgramCas: "sha256:baseline",
    budget: { candidateTimeoutSeconds: 60, expansions: 2, maxCostCents: 500, maxSeconds: 1800, maxTokens: 200_000, maxTokensPerCall: 16_000, workers: 1 },
    engine: "stub", frozen: [], modelId: "model-1",
    scorecard: {
      aggregate: "weighted_sum", confirmedAt: NOW, confirmedBy: "tester", constraints: [], criteria: [],
      derivedFrom: { draftRunId: "draft", statement: "Improve binding affinity" }, hash: "hash",
      schemaVersion: 1, solvedThreshold: 0.5,
    },
    schemaVersion: 2, statement: "Improve binding affinity",
    target: { kind: "program", programId: "program", entrypoint: "main.py" },
  } as unknown as EvolveGoal;
  await evolution.createRun({ goal, id: evolveRunId, sessionId: session.id });
  await evolution.patchRun(evolveRunId, { status: "running", startedAt: "2026-01-01T00:05:00.000Z" });

  return {
    origin, projectId: project.id, sessionId: session.id, watchId: watch.id, subagentId: child.id, evolveRunId,
    ideaCommands,
    setIdeaModel: (modelId: string) => { research.modelId = modelId; },
  };
}

test("project session listing never waits on the Idea Tree engine", async (context) => {
  const f = await startFixture(context);
  f.ideaCommands.length = 0;
  const started = Date.now();
  const listed = await fetch(`${f.origin}/api/projects/${f.projectId}/sessions?state=all`, { headers });
  const elapsed = Date.now() - started;
  assert.equal(listed.status, 200);
  assert.equal(f.ideaCommands.some((command) => command.operation === "list"), false,
    "the sidebar summary must use batched local reads, not the remote research engine");
  assert.ok(elapsed < 1_000, `session listing took ${elapsed}ms`);
});

test("background task list aggregates the four background kinds and the session list carries background counts", async (context) => {
  const f = await startFixture(context);
  const response = await fetch(`${f.origin}/api/sessions/${f.sessionId}/background-tasks`, { headers });
  assert.equal(response.status, 200);
  const body = await response.json() as {
    tasks: Array<{ id: string; kind: string; status: string; actions: string[]; title: string; startedAt: string; detailRef: { kind: string; id: string } }>;
    counts: { active: number; blocked: number; paused: number; completed: number };
  };
  assert.deepEqual([...new Set(body.tasks.map((task) => task.kind))].sort(), ["evolve", "execution", "idea", "watch"]);
  assert.equal(body.tasks.some((task) => task.kind === "subagent"), false, "a subagent is awaited by its parent turn, not a background task");
  const byKind = new Map(body.tasks.map((task) => [task.kind, task]));
  assert.equal(byKind.get("evolve")?.id, f.evolveRunId);
  assert.equal(byKind.get("evolve")?.status, "running");
  assert.deepEqual(byKind.get("evolve")?.actions, ["stop"]);
  assert.equal(byKind.get("evolve")?.title, "Improve binding affinity");
  assert.deepEqual(byKind.get("evolve")?.detailRef, { kind: "evolve", id: f.evolveRunId });
  assert.equal(byKind.get("idea")?.status, "running");
  assert.deepEqual(byKind.get("idea")?.actions, ["pause", "stop"]);
  assert.equal(byKind.get("execution")?.status, "running");
  assert.deepEqual(byKind.get("execution")?.actions, ["stop"]);
  assert.equal(byKind.get("watch")?.id, f.watchId);
  assert.equal(byKind.get("watch")?.status, "running");
  assert.deepEqual(byKind.get("watch")?.actions, ["pause", "stop"]);
  assert.deepEqual(body.counts, { active: 4, blocked: 0, paused: 0, completed: 0 });
  for (const task of body.tasks) assert.ok(!Number.isNaN(Date.parse(task.startedAt)), `${task.kind} has ISO startedAt`);

  const listed = await fetch(`${f.origin}/api/projects/${f.projectId}/sessions?state=all`, { headers });
  assert.equal(listed.status, 200);
  const sessions = await listed.json() as Array<{ id: string; background?: { active: number; blocked: number; paused: number } }>;
  assert.deepEqual(sessions.find((session) => session.id === f.sessionId)?.background, { active: 3, blocked: 0, paused: 0 },
    "sidebar counts cover local durable sources; Idea Tree is not queried on this path");

  const watchDetail = await fetch(`${f.origin}/api/sessions/${f.sessionId}/watches/${f.watchId}`, { headers });
  assert.equal(watchDetail.status, 200);
  const watchView = await watchDetail.json() as { id: string; kind: string; status: string; actions: string[]; target?: { kind: string; id: string } };
  assert.equal(watchView.id, f.watchId);
  assert.equal(watchView.kind, "watch");
  assert.equal(watchView.status, "running");
  assert.deepEqual(watchView.actions, ["pause", "stop"]);
  assert.deepEqual(watchView.target, { kind: "idea_research", id: "research-watch", status: "running" });
});

test("unified actions control watches and idea research, and refuse unsupported actions with 409", async (context) => {
  const f = await startFixture(context);
  const action = (kind: string, id: string, name: string) => fetch(
    `${f.origin}/api/sessions/${f.sessionId}/background-tasks/${kind}/${encodeURIComponent(id)}/actions/${name}`,
    { method: "POST", headers },
  );

  // Watch: pause -> 409 replay -> resume -> stop -> 409 replay.
  const paused = await action("watch", f.watchId, "pause");
  assert.equal(paused.status, 200);
  const pausedTask = (await paused.json() as { task: { status: string; actions: string[] } }).task;
  assert.equal(pausedTask.status, "paused");
  assert.deepEqual(pausedTask.actions, ["resume", "stop"]);
  assert.equal((await action("watch", f.watchId, "pause")).status, 409);
  const resumed = await action("watch", f.watchId, "resume");
  assert.equal(resumed.status, 200);
  const resumedTask = (await resumed.json() as { task: { id: string; status: string; actions: string[] } }).task;
  assert.equal(resumedTask.id, f.watchId);
  assert.equal(resumedTask.status, "running");
  assert.deepEqual(resumedTask.actions, ["pause", "stop"]);
  const stopped = await action("watch", f.watchId, "stop");
  assert.equal(stopped.status, 200);
  assert.equal((await stopped.json() as { task: { status: string; actions: string[] } }).task.status, "stopped");
  assert.equal((await action("watch", f.watchId, "stop")).status, 409);
  const detail = await fetch(`${f.origin}/api/sessions/${f.sessionId}/watches/${f.watchId}`, { headers });
  assert.equal((await detail.json() as { status: string }).status, "stopped");

  // Watch target that can resume: stop continues to work after resume.
  const watch2 = await (await fetch(`${f.origin}/api/sessions/${f.sessionId}/background-tasks`, { headers })).json() as { tasks: Array<{ id: string; kind: string }> };
  assert.ok(watch2.tasks.some((task) => task.kind === "watch" && task.id === f.watchId));

  // Idea research: pause -> resume (continue) -> stop (end).
  const model = await fetch(`${f.origin}/api/models`, {
    method: "POST", headers,
    body: JSON.stringify({ apiToken: "stub-token", baseUrl: "http://127.0.0.1:1/v1", model: "stub-model", name: "Stub engine" }),
  });
  const modelText = await model.text();
  assert.equal(model.status, 201, modelText);
  const modelId = (JSON.parse(modelText) as { id: string }).id;
  f.setIdeaModel(modelId);
  const ideaPaused = await action("idea", "research-1", "pause");
  assert.equal(ideaPaused.status, 200);
  assert.equal((await ideaPaused.json() as { task: { status: string; actions: string[] } }).task.status, "paused");
  assert.deepEqual((await action("idea", "research-1", "pause")).status, 409);
  const ideaResumed = await action("idea", "research-1", "resume");
  assert.equal(ideaResumed.status, 200);
  assert.equal((await ideaResumed.json() as { task: { status: string } }).task.status, "running");
  const ideaStopped = await action("idea", "research-1", "stop");
  assert.equal(ideaStopped.status, 200);
  assert.equal((await ideaStopped.json() as { task: { status: string; actions: string[] } }).task.status, "completed");
  assert.deepEqual(f.ideaCommands.filter((command) => ["pause", "continue", "end"].includes(String(command.operation)))
    .map((command) => command.operation), ["pause", "continue", "end"]);

  // Execution stop cancels an unconfirmed execution locally.
  const execStopped = await action("execution", executionId, "stop");
  assert.equal(execStopped.status, 200);
  const execTask = (await execStopped.json() as { task: { status: string; actions: string[] } }).task;
  assert.equal(execTask.status, "stopped");
  assert.deepEqual(execTask.actions, []);
  assert.equal((await action("execution", executionId, "stop")).status, 409);

  // Evolve stop uses the orchestrator path; pause is unsupported.
  assert.equal((await action("evolve", f.evolveRunId, "pause")).status, 409);
  const evolveStopped = await action("evolve", f.evolveRunId, "stop");
  assert.equal(evolveStopped.status, 200);
  assert.equal((await evolveStopped.json() as { task: { kind: string; id: string } }).task.id, f.evolveRunId);

  // Unknown kind, id, action and Session are refused with the intended statuses.
  assert.equal((await action("unknown", "x", "stop")).status, 404);
  assert.equal((await action("watch", "missing-watch", "stop")).status, 404);
  assert.equal((await action("idea", "missing-research", "stop")).status, 404);
  assert.equal((await action("evolve", "missing-run", "stop")).status, 404);
  assert.equal((await action("execution", "missing-exec", "stop")).status, 404);
  assert.equal((await action("subagent", "missing-sub", "stop")).status, 404, "subagent is not a background task kind");
  assert.equal((await action("watch", f.watchId, "jump")).status, 409);
  const missingSessionAction = await fetch(`${f.origin}/api/sessions/missing-session/background-tasks/watch/x/actions/stop`, { method: "POST", headers });
  assert.equal(missingSessionAction.status, 404);
  const missingSessionList = await fetch(`${f.origin}/api/sessions/missing-session/background-tasks`, { headers });
  assert.equal(missingSessionList.status, 404);
  const missingSessionWatch = await fetch(`${f.origin}/api/sessions/missing-session/watches/missing-watch`, { headers });
  assert.equal(missingSessionWatch.status, 404);
  const missingWatch = await fetch(`${f.origin}/api/sessions/${f.sessionId}/watches/missing-watch`, { headers });
  assert.equal(missingWatch.status, 404);
});
