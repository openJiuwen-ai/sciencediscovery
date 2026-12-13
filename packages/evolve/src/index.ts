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
 * `/evolve-design` as a capability package: the LLM tools and nothing else.
 *
 * Registered the way `plan` is — the composition root builds the runtime
 * and hands it over once; a deployment that does not build one simply gets no
 * tools. Before this, `WorkspaceAgentOptions` declared the two callbacks,
 * `createWorkspaceTools` constructed the tools, `buildTools` forwarded the two
 * fields by hand, and `EvolveToolDeps` was threaded through `executeAgentRun`,
 * `scheduleSessionRuns` and `streamAgentRun`. Five places had to agree, and
 * when one of them silently did not — an upstream route added a
 * `scheduleSessionRuns` call site without the deps — the tools vanished from
 * that path with no type error and no failing behaviour, only a missing
 * capability. Four of those five places are gone; the fifth — one factory,
 * still positional through the run layer — is declared required-but-nullable
 * there, so the omission that used to be silent is now a compile error.
 *
 * The runtime is per turn, not per process: `emit`, `beginExternalWait` and
 * `sessionId` all belong to the turn that is running. That is why the export
 * is a factory over a runtime rather than a value like `planRepository`.
 */

import { Type } from "typebox";

import { EVOLVE_EXPANSIONS_MAX, EVOLVE_EXPANSIONS_MIN, EVOLVE_WORKERS_MAX, EVOLVE_WORKERS_MIN } from "@sciencediscovery/schema";
import type {
  EvolveBudgetPlan,
  EvolveRunProposal,
  EvolveRunProposalResult,
  EvolveRunSummary,
  ModelThinkingEffort,
  ModelThinkingMode,
} from "@sciencediscovery/schema";
import type { AgentTool } from "@sciencediscovery/tools";

/** Outcome of asking to stop a search. `stopping` is true only when the run was
 *  still active; an already-finished run comes back with its final status. */
export interface EvolveRunStopResult {
  runId: string;
  status: string;
  stopping: boolean;
}

export {
  evolveCommandApprovesUnisolated,
  isEvolveCommand,
  latestEvolveCommandApprovesUnisolated,
} from "./command.js";

/** What the tools need from the turn that is running them. */
export interface EvolveToolRuntime {
  /** Shapes one sentence of the create tool's description; the approval card
   *  is the user's, so the tool has to say which one they will see. */
  approvalMode?: "always_allow" | "ask_for_dangerous" | "auto";
  /** Validate the proposal, run the discrimination probe, start the run. */
  createEvolveRun(input: EvolveRunProposal, signal?: AbortSignal): Promise<EvolveRunProposalResult>;
  /** The numbers `createEvolveRun` will apply for this session's model. Read
   *  before the spend checkpoint, not after: a ceiling the user was never told
   *  about is the difference between an approved budget and an accident. */
  getEvolveBudget(input: { thinking?: ModelThinkingMode; thinkingEffort?: ModelThinkingEffort }): Promise<EvolveBudgetPlan>;
  /** Read one finished or running search back into the conversation. */
  getEvolveRun(runId?: string): Promise<EvolveRunSummary>;
  /** Ask the orchestrator to stop a running search. Optional so a deployment
   *  that cannot stop a run simply does not offer the tool. */
  stopEvolveRun?(runId: string): Promise<EvolveRunStopResult>;
  getIdeaResearch?(researchId?: string): Promise<unknown>;
  createIdeaResearch?(input: {objective: string; materials: string}): Promise<unknown>;
}

/**
 * The capability's tools, or an empty list when the deployment has no evolve
 * runtime. Mirrors `createPlanLifecycleTools`: the caller spreads the result
 * into the tool registry, so "not registered" and "registered" differ by one
 * expression at the composition root and by nothing anywhere else.
 */
