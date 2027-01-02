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
 * The checks that stop a run which could never have worked.
 *
 * Each one is here because its failure mode is silent or expensive: the engine
 * warns and carries on, so a misconfigured search spends its whole budget
 * before anyone can tell it apart from a search that simply found nothing.
 */

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";


import type { EvolveGoal, ModelProfile, ScorecardCriterion } from "@sciencediscovery/schema";

import { describeEvolveBudget, perCallCeiling } from "./call-budget.js";
import { endpointCanDisableThinking } from "./model-thinking.js";
import { executesCandidates, persistedGoalIssue, preflight } from "./preflight.js";
import { sandboxForPlatform } from "./sandbox.js";
import type { EvolveSandboxCapability } from "./sandbox.js";

const SANDBOX: EvolveSandboxCapability = {
  backend: "bwrap", bwrapPath: "bwrap", disableUserns: false, procMode: "proc",
};

const MODEL: ModelProfile = {
  baseUrl: "http://127.0.0.1:1", createdAt: "", hasApiToken: true, id: "model-1",
  model: "glm-5.2", name: "GLM", proxyPolicy: "inherit" as never, updatedAt: "", vision: false,
};

function goal(overrides: Partial<EvolveGoal> = {}): EvolveGoal {
  return {
    algorithm: "puct",
    baselineProgramCas: "sha256:baseline",
    budget: {
      candidateTimeoutSeconds: 60, expansions: 6, maxCostCents: 500,
      maxSeconds: 1800, maxTokens: 200_000, maxTokensPerCall: 96_000, workers: 1,
    },
    frozen: [],
    modelId: "model-1",
    scorecard: {
      aggregate: "weighted_sum",
      confirmedAt: "", confirmedBy: "", constraints: [],
      criteria: [{
        direction: "maximize", id: "f1",
        measure: {
          datasetCas: ["sha256:data"], kind: "dataset_metric",
          metric: { direction: "maximize", name: "f1" },
          split: { gateShards: 8, rolloutShards: 4, seed: 0, shardRows: 10, testShards: 4, trainRows: null },
          target: "y",
        },
        name: "macro F1", normalize: { kind: "identity" }, weight: 1,
      }],
      derivedFrom: { draftRunId: "", statement: "" },
      hash: "sha256:card", schemaVersion: 1, solvedThreshold: 0.999,
    },
    schemaVersion: 2,
    statement: "Push the score up",
    target: { entrypoint: "main.py", kind: "program", programId: "p" },
    ...overrides,
  };
}

async function codes(overrides: Partial<EvolveGoal> = {}, extra: {
  casHas?: (hash: string) => Promise<boolean>;
  model?: ModelProfile | undefined;
  sandbox?: EvolveSandboxCapability;
  thinkingSupported?: boolean;
} = {}): Promise<string[]> {
  const issues = await preflight({
    casHas: extra.casHas ?? (async () => true),
    goal: goal(overrides),
    model: "model" in extra ? extra.model : MODEL,
    sandbox: extra.sandbox ?? SANDBOX,
    thinkingSupported: extra.thinkingSupported,
  });
  return issues.map((issue) => issue.code);
}

/** The full refusal, for the cases whose wording is part of the contract. */
async function findings(overrides: Partial<EvolveGoal> = {}): Promise<Array<{ code: string; fix: string; message: string }>> {
  return preflight({ casHas: async () => true, goal: goal(overrides), model: MODEL, sandbox: SANDBOX });
}

type DatasetMeasure = Extract<ScorecardCriterion["measure"], { kind: "dataset_metric" }>;

/** Rewrite the one criterion's measure, keeping the rest of the card intact. */
function withMeasure(edit: (measure: DatasetMeasure) => DatasetMeasure) {
  const card = goal().scorecard;
  return {
    ...card,
    criteria: [{ ...card.criteria[0]!, measure: edit(card.criteria[0]!.measure as DatasetMeasure) }],
  };
}

