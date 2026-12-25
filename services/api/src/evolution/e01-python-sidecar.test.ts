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
 * E01 diagnostic handoff through the repository Python sidecar.
 *
 * The sidecar is a separate process. This file does not pre-write round files
 * and does not forge `round_completed`. Continue uses the existing HTTP entry.
 */

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { EvolveEventRecord, EvolveGoal, EvolveRun } from "@sciencediscovery/schema";

import type { ServerConfig } from "../bootstrap/config.js";
import { closeApiServer, createApiServer } from "../http/index.js";
import type { EvolveOrchestrator } from "./orchestrator.js";
import { offlineMcpTransport } from "../mcp/offline-transport.fixture.js";
import { waitUntil } from "../../../../test/helpers/wait-until.js";
import { hashRoundArtifact, roundArtifactPath, stubRoundVersionId } from "./round-artifact.js";
import { readLastCompleteManifest, readLastReusableManifest } from "./round-manifest.js";

const here = dirname(fileURLToPath(import.meta.url));
const pythonSrc = resolve(here, "../../../../services/evolve/src");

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

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", () => done()));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((done) => probe.close(() => done()));
  return port;
}

async function startPythonSidecar(diagnostic: boolean): Promise<{ url: string; pid: number; close: () => Promise<void> }> {
  const port = await freePort();
  const python = process.env.SCIENCEDISCOVERY_EVOLVE_PYTHON || "python3";
  const child: ChildProcess = spawn(python, ["-m", "sciencediscovery_evolve.server"], {
    cwd: tmpdir(),
    env: {
      ...process.env,
      PYTHONPATH: pythonSrc,
      SCIENCE_AGENT_EVOLVE_HOST: "127.0.0.1",
      SCIENCE_AGENT_EVOLVE_PORT: String(port),
      SCIENCE_AGENT_EVOLVE_INTERNAL_TOKEN: "test",
      SCIENCEDISCOVERY_STUB_DIAGNOSTIC: diagnostic ? "1" : "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  const remember = (chunk: Buffer) => {
    logs = `${logs}${chunk.toString("utf8")}`.slice(-4000);
  };
  child.stdout?.on("data", remember);
  child.stderr?.on("data", remember);
  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20_000;
  let healthy = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    try {
      const response = await fetch(`${url}/health`);
      if (response.ok) {
        healthy = true;
        break;
      }
    } catch {
      // The process is still binding.
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  if (!healthy || child.pid === undefined) {
    child.kill("SIGKILL");
    throw new Error(`python sidecar did not start with ${python}: ${logs}`);
  }
  return {
    url,
    pid: child.pid,
    close: async () => {
      if (child.exitCode !== null) return;
      child.kill("SIGTERM");
      await Promise.race([
        new Promise<void>((done) => child.once("exit", () => done())),
        new Promise<void>((done) => setTimeout(() => {
          child.kill("SIGKILL");
          done();
        }, 3000)),
      ]);
    },
  };
}

function orchestratorOf(server: Server): EvolveOrchestrator {
  const orchestrator = (server as Server & { evolveOrchestrator?: EvolveOrchestrator }).evolveOrchestrator;
  assert.ok(orchestrator, "createApiServer must expose the evolve orchestrator");
  return orchestrator;
}

async function withApi(evolveUrl: string, run: (ctx: {
  root: string;
  request: (path: string, init?: RequestInit) => Promise<unknown>;
  requestRaw: (path: string, init?: RequestInit) => Promise<{ status: number; body: unknown }>;
  restart: () => Promise<void>;
  startRun: (sessionId: string, projectId: string, engine?: string) => Promise<EvolveRun>;
}) => Promise<void>) {
  const root = await mkdtemp(resolve(tmpdir(), "e01-python-sidecar-"));
  const graph = createServer((_incoming, response) => {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ ok: true, status: "healthy", reason: "not_available" }));
  });
  await new Promise<void>((done) => graph.listen(0, "127.0.0.1", done));
  const config = (): ServerConfig => ({
    authToken: "test-token", dataDir: root, host: "127.0.0.1", port: 0,
    gatewayIdleTimeoutMs: 240_000, gatewayTurnTimeoutMs: 0, kernelIdleTimeoutMs: 0,
    modelCatalogPath: resolve(root, "absent.json"), paperPythonPath: resolve(root, "no-python"), paperWorkerPath: resolve(root, "no-worker"),
    permissionWaitTimeoutMs: 0, runnerExecTimeoutMs: 0, runnerMaxOutputBytes: 1_000_000, runnerMaxWorkspaceBytes: 10_737_418_240,
    runnerToken: "runner-test-token", runnerUrl: "http://127.0.0.1:1", sshConfigPath: resolve(root, "ssh-config"), staticDir: resolve(root, "no-web"),
    workspaceUpload: { maxFileBytes: 1_000_000, maxRequestBytes: 10_000_000, maxWorkspaceBytes: 10_737_418_240 },
    memoryGraph: { url: `http://127.0.0.1:${(graph.address() as AddressInfo).port}`, internalToken: "test" },
    evolve: { url: evolveUrl, internalToken: "test" },
  });
  let server = createApiServer(config(), { mcpTransport: offlineMcpTransport });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  let origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const requestRaw = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(`${origin}${path}`, {
      ...init,
      headers: {
        authorization: "Bearer test-token",
        ...(typeof init.body === "string" ? { "content-type": "application/json" } : {}),
        ...(init.headers ?? {}),
      },
    });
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
    await run({ root, request, requestRaw, restart, startRun });
  } finally {
    await closeApiServer(server);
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
  name = "e01-python-sidecar",
): Promise<{ sessionId: string; run: EvolveRun }> {
  const created = await request("/api/projects", {
    method: "POST", body: JSON.stringify({ name }),
  }) as { id: string; firstSession: { id: string } };
  const run = await startRun(created.firstSession.id, created.id, engine);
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
    intervalMs: 25, description: "python stub run to settle",
  }) as EvolveRun;
}

