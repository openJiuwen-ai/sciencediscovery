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
 * V01 joint software regression through the real HTTP entries.
 *
 * One writable copy session covers import, case verification, continue
 * counts, restart and history-channel degradation. Reuse is proved by a
 * second continue after the copy recomputed locally. Catalogs are not
 * filled by hand. Native MMseqs2 and Foldseek remain unverified.
 */

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { TestContext } from "node:test";

import type { EvolveGoal, EvolveRun, ResearchContinuationOperation } from "@sciencediscovery/schema";

import type { ServerConfig } from "../bootstrap/config.js";
import { closeApiServer, createApiServer } from "../http/index.js";
import { offlineMcpTransport } from "../mcp/offline-transport.fixture.js";
import { RoundCommitLog, type RoundManifestItem } from "./round-commit.js";
import { writeRoundVersion, writeScopedRoundVersion, type ContinueItemSpec } from "./round-continue.js";
import { publishRoundManifest } from "./round-manifest.js";
import { EvolutionStore } from "./store.js";
import { researchHistoryFixture } from "../../../../test/support/research-package.fixture.js";
import { waitUntil } from "../../../../test/helpers/wait-until.js";

function goal(): EvolveGoal {
  return {
    algorithm: "puct",
    baselineProgramCas: "sha256:baseline",
    budget: {
      candidateTimeoutSeconds: 60,
      expansions: 6,
      maxCostCents: 500,
      maxSeconds: 1800,
      maxTokens: 200_000,
      maxTokensPerCall: 16_000,
      workers: 1,
    },
    engine: "stub",
    frozen: ["score.py"],
    modelId: "model-1",
    scorecard: {
      aggregate: "weighted_sum",
      confirmedAt: "2026-08-19T00:00:00.000Z",
      confirmedBy: "tester",
      constraints: [],
      criteria: [],
      derivedFrom: { draftRunId: "draft-1", statement: "Push the accuracy up" },
      hash: "sha256:card",
      schemaVersion: 1,
      solvedThreshold: 0.999,
    },
    schemaVersion: 2,
    statement: "Push the accuracy up",
    target: { entrypoint: "classify.py", kind: "program", programId: "p1" },
  };
}

function spec(itemId: string): ContinueItemSpec {
  return {
    itemId,
    inputDigest: `digest-${itemId}`,
    programVersion: "prog-1",
    modelVersion: "model-1",
    configDigest: "cfg-1",
    randomness: "seed-0",
    dependsOn: [],
  };
}

function publishedItem(itemId: string, versionId: string, sha256: string): RoundManifestItem {
  return { ...spec(itemId), status: "completed", versionId, sha256 };
}

async function seedPublishedRun(dataDir: string, sessionId: string, projectId: string, researchScopeId?: string): Promise<string> {
  const store = new EvolutionStore(dataDir);
  await store.initialize();
  const run = await store.createRun({
    goal: goal(),
    sessionId,
    projectId,
    ...(researchScopeId ? { researchScopeId } : {}),
  });
  const accepted = await new RoundCommitLog(dataDir).accept(run.id, {
    type: "round_completed", engineRound: 1, commitId: "c1",
  }, 4);
  assert.equal(accepted.accepted, true);
  if (!accepted.accepted) throw new Error("round one was not accepted");
  if (researchScopeId) {
    await writeScopedRoundVersion(dataDir, researchScopeId, { versionId: "ver-a", sha256: "hash-a" });
    await writeScopedRoundVersion(dataDir, researchScopeId, { versionId: "ver-b", sha256: "hash-b" });
  } else {
    await writeRoundVersion(dataDir, { versionId: "ver-a", sha256: "hash-a" });
    await writeRoundVersion(dataDir, { versionId: "ver-b", sha256: "hash-b" });
  }
  const published = await publishRoundManifest(dataDir, accepted.commit, [
    publishedItem("A", "ver-a", "hash-a"),
    publishedItem("B", "ver-b", "hash-b"),
  ], async (versionId) => {
    if (versionId === "ver-a") return { versionId, sha256: "hash-a" };
    if (versionId === "ver-b") return { versionId, sha256: "hash-b" };
    return undefined;
  });
  assert.equal(published.published, true);
  await store.finishRun(run.id, "succeeded");
  return run.id;
}

