// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import type { TestContext } from "node:test";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { appendEvolveDirection, isEvolveRunActive } from "../../packages/schema/src/index.js";
import type { EvolveEventRecord, EvolveRun, EvolveRunSummary, ScientificArtifact, ScientificArtifactVersion, Session, SessionDetail } from "../../packages/schema/src/index.js";
import { notificationPrompt } from "../../services/api/src/notification-dispatch.js";
import { waitFor } from "../../services/api/src/native-artifact.fixture.js";
import { modelToolText } from "../helpers/swarm-model-result.fixture.js";
import { ownedHttp, sandboxedRunnerFixture } from "../../services/api/src/http.fixture.js";
import { cleanupTempDir } from "../../services/api/src/testing/temp-dir.js";
import { createTest } from "../support/tagged/compat.mjs";
import { swarmArtifactFixture, verifySwarmRuntime } from "./swarm-runtime.fixture.js";

const { test, before } = createTest(import.meta.url, {
  tags: ["category:st", "tier:l2", "model:mock", "os:linux", "arch:amd64", "arch:arm64", "swarm:required", "status:external", "fixture:sdk"],
});
before(verifySwarmRuntime);

const repo = fileURLToPath(new URL("../../", import.meta.url));
const execute = promisify(execFile);
type WireTool = { tool_call_id?: string; role: string; content: string };

