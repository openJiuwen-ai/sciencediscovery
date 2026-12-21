// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";


import { applyContextBudget, resolveContextBudget } from "./budget.js";
import type { CollectedContext } from "./contributor.js";

function collected(): CollectedContext {
  return {
    attachments: [{ content: "d".repeat(20), contributorId: "data", id: "data.one", source: "test", trust: "trusted_data" }],
    diagnostics: [],
    messages: [{ role: "user", content: "old" }, { role: "user", content: "new" }],
    sections: [
      { content: "authority", contributorId: "identity", id: "identity", priority: 100, protected: true, slot: "identity" },
      { content: "x".repeat(20), contributorId: "skills", id: "skills", priority: 500, slot: "capabilities" },
    ],
  };
}

test("budget preserves protected authority and deterministically truncates optional context", () => {
  const output = applyContextBudget(collected(), {
    attachmentMaxCharacters: 8,
    compactionPressurePercent: 80,
    compactionRetainPercent: 16,
    contributedMessageBudgetCharacters: 3,
    dataBudgetCharacters: 8,
    maxContributedMessages: 1,
    promptBudgetCharacters: 14,
    sectionMaxCharacters: 10,
  });
  assert.equal(output.sections[0]?.content, "authority");
  assert.equal(output.sections[1]?.content.length, 4);
  assert.equal(output.sections.map((section) => section.content).join("\n").length, 14);
  assert.equal(output.attachments[0]?.content.length, 8);
  assert.deepEqual(output.messages, [{ role: "user", content: "new" }]);
  assert.ok(output.diagnostics.some((item) => item.code === "CONTEXT_SECTION_TRUNCATED"));
});

test("budget rejects protected sections that cannot fit without weakening authority", () => {
  const input = collected();
  assert.throws(() => applyContextBudget(input, {
    attachmentMaxCharacters: 10,
    compactionPressurePercent: 80,
    compactionRetainPercent: 16,
    contributedMessageBudgetCharacters: 10,
    dataBudgetCharacters: 10,
    maxContributedMessages: 1,
    promptBudgetCharacters: 3,
    sectionMaxCharacters: 10,
  }), /Protected context sections require/u);
});

test("budget environment resolves native window settings", () => {
  const budget = resolveContextBudget({
    SCIENCE_AGENT_CONTEXT_COMPACTION_PRESSURE_PERCENT: "75",
    SCIENCE_AGENT_CONTEXT_COMPACTION_RETAIN_PERCENT: "20",
    SCIENCE_AGENT_CONTEXT_COMPACTION_SUMMARY_RETRIES: "2",
    SCIENCE_AGENT_CONTEXT_COMPACTION_TOOL_PREVIEW_BYTES: "512",
    SCIENCE_AGENT_CONTEXT_PROMPT_BUDGET_CHARS: "1234",
    SCIENCE_AGENT_CONTEXT_MODEL_MAX_TOKENS: "100000",
    SCIENCE_AGENT_CONTEXT_OUTPUT_RESERVE_TOKENS: "12000",
    SCIENCE_AGENT_CONTEXT_WINDOW_MESSAGES: "80",
    SCIENCE_AGENT_CONTEXT_WINDOW_ROUNDS: "12",
    SCIENCE_AGENT_CONTEXT_WINDOW_TOKENS: "64000",
  });
  assert.equal(budget.promptBudgetCharacters, 1234);
  assert.equal(budget.compactionPressurePercent, 75);
  assert.equal(budget.compactionRetainPercent, 20);
  assert.equal(budget.compactionSummaryRetries, 2);
  assert.equal(budget.compactionToolPreviewBytes, 512);
  assert.equal(budget.modelContextTokens, 100000);
  assert.equal(budget.outputReserveTokens, 12000);
  assert.equal(budget.windowMessages, 80);
  assert.equal(budget.windowRounds, 12);
  assert.equal(budget.windowTokens, 64000);
  assert.deepEqual(budget.sources, {
    modelContextTokens: "env",
    outputReserveTokens: "env",
    windowTokens: "env",
  });
  assert.throws(
    () => resolveContextBudget({ SCIENCE_AGENT_CONTEXT_DATA_BUDGET_CHARS: "0" }),
    /must be a positive integer/u,
  );
  assert.throws(
    () => resolveContextBudget({
      SCIENCE_AGENT_CONTEXT_MODEL_MAX_TOKENS: "100",
      SCIENCE_AGENT_CONTEXT_OUTPUT_RESERVE_TOKENS: "100",
    }),
    /must be smaller/u,
  );
  assert.throws(
    () => resolveContextBudget({ SCIENCE_AGENT_CONTEXT_COMPACTION_PRESSURE_PERCENT: "101" }),
    /between 1 and 100/u,
  );
  assert.throws(
    () => resolveContextBudget({
      SCIENCE_AGENT_CONTEXT_COMPACTION_PRESSURE_PERCENT: "80",
      SCIENCE_AGENT_CONTEXT_COMPACTION_RETAIN_PERCENT: "80",
    }),
    /must be smaller/u,
  );
});

test("resolved model facts seed the window while explicit environment remains authoritative", () => {
  assert.equal(resolveContextBudget({}, { modelContextTokens: 200_000 }).modelContextTokens, 200_000);
  assert.equal(resolveContextBudget({ SCIENCE_AGENT_CONTEXT_MODEL_MAX_TOKENS: "300000" }, {
    modelContextTokens: 200_000,
  }).modelContextTokens, 300_000);
  assert.deepEqual(resolveContextBudget({}, { modelContextTokens: 200_000 }).sources, {
    modelContextTokens: "model-config",
    outputReserveTokens: "default",
  });
  assert.deepEqual(resolveContextBudget({}, {
    modelContextTokens: 200_000,
    outputReserveTokens: 12_000,
  }).sources, {
    modelContextTokens: "model-config",
    outputReserveTokens: "model-policy",
  });
  assert.deepEqual(resolveContextBudget({ SCIENCE_AGENT_CONTEXT_MODEL_MAX_TOKENS: "300000" }, {
    modelContextTokens: 200_000,
    outputReserveTokens: 12_000,
  }).sources, {
    modelContextTokens: "env",
    outputReserveTokens: "model-policy",
  });
  assert.deepEqual(resolveContextBudget({}).sources, {
    modelContextTokens: "default",
    outputReserveTokens: "default",
  });
});


test("the contributed message budget counts text independently of the content representation", () => {
  const config = resolveContextBudget({ SCIENCE_AGENT_CONTEXT_CONTRIBUTED_MESSAGE_BUDGET_CHARS: "10" });
  for (const content of ["x".repeat(11), [{ type: "text", text: "x".repeat(11) }],
    [{ type: "text", text: "123456" }, { type: "text", text: "12345" }], { content: "x".repeat(11) }]) {
    const input = { ...collected(), messages: [{ role: "user", content }] };
    const result = applyContextBudget(input, config);
    assert.deepEqual(result.messages, []);
    assert.ok(result.diagnostics.some((item) => item.code === "CONTEXT_MESSAGES_DROPPED"));
  }
  const messages = [{ role: "user", content: [{ type: "text", text: "12345" }, { type: "text", text: "67890" }] }];
  assert.deepEqual(applyContextBudget({ ...collected(), messages }, config).messages, messages);
});
