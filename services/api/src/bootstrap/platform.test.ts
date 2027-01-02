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
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { CasStore } from "@sciencediscovery/cas";
import { appendEvolveDirection, type EvolveGoal, type EvolveRunProposal } from "@sciencediscovery/schema";
import { offlineMcpTransport } from "../mcp/offline-transport.fixture.js";
import { NotificationDispatcher } from "../notification-dispatch.js";
import { createNotificationRun } from "../runs/index.js";
import { SkillLibraryCatalog } from "../skill-library-catalog.js";
import { loadServerConfig, repositoryRoot } from "./config.js";

import { createPlatformServices, evolveArtifactName, notifyEvolveSettled } from "./platform.js";

/** A sidecar that answers one run, but only after `release()`.
 *
 *  The publication test has to write the winning candidate into the sidecar's
 *  candidate directory, and the run id is only known once the run exists. The
 *  stream is therefore held open until the test has written the file, so the
 *  winner is there before the terminal event is folded. */
async function startHeldSidecar(events: unknown[]): Promise<{
  close: () => Promise<void>;
  release: () => void;
  url: string;
}> {
  let release!: () => void;
  const gate = new Promise<void>((done) => { release = done; });
  const server: Server = createServer(async (request, response) => {
    // Drain the run specification: the orchestrator sends it as JSON.
    for await (const _chunk of request) { /* consumed */ }
    if (request.url?.endsWith("/stop")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ stopped: true }));
      return;
    }
    response.writeHead(200, { "content-type": "application/x-ndjson" });
    await gate;
    let sequence = 0;
    for (const event of events) {
      sequence += 1;
      response.write(`${JSON.stringify({ createdAt: new Date().toISOString(), event, sequence })}\n`);
    }
    response.end();
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    close: () => new Promise<void>((closed) => { server.closeAllConnections(); server.close(() => closed()); }),
    release,
    url: `http://127.0.0.1:${port}`,
  };
}

async function until<T>(read: () => Promise<T | undefined> | T | undefined, label: string): Promise<T> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise((done) => setTimeout(done, 20));
  }
  assert.fail(`timed out waiting for ${label}`);
}

function goalWith(target: EvolveGoal["target"]): EvolveGoal {
  return { target } as EvolveGoal;
}

test("each run's result artifact gets its own name and does not merge across runs", () => {
  // Measured before the fix: every scripted search's entrypoint is the literal
  // `candidate.py`, so compression, peak-detection and enzyme-kinetics runs in
  // one project piled into a single artifact ten versions deep — interleaved
  // with versions the sessions' own agents had declared under that name.
  const enzyme = evolveArtifactName({
    goal: goalWith({ entrypoint: "candidate.py", kind: "program", programId: "x" }),
    id: "23601271-aaaa-bbbb-cccc-000000000000",
  });
  const peaks = evolveArtifactName({
    goal: goalWith({ entrypoint: "candidate.py", kind: "program", programId: "y" }),
    id: "1181371b-aaaa-bbbb-cccc-000000000000",
  });
  assert.equal(enzyme, "evolve/23601271/candidate.py");
  assert.notEqual(enzyme, peaks);
});

test("a text goal and an invalid entrypoint path each land somewhere of their own", () => {
  const text = evolveArtifactName({
    goal: goalWith({ contentCas: "sha256:x", kind: "text", label: "abstract" }),
    id: "abcd1234-0000-0000-0000-000000000000",
  });
  assert.equal(text, "evolve/abcd1234/evolved.md");
  const dodgy = evolveArtifactName({
    goal: goalWith({ entrypoint: "../../etc/passwd", kind: "program", programId: "z" }),
    id: "deadbeef-0000-0000-0000-000000000000",
  });
  assert.equal(dodgy, "evolve/deadbeef/result.txt");
});

