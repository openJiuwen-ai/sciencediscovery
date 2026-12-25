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
 * `/evolve-design` — the goal a search optimises and the events it emits.
 *
 * Two layers, with deliberately different certainty requirements (see
 * docs/evolve-scorecard.md §1): the **goal** is the user's sentence plus what is
 * being evolved and may stay vague, while the **scorecard** is what the search
 * actually maximises and must be executable, repeatable and unmodifiable by the
 * candidates it judges.
 *
 * A single criterion is `criteria.length === 1` — there is no separate
 * "simple metric" path, because two paths diverge immediately on normalisation
 * and freezing.
 */

/** Which search algorithm runs the loop. Not two code paths — one field. */
import type { ModelThinkingEffort, ModelThinkingMode } from "./model-usage.js";

export type EvolveAlgorithm = "puct" | "openevolve" | "cdr";

/**
 * How the design conversation paces its checkpoints.
 *
 * `"confirm"` stops at each checkpoint and waits; `"auto"` does the remaining
 * steps in one pass and starts the search without a reply in between. It is a
 * pacing choice made before the design begins, not a mode of the search: every
 * checkpoint's work still happens, and a blocker it uncovers still stops the
 * run.
 */
export type EvolveCheckpointMode = "auto" | "confirm";

/**
 * The name `"puct"` used to be `"era"`, after the upstream example the port came
 * from. Runs created before the rename carry the old value in their stored
 * goal, so every read path normalises rather than the store being rewritten:
 * a migration would have to touch the run record, its events and the search
 * graph mirror at once, and getting one of the three wrong is a run that opens
 * to an empty panel. Accepting one extra string on read costs nothing and is
 * reversible. `cdr` is a stored algorithm too, and must come back as itself.
 */
export function evolveAlgorithm(raw: unknown): EvolveAlgorithm {
  if (raw === "openevolve" || raw === "cdr") return raw;
  return "puct";
}


/**
 * How the search spends its exploration budget — the two knobs of the PUCT
 * rule, set together because they scale each other.
 *
 * Absent means upstream: `cPuct` 1.0 and a uniform prior. This exists because
 * the two defaults are not neutral for every task, and because the drafting
 * agent knows things about the run that the engine cannot see — how noisy the
 * scoring is, how much budget there is, whether the landscape is flat.
 */
export interface EvolveSearchTuning {
  /**
   * The exploration constant. Exploitation is the candidate's *rank* in
   * `[0, 1]`; this scales `P · √totalVisits / (1 + visits)` against it, which is
   * worth roughly `cPuct / √nodes` at one visit. So it decides among candidates
   * the ranking has left close together and never overturns a clear one.
   */
  cPuct?: number;
  /**
   * How sharply the model's own rating of a direction bends `P(s, a)`.
   *
   * `0` — the default — is upstream: a uniform `1/N` for every node, to the
   * floating-point bit, and the rating is not even asked for. Above zero the
   * mutation prompt gains one line asking the model to end its reply with
   * `PROMISE: <n>` (1–10, how far this *approach* could go after further work),
   * and that number becomes the prior. It rides the reply the search was
   * already paying for, so it costs no extra call.
   *
   * The power is the point rather than a knob for its own sake. Upstream's own
   * arithmetic: with a prior proportional to the rating, a candidate rated 8
   * against a mean of 5.5 gets 1.45x the exploration term and a dead end rated
   * 2 still gets 0.36x. Squared, those become 2.12x and 0.13x — the difference
   * between widening exploration and *aiming* it. `2` is upstream's own
   * non-zero setting.
   *
   * **It cannot move the reported score.** The rating decides where the next
   * attempt starts; the number a run reports comes from the sandbox on held-out
   * shards.
   */
  priorExponent?: number;
}

/** What is being evolved. */
export type EvolveTarget =
  | { kind: "program"; programId: string; entrypoint: string }
  | { kind: "skill_dir"; skillId: string; layout: "claude_skill" }
  | { kind: "agent_dir"; agentId: string; layout: "claude_agent" }
  /**
   * A piece of writing: a prompt, an abstract, a protocol, a plan.
   *
   * Nothing is executed, so there is no entrypoint and no language — the
   * candidate *is* the content. It can only be scored by something that reads
   * it, which in practice means `llm_judge`, and that is the pairing the
   * pre-flight checks enforce.
   */
  | { kind: "text"; contentCas: string; label: string };

/**
 * Three-way split. Two-way splits report an improvement measured on the shards
 * the search optimised against, which is inflated by construction: only
 * `testShards` produces a number that can be quoted outside the run.
 */