async function fixture(context: TestContext, generation: { value: number; objectId: string }) {
  const root = await mkdtemp(resolve(tmpdir(), "v01-joint-http-"));
  const snapshots: Array<{ nodes: Array<{ id: string; properties: { session_id: string } }>; edges: Array<{ source: string; target: string }> }> = [];
  const evolve = createServer((request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url === "/health") {
      response.end(JSON.stringify({ status: "healthy" }));
      return;
    }
    response.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((done) => evolve.listen(0, "127.0.0.1", done));
  const graph = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    response.setHeader("content-type", "application/json");
    if (request.url === "/internal/research-package/import") snapshots.push(body);
    if (request.url === "/internal/research-package/export") {
      const selected = snapshots.map((snapshot) => {
        const nodes = snapshot.nodes.filter((node) => body.session_ids.includes(node.properties.session_id));
        const keys = new Set(nodes.map((node) => node.id));
        return { nodes, edges: snapshot.edges.filter((edge) => keys.has(edge.source) && keys.has(edge.target)) };
      });
      response.end(JSON.stringify({ nodes: selected.flatMap((snapshot) => snapshot.nodes), edges: selected.flatMap((snapshot) => snapshot.edges) }));
    } else response.end(JSON.stringify({ ok: true, status: "healthy", reason: "not_available" }));
  });
  await new Promise<void>((done) => graph.listen(0, "127.0.0.1", done));
  const config: ServerConfig = {
    authToken: "test-token", dataDir: root, host: "127.0.0.1", port: 0,
    gatewayIdleTimeoutMs: 240_000, gatewayTurnTimeoutMs: 0, kernelIdleTimeoutMs: 0,
    modelCatalogPath: resolve(root, "absent.json"), paperPythonPath: resolve(root, "no-python"), paperWorkerPath: resolve(root, "no-worker"),
    permissionWaitTimeoutMs: 0, runnerExecTimeoutMs: 0, runnerMaxOutputBytes: 1_000_000, runnerMaxWorkspaceBytes: 10_737_418_240,
    runnerToken: "runner-test-token", runnerUrl: "http://127.0.0.1:1", sshConfigPath: resolve(root, "ssh-config"), staticDir: resolve(root, "no-web"),
    workspaceUpload: { maxFileBytes: 1_000_000, maxRequestBytes: 10_000_000, maxWorkspaceBytes: 10_737_418_240 },
    memoryGraph: { url: `http://127.0.0.1:${(graph.address() as AddressInfo).port}`, internalToken: "test" },
    evolve: { url: `http://127.0.0.1:${(evolve.address() as AddressInfo).port}`, internalToken: "test" },
  };
  const dependencies = {
    mcpTransport: offlineMcpTransport,
    historyAdapters: {
      sequence: {
        async search() {
          return [{
            channel: "sequence" as const, externalId: "mmseqs-1", objectId: generation.objectId, generation: generation.value,
            basis: { metric: "bits", value: 42, unit: "bit" },
          }];
        },
      },
    },
    measureResearchPackageCapacity: async () => ({
      freeDiskBytes: Number.POSITIVE_INFINITY,
      freeMemoryBytes: Number.POSITIVE_INFINITY,
    }),
  };
  let server = createApiServer(config, dependencies);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  context.after(async () => {
    await closeApiServer(server);
    await new Promise<void>((done) => graph.close(() => done()));
    await new Promise<void>((done) => evolve.close(() => done()));
    await rm(root, { force: true, recursive: true });
  });
  let origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const restart = async () => {
    await closeApiServer(server);
    server = createApiServer(config, dependencies);
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  const rawRequest = async (path: string, init: RequestInit = {}) => {
    return await fetch(`${origin}${path}`, { ...init, headers: { authorization: "Bearer test-token", ...(init.headers ?? {}) } });
  };
  const request = async (path: string, init: RequestInit = {}) => {
    const response = await rawRequest(path, init);
    const text = await response.text();
    assert.equal(response.ok, true, `${path}: ${response.status} ${text}`);
    return text ? JSON.parse(text) : undefined;
  };
  return { request, rawRequest, restart, root };
}

