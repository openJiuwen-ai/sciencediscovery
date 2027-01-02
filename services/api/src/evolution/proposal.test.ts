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
 * Turning the main agent's proposal into a run.
 *
 * What is worth testing here is the asymmetry: the agent designs, and this side
 * decides what a run *is*. So the tests are about the gates — a proposal that
 * would produce an unrankable search is refused with a sentence its author can
 * act on, and nothing reaches the store before the shape is known good.
 */

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";


import type { EvolveGoal, EvolveRunProposal, ModelProfile } from "@sciencediscovery/schema";

import { resolveEvolveThinking, describeEvolveBudget } from "./call-budget.js";
import { endpointCanDisableThinking } from "./model-thinking.js";
import { EvolveSidecarError } from "./sidecar.js";
import { startProposedRun, summariseRun, type ProposalDeps } from "./proposal.js";

const SPLIT = {
  gateShards: 8, rolloutShards: 4, seed: 0, shardRows: 20, testShards: 2, trainRows: null,
};

function proposal(over: Partial<EvolveRunProposal> = {}): EvolveRunProposal {
  return {
    datasetPath: "data.csv",
    direction: "minimize",
    expansions: 12,
    howScored: "Mean MAE over 6 held-out shards; lower is better.",
    metric: "mae",
    mode: "dataset_metric",
    split: SPLIT,
    startingPointPath: "baseline.py",
    statement: "Bring the error down",
    targetColumn: "y",
    workers: 2,
    ...over,
  };
}

/** A world where every gate passes, so a test can isolate one that does not. */
function deps(over: Partial<ProposalDeps> = {}) {
  const stored: Array<{ content?: string; path?: string }> = [];
  // What each ref holds, so `readText` answers with the bytes that were just
  // stored — the same thing the real control plane reads back.
  const blobs = new Map<string, string>();
  const base: ProposalDeps = {
    approvedUnisolated: true,
    casHas: async () => true,
    model: () => ({ hasApiToken: true, id: "m1", name: "M" }),
    modelId: "m1",
    orchestrator: {
      probe: async () => ({ baseline: 0.4, flat: false, label: "return value replaced with a constant", worsened: 0.1 }),
      sandboxCapability: async () => ({ available: true, backend: "bwrap" }),
      start: async () => ({ id: "run-1", status: "running" }),
    } as never,
    readText: async (hash) => {
      const text = blobs.get(hash);
      assert.notEqual(text, undefined, `no stored text for ${hash}`);
      return text!;
    },
    sessionId: "s1",
    thinkingSupported: true,
    store: async (input) => {
      stored.push(input);
      const hash = `sha256:${String(stored.length).padStart(64, "a")}`;
      blobs.set(hash, input.content ?? `contents of ${input.path}`);
      return hash;
    },
    ...over,
  };
  return { deps: base, stored };
}

test("a coherent proposal becomes a run, and the probe's numbers come back with it", async () => {
  const { deps: d } = deps();
  const result = await startProposedRun(proposal(), d);

  assert.equal(result.run?.id, "run-1");
  assert.equal(result.probe?.baseline, 0.4);
  assert.equal(result.refusedBecause, undefined);
});

test("a second search while one is running is refused before anything is spent", async () => {
  // #997's second expectation. The create tool's description asks the agent to
  // stop the running search first; this is the guard that holds when it does
  // not, and it has to run before the probe — the probe alone spends two real
  // evaluations of a search that is going to be refused.
  let probed = 0; let started = 0;
  const { deps: d } = deps({
    activeRuns: async () => [{ id: "run-live", status: "running" }],
    orchestrator: {
      probe: async () => { probed++; return { baseline: 0.4, flat: false, label: "l", worsened: 0.1 }; },
      sandboxCapability: async () => ({ available: true, backend: "bwrap" }),
      start: async () => { started++; return { id: "run-2", status: "running" }; },
    } as never,
  });
  const result = await startProposedRun(proposal(), d);

  assert.equal(result.run, undefined);
  assert.match(result.refusedBecause ?? "", /already has a search running: run-live/);
  assert.match(result.refusedBecause ?? "", /stop_evolve_run/);
  assert.equal(probed, 0, "the guard is checked before the probe spends evaluations");
  assert.equal(started, 0);
});

test("no active search, or a caller that cannot answer, starts normally", async () => {
  const clear = await startProposedRun(proposal(), deps({ activeRuns: async () => [] }).deps);
  assert.equal(clear.run?.id, "run-1");

  // Optional on purpose: a caller without the store keeps working.
  const silent = await startProposedRun(proposal(), deps().deps);
  assert.equal(silent.run?.id, "run-1");
});

test("a proposal with no mode is refused by name, not with a TypeError", async () => {
  // The crash in #1318. `measureOf()` had no default, so a missing mode fell
  // out of it as `undefined`; preflight then read `criterion.measure.kind` and
  // threw `Cannot read properties of undefined (reading 'kind')`, which the
  // tool reported as an opaque TOOL_EXECUTION_FAILED. The second create in a
  // session runs with a finished — not active — first run, so it reaches here.
  const { deps: d } = deps({ activeRuns: async () => [{ id: "run-done", status: "succeeded" }] });
  const result = await startProposedRun(proposal({ mode: undefined as never }), d);

  assert.equal(result.run, undefined);
  assert.match(result.refusedBecause ?? "", /mode/);
  assert.match(result.refusedBecause ?? "", /dataset_metric/);
  assert.match(result.refusedBecause ?? "", /custom_script/);
});

test("an unrecognised mode is refused with the modes that are accepted", async () => {
  // A typo or an older spelling must get the same actionable refusal: the
  // allowed values are the sentence the model needs to re-issue the call.
  const result = await startProposedRun(
    proposal({ mode: "dataset-metric" as never }), deps().deps,
  );

  assert.equal(result.run, undefined);
  assert.match(result.refusedBecause ?? "", /dataset-metric/);
  assert.match(result.refusedBecause ?? "", /dataset_metric/);
  assert.match(result.refusedBecause ?? "", /llm_judge/);
});