test("Evolve binds the latest user scope to the scored baseline and refuses incompatible proposals", async context => {
  const dataDir = await mkdtemp(resolve(tmpdir(), "evolve-platform-scope-"));
  const config = loadServerConfig({ SCIENCE_AGENT_DATA_DIR: dataDir });
  const platform = createPlatformServices(config, repositoryRoot, { mcpTransport: offlineMcpTransport });
  const { store, evolveAvailability, evolveOrchestrator, evolutionStore } = platform;
  context.after(async () => {
    store.close();
    await rm(dataDir, { force: true, recursive: true });
  });
  await store.load();
  await evolutionStore.initialize();
  const model = await store.createModel({
    apiToken: "test-token", baseUrl: "http://127.0.0.1:1/v1", model: "fixture", name: "Fixture",
  });
  const project = await store.createProject("Scope test");
  const session = await store.createSession(project.id, "Tune policy", { modelId: model.id });
  context.mock.getter(evolveAvailability, "ready", () => true);
  context.mock.method(evolveAvailability, "connection", async () => config.evolve);
  const sandbox = context.mock.method(evolveOrchestrator, "sandboxCapability", async () => ({
    available: true, backend: "bwrap" as const,
  }));
  const baseline = '{"weight":1,"fixed":32}';
  let scoredGoal: EvolveGoal | undefined;
  const probe = context.mock.method(evolveOrchestrator, "probe", async (goal: EvolveGoal) => {
    scoredGoal = goal;
    return { baseline: 0.5, worsened: 0.5, flat: true, label: "Fixture" };
  });
  const runtime = platform.evolveRuntimeFactory({ sessionId: session.id, modelId: model.id, emit: async () => {} });
  assert.ok(runtime);
  const proposal: EvolveRunProposal = {
    statement: "Tune policy", howScored: "Fixture score", mode: "npu_job",
    startingPointPath: "ignored-missing-file.json", editableFields: ["weight"],
    evaluatorSource: "# SCIENCE_AGENT_SHARDS and SCIENCE_AGENT_RESULT",
    split: { gateShards: 8, rolloutShards: 4, seed: 0, shardRows: 20, testShards: 2, trainRows: null },
    expansions: 8, workers: 1,
  };
  await store.appendMessage(session.id, "user", appendEvolveDirection("/evolve-design Tune policy", {
    baseline, editable: ["weight"],
  }));
  await store.appendMessage(session.id, "user", "Continue with the selected scope");
  const incompatible = await runtime.createEvolveRun({ ...proposal, mode: "test_gate" });
  assert.match(incompatible.refusedBecause ?? "", /selected a JSON baseline/);
  assert.equal(sandbox.mock.callCount(), 0);

  const result = await runtime.createEvolveRun(proposal);
  assert.equal(probe.mock.callCount(), 1, result.refusedBecause ?? "The proposal must reach the scoring probe");
  assert.equal(result.probe?.flat, true, result.refusedBecause ?? "The fixture probe should be flat");
  assert.ok(scoredGoal);
  assert.equal(scoredGoal.baselineProgramCas, "sha256:" + createHash("sha256").update(baseline).digest("hex"));
  assert.deepEqual(scoredGoal.scorecard.direction, { editable: ["weight"] });
  assert.equal(result.run, undefined);

  await store.appendMessage(session.id, "user", appendEvolveDirection("/evolve-design Try again", {
    baseline, editable: ["missing"],
  }));
  const invalid = await runtime.createEvolveRun(proposal);
  assert.match(invalid.refusedBecause ?? "", /field list is invalid/);
  assert.equal(sandbox.mock.callCount(), 1);

  await store.appendMessage(session.id, "user", appendEvolveDirection("/evolve-design Custom JSON", {
    baseline, editable: ["weight"],
  }));
  const customScript = await runtime.createEvolveRun({
    ...proposal,
    mode: "custom_script",
    evaluatorSource: 'import os\nos.environ["SCIENCE_AGENT_SHARDS"]\nos.environ["SCIENCE_AGENT_RESULT"]',
  });
  assert.match(customScript.refusedBecause ?? "", /cannot tell good from bad/);
  assert.deepEqual(scoredGoal?.scorecard.direction, { editable: ["weight"] });
});