async function continueCopy(
  request: (path: string, init?: RequestInit) => Promise<unknown>,
  runId: string,
  sessionId: string,
  requestId: string,
  commitId: string,
) {
  return await request(`/api/evolve/runs/${runId}/continue`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      requestId,
      sessionId,
      engineRound: 1,
      commitId,
      retrievalEnabled: false,
      items: [spec("A"), spec("B"), spec("C")],
    }),
  }) as { reused: string[]; executionCounts: Record<string, number>; childRun: EvolveRun };
}

test("V01 joint HTTP session covers import, verify, restart, counts and degradation", async (context) => {
  const generation = { value: 1, objectId: "" };
  const { request, rawRequest, restart, root } = await fixture(context, generation);

  const source = await request("/api/projects", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "v01-joint-source" }),
  }) as { id: string; firstSession: { id: string } };
  await rawRequest(`/api/projects/${source.id}/research-package/import?sessionId=${source.firstSession.id}`, {
    method: "POST", body: Buffer.from(researchHistoryFixture().bytes),
  }).then(async (response) => {
    assert.equal(response.ok, true, await response.text());
  });
  const sourceCopyStarted = await request(`/api/sessions/${source.firstSession.id}/research-continuations`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ requestId: "v01-joint-source-copy" }),
  }) as ResearchContinuationOperation;
  const sourceCopy = await waitUntil(async () =>
    await request(`/api/sessions/${source.firstSession.id}/research-continuations/${sourceCopyStarted.id}`) as ResearchContinuationOperation,
  (operation) => operation.state !== "copying", { intervalMs: 50, description: "source research copy" });
  assert.equal(sourceCopy.state, "ready", sourceCopy.error ?? "");
  const sourceSessionId = sourceCopy.entrySessionId!;
  const sourceSession = await request(`/api/sessions/${sourceSessionId}`) as { researchSnapshot?: { operationId: string } };
  const sourceScope = sourceSession.researchSnapshot?.operationId
    ? `snapshot:${sourceSession.researchSnapshot.operationId}`
    : undefined;
  const sourceRunId = await seedPublishedRun(root, sourceSessionId, source.id, sourceScope);
  const sourceContinue = await continueCopy(request, sourceRunId, sourceSessionId, "v01-joint-source-continue", "c1");
  assert.deepEqual(sourceContinue.reused, ["A", "B"]);
  assert.deepEqual(sourceContinue.executionCounts, { A: 0, B: 0, C: 1 });

  const exported = Buffer.from(await (await rawRequest(
    `/api/projects/${source.id}/research-package?sessionId=${sourceSessionId}&level=complete`,
  )).arrayBuffer());
  const target = await request("/api/projects", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "v01-joint-target" }),
  }) as { id: string; firstSession: { id: string } };
  const imported = await rawRequest(`/api/projects/${target.id}/research-package/import?sessionId=${target.firstSession.id}`, {
    method: "POST", body: exported,
  });
  assert.equal(imported.ok, true, await imported.text());

  const copyOnce = async (requestId: string) => {
    const started = await request(`/api/sessions/${target.firstSession.id}/research-continuations`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestId }),
    }) as ResearchContinuationOperation;
    const copied = await waitUntil(async () =>
      await request(`/api/sessions/${target.firstSession.id}/research-continuations/${started.id}`) as ResearchContinuationOperation,
    (operation) => operation.state !== "copying", { intervalMs: 50, description: requestId });
    assert.equal(copied.state, "ready", copied.error ?? "");
    return copied.entrySessionId!;
  };
  const firstSessionId = await copyOnce("v01-joint-target-copy-a");
  const secondSessionId = await copyOnce("v01-joint-target-copy-b");

  const firstRuns = await request(`/api/evolve/runs?sessionId=${firstSessionId}`) as EvolveRun[];
  const secondRuns = await request(`/api/evolve/runs?sessionId=${secondSessionId}`) as EvolveRun[];
  const oldest = (runs: EvolveRun[]) => [...runs].sort((left, right) => left.createdAt.localeCompare(right.createdAt))[0];
  const firstParent = oldest(firstRuns);
  const secondParent = oldest(secondRuns);
  assert.ok(firstParent);
  assert.ok(secondParent);
  assert.equal(firstParent.researchScopeId?.startsWith("snapshot:"), true);
  assert.equal(secondParent.researchScopeId?.startsWith("snapshot:"), true);
  assert.notEqual(firstParent.researchScopeId, secondParent.researchScopeId);

  const firstContinue = await continueCopy(request, firstParent.id, firstSessionId, "v01-joint-copy-a", "c1");
  assert.deepEqual(firstContinue.reused, []);
  const secondContinue = await continueCopy(request, secondParent.id, secondSessionId, "v01-joint-copy-b", "c1");
  assert.deepEqual(secondContinue.reused, []);
  const firstNext = await continueCopy(request, firstContinue.childRun.id, firstSessionId, "v01-joint-copy-a-next", `c-v01-joint-copy-a`);
  assert.deepEqual(firstNext.executionCounts, { A: 0, B: 0, C: 0 });

  const artifacts = await request(`/api/sessions/${firstSessionId}/artifacts`) as { id: string }[];
  const versions = await request(`/api/sessions/${firstSessionId}/artifacts/${artifacts[0]!.id}/versions`) as { id: string; content: { hash: string } }[];
  generation.objectId = versions[0]!.id;
  const saved = await request(`/api/sessions/${firstSessionId}/research-cases`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      goal: "align", action: "search", outcome: "hit", conditions: "batch A",
      limitations: "one sequence", evidenceVersionIds: [versions[0]!.id],
    }),
  }) as { caseId: string };
  const verified = await request(`/api/sessions/${firstSessionId}/research-cases/${saved.caseId}/verify`) as {
    status: string; caseId: string;
  };
  assert.equal(verified.caseId, saved.caseId);
  assert.equal(verified.status, "usable");
  const mapping = {
    channel: "sequence",
    externalId: "mmseqs-1",
    versionId: versions[0]!.id,
    sourceId: "source-a",
    caseId: saved.caseId,
    evidenceVersionId: versions[0]!.id,
    sha256: versions[0]!.content.hash,
  };
  const importedMappings = await request(`/api/sessions/${firstSessionId}/research-history/import`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ mappings: [mapping] }),
  }) as { imported: number };
  assert.equal(importedMappings.imported, 1);
  const queried = await request(`/api/sessions/${firstSessionId}/research-history/query`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ object: { versionId: versions[0]!.id }, channels: ["sequence", "structure"] }),
  }) as {
    nativeVerified: boolean;
    hits: Array<{ caseId: string }>;
    channels: Array<{ channel: string; status: string }>;
  };
  assert.equal(queried.nativeVerified, false);
  assert.equal(queried.hits[0]?.caseId, saved.caseId);
  assert.equal(queried.channels.find((item) => item.channel === "sequence")?.status, "hits");
  assert.equal(queried.channels.find((item) => item.channel === "structure")?.status, "closed");

  await restart();
  const afterRestart = await continueCopy(request, firstContinue.childRun.id, firstSessionId, "v01-joint-copy-a-restart", `c-v01-joint-copy-a`);
  assert.deepEqual(afterRestart.executionCounts, { A: 0, B: 0, C: 0 });
  const status = await request(`/api/sessions/${firstSessionId}/research-history`) as {
    nativeVerified: boolean;
    channels: Array<{ channel: string; status: string }>;
  };
  assert.equal(status.nativeVerified, false);
  const degraded = await request(`/api/sessions/${firstSessionId}/research-history/query`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ object: { versionId: versions[0]!.id }, channels: ["sequence", "structure"] }),
  }) as { hits: Array<{ caseId: string }>; channels: Array<{ channel: string; status: string }> };
  assert.equal(degraded.hits[0]?.caseId, saved.caseId);
  assert.equal(degraded.channels.find((item) => item.channel === "structure")?.status, "closed");
});

