import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "swarm:required", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import type { EvolveEventRecord, EvolveGoal } from "@sciencediscovery/schema";
import { apiFixture, ownedHttp } from "./http.fixture.js";
import { EvolutionStore } from "./evolution/store.js";
import { EvolveSidecarClient } from "./evolution/sidecar.js";
import { EvolveOrchestrator } from "./evolution/orchestrator.js";
import { apiLog } from "./logging.js";

test("R2-EVR-001 null sidecar and durable log records do not discard later events or the terminal replay", async context => {
  const records: EvolveEventRecord[] = [
    { sequence: 1, createdAt: "2026-12-01T00:00:01Z", event: { algorithm: "puct", scorecardHash: "sha256:owned-card", type: "search_started" } },
    { sequence: 2, createdAt: "2026-12-01T00:00:02Z", event: { type: "expanded", depth: 1, nodeIndex: 1, parentIndex: 0, score: 0.6, valid: true } },
    { sequence: 3, createdAt: "2026-12-01T00:00:03Z", event: { type: "search_finished", bestNodeIndex: 1, candidates: 1, status: "succeeded" } },
  ];
  let streams = 0;
  const sidecar = await ownedHttp(async (request, response) => {
    if (request.url === "/health") { response.end('{"status":"healthy","engine":"stub"}'); return; }
    assert.equal(request.url, "/runs"); assert.equal(request.headers.authorization, "Bearer owned-evolve-token");
    for await (const _chunk of request) { /* drain the actual run specification */ }
    streams += 1; response.writeHead(200, { "content-type": "application/x-ndjson" });
    response.write(JSON.stringify(records[0]) + "\nnull\n");
    response.end(records.slice(1).map(row => JSON.stringify(row)).join("\n") + "\n");
  }); context.after(sidecar.close);
  const api = await apiFixture(context);
  // Finish initialization before the explicit orchestrator begins writing.
  assert.equal((await api.request("/api/projects")).status, 200);
  const store = new EvolutionStore(api.root); await store.initialize();
  const orchestrator = new EvolveOrchestrator(store, new EvolveSidecarClient({ url: sidecar.url, internalToken: "owned-evolve-token" }));
  const goal: EvolveGoal = {
    schemaVersion: 2, algorithm: "puct", engine: "stub", baselineProgramCas: "sha256:owned-baseline", frozen: [], modelId: "owned-unused-model", statement: "owned stream integrity",
    budget: { candidateTimeoutSeconds: 60, expansions: 2, maxCostCents: 500, maxSeconds: 60, maxTokens: 200_000, maxTokensPerCall: 16_000, workers: 1 },
    scorecard: { aggregate: "weighted_sum", confirmedAt: "2026-12-01T00:00:00Z", confirmedBy: "owned-fixture", constraints: [], criteria: [], derivedFrom: { draftRunId: "owned-draft", statement: "stream integrity" }, hash: "sha256:owned-card", schemaVersion: 1, solvedThreshold: 0.999 },
    target: { kind: "program", entrypoint: "owned.py", programId: "owned-program" },
  };
  const run = await orchestrator.start({ goal, sessionId: "owned-stream-session" });
  const deadline = Date.now() + 10_000;
  while ((await store.readRun(run.id))?.status !== "succeeded" && Date.now() < deadline) await new Promise(done => setTimeout(done, 20));
  const terminal = await store.readRun(run.id);
  assert.equal(terminal?.status, "succeeded", JSON.stringify(terminal)); assert.equal(terminal.lastSeq, 3); assert.equal(terminal.candidates, 1); assert.equal(terminal.bestNodeIndex, 1);
  assert.deepEqual(await store.readEvents(run.id), records); assert.equal(streams, 1);
  const log = await readFile(apiLog.path, "utf8");
  assert.equal(log.split("\n").filter(line => line.includes("evolve_stream_line_skipped") && line.includes(run.id)).length, 1);
  await api.stop();
  // Independently exercise the disk reader against the same complete null row.
  await writeFile(store.eventLogPath(run.id), JSON.stringify(records[0]) + "\nnull\n" + records.slice(1).map(row => JSON.stringify(row)).join("\n") + "\n");
  await api.start();
  const path = `/api/evolve/runs/${run.id}/events?after=1`;
  const replay = await api.request(path); assert.equal(replay.status, 200); assert.deepEqual(await replay.json(), records.slice(1));
  const sse = await api.request(path, { headers: { accept: "text/event-stream" } }); assert.equal(sse.status, 200);
  const text = await sse.text(); const data = text.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
  assert.deepEqual(data, records.slice(1));
  const runs = await (await api.request("/api/evolve/runs")).json() as Array<{ id: string; status: string; lastSeq: number }>;
  assert.equal(runs.find(row => row.id === run.id)?.status, "succeeded"); assert.equal(runs.find(row => row.id === run.id)?.lastSeq, 3); assert.equal(streams, 1);
});