function researchProvider() {
  const input: Array<Record<string, unknown>> = [];
  const control = { failFirst: false, hold: undefined as Promise<void> | undefined };
  const evolve = {
    judge: [] as string[],
    mutations: [] as string[],
    score: undefined as ((prompt: string) => string) | undefined,
    rewrite: undefined as ((prompt: string) => string | Promise<string>) | undefined,
  };
  const respond = async (body: Record<string, unknown>, response: ServerResponse) => {
    if (!Array.isArray(body.messages)) return false;
    const content: unknown = body.messages.at(-1)?.content;
    if (typeof content !== "string") return false;
    let answer: string;
    if (response.req.headers.authorization === "Bearer owned-evolve-judge" && evolve.score) {
      evolve.judge.push(content);
      answer = evolve.score(content);
    } else if (content.startsWith("You are rewriting a piece of writing") && evolve.rewrite) {
      evolve.mutations.push(content);
      answer = await evolve.rewrite(content);
    } else {
      if (!content.startsWith("{")) return false;
      let stage: Record<string, unknown>;
      try { stage = JSON.parse(content) as Record<string, unknown>; }
      catch { return false; }
      if (typeof stage.objective !== "string" || typeof stage.materials !== "string") return false;
      input.push(stage);
      if (control.hold) await control.hold;
      const parents = stage.selectedParentIds;
      const payload = Array.isArray(parents)
        ? { candidates: [{ parentId: parents[0], direction: "Owned calibration direction", hypothesis: "Paired readings reduce drift." }], reason: "One calibration direction" }
        : { text: "Owned calibration assessment", score: 6, strengths: [], failureModes: [], uncertainties: [], evidenceGaps: [], recommendedNextMoves: [], constraintFlags: [], confidence: .7 };
      answer = control.failFirst && input.length === 1 ? "invalid first calibration reply" : JSON.stringify(payload);
    }
    if (response.destroyed) return true;
    const usage = { prompt_tokens: 17, completion_tokens: 11, total_tokens: 28 };
    if (body.stream) {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: answer }, finish_reason: "stop" }], usage })}\n\ndata: [DONE]\n\n`);
    } else {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: answer }, finish_reason: "stop" }], usage }));
    }
    return true;
  };
  return { input, control, evolve, respond };
}

async function preparePython() {
  if (process.env.SCIENCE_ST_EVOLVE_PYTHON) return process.env.SCIENCE_ST_EVOLVE_PYTHON;
  const environment = resolve(repo, "services/evolve/.venv");
  await execute("uv", ["sync", "--project", "services/evolve", "--locked"], {
    cwd: repo, env: { ...process.env, UV_PROJECT_ENVIRONMENT: environment }, timeout: 180_000,
  });
  return resolve(environment, "bin/python");
}

type StreamFault = "malformed-records" | "duplicate-record" | "torn-terminal";
type SearchTransport = { firstRun?: "unavailable" | "empty" | "unauthorized"; streamFault?: StreamFault; beforeStop?: () => Promise<void> };

async function relaySearchStream(incoming: IncomingMessage, outgoing: ServerResponse, fault: StreamFault) {
  const headers = { ...incoming.headers };
  delete headers["content-length"];
  outgoing.writeHead(incoming.statusCode!, headers);
  let first = true;
  for await (const line of createInterface({ input: incoming, crlfDelay: Infinity })) {
    if (outgoing.destroyed) return;
    if (!line) continue;
    const record = JSON.parse(line) as EvolveEventRecord;
    if (fault === "torn-terminal" && record.event.type === "search_finished") {
      outgoing.write(line.slice(0, Math.floor(line.length / 2)));
      continue;
    }
    outgoing.write(`${line}\n`);
    if (first) {
      first = false;
      if (fault === "duplicate-record") outgoing.write(`${line}\n`);
      if (fault === "malformed-records") outgoing.write('\n{"ownedCorruptFrame":\n{"sequence":999999,"createdAt":"owned-invalid-without-event"}\n');
    }
  }
  outgoing.end();
}

async function observeSearchTransport(t: TestContext, origin: string, options: SearchTransport) {
  const requests = { runs: 0, probes: 0, stops: 0 };
  const proxy = await ownedHttp((incoming, outgoing) => {
    const address = new URL(incoming.url!, origin);
    if (incoming.method === "POST" && address.pathname === "/probe") requests.probes++;
    const startsRun = incoming.method === "POST" && address.pathname === "/runs";
    if (startsRun) requests.runs++;
    if (startsRun && requests.runs === 1 && options.firstRun !== undefined) {
      incoming.resume();
      const status = options.firstRun === "unavailable" ? 503 : options.firstRun === "unauthorized" ? 401 : 200;
      outgoing.writeHead(status, { "content-type": status === 200 ? "application/x-ndjson" : "application/json" });
      outgoing.end(status === 200 ? undefined : JSON.stringify({ diagnostic: "Owned upstream details" }));
      return;
    }
    void (async () => {
      // Readiness has its own 'readiness-...' stop probe. Gate only persisted run IDs.
      if (incoming.method === "POST" && /^\/runs\/[a-f0-9-]{36}\/stop$/u.test(address.pathname)) {
        requests.stops++;
        await options.beforeStop?.();
      }
      if (outgoing.destroyed) return;
      const forward = httpRequest(address, { method: incoming.method, headers: incoming.headers }, response => {
        if (startsRun && options.streamFault && response.statusCode === 200) {
          void relaySearchStream(response, outgoing, options.streamFault).catch(error => outgoing.destroy(error));
          return;
        }
        outgoing.writeHead(response.statusCode!, response.headers);
        response.pipe(outgoing);
      });
      forward.on("error", error => outgoing.destroy(error));
      outgoing.once("close", () => forward.destroy());
      incoming.pipe(forward);
    })().catch(error => outgoing.destroy(error));
  });
  t.after(proxy.close);
  return { url: proxy.url, requests };
}

async function setup(t: TestContext, transport?: SearchTransport) {
  const python = await preparePython();
  const directory = await mkdtemp(resolve(tmpdir(), "owned-research-wire-"));
  const internalToken = "owned-research-sidecar";
  const processLogs: string[] = [];
  const sidecar = spawn(python, ["-m", "uvicorn", "sciencediscovery_evolve.server:app", "--host", "127.0.0.1", "--port", "0"], {
    cwd: repo, env: { ...process.env, PYTHONPATH: resolve(repo, "services/evolve/src"),
      SCIENCE_AGENT_DATA_DIR: directory, SCIENCE_AGENT_EVOLVE_INTERNAL_TOKEN: internalToken },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let processError: Error | undefined;
  let closeControl: (() => Promise<void>) | undefined;
  sidecar.on("error", error => { processError = error; });
  for (const stream of [sidecar.stdout, sidecar.stderr]) stream.on("data", chunk => processLogs.push(String(chunk)));
  const stopSidecar = async () => {
    if (sidecar.pid && sidecar.exitCode === null && sidecar.signalCode === null) {
      const exited = new Promise<void>(done => sidecar.once("exit", () => done()));
      sidecar.kill("SIGTERM");
      const force = setTimeout(() => sidecar.kill("SIGKILL"), 5_000);
      try { await exited; } finally { clearTimeout(force); }
    }
  };
  const teardown = async () => {
    try { await closeControl?.(); }
    finally {
      try { await stopSidecar(); }
      finally { await cleanupTempDir(directory, { label: "owned-research-wire dataDir" }); }
    }
  };
  let finalCleanupRegistered = false;
  // Registered before the fixture so a setup failure still stops the sidecar.
  // A successful setup yields to the final hook below, which runs after the
  // fixture's API/model close hooks because node:test runs after hooks FIFO.
  t.after(async () => { if (!finalCleanupRegistered) await teardown(); });
  const origin = await waitFor(async () => {
    if (processError) throw processError;
    const log = processLogs.join("");
    assert.equal(sidecar.exitCode, null, log);
    return /Uvicorn running on (http:\/\/127\.0\.0\.1:\d+)/.exec(log)?.[1];
  }, Boolean, 30_000);
  assert.ok(origin);
  const boundary = transport ? await observeSearchTransport(t, origin, transport) : undefined;
  const engine = researchProvider();
  // F16 (issue #1690): switching a Session to `always_allow` requires a provider
  // with a proven sandbox, so point the API at a Runner that reports one.
  const runner = await sandboxedRunnerFixture(t);
  const fixture = await swarmArtifactFixture(t, { dataDir: directory, evolve: { url: boundary?.url ?? origin, internalToken }, runnerUrl: runner.url },
    engine.respond, undefined, { isolateBackgroundWakes: true });
  closeControl = fixture.api.stop;
  t.after(teardown);
  finalCleanupRegistered = true;
  const readiness = await fixture.api.request("/api/evolve/status");
  assert.equal(readiness.status, 200);
  assert.equal((await readiness.json() as { state: string }).state, "ready", processLogs.join(""));

  const tool = async (name: string, args: Record<string, unknown>, prompt: string) => {
    const firstRequest = fixture.modelRequests.length;
    const id = `owned-research-${firstRequest}`;
    fixture.planned.push({ id, name, arguments: args, prompt });
    const run = await fixture.start(prompt);
    const terminal = await fixture.settle(run);
    assert.equal(terminal.status, "completed", terminal.error ?? "Research tool run did not complete");
    const message = fixture.modelRequests.slice(firstRequest).flatMap(request => request.messages as WireTool[])
      .find(message => message.role === "tool" && message.tool_call_id === id);
    assert.ok(message, `The provider must see the result of ${name}`);
    const response = await fixture.api.request(`/api/sessions/${fixture.sessionId}/runs/${run.id}/events`);
    assert.equal(response.status, 200);
    const events = await response.json() as Array<{ event: { type: string; trace?: { name: string } } }>;
    assert.equal(events.filter(row => row.event.type === "tool.completed" && row.event.trace?.name === name).length, 1);
    return modelToolText(message.content);
  };

  const importSnapshot = async (researchId: string, value: { sessionId?: string; objective?: string; updatedAt?: string } = {}) => {
    const response = await fetch(`${origin}/idea-tree/research/command`, {
      method: "POST", headers: { authorization: `Bearer ${internalToken}`, "content-type": "application/json" },
      signal: AbortSignal.timeout(15_000), body: JSON.stringify({
        operation: "import", projectId: fixture.project.id, sessionId: value.sessionId ?? fixture.sessionId,
        snapshot: {
          research: { id: researchId, objective: value.objective ?? "Compare calibration approaches", status: "paused",
            updatedAt: value.updatedAt ?? "2026-06-12T00:00:00Z", settings: {} },
          graph: { nodes: [
            { id: "ROOT", kind: "direction", depth: 0, parentId: null, hypothesis: "Initial comparison", insight: "Recheck drift before publishing" },
            { id: "owned-direction", kind: "direction", depth: 1, parentId: "ROOT", hypothesis: "Discarded extreme", score: 4 },
            { id: "owned-candidate", kind: "candidate", depth: 2, parentId: "owned-direction", hypothesis: "Paired calibration", status: "complete", score: 8, insight: "Repeat once" },
          ] },
        },
      }),
    });
    assert.equal(response.status, 200, await response.clone().text());
  };

  const listSearches = async () => {
    const response = await fixture.api.request(`/api/evolve/runs?sessionId=${fixture.sessionId}`);
    assert.equal(response.status, 200, await response.clone().text());
    return response.json() as Promise<EvolveRun[]>;
  };
  const proposeEvolve = async (proposal: Record<string, unknown>, prompt: string) => {
    const settings = await fixture.api.json(`/api/sessions/${fixture.sessionId}`, { approvalMode: "always_allow" }, "PATCH");
    assert.equal(settings.status, 200, await settings.clone().text());
    return tool("create_evolve_run", {
      mode: "llm_judge", statement: "Improve a calibration summary", howScored: "Explicit reporting of the reference reading",
      expansions: 16, workers: 1, ...proposal,
    }, prompt);
  };
  const judgeProposal = async () => {
    const response = await fixture.api.json("/api/models", {
      name: "Owned Evolve Judge", model: "owned-judge", apiProtocol: "openai-chat-completions", apiVariant: "openai",
      apiToken: "owned-evolve-judge", baseUrl: fixture.modelUrl,
    }, "POST");
    assert.equal(response.status, 201, await response.clone().text());
    const judge = await response.json() as { id: string };
    return {
      algorithm: "puct", judgeModelId: judge.id, startingPointText: evolveSeed, rubric: evolveRubric, expansions: 4,
      split: { gateShards: 8, rolloutShards: 4, seed: 13, shardRows: 1, testShards: 0 },
    };
  };
  const evolveRun = async (id: string) => {
    const run = (await listSearches()).find(item => item.id === id);
    assert.ok(run, `Missing Evolve search ${id} in its session catalog`);
    return run;
  };
  const researchPath = `/api/sessions/${fixture.sessionId}/idea-tree/research`;
  const parameters = async (overrides: Record<string, unknown> = {}) => {
    const saved = await fixture.api.json("/api/settings/idea-tree", { explorationIntensity: "quick", maxDepth: 1, maxNodes: 2, ...overrides });
    assert.equal(saved.status, 200, await saved.clone().text());
  };
  const currentResearch = async (id: string, includeMaterials = false) => {
    const response = await fixture.api.json(researchPath, { operation: "get", researchId: id, ...(includeMaterials ? { includeMaterials } : {}) }, "POST");
    assert.equal(response.status, 200, await response.clone().text());
    return response.json() as Promise<{ research: { id: string; status: string; reason?: string; tokens: number; objective: string; materials?: string };
      graph: { nodes: Array<{ kind: string; hypothesis: string; score?: number }> } }>;
  };
  const createResearch = async (objective: string, materials: string) => {
    const result = JSON.parse(await tool("create_idea_research", { objective, materials }, "Start the selected calibrated Idea Tree workflow."));
    assert.equal(typeof result.researchId, "string", JSON.stringify(result));
    return result.researchId as string;
  };
  const terminalResearch = async (id: string) => waitFor(() => currentResearch(id),
    view => !["running", "pausing"].includes(view.research.status), 30_000);
  return { ...fixture, boundary, createResearch, currentResearch, engine, evolveRun, importSnapshot, judgeProposal, listSearches, parameters, proposeEvolve,
    researchPath, terminalResearch, tool };
}

const evolveSeed = "Initial measurement: 17 units at the reference mark.";
const evolveWinner = "Reference mark: 17 units. The three equal readings support this measurement.";
const evolveRubric = "Award up to 10 for reporting the traceable calibration reading and its repeats.";
const evolveGrade = (prompt: string) => prompt.includes(evolveWinner) ? "9" : prompt.includes(evolveSeed) ? "6" : "2";

test("background wakes cannot take a research tool before or during discovery", async t => {
  const f = await swarmArtifactFixture(t, {}, undefined, undefined, { isolateBackgroundWakes: true });
  const owner = { sessionId: f.sessionId, agentId: "main" };
  const notice = notificationPrompt({ ...owner, epoch: 1, agentEpoch: 1, notifications: [
    { ...owner, kind: "background", id: "done", sourceId: "search", message: "Search finished.", createdAt: 1 },
  ] });
  const prompt = "Read the finished search.";
  const request = async (content: string) => {
    const messages = [{ role: "user", content: notice },
      { role: "user", content: `Incoming message: ${JSON.stringify({ content })}` }];
    const response = await fetch(`${f.modelUrl}/chat/completions`, {
      method: "POST", body: JSON.stringify({ stream: true, messages, tools: [{ function: { name: "tool_search" } }] }),
    });
    assert.equal(response.status, 200);
    return response.text();
  };
  f.planned.push({ name: "get_evolve_run", arguments: { runId: "search" }, prompt });
  f.control.fail = true;
  assert.doesNotMatch(await request(notice), /tool_calls/);
  f.control.fail = false;
  assert.doesNotMatch(await request("An unrelated request."), /tool_calls/);
  assert.match(await request(prompt + "\n\n" + notice), /"name":"tool_search"/);
  assert.doesNotMatch(await request(notice), /tool_calls/);
  assert.match(await request(prompt), /"name":"get_evolve_run"/);
  assert.equal(f.planned.length, 0);
  assert.equal(f.backgroundWakes.length, 2);
  assert.equal(f.modelRequests.length, 3);
});

test("an Agent reads the effective Evolve caps and both algorithm ceilings without allocating a search", async t => {
  const f = await setup(t);
  const before = await f.listSearches();
  const budget = await f.tool("get_evolve_budget", {}, "Read the proposed budget before committing any work.");
  assert.match(budget, /Thinking the run will record: auto/u);
  assert.match(budget, /Per-call ceiling: openevolve 128000, puct 96000 tokens/u);
  assert.match(budget, /Run total: 600000 tokens, 7200s/u);
  assert.deepEqual(await f.listSearches(), before);
});

test("a disabled thinking request on a model without a control field returns reasoning limits and explains why", async t => {
  const f = await setup(t);
  const budget = await f.tool("get_evolve_budget", { thinking: "disabled" }, "Explain the quiet-budget request on this gateway.");
  assert.match(budget, /Thinking the run will record: enabled/u);
  assert.match(budget, /has no thinking-control field/u);
  assert.match(budget, /openevolve 128000, puct 96000 tokens/u);
});

test("the Evolve spend checkpoint exposes the requested effort without changing the saved session configuration", async t => {
  const f = await setup(t);
  const path = `/api/sessions/${f.sessionId}`;
  const before = await (await f.api.request(path)).json() as SessionDetail;
  const budget = await f.tool("get_evolve_budget", { thinking: "enabled", thinkingEffort: "medium" }, "Price the medium-effort option.");
  assert.match(budget, /Thinking the run will record: enabled/u);
  assert.match(budget, /Thinking effort: medium/u);
  const after = await (await f.api.request(path)).json() as SessionDetail;
  assert.equal(after.thinkingEffort, before.thinkingEffort);
});

test("an empty Evolve history returns actionable model feedback and no search side effect", async t => {
  const f = await setup(t);
  const before = await f.listSearches();
  const outcome = await f.tool("get_evolve_run", {}, "Find the prior evolution result, if any.");
  assert.match(outcome, /this session has no searches yet/i);
  assert.doesNotMatch(outcome, /<best_candidate/u);
  assert.deepEqual(await f.listSearches(), before);
});

test("an unknown graph handle is reduced to its Evolve run identifier in the returned diagnostic", async t => {
  const f = await setup(t);
  const result = await f.tool("get_evolve_run", { runId: "  subtask:evolve:owned-missing-search  " }, "Read the search named by the graph handle.");
  assert.match(result, /no such search: owned-missing-search\./iu);
  assert.doesNotMatch(result, /subtask:evolve:/u);
});

test("a read-only check of an empty Idea Tree answers the model without creating sidecar state", async t => {
  const f = await setup(t);
  const result = JSON.parse(await f.tool("get_idea_research", {}, "Check whether this notebook has Idea Tree research."));
  assert.deepEqual(result, { message: "This session has no Idea Tree research yet." });
  const response = await f.api.request(`/api/sessions/${f.sessionId}/idea-tree/research`);
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json() as { items: unknown[] }).items, []);
});

test("an imported Idea Tree is projected to candidate findings while preserving the root insight", async t => {
  const f = await setup(t);
  const researchId = "owned-imported-research";
  await f.importSnapshot(researchId);
  const result = JSON.parse(await f.tool("get_idea_research", { researchId }, "Read the chosen Idea Tree's candidate findings."));
  assert.equal(result.id, researchId);
  assert.equal(result.status, "paused");
  assert.equal(result.insight, "Recheck drift before publishing");
  assert.deepEqual(result.candidates, [{ id: "owned-candidate", hypothesis: "Paired calibration", status: "complete", score: 8, insight: "Repeat once" }]);
  assert.doesNotMatch(JSON.stringify(result.candidates), /Discarded extreme/u);
});

test("Idea Tree latest lookup selects the most recent snapshot after Control restart", async t => {
  const f = await setup(t);
  await f.importSnapshot("owned-earlier", { objective: "Earlier objective", updatedAt: "2026-06-12T00:00:00Z" });
  await f.importSnapshot("owned-recent", { objective: "Latest objective", updatedAt: "2026-06-16T00:00:00Z" });
  await f.api.stop();
  await f.api.start();
  const result = JSON.parse(await f.tool("get_idea_research", {}, "Summarize the latest archived research snapshot."));
  assert.equal(result.id, "owned-recent");
  assert.equal(result.objective, "Latest objective");
  assert.doesNotMatch(JSON.stringify(result), /Earlier objective/u);
});

test("a sibling transcript gets an explicit research absence instead of another session's candidate synopsis", async t => {
  const f = await setup(t);
  const response = await f.api.json(`/api/projects/${f.project.id}/sessions`, { title: "Separate research owner" }, "POST");
  assert.equal(response.status, 201, await response.clone().text());
  const sibling = await response.json() as Session;
  await f.importSnapshot("owned-sibling-research", { sessionId: sibling.id, objective: "Separate non-shared objective" });
  const result = await f.tool("get_idea_research", { researchId: "owned-sibling-research" }, "Check whether the other research is available here.");
  assert.match(result, /research.*not found/iu);
  assert.doesNotMatch(result, /Separate non-shared objective|Paired calibration/u);
  const source = await f.api.json(`/api/sessions/${sibling.id}/idea-tree/research`, { operation: "get", researchId: "owned-sibling-research" }, "POST");
  assert.equal(source.status, 200, await source.clone().text());
});

test("a real Agent tool opens an Idea Tree whose independently evaluated result is available through the Control API", async t => {
  const f = await setup(t);
  await f.parameters();
  const objective = "Compare the drift of two owned instrument readings";
  const materials = "Reference R-461 reported stable repeated samples.";
  const id = await f.createResearch(objective, materials);
  const settled = await f.terminalResearch(id);
  assert.equal(settled.research.status, "completed", settled.research.reason ?? "Idea Tree did not settle successfully");
  assert.equal(settled.research.objective, objective);
  assert.equal(settled.research.materials, undefined);
  assert.equal((await f.currentResearch(id, true)).research.materials, materials);
  assert.deepEqual(settled.graph.nodes.filter(node => node.kind === "candidate").map(node => [node.hypothesis, node.score]),
    [["Paired readings reduce drift.", 6]]);
  assert.ok(f.engine.input.some(stage => stage.objective === objective && stage.materials === materials));
  const listed = await (await f.api.request(`/api/sessions/${f.sessionId}/runs`)).json() as Array<{ id: string }>;
  const events = await (await f.api.request(`/api/sessions/${f.sessionId}/runs/${listed[0]!.id}/events`)).json() as Array<{ event: { type: string; researchId?: string } }>;
  assert.equal(events.filter(row => row.event.type === "idea_research.created" && row.event.researchId === id).length, 1);
});

test("Idea Tree corrects a malformed first stage reply without publishing a duplicate candidate or losing reported spend", async t => {
  const f = await setup(t);
  await f.parameters();
  f.engine.control.failFirst = true;
  const id = await f.createResearch("Compare two owned calibration layouts", "The input is a repeatable laboratory reference.");
  const result = await f.terminalResearch(id);
  assert.equal(result.research.status, "completed", result.research.reason ?? "Research failed after correction");
  assert.equal(f.engine.input[1]?.previousResponse, "invalid first calibration reply");
  assert.equal(typeof f.engine.input[1]?.correction, "string");
  assert.equal(result.graph.nodes.filter(row => row.kind === "candidate").length, 1);
  assert.equal(result.research.tokens, f.engine.input.length * 28);
});

test("an exhausted Idea Tree admits no stage request and its recorded terminal outcome cannot be resumed", async t => {
  const f = await setup(t);
  await f.parameters({ maxTokens: 1 });
  const id = await f.createResearch("Evaluate a deliberately unaffordable bounded calibration", "Use only this local reference.");
  const result = await f.terminalResearch(id);
  assert.equal(result.research.status, "budget_exhausted");
  assert.equal(result.research.tokens, 0);
  assert.deepEqual(f.engine.input, []);
  const refused = await f.api.json(f.researchPath, { operation: "continue", researchId: id }, "POST");
  assert.equal(refused.status, 400);
  assert.match(await refused.text(), /exhausted its token budget/u);
  assert.deepEqual(await f.currentResearch(id), result);
});

test("a user can pause an Idea Tree during a held provider response and explicitly continue the same research", async t => {
  const f = await setup(t);
  await f.parameters();
  const gate = Promise.withResolvers<void>();
  f.engine.control.hold = gate.promise;
  t.after(() => gate.resolve());
  const id = await f.createResearch("Recover a paused calibration tree", "Hold the first observation until checking the pause.");
  await waitFor(async () => f.engine.input.length, count => count === 1, 15_000);
  const paused = await f.api.json(f.researchPath, { operation: "pause", researchId: id }, "POST");
  assert.equal(paused.status, 200, await paused.clone().text());
  assert.equal((await f.terminalResearch(id)).research.status, "paused");
  assert.equal(f.engine.input.length, 1);
  f.engine.control.hold = undefined;
  gate.resolve();
  const continued = await f.api.json(f.researchPath, { operation: "continue", researchId: id }, "POST");
  assert.equal(continued.status, 200, await continued.clone().text());
  const result = await f.terminalResearch(id);
  assert.equal(result.research.id, id);
  assert.equal(result.research.status, "completed", result.research.reason ?? "Continued research did not complete");
  assert.equal(result.graph.nodes.filter(node => node.kind === "candidate").length, 1);
});

test("Evolve asks the Agent to supply starting bytes before allocating a search", async t => {
  const f = await setup(t);
  const before = await f.listSearches();
  const result = await f.proposeEvolve({}, "Propose the initial calibration narrative when no draft has been provided.");
  assert.match(result, /the search did not start: there is no starting point.*startingPointPath.*startingPointText/u);
  assert.deepEqual(await f.listSearches(), before);
});

test("Evolve rejects a worker count whose first search wave cannot fit the requested expansions", async t => {
  const f = await setup(t);
  const before = await f.listSearches();
  const result = await f.proposeEvolve({ startingPointText: "Reference reading: 22", expansions: 4, workers: 8 },
    "Check an intentionally oversized first worker wave.");
  assert.match(result, /8 workers needs at least \d+ expansions/u);
  assert.deepEqual(await f.listSearches(), before);
});

test("a dataset Evolve proposal without its label column reaches an actionable refusal and creates no search", async t => {
  const f = await setup(t);
  const dataset = await f.upload("owned-reference.csv", "observation,reading\n0,22\n1,24\n");
  const before = await f.listSearches();
  const result = await f.proposeEvolve({ mode: "dataset_metric", startingPointText: "def predict(row): return 22",
    datasetPath: dataset, metric: "mae" }, "Identify the missing dataset field before scoring begins.");
  assert.match(result, /dataset_metric needs the column to predict/u);
  assert.deepEqual(await f.listSearches(), before);
});

test("Evolve refuses competing inline and file evaluator definitions before scoring either one", async t => {
  const f = await setup(t);
  const evaluator = await f.upload("scoring.py", "# Separate evaluator bytes\n");
  const before = await f.listSearches();
  const result = await f.proposeEvolve({ mode: "custom_script", startingPointText: "def predict(row): return 22",
    evaluatorPath: evaluator, evaluatorSource: "# Competing inline evaluator" }, "Check which evaluator would be frozen.");
  assert.match(result, /takes evaluatorSource or evaluatorPath, not both/u);
  assert.deepEqual(await f.listSearches(), before);
});

test("an Evolve test gate refuses to run mutable tests before opening a scoring process", async t => {
  const f = await setup(t);
  const entrypoint = await f.upload("instrument.py", "VALUE = 22\n");
  const before = await f.listSearches();
  const result = await f.proposeEvolve({ mode: "test_gate", testCmd: "python -m unittest", entrypointPath: entrypoint },
    "Check a test-based measurement with no frozen test files.");
  assert.match(result, /test_gate must freeze the test paths/u);
  assert.deepEqual(await f.listSearches(), before);
});

test("Evolve names the unreadable workspace starting point in its model-facing refusal", async t => {
  const f = await setup(t);
  const before = await f.listSearches();
  const result = await f.proposeEvolve({ startingPointPath: "missing-calibration-draft.md", rubric: "Check the reference value",
    split: { gateShards: 8, rolloutShards: 4, seed: 13, shardRows: 1, testShards: 0 } },
    "Use the draft from an intentionally missing workspace file.");
  assert.match(result, /did not start.*startingPointPath.*missing-calibration-draft\.md/u);
  assert.deepEqual(await f.listSearches(), before);
});

test("Evolve validates the saved JSON shape when a proposal targets editable fields in a workspace file", async t => {
  const f = await setup(t);
  const baseline = await f.upload("calibration.json", '[{"reading":22}]');
  const before = await f.listSearches();
  const result = await f.proposeEvolve({ startingPointPath: baseline, editableFields: ["reading"], rubric: "Check the reference value",
    split: { gateShards: 8, rolloutShards: 4, seed: 13, shardRows: 1, testShards: 0 } },
    "Check whether a JSON array can be a directed starting point.");
  assert.match(result, /editableFields requires a JSON object starting point/u);
  assert.deepEqual(await f.listSearches(), before);
});

test("Evolve reads the saved evaluator bytes and names the missing result-file contract marker", async t => {
  const f = await setup(t);
  const scorer = await f.upload("incomplete-scorer.py", "import os\nshards = os.environ['SCIENCE_AGENT_SHARDS']\n");
  const before = await f.listSearches();
  const result = await f.proposeEvolve({ mode: "custom_script", startingPointText: "def predict(row): return 22",
    evaluatorPath: scorer, split: { gateShards: 8, rolloutShards: 4, seed: 13, shardRows: 1, testShards: 0 } },
    "Check how the saved scorer should publish its result.");
  assert.match(result, /never mentions SCIENCE_AGENT_RESULT/u);
  assert.deepEqual(await f.listSearches(), before);
});

test("a malformed user-confirmed Evolve direction refuses an otherwise complete Agent request", async t => {
  const f = await setup(t);
  const before = await f.listSearches();
  const prompt = appendEvolveDirection("/evolve-design Refine the owned reading", {
    baseline: '{"reading":22}', editable: ["absentField"],
  });
  const result = await f.proposeEvolve({ startingPointText: '{"reading":21}', rubric: "Check the reference value",
    split: { gateShards: 8, rolloutShards: 4, seed: 13, shardRows: 1, testShards: 0 } }, prompt);
  assert.match(result, /user-selected JSON or field list is invalid.*Reopen the Evolve direction card/u);
  assert.deepEqual(await f.listSearches(), before);
});

test("a valid user-confirmed JSON direction prevents a test-gate proposal from replacing its baseline", async t => {
  const f = await setup(t);
  const entrypoint = await f.upload("instrument.py", "VALUE = 22\n");
  const before = await f.listSearches();
  const prompt = appendEvolveDirection("/evolve-design Refine the owned reading", {
    baseline: '{"reading":22}', editable: ["reading"],
  });
  const result = await f.proposeEvolve({ mode: "test_gate", testCmd: "python -m unittest", entrypointPath: entrypoint,
    frozenGlobs: ["tests/*.py"] }, prompt);
  assert.match(result, /user selected a JSON baseline.*Choose a scoring mode that evaluates it as the candidate/u);
  assert.deepEqual(await f.listSearches(), before);
});

test("Evolve rejects a dataset whose held-out gate is smaller than its rollout group before opening a scoring run", async t => {
  const f = await setup(t);
  const dataset = await f.upload("owned-calibration-dataset.csv", "sample,reading\n1,17\n2,18\n");
  const response = await f.proposeEvolve({ mode: "dataset_metric", datasetPath: dataset,
    startingPointText: "def predict(row): return 17", targetColumn: "reading", metric: "mae",
    split: { gateShards: 8, rolloutShards: 12, seed: 13, shardRows: 1, testShards: 0 },
  }, "Make the proposed gate larger than the model rollout if the study requires it.");
  assert.match(response, /8 gate shards is fewer than the 12 rollout shards/u);
  assert.deepEqual(await f.listSearches(), []);
  assert.deepEqual(f.engine.evolve.mutations, []);
});

test("the Swarm Evolve judge receives a rubric requirement before paying for any grading calls", async t => {
  const f = await setup(t);
  const proposed = await f.judgeProposal();
  f.engine.evolve.score = () => "6";
  const result = await f.proposeEvolve({ ...proposed, rubric: " \t " }, "Check admission of a comparison with a blank rubric.");
  assert.match(result, /llm_judge needs a rubric/u);
  assert.deepEqual(f.engine.evolve.judge, []);
  assert.deepEqual(await f.listSearches(), []);
});

test("a Swarm test gate with frozen test paths still requires the file the candidate would replace", async t => {
  const f = await setup(t);
  const frozen = await f.upload("test_reference.py", "def test_reference(): assert 17 == 17\n");
  const result = await f.proposeEvolve({ mode: "test_gate", testCmd: "python -m unittest", frozenGlobs: [frozen] },
    "Verify the test gate before asking anyone to run the measurement.");
  assert.match(result, /test_gate needs the file a candidate replaces/u);
  assert.deepEqual(await f.listSearches(), []);
  assert.deepEqual(f.engine.evolve.mutations, []);
});

test("Evolve explains the required editable fields to a Swarm NPU proposal before admitting a hardware job", async t => {
  const f = await setup(t);
  const result = await f.proposeEvolve({ mode: "npu_job", startingPointText: '{"reading":17}', evaluatorSource: "print(17)" },
    "Review the owned JSON measurement configuration before planning a hardware job.");
  assert.match(result, /npu_job needs editableFields/u);
  assert.deepEqual(await f.listSearches(), []);
  assert.deepEqual(f.engine.evolve.mutations, []);
});

test("Swarm reads an explicitly pinned older Idea Tree after restart even when a newer snapshot exists", async t => {
  const f = await setup(t);
  await f.importSnapshot("owned-explicit-idea", { objective: "Calibrate the original instrument", updatedAt: "2026-06-12T00:00:00Z" });
  await f.importSnapshot("owned-most-recent-idea", { objective: "Calibrate a different instrument", updatedAt: "2026-06-14T00:00:00Z" });
  await f.api.stop();
  await f.api.start();
  const text = await f.tool("get_idea_research", { researchId: "owned-explicit-idea" }, "Read the older calibration by its exact Idea Tree ID.");
  const result = JSON.parse(text);
  assert.equal(result.id, "owned-explicit-idea");
  assert.equal(result.objective, "Calibrate the original instrument");
  assert.equal(result.candidates[0]?.id, "owned-candidate");
  assert.doesNotMatch(text, /Calibrate a different instrument/u);
});

test("a second Agent request for Idea Tree research during a held stage leaves its first research as the sole owner", async t => {
  const f = await setup(t);
  await f.parameters();
  const gate = Promise.withResolvers<void>();
  f.engine.control.hold = gate.promise;
  t.after(() => gate.resolve());
  const original = await f.createResearch("Complete the original calibration tree", "The controlled reply is held.");
  await waitFor(async () => f.engine.input.length, count => count === 1);
  const duplicate = await f.tool("create_idea_research", { objective: "Competing calibration", materials: "An independent direction" },
    "Check whether a second calibration tree can start now.");
  assert.match(duplicate, /already has running research/u);
  assert.equal(f.engine.input.length, 1);
  const list = await f.api.request(f.researchPath);
  assert.equal(list.status, 200);
  assert.deepEqual((await list.json() as { items: Array<{ research: { id: string } }> }).items.map(item => item.research.id), [original]);
  f.engine.control.hold = undefined;
  gate.resolve();
  assert.equal((await f.terminalResearch(original)).research.status, "completed");
});

test("archiving a completed Idea Tree session preserves its research summary for a later Agent read after restore", async t => {
  const f = await setup(t);
  await f.parameters();
  const id = await f.createResearch("Archive a measured calibration tree", "Use the archived reference.");
  const complete = await f.terminalResearch(id);
  assert.equal(complete.research.status, "completed");
  const session = `/api/sessions/${f.sessionId}`;
  const archived = await f.api.json(`${session}/archive`, {}, "POST");
  assert.equal(archived.status, 200, await archived.clone().text());
  assert.deepEqual(await f.currentResearch(id), complete);
  const restored = await f.api.json(`${session}/restore`, {}, "POST");
  assert.equal(restored.status, 200, await restored.clone().text());
  const model = JSON.parse(await f.tool("get_idea_research", { researchId: id }, "Read the prior calibration now that the session is restored."));
  assert.equal(model.id, id);
  assert.equal(model.status, "completed");
  assert.equal(model.objective, complete.research.objective);
  assert.deepEqual(await f.currentResearch(id), complete);
});

test("a real Evolve search returns the measured winner to JiuwenSwarm and publishes the immutable seed and winner after restart", async t => {
  const f = await setup(t);
  const proposal = await f.judgeProposal();
  f.engine.evolve.score = evolveGrade;
  f.engine.evolve.rewrite = () => `Made the supporting readings explicit.\n\n\`\`\`\n${evolveWinner}\n\`\`\``;
  const started = await f.proposeEvolve(proposal, "Improve the calibration summary against the chosen independent rubric.");
  assert.match(started, /Discrimination probe: starting point 0\.6000, .*0\.2000/u);
  const id = /Search created: ([\w-]+)/u.exec(started)?.[1];
  assert.ok(id, started);
  const finished = await waitFor(() => f.evolveRun(id), run => !isEvolveRunActive(run.status), 60_000);
  assert.equal(finished.status, "succeeded", JSON.stringify(finished.failure));
  const artifacts = `/api/sessions/${f.sessionId}/artifacts`;
  const resultName = `evolve/${id.slice(0, 8)}/evolved.md`;
  const findPublication = async () => {
    const catalog = await f.api.request(artifacts);
    assert.equal(catalog.status, 200);
    return (await catalog.json() as ScientificArtifact[]).find(row => row.logicalName === resultName);
  };
  await waitFor(findPublication, artifact => artifact?.currentVersion === 2);
  await f.api.stop();
  await f.api.start();
  const result = await f.tool("get_evolve_run", { runId: id }, "Read the winning calibration draft after reopening the project.");
  const summary = JSON.parse(result.split("\n")[0]!) as EvolveRunSummary;
  assert.equal(summary.status, "succeeded");
  assert.equal(summary.baselineScore, 0.6);
  assert.equal(summary.bestScore, 0.9);
  assert.equal(summary.bestTestScore, null);
  assert.equal(summary.resultArtifact, resultName);
  assert.ok(result.includes(`<best_candidate>\n${evolveWinner}\n</best_candidate>`), result);
  assert.ok(f.engine.evolve.mutations.some(prompt => prompt.includes(evolveSeed) && prompt.includes(evolveRubric)));
  assert.ok(f.engine.evolve.judge.every(prompt => prompt.includes(evolveRubric)));
  const artifact = await findPublication();
  assert.ok(artifact, result);
  const versions = await f.api.request(`${artifacts}/${artifact.id}/versions`);
  assert.equal(versions.status, 200);
  const rows = (await versions.json() as ScientificArtifactVersion[]).sort((left, right) => left.version - right.version);
  assert.deepEqual(rows.map(row => row.version), [1, 2]);
  const texts = await Promise.all(rows.map(async row => {
    const content = await f.api.request(`/api/sessions/${f.sessionId}/artifact-versions/${row.id}/content`);
    assert.equal(content.status, 200, await content.clone().text());
    return content.text();
  }));
  assert.deepEqual(texts, [evolveSeed, evolveWinner]);
});

