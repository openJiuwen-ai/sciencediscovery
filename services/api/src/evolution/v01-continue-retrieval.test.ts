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
 * V01: continue retrieval uses the authorised history query.
 *
 * The same synthetic round is continued with retrieval off, on, and with one
 * channel failing. Hits never change A, B or the new item's execution count.
 * Native MMseqs2 and Foldseek stay unverified. These adapters are test doubles.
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
import { RoundCommitLog, type RoundManifestItem } from "./round-commit.js";
import { writeScopedRoundVersion, type ContinueItemSpec } from "./round-continue.js";
import { publishRoundManifest } from "./round-manifest.js";
import { EvolutionStore } from "./store.js";
import { researchHistoryFixture } from "../../../../test/support/research-package.fixture.js";
import { waitUntil } from "../../../../test/helpers/wait-until.js";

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

test("continue retrieval compares off, on and one failed channel", async (context: TestContext) => {
  const root = await mkdtemp(resolve(tmpdir(), "v01-continue-retrieval-"));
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
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "v01-retrieval" }),
  }) as { id: string; firstSession: { id: string } };
  const importedPackage = await rawRequest(
    `/api/projects/${project.id}/research-package/import?sessionId=${project.firstSession.id}`,
    { method: "POST", body: Buffer.from(researchHistoryFixture().bytes) },
  );
  assert.equal(importedPackage.ok, true, await importedPackage.text());
  const started = await request(`/api/sessions/${project.firstSession.id}/research-continuations`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ requestId: "v01-retrieval-copy" }),
  }) as ResearchContinuationOperation;
  const copied = await waitUntil(async () =>
    await request(`/api/sessions/${project.firstSession.id}/research-continuations/${started.id}`) as ResearchContinuationOperation,
  (operation) => operation.state !== "copying", { intervalMs: 50, description: "retrieval copy" });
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

  type ContinueBody = {
    childRun: { id: string };
    executionCounts: Record<string, number>;
    retrieval: {
      enabled: boolean;
      called: boolean;
      elapsedMs: number;
      nativeVerified: boolean;
      source: string;
      hits: Array<{ caseId: string; channels: Array<{ basis: { metric: string; value: number } }> }>;
      channels: Array<{ channel: string; called: boolean; status: string; hits: number; reason?: string }>;
    };
  };

  const continueOnce = async (requestId: string, retrievalEnabled: boolean) => {
    const runId = await seedRun(root, sessionId, project.id, researchScopeId);
    const plan = await request(`/api/evolve/runs/${runId}/round`) as {
      lastRound: { engineRound: number; commitId: string };
      nextItems: ContinueItemSpec[];
    };
    const wallStarted = Date.now();
    const result = await request(`/api/evolve/runs/${runId}/continue`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        requestId,
        sessionId,
        engineRound: plan.lastRound.engineRound,
        commitId: plan.lastRound.commitId,
        items: plan.nextItems,
        retrievalEnabled,
        ...(retrievalEnabled ? { retrievalObject: { versionId: versions[0]!.id } } : {}),
      }),
    }) as ContinueBody;
    return { runId, plan, result, wallMs: Date.now() - wallStarted };
  };

  const counted = () => ({ sequence: calls.sequence, structure: calls.structure });
  const delta = (before: { sequence: number; structure: number }, after: { sequence: number; structure: number }) => ({
    sequence: after.sequence - before.sequence,
    structure: after.structure - before.structure,
  });
  const beforePreview = counted();
  const preview = await request(`/api/sessions/${sessionId}/research-history/query`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ object: { versionId: versions[0]!.id }, channels: ["sequence", "structure"] }),
  }) as { hits: Array<{ caseId: string }>; nativeVerified: boolean };
  assert.equal(preview.hits[0]?.caseId, saved.caseId);
  assert.equal(preview.nativeVerified, false);
  assert.equal(calls.sequence, 1);
  assert.equal(calls.structure, 1);
  const afterPreview = counted();

  const off = await continueOnce("retrieval-off-0001", false);
  assert.equal(calls.sequence, 1);
  assert.equal(calls.structure, 1);
  assert.equal(off.result.retrieval.called, false);
  assert.equal(off.result.retrieval.nativeVerified, false);
  assert.equal(off.result.retrieval.source, "none");
  assert.equal(off.result.executionCounts.A, 0);
  assert.equal(off.result.executionCounts.B, 0);
  assert.equal(off.result.executionCounts.n3, 1);
  const afterOff = counted();

  const on = await continueOnce("retrieval-on-00001", true);
  // Continue re-verifies before execution and again for the returned display.
  assert.equal(calls.sequence, 3);
  assert.equal(calls.structure, 3);
  assert.equal(on.result.retrieval.called, true);
  assert.equal(on.result.retrieval.source, "synthetic-adapter");
  assert.equal(on.result.retrieval.nativeVerified, false);
  assert.equal(on.result.retrieval.hits[0]?.caseId, saved.caseId);
  assert.equal(on.result.retrieval.hits[0]?.channels[0]?.basis.value, 42);
  assert.equal(on.result.retrieval.channels.find((channel) => channel.channel === "sequence")?.called, true);
  assert.equal(on.result.executionCounts.A, 0);
  assert.equal(on.result.executionCounts.B, 0);
  assert.equal(on.result.executionCounts.n3, 1);
  assert.equal(on.result.retrieval.elapsedMs >= 0, true);
  const afterOn = counted();

  generation.failStructure = true;
  const degraded = await continueOnce("retrieval-degrade-01", true);
  assert.equal(calls.sequence, 5);
  assert.equal(calls.structure, 5);
  assert.equal(degraded.result.retrieval.channels.find((channel) => channel.channel === "structure")?.status, "unavailable");
  assert.equal(degraded.result.retrieval.hits[0]?.caseId, saved.caseId);
  assert.equal(degraded.result.executionCounts.A, 0);
  assert.equal(degraded.result.executionCounts.B, 0);
  assert.equal(degraded.result.executionCounts.n3, 1);
  const afterDegrade = counted();

  await request(`/api/sessions/${sessionId}/research-history/sources/source-a`, { method: "DELETE" });
  const replay = await request(`/api/evolve/runs/${on.runId}/continue`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      requestId: "retrieval-on-00001",
      sessionId,
      engineRound: on.plan.lastRound.engineRound,
      commitId: on.plan.lastRound.commitId,
      items: on.plan.nextItems,
      retrievalEnabled: true,
      retrievalObject: { versionId: versions[0]!.id },
    }),
  }) as ContinueBody;
  assert.equal(replay.childRun.id, on.result.childRun.id);
  assert.equal(replay.retrieval.hits.length, 0);
  assert.equal(replay.executionCounts.n3, 1);
  assert.equal(calls.sequence, 6);
  const afterReplay = counted();
  const previewDelta = delta(beforePreview, afterPreview);
  const offDelta = delta(afterPreview, afterOff);
  const onDelta = delta(afterOff, afterOn);
  const degradeDelta = delta(afterOn, afterDegrade);
  const replayDelta = delta(afterDegrade, afterReplay);
  assert.deepEqual(previewDelta, { sequence: 1, structure: 1 });
  assert.deepEqual(offDelta, { sequence: 0, structure: 0 });
  assert.deepEqual(onDelta, { sequence: 2, structure: 2 });
  assert.deepEqual(degradeDelta, { sequence: 2, structure: 2 });
  assert.deepEqual(replayDelta, { sequence: 1, structure: 1 });
  console.log(JSON.stringify({
    adapter: "synthetic-test",
    nativeVerified: false,
    preview: { ...previewDelta, hits: preview.hits.length },
    off: { ...offDelta, hits: off.result.retrieval.hits.length, elapsedMs: off.result.retrieval.elapsedMs, counts: off.result.executionCounts, wallMs: off.wallMs },
    on: {
      preview: previewDelta,
      preflightAndReceipt: onDelta,
      hits: on.result.retrieval.hits.length,
      elapsedMs: on.result.retrieval.elapsedMs,
      counts: on.result.executionCounts,
      wallMs: on.wallMs,
    },
    degrade: {
      ...degradeDelta,
      structureStatus: degraded.result.retrieval.channels.find((channel) => channel.channel === "structure")?.status,
      hits: degraded.result.retrieval.hits.length,
      elapsedMs: degraded.result.retrieval.elapsedMs,
      counts: degraded.result.executionCounts,
      wallMs: degraded.wallMs,
    },
    replayAfterDelete: { child: replay.childRun.id, hits: replay.retrieval.hits.length, ...replayDelta },
  }));
});