test("a second create after a succeeded search is refused by name when mode is missing, and starts when it is complete", async context => {
  // #1318: the first search in the session has finished (`succeeded`), so the
  // one-search-at-a-time guard lets the second create through. Without a
  // `mode`, `measureOf()` returned undefined and preflight read
  // `criterion.measure.kind`, throwing the opaque TypeError the issue reports.
  const dataDir = await mkdtemp(resolve(tmpdir(), "evolve-platform-second-"));
  const config = loadServerConfig({ SCIENCE_AGENT_DATA_DIR: dataDir });
  const platform = createPlatformServices(config, repositoryRoot, { mcpTransport: offlineMcpTransport });
  const { store, evolveAvailability, evolveOrchestrator, evolutionStore } = platform;
  context.after(async () => {
    store.close();
    await rm(dataDir, { force: true, recursive: true });
  });
  await store.load();
  await evolutionStore.initialize();
  const model = await store.createModel({
    apiToken: "test-token", baseUrl: "http://127.0.0.1:1/v1", model: "fixture", name: "Fixture",
  });
  const project = await store.createProject("Second search");
  const session = await store.createSession(project.id, "Second search", { modelId: model.id });
  context.mock.getter(evolveAvailability, "ready", () => true);
  context.mock.method(evolveAvailability, "connection", async () => config.evolve);
  context.mock.method(evolveOrchestrator, "sandboxCapability", async () => ({
    available: true, backend: "bwrap" as const,
  }));
  context.mock.method(evolveOrchestrator, "probe", async () => ({
    baseline: 0.4, flat: false, label: "return value replaced with a constant", worsened: 0.1,
  }));
  context.mock.method(evolveOrchestrator, "start", async () => ({ id: "run-2", status: "running" as const }));
  const finished = await evolutionStore.createRun({
    goal: {} as EvolveGoal, id: "run-done", sessionId: session.id,
  });
  await evolutionStore.patchRun(finished.id, { status: "succeeded" });

  const runtime = platform.evolveRuntimeFactory({ sessionId: session.id, modelId: model.id, emit: async () => {} });
  assert.ok(runtime);
  const proposal: EvolveRunProposal = {
    statement: "Tune policy", howScored: "Fixture score", mode: "npu_job",
    startingPointText: '{"weight":1}', editableFields: ["weight"],
    evaluatorSource: "# SCIENCE_AGENT_SHARDS and SCIENCE_AGENT_RESULT",
    split: { gateShards: 8, rolloutShards: 4, seed: 0, shardRows: 20, testShards: 2, trainRows: null },
    expansions: 8, workers: 1,
  };

  // The second create of #1318, a proposal whose `mode` never arrived.
  const missingMode = await runtime.createEvolveRun({ ...proposal, mode: undefined as never });
  assert.equal(missingMode.run, undefined);
  assert.match(missingMode.refusedBecause ?? "", /mode/);
  assert.match(missingMode.refusedBecause ?? "", /dataset_metric/);

  // The same session, a complete proposal: the finished run released it.
  const started = await runtime.createEvolveRun(proposal);
  assert.equal(started.refusedBecause, undefined);
  assert.equal(started.run?.id, "run-2");
});