const runFile = promisify(execFile);
const desktopHelper = fileURLToPath(new URL("./v01-desktop-http.fixture.ts", import.meta.url));

test("V01 explicit Python diagnostic survives copy, restart and partial retry", async (context) => {
  const previousDiagnostic = process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC;
  const previousLog = process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC_LOG;
  const previousPython = process.env.SCIENCEDISCOVERY_EVOLVE_PYTHON;
  const generation = { value: 1, objectId: "" };
  const { request, rawRequest, restart, root } = await fixture(context, generation);
  const logPath = resolve(root, "diagnostic-items.log");
  process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC = "1";
  process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC_LOG = logPath;
  delete process.env.SCIENCEDISCOVERY_EVOLVE_PYTHON;
  const readLog = async () => {
    try {
      const text = (await readFile(logPath, "utf8")).trim();
      return text ? text.split("\n") : [];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  };
  try {
    const source = await request("/api/projects", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "v01-diagnostic-source" }),
    }) as { id: string; firstSession: { id: string } };
    const seeded = await runFile(process.execPath, [
      "--import", "tsx", desktopHelper, "seed-diagnostic", root, source.firstSession.id, source.id,
    ]);
    const sourceRunId = (JSON.parse(seeded.stdout) as { runId: string }).runId;
    const sourcePlan = await request(`/api/evolve/runs/${sourceRunId}/round`) as {
      lastRound: { engineRound: number; commitId: string };
      nextItems: Array<{ itemId: string }>;
    };
    const first = await request(`/api/evolve/runs/${sourceRunId}/continue`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        requestId: "v01-diag-n3",
        sessionId: source.firstSession.id,
        engineRound: sourcePlan.lastRound.engineRound,
        commitId: sourcePlan.lastRound.commitId,
        retrievalEnabled: false,
        items: sourcePlan.nextItems,
      }),
    }) as { executionCounts: Record<string, number>; childRun: { id: string } };
    assert.deepEqual(first.executionCounts, { A: 0, B: 0, n3: 1 });
    assert.deepEqual(await readLog(), ["n3"]);

    const exported = Buffer.from(await (await rawRequest(
      `/api/projects/${source.id}/research-package?sessionId=${source.firstSession.id}&level=complete`,
    )).arrayBuffer());
    const target = await request("/api/projects", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "v01-diagnostic-target" }),
    }) as { id: string; firstSession: { id: string } };
    const imported = await rawRequest(
      `/api/projects/${target.id}/research-package/import?sessionId=${target.firstSession.id}`,
      { method: "POST", body: exported },
    );
    assert.equal(imported.ok, true, await imported.text());
    const started = await request(`/api/sessions/${target.firstSession.id}/research-continuations`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestId: "v01-diagnostic-copy" }),
    }) as ResearchContinuationOperation;
    const copied = await waitUntil(async () =>
      await request(`/api/sessions/${target.firstSession.id}/research-continuations/${started.id}`) as ResearchContinuationOperation,
    (operation) => operation.state !== "copying", { intervalMs: 50, description: "diagnostic research copy" });
    assert.equal(copied.state, "ready", copied.error ?? "");
    const copySessionId = copied.entrySessionId!;
    const copyRuns = await request(`/api/evolve/runs?sessionId=${copySessionId}`) as EvolveRun[];
    let copyParent: { id: string; plan: { lastRound: { engineRound: number; commitId: string }; nextItems: Array<{ itemId: string }> } } | undefined;
    for (const run of copyRuns) {
      const plan = await request(`/api/evolve/runs/${run.id}/round`) as {
        canContinue: boolean;
        lastRound: { engineRound: number; commitId: string; items: Array<{ itemId: string }> } | null;
        nextItems: Array<{ itemId: string }> | null;
      };
      if (plan.canContinue && plan.lastRound?.items.some((item) => item.itemId === "n3") && plan.nextItems?.some((item) => item.itemId === "n4")) {
        copyParent = { id: run.id, plan: { lastRound: plan.lastRound, nextItems: plan.nextItems } };
      }
    }
    assert.ok(copyParent, "writable copy did not keep the n3 round");
    const fixturePath = resolve(root, "emit.py");
    await writeFile(
      fixturePath,
      "#!/usr/bin/env python3\nimport sys\nsys.stdin.buffer.read()\nsys.stdout.buffer.write(bytes([65,255,66]))\n",
      { mode: 0o700 },
    );
    process.env.SCIENCEDISCOVERY_EVOLVE_PYTHON = fixturePath;
    const rejected = await rawRequest(`/api/evolve/runs/${copyParent.id}/continue`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        requestId: "v01-diag-n4",
        sessionId: copySessionId,
        engineRound: copyParent.plan.lastRound.engineRound,
        commitId: copyParent.plan.lastRound.commitId,
        retrievalEnabled: false,
        items: copyParent.plan.nextItems,
      }),
    });
    assert.equal(rejected.ok, false);
    assert.deepEqual(await readLog(), ["n3"]);
    delete process.env.SCIENCEDISCOVERY_EVOLVE_PYTHON;
    await restart();
    const retried = await request(`/api/evolve/runs/${copyParent.id}/continue`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        requestId: "v01-diag-n4",
        sessionId: copySessionId,
        engineRound: copyParent.plan.lastRound.engineRound,
        commitId: copyParent.plan.lastRound.commitId,
        retrievalEnabled: false,
        items: copyParent.plan.nextItems,
      }),
    }) as { executionCounts: Record<string, number>; childRun: { id: string } };
    assert.equal(retried.executionCounts.n3, 0);
    assert.equal(retried.executionCounts.n4, 1);
    assert.equal(retried.executionCounts.A, 0);
    assert.equal(retried.executionCounts.B, 0);
    const replay = await request(`/api/evolve/runs/${copyParent.id}/continue`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        requestId: "v01-diag-n4",
        sessionId: copySessionId,
        engineRound: copyParent.plan.lastRound.engineRound,
        commitId: copyParent.plan.lastRound.commitId,
        retrievalEnabled: false,
        items: copyParent.plan.nextItems,
      }),
    }) as { childRun: { id: string } };
    assert.equal(replay.childRun.id, retried.childRun.id);
    assert.deepEqual(await readLog(), ["n3", "n4"]);
    const history = await request(`/api/sessions/${copySessionId}/research-history`) as { nativeVerified: boolean };
    assert.equal(history.nativeVerified, false);
  } finally {
    if (previousDiagnostic === undefined) delete process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC;
    else process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC = previousDiagnostic;
    if (previousLog === undefined) delete process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC_LOG;
    else process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC_LOG = previousLog;
    if (previousPython === undefined) delete process.env.SCIENCEDISCOVERY_EVOLVE_PYTHON;
    else process.env.SCIENCEDISCOVERY_EVOLVE_PYTHON = previousPython;
  }
});