test("a goal records direct execution only when the host has none and the user allowed it", async () => {
  // The proposal carries the user's answer; the host decides whether it means
  // anything. Both have to agree before a goal can claim its candidates ran
  // unconfined — one is a checkbox on a machine that has a sandbox, the other
  // is the only place the flag could honestly come from.
  const startWith = async (
    backend: "bwrap" | "direct",
    allowed: boolean | undefined,
    approvedUnisolated = true,
  ) => {
    let started: EvolveGoal | undefined;
    const { deps: d } = deps({
      approvedUnisolated,
      orchestrator: {
        probe: async () => ({
          baseline: 0.4, flat: false, label: "return value replaced with a constant", worsened: 0.1,
        }),
        sandboxCapability: async () => ({
          backend, bwrapPath: "bwrap", disableUserns: false, procMode: "proc",
        }),
        start: async (input: { goal: EvolveGoal }) => {
          started = input.goal;
          return { id: "run-1", status: "running" };
        },
      } as never,
    });
    const result = await startProposedRun(
      proposal(allowed === undefined ? {} : { allowUnisolated: allowed }), d,
    );
    return { result, started };
  };

  const allowed = await startWith("direct", true);
  assert.equal(allowed.result.refusedBecause, undefined);
  assert.equal(allowed.started?.allowUnisolated, true);

  // No confirmation: refused before a run exists, and nothing was started.
  const refused = await startWith("direct", undefined);
  assert.match(refused.result.refusedBecause ?? "", /without isolation/);
  assert.equal(refused.started, undefined);

  // The model asked, but the user's own command never approved it — the tool
  // argument is not consent, so the goal gets nothing to run unconfined with.
  const unapproved = await startWith("direct", true, false);
  assert.match(unapproved.result.refusedBecause ?? "", /without isolation/);
  assert.equal(unapproved.started, undefined);

  // A host with a real sandbox: the flag is dropped, not merely ignored, so a
  // run card cannot carry a warning badge for a run that was confined.
  const isolated = await startWith("bwrap", true);
  assert.equal(isolated.result.refusedBecause, undefined);
  assert.equal("allowUnisolated" in (isolated.started ?? {}), false);
});

test("a model with no thinking control is budgeted as a thinking model", async () => {
  // The proposal's default asks for thinking off, and the ceiling follows that
  // setting. On a dialect with no thinking-control field the request is
  // ignored: the model reasons anyway and spends the quiet ceiling on it, which
  // is a whole run of empty replies. Record what will happen and budget for it.
  const startWith = async (thinkingSupported: boolean) => {
    let started: EvolveGoal | undefined;
    const { deps: d } = deps({
      thinkingSupported,
      orchestrator: {
        probe: async () => ({ baseline: 0.4, flat: false, label: "return value replaced with a constant", worsened: 0.1 }),
        sandboxCapability: async () => ({ available: true, backend: "bwrap" }),
        start: async (input: { goal: EvolveGoal }) => {
          started = input.goal;
          return { id: "run-1", status: "running" };
        },
      } as never,
    });
    const result = await startProposedRun(proposal({ thinking: "disabled" }), d);
    assert.equal(result.refusedBecause, undefined);
    return started;
  };

  const quiet = await startWith(true);
  assert.equal(quiet?.thinking, "disabled");
  assert.equal(quiet?.budget.maxTokensPerCall, 16_000);

  const loud = await startWith(false);
  assert.equal(loud?.thinking, "enabled");
  assert.ok((loud?.budget.maxTokensPerCall ?? 0) >= 96_000,
    "the ceiling has to hold the reasoning and the program when thinking cannot be turned off");
});

test("the budget the checkpoint shows is the budget the run starts with", async () => {
  // The agent reads `get_evolve_budget` and states it to the user before asking
  // to spend. That sentence is only true if the plan and the started goal come
  // from the same model and the same rule. The original defect was exactly this
  // gap: the checkpoint promised "thinking off" while the run recorded, and
  // paid for, thinking.
  for (const apiVariant of [undefined, "openai", "deepseek", "gemini", "kimi-k3"] as const) {
    const model: ModelProfile = {
      apiVariant, baseUrl: "http://127.0.0.1:1/v1", createdAt: "", hasApiToken: true,
      id: "m1", model: "some-gateway-model", name: "Gateway", proxyPolicy: "inherit" as never,
      updatedAt: "", vision: false,
    };
    let started: EvolveGoal | undefined;
    const { deps: d } = deps({
      model: () => model,
      thinkingSupported: endpointCanDisableThinking(model),
      orchestrator: {
        probe: async () => ({ baseline: 0.4, flat: false, label: "return value replaced with a constant", worsened: 0.1 }),
        sandboxCapability: async () => ({ available: true, backend: "bwrap" }),
        start: async (input: { goal: EvolveGoal }) => {
          started = input.goal;
          return { id: "run-1", status: "running" };
        },
      } as never,
    });
    const result = await startProposedRun(proposal({ algorithm: "openevolve" }), d);
    assert.equal(result.refusedBecause, undefined, `proposal on ${apiVariant ?? "the default variant"}`);

    const plan = describeEvolveBudget(model);
    const where = `${apiVariant ?? "the default variant"}`;
    assert.equal(started?.thinking, plan.thinking.effective, `${where}: the setting shown is the setting recorded`);
    assert.equal(started?.budget.maxTokensPerCall, plan.perCallCeiling.openevolve,
      `${where}: the ceiling shown is the ceiling applied`);
    assert.equal(started?.budget.maxTokens, plan.totalTokenCap);
    assert.equal(started?.budget.maxSeconds, plan.maxSeconds);
    if (plan.thinking.note) {
      assert.equal(started?.thinking, "enabled",
        `${where}: saying "thinking off" was overridden obliges the run to actually be a thinking run`);
    }
  }
});

test("the pace the user chose is recorded on the run, and silence means confirm", async () => {
  let seen: EvolveGoal | undefined;
  const world = () => deps({
    orchestrator: {
      probe: async () => ({ baseline: 0.4, flat: false, label: "return value replaced with a constant", worsened: 0.1 }),
      sandboxCapability: async () => ({ available: true, backend: "bwrap" }),
      start: async ({ goal }: { goal: EvolveGoal }) => {
        seen = goal;
        return { id: "run-1", status: "running" };
      },
    } as never,
  });

  await startProposedRun(proposal(), world().deps);
  // An agent that has not heard the flag — or an older client that cannot send
  // one — gets the pace every run had before the switch existed.
  assert.equal(seen?.checkpointMode, "confirm");

  await startProposedRun(proposal({ checkpointMode: "auto" }), world().deps);
  assert.equal(seen?.checkpointMode, "auto");
});

