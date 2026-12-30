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
 * Route tests over real HTTP, against a fake sidecar.
 *
 * This is the acceptance probe for the commit: a browser-shaped client creates
 * a run, follows the SSE stream and sees the whole event sequence.
 *
 * The handlers are mounted on a bare server rather than through
 * `createApiServer`, because importing that pulls in `environment.ts`, which
 * probes `/usr/bin/bash` at module load and therefore cannot be imported on a
 * macOS dev box. A probe that only ever runs in CI is a probe nobody runs while
 * writing the code, so the URL table is left to typecheck and the handlers —
 * where the behaviour is — are tested everywhere.
 */

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { after, test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
// Hooks are frozen once collection ends, so a helper a test body calls cannot
// register one while it runs. It hands its teardown to this list instead, and
// the one hook declared here — at collection time — drains it, which is the
// order the module-level `after` calls used to run in.
const cleanups: Array<() => unknown> = [];
const cleanup = (fn: () => unknown) => { cleanups.push(fn); };
after(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";


import type { EvolveEvent, EvolveGoal, EvolveRun, Session } from "@sciencediscovery/schema";
import { isEvolveRunActive, isEvolveRunLive } from "@sciencediscovery/schema";

import { EvolveOrchestrator } from "./orchestrator.js";
import {
  handleGetCandidate,
  handleListRuns,
  importedSnapshotSessions,
  handleRetryRun,
  handleRunEvents,
  handleStopRun,
} from "./routes.js";
import { EvolveSidecarClient } from "./sidecar.js";
import { exportEvolveRuns, restoreEvolveRuns } from "./package.js";
import { CandidateSources } from "./candidates.js";
import { EvolutionStore } from "./store.js";
import { SessionStoreHttpError, type SessionStore } from "../store.js";

function goal(expansions = 2): EvolveGoal {
  return {
    algorithm: "puct",
    baselineProgramCas: "sha256:baseline",
    budget: { candidateTimeoutSeconds: 60, expansions, maxCostCents: 500, maxSeconds: 1800, maxTokens: 200_000 , maxTokensPerCall: 16_000, workers: 1 },
    // These tests are about HTTP, not about search: the stub needs no dataset.
    engine: "stub",
    thinking: "disabled",
    frozen: [],
    modelId: "model-1",
    scorecard: {
      aggregate: "weighted_sum",
      confirmedAt: "2026-08-19T00:00:00.000Z",
      confirmedBy: "tester",
      constraints: [],
      criteria: [{
        direction: "maximize",
        id: "f1",
        measure: {
          datasetCas: ["sha256:data"],
          kind: "dataset_metric",
          metric: { direction: "maximize", name: "f1" },
          split: { gateShards: 4, rolloutShards: 4, seed: 0, shardRows: 10, testShards: 4, trainRows: null },
          target: "y",
        },
        name: "f1",
        normalize: { kind: "identity" },
        weight: 1,
      }],
      derivedFrom: { draftRunId: "draft", statement: "s" },
      hash: "sha256:card",
      schemaVersion: 1,
      solvedThreshold: 0.999,
    },
    schemaVersion: 2,
    statement: "Push the score up",
    target: { entrypoint: "main.py", kind: "program", programId: "p" },
  };
}

const SEQUENCE: EvolveEvent[] = [
  { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
  { baselineScore: 0.5, nodeIndex: 0, type: "seeded" },
  { depth: 1, nodeIndex: 1, parentIndex: 0, score: 0.62, type: "expanded", valid: true },
  { criteria: { f1: 0.62 }, nodeIndex: 1, reward: 0.62, type: "evaluated" },
  { accepted: true, nodeIndex: 1, reason: "the hold-out gate score improved", type: "merged" },
  { bestNodeIndex: 1, candidates: 2, status: "succeeded", type: "search_finished" },
];

async function startFakeSidecar(
  options: { delayMs?: number } = {},
): Promise<{ close: () => Promise<void>; url: string }> {
  const server: Server = createServer(async (request, response) => {
    if (request.url?.endsWith("/stop")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ stopped: true }));
      return;
    }
    if (options.delayMs) await new Promise((done) => setTimeout(done, options.delayMs));
    response.writeHead(200, { "content-type": "application/x-ndjson" });
    SEQUENCE.forEach((event, index) => {
      response.write(`${JSON.stringify({ createdAt: new Date().toISOString(), event, sequence: index + 1 })}\n`);
    });
    response.end();
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    close: () => new Promise<void>((closed) => { server.close(() => closed()); }),
    url: `http://127.0.0.1:${port}`,
  };
}

interface ApiOptions {
  sidecarDelayMs?: number;
  /** Stand-in for the application store's Session write guard. */
  sessions?: Pick<SessionStore, "assertSessionWritable">;
}

/** The same URL shapes `http/index.ts` matches, mounted on a bare server. */
async function startApi(
  options: ApiOptions = {},
): Promise<{ orchestrator: EvolveOrchestrator; origin: string; store: EvolutionStore; snapshotRoles: Map<string, "imported_snapshot" | "research_copy"> }> {
  const sidecar = await startFakeSidecar({ delayMs: options.sidecarDelayMs });
  const dataDir = resolve(process.cwd(), ".tmp", `evolve-routes-${Date.now()}-${process.pid}-${counter++}`);
  const store = new EvolutionStore(dataDir);
  await store.initialize();
  // The bare harness has no Session store, so a Session's role is declared here
  // and read back through the production predicate. A stand-in that answered the
  // filter itself would leave the route's expression untested (#1572 review F3).
  const snapshotRoles = new Map<string, "imported_snapshot" | "research_copy">();
  const sessions: Pick<SessionStore, "getSession"> = {
    getSession: (id: string) => {
      const role = snapshotRoles.get(id);
      return role ? ({ researchSnapshot: { role } } as unknown as Session) : undefined;
    },
  };
  const orchestrator = new EvolveOrchestrator(
    store,
    new EvolveSidecarClient({ internalToken: "test", url: sidecar.url }),
    null,
    // These tests are about the HTTP layer; a fixed capability keeps the retry
    // isolation check independent of whether this host has bubblewrap.
    async () => ({ backend: "bwrap", bwrapPath: "bwrap", disableUserns: false, procMode: "proc" }),
  );

  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/evolve/runs" && request.method === "GET") {
        return handleListRuns(response, store, url.searchParams.get("sessionId"),
          importedSnapshotSessions(sessions));
      }
      const events = url.pathname.match(/^\/api\/evolve\/runs\/([^/]+)\/events$/);
      if (events && request.method === "GET") {
        const after = Number(url.searchParams.get("after") ?? "0");
        return handleRunEvents(request, response, store, orchestrator, decodeURIComponent(events[1]!), after);
      }
      const stop = url.pathname.match(/^\/api\/evolve\/runs\/([^/]+)\/stop$/);
      if (stop && request.method === "POST") {
        return handleStopRun(response, store, orchestrator, decodeURIComponent(stop[1]!));
      }
      const retry = url.pathname.match(/^\/api\/evolve\/runs\/([^/]+)\/retry$/);
      if (retry && request.method === "POST") {
        return handleRetryRun(
          response, store, orchestrator, decodeURIComponent(retry[1]!), options.sessions,
        );
      }
      const candidate = url.pathname.match(/^\/api\/evolve\/runs\/([^/]+)\/candidates\/([^/]+)$/);
      if (candidate && request.method === "GET") {
        return handleGetCandidate(
          response, store, new CandidateSources(dataDir),
          decodeURIComponent(candidate[1]!), decodeURIComponent(candidate[2]!),
        );
      }
      response.writeHead(404).end();
    })().catch((error: unknown) => {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    });
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  cleanup(async () => {
    // Let any run this test started settle before the directory goes away: a
    // background `drive()` still writing into a directory being removed is a
    // flake, and one that only shows up when the suite runs as a whole.
    await waitForQuiet(store);
    await new Promise<void>((closed) => { server.close(() => closed()); });
    await sidecar.close();
    await rm(dataDir, { force: true, recursive: true });
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { orchestrator, origin: `http://127.0.0.1:${port}`, store, snapshotRoles };
}

let counter = 0;

/** Runs are started the way the product now starts them — through the
 *  orchestrator the `create_evolve_run` tool calls — not over a route that no
 *  longer exists. */
async function startRun(orchestrator: EvolveOrchestrator, sessionId: string): Promise<EvolveRun> {
  return await orchestrator.start({ goal: goal(), sessionId });
}


async function waitForQuiet(store: EvolutionStore): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const runs = await store.listRuns();
    if (runs.every((run) => !isEvolveRunActive(run.status))) return;
    await new Promise((done) => setTimeout(done, 10));
  }
}