test("the evolve probe pauses the run's idle deadline while it scores", async context => {
  const dataDir = await mkdtemp(resolve(tmpdir(), "evolve-platform-wait-"));
  const config = loadServerConfig({ SCIENCE_AGENT_DATA_DIR: dataDir });
  const platform = createPlatformServices(config, repositoryRoot, { mcpTransport: offlineMcpTransport });
  const { store, evolveAvailability, evolveOrchestrator, evolutionStore } = platform;
  context.after(async () => {
    store.close();
    await rm(dataDir, { force: true, recursive: true });
  });
  await store.load();
  await evolutionStore.initialize();
  const model = await store.createModel({
    apiToken: "test-token", baseUrl: "http://127.0.0.1:1/v1", model: "fixture", name: "Fixture",
  });
  const project = await store.createProject("Wait test");
  const session = await store.createSession(project.id, "Tune policy", { modelId: model.id });
  context.mock.getter(evolveAvailability, "ready", () => true);
  context.mock.method(evolveAvailability, "connection", async () => config.evolve);
  context.mock.method(evolveOrchestrator, "sandboxCapability", async () => ({
    available: true, backend: "bwrap" as const,
  }));
  let waits = 0;
  const probe = context.mock.method(evolveOrchestrator, "probe", async () => {
    assert.equal(waits, 1);
    return { baseline: 0.4, worsened: 0.1, flat: false, label: "Fixture" };
  });
  context.mock.method(evolveOrchestrator, "start", async () => ({ id: "wait-run", status: "running" as const }));
  const runtime = platform.evolveRuntimeFactory({
    sessionId: session.id, modelId: model.id, emit: async () => {},
    beginExternalWait: () => { waits += 1; return () => { waits -= 1; }; },
  });
  assert.ok(runtime);
  await store.appendMessage(session.id, "user", appendEvolveDirection("/evolve-design Tune policy", {
    baseline: '{"weight":1}', editable: ["weight"],
  }));
  const result = await runtime.createEvolveRun({
    statement: "Tune policy", howScored: "Fixture score", mode: "npu_job",
    startingPointPath: "ignored-missing-file.json", editableFields: ["weight"],
    evaluatorSource: "# SCIENCE_AGENT_SHARDS and SCIENCE_AGENT_RESULT",
    split: { gateShards: 8, rolloutShards: 4, seed: 0, shardRows: 20, testShards: 2, trainRows: null },
    expansions: 8, workers: 1,
  });
  assert.equal(result.refusedBecause, undefined);
  assert.equal(probe.mock.callCount(), 1);
  assert.equal(waits, 0);
});

test("CI Evolve budget preview and launch use the parent thinking settings", async context => {
  const dataDir = await mkdtemp(resolve(tmpdir(), "evolve-platform-thinking-"));
  const config = loadServerConfig({ SCIENCE_AGENT_DATA_DIR: dataDir });
  const { store, evolveAvailability, evolveOrchestrator, evolutionStore, evolveRuntimeFactory } =
    createPlatformServices(config, repositoryRoot, { mcpTransport: offlineMcpTransport });
  context.after(async () => {
    store.close();
    await rm(dataDir, { force: true, recursive: true });
  });
  await store.load();
  await evolutionStore.initialize();
  const model = await store.createModel({
    apiToken: "test-token", apiVariant: "deepseek", baseUrl: "http://127.0.0.1:1/v1",
    model: "fixture", name: "Fixture",
  });
  const project = await store.createProject("Thinking policy");
  const session = await store.createSession(project.id, "Thinking policy", { modelId: model.id });
  context.mock.getter(evolveAvailability, "ready", () => true);
  context.mock.method(evolveAvailability, "connection", async () => config.evolve);
  context.mock.method(evolveOrchestrator, "sandboxCapability", async () => ({ available: true, backend: "bwrap" as const }));
  context.mock.method(evolveOrchestrator, "probe", async () => ({ baseline: 0.4, flat: false, label: "Fixture", worsened: 0.1 }));
  const start = context.mock.method(evolveOrchestrator, "start", async () => ({ id: "thinking-run", status: "running" as const }));
  const previous = process.env.SCIENCE_AGENT_EVOLVE_INHERIT_THINKING;
  context.after(() => {
    if (previous === undefined) delete process.env.SCIENCE_AGENT_EVOLVE_INHERIT_THINKING;
    else process.env.SCIENCE_AGENT_EVOLVE_INHERIT_THINKING = previous;
  });
  process.env.SCIENCE_AGENT_EVOLVE_INHERIT_THINKING = "1";
  const runtime = evolveRuntimeFactory({
    sessionId: session.id, modelId: model.id, emit: async () => {},
    thinkingMode: "enabled", thinkingEffort: "low",
  });
  assert.ok(runtime);
  const proposal: EvolveRunProposal = {
    algorithm: "openevolve", statement: "Tune weight", howScored: "Fixture score", mode: "npu_job",
    startingPointText: '{"weight":1}', editableFields: ["weight"],
    evaluatorSource: "# SCIENCE_AGENT_SHARDS and SCIENCE_AGENT_RESULT",
    split: { gateShards: 8, rolloutShards: 4, seed: 0, shardRows: 20, testShards: 2, trainRows: null },
    expansions: 8, workers: 1, thinking: "disabled", thinkingEffort: "high",
  };
  const budget = await runtime.getEvolveBudget!(proposal);
  assert.equal(budget.thinking.effective, "enabled");
  assert.equal(budget.thinking.effort, "low");
  const result = await runtime.createEvolveRun(proposal);
  assert.equal(result.refusedBecause, undefined);
  assert.equal(start.mock.callCount(), 1);
  const { goal } = start.mock.calls[0]!.arguments[0] as { goal: EvolveGoal };
  assert.equal(goal.thinking, "enabled");
  assert.equal(goal.thinkingEffort, "low");
  assert.equal(goal.budget.maxTokensPerCall, budget.perCallCeiling.openevolve);
});

