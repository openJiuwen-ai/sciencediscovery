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
 * E01–E03: the first committed round comes from a normal stub start.
 *
 * Tests create an empty project and session, then start the run through the
 * application entry. They do not write a run, ledger, manifest, version
 * catalog or success status during setup.
 */

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import type { EvolveGoal, EvolveRun } from "@sciencediscovery/schema";

import type { ServerConfig } from "../bootstrap/config.js";
import { closeApiServer, createApiServer } from "../http/index.js";
import { offlineMcpTransport } from "../mcp/offline-transport.fixture.js";
import { waitUntil } from "../../../../test/helpers/wait-until.js";
import { resolveRoundArtifact } from "./round-artifact.js";
import { readLastReusableManifest } from "./round-manifest.js";
import { startStubSidecar, type StubRoundMode } from "./stub-sidecar.fixture.js";

function goal(engine = "stub"): EvolveGoal {
  return {
    algorithm: "puct",
    baselineProgramCas: "sha256:baseline",
    budget: {
      candidateTimeoutSeconds: 60, expansions: 2, maxCostCents: 500, maxSeconds: 1800,
      maxTokens: 200_000, maxTokensPerCall: 16_000, workers: 1,
    },
    engine,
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

async function withServer(mode: StubRoundMode, run: (ctx: {
  origin: string;
  root: string;
  request: (path: string, init?: RequestInit) => Promise<unknown>;
  restart: () => Promise<void>;
}) => Promise<void>): Promise<void> {
  const root = await mkdtemp(resolve(tmpdir(), "e01-first-round-"));
  if (mode !== "complete") await writeFile(resolve(root, "stub-round-mode"), mode, "utf8");
  const graph = createServer((_request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ ok: true, status: "healthy", reason: "not_available" }));
  });
  await new Promise<void>((done) => graph.listen(0, "127.0.0.1", done));
  let evolve = await startStubSidecar(root);
  const config = (): ServerConfig => ({
    authToken: "test-token", dataDir: root, host: "127.0.0.1", port: 0,
    gatewayIdleTimeoutMs: 240_000, gatewayTurnTimeoutMs: 0, kernelIdleTimeoutMs: 0,
    modelCatalogPath: resolve(root, "absent.json"), paperPythonPath: resolve(root, "no-python"), paperWorkerPath: resolve(root, "no-worker"),
    permissionWaitTimeoutMs: 0, runnerExecTimeoutMs: 0, runnerMaxOutputBytes: 1_000_000, runnerMaxWorkspaceBytes: 10_737_418_240,
    runnerToken: "runner-test-token", runnerUrl: "http://127.0.0.1:1", sshConfigPath: resolve(root, "ssh-config"), staticDir: resolve(root, "no-web"),
    workspaceUpload: { maxFileBytes: 1_000_000, maxRequestBytes: 10_000_000, maxWorkspaceBytes: 10_737_418_240 },
    memoryGraph: { url: `http://127.0.0.1:${(graph.address() as AddressInfo).port}`, internalToken: "test" },
    evolve: { url: evolve.url, internalToken: "test" },
  });
  let server = createApiServer(config(), { mcpTransport: offlineMcpTransport });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  let origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(`${origin}${path}`, {
      ...init,
      headers: {
        authorization: "Bearer test-token",
        ...(init.body ? { "content-type": "application/json" } : {}),
        ...(init.headers ?? {}),
      },
    });
    const text = await response.text();
    assert.equal(response.ok, true, `${path}: ${response.status} ${text}`);
    return text ? JSON.parse(text) : undefined;
  };
  const restart = async () => {
    await closeApiServer(server);
    await evolve.close();
    evolve = await startStubSidecar(root);
    server = createApiServer(config(), { mcpTransport: offlineMcpTransport });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  try {
    await run({ origin, root, request, restart });
  } finally {
    await closeApiServer(server);
    await evolve.close();
    await new Promise<void>((done) => graph.close(() => done()));
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        await rm(root, { force: true, recursive: true });
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOTEMPTY" || attempt === 7) throw error;
        await new Promise((done) => setTimeout(done, 50));
      }
    }
  }
}

async function startEmptyRun(
  request: (path: string, init?: RequestInit) => Promise<unknown>,
  engine = "stub",
): Promise<{ sessionId: string; run: EvolveRun }> {
  const created = await request("/api/projects", {
    method: "POST", body: JSON.stringify({ name: "e01-first-round" }),
  }) as { id: string; firstSession: { id: string } };
  const run = await request("/api/evolve/runs", {
    method: "POST",
    body: JSON.stringify({ sessionId: created.firstSession.id, projectId: created.id, goal: goal(engine) }),
  }) as EvolveRun;
  return { sessionId: created.firstSession.id, run };
}

async function waitRun(
  request: (path: string, init?: RequestInit) => Promise<unknown>,
  sessionId: string,
  runId: string,
): Promise<EvolveRun> {
  return await waitUntil(async () => {
    const runs = await request(`/api/evolve/runs?sessionId=${sessionId}`) as EvolveRun[];
    return runs.find((item) => item.id === runId);
  }, (run) => Boolean(run && run.status !== "pending" && run.status !== "running"), {
    intervalMs: 25, description: "stub run to settle",
  }) as EvolveRun;
}

