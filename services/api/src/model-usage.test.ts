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


import { normalizeUsage } from "@sciencediscovery/model";
import {
  addCapturedModelUsage,
  appendDelegatedModelUsage,
  modelInvocationOutcomeForSubagentStatus,
  snapshotDelegatedUsageLeg,
  unreportedModelUsage,
  type DelegatedUsageLeg,
} from "./model-usage/index.js";
import type { ModelInvocationUsage } from "@sciencediscovery/schema";
import type { SessionStore } from "./store.js";

import {
  estimateInvocationCost,
  modelUsageAnalyticsToCsv,
  summarizeGlobalModelUsage,
  summarizeModelUsage,
  summarizeModelUsageAnalytics,
  usageDialectOf,
} from "./model-usage.js";

function usage(overrides: Partial<ModelInvocationUsage>): ModelInvocationUsage {
  return {
    attemptIndex: 0,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    costUsd: null,
    finishedAt: "2026-01-01T00:00:01.000Z",
    id: `usage-${overrides.invocationKind ?? "task"}-${overrides.attemptIndex ?? 0}`,
    inputTokens: 10,
    invocationId: `invocation-${overrides.invocationKind ?? "task"}`,
    invocationKind: "task",
    model: "test-model",
    modelProfileId: "model-a",
    modelProfileName: "Model A",
    outputTokens: 5,
    projectId: "project-a",
    runId: "run-a",
    sessionId: "session-a",
    startedAt: "2026-01-01T00:00:00.000Z",
    totalTokens: 15,
    usageStatus: "reported",
    ...overrides,
  };
}

test("USG-003 usage summary aggregates task, semantic review, and paper vision invocations", () => {
  const summary = summarizeModelUsage("session-a", [
    usage({ invocationKind: "task", startedAt: "2026-01-01T00:00:00.000Z", totalTokens: 15 }),
    usage({ invocationKind: "semantic-review", modelProfileId: "model-b", modelProfileName: "Model B", runId: "run-a", startedAt: "2026-01-01T00:00:01.000Z", totalTokens: 9 }),
    usage({ invocationKind: "paper-vision", runId: undefined, startedAt: "2026-01-01T00:00:02.000Z", totalTokens: 6 }),
  ]);

  assert.equal(summary.totals.invocationCount, 3);
  assert.equal(summary.totals.totalTokens, 30);
  assert.equal(summary.byInvocationKind.find((bucket) => bucket.key === "task")?.totalTokens, 15);
  assert.equal(summary.byInvocationKind.find((bucket) => bucket.key === "semantic-review")?.totalTokens, 9);
  assert.equal(summary.byInvocationKind.find((bucket) => bucket.key === "paper-vision")?.totalTokens, 6);
  assert.equal(summary.byModel.find((bucket) => bucket.key === "model-a")?.totalTokens, 21);
  assert.equal(summary.byModel.find((bucket) => bucket.key === "model-b")?.totalTokens, 9);
  assert.equal(summary.byRun.find((bucket) => bucket.key === "run-a")?.totalTokens, 24);
  assert.equal(summary.latestInvocation?.invocationKind, "paper-vision");
});

test("USG-004 reported token usage remains visible when model pricing is unavailable", () => {
  const summary = summarizeModelUsage("session-a", [usage({ costUsd: null, totalTokens: 15 })]);

  assert.equal(summary.totals.totalTokens, 15);
  assert.equal(summary.totals.costUsd, null);
  assert.equal(summary.byModel[0]?.costUsd, null);
});

