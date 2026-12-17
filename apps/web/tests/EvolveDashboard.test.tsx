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
 * The dashboard's four blocks, at the level where they can be wrong silently.
 *
 * The chart's job is to keep three measurements apart; the stream's is to name
 * which of four things happened to a candidate; the diff's is to show the few
 * lines that changed inside a program that grew. Each of those is a pure
 * function underneath, and each fails by drawing something plausible.
 */

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";


import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { EvolveGoal } from "@sciencediscovery/schema";

import type { ApiClient } from "../src/api.js";
import { formatDuration } from "../src/evolve/BudgetBar.js";
import { CandidateDetail } from "../src/evolve/CandidateDetail.js";
import { EvolveRunCard } from "../src/evolve/EvolveRunCard.js";
import { LocaleProvider } from "../src/i18n/LocaleProvider.js";
import { CandidateStream } from "../src/evolve/CandidateStream.js";
import { collectSeries } from "../src/evolve/ScoreChart.js";
import { collapseContext, diffLines } from "../src/evolve/text-diff.js";
import { emptyRunView, verdictOf, type EvolveCandidateView, type EvolveRunView } from "../src/evolve/model.js";

function candidate(overrides: Partial<EvolveCandidateView> = {}): EvolveCandidateView {
  return {
    depth: 1, nodeIndex: 1, parentIndex: 0, score: 0.5, valid: true, visits: 1, ...overrides,
  };
}

function view(candidates: EvolveCandidateView[], extra: Partial<EvolveRunView> = {}): EvolveRunView {
  return { ...emptyRunView(), candidates, ...extra };
}

// --- ① the chart --------------------------------------------------------------

test("the chart keeps the three measurements apart", () => {
  const series = collectSeries(view([
    candidate({ gateScore: 0.4, nodeIndex: 1, rolloutScore: 0.9 }),
  ]));

  // Better on what the search sees, worse on what decides — the case the whole
  // rollout/gate split exists to catch. One averaged line would draw it as
  // progress.
  assert.deepEqual(series.rollout, [{ index: 1, value: 0.9 }]);
  assert.deepEqual(series.gate, [{ index: 1, value: 0.4 }]);
});

test("an engine that measures once still gets one line, not none", () => {
  // PUCT scores a node on the gate shards and ranks on that same number, so
  // there is no separate rollout figure to draw. Falling back to `score` beats
  // an empty chart on a run that is working.
  const series = collectSeries(view([candidate({ score: 0.62 })]));
  assert.deepEqual(series.gate, [{ index: 1, value: 0.62 }]);
  assert.deepEqual(series.rollout, [{ index: 1, value: 0.62 }]);
});

test("a failed expansion is a point on the axis, not a gap in the line", () => {
  const series = collectSeries(view([
    candidate({ nodeIndex: 1, score: 0.5 }),
    candidate({ nodeIndex: 2, score: null, valid: false }),
    candidate({ nodeIndex: 3, score: 0.7 }),
  ]));

  // A gap reads as "nothing happened here". What happened is that a candidate
  // was spent.
  assert.deepEqual(series.failed, [2]);
  assert.deepEqual(series.gate.map((point) => point.index), [1, 3]);
});

test("CDR renders historical and current measurements as one objective series", () => {
  const state = view([
    candidate({ score: -0.62, gateScore: -0.62 }),
    candidate({ nodeIndex: 2, score: -0.8 }),
  ], { algorithm: "cdr", baselineScore: -0.7 });
  assert.deepEqual(collectSeries(state), {
    failed: [], gate: [], rollout: [], objective: [
      { index: 1, value: -0.62 }, { index: 2, value: -0.8 },
    ],
  });
  const html = renderToStaticMarkup(createElement(ScoreChart, { view: state }));
  assert.match(html, /Objective score -0\.8000/);
  assert.doesNotMatch(html, /held-out gate|evolve-chart-key-rollout|evolve-chart-line/);
});

test("CDR candidate details show substitutions and the measured objective", () => {
  const client = {} as ApiClient;
  const html = renderToStaticMarkup(createElement(CandidateDetail, {
    candidate: candidate({ changeSummary: "D2CW", score: -0.62, gateScore: -0.62 }),
    cdr: true, client, onClose: () => {}, runId: "run",
  }));
  assert.match(html, /Substitutions from parent/);
  assert.match(html, /D2CW/);
  assert.match(html, /-0\.6200/);
  assert.doesNotMatch(html, /held-out gate|Reading source/);
});