test("background goals freeze inherited effort, explicit overrides and the high fallback", async () => {
  for (const [parent, explicit, expected] of [
    ["low", undefined, "low"], ["low", "medium", "medium"], [undefined, undefined, "high"],
  ] as const) {
    let goal: EvolveGoal | undefined;
    const { deps: d } = deps({ thinking: "enabled", thinkingEffort: parent });
    d.orchestrator.start = (async (input: { goal: EvolveGoal }) => {
      goal = input.goal;
      return { id: "run-1", status: "running" };
    }) as never;
    const result = await startProposedRun(proposal({ thinkingEffort: explicit }), d);
    assert.equal(result.refusedBecause, undefined);
    assert.equal(goal?.thinking, "enabled");
    assert.equal(goal?.thinkingEffort, expected);
    const plan = describeEvolveBudget(undefined, "enabled", expected);
    assert.equal(goal?.budget.maxTokensPerCall, plan.perCallCeiling.puct);
    assert.equal(goal?.thinkingEffort, plan.thinking.effort);
    d.thinkingEffort = "max";
    assert.equal(goal?.thinkingEffort, expected, "later settings cannot alter a frozen goal");
  }
});

test("automatic goals retain effort for the snapshot but stay provider-default on the wire", async () => {
  let goal: EvolveGoal | undefined;
  const { deps: d } = deps({ thinking: "auto" });
  d.orchestrator.start = (async (input: { goal: EvolveGoal }) => {
    goal = input.goal;
    return { id: "run-1", status: "running" };
  }) as never;
  const result = await startProposedRun(proposal(), d);
  assert.equal(result.refusedBecause, undefined);
  assert.equal(goal?.thinking, "auto");
  assert.equal(goal?.thinkingEffort, "high");
});

test("automatic budget keeps auto mode while retaining the high effort fallback", () => {
  const plan = describeEvolveBudget(undefined, "auto");
  assert.equal(plan.thinking.effective, "auto");
  assert.equal(plan.thinking.effort, "high");
  assert.equal(plan.perCallCeiling.puct, 96_000);
});

test("the probe's own verdict reaches the agent unwrapped", async () => {
  // A 4xx from the sidecar is what the probe found, not a failure to probe.
  // Wrapping it in "the probe could not be carried out" contradicts the
  // sentence inside it and sends the agent looking at the environment when the
  // thing to fix is its own starting point.
  const { deps: d } = deps({
    orchestrator: {
      probe: async () => {
        throw new EvolveSidecarError(
          "the evaluator could not even finish on the starting point: NameError: name 'foo' is not defined",
          400,
        );
      },
      sandboxCapability: async () => ({ available: true, backend: "bwrap" }),
      start: async () => ({ id: "run-1", status: "running" }),
    } as never,
  });
  const result = await startProposedRun(proposal(), d);

  assert.equal(result.run, undefined);
  assert.equal(
    result.refusedBecause,
    "the evaluator could not even finish on the starting point: NameError: name 'foo' is not defined",
  );
  assert.ok(!result.refusedBecause?.startsWith("the discrimination probe could not be taken"));
});

test("a judge model that is not a configured model is refused before the probe is spent", async () => {
  // The field takes an id. A model's name or its display name reaches the
  // judge as a token for no model, which the probe can only report as a
  // starting point that did not run — a sentence about the wrong thing, paid
  // for once per attempt.
  let probed = 0;
  const { deps: d } = deps({
    model: (id) => (id === "m1" ? { hasApiToken: true, id, name: "M" } : undefined),
    orchestrator: {
      probe: async () => { probed++; return { baseline: 0.4, flat: false, label: "x", worsened: 0.1 }; },
      sandboxCapability: async () => ({ available: true, backend: "bwrap" }),
      start: async () => ({ id: "run-1", status: "running" }),
    } as never,
  });

  const named = await startProposedRun(
    proposal({ judgeModelId: "Desktop rubric 7ef4ab9c", mode: "llm_judge", rubric: "per-item rubric...", scaleMax: 10 }), d,
  );
  assert.equal(probed, 0);
  assert.match(named.refusedBecause ?? "", /the judge model "Desktop rubric 7ef4ab9c" is not a configured model/);

  // Omitted, the judge is the Run's own model — which is configured, so the
  // probe is taken.
  const inherited = await startProposedRun(proposal({ mode: "llm_judge", rubric: "per-item rubric...", scaleMax: 10 }), d);
  assert.equal(inherited.run?.id, "run-1");
  assert.equal(probed, 1);
});

test("a probe that genuinely could not run is reported as the incident it is", async () => {
  const { deps: d } = deps({
    orchestrator: {
      probe: async () => {
        throw new EvolveSidecarError("connect ECONNREFUSED 127.0.0.1:4313", 503);
      },
      sandboxCapability: async () => ({ available: true, backend: "bwrap" }),
      start: async () => ({ id: "run-1", status: "running" }),
    } as never,
  });
  const result = await startProposedRun(proposal(), d);

  assert.ok(result.refusedBecause?.startsWith("the discrimination probe could not be taken"));
  assert.ok(result.refusedBecause?.includes("ECONNREFUSED"));
});

test("a flat scoring is refused with the numbers that make the refusal checkable", async () => {
  // The one thing the control plane cannot learn by reading the proposal, and
  // the failure the whole design exists to prevent: a search that emits every
  // event and finds nothing.
  const { deps: d } = deps({
    orchestrator: {
      probe: async () => ({ baseline: 0.5, flat: true, label: "return value replaced with a constant", worsened: 0.4999 }),
      sandboxCapability: async () => ({ available: true, backend: "bwrap" }),
      start: async () => assert.fail("a flat scoring must never reach start()"),
    } as never,
  });

  const result = await startProposedRun(proposal(), d);
  assert.match(result.refusedBecause!, /0\.5000 vs 0\.4999/);
  assert.match(result.refusedBecause!, /cannot tell good from bad/);
});