test("a flat real Evolve discrimination probe returns both scores and admits no mutation or durable run", async t => {
  const f = await setup(t);
  const proposal = await f.judgeProposal();
  f.engine.evolve.score = prompt => prompt.includes(evolveSeed) ? "5.02" : "5";
  f.engine.evolve.rewrite = () => "This mutation should never have been dispatched.";
  const before = await f.listSearches();
  const result = await f.proposeEvolve(proposal, "Check whether the grading rubric can distinguish the prepared drafts.");
  assert.match(result, /barely moved the score \(0\.5020 vs 0\.5000\)/u);
  assert.ok(f.engine.evolve.judge.some(prompt => prompt.includes(evolveSeed)));
  assert.ok(f.engine.evolve.judge.some(prompt => prompt.includes("This work did some things")));
  assert.deepEqual(f.engine.evolve.mutations, []);
  assert.deepEqual(await f.listSearches(), before);
});

test("an active Evolve search holds its session slot until JiuwenSwarm requests Stop for its recorded ID", async t => {
  const f = await setup(t);
  const proposal = await f.judgeProposal();
  const release = Promise.withResolvers<string>();
  t.after(() => release.resolve(""));
  f.engine.evolve.score = evolveGrade;
  f.engine.evolve.rewrite = () => release.promise;
  const started = await f.proposeEvolve(proposal, "Start the first calibration search and keep its first mutation in flight.");
  const id = /Search created: ([\w-]+)/u.exec(started)?.[1];
  assert.ok(id, started);
  await waitFor(async () => f.engine.evolve.mutations.length, count => count > 0, 30_000);
  const duplicate = await f.proposeEvolve(proposal, "Check admission for an additional search while the first still owns the budget.");
  assert.match(duplicate, /already has a search running/u);
  assert.ok(duplicate.includes(id));
  const request = await f.tool("stop_evolve_run", { runId: id }, "Stop the original calibration search.");
  assert.ok(request.includes(`Stopping search ${id}.`), request);
  release.resolve("");
  const stopped = await waitFor(() => f.evolveRun(id), run => !isEvolveRunActive(run.status), 40_000);
  assert.equal(stopped.status, "stopped");
  const repeat = await f.tool("stop_evolve_run", { runId: id }, "Read the terminal response from a repeated stop.");
  assert.match(repeat, /not running any more \(status: stopped\)/u);
  assert.deepEqual((await f.listSearches()).map(run => run.id), [id]);
});