test("a winning search publishes the seed as v1 and the winner as v2, mirrored to the graph", async context => {
  // The two files the internal design creates are one lineage: the starting
  // point the search measured against, and the result that beat it. Creating
  // only the winner left the result unrooted; creating both without the
  // version link made "what did this improve on" a question nobody could
  // answer from the artifact. This drives the real composition root, so it
  // fails if the inline `publishResult` wiring regresses, not just the store.
  const dataDir = await mkdtemp(resolve(tmpdir(), "evolve-publish-versions-"));
  const seedSource = "def solve(case):\n    return case\n";
  const winnerSource = "def solve(case):\n    return case * 2\n";
  const seedHash = createHash("sha256").update(seedSource, "utf8").digest("hex");
  const winnerHash = createHash("sha256").update(winnerSource, "utf8").digest("hex");
  // Real CasStore: the publication reads the baseline exactly as a produced
  // run would, so this is not a stand-in for the content store.
  await new CasStore(dataDir).put(seedSource);

  const sidecar = await startHeldSidecar([
    { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
    { baselineScore: 0.4, codeHash: `sha256:${seedHash}`, nodeIndex: 0, type: "seeded" },
    { codeHash: `sha256:${winnerHash}`, depth: 1, nodeIndex: 1, parentIndex: 0, score: 0.9, type: "expanded", valid: true },
    { bestNodeIndex: 1, candidates: 2, status: "succeeded", type: "search_finished" },
  ]);
  const config = loadServerConfig({
    SCIENCE_AGENT_DATA_DIR: dataDir,
    SCIENCE_AGENT_EVOLVE_INTERNAL_TOKEN: "test-internal",
    SCIENCE_AGENT_EVOLVE_URL: sidecar.url,
  });
  const platform = createPlatformServices(config, repositoryRoot, { mcpTransport: offlineMcpTransport });
  context.after(async () => {
    await sidecar.close();
    platform.store.close();
    await rm(dataDir, { force: true, recursive: true });
  });
  await platform.store.load();
  await platform.evolutionStore.initialize();
  const model = await platform.store.createModel({
    apiToken: "test-token", baseUrl: "http://127.0.0.1:1/v1", model: "fixture", name: "Fixture",
  });
  const project = await platform.store.createProject("Evolve publication");
  const session = await platform.store.createSession(project.id, "Publish a result", { modelId: model.id });

  const mirrored: Array<{ artifacts: Array<Record<string, unknown>>; searchId: string; sessionId: string }> = [];
  const registered: Array<{ sessionId: string; version: { id: string; version: number } }> = [];
  context.mock.getter(platform.evolveAvailability, "ready", () => true);
  context.mock.method(platform.evolveAvailability, "connection", async () => config.evolve);
  context.mock.method(platform.evolveOrchestrator, "sandboxCapability", async () => ({
    available: true, backend: "bwrap" as const,
  }));
  context.mock.method(platform.memoryGraphSink, "linkSearchArtifacts", async (payload: {
    artifacts: Array<Record<string, unknown>>; searchId: string; sessionId: string;
  }) => { mirrored.push(payload); });
  context.mock.method(platform.provenanceRecorder, "notifyArtifactRegistered", (payload: {
    sessionId: string; version: { id: string; version: number };
  }) => { registered.push(payload); });

  const goal = {
    algorithm: "puct",
    baselineProgramCas: `sha256:${seedHash}`,
    budget: {
      candidateTimeoutSeconds: 60, expansions: 2, maxCostCents: 100,
      maxSeconds: 600, maxTokens: 10_000, maxTokensPerCall: 1_000, workers: 1,
    },
    engine: "stub",
    frozen: [],
    modelId: model.id,
    scorecard: {
      aggregate: "weighted_sum", confirmedAt: "2026-08-19T00:00:00.000Z", confirmedBy: "tester",
      constraints: [], criteria: [], hash: "sha256:card", solvedThreshold: 0.9,
    },
    statement: "Improve the solver",
    target: { contentCas: `sha256:${"0".repeat(64)}`, kind: "text", label: "draft" },
  } as unknown as EvolveGoal;

  const run = await platform.evolveOrchestrator.start({ goal, sessionId: session.id });
  // The stream is held open, so this lands before it is read as the winner.
  assert.equal(await platform.evolveCandidates.write(run.id, `sha256:${winnerHash}`, winnerSource), true);
  sidecar.release();

  const settledRun = await until(async () => {
    const current = await platform.evolutionStore.readRun(run.id);
    return current && !["pending", "running"].includes(current.status) ? current : undefined;
  }, "the search to settle");
  assert.equal(settledRun.status, "succeeded", JSON.stringify(settledRun.error ?? settledRun));
  const name = evolveArtifactName({ goal, id: run.id });
  await until(
    async () => (await platform.store.listArtifacts(session.id)).find((artifact) => artifact.name === name),
    "the result artifact",
  );
  await until(() => mirrored[0], "the graph mirror");

  const artifact = (await platform.store.listArtifacts(session.id)).find((item) => item.name === name);
  assert.ok(artifact, `the search's result artifact ${name} exists`);
  const versions = platform.store.listArtifactVersions(session.id, artifact.id);
  assert.equal(versions.length, 2, "the starting point and the result are two versions of one artifact");
  const [seed, winner] = versions;
  assert.equal(seed!.version, 1, "the seed is v1, so the winner reads as what came after it");
  assert.equal(winner!.version, 2);
  assert.deepEqual(winner!.inputArtifactVersionIds, [seed!.id], "the winner names the seed it improved on");
  assert.equal(seed!.mediaType, "text/plain; charset=utf-8");
  assert.equal(winner!.mediaType, "text/plain; charset=utf-8");
  assert.deepEqual(seed!.executionRunIds, [run.id]);
  assert.deepEqual(winner!.executionRunIds, [run.id]);
  assert.equal(artifact.kind, "markdown", "an evolved Markdown draft is saved as a Markdown artifact");
  // The origin metadata is the artifact's, and the first version created it.
  assert.equal(artifact.originMeta?.role, "seed");
  assert.equal(artifact.originMeta?.evolveRunId, run.id);

  const cas = new CasStore(dataDir);
  assert.equal((await cas.read(seed!.content.hash)).toString("utf8"), seedSource);
  assert.equal((await cas.read(winner!.content.hash)).toString("utf8"), winnerSource);

  assert.equal(registered.length, 2, "both versions are announced to provenance");
  assert.deepEqual(registered.map((entry) => entry.version.id).sort(), [seed!.id, winner!.id].sort());
  assert.equal(registered.every((entry) => entry.sessionId === session.id), true);

  assert.equal(mirrored.length, 1, "one mirror call carries both versions");
  const payload = mirrored[0]!;
  assert.equal(payload.searchId, run.id);
  assert.equal(payload.sessionId, session.id);
  assert.deepEqual(payload.artifacts.map((entry) => entry.role), ["seed", "winner"]);
  assert.deepEqual(payload.artifacts.map((entry) => entry.version), [1, 2]);
  assert.deepEqual(
    payload.artifacts.map((entry) => entry.artifactId),
    [artifact.id, artifact.id],
    "both versions hang off the one artifact the user sees",
  );
  assert.equal(mirrored[0]!.artifacts[0]!.logicalName, name);
});

test("platform MCP catalog exposes genuinely disabled custom servers by source id", async (context) => {
  const dataDir = await mkdtemp(resolve(tmpdir(), "mcp-platform-disabled-"));
  const config = loadServerConfig({ SCIENCE_AGENT_DATA_DIR: dataDir });
  const platform = createPlatformServices(config, repositoryRoot, { mcpTransport: offlineMcpTransport });
  context.after(async () => {
    await platform.customMcpServers.close();
    platform.store.close();
    await rm(dataDir, { force: true, recursive: true });
  });
  await platform.store.load();
  await platform.customMcpServers.load();
  const saved = await platform.customMcpServers.save({
    name: "Disabled platform MCP",
    transport: "http",
    url: "http://127.0.0.1:1/mcp",
    enabled: false,
  });
  assert.deepEqual(platform.mcpCatalog.disabledSources([saved.id]), [
    { sourceId: saved.id, name: "Disabled platform MCP" },
  ]);
  assert.deepEqual(platform.mcpCatalog.disabledSources([]), []);
});

test("an explicitly stopped evolve run does not wake the agent", async () => {
  const calls: unknown[] = [];
  const evolutionStore = { readRun: async (id: string) => ({ id, sessionId: "session-1" }) };
  const store = { notifications: { background: (...args: unknown[]) => calls.push(args) } };
  await notifyEvolveSettled(evolutionStore as never, store as never, "run-1", "stopped");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, []);
});

