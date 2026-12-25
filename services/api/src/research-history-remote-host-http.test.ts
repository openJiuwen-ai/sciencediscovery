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
 * P01/P02: a ready mock remote host does not enable history retrieval.
 *
 * Formal startup leaves historyAdapters unset. Remote-host settings are
 * compute/SSH records only. This fixture injects a local fake SSH transport
 * and no history adapters. Query and continue must keep channels closed,
 * report no adapter calls or hits, and keep nativeVerified false.
 * Native MMseqs2 and Foldseek stay unverified. No network is used.
 */

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { TestContext } from "node:test";

import { RemoteComputeClient, type RemoteSshAccess } from "@sciencediscovery/executor";
import type { EvolveGoal, RemoteHostTarget, ResearchContinuationOperation } from "@sciencediscovery/schema";

import type { ServerConfig } from "./bootstrap/config.js";
import { closeApiServer, createApiServer } from "./http/index.js";
import { offlineMcpTransport } from "./mcp/offline-transport.fixture.js";
import { RoundCommitLog, type RoundManifestItem } from "./evolution/round-commit.js";
import { writeScopedRoundVersion, type ContinueItemSpec } from "./evolution/round-continue.js";
import { publishRoundManifest } from "./evolution/round-manifest.js";
import { EvolutionStore } from "./evolution/store.js";
import { researchHistoryFixture } from "../../../test/support/research-package.fixture.js";
import { waitUntil } from "../../../test/helpers/wait-until.js";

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