test("a refusal names what to change, because its reader is the designer", async () => {
  const { deps: d } = deps();
  const cases: Array<[Partial<EvolveRunProposal>, RegExp]> = [
    [{ startingPointPath: undefined }, /no starting point/],
    [{ expansions: 4, workers: 2 }, /the tree stays flat/],
    [{ split: { ...SPLIT, gateShards: 2 } }, /cannot tell an improvement/],
    [{ mode: "custom_script", evaluatorSource: undefined }, /needs an evaluator script/],
    [{ mode: "custom_script", evaluatorSource: "print(1)" }, /SCIENCE_AGENT_SHARDS/],
    // Two ways to say the same thing is a choice the control plane should not
    // make for the designer: one of them would silently lose.
    [
      { mode: "custom_script", evaluatorPath: "e.py", evaluatorSource: "print(1)" },
      /not both/,
    ],
    [{ mode: "llm_judge", rubric: undefined }, /needs a rubric/],
    [{ mode: "test_gate", testCmd: "pytest -q", frozenGlobs: [] }, /must freeze the test paths/],
    // A judged prior and its rubric are one thing in two fields; either alone
    // is a design mistake the drafting agent should hear about now, not a run
    // that quietly does something else.
    [{ search: { cPuct: 0 } }, /positive number/],
    [{ search: { priorExponent: -1 } }, /zero or a positive number/],
    [{ search: { priorExponent: 9 } }, /too large/],
  ];
  for (const [over, expected] of cases) {
    const result = await startProposedRun(proposal(over), d);
    assert.match(result.refusedBecause ?? "", expected, JSON.stringify(over));
  }
});

test("directed fields require a JSON starting point for custom scripts", async () => {
  const { deps: d } = deps();
  const result = await startProposedRun(proposal({
    mode: "custom_script",
    evaluatorSource: 'import os\nos.environ["SCIENCE_AGENT_SHARDS"]\nos.environ["SCIENCE_AGENT_RESULT"]',
    editableFields: ["equation"],
  }), d);

  assert.match(result.refusedBecause ?? "", /requires a JSON object starting point/);
});

test("custom scripts preserve directed fields for a confirmed JSON baseline", async () => {
  let captured: EvolveGoal | undefined;
  const { deps: d } = deps({
    orchestrator: {
      probe: async () => ({ baseline: 0.4, flat: false, label: "x", worsened: 0.1 }),
      sandboxCapability: async () => ({ available: true, backend: "bwrap" }),
      start: async (input: { goal: EvolveGoal }) => {
        captured = input.goal;
        return { id: "run-1", status: "running" };
      },
    } as never,
  });
  const result = await startProposedRun(proposal({
    mode: "custom_script",
    startingPointPath: undefined,
    startingPointText: '{"equation":"linear","fixed":1}',
    evaluatorSource: 'import os\nos.environ["SCIENCE_AGENT_SHARDS"]\nos.environ["SCIENCE_AGENT_RESULT"]',
    editableFields: ["equation"],
  }), d);

  assert.equal(result.refusedBecause, undefined);
  assert.deepEqual(captured?.scorecard.direction, { editable: ["equation"] });
});

test("custom scripts accept directed fields from a workspace JSON baseline", async () => {
  let captured: EvolveGoal | undefined;
  const { deps: d, stored } = deps({
    readText: async () => '{"equation":"linear","fixed":1}',
    orchestrator: {
      probe: async () => ({ baseline: 0.4, flat: false, label: "x", worsened: 0.1 }),
      sandboxCapability: async () => ({ available: true, backend: "bwrap" }),
      start: async (input: { goal: EvolveGoal }) => {
        captured = input.goal;
        return { id: "run-1", status: "running" };
      },
    } as never,
  });
  const result = await startProposedRun(proposal({
    mode: "custom_script",
    startingPointPath: "/workspace/evolve_ode/baseline.json",
    startingPointText: undefined,
    evaluatorSource: 'import os\nos.environ["SCIENCE_AGENT_SHARDS"]\nos.environ["SCIENCE_AGENT_RESULT"]',
    editableFields: ["equation"],
  }), d);

  assert.equal(result.refusedBecause, undefined);
  assert.equal(stored[0]?.path, "evolve_ode/baseline.json");
  assert.deepEqual(captured?.scorecard.direction, { editable: ["equation"] });
});

test("an evaluator too large to write inline can be pointed at, and its bytes are what runs", async () => {
  const source = 'import os\nos.environ["SCIENCE_AGENT_SHARDS"]\nos.environ["SCIENCE_AGENT_RESULT"]\n';
  const calls: Array<{ content?: string; path?: string }> = [];
  let captured: { frozen: string[] } | undefined;
  const { deps: d } = deps({
    // The file's contents, not anything about its path, are what the run gets.
    readText: async () => source,
    store: async (input) => {
      calls.push(input);
      return `sha256:${"b".repeat(64)}`;
    },
    orchestrator: {
      probe: async () => ({ baseline: 0.4, flat: false, label: "x", worsened: 0.1 }),
      sandboxCapability: async () => ({ available: true, backend: "bwrap" }),
      start: async (input: { goal: { frozen: string[] } }) => {
        captured = input.goal;
        return { id: "run-1", status: "running" };
      },
    } as never,
  });

  const result = await startProposedRun(proposal({
    evaluatorPath: "/workspace/evaluator.py",
    evaluatorSource: undefined,
    mode: "custom_script",
  }), d);

  assert.equal(result.refusedBecause, undefined);
  assert.deepEqual(calls.filter((call) => call.path === "evaluator.py"), [{ path: "evaluator.py" }]);
  assert.deepEqual(captured?.frozen, [`sha256:${"b".repeat(64)}`]);
});

test("a file's own contents are held to the inline contract", async () => {
  // A path skips the tool's `maxLength`, so the ceiling is re-applied here to
  // what the file holds. And the markers are checked on the bytes, not on the
  // path: passing a path used to fail the marker scan, which reads as "you
  // never mentioned the shard list" to an author who did.
  const cases: Array<[string, RegExp]> = [
    ["", /is empty/],
    ["print(1)\n", /SCIENCE_AGENT_SHARDS/],
    [`${"# padding\n".repeat(20_001)}os.environ["SCIENCE_AGENT_SHARDS"] os.environ["SCIENCE_AGENT_RESULT"]`, /200000-character/],
  ];
  for (const [source, expected] of cases) {
    const { deps: d } = deps({ readText: async () => source });
    const result = await startProposedRun(proposal({
      evaluatorPath: "evaluator.py", evaluatorSource: undefined, mode: "custom_script",
    }), d);
    assert.match(result.refusedBecause ?? "", expected, source.slice(0, 40));
  }
});