export function createEvolveTools(runtime?: EvolveToolRuntime): AgentTool[] {
  if (!runtime) return [];
  const tools: AgentTool[] = [];
  const effortParameter = Type.Optional(Type.Union([
    Type.Literal("low"), Type.Literal("medium"), Type.Literal("high"), Type.Literal("xhigh"), Type.Literal("max"),
  ], { description: "Inherits the parent Run's thinking effort; defaults to high when absent. Explicit values override inheritance." }));
  const getEvolveParameters = Type.Object({
    runId: Type.Optional(Type.String({
      description: "The id create_evolve_run returned (a UUID). Omit it to read this "
        + "session's most recent search — which is usually what \"how did it go\" means. "
        + "Do not invent one.",
      maxLength: 200, minLength: 1,
    })),
  });
  const getEvolveRun: AgentTool<typeof getEvolveParameters> = {
    description:
      "Read an evolution search's outcome: status, how many candidates ran, the best score "
      + "against the starting point, and the score on the test split that never took part in "
      + "the search. Once a search has finished and beaten its starting point, the result also "
      + "carries the winning candidate's full text in a <best_candidate> block, and `resultArtifact`, "
      + "the artifact whose version 2 is that winner (version 1 is the starting point). To apply it, "
      + "write that text to the file it replaces; never rebuild it from `bestChange`, which is one "
      + "line and yields a program nobody scored. If the block says it was cut, read the rest from "
      + "`resultArtifact`. Call this when the user asks how a search went, or before summarising one "
      + "— a search runs for minutes after the turn that started it, so its result is never in "
      + "your context. Never describe an outcome you have not read. Do NOT call this to wait "
      + "for a search you just started: end that turn instead. The run's card streams live "
      + "progress to the user on its own, and polling here shows them nothing new while "
      + "spending the budget the search itself needs.",
    execute: async (_toolCallId, params) => {
      const summary = await runtime.getEvolveRun(params.runId);
      // The text goes out as its own block. Inside the JSON it would arrive as one
      // line of escaped newlines and quotes, which is what a person cannot read and
      // a model has to unescape before it can write the file back.
      const { bestSource, ...figures } = summary;
      const text = [JSON.stringify(figures)];
      if (summary.usageUnknown) {
        // The figures alone would let `tokens: 0` pass for an exact spend. Say
        // what the number is so the agent reports it as unknown (#1680 review).
        text.push("Token usage was not fully reported by the provider: `tokens` is a lower bound, "
          + "not an exact total. Tell the user the spend is unknown instead of reporting that number as the total.");
      }
      if (bestSource !== undefined) {
        const cut = summary.bestSourceTruncated
          ? ` (first ${bestSource.length} of ${summary.bestSourceTruncated.chars} characters; the rest is in ${summary.resultArtifact ?? "the result artifact"})`
          : "";
        text.push(`<best_candidate${cut ? ` truncated="true"` : ""}>${cut}\n${bestSource}\n</best_candidate>`);
      }
      return { content: [{ type: "text", text: text.join("\n") }], details: summary };
    },
    label: "Read evolution run",
    name: "get_evolve_run",
    parameters: getEvolveParameters,
  };
  tools.push(getEvolveRun);
  const budgetParameters = Type.Object({
    thinkingEffort: effortParameter,
    thinking: Type.Optional(Type.Union([Type.Literal("auto"), Type.Literal("enabled"), Type.Literal("disabled")], {
      description: "The thinking setting you plan to propose. Omit to inherit the parent Run. "
        + "On an endpoint that cannot stop thinking both answers give the same ceiling, and "
        + "the reply says why.",
    })),
  });
  const getEvolveBudget: AgentTool<typeof budgetParameters> = {
    description:
      "Read the budget a search on this session's model will actually get, before the checkpoint that "
      + "asks the user to spend. Returns the thinking setting the run will record, the per-call token "
      + "ceiling for each algorithm, the run's total token cap and its wall-clock cap. Call it when you "
      + "present the run shape: the user is approving a budget, and the per-call ceiling times the "
      + "expansion count is what decides whether the search can finish. Do not estimate these from the "
      + "model name, and do not carry over numbers from a previous run on a different model.",
    execute: async (_toolCallId, params) => {
      const plan = await runtime.getEvolveBudget({ thinking: params.thinking, thinkingEffort: params.thinkingEffort });
      const ceilings = Object.entries(plan.perCallCeiling).sort(([a], [b]) => a.localeCompare(b))
        .map(([algorithm, ceiling]) => `${algorithm} ${ceiling}`).join(", ");
      const text = [
        `Model: ${plan.model ?? "(none on this session)"}`,
        `Thinking the run will record: ${plan.thinking.effective}${
          plan.thinking.note ? ` — ${plan.thinking.note}` : ""}`,
        `Thinking effort: ${plan.thinking.effort ?? "provider default"}`,
        `Per-call ceiling: ${ceilings} tokens`,
        `Run total: ${plan.totalTokenCap} tokens, ${plan.maxSeconds}s`,
        // The checkpoint is the money gate. These numbers exist to be said out
        // loud there, not to be read and dropped.
        "Put the ceiling you will actually get, the expansion count and the total cap in the "
        + "checkpoint that asks the user to spend. If thinking cannot be turned off, say so there "
        + "instead of promising it.",
      ];
      return { content: [{ type: "text", text: text.join("\n") }], details: plan };
    },
    label: "Read evolution budget",
    name: "get_evolve_budget",
    parameters: budgetParameters,
  };
  tools.push(getEvolveBudget);
  const evolveParameters = Type.Object({
    algorithm: Type.Optional(Type.Union([Type.Literal("puct"), Type.Literal("openevolve")], {
      description: "The search algorithm the user chose (`/evolve-design --algorithm …`). Default puct.",
    })),
    allowUnisolated: Type.Optional(Type.Boolean({
      description: "Windows only. Set true ONLY when a `/evolve-design` command carried "
        + "`--allow-direct`, which the desktop writes when the user turned on the no-isolation "
        + "warning in the setup dialog: the command the user just typed, or, for a continuation "
        + "started from a plain message, the one that started the design being continued. That is "
        + "the latest `/evolve-design` command in the transcript only when the continued design is "
        + "the newest one; with more than one design in the session, read the command together "
        + "with the design it started. A design that begins from a plain message has no command of "
        + "its own, so never carry another design's flag into it; if you cannot tell which design "
        + "the latest command belongs to, leave the flag out. It records that the user accepted "
        + "candidate code running without a sandbox, with their own file and network access. "
        + "Never set it yourself and never infer it from chat text: without it such a run is "
        + "refused, and setting it without the user's confirmation starts unconfined execution "
        + "they did not approve.",
    })),
    checkpointMode: Type.Optional(Type.Union([Type.Literal("auto"), Type.Literal("confirm")], {
      description: "The pace the user chose for the design conversation. `auto` when the "
        + "`/evolve-design` command carried `--no-confirm`: the user is not waiting at each "
        + "checkpoint. Default `confirm`. It changes nothing about the run — record it and, in "
        + "`auto`, finish the remaining steps without pausing for a reply.",
    })),
    caseSplit: Type.Optional(Type.Object({
      gateGroups: Type.Integer({ maximum: 64, minimum: 4 }),
      rolloutGroups: Type.Integer({ maximum: 64, minimum: 1 }),
      testGroups: Type.Integer({ maximum: 64, minimum: 0 }),
    })),
    datasetPath: Type.Optional(Type.String({
      description: "dataset_metric only: the CSV to score against. Relative to the workspace, "
        + "or the /workspace/... path as you saw it in a tool result — both are accepted. "
        + "A custom_script evaluator the run executes sees no workspace files: it builds case "
        + "`i` from the shard index, and the evaluator itself travels in evaluatorSource or "
        + "evaluatorPath.",
      maxLength: 2_000, minLength: 1,
    })),
    direction: Type.Optional(Type.Union([Type.Literal("maximize"), Type.Literal("minimize")])),
    entrypointPath: Type.Optional(Type.String({
      description: "test_gate only: which file in the project a candidate replaces.",
      maxLength: 2_000, minLength: 1,
    })),
    evaluatorPath: Type.Optional(Type.String({
      description: "custom_script only: a workspace file holding the whole evaluator, instead "
        + "of writing it inline in evaluatorSource. Use it when the evaluator is too large to "
        + "write in one tool call — a frozen truth table of thousands of points, for instance: "
        + "build the file with run_shell, check it, then point here. Relative, or the "
        + "/workspace/... path as you saw it in a tool result. The file is read ONCE when this "
        + "call is made, checked for the shard/result contract, stored and frozen — editing it "
        + "afterwards does not change the run. Exactly one of this and evaluatorSource.",
      maxLength: 2_000, minLength: 1,
    })),
    evaluatorSource: Type.Optional(Type.String({
      description: "custom_script only: the whole evaluator, verbatim. Use evaluatorPath "
        + "instead when it is too large to write in one call. It is executed as a "
        + "script with __name__ == \"__main__\" (runpy.run_path), with the scratch directory "
        + "first on sys.path — so top-level code runs, a `if __name__ == \"__main__\":` guard "
        + "runs, and `import candidate` resolves. It runs ALONE in that "
        + "scratch directory with the candidate — it cannot see the workspace and cannot be "
        + "given a data file, so it BUILDS case `i` from the shard index rather than reading "
        + "it. Import the candidate "
        + "as `candidate` — guard that import, since a broken candidate can raise there, "
        + "before any per-case try/except can reach it, and score it WORST (0.0 on a "
        + "larger-is-better scale) rather than best; score only the shards listed in "
        + "SCIENCE_AGENT_SHARDS (the shard is "
        + "an index, and what index i means is the evaluator's choice — generate case i, or "
        + "look it up); write {\"valid\": true, \"metrics\": {\"score\": 0.83}} to the path "
        + "in SCIENCE_AGENT_RESULT. With a user-confirmed JSON baseline, read candidate bytes as data via "
        + "json.load(open(os.environ[\"SCIENCE_AGENT_CANDIDATE\"])) instead of importing candidate. "
        + "Score is 0-1, larger is better. Also write an `error` "
        + "string carrying each failure's own MESSAGE — repr(e) or a trimmed "
        + "traceback.format_exc(), never bare type(e).__name__: that is the only channel to "
        + "whoever writes the next candidate, and six identical \"IndexError\"s give it "
        + "nothing to fix, so it discards the approach and re-rolls instead of repairing.",
      maxLength: 200_000, minLength: 1,
    })),
    editableFields: Type.Optional(Type.Array(Type.String({ maxLength: 80, minLength: 1 }), { maxItems: 50, description: "Top-level JSON fields a directed search may change; requires a JSON-object starting point." })),
    expansions: Type.Integer({ maximum: EVOLVE_EXPANSIONS_MAX, minimum: EVOLVE_EXPANSIONS_MIN }),
    frozenGlobs: Type.Optional(Type.Array(Type.String({ maxLength: 500, minLength: 1 }), { maxItems: 50 })),
    howScored: Type.String({ maxLength: 400, minLength: 1 }),
    judgeModelId: Type.Optional(Type.String({
      description: "llm_judge only: the id of the configured model that grades. Leave it out to grade with this Run's "
        + "model. An id, not a model name or a display name.",
      maxLength: 200, minLength: 1,
    })),
    metric: Type.Optional(Type.String({
      description: "dataset_metric only: accuracy / mae / r2 / rmse / seconds.",
      maxLength: 40, minLength: 1,
    })),
    mode: Type.Union([
      Type.Literal("dataset_metric"), Type.Literal("test_gate"),
      Type.Literal("custom_script"), Type.Literal("llm_judge"), Type.Literal("npu_job"),
    ], {
      description: "Take the first that fits, in this order. dataset_metric: cases with known "
        + "answers and a number to move — generate the table if it does not exist yet, that is "
        + "still this mode. test_gate: correctness pinned down by tests, and whenever the user "
        + "says \"write tests\" or \"make these pass\". custom_script: the FALLBACK, for when "
        + "neither fits — you write and own the measuring apparatus, so every mistake in it is "
        + "yours, and the framework can no longer do the splitting or the freezing for you. "
        + "llm_judge: only when quality is a reading rather than a computation. "
        + "npu_job: the fixed evaluator runs on this conversation's selected runner. "
        + "The starting point is JSON. editableFields names the fields that may change.",
    }),
    normalize: Type.Optional(Type.Union([
      Type.Literal("identity"), Type.Literal("reciprocal"),
      Type.Literal("relative_to_baseline"), Type.Literal("clamp"),
    ])),
    packages: Type.Optional(Type.Array(Type.String({ maxLength: 80, minLength: 1 }), { maxItems: 20 })),
    risks: Type.Optional(Type.Array(Type.String({ maxLength: 400, minLength: 1 }), { maxItems: 2 })),
    rubric: Type.Optional(Type.String({ maxLength: 100_000, minLength: 1 })),
    scaleMax: Type.Optional(Type.Number({ maximum: 100, minimum: 1 })),
    search: Type.Optional(Type.Object({
      cPuct: Type.Optional(Type.Number({
        description: "Exploration constant, default 1.0. Exploitation is the candidate's RANK "
          + "in [0,1]; this scales the exploration term against it, and that term is worth "
          + "about cPuct/sqrt(nodes) at one visit — so it decides between candidates the "
          + "ranking left close together and never overturns a clear one. Lower (0.3-0.7) "
          + "when the gate is large enough to trust and the budget is small: climb the "
          + "lineage that works. Higher (1.5-2.5) when the scoring is noisy or several "
          + "candidates keep tying, which means the ranking is not telling you much. Leave "
          + "it out when neither is true.",
        maximum: 10, minimum: 0.01,
      })),
      priorExponent: Type.Optional(Type.Number({
        description: "How sharply the model's own rating of a direction aims the search, "
          + "default 0. At 0 nothing is asked and every node gets the uniform 1/N — that is "
          + "upstream and it is fine. Above 0 the mutation prompt gains one line asking the "
          + "model to end its reply with PROMISE: <n> (1-10, how far this APPROACH could go "
          + "after further work, not how good this draft is), and that number becomes the "
          + "prior. It rides the reply the search was already paying for, so it costs no "
          + "extra call. 2 is upstream's own non-zero setting: a candidate rated 8 against a "
          + "mean of 5.5 then gets 2.12x the exploration term and a dead end rated 2 gets "
          + "0.13x — aiming rather than merely widening. Set it when you expect the model to "
          + "be able to tell a promising direction from a dead end on THIS task; leave it at "
          + "0 when you do not.",
        maximum: 4, minimum: 0,
      })),
    }, {
      description: "How the search spends its exploration budget. Omit unless something about "
        + "THIS task argues against the defaults — they are upstream's and they are fine.",
    })),
    split: Type.Optional(Type.Object({
      // The gate is what every candidate's score is measured on — what the
      // tree ranks and selects by — so it is the split that must be largest,
      // and the floor under it is the highest of the three. Judged scorecards
      // pay a model call per shard, so the schema floor is 4 (`llm_judge`);
      // proposal/preflight still enforce 8 for deterministic modes.
      gateShards: Type.Integer({ maximum: 64, minimum: 4 }),
      // Minimum 4, like the gate. These are what the tree ranks candidates
      // with, and one of them means every candidate is compared on a single
      // measurement — a coarse metric then gives them all the same number.
      // Observed: rolloutShards 1, five candidates, all exactly 0.6000.
      rolloutShards: Type.Integer({ maximum: 64, minimum: 4 }),
      seed: Type.Integer({ maximum: 2 ** 31, minimum: 0 }),
      shardRows: Type.Integer({ maximum: 100_000, minimum: 1 }),
      testShards: Type.Integer({ maximum: 64, minimum: 0 }),
      trainRows: Type.Optional(Type.Union([Type.Integer({ minimum: 1 }), Type.Null()])),
    })),
    startingPointPath: Type.Optional(Type.String({
      description: "The workspace file the search starts from and rewrites. Relative, or the "
        + "/workspace/... path as you saw it in a tool result. Use startingPointText instead "
        + "when you are writing the starting point rather than pointing at one. Whichever you "
        + "use, the seed must already contain the mechanism being improved in its feeblest "
        + "form — seed a working RLE, not an identity function; a seed with no mechanism makes "
        + "every candidate invent one from scratch, and most of those do not run.",
      maxLength: 2_000, minLength: 1,
    })),
    startingPointText: Type.Optional(Type.String({ maxLength: 200_000, minLength: 1 })),
    statement: Type.String({ maxLength: 2_000, minLength: 1 }),
    targetColumn: Type.Optional(Type.String({ maxLength: 200, minLength: 1 })),
    testCmd: Type.Optional(Type.String({ maxLength: 2_000, minLength: 1 })),
    thinking: Type.Optional(Type.Union([Type.Literal("auto"), Type.Literal("disabled"), Type.Literal("enabled")], {
      description: "Omit to inherit the parent Run's thinking mode. Explicit values override inheritance. "
        + "The budget follows the effective mode; read get_evolve_budget before proposing the search.",
    })),
    thinkingEffort: effortParameter,
    workers: Type.Integer({ maximum: EVOLVE_WORKERS_MAX, minimum: EVOLVE_WORKERS_MIN }),
  });
  const createEvolveRun: AgentTool<typeof evolveParameters> = {
    description:
      "Start an evolution search: repeatedly rewrite a program (or a piece of writing) "
      + "and keep what scores better on a held-out split. "
      + `${runtime.approvalMode === "always_allow" ? "Starts immediately." : "Creates an approval card the user confirms."} `
      + "You design the whole run — read the workspace and the conversation, then run your evaluator "
      + "**once** with run_shell, against the starting point, to confirm it executes and emits a "
      + "number. Do NOT also score a deliberately broken copy: this call runs a discrimination probe "
      + "that does exactly that on the real shards in the real sandbox, and returns both numbers. The "
      + "sandbox run_shell gives you and the candidate sandbox are different places with different shard "
      + "indices, so a local second opinion can disagree with the probe and send the turn into "
      + "reconciling them instead of into the search. When they disagree, the probe is right. "
      + "What you verify is the SCORING, never the answer: do not go "
      + "looking for a candidate that beats the starting point first — that is this tool's entire "
      + "job, and doing it by hand costs the turn and then forces you to either discard the result "
      + "or seed it, which spends the search space before the search starts. Load the evolve-design "
      + "skill first — it carries the sizing rules "
      + "and the failure modes worth knowing. Consult it, not your instincts, for how much data to "
      + "hold out.",
    execute: async (_toolCallId, params, signal) => {
      const proposal = params as unknown as EvolveRunProposal;
      const result = await runtime.createEvolveRun(proposal, signal);
      // A refusal is data, not an exception: the probe is *meant* to catch a
      // scoring scheme that cannot rank, and throwing would make the agent
      // treat its own design mistake as a broken tool.
      if (result.refusedBecause) {
        return {
          content: [{ type: "text", text: `the search did not start: ${result.refusedBecause}` }],
          details: result,
        };
      }
      const probe = result.probe;
      const verdict = probe
        ? `Discrimination probe: starting point ${probe.baseline.toFixed(4)}, ${probe.label} ${
          probe.worsened === null ? "did not run" : probe.worsened.toFixed(4)}`
        : "";
      return {
        content: [{ type: "text", text: [
          `Search created: ${result.run?.id ?? "(no id)"}`,
          verdict,
          // The last thing the model reads before deciding what to do next.
          // Left off, it waits: calls get_evolve_run, sees "running", calls it
          // again — showing the user nothing the live card is not already
          // showing them, and spending the budget the search itself needs.
          "Report those two numbers to the user and then end the turn. The search runs for "
          + "minutes to hours and its card streams live progress on its own — do not wait "
          + "for it here, and do not poll get_evolve_run.",
        ].filter(Boolean).join("\n") }],
        details: result,
      };
    },
    label: "Create evolution run",
    name: "create_evolve_run",
    parameters: evolveParameters,
    // What the run cannot be built without. The model gateway withholds a call
    // that leaves one out and asks for a complete one; a call that arrives
    // anyway (the last recovery attempt, or a caller outside the gateway) is
    // answered by `startProposedRun`'s own refusal. `mode` is first because it
    // is the one whose absence used to reach `measureOf` and crash (#1318).
    requiredArguments: ["mode", "statement", "howScored", "expansions", "workers"],
  };
  tools.push(createEvolveRun);
  // Captured once so the tool body calls a local binding: reading the optional
  // member inside the closure would need a non-null assertion that the compiler
  // already considers redundant.
  const stopRuntime = runtime.stopEvolveRun;
  if (stopRuntime) {
    const stopParameters = Type.Object({
      runId: Type.String({
        description: "The id create_evolve_run returned for the search to stop (a UUID). "
          + "Required: stopping is destructive, so there is no \"most recent\" default.",
        maxLength: 200, minLength: 1,
      }),
    });
    const stopEvolveRun: AgentTool<typeof stopParameters> = {
      description:
        "Stop a running evolution search. The search keeps spending the run's budget and keeps "
        + "its frozen scoring until it is stopped, so call this whenever the user changes the "
        + "target — a different scoring formula, a corrected evaluator, a different starting "
        + "point — **before** proposing the replacement. Never start a second search alongside "
        + "a running one: two searches on the same session split the budget, score against "
        + "different formulas and leave the user with two live panels and no way to say which "
        + "result counts. Stop first, report that it stopped, then create the new one. Ending "
        + "an already-finished search is harmless and returns its final status. Do not call "
        + "this to make a search you just started finish faster: it discards the work done "
        + "so far.",
      execute: async (_toolCallId, params) => {
        const result = await stopRuntime(params.runId);
        const text = result.stopping
          ? [`Stopping search ${result.runId}.`, "Report that to the user, then propose the replacement search if that is what they asked for."]
          : [`Search ${result.runId} is not running any more (status: ${result.status}).`, "Nothing was stopped; read it with get_evolve_run if the outcome matters."];
        return { content: [{ type: "text", text: text.join("\n") }], details: result };
      },
      label: "Stop evolution run",
      name: "stop_evolve_run",
      parameters: stopParameters,
      requiredArguments: ["runId"],
    };
    tools.push(stopEvolveRun);
  }
  if (runtime.createIdeaResearch) {
    const parameters = Type.Object({
      objective: Type.String({minLength: 1, maxLength: 16000, description: "Research task and all user constraints."}),
      materials: Type.String({maxLength: 32000, description: "Prepared evidence with source references, uncertainties and relevant supplied material. Empty only when the user explicitly skips retrieval and has supplied no evidence."}),
    });
    const create: AgentTool<typeof parameters> = {
      name: "create_idea_research", label: "Start Idea Tree research", parameters,
      description: "Start the Python Idea Tree engine when the user requests idea-tree or idea-tree-team research. First search and read relevant literature and prepare evidence, unless the user explicitly skips retrieval or supplied evidence is sufficient. Pass the prepared material here. Do not replace the engine with a plan or design/assessment Subagents. After success, report the handoff and end this turn; the existing tree card streams progress. Do not poll or start another research to wait for completion.",
      execute: async (_id, params) => {
        const result = await runtime.createIdeaResearch!(params);
        return {content: [{type: "text", text: JSON.stringify(result)}], details: result};
      },
    };
    tools.push(create);
  }
  if (runtime.getIdeaResearch) {
    const parameters = Type.Object({researchId: Type.Optional(Type.String({maxLength: 200}))});
    const getIdeaResearch: AgentTool<typeof parameters> = {
      name: "get_idea_research", label: "Read Idea Tree research", parameters,
      description: "Read this session's Idea Tree research status, stage progress and candidate findings. Omit researchId for the latest research. Use before explaining results. Python runs the iterations independently; do not poll this tool to wait, create a replacement plan, or claim these are Subagent executions.",
      execute: async (_id, params) => {
        const summary = await runtime.getIdeaResearch!(params.researchId);
        return {content: [{type: "text", text: JSON.stringify(summary)}], details: summary};
      },
    };
    tools.push(getIdeaResearch);
  }
  return tools;
}