test("USG-005 invocation attempts keep a stable invocationId and increment attemptIndex", () => {
  const summary = summarizeModelUsage("session-a", [
    usage({ attemptIndex: 0, invocationId: "logical-call", totalTokens: null, usageStatus: "provider-not-reported", inputTokens: null, outputTokens: null }),
    usage({ attemptIndex: 1, invocationId: "logical-call", totalTokens: 15 }),
  ]);

  assert.deepEqual(summary.invocations.map((record) => record.invocationId), ["logical-call", "logical-call"]);
  assert.deepEqual(summary.invocations.map((record) => record.attemptIndex), [0, 1]);
  assert.equal(summary.totals.reportedInvocationCount, 1);
  assert.equal(summary.totals.unreportedInvocationCount, 1);
});

test("USG-007 cache tokens aggregate without treating missing fields as zero", () => {
  const summary = summarizeModelUsage("session-a", [
    usage({ cacheReadTokens: 8, cacheWriteTokens: 2, totalTokens: 15 }),
    usage({ cacheReadTokens: null, cacheWriteTokens: null, inputTokens: 4, outputTokens: 1, totalTokens: 5 }),
  ]);

  assert.equal(summary.totals.cacheReadTokens, 8);
  assert.equal(summary.totals.cacheWriteTokens, 2);
  assert.equal(summary.totals.inputTokens, 14);
  assert.equal(summary.totals.totalTokens, 20);
});

test("USG-007A reasoning tokens remain separately visible in usage diagnostics", () => {
  const summary = summarizeModelUsage("session-a", [
    usage({ reasoningTokens: 8 }),
    usage({ id: "reasoning-missing", reasoningTokens: null, startedAt: "2026-01-01T00:00:02.000Z" }),
  ]);

  assert.equal(summary.totals.reasoningTokens, 8);
  assert.equal(summary.latestInvocation?.reasoningTokens, null);
});

test("USG-008 unreported invocations stay unreported instead of showing zero tokens", () => {
  const summary = summarizeModelUsage("session-a", [
    usage({
      inputTokens: null,
      outputTokens: null,
      totalTokens: null,
      usageStatus: "provider-not-reported",
    }),
  ]);

  assert.equal(summary.totals.totalTokens, null);
  assert.equal(summary.totals.inputTokens, null);
  assert.equal(summary.totals.outputTokens, null);
  assert.equal(summary.totals.unreportedInvocationCount, 1);
  assert.equal(summary.totals.reportedInvocationCount, 0);
});

test("USG-009 global usage drills down model -> project -> session -> run", () => {
  const summary = summarizeGlobalModelUsage([
    usage({ id: "u1", projectId: "project-a", sessionId: "session-a", runId: "run-a", totalTokens: 15 }),
    usage({
      id: "u2",
      invocationKind: "paper-vision",
      modelProfileId: "model-b",
      modelProfileName: "Model B",
      projectId: "project-b",
      sessionId: "session-b",
      runId: undefined,
      totalTokens: 9,
    }),
  ], {
    projectIdBySessionId: new Map([
      ["session-a", "project-a"],
      ["session-b", "project-b"],
    ]),
    projectNameById: new Map([
      ["project-a", "Alpha"],
      ["project-b", "Beta"],
    ]),
    sessionTitleById: new Map([
      ["session-a", "Session A"],
      ["session-b", "Session B"],
    ]),
  });

  assert.equal(summary.totals.totalTokens, 24);
  assert.equal(summary.byModel.length, 2);
  const modelA = summary.byModel.find((group) => group.modelProfileId === "model-a");
  assert.equal(modelA?.projects[0]?.projectName, "Alpha");
  assert.equal(modelA?.projects[0]?.sessions[0]?.sessionTitle, "Session A");
  assert.equal(modelA?.projects[0]?.sessions[0]?.runs[0]?.runId, "run-a");
  assert.equal(modelA?.projects[0]?.sessions[0]?.runs[0]?.invocations.length, 1);
});

