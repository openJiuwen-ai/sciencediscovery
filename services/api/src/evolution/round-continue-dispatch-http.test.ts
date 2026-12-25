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
 * Continue GET, first POST and replay POST report this query's adapter calls.
 * A readability failure after dispatch keeps those call facts and clears hits.
 * Synthetic adapters only. Native engines stay unverified.
 */

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { TestContext } from "node:test";

import type { EvolveGoal, ResearchContinuationOperation } from "@sciencediscovery/schema";

import type { ServerConfig } from "../bootstrap/config.js";
import { closeApiServer, createApiServer } from "../http/index.js";
import { offlineMcpTransport } from "../mcp/offline-transport.fixture.js";
import { SessionStore } from "../store.js";
import { RoundCommitLog, type RoundManifestItem } from "./round-commit.js";
import { writeScopedRoundVersion, type ContinueItemSpec } from "./round-continue.js";
import { publishRoundManifest } from "./round-manifest.js";
import { EvolutionStore } from "./store.js";
import { researchHistoryFixture } from "../../../../test/support/research-package.fixture.js";
import { waitUntil } from "../../../../test/helpers/wait-until.js";

function assertCurrentDispatch(
  response: {
    channels: ReadonlyArray<{ channel: string; called?: boolean; callCount?: number }>;
    elapsedMs?: number;
  } | undefined,
  delta: Partial<Record<"sequence" | "structure", number>>,
  expectedElapsedMs?: number,
): void {
  assert.ok(response);
  const expected = Object.entries(delta);
  assert.deepEqual(
    response.channels.map(row => row.channel).sort(),
    expected.map(([name]) => name).sort(),
    "exactly the requested channels, without duplicates",
  );
  for (const [name, count] of expected) {
    const row: { channel: string; called?: boolean; callCount?: number } | undefined =
      response.channels.find(item => item.channel === name);
    assert.ok(row);
    assert.ok(Number.isSafeInteger(count) && count >= 0);
    assert.equal(row.callCount, count, name + " dispatches in this request only");
    assert.equal(row.called, count > 0, name + " called must match dispatches");
  }
  assert.ok(typeof response.elapsedMs === "number" && Number.isFinite(response.elapsedMs)
    && response.elapsedMs >= 0, "current response must expose a valid elapsedMs, including zero");
  if (expectedElapsedMs !== undefined) assert.equal(response.elapsedMs, expectedElapsedMs);
}

