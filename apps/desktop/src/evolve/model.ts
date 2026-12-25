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
 * A run's event log, folded into the one state the panel draws.
 *
 * Live SSE, a replay after the fact and a resume from a cursor all feed this
 * reducer. That is the reason there is exactly one fold: a second code path
 * for "the live one" is how two readings of the same run drift apart until
 * nobody can say which is right.
 *
 * It is pure and tolerant. Records may arrive out of order after a reconnect,
 * repeat after a replay, or name a candidate whose `expanded` has not landed
 * yet. None of that is an error — it is the normal shape of a resumable
 * stream.
 */

import {
  isEvolveRunActive,
  type EvolveEvent,
  type EvolveEventRecord,
  type EvolveRejectionCategory,
  type EvolveRun,
  type EvolveRunStatus,
} from "@sciencediscovery/schema";

import { TITLE_COLUMNS, truncateColumns } from "../text/columns.js";

export interface EvolveCandidateView {
  accepted?: boolean;
  changeSummary?: string;
  /** Set when a scorecard constraint refused it, not the statistical gate. */
  category?: EvolveRejectionCategory;
  codeHash?: string;
  criteria?: Record<string, number>;
  depth: number;
  error?: string;
  island?: number;
  nodeIndex: number;
  parentIndex: number | null;
  reason?: string;
  rejectedBy?: string;
  reward?: number;
  /** `null` for a failed candidate: `-inf` never reaches the wire, and the
   *  node still belongs in the tree. */
  score: number | null;
  /** What the fold's own gate said, when the event carries it. Separate from
   *  `accepted`: a candidate can pass the gate and still be refused a place in
   *  a full population, and the two refusals need different words. */
  gatePassed?: boolean;
  /** What the acceptance gate read, kept apart from `score` because they are
   *  different measurements on different shards, and a chart that drew one
   *  line for both would hide the case the split exists for: better on what
   *  the search sees, worse on what decides. */
  gateScore?: number;
  rolloutScore?: number;
  /** The model's own rating of a direction, 1–10, when the run asked for a
   *  prior. Absent is not zero: the model did not answer. */
  promise?: number;
  selectedPuct?: number;
  valid: boolean;
  visits: number;
  /** A round that has a parent but no score yet. It is drawn, and it is not a result. */
  running?: boolean;
  complexityBin?: number;
  diversityBin?: number;
  cellVia?: "insert" | "migration";
  migratedToIsland?: number;
  inspirationIndex?: number;
  programId?: string;
}

export interface EvolveRunView {
  algorithm?: string;
  baselineScore: number | null;
  bestNodeIndex?: number;
  /** Reported once, at the end, on shards the search never saw. */
  bestTestScore?: number;
  candidates: EvolveCandidateView[];
  costCents: number;
  /** How many expansions have been dispatched — including failed ones. */
  expansions: number;
  /** The highest sequence folded in; where a resumed subscription starts. */
  lastSequence: number;
  logLines: Array<{ level: "error" | "info" | "warn"; message: string }>;
  maxDepth: number;
  /** The members the last commit left in the population, newest event wins.
   *  A constrained-elite search can drop a member it kept earlier, so this is
   *  the only place "in the population now" is knowable. Absent on runs whose
   *  sidecar predates the event; `populationMembers` falls back then. */
  population?: number[];
  rootVisits: number;
  /** When the current round's parent was chosen. Cleared when that round lands. */
  roundStartedAt?: string;
  /** The pipeline stage of the round in flight. Absent once the round has a node. */
  stage?: NpuStage;
  status: EvolveRunStatus;
  stopReason?: string;
  expansionsPlanned?: number;
  tokens: number;
}

/** Named stages a card job can report. The bar fills these; it does not estimate time. */
export const NPU_STAGES = ["draft", "starting", "rfdiffusion", "proteinmpnn", "protenix", "screen"] as const;

export type NpuStage = (typeof NPU_STAGES)[number];

export function isNpuStage(value: string): value is NpuStage {
  return (NPU_STAGES as readonly string[]).includes(value);
}

const STAGE_LINE = /^npu stage: ([a-z]+)$/;

export function emptyRunView(): EvolveRunView {
  return {
    baselineScore: null,
    candidates: [],
    costCents: 0,
    expansions: 0,
    lastSequence: 0,
    logLines: [],
    maxDepth: 0,
    rootVisits: 0,
    status: "pending",
    tokens: 0,
  };
}