test("USG-014 daily analytics aggregates tokens by date and model with filters", () => {
  const summary = summarizeModelUsageAnalytics([
    usage({
      id: "u1",
      inputTokens: 1_000,
      modelProfileId: "model-a",
      modelProfileName: "Model A",
      outputTokens: 200,
      projectId: "project-a",
      startedAt: "2026-09-01T12:59:00.000Z",
      totalTokens: 1_200,
    }),
    usage({
      cacheReadTokens: 50,
      id: "u2",
      inputTokens: 400,
      modelProfileId: "model-a",
      modelProfileName: "Model A",
      outputTokens: 100,
      projectId: "project-a",
      startedAt: "2026-09-01T12:59:30.000Z",
      totalTokens: 500,
    }),
    usage({
      id: "u3",
      inputTokens: 10,
      model: "other-model",
      modelProfileId: "model-b",
      modelProfileName: "Model B",
      outputTokens: 5,
      projectId: "project-a",
      startedAt: "2026-09-02T00:00:00.000Z",
      totalTokens: 15,
    }),
    usage({
      id: "u4",
      inputTokens: null,
      modelProfileId: "model-a",
      modelProfileName: "Model A",
      outputTokens: null,
      projectId: "project-a",
      startedAt: "2026-09-02T01:00:00.000Z",
      totalTokens: null,
      usageStatus: "provider-not-reported",
    }),
  ], {
    projectIdBySessionId: new Map([["session-a", "project-a"]]),
    projectNameById: new Map([["project-a", "Alpha"]]),
    sessionTitleById: new Map([["session-a", "Session A"]]),
  }, { from: "2026-09-01", modelProfileId: "model-a", to: "2026-09-01" });

  assert.equal(summary.dailyByModel.length, 1);
  assert.equal(summary.dailyByModel[0]?.date, "2026-09-01");
  assert.equal(summary.dailyByModel[0]?.inputTokens, 1_400);
  assert.equal(summary.dailyByModel[0]?.outputTokens, 300);
  assert.equal(summary.dailyByModel[0]?.cacheReadTokens, 50);
  assert.equal(summary.dailyByModel[0]?.totalTokens, 1_700);
  assert.equal(summary.overview.totalTokens, 1_700);
});

test("USG-015 analytics estimates costs from pricing and keeps unpriced models empty", () => {
  const priced = usage({
    cacheReadTokens: 100_000,
    cacheWriteTokens: 200_000,
    inputTokens: 1_000_000,
    outputTokens: 500_000,
    totalTokens: 1_500_000,
  });
  assert.deepEqual(estimateInvocationCost(priced, {
    cachedInput: 0.5,
    cacheWriteInput: 3,
    currency: "CNY",
    input: 2,
    output: 8,
    unit: "per-1m-tokens",
  }), { amount: 6.65, currency: "CNY" });

  const summary = summarizeModelUsageAnalytics([
    priced,
    usage({
      id: "unpriced",
      costUsd: null,
      inputTokens: 1_000,
      modelProfileId: "model-b",
      modelProfileName: "Model B",
      outputTokens: 1_000,
      totalTokens: 2_000,
    }),
  ], {
    pricingByModelProfileId: new Map([[
      "model-a",
      { cacheWriteInput: 3, currency: "USD", input: 1, output: 2, unit: "per-1m-tokens" },
    ]]),
    projectIdBySessionId: new Map([["session-a", "project-a"]]),
    projectNameById: new Map([["project-a", "Alpha"]]),
    sessionTitleById: new Map([["session-a", "Session A"]]),
  });

  assert.equal(summary.overview.estimatedCosts[0]?.currency, "USD");
  assert.equal(summary.overview.estimatedCosts[0]?.amount, 2.7);
  assert.equal(summary.dailyByModel.find((row) => row.modelProfileId === "model-a")?.estimatedCost?.amount, 2.7);
  assert.equal(summary.dailyByModel.find((row) => row.modelProfileId === "model-a")?.estimatedCosts[0]?.amount, 2.7);
  assert.equal(summary.dailyByModel.find((row) => row.modelProfileId === "model-b")?.estimatedCost, undefined);
});

