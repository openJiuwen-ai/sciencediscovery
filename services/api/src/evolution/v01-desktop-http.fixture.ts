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
 * Local synthetic HTTP helper for the desktop continue joint test.
 *
 * `start <dataDir> [none|sequence|diagnostic|history]` prints the origin and keeps the server alive.
 * `history` keeps the diagnostic executor and counts synthetic sequence/structure adapter calls.
 * Optional flags: v01-fail-structure, v01-fail-sequence, v01-sequence-empty, v01-structure-hit.
 * `seed <dataDir> <sessionId> <projectId>` writes a stub run whose last
 * committed round is A and B. Counts still come from the real continue entry.
 * `seed-history <dataDir> <sessionId>` writes one artifact version for history queries.
 */

import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CasStore } from "@sciencediscovery/cas";
import type { EvolveGoal, EvolveRun } from "@sciencediscovery/schema";

import type { ServerConfig } from "../bootstrap/config.js";
import { closeApiServer, createApiServer } from "../http/index.js";
import type { EvolveOrchestrator } from "./orchestrator.js";
import { offlineMcpTransport } from "../mcp/offline-transport.fixture.js";
import { SessionStore } from "../store.js";
import { hashRoundArtifact, stubRoundItem } from "./round-artifact.js";
import { RoundCommitLog, type RoundManifestItem } from "./round-commit.js";
import { writeRoundVersion, type ContinueItemSpec } from "./round-continue.js";
import { publishRoundManifest } from "./round-manifest.js";
import { publishComputeRound } from "./round-publish.js";
import { startStubSidecar } from "./stub-sidecar.fixture.js";
import { EvolutionStore } from "./store.js";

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

async function seedPublishedRun(dataDir: string, sessionId: string, projectId: string, commitId = "c1"): Promise<string> {
  const store = new EvolutionStore(dataDir);
  await store.initialize();
  const run = await store.createRun({ goal: goal(), sessionId, projectId });
  const accepted = await new RoundCommitLog(dataDir).accept(run.id, {
    type: "round_completed", engineRound: 1, commitId,
  }, 4);
  if (!accepted.accepted) throw new Error("round one was not accepted");
  await writeRoundVersion(dataDir, { versionId: "ver-a", sha256: "hash-a" });
  await writeRoundVersion(dataDir, { versionId: "ver-b", sha256: "hash-b" });
  const published = await publishRoundManifest(dataDir, accepted.commit, [
    publishedItem("A", "ver-a", "hash-a"),
    publishedItem("B", "ver-b", "hash-b"),
  ], async (versionId) => {
    if (versionId === "ver-a") return { versionId, sha256: "hash-a" };
    if (versionId === "ver-b") return { versionId, sha256: "hash-b" };
    return undefined;
  });
  if (!published.published) throw new Error("round one was not published");
  await store.finishRun(run.id, "succeeded");
  return run.id;
}

/** File-backed A/B round for the explicit Python diagnostic continue path. */
async function publishDiagnosticRound(store: EvolutionStore, runId: string): Promise<void> {
  const run = await store.readRun(runId);
  if (!run) throw new Error("diagnostic run is missing");
  const items = ["A", "B"].map((itemId) => {
    const content = `${itemId}:first`;
    return { ...stubRoundItem(run.id, itemId), content, sha256: hashRoundArtifact(content) };
  });
  const record = {
    createdAt: new Date().toISOString(),
    sequence: 1,
    event: { type: "round_completed" as const, items, engineRound: 1, commitId: "c1" },
  };
  await store.appendEvents(run.id, [record]);
  const current = await store.readRun(run.id);
  if (!current) throw new Error("diagnostic run is missing");
  await publishComputeRound(store, current, record);
  await store.finishRun(run.id, "succeeded");
}