type ResearchFixture = Awaited<ReturnType<typeof setup>>;

async function launchJudgedSearch(f: ResearchFixture, seed = evolveSeed) {
  const result = await f.proposeEvolve({ ...await f.judgeProposal(), startingPointText: seed },
    "Start the selected calibration comparison with the independent grading model.");
  const id = /Search created: ([\w-]+)/u.exec(result)?.[1];
  assert.ok(id, result);
  return id;
}

const candidateReply = (candidate: string) => `Updated the calibration report.\n\n\`\`\`\n${candidate}\n\`\`\`\n`;

async function scoreEvents(f: ResearchFixture, runId: string, after = 0) {
  const response = await f.api.request(`/api/evolve/runs/${runId}/events?after=${after}`);
  assert.equal(response.status, 200, await response.clone().text());
  return await response.json() as EvolveEventRecord[];
}

function fromEvolveSse(content: string) {
  return content.split("\n\n").filter(Boolean).map(frame => {
    const data = frame.split("\n").find(line => line.startsWith("data: "));
    assert.ok(data, frame);
    const record = JSON.parse(data.slice(6)) as EvolveEventRecord;
    assert.ok(frame.split("\n").includes(`id: ${record.sequence}`));
    return record;
  });
}

test("a JiuwenSwarm search whose seed still scores highest publishes no improvement and reports its measured result", async t => {
  const f = await setup(t);
  const lower = "The updated report omits the reference measurement.";
  f.engine.evolve.score = prompt => prompt.includes(evolveSeed) ? "6" : prompt.includes(lower) ? "4" : "2";
  f.engine.evolve.rewrite = () => candidateReply(lower);
  const id = await launchJudgedSearch(f);
  const run = await waitFor(() => f.evolveRun(id), row => !isEvolveRunActive(row.status), 60_000);
  assert.equal(run.status, "succeeded", JSON.stringify(run.failure));
  assert.equal(run.bestNodeIndex, 0);
  assert.ok(f.engine.evolve.judge.some(prompt => prompt.includes(lower)));
  const outcome = await f.tool("get_evolve_run", { runId: id }, "Read the measured result even though the seed remained best.");
  const report = JSON.parse(outcome.split("\n")[0]!) as EvolveRunSummary;
  assert.equal(report.baselineScore, 0.6);
  assert.equal(report.bestScore, 0.4);
  assert.equal(report.bestCodeHash, undefined);
  assert.equal(report.resultArtifact, undefined);
  assert.doesNotMatch(outcome, /<best_candidate/u);
  const artifacts = await f.api.request(`/api/sessions/${f.sessionId}/artifacts`);
  assert.equal(artifacts.status, 200);
  assert.ok(!(await artifacts.json() as ScientificArtifact[]).some(row => row.logicalName === `evolve/${id.slice(0, 8)}/evolved.md`));
});