test("USG-018 the chat dialect prices the cached prompt span once", () => {
  // DeepSeek/OpenAI Chat Completions: prompt_tokens already contains the cache
  // hits, and prompt_cache_miss_tokens is the ordinary prompt, not a cache write.
  const reported = normalizeUsage({
    completion_tokens: 500,
    prompt_cache_hit_tokens: 800_000,
    prompt_cache_miss_tokens: 200_000,
    prompt_tokens: 1_000_000,
    total_tokens: 1_000_500,
  }, "openai-chat-completions");
  assert.ok(reported);
  const record = usage({
    cacheReadTokens: reported.cacheReadTokens ?? null,
    cacheWriteTokens: reported.cacheWriteTokens ?? null,
    inputTokens: reported.inputTokens,
    outputTokens: reported.outputTokens,
    totalTokens: reported.totalTokens,
  });
  assert.deepEqual(estimateInvocationCost(record, {
    cachedInput: 0.5,
    currency: "CNY",
    input: 2,
    output: 8,
    unit: "per-1m-tokens",
  }, "openai-chat-completions"), { amount: 0.804, currency: "CNY" });
  assert.deepEqual(estimateInvocationCost(record, {
    currency: "CNY",
    input: 2,
    output: 8,
    unit: "per-1m-tokens",
  }, "openai-chat-completions"), { amount: 2.004, currency: "CNY" });

  // Anthropic Messages reports input_tokens outside the cached span, so its
  // estimate must not change: 1M input + 800k cache read + 500 output.
  const anthropic = normalizeUsage({
    cache_read_input_tokens: 800_000,
    input_tokens: 1_000_000,
    output_tokens: 500,
  }, "anthropic-messages");
  assert.ok(anthropic);
  assert.deepEqual(estimateInvocationCost(usage({
    cacheReadTokens: anthropic.cacheReadTokens ?? null,
    cacheWriteTokens: anthropic.cacheWriteTokens ?? null,
    inputTokens: anthropic.inputTokens,
    outputTokens: anthropic.outputTokens,
    totalTokens: anthropic.totalTokens,
  }), {
    cachedInput: 0.5,
    currency: "CNY",
    input: 2,
    output: 8,
    unit: "per-1m-tokens",
  }, "anthropic-messages"), { amount: 2.404, currency: "CNY" });
});

test("USG-019 analytics prices each profile with that profile's dialect", () => {
  const chat = normalizeUsage({
    completion_tokens: 500,
    prompt_cache_hit_tokens: 800_000,
    prompt_cache_miss_tokens: 200_000,
    prompt_tokens: 1_000_000,
    total_tokens: 1_000_500,
  }, "openai-chat-completions");
  const anthropic = normalizeUsage({
    cache_read_input_tokens: 800_000,
    input_tokens: 1_000_000,
    output_tokens: 500,
  }, "anthropic-messages");
  assert.ok(chat);
  assert.ok(anthropic);
  const summary = summarizeModelUsageAnalytics([
    usage({
      cacheReadTokens: chat.cacheReadTokens ?? null,
      cacheWriteTokens: chat.cacheWriteTokens ?? null,
      inputTokens: chat.inputTokens,
      modelProfileId: "chat-model",
      modelProfileName: "Chat Model",
      outputTokens: chat.outputTokens,
      totalTokens: chat.totalTokens,
    }),
    usage({
      cacheReadTokens: anthropic.cacheReadTokens ?? null,
      cacheWriteTokens: anthropic.cacheWriteTokens ?? null,
      inputTokens: anthropic.inputTokens,
      modelProfileId: "anthropic-model",
      modelProfileName: "Anthropic Model",
      outputTokens: anthropic.outputTokens,
      startedAt: "2026-01-01T00:00:01.000Z",
      totalTokens: anthropic.totalTokens,
    }),
  ], {
    pricingByModelProfileId: new Map([
      ["chat-model", { cachedInput: 0.5, currency: "CNY", input: 2, output: 8, unit: "per-1m-tokens" as const }],
      ["anthropic-model", { cachedInput: 0.5, currency: "CNY", input: 2, output: 8, unit: "per-1m-tokens" as const }],
    ]),
    protocolByModelProfileId: new Map([
      ["chat-model", "openai-chat-completions" as const],
      ["anthropic-model", "anthropic-messages" as const],
    ]),
    projectIdBySessionId: new Map([["session-a", "project-a"]]),
    projectNameById: new Map([["project-a", "Alpha"]]),
    sessionTitleById: new Map([["session-a", "Session A"]]),
  });

  assert.equal(summary.dailyByModel.find((row) => row.modelProfileId === "chat-model")?.estimatedCost?.amount, 0.804);
  assert.equal(summary.dailyByModel.find((row) => row.modelProfileId === "anthropic-model")?.estimatedCost?.amount, 2.404);

  // A profile without an explicit protocol resolves the way the model client does.
  assert.equal(usageDialectOf({ apiProtocol: "openai-responses", baseUrl: "https://api.openai.com/v1" }), "openai-responses");
  assert.equal(usageDialectOf({ baseUrl: "https://gateway.example.com/api/plan" }), "anthropic-messages");
  assert.equal(usageDialectOf({ baseUrl: "https://api.deepseek.com/v1" }), "openai-chat-completions");
});

