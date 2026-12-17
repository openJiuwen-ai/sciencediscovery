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

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { appendEvolveDirection, type EvolveEventRecord, type EvolveRun } from "@sciencediscovery/schema";

import type { RunStreamEvent } from "../src/api/types.js";
import {
  composeEvolveMessage,
  evolveCommand,
  evolveCommandAlgorithm,
  evolveCommandCheckpointMode,
  evolveCommandDisplayText,
  evolveCommandGoal,
  evolveDraftTask,
  isEvolveCommand,
  isEvolveSkill,
  latestEvolveCheckpointMode,
  splitEvolveCommand,
} from "../src/evolve/command.js";
import {
  adoptRunStatus,
  bestCandidate,
  emptyRunView,
  evolveShortTitle,
  formatElapsed,
  formatScore,
  formatTokens,
  gatePassed,
  headlineScore,
  isPlaceholderGoal,
  nodeTone,
  populationMembers,
  reduceEvolveRecord,
  verdictOf,
  type EvolveCandidateView,
  type EvolveRunView,
} from "../src/evolve/model.js";
import { collapseContext, diffLines } from "../src/evolve/text-diff.js";
import { emptyRunStream } from "../src/run-stream/model.js";
import { reduceRunStream } from "../src/run-stream/reducer.js";

function record(sequence: number, event: EvolveEventRecord["event"]): EvolveEventRecord {
  return { createdAt: "2026-01-01T00:00:00.000Z", event, sequence };
}