test("reopening Control serves the exact Evolve SSE suffix after the last stored cursor for a Swarm-created search", async t => {
  const f = await setup(t);
  f.engine.evolve.score = evolveGrade;
  f.engine.evolve.rewrite = () => candidateReply(evolveWinner);
  const id = await launchJudgedSearch(f);
  const complete = await waitFor(() => scoreEvents(f, id), rows => rows.at(-1)?.event.type === "search_finished", 60_000);
  const seeded = complete.find(row => row.event.type === "seeded");
  assert.ok(seeded);
  const after = seeded.sequence;
  const suffix = complete.filter(row => row.sequence > after);
  assert.ok(suffix.some(row => row.event.type === "expanded"));
  assert.equal(suffix.filter(row => row.event.type === "search_finished").length, 1);
  await f.api.stop();
  await f.api.start();
  const replay = await f.api.request(`/api/evolve/runs/${id}/events?after=${after}`, { headers: { accept: "text/event-stream" } });
  assert.equal(replay.status, 200);
  assert.deepEqual(fromEvolveSse(await replay.text()), suffix);
  assert.deepEqual(await scoreEvents(f, id, complete.at(-1)!.sequence), []);
});

test("disconnecting one live Evolve subscriber does not stop a Swarm search or discard the terminal frame for a second reader", async t => {
  const f = await setup(t);
  const gate = Promise.withResolvers<string>();
  t.after(() => gate.resolve(""));
  f.engine.evolve.score = evolveGrade;
  f.engine.evolve.rewrite = () => gate.promise;
  const id = await launchJudgedSearch(f);
  await waitFor(async () => f.engine.evolve.mutations.length, count => count > 0);
  const abort = new AbortController();
  const url = `/api/evolve/runs/${id}/events`;
  const first = await f.api.request(url, { headers: { accept: "text/event-stream" }, signal: abort.signal });
  const second = await f.api.request(url, { headers: { accept: "text/event-stream" }, signal: AbortSignal.timeout(60_000) });
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  abort.abort();
  assert.ok(isEvolveRunActive((await f.evolveRun(id)).status));
  gate.resolve(candidateReply(evolveWinner));
  const records = fromEvolveSse(await second.text());
  assert.equal(records.at(-1)?.event.type, "search_finished");
  assert.equal(records.filter(row => row.event.type === "search_finished").length, 1);
  assert.equal(new Set(records.map(row => row.sequence)).size, records.length);
  assert.deepEqual(records, await scoreEvents(f, id));
  assert.equal((await f.evolveRun(id)).status, "succeeded");
});