test("an evaluator path that cannot be read is a refusal naming the field", async () => {
  const { deps: d } = deps({
    store: async (input) => {
      if (input.path === "missing.py") throw new Error("no such file");
      return `sha256:${"a".repeat(64)}`;
    },
  });
  const result = await startProposedRun(proposal({
    evaluatorPath: "missing.py", evaluatorSource: undefined, mode: "custom_script",
  }), d);
  assert.match(result.refusedBecause ?? "", /evaluatorPath points at missing\.py, which cannot be read/);
});

test("nothing is stored until the shape is known good", async () => {
  // A half-written proposal that already put an evaluator in the content store
  // leaves a blob nobody chose, addressed by a hash nothing references.
  const { deps: d, stored } = deps();
  await startProposedRun(proposal({ startingPointPath: undefined }), d);
  assert.deepEqual(stored, []);
});

test("the scoring definition is frozen, whichever language it is written in", async () => {
  // A rubric and an evaluator are the same thing in different languages: the
  // scoring. A search that can rewrite what marks it learns to do that instead
  // of getting better, so both land in `frozen`.
  for (const over of [
    { mode: "llm_judge" as const, rubric: "per-item rubric...", scaleMax: 10 },
    {
      evaluatorSource: 'import os\nos.environ["SCIENCE_AGENT_SHARDS"]\nos.environ["SCIENCE_AGENT_RESULT"]',
      mode: "custom_script" as const,
    },
  ]) {
    let captured: { frozen: string[] } | undefined;
    const { deps: d } = deps({
      orchestrator: {
        probe: async () => ({ baseline: 0.4, flat: false, label: "x", worsened: 0.1 }),
        sandboxCapability: async () => ({ available: true, backend: "bwrap" }),
        start: async (input: { goal: { frozen: string[] } }) => {
          captured = input.goal;
          return { id: "run-1", status: "running" };
        },
      } as never,
    });
    await startProposedRun(proposal(over), d);
    assert.equal(captured?.frozen.length, 1, over.mode);
  }
});

test("new judged runs freeze explicit stddev semantics before probing", async () => {
  let probed: EvolveGoal | undefined;
  let started: EvolveGoal | undefined;
  const { deps: d } = deps({
    orchestrator: {
      probe: async (goal: EvolveGoal) => {
        probed = goal;
        return { baseline: 0.4, flat: false, label: "empty text", worsened: 0.1 };
      },
      sandboxCapability: async () => ({ available: true, backend: "bwrap" }),
      start: async (input: { goal: EvolveGoal }) => {
        started = input.goal;
        return { id: "run-1", status: "running" };
      },
    } as never,
  });
  const result = await startProposedRun(proposal({
    mode: "llm_judge", rubric: "Accurate and concise",
    split: { ...SPLIT, gateShards: 4, rolloutShards: 4 },
  }), d);
  assert.equal(result.run?.id, "run-1", result.refusedBecause ?? "");
  assert.ok(probed);
  assert.ok(started);
  const measure = started.scorecard.criteria[0]?.measure;
  assert.equal(measure?.kind, "llm_judge");
  assert.ok(measure?.kind === "llm_judge");
  assert.equal(measure.dispersion, "stddev");
  assert.equal(measure.varianceThreshold, 0.2);
  assert.equal(measure.samplesPerCandidate, 1);
  assert.deepEqual(probed.scorecard, started.scorecard);
});

test("create_evolve_run tool schema accepts 4 judged gate shards while deterministic modes still require 8", async () => {
  const { createEvolveTools } = await import("@sciencediscovery/evolve");
  const { Value } = await import("typebox/value");
  const { deps: d } = deps({
    orchestrator: {
      probe: async () => ({ baseline: 0.4, flat: false, label: "empty text", worsened: 0.1 }),
      sandboxCapability: async () => ({ available: true, backend: "bwrap" }),
      start: async () => ({ id: "run-judged-4", status: "running" }),
    } as never,
  });
  const tool = createEvolveTools({
    approvalMode: "always_allow",
    createEvolveRun: (input) => startProposedRun(input, d),
    getEvolveBudget: async () => ({
      maxSeconds: 7_200, model: "m", perCallCeiling: { openevolve: 128_000, puct: 96_000 },
      thinking: { effective: "disabled" }, totalTokenCap: 600_000,
    }),
    getEvolveRun: async () => ({
      baselineScore: null, bestScore: null, bestTestScore: null,
      candidates: 0, id: "run-judged-4", status: "running", tokens: 0,
    }),
  }).find((entry) => entry.name === "create_evolve_run")!;

  const judgedArgs = {
    expansions: 4,
    howScored: "Blind rubric grading",
    mode: "llm_judge" as const,
    rubric: "Accurate and concise",
    split: { ...SPLIT, gateShards: 4, rolloutShards: 4 },
    startingPointText: "Initial draft.",
    statement: "Improve the draft",
    workers: 1,
  };
  assert.equal(Value.Check(tool.parameters, judgedArgs), true);
  assert.equal(Value.Check(tool.parameters, { ...judgedArgs, split: { ...judgedArgs.split, gateShards: 3 } }), false);

  const executed = await tool.execute("call-1", judgedArgs as never, new AbortController().signal);
  assert.match((executed.content[0] as { text: string }).text, /run-judged-4/);

  const scriptedFour = await startProposedRun(proposal({
    evaluatorSource: 'import os\nos.environ["SCIENCE_AGENT_SHARDS"]\nos.environ["SCIENCE_AGENT_RESULT"]',
    mode: "custom_script",
    split: { ...SPLIT, gateShards: 4, rolloutShards: 4 },
  }), d);
  assert.match(scriptedFour.refusedBecause ?? "", /held-out shards|at least 8/);
});

test("a run that learned nothing says so, rather than reporting a status", async () => {
  // `succeeded` is a claim that the search searched. When every score matched
  // the seed the engine says so in a log line, and that line is the most
  // important thing about such a run.
  const summary = summariseRun(
    { candidates: 9, id: "r", status: "succeeded", tokens: 42_972 },
    [
      { event: { baselineScore: 0.667, type: "seeded" } },
      { event: { score: 0.667, type: "expanded", valid: true } },
      { event: { level: "warn", message: "all 9 candidates scored the same (0.6670)", type: "log" } },
      { event: { type: "search_finished" } },
    ],
  );

  assert.match(summary.note!, /candidates scored the same/);
  assert.equal(summary.bestTestScore, null);
});