// --- ③ the stream --------------------------------------------------------------

test("the stream names which of four things happened", () => {
  // A score column alone renders all four as a blank, and each one sends the
  // user somewhere different.
  assert.equal(verdictOf(candidate({ accepted: true })), "accepted");
  assert.equal(verdictOf(candidate({ accepted: false, category: "below-threshold" })), "rejected");
  assert.equal(verdictOf(candidate({
    accepted: false, category: "candidate-failed", score: null, valid: false,
  })), "failed");
  assert.equal(verdictOf(candidate({
    accepted: false, category: "constraint-violated", score: null, valid: false,
  })), "violated");
});

test("a cancelled candidate is neither accepted, rejected, nor failed", () => {
  // A run that ran out of budget before this candidate was measured. Calling it
  // "did not run" points at the candidate's code; the fix is a bigger budget.
  const cancelled = candidate({
    accepted: false, category: "cancelled", score: null, valid: false,
  });
  assert.equal(verdictOf(cancelled), "cancelled");
  assert.notEqual(verdictOf(cancelled), "failed");
});

test("a cancelled candidate reads as not evaluated, not as did not run", () => {
  // The verdict is what the row prints, so the label is part of the fix: the
  // card and the list used to say "did not run" for a candidate the search
  // never measured, which points the reader at the candidate's code.
  const engine = "not evaluated: cancelled by token budget reached (600000)";
  const cancelled = candidate({
    accepted: false, category: "cancelled", error: engine,
    nodeIndex: 2, parentIndex: 0, score: null, valid: false,
  });
  const render = (locale: "en" | "zh-CN", value = cancelled) => renderToStaticMarkup(createElement(
    LocaleProvider, { initialLocale: locale },
    createElement(CandidateStream, { candidates: [value], onSelect: () => undefined }),
  ));

  const english = render("en");
  assert.match(english, /evolve-verdict-cancelled/);
  assert.match(english, /not evaluated/);
  assert.doesNotMatch(english, /did not run/);
  // The summary column used to print the engine's sentence beside a correctly
  // localized verdict. It stays neutral instead.
  assert.doesNotMatch(english, /not evaluated: cancelled by token budget/);
  assert.match(english, /evolve-stream-summary">—<\/span>/);

  const chinese = render("zh-CN");
  assert.match(chinese, /未评估/);
  assert.doesNotMatch(chinese, /not evaluated: cancelled by token budget/);
  assert.match(chinese, /evolve-stream-summary">—<\/span>/);

  // A model-written summary is still the row's summary when there is one.
  const described = candidate({
    accepted: false,
    category: "cancelled",
    changeSummary: "缓存 fit 的结果",
    error: engine,
    nodeIndex: 3,
    parentIndex: 0,
    score: null,
    valid: false,
  });
  const describedZh = render("zh-CN", described);
  assert.match(describedZh, /evolve-stream-summary">缓存 fit 的结果<\/span>/);
  assert.doesNotMatch(describedZh, /not evaluated: cancelled by token budget/);
});

test("the web candidate detail never prints the stopped candidate's engine sentence as a failure", () => {
  const cancelled = candidate({
    accepted: false,
    category: "cancelled",
    error: "not evaluated: cancelled by a user stop",
    nodeIndex: 2,
    parentIndex: 0,
    reason: "not evaluated: cancelled by a user stop",
    score: null,
    valid: false,
  });
  const renderDetail = (locale: "en" | "zh-CN", value = cancelled) => renderToStaticMarkup(createElement(
    LocaleProvider, { initialLocale: locale },
    createElement(CandidateDetail, {
      candidate: value, client: {} as ApiClient, onClose: () => undefined, runId: "run-1",
    }),
  ));

  const zh = renderDetail("zh-CN");
  assert.match(zh, /<h4>未评估<\/h4>/);
  assert.match(zh, /还没有参与评估/);
  assert.doesNotMatch(zh, /<h4>失败原因<\/h4>/);
  const raw = zh.match(/<details class="evolve-detail-raw">([\s\S]*?)<\/details>/)?.[1] ?? "";
  assert.match(raw, /原始信息/);
  assert.match(raw, /not evaluated: cancelled by a user stop/);
  assert.equal((zh.match(/not evaluated: cancelled by a user stop/g) ?? []).length, 1);

  const en = renderDetail("en");
  assert.match(en, /<h4>not evaluated<\/h4>/);
  assert.doesNotMatch(en, /<h4>Failure<\/h4>/);
  assert.match(en, /Raw message/);

  // An evaluated failure keeps the ordinary failure section and its detail.
  const failed = candidate({
    accepted: false, category: "candidate-failed", error: "Traceback: boom", score: null, valid: false,
  });
  const failedZh = renderDetail("zh-CN", failed);
  assert.match(failedZh, /<h4>失败原因<\/h4>/);
  assert.match(failedZh, /Traceback: boom/);
  assert.doesNotMatch(failedZh, /未评估/);
  assert.doesNotMatch(failedZh, /原始信息/);
});

test("a violated constraint is not filed as an ordinary failure", () => {
  // "It broke a rule" and "it would not run" need opposite fixes.
  const violated = candidate({ accepted: false, category: "constraint-violated", valid: false });
  assert.notEqual(verdictOf(violated), "failed");
});

// --- ④ the budget --------------------------------------------------------------

test("elapsed time reads as a duration at every scale", () => {
  assert.equal(formatDuration(0), "0s");
  assert.equal(formatDuration(45), "45s");
  assert.equal(formatDuration(605), "10m05s");
  assert.equal(formatDuration(3_725), "1h02m");
  // A negative span (clocks move) is not a negative duration.
  assert.equal(formatDuration(-5), "0s");
});

// --- the diff -------------------------------------------------------------------

test("an insertion is an insertion, not a rewrite", () => {
  // A naive line-by-line walk reports every following line as changed, which is
  // exactly the reading the diff exists to prevent.
  const rows = diffLines("a\nb\nc", "x\na\nb\nc");

  assert.deepEqual(rows.map((row) => row.kind), ["added", "context", "context", "context"]);
  assert.equal(rows[0]?.text, "x");
  assert.equal(rows[0]?.leftLine, undefined);
  assert.equal(rows[0]?.rightLine, 1);
});

test("a deletion and a replacement are both visible", () => {
  const removed = diffLines("a\nb\nc", "a\nc");
  assert.deepEqual(removed.filter((row) => row.kind === "removed").map((row) => row.text), ["b"]);

  const replaced = diffLines("a\nb", "a\nB");
  assert.deepEqual(replaced.map((row) => row.kind), ["context", "removed", "added"]);
});

test("an unchanged candidate produces no changed rows", () => {
  const rows = diffLines("same\nlines", "same\nlines");
  assert.equal(rows.every((row) => row.kind === "context"), true);
  // …and collapsing leaves nothing, which is what the "byte-for-byte its
  // parent" message keys off.
  assert.equal(collapseContext(rows).rows.length, 0);
});

test("the baseline's first child diffs against nothing and is all new", () => {
  const rows = diffLines("", "def f():\n    return 1");
  assert.equal(rows.every((row) => row.kind === "added"), true);
});

test("collapsing hides distant context and says how much", () => {
  const before = Array.from({ length: 40 }, (_, at) => `line ${at}`).join("\n");
  const after = before.replace("line 20", "line 20  # changed");

  const { hidden, rows } = collapseContext(diffLines(before, after), 2);

  // The change plus a couple of lines either side, and no more: the point of
  // the diff is that the interesting part is three lines inside two screens.
  assert.ok(rows.length <= 8, `kept ${rows.length} rows`);
  assert.ok(hidden > 30);
  // A fold that does not report its size is indistinguishable from a short file.
  assert.equal(hidden + rows.length, diffLines(before, after).length);
});

test("a program too large to diff degrades instead of freezing the tab", () => {
  const huge = Array.from({ length: 3_100 }, (_, at) => `l${at}`).join("\n");
  const rows = diffLines(huge, `${huge}\nextra`);

  // Every line removed and re-added: a worse diff, and an honest one.
  assert.equal(rows.some((row) => row.kind === "context"), false);
  assert.equal(rows.filter((row) => row.kind === "added").length, 3_101);
});

// --- the wizard -----------------------------------------------------------------


// Polling lifecycle is executed against the production hook in
// EvolveRunPolling.test.tsx, including unavailable and terminal states.