test("V01 diagnostic continue previews authorised evidence before execution", async (context) => {
  const previousDiagnostic = process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC;
  const previousLog = process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC_LOG;
  const previousPython = process.env.SCIENCEDISCOVERY_EVOLVE_PYTHON;
  const generation = { value: 1, objectId: "" };
  const { request, rawRequest, restart, root } = await fixture(context, generation);
  const logPath = resolve(root, "diagnostic-items.log");
  process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC = "1";
  process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC_LOG = logPath;
  delete process.env.SCIENCEDISCOVERY_EVOLVE_PYTHON;
  const readLog = async () => {
    try {
      const text = (await readFile(logPath, "utf8")).trim();
      return text ? text.split("\n") : [];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  };
  try {
    const source = await request("/api/projects", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "v01-diagnostic-preview" }),
    }) as { id: string; firstSession: { id: string } };
    await runFile(process.execPath, [
      "--import", "tsx", desktopHelper, "seed-history", root, source.firstSession.id,
    ]);
    await restart();
    const seeded = await runFile(process.execPath, [
      "--import", "tsx", desktopHelper, "seed-diagnostic", root, source.firstSession.id, source.id,
    ]);
    const sourceRunId = (JSON.parse(seeded.stdout) as { runId: string }).runId;
    const sourcePlan = await request(`/api/evolve/runs/${sourceRunId}/round`) as {
      lastRound: { engineRound: number; commitId: string };
      nextItems: Array<{ itemId: string }>;
    };
    await request(`/api/evolve/runs/${sourceRunId}/continue`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        requestId: "v01-diag-preview-n3",
        sessionId: source.firstSession.id,
        engineRound: sourcePlan.lastRound.engineRound,
        commitId: sourcePlan.lastRound.commitId,
        retrievalEnabled: false,
        items: sourcePlan.nextItems,
      }),
    });
    const exported = Buffer.from(await (await rawRequest(
      `/api/projects/${source.id}/research-package?sessionId=${source.firstSession.id}&level=complete`,
    )).arrayBuffer());
    const target = await request("/api/projects", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "v01-diagnostic-preview-target" }),
    }) as { id: string; firstSession: { id: string } };
    const imported = await rawRequest(
      `/api/projects/${target.id}/research-package/import?sessionId=${target.firstSession.id}`,
      { method: "POST", body: exported },
    );
    assert.equal(imported.ok, true, await imported.text());
    const started = await request(`/api/sessions/${target.firstSession.id}/research-continuations`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestId: "v01-diagnostic-preview-copy" }),
    }) as ResearchContinuationOperation;
    const copied = await waitUntil(async () =>
      await request(`/api/sessions/${target.firstSession.id}/research-continuations/${started.id}`) as ResearchContinuationOperation,
    (operation) => operation.state !== "copying", { intervalMs: 50, description: "diagnostic preview copy" });
    assert.equal(copied.state, "ready", copied.error ?? "");
    const copySessionId = copied.entrySessionId!;
    const artifacts = await request(`/api/sessions/${copySessionId}/artifacts`) as { id: string }[];
    assert.ok(artifacts[0], "writable copy did not keep the exported history artifact");
    const versions = await request(`/api/sessions/${copySessionId}/artifacts/${artifacts[0]!.id}/versions`) as {
      id: string; content: { hash: string };
    }[];
    const versionId = versions[0]!.id;
    const sha256 = versions[0]!.content.hash;
    generation.objectId = versionId;
    const saved = await request(`/api/sessions/${copySessionId}/research-cases`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        goal: "align", action: "search", outcome: "hit", conditions: "batch A",
        limitations: "one sequence", evidenceVersionIds: [versionId],
      }),
    }) as { caseId: string };
    await request(`/api/sessions/${copySessionId}/research-history/import`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        mappings: [{
          channel: "sequence", externalId: "mmseqs-1", versionId, sourceId: "source-a",
          caseId: saved.caseId, evidenceVersionId: versionId, sha256,
        }],
      }),
    });
    const preview = await request(`/api/sessions/${copySessionId}/research-history/query`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ object: { versionId }, channels: ["sequence", "structure"] }),
    }) as { hits: Array<{ caseId: string }>; nativeVerified: boolean; channels: Array<{ channel: string; status: string }> };
    assert.equal(preview.hits[0]?.caseId, saved.caseId);
    assert.equal(preview.nativeVerified, false);
    assert.equal(preview.channels.find((item) => item.channel === "structure")?.status, "closed");
    assert.deepEqual(await readLog(), ["n3"]);

    const snapshotRuns = await request(`/api/evolve/runs?sessionId=${target.firstSession.id}`) as EvolveRun[];
    const snapshotRun = snapshotRuns.find((item) => item.origin === "snapshot") ?? snapshotRuns[0];
    assert.ok(snapshotRun);
    const snapshotPlan = await request(`/api/evolve/runs/${snapshotRun.id}/round`) as { canContinue: boolean; reason?: string };
    assert.equal(snapshotPlan.canContinue, false);
    const snapshotContinue = await rawRequest(`/api/evolve/runs/${snapshotRun.id}/continue`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        requestId: "v01-diag-preview-snapshot",
        sessionId: target.firstSession.id,
        engineRound: 1,
        commitId: "c1",
        retrievalEnabled: true,
        retrievalObject: { versionId },
        items: sourcePlan.nextItems,
      }),
    });
    assert.equal(snapshotContinue.ok, false);

    const copyRuns = await request(`/api/evolve/runs?sessionId=${copySessionId}`) as EvolveRun[];
    let copyParent: { id: string; plan: { lastRound: { engineRound: number; commitId: string }; nextItems: Array<{ itemId: string }> } } | undefined;
    for (const run of copyRuns) {
      const plan = await request(`/api/evolve/runs/${run.id}/round`) as {
        canContinue: boolean;
        lastRound: { engineRound: number; commitId: string; items: Array<{ itemId: string }> } | null;
        nextItems: Array<{ itemId: string }> | null;
      };
      if (plan.canContinue && plan.lastRound?.items.some((item) => item.itemId === "n3") && plan.nextItems?.some((item) => item.itemId === "n4")) {
        copyParent = { id: run.id, plan: { lastRound: plan.lastRound, nextItems: plan.nextItems } };
      }
    }
    assert.ok(copyParent, "writable copy did not keep the n3 round");
    const continued = await request(`/api/evolve/runs/${copyParent.id}/continue`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        requestId: "v01-diag-preview-n4",
        sessionId: copySessionId,
        engineRound: copyParent.plan.lastRound.engineRound,
        commitId: copyParent.plan.lastRound.commitId,
        retrievalEnabled: true,
        retrievalObject: { versionId },
        items: copyParent.plan.nextItems,
      }),
    }) as {
      childRun: { id: string };
      executionCounts: Record<string, number>;
      retrieval: { hits: Array<{ caseId: string }>; nativeVerified: boolean; channels: Array<{ channel: string; status: string }> };
    };
    assert.equal(continued.executionCounts.n3, 0);
    assert.equal(continued.executionCounts.n4, 1);
    assert.equal(continued.retrieval.hits[0]?.caseId, saved.caseId);
    assert.equal(continued.retrieval.nativeVerified, false);
    assert.equal(continued.retrieval.channels.find((item) => item.channel === "structure")?.status, "closed");
    const replay = await request(`/api/evolve/runs/${copyParent.id}/continue`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        requestId: "v01-diag-preview-n4",
        sessionId: copySessionId,
        engineRound: copyParent.plan.lastRound.engineRound,
        commitId: copyParent.plan.lastRound.commitId,
        retrievalEnabled: true,
        retrievalObject: { versionId },
        items: copyParent.plan.nextItems,
      }),
    }) as { childRun: { id: string }; retrieval: { hits: Array<{ caseId: string }> } };
    assert.equal(replay.childRun.id, continued.childRun.id);
    assert.equal(replay.retrieval.hits[0]?.caseId, saved.caseId);
    assert.deepEqual(await readLog(), ["n3", "n4"]);
  } finally {
    if (previousDiagnostic === undefined) delete process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC;
    else process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC = previousDiagnostic;
    if (previousLog === undefined) delete process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC_LOG;
    else process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC_LOG = previousLog;
    if (previousPython === undefined) delete process.env.SCIENCEDISCOVERY_EVOLVE_PYTHON;
    else process.env.SCIENCEDISCOVERY_EVOLVE_PYTHON = previousPython;
  }
});