test("a run that stopped a third of the way in says so", async () => {
  // Taken from a live compression run: 20 expansions planned, 8 made, status
  // `succeeded`, a real improvement on the board. Nothing in the summary said
  // it had stopped early, which is the first thing anyone asks on seeing the
  // tree — and the engine keeps quiet in the log about ordinary endings, so
  // there was no warning line to carry it either.
  const summary = summariseRun(
    { candidates: 9, id: "r", status: "succeeded", tokens: 26_604 },
    [
      { event: { baselineScore: 0.253, type: "seeded" } },
      { event: { score: 0.6953, type: "expanded", valid: true } },
      {
        event: {
          bestTestScore: 0.5708, candidates: 9, expansionsPlanned: 20,
          stopReason: "max_iters", type: "search_finished",
        },
      },
    ],
  );

  assert.match(summary.stoppedEarly!, /planned 20 expansions/);
  assert.match(summary.stoppedEarly!, /made 8/);   // the seed is not an expansion
  assert.match(summary.stoppedEarly!, /max_iters/);
});

test("a run that spent its plan says nothing about it", async () => {
  const summary = summariseRun(
    { candidates: 21, id: "r", status: "succeeded", tokens: 90_000 },
    [{
      event: {
        candidates: 21, expansionsPlanned: 20, stopReason: "max_iters",
        type: "search_finished",
      },
    }],
  );

  assert.equal(summary.stoppedEarly, undefined);
});

test("one failed call in a completed run is not reported as stopping early", async () => {
  // #1457: six attempts, one model call never returned, five programs landed.
  // Counting archive growth made that read "made 5 of 6" and told the user a
  // healthy six-round run had stopped early. `attempts` is the population the
  // round budget counts, and it says all six rounds were used.
  const summary = summariseRun(
    { candidates: 6, id: "r", status: "succeeded", tokens: 11_000 },
    [{
      event: {
        archiveNodes: 6, attempts: 6, bestNodeIndex: 3, candidates: 6,
        evaluated: 5, expansionsPlanned: 6, generated: 5, stopReason: "rounds",
        type: "search_finished",
      },
    }],
  );

  assert.equal(summary.stoppedEarly, undefined);
});

test("the summary quotes the split the search never saw", async () => {
  const summary = summariseRun(
    { candidates: 12, id: "r", status: "succeeded", tokens: 11_000 },
    [
      { event: { baselineScore: 0.155, type: "seeded" } },
      { event: { changeSummary: "switched to elastic net", score: 0.56, type: "expanded", valid: true } },
      { event: { changeSummary: "added second-order interactions", score: 0.6, type: "expanded", valid: true } },
      { event: { score: null, type: "expanded", valid: false } },
      { event: { bestTestScore: 0.58, type: "search_finished" } },
    ],
  );

  assert.equal(summary.baselineScore, 0.155);
  assert.equal(summary.bestScore, 0.6);
  assert.equal(summary.bestChange, "added second-order interactions");
  // The only number quotable outside the run: everything else was optimised
  // against, so an improvement measured on it is inflated by construction.
  assert.equal(summary.bestTestScore, 0.58);
});



test("a workspace-absolute path is accepted, because that is what the agent saw", async () => {
  // The sandbox mounts the workspace at /workspace, so every path the agent
  // reads out of a tool result is absolute. Writing it back verbatim is the
  // natural thing to do, and refusing it with "paths must be relative" reads as
  // a bug in the tool rather than a fixable mistake.
  const { deps: d, stored } = deps();
  const result = await startProposedRun({
    ...proposal(), startingPointPath: "/workspace/evolve_ode/baseline.py",
  }, d);

  assert.equal(result.run?.id, "run-1");
  assert.ok(stored.some((entry) => entry.path === "evolve_ode/baseline.py"));
});

test("a path that cannot be read names the field it came from", async () => {
  const { deps: d } = deps({
    store: async () => { throw new Error("Path escapes the workspace: ../etc/passwd"); },
  });
  const result = await startProposedRun({
    ...proposal(), startingPointPath: "../etc/passwd",
  }, d);

  assert.equal(result.run, undefined);
  assert.match(result.refusedBecause!, /startingPointPath/);
  assert.match(result.refusedBecause!, /escapes the workspace/);
});

test("a rollout too thin to compare on is refused", async () => {
  // Observed live — rolloutShards 1, five candidates, every one scoring exactly
  // 0.6000, the whole budget spent and nothing to tell them apart.
  const { deps: d } = deps();
  const result = await startProposedRun({
    ...proposal(),
    split: { gateShards: 8, rolloutShards: 1, seed: 0, shardRows: 20, testShards: 2, trainRows: 200 },
  }, d);

  assert.equal(result.run, undefined);
  assert.match(result.refusedBecause!, /rollout/);
});

test("a gate smaller than the rollout is refused", async () => {
  // Every candidate's score — the number the tree ranks, selects and reports on
  // — is measured on the gate alone. Real runs kept making it the *smallest* of
  // the three (gate 4 against rollout 16), which spends the measurements on the
  // split that does not decide anything.
  const { deps: d } = deps();
  const result = await startProposedRun({
    ...proposal(),
    split: { gateShards: 8, rolloutShards: 16, seed: 0, shardRows: 20, testShards: 4, trainRows: 200 },
  }, d);

  assert.equal(result.run, undefined);
  assert.match(result.refusedBecause!, /gate shards/);
  assert.match(result.refusedBecause!, /largest of the three/);
});

test("a rollout at the floor is accepted", async () => {
  const { deps: d } = deps();
  const result = await startProposedRun({
    ...proposal(),
    split: { gateShards: 8, rolloutShards: 4, seed: 0, shardRows: 20, testShards: 2, trainRows: 200 },
  }, d);

  assert.equal(result.run?.id, "run-1");
});