test("USG-016 analytics buckets and filters days in the configured time zone", () => {
  const summary = summarizeModelUsageAnalytics([
    usage({ startedAt: "2026-01-01T16:30:00.000Z" }),
  ], {
    pricingByModelProfileId: new Map(),
    projectIdBySessionId: new Map([["session-a", "project-a"]]),
    projectNameById: new Map([["project-a", "Alpha"]]),
    sessionTitleById: new Map([["session-a", "Session A"]]),
  }, { from: "2026-01-02", to: "2026-01-02" });

  assert.equal(summary.filters.timeZone, "Asia/Shanghai");
  assert.equal(summary.dailyByModel.length, 1);
  assert.equal(summary.dailyByModel[0]?.date, "2026-01-02");
  assert.equal(summary.overview.totalTokens, 15);
});

test("USG-017 analytics CSV export is stable and escapes spreadsheet formulas", () => {
  const csv = modelUsageAnalyticsToCsv({
    dailyByModel: [{
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      date: "2026-09-01",
      estimatedCost: { amount: 0.42, currency: "USD" },
      estimatedCosts: [
        { amount: 0.42, currency: "USD" },
        { amount: 3.1, currency: "CNY" },
      ],
      inputTokens: 10,
      model: "=cmd",
      modelProfileId: "model-a",
      modelProfileName: "+unsafe",
      outputTokens: 5,
      totalTokens: 15,
    }],
    exchangeRates: [{
      baseCurrency: "USD",
      effectiveDate: "2026-09-01",
      provider: "Frankfurter",
      quoteCurrency: "CNY",
      rate: 6.69,
      retrievedAt: "2026-09-01T00:00:00.000Z",
      sourceUrl: "https://api.frankfurter.dev/v2/rate/USD/CNY",
      stale: false,
    }],
    filters: {},
    generatedAt: "2026-09-01T00:00:00.000Z",
    overview: {
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      estimatedCosts: [{ amount: 0.42, currency: "USD" }],
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
    },
  }, { displayCurrency: "CNY" });

  assert.match(csv, /"date","modelProfileName".*"estimatedCostOriginal","originalCurrency","displayCost","displayCurrency","displayExchangeRate"/);
  assert.match(csv, /"'\+unsafe"/);
  assert.match(csv, /"'=cmd"/);
  assert.match(csv, /"0.42 \/ 3.1","USD \/ CNY","5.9098","CNY","USD\/CNY 6.69","Frankfurter","2026-09-01T00:00:00.000Z"/);
});