test("executesCandidates tolerates a persisted goal with no scorecard criteria", () => {
  const missingCriteria = {
    ...goal(),
    scorecard: { ...goal().scorecard, criteria: undefined },
  } as unknown as EvolveGoal;
  assert.equal(executesCandidates(missingCriteria), false);

  const missingScorecard = { ...goal(), scorecard: undefined } as unknown as EvolveGoal;
  assert.equal(executesCandidates(missingScorecard), false);
  // The retry guard still rejects the same record instead of masking it.
  assert.match(persistedGoalIssue(missingCriteria) ?? "", /goal\.scorecard\.criteria/);
  assert.match(persistedGoalIssue(missingScorecard) ?? "", /goal\.scorecard/);
  assert.equal(persistedGoalIssue(goal()), undefined);
});

test("a well-formed run passes", async () => {
  assert.deepEqual(await codes(), []);
});

test("the token floor follows the thinking setting, not just the algorithm", async () => {
  // Measured on GLM5.2 rewriting a small program: with thinking on, 16k gave
  // 16001 output tokens and no content at all, six expansions in a row; 64k
  // still hit the cap on two calls of eight. With it off, ~1.2k per call.
  const at = (maxTokensPerCall: number) => ({ ...goal().budget, maxTokensPerCall });

  // Thinking left to the provider: the high floor applies.
  assert.ok((await codes({ budget: at(16_000) })).includes("max_tokens_too_low"));
  assert.ok((await codes({ budget: at(64_000) })).includes("max_tokens_too_low"),
    "64k was observed to cap a quarter of the calls");
  assert.equal((await codes({ budget: at(96_000) })).includes("max_tokens_too_low"), false);

  // Thinking off: demanding six figures would refuse runs that work fine.
  const quiet = { budget: at(8_000), thinking: "disabled" as const };
  assert.equal((await codes(quiet)).includes("max_tokens_too_low"), false);
  assert.ok((await codes({ ...quiet, budget: at(2_000) })).includes("max_tokens_too_low"));

  // OpenEvolve rewrites the whole genome, so its floors are higher again.
  assert.ok((await codes({ algorithm: "openevolve", budget: at(96_000) }))
    .includes("max_tokens_too_low"));
});

test("an endpoint with no thinking control cannot lower the floor by being asked", async () => {
  // The quiet floor assumes the endpoint carries the request. A plain OpenAI
  // dialect accepts "thinking off" and reasons anyway — measured on a custom
  // gateway, every call returned exactly at the 16k quiet ceiling with no
  // content at all — so the setting must not buy the lower floor there.
  const quiet = { budget: { ...goal().budget, maxTokensPerCall: 16_000 }, thinking: "disabled" as const };
  assert.deepEqual(await codes(quiet), []);
  assert.deepEqual(await codes(quiet, { thinkingSupported: false }), ["max_tokens_too_low"]);

  const issues = await preflight({
    casHas: async () => true,
    goal: goal(quiet),
    model: MODEL,
    sandbox: SANDBOX,
    thinkingSupported: false,
  });
  const issue = issues.find((candidate) => candidate.code === "max_tokens_too_low");
  assert.match(issue?.message ?? "", /no thinking-control field/);
  // Offering the setting as a way out would send the user to a knob this
  // endpoint ignores.
  assert.doesNotMatch(issue?.fix ?? "", /turn thinking off/);
});

test("a refused ceiling offers turning thinking off as the other way out", async () => {
  const issues = await preflight({
    casHas: async () => true,
    goal: goal({ budget: { ...goal().budget, maxTokensPerCall: 16_000 } }),
    model: MODEL,
    sandbox: SANDBOX,
  });
  const issue = issues.find((candidate) => candidate.code === "max_tokens_too_low");
  // Two knobs solve this, and naming only one sends the user to the expensive
  // side of a forty-times token difference.
  assert.match(issue?.fix ?? "", /thinking off/);
});