/** Fold a batch in order. Records at or below the watermark are ignored, so
 *  replaying a prefix is free. */
export function reduceEvolveRecords(
  state: EvolveRunView,
  records: readonly EvolveEventRecord[],
): EvolveRunView {
  return [...records]
    .sort((left, right) => left.sequence - right.sequence)
    .reduce(reduceEvolveRecord, state);
}

export function reduceEvolveRecord(state: EvolveRunView, record: EvolveEventRecord): EvolveRunView {
  if (record.sequence <= state.lastSequence) return state;
  return { ...applyEvent(state, record.event, record.createdAt), lastSequence: record.sequence };
}

function applyEvent(state: EvolveRunView, event: EvolveEvent, createdAt: string): EvolveRunView {
  switch (event.type) {
    case "search_started":
      return { ...adoptRunStatus(state, "running"), algorithm: event.algorithm };

    case "seeded":
      return withCandidate(state, event.nodeIndex, (candidate) => ({
        ...candidate,
        // Carried so the root can be a diff's "before". Almost every node's
        // parent is the root, so without it every diff in the run would show
        // as pure addition.
        codeHash: event.codeHash ?? candidate.codeHash,
        depth: 0,
        parentIndex: null,
        score: event.baselineScore,
        valid: true,
        ...(event.gatePassed === undefined ? {} : { gatePassed: event.gatePassed }),
      }), { baselineScore: event.baselineScore });

    case "selected": {
      // OpenEvolve reports the new iteration number here. PUCT reports the
      // existing parent node and its updated visit counts.
      if (state.algorithm === "openevolve") return state;
      // Absolute counts, so this is an assignment rather than an increment —
      // which is what makes a replayed record harmless.
      let next = state;
      for (const entry of event.ancestorVisits) {
        next = withCandidate(next, entry.nodeIndex, (candidate) => ({ ...candidate, visits: entry.visits }));
      }
      const root = next.candidates.find((candidate) => candidate.nodeIndex === 0);
      next = withCandidate(next, event.nodeIndex, (candidate) => ({
        ...candidate,
        ...(event.puct === undefined ? {} : { selectedPuct: event.puct }),
      }));
      next = { ...next, rootVisits: root?.visits ?? next.rootVisits };
      return isEvolveRunActive(state.status) ? attachPending(next, event.nodeIndex, createdAt) : next;
    }

    case "expanded": {
      const next = withCandidate(state, event.nodeIndex, (candidate) => ({
        ...candidate,
        changeSummary: event.changeSummary,
        codeHash: event.codeHash,
        depth: event.depth,
        error: event.error,
        ...(event.gatePassed === undefined ? {} : { gatePassed: event.gatePassed }),
        island: event.island,
        parentIndex: event.parentIndex,
        promise: event.promise,
        ...(event.programId === undefined ? {} : { programId: event.programId }),
        score: event.score,
        valid: event.valid,
        ...(event.inspirationIndexes === undefined || event.inspirationIndexes.length === 0
          ? {}
          : { inspirationIndex: event.inspirationIndexes[0] }),
      }));
      return clearRound({
        ...next,
        expansions: next.expansions + 1,
        maxDepth: Math.max(next.maxDepth, event.depth),
      });
    }

    case "evaluated":
      return withCandidate(state, event.nodeIndex, (candidate) => ({
        ...candidate,
        criteria: event.criteria,
        ...(event.gateScore === undefined ? {} : { gateScore: event.gateScore }),
        reward: event.reward,
        ...(event.rolloutScore === undefined ? {} : { rolloutScore: event.rolloutScore }),
      }));

    case "merged":
      return withCandidate(state, event.nodeIndex, (candidate) => ({
        ...candidate,
        accepted: event.accepted,
        category: event.category,
        reason: event.reason,
        rejectedBy: event.rejectedBy,
      }));

    case "inserted":
      return withCandidate(state, event.nodeIndex, (candidate) => ({
        ...candidate,
        complexityBin: event.complexityBin,
        diversityBin: event.diversityBin,
        island: event.island,
        cellVia: event.via,
      }));

    case "migrated":
      return withCandidate(state, event.nodeIndex, (candidate) => ({
        ...candidate,
        migratedToIsland: event.toIsland,
      }));

    case "cost":
      return { ...state, costCents: event.cents, tokens: event.tokens };

    case "population":
      return { ...state, population: [...event.nodeIndexes] };

    case "search_finished":
      return clearRound({
        ...state,
        ...(event.bestNodeIndex === null ? {} : { bestNodeIndex: event.bestNodeIndex }),
        ...(event.bestTestScore === undefined ? {} : { bestTestScore: event.bestTestScore }),
        ...(event.stopReason === undefined ? {} : { stopReason: event.stopReason }),
        ...(event.expansionsPlanned === undefined ? {} : { expansionsPlanned: event.expansionsPlanned }),
        status: isEvolveRunActive(state.status) ? event.status : state.status,
      });

    case "log": {
      const match = STAGE_LINE.exec(event.message);
      const stage = isEvolveRunActive(state.status) && state.algorithm !== "openevolve"
        && match?.[1] !== undefined && isNpuStage(match[1]) ? match[1] : undefined;
      return {
        ...state,
        ...(stage === undefined ? {} : { stage }),
        logLines: [...state.logLines, { level: event.level, message: event.message }],
      };
    }

    default:
      return state;
  }
}