/** The smallest log that produces one accepted expansion over a baseline. */
function runWithOneWinner(): EvolveRunView {
  const events: EvolveEventRecord[] = [
    record(1, { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" }),
    record(2, { baselineScore: 0.4, codeHash: "sha256:root", nodeIndex: 0, type: "seeded" }),
    record(3, {
      ancestorVisits: [{ nodeIndex: 0, visits: 1 }],
      nodeIndex: 1,
      type: "selected",
    }),
    record(4, {
      changeSummary: "Memoize the fit",
      codeHash: "sha256:a",
      depth: 1,
      nodeIndex: 1,
      parentIndex: 0,
      score: 0.55,
      valid: true,
      type: "expanded",
    }),
    record(5, { gateScore: 0.6, nodeIndex: 1, rolloutScore: 0.55, type: "evaluated" }),
    record(6, { accepted: true, nodeIndex: 1, type: "merged" }),
  ];
  return events.reduce(reduceEvolveRecord, emptyRunView());
}

test("a search's log folds into one candidate table", () => {
  const view = runWithOneWinner();
  assert.equal(view.status, "running");
  assert.equal(view.baselineScore, 0.4);
  assert.equal(view.expansions, 1);
  assert.equal(view.candidates.length, 2);
  const winner = view.candidates.find((candidate) => candidate.nodeIndex === 1);
  assert.equal(winner?.accepted, true);
  assert.equal(winner?.gateScore, 0.6);
  assert.equal(winner?.rolloutScore, 0.55);
  assert.equal(winner?.parentIndex, 0);
  assert.equal(winner?.codeHash, "sha256:a");
  assert.equal(view.rootVisits, 1);
});

test("a candidate whose expanded record has not arrived keeps its place", () => {
  const view = [
    record(1, { baselineScore: 0.2, nodeIndex: 0, type: "seeded" }),
    record(2, { gateScore: 0.9, nodeIndex: 7, type: "evaluated" }),
    record(3, {
      depth: 2,
      nodeIndex: 7,
      parentIndex: 3,
      score: 0.9,
      valid: true,
      type: "expanded",
    }),
  ].reduce(reduceEvolveRecord, emptyRunView());
  const candidate = view.candidates.find((entry) => entry.nodeIndex === 7);
  assert.equal(candidate?.gateScore, 0.9);
  assert.equal(candidate?.parentIndex, 3);
  assert.equal(candidate?.depth, 2);
});

test("the watermark makes a replayed prefix free", () => {
  const view = runWithOneWinner();
  const replayed = reduceEvolveRecord(view, record(3, {
    ancestorVisits: [{ nodeIndex: 0, visits: 99 }],
    nodeIndex: 1,
    type: "selected",
  }));
  assert.equal(replayed, view);
});

test("the headline prefers the gate score, and the baseline before any winner", () => {
  const running = runWithOneWinner();
  assert.equal(headlineScore(running), 0.6);

  const seeded = [record(1, { baselineScore: 0.25, nodeIndex: 0, type: "seeded" })]
    .reduce(reduceEvolveRecord, emptyRunView());
  assert.equal(headlineScore(seeded), 0.25);
  assert.equal(bestCandidate(seeded)?.nodeIndex, 0);
});

test("a failed candidate never wins, even above the field", () => {
  const view = [
    record(1, { baselineScore: 0.1, nodeIndex: 0, type: "seeded" }),
    record(2, {
      depth: 1,
      nodeIndex: 1,
      parentIndex: 0,
      score: null,
      valid: false,
      type: "expanded",
    }),
  ].reduce(reduceEvolveRecord, emptyRunView());
  assert.equal(bestCandidate(view)?.nodeIndex, 0);
});

/** A CDR search: the engine names its winner only in `search_finished`, so a
 *  live run has to read the best accepted elite itself. */
function cdrRun(
  merged: Array<{ accepted: boolean; nodeIndex: number; reason?: string; score: number }>,
): EvolveRunView {
  const events: EvolveEventRecord[] = [
    record(1, { algorithm: "cdr", scorecardHash: "sha256:card", type: "search_started" }),
    record(2, { baselineScore: -2.33, codeHash: "sha256:seed", nodeIndex: 0, type: "seeded" }),
    ...merged.flatMap((entry, index) => [
      record(3 + index * 2, {
        changeSummary: `D${index}AW`,
        codeHash: `sha256:${entry.nodeIndex}`,
        depth: 1,
        nodeIndex: entry.nodeIndex,
        parentIndex: 0,
        score: entry.score,
        valid: true,
        type: "expanded",
      }),
      record(4 + index * 2, {
        accepted: entry.accepted,
        nodeIndex: entry.nodeIndex,
        reason: entry.reason ?? (entry.accepted ? "retained_constrained_elite" : ""),
        type: "merged",
      }),
    ]),
  ];
  return events.reduce(reduceEvolveRecord, emptyRunView());
}

test("a running CDR search shows its best accepted elite, not nothing", () => {
  const view = cdrRun([
    { accepted: true, nodeIndex: 1, score: -2.1 },
    { accepted: false, nodeIndex: 2, score: -1.5 },
    { accepted: true, nodeIndex: 3, score: -1.9 },
  ]);
  // node 2 scores higher but the gate refused it, so it cannot be the headline.
  assert.equal(bestCandidate(view)?.nodeIndex, 3);
  assert.equal(headlineScore(view), -1.9);
});

test("a running CDR search with nothing admitted yet shows the starting point", () => {
  const view = cdrRun([{ accepted: false, nodeIndex: 1, score: -1.5 }]);
  assert.equal(bestCandidate(view)?.nodeIndex, 0);
  assert.equal(headlineScore(view), -2.33);
});

test("the recorded CDR winner wins once the search ends", () => {
  const events: EvolveEventRecord[] = [
    record(1, { algorithm: "cdr", scorecardHash: "sha256:card", type: "search_started" }),
    record(2, { baselineScore: -2.33, nodeIndex: 0, type: "seeded" }),
    record(3, {
      codeHash: "sha256:1", depth: 1, nodeIndex: 1, parentIndex: 0,
      score: -1.9, valid: true, type: "expanded",
    }),
    record(4, { accepted: true, nodeIndex: 1, type: "merged" }),
    record(5, {
      codeHash: "sha256:2", depth: 1, nodeIndex: 2, parentIndex: 0,
      score: -1.7, valid: true, type: "expanded",
    }),
    record(6, { accepted: true, nodeIndex: 2, type: "merged" }),
    record(7, {
      bestNodeIndex: 1, candidates: 2, expansionsPlanned: 2, status: "succeeded",
      stopReason: "max_iters", type: "search_finished",
    }),
  ];
  const view = events.reduce(reduceEvolveRecord, emptyRunView());
  // The engine's own incumbent, even though node 2 scored higher.
  assert.equal(bestCandidate(view)?.nodeIndex, 1);
  assert.equal(headlineScore(view), -1.9);
});

test("the four verdicts stay apart", () => {
  const candidate = (over: Partial<EvolveCandidateView>): EvolveCandidateView => ({
    depth: 1,
    nodeIndex: 1,
    parentIndex: 0,
    score: 0.5,
    valid: true,
    visits: 0,
    ...over,
  });
  assert.equal(verdictOf(candidate({ accepted: true })), "accepted");
  assert.equal(verdictOf(candidate({ valid: false })), "failed");
  assert.equal(verdictOf(candidate({ category: "constraint-violated" })), "violated");
  assert.equal(verdictOf(candidate({ accepted: false })), "rejected");
  // A candidate the run never measured is not a candidate that would not run.
  assert.equal(verdictOf(candidate({ valid: false, category: "cancelled" })), "cancelled");
});

test("a finished search keeps its stop reason, planned count and test score", () => {
  const view = [
    record(1, { baselineScore: 0.3, nodeIndex: 0, type: "seeded" }),
    record(2, {
      bestNodeIndex: 0,
      bestTestScore: 0.28,
      expansionsPlanned: 40,
      status: "budget_exhausted",
      stopReason: "budget",
      type: "search_finished",
    }),
  ].reduce(reduceEvolveRecord, emptyRunView());
  assert.equal(view.status, "budget_exhausted");
  assert.equal(view.bestTestScore, 0.28);
  assert.equal(view.expansionsPlanned, 40);
  assert.equal(view.stopReason, "budget");
});

test("scores, tokens and spans are written for reading, not as raw numbers", () => {
  assert.equal(formatScore(0.51234), "0.5123");
  assert.equal(formatScore(null), "閳?);
  assert.equal(formatTokens(999), "999");
  assert.equal(formatTokens(12_400), "12k");
  assert.equal(formatTokens(1_234_567), "1.23M");
  assert.equal(formatElapsed(42), "42s");
  assert.equal(formatElapsed(125), "2m 05s");
  assert.equal(formatElapsed(3_720), "1h 02m");
});

test("a goal's title keeps the first sentence and cuts at the column budget", () => {
  assert.equal(evolveShortTitle("娴犺濮熼敍姘愁唨閸樺缂夊В鏃€娲挎妯糕偓鍌氬従娴ｆ瑧绮忛懞鍌樷偓?), "鐠佲晛甯囩紓鈺傜槷閺囨挳鐝?);
  assert.equal(evolveShortTitle("   "), "");
  const long = "鏉?.repeat(50);
  assert.equal(evolveShortTitle(long).endsWith("閳?), true);
  assert.equal(evolveShortTitle(long).length, 33);
});

test("a placeholder scorecard is recognisable", () => {
  assert.equal(isPlaceholderGoal({ scorecard: { hash: "sha256:placeholder" } }), true);
  assert.equal(isPlaceholderGoal({ scorecard: { hash: "sha256:real" } }), false);
});

test("a created search is counted as a reason to re-read the list, not as a message", () => {
  const event = {
    run: { id: "run-1" } as EvolveRun,
    type: "evolve_run.created",
  } as RunStreamEvent;
  const next = reduceRunStream(emptyRunStream(), event);
  assert.equal(next.evolveRunsCreated, 1);
  assert.equal(next.unknownEvents, 0);
  assert.equal(next.turns.length, 0);
});

test("a created research is counted too, so its card cannot be missed", () => {
  // The agent creates the research partway through the turn. Before this was
  // counted the event was deferred (i.e. swallowed), and the desktop only
  // re-read the list while the command's waiting window was open 閳?which a real
  // model's preparation outlasts, leaving the Idea Tree card missing.
  const event = {
    research: { id: "research-1" },
    type: "idea_research.created",
  } as RunStreamEvent;
  const next = reduceRunStream(emptyRunStream(), event);
  assert.equal(next.ideaResearchesCreated, 1);
  assert.equal(next.evolveRunsCreated, 0, "the two counters stay apart");
  assert.equal(next.unknownEvents, 0);
  assert.equal(next.turns.length, 0);
});

test("only the skill the command names opens the setup dialog", () => {
  // `/api/skills` reports the design skill under the id the command uses, so
  // the palette pick is the same skill the composer would have written.
  assert.equal(isEvolveSkill({ id: "evolve-design" }), true);
  assert.equal(isEvolveSkill({ id: "skill-creator" }), false);
  assert.equal(isEvolveSkill({ id: "evolve-designer" }), false);
});

test("the command parses only as the first word", () => {
  assert.equal(isEvolveCommand("/evolve-design --algorithm puct fewer bytes"), true);
  assert.equal(isEvolveCommand("please /evolve-design"), false);
  assert.equal(isEvolveCommand("/evolve-designer"), false);
  assert.equal(evolveCommandGoal("/evolve-design --algorithm openevolve faster"), "faster");
  assert.equal(evolveCommandGoal("/evolve-design"), "");
  assert.equal(evolveCommandGoal("hello"), undefined);
  assert.equal(
    evolveCommand("puct", "compress better"),
    "/evolve-design --algorithm puct compress better",
  );
});

test("a draft opens the dialog with the words already written", () => {
  // A command contributes the sentence after its flags; the flags themselves
  // are the dialog's own controls and are not re-asked as text.
  assert.equal(evolveDraftTask("/evolve-design --algorithm openevolve faster"), "faster");
  assert.equal(evolveDraftTask("/evolve-design"), undefined);
  // A sentence typed before the surface opened is the task, not noise.
  assert.equal(evolveDraftTask("  鐠佲晛甯囩紓鈺傜槷閺囨挳鐝? "), "鐠佲晛甯囩紓鈺傜槷閺囨挳鐝?);
  // A bare slash query is a palette pick, not a task.
  assert.equal(evolveDraftTask("/evolve"), undefined);
  assert.equal(evolveDraftTask("   "), undefined);
});

test("the pace flag is read as a flag, not as part of the goal", () => {
  // The dialog and a typed command produce the flags in the same order, but a
  // person may type them the other way round; both have to reach the agent
  // cleanly, and neither flag belongs in the goal the setup detour seeds.
  assert.equal(
    evolveCommandGoal("/evolve-design --algorithm puct --no-confirm fewer bytes"),
    "fewer bytes",
  );
  assert.equal(
    evolveCommandGoal("/evolve-design --no-confirm --algorithm openevolve faster"),
    "faster",
  );
  assert.equal(evolveCommandGoal("/evolve-design --no-confirm"), "");
  // A goal that merely mentions the phrase keeps it.
  assert.equal(
    evolveCommandGoal("/evolve-design explain --no-confirm elsewhere"),
    "explain --no-confirm elsewhere",
  );

  assert.equal(evolveCommandCheckpointMode("/evolve-design --no-confirm faster"), "auto");
  assert.equal(evolveCommandCheckpointMode("/evolve-design faster"), "confirm");
  assert.equal(evolveCommandCheckpointMode("hello"), undefined);

  // The pace the Session is on is the latest design command's, including one
  // still being sent 閳?a continuation, a question and an earlier design are
  // not commands.
  const user = (content: string) => ({ content, role: "user" });
  const reply = (content: string) => ({ content, role: "assistant" });
  assert.equal(latestEvolveCheckpointMode([]), undefined);
  assert.equal(latestEvolveCheckpointMode([user("/evolve-design one")]), "confirm");
  assert.equal(latestEvolveCheckpointMode([user("/evolve-design one"), reply("ok"), user("缂佈呯敾濮濄儵顎?1/4")]), "confirm");
  assert.equal(
    latestEvolveCheckpointMode([user("/evolve-design --no-confirm one"), user("/evolve-design two")]),
    "confirm",
  );
  assert.equal(latestEvolveCheckpointMode([user("/evolve-design one")], "/evolve-design --no-confirm two"), "auto");
  assert.equal(latestEvolveCheckpointMode([user("/evolve-design --no-confirm one")], "缂佈呯敾濮濄儵顎?1/4"), "auto");

  assert.equal(evolveCommandAlgorithm("/evolve-design --algorithm openevolve faster"), "openevolve");
  assert.equal(evolveCommandAlgorithm("/evolve-design --no-confirm --algorithm puct faster"), "puct");
  // A goal that mentions the flag keeps it as text, and text is not a choice.
  assert.equal(evolveCommandAlgorithm("/evolve-design explain --algorithm openevolve"), undefined);
  assert.equal(evolveCommandAlgorithm("/evolve-design faster"), undefined);
  assert.equal(evolveCommandAlgorithm("hello"), undefined);

  assert.equal(
    evolveCommand("openevolve", "faster", "auto"),
    "/evolve-design --algorithm openevolve --no-confirm faster",
  );
  assert.equal(
    evolveCommand("puct", "faster", "confirm"),
    "/evolve-design --algorithm puct faster",
  );
});

test("a goal that starts with a flag keeps its own text", () => {
  // The dialog hands the goal to the command, and the setup detour reads it
  // back: a goal whose first word is a flag must not flip the pace or lose
  // that word. The line break the command writes is what ends its flags.
  const command = evolveCommand("puct", "--no-confirm 閺勵垰鐣ч幎銈堢箻缁嬪娈戦崣鍌涙殶閿涘奔绗夐弰顖濆Ν婵傚繐绱戦崗?);
  assert.equal(
    command,
    "/evolve-design --algorithm puct\n--no-confirm 閺勵垰鐣ч幎銈堢箻缁嬪娈戦崣鍌涙殶閿涘奔绗夐弰顖濆Ν婵傚繐绱戦崗?,
  );
  assert.equal(evolveCommandGoal(command), "--no-confirm 閺勵垰鐣ч幎銈堢箻缁嬪娈戦崣鍌涙殶閿涘奔绗夐弰顖濆Ν婵傚繐绱戦崗?);
  assert.equal(evolveCommandCheckpointMode(command), "confirm");

  // The dialog's own pace is still read from the flags it wrote.
  const auto = evolveCommand("puct", "--algorithm is the goal here", "auto");
  assert.equal(evolveCommandCheckpointMode(auto), "auto");
  assert.equal(evolveCommandGoal(auto), "--algorithm is the goal here");

  // A typed goal that merely mentions a flag on one line keeps it too 閳?and
  // mentioning it is not the same as carrying it.
  assert.equal(
    evolveCommandGoal("/evolve-design explain --allow-direct elsewhere"),
    "explain --allow-direct elsewhere",
  );
});

test("a command placed in the composer splits into the token and the sentence", () => {
  // The dialog's message is not sent: its flags become a token in the input
  // and its goal becomes the first draft after it.
  assert.deepEqual(
    splitEvolveCommand("/evolve-design --algorithm openevolve --no-confirm 鐠佲晛甯囩紓鈺傜槷閺囨挳鐝?),
    { command: "/evolve-design --algorithm openevolve --no-confirm", goal: "鐠佲晛甯囩紓鈺傜槷閺囨挳鐝? },
  );
  assert.deepEqual(
    splitEvolveCommand("/evolve-design --algorithm puct --allow-direct"),
    { command: "/evolve-design --algorithm puct --allow-direct", goal: "" },
  );
  // The token and the sentence rejoin into the same message, including the
  // line break that keeps a flag-looking goal from being read as a flag.
  const split = splitEvolveCommand("/evolve-design --algorithm puct --no-confirm 閺囨潙鐨€涙濡?);
  assert.equal(composeEvolveMessage(split.command, split.goal), "/evolve-design --algorithm puct --no-confirm 閺囨潙鐨€涙濡?);
  assert.equal(
    composeEvolveMessage("/evolve-design --algorithm puct", "--no-confirm 閺勵垰寮弫?),
    "/evolve-design --algorithm puct\n--no-confirm 閺勵垰寮弫?,
  );
});

test("the direct-execution flag is a flag, not part of the goal", () => {
  // The dialog writes it only after the warning is answered, so the client
  // never reads it back as an approval; it is still flags, not goal text, and
  // the detour carries the goal without it.
  assert.equal(
    evolveCommandGoal("/evolve-design --algorithm puct --allow-direct fewer bytes"),
    "fewer bytes",
  );
  // A goal that merely mentions the phrase keeps it.
  assert.equal(
    evolveCommandGoal("/evolve-design explain --allow-direct elsewhere"),
    "explain --allow-direct elsewhere",
  );

  assert.equal(
    evolveCommand("puct", "faster", "confirm", true),
    "/evolve-design --algorithm puct --allow-direct faster",
  );
  assert.equal(
    evolveCommand("openevolve", "faster", "auto", true),
    "/evolve-design --algorithm openevolve --no-confirm --allow-direct faster",
  );
  // Off by default: only the dialog's switch writes it.
  assert.equal(evolveCommand("puct", "faster"), "/evolve-design --algorithm puct faster");
});

test("the diff shows an insertion as an insertion, not as a rewritten file", () => {
  const rows = diffLines("a\nb\nc", "a\nnew\nb\nc");
  assert.deepEqual(
    rows.map((row) => [row.kind, row.text]),
    [["context", "a"], ["added", "new"], ["context", "b"], ["context", "c"]],
  );
  assert.equal(rows[1]?.rightLine, 2);
  assert.equal(rows[2]?.leftLine, 2);
});

test("a run whose stream ended without an event still learns it failed", () => {
  // A failed run used to keep showing 鏉╂劘顢戞稉? its error banner came from the
  // run record the cards poll, but the header only ever read statuses off
  // events, and a run the control plane settles emits no terminal event.
  const running = { ...emptyRunView(), status: "running" as const };
  const failed = adoptRunStatus(running, "failed");
  assert.equal(failed.status, "failed");
  assert.notEqual(failed, running, "the record's status wins");
  // Nothing new is nothing to redraw: the panel re-renders on every poll.
  assert.equal(adoptRunStatus(failed, "failed"), failed);
});

test("a chosen parent grows a blank node until the round lands", () => {
  const started = [
    record(1, { baselineScore: 0.2, codeHash: "sha256:root", nodeIndex: 0, type: "seeded" }),
    record(2, { ancestorVisits: [{ nodeIndex: 0, visits: 1 }], nodeIndex: 0, type: "selected" }),
  ].reduce(reduceEvolveRecord, emptyRunView());
  const pending = started.candidates.find((candidate) => candidate.running);
  assert.equal(pending?.parentIndex, 0);
  assert.equal(pending?.score, null);
  assert.equal(started.stage, "draft");
  assert.equal(started.roundStartedAt, "2026-01-01T00:00:00.000Z");
  assert.equal(bestCandidate(started)?.nodeIndex, 0);

  const moving = reduceEvolveRecord(started, record(3, {
    level: "info",
    message: "npu stage: protenix",
    type: "log",
  }));
  assert.equal(moving.stage, "protenix");
  assert.equal(moving.candidates.some((candidate) => candidate.running), true);

  const landed = reduceEvolveRecord(moving, record(4, {
    depth: 1,
    nodeIndex: 1,
    parentIndex: 0,
    score: 0.4,
    valid: true,
    type: "expanded",
  }));
  assert.equal(landed.candidates.some((candidate) => candidate.running), false);
  assert.equal(landed.stage, undefined);
  assert.equal(landed.candidates.find((candidate) => candidate.nodeIndex === 1)?.score, 0.4);

  const settled = adoptRunStatus({ ...landed, status: "running" }, "succeeded");
  assert.equal(settled.candidates.some((candidate) => candidate.running), false);
});

test("OpenEvolve selects an iteration without adding a parent or a waiting node", () => {
  const view = [
    record(1, { algorithm: "openevolve", scorecardHash: "sha256:card", type: "search_started" }),
    record(2, { baselineScore: 0.2, nodeIndex: 0, type: "seeded" }),
    record(3, { ancestorVisits: [], nodeIndex: 7, type: "selected" }),
  ].reduce(reduceEvolveRecord, emptyRunView());
  assert.deepEqual(view.candidates.map((candidate) => candidate.nodeIndex), [0]);
  assert.equal(view.stage, undefined);
  assert.equal(view.roundStartedAt, undefined);
  assert.equal(view.lastSequence, 3);
});

test("replaying history into a terminal run still folds results and leaves the round cleared", () => {
  const view = [
    record(1, { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" }),
    record(2, { baselineScore: 0.2, nodeIndex: 0, type: "seeded" }),
    record(3, { ancestorVisits: [{ nodeIndex: 0, visits: 1 }], nodeIndex: 0, type: "selected" }),
    record(4, { depth: 1, nodeIndex: 1, parentIndex: 0, score: 0.4, type: "expanded", valid: true }),
    record(5, { ancestorVisits: [{ nodeIndex: 0, visits: 2 }], nodeIndex: 0, type: "selected" }),
    record(6, { level: "info", message: "npu stage: protenix", type: "log" }),
  ].reduce(reduceEvolveRecord, adoptRunStatus(emptyRunView(), "failed"));
  assert.equal(view.status, "failed");
  assert.equal(view.expansions, 1);
  assert.equal(view.stage, undefined);
  assert.equal(view.roundStartedAt, undefined);
  assert.deepEqual(view.candidates.map((candidate) => candidate.nodeIndex), [0, 1]);
  assert.equal(adoptRunStatus(view, "running"), view);
});

test("an empty before-side reads as all new", () => {
  const rows = diffLines("", "x\ny");
  assert.deepEqual(rows.map((row) => row.kind), ["added", "added"]);
});

test("context folding keeps the changed rows and their neighbours", () => {
  const before = Array.from({ length: 20 }, (_unused, at) => `line ${at}`).join("\n");
  const after = before.replace("line 10", "line ten");
  const folded = collapseContext(diffLines(before, after), 1);
  assert.equal(folded.hidden, 17);
  assert.deepEqual(
    folded.rows.map((row) => row.text),
    ["line 9", "line 10", "line ten", "line 11"],
  );
});


test("a CDR node's tone follows the gate verdict, not the score or the seat", () => {
  const view = cdrRun([
    { accepted: true, nodeIndex: 1, reason: "retained_constrained_elite", score: -2.1 },
    // Passed the gate, refused a seat: distance to the pool was too small.
    { accepted: false, nodeIndex: 2, reason: "cdr_distance_not_retained", score: -1.5 },
    // The gate itself refused this one.
    {
      accepted: false,
      nodeIndex: 3,
      reason: "CDR contact fraction 0.4 or CDR3 hotspot contacts failed the 5 A gate",
      score: -1.4,
    },
    // Nothing recorded a verdict: unknown, never painted amber.
    { accepted: false, nodeIndex: 4, score: -1.6 },
  ]);
  const kept = view.candidates.find((candidate) => candidate.nodeIndex === 1)!;
  const unseated = view.candidates.find((candidate) => candidate.nodeIndex === 2)!;
  const gated = view.candidates.find((candidate) => candidate.nodeIndex === 3)!;
  const unknown = view.candidates.find((candidate) => candidate.nodeIndex === 4)!;
  assert.equal(gatePassed(kept, true), true);
  assert.equal(gatePassed(unseated, true), true);
  assert.equal(gatePassed(gated, true), false);
  assert.equal(gatePassed(unknown, true), undefined);
  assert.equal(nodeTone(kept, { cdr: true }), "significant");
  assert.equal(nodeTone(unseated, { cdr: true }), "significant");
  assert.equal(nodeTone(gated, { cdr: true }), "gate-failed");
  assert.equal(nodeTone(unknown, { cdr: true }), "quiet");
  // The crown only ever sits on a node whose gate passed.
  assert.equal(nodeTone(gated, { bestIndex: 3, cdr: true }), "gate-failed");
  assert.equal(nodeTone(unseated, { bestIndex: 2, cdr: true }), "significant");
  assert.equal(nodeTone(kept, { bestIndex: 1, cdr: true }), "best");
  // A PUCT node keeps the tones it had: a refused one is not a gate failure.
  assert.equal(nodeTone(unseated, { cdr: false }), "quiet");
});

test("without the population event the accepted set stands in", () => {
  const view = cdrRun([
    { accepted: true, nodeIndex: 1, score: -2.1 },
    { accepted: false, nodeIndex: 2, score: -1.5 },
  ]);
  assert.deepEqual([...populationMembers(view)], [1]);
});
test("the transcript form keeps the design flags and drops only --allow-direct", () => {
  const sent = evolveCommand("puct", "提升薄膜通量并保持选择性", "auto", true);
  assert.equal(sent, "/evolve-design --algorithm puct --no-confirm --allow-direct 提升薄膜通量并保持选择性");
  assert.equal(
    evolveCommandDisplayText(sent),
    "/evolve-design --algorithm puct --no-confirm 提升薄膜通量并保持选择性",
  );
  assert.doesNotMatch(evolveCommandDisplayText(sent), /--allow-direct/u);

  // A command without the acceptance switch is drawn as it was sent, in order.
  assert.equal(
    evolveCommandDisplayText("/evolve-design --algorithm openevolve 只用开源模型"),
    "/evolve-design --algorithm openevolve 只用开源模型",
  );
  assert.equal(evolveCommandDisplayText("/evolve-design 提升通量"), "/evolve-design 提升通量");
  assert.equal(evolveCommandDisplayText("/evolve-design"), "/evolve-design");

  // Only the explicit `=true` spelling is the flag's value; the flag itself is
  // written without one, so a bare `true`/`false` after it is the goal's first
  // word (F4 on #1704: `false positives …` lost its first word).
  assert.equal(
    evolveCommandDisplayText("/evolve-design --algorithm puct --allow-direct=true 目标"),
    "/evolve-design --algorithm puct 目标",
  );
  const falsePositives = "/evolve-design --algorithm puct --no-confirm --allow-direct false positives must stay low";
  assert.equal(
    evolveCommandDisplayText(falsePositives),
    "/evolve-design --algorithm puct --no-confirm false positives must stay low",
    "a goal that starts with false keeps its first word",
  );
  assert.equal(
    evolveCommandGoal(falsePositives),
    "false positives must stay low",
    "and the setup detour seeds the sentence the person wrote",
  );
  assert.equal(
    evolveCommandDisplayText("/evolve-design --allow-direct true negatives matter"),
    "/evolve-design true negatives matter",
    "a goal that starts with true keeps its first word too",
  );

  // A goal that itself begins with a flag is introduced by a line break, and the
  // break is what ends the flags: the goal keeps its own text.
  const flagged = evolveCommand("puct", "--dry-run 先算一遍");
  assert.equal(flagged, "/evolve-design --algorithm puct\n--dry-run 先算一遍");
  assert.equal(evolveCommandDisplayText(flagged), "/evolve-design --algorithm puct\n--dry-run 先算一遍");

  // Anything that is not this command keeps every character.
  assert.equal(evolveCommandDisplayText("帮我看看 --allow-direct 是什么意思"), "帮我看看 --allow-direct 是什么意思");
  assert.equal(evolveCommandDisplayText("/evolve 别的命令"), "/evolve 别的命令");
  assert.equal(evolveCommandDisplayText(""), "");
});

test("a multi-line goal keeps its lines in the transcript form", () => {
  const sent = evolveCommand("puct", "第一行目标\n第二行约束");
  assert.equal(evolveCommandDisplayText(sent), "/evolve-design --algorithm puct 第一行目标\n第二行约束");
});

test("a custom-scope send shows its flags and goal, not the direction block the dialog appended", () => {
  // #1704: with 自定义演进参数 on, the dialog sends `appendEvolveDirection(...)`,
  // so the message the agent reads carries a fenced JSON block. The row must
  // print what the person wrote; the block is input for the search.
  const direction = { baseline: JSON.stringify({ window: 8, capacity: 32 }), editable: ["window"] };
  const sent = appendEvolveDirection(
    "/evolve-design --algorithm openevolve --no-confirm --allow-direct 让压缩比更高，且完全无损",
    direction,
  );
  const shown = evolveCommandDisplayText(sent);
  assert.equal(shown, "/evolve-design --algorithm openevolve --no-confirm 让压缩比更高，且完全无损");
  assert.doesNotMatch(shown, /evolve-input|baseline|window/u);
  // The message itself is untouched: the back end still reads the block.
  assert.match(sent, /```evolve-input/u);
  assert.match(sent, /"baseline"/u);
});

test("a block the schema cannot parse is left alone rather than dropped", () => {
  const broken = "/evolve-design 保持选择性\n\n```evolve-input\n{not json}\n```";
  assert.match(evolveCommandDisplayText(broken), /evolve-input/u);
});

test("a goal that begins with true or false survives the switch the dialog writes", () => {
  // The Windows dialog writes `--allow-direct` with no value, then the goal on
  // the same line; `false positives` is an ordinary research goal.
  const sent = evolveCommand("puct", "false positives must stay low", "auto", true);
  assert.equal(
    sent,
    "/evolve-design --algorithm puct --no-confirm --allow-direct false positives must stay low",
  );
  assert.equal(
    evolveCommandDisplayText(sent),
    "/evolve-design --algorithm puct --no-confirm false positives must stay low",
  );
  assert.equal(evolveCommandGoal(sent), "false positives must stay low");
});