test("a run row sums its turns and says how many it summed", () => {
  const first = { cacheReadTokens: 10, cacheWriteTokens: null, inputTokens: 100, outputTokens: 20, reasoningTokens: null, totalTokens: 120, usageStatus: "reported" as const };
  const second = { cacheReadTokens: 5, cacheWriteTokens: null, inputTokens: 300, outputTokens: 40, reasoningTokens: 7, totalTokens: 340, usageStatus: "reported" as const };
  const total = addCapturedModelUsage(addCapturedModelUsage(unreportedModelUsage(), first), second);
  // One row per invocation carries the invocation's total, so its token figures
  // describe the same window as its startedAt/finishedAt (#1109).
  assert.equal(total.inputTokens, 400);
  assert.equal(total.outputTokens, 60);
  assert.equal(total.totalTokens, 460);
  assert.equal(total.usageStatus, "reported");
  // A turn that reported nothing is not a zero-cost turn.
  const unreported = unreportedModelUsage();
  assert.deepEqual(addCapturedModelUsage({ ...first }, unreported), first);
  // A run whose turns never reported stays unknown rather than becoming zeros.
  assert.equal(addCapturedModelUsage(unreported, unreported).inputTokens, null);
  assert.equal(addCapturedModelUsage(unreported, unreported).usageStatus, "provider-not-reported");
});

test("a delegated child's terminal status maps onto the public ledger outcome enum", () => {
  assert.equal(modelInvocationOutcomeForSubagentStatus("completed"), "completed");
  assert.equal(modelInvocationOutcomeForSubagentStatus("cancelled"), "cancelled");
  assert.equal(modelInvocationOutcomeForSubagentStatus("failed"), "failed");
  assert.equal(modelInvocationOutcomeForSubagentStatus("timed_out"), "failed");
});

test("a delegated row records its outcome and stays provider-not-reported when usage is unknown", async () => {
  const rows: ModelInvocationUsage[] = [];
  const store = {
    appendModelInvocationUsage: async (record: ModelInvocationUsage) => { rows.push(record); },
    getSession: () => undefined,
  } as unknown as SessionStore;
  const row = await appendDelegatedModelUsage(store, {
    finishedAt: "2026-01-01T00:00:02.000Z",
    invocationId: "subagent:child:run",
    model: "test-model",
    modelProfileId: "model-a",
    modelProfileName: "Model A",
    outcome: modelInvocationOutcomeForSubagentStatus("timed_out"),
    parentRunId: "run",
    sessionId: "session-a",
    startedAt: "2026-01-01T00:00:00.000Z",
    turnsRecorded: 0,
    usage: unreportedModelUsage(),
  });
  assert.equal(row.outcome, "failed");
  assert.equal(row.invocationKind, "delegation-track");
  assert.equal(row.usageStatus, "provider-not-reported");
  assert.deepEqual([row.inputTokens, row.outputTokens, row.totalTokens], [null, null, null]);
  assert.equal(rows.length, 1);
});