/**
 * Take the status the run record reports.
 *
 * The event log is the source of truth about *what the search did*, but it is
 * not the authority on whether the run is over: a run the control plane
 * settles without the sidecar — it failed to persist a record, the sidecar
 * died — is terminal in `run.json` and has no `search_finished` to say so. The
 * header therefore follows the record. Returning the same object when nothing
 * changed keeps this from re-rendering the panel on every poll.
 */
export function adoptRunStatus(state: EvolveRunView, status: EvolveRunView["status"]): EvolveRunView {
  if (state.status === status) return state;
  if (!isEvolveRunActive(status)) return clearRound({ ...state, status });
  if (status === "running" && state.status === "pending") return { ...state, status };
  return state;
}

/** The blank child drawn from the moment a parent is chosen until its score exists. */
function attachPending(state: EvolveRunView, parentIndex: number, startedAt: string): EvolveRunView {
  const parent = state.candidates.find((candidate) => candidate.nodeIndex === parentIndex);
  const running: EvolveCandidateView = {
    depth: (parent?.depth ?? 0) + 1,
    nodeIndex: -1,
    parentIndex,
    running: true,
    score: null,
    valid: true,
    visits: 0,
  };
  const candidates = [...state.candidates.filter((candidate) => !candidate.running), running]
    .sort((left, right) => left.nodeIndex - right.nodeIndex);
  return { ...state, candidates, roundStartedAt: startedAt, stage: "draft" };
}

/** A finished round, or a finished search, has no blank node and no stage left. */
function clearRound(state: EvolveRunView): EvolveRunView {
  const pending = state.candidates.some((candidate) => candidate.running);
  if (!pending && state.stage === undefined && state.roundStartedAt === undefined) return state;
  return {
    ...state,
    candidates: pending ? state.candidates.filter((candidate) => !candidate.running) : state.candidates,
    roundStartedAt: undefined,
    stage: undefined,
  };
}

/**
 * Update one candidate, creating a placeholder if its `expanded` has not
 * arrived yet.
 *
 * A `selected` event names its ancestors, and after a resume those may be
 * nodes whose own records are below the watermark. Dropping the update would
 * lose their visit counts; a placeholder keeps the tree shaped correctly and
 * lets the real record fill it in.
 */
function withCandidate(
  state: EvolveRunView,
  nodeIndex: number,
  update: (candidate: EvolveCandidateView) => EvolveCandidateView,
  extra: Partial<EvolveRunView> = {},
): EvolveRunView {
  const index = state.candidates.findIndex((candidate) => candidate.nodeIndex === nodeIndex);
  const current = index >= 0 ? state.candidates[index]! : placeholder(nodeIndex);
  const updated = update(current);
  const candidates = index >= 0
    ? state.candidates.map((candidate, position) => (position === index ? updated : candidate))
    : [...state.candidates, updated].sort((left, right) => left.nodeIndex - right.nodeIndex);
  return { ...state, ...extra, candidates };
}

function placeholder(nodeIndex: number): EvolveCandidateView {
  return { depth: 0, nodeIndex, parentIndex: null, score: null, valid: true, visits: 0 };
}

/** The valid candidate with the highest acceptance-gate score. Failed nodes
 *  carry `null` and never win, even though they stay in the tree. */
