// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "os:linux", "os:windows", "arch:amd64", "arch:arm64", "model:mock", "isolation:fresh"] });
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve, sep } from "node:path";
import type { TestContext } from "node:test";

import type { ModelProfile, Project, Session, SessionRun } from "@sciencediscovery/schema";

import { closeApiServer, createApiServer } from "../http/index.js";
import { offlineMcpTransport } from "../mcp/offline-transport.fixture.js";
import type { ServerConfig } from "../bootstrap/config.js";
import { cleanupTempDir } from "../testing/temp-dir.js";

/**
 * #3168 scenario tests: per-run model turn limits, an allowed-tool list,
 * disabling subagents and disabling human input — Run A bounded, Run B default.
 *
 * The fixture model never finishes on its own (it asks for `web_search` every
 * turn), so a run with `maxModelTurns=2` can only end by the turn limit, and a
 * default run (Run B) shows it keeps going past that bound.
 */

type ModelRequest = {
  stream?: boolean;
  tools?: Array<{ function?: { name?: string } }>;
  messages?: Array<{ role?: string; content?: unknown }>;
};

async function listen(server: Server): Promise<string> {
  await new Promise<void>((done, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", done);
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((done) => {
    server.close(() => done());
    server.closeAllConnections();
  });
}

async function readBody(request: IncomingMessage): Promise<ModelRequest> {
  const parts: Buffer[] = [];
  for await (const part of request) parts.push(Buffer.from(part));
  return parts.length ? JSON.parse(Buffer.concat(parts).toString("utf8")) as ModelRequest : {};
}

function respondStream(response: import("node:http").ServerResponse, input: ModelRequest, message: Record<string, unknown>, finish: "stop" | "tool_calls"): void {
  if (!input.stream) {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      id: "agent-limits-fixture",
      choices: [{ message, finish_reason: finish }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    }));
    return;
  }
  const chunk = (delta: Record<string, unknown>, reason: string | null) => ({
    id: "agent-limits-fixture",
    object: "chat.completion.chunk",
    created: 1,
    model: "agent-limits-fixture",
    choices: [{ index: 0, delta, finish_reason: reason }],
  });
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.write(`data: ${JSON.stringify(chunk(message, null))}\n\n`);
  response.write(`data: ${JSON.stringify(chunk({}, finish))}\n\n`);
  response.end("data: [DONE]\n\n");
}

function searchToolCall(turn: number): Record<string, unknown> {
  return {
    role: "assistant",
    tool_calls: [{
      index: 0,
      id: `call-search-${turn}`,
      type: "function",
      function: { name: "web_search", arguments: JSON.stringify({ query: `turn ${turn}` }) },
    }],
  };
}

/** A tool call the model chooses per turn: the shell is the card-requiring
 *  control under `ask_for_dangerous`, which is what exercises `disableHumanInput`. */
function shellToolCall(turn: number): Record<string, unknown> {
  return {
    role: "assistant",
    tool_calls: [{
      index: 0,
      id: `call-shell-${turn}`,
      type: "function",
      function: { name: "run_shell", arguments: JSON.stringify({ command: "echo hello" }) },
    }],
  };
}

/** A `configuration(propose)` call: on the native path it parks the run as
 *  `blocked`/`configurationWait` until a person decides, so it is the second
 *  human-input channel `disableHumanInput` has to close. */
function configurationProposeToolCall(turn: number): Record<string, unknown> {
  return {
    role: "assistant",
    tool_calls: [{
      index: 0,
      id: `call-config-${turn}`,
      type: "function",
      function: {
        name: "configuration",
        arguments: JSON.stringify({
          action: "propose",
          capabilityId: "timeouts.configure",
          values: { gatewayIdleTimeoutMs: 50 },
          reason: "Use the shorter gateway timeout the user asked for.",
        }),
      },
    }],
  };
}

