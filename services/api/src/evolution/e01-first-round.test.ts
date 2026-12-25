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
 * orchestrator. They do not write a run, ledger, manifest, version
 * catalog or success status during setup.
 */

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdtemp, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import type { EvolveGoal, EvolveRun, ResearchContinuationOperation } from "@sciencediscovery/schema";

import type { ServerConfig } from "../bootstrap/config.js";
import { closeApiServer, createApiServer } from "../http/index.js";
import type { EvolveOrchestrator } from "./orchestrator.js";
import { offlineMcpTransport } from "../mcp/offline-transport.fixture.js";
import { waitUntil } from "../../../../test/helpers/wait-until.js";
import { resolveRoundArtifact, roundArtifactPath, stubRoundVersionId } from "./round-artifact.js";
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

function orchestratorOf(server: Server): EvolveOrchestrator {
  const orchestrator = (server as Server & { evolveOrchestrator?: EvolveOrchestrator }).evolveOrchestrator;
  assert.ok(orchestrator, "createApiServer must expose the evolve orchestrator");
  return orchestrator;
}

async function withServer(mode: StubRoundMode, run: (ctx: {
  origin: string;
  root: string;
  request: (path: string, init?: RequestInit) => Promise<unknown>;
  requestRaw: (path: string, init?: RequestInit) => Promise<{ status: number; body: unknown }>;
  rawRequest: (path: string, init?: RequestInit) => Promise<Response>;
  restart: () => Promise<void>;
  startRun: (sessionId: string, projectId: string, engine?: string) => Promise<EvolveRun>;
}) => Promise<void>) {
  const root = await mkdtemp(resolve(tmpdir(), "e01-first-round-"));
  if (mode !== "complete") await writeFile(resolve(root, "stub-round-mode"), mode, "utf8");
  const snapshots: Array<{ nodes: Array<{ id: string; properties: { session_id: string } }>; edges: Array<{ source: string; target: string }> }> = [];
  const graph = createServer(async (incoming, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk as Buffer);
    const payload = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
      session_ids?: string[];
      nodes?: Array<{ id: string; properties: { session_id: string } }>;
      edges?: Array<{ source: string; target: string }>;
    } : {};
    response.setHeader("content-type", "application/json");
    if (incoming.url === "/internal/research-package/import") {
      snapshots.push({
        nodes: payload.nodes ?? [],
        edges: payload.edges ?? [],
      });
    }
    if (incoming.url === "/internal/research-package/export") {
      const selected = snapshots.map((snapshot) => {
        const nodes = snapshot.nodes.filter((node) => payload.session_ids?.includes(node.properties.session_id));
        const keys = new Set(nodes.map((node) => node.id));
        return { nodes, edges: snapshot.edges.filter((edge) => keys.has(edge.source) && keys.has(edge.target)) };
      });
      response.end(JSON.stringify({ nodes: selected.flatMap((snapshot) => snapshot.nodes), edges: selected.flatMap((snapshot) => snapshot.edges) }));
      return;
    }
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
  const rawRequest = async (path: string, init: RequestInit = {}) => fetch(`${origin}${path}`, {
    ...init,
    headers: {
      authorization: "Bearer test-token",
      ...(typeof init.body === "string" ? { "content-type": "application/json" } : {}),
      ...(init.headers ?? {}),
    },
  });
  const requestRaw = async (path: string, init: RequestInit = {}) => {
    const response = await rawRequest(path, init);
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : undefined };
  };
  const request = async (path: string, init: RequestInit = {}) => {
    const result = await requestRaw(path, init);
    assert.equal(result.status >= 200 && result.status < 300, true, `${path}: ${result.status} ${JSON.stringify(result.body)}`);
    return result.body;
  };
  const restart = async () => {
    await closeApiServer(server);
    await evolve.close();
    evolve = await startStubSidecar(root);
    server = createApiServer(config(), { mcpTransport: offlineMcpTransport });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  const startRun = async (sessionId: string, projectId: string, engine = "stub") =>
    await orchestratorOf(server).start({
      goal: goal(engine),
      sessionId,
      projectId,
      researchScopeId: `project:${projectId}`,
    });
  try {
    await run({ origin, root, request, requestRaw, rawRequest, restart, startRun });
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
  startRun: (sessionId: string, projectId: string, engine?: string) => Promise<EvolveRun>,
  engine = "stub",
  name = "e01-first-round",
): Promise<{ projectId: string; sessionId: string; run: EvolveRun }> {
  const created = await request("/api/projects", {
    method: "POST", body: JSON.stringify({ name }),
  }) as { id: string; firstSession: { id: string } };
  const run = await startRun(created.firstSession.id, created.id, engine);
  return { projectId: created.id, sessionId: created.firstSession.id, run };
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
  await withServer("complete", async ({ request, restart, root, startRun }) => {
    const { sessionId, run } = await startEmptyRun(request, startRun);
    const settled = await waitRun(request, sessionId, run.id);
    assert.equal(settled.status, "succeeded");
    const artifactA = await resolveRoundArtifact(root, run.id, stubRoundVersionId(run.id, "A"));
    const artifactB = await resolveRoundArtifact(root, run.id, stubRoundVersionId(run.id, "B"));
    assert.ok(artifactA?.sha256);
    assert.ok(artifactB?.sha256);
    const plan = await request(`/api/evolve/runs/${run.id}/round`) as {
      canContinue: boolean;
      lastRound: { commitId: string; items: Array<{ itemId: string; sha256?: string; versionId?: string }> };
      nextItems: Array<{ itemId: string; dependsOn: string[]; inputDigest: string }>;
    };
    assert.equal(plan.canContinue, true);
    assert.deepEqual(plan.lastRound.items.map((item) => item.itemId), ["A", "B"]);
    assert.equal(plan.lastRound.items[0]?.versionId, stubRoundVersionId(run.id, "A"));
    assert.equal(plan.lastRound.items[1]?.versionId, stubRoundVersionId(run.id, "B"));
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
    await withServer(mode, async ({ request, root, startRun }) => {
      const { sessionId, run } = await startEmptyRun(request, startRun);
      await waitRun(request, sessionId, run.id);
      const plan = await request(`/api/evolve/runs/${run.id}/round`) as { canContinue: boolean; lastRound: unknown };
      assert.equal(plan.canContinue, false, mode);
      assert.equal(plan.lastRound, null, mode);
      assert.equal(await readLastReusableManifest(root, run.id), undefined, mode);
    });
  }

  await withServer("duplicate", async ({ request, root, startRun }) => {
    const { sessionId, run } = await startEmptyRun(request, startRun);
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

  await withServer("complete", async ({ request, startRun }) => {
    const { sessionId, run } = await startEmptyRun(request, startRun, "puct");
    await waitRun(request, sessionId, run.id);
    const plan = await request(`/api/evolve/runs/${run.id}/round`) as { canContinue: boolean; reason: string };
    assert.equal(plan.canContinue, false);
    assert.match(plan.reason, /history/);
  });
});

async function continueRun(
  request: (path: string, init?: RequestInit) => Promise<unknown>,
  runId: string,
  sessionId: string,
  requestId: string,
): Promise<{
  reused: string[];
  recomputed: string[];
  executionCounts: Record<string, number>;
  childRun: { id: string };
}> {
  const plan = await request(`/api/evolve/runs/${runId}/round`) as {
    canContinue: boolean;
    lastRound: { engineRound: number; commitId: string };
    nextItems: unknown;
  };
  assert.equal(plan.canContinue, true);
  return await request(`/api/evolve/runs/${runId}/continue`, {
    method: "POST",
    body: JSON.stringify({
      requestId,
      sessionId,
      engineRound: plan.lastRound.engineRound,
      commitId: plan.lastRound.commitId,
      items: plan.nextItems,
    }),
  }) as {
    reused: string[];
    recomputed: string[];
    executionCounts: Record<string, number>;
    childRun: { id: string };
  };
}

test("another project or a second run in the same project does not steal first-round reuse", async () => {
  await withServer("complete", async ({ request, restart, startRun }) => {
    const first = await startEmptyRun(request, startRun, "stub", "e01-scope-a");
    await waitRun(request, first.sessionId, first.run.id);
    const other = await startEmptyRun(request, startRun, "stub", "e01-scope-b");
    await waitRun(request, other.sessionId, other.run.id);
    const second = await startRun(first.sessionId, first.projectId);
    await waitRun(request, first.sessionId, second.id);
    await restart();

    const original = await continueRun(request, first.run.id, first.sessionId, "e01-scope-original");
    assert.deepEqual(original.reused.slice().sort(), ["A", "B"]);
    assert.equal(original.executionCounts.A, 0);
    assert.equal(original.executionCounts.B, 0);
    assert.equal(original.recomputed.length, 1);
    assert.equal(original.executionCounts[original.recomputed[0]!], 1);

    const sibling = await continueRun(request, second.id, first.sessionId, "e01-scope-sibling");
    assert.deepEqual(sibling.reused.slice().sort(), ["A", "B"]);
    assert.equal(sibling.executionCounts.A, 0);
    assert.equal(sibling.executionCounts.B, 0);

    const foreign = await continueRun(request, other.run.id, other.sessionId, "e01-scope-other");
    assert.deepEqual(foreign.reused.slice().sort(), ["A", "B"]);
    assert.equal(foreign.executionCounts.A, 0);
    assert.equal(foreign.executionCounts.B, 0);
  });
});

test("missing or rewritten first-round files recompute only the affected item after restart", async () => {
  for (const mode of ["missing", "changed"] as const) {
    await withServer("complete", async ({ request, restart, root, startRun }) => {
      const { sessionId, run } = await startEmptyRun(request, startRun);
      await waitRun(request, sessionId, run.id);
      const plan = await request(`/api/evolve/runs/${run.id}/round`) as {
        lastRound: { items: Array<{ itemId: string; versionId?: string }> };
      };
      const versionId = plan.lastRound.items.find((item) => item.itemId === "A")?.versionId;
      assert.ok(versionId);
      const file = roundArtifactPath(root, run.id, versionId!);
      if (mode === "missing") await unlink(file);
      else await writeFile(file, "changed data", "utf8");
      await restart();
      const result = await continueRun(request, run.id, sessionId, `e01-${mode}`);
      assert.equal(result.reused.includes("A"), false);
      assert.equal(result.executionCounts.A, 1);
      assert.equal(result.executionCounts.B, 0);
      assert.ok(result.reused.includes("B"));
    });
  }
});

test("a child run does not reuse an ancestor file that disappeared after the first continue", async () => {
  await withServer("complete", async ({ request, restart, root, startRun }) => {
    const { sessionId, run } = await startEmptyRun(request, startRun);
    await waitRun(request, sessionId, run.id);
    const first = await continueRun(request, run.id, sessionId, "e01-descendant-prior");
    const plan = await request(`/api/evolve/runs/${run.id}/round`) as {
      lastRound: { items: Array<{ itemId: string; versionId?: string }> };
    };
    const versionId = plan.lastRound.items.find((item) => item.itemId === "A")?.versionId;
    assert.ok(versionId);
    await unlink(roundArtifactPath(root, run.id, versionId!));
    await restart();
    const result = await continueRun(request, first.childRun.id, sessionId, "e01-descendant-missing");
    assert.equal(result.reused.includes("A"), false);
    assert.equal(result.executionCounts.A, 1);
    assert.equal(result.executionCounts.B, 0);
  });
});

test("the public create route stays absent", async () => {
  await withServer("complete", async ({ request, requestRaw }) => {
    const first = await request("/api/projects", {
      method: "POST", body: JSON.stringify({ name: "e01-project-one" }),
    }) as { id: string; firstSession: { id: string } };
    const second = await request("/api/projects", {
      method: "POST", body: JSON.stringify({ name: "e01-project-two" }),
    }) as { id: string };
    const created = await requestRaw("/api/evolve/runs", {
      method: "POST",
      body: JSON.stringify({
        sessionId: first.firstSession.id,
        projectId: second.id,
        goal: goal(),
      }),
    });
    assert.equal(created.status, 404);
    const listed = await request(`/api/evolve/runs?sessionId=${first.firstSession.id}`) as EvolveRun[];
    assert.equal(listed.length, 0);
  });
});

test("a writable copy reuses restored first-round files after the original run directory is removed", async () => {
  await withServer("complete", async ({ request, rawRequest, restart, root, startRun }) => {
    const { projectId, sessionId, run } = await startEmptyRun(request, startRun);
    await waitRun(request, sessionId, run.id);
    const exported = Buffer.from(await (await rawRequest(
      `/api/projects/${projectId}/research-package?sessionId=${sessionId}&level=complete`,
    )).arrayBuffer());
    const target = await request("/api/projects", {
      method: "POST", body: JSON.stringify({ name: "e01-copy" }),
    }) as { id: string; firstSession: { id: string } };
    const imported = await rawRequest(`/api/projects/${target.id}/research-package/import?sessionId=${target.firstSession.id}`, {
      method: "POST", body: exported,
    });
    assert.equal(imported.ok, true, await imported.text());
    const started = await request(`/api/sessions/${target.firstSession.id}/research-continuations`, {
      method: "POST", body: JSON.stringify({ requestId: "e01-copy-continue-research" }),
    }) as ResearchContinuationOperation;
    const copied = await waitUntil(async () =>
      await request(`/api/sessions/${target.firstSession.id}/research-continuations/${started.id}`) as ResearchContinuationOperation,
    (operation) => operation.state !== "copying", { intervalMs: 50, description: "e01 writable copy" });
    assert.equal(copied.state, "ready", copied.error ?? "");
    const copySessionId = copied.entrySessionId!;
    const copyRuns = await request(`/api/evolve/runs?sessionId=${copySessionId}`) as EvolveRun[];
    const copyRun = copyRuns.find((item) => !item.resumedFromRunId) ?? copyRuns[0];
    assert.ok(copyRun);
    const restoredA = await resolveRoundArtifact(root, copyRun!.id, stubRoundVersionId(run.id, "A"));
    assert.ok(restoredA?.sha256);
    await rm(resolve(root, "evolution", "runs", run.id), { force: true, recursive: true });
    await restart();
    const local = await resolveRoundArtifact(root, copyRun!.id, stubRoundVersionId(run.id, "A"));
    assert.equal(local?.sha256, restoredA?.sha256);
    const result = await continueRun(request, copyRun!.id, copySessionId, "e01-copy-continue");
    assert.deepEqual(result.reused.slice().sort(), ["A", "B"]);
    assert.equal(result.executionCounts.A, 0);
    assert.equal(result.executionCounts.B, 0);
    assert.equal(result.recomputed.length, 1);
  });
});

test("losing the artifact index, directory, or parent run does not reuse missing file sources", async () => {
  for (const mode of ["lost-both", "lost-directory", "lost-parent"] as const) {
    await withServer("complete", async ({ request, restart, root, startRun }) => {
      const { sessionId, run } = await startEmptyRun(request, startRun);
      await waitRun(request, sessionId, run.id);
      let id = run.id;
      if (mode === "lost-parent") id = (await continueRun(request, run.id, sessionId, "e01-lost-parent-prior")).childRun.id;
      const dir = resolve(root, "evolution", "runs", run.id, "round-artifacts");
      const artifactA = roundArtifactPath(root, run.id, stubRoundVersionId(run.id, "A"));
      if (mode === "lost-both") {
        await rename(artifactA, resolve(root, "offline-A"));
        await rename(resolve(dir, "index.json"), resolve(root, "offline-index"));
      }
      if (mode === "lost-directory") await rename(dir, resolve(root, "offline-dir"));
      if (mode === "lost-parent") await rename(resolve(root, "evolution", "runs", run.id), resolve(root, "offline-parent"));
      await restart();
      const result = await continueRun(request, id, sessionId, `e01-${mode}`);
      assert.equal(result.reused.includes("A"), false, mode);
      assert.equal(result.executionCounts.A, 1, mode);
      if (mode === "lost-both") {
        assert.equal(result.executionCounts.B, 0);
        assert.ok(result.reused.includes("B"));
      } else {
        assert.equal(result.reused.includes("B"), false, mode);
      }
    });
  }
});

test("a writable copy of a continued run restores local parent links and reuses n3", async () => {
  await withServer("complete", async ({ request, rawRequest, restart, root, startRun }) => {
    const { projectId, sessionId, run } = await startEmptyRun(request, startRun);
    await waitRun(request, sessionId, run.id);
    const first = await continueRun(request, run.id, sessionId, "e01-copy-child-prior");
    const added = first.recomputed[0]!;
    const exported = Buffer.from(await (await rawRequest(
      `/api/projects/${projectId}/research-package?sessionId=${sessionId}&level=complete`,
    )).arrayBuffer());
    const target = await request("/api/projects", {
      method: "POST", body: JSON.stringify({ name: "e01-copy-child" }),
    }) as { id: string; firstSession: { id: string } };
    const imported = await rawRequest(`/api/projects/${target.id}/research-package/import?sessionId=${target.firstSession.id}`, {
      method: "POST", body: exported,
    });
    assert.equal(imported.ok, true, await imported.text());
    const started = await request(`/api/sessions/${target.firstSession.id}/research-continuations`, {
      method: "POST", body: JSON.stringify({ requestId: "e01-copy-child-research" }),
    }) as ResearchContinuationOperation;
    const copied = await waitUntil(async () =>
      await request(`/api/sessions/${target.firstSession.id}/research-continuations/${started.id}`) as ResearchContinuationOperation,
    (operation) => operation.state !== "copying", { intervalMs: 50, description: "e01 continued copy" });
    assert.equal(copied.state, "ready", copied.error ?? "");
    const copySessionId = copied.entrySessionId!;
    const copyRuns = await request(`/api/evolve/runs?sessionId=${copySessionId}`) as EvolveRun[];
    assert.equal(copyRuns.length, 2);
    for (const id of [run.id, first.childRun.id]) {
      await rename(resolve(root, "evolution", "runs", id), resolve(root, `offline-${id}`));
    }
    await restart();
    const copyChild = copyRuns.find((entry) => entry.resumedFromRunId);
    assert.ok(copyChild);
    assert.ok(copyRuns.some((entry) => entry.id === copyChild!.resumedFromRunId));
    const plan = await request(`/api/evolve/runs/${copyChild!.id}/round`) as {
      lastRound: { items: Array<{ itemId: string; versionId?: string }> };
    };
    assert.ok(plan.lastRound.items.some((item) => item.itemId === added));
    const result = await continueRun(request, copyChild!.id, copySessionId, "e01-copy-child-continue");
    assert.deepEqual(result.reused.slice().sort(), ["A", "B", added].sort());
    assert.equal(result.executionCounts.A, 0);
    assert.equal(result.executionCounts.B, 0);
    assert.equal(result.executionCounts[added], 0);
    assert.equal(result.recomputed.length, 1);
    assert.equal(result.executionCounts[result.recomputed[0]!], 1);

    const versionA = plan.lastRound.items.find((item) => item.itemId === "A")?.versionId;
    assert.ok(versionA);
    const copyAfter = await request(`/api/evolve/runs?sessionId=${copySessionId}`) as EvolveRun[];
    for (const entry of copyAfter) {
      await unlink(roundArtifactPath(root, entry.id, versionA!)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
    const afterLoss = await continueRun(request, result.childRun.id, copySessionId, "e01-copy-child-loss");
    assert.equal(afterLoss.reused.includes("A"), false);
    assert.equal(afterLoss.executionCounts.A, 1);
    assert.equal(afterLoss.executionCounts.B, 0);
    assert.ok(afterLoss.recomputed.includes(added));
  });
});

test("continue outputs keep distinct bounded identities across restart and import", async () => {
  await withServer("complete", async ({ request, requestRaw, rawRequest, restart, startRun }) => {
    const { projectId, sessionId, run } = await startEmptyRun(request, startRun);
    await waitRun(request, sessionId, run.id);
    const firstPlan = await request(`/api/evolve/runs/${run.id}/round`) as {
      lastRound: { engineRound: number; commitId: string; items: Array<{ itemId: string; versionId?: string }> };
      nextItems: Array<{ itemId: string; inputDigest: string; dependsOn: string[] }>;
    };
    assert.deepEqual(firstPlan.lastRound.items.map((item) => item.itemId), ["A", "B"]);
    assert.ok(firstPlan.lastRound.items.every((item) => item.versionId === stubRoundVersionId(run.id, item.itemId)));

    const twoOutputs = firstPlan.nextItems.map((item) => ({ ...item }));
    const added = twoOutputs[twoOutputs.length - 1]!;
    Object.assign(added, { itemId: "report-1", inputDigest: "batch-a" });
    twoOutputs.push({ ...added, itemId: "report", inputDigest: "1-batch-a" });
    const collided = await request(`/api/evolve/runs/${run.id}/continue`, {
      method: "POST",
      body: JSON.stringify({
        requestId: "e01-two-outputs",
        sessionId,
        engineRound: firstPlan.lastRound.engineRound,
        commitId: firstPlan.lastRound.commitId,
        items: twoOutputs,
      }),
    }) as { childRun: { id: string }; executionCounts: Record<string, number> };
    await restart();
    const twoPlan = await request(`/api/evolve/runs/${collided.childRun.id}/round`) as {
      lastRound: { items: Array<{ itemId: string; versionId?: string; sha256?: string }> };
    };
    const reportIds = twoPlan.lastRound.items.filter((item) => item.itemId === "report-1" || item.itemId === "report");
    assert.equal(new Set(reportIds.map((item) => item.versionId)).size, 2);
    assert.equal(new Set(reportIds.map((item) => item.sha256)).size, 2);
    const afterTwo = await continueRun(request, collided.childRun.id, sessionId, "e01-two-outputs-next");
    assert.equal(afterTwo.executionCounts["report-1"], 0);
    assert.equal(afterTwo.executionCounts.report, 0);
    assert.equal(afterTwo.recomputed.length, 1);

    const longPlan = await request(`/api/evolve/runs/${run.id}/round`) as {
      lastRound: { engineRound: number; commitId: string };
      nextItems: Array<{ itemId: string; inputDigest: string }>;
    };
    const longItems = longPlan.nextItems.map((item) => ({ ...item }));
    Object.assign(longItems[longItems.length - 1]!, {
      itemId: `output-${"1".repeat(57)}`,
      inputDigest: "a".repeat(64),
    });
    const long = await requestRaw(`/api/evolve/runs/${run.id}/continue`, {
      method: "POST",
      body: JSON.stringify({
        requestId: "e01-long-id",
        sessionId,
        engineRound: longPlan.lastRound.engineRound,
        commitId: longPlan.lastRound.commitId,
        items: longItems,
      }),
    });
    assert.equal(long.status, 201, JSON.stringify(long.body));
    const longChild = (long.body as { childRun: { id: string } }).childRun.id;
    await restart();
    const afterLong = await continueRun(request, longChild, sessionId, "e01-long-id-next");
    assert.equal(afterLong.executionCounts[`output-${"1".repeat(57)}`], 0);
    assert.equal(afterLong.recomputed.length, 1);

    const siblingPlan = await request(`/api/evolve/runs/${run.id}/round`) as {
      lastRound: { engineRound: number; commitId: string };
      nextItems: unknown;
    };
    const firstSibling = await request(`/api/evolve/runs/${run.id}/continue`, {
      method: "POST",
      body: JSON.stringify({
        requestId: "e01-sibling-a",
        sessionId,
        engineRound: siblingPlan.lastRound.engineRound,
        commitId: siblingPlan.lastRound.commitId,
        items: siblingPlan.nextItems,
      }),
    }) as { childRun: { id: string } };
    const secondSibling = await request(`/api/evolve/runs/${run.id}/continue`, {
      method: "POST",
      body: JSON.stringify({
        requestId: "e01-sibling-b",
        sessionId,
        engineRound: siblingPlan.lastRound.engineRound,
        commitId: siblingPlan.lastRound.commitId,
        items: siblingPlan.nextItems,
      }),
    }) as { childRun: { id: string } };
    const siblingA = await request(`/api/evolve/runs/${firstSibling.childRun.id}/round`) as {
      lastRound: { items: Array<{ itemId: string; versionId?: string; sha256?: string }> };
    };
    const siblingB = await request(`/api/evolve/runs/${secondSibling.childRun.id}/round`) as {
      lastRound: { items: Array<{ itemId: string; versionId?: string; sha256?: string }> };
    };
    const outA = siblingA.lastRound.items.find((item) => item.itemId === "n3");
    const outB = siblingB.lastRound.items.find((item) => item.itemId === "n3");
    assert.ok(outA?.versionId && outB?.versionId);
    assert.notEqual(outA!.versionId, outB!.versionId);

    const exported = Buffer.from(await (await rawRequest(
      `/api/projects/${projectId}/research-package?sessionId=${sessionId}&level=complete`,
    )).arrayBuffer());
    const target = await request("/api/projects", {
      method: "POST", body: JSON.stringify({ name: "e01-result-id-copy" }),
    }) as { id: string; firstSession: { id: string } };
    const imported = await rawRequest(`/api/projects/${target.id}/research-package/import?sessionId=${target.firstSession.id}`, {
      method: "POST", body: exported,
    });
    assert.equal(imported.ok, true, await imported.text());
    const started = await request(`/api/sessions/${target.firstSession.id}/research-continuations`, {
      method: "POST", body: JSON.stringify({ requestId: "e01-result-id-copy" }),
    }) as ResearchContinuationOperation;
    const copied = await waitUntil(async () =>
      await request(`/api/sessions/${target.firstSession.id}/research-continuations/${started.id}`) as ResearchContinuationOperation,
    (operation) => operation.state !== "copying", { intervalMs: 50, description: "e01 result-id copy" });
    assert.equal(copied.state, "ready", copied.error ?? "");
    const copyRuns = await request(`/api/evolve/runs?sessionId=${copied.entrySessionId!}`) as EvolveRun[];
    let copyChild: EvolveRun | undefined;
    for (const entry of copyRuns) {
      const plan = await request(`/api/evolve/runs/${entry.id}/round`) as {
        lastRound: { items: Array<{ itemId: string }> } | null;
      };
      if (plan.lastRound?.items.some((item) => item.itemId === "n3") && entry.resumedFromRunId) {
        copyChild = entry;
        break;
      }
    }
    assert.ok(copyChild);
    await restart();
    const afterCopy = await continueRun(request, copyChild!.id, copied.entrySessionId!, "e01-result-id-copy-next");
    assert.equal(afterCopy.executionCounts.A, 0);
    assert.equal(afterCopy.executionCounts.B, 0);
    assert.equal(afterCopy.executionCounts.n3, 0);
    assert.equal(afterCopy.recomputed.length, 1);
  });
});