export interface EvolveSplit {
  /** `null` = every row. */
  trainRows: number | null;
  /** Shards whose score the search can see. */
  rolloutShards: number;
  /** Shards the acceptance gate reads. Never shown to the search. */
  gateShards: number;
  /** Shards that never take part; reported once, at the end. */
  testShards: number;
  shardRows: number;
  seed: number;
}

export interface EvolveMetric {
  name: string;
  direction: "maximize" | "minimize";
}

/**
 * How one criterion's raw measurement reaches `[0, 1]`.
 *
 * `relative_to_baseline` is `r / (1 + r)` where `r = baseline / x`, for
 * smaller-is-better quantities. Not `clamp(r, 0, 1)`, which is what it used to
 * be: that hits its bound the moment a candidate beats the baseline, so every
 * improvement ties at 1.0 and the baseline itself scores 1.0 — at the default
 * solved threshold the search stops before its first expansion. This map is
 * strictly increasing and never reaches its bound: the baseline sits at 0.5,
 * half the error is 0.667, a tenth is 0.909.
 *
 * The reference is **always the baseline, never the current best** — a drifting
 * reference means yesterday's 0.8 and today's 0.8 are different numbers, which
 * pollutes the acceptance prior and makes a replay of the same candidates score
 * differently.
 */
export type EvolveNormalize =
  | { kind: "identity" }
  | { kind: "reciprocal" }
  | { kind: "relative_to_baseline" }
  | { kind: "clamp"; hi: number; lo: number };

/** How the three-way split maps onto a test suite's case groups. */
export interface EvolveCaseSplit {
  gateGroups: number;
  rolloutGroups: number;
  testGroups: number;
}

/**
 * Where one criterion's number comes from. The four measurement modes of
 * docs/evolve-goal-scoring.md §2.
 */
export type EvolveScoring =
  | {
    /** The dataset, content-addressed. One CSV today; the array is the seam for
     *  a dataset that arrives in parts. */
    datasetCas: string[];
    kind: "dataset_metric";
    metric: EvolveMetric;
    split: EvolveSplit;
    /** Column the candidate must predict. Dropped from the test file it is
     *  given and kept as the truth it is scored against — a candidate that can
     *  read the answer key optimises for reading it. */
    target: string;
  }
  | {
    caseSplit: EvolveCaseSplit;
    entrypoint: string[];
    /** Paths the reflector may not edit *and* the candidate may not rewrite at
     * run time. Both layers are required: without them the shortest path to a
     * high score is to weaken the thing measuring it. */
    frozen: string[];
    kind: "test_gate";
    setupCmd?: string[];
    testCmd: string[];
  }
  /** The evaluator is self-contained: it builds case `i` from the shard index
   *  rather than reading anything, because it runs alone in a scratch directory
   *  with only the candidate for company. Material that genuinely lives in a
   *  file belongs in `dataset_metric`, which owns the splitting too. */
  | { kind: "custom_script"; scriptCas: string; split: EvolveSplit; timeoutSeconds: number }
  /** The fixed program runs on the conversation's selected runner. The candidate is data. */
  | { kind: "npu_job"; scriptCas: string; timeoutSeconds: number }
  | {
    /** Judges never see the candidate's identity, iteration or parent score. */
    blind: true;
    judgeModelId: string;
    kind: "llm_judge";
    rubricCas: string;
    /**
     * Material the candidate must stay faithful to, shown to the judge.
     *
     * Without it a rubric can only reward properties of the text itself, and a
     * candidate can fabricate any of those. Measured on the first real judged
     * run: a rubric asking for "checkable specifics" produced an abstract full
     * of invented benchmarks, model names and percentages, and scored full
     * marks. With the source in front of it the judge can be asked for
     * consistency instead of for specificity.
     */
    sourceCas?: string;
    /** Repetitions per shard. The median of all gradings is the score;
     * dispersion over `varianceThreshold` is undecidable rather than zero. */
    samplesPerCandidate: number;
    scale: { max: number; min: number };
    split: EvolveSplit;
    /** Dispersion of normalized grades. Omitted means range for stored cards. */
    dispersion?: "range" | "stddev";
    /** Maximum range or population standard deviation, selected by dispersion.
     *  An explicit `0` means zero tolerance (all gradings must agree); omitted
     *  or `null` in stored cards defaults to `0.15` in the sidecar. */
    varianceThreshold: number;
  };

export type EvolveScoringKind = EvolveScoring["kind"];

/**
 * A reward at or above this counts as solved, so no proposal is requested.
 * 0.999 is right for a binary scorer and wrong in a way that produces no error
 * for a graded one: an LLM judge rarely reaches it, so every rollout asks the
 * reflector to "fix" an answer that scored 0.95 and the run reports
 * below-threshold as if the reflector were the problem.
 */