function goal(): EvolveGoal {
  return {
    algorithm: "puct",
    baselineProgramCas: "sha256:baseline",
    budget: {
      candidateTimeoutSeconds: 60, expansions: 6, maxCostCents: 500, maxSeconds: 1800,
      maxTokens: 200_000, maxTokensPerCall: 16_000, workers: 1,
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

async function seedRun(dataDir: string, sessionId: string, projectId: string, researchScopeId: string): Promise<string> {
  const store = new EvolutionStore(dataDir);
  await store.initialize();
  const run = await store.createRun({ goal: goal(), sessionId, projectId, researchScopeId });
  const accepted = await new RoundCommitLog(dataDir).accept(run.id, {
    type: "round_completed", engineRound: 1, commitId: "c1",
  }, 4);
  if (!accepted.accepted) throw new Error("round one was not accepted");
  await writeScopedRoundVersion(dataDir, researchScopeId, { versionId: "ver-a", sha256: "hash-a" });
  await writeScopedRoundVersion(dataDir, researchScopeId, { versionId: "ver-b", sha256: "hash-b" });
  const item = (itemId: string, versionId: string, sha256: string): RoundManifestItem => ({
    ...spec(itemId), status: "completed", versionId, sha256,
  });
  const published = await publishRoundManifest(dataDir, accepted.commit, [
    item("A", "ver-a", "hash-a"),
    item("B", "ver-b", "hash-b"),
  ], async (versionId) => {
    if (versionId === "ver-a") return { versionId, sha256: "hash-a" };
    if (versionId === "ver-b") return { versionId, sha256: "hash-b" };
    return undefined;
  });
  if (!published.published) throw new Error("round one was not published");
  await store.finishRun(run.id, "succeeded");
  return run.id;
}

type ContinueBody = {
  childRun: { id: string };
  executionCounts: Record<string, number>;
  retrieval: {
    enabled: boolean;
    called: boolean;
    nativeVerified: boolean;
    source: string;
    hits: Array<{ caseId: string }>;
    elapsedMs?: number;
    channels: Array<{ channel: "sequence" | "structure"; called: boolean; callCount?: number; status: string; hits: number }>;
    reason?: string;
  };
};

test("HTTP continue keeps this query adapter calls after dispatch loses readability", async (context: TestContext) => {
  const root = await mkdtemp(resolve(tmpdir(), "continue-dispatch-http-"));
  const calls = { sequence: 0, structure: 0 };
  const generation = { objectId: "", failStructure: false };
  const snapshots: Array<{ nodes: Array<{ id: string; properties: { session_id: string } }>; edges: Array<{ source: string; target: string }> }> = [];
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
  const evolve = createServer((request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url === "/health") {
      response.end(JSON.stringify({ status: "healthy" }));
      return;
    }
    response.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((done) => evolve.listen(0, "127.0.0.1", done));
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
  const server = createApiServer(config, {
    mcpTransport: offlineMcpTransport,
    measureResearchPackageCapacity: async () => ({
      freeDiskBytes: Number.POSITIVE_INFINITY,
      freeMemoryBytes: Number.POSITIVE_INFINITY,
    }),
    historyAdapters: {
      sequence: {
        async search() {
          calls.sequence += 1;
          return [{
            channel: "sequence" as const, externalId: "mmseqs-1", objectId: generation.objectId, generation: 1,
            basis: { metric: "bits", value: 42, unit: "bit" },
          }];
        },
      },
      structure: {
        async search() {
          calls.structure += 1;
          if (generation.failStructure) throw new Error("synthetic structure adapter failed");
          return [];
        },
      },
    },
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  context.after(async () => {
    await closeApiServer(server);
    await new Promise<void>((done) => graph.close(() => done()));
    await new Promise<void>((done) => evolve.close(() => done()));
    await rm(root, { force: true, recursive: true });
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const rawRequest = async (path: string, init: RequestInit = {}) => {
    return await fetch(`${origin}${path}`, {
      ...init,
      headers: { authorization: "Bearer test-token", ...(init.headers ?? {}) },
    });
  };
  const request = async (path: string, init: RequestInit = {}) => {
    const response = await rawRequest(path, init);
    const text = await response.text();
    assert.equal(response.ok, true, `${path}: ${response.status} ${text}`);
    return text ? JSON.parse(text) : undefined;
  };

  const project = await request("/api/projects", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "dispatch-http" }),
  }) as { id: string; firstSession: { id: string } };
  const importedPackage = await rawRequest(
    `/api/projects/${project.id}/research-package/import?sessionId=${project.firstSession.id}`,
    { method: "POST", body: Buffer.from(researchHistoryFixture().bytes) },
  );
  assert.equal(importedPackage.ok, true, await importedPackage.text());
  const started = await request(`/api/sessions/${project.firstSession.id}/research-continuations`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ requestId: "dispatch-http-copy" }),
  }) as ResearchContinuationOperation;
  const copied = await waitUntil(async () =>
    await request(`/api/sessions/${project.firstSession.id}/research-continuations/${started.id}`) as ResearchContinuationOperation,
  (operation) => operation.state !== "copying", { intervalMs: 50, description: "dispatch copy" });
  assert.equal(copied.state, "ready", copied.error ?? "");
  const sessionId = copied.entrySessionId!;
  const session = await request(`/api/sessions/${sessionId}`) as { researchSnapshot?: { operationId: string } };
  const researchScopeId = `snapshot:${session.researchSnapshot!.operationId}`;
  const artifacts = await request(`/api/sessions/${sessionId}/artifacts`) as { id: string }[];
  const versions = await request(`/api/sessions/${sessionId}/artifacts/${artifacts[0]!.id}/versions`) as { id: string; content: { hash: string } }[];
  generation.objectId = versions[0]!.id;
  const saved = await request(`/api/sessions/${sessionId}/research-cases`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      goal: "align", action: "search", outcome: "hit", conditions: "batch A",
      limitations: "one sequence", evidenceVersionIds: [versions[0]!.id],
    }),
  }) as { caseId: string };
  await request(`/api/sessions/${sessionId}/research-history/import`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      mappings: [{
        channel: "sequence", externalId: "mmseqs-1", versionId: versions[0]!.id, sourceId: "source-a",
        caseId: saved.caseId, evidenceVersionId: versions[0]!.id, sha256: versions[0]!.content.hash,
      }],
    }),
  });

  const counted = () => ({ sequence: calls.sequence, structure: calls.structure });
  const delta = (before: { sequence: number; structure: number }, after: { sequence: number; structure: number }) => ({
    sequence: after.sequence - before.sequence,
    structure: after.structure - before.structure,
  });
  const channelOf = (body: ContinueBody, channel: "sequence" | "structure") =>
    body.retrieval.channels.find((entry) => entry.channel === channel);

  const runId = await seedRun(root, sessionId, project.id, researchScopeId);
  const plan = await request(`/api/evolve/runs/${runId}/round`) as {
    lastRound: { engineRound: number; commitId: string };
    nextItems: ContinueItemSpec[];
  };
  const continueBody = {
    requestId: "dispatch-http-on",
    sessionId,
    engineRound: plan.lastRound.engineRound,
    commitId: plan.lastRound.commitId,
    items: plan.nextItems,
    retrievalEnabled: true,
    retrievalObject: { versionId: versions[0]!.id },
  };
  const first = await request(`/api/evolve/runs/${runId}/continue`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(continueBody),
  }) as ContinueBody;
  assert.equal(first.retrieval.hits[0]?.caseId, saved.caseId);
  assert.equal(first.retrieval.nativeVerified, false);
  assert.deepEqual(first.executionCounts, { A: 0, B: 0, n3: 1 });
  assert.equal(channelOf(first, "sequence")?.called, true);
  assert.equal(channelOf(first, "structure")?.called, true);

  const originalGet = SessionStore.prototype.getArtifactVersion;
  const inspect = async (
    where: "GET" | "REPLAY" | "FIRST",
    when: "before" | "after" | "single" | "ok",
  ) => {
    const previous = counted();
    generation.failStructure = when === "single";
    SessionStore.prototype.getArtifactVersion = function (sid: string, vid: string) {
      const dispatched = where === "FIRST"
        ? calls.sequence >= previous.sequence + 2 && calls.structure >= previous.structure + 2
        : calls.sequence > previous.sequence && calls.structure > previous.structure;
      if (sid === sessionId && vid === versions[0]!.id && (when === "before" || (when === "after" && dispatched))) {
        return undefined;
      }
      return originalGet.call(this, sid, vid);
    };
    try {
      const body = where === "GET"
        ? await request(`/api/evolve/runs/${first.childRun.id}/continue`) as ContinueBody
        : where === "REPLAY"
          ? await request(`/api/evolve/runs/${runId}/continue`, {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify(continueBody),
          }) as ContinueBody
          : await (async () => {
            const nextRun = await seedRun(root, sessionId, project.id, researchScopeId);
            const nextPlan = await request(`/api/evolve/runs/${nextRun}/round`) as {
              lastRound: { engineRound: number; commitId: string };
              nextItems: ContinueItemSpec[];
            };
            return await request(`/api/evolve/runs/${nextRun}/continue`, {
              method: "POST", headers: { "content-type": "application/json" },
              body: JSON.stringify({
                ...continueBody,
                requestId: `dispatch-http-first-${when}`,
                engineRound: nextPlan.lastRound.engineRound,
                commitId: nextPlan.lastRound.commitId,
                items: nextPlan.nextItems,
              }),
            }) as ContinueBody;
          })();
      const counters = delta(previous, counted());
      assertCurrentDispatch(body.retrieval, counters);
      if (where !== "FIRST") assert.equal(body.childRun.id, first.childRun.id);
      assert.deepEqual(body.executionCounts, { A: 0, B: 0, n3: 1 });
      assert.equal(body.retrieval.nativeVerified, false);
      assert.equal(body.retrieval.called, true);
      assert.deepEqual(counters, when === "before" ? { sequence: 0, structure: 0 } : where === "FIRST" ? { sequence: 2, structure: 2 } : { sequence: 1, structure: 1 });
      assert.equal(channelOf(body, "sequence")?.called, counters.sequence > 0);
      assert.equal(channelOf(body, "structure")?.called, counters.structure > 0);
      if (when === "before" || when === "after") {
        assert.equal(body.retrieval.hits.length, 0);
        assert.equal(channelOf(body, "sequence")?.hits, 0);
        assert.equal(channelOf(body, "structure")?.hits, 0);
        assert.equal(channelOf(body, "sequence")?.status, "unavailable");
        assert.equal(channelOf(body, "structure")?.status, "unavailable");
        assert.equal(body.retrieval.source, when === "after" ? "synthetic-adapter" : "none");
      } else {
        assert.equal(body.retrieval.hits[0]?.caseId, saved.caseId);
        assert.equal(body.retrieval.source, "synthetic-adapter");
        assert.equal(channelOf(body, "sequence")?.status, "hits");
        if (when === "single") assert.equal(channelOf(body, "structure")?.status, "unavailable");
      }
    } finally {
      SessionStore.prototype.getArtifactVersion = originalGet;
      generation.failStructure = false;
    }
  };

  for (const where of ["GET", "REPLAY"] as const) {
    for (const when of ["before", "after", "single", "ok"] as const) await inspect(where, when);
  }
  for (const when of ["before", "after", "single", "ok"] as const) await inspect("FIRST", when);
});

