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
 * Events in, one view state out.
 *
 * There are three ways a search can reach the screen — live over SSE, replayed
 * from the run's own log, or read back from the graph — and all three must
 * render identically. The way to get that is to have exactly one fold from
 * records to state and let every source feed it; a second code path for "the
 * live one" is how the two drift until nobody can say which is right.
 *
 * The reducer is pure and tolerant: records may arrive out of order (a
 * reconnect replays), may repeat (the same reason), and may be about a
 * candidate whose `expanded` event has not landed yet. None of that is an
 * error condition — it is the normal shape of a stream that can be resumed.
 */

import type {
  EvolveEvent,
  EvolveEventRecord,
  EvolveRejectionCategory,
  EvolveRunStatus,
} from "@sciencediscovery/schema";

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
  /** `null` for a failed candidate: `-inf` never reaches the wire, and the node
   *  still belongs in the tree. */
  score: number | null;
  /** What the acceptance gate read. Kept apart from `score` because they are
   *  different measurements on different shards, and a chart that drew one line
   *  for both would hide the case the split exists for: better on what the
   *  search sees, worse on what decides. */
  gateScore?: number;
  rolloutScore?: number;
  /** puct, when the run asked for a model prior: the model's own rating of this
   *  candidate's direction, 1–10, read off the end of the mutation reply. Shown
   *  because it steered where the search went next — a run whose ratings were
   *  all high while its scores went nowhere is a model that rated its own
   *  enthusiasm. Absent is not zero: the model did not answer, and the search
   *  treats that as the mean of the rated nodes. */
  promise?: number;
  /** puct: the PUCT value at the moment this node was chosen. */
  selectedPuct?: number;
  valid: boolean;
  visits: number;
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
  /** Insertion-ordered, which for both algorithms is `node_index` order. */
  candidates: EvolveCandidateView[];
  costCents: number;
  /** How many expansions have been dispatched — including the failed ones. */
  expansions: number;
  /** The terminal event's own attempt count, when the sidecar reported one.
   *  `expansions` counts `expanded` records this fold happened to see; a
   *  resumed or partial stream can start past some of them, so the budget
   *  shortfall is judged on this number when it is present. */
  attempts?: number;
  /** The highest sequence folded in; where a resumed subscription starts. */
  lastSequence: number;
  logLines: Array<{ level: "error" | "info" | "warn"; message: string }>;
  maxDepth: number;
  rootVisits: number;
  status: EvolveRunStatus;
  /** The framework's own word for why the search stopped — `max_iters`,
   *  `patience` — recorded even for ordinary endings. The user's first
   *  question about a run of 20 that shows 5 nodes is "why did it stop", and
   *  the event carries the answer; dropping it here made the panel unable to
   *  say. */
  stopReason?: string;
  /** What the run planned, next to the expansions it actually made. */
  expansionsPlanned?: number;
  tokens: number;
}

/** The five things that can have happened to a candidate. One classification,
 *  read off the structured fields only — `accepted`, `category`, `valid` — so
 *  that every surface that names an outcome names the same one, and names it
 *  in the reader's own language. Matching the engine's `error` prose instead is
 *  how the table ended up printing an English sentence beside a localized row. */
export type EvolveVerdict = "accepted" | "cancelled" | "failed" | "rejected" | "violated";

export function verdictOf(candidate: EvolveCandidateView): EvolveVerdict {
  if (candidate.accepted) return "accepted";
  // Before `valid`: a cancelled candidate is invalid too, and "did not run" is
  // the wrong story for one the search never got to measure.
  if (candidate.category === "cancelled") return "cancelled";
  if (!candidate.valid) return candidate.category === "constraint-violated" ? "violated" : "failed";
  return candidate.category === "constraint-violated" ? "violated" : "rejected";
}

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

/** Fold a batch in order. Records at or below the current watermark are
 *  ignored, so replaying a prefix is free. */
export function reduceEvolveRecords(state: EvolveRunView, records: readonly EvolveEventRecord[]): EvolveRunView {
  return [...records]
    .sort((left, right) => left.sequence - right.sequence)
    .reduce(reduceEvolveRecord, state);
}

export function reduceEvolveRecord(state: EvolveRunView, record: EvolveEventRecord): EvolveRunView {
  if (record.sequence <= state.lastSequence) return state;
  const next = applyEvent(state, record.event);
  return next === state
    ? { ...state, lastSequence: record.sequence }
    : { ...next, lastSequence: record.sequence };
}