/** The handlers sit behind the global `/api/` auth gate; these tests mount
 * them directly, so the header is only here to keep the calls browser-shaped. */
const auth = { authorization: "Bearer test-token" };

test("a run created over HTTP streams its whole sequence as SSE", async () => {
  const { orchestrator, origin } = await startApi();
  const run = await startRun(orchestrator, "s1");

  const stream = await fetch(`${origin}/api/evolve/runs/${run.id}/events`, {
    headers: { ...auth, accept: "text/event-stream" },
  });
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get("content-type") ?? "", /text\/event-stream/);

  const body = await stream.text();  // the stream closes on the terminal event
  const frames = body.split("\n\n").filter((frame) => frame.trim());
  const records = frames.map((frame) => JSON.parse(
    frame.split("\n").find((line) => line.startsWith("data: "))!.slice(6),
  ) as { event: EvolveEvent; sequence: number });

  assert.deepEqual(records.map((record) => record.event.type), SEQUENCE.map((event) => event.type));
  assert.deepEqual(records.map((record) => record.sequence), [1, 2, 3, 4, 5, 6]);
  assert.ok(frames.every((frame) => frame.startsWith("id: ")), "every frame carries its sequence as the SSE id");

  // The stream closing is the signal the run has settled: a client that reads
  // the run the moment the socket closes must not find it still "running".
  const listed = await (await fetch(`${origin}/api/evolve/runs?sessionId=s1`, { headers: auth })).json() as EvolveRun[];
  assert.equal(listed[0]?.status, "succeeded");
  assert.ok(listed[0]?.finishedAt);
});