test("HTTP continue does not claim a missing structure adapter was called", async (context: TestContext) => {
  const root = await mkdtemp(resolve(tmpdir(), "continue-dispatch-missing-"));
  const calls = { sequence: 0, structure: 0 };
  const generation = { objectId: "" };
  const snapshots: Array<{ nodes: Array<{ id: string; properties: { session_id: string } }>; edges: Array<{ source: string; target: string }> }> = [];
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
  const evolve = createServer((request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url === "/health") {
      response.end(JSON.stringify({ status: "healthy" }));
      return;
    }
    response.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((done) => evolve.listen(0, "127.0.0.1", done));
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
  const server = createApiServer(config, {
    mcpTransport: offlineMcpTransport,
    measureResearchPackageCapacity: async () => ({
      freeDiskBytes: Number.POSITIVE_INFINITY,
      freeMemoryBytes: Number.POSITIVE_INFINITY,
    }),
    historyAdapters: {
      sequence: {
        async search() {
          calls.sequence += 1;
          return [{
            channel: "sequence" as const, externalId: "mmseqs-1", objectId: generation.objectId, generation: 1,
            basis: { metric: "bits", value: 42, unit: "bit" },
          }];
        },
      },
    },
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  context.after(async () => {
    await closeApiServer(server);
    await new Promise<void>((done) => graph.close(() => done()));
    await new Promise<void>((done) => evolve.close(() => done()));
    await rm(root, { force: true, recursive: true });
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const rawRequest = async (path: string, init: RequestInit = {}) => {
    return await fetch(`${origin}${path}`, {
      ...init,
      headers: { authorization: "Bearer test-token", ...(init.headers ?? {}) },
    });
  };
  const request = async (path: string, init: RequestInit = {}) => {
    const response = await rawRequest(path, init);
    const text = await response.text();
    assert.equal(response.ok, true, `${path}: ${response.status} ${text}`);
    return text ? JSON.parse(text) : undefined;
  };

  const project = await request("/api/projects", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "dispatch-missing" }),
  }) as { id: string; firstSession: { id: string } };
  const importedPackage = await rawRequest(
    `/api/projects/${project.id}/research-package/import?sessionId=${project.firstSession.id}`,
    { method: "POST", body: Buffer.from(researchHistoryFixture().bytes) },
  );
  assert.equal(importedPackage.ok, true, await importedPackage.text());
  const started = await request(`/api/sessions/${project.firstSession.id}/research-continuations`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ requestId: "dispatch-missing-copy" }),
  }) as ResearchContinuationOperation;
  const copied = await waitUntil(async () =>
    await request(`/api/sessions/${project.firstSession.id}/research-continuations/${started.id}`) as ResearchContinuationOperation,
  (operation) => operation.state !== "copying", { intervalMs: 50, description: "missing adapter copy" });
  assert.equal(copied.state, "ready", copied.error ?? "");
  const sessionId = copied.entrySessionId!;
  const session = await request(`/api/sessions/${sessionId}`) as { researchSnapshot?: { operationId: string } };
  const researchScopeId = `snapshot:${session.researchSnapshot!.operationId}`;
  const artifacts = await request(`/api/sessions/${sessionId}/artifacts`) as { id: string }[];
  const versions = await request(`/api/sessions/${sessionId}/artifacts/${artifacts[0]!.id}/versions`) as { id: string; content: { hash: string } }[];
  generation.objectId = versions[0]!.id;
  const saved = await request(`/api/sessions/${sessionId}/research-cases`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      goal: "align", action: "search", outcome: "hit", conditions: "batch A",
      limitations: "one sequence", evidenceVersionIds: [versions[0]!.id],
    }),
  }) as { caseId: string };
  await request(`/api/sessions/${sessionId}/research-history/import`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      mappings: [{
        channel: "sequence", externalId: "mmseqs-1", versionId: versions[0]!.id, sourceId: "source-a",
        caseId: saved.caseId, evidenceVersionId: versions[0]!.id, sha256: versions[0]!.content.hash,
      }],
    }),
  });

  const runId = await seedRun(root, sessionId, project.id, researchScopeId);
  const plan = await request(`/api/evolve/runs/${runId}/round`) as {
    lastRound: { engineRound: number; commitId: string };
    nextItems: ContinueItemSpec[];
  };
  const continued = await request(`/api/evolve/runs/${runId}/continue`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      requestId: "dispatch-missing-on",
      sessionId,
      engineRound: plan.lastRound.engineRound,
      commitId: plan.lastRound.commitId,
      items: plan.nextItems,
      retrievalEnabled: true,
      retrievalObject: { versionId: versions[0]!.id },
    }),
  }) as ContinueBody;
  assert.equal(calls.structure, 0);
  assert.equal(continued.retrieval.hits[0]?.caseId, saved.caseId);
  assert.equal(continued.retrieval.channels.find((channel) => channel.channel === "sequence")?.called, true);
  assert.equal(continued.retrieval.channels.find((channel) => channel.channel === "structure")?.called, false);
  assert.equal(continued.retrieval.channels.find((channel) => channel.channel === "structure")?.status, "closed");
  assert.equal(continued.retrieval.nativeVerified, false);

  const previous = { sequence: calls.sequence, structure: calls.structure };
  const originalGet = SessionStore.prototype.getArtifactVersion;
  SessionStore.prototype.getArtifactVersion = function (sid: string, vid: string) {
    if (sid === sessionId && vid === versions[0]!.id && calls.sequence > previous.sequence) return undefined;
    return originalGet.call(this, sid, vid);
  };
  try {
    const reread = await request(`/api/evolve/runs/${continued.childRun.id}/continue`) as ContinueBody;
    assert.equal(calls.sequence, previous.sequence + 1);
    assert.equal(calls.structure, 0);
    assert.equal(reread.childRun.id, continued.childRun.id);
    assert.deepEqual(reread.executionCounts, continued.executionCounts);
    assert.equal(reread.retrieval.hits.length, 0);
    assert.equal(reread.retrieval.nativeVerified, false);
    assert.equal(reread.retrieval.source, "synthetic-adapter");
    assert.equal(reread.retrieval.channels.find((channel) => channel.channel === "sequence")?.called, true);
    assert.equal(reread.retrieval.channels.find((channel) => channel.channel === "structure")?.called, false);
    assert.equal(reread.retrieval.channels.find((channel) => channel.channel === "structure")?.status, "closed");
  } finally {
    SessionStore.prototype.getArtifactVersion = originalGet;
  }
});