test("the ceiling the checkpoint shows is the one this gate accepts", async () => {
  // The checkpoint asks the user to spend and states per-call ceiling ×
  // expansions. Two ways that sentence can be false: the number shown sits
  // below the floor enforced here, so the user approves a run that refuses
  // itself; or it is the quiet figure on an endpoint that ignores "thinking
  // off", so every call spends the ceiling on hidden reasoning and returns
  // nothing. Both algorithms, both kinds of endpoint, because the two numbers
  // are written in two places.
  for (const algorithm of ["puct", "openevolve"] as const) {
    for (const apiVariant of [undefined, "openai", "deepseek", "gemini", "kimi-k3"] as const) {
      const where = `${algorithm} on ${apiVariant ?? "the default variant"}`;
      const model: ModelProfile = { ...MODEL, apiVariant, model: "some-gateway-model" };
      const thinkingSupported = endpointCanDisableThinking(model);
      const plan = describeEvolveBudget(model);
      const shown = plan.perCallCeiling[algorithm];
      const accepted = goal({
        algorithm,
        budget: { ...goal().budget, maxTokensPerCall: shown },
        thinking: plan.thinking.effective,
      });
      assert.deepEqual(await codes(accepted, { model, thinkingSupported }), [],
        `${where}: the ceiling the checkpoint shows has to pass this gate`);

      if (!thinkingSupported) {
        // What the run would have been given if the request had been believed.
        const asAsked = {
          ...accepted,
          budget: { ...accepted.budget, maxTokensPerCall: perCallCeiling(algorithm, "disabled") },
          thinking: "disabled" as const,
        };
        assert.ok((await codes(asAsked, { model, thinkingSupported })).includes("max_tokens_too_low"),
          `${where}: the quiet ceiling cannot be what the user is shown, because this gate refuses it`);
      }
    }
  }
});

test("expansions that do not divide by workers are refused", async () => {
  // The engine dispatches whole sweeps, so a remainder silently buys fewer
  // expansions than the user asked for.
  const uneven = await codes({ budget: { ...goal().budget, expansions: 7, workers: 2 } });
  assert.ok(uneven.includes("expansions_not_divisible"));
  const even = await codes({ budget: { ...goal().budget, expansions: 6, workers: 3 } });
  assert.equal(even.includes("expansions_not_divisible"), false);
});

test("a budget above the stated maximum is refused with a readable fix", async () => {
  // The dialog states 1–40 expansions and 1–8 workers; this gate applies the
  // same caps. A count is not a spend budget, so the refusal names the cap and
  // the remedy, and the test reads the text rather than only the code.
  // `describe` in proposal.ts composes the user-facing refusal as
  // `${message}（${fix}）`; assert that string, so a remedy in both fields fails.
  const composed = (issue: { message: string; fix: string }) => `${issue.message}（${issue.fix}）`;
  const expansions = await findings({ budget: { ...goal().budget, expansions: 41, workers: 1 } });
  assert.deepEqual(expansions, [{
    code: "expansions_too_high",
    fix: "use at most 40 expansions",
    message: "41 expansions is above the 40-expansion maximum",
  }]);
  assert.equal(composed(expansions[0]!),
    "41 expansions is above the 40-expansion maximum（use at most 40 expansions）");
  // 36 expansions over 9 workers satisfies the wave and divisibility rules, so
  // the worker maximum is the only reason to refuse it.
  const workers = await findings({ budget: { ...goal().budget, expansions: 36, workers: 9 } });
  assert.deepEqual(workers, [{
    code: "workers_too_high",
    fix: "use at most 8 workers",
    message: "9 workers is above the 8-worker maximum",
  }]);
  assert.equal(composed(workers[0]!), "9 workers is above the 8-worker maximum（use at most 8 workers）");
  // The bounds themselves are accepted.
  assert.deepEqual(await codes({ budget: { ...goal().budget, expansions: 40, workers: 8 } }), []);
});

