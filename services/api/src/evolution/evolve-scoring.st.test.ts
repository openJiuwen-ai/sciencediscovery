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
 * Scoring and lifecycle through the real evolve sidecar.
 *
 * The unit suites drive a fake sidecar that already knows the answers. These
 * cases start the Python engine and a loopback model, so the event log they
 * assert on was produced by the scorer the product ships: a judged search
 * records the number its judge returned, a test-gated search records the pass
 * rate its suite produced, and a search that runs out of budget is the one the
 * control plane tripped. The restart case then reads the same data directory
 * with a fresh store, which is what a control-plane restart looks like.
 */

import { createTest } from "../../../../test/support/tagged/compat.mjs";

const { after, test } = createTest(import.meta.url, {
  tags: ["category:st", "os:linux", "arch:amd64", "arch:arm64", "model:mock"],
});

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { committedWorkspaceSnapshot, VersionStore } from "@sciencediscovery/cas";
import type { EvolveEventRecord, EvolveGoal, EvolveRun } from "@sciencediscovery/schema";

import { RunTokenRegistry } from "./llm-proxy.js";
import { EvolveOrchestrator } from "./orchestrator.js";
import { EvolveSidecarClient } from "./sidecar.js";
import { EvolutionStore } from "./store.js";

const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const cleanups: Array<() => unknown> = [];
after(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });

function temporaryDataDir(name: string): string {
  return resolve(process.cwd(), ".tmp", `${name}-${Date.now()}-${process.pid}`);
}

function digest(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

async function until<T>(read: () => Promise<T | undefined> | T | undefined, label: string, timeout = 120_000): Promise<T> {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() >= end) throw new Error(`timed out waiting for ${label}`);
    await new Promise((done) => setTimeout(done, 50));
  }
}

/** The sidecar's interpreter: an operator can point at a prepared venv, and CI
 *  uses `uv` with the project's locked extras, exactly as the ST lifecycle
 *  case does. */
function sidecarCommand(): { args: string[]; command: string } {
  const override = process.env.SCIENCEDISCOVERY_EVOLVE_PYTHON?.trim();
  const args = ["-m", "uvicorn", "sciencediscovery_evolve.server:app", "--host", "127.0.0.1", "--port", "0"];
  if (override) return { args, command: override };
  return {
    args: ["run", "--frozen", "--project", "services/evolve", "--extra", "test", "--extra", "candidates", "python", ...args],
    command: "uv",
  };
}

async function startSidecar(dataDir: string): Promise<string> {
  const { command, args } = sidecarCommand();
  const child: ChildProcess = spawn(command, args, {
    cwd: repoRoot,
    env: {
      ...process.env,
      PYTHONPATH: resolve(repoRoot, "services/evolve/src"),
      SCIENCE_AGENT_DATA_DIR: dataDir,
      SCIENCE_AGENT_EVOLVE_INTERNAL_TOKEN: "st-internal",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  cleanups.push(() => new Promise<void>((closed) => {
    if (child.exitCode !== null) { closed(); return; }
    child.once("close", () => closed());
    child.kill("SIGTERM");
  }));
  let log = "";
  let url = "";
  const read = (chunk: Buffer) => {
    log = (log + chunk.toString("utf8")).slice(-20_000);
    url ||= /Uvicorn running on (http:\/\/127\.0\.0\.1:\d+)/.exec(log)?.[1] ?? "";
  };
  child.stdout?.on("data", read);
  child.stderr?.on("data", read);
  return until(() => {
    if (child.exitCode !== null) throw new Error(`the evolve sidecar exited before it was ready: ${log.slice(-4000)}`);
    return url || undefined;
  }, "the evolve sidecar", 180_000);
}

/** One loopback model endpoint for both roles.
 *
 *  A judged search writes with one model and grades with another, both through
 *  the proxy URL the control plane hands down. The prompt says which is which:
 *  the judge prompt is the judge domain's own, and only those replies have to
 *  be a number. */
async function startModel(): Promise<{
  close: () => Promise<void>;
  judgePrompts: string[];
  mutationPrompts: string[];
  url: string;
}> {
  const judgePrompts: string[] = [];
  const mutationPrompts: string[] = [];
  const server: Server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw || "{}") as { messages?: Array<{ content?: string }> };
    const prompt = body.messages?.[0]?.content ?? "";
    // A real provider has latency. Without it the engine can finish before the
    // control plane has folded the cost event that trips a budget, which is a
    // race the budget case would read as "the gate never fired".
    await new Promise((done) => setTimeout(done, 80));
    let content = "Improved draft, clearer and shorter.";
    if (prompt.startsWith("Grade the piece of writing below against the rubric.")) {
      judgePrompts.push(prompt);
      // 6 on the criterion's 0..10 scale is 0.6 after normalisation. The value
      // chosen is visible in `rawCriteria`, so the assertion can tell the
      // judge's number from a default or a guess.
      content = "6";
    } else {
      mutationPrompts.push(prompt);
      if (prompt.includes("solver.py")) content = "def solve(case):\n    return case + 1\n";
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      choices: [{ message: { content } }],
      usage: { completion_tokens: 5, prompt_tokens: 10, total_tokens: 15 },
    }));
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    close: () => new Promise<void>((closed) => { server.closeAllConnections(); server.close(() => closed()); }),
    judgePrompts,
    mutationPrompts,
    url: `http://127.0.0.1:${port}`,
  };
}