export const SOLVED_THRESHOLD_BY_SCORING: Readonly<Record<EvolveScoringKind, number>> = {
  custom_script: 0.999,
  dataset_metric: 0.999,
  npu_job: 0.999,
  llm_judge: 0.85,
  test_gate: 0.999,
};

export interface ScorecardCriterion {
  direction: "maximize" | "minimize";
  id: string;
  measure: EvolveScoring;
  name: string;
  normalize: EvolveNormalize;
  /** Normalised across criteria so the weights sum to 1. */
  weight: number;
}

/**
 * A hard constraint. Violating it refuses the merge — it is not a penalty.
 *
 * Folding a constraint into a weight makes it tradable ("0.3 more F1 is worth
 * being three times slower"), and a constraint that can be traded away is not a
 * constraint. Writing it as "score 0 when violated" is equally wrong: every
 * violating candidate then ties at 0, which flattens the rank ordering the tree
 * exploits and makes "crashed" indistinguishable from "promising but illegal".
 */
export interface ScorecardConstraint {
  criterionId: string;
  id: string;
  name: string;
  op: "<" | "<=" | ">" | ">=";
  value: number | { relativeToBaseline: number };
}

export interface EvolveScorecard {
  /** `weighted_geomean` drags the total to 0 when any criterion is ~0 — the way
   * to say "no weak dimension is acceptable". */
  aggregate: "weighted_geomean" | "weighted_sum";
  constraints: ScorecardConstraint[];
  criteria: ScorecardCriterion[];
  confirmedAt: string;
  confirmedBy: string;
  derivedFrom: { draftRunId: string; statement: string };
  /** Top-level JSON fields a directed search may change. Absent: the search stays free. */
  direction?: { editable: string[] };
  /** L0 freeze key. `--resume` refuses a run whose card hash moved: scores under
   * a different card are not comparable. */
  hash: string;
  schemaVersion: 1;
  solvedThreshold: number;
}

export interface EvolveBudget {
  candidateTimeoutSeconds: number;
  /** Must divide evenly by `workers`: the engine dispatches whole sweeps, so a
   *  remainder silently buys fewer expansions than the user asked for. */
  expansions: number;
  maxCostCents: number;
  /**
   * Ceiling for one mutation call.
   *
   * Modelled explicitly because it is a pre-flight check, not a detail: a
   * reasoning model with thinking left on spends the budget on hidden tokens
   * and returns an empty reply, and an empty reply becomes a failed node —
   * indistinguishable from a candidate that genuinely would not run. This is
   * measured, not assumed: at 16k a real reasoning model spent 16001 output
   * tokens on thinking and returned nothing, six times over. PUCT needs >= 32k;
   * OpenEvolve rewrites the whole genome and needs >= 64k.
   */
  maxTokensPerCall: number;
  maxSeconds: number;
  maxTokens: number;
  /**
   * Concurrent proposals, dispatched in waves of this size — each wave picks
   * its parents from the tree as it stands, so the next wave sees what landed.
   *
   * **Whether it buys anything depends on the provider, and the honest default
   * is 1.** The engine's own arithmetic says it should help: an expansion is
   * ~3 minutes of model call against ~30 seconds of sandboxed measurement, and
   * the model call is I/O bound. But measured end to end against a real
   * provider, four concurrent calls each took 11–20 minutes where one alone
   * took 3, and the wave finished *slower* than running the four in sequence
   * (19.8 minutes against 13). The concurrency limit was upstream, not here.
   *
   * So raise this only against a provider known to serve concurrent requests,
   * and measure rather than assume — the mechanism is real and the benefit is
   * not automatic.
   */
  workers: number;
}

/**
 * What a run on a given model will be budgeted at, read before the user is
 * asked to spend.
 *
 * Present because the agent designs the run and shows the user its shape, and a
 * shape without numbers is a promise nobody can check: the per-call ceiling
 * times the expansion count is what decides whether the search can finish.
 * `thinking.effective` is what the run will *record*, which on an endpoint with
 * no thinking-control field is not what was asked for — the note says so, so
 * the checkpoint cannot claim a setting the run will not have.
 */
export interface EvolveBudgetPlan {
  maxSeconds: number;
  /** The model the run will call, as the user configured it. */
  model: string | null;
  /** Applied by `create_evolve_run`, keyed by algorithm. */
  perCallCeiling: Record<EvolveAlgorithm, number>;
  thinking: {
    effective: ModelThinkingMode;
    effort?: ModelThinkingEffort;
    /** Present only when the requested setting could not be honored. */
    note?: string;
  };
  totalTokenCap: number;
}