async function readEvents(
  request: (path: string, init?: RequestInit) => Promise<unknown>,
  runId: string,
): Promise<EvolveEventRecord[]> {
  return await request(`/api/evolve/runs/${runId}/events`) as EvolveEventRecord[];
}

type ContinueResult = {
  reused: string[];
  recomputed: string[];
  executionCounts: Record<string, number>;
  childRun: { id: string };
};

async function continueRun(
  request: (path: string, init?: RequestInit) => Promise<unknown>,
  runId: string,
  sessionId: string,
  requestId: string,
  retrievalEnabled: boolean,
): Promise<ContinueResult> {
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
      retrievalEnabled,
    }),
  }) as ContinueResult;
}

async function withFault(fault: string | undefined, run: () => Promise<void>): Promise<void> {
  const previous = process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC_FAULT;
  if (fault === undefined) delete process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC_FAULT;
  else process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC_FAULT = fault;
  try {
    await run();
  } finally {
    if (previous === undefined) delete process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC_FAULT;
    else process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC_FAULT = previous;
  }
}

function assertNoCallerPath(root: string): void {
  assert.equal(existsSync(resolve(root, "evolution", "runs", "outside")), false);
  assert.equal(existsSync(resolve(root, "evolution", "outside")), false);
  assert.equal(existsSync(resolve(root, "outside")), false);
  assert.equal(existsSync(resolve(root, "..", "outside")), false);
}

