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
 * The `/evolve-design` run lifecycle: start a search, persist what it emits, fan it
 * out to browsers, and make sure every run reaches a terminal state.
 *
 * ```
 * sidecar NDJSON ─▶ store.appendEvents (events.ndjson, watermarked)
 *                └▶ subscribers (SSE)
 *                └▶ run aggregates (candidates / tokens / best / status)
 * ```
 *
 * Two invariants the rest of the feature leans on:
 *
 * * **The log is the source of truth.** Subscribers are a live convenience; a
 *   browser that reconnects replays from disk and misses nothing. The graph
 *   mirror (a later commit) is a projection of the same records.
 * * **Every run ends.** A sidecar that dies mid-stream, an API restart, or a
 *   client that walks away must all leave the run in a terminal status —
 *   otherwise the workspace card shows a spinner forever and `--resume` cannot
 *   tell "interrupted" from "in flight".
 * * **Sequence numbers belong to the producer.** The API never injects an event
 *   of its own into the stream: the sidecar assigns the numbers, and a locally
 *   minted `lastSeq + 1` would be dropped as a replay when the sidecar's own
 *   next event arrived with that number. Anything the control plane needs to
 *   say about a run (which budget gate tripped, why it failed) goes on the run
 *   record, not into the log.
 */

import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { committedWorkspaceSnapshot, isExternalWorkspaceRoot, materializeWorkspaceSnapshot, type VersionStore } from "@sciencediscovery/cas";

import type { EvolveBudget, EvolveEvent, EvolveEventRecord, EvolveGoal, EvolveRun, EvolveRunFailure, EvolveScorecard } from "@sciencediscovery/schema";
import { isEvolveRunActive } from "@sciencediscovery/schema";

import { apiLog } from "../logging.js";
import { RunnerGrantRegistry } from "./runner-proxy.js";
import type { MemoryGraphSink } from "@sciencediscovery/memory";

import { DatasetStagingError, casHash, needsData, stageDataset, type DatasetSource } from "./dataset.js";
import type { RunTokenRegistry } from "./llm-proxy.js";
import { isolationIssues, persistedGoalIssue } from "./preflight.js";
import { probeEvolveSandbox, toSidecarCapability, type EvolveSandboxCapability } from "./sandbox.js";
import { EvolveSidecarError, STOP_TIMEOUT_MS, type EvolveSidecarClient, type EvolveStopReason } from "./sidecar.js";
import type { EvolutionStore } from "./store.js";

export type EvolveRunSubscriber = (record: EvolveEventRecord) => void;

/**
 * Told that a run is over, without an event to say so.
 *
 * A run can settle before the sidecar ever answers — staging failed, the
 * sidecar refused, the process could not reach it — and then no
 * `search_finished` exists to close a stream on. The control plane cannot
 * invent one: sequence numbers belong to the producer, and a locally minted
 * `lastSeq + 1` is dropped by the watermark as a replay.
 *
 * So this is a second channel that carries no sequence, is never persisted and
 * never reaches `events.ndjson`. A subscriber learns the run is over; the log
 * still holds exactly what the sidecar produced.
 */
export type EvolveRunSettled = (status: EvolveRun["status"]) => void;

/** The network shapes that mean the sidecar is gone rather than refusing a
 *  run: a bare fetch failure, a reset or refused socket, or a DNS/timeout
 *  error buried in `cause`. */