async function harness(sidecarUrl: string, apiOrigin: string, name: string, options: {
  cas?: { read: (hash: string) => Promise<Buffer> };
  /** Reuse a directory the test already created, so a restart case can open
   *  the same store the previous orchestrator wrote to. */
  dataDir?: string;
  workspacePath?: () => string;
  workspaceVersions?: VersionStore;
} = {}): Promise<{ dataDir: string; orchestrator: EvolveOrchestrator; store: EvolutionStore }> {
  const dataDir = options.dataDir ?? temporaryDataDir(name);
  const store = new EvolutionStore(dataDir);
  await store.initialize();
  if (options.dataDir === undefined) cleanups.push(() => rm(dataDir, { force: true, recursive: true }));
  const orchestrator = new EvolveOrchestrator(
    store,
    new EvolveSidecarClient({ connection: async () => ({ internalToken: "st-internal", url: sidecarUrl }), internalToken: "st-internal", url: sidecarUrl }),
    null,
    async () => ({ available: true, backend: "direct", bwrapPath: "", disableUserns: false, procMode: "proc" }),
    new RunTokenRegistry(),
    {
      apiOrigin,
      ...(options.cas ? { cas: options.cas } : {}),
      ...(options.workspacePath ? { workspacePath: options.workspacePath } : {}),
      ...(options.workspaceVersions ? { workspaceVersions: options.workspaceVersions } : {}),
    },
  );
  return { dataDir, orchestrator, store };
}

async function settle(store: EvolutionStore, runId: string): Promise<EvolveRun> {
  return until(async () => {
    const run = await store.readRun(runId);
    return run && !["pending", "running"].includes(run.status) ? run : undefined;
  }, `run ${runId} to settle`);
}

function scorecard(overrides: Record<string, unknown> = {}): EvolveGoal["scorecard"] {
  return {
    aggregate: "weighted_sum", confirmedAt: "2026-08-19T00:00:00.000Z", confirmedBy: "st",
    constraints: [], hash: "sha256:st-card", solvedThreshold: 0.8,
    criteria: [], ...overrides,
  } as unknown as EvolveGoal["scorecard"];
}

function budget(): EvolveGoal["budget"] {
  return {
    candidateTimeoutSeconds: 30, expansions: 2, maxCostCents: 100,
    maxSeconds: 120, maxTokens: 100_000, maxTokensPerCall: 4_000, workers: 1,
  };
}

/** Test functions covering all five split groups.
 *
 *  The sidecar shards test ids by a hash of `seed:id`, and an empty gate or
 *  rollout group is a run-level refusal rather than a score. Choosing ids
 *  until each group has one is deterministic, so the fixture does not need
 *  dozens of tests and still never leaves a group unscored. */
function testCases(): string[] {
  const groups = 5;
  const covered = new Set<number>();
  const cases: string[] = [];
  for (let index = 0; covered.size < groups; index += 1) {
    const id = `test_solver::test_${index}`;
    const group = createHash("sha256").update(`0:${id}`, "utf8").digest().readUInt32BE(0) % groups;
    covered.add(group);
    cases.push(`def test_${index}():`, `    assert solve(${index}) == ${index + 1}`, "");
  }
  return cases;
}