export function bestCandidate(view: EvolveRunView): EvolveCandidateView | undefined {
  if (view.algorithm === "cdr") {
    // The engine names its winner only when the search ends, so the recorded
    // index wins once it exists.
    const recorded = view.candidates.find((candidate) => candidate.nodeIndex === view.bestNodeIndex);
    if (recorded) return recorded;
    // While the run is going, the incumbent is the best *accepted* constrained
    // elite: `merged` already says which nodes those are. Without this the
    // headline, the chart's best marker and the node list's best chip stayed
    // empty for the whole run and only appeared at the end.
    let best: EvolveCandidateView | undefined;
    let bestScore = -Infinity;
    for (const candidate of view.candidates) {
      if (candidate.accepted !== true) continue;
      const score = candidate.score;
      if (score === null || score === undefined || !Number.isFinite(score)) continue;
      if (score > bestScore) {
        best = candidate;
        bestScore = score;
      }
    }
    // Nothing admitted yet: the starting point is what the search has reached.
    return best ?? view.candidates.find((candidate) => candidate.nodeIndex === 0);
  }
  let best: EvolveCandidateView | undefined;
  let bestScore = -Infinity;
  for (const candidate of view.candidates) {
    if (!candidate.valid) continue;
    const score = candidate.gateScore ?? candidate.score;
    if (score === null || score === undefined || !Number.isFinite(score)) continue;
    if (score > bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  return best;
}

/** The tone one node is drawn in, shared by the tree and the row list so a
 *  colour never means two things in the same panel.
 *
 *  A CDR candidate is decided by its acceptance gate (`merged accepted`), not by
 *  having a gate score: its objective score is always present, so "measured"
 *  says nothing about whether the search kept it. A refused one is drawn amber
 *  instead of the quiet grey of a PUCT node nobody scored, which is what makes
 *  "this was folded but the gate said no" legible at a glance.
 */
export type EvolveNodeTone = "best" | "failed" | "gate-failed" | "quiet" | "significant";

/** A retention refusal is not a gate failure: the fold passed its gate and the
 *  population had no room. Runs written before `gatePassed` existed only carry
 *  this wording, so the reading is derived from it rather than lost. */
const RETENTION_REFUSAL = /(?:duplicate|capacity|cdr_distance|position_reuse|mutation_reuse)_not_retained/;
/** The engine's gate refusal wording: "CDR contact fraction … failed the 5 A gate". */
const GATE_REFUSAL = /5\s*A gate|contact fraction/i;

export function gatePassed(candidate: EvolveCandidateView, cdr: boolean): boolean | undefined {
  // The fold's own verdict when the event carries one: a CDR candidate that
  // passed the gate and was then refused a seat in a full population is not a
  // gate failure, and the card must not call it one.
  if (candidate.gatePassed !== undefined) return candidate.gatePassed;
  if (!cdr) return candidate.gateScore !== undefined;
  if (candidate.accepted === true) return true;
  // The starting point is never merged, so it has no verdict of its own on
  // runs recorded before the event carried one: unknown is not failed.
  if (candidate.nodeIndex === 0 && candidate.reason === undefined) return undefined;
  const reason = candidate.reason ?? candidate.error ?? "";
  if (RETENTION_REFUSAL.test(reason)) return true;
  if (GATE_REFUSAL.test(reason)) return false;
  // A candidate nobody measured (fold failed, cancelled) never reached the gate.
  return undefined;
}

export function nodeTone(
  candidate: EvolveCandidateView,
  options: { bestIndex?: number; cdr?: boolean },
): EvolveNodeTone {
  const cdr = options.cdr === true;
  if (!candidate.valid) return "failed";
  const verdict = gatePassed(candidate, cdr);
  // The crown is only for a node this run kept. Passing the gate is not enough:
  // bestIndex can name an unseated node, and painting that node best would mark
  // a candidate the population refused. A rejected node is never the best of a
  // CDR run.
  const kept = !cdr || candidate.accepted === true;
  if (verdict === true && candidate.nodeIndex === options.bestIndex && kept) return "best";
  if (cdr) {
    // Unknown is drawn quiet, never amber: nothing measured the gate, so
    // claiming a failure would be a guess (the seed of an older run is the
    // common case).
    if (verdict === undefined) return "quiet";
    return verdict ? "significant" : "gate-failed";
  }
  return candidate.gateScore === undefined ? "quiet" : "significant";
}

/** The score the tree and the list print on a node. */
export function candidateScore(candidate: EvolveCandidateView): number | null {
  return candidate.gateScore ?? candidate.score;
}

/** Which nodes are in the population right now.
 *
 *  A sidecar that predates the `population` event never writes it, and there
 *  the accepted set is the best available reading: without the event the UI
 *  cannot see an eviction, so it falls back rather than showing nothing. */
export function populationMembers(view: EvolveRunView): ReadonlySet<number> {
  if (view.population !== undefined) return new Set(view.population);
  return new Set(view.candidates
    .filter((candidate) => candidate.accepted === true)
    .map((candidate) => candidate.nodeIndex));
}

/** The headline score: what the run achieved, or the starting point while
 *  nothing has beaten it yet. */
export function headlineScore(view: EvolveRunView): number | null {
  const best = bestCandidate(view);
  if (view.algorithm === "cdr") return best?.score ?? view.baselineScore ?? null;
  return best?.gateScore ?? best?.score ?? view.baselineScore;
}

export type Verdict = "accepted" | "cancelled" | "failed" | "rejected" | "violated";

/** Which of the five outcomes a candidate row is showing.
 *
 *  Five, not two, because they send the reader somewhere different: accepted
 *  means it is now the best; a failed candidate never ran; a constraint
 *  violation is illegal rather than worse; "rejected" simply lost; and a
 *  cancelled candidate was never measured at all — which is not the same claim
 *  as a program that would not run, and is fixed by more budget rather than by
 *  a different program. */
export function verdictOf(candidate: EvolveCandidateView): Verdict {
  if (candidate.accepted) return "accepted";
  if (candidate.category === "cancelled") return "cancelled";
  if (!candidate.valid) return candidate.category === "constraint-violated" ? "violated" : "failed";
  return candidate.category === "constraint-violated" ? "violated" : "rejected";
}

/**
 * A one-line title for a run whose goal is the user's whole brief.
 *
 * The statement is kept verbatim because the search reads it; a brief with
 * audience, constraints and a rubric is a paragraph, and headers cannot show a
 * paragraph. This keeps the first sentence, drops a leading "任务：" label, and
 * cuts at a fixed width. The full statement stays wherever there is room.
 */
export function evolveShortTitle(statement: string): string {
  const flat = statement.replace(/\s+/g, " ").trim();
  const unlabelled = flat.replace(/^(?:任务|目标|Task|Goal|Objective)\s*[:：]\s*/i, "");
  const firstSentence = unlabelled.split(/[。！？!?；;]|\.(?=\s|$)/, 1)[0]?.trim() ?? "";
  const title = /[\p{L}\p{N}]/u.test(firstSentence)
    ? firstSentence
    : /[\p{L}\p{N}]/u.test(unlabelled) ? unlabelled : flat;
  return truncateColumns(title, TITLE_COLUMNS);
}

/** Whether a goal predates the conversational designer. Runs written before
 *  it exist on disk and still open; the panel says plainly that their
 *  scorecard was never chosen by anyone. */
export function isPlaceholderGoal(goal: { scorecard: { hash: string } }): boolean {
  return goal.scorecard.hash === "sha256:placeholder";
}

/** A score with enough decimals to separate candidates that differ in the
 *  fourth place, and an em dash where there is no measurement. */
export function formatScore(value: number | null | undefined): string {
  return value === null || value === undefined || !Number.isFinite(value) ? "—" : value.toFixed(4);
}

/** Tokens in the thousand/million units a reader scans, not a nine-digit
 *  number. `1234567` → `1.23M`. */
export function formatTokens(tokens: number): string {
  if (tokens < 1_000) return String(tokens);
  if (tokens < 1_000_000) return `${(tokens / 1_000).toFixed(tokens < 10_000 ? 1 : 0)}k`;
  return `${(tokens / 1_000_000).toFixed(2)}M`;
}

/** Seconds the run has been going, or `null` before it started.
 *
 *  A finished run reports the span it actually took rather than counting on
 *  forever: the budget is about what was spent, and a clock that keeps growing
 *  after the search ends is describing the wall, not the run. */
export function elapsedSeconds(run: EvolveRun): number | null {
  if (!run.startedAt) return null;
  const started = Date.parse(run.startedAt);
  if (Number.isNaN(started)) return null;
  const ended = run.finishedAt ? Date.parse(run.finishedAt) : Date.now();
  return Math.max(0, (Number.isNaN(ended) ? Date.now() : ended) - started) / 1000;
}

/** Seconds as a compact span. The boundary cases are 0 and over an hour, and
 *  both read badly as a bare second count. */
export function formatElapsed(seconds: number): string {
  const whole = Math.max(0, Math.round(seconds));
  if (whole < 60) return `${whole}s`;
  const minutes = Math.floor(whole / 60);
  if (minutes < 60) return `${minutes}m ${String(whole % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}