test("the same events are readable as JSON, and resumable with ?after=", async () => {
  const { orchestrator, origin } = await startApi();
  const run = await startRun(orchestrator, "s1");
  // Drain the stream so the run is finished before reading it back.
  await (await fetch(`${origin}/api/evolve/runs/${run.id}/events`, {
    headers: { ...auth, accept: "text/event-stream" },
  })).text();

  const all = await (await fetch(`${origin}/api/evolve/runs/${run.id}/events`, { headers: auth })).json() as unknown[];
  assert.equal(all.length, SEQUENCE.length);

  const tail = await (await fetch(`${origin}/api/evolve/runs/${run.id}/events?after=4`, { headers: auth })).json() as Array<{ sequence: number }>;
  assert.deepEqual(tail.map((record) => record.sequence), [5, 6]);
});

test("a run is listable by the session it belongs to", async () => {
  const { orchestrator, origin } = await startApi();
  const run = await startRun(orchestrator, "s-list");

  const mine = await (await fetch(`${origin}/api/evolve/runs?sessionId=s-list`, { headers: auth })).json() as EvolveRun[];
  assert.deepEqual(mine.map((item) => item.id), [run.id]);
  const others = await (await fetch(`${origin}/api/evolve/runs?sessionId=other`, { headers: auth })).json() as EvolveRun[];
  assert.equal(others.length, 0);
});

test("an unknown run 404s, and an id that could escape the data dir does too", async () => {
  const { origin } = await startApi();
  assert.equal((await fetch(`${origin}/api/evolve/runs/missing/events`, { headers: auth })).status, 404);
  // `/api/` auth is a global gate in http/index.ts, ahead of every handler, so
  // it is not re-tested here.
  assert.equal((await fetch(`${origin}/api/evolve/runs/%2E%2E%2Fescape/events`, { headers: auth })).status, 404);
});

