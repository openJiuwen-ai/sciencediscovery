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
 * Turning a proposal from the main agent into a run.
 *
 * The agent designs in the terms it has — text it just wrote, paths it just
 * read — and this is where those become the terms a run needs: content in the
 * store, a frozen scorecard, a hash. That translation is deliberately on this
 * side. An agent that could mint its own goal could also mint one whose scoring
 * it controls, and the whole design rests on the scoring being frozen *away*
 * from the thing being scored.
 *
 * **Every gate stays.** The discrimination probe runs here, not on trust: the
 * tool description tells the agent to check its own scoring with `run_python`
 * first, and that instruction is an efficiency measure, not a substitute. A
 * claim from the party being graded is not evidence. Pre-flight runs too, and
 * both refusals come back as text the agent can act on rather than as failures
 * — "your held-out set cannot tell good from bad" is a design note, and the
 * designer is right there in the loop.
 *
 * This replaced a separate drafting agent that had its own loop, its own
 * progress stream and its own copy of the workspace tools. What it could never
 * have was an interpreter: it wrote evaluators it could not run, so every
 * divide-by-zero and every too-easy sample set had to be discovered by the
 * probe and repaired in another round trip. The main loop has `run_python`.
 */

import type {
  EvolveCaseSplit,
  EvolveRunStatus,
  EvolveRunSummary,
  EvolveGoal,
  EvolveRunProposal,
  EvolveRunProposalResult,
  EvolveScoring,
  EvolveSearchTuning,
  EvolveSplit,
  ModelThinkingEffort,
  ModelThinkingMode,
  ScorecardCriterion,
} from "@sciencediscovery/schema";
import { EVOLVE_CANDIDATE_TIMEOUT_SECONDS, EVOLVE_EXPANSIONS_PER_WORKER, SOLVED_THRESHOLD_BY_SCORING } from "@sciencediscovery/schema";

import { DEFAULT_MAX_SECONDS, DEFAULT_MAX_TOKENS, NPU_CANDIDATE_TIMEOUT_SECONDS, NPU_MAX_SECONDS, NPU_MAX_TOKENS, perCallCeiling } from "./call-budget.js";
import type { EvolveOrchestrator } from "./orchestrator.js";
import type { EvolveSandboxCapability } from "./sandbox.js";
import { EvolveSidecarError } from "./sidecar.js";
import { preflight, type PreflightIssue } from "./preflight.js";
import { basename } from "node:path";


/** What the assembler needs from the world. Injected so the unit tests need no
 *  store, no sandbox and no model. */
export interface ProposalDeps {
  /** Puts text or a workspace file into the store; returns its `sha256:` ref. */
  store: (input: { content?: string; path?: string }) => Promise<string>;
  /** Reads a stored blob back as text, by the ref `store` returned. A file's
   *  contents — not its path — are what gets checked, so the check has to read
   *  the bytes that will run, after they are stored. */
  readText: (hash: string) => Promise<string>;
  casHas?: (hash: string) => Promise<boolean>;
  model?: (id: string) => unknown;
  models?: () => Array<{ id: string; name: string; model?: string; hasApiToken?: boolean }>;
  modelId: string;
  orchestrator: EvolveOrchestrator;
  /** Whether the user's own `/evolve-design` command carried `--allow-direct`.
   *  Required on purpose: the proposal's `allowUnisolated` is the model's
   *  argument, and a goal records direct execution only when the model asked
   *  and the user's command approved. A caller that cannot answer must not
   *  inherit the approval. */
  approvedUnisolated: boolean;
  sessionId: string;
  /** Frozen parent Run settings; explicit proposal settings take precedence. */
  thinking?: ModelThinkingMode;
  thinkingEffort?: ModelThinkingEffort;
  /** Whether the run's model can be told to stop thinking. False when its API
   *  variant has no thinking-control field, or a toggle but no "disabled" stop:
   *  the request is accepted and ignored, and the quiet ceiling then pays for
   *  reasoning nobody sees. Required: a caller that cannot answer must not
   *  silently inherit the quiet ceiling. */
  thinkingSupported: boolean;
  /** Searches already running on this session, if the caller can answer.
   *
   *  One search owns the session's budget and its frozen scoring, so a second
   *  one started beside it is the failure #997 records: two live panels, two
   *  formulas, and no way for the user to say which result counts. Checked
   *  before anything is spent — the probe alone runs two real evaluations.
   *  Optional so a caller without the store still works; the composition root
   *  always supplies it. */
  activeRuns?: () => Promise<Array<{ id: string; status: string }>>;
}

/** The gate is what every candidate's score is measured on — the number the
 *  tree ranks, selects and reports on — so it is the split a shortage hurts
 *  most, and the floor under it is the highest. The agent is told the reasoning
 *  in the skill; this is the floor under that. */
const MIN_GATE = 8;

/** A judge shard is a paid repeated grading, not a dataset slice. */
const MIN_JUDGE_GATE = 4;

/** The rollout drives the search's own trajectory. Four is enough for two
 *  genuinely different candidates to land on different numbers; one is not. */
const MIN_ROLLOUT = 4;

/** The rollout is what the tree ranks candidates with, and it is the split
 *  people forget: the gate has a floor and this had none. One rollout unit
 *  means every candidate is compared on a single measurement, and a coarse
 *  metric then hands them all the same number — observed as five candidates
 *  scoring exactly 0.6000 with the whole budget spent. */