test("#3168 Run A stops at the turn limit and obeys its tool/subagent/human-input limits; Run B keeps defaults", async (context: TestContext) => {
  const tmp = resolve(process.cwd(), ".tmp");
  await mkdir(tmp, { recursive: true });
  const root = await mkdtemp(resolve(tmp, "agent-limits-"));
  const previousExecutor = process.env.SCIENCE_AGENT_EXECUTOR;
  process.env.SCIENCE_AGENT_EXECUTOR = "native";

  // The model's request log: how many model calls each run made, in order.
  const modelRequests: Array<{ run: string; toolChoiceNames?: string[] }> = [];
  /** The run's prompt selects what the fixture answers with: the shell is the
   *  card-requiring control under `ask_for_dangerous`; `RUN:config` proposes a
   *  settings change; `RUN:text` answers in plain text and ends the run. */
  function pickToolCall(input: ModelRequest, turn: number): { call: Record<string, unknown> | undefined; finish: "stop" | "tool_calls"; run: string } {
    const lastUser = [...(input.messages ?? [])].reverse().find((message) => message.role === "user");
    const text = typeof lastUser?.content === "string"
      ? lastUser.content
      : JSON.stringify(lastUser?.content ?? "");
    if (text.includes("RUN:shell")) return { call: shellToolCall(turn), finish: "tool_calls", run: "shell" };
    if (text.includes("RUN:config")) return { call: configurationProposeToolCall(turn), finish: "tool_calls", run: "config" };
    if (text.includes("RUN:text")) return { call: { role: "assistant", content: "Done without tools." }, finish: "stop", run: "text" };
    return { call: searchToolCall(turn), finish: "tool_calls", run: "search" };
  }
  const provider = createServer(async (request, response) => {
    const input = await readBody(request);
    if (!input.tools?.length) {
      // A title or summary call; it does not consume a task turn.
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        id: "agent-limits-title",
        choices: [{ message: { role: "assistant", content: "Agent limits fixture" }, finish_reason: "stop" }],
      }));
      return;
    }
    const turn = modelRequests.length + 1;
    const { call, finish, run } = pickToolCall(input, turn);
    modelRequests.push({
      run,
      toolChoiceNames: input.tools.map((tool) => tool.function?.name).filter((name): name is string => typeof name === "string"),
    });
    respondStream(response, input, call!, finish);
  });
  const runner = createServer((request, response) => {
    request.resume();
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(request.url === "/health"
      ? { npuBroker: { enabled: false }, scientificEnvs: { available: false, enabled: false }, sandbox: { available: false } }
      : {}));
  });

  let api: Server | undefined;
  context.after(async () => {
    try {
      if (api) await closeApiServer(api);
    } finally {
      await close(provider);
      await close(runner);
      if (previousExecutor === undefined) delete process.env.SCIENCE_AGENT_EXECUTOR;
      else process.env.SCIENCE_AGENT_EXECUTOR = previousExecutor;
      assert.ok(root.startsWith(tmp + sep));
      await cleanupTempDir(root, { label: "agent-limits dataDir" });
    }
  });

  const providerOrigin = await listen(provider);
  const runnerOrigin = await listen(runner);
  const config: ServerConfig = {
    authToken: "agent-limits-token",
    dataDir: root,
    host: "127.0.0.1",
    port: 0,
    gatewayIdleTimeoutMs: 60_000,
    gatewayTurnTimeoutMs: 0,
    kernelIdleTimeoutMs: 0,
    modelCatalogPath: resolve(root, "absent-models.json"),
    paperPythonPath: resolve(root, "no-python"),
    paperWorkerPath: resolve(root, "no-worker"),
    permissionWaitTimeoutMs: 0,
    runnerExecTimeoutMs: 0,
    runnerMaxOutputBytes: 1_000_000,
    runnerMaxWorkspaceBytes: 10_737_418_240,
    runnerToken: "runner-token",
    runnerUrl: runnerOrigin,
    sshConfigPath: resolve(root, "ssh-config"),
    staticDir: resolve(root, "no-web"),
    workspaceUpload: { maxFileBytes: 1_000_000, maxRequestBytes: 10_000_000, maxWorkspaceBytes: 10_737_418_240 },
    memoryGraph: { url: "", internalToken: "" },
    evolve: { url: "", internalToken: "" },
  };
  api = createApiServer(config, { mcpTransport: offlineMcpTransport });
  const origin = await listen(api);

  async function call(path: string, input?: unknown, method = input === undefined ? "GET" : "POST") {
    let response: Response;
    try {
      response = await fetch(origin + path, {
        method,
        headers: { authorization: "Bearer agent-limits-token", "content-type": "application/json", "Idempotency-Key": randomUUID() },
        ...(input === undefined ? {} : { body: JSON.stringify(input) }),
        signal: AbortSignal.timeout(60_000),
      });
    } catch {
      throw new Error(`Fixture HTTP timeout: ${method} ${path}`);
    }
    const text = await response.text();
    return { status: response.status, value: JSON.parse(text) as unknown, text };
  }
  async function ok<T>(path: string, input?: unknown, method?: string, status = input === undefined ? 200 : 201): Promise<T> {
    const result = await call(path, input, method);
    assert.equal(result.status, status, `${path}: ${result.text}`);
    return result.value as T;
  }
  async function waitRun(path: string, id: string, timeoutMs = 60_000): Promise<SessionRun> {
    const deadline = Date.now() + timeoutMs;
    let last: SessionRun | undefined;
    while (Date.now() < deadline) {
      last = (await ok<SessionRun[]>(`${path}/runs`)).find((item) => item.id === id);
      if (last && ["failed", "cancelled", "completed"].includes(last.status)) return last;
      await new Promise((done) => setTimeout(done, 50));
    }
    throw new Error(`Timed out waiting for a terminal status; latest=${JSON.stringify(last)}`);
  }

  const modelBody = {
    name: "Agent limits fixture",
    model: "agent-limits-fixture",
    baseUrl: `${providerOrigin}/v1`,
  };
  const model = await ok<ModelProfile>("/api/models", { ...modelBody, apiToken: "fixture-token" });
  await ok("/api/settings", { modelId: model.id, enabledConnectorIds: ["web"], semanticReviewEnabled: false }, "PUT", 200);
  const project = await ok<Project>("/api/projects", { name: "Agent limits", settingsOverrides: { enabledSkillIds: [], skillSelectionMode: "selected" } });
  // ask_for_dangerous: a shell call would raise a permission card here, so the
  // disableHumanInput path has something to refuse (always_allow would auto-
  // allow every privilege and leave that branch unexercised — review F5).
  const session = await ok<Session>(`/api/projects/${project.id}/sessions`, { title: "Agent limits", approvalMode: "ask_for_dangerous" });
  const path = `/api/sessions/${session.id}`;

  // ---- Run A: capped to two model turns, only web_search, no subagents, no human input
  const beforeA = modelRequests.length;
  const runA = await ok<SessionRun>(`${path}/runs`, {
    content: "Keep searching until told to stop.",
    agentLimits: {
      maxModelTurns: 2,
      allowedToolNames: ["web_search"],
      disableSubagents: true,
      disableHumanInput: true,
    },
  });
  assert.equal(runA.agentLimits?.maxModelTurns, 2, "the run freezes its agentLimits");
  const finishedA = await waitRun(path, runA.id);
  assert.equal(finishedA.status, "failed", "Run A stops on the turn limit");
  assert.match(finishedA.error ?? "", /exceeded maxTurns=2/i, `Run A error should name the bound: ${finishedA.error}`);
  const callsA = modelRequests.slice(beforeA);
  assert.equal(callsA.length, 2, `Run A must make exactly two model calls, made ${callsA.length}`);
  for (const call of callsA) {
    assert.ok(call.toolChoiceNames?.length, "the model request carries tools");
    assert.deepEqual(call.toolChoiceNames, ["web_search"], `Run A must expose only the allowed tool: ${JSON.stringify(call.toolChoiceNames)}`);
  }

  // The run's event stream carries the machine-readable reason.
  const runAEvents = await ok<Array<{ event: { type: string; errorCode?: string; tool?: { name?: string } } }>>(`${path}/runs/${runA.id}/events`);
  const failedEvent = runAEvents.find((row) => row.event?.type === "run.failed")?.event;
  assert.equal(failedEvent?.errorCode, "turn-limit", "Run A reports the stable turn-limit code");
  assert.ok(!runAEvents.some((row) => row.event?.type === "permission.required"), "Run A never asks for human input");

  // ---- Run B: the same Session, a request with no agentLimits at all — the
  // default-settings control #3168 asks for. The fixture answers it in plain
  // text (this ask_for_dangerous session would otherwise raise a card for a
  // tool call), so the run finishes on its own and its record can be compared
  // with Run A's.
  const beforeB = modelRequests.length;
  const runB = await ok<SessionRun>(`${path}/runs`, { content: "RUN:text Answer without tools and stop." });
  assert.equal(runB.agentLimits, undefined, "Run B carries no per-run limits");
  const finishedB = await waitRun(path, runB.id);
  assert.equal(finishedB.status, "completed", "the default run finishes normally");
  assert.equal(finishedB.agentLimits, undefined, "Run B did not inherit Run A's limits");
  const callsB = modelRequests.slice(beforeB);
  assert.ok(callsB.length >= 1, "Run B reached the model");
  assert.equal(callsB[0]!.run, "text");
  // A default run still offers the subagent tools and every other tool Run A
  // had withheld: the limits are per run, not per session.
  assert.ok(callsB[0]!.toolChoiceNames?.includes("task"), `the default run offers task: ${JSON.stringify(callsB[0]!.toolChoiceNames)}`);
  assert.ok(callsB[0]!.toolChoiceNames!.length > (callsA[0]!.toolChoiceNames?.length ?? 0), "the default run offers more tools than the allowlisted Run A");

  // ---- Run C: a card-requiring tool under ask_for_dangerous, with human input
  // disabled — the shell call is refused, no card is emitted and the run ends.
  const beforeC = modelRequests.length;
  const runC = await ok<SessionRun>(`${path}/runs`, {
    content: "RUN:shell Run the shell once and stop.",
    agentLimits: { maxModelTurns: 2, allowedToolNames: ["web_search", "run_shell"], disableHumanInput: true },
  });
  const finishedC = await waitRun(path, runC.id);
  assert.equal(finishedC.status, "failed", "Run C stops at its turn limit after the refused shell");
  const callsC = modelRequests.slice(beforeC);
  assert.ok(callsC.length >= 1, "Run C made at least one model call");
  assert.ok(callsC.every((call) => call.toolChoiceNames?.includes("run_shell")), "Run C offers the shell it may not run");
  const runCEvents = await ok<Array<{ event: { type: string; errorCode?: string } }>>(`${path}/runs/${runC.id}/events`);
  assert.ok(!runCEvents.some((row) => row.event?.type === "permission.required"), "Run C emits no permission card for the refused shell");
  assert.equal(runCEvents.find((row) => row.event?.type === "run.failed")?.event.errorCode, "turn-limit");

  // ---- Run D: disableSubagents removed the subagent tools from the offered set
  // (no allowlist in the way), so the model never sees task/list_specialists.
  const beforeD = modelRequests.length;
  const runD = await ok<SessionRun>(`${path}/runs`, {
    content: "Keep searching without subagents.",
    // disableHumanInput only suppresses the web_search card; the subagent
    // denials are what this run is here to observe.
    agentLimits: { maxModelTurns: 2, disableSubagents: true, disableHumanInput: true },
  });
  const finishedD = await waitRun(path, runD.id);
  assert.equal(finishedD.status, "failed");
  const callsD = modelRequests.slice(beforeD);
  assert.ok(callsD.length >= 1, "Run D made at least one model call");
  for (const call of callsD) {
    assert.ok(!call.toolChoiceNames?.includes("task"), `disableSubagents must withhold task: ${JSON.stringify(call.toolChoiceNames)}`);
    assert.ok(!call.toolChoiceNames?.includes("list_specialists"), `disableSubagents must withhold list_specialists: ${JSON.stringify(call.toolChoiceNames)}`);
  }

  // ---- Run E: an allowlist that names `task` is still stripped by
  // disableSubagents (the denylist wins over the allowlist). web_search rides
  // along so the registry is non-empty and the run reaches the model, where
  // the offered tools are observable.
  const beforeE = modelRequests.length;
  const runE = await ok<SessionRun>(`${path}/runs`, {
    content: "Try to delegate with task allowlisted alongside web_search.",
    agentLimits: { maxModelTurns: 2, allowedToolNames: ["task", "web_search"], disableSubagents: true, disableHumanInput: true },
  });
  const finishedE = await waitRun(path, runE.id);
  assert.equal(finishedE.status, "failed");
  const callsE = modelRequests.slice(beforeE);
  assert.ok(callsE.length >= 1, "Run E made at least one model call");
  for (const call of callsE) {
    assert.ok(!call.toolChoiceNames?.includes("task"), `disableSubagents must withhold task even when allowlisted: ${JSON.stringify(call.toolChoiceNames)}`);
    assert.deepEqual(call.toolChoiceNames, ["web_search"], `only the non-subagent allowlisted tool remains: ${JSON.stringify(call.toolChoiceNames)}`);
  }

  // ---- Run F: the control — the same allowlist without disableSubagents does
  // offer `task`, so the Run E assertion is not vacuous.
  const beforeF = modelRequests.length;
  const runF = await ok<SessionRun>(`${path}/runs`, {
    content: "Try to delegate with task allowlisted (no disableSubagents).",
    agentLimits: { maxModelTurns: 1, allowedToolNames: ["task"], disableHumanInput: true },
  });
  await waitRun(path, runF.id);
  const callsF = modelRequests.slice(beforeF);
  assert.ok(callsF.length >= 1, "Run F made at least one model call");
  assert.ok(callsF[0]!.toolChoiceNames?.includes("task"), `without disableSubagents the allowlist offers task: ${JSON.stringify(callsF[0]!.toolChoiceNames)}`);

  // ---- Run G: the second human-input channel. With disableHumanInput and no
  // allowlist the `configuration` tool is still offered; its `propose` would
  // create a user choice card and park the run as blocked/configurationWait.
  // The limit must refuse the proposal instead, before any record or card
  // exists, and the run must end without ever waiting on a person.
  const beforeG = modelRequests.length;
  const runG = await ok<SessionRun>(`${path}/runs`, {
    content: "RUN:config Propose a settings change and stop.",
    agentLimits: { maxModelTurns: 2, disableHumanInput: true },
  });
  const finishedG = await waitRun(path, runG.id);
  const callsG = modelRequests.slice(beforeG);
  assert.ok(callsG.length >= 1, "Run G made at least one model call");
  assert.ok(callsG[0]!.toolChoiceNames?.includes("configuration"), `the configuration tool is offered without an allowlist: ${JSON.stringify(callsG[0]!.toolChoiceNames)}`);
  assert.equal(callsG[0]!.run, "config", "the model proposed a configuration change");
  const proposalsG = await ok<{ items: Array<{ state: string; runId: string }> }>(`${path}/configuration-requests`);
  assert.deepEqual(proposalsG.items.filter((item) => item.runId === runG.id), [], "a refused proposal creates no configuration record");
  const runGEvents = await ok<Array<{ event: { type: string; status?: string; errorCode?: string; run?: SessionRun } }>>(`${path}/runs/${runG.id}/events`);
  assert.ok(!runGEvents.some((row) => row.event?.type === "permission.required"), "Run G emits no permission card");
  assert.ok(!runGEvents.some((row) => row.event?.type === "run.status" && row.event.run?.configurationWait === true), "Run G never parks on a configuration decision");
  assert.notEqual(finishedG.status, "blocked", `Run G does not wait for a person (status ${finishedG.status})`);
  assert.equal(finishedG.status, "failed");
  assert.equal(runGEvents.find((row) => row.event?.type === "run.failed")?.event.errorCode, "turn-limit", "Run G ends on its turn limit, as a bounded run should");

  // ---- An executor that cannot honor the requested limit refuses at enqueue:
  // the POST is a 400 and no run row is created, rather than a 201 whose run
  // later fails asynchronously.
  process.env.SCIENCE_AGENT_EXECUTOR = "jiuwenswarm";
  process.env.SCIENCE_AGENT_ADAPTER_URL = "http://127.0.0.1:1";
  try {
    const refused = await call(`${path}/runs`, { content: "Try a turn cap on JiuwenSwarm.", agentLimits: { maxModelTurns: 2 } });
    assert.equal(refused.status, 400, `an unenforceable limit must be a 400, got ${refused.status}: ${refused.text}`);
    assert.match(refused.text, /maxModelTurns is not supported by the JiuwenSwarm executor/);
    const runsAfterRefusal = await ok<SessionRun[]>(`${path}/runs`);
    assert.ok(!runsAfterRefusal.some((run) => run.prompt === "Try a turn cap on JiuwenSwarm."), "no run row for the refused request");
  } finally {
    process.env.SCIENCE_AGENT_EXECUTOR = "native";
    delete process.env.SCIENCE_AGENT_ADAPTER_URL;
  }

  // The Hyperbot fixed route is the other unenforceable pair: it cannot honor
  // an allowlist (only its gateway route can), so the request is refused the
  // same way — before a run row exists.
  const hyperbotToken = "science-hyperbot-fixture-token";
  const savedHyperbot = {
    url: process.env.SCIENCE_AGENT_HYPERBOT_URL,
    token: process.env.SCIENCE_AGENT_HYPERBOT_TOKEN,
    route: process.env.SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE,
    model: process.env.SCIENCE_AGENT_HYPERBOT_MODEL,
  };
  process.env.SCIENCE_AGENT_EXECUTOR = "hyperbot";
  process.env.SCIENCE_AGENT_HYPERBOT_URL = "http://127.0.0.1:1";
  process.env.SCIENCE_AGENT_HYPERBOT_TOKEN = hyperbotToken;
  process.env.SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE = "science-text";
  process.env.SCIENCE_AGENT_HYPERBOT_MODEL = "fixture";
  delete process.env.SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN;
  try {
    const refusedFixed = await call(`${path}/runs`, {
      content: "Try an allowlist on the Hyperbot fixed route.",
      agentLimits: { allowedToolNames: ["web_search"] },
    });
    assert.equal(refusedFixed.status, 400, `an unenforceable allowlist must be a 400, got ${refusedFixed.status}: ${refusedFixed.text}`);
    assert.match(refusedFixed.text, /allowedToolNames is not supported by the Hyperbot fixed route/);
    const runsAfterFixed = await ok<SessionRun[]>(`${path}/runs`);
    assert.ok(!runsAfterFixed.some((run) => run.prompt === "Try an allowlist on the Hyperbot fixed route."), "no run row for the refused fixed-route request");
  } finally {
    process.env.SCIENCE_AGENT_EXECUTOR = "native";
    if (savedHyperbot.url === undefined) delete process.env.SCIENCE_AGENT_HYPERBOT_URL; else process.env.SCIENCE_AGENT_HYPERBOT_URL = savedHyperbot.url;
    if (savedHyperbot.token === undefined) delete process.env.SCIENCE_AGENT_HYPERBOT_TOKEN; else process.env.SCIENCE_AGENT_HYPERBOT_TOKEN = savedHyperbot.token;
    if (savedHyperbot.route === undefined) delete process.env.SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE; else process.env.SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE = savedHyperbot.route;
    if (savedHyperbot.model === undefined) delete process.env.SCIENCE_AGENT_HYPERBOT_MODEL; else process.env.SCIENCE_AGENT_HYPERBOT_MODEL = savedHyperbot.model;
  }
});