test("one over-cap expansion count reports once, not also as uneven", async () => {
  // The worker chain's divisibility branch reads expansions, so without a cap
  // guard 41 over 8 workers would report a cap and an uneven split — and the
  // 48 it suggests is itself refused.
  const overCap = await findings({ budget: { ...goal().budget, expansions: 41, workers: 8 } });
  assert.deepEqual(overCap.map((issue) => issue.code), ["expansions_too_high"]);
  assert.equal(`${overCap[0]!.message}（${overCap[0]!.fix}）`,
    "41 expansions is above the 40-expansion maximum（use at most 40 expansions）");
  // A count inside the range that does not divide still reports only that.
  const uneven = await findings({ budget: { ...goal().budget, expansions: 33, workers: 8 } });
  assert.deepEqual(uneven.map((issue) => issue.code), ["expansions_not_divisible"]);
  // Two different values over their caps still report both.
  assert.deepEqual((await codes({ budget: { ...goal().budget, expansions: 41, workers: 9 } })).sort(),
    ["expansions_too_high", "workers_too_high"]);
});

test("a run with no isolation is refused rather than run unconfined", async () => {
  const none: EvolveSandboxCapability = {
    backend: null, bwrapPath: "bwrap", disableUserns: false, procMode: "proc",
  };
  assert.ok((await codes({}, { sandbox: none })).includes("sandbox_unavailable"));
});

test("direct execution is refused until the user confirms it for this run", async () => {
  // `direct` is the Windows opt-in, and it is not a sandbox. The deployment
  // flag only says the installation *may* run candidates unconfined; the goal's
  // own flag is the user's answer to the warning, and a goal without it is a
  // run nobody agreed to.
  const direct: EvolveSandboxCapability = { ...SANDBOX, backend: "direct" };
  assert.deepEqual(await codes({}, { sandbox: direct }), ["unisolated_run_unconfirmed"]);
  assert.deepEqual(await codes({ allowUnisolated: true }, { sandbox: direct }), []);

  const issue = (await preflight({
    casHas: async () => true,
    goal: goal(),
    model: MODEL,
    sandbox: direct,
  })).find((candidate) => candidate.code === "unisolated_run_unconfirmed");
  assert.match(issue?.message ?? "", /full file and network access/);
  assert.match(issue?.fix ?? "", /--allow-direct/);
});

test("a confirmation cannot leak into a run that is still isolated", async () => {
  // A goal may say yes while the host has a real sandbox; the sandbox wins and
  // there is nothing to confirm.
  assert.deepEqual(await codes({ allowUnisolated: true }), []);
});

test("a judged run needs no confirmation for direct execution", async () => {
  // Nothing is executed, so there is nothing to warn about — the same reason a
  // judged run needs no sandbox at all.
  const direct: EvolveSandboxCapability = { ...SANDBOX, backend: "direct" };
  assert.equal(
    (await codes(judged(), { sandbox: direct })).includes("unisolated_run_unconfirmed"),
    false,
  );
});

test("[mac-direct] a darwin install's decision wires straight into the confirmation chain", async () => {
  // U1's L3 answers and U3's chain consumes: without the installation-level
  // opt-in the answer is Seatbelt and the confirmation chain must stay
  // dormant (nothing to confirm on an isolated run); with the opt-in the
  // answer is direct and the chain engages exactly as it does on Windows —
  // the user confirms per run or the run is refused. This is the
  // integration pin between the two halves.
  for (const [optIn, expectedBackend] of [
    [false, "seatbelt"], [true, "direct"],
  ] as const) {
    const decided = sandboxForPlatform("darwin", { unisolated: optIn });
    assert.ok(decided, "L3 always answers for darwin");
    assert.equal(decided.backend, expectedBackend);
    const capability = decided;
    const chain = await codes({ allowUnisolated: false }, { sandbox: capability });
    if (optIn) {
      assert.deepEqual(chain, ["unisolated_run_unconfirmed"],
        "opt-in: an unconfirmed direct run is refused, exactly the Windows contract");
      assert.deepEqual(await codes({ allowUnisolated: true }, { sandbox: capability }), [],
        "opt-in: the per-run confirmation clears the refusal");
    } else {
      assert.equal(chain.includes("unisolated_run_unconfirmed"), false,
        "default: the chain stays dormant, nothing to confirm on Seatbelt");
    }
  }
});