/**
 * One evolution run, as the main agent proposes it.
 *
 * Deliberately *not* `EvolveGoal`: a goal names content by hash and carries a
 * frozen scorecard, and neither is something an agent mid-conversation has.
 * What it has is text it just wrote and paths it just read, so this speaks in
 * those terms and the control plane does the storing, the freezing and the
 * hashing. The asymmetry is the point — the agent designs, the server decides
 * what a run *is*.
 */
export interface EvolveRunProposal {
  /** Which search algorithm runs the loop. The user's `/evolve-design` command
   *  may carry `--algorithm openevolve`; the agent reads that and puts it here.
   *  Unset defaults to `"puct"`. */
  algorithm?: EvolveAlgorithm;
  /** Whether the design conversation stops at each checkpoint.
   *
   *  The user's `/evolve-design` command may carry `--no-confirm`; the agent
   *  reads that and puts `"auto"` here. Unset defaults to `"confirm"`, so a
   *  goal written by an older client or typed by hand keeps stopping. The
   *  choice is a pace, not a different search: the scorecard, the probe and
   *  the run itself are identical either way. */
  checkpointMode?: EvolveCheckpointMode;
  /** The user's answer to the no-isolation warning, on Windows.
   *
   *  Set from `/evolve-design --allow-direct`, which the desktop writes only
   *  when the user turned the warning switch on in the setup dialog. The
   *  control plane refuses a run that needs it and does not carry it; a host
   *  with bubblewrap or Seatbelt ignores it. Default false. */
  allowUnisolated?: boolean;
  /** What the search is for, in the user's terms. Shown on the run card. */
  statement: string;
  /** How a candidate gets its number, in plain words — the one line a person
   *  reads before approving. Every mode fills it; no mode's fields appear. */
  howScored: string;
  mode: EvolveScoringKind;
  /** Workspace path to start from, or `startingPointText` when the agent wrote
   *  the starting point itself. Exactly one. */
  startingPointPath?: string;
  startingPointText?: string;
  /** `dataset_metric`: the CSV, the column, and how the metric is oriented. */
  datasetPath?: string;
  targetColumn?: string;
  metric?: string;
  direction?: "maximize" | "minimize";
  normalize?: EvolveNormalize["kind"];
  split?: EvolveSplit;
  /** `custom_script`: the evaluator, verbatim. The agent is expected to have
   *  run it before proposing — that is the whole advantage of designing inside
   *  a loop that has an interpreter. Exactly one of this and `evaluatorPath`. */
  evaluatorSource?: string;
  /** Top-level JSON fields a directed search may change. Requires a JSON-object starting point. */
  editableFields?: string[];
  /** `custom_script`: a workspace file holding the evaluator, read once when
   *  the run is proposed and stored exactly as `evaluatorSource` would be.
   *
   *  For an evaluator too large to write into one tool call — a frozen truth
   *  table of thousands of points is the case this exists for — the agent
   *  builds the file with a script and points here. The contents, not the
   *  path, are what runs: they are checked for the shard/result contract and
   *  frozen, and later edits to the file do not reach the run. */
  evaluatorPath?: string;
  /** `llm_judge`: the rubric and its top mark. */
  rubric?: string;
  scaleMax?: number;
  judgeModelId?: string;
  /** `test_gate`: how the project's own suite is run and what candidates may
   *  not touch. */
  testCmd?: string;
  frozenGlobs?: string[];
  entrypointPath?: string;
  caseSplit?: EvolveCaseSplit;
  /** Packages the candidates need that the runtime lacks. Names only. */
  packages?: string[];
  expansions: number;
  workers: number;
  thinking?: ModelThinkingMode;
  thinkingEffort?: ModelThinkingEffort;
  /** How the search explores. Omit to take upstream's settings, which is the
   *  right answer whenever nothing about the task argues against them. */
  search?: EvolveSearchTuning;
  /** What to watch out for. Shown with the approval, so it has to be about
   *  *this* run — not general cautions about the technique. */
  risks?: string[];
}

/**
 * What the agent learns from proposing.
 *
 * A refusal is a normal outcome, not an exception: the probe exists to catch a
 * scoring scheme that cannot rank, and the agent is the right party to fix it.
 * `probe` travels back on success so the agent can quote real numbers into the
 * conversation instead of promising them.
 */
export interface EvolveRunProposalResult {
  run?: EvolveRun;
  probe?: { baseline: number; flat: boolean; label: string; worsened: number | null };
  refusedBecause?: string;
}