async function seedDiagnosticRound(dataDir: string, sessionId: string, projectId: string): Promise<string> {
  const store = new EvolutionStore(dataDir);
  await store.initialize();
  const run = await store.createRun({ goal: goal(), sessionId, projectId });
  await publishDiagnosticRound(store, run.id);
  return run.id;
}

/** A stub run that is still running and has no committed round. */
async function seedPendingRun(dataDir: string, sessionId: string, projectId: string): Promise<string> {
  const store = new EvolutionStore(dataDir);
  await store.initialize();
  const run = await store.createRun({ goal: goal(), sessionId, projectId });
  await store.patchRun(run.id, { status: "running" });
  return run.id;
}

async function completeDiagnosticRun(dataDir: string, runId: string): Promise<void> {
  const store = new EvolutionStore(dataDir);
  await store.initialize();
  await publishDiagnosticRound(store, runId);
}

async function historyObjectId(dataDir: string): Promise<string> {
  try {
    const raw = JSON.parse(await readFile(resolve(dataDir, "v01-history.json"), "utf8")) as { versionId?: string };
    return raw.versionId ?? "";
  } catch {
    return "";
  }
}

async function readAdapterCalls(dataDir: string): Promise<{ sequence: number; structure: number }> {
  try {
    return JSON.parse(await readFile(resolve(dataDir, "v01-adapter-calls.json"), "utf8")) as {
      sequence: number;
      structure: number;
    };
  } catch {
    return { sequence: 0, structure: 0 };
  }
}

async function flagEnabled(dataDir: string, name: string): Promise<boolean> {
  try {
    return (await readFile(resolve(dataDir, name), "utf8")).trim() === "1";
  } catch {
    return false;
  }
}

async function seedHistory(dataDir: string, sessionId: string): Promise<{ versionId: string; sha256: string }> {
  const sessions = new SessionStore(dataDir);
  sessions.setAvailableSkillIds([]);
  await sessions.load();
  const cas = new CasStore(dataDir);
  const ref = await cas.put(">seq\nACDE");
  const created = await sessions.createArtifactVersion({
    sessionId, kind: "dataset", mediaType: "text/plain", logicalName: "seq.fa", content: ref,
  });
  const versionId = created.version.id;
  await writeFile(resolve(dataDir, "v01-history.json"), JSON.stringify({ versionId, sha256: ref.hash }));
  return { versionId, sha256: ref.hash };
}