function splitTooThin(split: EvolveSplit): string | undefined {
  if (split.rolloutShards < MIN_ROLLOUT) {
    return `only ${split.rolloutShards} rollout shards means different candidates land on the `
      + `same score and the search has nothing to compare — use at least ${MIN_ROLLOUT}`;
  }
  if (split.gateShards < split.rolloutShards) {
    return `${split.gateShards} gate shards is fewer than the ${split.rolloutShards} rollout `
      + "shards. Every candidate's score — the number the tree ranks, selects and picks a "
      + "winner by — is measured on the gate alone, so it should be the largest of the three "
      + "rather than the smallest";
  }
  return undefined;
}




/**
 * A workspace path as the agent actually saw it, turned into one the store takes.
 *
 * The sandbox mounts the workspace at `/workspace`, so every path the agent
 * reads out of a tool result is absolute and starts there — writing it back
 * verbatim is the natural thing to do, and the store only accepts relative
 * paths. Stripping the mount point is not a weakening of that guard: anything
 * still absolute afterwards, and every `..`, is left for the guard to refuse.
 */
function workspaceRelative(path: string): string {
  const trimmed = path.trim();
  if (trimmed === "/workspace") return "";
  return trimmed.startsWith("/workspace/") ? trimmed.slice("/workspace/".length) : trimmed;
}

/** Carries a problem the agent can fix back as a refusal rather than a crash.
 *  A path that cannot be read and an evaluator that does not carry the
 *  shard/result contract are the same kind of news: the design's author is
 *  right there and can change it. */
class ProposalRefusal extends Error {}

/** The evaluator's text limit, matched to the tool's own `maxLength`. A file
 *  skips that parameter check, so the same ceiling is applied to what the file
 *  actually contains. */
const MAX_EVALUATOR_CHARS = 200_000;

/** The names an evaluator has to mention: the shard list it scores and the
 *  file it writes its result to. */
const EVALUATOR_MARKERS = ["SCIENCE_AGENT_SHARDS", "SCIENCE_AGENT_RESULT"] as const;

/** The framework's per-call helper, staged beside the evaluator in the scratch
 *  directory. Only a real `import evaluator_support` opts a script into its
 *  contract: a comment that mentions it, or a script that defines its own
 *  `call_with_deadline`, is a legacy script and is left alone. */
const EVALUATOR_SUPPORT = "evaluator_support";

/** The deadline call, whose `timeout` is a required keyword-only argument, so a
 *  script that uses it without one is refused here rather than at its first
 *  case. */
const SUPPORT_DEADLINE = "call_with_deadline";

/** What the helper offers. One of them has to be used, or the import is dead
 *  code and the script still has no per-call limit and no separated copy. */
const SUPPORT_ENTRY_POINTS = [SUPPORT_DEADLINE, "candidate_copy", "pristine"] as const;

/** What a script imports from the staged helper, under the names it uses. */
interface SupportImports {
  /** Local names bound to the module: `import evaluator_support as support`. */
  modules: string[];
  /** Local name to imported member: `from evaluator_support import pristine as p`. */
  members: Map<string, string>;
  /** `from evaluator_support import *`. */
  star: boolean;
}

function splitImportClause(clause: string): string[] {
  return clause.split(",").map((part) => part.trim()).filter(Boolean);
}

/** Read the helper's import forms rather than looking for its name anywhere.
 *
 *  A raw substring cannot tell an import from a comment, and misses the shapes
 *  that are ordinary Python: a parenthesized multi-line `from … import (a, b)`,
 *  `import … as`, commas in one `import` statement, and `import *`. Each of
 *  those decides whether the script opted into the contract at all. */