test("a candidate's source is served by hash, and anything else is a 404", async () => {
  const { orchestrator, origin } = await startApi();
  const run = await startRun(orchestrator, "s1");

  // The fake sidecar writes no sources, so every lookup misses — which is the
  // case worth pinning: a miss is a 404, not an empty body that would render as
  // "the candidate changed nothing".
  const missing = await fetch(
    `${origin}/api/evolve/runs/${encodeURIComponent(run.id)}/candidates/${"a".repeat(64)}`,
    { headers: auth },
  );
  assert.equal(missing.status, 404);

  // The hash reaches a path join, and it comes off the wire.
  const traversal = await fetch(
    `${origin}/api/evolve/runs/${encodeURIComponent(run.id)}/candidates/${encodeURIComponent("../../../etc/passwd")}`,
    { headers: auth },
  );
  assert.equal(traversal.status, 404);

  // A run that does not exist is a 404 before the filesystem is touched at all.
  const unknown = await fetch(
    `${origin}/api/evolve/runs/nope/candidates/${"a".repeat(64)}`, { headers: auth },
  );
  assert.equal(unknown.status, 404);
});


test("retrying a failed run re-creates it from the persisted goal", async () => {
  const { origin, store } = await startApi();
  const original = await store.createRun({ goal: goal(7), projectId: "p1", sessionId: "s-retry" });
  await store.finishRun(original.id, "failed", {
    code: "service_restart",
    message: "the control plane restarted",
  });

  const response = await fetch(`${origin}/api/evolve/runs/${original.id}/retry`, {
    headers: auth,
    method: "POST",
  });
  assert.equal(response.status, 201);
  const created = await response.json() as EvolveRun;

  assert.notEqual(created.id, original.id, "retry starts a new record");
  assert.deepEqual(created.goal, original.goal, "the frozen goal, budget and scorecard are reused");
  assert.equal(created.sessionId, original.sessionId);
  assert.equal(created.projectId, "p1");
  assert.equal(created.retryOfRunId, original.id);

  // Let the replacement settle so the harness's cleanup is not racing a live
  // run, and prove it really ran instead of only being created.
  await (await fetch(`${origin}/api/evolve/runs/${created.id}/events`, {
    headers: { ...auth, accept: "text/event-stream" },
  })).text();
  assert.equal((await store.readRun(created.id))?.status, "succeeded");
});

test("retry rejects a corrupt persisted goal without creating a replacement run", async () => {
  const { origin, store } = await startApi();
  const original = await store.createRun({ goal: goal(), sessionId: "s-corrupt" });
  await store.finishRun(original.id, "failed", {
    code: "service_restart",
    message: "the control plane restarted",
  });
  // Simulate a corrupt or incomplete run.json: still valid JSON, but the
  // persisted goal no longer carries the scorecard criteria retry depends on.
  const runFile = resolve(store.runDirectory(original.id), "run.json");
  const record = JSON.parse(await readFile(runFile, "utf8")) as EvolveRun;
  delete (record.goal.scorecard as { criteria?: unknown }).criteria;
  await writeFile(runFile, `${JSON.stringify(record)}\n`, "utf8");

  const response = await fetch(`${origin}/api/evolve/runs/${original.id}/retry`, {
    headers: auth,
    method: "POST",
  });
  assert.ok(response.status >= 400 && response.status < 500,
    `expected a 4xx validation error, got ${response.status}`);
  assert.equal(response.status, 422);
  const body = await response.text();
  assert.match(body, /goal\.scorecard\.criteria/,
    "the refusal names the malformed persisted field");
  assert.equal((await store.listRuns("s-corrupt")).length, 1,
    "no replacement run was created for a corrupt record");
});