test("an Evolve candidate hash returned by one real Swarm search is absent from a second search's source collection", async t => {
  const f = await setup(t);
  f.engine.evolve.score = evolveGrade;
  f.engine.evolve.rewrite = () => candidateReply(evolveWinner);
  const first = await launchJudgedSearch(f);
  const records = await waitFor(() => scoreEvents(f, first), rows => rows.at(-1)?.event.type === "search_finished", 60_000);
  const candidate = records.find(row => row.event.type === "expanded" && row.event.codeHash)?.event;
  assert.ok(candidate?.type === "expanded" && candidate.codeHash);
  const secondSeed = "A distinct source measurement for the second study.";
  const secondWinner = "Second study: three readings matched the checked 32-unit reference.";
  f.engine.evolve.score = prompt => prompt.includes(secondWinner) ? "9" : prompt.includes(secondSeed) ? "6" : "2";
  f.engine.evolve.rewrite = () => candidateReply(secondWinner);
  const second = await launchJudgedSearch(f, secondSeed);
  await waitFor(() => scoreEvents(f, second), rows => rows.at(-1)?.event.type === "search_finished", 60_000);
  const source = (id: string) => f.api.request(`/api/evolve/runs/${id}/candidates/${encodeURIComponent(candidate.codeHash!)}`);
  const foreign = await source(second);
  assert.equal(foreign.status, 404);
  assert.match(await foreign.text(), /Candidate source not found/u);
  const published = await source(first);
  assert.equal(published.status, 200);
  assert.deepEqual(await published.json(), { hash: candidate.codeHash, source: evolveWinner });
});