function supportImports(text: string): SupportImports {
  const imports: SupportImports = { modules: [], members: new Map(), star: false };

  for (const match of text.matchAll(/^[ \t]*import[ \t]+([^\n;]+)/gm)) {
    // A trailing comment belongs to the line, not to the alias: without this,
    // `import evaluator_support as support  # staged` yields the alias
    // "support  # staged" and the script is either misread or not seen at all.
    const clause = (match[1] ?? "").replace(/#[^\n]*/g, " ");
    for (const part of splitImportClause(clause)) {
      const [name, alias] = part.split(/\s+as\s+/).map((piece) => piece.trim());
      if (name === EVALUATOR_SUPPORT) imports.modules.push(alias || name!);
    }
  }

  const from = /^[ \t]*from[ \t]+evaluator_support[ \t]+import[ \t]+(\([\s\S]*?\)|[^\n;]+)/gm;
  for (const match of text.matchAll(from)) {
    const body = (match[1] ?? "").replace(/#[^\n]*/g, " ").replace(/[()]/g, " ");
    if (body.trim() === "*") {
      imports.star = true;
      continue;
    }
    for (const part of splitImportClause(body)) {
      const [name, alias] = part.split(/\s+as\s+/).map((piece) => piece.trim());
      if (name && name !== "*") imports.members.set(alias || name, name);
    }
  }
  return imports;
}

/** Which of the helper's entry points the script actually calls.
 *
 *  Deliberately about imports and calls rather than substrings. A script that
 *  carries `# evaluator_support.call_with_deadline is not used here`, or defines
 *  its own `def call_with_deadline(func, args, limit)` and calls it
 *  positionally, is right to do so, works, and must not be refused — the
 *  measured legacy shapes are precisely scripts that predate the helper. */
function supportUse(imports: SupportImports, text: string): { used: string[]; deadline: boolean } {
  const used: string[] = [];
  let deadline = false;
  const calls = (name: string) => new RegExp(`\\b${name}\\s*\\(`).test(text);
  for (const entry of SUPPORT_ENTRY_POINTS) {
    const viaModule = imports.modules.some((local) =>
      new RegExp(`\\b${local}\\s*\\.\\s*${entry}\\b`).test(text));
    // The imported name may be aliased, so the call is looked for under the
    // local name rather than under the helper's own.
    const viaMember = [...imports.members].some(
      ([local, imported]) => imported === entry && calls(local));
    const viaStar = imports.star && calls(entry);
    if (viaModule || viaMember || viaStar) used.push(entry);
    if (entry === SUPPORT_DEADLINE && (viaModule || viaMember || viaStar)) deadline = true;
  }
  return { used, deadline };
}

/** Which proposal field a path came from, so a refusal can name it. */
async function storePath(
  deps: ProposalDeps, field: string, path: string,
): Promise<string> {
  try {
    return await deps.store({ path: workspaceRelative(path) });
  } catch (error) {
    throw new ProposalRefusal(`${field} points at ${path}, which cannot be read: ${
      error instanceof Error ? error.message : String(error)}`);
  }
}

/** Refuse an evaluator whose text does not carry the contract.
 *
 *  The same check runs on both routes — inline text and a file's contents —
 *  because by then they are the same thing to the sidecar. The size ceiling
 *  lives here too: a path bypasses the tool's own `maxLength`, and the two are
 *  the same number. */
function checkEvaluator(text: string): void {
  if (text.trim() === "") {
    throw new ProposalRefusal("the evaluator is empty — write the scoring script into "
      + "evaluatorSource, or into the file evaluatorPath points at");
  }
  if (text.length > MAX_EVALUATOR_CHARS) {
    throw new ProposalRefusal(
      `the evaluator is ${text.length} characters, past the ${MAX_EVALUATOR_CHARS}-character `
      + "limit. A large frozen table will not fit here as written: score by shard and build "
      + "each case from the shard index instead of carrying the whole table in the script, "
      + "or cut the table down");
  }
  for (const name of EVALUATOR_MARKERS) {
    if (!text.includes(name)) {
      throw new ProposalRefusal(
        `the evaluator never mentions ${name} — it has to score by shard and write its result `
        + "to the result file",
      );
    }
  }
  // The per-call part is checked only where the script imports the staged
  // helper. A script that waits on a thread with a timeout is *not* refused for
  // that: it keeps working, the probe discloses what it could not observe, and
  // the guidance recommends migrating. A script that does import the helper is
  // held to its contract, because there the two mistakes are cheap to catch and
  // expensive to discover mid-run.
  const imports = supportImports(text);
  const optedIn = imports.modules.length > 0 || imports.members.size > 0 || imports.star;
  const usage = supportUse(imports, text);
  if (optedIn && usage.used.length === 0) {
    throw new ProposalRefusal(
      `the evaluator imports ${EVALUATOR_SUPPORT} but uses nothing from it. It is staged beside `
      + `the script and offers ${SUPPORT_ENTRY_POINTS.join(", ")}: a hard per-call deadline, and `
      + "the copy to score from / the copy to hand over. Either call one of them — the probe "
      + "refuses a script that a single non-returning call can hold open, and one whose score "
      + "moves when the candidate damages its own input — or leave the import out",
    );
  }
  if (usage.deadline && !/timeout\s*=/.test(text)) {
    throw new ProposalRefusal(
      "the evaluator calls call_with_deadline without a timeout. The deadline is a required "
      + "keyword argument — `call_with_deadline(candidate.solve, value, timeout=1.0)` — because a "
      + "call with no limit is what lets one slow candidate hold the whole evaluation open",
    );
  }
}

/** Store the evaluator and return its ref.
 *
 *  Inline text is checked before it is stored, so a rejected evaluator leaves
 *  nothing behind. A file is read only after it is stored, and by ref: the
 *  check has to be true of the bytes the run will execute, and those are the
 *  CAS copy, not the file on disk a moment later. */
async function storeEvaluator(
  proposal: EvolveRunProposal, deps: ProposalDeps,
): Promise<string> {
  if (proposal.evaluatorSource?.trim()) {
    const text = proposal.evaluatorSource;
    checkEvaluator(text);
    return deps.store({ content: text });
  }
  const cas = await storePath(deps, "evaluatorPath", proposal.evaluatorPath!);
  let text: string;
  try {
    text = await deps.readText(cas);
  } catch (error) {
    throw new ProposalRefusal(`the evaluator was stored but cannot be read back: ${
      error instanceof Error ? error.message : String(error)}`);
  }
  checkEvaluator(text);
  return cas;
}

/**
 * Assemble, probe, pre-flight, start.
 *
 * Returns a refusal rather than throwing for anything the agent can fix, and
 * throws only when the environment is broken — the distinction matters because
 * the first is a conversation and the second is an incident.
 */
export async function startProposedRun(
  proposal: EvolveRunProposal,
  deps: ProposalDeps,
): Promise<EvolveRunProposalResult> {
  const shape = shapeOf(proposal);
  if (typeof shape === "string") return { refusedBecause: shape };

  // One search at a time per session. This is the guard behind the create
  // tool's wording: the description asks the agent to stop the running search
  // first, and this refuses the second start when it does not. Refused as data
  // so the agent can recover by calling stop_evolve_run, not as an exception
  // that reads like a broken tool.
  const active = deps.activeRuns ? await deps.activeRuns() : [];
  if (active.length) {
    const named = active.slice(0, 4).map((run) => `${run.id}（${run.status}）`).join("、");
    return {
      refusedBecause: `this session already has a search running: ${named}. One search owns `
        + "the session's budget and its frozen scoring, so a second one beside it would split the "
        + "budget and score against a different formula. Call stop_evolve_run on it, report that it "
        + "stopped, and then propose this search again.",
    };
  }

  // Probed before the goal is assembled, not after: whether this search runs
  // unconfined is a property of what the goal records, and a stray
  // `allowUnisolated` on a host with a real sandbox must not end up in it.
  const sandbox = await deps.orchestrator.sandboxCapability();
  let goal;
  try {
    goal = await assembleGoal(proposal, deps, sandbox);
  } catch (error) {
    // A path the agent got wrong is something it can fix, so it comes back as a
    // refusal naming the field. Anything else is this side breaking, and throws.
    if (error instanceof ProposalRefusal) return { refusedBecause: error.message };
    throw error;
  }
  // Refused here, before the probe spends anything. A judged scorecard is graded
  // through a run token that names one model, and an id that names none is not
  // refused anywhere else on the way to the probe: the proxy answers every
  // grading with "no API token", the judge reads that as silence, and the agent
  // is told its starting point does not run. One real turn spent eight probes
  // that way, with a model's name or its display name in the field.
  for (const criterion of goal.scorecard.criteria ?? []) {
    if (criterion.measure.kind !== "llm_judge") continue;
    const judgeModel = deps.model?.(criterion.measure.judgeModelId);
    if (deps.model && !judgeModel) {
      return {
        refusedBecause: `the judge model "${criterion.measure.judgeModelId}" is not a configured model. `
          + "Give judgeModelId the id of a configured model, or leave it out to grade with this Run's model.",
      };
    }
    if (typeof judgeModel === "object" && judgeModel !== null
      && "hasApiToken" in judgeModel && !judgeModel.hasApiToken) {
      return {
        refusedBecause: `the judge model "${criterion.measure.judgeModelId}" has no API token. `
          + "Save its API token in the model settings before starting a judged search.",
      };
    }
    break;
  }
  const issues = await preflight({
    casHas: deps.casHas,
    goal,
    model: deps.model?.(goal.modelId) as never,
    sandbox,
    thinkingSupported: deps.thinkingSupported,
  });
  if (issues.length) return { refusedBecause: describe(issues) };

  // The probe spends two real evaluations, so it runs after the cheap checks.
  let probe;
  try {
    probe = await deps.orchestrator.probe(goal, deps.sessionId);
  } catch (error) {
    // A 4xx is the probe's verdict on this design — "the starting point does
    // not run", "it is already past the threshold" — and the sidecar client
    // has already unwrapped it down to that sentence. Framing it again as
    // "the probe could not be carried out" contradicts it: the probe ran, and
    // this is what it found. Anything else really is an incident, and gets
    // said as one.
    const verdict = error instanceof EvolveSidecarError
      && error.status !== undefined && error.status >= 400 && error.status < 500;
    const said = error instanceof Error ? error.message : String(error);
    return { refusedBecause: verdict ? said : `the discrimination probe could not be taken: ${said}` };
  }
  if (probe.flat) {
    return {
      probe,
      // `flat` requires both numbers, so `worsened` is never null here — a
      // starting point that does not run is refused by the probe itself and
      // arrives on the catch path above with its own sentence.
      refusedBecause: `damaging the starting point (${probe.label}) barely moved the score (${probe.baseline.toFixed(4)} vs ${
        probe.worsened!.toFixed(4)
      }) — this scoring cannot tell good from bad, and the search would wander a flat landscape. `
        + "Make the cases harder, the rubric more mechanical, or pick a more sensitive metric.",
    };
  }

  const run = await deps.orchestrator.start({ goal, sessionId: deps.sessionId });
  return { probe, run };
}

/** What this proposal is missing, or `undefined` when it is coherent.
 *
 *  Checked before anything is stored: a half-written proposal that already put
 *  an evaluator in the content store leaves a blob nobody chose. */
/** Beyond this the exploration term stops being a tie-breaker and starts
 *  outvoting the rank outright, which is a random walk with extra steps. */
const MAX_C_PUCT = 10;

/** Past this the prior stops aiming and starts deciding: at 4 a rating of 8
 *  against a mean of 5.5 is worth 4.5x a rating of 5, which overrides the
 *  measured ranking with an unmeasured opinion. */
const MAX_PRIOR_EXPONENT = 4;

function shapeOfSearchTuning(search: EvolveSearchTuning | undefined): string | undefined {
  if (!search) return undefined;
  if (search.cPuct !== undefined) {
    if (!Number.isFinite(search.cPuct) || search.cPuct <= 0) {
      return "cPuct has to be a positive number: it scales the exploration term, and zero or "
        + "negative leaves the search reading only the rank, or reading it backwards";
    }
    if (search.cPuct > MAX_C_PUCT) {
      return `cPuct ${search.cPuct} is too large: the exploration term would drown out the rank `
        + "and the search degenerates into a random walk. The usual range is 0.3-2.5";
    }
  }
  if (search.priorExponent !== undefined) {
    if (!Number.isFinite(search.priorExponent) || search.priorExponent < 0) {
      return "priorExponent has to be zero or a positive number: zero is the uniform prior "
        + "upstream ships, and a negative one would aim the search at what the model called "
        + "a dead end";
    }
    if (search.priorExponent > MAX_PRIOR_EXPONENT) {
      return `priorExponent ${search.priorExponent} is too large: the model's rating would `
        + "override the measured ranking rather than break its ties. 2 is upstream's own "
        + "non-zero setting";
    }
  }
  return undefined;
}

function hasJsonObjectStartingPoint(text: string | undefined): boolean {
  const trimmed = text?.trim();
  if (!trimmed) return false;
  try {
    const value: unknown = JSON.parse(trimmed);
    return typeof value === "object" && value !== null && !Array.isArray(value);
  } catch {
    return false;
  }
}

/** The scoring modes `measureOf` can build a measure for. The tool's own schema
 *  offers the same set; this list is what a refusal can name, so one place
 *  decides the accepted values and the sentence that reports them. */
const PROPOSAL_MODES = [
  "dataset_metric", "test_gate", "custom_script", "llm_judge", "npu_job",
] as const;

function isProposalMode(value: unknown): value is EvolveRunProposal["mode"] {
  return typeof value === "string" && (PROPOSAL_MODES as readonly string[]).includes(value);
}

/** Why a proposal's `mode` cannot be used, in the terms its author can act on. */
function modeProblem(mode: unknown): string {
  const named = mode === undefined || mode === null
    ? "mode is missing"
    : `mode ${JSON.stringify(mode)} is not recognised`;
  return `${named}; it has to be one of ${PROPOSAL_MODES.join(", ")}. The scoring mode decides `
    + "how a candidate is measured, so a run without one has no scorecard to rank by";
}

function shapeOf(proposal: EvolveRunProposal): string | undefined {
  // Checked first: every branch below reads the mode, and a proposal without
  // one used to fall all the way through `measureOf` and crash preflight with
  // `Cannot read properties of undefined (reading 'kind')` (#1318).
  if (!isProposalMode(proposal.mode)) return modeProblem(proposal.mode);
  const needsStart = proposal.mode !== "test_gate";
  if (needsStart && !proposal.startingPointPath && !proposal.startingPointText?.trim()) {
    return "there is no starting point. Point startingPointPath at a file in the workspace, "
      + "or write the starting point into startingPointText";
  }
  const waveMinimum = proposal.workers * EVOLVE_EXPANSIONS_PER_WORKER;
  if (proposal.algorithm !== "cdr" && proposal.expansions < waveMinimum) {
    return `${proposal.workers} workers needs at least ${waveMinimum} expansions, or `
      + "the first wave spends most of the budget forking only the root and the tree stays flat";
  }
  const tuning = shapeOfSearchTuning(proposal.search);
  if (tuning) return tuning;
  if (proposal.mode === "dataset_metric") {
    if (!proposal.datasetPath) return "dataset_metric needs a CSV";
    if (!proposal.targetColumn) return "dataset_metric needs the column to predict";
    if (!proposal.metric) return "dataset_metric needs a metric";
    if (!proposal.split) return "dataset_metric needs a split";
    if (proposal.split.gateShards < MIN_GATE) {
      return `only ${proposal.split.gateShards} held-out shards cannot tell an improvement `
        + "from noise";
    }
    const thin = splitTooThin(proposal.split);
    if (thin) return thin;
  }
  if (proposal.mode === "custom_script") {
    if (proposal.evaluatorSource?.trim() && proposal.evaluatorPath?.trim()) {
      return "custom_script takes evaluatorSource or evaluatorPath, not both — pass the text "
        + "inline, or point at the file that holds it";
    }
    if (!proposal.evaluatorSource?.trim() && !proposal.evaluatorPath?.trim()) {
      return "custom_script needs an evaluator script: write it into evaluatorSource, or put "
        + "it in a workspace file and point evaluatorPath at it";
    }
    if (!proposal.split) {
      return "custom_script needs a split, and its shard count has to match the one the "
        + "script slices";
    }
    if (proposal.split.gateShards < MIN_GATE) {
      return `only ${proposal.split.gateShards} held-out shards cannot tell an improvement `
        + "from noise";
    }
    const thin = splitTooThin(proposal.split);
    if (thin) return thin;
  }
  if (proposal.mode === "llm_judge") {
    if (!proposal.rubric?.trim()) return "llm_judge needs a rubric";
    if (!proposal.split) {
      return "llm_judge needs a split: gateShards is how many held-out gradings the median "
        + "is taken over";
    }
    if (proposal.split.gateShards < MIN_JUDGE_GATE) {
      return `only ${proposal.split.gateShards} held-out gradings cannot show whether the grading `
        + "is wobbling";
    }
  }
  if (proposal.mode === "npu_job") {
    if (proposal.evaluatorSource?.trim() && proposal.evaluatorPath?.trim()) {
      return "npu_job takes evaluatorSource or evaluatorPath, not both — pass the program text "
        + "or point at the file that holds it";
    }
    if (!proposal.evaluatorSource?.trim() && !proposal.evaluatorPath?.trim()) {
      return "npu_job needs the fixed program that computes the score: write it into "
        + "evaluatorSource, or point evaluatorPath at the file";
    }
    if (!proposal.editableFields?.length) return "npu_job needs editableFields: the JSON fields this run may change";
  }
  if (proposal.mode === "test_gate") {
    if (!proposal.testCmd?.trim()) return "test_gate needs the command that runs the tests";
    if (!proposal.frozenGlobs?.length) {
      return "test_gate must freeze the test paths, or the shortest path to a higher score is "
        + "to weaken the tests";
    }
    if (!proposal.entrypointPath) return "test_gate needs the file a candidate replaces";
  }
  return undefined;
}

function describe(issues: PreflightIssue[]): string {
  return issues.map((issue) => `${issue.message}（${issue.fix}）`).join("；");
}

const DEFAULT_SPLIT: EvolveSplit = {
  gateShards: 4, rolloutShards: 4, seed: 0, shardRows: 1, testShards: 0, trainRows: null,
};

const DEFAULT_CASE_SPLIT: EvolveCaseSplit = {
  gateGroups: 4, rolloutGroups: 4, testGroups: 0,
};

/** The proposal's own text and paths, resolved into a goal. */
async function assembleGoal(
  proposal: EvolveRunProposal, deps: ProposalDeps, sandbox: EvolveSandboxCapability,
): Promise<EvolveGoal> {
  const now = new Date().toISOString();
  const split = proposal.split ?? DEFAULT_SPLIT;
  // Freeze the effective parent settings rather than independently defaulting
  // background mutations to disabled. The budget follows this same mode.
  const requestedThinking = proposal.thinking ?? deps.thinking ?? "auto";
  // "Off" is a budget plan only if the endpoint carries the request. A model on
  // a dialect with no thinking-control field ignores it and reasons anyway, and
  // the ceiling is then spent on hidden tokens: a custom gateway returned
  // exactly at 16k with no content on every expansion. Record what will
  // actually happen, so the ceiling and pre-flight's floor agree with the
  // model's behaviour rather than with the setting it was asked for.
  const thinking = requestedThinking === "disabled" && deps.thinkingSupported === false
    ? "enabled"
    : requestedThinking;
  // Keep the parent Run's effort in the frozen goal for `auto` as well. The
  // sidecar omits it at the provider boundary while auto is active; retaining
  // it here keeps the run snapshot complete and preserves the high fallback
  // when no effort was supplied. Disabled thinking remains effort-free because
  // strict providers reject an effort beside `thinking: disabled`.
  const thinkingEffort = thinking === "disabled"
    ? undefined
    : proposal.thinkingEffort ?? deps.thinkingEffort ?? "high";

  const startCas = proposal.mode === "test_gate"
    ? await storePath(deps, "entrypointPath", proposal.entrypointPath!)
    : proposal.startingPointPath
      ? await storePath(deps, "startingPointPath", proposal.startingPointPath)
      : await deps.store({ content: proposal.startingPointText! });

  // Validate the bytes that the run will actually execute. A starting point
  // can come from either inline text or a workspace path; checking only the
  // proposal text rejects valid JSON files and would let a later file change
  // alter what the directed search starts from.
  if (proposal.mode !== "test_gate" && proposal.editableFields?.length) {
    let text: string;
    try {
      text = await deps.readText(startCas);
    } catch (error) {
      throw new ProposalRefusal(`the starting point was stored but cannot be read back: ${
        error instanceof Error ? error.message : String(error)}`);
    }
    if (!hasJsonObjectStartingPoint(text)) {
      throw new ProposalRefusal("editableFields requires a JSON object starting point; directed candidates without one "
        + "cannot use directed-search fields");
    }
  }

  // The scoring definition goes into the store and into `frozen`, which is what
  // stops a candidate rewriting what marks it. Same treatment for a rubric and
  // an evaluator: both are the scoring, in different languages.
  const scoringCas = proposal.mode === "llm_judge"
    ? await deps.store({ content: proposal.rubric! })
    : proposal.mode === "npu_job"
      ? proposal.evaluatorPath?.trim() && !proposal.evaluatorSource?.trim()
        ? await storePath(deps, "evaluatorPath", proposal.evaluatorPath)
        : await deps.store({ content: proposal.evaluatorSource! })
      : proposal.mode === "custom_script"
        ? await storeEvaluator(proposal, deps)
      : "";

  const measure = await measureOf(proposal, deps, split, scoringCas);
  const criterion: ScorecardCriterion = {
    direction: proposal.mode === "dataset_metric" ? (proposal.direction ?? "minimize") : "maximize",
    id: proposal.mode === "dataset_metric" ? (proposal.metric ?? "score") : "score",
    measure,
    name: proposal.howScored.slice(0, 60),
    normalize: normalizeOf(proposal),
    weight: 1,
  };

  const algorithm = proposal.algorithm ?? "puct";
  return {
    algorithm,
    baselineProgramCas: startCas,
    // Stated, never omitted: the run card reads this to say whether the search
    // was designed with pauses, and an absent field would only be read as
    // "confirm" anyway. An older client that never sends it keeps the old
    // behaviour.
    checkpointMode: proposal.checkpointMode ?? "confirm",
    // Written only when this run really does execute candidates unconfined.
    // The proposal's flag alone is not enough, twice over: it is the model's
    // argument rather than the user's answer, and a host with a sandbox that
    // somehow received it is still isolated — a goal claiming otherwise would
    // put a warning badge on a safe run.
    ...(sandbox.backend === "direct" && proposal.allowUnisolated === true && deps.approvedUnisolated
      ? { allowUnisolated: true }
      : {}),
    budget: {
      candidateTimeoutSeconds: proposal.mode === "npu_job" ? NPU_CANDIDATE_TIMEOUT_SECONDS : EVOLVE_CANDIDATE_TIMEOUT_SECONDS,
      expansions: proposal.expansions,
      maxCostCents: 0,
      maxSeconds: proposal.mode === "npu_job" ? NPU_MAX_SECONDS : DEFAULT_MAX_SECONDS,
      maxTokens: proposal.mode === "npu_job" ? NPU_MAX_TOKENS : DEFAULT_MAX_TOKENS,
      // Enough for a reasoning model to think *and* answer when thinking is on;
      // a ceiling below that produced whole runs of hidden reasoning and no
      // program, which read as a model that could not write code. Keyed on the
      // algorithm because OpenEvolve's floor is higher than PUCT's — written as
      // one number once, the path refused its own default.
      maxTokensPerCall: perCallCeiling(algorithm, thinking),
      workers: proposal.workers,
    },
    frozen: scoringCas ? [scoringCas] : [],
    modelId: deps.modelId,
    ...(proposal.packages?.length ? { packages: proposal.packages } : {}),
    ...(proposal.search ? { search: proposal.search } : {}),
    scorecard: {
      aggregate: "weighted_sum",
      confirmedAt: now,
      confirmedBy: "agent",
      constraints: [],
      criteria: [criterion],
      derivedFrom: { draftRunId: "", statement: proposal.statement },
      hash: `sha256:agent-${proposal.mode}-${(scoringCas || startCas).slice(-12)}-${split.seed}`,
      schemaVersion: 1,
      ...(proposal.editableFields?.length
        ? { direction: { editable: proposal.editableFields } } : {}),
      // A graded scorer rarely reaches 0.999, and at the default every rollout
      // asks for a proposal and the run reports below-threshold — which reads
      // as the reflector failing when nothing was ever counted as done. The
      // per-mode values live in the schema, so a fifth scoring mode gets its
      // threshold from one place instead of two that drift apart.
      solvedThreshold: SOLVED_THRESHOLD_BY_SCORING[proposal.mode],
    },
    schemaVersion: 2,
    statement: proposal.statement,
    target: targetOf(proposal, startCas),
    thinking,
    thinkingEffort,
  };
}

function normalizeOf(proposal: EvolveRunProposal): ScorecardCriterion["normalize"] {
  if (proposal.mode !== "dataset_metric") return { kind: "identity" };
  const kind = proposal.normalize ?? "reciprocal";
  // `clamp` needs bounds the proposal has no field for; anything asking for it
  // gets the shape that expresses the same intent without them.
  return kind === "clamp" ? { kind: "reciprocal" } : { kind };
}

function targetOf(proposal: EvolveRunProposal, startCas: string): EvolveGoal["target"] {
  if (proposal.mode === "test_gate") {
    return {
      entrypoint: proposal.entrypointPath ?? "",
      kind: "program",
      programId: proposal.entrypointPath ?? "",
    };
  }
  if (proposal.mode === "llm_judge") {
    return { contentCas: startCas, kind: "text", label: proposal.statement.slice(0, 60) };
  }
  return {
    entrypoint: proposal.mode === "custom_script" ? "candidate.py" : "main.py",
    kind: "program",
    programId: startCas,
  };
}

/** Resolve names before freezing the scorecard; the proxy accepts IDs only. */
function resolveJudgeModel(requested: string | undefined, deps: ProposalDeps): string {
  const value = requested?.trim() || deps.modelId;
  const models = deps.models?.();
  if (!models) return value;
  const exact = models.find(model => model.id === value);
  const matches = exact ? [exact] : models.filter(model => model.name === value || model.model === value);
  if (matches.length !== 1) {
    throw new ProposalRefusal(`${matches.length ? "Ambiguous" : "Unknown"} judgeModelId: ${value}. Use a registered model ID: ${models.map(model => `${model.id} (${model.name})`).join(", ")}`);
  }
  if (!matches[0]!.hasApiToken) throw new ProposalRefusal(`Judge model ${matches[0]!.id} has no API token. Configure its credentials before starting.`);
  return matches[0]!.id;
}

async function measureOf(
  proposal: EvolveRunProposal,
  deps: ProposalDeps,
  split: EvolveSplit,
  scoringCas: string,
): Promise<EvolveScoring> {
  switch (proposal.mode) {
    case "dataset_metric": {
      const datasetCas = await storePath(deps, "datasetPath", proposal.datasetPath!);
      return {
        datasetCas: [datasetCas],
        kind: "dataset_metric",
        metric: {
          direction: proposal.direction ?? "minimize",
          name: proposal.metric ?? "mae",
        },
        split,
        target: proposal.targetColumn!,
      };
    }
    case "custom_script":
      return {
        kind: "custom_script", scriptCas: scoringCas, split, timeoutSeconds: 180,
      };
    case "npu_job":
      return { kind: "npu_job", scriptCas: scoringCas, timeoutSeconds: NPU_CANDIDATE_TIMEOUT_SECONDS };
    case "llm_judge":
      return {
        blind: true,
        judgeModelId: resolveJudgeModel(proposal.judgeModelId, deps),
        kind: "llm_judge",
        rubricCas: scoringCas,
        samplesPerCandidate: 1,
        scale: { max: proposal.scaleMax ?? 10, min: 0 },
        split: { ...split, shardRows: 1, trainRows: null },
        dispersion: "stddev",
        varianceThreshold: 0.2,
      };
    case "test_gate":
      return {
        caseSplit: proposal.caseSplit ?? DEFAULT_CASE_SPLIT,
        entrypoint: [proposal.entrypointPath ?? ""],
        frozen: proposal.frozenGlobs ?? [],
        kind: "test_gate",
        testCmd: proposal.testCmd!.split(/\s+/).filter(Boolean),
      };
    default:
      // Unreachable through `startProposedRun` — `shapeOf` refuses an unknown
      // mode before the goal is assembled — but this is the reader that threw
      // the TypeError in #1318 when a proposal reached it without one. Answer
      // with a refusal naming the field so any other caller stays recoverable.
      throw new ProposalRefusal(modeProblem(proposal.mode));
  }
}

/**
 * A finished search, reduced to what is worth saying out loud.
 *
 * Read from the event log rather than the run record: the record carries
 * counters, and what a person wants is the shape of the outcome — did it beat
 * the start, by how much, and on the split that never took part. The last of
 * those is the only number quotable outside the run.
 */
export function summariseRun(
  run: { candidates?: number; id: string; status: EvolveRunStatus; tokens?: number },
  events: Array<{ event: Record<string, unknown> }>,
): EvolveRunSummary {
  let baselineScore: number | null = null;
  let bestScore: number | null = null;
  let bestTestScore: number | null = null;
  let bestChange: string | undefined;
  let note: string | undefined;
  let stoppedEarly: string | undefined;
  // The winner is the node the engine names in `search_finished`, the same one
  // the orchestrator publishes; `null` there means nothing beat the seed. A
  // search still running has no winner yet.
  const hashByNode = new Map<number, string>();
  let bestNodeIndex: number | null | undefined;

  for (const { event } of events) {
    const kind = event.type;
    if (kind === "seeded" && typeof event.baselineScore === "number") {
      baselineScore = event.baselineScore;
    }
    if (kind === "expanded" && event.valid === true && typeof event.score === "number") {
      if (bestScore === null || event.score > bestScore) {
        bestScore = event.score;
        bestChange = typeof event.changeSummary === "string" ? event.changeSummary : undefined;
      }
    }
    if (kind === "expanded" && typeof event.nodeIndex === "number" && typeof event.codeHash === "string") {
      hashByNode.set(event.nodeIndex, event.codeHash);
    }
    if (kind === "search_finished") {
      bestNodeIndex = typeof event.bestNodeIndex === "number" ? event.bestNodeIndex : null;
      if (typeof event.bestTestScore === "number") bestTestScore = event.bestTestScore;
      // A run that made 8 of its 20 expansions reports `succeeded` and a real
      // improvement, and nothing in the summary says it stopped a third of the
      // way in — which is the first thing anyone asks on seeing the tree. The
      // engine deliberately keeps quiet in the log about ordinary endings, so
      // this is where the shortfall becomes sayable.
      //
      // Measured in attempts, the population the round budget counts: a model
      // call that never returned still spent a round, so counting archive
      // growth called a completed six-round run truncated (#1457). Events
      // persisted before `attempts` existed fall back to the old arithmetic.
      const planned = typeof event.expansionsPlanned === "number" ? event.expansionsPlanned : null;
      const made = typeof event.attempts === "number"
        ? event.attempts
        : typeof event.candidates === "number" ? event.candidates - 1 : null;
      if (planned !== null && made !== null && made < planned) {
        const why = typeof event.stopReason === "string" && event.stopReason
          ? event.stopReason
          : "unknown";
        stoppedEarly = `planned ${planned} expansions, made ${made}; it stopped because ${why}`;
      }
    }
    // A run can finish `succeeded` having learned nothing — every score
    // identical, or nothing valid at all. The engine says so in a log line, and
    // that line is the most important thing about such a run.
    if (kind === "log" && (event.level === "warn" || event.level === "error")
      && typeof event.message === "string") {
      note = event.message;
    }
  }

  // Node 0 is the seed: it winning means nothing beat the starting point.
  const bestCodeHash = typeof bestNodeIndex === "number" && bestNodeIndex !== 0
    ? hashByNode.get(bestNodeIndex)
    : undefined;

  return {
    baselineScore,
    bestChange,
    bestCodeHash,
    bestScore,
    bestTestScore,
    candidates: run.candidates ?? 0,
    id: run.id,
    note,
    status: run.status,
    stoppedEarly,
    tokens: run.tokens ?? 0,
  };
}