test("a judged search records the scores the rubric-driven judge returned", { timeout: 300_000 }, async () => {
  const dataDir = await mkdtemp(resolve(tmpdir(), "evolve-st-rubric-"));
  const model = await startModel();
  const sidecar = await startSidecar(dataDir);
  cleanups.push(model.close, () => rm(dataDir, { force: true, recursive: true }));
  const rubric = "Score 0 to 10 for how clearly the draft states its conclusion up front.";
  const baseline = "A first draft that buries the conclusion.";
  const rubricHash = digest(rubric);
  const baselineHash = digest(baseline);

  const { orchestrator, store } = await harness(sidecar, model.url, "evolve-st-rubric-run", {
    cas: {
      read: async (hash) => Buffer.from(hash === rubricHash ? rubric : baseline),
    },
  });
  const goal = {
    algorithm: "puct",
    baselineProgramCas: `sha256:${baselineHash}`,
    budget: budget(),
    engine: "puct",
    frozen: [],
    modelId: "model-writer",
    scorecard: scorecard({
      criteria: [{
        direction: "maximize", id: "clarity", name: "clarity", normalize: { kind: "identity" }, weight: 1,
        measure: {
          blind: true, judgeModelId: "model-judge", kind: "llm_judge", rubricCas: `sha256:${rubricHash}`,
          samplesPerCandidate: 1, scale: { max: 10, min: 0 },
          split: { gateShards: 4, rolloutShards: 4, seed: 0, shardRows: 1, testShards: 0, trainRows: null },
          varianceThreshold: 0.2,
        },
      }],
    }),
    statement: "Make the draft state its conclusion first",
  } as unknown as EvolveGoal;

  const run = await orchestrator.start({ goal, sessionId: "st-rubric" });
  const settled = await settle(store, run.id);
  assert.equal(settled.status, "succeeded", JSON.stringify(settled.error ?? settled));
  const records = await store.readEvents(run.id);
  assert.ok(model.judgePrompts.length > 0, "the judge was asked at least once");
  assert.ok(model.judgePrompts[0]!.includes(rubric), "the judge prompt carries the frozen rubric");
  assert.ok(model.mutationPrompts.length > 0, "the writer model was asked for a candidate");

  // The number in the event log is the judge's, not a default: 8 in raw units
  // is 0.8 after the criterion's normalisation. The seeded baseline is judged
  // too, so the same value appears before any candidate was expanded.
  const judged = (records as EvolveEventRecord[])
    .map((record) => record.event as { rawCriteria?: Record<string, number>; reward?: number; type?: string })
    .filter((event) => event.type === "evaluated" && typeof event.reward === "number");
  assert.ok(judged.length > 0, "the search recorded evaluated candidates");
  for (const event of judged) {
    assert.equal(event.rawCriteria?.clarity, 0.6, "the raw criterion is the judge's own number");
    assert.ok(Math.abs((event.reward ?? 0) - 0.6) < 1e-6, "the recorded reward is the normalised judge score");
  }
});

test("a test-gated search records the pass rate its suite produced", { timeout: 300_000 }, async () => {
  const dataDir = await mkdtemp(resolve(tmpdir(), "evolve-st-test-gate-"));
  const workspace = resolve(dataDir, "workspace");
  await mkdir(workspace, { recursive: true });
  const baseline = "def solve(case):\n    return case\n";
  const fixedFiles = {
    "run_tests.py": [
      "import os, subprocess, sys",
      "report = os.environ['SCIENCE_AGENT_JUNIT_XML']",
      "raise SystemExit(subprocess.call([sys.executable, '-m', 'pytest', '-q', '--junitxml', report, 'test_solver.py']))",
      "",
    ].join("\n"),
    "test_solver.py": [
      "from solver import solve",
      "",
      ...testCases(),
    ].join("\n"),
  };
  for (const [name, content] of Object.entries(fixedFiles)) await writeFile(resolve(workspace, name), content);
  await writeFile(resolve(workspace, "solver.py"), baseline);
  // The committed snapshot is what a real run stages: the live workspace is
  // never what a candidate is scored against.
  const versions = new VersionStore(dataDir);
  await committedWorkspaceSnapshot(versions, workspace);
  const model = await startModel();
  const sidecar = await startSidecar(dataDir);
  cleanups.push(model.close, () => rm(dataDir, { force: true, recursive: true }));
  const baselineHash = digest(baseline);

  const { orchestrator, store } = await harness(sidecar, model.url, "evolve-st-test-gate-run", {
    cas: { read: async () => Buffer.from(baseline) },
    workspacePath: () => workspace,
    workspaceVersions: versions,
  });
  const goal = {
    algorithm: "puct",
    baselineProgramCas: `sha256:${baselineHash}`,
    budget: budget(),
    engine: "puct",
    frozen: Object.keys(fixedFiles),
    modelId: "model-writer",
    scorecard: scorecard({
      criteria: [{
        direction: "maximize", id: "tests", name: "tests", normalize: { kind: "identity" }, weight: 1,
        measure: {
          // Four gate groups is the engine's own minimum. The generated cases
          // cover every group, so neither the gate nor the rollout is scored
          // against an empty selection.
          caseSplit: { gateGroups: 4, rolloutGroups: 1, seed: 0, testGroups: 0 },
          entrypoint: ["solver.py"], frozen: Object.keys(fixedFiles), kind: "test_gate",
          testCmd: ["run_tests.py"],
        },
      }],
    }),
    statement: "Make the solver increment its input",
  } as unknown as EvolveGoal;

  const run = await orchestrator.start({ goal, sessionId: "st-test-gate" });
  const settled = await settle(store, run.id);
  assert.equal(settled.status, "succeeded", JSON.stringify(settled.error ?? settled));
  const records = await store.readEvents(run.id);
  const judged = (records as EvolveEventRecord[])
    .map((record) => record.event as { rawCriteria?: Record<string, number>; reward?: number; type?: string })
    .filter((event) => event.type === "evaluated" && typeof event.rawCriteria?.tests === "number");
  assert.ok(judged.length > 0, "the search recorded evaluated candidates");
  // The candidate the writer produced passes the one frozen test; the pass
  // rate is the suite's, and the baseline's zero is not mistaken for it.
  assert.ok(judged.some((event) => event.rawCriteria?.tests === 1), "a candidate scored a perfect pass rate");
  const seeded = (records as EvolveEventRecord[])
    .map((record) => record.event as { baselineScore?: number; type?: string })
    .find((event) => event.type === "seeded");
  assert.equal(seeded?.baselineScore, 0, "the baseline still fails the suite");
});

