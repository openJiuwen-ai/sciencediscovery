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
 * Lifecycle tests against a fake sidecar over real HTTP.
 *
 * The fake speaks the same NDJSON contract as `services/evolve` (the stub
 * engine's shape), so these exercise the real client, the real store and the
 * real orchestrator together — the seams where this commit's bugs would live.
 */

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { after, test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
// Hooks are frozen once collection ends, so a helper or a test body cannot
// register one while it runs. It hands its teardown to this list instead, and
// the one hook declared here — at collection time — drains it, which is the
// order the module-level `after` calls used to run in.
const cleanups: Array<() => unknown> = [];
const cleanup = (fn: () => unknown) => { cleanups.push(fn); };
after(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { VersionStore, committedWorkspaceSnapshot, markExternalWorkspaceRoot, withWorkspaceMutation } from "@sciencediscovery/cas";
import { resolve } from "node:path";


import { isEvolveRunActive, type EvolveEvent, type EvolveEventRecord, type EvolveGoal, type EvolveRun } from "@sciencediscovery/schema";

import { EvolveUnavailableError } from "./availability.js";
import { configureApiLogging } from "../logging.js";
import { RunTokenRegistry } from "./llm-proxy.js";
import {
  BUDGET_STOP_TIMEOUT_FLOOR_MS,
  BUDGET_STOP_TIMEOUT_MARGIN_MS,
  EVOLVE_DATASET_EVALUATION_GRACE_MS,
  EVOLVE_FINALIZATION_ATTEMPTS,
  EVOLVE_SCRIPT_FINALIZATION_EVALUATIONS,
  EVOLVE_SUITE_EVALUATION_GRACE_MS,
  EVOLVE_TEST_GATE_FINALIZATION_EVALUATIONS,
  EvolveOrchestrator,
  budgetStopDeadlineMs,
} from "./orchestrator.js";
import type { EvolveSandboxCapability } from "./sandbox.js";
import { EvolveSidecarClient, STOP_TIMEOUT_MS } from "./sidecar.js";
import { CandidateSources } from "./candidates.js";
import { EvolutionStore } from "./store.js";

function temporaryDataDir(name: string): string {
  return resolve(process.cwd(), ".tmp", `${name}-${Date.now()}-${process.pid}`);
}

function goal(expansions = 2, budget: Partial<EvolveGoal["budget"]> = {}): EvolveGoal {
  return {
    algorithm: "puct",
    baselineProgramCas: "sha256:baseline",
    budget: {
      candidateTimeoutSeconds: 60, expansions,
      maxCostCents: 500, maxSeconds: 1800, maxTokens: 200_000,
      maxTokensPerCall: 16_000, workers: 1,
      ...budget,
    },
    // As the workspace placeholder does: this goal names a dataset that no
    // store has, so a measuring engine would rightly refuse it at staging.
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

/** The default goal's dataset scorecard with a chosen number of test shards. */
function datasetScorecard(testShards: number): EvolveGoal["scorecard"] {
  const base = goal().scorecard;
  const criterion = base.criteria[0]!;
  const measure = criterion.measure;
  if (measure.kind !== "dataset_metric") throw new Error("test fixture must be dataset_metric");
  return {
    ...base,
    criteria: [{
      ...criterion,
      measure: {
        ...measure,
        split: { ...measure.split, testShards },
      },
    }],
  };
}

const EXPANDED: EvolveEvent = {
  depth: 1, nodeIndex: 1, parentIndex: 0, score: 0.6, type: "expanded", valid: true,
};
const FINISHED = (status: string, best: number | null): EvolveEvent => ({
  bestNodeIndex: best, candidates: 2, status: status as EvolveEvent extends { status: infer S } ? S : never, type: "search_finished",
});

interface FakeSidecar {
  close: () => Promise<void>;
  /** A run stream the client walked away from without it ending the response —
   *  what an aborted connection looks like on this side of the wire. */
  disconnected: () => boolean;
  /** Run requests as they arrived, so a test can assert what was sent. */
  probeRequests: () => Array<Record<string, unknown>>;
  requests: () => Array<Record<string, unknown>>;
  /** Stop requests as they arrived, including the cause that tells the sidecar
   *  whether a budget stop may still finalize. */
  stops: () => Array<Record<string, unknown>>;
  /** The run and stop calls in the order they arrived: a retry has to stop the
   *  search it replaces before it starts the next one. */
  calls: () => string[];
  /** The search id each stop was addressed to, so a case can assert that the
   *  orphan was stopped and not some other run. */
  stopIds: () => string[];
  stopped: () => boolean;
  url: string;
}

/** `plan` yields the events to write; `holdUntilStop` keeps the stream open
 *  until `/stop` arrives, which is how the stop path is exercised. */
async function startFakeSidecar(options: {
  events?: EvolveEvent[];
  holdUntilStop?: boolean;
  raw?: string[];
  status?: number;
  /** A stop the sidecar refuses; the orchestrator has to record the outcome. */
  stopStatus?: number;
  /** A sidecar that never answers `/stop` at all. */
  stopHangs?: boolean;
  /** A stream that stays open after events even once `/stop` was accepted,
   *  never emitting a terminal event. */
  holdOpenAfterStop?: boolean;
  /** Delay before `holdUntilStop` writes its terminal event, simulating a slow
   *  bounded held-out finalization. */
  stopTerminalDelayMs?: number;
  /** Spacing between ordinary event writes, for tests that need a stop to land
   *  between two records. */
  eventDelayMs?: number;
  /** The discrimination probe's answer; `/probe` is JSON, not NDJSON. */
  probeResponse?: Record<string, unknown>;
}): Promise<FakeSidecar> {
  let stopped = false;
  let dropped = false;
  const requests: Array<Record<string, unknown>> = [];
  const probeRequests: Array<Record<string, unknown>> = [];
  const stops: Array<Record<string, unknown>> = [];
  const stopIds: string[] = [];
  const calls: string[] = [];
  const server: Server = createServer(async (request, response) => {
    if (request.method === "POST" && request.url === "/probe") {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      try {
        probeRequests.push(JSON.parse(Buffer.concat(chunks).toString("utf-8")) as Record<string, unknown>);
      } catch { /* the refusal tests rely on the status, not the body */ }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(options.probeResponse ?? { baseline: 0.5, flat: false, label: "probe", worsened: null }));
      return;
    }
    if (request.method === "POST" && request.url === "/runs") {
      calls.push("run");
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      try {
        requests.push(JSON.parse(Buffer.concat(chunks).toString("utf-8")) as Record<string, unknown>);
      } catch { /* the malformed-body tests do not send one */ }
    }
    if (request.url?.endsWith("/stop")) {
      calls.push("stop");
      stopIds.push(decodeURIComponent(request.url.match(/\/runs\/([^/]+)\/stop$/u)?.[1] ?? ""));
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks).toString("utf-8");
      if (body) {
        try {
          stops.push(JSON.parse(body) as Record<string, unknown>);
        } catch { /* a body-less POST is a user stop */ }
      } else {
        stops.push({});
      }
      if (options.stopHangs) {
        // Consumed the request body, then never answer: a stalled sidecar.
        return;
      }
      if (options.stopStatus && options.stopStatus >= 400) {
        response.writeHead(options.stopStatus, { "content-type": "application/json" });
        response.end(JSON.stringify({ detail: { code: "stop_refused" } }));
        return;
      }
      stopped = true;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ stopped: true }));
      return;
    }
    if (options.status && options.status >= 400) {
      response.writeHead(options.status, { "content-type": "application/json" });
      response.end(JSON.stringify({ detail: { code: "unknown_algorithm" } }));
      return;
    }
    response.writeHead(200, { "content-type": "application/x-ndjson" });
    // A client that aborts the request is the sidecar's shutdown signal. The
    // fake records it so a test can tell "the search was told to stop" from
    // "the API hung up on a search nobody is recording any more".
    response.on("close", () => { if (!response.writableEnded) dropped = true; });
    if (options.raw) {
      for (const line of options.raw) response.write(line);
      response.end();
      return;
    }
    let sequence = 0;
    const events = options.events ?? [];
    for (let index = 0; index < events.length; index += 1) {
      if (options.eventDelayMs && index > 0) {
        await new Promise((done) => setTimeout(done, options.eventDelayMs));
      }
      if (response.destroyed || response.writableEnded) return;
      sequence += 1;
      response.write(`${JSON.stringify({ createdAt: new Date().toISOString(), event: events[index], sequence })}\n`);
    }
    if (options.holdUntilStop) {
      // Wait for the stop, then close with a terminal event — exactly what the
      // real sidecar does when its engine sees the flag between expansions.
      let delayTimer: NodeJS.Timeout | undefined;
      const finish = () => {
        if (response.destroyed || response.writableEnded) return;
        sequence += 1;
        response.write(`${JSON.stringify({
          createdAt: new Date().toISOString(), event: FINISHED("stopped", 1), sequence,
        })}\n`);
        response.end();
      };
      const timer = setInterval(() => {
        if (!stopped) return;
        clearInterval(timer);
        if (options.stopTerminalDelayMs) delayTimer = setTimeout(finish, options.stopTerminalDelayMs);
        else finish();
      }, 5);
      response.on("close", () => {
        clearInterval(timer);
        if (delayTimer) clearTimeout(delayTimer);
      });
      return;
    }
    if (options.holdOpenAfterStop) return;
    response.end();
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    // A stream the code under test left open must not keep the test process
    // alive: closing the server has to mean closing its connections, or a
    // regression shows up as a hung suite instead of a failed assertion.
    close: () => new Promise<void>((closed) => {
      server.closeAllConnections();
      server.close(() => closed());
    }),
    calls: () => calls,
    disconnected: () => dropped,
    stopIds: () => stopIds,
    probeRequests: () => probeRequests,
    requests: () => requests,
    stops: () => stops,
    stopped: () => stopped,
    url: `http://127.0.0.1:${port}`,
  };
}

async function harness(sidecarUrl: string, name: string, options: {
  apiOrigin?: string;
  cas?: { read: (hash: string) => Promise<Buffer> };
  publishResult?: (input: { run: EvolveRun; winnerCodeHash: string }) => Promise<void>;
  runTokens?: RunTokenRegistry;
  /** A fixed capability keeps the retry's isolation check independent of
   *  whether this host has bubblewrap. */
  sandbox?: () => Promise<EvolveSandboxCapability>;
  workspacePath?: (sessionId: string) => string;
  workspaceVersions?: VersionStore;
  /** Bound the sidecar `/stop` request and the terminal fallback, so a hung
   *  sidecar test converges in milliseconds instead of the production bound. */
  stopTimeoutMs?: number;
  budgetStopTimeoutMs?: number;
} = {}) {
  const dataDir = temporaryDataDir(name);
  const store = new EvolutionStore(dataDir);
  await store.initialize();
  const orchestrator = new EvolveOrchestrator(
    store,
    new EvolveSidecarClient({
      internalToken: "test",
      url: sidecarUrl,
      ...(options.stopTimeoutMs !== undefined ? { stopTimeoutMs: options.stopTimeoutMs } : {}),
    }),
    null,
    options.sandbox,
    options.runTokens ?? null,
    { ...options },
  );
  cleanup(() => rm(dataDir, { force: true, recursive: true }));
  return { orchestrator, store, dataDir };
}

test("test-gated Evolution stages the committed Workspace while an execution is writing", async () => {
  const dataDir = temporaryDataDir("evolve-stable-source");
  const workspace = resolve(dataDir, "workspace"); await mkdir(workspace, { recursive: true });
  cleanup(() => rm(dataDir, { recursive: true, force: true }));
  const versions = new VersionStore(dataDir);
  await writeFile(resolve(workspace, "test.py"), "committed test");
  await committedWorkspaceSnapshot(versions, workspace);
  let finish!: () => void; let started!: () => void;
  const ready = new Promise<void>((done) => { started = done; });
  const release = new Promise<void>((done) => { finish = done; });
  const writer = withWorkspaceMutation(versions, workspace, async () => {
    await writeFile(resolve(workspace, "test.py"), "unfinished test"); started(); await release;
  }, { kind: "test" });
  await ready;
  const sidecar = await startFakeSidecar({ events: [FINISHED("succeeded", 1)] });
  cleanup(() => sidecar.close());
  const { orchestrator, store } = await harness(sidecar.url, "evolve-stable-export", {
    workspacePath: () => workspace, workspaceVersions: versions,
  });
  const input = goal(); input.engine = "puct";
  input.scorecard.criteria = [{ ...input.scorecard.criteria[0]!, measure: {
    kind: "test_gate", testCmd: ["pytest"], frozen: ["test.py"], entrypoint: ["solver.py"],
    caseSplit: { gateGroups: 1, rolloutGroups: 1, testGroups: 1 },
  } }];
  try {
    const run = await orchestrator.start({ goal: input, sessionId: "s1" });
    await waitFor(async () => (await store.readRun(run.id))?.status === "succeeded", "stable export");
    const exported = sidecar.requests()[0]?.workspace_dir;
    assert.equal(typeof exported, "string");
    assert.equal(await readFile(resolve(exported as string, "test.py"), "utf8"), "committed test");
  } finally { finish(); await writer; }
});

test("test-gated Evolution refuses an external workspace instead of staging an empty tree", async () => {
  const dataDir = temporaryDataDir("evolve-external-source");
  const workspace = resolve(dataDir, "external"); await mkdir(workspace, { recursive: true });
  cleanup(() => rm(dataDir, { recursive: true, force: true }));
  const versions = new VersionStore(dataDir);
  await markExternalWorkspaceRoot(dataDir, workspace);
  const sidecar = await startFakeSidecar({ events: [FINISHED("succeeded", 1)] });
  cleanup(() => sidecar.close());
  const { orchestrator, store } = await harness(sidecar.url, "evolve-external", {
    workspacePath: () => workspace, workspaceVersions: versions,
  });
  const input = goal(); input.engine = "puct";
  input.scorecard.criteria = [{ ...input.scorecard.criteria[0]!, measure: {
    kind: "test_gate", testCmd: ["pytest"], frozen: ["test.py"], entrypoint: ["solver.py"],
    caseSplit: { gateGroups: 1, rolloutGroups: 1, testGroups: 1 },
  } }];

  const run = await orchestrator.start({ goal: input, sessionId: "s1" });
  await waitFor(async () => (await store.readRun(run.id))?.status === "failed", "the external run to fail");
  const failed = await store.readRun(run.id);
  assert.equal(failed?.failure?.code, "search_failed");
  assert.match(failed?.error ?? "", /test-gated evolve run cannot use a Project whose workspace is a local folder/i);
  assert.equal(sidecar.requests().length, 0, "the sidecar must not receive an empty workspace");
  await assert.rejects(
    orchestrator.probe(input, "s2"),
    /test-gated evolve run cannot use a Project whose workspace is a local folder/i,
  );
});

async function waitFor(predicate: () => Promise<boolean> | boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (await predicate()) return;
    await new Promise((done) => setTimeout(done, 10));
  }
  assert.fail(`timed out waiting for ${label}`);
}