/**
 * A finished (or running) search, as the agent reports it.
 *
 * Only what a person would want said out loud. `bestTestScore` is the one
 * number quotable outside the run — the others were all optimised against, so
 * an improvement measured on them is inflated by construction.
 */
export interface EvolveRunSummary {
  bestScore: number | null;
  /** The held-out test split, which the search never saw. `null` when the
   *  split reserved none, in which case there is no external claim to make. */
  bestTestScore: number | null;
  baselineScore: number | null;
  candidates: number;
  /** The winning candidate's own one-line description of what it changed. */
  bestChange?: string;
  /** Content hash of the winning candidate. Absent when nothing beat the starting
   *  point, or the run has not finished. */
  bestCodeHash?: string;
  /** The winning candidate's full text, so a reader needs no second call and no
   *  path. Cut at `BEST_SOURCE_LIMIT` characters; see `bestSourceTruncated`. */
  bestSource?: string;
  /** How long the winner really is, set only when `bestSource` was cut short. */
  bestSourceTruncated?: { chars: number };
  id: string;
  /** Said plainly when it happened: a run can finish `succeeded` having learned
   *  nothing, and that is worth reporting rather than dressing up. */
  note?: string;
  /** Name of the artifact a finished run published: version 1 is the starting
   *  point and version 2 the winner. The whole text lives there whatever its size. */
  resultArtifact?: string;
  status: EvolveRunStatus;
  /** Set only when the search made fewer expansions than it planned, which a
   *  `succeeded` status and a real improvement otherwise hide completely. */
  stoppedEarly?: string;
  tokens: number;
}

export interface EvolveGoal {
  algorithm: EvolveAlgorithm;
  baselineProgramCas: string;
  budget: EvolveBudget;
  /**
   * The pace the user chose for the design conversation.
   *
   * Recorded so a run card can say a search was started without pausing, and
   * so the choice survives in the run record after the conversation is gone.
   * Nothing in the engine reads it: checkpoints are a conversation, and the
   * search itself is the same either way.
   *
   * Absent on goals written before the switch existed, which all stopped at
   * every checkpoint — read absent as `"confirm"`.
   */
  checkpointMode?: EvolveCheckpointMode;
  /**
   * Whether this run executes candidates without isolation.
   *
   *  Present only when the installation has no sandbox (the Windows desktop)
   *  *and* the user confirmed the warning for this run. Read as a record, not
   *  a permission: pre-flight is what decides whether a run may start, and it
   *  will not accept a goal that carries this without the sandbox being
   *  `direct`. A run card shows it so a result from an unconfined search is
   *  never mistaken for one that was contained.
   */
  allowUnisolated?: boolean;
  /**
   * Whether the mutation calls may use the model's hidden reasoning.
   *
   * A real trade-off, measured on GLM5.2 rewriting a small program:
   *
   * | thinking | output tokens/call | wall clock | held-out test score |
   * |----------|--------------------|------------|---------------------|
   * | on       | 11k–64k (2 of 8 hit a 64k cap) | ~5 min | 0.519 |
   * | off      | ~1.2k              | ~60 s      | 0.366 |
   *
   * So it is the user's call, not a default to bake in: thinking buys better
   * candidates and costs forty times the tokens and five times the wall clock,
   * and needs a ceiling high enough to hold the thinking *and* the program.
   * `undefined` sends nothing and lets the provider decide.
   */
  thinking?: ModelThinkingMode;
  thinkingEffort?: ModelThinkingEffort;
  /**
   * Packages the candidates need that the runtime does not already have.
   *
   * Worked out by the drafting agent from the task, not asked of the user: a
   * search over gradient-boosted trees needs a gradient-boosting library, and
   * the person who typed "bring the error down" has no way to know that and no reason
   * to. Provisioned into the candidate runtime before the probe, so the
   * starting point and every candidate see the same environment.
   *
   * Names only, resolved from the default index. Shown on the wizard's plan
   * card before anything is started, because installing software is a side
   * effect on the host and the list a model chose is worth reading.
   */
  packages?: string[];
  /** Which engine implements `algorithm`. Unset means the algorithm's own —
   *  this exists to pin `stub` for a reproduction, or for a placeholder goal
   *  that has no dataset behind it yet. */
  engine?: string;
  /** How the search explores. Unset is upstream's own settings. */
  search?: EvolveSearchTuning;
  /** Which fields came from the drafting agent and were accepted unedited —
   * read when reviewing why a run went the way it did. */
  draftedBy?: { acceptedFields: string[]; runId: string };
  /** L0: the scoring definition itself (metric, test suite, script, rubric,
   * split seed). */
  frozen: string[];
  /** Which model profile the mutation calls use.
   *
   * On the goal rather than resolved at run time, because the pre-flight checks
   * are about *this* model — the token ceiling and the thinking setting are
   * per-model, and a run that silently switched models would invalidate them.
   * The sidecar never learns the model's key: it calls the control plane's
   * proxy with a run-scoped token. */
  modelId: string;
  scorecard: EvolveScorecard;
  schemaVersion: 2;
  /** The user's sentence, kept verbatim. */
  statement: string;
  target: EvolveTarget;
}