test("the repository Python sidecar hands verified A and B to the existing continue entry", { timeout: 180_000 }, async () => {
  const previousDiagnostic = process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC;
  process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC = "1";
  const sidecar = await startPythonSidecar(true);
  try {
    assert.equal(Number.isInteger(sidecar.pid) && sidecar.pid > 0, true);
    await withApi(sidecar.url, async ({ root, request, requestRaw, restart, startRun }) => {
      const { sessionId, run } = await startEmptyRun(request, startRun, "stub", "e01-python-happy");
      const settled = await waitRun(request, sessionId, run.id);
      assert.equal(settled.status, "succeeded");
      const events = await readEvents(request, run.id);
      const kinds = events.map((record) => record.event.type);
      assert.equal(kinds.at(-1), "search_finished");
      assert.equal(kinds.filter((kind) => kind === "round_completed").length, 1);
      assert.equal(kinds.lastIndexOf("round_completed") < kinds.lastIndexOf("search_finished"), true);
      const round = events.find((record) => record.event.type === "round_completed");
      assert.equal(round?.event.type, "round_completed");
      if (round?.event.type !== "round_completed") throw new Error("round event missing");
      const expectedA = `A:${run.id}`;
      const expectedB = `B:${run.id}`;
      assert.deepEqual(round.event.items?.map((item) => item.content), [expectedA, expectedB]);
      assert.equal(round.event.items?.[0]?.versionId, "../../outside");
      const bytesA = await readFile(roundArtifactPath(root, run.id, stubRoundVersionId(run.id, "A")));
      const bytesB = await readFile(roundArtifactPath(root, run.id, stubRoundVersionId(run.id, "B")));
      assert.equal(bytesA.toString("utf8"), expectedA);
      assert.equal(bytesB.toString("utf8"), expectedB);
      assert.equal(hashRoundArtifact(bytesA), hashRoundArtifact(expectedA));
      assert.equal(hashRoundArtifact(bytesB), hashRoundArtifact(expectedB));
      assertNoCallerPath(root);
      const plan = await request(`/api/evolve/runs/${run.id}/round`) as {
        canContinue: boolean;
        lastRound: { items: Array<{ itemId: string; sha256?: string; versionId?: string }> };
      };
      assert.equal(plan.canContinue, true);
      assert.equal(plan.lastRound.items[0]?.versionId, stubRoundVersionId(run.id, "A"));
      assert.equal(plan.lastRound.items[1]?.versionId, stubRoundVersionId(run.id, "B"));
      assert.equal(plan.lastRound.items[0]?.sha256, hashRoundArtifact(bytesA));
      assert.equal(plan.lastRound.items[1]?.sha256, hashRoundArtifact(bytesB));

      const diagnosticLog = resolve(root, "diagnostic-continue.log");
      process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC_LOG = diagnosticLog;
      const off = await continueRun(request, run.id, sessionId, "e01-python-retrieval-off", false);
      assert.deepEqual(off.reused.slice().sort(), ["A", "B"]);
      assert.deepEqual(off.recomputed, ["n3"]);
      assert.deepEqual(off.executionCounts, { A: 0, B: 0, n3: 1 });
      const childPlan = await request(`/api/evolve/runs/${off.childRun.id}/round`) as {
        lastRound: { items: Array<{ itemId: string; versionId?: string; sha256?: string }> };
      };
      const n3 = childPlan.lastRound.items.find((item) => item.itemId === "n3");
      assert.ok(n3?.versionId);
      const n3Bytes = await readFile(roundArtifactPath(root, off.childRun.id, n3.versionId));
      const expectedN3 = `n3:digest-n3:${expectedA}|${expectedB}`;
      assert.equal(n3Bytes.toString("utf8"), expectedN3);
      assert.equal(n3.sha256, hashRoundArtifact(n3Bytes));

      const on = await continueRun(request, run.id, sessionId, "e01-python-retrieval-on", true);
      assert.deepEqual(on.executionCounts, { A: 0, B: 0, n3: 1 });
      assert.notEqual(on.childRun.id, off.childRun.id);
      const onPlan = await request(`/api/evolve/runs/${on.childRun.id}/round`) as {
        lastRound: { items: Array<{ itemId: string; versionId?: string }> };
      };
      const onN3 = onPlan.lastRound.items.find((item) => item.itemId === "n3");
      assert.ok(onN3?.versionId);
      assert.equal((await readFile(roundArtifactPath(root, on.childRun.id, onN3.versionId))).toString("utf8"), expectedN3);

      const replay = await continueRun(request, run.id, sessionId, "e01-python-retrieval-on", true);
      assert.equal(replay.childRun.id, on.childRun.id);
      assert.deepEqual(replay.executionCounts, { A: 0, B: 0, n3: 1 });

      await restart();
      const cold = await continueRun(request, run.id, sessionId, "e01-python-retrieval-on", true);
      assert.equal(cold.childRun.id, on.childRun.id);
      assert.deepEqual(cold.executionCounts, { A: 0, B: 0, n3: 1 });
      assert.equal((await readFile(roundArtifactPath(root, run.id, stubRoundVersionId(run.id, "A")))).toString("utf8"), expectedA);
      assert.equal((await readFile(roundArtifactPath(root, on.childRun.id, onN3.versionId))).toString("utf8"), expectedN3);

      await withFault("duplicate", async () => {
        const started = await startEmptyRun(request, startRun, "stub", "e01-python-duplicate");
        await waitRun(request, started.sessionId, started.run.id);
        const duplicateEvents = await readEvents(request, started.run.id);
        assert.equal(duplicateEvents.filter((record) => record.event.type === "round_completed").length, 2);
        const commits = JSON.parse(await readFile(resolve(root, "evolution", "runs", started.run.id, "round-commits.json"), "utf8")) as {
          commits: unknown[];
        };
        assert.equal(commits.commits.length, 1);
        const continued = await continueRun(request, started.run.id, started.sessionId, "e01-python-duplicate", true);
        assert.deepEqual(continued.executionCounts, { A: 0, B: 0, n3: 1 });
      });
      assert.deepEqual((await readFile(diagnosticLog, "utf8")).trim().split("\n"), ["n3", "n3", "n3"]);

      await withFault("bad-digest", async () => {
        const started = await startEmptyRun(request, startRun, "stub", "e01-python-bad-digest");
        const finished = await waitRun(request, started.sessionId, started.run.id);
        assert.equal(finished.status, "succeeded");
        const badEvents = await readEvents(request, started.run.id);
        const badRound = badEvents.find((record) => record.event.type === "round_completed");
        assert.equal(badRound?.event.type, "round_completed");
        if (badRound?.event.type !== "round_completed") throw new Error("bad digest round missing");
        assert.equal(badRound.event.items?.[0]?.sha256, "0".repeat(64));
        assert.equal(badRound.event.items?.[0]?.content, `A:${started.run.id}`);
        assert.equal(existsSync(roundArtifactPath(root, started.run.id, stubRoundVersionId(started.run.id, "A"))), false);
        assert.equal(await readLastReusableManifest(root, started.run.id), undefined);
        const manifest = await readLastCompleteManifest(root, started.run.id);
        assert.ok(manifest);
        assert.equal(manifest.items.every((item) => item.reusable === false), true);
        assert.equal(manifest.missing.some((item) => item.reason.includes("hash does not match")), true);
        const badPlan = await request(`/api/evolve/runs/${started.run.id}/round`) as { canContinue: boolean };
        assert.equal(badPlan.canContinue, false);
      });

      await withFault("path-content", async () => {
        const started = await startEmptyRun(request, startRun, "stub", "e01-python-path");
        await waitRun(request, started.sessionId, started.run.id);
        const pathEvents = await readEvents(request, started.run.id);
        const pathRound = pathEvents.find((record) => record.event.type === "round_completed");
        assert.equal(pathRound?.event.type, "round_completed");
        if (pathRound?.event.type !== "round_completed") throw new Error("path round missing");
        assert.deepEqual(pathRound.event.items?.map((item) => item.content), ["../outside", "C:\\outside"]);
        assert.equal(existsSync(resolve(root, "evolution", "runs", started.run.id, "round-artifacts")), false);
        assertNoCallerPath(root);
        assert.equal(await readLastReusableManifest(root, started.run.id), undefined);
        const pathPlan = await request(`/api/evolve/runs/${started.run.id}/round`) as { canContinue: boolean };
        assert.equal(pathPlan.canContinue, false);
      });

      await withFault("hold", async () => {
        const started = await startEmptyRun(request, startRun, "stub", "e01-python-stop");
        await waitUntil(async () => {
          const current = await readEvents(request, started.run.id);
          return current.some((record) => record.event.type === "expanded");
        }, (ready) => ready === true, { intervalMs: 20, description: "diagnostic hold to reach an expansion" });
        const stopping = await requestRaw(`/api/evolve/runs/${started.run.id}/stop`, { method: "POST" });
        assert.equal(stopping.status, 202, JSON.stringify(stopping.body));
        const stopped = await waitRun(request, started.sessionId, started.run.id);
        assert.equal(stopped.status, "stopped");
        const stopEvents = await readEvents(request, started.run.id);
        assert.equal(stopEvents.some((record) => record.event.type === "round_completed"), false);
        assert.equal(stopEvents.at(-1)?.event.type, "search_finished");
        assert.equal(await readLastReusableManifest(root, started.run.id), undefined);
      });

      await withFault("fail", async () => {
        const started = await startEmptyRun(request, startRun, "stub", "e01-python-fail");
        const failed = await waitRun(request, started.sessionId, started.run.id);
        assert.equal(failed.status, "failed");
        assert.match(failed.error ?? failed.failure?.message ?? "", /diagnostic stub failed before publishing a round/);
        const failEvents = await readEvents(request, started.run.id);
        assert.equal(failEvents.some((record) => record.event.type === "round_completed"), false);
        assert.equal(await readLastReusableManifest(root, started.run.id), undefined);
      });

      await withFault("not-a-mode", async () => {
        const started = await startEmptyRun(request, startRun, "stub", "e01-python-unknown");
        const finished = await waitRun(request, started.sessionId, started.run.id);
        assert.equal(finished.status, "succeeded");
        const unknownEvents = await readEvents(request, started.run.id);
        assert.equal(unknownEvents.some((record) => record.event.type === "round_completed"), false);
        assert.equal(unknownEvents.at(-1)?.event.type, "search_finished");
        assert.equal(await readLastReusableManifest(root, started.run.id), undefined);
      });

      const previous = process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC;
      delete process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC;
      try {
        const started = await startEmptyRun(request, startRun, "stub", "e01-python-default");
        const finished = await waitRun(request, started.sessionId, started.run.id);
        assert.equal(finished.status, "succeeded");
        const defaultEvents = await readEvents(request, started.run.id);
        assert.equal(defaultEvents.some((record) => record.event.type === "round_completed"), false);
        const lastEvent = defaultEvents.at(-1)?.event;
        assert.equal(lastEvent?.type, "search_finished");
        assert.equal(lastEvent?.type === "search_finished" ? lastEvent.status : undefined, "succeeded");
        assert.equal(await readLastReusableManifest(root, started.run.id), undefined);
      } finally {
        if (previous === undefined) delete process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC;
        else process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC = previous;
      }

      const production = await startEmptyRun(request, startRun, "puct", "e01-python-puct");
      await waitRun(request, production.sessionId, production.run.id);
      const productionPlan = await request(`/api/evolve/runs/${production.run.id}/round`) as {
        canContinue: boolean;
        reason: string;
      };
      assert.equal(productionPlan.canContinue, false);
      assert.match(productionPlan.reason, /history/);
    });

    const plain = await startPythonSidecar(false);
    try {
      process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC = "1";
      await withApi(plain.url, async ({ request, root, startRun }) => {
        const started = await startEmptyRun(request, startRun, "stub", "e01-python-env-off");
        const finished = await waitRun(request, started.sessionId, started.run.id);
        assert.equal(finished.status, "succeeded");
        const events = await readEvents(request, started.run.id);
        assert.equal(events.some((record) => record.event.type === "round_completed"), false);
        assert.equal(events.at(-1)?.event.type, "search_finished");
        assert.equal(await readLastReusableManifest(root, started.run.id), undefined);
      });
    } finally {
      await plain.close();
    }
  } finally {
    await sidecar.close();
    delete process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC_LOG;
    if (previousDiagnostic === undefined) delete process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC;
    else process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC = previousDiagnostic;
  }
});