test("ready mock remote host without history adapters keeps retrieval closed", async (context: TestContext) => {
  const root = await mkdtemp(resolve(tmpdir(), "history-remote-host-"));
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
  const probes: RemoteSshAccess[] = [];
  const remoteCompute = new RemoteComputeClient(resolve(root, "ssh-config"), async () => {
    throw new Error("Explicit access required");
  }, {
    transport: {
      open: async () => { throw new Error("No real SSH in this test"); },
      run: async (target) => {
        probes.push(structuredClone(target));
        return { exitCode: 0, stderr: "", stdout: "platform=Linux\ncpu=8\nmemory_kib=65536\nrunner=1\nnode=v22.19.0\n" };
      },
    },
  });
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
    remoteCompute,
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

  const added = await rawRequest("/api/remote-hosts", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ alias: "ready-mock-host", username: "operator", password: "local-only" }),
  });
  const addedText = await added.text();
  assert.equal(added.status, 201, addedText);
  const host = JSON.parse(addedText) as RemoteHostTarget;
  assert.equal(host.status, "ready");
  assert.equal(probes.length > 0, true);
  assert.equal(probes.every((item) => item.destination === "ready-mock-host"), true);

  const project = await request("/api/projects", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "history-remote-host" }),
  }) as { id: string; firstSession: { id: string } };
  const importedPackage = await rawRequest(
    `/api/projects/${project.id}/research-package/import?sessionId=${project.firstSession.id}`,
    { method: "POST", body: Buffer.from(researchHistoryFixture().bytes) },
  );
  assert.equal(importedPackage.ok, true, await importedPackage.text());
  const started = await request(`/api/sessions/${project.firstSession.id}/research-continuations`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ requestId: "history-remote-host-copy" }),
  }) as ResearchContinuationOperation;
  const copied = await waitUntil(async () =>
    await request(`/api/sessions/${project.firstSession.id}/research-continuations/${started.id}`) as ResearchContinuationOperation,
  (operation) => operation.state !== "copying", { intervalMs: 50, description: "remote-host history copy" });
  assert.equal(copied.state, "ready", copied.error ?? "");
  const sessionId = copied.entrySessionId!;
  const session = await request(`/api/sessions/${sessionId}`) as { researchSnapshot?: { operationId: string } };
  const researchScopeId = `snapshot:${session.researchSnapshot!.operationId}`;
  const artifacts = await request(`/api/sessions/${sessionId}/artifacts`) as { id: string }[];
  const versions = await request(`/api/sessions/${sessionId}/artifacts/${artifacts[0]!.id}/versions`) as { id: string; content: { hash: string } }[];
  await request(`/api/sessions/${sessionId}/research-cases`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      goal: "align", action: "search", outcome: "hit", conditions: "batch A",
      limitations: "one sequence", evidenceVersionIds: [versions[0]!.id],
    }),
  });

  const status = await request(`/api/sessions/${sessionId}/research-history`) as {
    nativeVerified: boolean;
    channels: Array<{ channel: string; status: string; reason?: string }>;
  };
  assert.equal(status.nativeVerified, false);
  assert.equal(status.channels.find((item) => item.channel === "sequence")?.reason, "native MMseqs2 is unverified");
  assert.equal(status.channels.find((item) => item.channel === "structure")?.reason, "native Foldseek is unverified");

  const query = await request(`/api/sessions/${sessionId}/research-history/query`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ object: { versionId: versions[0]!.id }, channels: ["sequence", "structure"] }),
  }) as {
    nativeVerified: boolean;
    hits: unknown[];
    channels: Array<{ channel: string; status: string; reason?: string; hits: unknown[] }>;
  };
  assert.equal(query.nativeVerified, false);
  assert.equal(query.hits.length, 0);
  assert.equal(query.channels.find((item) => item.channel === "sequence")?.status, "closed");
  assert.equal(query.channels.find((item) => item.channel === "structure")?.status, "closed");
  assert.equal(query.channels.find((item) => item.channel === "sequence")?.reason, "channel closed");
  assert.equal(query.channels.find((item) => item.channel === "structure")?.reason, "channel closed");
  assert.equal(query.channels.every((item) => item.hits.length === 0), true);

  const runId = await seedRun(root, sessionId, project.id, researchScopeId);
  const plan = await request(`/api/evolve/runs/${runId}/round`) as {
    lastRound: { engineRound: number; commitId: string };
    nextItems: ContinueItemSpec[];
  };
  type ContinueBody = {
    childRun: { id: string };
    retrieval: {
      enabled: boolean;
      called: boolean;
      nativeVerified: boolean;
      source: string;
      hits: unknown[];
      channels: Array<{ channel: string; called: boolean; status: string; hits: number; reason?: string }>;
    };
  };
  const continued = await request(`/api/evolve/runs/${runId}/continue`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      requestId: "remote-host-no-adapter",
      sessionId,
      engineRound: plan.lastRound.engineRound,
      commitId: plan.lastRound.commitId,
      items: plan.nextItems,
      retrievalEnabled: true,
      retrievalObject: { versionId: versions[0]!.id },
    }),
  }) as ContinueBody;
  assert.equal(continued.retrieval.enabled, true);
  assert.equal(continued.retrieval.called, true);
  assert.equal(continued.retrieval.nativeVerified, false);
  assert.equal(continued.retrieval.source, "none");
  assert.equal(continued.retrieval.hits.length, 0);
  assert.equal(continued.retrieval.channels.find((item) => item.channel === "sequence")?.called, false);
  assert.equal(continued.retrieval.channels.find((item) => item.channel === "structure")?.called, false);
  assert.equal(continued.retrieval.channels.find((item) => item.channel === "sequence")?.status, "closed");
  assert.equal(continued.retrieval.channels.find((item) => item.channel === "structure")?.status, "closed");
  assert.equal(continued.retrieval.channels.every((item) => item.hits === 0), true);

  const receipt = await request(`/api/evolve/runs/${continued.childRun.id}/continue`) as ContinueBody;
  assert.equal(receipt.retrieval.nativeVerified, false);
  assert.equal(receipt.retrieval.source, "none");
  assert.equal(receipt.retrieval.hits.length, 0);
  assert.equal(receipt.retrieval.channels.find((item) => item.channel === "sequence")?.called, false);
  assert.equal(receipt.retrieval.channels.find((item) => item.channel === "structure")?.called, false);
  assert.equal(receipt.retrieval.channels.every((item) => item.status === "closed" && item.hits === 0), true);
});