test("Desktop-facing Evolve Stop and Retry endpoints preserve a Swarm run that already finished successfully", async t => {
  const f = await setup(t);
  f.engine.evolve.score = evolveGrade;
  f.engine.evolve.rewrite = () => candidateReply(evolveWinner);
  const id = await launchJudgedSearch(f);
  const evidence = await waitFor(() => scoreEvents(f, id), rows => rows.at(-1)?.event.type === "search_finished", 60_000);
  const finished = await f.evolveRun(id);
  assert.equal(finished.status, "succeeded");
  const calls = { judge: f.engine.evolve.judge.length, mutations: f.engine.evolve.mutations.length };
  const stop = await f.api.json(`/api/evolve/runs/${id}/stop`, {}, "POST");
  assert.equal(stop.status, 200, await stop.clone().text());
  assert.deepEqual(await stop.json(), finished);
  const retry = await f.api.json(`/api/evolve/runs/${id}/retry`, {}, "POST");
  assert.equal(retry.status, 409, await retry.clone().text());
  assert.match(await retry.text(), /Only a failed search can be retried/u);
  assert.deepEqual(await f.listSearches(), [finished]);
  assert.deepEqual(await scoreEvents(f, id), evidence);
  assert.equal(f.engine.evolve.judge.length, calls.judge);
  assert.equal(f.engine.evolve.mutations.length, calls.mutations);
});

test("retrying a refused Swarm Evolve search reuses the frozen goal and does not pay for a second discrimination probe", async t => {
  const f = await setup(t, { firstRun: "unavailable" });
  f.engine.evolve.score = evolveGrade;
  f.engine.evolve.rewrite = () => candidateReply(evolveWinner);
  const id = await launchJudgedSearch(f);
  const failed = await waitFor(() => f.evolveRun(id), run => run.status === "failed");
  assert.match(failed.failure?.message ?? "", /refused the run \(HTTP 503\)/u);
  assert.doesNotMatch(failed.failure?.message ?? "", /Owned upstream details/u);
  assert.equal(f.engine.evolve.mutations.length, 0);
  const response = await f.api.json(`/api/evolve/runs/${id}/retry`, {}, "POST");
  assert.equal(response.status, 201, await response.clone().text());
  const next = await response.json() as EvolveRun;
  assert.notEqual(next.id, failed.id);
  assert.equal(next.retryOfRunId, failed.id);
  assert.deepEqual(next.goal, failed.goal);
  const terminal = await waitFor(() => f.evolveRun(next.id), run => !isEvolveRunActive(run.status), 60_000);
  assert.equal(terminal.status, "succeeded", JSON.stringify(terminal.failure));
  assert.deepEqual(f.boundary?.requests, { runs: 2, probes: 1, stops: 1 });
  const result = await f.tool("get_evolve_run", { runId: next.id }, "Read the result of the retried calibration study.");
  assert.ok(result.includes(evolveWinner), result);
  assert.equal((await f.evolveRun(id)).status, "failed");
});

test("two retries of a failed Swarm Evolve search compete for one replacement while its stop request is in flight", async t => {
  const gate = Promise.withResolvers<void>();
  const f = await setup(t, { firstRun: "unavailable", beforeStop: () => gate.promise });
  f.engine.evolve.score = evolveGrade;
  f.engine.evolve.rewrite = () => candidateReply(evolveWinner);
  const id = await launchJudgedSearch(f);
  await waitFor(() => f.evolveRun(id), run => run.status === "failed");
  const retry = () => f.api.json(`/api/evolve/runs/${id}/retry`, {}, "POST");
  const first = retry();
  try {
    await waitFor(async () => f.boundary?.requests.stops, count => count === 1);
    const competing = await retry();
    assert.equal(competing.status, 409, await competing.clone().text());
    assert.match(await competing.text(), /another retry is already starting/u);
  } finally { gate.resolve(); }
  const accepted = await first;
  assert.equal(accepted.status, 201, await accepted.clone().text());
  const next = await accepted.json() as EvolveRun;
  await waitFor(() => f.evolveRun(next.id), run => run.status === "succeeded", 60_000);
  assert.deepEqual((await f.listSearches()).map(run => run.id).sort(), [id, next.id].sort());
  assert.deepEqual(f.boundary?.requests, { runs: 2, probes: 1, stops: 1 });
});