test("a settled evolve run writes one background completion notice for its session", async () => {
  const calls: Array<{ owner: unknown; id: string; message: string }> = [];
  const evolutionStore = { readRun: async (id: string) => id === "run-1" ? { id, sessionId: "session-1" } : undefined };
  const store = { notifications: { background: (owner: unknown, id: string, message: string) => calls.push({ owner, id, message }) } };
  await notifyEvolveSettled(evolutionStore as never, store as never, "run-1", "succeeded");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, [{
    owner: { sessionId: "session-1", agentId: "main" },
    id: "run-1",
    message: "Background task evolve run run-1 finished with status succeeded. Read it with get_evolve_run and report to the user.",
  }]);
});

test("a terminal evolve read never consumes the background wake across notify ordering", async (context) => {
  const dataDir = await mkdtemp(resolve(tmpdir(), "evolve-background-wake-order-"));
  const config = loadServerConfig({ SCIENCE_AGENT_DATA_DIR: dataDir });
  const platform = createPlatformServices(config, repositoryRoot, { mcpTransport: offlineMcpTransport });
  const { store, evolutionStore, evolveAvailability } = platform;
  context.after(async () => {
    store.close();
    await rm(dataDir, { force: true, recursive: true });
  });
  await store.load();
  await evolutionStore.initialize();
  const libraries = new SkillLibraryCatalog(dataDir);
  await libraries.load();
  const model = await store.createModel({
    apiToken: "test-token", baseUrl: "http://127.0.0.1:1/v1", model: "fixture", name: "Fixture",
  });
  const project = await store.createProject("Background wake ordering");
  const session = await store.createSession(project.id, "Background wake ordering", { modelId: model.id });
  context.mock.getter(evolveAvailability, "ready", () => true);
  context.mock.method(evolveAvailability, "connection", async () => config.evolve);
  const runtime = platform.evolveRuntimeFactory({ sessionId: session.id, modelId: model.id, emit: async () => {} });
  assert.ok(runtime);
  const goal = {
    algorithm: "puct",
    baselineProgramCas: `sha256:${"0".repeat(64)}`,
    budget: {
      candidateTimeoutSeconds: 60, expansions: 2, maxCostCents: 100, maxSeconds: 600,
      maxTokens: 10_000, maxTokensPerCall: 1_000, workers: 1,
    },
    engine: "stub", frozen: [], modelId: model.id,
    statement: "Inspect a settled search",
    target: { contentCas: `sha256:${"0".repeat(64)}`, kind: "text", label: "draft" },
  } as unknown as EvolveGoal;
  const owner = { sessionId: session.id, agentId: "main" };
  const settle = async (runId: string) => {
    await notifyEvolveSettled(evolutionStore, store, runId, "succeeded");
    await new Promise((resolve) => setImmediate(resolve));
  };
  const unreadKeys = () => store.notifications.unread(owner).map((item) => `${item.kind}:${item.sourceId}`);
  const dispatcher = new NotificationDispatcher(store,
    (batch) => createNotificationRun(store, libraries, batch), () => {});

  // Ordering A: the settle notice lands, then a wrapping turn reads the terminal result.
  const first = await evolutionStore.createRun({ goal, sessionId: session.id });
  await evolutionStore.finishRun(first.id, "succeeded");
  await settle(first.id);
  assert.deepEqual(unreadKeys(), [`background:${first.id}`], "a terminal settle retains one unread background notice");
  await runtime.getEvolveRun(first.id);
  assert.deepEqual(unreadKeys(), [`background:${first.id}`],
    "reading the terminal result must not consume the notice before the automatic wake");
  await dispatcher.tick();
  const firstRuns = await store.listSessionRuns(session.id);
  const firstWake = firstRuns.find((run) => run.automaticWake === true);
  assert.ok(firstWake, "the idle Session receives an automaticWake run after settle and terminal read");
  assert.deepEqual(firstWake.notificationDelivery?.notifications.map((item) => `${item.kind}:${item.sourceId}`),
    [`background:${first.id}`]);
  assert.equal(store.notifications.acknowledge(firstWake.notificationDelivery!), true);
  await store.updateSessionRunStatus(session.id, firstWake.id, "completed", { finishedAt: new Date().toISOString() });

  // Ordering B: the wrapping turn reads the terminal result before the settle insert resolves.
  const second = await evolutionStore.createRun({ goal, sessionId: session.id });
  await evolutionStore.finishRun(second.id, "succeeded");
  await runtime.getEvolveRun(second.id);
  await settle(second.id);
  assert.deepEqual(unreadKeys(), [`background:${second.id}`],
    "markRead-before-insert leaves the same unread notice rather than a stale read state");
  await dispatcher.tick();
  const secondRuns = await store.listSessionRuns(session.id);
  const secondWake = secondRuns.filter((run) => run.automaticWake === true).at(-1);
  assert.equal(secondRuns.filter((run) => run.automaticWake === true).length, 2);
  assert.deepEqual(secondWake?.notificationDelivery?.notifications.map((item) => `${item.kind}:${item.sourceId}`),
    [`background:${second.id}`]);
});