test("retry refuses a run that did not fail, or a session that is already busy", async () => {
  const { origin, store } = await startApi();
  const finished = await store.createRun({ goal: goal(), sessionId: "s-finished" });
  await store.finishRun(finished.id, "succeeded");

  const notFailed = await fetch(`${origin}/api/evolve/runs/${finished.id}/retry`, {
    headers: auth,
    method: "POST",
  });
  assert.equal(notFailed.status, 409);
  assert.match(await notFailed.text(), /Only a failed search/);

  const failed = await store.createRun({ goal: goal(), sessionId: "s-busy" });
  await store.finishRun(failed.id, "failed", { code: "search_failed", message: "broken evaluator" });
  const live = await store.createRun({ goal: goal(), sessionId: "s-busy" });
  await store.patchRun(live.id, { status: "running" });

  const busy = await fetch(`${origin}/api/evolve/runs/${failed.id}/retry`, {
    headers: auth,
    method: "POST",
  });
  assert.equal(busy.status, 409);
  assert.match(await busy.text(), /already has a search running/);

  // Quiet the synthetic live run before the cleanup removes the directory.
  await store.finishRun(live.id, "stopped");
});

test("retry of an unknown run is a 404", async () => {
  const { origin } = await startApi();
  const response = await fetch(`${origin}/api/evolve/runs/missing/retry`, {
    headers: auth,
    method: "POST",
  });
  assert.equal(response.status, 404);
});


test("retry refuses an archived or evidence-locked session before creating a run", async () => {
  const { origin, store } = await startApi({
    sessions: {
      assertSessionWritable(sessionId: string) {
        if (sessionId === "s-archived") throw new Error("Session is archived and read-only");
        throw new SessionStoreHttpError("导入证据快照为只读，请创建新会话继续研究。", 409, "SESSION_EVIDENCE_LOCKED");
      },
    },
  });
  for (const [sessionId, expected] of [
    ["s-archived", /archived and read-only/],
    ["s-evidence", /只读/],
  ] as const) {
    const failed = await store.createRun({ goal: goal(), sessionId });
    await store.finishRun(failed.id, "failed", { code: "service_restart", message: "interrupted" });

    const response = await fetch(`${origin}/api/evolve/runs/${failed.id}/retry`, {
      headers: auth,
      method: "POST",
    });
    assert.equal(response.status, 409, sessionId);
    assert.match(await response.text(), expected, sessionId);
    assert.equal((await store.listRuns(sessionId)).length, 1, `${sessionId}: no run was created`);
  }
});

test("two concurrent retries create only one new run", async () => {
  const { origin, store } = await startApi({ sidecarDelayMs: 150 });
  const failed = await store.createRun({ goal: goal(), sessionId: "s-concurrent" });
  await store.finishRun(failed.id, "failed", { code: "search_failed", message: "broken" });

  const retry = () => fetch(`${origin}/api/evolve/runs/${failed.id}/retry`, {
    headers: auth,
    method: "POST",
  });
  const responses = await Promise.all([retry(), retry()]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [201, 409]);

  const runs = await store.listRuns("s-concurrent");
  assert.equal(runs.length, 2, "the failed record plus exactly one replacement");
  assert.equal(runs.filter((run) => run.id !== failed.id).length, 1);
});