/**
 * The operational log, read once a line is actually in it.
 *
 * `finish()` writes the run's terminal status before it logs, and the log line
 * can be two awaits beyond that write (`publishWinner` runs in between), so a
 * test that waits for the status and then reads the file can read it empty —
 * the file exists from `configureApiLogging` onward, so the failure surfaces as
 * an assertion on `''` rather than a missing file. Wait on the line itself.
 */
async function waitForLog(logDir: string, line: RegExp): Promise<string> {
  const path = resolve(logDir, "logs", "api.log");
  let text = "";
  await waitFor(async () => {
    text = await readFile(path, "utf8").catch(() => "");
    return line.test(text);
  }, `the log line ${line}`);
  return text;
}

test("a full run is persisted, published and settled", async () => {
  const sidecar = await startFakeSidecar({
    events: [
      { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
      { baselineScore: 0.5, nodeIndex: 0, type: "seeded" },
      EXPANDED,
      { cents: 21, tokens: 2100, type: "cost" },
      FINISHED("succeeded", 1),
    ],
  });
  cleanup(() => sidecar.close());
  const { orchestrator, store } = await harness(sidecar.url, "evolve-full");

  const seen: EvolveEventRecord[] = [];
  const run = await orchestrator.start({ goal: goal(), sessionId: "s1" });
  orchestrator.subscribe(run.id, (record) => seen.push(record));

  await waitFor(async () => {
    const current = await store.readRun(run.id);
    return current?.status === "succeeded";
  }, "the run to finish");

  const persisted = await store.readEvents(run.id);
  assert.deepEqual(persisted.map((record) => record.event.type), [
    "search_started", "seeded", "expanded", "cost", "search_finished",
  ]);

  const settled = await store.readRun(run.id);
  assert.equal(settled?.status, "succeeded");
  assert.equal(settled?.lastSeq, 5);
  assert.equal(settled?.candidates, 1, "one expansion was counted");
  assert.equal(settled?.tokens, 2100);
  assert.equal(settled?.costCents, 21);
  assert.equal(settled?.bestNodeIndex, 1);
  assert.ok(settled?.finishedAt);
  assert.ok(seen.length > 0, "a live subscriber saw records too");
});

test("the terminal attempt count is the count the run record keeps", async () => {
  // The live fold increments on every `expanded` it applies, but a resumed or
  // replayed stream can begin past some of them. The sidecar names the
  // population the expansion budget measures on `search_finished`; the persisted
  // run has to agree with that statement rather than with how many events this
  // process happened to fold.
  const sidecar = await startFakeSidecar({
    events: [
      { algorithm: "openevolve", scorecardHash: "sha256:card", type: "search_started" },
      EXPANDED,
      {
        archiveNodes: 6, attempts: 6, bestNodeIndex: 1, candidates: 6,
        evaluated: 5, expansionsPlanned: 6, generated: 5, status: "succeeded",
        stopReason: "rounds", type: "search_finished",
      },
    ],
  });
  cleanup(() => sidecar.close());
  const { orchestrator, store } = await harness(sidecar.url, "evolve-attempts");

  const run = await orchestrator.start({ goal: goal(6), sessionId: "s1" });
  await waitFor(async () => (await store.readRun(run.id))?.status === "succeeded", "the run to finish");

  assert.equal((await store.readRun(run.id))?.candidates, 6, "six rounds, not one folded event");
});

test("a run that lost every expansion it tried says why", async () => {
  // Review F1/F3 on #1733: `everythingDropped` used to require `attempts`, which
  // the PUCT engine never sends — so the provider's own sentence could never
  // become the failure message for the only engine that reports losses.
  const reason = 'HTTP 422：{"code":"model_stream_truncated"}';
  const sidecar = await startFakeSidecar({
    events: [
      { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
      {
        // Six planned, three tried, all three lost: a planned-count denominator
        // would call this "not everything dropped" (review F7).
        attempts: 3, bestNodeIndex: null, candidates: 0,
        droppedExpansions: 3, droppedReasons: [reason, reason, reason],
        expansionsPlanned: 6, status: "failed", type: "search_finished",
      },
    ],
  });
  cleanup(() => sidecar.close());
  const { orchestrator, store } = await harness(sidecar.url, "evolve-all-dropped");

  const run = await orchestrator.start({ goal: goal(3), sessionId: "s1" });
  await waitFor(async () => (await store.readRun(run.id))?.status === "failed", "the run to fail");

  const settled = await store.readRun(run.id);
  assert.equal(settled?.droppedExpansions, 3);
  assert.equal(settled?.failure?.message, reason,
    "the provider's reason replaces the generic failure sentence");
});

test("stop is carried through to the sidecar and leaves a resumable watermark", async () => {
  const sidecar = await startFakeSidecar({
    events: [
      { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
      { baselineScore: 0.5, nodeIndex: 0, type: "seeded" },
      EXPANDED,
    ],
    holdUntilStop: true,
  });
  cleanup(() => sidecar.close());
  const { orchestrator, store } = await harness(sidecar.url, "evolve-stop");

  const run = await orchestrator.start({ goal: goal(6), sessionId: "s1" });
  await waitFor(async () => (await store.readRun(run.id))?.lastSeq === 3, "the first events to land");

  assert.equal(await orchestrator.stop(run.id), true);
  await waitFor(async () => {
    const current = await store.readRun(run.id);
    return current?.status === "stopped";
  }, "the stopped terminal event");

  assert.ok(sidecar.stopped(), "the sidecar was actually told to stop");
  const settled = await store.readRun(run.id);
  assert.equal(settled?.status, "stopped");
  assert.equal(settled?.lastSeq, 4, "the watermark is the resume point");
  assert.equal((await store.readEvents(run.id)).length, 4, "nothing was lost on the way down");
});

test("a stream that ends without a terminal event fails the run rather than hanging", async () => {
  const sidecar = await startFakeSidecar({
    events: [{ algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" }],
  });
  cleanup(() => sidecar.close());
  const { orchestrator, store } = await harness(sidecar.url, "evolve-truncated");

  const run = await orchestrator.start({ goal: goal(), sessionId: "s1" });
  await waitFor(async () => {
    const current = await store.readRun(run.id);
    return current?.status === "failed";
  }, "the run to be failed");

  assert.match((await store.readRun(run.id))?.error ?? "", /no terminal event arrived/);
  assert.equal((await store.readRun(run.id))?.failure?.code, "sidecar_disconnected");
});

test("a search that fails inside the engine carries its own reason", async () => {
  const sidecar = await startFakeSidecar({
    events: [
      { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
      { level: "error", message: "the held-out set is empty", type: "log" },
      FINISHED("failed", null),
    ],
  });
  cleanup(() => sidecar.close());
  const { orchestrator, store } = await harness(sidecar.url, "evolve-engine-failure");

  const run = await orchestrator.start({ goal: goal(), sessionId: "s1" });
  await waitFor(async () => (await store.readRun(run.id))?.status === "failed", "the run to fail");

  const failed = await store.readRun(run.id);
  assert.equal(failed?.failure?.code, "search_failed");
  assert.match(failed?.failure?.message ?? "", /held-out set is empty/);
  assert.match(failed?.error ?? "", /held-out set is empty/, "the legacy field still carries the sentence");
});

test("a record that cannot be persisted stops the search instead of leaving it live", async () => {
  // The Windows symptom: `run.json` could not be replaced while another handle
  // held it, the run was recorded as failed, and the search kept expanding
  // with nobody reading it — stop returned "already over" so the button did
  // nothing. Failing to record a record is the API hanging up, not a reason to
  // leave a paying search running.
  const sidecar = await startFakeSidecar({ events: [EXPANDED], holdUntilStop: true });
  cleanup(() => sidecar.close());
  const { orchestrator, store } = await harness(sidecar.url, "evolve-persist-failure");
  store.appendEvents = async () => {
    throw new Error("EPERM: operation not permitted, rename 'run.json'");
  };

  const run = await orchestrator.start({ goal: goal(), sessionId: "s1" });
  await waitFor(async () => (await store.readRun(run.id))?.status === "failed", "the run to be failed");
  assert.match((await store.readRun(run.id))?.error ?? "", /EPERM/);
  await waitFor(() => sidecar.disconnected(), "the sidecar connection to close");
});

test("an unreachable sidecar fails the run with a readable error", async () => {
  const { orchestrator, store } = await harness("http://127.0.0.1:1", "evolve-unreachable");

  const run = await orchestrator.start({ goal: goal(), sessionId: "s1" });
  await waitFor(async () => (await store.readRun(run.id))?.status === "failed", "the run to fail");

  const failed = await store.readRun(run.id);
  assert.ok(failed?.error, "the failure carries a message the UI can show");
  assert.equal(failed?.failure?.code, "sidecar_disconnected", "an unreachable sidecar is a connection loss");
  assert.ok(failed?.finishedAt, "a failed run is still terminal");
});

test("a refused run surfaces the sidecar's status", async () => {
  const sidecar = await startFakeSidecar({ status: 400 });
  cleanup(() => sidecar.close());
  const { orchestrator, store } = await harness(sidecar.url, "evolve-refused");

  const run = await orchestrator.start({ goal: goal(), sessionId: "s1" });
  await waitFor(async () => (await store.readRun(run.id))?.status === "failed", "the run to fail");
  assert.match((await store.readRun(run.id))?.error ?? "", /400/);
  assert.equal((await store.readRun(run.id))?.failure?.code, "search_failed", "a refused run is not a lost connection");
});

test("an unready or unauthenticated service is unavailable, not a search failure", async () => {
  const dataDir = temporaryDataDir("evolve-unavailable");
  const store = new EvolutionStore(dataDir);
  await store.initialize();
  cleanup(() => rm(dataDir, { force: true, recursive: true }));
  const orchestrator = new EvolveOrchestrator(
    store,
    new EvolveSidecarClient({
      internalToken: "",
      url: "",
      connection: async () => {
        throw new EvolveUnavailableError("Evolve service is unavailable or authentication failed");
      },
    }),
  );

  const run = await orchestrator.start({ goal: goal(), sessionId: "s1" });
  await waitFor(async () => (await store.readRun(run.id))?.status === "failed", "the run to fail");
  const failed = await store.readRun(run.id);
  assert.equal(failed?.failure?.code, "sidecar_unavailable");
  assert.match(failed?.failure?.message ?? "", /unavailable or authentication failed/);
});

test("an authentication refusal is unavailable, not a lost connection", async () => {
  const sidecar = await startFakeSidecar({ status: 401 });
  cleanup(() => sidecar.close());
  const { orchestrator, store } = await harness(sidecar.url, "evolve-auth-refused");

  const run = await orchestrator.start({ goal: goal(), sessionId: "s1" });
  await waitFor(async () => (await store.readRun(run.id))?.status === "failed", "the run to fail");
  const failed = await store.readRun(run.id);
  assert.equal(failed?.failure?.code, "sidecar_unavailable");
  assert.match(failed?.failure?.message ?? "", /authentication failed/);
});

test("a replayed record is neither re-logged nor re-published", async () => {
  const record = (sequence: number, event: EvolveEvent) =>
    `${JSON.stringify({ createdAt: "2026-08-19T00:00:00.000Z", event, sequence })}\n`;
  const sidecar = await startFakeSidecar({
    raw: [
      record(1, { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" }),
      record(2, EXPANDED),
      record(2, EXPANDED),  // the sidecar reconnected and replayed its buffer
      record(3, FINISHED("succeeded", 1)),
    ],
  });
  cleanup(() => sidecar.close());
  const { orchestrator, store } = await harness(sidecar.url, "evolve-replay");

  const published: number[] = [];
  const run = await orchestrator.start({ goal: goal(), sessionId: "s1" });
  orchestrator.subscribe(run.id, (item) => published.push(item.sequence));
  await waitFor(async () => (await store.readRun(run.id))?.status === "succeeded", "the run to finish");

  assert.deepEqual((await store.readEvents(run.id)).map((item) => item.sequence), [1, 2, 3]);
  assert.equal(new Set(published).size, published.length, "no sequence was published twice");
  assert.equal((await store.readRun(run.id))?.candidates, 1, "the replayed expansion was not counted twice");
});

test("runs left running by a previous process are settled at boot", async () => {
  const { orchestrator, store } = await harness("http://127.0.0.1:1", "evolve-orphan");
  const run = await store.createRun({ goal: goal(), sessionId: "s1" });
  await store.patchRun(run.id, { status: "running" });

  assert.equal(await orchestrator.adoptOrphanedRuns(), 1);
  const settled = await store.readRun(run.id);
  assert.equal(settled?.status, "failed");
  assert.match(settled?.error ?? "", /control plane restarted/);
  assert.equal(settled?.failure?.code, "service_restart");
  assert.equal(await orchestrator.adoptOrphanedRuns(), 0, "already-terminal runs are left alone");
});

test("adoption tells the sidecar to stop the search it left running", async () => {
  // #1616: the record was settled at boot while the search itself kept going in
  // its own process — it went on spending, and the retry that followed started a
  // second search beside it.
  const sidecar = await startFakeSidecar({ events: [] });
  cleanup(() => sidecar.close());
  const { orchestrator, store } = await harness(sidecar.url, "evolve-orphan-stop");
  const run = await store.createRun({ goal: goal(), sessionId: "s1" });
  await store.patchRun(run.id, { status: "running" });

  assert.equal(await orchestrator.adoptOrphanedRuns(), 1);
  const stops = sidecar.stops();
  assert.equal(stops.length, 1, "the surviving search was never told to stop");
  assert.equal(stops[0]?.cause, "disconnect", "a restart is not a user stop");
  assert.deepEqual(sidecar.stopIds(), [run.id], "the stop went to a run that is not the orphan");
  assert.equal((await store.readRun(run.id))?.failure?.code, "service_restart");
});

test("a retry stops the search it replaces before starting the next one", async () => {
  const sidecar = await startFakeSidecar({ events: [] });
  cleanup(() => sidecar.close());
  const { orchestrator, store } = await harness(sidecar.url, "evolve-retry-stop", {
    sandbox: async () => ({ backend: "bwrap", bwrapPath: "bwrap", disableUserns: false, procMode: "proc" }),
  });
  const original = await store.createRun({ goal: goal(), sessionId: "s1" });
  await store.patchRun(original.id, { status: "failed" });

  const result = await orchestrator.retry({ id: original.id, sessionId: "s1" });
  assert.ok("run" in result && result.run, "the retry did not start a search");
  // `start` kicks `drive` off a promise, so the new search reaches the sidecar a
  // tick later; waiting for that call is what makes the order an assertion.
  await waitFor(() => sidecar.calls().includes("run"), "the new search to reach the sidecar");
  assert.deepEqual(sidecar.calls(), ["stop", "run"], "the replaced search was not stopped before the new one began");
  assert.equal(sidecar.stops()[0]?.cause, "disconnect", "a replaced search is not a user stop");
  assert.deepEqual(sidecar.stopIds(), [original.id], "the stop went to a run the retry does not replace");
  await waitFor(async () => {
    const settled = await store.readRun(result.run.id);
    return settled !== undefined && !["queued", "running", "stopping"].includes(settled.status);
  }, "the new run to settle");
});

test("a retry refuses a corrupt persisted goal before stopping or starting a search", async () => {
  const sidecar = await startFakeSidecar({ events: [] });
  cleanup(() => sidecar.close());
  const { orchestrator, store } = await harness(sidecar.url, "evolve-retry-corrupt", {
    sandbox: async () => ({ backend: "bwrap", bwrapPath: "bwrap", disableUserns: false, procMode: "proc" }),
  });
  const original = await store.createRun({ goal: goal(), sessionId: "s1" });
  await store.patchRun(original.id, { status: "failed" });
  const runFile = resolve(store.runDirectory(original.id), "run.json");
  const record = JSON.parse(await readFile(runFile, "utf8")) as EvolveRun;
  delete (record.goal.scorecard as { criteria?: unknown }).criteria;
  await writeFile(runFile, JSON.stringify(record));

  const result = await orchestrator.retry({ id: original.id, sessionId: "s1" });
  assert.ok("refusedBecause" in result, "the retry started despite a corrupt persisted goal");
  assert.match(result.refusedBecause, /goal\.scorecard\.criteria/);
  assert.equal(sidecar.calls().length, 0, "the sidecar was touched for a corrupt record");
  assert.equal((await store.listRuns("s1")).length, 1, "no replacement run was created");
});

test("an adopted run whose stop the sidecar refuses is settled and says so", async () => {
  // `stop` answers false for a refused stop too, so the record settles either
  // way; what must not happen is a retry later starting beside a search nobody
  // stopped, silently (#1678 review F1).
  const logDir = temporaryDataDir("evolve-orphan-stop-refused");
  cleanup(() => rm(logDir, { force: true, recursive: true }));
  configureApiLogging(logDir);
  const sidecar = await startFakeSidecar({ events: [], stopStatus: 500 });
  cleanup(() => sidecar.close());
  const { orchestrator, store } = await harness(sidecar.url, "evolve-orphan-stop-refused");
  const run = await store.createRun({ goal: goal(), sessionId: "s1" });
  await store.patchRun(run.id, { status: "running" });

  assert.equal(await orchestrator.adoptOrphanedRuns(), 1);
  assert.equal((await store.readRun(run.id))?.failure?.code, "service_restart");
  const log = await readFile(resolve(logDir, "logs", "api.log"), "utf8");
  assert.match(log, new RegExp(`event=evolve_stop_not_accepted phase=adopt runId=${run.id}`));
});

test("a retry whose stop the sidecar refuses still starts, and records the risk", async () => {
  const logDir = temporaryDataDir("evolve-retry-stop-refused");
  cleanup(() => rm(logDir, { force: true, recursive: true }));
  configureApiLogging(logDir);
  const sidecar = await startFakeSidecar({ events: [], stopStatus: 500 });
  cleanup(() => sidecar.close());
  const { orchestrator, store } = await harness(sidecar.url, "evolve-retry-stop-refused", {
    sandbox: async () => ({ backend: "bwrap", bwrapPath: "bwrap", disableUserns: false, procMode: "proc" }),
  });
  const original = await store.createRun({ goal: goal(), sessionId: "s1" });
  await store.patchRun(original.id, { status: "failed" });

  const result = await orchestrator.retry({ id: original.id, sessionId: "s1" });
  assert.ok("run" in result && result.run, "a refused stop blocked the retry the user asked for");
  const log = await readFile(resolve(logDir, "logs", "api.log"), "utf8");
  assert.match(log, new RegExp(`event=evolve_stop_not_accepted phase=retry runId=${original.id}`));
  await waitFor(() => sidecar.calls().includes("run"), "the new search to reach the sidecar");
  await waitFor(async () => {
    const settled = await store.readRun(result.run.id);
    return settled !== undefined && !["queued", "running", "stopping"].includes(settled.status);
  }, "the new run to settle");
});

test("a token gate trips the run and says which budget ran out", async () => {
  const sidecar = await startFakeSidecar({
    events: [
      { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
      { cents: 1, tokens: 5_000, type: "cost" },
    ],
    holdUntilStop: true,
  });
  cleanup(() => sidecar.close());
  const { orchestrator, store } = await harness(sidecar.url, "evolve-budget-tokens");

  const run = await orchestrator.start({ goal: goal(6, { maxTokens: 4_000 }), sessionId: "s1" });
  await waitFor(async () => (await store.readRun(run.id))?.status === "budget_exhausted", "the token gate");

  assert.ok(sidecar.stopped(), "the search was asked to wind down, not killed");
  const settled = await store.readRun(run.id);
  assert.equal(settled?.status, "budget_exhausted", "not 'stopped' — nobody pressed stop");
  assert.match(settled?.error ?? "", /token budget reached/);
  assert.ok(settled?.lastSeq && settled.lastSeq > 0, "the watermark is still a resume point");
});

test("a cost gate trips the run", async () => {
  const sidecar = await startFakeSidecar({
    events: [
      { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
      { cents: 900, tokens: 10, type: "cost" },
    ],
    holdUntilStop: true,
  });
  cleanup(() => sidecar.close());
  const { orchestrator, store } = await harness(sidecar.url, "evolve-budget-cost");

  const run = await orchestrator.start({ goal: goal(6, { maxCostCents: 500 }), sessionId: "s1" });
  await waitFor(async () => (await store.readRun(run.id))?.status === "budget_exhausted", "the cost gate");
  assert.match((await store.readRun(run.id))?.error ?? "", /cost budget reached/);
  assert.deepEqual(sidecar.stops(), [{ cause: "budget", reason: "cost budget reached (500 cents)" }]);
});

test("the stop request tells the sidecar why, so a budget stop can finalize", async () => {
  // The sidecar is handed a stop flag and no budget, so a token gate and a
  // person pressing stop are the same POST unless the cause travels with it.
  // Only `budget` may still run the one bounded held-out evaluation.
  const sidecar = await startFakeSidecar({
    events: [
      { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
      { cents: 1, tokens: 5_000, type: "cost" },
    ],
    holdUntilStop: true,
  });
  cleanup(() => sidecar.close());
  const { orchestrator, store } = await harness(sidecar.url, "evolve-stop-cause");

  const run = await orchestrator.start({ goal: goal(6, { maxTokens: 4_000 }), sessionId: "s1" });
  await waitFor(async () => (await store.readRun(run.id))?.status === "budget_exhausted", "the token gate");
  assert.deepEqual(sidecar.stops(), [{ cause: "budget", reason: "token budget reached (4000)" }]);
});

test("a wall-clock gate trips a search that has gone quiet", async () => {
  // No cost events at all: the run emits nothing after the first event, which
  // is exactly the case a per-event check would never catch.
  const sidecar = await startFakeSidecar({
    events: [{ algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" }],
    holdUntilStop: true,
  });
  cleanup(() => sidecar.close());
  const { orchestrator, store } = await harness(sidecar.url, "evolve-budget-clock");

  const run = await orchestrator.start({ goal: goal(6, { maxSeconds: 0.15 }), sessionId: "s1" });
  await waitFor(async () => (await store.readRun(run.id))?.status === "budget_exhausted", "the wall-clock gate");
  assert.match((await store.readRun(run.id))?.error ?? "", /wall-clock budget reached/);
  // `wall_clock`, not `budget`: a hard limit on wall time must not authorize one
  // more bounded held-out evaluation, which is the opposite of stopping promptly.
  assert.deepEqual(sidecar.stops(), [{
    cause: "wall_clock", reason: "wall-clock budget reached (0.15s)",
  }]);
});

test("a run inside its budget is untouched", async () => {
  const sidecar = await startFakeSidecar({
    events: [
      { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
      { cents: 3, tokens: 300, type: "cost" },
      FINISHED("succeeded", 1),
    ],
  });
  cleanup(() => sidecar.close());
  const { orchestrator, store } = await harness(sidecar.url, "evolve-budget-ok");

  const run = await orchestrator.start({ goal: goal(2, { maxCostCents: 500, maxTokens: 200_000 }), sessionId: "s1" });
  await waitFor(async () => (await store.readRun(run.id))?.status === "succeeded", "the run to finish");
  assert.equal(sidecar.stopped(), false, "no gate fired");
});

test("a user stop is still reported as a stop, not as a budget", async () => {
  const sidecar = await startFakeSidecar({
    events: [{ algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" }],
    holdUntilStop: true,
  });
  cleanup(() => sidecar.close());
  const { orchestrator, store } = await harness(sidecar.url, "evolve-stop-vs-budget");

  const run = await orchestrator.start({ goal: goal(6), sessionId: "s1" });
  await waitFor(async () => (await store.readRun(run.id))?.lastSeq === 1, "the first event");
  await orchestrator.stop(run.id);
  await waitFor(async () => (await store.readRun(run.id))?.status === "stopped", "the stopped status");
  assert.equal((await store.readRun(run.id))?.error, undefined);
  // No cause beyond "user": a person asked for the spending to stop, so the
  // sidecar must not extend the run for a final held-out evaluation.
  assert.deepEqual(sidecar.stops(), [{ cause: "user" }]);
});


test("a fast cost event and succeeded terminal event still settle as budget_exhausted and publish no winner", async () => {
  // The race the Windows E2E hit: a stub emits its first cost over budget and
  // immediately finishes before the orchestrator's stop request lands. The
  // terminal event claims `succeeded`; the run must still converge to
  // `budget_exhausted`, publish nothing, and leave no live spending token.
  const sidecar = await startFakeSidecar({
    events: [
      { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
      { baselineScore: 0.5, codeHash: "sha256:seed", nodeIndex: 0, type: "seeded" },
      { codeHash: "sha256:winner", depth: 1, nodeIndex: 1, parentIndex: 0,
        score: 0.7, type: "expanded", valid: true },
      { cents: 14, tokens: 1_460, type: "cost" },
      FINISHED("succeeded", 1),
    ],
  });
  cleanup(() => sidecar.close());
  const tokens = new RunTokenRegistry();
  const published: string[] = [];
  const { orchestrator, store } = await harness(sidecar.url, "evolve-fast-budget-stop", {
    runTokens: tokens,
    publishResult: async ({ winnerCodeHash }) => { published.push(winnerCodeHash); },
  });

  const run = await orchestrator.start({ goal: goal(6, { maxTokens: 1_000 }), sessionId: "s1" });
  await waitFor(async () => (await store.readRun(run.id))?.status === "budget_exhausted", "the budget terminal");
  await waitFor(async () => !orchestrator.isRunning(run.id), "the run to wind down");

  const settled = await store.readRun(run.id);
  assert.equal(settled?.status, "budget_exhausted");
  assert.match(settled?.error ?? "", /token budget reached \(1000\)/);
  assert.deepEqual(published, [], "a budget-stopped run must not publish a winner");
  assert.deepEqual(sidecar.stops(), [{ cause: "budget", reason: "token budget reached (1000)" }]);
  const llm = sidecar.requests()[0]?.llm as { token?: string } | undefined;
  assert.ok(llm?.token, "the run issued a model token");
  assert.equal(tokens.resolve(run.id, llm.token), undefined, "the budget stop revoked model access");
  assert.equal(tokens.size, 0, "no paid token outlived the budget stop");
});

test("a fast budget-stop race whose stop is refused maps the abort to budget_exhausted, not failed", async () => {
  const sidecar = await startFakeSidecar({
    events: [
      { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
      { codeHash: "sha256:winner", depth: 1, nodeIndex: 1, parentIndex: 0,
        score: 0.7, type: "expanded", valid: true },
      { cents: 14, tokens: 1_460, type: "cost" },
      FINISHED("succeeded", 1),
    ],
    // The sidecar already dropped the search and refuses `/stop`; the
    // orchestrator aborts the stream rather than waiting on it.
    stopStatus: 404,
  });
  cleanup(() => sidecar.close());
  const tokens = new RunTokenRegistry();
  const published: string[] = [];
  const { orchestrator, store } = await harness(sidecar.url, "evolve-fast-budget-refused", {
    runTokens: tokens,
    publishResult: async ({ winnerCodeHash }) => { published.push(winnerCodeHash); },
  });

  const run = await orchestrator.start({ goal: goal(6, { maxTokens: 1_000 }), sessionId: "s1" });
  await waitFor(async () => (await store.readRun(run.id))?.status === "budget_exhausted", "the budget terminal");
  await waitFor(async () => !orchestrator.isRunning(run.id), "the run to wind down");

  const settled = await store.readRun(run.id);
  assert.equal(settled?.status, "budget_exhausted");
  assert.match(settled?.error ?? "", /token budget reached \(1000\)/);
  assert.doesNotMatch(settled?.error ?? "", /aborted/i);
  assert.deepEqual(published, [], "an aborted budget stop must not publish a winner");
  assert.deepEqual(sidecar.stops(), [{ cause: "budget", reason: "token budget reached (1000)" }]);
  assert.equal(tokens.size, 0, "the refused stop still revoked model access");
});

test("a budget stop converges within a bounded time when the sidecar never answers /stop", async () => {
  const sidecar = await startFakeSidecar({
    events: [
      { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
      { codeHash: "sha256:winner", depth: 1, nodeIndex: 1, parentIndex: 0,
        score: 0.7, type: "expanded", valid: true },
      { cents: 14, tokens: 1_460, type: "cost" },
    ],
    holdUntilStop: true,
    stopHangs: true,
  });
  cleanup(() => sidecar.close());
  const tokens = new RunTokenRegistry();
  const published: string[] = [];
  const { orchestrator, store } = await harness(sidecar.url, "evolve-budget-stop-hangs", {
    runTokens: tokens,
    publishResult: async ({ winnerCodeHash }) => { published.push(winnerCodeHash); },
    stopTimeoutMs: 60,
    budgetStopTimeoutMs: 1_000,
  });

  const started = Date.now();
  const run = await orchestrator.start({ goal: goal(6, { maxTokens: 1_000 }), sessionId: "s1" });
  await waitFor(async () => (await store.readRun(run.id))?.status === "budget_exhausted", "the budget terminal");
  const elapsed = Date.now() - started;
  await waitFor(async () => !orchestrator.isRunning(run.id), "the run to wind down");

  const settled = await store.readRun(run.id);
  assert.equal(settled?.status, "budget_exhausted");
  assert.match(settled?.error ?? "", /token budget reached \(1000\)/);
  assert.ok(elapsed < 1_500, `the budget stop waited ${elapsed}ms for a stalled /stop`);
  assert.deepEqual(sidecar.stops(), [{ cause: "budget", reason: "token budget reached (1000)" }]);
  assert.deepEqual(published, [], "a hung budget stop must not publish a winner");
  const llm = sidecar.requests()[0]?.llm as { token?: string } | undefined;
  assert.ok(llm?.token, "the run issued a model token");
  assert.equal(tokens.resolve(run.id, llm.token), undefined, "the stalled stop path revoked model access");
  assert.equal(tokens.size, 0, "no paid token outlived the stalled budget stop");
});

test("a budget stop with no terminal event falls back to budget_exhausted and aborts the stream", async () => {
  const sidecar = await startFakeSidecar({
    events: [
      { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
      { codeHash: "sha256:winner", depth: 1, nodeIndex: 1, parentIndex: 0,
        score: 0.7, type: "expanded", valid: true },
      { cents: 14, tokens: 1_460, type: "cost" },
    ],
    // `/stop` is accepted, but the stream stays open and never emits a
    // terminal event.
    holdOpenAfterStop: true,
  });
  cleanup(() => sidecar.close());
  const tokens = new RunTokenRegistry();
  const published: string[] = [];
  const { orchestrator, store } = await harness(sidecar.url, "evolve-budget-stop-fallback", {
    runTokens: tokens,
    publishResult: async ({ winnerCodeHash }) => { published.push(winnerCodeHash); },
    stopTimeoutMs: 500,
    budgetStopTimeoutMs: 80,
  });

  const run = await orchestrator.start({ goal: goal(6, { maxTokens: 1_000 }), sessionId: "s1" });
  await waitFor(async () => (await store.readRun(run.id))?.status === "budget_exhausted", "the budget fallback");
  await waitFor(async () => !orchestrator.isRunning(run.id), "the run to wind down");
  await waitFor(() => sidecar.disconnected(), "the stream to be aborted");

  const settled = await store.readRun(run.id);
  assert.equal(settled?.status, "budget_exhausted");
  assert.match(settled?.error ?? "", /token budget reached \(1000\)/);
  assert.deepEqual(sidecar.stops(), [{ cause: "budget", reason: "token budget reached (1000)" }]);
  assert.deepEqual(published, [], "the terminal fallback must not publish a winner");
  const llm = sidecar.requests()[0]?.llm as { token?: string } | undefined;
  assert.ok(llm?.token, "the run issued a model token");
  assert.equal(tokens.resolve(run.id, llm.token), undefined, "the terminal fallback revoked model access");
  assert.equal(tokens.size, 0, "no paid token outlived the budget-stop fallback");
});

test("the budget-stop fallback covers dataset shard groups and suite worst-case finalization", () => {
  const suiteWorstCaseMs = (candidateTimeoutSeconds: number) =>
    STOP_TIMEOUT_MS
    + EVOLVE_TEST_GATE_FINALIZATION_EVALUATIONS
      * (candidateTimeoutSeconds * 1000 + EVOLVE_SUITE_EVALUATION_GRACE_MS)
    + BUDGET_STOP_TIMEOUT_MARGIN_MS;

  // No shape (or test-gate shape) keeps the conservative three-evaluation bound.
  for (const candidateTimeoutSeconds of [60, 180, 300]) {
    assert.equal(
      budgetStopDeadlineMs(candidateTimeoutSeconds),
      suiteWorstCaseMs(candidateTimeoutSeconds),
      `candidateTimeoutSeconds=${candidateTimeoutSeconds} must cover the conservative suite hold`,
    );
  }
  assert.ok(budgetStopDeadlineMs(60) >= 295_000, "60s conservative bound must be at least 295s");
  assert.ok(budgetStopDeadlineMs(60) > 135_000, "the previous under-covering 135s formula must fail");
  assert.ok(budgetStopDeadlineMs(180) >= 655_000, "180s conservative bound must be at least 655s");
  assert.ok(budgetStopDeadlineMs(180) > 375_000, "the previous under-covering 375s formula must fail");

  // Dataset scorecards execute one candidate per test-shard group, up to two
  // attempts, each bounded by candidateTimeoutSeconds + 10s dataset grace.
  for (const testShards of [2, 4]) {
    const shape = datasetScorecard(testShards);
    const expected = (candidateTimeoutSeconds: number) =>
      STOP_TIMEOUT_MS
      + EVOLVE_FINALIZATION_ATTEMPTS * testShards
        * (candidateTimeoutSeconds * 1000 + EVOLVE_DATASET_EVALUATION_GRACE_MS)
      + BUDGET_STOP_TIMEOUT_MARGIN_MS;
    for (const candidateTimeoutSeconds of [60, 180]) {
      assert.equal(
        budgetStopDeadlineMs(candidateTimeoutSeconds, shape),
        expected(candidateTimeoutSeconds),
        `${testShards}-shard dataset at ${candidateTimeoutSeconds}s must cover its shard multiplier`,
      );
    }
  }
  assert.ok(
    budgetStopDeadlineMs(180, datasetScorecard(2)) >= 760_000 + STOP_TIMEOUT_MS + BUDGET_STOP_TIMEOUT_MARGIN_MS,
    "2-shard dataset at 180s must cover 2 attempts * 2 shards * 190s + stop + margin",
  );
  assert.ok(
    budgetStopDeadlineMs(180, datasetScorecard(4)) >= 1_520_000 + STOP_TIMEOUT_MS + BUDGET_STOP_TIMEOUT_MARGIN_MS,
    "4-shard dataset at 180s must cover 2 attempts * 4 shards * 190s + stop + margin",
  );
  assert.ok(
    budgetStopDeadlineMs(180, datasetScorecard(4)) > 655_000,
    "the fixed three-evaluation suite bound must fail a 4-shard dataset shape",
  );
  assert.ok(
    budgetStopDeadlineMs(60, datasetScorecard(2)) >= 280_000 + STOP_TIMEOUT_MS + BUDGET_STOP_TIMEOUT_MARGIN_MS,
    "2-shard dataset at 60s must cover 2 attempts * 2 shards * 70s + stop + margin",
  );
  assert.ok(
    budgetStopDeadlineMs(60, datasetScorecard(4)) >= 560_000 + STOP_TIMEOUT_MS + BUDGET_STOP_TIMEOUT_MARGIN_MS,
    "4-shard dataset at 60s must cover 2 attempts * 4 shards * 70s + stop + margin",
  );

  // Multiple dataset criteria sum their test-shard groups.
  const base = datasetScorecard(2);
  const twoCriteria = {
    ...base,
    criteria: [base.criteria[0]!, { ...base.criteria[0]!, id: "f2", name: "f2" }],
  };
  assert.equal(
    budgetStopDeadlineMs(180, twoCriteria),
    STOP_TIMEOUT_MS
      + EVOLVE_FINALIZATION_ATTEMPTS * 4 * (180_000 + EVOLVE_DATASET_EVALUATION_GRACE_MS)
      + BUDGET_STOP_TIMEOUT_MARGIN_MS,
    "dataset criteria groups add up across the scorecard",
  );

  // Test-gate keeps candidate + paired baseline + retry; script keeps two runs.
  const baseScorecard = goal().scorecard;
  const testGateShape = {
    ...baseScorecard,
    criteria: [{
      ...baseScorecard.criteria[0]!,
      measure: {
        caseSplit: { gateGroups: 1, rolloutGroups: 1, testGroups: 1 },
        entrypoint: ["main.py"],
        frozen: ["test.py"],
        kind: "test_gate" as const,
        testCmd: ["pytest"],
      },
    }],
  };
  assert.equal(budgetStopDeadlineMs(60, testGateShape), suiteWorstCaseMs(60));
  const baseMeasure = datasetScorecard(1).criteria[0]!.measure;
  if (baseMeasure.kind !== "dataset_metric") throw new Error("test fixture must be dataset_metric");
  const scriptShape = {
    ...baseScorecard,
    criteria: [{
      ...baseScorecard.criteria[0]!,
      measure: {
        kind: "custom_script" as const,
        scriptCas: "sha256:script",
        split: baseMeasure.split,
        timeoutSeconds: 60,
      },
    }],
  };
  assert.equal(
    budgetStopDeadlineMs(60, scriptShape),
    STOP_TIMEOUT_MS
      + EVOLVE_SCRIPT_FINALIZATION_EVALUATIONS * (60_000 + EVOLVE_SUITE_EVALUATION_GRACE_MS)
      + BUDGET_STOP_TIMEOUT_MARGIN_MS,
    "custom-script cards cover two full evaluator runs",
  );

  assert.ok(
    budgetStopDeadlineMs(1) >= BUDGET_STOP_TIMEOUT_FLOOR_MS,
    "very small candidate timeouts still include the per-evaluation grace and safe floor",
  );
  assert.equal(
    budgetStopDeadlineMs(Number.NaN),
    budgetStopDeadlineMs(60),
    "an invalid timeout falls back to the sidecar's 60s default",
  );
});

test("a budget stop arms the derived deadline and accepts a slow legitimate finalization", async () => {
  const sidecar = await startFakeSidecar({
    events: [
      { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
      { baselineScore: 0.5, codeHash: "sha256:seed", nodeIndex: 0, type: "seeded" },
      { codeHash: "sha256:winner", depth: 1, nodeIndex: 1, parentIndex: 0,
        score: 0.7, type: "expanded", valid: true },
      { cents: 14, tokens: 1_460, type: "cost" },
    ],
    holdUntilStop: true,
    // A healthy finalization that takes long enough to be visible in a test,
    // well inside the derived deadline for candidateTimeoutSeconds=60.
    stopTerminalDelayMs: 250,
  });
  cleanup(() => sidecar.close());
  const tokens = new RunTokenRegistry();
  const published: string[] = [];
  const { orchestrator, store } = await harness(sidecar.url, "evolve-budget-slow-finalization", {
    runTokens: tokens,
    publishResult: async ({ winnerCodeHash }) => { published.push(winnerCodeHash); },
  });

  // Observe the actual timer the orchestrator arms without waiting minutes for
  // it. The fake sidecar's small timers stay untouched.
  const originalSetTimeout = globalThis.setTimeout;
  const armedDelays: number[] = [];
  globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
    const timeout = args[1];
    if (typeof timeout === "number" && timeout >= 60_000) armedDelays.push(timeout);
    return originalSetTimeout(...args);
  }) as typeof setTimeout;
  try {
    // maxSeconds=0 disables the wall-clock timer, isolating the budget-stop
    // deadline as the only long timer this run arms.
    const run = await orchestrator.start({
      goal: goal(6, { maxSeconds: 0, maxTokens: 1_000 }),
      sessionId: "s1",
    });
    await waitFor(async () => (await store.readRun(run.id))?.status === "budget_exhausted", "the delayed terminal");
    await waitFor(async () => !orchestrator.isRunning(run.id), "the run to wind down");

    const settled = await store.readRun(run.id);
    assert.equal(settled?.status, "budget_exhausted");
    assert.equal(settled?.lastSeq, 5, "the delayed search_finished record was still applied");
    assert.equal(settled?.bestNodeIndex, 1);
    assert.equal(sidecar.disconnected(), false, "the healthy finalization was not aborted");
    assert.deepEqual(published, [], "a budget-stopped run still publishes no winner");
    assert.equal(tokens.size, 0, "the budget stop revoked model access");
    const expectedDeadline = budgetStopDeadlineMs(60, goal().scorecard);
    assert.ok(
      expectedDeadline >= 585_000,
      "the default 4-shard dataset scorecard at 60s must derive at least 585s",
    );
    assert.ok(
      armedDelays.includes(expectedDeadline),
      `the orchestrator armed ${JSON.stringify(armedDelays)}, not the derived ${expectedDeadline}ms deadline`,
    );
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
});

test("a user stop accepted before a cost event stays stopped, not budget_exhausted", async () => {
  const sidecar = await startFakeSidecar({
    events: [
      { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
      { cents: 14, tokens: 1_460, type: "cost" },
      FINISHED("stopped", 1),
    ],
    eventDelayMs: 120,
  });
  cleanup(() => sidecar.close());
  const { orchestrator, store } = await harness(sidecar.url, "evolve-user-stop-wins");

  const run = await orchestrator.start({ goal: goal(6, { maxTokens: 1_000 }), sessionId: "s1" });
  await waitFor(async () => (await store.readRun(run.id))?.lastSeq === 1, "the first event");
  assert.equal(await orchestrator.stop(run.id), true);
  await waitFor(async () => (await store.readRun(run.id))?.status === "stopped", "the user stop");
  await waitFor(async () => !orchestrator.isRunning(run.id), "the run to wind down");

  const settled = await store.readRun(run.id);
  assert.equal(settled?.status, "stopped");
  assert.equal(settled?.error, undefined, "a user stop must not carry a budget error");
  assert.deepEqual(sidecar.stops(), [{ cause: "user" }],
    "the cost event after the accepted user stop must not send a second budget stop");
});

test("the sidecar is told what to grade with, not only what the scorecard is called", async () => {
  const sidecar = await startFakeSidecar({ events: [EXPANDED, FINISHED("succeeded", 1)] });
  cleanup(() => sidecar.close());
  const tokens = new RunTokenRegistry();
  const { orchestrator, store } = await harness(sidecar.url, "evolve-spec", {
    apiOrigin: "http://127.0.0.1:4310",
    runTokens: tokens,
  });

  const run = await orchestrator.start({ goal: goal(), sessionId: "s1" });
  await waitFor(async () => (await store.readRun(run.id))?.status === "succeeded", "the run to settle");

  const sent = sidecar.requests()[0]!;
  // The body, not only the hash: grading happens in the sidecar, so that is the
  // side that needs the formulas.
  assert.equal((sent.scorecard as { hash: string }).hash, goal().scorecard.hash);
  assert.equal(sent.statement, goal().statement);
  assert.equal(sent.max_tokens_per_call, goal().budget.maxTokensPerCall);
  assert.equal(sent.candidate_timeout_seconds, goal().budget.candidateTimeoutSeconds);
  assert.equal(sent.workers, goal().budget.workers);
  // The goal pins an engine here; without a pin the algorithm is the engine.
  assert.equal(sent.engine, "stub");
});

test("the model proxy URL the sidecar is handed is absolute", async () => {
  const sidecar = await startFakeSidecar({ events: [EXPANDED, FINISHED("succeeded", 1)] });
  cleanup(() => sidecar.close());
  const { orchestrator, store } = await harness(sidecar.url, "evolve-origin", {
    apiOrigin: "http://127.0.0.1:4310",
    runTokens: new RunTokenRegistry(),
  });

  const run = await orchestrator.start({ goal: goal(), sessionId: "s1" });
  await waitFor(async () => (await store.readRun(run.id))?.status === "succeeded", "the run to settle");

  // A sidecar that had to guess this process's origin would turn every
  // expansion into a failed candidate for a reason that is not about candidates.
  const llm = sidecar.requests()[0]!.llm as { token: string; url: string };
  assert.equal(llm.url, `http://127.0.0.1:4310/internal/evolve-llm/${run.id}/v1/chat/completions`);
  assert.ok(llm.token.length > 0);
  assert.notEqual(llm.token, "");
});

/** A goal that really is measured on data, and a store that really holds it. */
function measuredGoal(): EvolveGoal {
  const base = goal();
  const { engine: _pinned, ...rest } = base;
  return {
    ...rest,
    scorecard: {
      ...base.scorecard,
      criteria: [{
        ...base.scorecard.criteria[0]!,
        measure: {
          datasetCas: [`sha256:${"b".repeat(64)}`], kind: "dataset_metric",
          metric: { direction: "maximize", name: "accuracy" },
          split: {
            gateShards: 2, rolloutShards: 2, seed: 1, shardRows: 2, testShards: 1, trainRows: null,
          },
          target: "y",
        },
      }],
    },
  };
}

function csvCas(rows: number) {
  const lines = ["x,y"];
  for (let index = 0; index < rows; index += 1) lines.push(`${index},${index}`);
  return {
    read: async (hash: string) => {
      if (hash === "b".repeat(64)) return Buffer.from(lines.join("\n") + "\n", "utf-8");
      if (hash === "c".repeat(64)) return Buffer.from("def train_and_predict(a, b): ...", "utf-8");
      throw new Error("ENOENT");
    },
  };
}

test("a measured run is staged before the sidecar is asked to start", async () => {
  const sidecar = await startFakeSidecar({ events: [EXPANDED, FINISHED("succeeded", 1)] });
  cleanup(() => sidecar.close());
  const { orchestrator, store } = await harness(sidecar.url, "evolve-staged", {
    cas: csvCas(40),
  });

  const run = await orchestrator.start({
    goal: { ...measuredGoal(), baselineProgramCas: `sha256:${"c".repeat(64)}` },
    sessionId: "s1",
  });
  await waitFor(async () => (await store.readRun(run.id))?.status === "succeeded", "the run to settle");

  const sent = sidecar.requests()[0]!;
  assert.ok(String(sent.dataset_dir).endsWith("/dataset"), "the staged directory is handed over");
  assert.equal(sent.baseline_code, "def train_and_predict(a, b): ...");
  // No engine pin on this goal, so the algorithm is the engine.
  assert.equal(sent.engine, "puct");

  const manifest = JSON.parse(
    await readFile(resolve(String(sent.dataset_dir), "manifest.json"), "utf-8"),
  ) as { criteria: Record<string, { shards: unknown[] }> };
  assert.equal(manifest.criteria.f1!.shards.length, 5);
});

test("a run whose dataset cannot be staged fails with the reason on the record", async () => {
  const sidecar = await startFakeSidecar({ events: [EXPANDED, FINISHED("succeeded", 1)] });
  cleanup(() => sidecar.close());
  // No CAS: the goal names a dataset this control plane cannot produce.
  const { orchestrator, store } = await harness(sidecar.url, "evolve-unstageable");

  const run = await orchestrator.start({ goal: measuredGoal(), sessionId: "s1" });
  await waitFor(async () => (await store.readRun(run.id))?.status === "failed", "the run to fail");

  assert.match((await store.readRun(run.id))?.error ?? "", /content store/);
  // The sidecar was never asked to start a search it could not measure.
  assert.equal(sidecar.requests().length, 0);
});

test("a run that dies before the sidecar answers still tells its subscribers", async () => {
  const sidecar = await startFakeSidecar({ events: [] });
  cleanup(() => sidecar.close());
  const { orchestrator, store } = await harness(sidecar.url, "evolve-settle");

  const run = await orchestrator.start({ goal: measuredGoal(), sessionId: "s1" });
  // Without this channel an SSE client waits forever for a `search_finished`
  // that no producer will ever emit — the control plane cannot mint one,
  // because sequence numbers belong to the sidecar.
  const settled = await new Promise<string>((resolve_) => {
    orchestrator.subscribe(run.id, () => undefined, (status) => resolve_(status));
  });

  assert.equal(settled, "failed");
  assert.equal((await store.readRun(run.id))?.status, "failed");
});

/** A goal graded by a model rather than measured on data. */
function judgedGoal(): EvolveGoal {
  const base = goal();
  const { engine: _pinned, ...rest } = base;
  return {
    ...rest,
    baselineProgramCas: `sha256:${"c".repeat(64)}`,
    scorecard: {
      ...base.scorecard,
      criteria: [{
        direction: "maximize",
        id: "quality",
        measure: {
          blind: true,
          judgeModelId: "model-judge",
          kind: "llm_judge",
          rubricCas: `sha256:${"e".repeat(64)}`,
          samplesPerCandidate: 1,
          scale: { max: 9, min: 0 },
          split: { gateShards: 4, rolloutShards: 4, seed: 0, shardRows: 1, testShards: 0, trainRows: null },
          varianceThreshold: 0.2,
        },
        name: "quality",
        normalize: { kind: "identity" },
        weight: 1,
      }],
      solvedThreshold: 0.85,
    },
  };
}

test("the search tuning reaches the sidecar, renamed into its options bag", async () => {
  // Five processes stand between the drafting agent's `search` field and the
  // tree that reads it, and every hop is optional-shaped: the goal field, the
  // options bag, the engine's own `options.get`. A value dropped anywhere along
  // the way runs the search under the defaults and reports success, so the
  // question "did the prior help?" comes back answered about a run that never
  // used one. This is the hop that has a name change in it.
  const sidecar = await startFakeSidecar({ events: [EXPANDED, FINISHED("succeeded", 1)] });
  cleanup(() => sidecar.close());
  const { orchestrator, store } = await harness(sidecar.url, "search-tuning", {
    cas: csvCas(40),
  });

  const run = await orchestrator.start({
    goal: {
      ...measuredGoal(),
      baselineProgramCas: `sha256:${"c".repeat(64)}`,
      search: { cPuct: 0.4, priorExponent: 2 },
    },
    sessionId: "s1",
  });
  await waitFor(async () => (await store.readRun(run.id))?.status === "succeeded", "the run to settle");

  const options = sidecar.requests()[0]!.options as Record<string, unknown>;
  assert.deepEqual(options, { c_puct: 0.4, prior_exponent: 2 });
});

test("a prior exponent of zero is sent, not dropped as a default", async () => {
  // `0` and "unset" mean the same thing to the engine, but only one of them is
  // a decision the drafting agent made. Dropping it would make a run that
  // deliberately pinned the upstream default indistinguishable from one that
  // never considered the prior — and the run record is what a re-run is
  // reproduced from.
  const sidecar = await startFakeSidecar({ events: [EXPANDED, FINISHED("succeeded", 1)] });
  cleanup(() => sidecar.close());
  const { orchestrator, store } = await harness(sidecar.url, "prior-zero", {
    cas: csvCas(40),
  });

  const run = await orchestrator.start({
    goal: {
      ...measuredGoal(),
      baselineProgramCas: `sha256:${"c".repeat(64)}`,
      search: { priorExponent: 0 },
    },
    sessionId: "s1",
  });
  await waitFor(async () => (await store.readRun(run.id))?.status === "succeeded", "the run to settle");

  assert.deepEqual(sidecar.requests()[0]!.options, { prior_exponent: 0 });
});

test("a judged run is sent a rubric and its own model token, and no dataset", async () => {
  const sidecar = await startFakeSidecar({ events: [EXPANDED, FINISHED("succeeded", 1)] });
  cleanup(() => sidecar.close());
  const tokens = new RunTokenRegistry();
  const { orchestrator, store } = await harness(sidecar.url, "evolve-judged", {
    apiOrigin: "http://127.0.0.1:4310",
    cas: {
      read: async (hash: string) => {
        if (hash === "e".repeat(64)) return Buffer.from("Is the conclusion up front? 0-9.", "utf-8");
        if (hash === "c".repeat(64)) return Buffer.from("This is the first draft.", "utf-8");
        throw new Error("ENOENT");
      },
    },
    runTokens: tokens,
  });

  const run = await orchestrator.start({ goal: judgedGoal(), sessionId: "s1" });
  // Waits for the run to be wound *down*, not merely recorded as finished. The
  // status lands in the store while the stream is still draining, and the
  // tokens are revoked after that — polling the status and then asserting the
  // revocation is a race that passes locally and fails on a slower box.
  // `isRunning` goes false as the last act of the teardown, so it is the one
  // signal that means everything below has already happened.
  await waitFor(async () => !orchestrator.isRunning(run.id), "the run to wind down");
  assert.equal((await store.readRun(run.id))?.status, "succeeded");

  const sent = sidecar.requests()[0]!;
  // Nothing is staged: this mode exists for searches that have no dataset, and
  // demanding one would refuse exactly them.
  assert.equal(sent.dataset_dir, "");
  // The draft is still read — a judged search starts *from* something, and
  // skipping it would hand the search a blank page.
  assert.equal(sent.baseline_code, "This is the first draft.");
  assert.match(String(sent.rubric), /conclusion up front/);

  // Two tokens, because the proxy pins the model to the token — which is what
  // stops a caller choosing what it is billed for. Which model each one buys is
  // the registry's own test; here it matters that they are not the same token.
  const judge = sent.judge as { token: string; url: string };
  const llm = sent.llm as { token: string };
  assert.ok(judge.token);
  assert.notEqual(judge.token, llm.token);
  assert.equal(judge.url, `http://127.0.0.1:4310/internal/evolve-llm/${run.id}/v1/chat/completions`);
  // Both died with the run: a judge token that outlived its search would be a
  // second way to spend the user's money after they stopped watching.
  assert.equal(tokens.resolve(run.id, judge.token), undefined);
  assert.equal(tokens.resolve(run.id, llm.token), undefined);
});

test("a finished run hands its winner to whatever saves results", async () => {
  // Without this the winner never leaves the evolve subsystem: watched an
  // agent finish a search at 0.83, find the workspace still holding the seed,
  // and set out to rebuild the winner from its one-line change summary — a
  // different program, and one that has never been scored.
  const sidecar = await startFakeSidecar({
    events: [
      { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
      { baselineScore: 0.5, codeHash: "sha256:seed", nodeIndex: 0, type: "seeded" },
      { codeHash: "sha256:winner", depth: 1, nodeIndex: 1, parentIndex: 0,
        score: 0.83, type: "expanded", valid: true },
      FINISHED("succeeded", 1),
    ],
  });
  cleanup(() => sidecar.close());

  const published: Array<{ runId: string; winnerCodeHash: string }> = [];
  const { orchestrator, store } = await harness(sidecar.url, "publish-winner", {
    publishResult: async ({ run, winnerCodeHash }) => {
      published.push({ runId: run.id, winnerCodeHash });
    },
  });

  const run = await orchestrator.start({ goal: goal(), sessionId: "s1" });
  await waitFor(async () => (await store.readRun(run.id))?.status === "succeeded", "the run to finish");
  await waitFor(() => published.length > 0, "the winner to be published");

  assert.equal(published.length, 1);
  assert.equal(published[0]!.runId, run.id);
  // The winning node's own source, not the seed's and not the last one tried.
  assert.equal(published[0]!.winnerCodeHash, "sha256:winner");
});

test("nothing is published when the seed won", async () => {
  // Node 0 winning means no candidate beat the starting point. There is no
  // result to save, and saving the seed as its own improvement would be a lie
  // told in version numbers.
  const sidecar = await startFakeSidecar({
    events: [
      { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
      { baselineScore: 0.5, codeHash: "sha256:seed", nodeIndex: 0, type: "seeded" },
      { codeHash: "sha256:worse", depth: 1, nodeIndex: 1, parentIndex: 0,
        score: 0.2, type: "expanded", valid: true },
      FINISHED("succeeded", 0),
    ],
  });
  cleanup(() => sidecar.close());

  const published: string[] = [];
  const { orchestrator, store } = await harness(sidecar.url, "publish-seed-won", {
    publishResult: async ({ winnerCodeHash }) => { published.push(winnerCodeHash); },
  });

  const run = await orchestrator.start({ goal: goal(), sessionId: "s1" });
  await waitFor(async () => (await store.readRun(run.id))?.status === "succeeded", "the run to finish");

  assert.deepEqual(published, []);
});

test("a run that settled stays settled when publishing throws", async () => {
  // The run searched, scored and finished. Reporting that as failed because
  // the artifact store was busy would lose the far more valuable fact.
  const sidecar = await startFakeSidecar({
    events: [
      { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
      { baselineScore: 0.5, nodeIndex: 0, type: "seeded" },
      { codeHash: "sha256:winner", depth: 1, nodeIndex: 1, parentIndex: 0,
        score: 0.83, type: "expanded", valid: true },
      FINISHED("succeeded", 1),
    ],
  });
  cleanup(() => sidecar.close());

  const { orchestrator, store } = await harness(sidecar.url, "publish-throws", {
    publishResult: async () => { throw new Error("artifact store unavailable"); },
  });

  const run = await orchestrator.start({ goal: goal(), sessionId: "s1" });
  await waitFor(async () => (await store.readRun(run.id))?.status === "succeeded", "the run to finish");

  assert.equal((await store.readRun(run.id))!.status, "succeeded");
});

test("an interrupted PUCT run is not told it can resume", async () => {
  // The engine refuses a PUCT resume outright: the tree would have to be
  // rebuilt from the event log first, and without that a new node reuses an
  // index the graph already spent. The banner promised one anyway, so a user
  // who lost fifteen candidates to a control-plane restart went looking for a
  // resume that does not exist.
  const sidecar = await startFakeSidecar({ events: [] });
  cleanup(() => sidecar.close());
  const { orchestrator, store } = await harness(sidecar.url, "adopt-puct");

  const run = await store.createRun({ goal: goal(), sessionId: "s1" });
  await store.patchRun(run.id, { status: "running" });
  await orchestrator.adoptOrphanedRuns();

  const adopted = await store.readRun(run.id);
  assert.equal(adopted?.status, "failed");
  assert.equal(adopted?.failure?.code, "service_restart");
  assert.match(adopted!.error!, /PUCT cannot be resumed/);
  assert.doesNotMatch(adopted!.error!, /it can be resumed/);
});

// Publication skips used to be silent: a search that finished with nothing to
// deliver looked exactly like a delivery bug, and the only symptom was a test
// predicate timing out. Each skip now names its reason in the operational log.
test("a finished search that publishes nothing names its reason in the log", async () => {
  const logDir = temporaryDataDir("publish-seed-won-log");
  cleanup(() => rm(logDir, { force: true, recursive: true }));
  configureApiLogging(logDir);
  const sidecar = await startFakeSidecar({
    events: [
      { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
      { baselineScore: 0.5, codeHash: "sha256:seed", nodeIndex: 0, type: "seeded" },
      { codeHash: "sha256:worse", depth: 1, nodeIndex: 1, parentIndex: 0, score: 0.2, type: "expanded", valid: true },
      FINISHED("succeeded", 0),
    ],
  });
  cleanup(() => sidecar.close());
  const published: string[] = [];
  const { orchestrator, store } = await harness(sidecar.url, "publish-seed-won-log", {
    publishResult: async ({ winnerCodeHash }) => { published.push(winnerCodeHash); },
  });

  const run = await orchestrator.start({ goal: goal(), sessionId: "s1" });
  await waitFor(async () => {
    if ((await store.readRun(run.id))?.status !== "succeeded") return false;
    const log = await readFile(resolve(logDir, "logs", "api.log"), "utf8").catch(() => "");
    return log.includes(`event=evolve_publish_skipped bestNodeIndex=0 reason=seed_won runId=${run.id}`);
  }, "the run and its skipped-publication log line");

  assert.deepEqual(published, []);
  const expected = new RegExp(`event=evolve_publish_skipped bestNodeIndex=0 reason=seed_won runId=${run.id}`);
  const log = await waitForLog(logDir, expected);
  assert.match(log, expected);
});

test("a budget stop logs that nothing was published", async () => {
  const logDir = temporaryDataDir("publish-budget-log");
  cleanup(() => rm(logDir, { force: true, recursive: true }));
  configureApiLogging(logDir);
  const sidecar = await startFakeSidecar({
    events: [
      { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
      { cents: 1, tokens: 5_000, type: "cost" },
    ],
    holdUntilStop: true,
  });
  cleanup(() => sidecar.close());
  const { orchestrator, store } = await harness(sidecar.url, "publish-budget-log", {
    publishResult: async () => { throw new Error("a budget stop must not publish"); },
  });

  const run = await orchestrator.start({ goal: goal(6, { maxTokens: 4_000 }), sessionId: "s1" });
  // Same race as the seed-won test above: the budget gate makes the run
  // terminal BEFORE `finish` awaits publishWinner, and the skip line is
  // written inside that second await. Waiting on the status alone returns in
  // the window where the run is budget_exhausted but the line is not on disk
  // yet — the read below then sees a log without it. Wait for the line this
  // test asserts, not for its precursor. The status is asserted again below,
  // so the original intent (the gate stopped the run) survives.
  const expected = new RegExp(`event=evolve_publish_skipped bestNodeIndex=1 reason=budget_exhausted runId=${run.id}`);
  const log = await waitForLog(logDir, expected);
  assert.match(log, expected);
  assert.equal((await store.readRun(run.id))?.status, "budget_exhausted", "the gate still stopped the run");
});

test("a wall-clock budget of zero or a non-number arms no timer", async () => {
  for (const maxSeconds of [0, Number.NaN]) {
    const sidecar = await startFakeSidecar({
      events: [
        { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
        FINISHED("succeeded", 1),
      ],
    });
    cleanup(() => sidecar.close());
    const { orchestrator, store } = await harness(sidecar.url, `evolve-budget-zero-${maxSeconds}`);

    const run = await orchestrator.start({ goal: goal(2, { maxSeconds }), sessionId: "s1" });
    await waitFor(async () => (await store.readRun(run.id))?.status === "succeeded", "the run to finish");
    assert.deepEqual(sidecar.stops(), [], "a zero or non-number ceiling must not be armed as a gate");
    assert.equal((await store.readRun(run.id))?.error, undefined);
  }
});

test("a subscriber that throws does not stop the run or its settlement", async () => {
  const sidecar = await startFakeSidecar({
    events: [
      { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
      FINISHED("succeeded", 1),
    ],
  });
  cleanup(() => sidecar.close());
  const { orchestrator, store } = await harness(sidecar.url, "evolve-subscriber-throws");

  const run = await orchestrator.start({ goal: goal(2), sessionId: "s1" });
  // A closed SSE socket is the usual reason a subscriber throws; the run must
  // keep publishing and settle rather than fail because a reader went away.
  orchestrator.subscribe(run.id, () => { throw new Error("the browser closed the socket"); });
  await waitFor(async () => (await store.readRun(run.id))?.status === "succeeded", "the run to finish");
  assert.equal((await store.readRun(run.id))?.error, undefined);
});

test("a settlement listener that throws does not fail the settled run", async () => {
  const sidecar = await startFakeSidecar({
    events: [
      { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
      FINISHED("succeeded", 1),
    ],
  });
  cleanup(() => sidecar.close());
  const { orchestrator, store } = await harness(sidecar.url, "evolve-settle-listener-throws");

  const run = await orchestrator.start({ goal: goal(2), sessionId: "s1" });
  orchestrator.subscribe(run.id, () => undefined, () => { throw new Error("consumer is gone"); });
  await waitFor(async () => (await store.readRun(run.id))?.status === "succeeded", "the run to finish");
  assert.equal((await store.readRun(run.id))?.error, undefined,
    "a broken settlement consumer must not rewrite a successful run as failed");
});

test("a second stop returns before asking the sidecar twice", async () => {
  const sidecar = await startFakeSidecar({
    events: [{ algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" }],
    holdUntilStop: true,
  });
  cleanup(() => sidecar.close());
  const { orchestrator, store } = await harness(sidecar.url, "evolve-double-stop");

  const run = await orchestrator.start({ goal: goal(2), sessionId: "s1" });
  const first = await orchestrator.stop(run.id);
  const second = await orchestrator.stop(run.id, { cause: "budget", reason: "a later gate" });
  assert.equal(first, true);
  assert.equal(second, true, "the second stop is acknowledged, not re-sent");
  assert.equal(sidecar.stopIds().filter((id) => id === run.id).length, 1,
    "the sidecar is asked to stop this search once");
  await waitFor(async () => (await store.readRun(run.id))?.status === "stopped", "the run to settle");
});

test("a winner whose source never arrived is not published", async () => {
  // The search names node 1 as the winner but never sent its `expanded`
  // record, so there is no source to save. Publishing an empty result, or
  // re-using the seed's, would hand the caller a program that was never
  // scored as the winner.
  const sidecar = await startFakeSidecar({
    events: [
      { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
      { baselineScore: 0.5, codeHash: "sha256:seed", nodeIndex: 0, type: "seeded" },
      FINISHED("succeeded", 1),
    ],
  });
  cleanup(() => sidecar.close());

  const published: string[] = [];
  const { orchestrator, store } = await harness(sidecar.url, "publish-missing-winner", {
    publishResult: async ({ winnerCodeHash }) => { published.push(winnerCodeHash); },
  });
  const run = await orchestrator.start({ goal: goal(), sessionId: "s1" });
  await waitFor(async () => (await store.readRun(run.id))?.status === "succeeded", "the run to finish");
  assert.deepEqual(published, [], "a winner without its source must not be published");
});

test("when token and cost gates trip together, the token gate is the one recorded", async () => {
  const sidecar = await startFakeSidecar({
    events: [
      { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
      { cents: 9_000, tokens: 9_000, type: "cost" },
    ],
    holdUntilStop: true,
  });
  cleanup(() => sidecar.close());
  const { orchestrator, store } = await harness(sidecar.url, "evolve-gate-priority");

  const run = await orchestrator.start({
    goal: goal(6, { maxTokens: 4_000, maxCostCents: 500 }),
    sessionId: "s1",
  });
  await waitFor(async () => (await store.readRun(run.id))?.status === "budget_exhausted", "the gate");
  const settled = await store.readRun(run.id);
  assert.match(settled?.error ?? "", /token budget reached \(4000\)/,
    "the first gate checked wins, so one event cannot report two reasons");
  assert.deepEqual(sidecar.stops(), [{ cause: "budget", reason: "token budget reached (4000)" }],
    "the sidecar is stopped once, for the gate that fired first");
});

test("a terminal event that still says running is not accepted as success", async () => {
  const sidecar = await startFakeSidecar({
    events: [
      { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
      FINISHED("running", 1),
    ],
  });
  cleanup(() => sidecar.close());
  const { orchestrator, store } = await harness(sidecar.url, "evolve-terminal-running");
  const run = await orchestrator.start({ goal: goal(2), sessionId: "s1" });
  await waitFor(async () => {
    const status = (await store.readRun(run.id))?.status;
    return status !== undefined && !isEvolveRunActive(status);
  }, "the run to settle");
  const settled = await store.readRun(run.id);
  assert.equal(settled?.status, "failed", "a search that ended while reporting 'running' did not succeed");
  assert.match(String(settled?.error ?? ""), /running|stopped|finish/i);
});

test("a judged probe issues its grader token and revokes every token afterwards", async () => {
  const sidecar = await startFakeSidecar({
    probeResponse: { baseline: 0.42, flat: false, label: "after one step", worsened: 0.4 },
  });
  cleanup(() => sidecar.close());
  const tokens = new RunTokenRegistry();
  const issued: Array<{ runId: string; token: string; thinking: Parameters<RunTokenRegistry["issue"]>[3] }> = [];
  const revoked: string[] = [];
  const issue = tokens.issue.bind(tokens);
  const revoke = tokens.revoke.bind(tokens);
  tokens.issue = (...args: Parameters<RunTokenRegistry["issue"]>) => {
    const token = issue(...args);
    issued.push({ runId: args[0], token, thinking: args[3] });
    return token;
  };
  tokens.revoke = (runId: string) => {
    revoked.push(runId);
    revoke(runId);
  };
  const { orchestrator } = await harness(sidecar.url, "evolve-probe-judged-token", {
    cas: { read: async (hash: string) => Buffer.from(hash.includes("e".repeat(64)) ? "Is the conclusion up front? 0-9." : "starting draft", "utf-8") },
    runTokens: tokens,
  });
  const result = await orchestrator.probe(judgedGoal(), "s1");
  assert.deepEqual(result, { baseline: 0.42, flat: false, label: "after one step", worsened: 0.4 });
  assert.equal(issued.length, 1, "the probe must issue exactly one judge token");
  const { runId, token, thinking } = issued[0]!;
  assert.deepEqual(thinking, { thinkingMode: "enabled", thinkingEffort: "low" });
  const [sent] = sidecar.probeRequests();
  assert.ok(sent, "the sidecar must receive the probe");
  assert.equal((sent.judge as { token?: string } | undefined)?.token, token);
  assert.deepEqual(revoked, [runId], "the probe must revoke its own run when it ends");
  assert.equal(tokens.resolve(runId, token), undefined, "the issued judge token must be invalid after the probe");
  assert.equal(tokens.size, 0, "no probe token may outlive the probe");
  assert.match(String(sent.rubric), /conclusion up front/, "the rubric is read from CAS before the probe");
});

test("a probe whose rubric is missing fails cleanly and releases its token", async () => {
  const sidecar = await startFakeSidecar({});
  cleanup(() => sidecar.close());
  const tokens = new RunTokenRegistry();
  const { orchestrator } = await harness(sidecar.url, "evolve-probe-missing-rubric", {
    cas: {
      read: async (hash: string) => {
        if (hash.includes("e".repeat(64))) throw new Error("ENOENT: rubric blob is gone");
        return Buffer.from("starting draft", "utf-8");
      },
    },
    runTokens: tokens,
  });
  const issued: string[] = [];
  const revoked: string[] = [];
  const issue = tokens.issue.bind(tokens);
  const revoke = tokens.revoke.bind(tokens);
  tokens.issue = (...args: Parameters<RunTokenRegistry["issue"]>) => { const t = issue(...args); issued.push(t); return t; };
  tokens.revoke = (runId: string) => { revoked.push(runId); revoke(runId); };

  await assert.rejects(() => orchestrator.probe(judgedGoal(), "s1"), /ENOENT|rubric/i);
  assert.ok(issued.length >= 1, "the probe issues its model token before reading the rubric");
  assert.ok(revoked.length >= 1, "the failed probe still revokes what it issued");
  assert.equal(tokens.size, 0, "a failed probe must not leave a grader token alive");
  assert.equal(sidecar.probeRequests().length, 0, "the sidecar is never asked to probe without a rubric");
});

test("a dataset-backed probe stages its shards and removes the staging directory", async () => {
  const sidecar = await startFakeSidecar({ probeResponse: { baseline: 0.5, flat: false, label: "probe", worsened: null } });
  cleanup(() => sidecar.close());
  const csv = ["y", ...Array.from({ length: 240 }, (_, index) => String(index % 2))].join("\n");
  const { orchestrator, store } = await harness(sidecar.url, "evolve-probe-staging", {
    cas: { read: async () => Buffer.from(csv, "utf-8") },
  });
  const datasetGoal = { ...goal(2), engine: "puct" as const };

  await orchestrator.probe(datasetGoal, "s1");
  const sent = sidecar.probeRequests()[0]!;
  const datasetDir = String(sent.dataset_dir ?? "");
  assert.ok(datasetDir.length > 0, "a dataset-backed probe must hand the sidecar staged shards");
  await assert.rejects(access(datasetDir), "the staged shards must be removed after the probe");
});

// --- M10 phase-6 gap cases ------------------------------------------------

function openEvolveGoal(expansions = 2, budget: Partial<EvolveGoal["budget"]> = {}): EvolveGoal {
  return { ...goal(expansions, budget), algorithm: "openevolve" };
}

test("an OpenEvolve run stops through the sidecar and settles from its terminal event", async () => {
  // G-态-01: stop/budget/adopt used to be exercised only on PUCT.
  const sidecar = await startFakeSidecar({
    events: [
      { algorithm: "openevolve", scorecardHash: "sha256:card", type: "search_started" },
      { baselineScore: 0.4, nodeIndex: 0, type: "seeded" },
      { depth: 1, island: 1, nodeIndex: 1, parentIndex: 0, score: 0.7, type: "expanded", valid: true },
    ],
    holdUntilStop: true,
  });
  cleanup(() => sidecar.close());
  const { orchestrator, store } = await harness(sidecar.url, "openevolve-stop");
  const run = await orchestrator.start({ goal: openEvolveGoal(4), sessionId: "s1" });
  await waitFor(async () => (await store.readRun(run.id))?.status === "running", "the OpenEvolve run to start");
  await orchestrator.stop(run.id);
  await waitFor(async () => (await store.readRun(run.id))?.status === "stopped", "the OpenEvolve run to stop");

  assert.equal(sidecar.requests()[0]!.algorithm, "openevolve");
  assert.equal(sidecar.stops()[0]?.cause, "user");
  const settled = await store.readRun(run.id);
  assert.equal(settled?.status, "stopped");
  const events = await store.readEvents(run.id);
  assert.deepEqual(events.map((record) => record.event.type), ["search_started", "seeded", "expanded", "search_finished"]);
});

test("an OpenEvolve run that exceeds its token budget settles budget_exhausted and stops the sidecar", async () => {
  const sidecar = await startFakeSidecar({
    events: [
      { algorithm: "openevolve", scorecardHash: "sha256:card", type: "search_started" },
      { cents: 1, tokens: 5_000, type: "cost" },
    ],
    holdUntilStop: true,
  });
  cleanup(() => sidecar.close());
  const { orchestrator, store } = await harness(sidecar.url, "openevolve-budget");
  const run = await orchestrator.start({ goal: openEvolveGoal(6, { maxTokens: 4_000 }), sessionId: "s1" });
  await waitFor(async () => (await store.readRun(run.id))?.status === "budget_exhausted", "the OpenEvolve token gate");

  assert.equal(sidecar.requests()[0]!.algorithm, "openevolve");
  assert.deepEqual(sidecar.stops(), [{ cause: "budget", reason: "token budget reached (4000)" }]);
  const settled = await store.readRun(run.id);
  assert.match(settled?.error ?? "", /token budget reached/);
  assert.ok(settled?.lastSeq && settled.lastSeq > 0);
});

test("an OpenEvolve run left running by a previous process is stopped at adopt and keeps its history", async () => {
  const sidecar = await startFakeSidecar({ events: [] });
  cleanup(() => sidecar.close());
  const { orchestrator, store } = await harness(sidecar.url, "openevolve-orphan");
  const run = await store.createRun({ goal: openEvolveGoal(), sessionId: "s1" });
  await store.patchRun(run.id, { status: "running", candidates: 1 });
  await store.appendEvents(run.id, [
    { createdAt: "2026-08-19T00:00:00.000Z", event: { algorithm: "openevolve", scorecardHash: "sha256:card", type: "search_started" }, sequence: 1 },
    { createdAt: "2026-08-19T00:00:01.000Z", event: { baselineScore: 0.4, nodeIndex: 0, type: "seeded" }, sequence: 2 },
    { createdAt: "2026-08-19T00:00:02.000Z", event: { depth: 1, island: 1, nodeIndex: 1, parentIndex: 0, score: 0.7, type: "expanded", valid: true }, sequence: 3 },
  ]);

  assert.equal(await orchestrator.adoptOrphanedRuns(), 1);
  assert.deepEqual(sidecar.stopIds(), [run.id]);
  assert.equal(sidecar.stops()[0]?.cause, "disconnect");
  const settled = await store.readRun(run.id);
  assert.equal(settled?.status, "failed");
  assert.equal(settled?.failure?.code, "service_restart");
  assert.match(settled?.error ?? "", /control plane restarted/);
  assert.equal(settled?.candidates, 1);
  assert.deepEqual((await store.readEvents(run.id)).map((record) => record.sequence), [1, 2, 3]);
});

test("an API restart while the sidecar stays alive stops the orphan and preserves candidates and events", async () => {
  // G-故-01: the #1616 topology — only the control plane restarts; the sidecar
  // still runs the old search. Adoption must stop it and leave history intact.
  const sidecar = await startFakeSidecar({ events: [] });
  cleanup(() => sidecar.close());
  const dir = temporaryDataDir("evolve-api-restart-live-sidecar");
  cleanup(() => rm(dir, { force: true, recursive: true }));
  const candidateSource = "print('cand')\n";
  const { createHash } = await import("node:crypto");
  const candidateHash = `sha256:${createHash("sha256").update(candidateSource, "utf8").digest("hex")}`;
  const firstStore = new EvolutionStore(dir);
  await firstStore.initialize();
  const run = await firstStore.createRun({ goal: goal(), sessionId: "s1" });
  await firstStore.patchRun(run.id, { status: "running", candidates: 1 });
  await firstStore.appendEvents(run.id, [
    { createdAt: "2026-08-19T00:00:00.000Z", event: { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" }, sequence: 1 },
    { createdAt: "2026-08-19T00:00:01.000Z", event: { baselineScore: 0.4, codeHash: "sha256:seed", nodeIndex: 0, type: "seeded" }, sequence: 2 },
    { createdAt: "2026-08-19T00:00:02.000Z", event: { codeHash: candidateHash, depth: 1, nodeIndex: 1, parentIndex: 0, score: 0.7, type: "expanded", valid: true }, sequence: 3 },
  ]);
  const candidates = new CandidateSources(dir);
  assert.equal(await candidates.write(run.id, candidateHash, candidateSource), true);

  // A fresh process: new store and orchestrator over the same data dir.
  const restartedStore = new EvolutionStore(dir);
  const restarted = new EvolveOrchestrator(
    restartedStore,
    new EvolveSidecarClient({ internalToken: "test", url: sidecar.url }),
    null,
  );
  assert.equal(await restarted.adoptOrphanedRuns(), 1);
  assert.deepEqual(sidecar.calls(), ["stop"], "only the surviving search is told to stop; nothing starts again");
  assert.deepEqual(sidecar.stopIds(), [run.id]);
  assert.equal(sidecar.stops()[0]?.cause, "disconnect");

  const settled = await restartedStore.readRun(run.id);
  assert.equal(settled?.status, "failed");
  assert.equal(settled?.failure?.code, "service_restart");
  assert.equal(settled?.candidates, 1);
  assert.deepEqual((await restartedStore.readEvents(run.id)).map((record) => record.sequence), [1, 2, 3]);
  assert.equal(await new CandidateSources(dir).read(run.id, candidateHash), candidateSource,
    "adoption preserves the candidate source bytes");
  assert.equal(await restarted.adoptOrphanedRuns(), 0, "a settled orphan is not stopped twice");
  assert.deepEqual(sidecar.calls(), ["stop"]);
});

test("a succeeded run survives an API restart byte-for-byte and is never driven again", async () => {
  // G-存-01 (API/disk layer; the Windows UI restart is still pending).
  const sidecar = await startFakeSidecar({
    events: [
      { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
      { baselineScore: 0.4, codeHash: "sha256:seed", nodeIndex: 0, type: "seeded" },
      { codeHash: "sha256:winner", depth: 1, nodeIndex: 1, parentIndex: 0, score: 0.83, type: "expanded", valid: true },
      { criteria: { f1: 0.83 }, gateScore: 0.83, nodeIndex: 1, reward: 0.83, type: "evaluated" },
      { accepted: true, nodeIndex: 1, reason: "became the best node", type: "merged" },
      FINISHED("succeeded", 1),
    ],
  });
  cleanup(() => sidecar.close());
  const published: string[] = [];
  const { orchestrator, store, dataDir } = await harness(sidecar.url, "evolve-succeeded-restart", {
    publishResult: async ({ winnerCodeHash }) => { published.push(winnerCodeHash); },
  });
  const run = await orchestrator.start({ goal: goal(), sessionId: "s1" });
  await waitFor(async () => (await store.readRun(run.id))?.status === "succeeded", "the run to succeed");
  await waitFor(() => published.length === 1, "the winner to publish");
  const candidates = new CandidateSources(dataDir);
  assert.equal(await candidates.write(run.id, "sha256:winner", "print('winner')\n"), false);
  const winnerSource = "def solve():\n    return 'winner'\n";
  const { createHash } = await import("node:crypto");
  const hash = `sha256:${createHash("sha256").update(winnerSource, "utf8").digest("hex")}`;
  assert.equal(await candidates.write(run.id, hash, winnerSource), true);

  const beforeRun = await store.readRun(run.id);
  const beforeEvents = await store.readEvents(run.id);
  const beforeSource = await candidates.read(run.id, hash);

  const otherSidecar = await startFakeSidecar({ events: [FINISHED("succeeded", 1)] });
  cleanup(() => otherSidecar.close());
  const restartedStore = new EvolutionStore(dataDir);
  const restarted = new EvolveOrchestrator(
    restartedStore,
    new EvolveSidecarClient({ internalToken: "test", url: otherSidecar.url }),
    null,
    undefined,
    null,
    { publishResult: async ({ winnerCodeHash }) => { published.push(winnerCodeHash); } },
  );
  assert.equal(await restarted.adoptOrphanedRuns(), 0, "a succeeded run is not adopted or restarted");
  assert.equal(otherSidecar.calls().length, 0, "the restarted control plane touches no search");
  assert.deepEqual(await restartedStore.readRun(run.id), beforeRun);
  assert.deepEqual(await restartedStore.readEvents(run.id), beforeEvents);
  assert.equal(await new CandidateSources(dataDir).read(run.id, hash), beforeSource);
  assert.equal(published.length, 1, "a restart does not republish the winner");
});

test("a winner publication failure is logged and does not rewrite the succeeded run", async () => {
  // G-故-04: failed publication must not be silent at the control plane, and
  // must not turn a completed search into a failed one.
  const logDir = temporaryDataDir("publish-failure-log");
  cleanup(() => rm(logDir, { force: true, recursive: true }));
  configureApiLogging(logDir);
  const sidecar = await startFakeSidecar({
    events: [
      { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
      { baselineScore: 0.5, nodeIndex: 0, type: "seeded" },
      { codeHash: "sha256:winner", depth: 1, nodeIndex: 1, parentIndex: 0, score: 0.83, type: "expanded", valid: true },
      FINISHED("succeeded", 1),
    ],
  });
  cleanup(() => sidecar.close());
  const { orchestrator, store } = await harness(sidecar.url, "publish-failure-log", {
    publishResult: async () => { throw new Error("artifact store unavailable"); },
  });
  const run = await orchestrator.start({ goal: goal(), sessionId: "s1" });
  await waitFor(async () => (await store.readRun(run.id))?.status === "succeeded", "the run to finish");
  const log = await waitForLog(logDir, new RegExp(`event=evolve_publish_result_failed .*runId=${run.id}`));
  assert.match(log, /artifact store unavailable/);
  const settled = await store.readRun(run.id);
  assert.equal(settled?.status, "succeeded");
  assert.equal(settled?.failure, undefined);
  assert.equal(settled?.error, undefined);
});

test("a real search where every candidate scores zero keeps the seed as best and publishes nothing", async () => {
  // G-存-02 + G-边-03: zero is a real measurement, lower than the baseline;
  // the seed wins and no misleading winner artifact is published.
  const logDir = temporaryDataDir("publish-zero-seed-won");
  cleanup(() => rm(logDir, { force: true, recursive: true }));
  configureApiLogging(logDir);
  const sidecar = await startFakeSidecar({
    events: [
      { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
      { baselineScore: 0.4, codeHash: "sha256:seed", nodeIndex: 0, type: "seeded" },
      { codeHash: "sha256:zero", depth: 1, nodeIndex: 1, parentIndex: 0, score: 0.0, type: "expanded", valid: true },
      { criteria: { f1: 0.0 }, gateScore: 0.0, nodeIndex: 1, reward: 0.0, type: "evaluated" },
      { accepted: false, nodeIndex: 1, reason: "did not beat the best node", type: "merged" },
      FINISHED("succeeded", 0),
    ],
  });
  cleanup(() => sidecar.close());
  const published: string[] = [];
  const { orchestrator, store } = await harness(sidecar.url, "publish-zero-seed-won", {
    publishResult: async ({ winnerCodeHash }) => { published.push(winnerCodeHash); },
  });
  const run = await orchestrator.start({ goal: goal(), sessionId: "s1" });
  await waitFor(async () => (await store.readRun(run.id))?.status === "succeeded", "the run to finish");
  await waitForLog(logDir, new RegExp(`event=evolve_publish_skipped bestNodeIndex=0 reason=seed_won runId=${run.id}`));
  assert.deepEqual(published, []);
  const settled = await store.readRun(run.id);
  assert.equal(settled?.status, "succeeded");
  assert.equal(settled?.bestNodeIndex, 0);
  const zero = (await store.readEvents(run.id)).find((record) => record.event.type === "expanded" && record.event.nodeIndex === 1);
  assert.equal(zero?.event.type, "expanded");
  if (zero?.event.type === "expanded") {
    assert.equal(zero.event.score, 0);
    assert.equal(zero.event.valid, true);
  }
});

test("the run's worker count reaches the sidecar for a multi-worker search", async () => {
  // G-并-02: the sidecar engine tests cover parallel workers; this pins the
  // control-plane hop so the planned worker count cannot silently collapse to 1.
  const sidecar = await startFakeSidecar({ events: [EXPANDED, FINISHED("succeeded", 1)] });
  cleanup(() => sidecar.close());
  const { orchestrator, store } = await harness(sidecar.url, "multi-worker-request");
  const run = await orchestrator.start({ goal: goal(8, { workers: 2 }), sessionId: "s1" });
  await waitFor(async () => (await store.readRun(run.id))?.status === "succeeded", "the run to settle");
  assert.equal(sidecar.requests()[0]!.workers, 2);
});

test("two sessions run concurrently against one sidecar and stopping one leaves the other intact", async () => {
  // G-并-03 (API/sidecar layer; Windows installation evidence still pending).
  const active = new Map<string, { stopped: boolean }>();
  const requests: Array<Record<string, unknown>> = [];
  const stops: string[] = [];
  const server: Server = createServer(async (request, response) => {
    if (request.method === "POST" && request.url === "/runs") {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as { search_id: string; algorithm?: string };
      requests.push(body as unknown as Record<string, unknown>);
      const state = { stopped: false };
      active.set(body.search_id, state);
      response.writeHead(200, { "content-type": "application/x-ndjson" });
      let sequence = 0;
      const write = (event: unknown) => {
        sequence += 1;
        if (!response.destroyed) {
          response.write(`${JSON.stringify({ createdAt: new Date().toISOString(), event, sequence })}\n`);
        }
      };
      write({ algorithm: body.algorithm ?? "puct", scorecardHash: "sha256:card", type: "search_started" });
      write({ baselineScore: 0.4, nodeIndex: 0, type: "seeded" });
      write({ depth: 1, nodeIndex: 1, parentIndex: 0, score: 0.6, type: "expanded", valid: true });
      const timer = setInterval(() => {
        if (!state.stopped) return;
        clearInterval(timer);
        if (response.destroyed || response.writableEnded) return;
        write({ bestNodeIndex: 1, candidates: 2, status: "stopped", type: "search_finished" });
        response.end();
      }, 5);
      response.on("close", () => clearInterval(timer));
      return;
    }
    const stop = request.url?.match(/^\/runs\/([^/]+)\/stop$/u);
    if (request.method === "POST" && stop) {
      const id = decodeURIComponent(stop[1]!);
      stops.push(id);
      for await (const _chunk of request) { /* drain */ }
      const state = active.get(id);
      if (state) state.stopped = true;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ stopped: Boolean(state) }));
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  cleanup(async () => {
    server.closeAllConnections();
    await new Promise<void>((closed) => server.close(() => closed()));
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const url = `http://127.0.0.1:${port}`;
  const { orchestrator, store } = await harness(url, "concurrent-sessions");

  const runA = await orchestrator.start({ goal: goal(2), sessionId: "sA" });
  const runB = await orchestrator.start({ goal: goal(2), sessionId: "sB" });
  await waitFor(async () => {
    const a = await store.readRun(runA.id);
    const b = await store.readRun(runB.id);
    return a?.status === "running" && b?.status === "running";
  }, "both sessions' searches to run");
  await waitFor(async () =>
    (await store.readEvents(runA.id)).some((record) => record.event.type === "expanded")
    && (await store.readEvents(runB.id)).some((record) => record.event.type === "expanded"),
  "both trees to have an expansion");

  await orchestrator.stop(runA.id);
  await waitFor(async () => (await store.readRun(runA.id))?.status === "stopped", "run A to stop");
  assert.equal((await store.readRun(runB.id))?.status, "running", "stopping A must not stop B");
  assert.deepEqual(stops, [runA.id]);
  assert.deepEqual((await store.readEvents(runA.id)).map((record) => record.event.type),
    ["search_started", "seeded", "expanded", "search_finished"]);
  assert.deepEqual((await store.readEvents(runB.id)).map((record) => record.event.type),
    ["search_started", "seeded", "expanded"]);
  assert.deepEqual((await store.listRuns("sA")).map((run) => run.id), [runA.id]);
  assert.deepEqual((await store.listRuns("sB")).map((run) => run.id), [runB.id]);

  await orchestrator.stop(runB.id);
  await waitFor(async () => (await store.readRun(runB.id))?.status === "stopped", "run B to stop");
  assert.deepEqual(stops, [runA.id, runB.id]);
  assert.equal(requests.length, 2);
});