export type EvolveRunStatus =
  | "budget_exhausted"
  | "failed"
  | "pending"
  | "running"
  | "stopped"
  | "succeeded";

/** Terminal statuses — a run in one of these emits no further events. */
export const EVOLVE_TERMINAL_STATUSES: readonly EvolveRunStatus[] = [
  "budget_exhausted",
  "failed",
  "stopped",
  "succeeded",
];

export function isEvolveRunActive(status: EvolveRunStatus): boolean {
  return !EVOLVE_TERMINAL_STATUSES.includes(status);
}

/**
 * Whether this installation is running this search *now*.
 *
 * A run restored from a research package carries `sourceRunId`: it is a record of
 * the snapshot, not a search started here, so it can never be the reason a Session
 * looks busy (#1368). Display code still uses `isEvolveRunActive(status)` for the
 * live/finished split — a snapshot row is shown, just not as this Session's work.
 */
export function isEvolveRunLive(run: Pick<EvolveRun, "sourceRunId" | "status">): boolean {
  return !run.sourceRunId && isEvolveRunActive(run.status);
}

/** Why a search ended as `failed`, in a form the client can translate.
 *
 * The prose in `error` is kept for diagnostics and older clients, but a card
 * shown to a person needs a stable category it can render in their language:
 * "the service restarted" and "the search itself failed" call for different
 * next steps. Optional because inventing a reason for a record written before
 * this field existed would be worse than saying none was recorded. */
export type EvolveRunFailureCode =
  /** The control plane process restarted while the run was in flight. */
  | "service_restart"
  /** The sidecar connection was lost, or the sidecar could not be reached. */
  | "sidecar_disconnected"
  /** The sidecar answered, but could not serve the run: bad credentials or a
   *  service-side error. Distinct from a connection that never reached it. */
  | "sidecar_unavailable"
  /** The search or its evaluation failed, for a reason inside the run. */
  | "search_failed";

export interface EvolveRunFailure {
  code: EvolveRunFailureCode;
  /** Human-readable detail, kept in the producer's language for diagnostics and
   *  for clients that can show it. */
  message: string;
}

export interface EvolveRun {
  algorithm: EvolveAlgorithm;
  bestNodeIndex?: number;
  /** Expansions the provider failed, and the reasons it gave (#1669). A copy
   *  whose score came from fewer attempts says so on its card; only a run where
   *  every expansion was lost is `failed`. */
  droppedExpansions?: number;
  droppedReasons?: string[];
  /** Expansions dispatched, failed and duplicate attempts included — the same
   *  population `search_finished.attempts` names. Not archive size: the seed
   *  is not an attempt, and a call that never returned still is. */
  candidates: number;
  costCents: number;
  createdAt: string;
  error?: string;
  /** Structured cause of a `failed` terminal status. Absent on older records
   *  and on runs that ended any other way. */
  failure?: EvolveRunFailure;
  finishedAt?: string;
  goal: EvolveGoal;
  id: string;
  /** Idempotency watermark: events at or below it have already been applied,
   * so a reconnect can replay without double-counting. */
  lastSeq: number;
  projectId?: string;
  /**
   * Trusted research scope for version isolation. Ordinary sessions use
   * `project:<projectId>`; writable copies use `snapshot:<operationId>`.
   * Child continues inherit this value. Absent on older ordinary runs, which
   * still resolve against the global version catalog.
   */
  researchScopeId?: string;
  /**
   * Set when this run was copied out of an imported research-package snapshot:
   * the id of the run it was copied from. The copy is a record of what the package
   * carried, not a search this installation ran, which is why read paths that
   * aggregate across Sessions must skip it (#1368).
   */
  sourceRunId?: string;
  /**
   * How this run came into being. `"snapshot"` marks a run restored from a
   * research package; absent for every run this installation created itself.
   *
   * `sourceRunId` already implies the snapshot case; this marker keeps the
   * meaning explicit for readers that never look at the id, and leaves room for
   * other origins without overloading an id field.
   */
  origin?: "snapshot";
  /** Set when this run continues another run's search (`--resume`). */
  resumedFromRunId?: string;
  /** Set when this run was created by retrying a failed run. */
  retryOfRunId?: string;
  sessionId: string;
  startedAt?: string;
  status: EvolveRunStatus;
  tokens: number;
}