function applyEvent(state: EvolveRunView, event: EvolveEvent): EvolveRunView {
  switch (event.type) {
    case "search_started":
      return { ...state, algorithm: event.algorithm, status: "running" };

    case "seeded":
      return withCandidate(state, event.nodeIndex, (candidate) => ({
        ...candidate,
        // Carried so the root can be a diff's "before". Almost every node's
        // parent is the root, so without it every diff in the run showed as
        // pure addition with nothing ever removed.
        codeHash: event.codeHash ?? candidate.codeHash,
        depth: 0,
        parentIndex: null,
        score: event.baselineScore,
        valid: true,
      }), { baselineScore: event.baselineScore });

    case "selected": {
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
      return { ...next, rootVisits: root?.visits ?? next.rootVisits };
    }

    case "expanded": {
      const next = withCandidate(state, event.nodeIndex, (candidate) => ({
        ...candidate,
        changeSummary: event.changeSummary,
        codeHash: event.codeHash,
        depth: event.depth,
        error: event.error,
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
      return {
        ...next,
        expansions: next.expansions + 1,
        maxDepth: Math.max(next.maxDepth, event.depth),
      };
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

    case "search_finished":
      return {
        ...state,
        ...(event.bestNodeIndex === null ? {} : { bestNodeIndex: event.bestNodeIndex }),
        // The one number measured on shards that took no part in the search,
        // and so the only one that means anything outside this run. It arrives
        // once, at the end, which is why it is on the view and not a candidate.
        ...(event.bestTestScore === undefined ? {} : { bestTestScore: event.bestTestScore }),
        ...(event.stopReason === undefined ? {} : { stopReason: event.stopReason }),
        ...(event.expansionsPlanned === undefined ? {} : { expansionsPlanned: event.expansionsPlanned }),
        ...(event.attempts === undefined ? {} : { attempts: event.attempts }),
        status: event.status,
      };

    case "log":
      return { ...state, logLines: [...state.logLines, { level: event.level, message: event.message }] };

    default:
      return state;
  }
}

/**
 * Update one candidate, creating a placeholder if its `expanded` has not
 * arrived yet.
 *
 * A `selected` event names its ancestors, and after a resume those ancestors
 * may be nodes whose own records are already below the watermark. Dropping the
 * update would lose their visit counts; inventing a placeholder keeps the tree
 * shaped correctly and lets the real record fill it in if it ever arrives.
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

/** The best *valid* candidate. A failed one scores `null` and can never win,
 *  even though it is part of the tree. */

/** Expansions dispatched against the budget, for the card's progress ring. */
export function runProgress(view: EvolveRunView, budgetExpansions: number): number {
  if (budgetExpansions <= 0) return 0;
  return Math.min(1, view.expansions / budgetExpansions);
}

/** Longest title, in columns: a CJK character is two columns wide. */
const TITLE_COLUMNS = 64;

const columnsOf = (char: string): number => (/[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/.test(char) ? 2 : 1);

/**
 * A one-line title for a run whose goal is the user's whole brief.
 *
 * The goal statement is kept verbatim because the search reads it; a brief with
 * audience, constraints and a scoring rubric is a paragraph, and headers and
 * list rows cannot show a paragraph. This keeps the first sentence, drops a
 * leading "任务：" style label, and cuts at a fixed width. The full statement is
 * still shown wherever there is room for it.
 */
export function evolveShortTitle(statement: string): string {
  const flat = statement.replace(/\s+/g, " ").trim();
  const unlabelled = flat.replace(/^(?:任务|目标|Task|Goal|Objective)\s*[:：]\s*/i, "");
  const firstSentence = unlabelled.split(/[。！？!?；;]|\.(?=\s|$)/, 1)[0]?.trim() ?? "";
  // A label with nothing after it ("任务：。") has no title worth keeping.
  const title = /[\p{L}\p{N}]/u.test(firstSentence) ? firstSentence : /[\p{L}\p{N}]/u.test(unlabelled) ? unlabelled : flat;
  let width = 0;
  let out = "";
  for (const char of title) {
    width += columnsOf(char);
    if (width > TITLE_COLUMNS) return `${out.trimEnd()}…`;
    out += char;
  }
  return out;
}