test("the summary names the winner the engine picked, and only once it has finished", () => {
  const events = (finish: Record<string, unknown> | null) => [
    { event: { baselineScore: 0.03, nodeIndex: 0, type: "seeded" } },
    { event: { codeHash: "sha256:" + "1".repeat(64), nodeIndex: 1, score: 0.09, type: "expanded", valid: true } },
    { event: { codeHash: "sha256:" + "2".repeat(64), nodeIndex: 2, score: 0.0938, type: "expanded", valid: true } },
    { event: { codeHash: "sha256:" + "3".repeat(64), nodeIndex: 3, score: 0.09, type: "expanded", valid: true } },
    ...(finish ? [{ event: { type: "search_finished", ...finish } }] : []),
  ];
  const run = { candidates: 4, id: "r", status: "succeeded" as const, tokens: 1 };

  assert.equal(summariseRun(run, events({ bestNodeIndex: 2 })).bestCodeHash, "sha256:" + "2".repeat(64));
  // The engine's pick wins over the best score seen, since they need not agree.
  assert.equal(summariseRun(run, events({ bestNodeIndex: 1 })).bestCodeHash, "sha256:" + "1".repeat(64));
  // Node 0 is the seed, and `null` is no best at all: nothing beat the start.
  assert.equal(summariseRun(run, events({ bestNodeIndex: 0 })).bestCodeHash, undefined);
  assert.equal(summariseRun(run, events({ bestNodeIndex: null })).bestCodeHash, undefined);
  // A search still moving has no winner to hand over.
  assert.equal(summariseRun({ ...run, status: "running" }, events(null)).bestCodeHash, undefined);
});

test("an evaluator that imports the staged helper is held to its contract", async () => {
  // The per-call part is a static check only where the script opts in: a script
  // that imports the staged helper and then uses nothing from it still has no
  // deadline and no separated copy, and the probe would spend evaluations
  // discovering that. `call_with_deadline` takes its deadline as a required
  // keyword argument, so "uses it without a timeout" is checkable here too.
  const markers = 'import os\nos.environ["SCIENCE_AGENT_SHARDS"]\nos.environ["SCIENCE_AGENT_RESULT"]\n';
  const cases: Array<[string, RegExp]> = [
    [`import evaluator_support\n${markers}`, /uses nothing from it/],
    [
      `import evaluator_support\n${markers}evaluator_support.call_with_deadline(candidate.solve, value)\n`,
      /without a timeout/,
    ],
    [
      `from evaluator_support import call_with_deadline\n${markers}`
        + "answer = call_with_deadline(candidate.solve, value)\n",
      /without a timeout/,
    ],
    // The ordinary multi-line parenthesis, which a line-anchored regex misses.
    [
      `from evaluator_support import (\n    call_with_deadline,\n    pristine,\n)\n${markers}`
        + "answer = call_with_deadline(candidate.solve, value)\n",
      /without a timeout/,
    ],
    // Imported under another name: the call to check is the alias.
    [
      `from evaluator_support import call_with_deadline as deadline\n${markers}`
        + "answer = deadline(candidate.solve, value)\n",
      /without a timeout/,
    ],
    // `import *` opts in and brings the deadline in with it.
    [
      `from evaluator_support import *\n${markers}`
        + "answer = call_with_deadline(candidate.solve, value)\n",
      /without a timeout/,
    ],
    // Opted in, but nothing from it is called.
    [`from evaluator_support import *\n${markers}value = 1\n`, /uses nothing from it/],
    [`import os, evaluator_support as support\n${markers}value = 1\n`, /uses nothing from it/],
    // A trailing comment is part of the line, not of the module name.
    [`import evaluator_support  # staged by the framework\n${markers}value = 1\n`,
      /uses nothing from it/],
  ];
  for (const [evaluatorSource, expected] of cases) {
    const { deps: d } = deps();
    const refused = await startProposedRun(proposal({ mode: "custom_script", evaluatorSource }), d);
    assert.match(refused.refusedBecause ?? "", expected, evaluatorSource);
    assert.equal(refused.probe, undefined, "a refused evaluator never reaches the probe");
  }

  for (const evaluatorSource of [
    `import evaluator_support\n${markers}`
      + "answer = evaluator_support.call_with_deadline(candidate.solve, value, timeout=1.0)\n",
    // The same, imported by name.
    `from evaluator_support import call_with_deadline\n${markers}`
      + "answer = call_with_deadline(candidate.solve, value, timeout=1.0)\n",
    // Only the input split, no deadline: still a use of the helper.
    `import evaluator_support\n${markers}`
      + "answer = candidate.solve(evaluator_support.candidate_copy(values))\n",
    // Imported under another name.
    `import evaluator_support as support\n${markers}`
      + "answer = support.call_with_deadline(candidate.solve, value, timeout=1.0)\n",
    // Parenthesized multi-line import, one member used by its own name.
    `from evaluator_support import (\n    candidate_copy,\n    pristine,\n)\n${markers}`
      + "answer = candidate.solve(candidate_copy(values))\n",
    // `import *` with a member called directly.
    `from evaluator_support import *\n${markers}answer = candidate.solve(pristine(values))\n`,
    // An aliased import with a trailing comment: the alias is `support`.
    `import evaluator_support as support  # staged by the framework\n${markers}`
      + "answer = support.call_with_deadline(candidate.solve, value, timeout=1.0)\n",
    // A bare import with a comment is still an opt-in.
    `import evaluator_support  # staged by the framework\n${markers}`
      + "answer = evaluator_support.call_with_deadline(candidate.solve, value, timeout=1.0)\n",
  ]) {
    const { deps: d } = deps();
    const result = await startProposedRun(proposal({ mode: "custom_script", evaluatorSource }), d);
    assert.equal(result.refusedBecause, undefined, evaluatorSource);
  }
});

test("a script that merely mentions the helper, or defines its own, is not refused", async () => {
  // The measured legacy shapes. A comment that names the helper, and a script
  // with its own `call_with_deadline(func, args, limit)` called positionally,
  // both work today; a raw-substring opt-in refused them and would have turned a
  // reliability fix into a migration nobody asked for.
  const markers = 'import os\nos.environ["SCIENCE_AGENT_SHARDS"]\nos.environ["SCIENCE_AGENT_RESULT"]\n';
  const cases = [
    `${markers}# evaluator_support.call_with_deadline is not used here; a queue timeout is enough\n`
      + "value = 1\n",
    `${markers}def call_with_deadline(func, args, limit):\n    return func(args, timeout=limit)\n`
      + "answer = call_with_deadline(candidate.solve, values, 1.0)\n",
  ];
  for (const evaluatorSource of cases) {
    const { deps: d } = deps();
    const result = await startProposedRun(proposal({ mode: "custom_script", evaluatorSource }), d);
    assert.equal(result.refusedBecause, undefined, evaluatorSource);
  }
});