test("a model that cannot be called is caught before the run exists", async () => {
  assert.ok((await codes({}, { model: undefined })).includes("model_missing"));
  assert.ok((await codes({}, { model: { ...MODEL, hasApiToken: false } })).includes("model_no_token"));
});

test("a held-out set too small to decide anything is refused", async () => {
  const narrow = withMeasure((measure) => ({
    ...measure, split: { ...measure.split, gateShards: 2 },
  }));
  assert.ok((await codes({ scorecard: narrow })).includes("gate_shards_too_few"));
});

test("a scorecard the search cannot steer by is refused", async () => {
  const card = goal().scorecard;
  // identity + minimize means "bigger is better" for a quantity the user wants
  // small: the search would optimise the wrong way and never say so.
  const inverted = {
    ...card,
    criteria: [{ ...card.criteria[0]!, direction: "minimize" as const }],
  };
  assert.ok((await codes({ scorecard: inverted })).some((code) => code.startsWith("scorecard_")));
});

test("a dataset that is not in the store is caught before the run exists", async () => {
  // Otherwise this surfaces at staging, after the run record exists and the
  // user is watching a spinner.
  assert.ok((await codes({}, { casHas: async () => false })).includes("dataset_not_in_store"));

  const unnamed = withMeasure((measure) => ({ ...measure, datasetCas: [] }));
  assert.ok((await codes({ scorecard: unnamed })).includes("dataset_missing"));
});

test("a criterion that does not say what to predict is refused", async () => {
  const blind = withMeasure((measure) => ({ ...measure, target: "" }));
  assert.ok((await codes({ scorecard: blind })).includes("target_column_missing"));
});

test("a split that could not fit any dataset is refused before one is read", async () => {
  const impossible = withMeasure((measure) => ({
    ...measure, split: { ...measure.split, shardRows: 0 },
  }));
  assert.ok((await codes({ scorecard: impossible })).includes("split_impossible"));
});

test("every refusal says what to change", async () => {
  // A refusal without a fix is a dead end: the user is told no and left to
  // guess which of six knobs to touch.
  const issues = await preflight({
    casHas: async () => false,
    goal: goal({ budget: { ...goal().budget, expansions: 7, maxTokensPerCall: 1_000, workers: 2 } }),
    model: undefined,
    sandbox: { backend: null, bwrapPath: "bwrap", disableUserns: false, procMode: "proc" },
  });

  assert.ok(issues.length >= 5);
  for (const issue of issues) {
    assert.ok(issue.fix.length > 0, `${issue.code} has no fix`);
    assert.ok(issue.message.length > 0, `${issue.code} has no message`);
  }
});

/** A scorecard graded by a model rather than measured on data. */
function judged(overrides: Partial<{
  judgeModelId: string; rubricCas: string; solvedThreshold: number;
}> = {}): EvolveGoal {
  const rubricCas = overrides.rubricCas ?? "sha256:rubric";
  const card = goal().scorecard;
  return {
    ...goal(),
    frozen: [rubricCas],
    scorecard: {
      ...card,
      criteria: [{
        direction: "maximize",
        id: "quality",
        measure: {
          blind: true,
          judgeModelId: overrides.judgeModelId ?? "model-judge",
          kind: "llm_judge",
          rubricCas,
          samplesPerCandidate: 1,
          scale: { max: 9, min: 0 },
          split: { gateShards: 8, rolloutShards: 4, seed: 0, shardRows: 1, testShards: 0, trainRows: null },
          varianceThreshold: 0.2,
        },
        name: "quality",
        normalize: { kind: "identity" },
        weight: 1,
      }],
      solvedThreshold: overrides.solvedThreshold ?? 0.85,
    },
  };
}