test("runs restored from a package stay out of the cross-session list and inside their own Session", async () => {
  // #1368: an import copies its run rows so the snapshot keeps its search tree
  // (#1019). Those rows are records of the package, not searches this installation
  // ran, so the cross-Session list is where they must not appear — importing the
  // same package twice must not add entries there, while the snapshot Session still
  // shows its own run.
  const api = await startApi();
  await api.store.createRun({ goal: goal(), id: "live-run", sessionId: "session-live" });

  const sourceDir = resolve(process.cwd(), ".tmp", `evolve-snapshot-source-${Date.now()}-${process.pid}`);
  cleanup(() => rm(sourceDir, { force: true, recursive: true }));
  const source = new EvolutionStore(sourceDir);
  await source.createRun({ goal: goal(), id: "run-1", sessionId: "session-source" });
  // The baseline runner-bot measured: a completed run carrying 66,473 tokens. Two
  // copies put 132,946 into any sum over the cross-Session list before the filter.
  await source.patchRun("run-1", { status: "succeeded", tokens: 66_473 });
  const packed = await exportEvolveRuns(source, ["session-source"]);

  assert.equal((await restoreEvolveRuns(api.store, { sessionId: "snapshot-a" }, { runs: packed.runs })).restored, 1);
  assert.equal((await restoreEvolveRuns(api.store, { sessionId: "snapshot-b" }, { runs: packed.runs })).restored, 1);

  const cross = await (await fetch(`${api.origin}/api/evolve/runs`)).json() as EvolveRun[];
  // The duplicate the issue reported was a row count and any sum over `tokens`;
  // both must stay at the live search's values. Checked first so the failure names
  // the number: without the filter this sum is 132,946 (66,473 × 2 copies).
  const crossTokens = cross.reduce((total, run) => total + run.tokens, 0);
  assert.equal(crossTokens, 0,
    `the cross-Session token sum does not count the package's copies (got ${crossTokens})`);
  assert.deepEqual(cross.map((run) => run.id), ["live-run"],
    "the package's two rows are not this installation's runs");

  const own = await (await fetch(`${api.origin}/api/evolve/runs?sessionId=snapshot-a`)).json() as EvolveRun[];
  assert.equal(own.length, 1, "the snapshot Session still shows what the package carried");
  assert.equal(own[0]?.sourceRunId, "run-1");
  assert.equal(own[0]?.origin, "snapshot");
  assert.equal(own[0]?.tokens, 66_473, "the copy keeps the package's own value in its own Session");
  // The copy is never this installation's live search: a terminal status is kept
  // as it was (a run still executing at export time is written `stopped` by
  // evolution/package.ts:190), so the historical predicate is false either way.
  assert.equal(own[0]?.status, "succeeded", "a terminal status survives the trip unchanged");
  assert.equal(isEvolveRunActive(own[0]!.status), false,
    "regression guard: a restored run never reads as active");
});


test("a run still executing at export time is restored stopped, so its snapshot is never blocked", async () => {
  // #1368 / evolution/package.ts:195: the copy exists so the snapshot keeps the search
  // tree it had when the package was made (#1019), and a package exported mid-search
  // carries an active status. That status must not survive the trip: a read-only
  // snapshot that claims a live search refuses to start a new one in it. The assertion
  // is on the row this import writes, so it stands as a guard whatever status the copy
  // in the test above happens to carry.
  const api = await startApi();
  const sourceDir = resolve(process.cwd(), ".tmp", `evolve-running-source-${Date.now()}-${process.pid}`);
  cleanup(() => rm(sourceDir, { force: true, recursive: true }));
  const source = new EvolutionStore(sourceDir);
  const executing = await source.createRun({ goal: goal(), id: "run-executing", sessionId: "session-source" });
  assert.equal(executing.status, "pending", "the fixture starts from a run this installation has not finished");
  assert.equal(isEvolveRunActive(executing.status), true, "which is exactly what makes it a live search");
  const packed = await exportEvolveRuns(source, ["session-source"]);

  assert.equal((await restoreEvolveRuns(api.store, { sessionId: "snapshot-running" }, { runs: packed.runs })).restored, 1);
  const own = await (await fetch(`${api.origin}/api/evolve/runs?sessionId=snapshot-running`)).json() as EvolveRun[];
  assert.equal(own.length, 1, "the snapshot still shows the run the package carried");
  assert.equal(own[0]?.status, "stopped",
    "a run the installation had not finished comes back stopped, never live");
  assert.equal(own[0]?.sourceRunId, "run-executing", "and it still names the run it copies");
  assert.equal(isEvolveRunActive(own[0]!.status), false, "the historical predicate stays false");
  assert.equal(isEvolveRunLive(own[0]!), false,
    "the snapshot never reads as this Session's live search");
});