test("a legacy evaluator that waits on a thread with a timeout is not refused", async () => {
  // Deliberately not a keyword ban. The daemon-thread watchdog keeps working —
  // the probe checks what it can observe and says the cleanup was not observed —
  // because refusing every script written before the helper existed would turn
  // a reliability fix into a migration nobody asked for.
  const { deps: d } = deps();
  const result = await startProposedRun(proposal({
    mode: "custom_script",
    evaluatorSource: 'import os, queue, threading\n'
      + 'os.environ["SCIENCE_AGENT_SHARDS"]\nos.environ["SCIENCE_AGENT_RESULT"]\n'
      + "box = queue.Queue()\n"
      + "threading.Thread(target=lambda: box.put(1), daemon=True).start()\n"
      + "try:\n    box.get(timeout=1)\nexcept queue.Empty:\n    pass\n",
  }), d);

  assert.equal(result.refusedBecause, undefined);
});

test("a judge model without credentials is refused before probing", async () => {
  let probed = false;
  const { deps: d } = deps({
    model: (id) => ({ hasApiToken: id === "m1", id, name: id }),
    orchestrator: {
      probe: async () => { probed = true; throw new Error("unexpected probe"); },
      sandboxCapability: async () => ({ available: true, backend: "bwrap" }),
    } as never,
  });
  const result = await startProposedRun(proposal({
    judgeModelId: "unconfigured-token", mode: "llm_judge", rubric: "Accurate and concise",
  }), d);
  assert.equal(probed, false);
  assert.match(result.refusedBecause ?? "", /judge model "unconfigured-token" has no API token/);
});

test("pinned parent thinking defeats a quiet proposal and prices the actual OpenEvolve goal", async () => {
  const parent = { thinkingMode: "enabled" as const, thinkingEffort: "low" as const };
  const requested = proposal({ algorithm: "openevolve", thinking: "disabled", thinkingEffort: "high" });
  let goal: EvolveGoal | undefined;
  const { deps: d } = deps({ thinking: parent.thinkingMode, thinkingEffort: parent.thinkingEffort });
  d.orchestrator.start = (async (input: { goal: EvolveGoal }) => {
    goal = input.goal;
    return { id: "run-1", status: "running" };
  }) as never;
  const policy = resolveEvolveThinking(requested, parent, true);
  const plan = describeEvolveBudget(undefined, policy.thinking, policy.thinkingEffort);
  const result = await startProposedRun({ ...requested, ...policy }, d);
  assert.equal(result.refusedBecause, undefined);
  assert.equal(goal?.thinking, "enabled");
  assert.equal(goal?.thinkingEffort, "low");
  assert.equal(goal?.budget.maxTokensPerCall, 128_000);
  assert.equal(goal?.budget.maxTokensPerCall, plan.perCallCeiling.openevolve);
  assert.deepEqual(resolveEvolveThinking(requested, parent, false), { thinking: "disabled", thinkingEffort: undefined });
});

for (const requested of [undefined, "judge-id", "Judge", "deepseek-flash"]) {
  test(`judge model resolves ${requested ?? "default"} to a frozen ID`, async () => {
    let checked: EvolveGoal | undefined;
    const { deps: d } = deps({
      modelId: "judge-id",
      models: () => [{ id: "judge-id", name: "Judge", model: "deepseek-flash", hasApiToken: true }],
    });
    d.orchestrator.probe = async (goal) => { checked = goal; return { baseline: 0.4, flat: false, label: "damaged", worsened: 0.1 }; };
    const result = await startProposedRun(proposal({ mode: "llm_judge", rubric: "Score clarity from 0 to 10", judgeModelId: requested }), d);
    assert.equal(result.refusedBecause, undefined);
    const measure = checked!.scorecard.criteria[0]!.measure;
    assert.equal(measure.kind, "llm_judge");
    if (measure.kind === "llm_judge") assert.equal(measure.judgeModelId, "judge-id");
  });
}
for (const scenario of ["unknown", "ambiguous", "credentials"] as const) {
  test(`invalid judge ${scenario} is rejected before paid probe`, async () => {
    let probed = false;
    const { deps: d } = deps({ models: () => scenario === "unknown" ? [] : [
      { id: "one", name: "Judge", hasApiToken: scenario !== "credentials" },
      ...(scenario === "ambiguous" ? [{ id: "two", name: "Judge", hasApiToken: true }] : []),
    ] });
    d.orchestrator.probe = async () => { probed = true; throw new Error("must not probe"); };
    const result = await startProposedRun(proposal({ mode: "llm_judge", rubric: "Score clarity", judgeModelId: "Judge" }), d);
    assert.match(result.refusedBecause ?? "", /Unknown|Ambiguous|no API token/);
    assert.equal(probed, false);
  });
}

test("a preflight refusal creates no run and correcting the proposal starts exactly one", async () => {
  // G-边-06: the user/agent must see why the design was refused and nothing
  // dirty may exist; the same proposal with the problem fixed must succeed.
  let probed = 0;
  let started = 0;
  const { deps: refusedDeps } = deps({
    activeRuns: async () => [],
    model: () => ({ hasApiToken: false, id: "m1", name: "M" }),
    orchestrator: {
      probe: async () => { probed += 1; return { baseline: 0.4, flat: false, label: "probe", worsened: 0.1 }; },
      sandboxCapability: async () => ({ available: true, backend: "bwrap" }),
      start: async () => { started += 1; return { id: "run-bad", status: "running" }; },
    } as never,
  });
  const refused = await startProposedRun(proposal(), refusedDeps);
  assert.equal(refused.run, undefined);
  assert.match(refused.refusedBecause ?? "", /has no API token/);
  assert.match(refused.refusedBecause ?? "", /save an API token/);
  assert.equal(probed, 0, "preflight refuses before the probe spends anything");
  assert.equal(started, 0, "no run is created for a refused proposal");

  const { deps: fixedDeps } = deps({
    activeRuns: async () => [],
    orchestrator: {
      probe: async () => { probed += 1; return { baseline: 0.4, flat: false, label: "probe", worsened: 0.1 }; },
      sandboxCapability: async () => ({ available: true, backend: "bwrap" }),
      start: async () => { started += 1; return { id: "run-good", status: "running" }; },
    } as never,
  });
  const accepted = await startProposedRun(proposal(), fixedDeps);
  assert.equal(accepted.refusedBecause, undefined);
  assert.equal(accepted.run?.id, "run-good");
  assert.equal(probed, 1);
  assert.equal(started, 1, "a corrected proposal creates one run");
});