async function start(dataDir: string, mode = "none"): Promise<void> {
  if (mode === "diagnostic" || mode === "history") {
    process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC = "1";
    process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC_LOG = resolve(dataDir, "diagnostic-items.log");
  }
  const adapterCalls = await readAdapterCalls(dataDir);
  let adapterWrite = Promise.resolve();
  const bumpAdapter = async (channel: "sequence" | "structure") => {
    adapterCalls[channel] += 1;
    adapterWrite = adapterWrite.then(() => writeFile(
      resolve(dataDir, "v01-adapter-calls.json"),
      JSON.stringify(adapterCalls),
    ));
    await adapterWrite;
  };
  const graphPath = resolve(dataDir, "v01-graph.json");
  const loadGraph = async () => {
    try {
      return JSON.parse(await readFile(graphPath, "utf8")) as Array<{
        nodes: Array<{ id: string; properties: { session_id: string } }>;
        edges: Array<{ source: string; target: string }>;
      }>;
    } catch {
      return [];
    }
  };
  const graph = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) as {
      session_ids?: string[];
      nodes?: Array<{ id: string; properties: { session_id: string } }>;
      edges?: Array<{ source: string; target: string }>;
    } : {};
    response.setHeader("content-type", "application/json");
    if (request.url === "/internal/research-package/import") {
      const snapshots = await loadGraph();
      snapshots.push({ nodes: body.nodes ?? [], edges: body.edges ?? [] });
      await writeFile(graphPath, JSON.stringify(snapshots));
      response.end(JSON.stringify({ ok: true }));
      return;
    }
    if (request.url === "/internal/research-package/export") {
      const snapshots = await loadGraph();
      const selected = snapshots.map((snapshot) => {
        const nodes = snapshot.nodes.filter((node) => (body.session_ids ?? []).includes(node.properties.session_id));
        const keys = new Set(nodes.map((node) => node.id));
        return { nodes, edges: snapshot.edges.filter((edge) => keys.has(edge.source) && keys.has(edge.target)) };
      });
      response.end(JSON.stringify({
        nodes: selected.flatMap((snapshot) => snapshot.nodes),
        edges: selected.flatMap((snapshot) => snapshot.edges),
      }));
      return;
    }
    response.end(JSON.stringify({ ok: true, status: "healthy", reason: "not_available" }));
  });
  await new Promise<void>((done) => graph.listen(0, "127.0.0.1", done));
  const evolve = await startStubSidecar(dataDir);
  const config: ServerConfig = {
    authToken: "test-token", dataDir, host: "127.0.0.1", port: 0,
    gatewayIdleTimeoutMs: 240_000, gatewayTurnTimeoutMs: 0, kernelIdleTimeoutMs: 0,
    modelCatalogPath: resolve(dataDir, "absent.json"), paperPythonPath: resolve(dataDir, "no-python"), paperWorkerPath: resolve(dataDir, "no-worker"),
    permissionWaitTimeoutMs: 0, runnerExecTimeoutMs: 0, runnerMaxOutputBytes: 1_000_000, runnerMaxWorkspaceBytes: 10_737_418_240,
    runnerToken: "runner-test-token", runnerUrl: "http://127.0.0.1:1", sshConfigPath: resolve(dataDir, "ssh-config"), staticDir: resolve(dataDir, "no-web"),
    workspaceUpload: { maxFileBytes: 1_000_000, maxRequestBytes: 10_000_000, maxWorkspaceBytes: 10_737_418_240 },
    memoryGraph: { url: `http://127.0.0.1:${(graph.address() as AddressInfo).port}`, internalToken: "test" },
    evolve: { url: evolve.url, internalToken: "test" },
  };
  const server = createApiServer(config, {
    mcpTransport: offlineMcpTransport,
    measureResearchPackageCapacity: async () => ({
      freeDiskBytes: Number.POSITIVE_INFINITY,
      freeMemoryBytes: Number.POSITIVE_INFINITY,
    }),
    ...(mode === "sequence" ? {
      historyAdapters: {
        sequence: {
          async search() {
            const objectId = await historyObjectId(dataDir);
            return [{
              channel: "sequence" as const,
              externalId: "mmseqs-1",
              objectId,
              generation: 1,
              basis: { metric: "bits", value: 42, unit: "bit" },
            }, {
              channel: "sequence" as const,
              externalId: "mmseqs-2",
              objectId,
              generation: 1,
              basis: { metric: "bits", value: 17, unit: "bit" },
            }];
          },
        },
      },
    } : {}),
    ...(mode === "history" ? {
      historyAdapters: {
        sequence: {
          async search(query: { versionId: string; generation: number }) {
            await bumpAdapter("sequence");
            if (await flagEnabled(dataDir, "v01-fail-sequence")) throw new Error("synthetic sequence adapter failed");
            if (await flagEnabled(dataDir, "v01-sequence-empty")) return [];
            return [{
              channel: "sequence" as const,
              externalId: "mmseqs-1",
              objectId: query.versionId,
              generation: query.generation,
              basis: { metric: "bits", value: 42, unit: "bit" },
            }];
          },
        },
        structure: {
          async search(query: { versionId: string; generation: number }) {
            await bumpAdapter("structure");
            if (await flagEnabled(dataDir, "v01-fail-structure")) throw new Error("synthetic structure adapter failed");
            if (!(await flagEnabled(dataDir, "v01-structure-hit"))) return [];
            return [{
              channel: "structure" as const,
              externalId: "foldseek-1",
              objectId: query.versionId,
              generation: query.generation,
              basis: { metric: "tm", value: 0.8, unit: "tm-score" },
            }];
          },
        },
      },
    } : {}),
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // Listen is not ready. /health stays 503 starting until the API can serve.
  const readyDeadline = Date.now() + 30_000;
  for (;;) {
    try {
      const health = await fetch(`${origin}/health`);
      if (health.ok) break;
    } catch {
      // The socket can accept before the handler is installed.
    }
    if (Date.now() >= readyDeadline) throw new Error("helper health did not become ready");
    await new Promise((done) => setTimeout(done, 50));
  }
  process.stdout.write(`${JSON.stringify({ origin })}\n`);
  const orchestrator = (server as typeof server & { evolveOrchestrator?: EvolveOrchestrator }).evolveOrchestrator;
  if (!orchestrator) throw new Error("helper server has no evolve orchestrator");
  let stdinBuffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    stdinBuffer += chunk;
    const lines = stdinBuffer.split(/\r?\n/);
    stdinBuffer = lines.pop() ?? "";
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      void (async () => {
        let id: unknown;
        try {
          const message = JSON.parse(line) as {
            id?: unknown;
            command?: string;
            sessionId?: string;
            projectId?: string;
            goal?: EvolveGoal;
          };
          id = message.id;
          if (message.command !== "start-run" || !message.sessionId || !message.projectId || !message.goal) {
            throw new Error("start-run requires sessionId, projectId and goal");
          }
          const run: EvolveRun = await orchestrator.start({
            goal: message.goal,
            sessionId: message.sessionId,
            projectId: message.projectId,
            researchScopeId: `project:${message.projectId}`,
          });
          process.stdout.write(`${JSON.stringify({ id, run })}\n`);
        } catch (error) {
          process.stdout.write(`${JSON.stringify({
            id,
            error: error instanceof Error ? error.message : String(error),
          })}\n`);
        }
      })();
    }
  });
  const stop = async () => {
    await closeApiServer(server);
    await new Promise<void>((done) => graph.close(() => done()));
    await evolve.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => { void stop(); });
  process.on("SIGINT", () => { void stop(); });
}