test("a normal stub start publishes a verified first round and continue reuses A and B", async () => {
  await withServer("complete", async ({ request, restart, root }) => {
    const { sessionId, run } = await startEmptyRun(request);
    const settled = await waitRun(request, sessionId, run.id);
    assert.equal(settled.status, "succeeded");
    const artifactA = await resolveRoundArtifact(root, run.id, "ver-A");
    const artifactB = await resolveRoundArtifact(root, run.id, "ver-B");
    assert.ok(artifactA?.sha256);
    assert.ok(artifactB?.sha256);
    const plan = await request(`/api/evolve/runs/${run.id}/round`) as {
      canContinue: boolean;
      lastRound: { commitId: string; items: Array<{ itemId: string; sha256?: string; versionId?: string }> };
      nextItems: Array<{ itemId: string; dependsOn: string[]; inputDigest: string }>;
    };
    assert.equal(plan.canContinue, true);
    assert.deepEqual(plan.lastRound.items.map((item) => item.itemId), ["A", "B"]);
    assert.equal(plan.lastRound.items[0]?.sha256, artifactA?.sha256);
    assert.equal(plan.lastRound.items[1]?.sha256, artifactB?.sha256);
    const first = await request(`/api/evolve/runs/${run.id}/continue`, {
      method: "POST",
      body: JSON.stringify({
        requestId: "e01-first-continue",
        sessionId,
        engineRound: 1,
        commitId: plan.lastRound.commitId,
        items: plan.nextItems,
      }),
    }) as {
      reused: string[];
      recomputed: string[];
      executionCounts: Record<string, number>;
      childRun: { id: string };
    };
    const added = first.recomputed[0]!;
    assert.deepEqual(first.reused.slice().sort(), ["A", "B"]);
    assert.deepEqual(first.recomputed, [added]);
    assert.deepEqual(first.executionCounts, { A: 0, B: 0, [added]: 1 });

    const replay = await request(`/api/evolve/runs/${run.id}/continue`, {
      method: "POST",
      body: JSON.stringify({
        requestId: "e01-first-continue",
        sessionId,
        engineRound: 1,
        commitId: plan.lastRound.commitId,
        items: plan.nextItems,
      }),
    }) as typeof first;
    assert.equal(replay.childRun.id, first.childRun.id);
    assert.deepEqual(replay.executionCounts, { A: 0, B: 0, [added]: 1 });

    await restart();
    const childPlan = await request(`/api/evolve/runs/${first.childRun.id}/round`) as {
      lastRound: { commitId: string; engineRound: number };
      nextItems: Array<{ itemId: string; inputDigest: string }>;
    };
    const changed = childPlan.nextItems.map((item) => (
      item.itemId === "B" ? { ...item, inputDigest: "digest-B-changed" } : item
    ));
    const second = await request(`/api/evolve/runs/${first.childRun.id}/continue`, {
      method: "POST",
      body: JSON.stringify({
        requestId: "e01-restart-continue",
        sessionId,
        engineRound: childPlan.lastRound.engineRound,
        commitId: childPlan.lastRound.commitId,
        items: childPlan.nextItems,
      }),
    }) as typeof first;
    const added2 = second.recomputed[0]!;
    assert.deepEqual(second.reused.slice().sort(), ["A", "B", added].sort());
    assert.deepEqual(second.executionCounts, { A: 0, B: 0, [added]: 0, [added2]: 1 });

    const childAfter = await request(`/api/evolve/runs/${second.childRun.id}/round`) as {
      lastRound: { commitId: string; engineRound: number };
      nextItems: Array<{ itemId: string; dependsOn: string[]; inputDigest: string }>;
    };
    const affected = await request(`/api/evolve/runs/${second.childRun.id}/continue`, {
      method: "POST",
      body: JSON.stringify({
        requestId: "e01-condition-change",
        sessionId,
        engineRound: childAfter.lastRound.engineRound,
        commitId: childAfter.lastRound.commitId,
        items: childAfter.nextItems.map((item) => (
          item.itemId === "B" ? { ...item, inputDigest: "digest-B-changed" } : item
        )),
      }),
    }) as typeof first;
    assert.equal(affected.executionCounts.A, 0);
    assert.equal(affected.executionCounts.B, 1);
    assert.ok(affected.recomputed.includes("B"));
    assert.equal(affected.reused.includes("B"), false);
    void changed;
  });
});

test("missing round events, bad artifacts, interruption and production engines leave no reusable manifest", async () => {
  for (const mode of ["no-round", "missing-artifact", "hash-mismatch", "interrupt"] as const) {
    await withServer(mode, async ({ request, root }) => {
      const { sessionId, run } = await startEmptyRun(request);
      await waitRun(request, sessionId, run.id);
      const plan = await request(`/api/evolve/runs/${run.id}/round`) as { canContinue: boolean; lastRound: unknown };
      assert.equal(plan.canContinue, false, mode);
      assert.equal(plan.lastRound, null, mode);
      assert.equal(await readLastReusableManifest(root, run.id), undefined, mode);
    });
  }

  await withServer("duplicate", async ({ request, root }) => {
    const { sessionId, run } = await startEmptyRun(request);
    await waitRun(request, sessionId, run.id);
    const plan = await request(`/api/evolve/runs/${run.id}/round`) as {
      canContinue: boolean;
      lastRound: { items: Array<{ itemId: string }> };
    };
    assert.equal(plan.canContinue, true);
    assert.deepEqual(plan.lastRound.items.map((item) => item.itemId), ["A", "B"]);
    const commits = JSON.parse(await readFile(resolve(root, "evolution", "runs", run.id, "round-commits.json"), "utf8")) as {
      commits: unknown[];
    };
    assert.equal(commits.commits.length, 1);
  });

  await withServer("complete", async ({ request }) => {
    const { sessionId, run } = await startEmptyRun(request, "puct");
    await waitRun(request, sessionId, run.id);
    const plan = await request(`/api/evolve/runs/${run.id}/round`) as { canContinue: boolean; reason: string };
    assert.equal(plan.canContinue, false);
    assert.match(plan.reason, /history/);
  });
});