test("a judged run needs no sandbox and no dataset", async () => {
  // This mode exists for searches with neither. Demanding isolation for a run
  // that executes nothing, or a dataset for one that measures nothing, would
  // refuse exactly the searches it is for.
  const none: EvolveSandboxCapability = {
    backend: null, bwrapPath: "bwrap", disableUserns: false, procMode: "proc",
  };
  const issues = await preflight({
    casHas: async () => true, goal: judged(), model: MODEL, sandbox: none,
  });

  assert.deepEqual(issues.map((issue) => issue.code), []);
});

test("a judged scorecard's own requirements are checked", async () => {
  const codesOf = async (overrides: Parameters<typeof judged>[0], frozen?: string[]) => {
    const target = judged(overrides);
    const issues = await preflight({
      casHas: async () => true,
      goal: frozen ? { ...target, frozen } : target,
      model: MODEL,
      sandbox: SANDBOX,
    });
    return issues.map((issue) => issue.code);
  };

  assert.ok((await codesOf({ judgeModelId: "" })).includes("judge_model_missing"));
  assert.ok((await codesOf({ rubricCas: "" })).includes("rubric_missing"));

  // At the default threshold a graded scorer never counts as solved, so every
  // rollout asks for a proposal and the run reports `below-threshold` — which
  // reads as the reflector failing when nothing was ever counted as done.
  assert.ok((await codesOf({ solvedThreshold: 0.999 })).includes("solved_threshold_too_high"));

  // A search that can rewrite its own marking scheme learns to do that instead
  // of getting better.
  assert.ok((await codesOf({}, [])).includes("rubric_not_frozen"));
});

test("a test-gated scorecard must freeze the tests it is scored by", async () => {
  const gated = (overrides: Partial<{
    frozen: string[]; gateGroups: number; rolloutGroups: number; testCmd: string[];
  }> = {}): EvolveGoal => ({
    ...goal(),
    scorecard: {
      ...goal().scorecard,
      criteria: [{
        direction: "maximize",
        id: "pass_rate",
        measure: {
          caseSplit: {
            gateGroups: overrides.gateGroups ?? 4,
            rolloutGroups: overrides.rolloutGroups ?? 4,
            testGroups: 2,
          },
          entrypoint: ["solver.py"],
          frozen: overrides.frozen ?? ["tests/**"],
          kind: "test_gate",
          testCmd: overrides.testCmd ?? ["pytest", "-q"],
        },
        name: "pass rate",
        normalize: { kind: "identity" },
        weight: 1,
      }],
    },
  });

  const codesOf = async (goalOverride: EvolveGoal) => (await preflight({
    casHas: async () => true, goal: goalOverride, model: MODEL, sandbox: SANDBOX,
  })).map((issue) => issue.code);

  assert.deepEqual(await codesOf(gated()), []);
  // The one that is not a preference: the shortest path to a high score is to
  // weaken the thing measuring it.
  assert.ok((await codesOf(gated({ frozen: [] }))).includes("tests_not_frozen"));
  assert.ok((await codesOf(gated({ testCmd: [] }))).includes("test_cmd_missing"));
  assert.ok((await codesOf(gated({ gateGroups: 2 }))).includes("gate_groups_too_few"));
  assert.ok((await codesOf(gated({ rolloutGroups: 0 }))).includes("rollout_groups_too_few"));
});


test("judge gate minimum counts repeated gradings separately from dataset shards", async () => {
  for (const gateShards of [3, 4]) {
    const target = judged();
    const measure = target.scorecard.criteria[0]?.measure;
    assert.ok(measure?.kind === "llm_judge");
    measure.split.gateShards = gateShards;
    const issues = await preflight({ casHas: async () => true, goal: target, model: MODEL, sandbox: SANDBOX });
    assert.equal(issues.some((issue) => issue.code === "gate_shards_too_few"), gateShards < 4);
  }
});