test("a legacy imported-snapshot run without sourceRunId stays out of the cross-session list", async () => {
  // Review F1 on #1571: rows copied before `sourceRunId` existed carry no marker.
  // An imported snapshot is read-only, so every run it holds is a restored copy; the
  // Session's role is what excludes it, not a field later versions added.
  const api = await startApi();
  api.snapshotRoles.set("legacy-snapshot", "imported_snapshot");
  await api.store.createRun({ goal: goal(), id: "live-run", sessionId: "session-live" });
  await api.store.createRun({ goal: goal(), id: "legacy-copy", sessionId: "legacy-snapshot" });

  const cross = await (await fetch(`${api.origin}/api/evolve/runs`)).json() as EvolveRun[];
  assert.deepEqual(cross.map((run) => run.id), ["live-run"],
    "a pre-marker copy is still a copy, not one of this installation's runs");
  assert.equal(cross.reduce((total, run) => total + run.tokens, 0), 0);

  const own = await (await fetch(`${api.origin}/api/evolve/runs?sessionId=legacy-snapshot`)).json() as EvolveRun[];
  assert.deepEqual(own.map((run) => run.id), ["legacy-copy"],
    "the snapshot Session still shows its own run");
  assert.equal(own[0]?.sourceRunId, undefined, "the legacy row itself is unchanged");
});

test("an editable research_copy Session keeps its marker-less runs in the cross-session list", async () => {
  // The filter is the exact role, not "has a snapshot": a `research_copy` Session is
  // editable, so the runs it holds may have been started there as its own work.
  // Excluding them would hide a live search (#1368, review F3 on #1572).
  const api = await startApi();
  api.snapshotRoles.set("editable-copy", "research_copy");
  await api.store.createRun({ goal: goal(), id: "live-run", sessionId: "session-live" });
  await api.store.createRun({ goal: goal(), id: "copy-run", sessionId: "editable-copy" });

  const cross = await (await fetch(`${api.origin}/api/evolve/runs`)).json() as EvolveRun[];
  assert.deepEqual(cross.map((run) => run.id).sort(), ["copy-run", "live-run"],
    "only imported snapshots leave the cross-Session list");
});

test("stop answers 202 while the search runs and 200 once it has settled", async () => {
  const { orchestrator, origin, store } = await startApi({ sidecarDelayMs: 50 });
  const run = await startRun(orchestrator, "s-stop-status");

  const stopping = await fetch(`${origin}/api/evolve/runs/${run.id}/stop`, {
    headers: auth,
    method: "POST",
  });
  assert.equal(stopping.status, 202, "a live run accepts the stop as accepted work");
  assert.deepEqual(await stopping.json(), { runId: run.id, stopping: true });

  await waitForQuiet(store);
  const settled = await (await fetch(`${origin}/api/evolve/runs?sessionId=s-stop-status`, { headers: auth })).json() as EvolveRun[];
  const after = settled.find((entry) => entry.id === run.id)!;
  assert.ok(!isEvolveRunActive(after.status), "the stopped run reaches a terminal status");

  const again = await fetch(`${origin}/api/evolve/runs/${run.id}/stop`, {
    headers: auth,
    method: "POST",
  });
  assert.equal(again.status, 200, "a second stop reports the finished run instead of an error");
  assert.equal((await again.json() as EvolveRun).status, after.status);
});

test("a corrupt run.json reads as a clean 404 on its own routes while the server stays up", async () => {
  // G-边-01: a damaged record must not 500 individual run routes or crash the
  // handler. (The list route is the failing half tracked separately.)
  const { origin, store } = await startApi();
  const broken = await store.createRun({ goal: goal(), sessionId: "s-corrupt" });
  const runFile = resolve(store.runDirectory(broken.id), "run.json");
  await writeFile(runFile, "{ broken", "utf8");
  try {
    const routes = [
      ["GET", `/api/evolve/runs/${broken.id}/events`],
      ["POST", `/api/evolve/runs/${broken.id}/stop`],
      ["POST", `/api/evolve/runs/${broken.id}/retry`],
      ["GET", `/api/evolve/runs/${broken.id}/candidates/${"a".repeat(64)}`],
    ] as const;
    for (const [method, path] of routes) {
      const response = await fetch(`${origin}${path}`, { headers: auth, method });
      assert.equal(response.status, 404, `${method} ${path} should read as not found`);
    }
  } finally {
    // Leave the run index readable for the harness's cleanup wait.
    await rm(store.runDirectory(broken.id), { force: true, recursive: true });
  }
});