function lostConnection(error: unknown): boolean {
  const codes = new Set([
    "ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND",
    "EPIPE", "ETIMEDOUT", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET",
  ]);
  let current: unknown = error;
  for (let depth = 0; current && depth < 6; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && codes.has(code)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /fetch failed|socket hang up|network error|connection (?:refused|reset)/i.test(message);
}

/** Turn an exception into the structured reason stored on the run. */
function failureFrom(error: unknown): EvolveRunFailure {
  const message = error instanceof Error ? error.message : String(error);
  // `EvolveUnavailableError` comes through the sidecar client's `connection()`
  // when the configured service is not ready or has rejected auth. Match its
  // stable code rather than importing the availability module, which would
  // point the orchestrator back at the composition root.
  if ((error as { code?: unknown } | null)?.code === "EVOLVE_UNAVAILABLE") {
    return { code: "sidecar_unavailable", message };
  }
  if (error instanceof EvolveSidecarError) {
    // The sidecar answered, so this is not a lost connection. Bad credentials
    // and service-side failures are their own category; a 4xx refusal of the
    // run (a bad spec or a stage it could not build) is the run's own failure.
    const unavailable = error.status === 401 || error.status === 403
      || (error.status ?? 0) >= 500;
    return { code: unavailable ? "sidecar_unavailable" : "search_failed", message };
  }
  return { code: lostConnection(error) ? "sidecar_disconnected" : "search_failed", message };
}

export type RetryEvolveRunResult = { refusedBecause: string } | { run: EvolveRun };

/** Whether this goal is scored by running the project's tests. */
function gatedByTests(goal: EvolveGoal): boolean {
  return (goal.scorecard.criteria ?? []).some(
    (criterion) => criterion.measure.kind === "test_gate",
  );
}

/** The evaluator a scripted scorecard scores with, by hash, or `undefined`.
 *
 *  Its own function rather than a branch inside `judgeSetup`: what the two
 *  modes share is only that some text has to come out of the store, and
 *  merging them would put a judge model into a mode that has none. */
function scriptCas(goal: EvolveGoal): string | undefined {
  for (const criterion of goal.scorecard.criteria ?? []) {
    if (criterion.measure.kind === "custom_script" || criterion.measure.kind === "npu_job") {
      return criterion.measure.scriptCas;
    }
  }
  return undefined;
}

/** The judge model and rubric a scorecard needs, or `undefined` when it grades
 *  by measuring something instead. */
function judgeSetup(goal: EvolveGoal): { judgeModelId: string; rubricCas: string } | undefined {
  for (const criterion of goal.scorecard.criteria ?? []) {
    if (criterion.measure.kind !== "llm_judge") continue;
    return {
      judgeModelId: criterion.measure.judgeModelId,
      rubricCas: criterion.measure.rubricCas,
    };
  }
  return undefined;
}

/** The engine that measures nothing. See `stage`. */

function usesNpu(goal: EvolveGoal): boolean {
  return (goal.scorecard.criteria ?? []).some((criterion) => criterion.measure.kind === "npu_job");
}

/**
 * `goal.search` in the shape the sidecar's engines read: an `options` bag.
 *
 * Renamed on the way across on purpose. `options` is the sidecar's own
 * catch-all — `c_puct`, `islands`, `async_ratio`, whatever an engine happens to
 * want, snake_cased and untyped — while this side keeps a typed field that
 * names only what a proposal may set. Omitted entirely when the goal says
 * nothing, so an unset tuning is upstream's defaults rather than this side's
 * opinion about what they should be.
 */
function searchOptions(goal: EvolveGoal): { options?: Record<string, unknown> } {
  const options: Record<string, unknown> = {};
  if (goal.search?.cPuct !== undefined) options.c_puct = goal.search.cPuct;
  if (goal.search?.priorExponent !== undefined) {
    options.prior_exponent = goal.search.priorExponent;
  }
  return Object.keys(options).length ? { options } : {};
}

function mergedOptions(
  search: Record<string, unknown> | undefined,
  npu: Record<string, unknown> | undefined,
): { options?: Record<string, unknown> } {
  const options = { ...(search ?? {}), ...(npu ?? {}) };
  return Object.keys(options).length ? { options } : {};
}

const STUB_ENGINE = "stub";

/** Minimum budget-stop fallback, even for a run with a tiny candidate timeout. */
export const BUDGET_STOP_TIMEOUT_FLOOR_MS = 30_000;

/** Margin after the sidecar's bounded finalization attempts, `/stop` request,
 *  and terminal-event flush before the orchestrator treats the run as wedged. */
export const BUDGET_STOP_TIMEOUT_MARGIN_MS = 15_000;

/** Worst-case grace the sidecar adds around one dataset-shard candidate
 *  execution: `candidates.py` `_GRACE_SECONDS` adds 10s to the candidate
 *  timeout. */
export const EVOLVE_DATASET_EVALUATION_GRACE_MS = 10_000;

/** Worst-case grace the sidecar adds around one test-gate or script evaluation:
 *  `test_gate_domain.py` and `script_domain.py` add 30s to the candidate
 *  timeout. */
export const EVOLVE_SUITE_EVALUATION_GRACE_MS = 30_000;

/** Both engines allow up to two bounded held-out attempts after a token/cost
 *  budget stop (`puct_engine.py` / `openevolve_engine.py` `_final_held_out`). */
export const EVOLVE_FINALIZATION_ATTEMPTS = 2;

/** Conservative number of full held-out evaluations for a test-gate card:
 *  candidate + paired baseline + one retry. */
export const EVOLVE_TEST_GATE_FINALIZATION_EVALUATIONS = 3;

/** Conservative number of full held-out evaluations for a custom-script card:
 *  the evaluator plus one retry. */
export const EVOLVE_SCRIPT_FINALIZATION_EVALUATIONS = 2;

type BudgetStopShape = Pick<EvolveScorecard, "criteria"> | Pick<EvolveGoal, "scorecard">;

function shapeCriteria(input?: BudgetStopShape): EvolveScorecard["criteria"] {
  if (!input) return [];
  if ("criteria" in input && Array.isArray(input.criteria)) return input.criteria;
  return "scorecard" in input && input.scorecard ? input.scorecard.criteria ?? [] : [];
}

/** How long a budget stop waits for the sidecar's terminal event before the
 *  orchestrator aborts the stream and settles the run itself.
 *
 *  A budget trip must always drive the run to `budget_exhausted`, but it must
 *  not cut off a healthy sidecar's finalization. After a token/cost budget
 *  stop the sidecar may run up to two bounded held-out attempts; the shape of
 *  the scorecard decides how many sequential executions one attempt can take:
 *
 *  * dataset-backed criteria (`dataset_metric`, except the derived `seconds`
 *    metric) execute one `run_candidate` per test-shard group, each bounded by
 *    `candidateTimeoutSeconds + 10s` grace;
 *  * test-gate cards can score the candidate, its paired baseline and one retry
 *    (three full evaluations), each bounded by `candidateTimeoutSeconds + 30s`;
 *  * custom-script cards run the evaluator plus one retry (two evaluations),
 *    each bounded by `candidateTimeoutSeconds + 30s`.
 *
 *  Mixed/unknown shapes take the most conservative bound. The timer is armed
 *  before awaiting `/stop`, so the deadline also covers the bounded `/stop`
 *  request (`STOP_TIMEOUT_MS`) and a flush margin. This is a backstop for a
 *  wedged sidecar, separate from the `/stop` request timeout itself. */
export function budgetStopDeadlineMs(
  candidateTimeoutSeconds: number,
  shape?: BudgetStopShape,
): number {
  const candidateSeconds = Number.isFinite(candidateTimeoutSeconds) && candidateTimeoutSeconds > 0
    ? candidateTimeoutSeconds
    : 60; // same default the sidecar applies when the field is absent
  const candidateMs = Math.ceil(candidateSeconds * 1000);
  const datasetMs = candidateMs + EVOLVE_DATASET_EVALUATION_GRACE_MS;
  const suiteMs = candidateMs + EVOLVE_SUITE_EVALUATION_GRACE_MS;
  const criteria = shapeCriteria(shape);
  const kinds = new Set(criteria.map((criterion) => criterion.measure.kind));
  const bounds: number[] = [];

  if (kinds.has("dataset_metric")) {
    let groups = 0;
    for (const criterion of criteria) {
      if (criterion.measure.kind !== "dataset_metric") continue;
      if (criterion.measure.metric.name === "seconds") continue;
      const shards = criterion.measure.split.testShards;
      if (Number.isFinite(shards) && shards > 0) groups += Math.floor(shards);
    }
    bounds.push(EVOLVE_FINALIZATION_ATTEMPTS * groups * datasetMs);
  }
  if (kinds.has("test_gate")) {
    bounds.push(EVOLVE_TEST_GATE_FINALIZATION_EVALUATIONS * suiteMs);
  }
  if (kinds.has("custom_script")) {
    bounds.push(EVOLVE_SCRIPT_FINALIZATION_EVALUATIONS * suiteMs);
  }
  if (kinds.has("llm_judge") || kinds.has("npu_job")) {
    // These do not expose a candidate-timeout shard loop to the control plane;
    // keep the conservative full-finalization bound.
    bounds.push(EVOLVE_TEST_GATE_FINALIZATION_EVALUATIONS * suiteMs);
  }
  const windowMs = bounds.length ? Math.max(...bounds) : EVOLVE_TEST_GATE_FINALIZATION_EVALUATIONS * suiteMs;

  return Math.max(
    BUDGET_STOP_TIMEOUT_FLOOR_MS,
    STOP_TIMEOUT_MS + windowMs + BUDGET_STOP_TIMEOUT_MARGIN_MS,
  );
}

export interface EvolveOrchestratorOptions {
  /** Absolute origin the sidecar reaches this process at, for the model proxy.
   *  Sent rather than guessed: the sidecar cannot know how this server was
   *  bound, and a wrong guess turns every expansion into a failed candidate. */
  apiOrigin?: string;
  /** Where datasets and baselines are read from. Without it a run cannot be
   *  staged, which is what a test that only exercises the stub wants. */
  cas?: DatasetSource;
  /** Where a session's project files live. Only a test-gated search needs it,
   *  and only to take one snapshot per run. */
  workspacePath?: (sessionId: string) => string;
  /** Required for Workspace exports; live-file copying is not a fallback. */
  workspaceVersions?: VersionStore;
  /** Pin an engine for every run, overriding the goal. For reproductions. */
  engine?: string;
  /**
   * Save a finished run's result: the seed and the winner, as two versions of
   * one artifact.
   *
   * A candidate is not an artifact — most are refused, and copying every one
   * into content-addressed storage would fill it with programs nobody keeps
   * (see `handleGetCandidate`). The **winner** is the exception, because it is
   * the thing the run exists to produce, and without this it never leaves the
   * evolve subsystem: watched an agent finish a search at 0.83, find the
   * workspace still holding the seed, and set out to reconstruct the winner
   * from its one-line change summary — which yields a different program that
   * has never been scored.
   *
   * Given the winner's hash rather than its source: the orchestrator is the
   * only side that knows which node won, and the candidate store is the only
   * side that can read it.
   */
  publishResult?: (input: { run: EvolveRun; winnerCodeHash: string }) => Promise<void>;
  /** Told whenever a run reaches a terminal status, including boots that
   *  adopt an orphaned run. Used by background watches. */
  onRunSettled?: (runId: string, status: EvolveRun["status"]) => void;
  /** How long a budget-stopped run may wait for the sidecar's terminal event
   *  after `/stop` was accepted before the orchestrator aborts the stream and
   *  settles the run as `budget_exhausted`. Defaults to
   *  `budgetStopDeadlineMs(run.goal.budget.candidateTimeoutSeconds, run.goal.scorecard)`;
   *  tests lower it so a hung sidecar converges quickly. */
  budgetStopTimeoutMs?: number;
}

export interface StartEvolveRunInput {
  goal: EvolveGoal;
  projectId?: string;
  resumedFromRunId?: string;
  /** Set when this run was created by retrying a failed run. */
  retryOfRunId?: string;
  sessionId: string;
}

/** Live searches this process is driving, keyed by run id. */
interface InFlight {
  abort: AbortController;
  /** Which budget gate tripped, when one did. Turns the sidecar's ordinary
   *  "stopped" terminal event into `budget_exhausted`, so the dashboard can say
   *  "you ran out of tokens" rather than "someone pressed stop". */
  budgetGate?: string;
  /** First stop cause accepted for this run. The sidecar keeps the first cause
   *  too, and a user stop must stay authoritative: a cost event read after the
   *  person pressed stop cannot relabel their run as `budget_exhausted`. */
  stopCause?: EvolveStopReason["cause"];
  /** Set once a stop has been requested so a second stop is a no-op. */
  stopping: boolean;
  /** Set when the orchestrator aborted the stream itself because the sidecar
   *  refused/timed out `/stop` or the budget-stop deadline fired. */
  stopAborted?: boolean;
  /** The sidecar's last `level: "error"` log, used as the reason when the run
   *  then reports `failed` without a sentence of its own. */
  lastError?: string;
  /** Cleared when the run settles; a wall-clock gate that fires after the run
   *  is over would stop an unrelated search with the same id. */
  wallClockTimer?: NodeJS.Timeout;
  /** Terminal fallback armed when a budget gate trips; cleared when the run
   *  settles or the stream closes. */
  budgetStopTimer?: NodeJS.Timeout;
}

export class EvolveOrchestrator {
  private readonly store: EvolutionStore;
  private readonly sidecar: EvolveSidecarClient;
  /** Optional: the graph is a projection, so a run works identically with the
   *  feature switched off and no sink handed in. */
  private readonly graph: MemoryGraphSink | null;
  private readonly probeSandbox: () => Promise<EvolveSandboxCapability>;
  /** Optional: without it a run gets no model access, which is what the stub
   *  engine needs and what a test wants by default. */
  private readonly runTokens: RunTokenRegistry | null;
  readonly runnerGrants = new RunnerGrantRegistry();
  private readonly options: EvolveOrchestratorOptions;
  private readonly subscribers = new Map<string, Set<EvolveRunSubscriber>>();
  private readonly settleListeners = new Map<string, Set<EvolveRunSettled>>();
  private readonly inFlight = new Map<string, InFlight>();
  /** Sessions with a retry between its permission check and the new run being
   *  created. The guard exists because the check is asynchronous; without it
   *  two concurrent retries both see "no live search" and both spend. */
  private readonly retriesInFlight = new Set<string>();
  /** Runs whose incomplete spend has already been logged once. Repeating it on
   *  every cost event would bury the one sentence that explains why the token
   *  gate could not bind. */
  private readonly unmeteredLogged = new Set<string>();

  constructor(
    store: EvolutionStore,
    sidecar: EvolveSidecarClient,
    graph: MemoryGraphSink | null = null,
    probeSandbox: () => Promise<EvolveSandboxCapability> = () => probeEvolveSandbox(
      process.env.SCIENCE_AGENT_BWRAP_PATH?.trim() || "bwrap",
    ),
    runTokens: RunTokenRegistry | null = null,
    options: EvolveOrchestratorOptions = {},
  ) {
    this.store = store;
    this.sidecar = sidecar;
    this.graph = graph;
    this.probeSandbox = probeSandbox;
    this.runTokens = runTokens;
    this.options = options;
  }

  /** What the sidecar calls instead of the runner. The runner token never leaves this process. */
  private npuSidecarOptions(
    runId: string, sessionId: string, script: string, timeoutSeconds: number,
  ): Record<string, unknown> {
    if (!script.trim()) throw new Error("an NPU search has no fixed program");
    const token = this.runnerGrants.issue(runId, sessionId, timeoutSeconds);
    return {
      npu: {
        agentId: "evolve",
        execution: { agentId: "evolve", code: script },
        sessionId,
        token,
        transport: "api",
        url: `${this.options.apiOrigin ?? ""}/internal/evolve-runner/${encodeURIComponent(runId)}`,
      },
    };
  }

  /**
   * Take the discrimination probe for a goal that has not been started.
   *
   * Stages exactly what a run would stage and asks the sidecar to score two
   * candidates, so the number the probe produces is the number the search will
   * see. Measuring something else would make the check meaningless.
   */
  async probe(goal: EvolveGoal, sessionId: string): Promise<{
    baseline: number;
    flat: boolean;
    label: string;
    worsened: number | null;
  }> {
    const probeId = `probe-${randomUUID()}`;
    const run = {
      goal, id: probeId, sessionId,
    } as unknown as EvolveRun;
    const engine = this.options.engine ?? goal.engine ?? goal.algorithm;

    const directory = resolve(this.store.runDirectory(probeId), "dataset");
    let staged: { baselineCode?: string; directory?: string; workspaceDir?: string };
    try {
      staged = await this.stage(run, engine, directory);
    } catch (error) {
      throw new DatasetStagingError(error instanceof Error ? error.message : String(error));
    }

    const judged = judgeSetup(goal);
    const scripted = scriptCas(goal);
    const script = scripted ? await this.readRubric(scripted) : "";
    // A judged probe needs a grader, and the grader needs a token — the same
    // one-model-per-token rule the run follows. Revoked in `finally`, because a
    // probe that leaked a token would leave one alive with no run to end it.
    const judgeToken = judged
      ? this.runTokens?.issue(probeId, sessionId, judged.judgeModelId, { thinkingMode: "enabled", thinkingEffort: "low" })
      : undefined;
    try {
      return await this.sidecar.probe({
        algorithm: goal.algorithm,
        ...(staged.baselineCode ? { baselineCode: staged.baselineCode } : {}),
        candidateTimeoutSeconds: goal.budget.candidateTimeoutSeconds,
        ...(staged.directory ? { datasetDir: staged.directory } : {}),
        ...(staged.workspaceDir ? { workspaceDir: staged.workspaceDir } : {}),
        engine,
        expansions: goal.budget.expansions,
        ...(judgeToken
          ? {
            judge: {
              token: judgeToken,
              url: `${this.options.apiOrigin ?? ""}/internal/evolve-llm/${probeId}/v1/chat/completions`,
            },
          }
          : {}),
        maxTokensPerCall: goal.budget.maxTokensPerCall,
        // The probe runs the starting point, and the starting point is what
        // uses these — without them here it fails as "the starting point does not run".
        ...(goal.packages?.length ? { packages: goal.packages } : {}),
        ...(usesNpu(goal) ? { options: this.npuSidecarOptions(probeId, sessionId, script, goal.budget.candidateTimeoutSeconds) } : {}),
        ...(judged ? { rubric: await this.readRubric(judged.rubricCas) } : {}),
        sandbox: toSidecarCapability(await this.sandboxCapability()),
        scorecard: goal.scorecard,
        scorecardHash: goal.scorecard.hash,
        ...(script ? { script } : {}),
        searchId: probeId,
        statement: goal.statement,
        ...(goal.thinking ? { thinking: goal.thinking } : {}),
        ...(goal.thinkingEffort ? { thinkingEffort: goal.thinkingEffort } : {}),
      });
    } finally {
      this.runTokens?.revoke(probeId);
      this.runnerGrants.revoke(probeId);
      // The staged shards were for one question, already answered.
      await rm(this.store.runDirectory(probeId), { force: true, recursive: true })
        .catch(() => undefined);
    }
  }

  /**
   * Materialise this run's dataset and baseline program.
   *
   * Nothing is staged when the goal has no dataset-backed criterion (a
   * stub-engine placeholder), so a run that measures nothing still starts.
   * A staging failure is raised: `drive` turns it into a failed run with the
   * message on the record, which is the only place a user will look.
   */
  private async stage(
    run: EvolveRun,
    engine: string,
    into?: string,
  ): Promise<{ baselineCode?: string; directory?: string; workspaceDir?: string }> {
    const cas = this.options.cas;
    // The one engine this side knows by name, because it is this side's own
    // diagnostic mode: the stub executes nothing and measures nothing, so
    // reading a dataset out of the store and writing a dozen shard directories
    // for it would be waste plus one more thing that can fail.
    if (engine === STUB_ENGINE) return {};

    // The starting point is read whichever mode this is. A judged search has no
    // dataset and needs none, but it still starts *from* something — the draft
    // being rewritten — and skipping it would hand the search a blank page.
    const baselineCode = cas && run.goal.baselineProgramCas
      ? await this.readBaseline(cas, run)
      : undefined;

    // A test-gated search is measured against the project as it was when the
    // run started. Snapshotted rather than pointed at the live workspace: the
    // user editing a file mid-run would silently change what the candidates are
    // being judged by, and every score before and after would be incomparable.
    const workspaceDir = gatedByTests(run.goal)
      ? await this.snapshotWorkspace(run)
      : undefined;

    const needed = (run.goal.scorecard.criteria ?? []).some(needsData);
    if (!needed) {
      return {
        ...(baselineCode ? { baselineCode } : {}),
        ...(workspaceDir ? { workspaceDir } : {}),
      };
    }
    if (!cas) {
      throw new DatasetStagingError(
        "this control plane has no content store configured, so it cannot stage a dataset for this search",
      );
    }

    const directory = into ?? resolve(this.store.runDirectory(run.id), "dataset");
    const staged = await stageDataset({ cas, directory, scorecard: run.goal.scorecard });
    apiLog.info("evolve_dataset_staged", {
      runId: run.id,
      shards: staged.staged.reduce((total, entry) => total + entry.shards, 0),
    });

    return {
      ...(baselineCode ? { baselineCode } : {}),
      ...(workspaceDir ? { workspaceDir } : {}),
      directory,
    };
  }

  /** Export the latest committed project tree, even while a writer is active. */
  private async snapshotWorkspace(run: EvolveRun): Promise<string> {
    const source = this.options.workspacePath?.(run.sessionId);
    const versions = this.options.workspaceVersions;
    if (!source || !versions) {
      throw new DatasetStagingError(
        "test-gated scoring needs the project files, and this control plane cannot reach "
        + "the session's committed workspace snapshots",
      );
    }
    if (await isExternalWorkspaceRoot(versions.dataDir, source)) {
      throw new DatasetStagingError(
        "A test-gated evolve run cannot use a Project whose workspace is a local folder: "
        + "the folder is not versioned. Use a managed Project or a scorecard that does not gate on tests.",
      );
    }
    const destination = resolve(this.store.runDirectory(run.id), "workspace");
    const snapshot = await committedWorkspaceSnapshot(versions, source);
    await materializeWorkspaceSnapshot(versions, snapshot, destination);
    apiLog.info("evolve_workspace_snapshot", { runId: run.id, sourceSnapshotId: snapshot.digest });
    return destination;
  }

  /** The program or draft the search starts from. Missing is a warning, not a
   *  fault: a measured search falls back to the engine's own seed, and saying
   *  so beats a run that silently evolved something the user did not name. */
  private async readBaseline(cas: DatasetSource, run: EvolveRun): Promise<string | undefined> {
    try {
      return (await cas.read(casHash(run.goal.baselineProgramCas))).toString("utf-8");
    } catch {
      apiLog.warn("evolve_baseline_missing", { cas: run.goal.baselineProgramCas, runId: run.id });
      return undefined;
    }
  }

  /** The rubric a judged scorecard grades against, from the store.
   *
   *  Read here rather than sent by reference: the sidecar has no CAS access,
   *  and a rubric is a page of text — smaller than one candidate. */
  private async readRubric(cas: string): Promise<string> {
    const source = this.options.cas;
    if (!source) {
      throw new DatasetStagingError(
        "this control plane has no content store configured, so it cannot fetch the rubric",
      );
    }
    try {
      return (await source.read(casHash(cas))).toString("utf-8");
    } catch {
      throw new DatasetStagingError(`the rubric ${cas} is not in the content store`);
    }
  }

  /** Probed once per process: the answer cannot change without a restart, and
   *  the probe launches a real bubblewrap. */
  private sandboxPromise?: Promise<EvolveSandboxCapability>;

  sandboxCapability(): Promise<EvolveSandboxCapability> {
    this.sandboxPromise ??= this.probeSandbox();
    return this.sandboxPromise;
  }

  /**
   * Mark runs left non-terminal by a previous process as failed.
   *
   * The sidecar's stream died with the old connection, so nothing is going to
   * finish them. Doing this at boot rather than lazily means the workspace card
   * never shows a run that has been "running" since last Tuesday.
   */
  async adoptOrphanedRuns(): Promise<number> {
    const runs = await this.store.listRuns();
    let adopted = 0;
    for (const run of runs) {
      if (!isEvolveRunActive(run.status)) continue;
      // The record is not the work. The sidecar runs in its own process and
      // outlives this one, so the search it is still executing has to be told
      // to stop: settling the record alone left it spending (#1616), and the
      // retry that followed started a second search beside it. A sidecar that
      // does not know the run answers `false`, which is why this is safe to
      // send for every orphan.
      const stopped = await this.sidecar.stop(run.id, {
        cause: "disconnect",
        reason: "the control plane restarted; this search was stopped",
      });
      // `stop` also answers false for a refused or unreachable stop, and the
      // record below is settled either way: "the search is over" is the honest
      // thing to show a reader, but an unconfirmed stop is what a later double
      // spend would be built on, so it has to be visible in the log.
      if (!stopped) apiLog.warn("evolve_stop_not_accepted", { phase: "adopt", runId: run.id });
      // What is actually recoverable, per algorithm. PUCT refuses a resume
      // outright — its tree would have to be rebuilt from the event log first,
      // and without that a new node reuses an index the graph already spent.
      // The banner used to promise "it can be resumed" to every run regardless, so a
      // user who lost fifteen candidates to a restart went looking for a resume
      // that does not exist.
      await this.store.finishRun(run.id, "failed", {
        code: "service_restart",
        message: run.algorithm === "puct"
          ? "the control plane restarted and this search was interrupted. PUCT cannot be "
            + "resumed (the tree cannot be rebuilt from the event log); the candidates it "
            + "already produced can be read, but continuing means starting again with the "
            + "same design"
          : "the control plane restarted and this search was interrupted; it can be resumed",
      });
      this.notifyRunSettled(run.id, "failed");
      adopted += 1;
    }
    if (adopted) apiLog.info("evolve_runs_adopted", { count: adopted });
    return adopted;
  }

  subscribe(runId: string, subscriber: EvolveRunSubscriber, onSettled?: EvolveRunSettled): () => void {
    const existing = this.subscribers.get(runId) ?? new Set<EvolveRunSubscriber>();
    existing.add(subscriber);
    this.subscribers.set(runId, existing);

    const settlers = this.settleListeners.get(runId) ?? new Set<EvolveRunSettled>();
    if (onSettled) {
      settlers.add(onSettled);
      this.settleListeners.set(runId, settlers);
    }
    return () => {
      existing.delete(subscriber);
      if (!existing.size) this.subscribers.delete(runId);
      if (onSettled) settlers.delete(onSettled);
      if (!settlers.size) this.settleListeners.delete(runId);
    };
  }

  isRunning(runId: string): boolean {
    return this.inFlight.has(runId);
  }

  /**
   * Create the run, then drive it in the background.
   *
   * Returns as soon as the record exists so the caller can answer the HTTP
   * request; the browser follows the event stream from there. A failure to even
   * reach the sidecar therefore surfaces as a failed run with a readable error
   * rather than as a 500 on the create call — the run is already a thing the
   * user can see, and hiding its failure inside a status code would lose it.
   */
  async start(input: StartEvolveRunInput): Promise<EvolveRun> {
    const run = await this.store.createRun(input);
    void this.drive(run);
    return run;
  }

  /**
   * Start a fresh run from a failed run's persisted goal.
   *
   * This deliberately does not repeat the design turn or the discrimination
   * probe: both were paid for by the original run, and the goal already froze
   * the scorecard, baseline CAS, budget and model. The one precondition that
   * can have changed under it is whether the machine still provides the
   * isolation the goal relied on, so that is re-checked here. Nothing about
   * the permission decision is delegated to the model.
   */
  async retry(attempt: Pick<EvolveRun, "id" | "sessionId">): Promise<RetryEvolveRunResult> {
    // Claim the session synchronously, before the first await. The route has
    // already read the run, so the session id needs no I/O to check; a second
    // concurrent retry is refused here rather than after both have spent.
    if (this.retriesInFlight.has(attempt.sessionId)) {
      return {
        refusedBecause: "another retry is already starting a search for this session; "
          + "wait for it to appear before retrying again.",
      };
    }
    this.retriesInFlight.add(attempt.sessionId);
    try {
      const run = await this.store.readRun(attempt.id);
      if (!run) throw new Error(`Unknown evolve run: ${attempt.id}`);
      const malformed = persistedGoalIssue(run.goal);
      if (malformed) {
        return { refusedBecause: `Corrupt evolve run record ${run.id}: ${malformed}` };
      }
      if (run.status !== "failed") {
        return { refusedBecause: `Only a failed search can be retried; this one is ${run.status}.` };
      }
      const active = (await this.store.listRuns(run.sessionId))
        .filter((item) => isEvolveRunActive(item.status));
      if (active.length) {
        return {
          refusedBecause: `this session already has a search running: ${active[0]!.id}. `
            + "Wait for it to finish, or stop it, before retrying this one.",
        };
      }
      const isolation = isolationIssues(run.goal, await this.sandboxCapability());
      if (isolation.length) return { refusedBecause: isolation[0]!.message };
      // The run this retry replaces may still be executing over there — a run
      // adopted at boot is failed in the store while the sidecar keeps going —
      // so it is stopped first, or the session ends up with two searches.
      const stopped = await this.sidecar.stop(run.id, {
        cause: "disconnect",
        reason: "a retry replaced this search",
      });
      // The replacement starts regardless — refusing the retry would leave the
      // user with a failed card and no way forward — so an unconfirmed stop is
      // reported instead of swallowed: it is the case where two searches may
      // be running for one session.
      if (!stopped) apiLog.warn("evolve_stop_not_accepted", { phase: "retry", runId: run.id });
      return {
        run: await this.start({
          goal: run.goal,
          ...(run.projectId ? { projectId: run.projectId } : {}),
          retryOfRunId: run.id,
          sessionId: run.sessionId,
        }),
      };
    } finally {
      this.retriesInFlight.delete(attempt.sessionId);
    }
  }

  /** Ask the sidecar to stop; the terminal event still comes over the stream.
   *
   *  `why` defaults to a user stop, which is what every caller that is a person
   *  (or the agent acting for one) means. The budget gates pass their own cause
   *  and the sentence they already record: the sidecar needs both, because a
   *  token budget that ran out is allowed one bounded held-out evaluation of the
   *  candidate it already paid for, and a user stop is not. */
  async stop(runId: string, why: EvolveStopReason = { cause: "user" }): Promise<boolean> {
    const entry = this.inFlight.get(runId);
    if (!entry) return false;
    // First cause wins, matching the sidecar's StopGate. A second stop is
    // acknowledged as a no-op so a user click cannot overwrite the reason a
    // budget gate already recorded (and vice versa).
    if (entry.stopping) return true;
    entry.stopping = true;
    entry.stopCause = why.cause;
    // Stop paid model work immediately, including calls waiting for headers.
    this.runTokens?.revoke(runId);
    const stopped = await this.sidecar.stop(runId, why);
    if (!stopped) {
      // The sidecar does not know this search (it may have just finished, or
      // the process restarted). Abort the stream so the run cannot hang.
      apiLog.warn("evolve_stop_not_accepted", { runId });
      entry.stopAborted = true;
      entry.abort.abort();
    }
    return true;
  }

  private async drive(run: EvolveRun): Promise<void> {
    const abort = new AbortController();
    const entry: InFlight = { abort, stopping: false };
    this.inFlight.set(run.id, entry);
    let sawTerminal = false;
    try {
      await this.store.patchRun(run.id, { startedAt: new Date().toISOString(), status: "running" });
      this.armWallClock(run, entry);
      // Issued here and revoked in `finally`: the token's lifetime is the
      // search's, so a leaked one cannot outlive the thing it was for. The
      // provider key stays in this process and is never part of the spec.
      const llmToken = this.runTokens?.issue(run.id, run.sessionId, run.goal.modelId ?? "", {
        thinkingMode: run.goal.thinking,
        thinkingEffort: run.goal.thinkingEffort,
      });
      // Staged before the stream opens: a search whose dataset cannot be built
      // has nothing to measure, and finding that out at the first expansion
      // costs a model call and tells the user their candidate failed.
      const engine = this.options.engine ?? run.goal.engine ?? run.goal.algorithm;
      const staged = await this.stage(run, engine);
      // A judged scorecard needs its own model, and the proxy pins one model
      // per token — so the grader gets a token of its own, issued for the same
      // run and revoked with it.
      const judged = judgeSetup(run.goal);
      const judgeToken = judged
        ? this.runTokens?.issue(run.id, run.sessionId, judged.judgeModelId, { thinkingMode: "enabled", thinkingEffort: "low" })
        : undefined;
      const rubric = judged ? await this.readRubric(judged.rubricCas) : "";
      const scripted = scriptCas(run.goal);
      const script = scripted ? await this.readRubric(scripted) : "";
      const spec = {
        algorithm: run.goal.algorithm,
        ...(staged.baselineCode ? { baselineCode: staged.baselineCode } : {}),
        candidateTimeoutSeconds: run.goal.budget.candidateTimeoutSeconds,
        ...(staged.directory ? { datasetDir: staged.directory } : {}),
        ...(staged.workspaceDir ? { workspaceDir: staged.workspaceDir } : {}),
        engine,
        expansions: run.goal.budget.expansions,
        ...(llmToken
          ? {
            llm: {
              token: llmToken,
              url: `${this.options.apiOrigin ?? ""}/internal/evolve-llm/${run.id}/v1/chat/completions`,
            },
          }
          : {}),
        ...(judgeToken
          ? {
            judge: {
              token: judgeToken,
              url: `${this.options.apiOrigin ?? ""}/internal/evolve-llm/${run.id}/v1/chat/completions`,
            },
          }
          : {}),
        maxTokensPerCall: run.goal.budget.maxTokensPerCall,
        ...mergedOptions(searchOptions(run.goal).options, usesNpu(run.goal)
          ? this.npuSidecarOptions(run.id, run.sessionId, script, run.goal.budget.candidateTimeoutSeconds)
          : undefined),
        ...(run.goal.packages?.length ? { packages: run.goal.packages } : {}),
        ...(rubric ? { rubric } : {}),
        resumeFromSequence: run.lastSeq,
        ...(script ? { script } : {}),
        sandbox: toSidecarCapability(await this.sandboxCapability()),
        // The body, not only the hash: the sidecar is where grading happens, so
        // it is the side that needs the formulas.
        scorecard: run.goal.scorecard,
        scorecardHash: run.goal.scorecard.hash,
        searchId: run.id,
        statement: run.goal.statement,
        ...(run.goal.thinking ? { thinking: run.goal.thinking } : {}),
        ...(run.goal.thinkingEffort ? { thinkingEffort: run.goal.thinkingEffort } : {}),
        workers: run.goal.budget.workers,
      };
      for await (const record of this.sidecar.stream(spec, abort.signal, (message) => {
        apiLog.warn("evolve_stream_line_skipped", { reason: message, runId: run.id });
      })) {
        const applied = await this.store.appendEvents(run.id, [record]);
        // A record at or below the watermark was already applied; replaying it
        // to subscribers would double-count in every consumer downstream.
        if (!applied.applied.length) continue;
        // Fold into the run record *before* publishing: a client that sees the
        // terminal event and immediately reads the run must not find it still
        // "running". The stream closing is the signal the run has settled.
        const terminal = await this.applyEvent(run.id, record.event);
        this.publish(run.id, record);
        // Only records that got past the watermark are mirrored, so the graph
        // sees exactly what the log holds. Fire-and-forget by construction: the
        // sink buffers, batches and swallows its own failures.
        this.graph?.observeSearchProgress({
          records: [record],
          searchId: run.id,
          sessionId: run.sessionId,
          taskId: searchSubTaskId(run.id),
        });
        if (terminal) sawTerminal = true;
      }
      if (!sawTerminal) {
        // The stream ended without a terminal event: the sidecar died, or was
        // killed mid-run. Either way the run is over and must say so.
        const gate = entry.budgetGate;
        if (gate && entry.stopCause !== "user") await this.finish(run.id, "budget_exhausted", gate);
        else if (entry.stopCause === "user" && entry.stopping) await this.finish(run.id, "stopped");
        else await this.finish(run.id, "failed", {
          code: "sidecar_disconnected",
          message: "the search sidecar disconnected before finishing; no terminal event arrived",
        });
      }
    } catch (error) {
      const gate = entry.budgetGate;
      const budgetWon = gate !== undefined && entry.stopCause !== "user";
      const current = await this.store.readRun(run.id).catch(() => undefined);
      // Whatever ended the loop, the search behind it is no longer being
      // recorded. Abort the connection so the sidecar winds down with nobody
      // reading it.
      abort.abort();
      if (current && !isEvolveRunActive(current.status)) {
        // A terminal event or the budget-stop fallback already settled the
        // run. The abort it caused must not rewrite a settled budget stop as
        // a failure.
      } else if (budgetWon) {
        apiLog.info("evolve_budget_stop_aborted", { gate, runId: run.id });
        await this.finish(run.id, "budget_exhausted", gate).catch((reason: unknown) => {
          apiLog.warn("evolve_run_settle_failed", {
            reason: reason instanceof Error ? reason.message : String(reason),
            runId: run.id,
          });
        });
      } else if (entry.stopCause === "user" && entry.stopAborted) {
        // A person asked for the spending to stop and the sidecar refused or
        // could not be reached, so the abort closes the run as their stop
        // rather than as a generic failure.
        await this.finish(run.id, "stopped").catch((reason: unknown) => {
          apiLog.warn("evolve_run_settle_failed", {
            reason: reason instanceof Error ? reason.message : String(reason),
            runId: run.id,
          });
        });
      } else {
        const failure = failureFrom(error);
        apiLog.warn("evolve_run_failed", { reason: failure.message, runId: run.id });
        await this.finish(run.id, "failed", failure).catch((reason: unknown) => {
          // The run is failed in memory but not on disk. Saying so beats a
          // silent swallow, which is what made a stuck "running" run look like
          // a live one.
          apiLog.warn("evolve_run_settle_failed", {
            reason: reason instanceof Error ? reason.message : String(reason),
            runId: run.id,
          });
        });
      }
    } finally {
      // Revoked before anyone is told the run is over, not after. "Settled"
      // has to mean the tokens are already dead: a subscriber that reacts to
      // the settle — the graph mirror, an HTTP stream closing, a test — would
      // otherwise be looking at a run that is finished and a token that still
      // spends money, and the window is small enough that nothing would ever
      // reproduce the one time it mattered.
      this.runTokens?.revoke(run.id);
      this.runnerGrants.revoke(run.id);
      // Always, and only here: a run that died before the sidecar answered has
      // no `search_finished` to close a stream on, and one that finished
      // normally has already published it.
      this.notifySettled(run.id, (await this.store.readRun(run.id))?.status ?? "failed");
      if (entry.wallClockTimer) clearTimeout(entry.wallClockTimer);
      if (entry.budgetStopTimer) clearTimeout(entry.budgetStopTimer);
      // A run that died without a terminal event still has buffered records.
      this.graph?.flushSearchProgress(run.id);
      this.inFlight.delete(run.id);
      this.unmeteredLogged.delete(run.id);
    }
  }

  /**
   * Trip the run when it has been going for longer than the budget allows.
   *
   * A timer rather than a check per event: a search that hangs emits nothing,
   * and the gate that matters most is exactly the one for a run that stopped
   * producing evidence it is alive.
   */
  private armWallClock(run: EvolveRun, entry: InFlight): void {
    const seconds = run.goal.budget.maxSeconds;
    if (!Number.isFinite(seconds) || seconds <= 0) return;
    entry.wallClockTimer = setTimeout(() => {
      // `wall_clock`, not `budget`: a hard wall-clock ceiling exists to bound wall
      // time, so the sidecar must abort promptly instead of spending more of it on
      // a held-out finalization. Only a token/cost budget that ran out may
      // finalize; conflating the two is what the cause channel is for.
      void this.tripBudget(
        run.id,
        `wall-clock budget reached (${seconds}s)`,
        run.goal.budget.candidateTimeoutSeconds,
        run.goal.scorecard,
        "wall_clock",
      );
    }, seconds * 1000);
  }

  /** Ask the search to wind down and remember why, so the terminal status can
   *  say "budget" rather than "stopped".
   *
   *  `cause` is sent with the stop request because the sidecar branches on it: a
   *  token or cost budget that ran out may still run one bounded held-out
   *  evaluation, a wall-clock limit may not. */
  private async tripBudget(
    runId: string,
    gate: string,
    candidateTimeoutSeconds: number,
    scorecard: EvolveScorecard,
    cause: EvolveStopReason["cause"] = "budget",
  ): Promise<void> {
    const entry = this.inFlight.get(runId);
    if (!entry || entry.budgetGate || entry.stopping) return;
    entry.budgetGate = gate;
    apiLog.info("evolve_budget_exhausted", { cause, gate, runId });
    // Arm the fallback before awaiting `/stop`: a stalled sidecar must not
    // leave the run `running` at the cost watermark. The timer is cleared in
    // `drive`'s finally once the run settles.
    this.armBudgetStopDeadline(runId, entry, candidateTimeoutSeconds, scorecard);
    await this.stop(runId, { cause, reason: gate });
  }

  /** Bound how long a budget-stopped run may wait for a terminal event. */
  private armBudgetStopDeadline(
    runId: string,
    entry: InFlight,
    candidateTimeoutSeconds: number,
    scorecard: EvolveScorecard,
  ): void {
    if (entry.budgetStopTimer) return;
    const timeoutMs = this.options.budgetStopTimeoutMs ?? budgetStopDeadlineMs(candidateTimeoutSeconds, scorecard);
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return;
    entry.budgetStopTimer = setTimeout(() => {
      void this.convergeBudgetStop(runId, entry);
    }, timeoutMs);
  }

  /** Settle a budget-stopped run when the sidecar never sends a terminal
   *  event. Revokes spending and aborts the stream before/with the terminal
   *  write so no further paid work can happen after this bound. */
  private async convergeBudgetStop(runId: string, entry: InFlight): Promise<void> {
    if (this.inFlight.get(runId) !== entry) return;
    const gate = entry.budgetGate;
    if (!gate || entry.stopCause === "user") return;
    const current = await this.store.readRun(runId).catch(() => undefined);
    if (current && !isEvolveRunActive(current.status)) return;
    apiLog.warn("evolve_budget_stop_timeout", { gate, runId });
    this.runTokens?.revoke(runId);
    this.runnerGrants.revoke(runId);
    entry.stopAborted = true;
    try {
      await this.finish(runId, "budget_exhausted", gate);
    } catch (reason) {
      apiLog.warn("evolve_run_settle_failed", {
        reason: reason instanceof Error ? reason.message : String(reason),
        runId,
      });
    } finally {
      entry.abort.abort();
    }
  }

  /** Check the spend gates after a cost event.
   *
   * `usageUnknown` means the reported `tokens` is a lower bound: at least one
   * model call never told us what it cost. Reaching the token cap with that
   * lower bound is still a real overspend and still trips the gate. Falling
   * short of it proves nothing, though — the run cannot claim the budget is
   * untouched — so the expansion and wall-clock budgets remain the backstop
   * for a search whose spend can no longer be measured. The run record keeps
   * the marker, which is what stops every reader from rendering the bound as
   * an exact 0. */
  private async checkSpendBudget(
    runId: string,
    budget: EvolveBudget,
    scorecard: EvolveScorecard,
    tokens: number,
    cents: number,
    usageUnknown = false,
  ): Promise<void> {
    if (budget.maxTokens > 0 && tokens >= budget.maxTokens) {
      await this.tripBudget(
        runId,
        `token budget reached (${budget.maxTokens})`,
        budget.candidateTimeoutSeconds,
        scorecard,
      );
      return;
    }
    if (budget.maxCostCents > 0 && cents >= budget.maxCostCents) {
      await this.tripBudget(
        runId,
        `cost budget reached (${budget.maxCostCents} cents)`,
        budget.candidateTimeoutSeconds,
        scorecard,
      );
    }
    if (usageUnknown) {
      // The lower bound is short of the cap, so the token gate cannot bind:
      // there is no complete total to compare. Said out loud once so a run
      // that ends on its round budget has an account of why the spend gate
      // never fired, rather than looking like a budget that was never reached.
      if (!this.unmeteredLogged.has(runId)) {
        this.unmeteredLogged.add(runId);
        apiLog.info("evolve_spend_unmetered", { maxTokens: budget.maxTokens, runId, tokens });
      }
    }
  }

  /** Fold one event into the run's aggregates. Returns whether it was terminal. */
  private async applyEvent(runId: string, event: EvolveEvent): Promise<boolean> {
    switch (event.type) {
      case "expanded": {
        const run = await this.store.readRun(runId);
        if (run) await this.store.patchRun(runId, { candidates: run.candidates + 1 });
        return false;
      }
      case "cost": {
        // Once a call has gone unreported, later known calls cannot restore the
        // missing spend, so the marker is only ever set — never cleared.
        const before = await this.store.readRun(runId);
        const usageUnknown = event.usageUnknown === true || before?.usageUnknown === true;
        await this.store.patchRun(runId, {
          costCents: event.cents,
          tokens: event.tokens,
          ...(usageUnknown ? { usageUnknown: true as const } : {}),
        });
        const run = await this.store.readRun(runId);
        if (run) {
          await this.checkSpendBudget(
            runId,
            run.goal.budget,
            run.goal.scorecard,
            event.tokens,
            event.cents,
            usageUnknown,
          );
        }
        return false;
      }
      case "log": {
        // The engines put the one actionable sentence about a refusal on a
        // preceding `log` event. Keep it so a `failed` terminal event that
        // carries no sentence of its own is not recorded as "it broke".
        if (event.level === "error") {
          const entry = this.inFlight.get(runId);
          if (entry) entry.lastError = event.message;
        }
        return false;
      }
      case "search_finished": {
        const entry = this.inFlight.get(runId);
        const gate = entry?.budgetGate;
        const budgetWon = gate !== undefined && entry?.stopCause !== "user";
        // The run record has always counted expansions dispatched, and the
        // sidecar now names that same population explicitly as `attempts`.
        // Prefer it at the terminal event: a resumed or replayed stream can
        // have started past some `expanded` records, and a stored run must not
        // keep a count that depends on where this process began folding.
        if (typeof event.attempts === "number") {
          await this.store.patchRun(runId, { candidates: event.attempts });
        }
        // Expansions the provider failed came back as errors: the slots were paid
        // for and produced no candidate. Recorded so the card can say how many,
        // and with the raw reasons for the detail view (#1669).
        if (typeof event.droppedExpansions === "number" && event.droppedExpansions > 0) {
          await this.store.patchRun(runId, {
            droppedExpansions: event.droppedExpansions,
            ...(Array.isArray(event.droppedReasons) ? { droppedReasons: event.droppedReasons } : {}),
          });
        }
        const reported = event.status === "running" || event.status === "pending" ? "failed" : event.status;
        // A budget-tripped run reaches the sidecar as an ordinary stop — or,
        // when the cost event and completion race, as `succeeded`/`failed`
        // because the sidecar had already finished. The control plane is the
        // only side that knows a budget gate fired, so it owns the terminal
        // status. A user stop that was accepted first is not relabelled.
        const status = budgetWon ? "budget_exhausted" : reported;
        // Every expansion lost to the provider is a different failure from a
        // search that ran and found nothing: the card must be able to say which.
        // Attempts, not planned: a budget stop leaves planned slots that were
        // never tried, and counting those as "not dropped" hid a run that lost
        // every call it made. The PUCT engine now sends the slots it actually
        // selected (#1669 review F1/F3/F7).
        const everythingDropped = typeof event.droppedExpansions === "number" && event.droppedExpansions > 0
          && typeof event.attempts === "number" && event.attempts > 0
          && event.droppedExpansions >= event.attempts;
        const providerReason = Array.isArray(event.droppedReasons) && event.droppedReasons.length
          ? String(event.droppedReasons[0])
          : undefined;
        const failure = status === "failed"
          ? {
            code: "search_failed" as const,
            message: (everythingDropped ? providerReason : undefined)
              ?? entry?.lastError
              ?? gate
              ?? (event.stopReason ? `the search stopped: ${event.stopReason}` : "the search failed before finishing"),
          }
          : status === "budget_exhausted"
            ? gate
            : undefined;
        await this.finish(runId, status, failure, event.bestNodeIndex ?? undefined);
        return true;
      }
      default:
        return false;
    }
  }

  private async finish(
    runId: string,
    status: EvolveRun["status"],
    failure?: string | EvolveRunFailure,
    bestNodeIndex?: number,
  ): Promise<void> {
    const entry = this.inFlight.get(runId);
    // A tripped budget gate must never settle as success (and therefore must
    // never publish a winner), even if a terminal event raced ahead of the
    // status mapping above. A user stop accepted first is exempt.
    if (status === "succeeded" && entry?.budgetGate && entry.stopCause !== "user") {
      status = "budget_exhausted";
      failure = entry.budgetGate;
    }
    const current = await this.store.readRun(runId);
    if (current && !isEvolveRunActive(current.status)) return; // already terminal
    if (bestNodeIndex !== undefined) await this.store.patchRun(runId, { bestNodeIndex });
    await this.store.finishRun(runId, status, failure);
    this.notifyRunSettled(runId, status);
    if (status === "succeeded" && bestNodeIndex !== undefined) {
      await this.publishWinner(runId, bestNodeIndex);
    } else {
      // A finished search that publishes nothing is ordinary for a budget stop
      // or a search that named no result node. Name the reason here so a missing
      // artifact is not later diagnosed from a bare, silent predicate timeout.
      apiLog.info("evolve_publish_skipped", {
        bestNodeIndex: bestNodeIndex ?? null,
        reason: status === "succeeded" ? "no_result_node" : status,
        runId,
      });
    }
  }

  /**
   * Hand the winner to whatever saves results, after the run is terminal.
   *
   * Runs last and swallows its own failures: a run that searched, scored and
   * settled did happen, and reporting it as failed because the artifact store
   * was busy would lose the far more valuable fact.
   */
  private async publishWinner(runId: string, bestNodeIndex: number): Promise<void> {
    if (!this.options.publishResult) return;
    try {
      const run = await this.store.readRun(runId);
      if (!run) {
        apiLog.info("evolve_publish_skipped", { bestNodeIndex, reason: "run_read_miss", runId });
        return;
      }
      const records = await this.store.readEvents(runId);
      // The winning node's own source. `seeded` carries one too, and node 0
      // winning means nothing beat the seed — there is no result to save.
      let winnerCodeHash: string | undefined;
      for (const { event } of records) {
        const candidate = event as { codeHash?: string; nodeIndex?: number; type?: string };
        if (candidate.type !== "expanded" || candidate.nodeIndex !== bestNodeIndex) continue;
        winnerCodeHash = candidate.codeHash;
      }
      if (!winnerCodeHash) {
        // Node 0 winning is the seed winning: no candidate improved on it, so
        // there is no result to save and publishing the seed as its own
        // improvement would be a lie. A non-zero winner without its `expanded`
        // record is a different, real miss.
        apiLog.info("evolve_publish_skipped", {
          bestNodeIndex,
          reason: bestNodeIndex === 0 ? "seed_won" : "winner_source_missing",
          runId,
        });
        return;
      }
      await this.options.publishResult({ run, winnerCodeHash });
    } catch (error) {
      apiLog.warn("evolve_publish_result_failed", { reason: String(error), runId });
    }
  }

  /**
   * Tell subscribers the run is over, after the last record has been published.
   *
   * Not folded into `finish`: on the ordinary path `finish` runs *before* the
   * terminal record is published (a client that sees it and immediately reads
   * the run must not find it still "running"), so notifying there would close
   * the socket one event early. Here, in `drive`'s `finally`, everything that
   * was going to be published has been.
   */
  private notifySettled(runId: string, status: EvolveRun["status"]): void {
    for (const listener of this.settleListeners.get(runId) ?? []) {
      try {
        listener(status);
      } catch (error) {
        apiLog.warn("evolve_settle_listener_failed", { reason: String(error), runId });
      }
    }
  }

  /** Terminal-status hook for background watches; it does not affect the
   *  run's lifecycle and a failure to notify must not fail the run. */
  private notifyRunSettled(runId: string, status: EvolveRun["status"]): void {
    try {
      this.options.onRunSettled?.(runId, status);
    } catch (error) {
      apiLog.warn("evolve_run_settled_hook_failed", { reason: String(error), runId });
    }
  }

  private publish(runId: string, record: EvolveEventRecord): void {
    const listeners = this.subscribers.get(runId);
    if (!listeners) return;
    for (const listener of listeners) {
      try {
        listener(record);
      } catch (error) {
        // A broken subscriber (a closed socket, usually) must not take the run
        // down with it.
        apiLog.warn("evolve_subscriber_threw", { reason: error instanceof Error ? error.message : String(error), runId });
      }
    }
  }
}

/**
 * The graph task id this search is mirrored under (a `:ToolCall` node since
 * upstream's Task/ToolCall split; the `subtask:` prefix is the business key).
 *
 * The `subtask:` prefix is not decoration: the sidecar's temporal-chain rebuild
 * selects auto-mirrored task nodes by exactly that prefix, and an id without it
 * would leave the search out of the session's task chain — which is what
 * `trace_provenance` walks when it asks whether the winning artifact can be
 * traced back to the research goal.
 *
 * The algorithm is deliberately not encoded here: it lives on the SearchRun, and
 * putting it in the id would make "resume with a different algorithm" look like
 * a legal state.
 */
export function searchSubTaskId(runId: string): string {
  return `subtask:evolve:${runId}`;
}