test("a finished child leg that never reported usage is snapshotted before the next leg resets", () => {
  const legRows: DelegatedUsageLeg[] = [];
  const first = snapshotDelegatedUsageLeg({
    finishedAt: "2026-01-01T00:00:01.000Z",
    reportedTurns: 0,
    sawModelTurn: true,
    startedAt: "2026-01-01T00:00:00.000Z",
    suffix: undefined,
    summarized: false,
    turnUsage: unreportedModelUsage(),
  });
  assert.ok(first, "the prior leg still gets a row when no terminal usage event arrived");
  legRows.push(first);
  const second = snapshotDelegatedUsageLeg({
    finishedAt: "2026-01-01T00:00:03.000Z",
    reportedTurns: 1,
    sawModelTurn: true,
    startedAt: "2026-01-01T00:00:01.000Z",
    suffix: ":foreground-confirmation",
    summarized: false,
    turnUsage: {
      cacheReadTokens: null,
      cacheWriteTokens: null,
      inputTokens: 7,
      outputTokens: 3,
      reasoningTokens: null,
      totalTokens: 10,
      usageStatus: "reported",
    },
  });
  assert.ok(second);
  legRows.push(second);
  assert.equal(legRows.length, 2);
  assert.deepEqual(legRows.map(leg => [leg.suffix, leg.turnsRecorded, leg.usage.usageStatus]), [
    [undefined, 0, "provider-not-reported"],
    [":foreground-confirmation", 1, "reported"],
  ]);
  assert.equal(legRows[0]?.startedAt, "2026-01-01T00:00:00.000Z");
  for (const field of ["inputTokens", "outputTokens", "totalTokens"] as const) {
    assert.equal(legRows[0]?.usage[field], null);
  }
  assert.equal(legRows[1]?.usage.totalTokens, 10);
  assert.equal(snapshotDelegatedUsageLeg({
    finishedAt: "2026-01-01T00:00:03.000Z",
    reportedTurns: 1,
    sawModelTurn: true,
    startedAt: "2026-01-01T00:00:01.000Z",
    suffix: ":foreground-confirmation",
    summarized: true,
    turnUsage: unreportedModelUsage(),
  }), undefined, "a leg already snapshotted by its terminal usage event is not duplicated");
  assert.equal(snapshotDelegatedUsageLeg({
    finishedAt: "2026-01-01T00:00:01.000Z",
    reportedTurns: 0,
    sawModelTurn: false,
    startedAt: "2026-01-01T00:00:00.000Z",
    suffix: undefined,
    summarized: false,
    turnUsage: unreportedModelUsage(),
  }), undefined, "a leg with no model turn writes no row");
});

test("analytics reports missing and partial token fields separately from reported zeros", () => {
  const summary = summarizeModelUsageAnalytics([
    usage({ id: "zero", inputTokens: 0, outputTokens: 0, totalTokens: 0 }),
    usage({ id: "missing", inputTokens: null, outputTokens: null, totalTokens: null, usageStatus: "provider-not-reported" }),
    usage({ id: "partial", inputTokens: 25, outputTokens: null, totalTokens: null }),
  ], { projectNameById: new Map(), projectIdBySessionId: new Map(), sessionTitleById: new Map() });
  const expected = { invocationCount: 3, reportedInputCount: 2, reportedOutputCount: 1, reportedTotalCount: 1 };
  assert.deepEqual(summary.overview.reporting, expected);
  assert.deepEqual(summary.dailyByModel[0]?.reporting, expected);
  assert.equal(summary.overview.inputTokens, 25);
  assert.equal(summary.overview.totalTokens, 0);
});

test("analytics reporting metadata respects model/date filters and includes unknown-only models", () => {
  const summary = summarizeModelUsageAnalytics([
    usage({ modelProfileId: "unreported", startedAt: "2026-11-18T00:00:00Z", inputTokens: null, outputTokens: null, totalTokens: null, usageStatus: "provider-not-reported" }),
    usage({ modelProfileId: "other", startedAt: "2026-11-18T00:00:00Z" }),
    usage({ modelProfileId: "unreported", startedAt: "2026-11-17T00:00:00Z" }),
  ], { projectNameById: new Map(), projectIdBySessionId: new Map(), sessionTitleById: new Map() },
  { from: "2026-11-18", to: "2026-11-18", modelProfileId: "unreported" });
  assert.deepEqual(summary.overview.reporting, { invocationCount: 1, reportedInputCount: 0, reportedOutputCount: 0, reportedTotalCount: 0 });
  assert.equal(summary.dailyByModel.length, 1);
  assert.equal(summary.dailyByModel[0]?.modelProfileId, "unreported");
  assert.deepEqual(summary.dailyByModel[0]?.reporting, summary.overview.reporting);
});
