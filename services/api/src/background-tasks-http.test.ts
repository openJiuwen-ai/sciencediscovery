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
const backgroundExecutionId = "exec-active";
const queuedBackgroundExecutionId = "exec-queued";
const stoppedBeforeStartExecutionId = "exec-stopped-before-start";
const foregroundExecutionId = "exec-foreground";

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
    modelId: "stub-model",
    settings: { maxRounds: 5, maxTokens: null },
  };
}

interface Fixture {
  dataDir: string;
  origin: string;
  projectId: string;
  sessionId: string;
  subagentId: string;
  evolveRunId: string;
  terminalEvolveRunId: string;
  ideaCommands: Array<Record<string, unknown>>;
}

async function startFixture(context: TestContext, options: { ideaUnavailable?: boolean } = {}): Promise<Fixture> {
  const dataDir = resolve(process.cwd(), ".tmp", `background-tasks-http-${Date.now()}-${process.pid}-${Math.random().toString(16).slice(2)}`);
  await mkdir(dataDir, { recursive: true });
  const project = { createdAt: NOW, id: "project-bg", name: "Background project", updatedAt: NOW };
  const session = {
    approvalMode: "always_allow" as const, createdAt: NOW, id: "session-bg",
    projectId: project.id, title: "Background session", updatedAt: NOW,
  };
  await writeFile(resolve(dataDir, "catalog.json"), `${JSON.stringify({ projects: [project], sessions: [session] }, null, 2)}\n`, "utf8");

  const research = researchState("research-1", "Explore allosteric pockets", "running");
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
        if (options.ideaUnavailable) {
          response.writeHead(503, { "content-type": "application/json" });
          response.end(JSON.stringify({ detail: "Idea Tree engine unavailable" }));
          return;
        }
        const operation = String(command.operation);
        if (operation === "list") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ items: [{ research: { ...research } }] }));
          return;
        }
        if (command.researchId !== research.id) {
          response.writeHead(404, { "content-type": "application/json" });
          response.end(JSON.stringify({ detail: "Research not found" }));
          return;
        }
        if (operation === "end") research.status = "ended";
        else {
          response.writeHead(400, { "content-type": "application/json" });
          response.end(JSON.stringify({ detail: `Unsupported operation: ${operation}` }));
          return;
        }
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
  pre.close();

  const db = new DatabaseSync(resolve(dataDir, "catalog.sqlite"));
  const insert = db.prepare("INSERT INTO shell_executions VALUES (?, ?, ?, ?)");
  insert.run(backgroundExecutionId, session.id, "main", JSON.stringify({
    sessionId: session.id, agentId: "main", id: backgroundExecutionId, runnerId: "local", workspaceId: "ws", turnId: "turn-1",
    state: "unknown", queuedAt: NOW, startedAt: NOW, accepted: true, background: true, provenance: "unconfirmed", error: "outcome unconfirmed",
  }));
  insert.run(foregroundExecutionId, session.id, "main", JSON.stringify({
    sessionId: session.id, agentId: "main", id: foregroundExecutionId, runnerId: "local", workspaceId: "ws", turnId: "turn-1",
    state: "completed", queuedAt: NOW, startedAt: NOW, finishedAt: NOW, accepted: true, background: false,
    provenance: "committed", outcome: "succeeded", result: { exitCode: 0 },
  }));
  // A same-workspace background command waiting on the workspace lease: it is
  // queued, has not started, and keeps a live lease so boot does not orphan it.
  insert.run(queuedBackgroundExecutionId, session.id, "main", JSON.stringify({
    sessionId: session.id, agentId: "main", id: queuedBackgroundExecutionId, runnerId: "local", workspaceId: "ws", turnId: "turn-1",
    state: "queued", queuedAt: NOW, accepted: true, background: true, provenance: "pending", command: "echo queued",
  }));
  db.prepare("INSERT INTO shell_execution_leases VALUES (?, ?, ?)")
    .run(queuedBackgroundExecutionId, "test-writer", Date.now() + 300_000);
  // A queued background command stopped before it ever started has no
  // startedAt; its finishedAt must remain visible without a fabricated start.
  insert.run(stoppedBeforeStartExecutionId, session.id, "main", JSON.stringify({
    sessionId: session.id, agentId: "main", id: stoppedBeforeStartExecutionId, runnerId: "local", workspaceId: "ws", turnId: "turn-1",
    state: "cancelled", queuedAt: NOW, finishedAt: "2026-01-01T00:00:05.000Z", accepted: true, background: true,
    provenance: "committed", outcome: "cancelled", command: "echo stopped before start",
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

  // Deliver in-flight evolve runs after boot so orphan recovery has already run.
  const evolveRunId = "evolve-active";
  const terminalEvolveRunId = "evolve-done";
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
  await evolution.createRun({ goal, id: terminalEvolveRunId, sessionId: session.id });
  await evolution.patchRun(terminalEvolveRunId, {
    bestNodeIndex: 2, status: "succeeded", startedAt: "2026-01-01T00:01:00.000Z", finishedAt: "2026-01-01T00:04:00.000Z",
  });

  return {
    dataDir,
    origin, projectId: project.id, sessionId: session.id, subagentId: child.id, evolveRunId, terminalEvolveRunId, ideaCommands,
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
    "the session list summary must use batched local reads, not the remote research engine");
  assert.ok(elapsed < 1_000, `session listing took ${elapsed}ms`);
});

test("background task list aggregates evolve, idea and background execution and the session list carries counts", async (context) => {
  const f = await startFixture(context);
  const response = await fetch(`${f.origin}/api/sessions/${f.sessionId}/background-tasks`, { headers });
  assert.equal(response.status, 200);
  const body = await response.json() as {
    tasks: Array<{
      id: string; kind: string; status: string; actions: string[]; title: string;
      startedAt?: string; finishedAt?: string; elapsedMs?: number; summary: string; detailRef: { kind: string; id: string };
    }>;
    counts: { active: number; blocked: number; paused: number; completed: number };
  };
  assert.deepEqual([...new Set(body.tasks.map((task) => task.kind))].sort(), ["evolve", "execution", "idea"]);
  assert.equal(body.tasks.some((task) => task.kind === "subagent"), false, "a subagent is awaited by its parent turn, not a background task");
  assert.equal(body.tasks.some((task) => task.kind === "watch"), false, "watches are not background tasks in this design");
  assert.equal(body.tasks.some((task) => task.id === foregroundExecutionId), false,
    "a foreground execution is not a background task");
  assert.equal(body.tasks.some((task) => task.id === f.terminalEvolveRunId), true);

  const active = body.tasks.filter((task) => ["queued", "running", "paused", "blocked"].includes(task.status));
  assert.deepEqual(body.tasks.slice(0, active.length).map((task) => task.id), active.map((task) => task.id),
    "active tasks sort before terminal tasks");
  const byKind = new Map(body.tasks.filter((task) => task.status === "running").map((task) => [task.kind, task]));
  assert.equal(byKind.get("evolve")?.id, f.evolveRunId);
  assert.equal(byKind.get("evolve")?.status, "running");
  assert.deepEqual(byKind.get("evolve")?.actions, ["stop"]);
  assert.equal(byKind.get("evolve")?.title, "Improve binding affinity");
  assert.match(byKind.get("evolve")?.summary ?? "", /generation/);
  assert.deepEqual(byKind.get("evolve")?.detailRef, { kind: "evolve", id: f.evolveRunId });
  assert.equal(byKind.get("idea")?.status, "running");
  assert.deepEqual(byKind.get("idea")?.actions, ["stop"]);
  assert.equal(byKind.get("idea")?.title, "Explore allosteric pockets");
  assert.equal(byKind.get("idea")?.summary, "phase ideate · tokens 250");
  assert.deepEqual(byKind.get("idea")?.detailRef, { kind: "idea", id: "research-1" });
  assert.equal(byKind.get("execution")?.status, "running");
  assert.deepEqual(byKind.get("execution")?.actions, ["stop"]);
  assert.deepEqual(byKind.get("execution")?.detailRef, { kind: "execution", id: backgroundExecutionId });
  const queuedExecution = body.tasks.find((task) => task.id === queuedBackgroundExecutionId)!;
  assert.equal(queuedExecution.status, "queued", "a waiting execution is queued, not running");
  assert.equal(queuedExecution.startedAt, undefined, "queuedAt is not exposed as execution start");
  assert.equal(queuedExecution.elapsedMs, undefined, "a queued task has no growing elapsed time");
  assert.deepEqual(queuedExecution.actions, ["stop"], "a queued execution can still be stopped");
  const stoppedBeforeStart = body.tasks.find((task) => task.id === stoppedBeforeStartExecutionId)!;
  assert.equal(stoppedBeforeStart.status, "stopped");
  assert.equal(stoppedBeforeStart.startedAt, undefined, "stopping before start must not fabricate startedAt from queuedAt");
  assert.equal(stoppedBeforeStart.elapsedMs, undefined, "stopping before start must not fabricate elapsed from queuedAt");
  assert.equal(stoppedBeforeStart.finishedAt, "2026-01-01T00:00:05.000Z", "the recorded finish time stays visible");
  assert.deepEqual(stoppedBeforeStart.actions, []);
  const terminal = body.tasks.find((task) => task.id === f.terminalEvolveRunId)!;
  assert.equal(terminal.status, "completed");
  assert.deepEqual(terminal.actions, []);
  assert.deepEqual(body.counts, { active: 4, blocked: 0, paused: 0, completed: 2 });
  for (const task of body.tasks) {
    if (task.status === "queued" || task.id === stoppedBeforeStartExecutionId) continue;
    assert.ok(!Number.isNaN(Date.parse(task.startedAt ?? "")), `${task.kind} has ISO startedAt`);
  }

  const listed = await fetch(`${f.origin}/api/projects/${f.projectId}/sessions?state=all`, { headers });
  assert.equal(listed.status, 200);
  const sessions = await listed.json() as Array<{ id: string; background?: { active: number; blocked: number; paused: number; queued?: number } }>;
  assert.deepEqual(sessions.find((session) => session.id === f.sessionId)?.background, { active: 3, blocked: 0, paused: 0, queued: 1 },
    "session counts cover local evolve runs and background executions (including queued); Idea Tree is not queried on this path");
});

test("stop actions work for all three kinds, pause and resume are refused with 409", async (context) => {
  const f = await startFixture(context);
  const action = (kind: string, id: string, name: string) => fetch(
    `${f.origin}/api/sessions/${f.sessionId}/background-tasks/${kind}/${encodeURIComponent(id)}/actions/${name}`,
    { method: "POST", headers },
  );

  // Pause and resume are not supported for background tasks.
  for (const [kind, id] of [
    ["evolve", f.evolveRunId],
    ["idea", "research-1"],
    ["execution", backgroundExecutionId],
  ] as const) {
    for (const name of ["pause", "resume"]) {
      const refused = await action(kind, id, name);
      assert.equal(refused.status, 409, `${kind} ${name}`);
      const body = await refused.json() as { error?: string };
      assert.equal(typeof body.error, "string");
    }
  }

  // Idea research stop maps to the engine's `end` operation.
  const ideaStopped = await action("idea", "research-1", "stop");
  assert.equal(ideaStopped.status, 200);
  const ideaTask = (await ideaStopped.json() as { task: { status: string; actions: string[] } }).task;
  assert.equal(ideaTask.status, "stopped");
  assert.deepEqual(ideaTask.actions, []);
  assert.deepEqual(
    f.ideaCommands.filter((command) => command.operation === "end").map((command) => command.researchId),
    ["research-1"],
  );
  assert.equal((await action("idea", "research-1", "stop")).status, 409);

  // Execution stop cancels an unconfirmed background execution locally.
  const execStopped = await action("execution", backgroundExecutionId, "stop");
  assert.equal(execStopped.status, 200);
  const execTask = (await execStopped.json() as { task: { status: string; actions: string[] } }).task;
  assert.equal(execTask.status, "stopped");
  assert.deepEqual(execTask.actions, []);
  assert.equal((await action("execution", backgroundExecutionId, "stop")).status, 409);
  const db = new DatabaseSync(resolve(f.dataDir, "catalog.sqlite"));
  try {
    const unread = db.prepare("SELECT COUNT(*) AS count FROM agent_notifications WHERE session = ? AND agent = 'main' AND kind = 'execution' AND read_at IS NULL")
      .get(f.sessionId) as { count: number };
    assert.equal(unread.count, 0, "a manual background stop must not leave a wake notice");
  } finally { db.close(); }

  // Foreground executions are not background tasks and cannot be stopped through this route.
  assert.equal((await action("execution", foregroundExecutionId, "stop")).status, 404);

  // Evolve stop uses the orchestrator path; a terminal run is refused.
  const evolveStopped = await action("evolve", f.evolveRunId, "stop");
  assert.equal(evolveStopped.status, 200);
  const evolveTask = (await evolveStopped.json() as { task: { kind: string; id: string } }).task;
  assert.equal(evolveTask.kind, "evolve");
  assert.equal(evolveTask.id, f.evolveRunId);
  assert.equal((await action("evolve", f.terminalEvolveRunId, "stop")).status, 409);

  // Unknown kind, id, action and Session are refused with the intended statuses.
  assert.equal((await action("unknown", "x", "stop")).status, 404);
  assert.equal((await action("watch", "missing-watch", "stop")).status, 404);
  assert.equal((await action("subagent", f.subagentId, "stop")).status, 404, "subagent is not a background task kind");
  assert.equal((await action("idea", "missing-research", "stop")).status, 404);
  assert.equal((await action("evolve", "missing-run", "stop")).status, 404);
  assert.equal((await action("execution", "missing-exec", "stop")).status, 404);
  assert.equal((await action("idea", "research-1", "jump")).status, 409);
  const missingSessionAction = await fetch(`${f.origin}/api/sessions/missing-session/background-tasks/evolve/x/actions/stop`, { method: "POST", headers });
  assert.equal(missingSessionAction.status, 404);
  const missingSessionList = await fetch(`${f.origin}/api/sessions/missing-session/background-tasks`, { headers });
  assert.equal(missingSessionList.status, 404);
  const watchDetail = await fetch(`${f.origin}/api/sessions/${f.sessionId}/watches/missing-watch`, { headers });
  assert.equal(watchDetail.status, 404, "there is no watch detail route");
});

test("an unavailable Idea Tree engine hides only its own tasks and keeps local sources", async (context) => {
  const f = await startFixture(context, { ideaUnavailable: true });
  const response = await fetch(`${f.origin}/api/sessions/${f.sessionId}/background-tasks`, { headers });
  assert.equal(response.status, 200);
  const body = await response.json() as {
    tasks: Array<{ id: string; kind: string }>;
    counts: { active: number; blocked: number; paused: number; completed: number };
  };
  assert.deepEqual([...new Set(body.tasks.map((task) => task.kind))].sort(), ["evolve", "execution"]);
  assert.equal(body.tasks.some((task) => task.kind === "idea"), false);
  assert.equal(body.tasks.some((task) => task.id === f.evolveRunId), true);
  assert.equal(body.tasks.some((task) => task.id === backgroundExecutionId), true);
  assert.equal(body.tasks.some((task) => task.id === f.terminalEvolveRunId), true);
  assert.deepEqual(body.counts, { active: 3, blocked: 0, paused: 0, completed: 2 });

  const listed = await fetch(`${f.origin}/api/projects/${f.projectId}/sessions?state=all`, { headers });
  assert.equal(listed.status, 200);
  const sessions = await listed.json() as Array<{ id: string; background?: { active: number; blocked: number; paused: number; queued?: number } }>;
  assert.deepEqual(sessions.find((session) => session.id === f.sessionId)?.background, { active: 3, blocked: 0, paused: 0, queued: 1 });
});