/** Why a candidate did not commit. The three refusals need opposite fixes, so
 * they are never collapsed into a boolean. */
export type EvolveRejectionCategory =
  /** The candidate never reached the gate: it would not parse, would not run,
   *  timed out, or the model returned nothing. Distinct from `below-threshold`
   *  because the two need opposite fixes — one is a prompt or an environment
   *  problem, the other is a search that is not finding improvements. */
  | "candidate-failed"
  /** The search stopped before this candidate was measured: the last model
   *  call was abandoned, or its evaluation was cut short when the run ended.
   *  Distinct from `candidate-failed` because nothing about the program was
   *  tested — it is a candidate nobody measured, and the fix is to give the run
   *  more budget rather than to read the candidate's code. */
  | "cancelled"
  | "below-threshold"
  /** The fold passed its gate but the population refused it: the pool was
   *  full of better members, the candidate sat too close to one it keeps, or
   *  its positions/mutations were already reused to the cap. Distinct from
   *  `candidate-failed` (the gate never ran) because the fix is a bigger pool
   *  or a wider search, not a broken fold, and distinct from `below-threshold`
   *  because the score may be perfectly good. */
  | "not-retained"
  | "constraint-violated"
  | "stale"
  | "trust-region";

/**
 * One thing that happened during a search. `inserted` / `migrated` are
 * openevolve-only; everything else is common to both algorithms.
 *
 * Counters are **absolute, never deltas**: visits and cell occupancy are the two
 * non-idempotent quantities in the system, and a replayed delta double-counts
 * where a replayed absolute does not.
 */