/**
 * #3168: the JiuwenSwarm approval bridge (`requestApproval` in runs/index.ts).
 * JiuwenSwarm's permission engine reports one of its questions as a
 * `permission.required` adapter event; the run either asks the user (card) or,
 * with `disableHumanInput`, answers from the session's own policy without a card.
 *
 * A stub adapter holds the run on one `permission.required` question until
 * SD's answer is posted to `/agent/approvals/:id`. S1: with human input
 * disabled under ask_for_dangerous, SD must answer deny without any permission
 * request ever reaching the store. S2: on the same session a run that allows
 * human input must still open a card and wait for the decision, which proves
 * S1's deny is the limit and not a dead bridge. S3: under always_allow the
 * disabled run's question is authorized without a card and must be answered
 * allow. S4: a standing grant created by an allow_matching card (S4a) likewise
 * authorizes S4b's question without a card. Only a question that would need a
 * card is refused; a decision the session already makes is honored.
 */
test("#3168 JiuwenSwarm requestApproval refuses only a card-requiring question when human input is disabled", async (context: TestContext) => {
  const tmp = resolve(process.cwd(), ".tmp");
  await mkdir(tmp, { recursive: true });
  const root = await mkdtemp(resolve(tmp, "agent-limits-swarm-"));
  const previousExecutor = process.env.SCIENCE_AGENT_EXECUTOR;
  const previousAdapter = process.env.SCIENCE_AGENT_ADAPTER_URL;

  let adapter:
    | { url: string; close(): Promise<void> }
    | undefined;
  let api: Server | undefined;
  context.after(async () => {
    try {
      if (api) await closeApiServer(api);
    } finally {
      if (adapter) await adapter.close();
      if (previousExecutor === undefined) delete process.env.SCIENCE_AGENT_EXECUTOR;
      else process.env.SCIENCE_AGENT_EXECUTOR = previousExecutor;
      if (previousAdapter === undefined) delete process.env.SCIENCE_AGENT_ADAPTER_URL;
      else process.env.SCIENCE_AGENT_ADAPTER_URL = previousAdapter;
      assert.ok(root.startsWith(tmp + sep));
      await cleanupTempDir(root, { label: "agent-limits swarm dataDir" });
    }
  });

  /** One adapter run: the question is held open until SD posts its answer, so
   *  whether a card is emitted and whether the answer is "deny" are both
   *  observable. `answerSeen` resolves with the decision SD sent. */
  let answerSeen: ((decision: string) => void) | undefined;
  let answerPromise: Promise<string> | undefined;
  let mainResponse: import("node:http").ServerResponse | undefined;
  let questionCount = 0;
  const adapterServer = createServer(async (request, response) => {
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(Buffer.from(part));
    const body = parts.length ? JSON.parse(Buffer.concat(parts).toString("utf8")) as Record<string, any> : {};
    if (request.url?.startsWith("/agent/approvals/")) {
      // SD answered the question: record the decision and let the waiting
      // /agent/runs stream finish with a terminal `done` line.
      const decision = String(body.decision ?? "");
      answerSeen?.(decision);
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{}");
      mainResponse?.end(JSON.stringify({ done: { finalText: "approval answered" } }) + "\n");
      return;
    }
    if (request.url === "/agent/runs") {
      questionCount += 1;
      const question = {
        id: `q-swarm-${questionCount}`,
        resource: "workspace-code",
        summary: "run_shell: printf 1",
        toolName: "run_shell",
        toolCallId: `call-shell-${questionCount}`,
      };
      mainResponse = response;
      response.writeHead(200, { "content-type": "application/x-ndjson" });
      response.write(JSON.stringify({ event: { type: "permission.required", request: question } }) + "\n");
      answerPromise = new Promise<string>((done) => { answerSeen = done; });
      return;
    }
    if (request.url === "/health") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ npuBroker: { enabled: false }, scientificEnvs: { available: false, enabled: false }, sandbox: { available: false } }));
      return;
    }
    response.writeHead(404).end();
  });
  adapter = { url: await listen(adapterServer), close: () => close(adapterServer) };

  process.env.SCIENCE_AGENT_EXECUTOR = "jiuwenswarm";
  process.env.SCIENCE_AGENT_ADAPTER_URL = adapter.url;

  const config: ServerConfig = {
    authToken: "agent-limits-token",
    dataDir: root,
    host: "127.0.0.1",
    port: 0,
    gatewayIdleTimeoutMs: 60_000,
    gatewayTurnTimeoutMs: 0,
    kernelIdleTimeoutMs: 0,
    modelCatalogPath: resolve(root, "absent-models.json"),
    paperPythonPath: resolve(root, "no-python"),
    paperWorkerPath: resolve(root, "no-worker"),
    permissionWaitTimeoutMs: 0,
    runnerExecTimeoutMs: 0,
    runnerMaxOutputBytes: 1_000_000,
    runnerMaxWorkspaceBytes: 10_737_418_240,
    runnerToken: "runner-token",
    runnerUrl: "http://127.0.0.1:1",
    sshConfigPath: resolve(root, "ssh-config"),
    staticDir: resolve(root, "no-web"),
    workspaceUpload: { maxFileBytes: 1_000_000, maxRequestBytes: 10_000_000, maxWorkspaceBytes: 10_737_418_240 },
    memoryGraph: { url: "", internalToken: "" },
    evolve: { url: "", internalToken: "" },
  };
  api = createApiServer(config, { mcpTransport: offlineMcpTransport });
  const origin = await listen(api);

  async function call(path: string, input?: unknown, method = input === undefined ? "GET" : "POST") {
    let response: Response;
    try {
      response = await fetch(origin + path, {
        method,
        headers: { authorization: "Bearer agent-limits-token", "content-type": "application/json", "Idempotency-Key": randomUUID() },
        ...(input === undefined ? {} : { body: JSON.stringify(input) }),
        signal: AbortSignal.timeout(60_000),
      });
    } catch {
      throw new Error(`Fixture HTTP timeout: ${method} ${path}`);
    }
    const text = await response.text();
    return { status: response.status, value: JSON.parse(text) as unknown, text };
  }
  async function ok<T>(path: string, input?: unknown, method?: string, status = input === undefined ? 200 : 201): Promise<T> {
    const result = await call(path, input, method);
    assert.equal(result.status, status, `${path}: ${result.text}`);
    return result.value as T;
  }
  async function waitRun(path: string, id: string, timeoutMs = 60_000): Promise<SessionRun> {
    const deadline = Date.now() + timeoutMs;
    let last: SessionRun | undefined;
    while (Date.now() < deadline) {
      last = (await ok<SessionRun[]>(`${path}/runs`)).find((item) => item.id === id);
      if (last && ["failed", "cancelled", "completed"].includes(last.status)) return last;
      await new Promise((done) => setTimeout(done, 50));
    }
    throw new Error(`Timed out waiting for a terminal status; latest=${JSON.stringify(last)}`);
  }
  async function waitFor<T>(probe: () => Promise<T | undefined>, description: string, timeoutMs = 20_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await probe();
      if (value !== undefined) return value;
      await new Promise((done) => setTimeout(done, 50));
    }
    throw new Error(`Timed out waiting for ${description}`);
  }

  const model = await ok<ModelProfile>("/api/models", {
    name: "Agent limits fixture", model: "agent-limits-fixture", baseUrl: "http://127.0.0.1:1/v1", apiToken: "fixture-token",
  });
  await ok("/api/settings", { modelId: model.id, enabledConnectorIds: ["web"], semanticReviewEnabled: false }, "PUT", 200);
  const project = await ok<Project>("/api/projects", { name: "Agent limits swarm", settingsOverrides: { enabledSkillIds: [], skillSelectionMode: "selected" } });
  const session = await ok<Session>(`/api/projects/${project.id}/sessions`, { title: "Agent limits swarm", approvalMode: "ask_for_dangerous" });
  const path = `/api/sessions/${session.id}`;

  // ---- Run S1: JiuwenSwarm asks for approval on run_shell, human input disabled.
  // The run must answer deny itself: no permission request row, no card event.
  const beforeS1 = Date.now();
  const runS1 = await ok<SessionRun>(`${path}/runs`, {
    content: "Ask JiuwenSwarm to stop a card-requiring tool without human input.",
    agentLimits: { disableHumanInput: true },
  });
  const answerS1 = await waitFor(async () => answerPromise ? answerPromise : undefined, "the JiuwenSwarm approval answer");
  assert.equal(answerS1, "deny", "disableHumanInput must answer the JiuwenSwarm approval question with deny");
  const requestsAfterS1 = await ok<Array<{ sessionId: string; state: string }>>("/api/permission-requests?sessionId=" + encodeURIComponent(session.id));
  assert.deepEqual(requestsAfterS1, [], "no permission request may be created for the auto-denied approval");
  const eventsS1 = await ok<Array<{ event: { type: string } }>>(`${path}/runs/${runS1.id}/events`);
  assert.ok(!eventsS1.some((row) => row.event?.type === "permission.required"), "no permission card event may be emitted");
  assert.ok(Date.now() - beforeS1 < 30_000, "the deny is immediate, not a timeout");

  // ---- Run S2: same session, human input allowed. The bridge must open a card
  // and wait for the decision, so Run S1's deny cannot have come from a dead bridge.
  mainResponse = undefined;
  answerPromise = undefined;
  answerSeen = undefined;
  const runS2 = await ok<SessionRun>(`${path}/runs`, {
    content: "Ask JiuwenSwarm to stop a card-requiring tool with human input allowed.",
    agentLimits: {},
  });
  const card = await waitFor(async () => {
    const rows = await ok<Array<{ id: string; state: string; resource?: string; toolCallId?: string }>>("/api/permission-requests?sessionId=" + encodeURIComponent(session.id));
    return rows.find((row) => row.state === "pending");
  }, "the approval card");
  assert.equal(card.resource, "workspace-code", "the card names the canonical resource for run_shell");
  const decided = await call(`/api/permission-requests/${card.id}/decision`, { decision: "deny" });
  assert.equal(decided.status, 200, decided.text);
  const answerS2 = await waitFor(async () => answerPromise ? answerPromise : undefined, "the answered JiuwenSwarm approval");
  assert.equal(answerS2, "deny", "the user's deny is forwarded to JiuwenSwarm");
  await waitRun(path, runS2.id);

  // ---- Run S3: the same session switched to always_allow. A decision that
  // needs no card must be honored under disableHumanInput, exactly as it is
  // without the limit; the bridge answers allow and still opens no card.
  await ok(`/api/sessions/${session.id}`, { approvalMode: "always_allow" }, "PATCH", 200);
  mainResponse = undefined;
  answerPromise = undefined;
  answerSeen = undefined;
  const runS3 = await ok<SessionRun>(`${path}/runs`, {
    content: "Ask JiuwenSwarm for an always_allow approval with human input disabled.",
    agentLimits: { disableHumanInput: true },
  });
  const answerS3 = await waitFor(async () => answerPromise ? answerPromise : undefined, "the JiuwenSwarm approval answer under always_allow");
  assert.equal(answerS3, "allow_once", "always_allow is honored: the bridge answers allow without a card");
  const eventsS3 = await ok<Array<{ event: { type: string } }>>(`${path}/runs/${runS3.id}/events`);
  assert.ok(!eventsS3.some((row) => row.event?.type === "permission.required"), "no permission card event under always_allow");
  await waitRun(path, runS3.id);

  // ---- Run S4: back to ask_for_dangerous with a standing grant for the
  // resource. S4a (human input allowed) opens a card that the user answers
  // allow_matching, which creates the grant. S4b (human input disabled) asks
  // the same resource: the grant authorizes it without a card, so the bridge
  // must answer allow rather than deny.
  await ok(`/api/sessions/${session.id}`, { approvalMode: "ask_for_dangerous" }, "PATCH", 200);
  mainResponse = undefined;
  answerPromise = undefined;
  answerSeen = undefined;
  const runS4a = await ok<SessionRun>(`${path}/runs`, {
    content: "Ask JiuwenSwarm to establish a standing grant for the resource.",
    agentLimits: {},
  });
  const grantCard = await waitFor(async () => {
    const rows = await ok<Array<{ id: string; state: string; resource?: string }>>("/api/permission-requests?sessionId=" + encodeURIComponent(session.id));
    return rows.find((row) => row.state === "pending");
  }, "the card that will create the grant");
  const granted = await call(`/api/permission-requests/${grantCard.id}/decision`, { decision: "allow_matching" });
  assert.equal(granted.status, 200, granted.text);
  await waitFor(async () => answerPromise ? answerPromise : undefined, "the allow_matching answer forwarded to JiuwenSwarm");
  await waitRun(path, runS4a.id);
  const grants = await ok<Array<{ resource: string; scope: string; state: string }>>("/api/permission-grants");
  assert.ok(grants.some((grant) => grant.resource === "workspace-code" && grant.scope === "session" && grant.state === "active"), `a standing grant exists for the resource: ${JSON.stringify(grants)}`);

  mainResponse = undefined;
  answerPromise = undefined;
  answerSeen = undefined;
  const runS4b = await ok<SessionRun>(`${path}/runs`, {
    content: "Ask JiuwenSwarm to approve a granted resource with human input disabled.",
    agentLimits: { disableHumanInput: true },
  });
  const answerS4 = await waitFor(async () => answerPromise ? answerPromise : undefined, "the JiuwenSwarm approval answer under a standing grant");
  assert.equal(answerS4, "allow_once", "a standing grant is honored: the bridge answers allow without a card");
  const eventsS4 = await ok<Array<{ event: { type: string } }>>(`${path}/runs/${runS4b.id}/events`);
  assert.ok(!eventsS4.some((row) => row.event?.type === "permission.required"), "no permission card event under a standing grant");
  const pendingAfterS4 = await ok<Array<{ id: string; state: string }>>("/api/permission-requests?sessionId=" + encodeURIComponent(session.id));
  assert.ok(!pendingAfterS4.some((row) => row.state === "pending"), "no pending request is left behind by either authorized run");
  await waitRun(path, runS4b.id);
});