test("an empty successful sidecar stream ends the Swarm Evolve search with a durable disconnect diagnosis", async t => {
  const f = await setup(t, { firstRun: "empty" });
  f.engine.evolve.score = evolveGrade;
  f.engine.evolve.rewrite = () => candidateReply(evolveWinner);
  const id = await launchJudgedSearch(f);
  const failed = await waitFor(() => f.evolveRun(id), run => run.status === "failed");
  assert.equal(failed.failure?.code, "sidecar_disconnected");
  assert.match(failed.failure?.message ?? "", /no terminal event arrived/u);
  const replay = await f.api.request(`/api/evolve/runs/${id}/events`, { headers: { accept: "text/event-stream" } });
  assert.equal(replay.status, 200);
  const rows = fromEvolveSse(await replay.text());
  assert.ok(rows.every(row => row.event.type !== "search_finished"));
  assert.deepEqual(rows, await scoreEvents(f, id));
  assert.deepEqual(f.boundary?.requests, { runs: 1, probes: 1, stops: 0 });
});

test("an archived Swarm session cannot retry failed Evolve work until the owner restores its writable session", async t => {
  const f = await setup(t, { firstRun: "unavailable" });
  f.engine.evolve.score = evolveGrade;
  f.engine.evolve.rewrite = () => candidateReply(evolveWinner);
  const id = await launchJudgedSearch(f);
  await waitFor(() => f.evolveRun(id), run => run.status === "failed");
  const session = `/api/sessions/${f.sessionId}`;
  const archived = await f.api.json(`${session}/archive`, {}, "POST");
  assert.equal(archived.status, 200, await archived.clone().text());
  const retry = () => f.api.json(`/api/evolve/runs/${id}/retry`, {}, "POST");
  const denied = await retry();
  assert.equal(denied.status, 409, await denied.clone().text());
  assert.match(await denied.text(), /Session is archived and read-only/u);
  assert.deepEqual(f.boundary?.requests, { runs: 1, probes: 1, stops: 0 });
  assert.deepEqual((await f.listSearches()).map(run => run.id), [id]);
  const restored = await f.api.json(`${session}/restore`, {}, "POST");
  assert.equal(restored.status, 200, await restored.clone().text());
  const accepted = await retry();
  assert.equal(accepted.status, 201, await accepted.clone().text());
  const next = await accepted.json() as EvolveRun;
  assert.equal(next.retryOfRunId, id);
  await waitFor(() => f.evolveRun(next.id), run => run.status === "succeeded", 60_000);
  assert.deepEqual(f.boundary?.requests, { runs: 2, probes: 1, stops: 1 });
});

test("malformed sidecar records leave valid Swarm Evolve events and their measured winner available after restart", async t => {
  const f = await setup(t, { streamFault: "malformed-records" });
  f.engine.evolve.score = evolveGrade;
  f.engine.evolve.rewrite = () => candidateReply(evolveWinner);
  const id = await launchJudgedSearch(f);
  const terminal = await waitFor(() => f.evolveRun(id), run => !isEvolveRunActive(run.status), 60_000);
  assert.equal(terminal.status, "succeeded", JSON.stringify(terminal.failure));
  const expected = await scoreEvents(f, id);
  assert.equal(expected.at(-1)?.event.type, "search_finished");
  assert.ok(expected.every(row => row.sequence < 999999));
  assert.doesNotMatch(JSON.stringify(expected), /ownedCorruptFrame|owned-invalid-without-event/u);
  await f.api.stop();
  await f.api.start();
  assert.deepEqual(await scoreEvents(f, id), expected);
  const reply = await f.tool("get_evolve_run", { runId: id }, "Read the measured winner after the malformed records were skipped.");
  assert.equal((JSON.parse(reply.split("\n")[0]!) as EvolveRunSummary).bestScore, 0.9);
  assert.ok(reply.includes(evolveWinner));
});

test("a sidecar replay of the first event for a Swarm Evolve search is folded and replayed exactly once", async t => {
  const f = await setup(t, { streamFault: "duplicate-record" });
  f.engine.evolve.score = evolveGrade;
  f.engine.evolve.rewrite = () => candidateReply(evolveWinner);
  const id = await launchJudgedSearch(f);
  const terminal = await waitFor(() => f.evolveRun(id), run => !isEvolveRunActive(run.status), 60_000);
  assert.equal(terminal.status, "succeeded", JSON.stringify(terminal.failure));
  const records = await scoreEvents(f, id);
  assert.ok(records.length > 2);
  assert.equal(records.filter(row => row.sequence === records[0]!.sequence).length, 1);
  assert.deepEqual(records.map(row => row.sequence), [...new Set(records.map(row => row.sequence))].sort((a, b) => a - b));
  assert.equal(records.at(-1)?.sequence, terminal.lastSeq);
  const replay = await f.api.request(`/api/evolve/runs/${id}/events`, { headers: { accept: "text/event-stream" } });
  assert.equal(replay.status, 200);
  assert.deepEqual(fromEvolveSse(await replay.text()), records);
});

test("a torn Evolve terminal record preserves the previously scored Swarm event history and leaves no published winner", async t => {
  const f = await setup(t, { streamFault: "torn-terminal" });
  f.engine.evolve.score = evolveGrade;
  f.engine.evolve.rewrite = () => candidateReply(evolveWinner);
  const id = await launchJudgedSearch(f);
  const failed = await waitFor(() => f.evolveRun(id), run => run.status === "failed", 60_000);
  assert.equal(failed.failure?.code, "sidecar_disconnected");
  assert.ok(f.engine.evolve.mutations.length > 0);
  const durable = await scoreEvents(f, id);
  assert.ok(durable.length > 1);
  assert.ok(durable.every(row => row.event.type !== "search_finished"));
  assert.equal(failed.lastSeq, durable.at(-1)?.sequence);
  await f.api.stop();
  await f.api.start();
  assert.deepEqual(await scoreEvents(f, id), durable);
  const artifacts = await f.api.request(`/api/sessions/${f.sessionId}/artifacts`);
  assert.equal(artifacts.status, 200);
  assert.ok((await artifacts.json() as ScientificArtifact[]).every(row => !row.logicalName.startsWith(`evolve/${id.slice(0, 8)}/`)));
});

test("an authentication refusal after a successful Swarm Evolve probe records configuration guidance without exposing the upstream body", async t => {
  const f = await setup(t, { firstRun: "unauthorized" });
  f.engine.evolve.score = evolveGrade;
  f.engine.evolve.rewrite = () => candidateReply(evolveWinner);
  const id = await launchJudgedSearch(f);
  const failed = await waitFor(() => f.evolveRun(id), run => run.status === "failed");
  assert.equal(failed.failure?.code, "sidecar_unavailable");
  assert.match(failed.failure.message, /Evolve authentication failed.*check the configured service or retry Init Evolve/iu);
  assert.doesNotMatch(failed.failure.message, /Owned upstream details/u);
  assert.equal(f.engine.evolve.mutations.length, 0);
  assert.deepEqual(f.boundary?.requests, { runs: 1, probes: 1, stops: 0 });
  await f.api.stop();
  await f.api.start();
  assert.deepEqual((await f.evolveRun(id)).failure, failed.failure);
});