export type EvolveEvent =
  | { algorithm: EvolveAlgorithm; scorecardHash: string; type: "search_started" }
  | {
    baselineScore: number | null;
    /** The seed's own source, stored like an expansion's. Absent on runs
     *  written before it was recorded; the detail view falls back to an empty
     *  "before", which renders the whole candidate as added. */
    codeChars?: number;
    codeHash?: string;
    /** The starting point's own gate verdict. It is never merged, so without
     *  this a card can only guess, and guessing "not accepted = failed" paints
     *  a perfectly good seed amber. Absent on older events. */
    gatePassed?: boolean;
    nodeIndex: number;
    type: "seeded";
  }
  | {
    /** Every ancestor whose visit count moved, with its **absolute** count. */
    ancestorVisits: Array<{ nodeIndex: number; visits: number }>;
    nodeIndex: number;
    rankScore?: number;
    puct?: number;
    type: "selected";
  }
  | {
    changeSummary?: string;
    codeChars?: number;
    codeHash?: string;
    depth: number;
    error?: string;
    /** The fold's own gate verdict for a measured candidate. Absent on nodes
     *  that never reached the gate, and on events written before it existed;
     *  readers then fall back to the acceptance flag. */
    gatePassed?: boolean;
    /** openevolve: the archive entries that were in the mutation prompt. */
    inspirationIndexes?: number[];
    island?: number;
    iteration?: number;
    /** puct, when `priorExponent > 0`: the model's own rating of this
     *  candidate's direction, 1–10, read off the end of the mutation reply.
     *  Absent when the run did not ask for one, or the model did not answer —
     *  which is not the same as a zero, and `FlatPuct` treats it as the mean of
     *  the rated nodes rather than as a dead end. */
    promise?: number;
    nodeIndex: number;
    parentIndex: number | null;
    programId?: string;
    /** `null` when the candidate failed — `-inf` is not valid JSON and a failed
     * expansion is already recorded by `valid: false`. The node still enters the
     * tree: dropping it changes the rank denominator of every later iteration. */
    score: number | null;
    type: "expanded";
    valid: boolean;
    worker?: number;
  }
  | {
    /** Per-criterion normalised scores, keyed by criterion id. */
    criteria: Record<string, number>;
    gateScore?: number;
    nodeIndex: number;
    reward: number;
    /** Per-criterion raw measurements, keyed by criterion id, before
     *  normalisation — what the evaluator actually reported. A criterion
     *  literally named `score`, whose normalised value necessarily collides
     *  with the aggregate's name, keeps its 0.6 here next to the normalised
     *  0.3. Absent on events written before the field existed; those carried
     *  raw values in `criteria`. */
    rawCriteria?: Record<string, number>;
    rolloutScore?: number;
    type: "evaluated";
  }
  | {
    complexityBin: number;
    diversityBin: number;
    island: number;
    nodeIndex: number;
    type: "inserted";
    via: "insert" | "migration";
  }
  | { fromIsland: number; nodeIndex: number; toIsland: number; type: "migrated" }
  | {
    accepted: boolean;
    category?: EvolveRejectionCategory;
    nodeIndex: number;
    reason: string;
    /** Constraint id when `category === "constraint-violated"`. */
    rejectedBy?: string;
    type: "merged";
  }
  | {
    bestNodeIndex: number | null;
    bestTestScore?: number;
    /** Archive entries at the end of the run, the baseline included. This is
     *  the count this field has always carried; consumers that subtract one
     *  for the seed mean "generated candidates" and should prefer `generated`
     *  below, which is correct even when an attempt failed or a model
     *  regenerated identical code. */
    candidates: number;
    /** How many expansions were attempted: every selection that spent a round
     *  of the budget, including a model call that never returned and a
     *  candidate whose code duplicated an earlier program. This — not archive
     *  growth — is what `expansionsPlanned` is measured against. Absent on
     *  events written before the field existed; readers fall back to
     *  `candidates - 1`. */
    attempts?: number;
    /** Distinct new programs the attempts produced, the baseline excluded. */
    generated?: number;
    /** Attempts that produced a valid, scored candidate. */
    evaluated?: number;
    /** Every node the archive held, the baseline included. Equal to
     *  `candidates` when a current sidecar wrote the event; named separately
     *  so the populations cannot be confused again. */
    archiveNodes?: number;
    /** What the run planned, next to the `attempts` it actually made. */
    expansionsPlanned?: number;
    /** Attempts the provider failed — the call came back as an error, so the
     *  slot was paid for and produced no candidate (#1669). Counted apart from
     *  a model that answered with nothing, which is a prompt or ceiling problem. */
    droppedExpansions?: number;
    /** The reasons the provider gave for those losses, verbatim: the card shows
     *  the count, the detail view shows these. */
    droppedReasons?: string[];
    /** The winner against the starting program on the same held-out cases,
     *  paired and tested — so a reader can tell "improved" from "scored higher
     *  on an easier split". Optional, and absent rather than zero-filled when
     *  the gate could not supply it: "no evidence" is not "evidence of no
     *  improvement". */
    gateEvidence?: {
      wins: number;
      losses: number;
      ties: number;
      n: number;
      pValue: number;
      alpha: number;
      verdict: string;
    };
    status: EvolveRunStatus;
    /** The framework's own word for why the search stopped — `max_iters`,
     * `patience`, `max_seconds`. Recorded even when it is the ordinary one:
     * a run that planned 20 expansions and made 8 is answerable only from
     * here, and the log deliberately stays quiet about the dull reasons. */
    stopReason?: string;
    type: "search_finished";
  }
  | { cents: number; tokens: number; type: "cost" }
  /** The population a commit leaves behind, newest last.
   *
   *  A constrained-elite search can drop a member it kept earlier: a better
   *  candidate takes its slot, or the reuse caps displace it. `merged` only
   *  says whether the *new* node was kept, so without this event a consumer
   *  cannot tell "was accepted once" from "is in the population now".
   *  Absent on events written before the field existed; readers fall back to
   *  the accepted set. */
  | { capacity: number; nodeIndexes: number[]; type: "population" }
  | { level: "error" | "info" | "warn"; message: string; type: "log" }
  /**
   * One engine compute round finished.
   *
   * Distinct from a conversation turn (`observe_turn`) and from the whole run
   * (`search_finished`). The engine assigns `engineRound` and `commitId`; the
   * record sequence is the round's end watermark. Production sidecars do not
   * emit this event. An explicitly enabled local diagnostic stub may. A
   * finished run is not a round. Duplicate or out-of-order records must not
   * create a second commit for the same round.
   */
  | {
    commitId: string;
    engineRound: number;
    type: "round_completed";
    /** Completed compute items for this round. Absent on older records. */
    items?: Array<{
      itemId: string;
      inputDigest: string;
      programVersion: string;
      modelVersion: string;
      configDigest: string;
      randomness: string;
      status: "completed" | "failed" | "skipped";
      versionId?: string;
      sha256?: string;
      dependsOn: string[];
      caseId?: string;
      artifactSource?: "file";
      /**
       * Bounded ordinary text from an explicitly enabled diagnostic stub.
       * Absent on older records. SD rehashes these bytes and chooses the
       * version id; a path or a digest that does not match is not a file.
       */
      content?: string;
    }>;
  };


/** One line of a run's `events.ndjson`. Mirrors the shape run streams already
 * use (`{ createdAt, event, sequence }`) so the two readers stay symmetric. */
export interface EvolveEventRecord {
  createdAt: string;
  event: EvolveEvent;
  sequence: number;
}