const invoked = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invoked) {
  const [command, dataDir, sessionId, projectId, commitId] = process.argv.slice(2);
  if (command === "start" && dataDir) {
    await start(dataDir, sessionId);
  } else if (command === "seed" && dataDir && sessionId && projectId) {
    const runId = await seedPublishedRun(dataDir, sessionId, projectId, commitId);
    process.stdout.write(`${JSON.stringify({ runId })}\n`);
  } else if (command === "seed-history" && dataDir && sessionId) {
    process.stdout.write(`${JSON.stringify(await seedHistory(dataDir, sessionId))}\n`);
  } else if (command === "seed-diagnostic" && dataDir && sessionId && projectId) {
    process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC = "1";
    const runId = await seedDiagnosticRound(dataDir, sessionId, projectId);
    process.stdout.write(`${JSON.stringify({ runId })}\n`);
  } else if (command === "seed-pending" && dataDir && sessionId && projectId) {
    const runId = await seedPendingRun(dataDir, sessionId, projectId);
    process.stdout.write(`${JSON.stringify({ runId })}\n`);
  } else if (command === "complete-diagnostic" && dataDir && sessionId) {
    process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC = "1";
    await completeDiagnosticRun(dataDir, sessionId);
    process.stdout.write(`${JSON.stringify({ runId: sessionId })}\n`);
  } else {
    throw new Error("usage: start <dataDir> [none|sequence|diagnostic|history] | seed <dataDir> <sessionId> <projectId> [commitId] | seed-diagnostic <dataDir> <sessionId> <projectId> | seed-pending <dataDir> <sessionId> <projectId> | complete-diagnostic <dataDir> <runId> | seed-history <dataDir> <sessionId>");
  }
}