test("a budget trip settles the search, and a fresh store adopts what a restart left running", { timeout: 300_000 }, async () => {
  const dataDir = await mkdtemp(resolve(tmpdir(), "evolve-st-budget-"));
  const model = await startModel();
  const sidecar = await startSidecar(dataDir);
  cleanups.push(model.close, () => rm(dataDir, { force: true, recursive: true }));
  const rubric = "Score 0 to 10.";
  const baseline = "A draft.";
  const rubricHash = digest(rubric);
  const baselineHash = digest(baseline);
  const cas = { read: async (hash: string) => Buffer.from(hash === rubricHash ? rubric : baseline) };

  const first = await harness(sidecar, model.url, "evolve-st-budget-run", { cas, dataDir });
  const goal = {
    algorithm: "puct",
    baselineProgramCas: `sha256:${baselineHash}`,
    budget: { ...budget(), expansions: 40, maxCostCents: 0, maxTokens: 1 },
    engine: "puct",
    frozen: [],
    modelId: "model-writer",
    scorecard: scorecard({
      criteria: [{
        direction: "maximize", id: "clarity", name: "clarity", normalize: { kind: "identity" }, weight: 1,
        measure: {
          blind: true, judgeModelId: "model-judge", kind: "llm_judge", rubricCas: `sha256:${rubricHash}`,
          samplesPerCandidate: 1, scale: { max: 10, min: 0 },
          split: { gateShards: 4, rolloutShards: 4, seed: 0, shardRows: 1, testShards: 0, trainRows: null },
          varianceThreshold: 0.2,
        },
      }],
    }),
    statement: "Spend past a one-token budget",
  } as unknown as EvolveGoal;

  const tripped = await first.orchestrator.start({ goal, sessionId: "st-budget" });
  const settled = await settle(first.store, tripped.id);
  assert.equal(settled.status, "budget_exhausted", JSON.stringify(settled.error ?? settled));
  assert.match(String((settled.error as { message?: string } | undefined)?.message ?? settled.error ?? ""), /token budget reached/);

  // The restart: a new store over the same directory sees a run's record as
  // "running" with no process driving it. That is exactly what the previous
  // process left behind, so adoption must settle it rather than leave it live.
  const orphan = await first.store.createRun({
    goal, id: "left-running-by-the-restart", sessionId: "st-restart",
  });
  await first.store.patchRun(orphan.id, { status: "running" });

  const restartedStore = new EvolutionStore(dataDir);
  await restartedStore.initialize();
  const restarted = new EvolveOrchestrator(
    restartedStore,
    new EvolveSidecarClient({ connection: async () => ({ internalToken: "st-internal", url: sidecar }), internalToken: "st-internal", url: sidecar }),
    null,
    async () => ({ available: true, backend: "direct", bwrapPath: "", disableUserns: false, procMode: "proc" }),
    new RunTokenRegistry(),
    { apiOrigin: model.url },
  );
  const beforeAdoption = await restartedStore.readRun(orphan.id);
  assert.equal(beforeAdoption?.status, "running", "the fresh store sees the run the previous process left");
  assert.equal(await restarted.adoptOrphanedRuns(), 1, "the orphaned run is the one adopted");
  const adopted = await restartedStore.readRun(orphan.id);
  assert.equal(adopted?.status, "failed");
  assert.equal(adopted?.failure?.code, "service_restart");
});
