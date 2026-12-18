// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type { AgentHistoryMessage } from "@sciencediscovery/orchestration";
import type { SubagentInput } from "@sciencediscovery/schema";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { finalizeStructuredResult } from "./structured-finalization.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
const brief = {
  goal: "Return data", constraints: ["Use existing evidence"], collaborationRules: [], outputRequirements: ["JSON"],
  outputJsonSchema: { type: "object", additionalProperties: false, required: ["value"], properties: { value: { type: "number" } } },
};
const input: SubagentInput = { description: "Extract", prompt: "Inspect evidence", brief };
const history: AgentHistoryMessage[] = [{ role: "user", content: "Original task and evidence" }, { role: "assistant", content: "Invalid final output" }];
const result = { finalMessages: history, suspended: false };
const defaults = { input, result, output: "prose", enabled: true, signal: new AbortController().signal,
  remaining: () => ({ turns: 2, ms: 120_000 }), onRepairFailure() {} };

test("structured finalization reuses canonical history, supplies the schema and bounds each repair", async () => {
  let calls = 0;
  const final = await finalizeStructuredResult({ ...defaults, async repair(attempt) {
    calls++;
    assert.equal(attempt.result.finalMessages, history);
    assert.equal(attempt.timeoutMs, 120_000); // The time the task has left, as no repair outlives its task.
    assert.match(attempt.prompt, /Preserve all scientific decisions/);
    assert.match(attempt.prompt, /"required":\["value"\]/);
    return { result, output: '{"value":2}' };
  } });
  assert.equal(calls, 1);
  assert.equal(final.validation.resultValidation?.status, "passed");
  assert.deepEqual(final.validation.structuredResult, { value: 2 });
});

test("format repair stops after two attempts and never resets the task budget", async () => {
  let calls = 0;
  await finalizeStructuredResult({ ...defaults, remaining: () => ({ turns: 2 - calls, ms: 800 }), async repair() { calls++; return { result, output: "bad" }; } });
  assert.equal(calls, 0);
  const final = await finalizeStructuredResult({ ...defaults, remaining: () => ({ turns: 2 - calls, ms: 2_000 }), async repair(attempt) {
    assert.equal(attempt.timeoutMs, 2_000);
    calls++; return { result, output: "bad" };
  } });
  assert.equal(calls, 2);
  assert.equal(final.validation.resultValidation?.status, "failed");
  for (const options of [{ enabled: false }, { result: { ...result, suspended: true } }, { remaining: () => ({ turns: 0, ms: 5_000 }) }, { output: '{"value":1}' }]) {
    await finalizeStructuredResult({ ...defaults, ...options, async repair() { assert.fail("no repair is allowed"); } });
  }
});

test("a repair turn may take five minutes, and never more time than its task has left", async () => {
  // A reasoning model can still be thinking a minute after its first byte. Cutting it off there blocked the workflow
  // in a real run, after the retrieval and extraction work had already been done.
  const allowed: number[] = [];
  for (const ms of [600_000, 120_000, 2_000]) {
    await finalizeStructuredResult({ ...defaults, remaining: () => ({ turns: 2, ms }), async repair(attempt) {
      allowed.push(attempt.timeoutMs);
      return { result, output: '{"value":2}' };
    } });
  }
  assert.deepEqual(allowed, [300_000, 120_000, 2_000]);
});

test("repair runtime failures retain the original failed output and do not become a task timeout", async () => {
  const errors: string[] = [];
  const final = await finalizeStructuredResult({ ...defaults, onRepairFailure: error => errors.push(error), async repair() { throw new Error("Agent exceeded maxTurns=1"); } });
  assert.equal(final.output, "prose");
  assert.equal(final.result, result);
  assert.equal(final.validation.resultValidation?.status, "failed");
  assert.deepEqual(errors, ["Agent exceeded maxTurns=1"]);
});

test("cancellation propagates during repair and suspended output cannot claim success", async () => {
  const controller = new AbortController();
  await assert.rejects(finalizeStructuredResult({ ...defaults, signal: controller.signal, async repair() {
    controller.abort(new Error("cancelled")); return { result, output: '{"value":1}' };
  } }), /cancelled/);
  const final = await finalizeStructuredResult({ ...defaults, async repair() { return { result: { ...result, suspended: true }, output: '{"value":1}' }; } });
  assert.equal(final.result.suspended, true);
  assert.equal(final.validation.resultValidation?.status, "failed");
});

const checks = Object.fromEntries(["measure", "exposure", "population", "time_horizon", "units", "useful_statistics", "independence"].map(key => [key, "PASS"]));
const review: SubagentInput = { ...input, analysisPhase: "review-plan", planTaskId: "plan", brief: { ...brief, outputJsonSchema: {
  type: "object", additionalProperties: false, required: ["plan_task_id", "plan_sha256", "verdict", "checks", "reasons"], properties: {
    plan_task_id: { const: "plan" }, plan_sha256: { const: "hash" }, verdict: { enum: ["ACCEPT", "REVISE"] },
    checks: { type: "object" }, reasons: { type: "array", items: { type: "string", maxLength: 5 } },
  },
} } };
const rejected = { plan_task_id: "plan", plan_sha256: "hash", verdict: "REVISE", checks: { ...checks, exposure: "FAIL" }, reasons: ["Explanation is too long"] };

test("shortening a review explanation preserves REVISE and a failed scientific check", async () => {
  const final = await finalizeStructuredResult({ ...defaults, input: review, output: JSON.stringify(rejected), async repair() {
    return { result, output: JSON.stringify({ ...rejected, reasons: ["split"] }) };
  } });
  assert.equal(final.validation.resultValidation?.status, "passed");
  assert.deepEqual(final.validation.structuredResult, { ...rejected, reasons: ["split"] });
});

test("format-only repair cannot change a verdict, clear a failed check or introduce unsupported approval", async () => {
  for (const [before, after] of [
    [JSON.stringify(rejected), { ...rejected, verdict: "ACCEPT", checks }],
    [JSON.stringify(rejected), { ...rejected, checks }],
    ["Review was not JSON", { ...rejected, verdict: "ACCEPT", checks }],
    [JSON.stringify({ ...rejected, verdict: "ACCEPT", checks, plan_sha256: "different-plan" }), { ...rejected, verdict: "ACCEPT", checks }],
  ] as const) {
    const final = await finalizeStructuredResult({ ...defaults, input: review, output: before, async repair() {
      return { result, output: JSON.stringify({ ...after, reasons: ["short"] }) };
    } });
    assert.equal(final.validation.resultValidation?.status, "failed");
    assert.match(final.validation.resultValidation?.errors.join(" ") ?? "", /scientific review decisions/);
  }
});

test("a clear approval bound to the same plan may repair only its explanation format", async () => {
  const approval = { ...rejected, verdict: "ACCEPT", checks };
  const final = await finalizeStructuredResult({ ...defaults, input: review, output: JSON.stringify(approval), async repair() {
    return { result, output: JSON.stringify({ ...approval, reasons: ["ok"] }) };
  } });
  assert.equal(final.validation.resultValidation?.status, "passed");
});

test("the host plan-size limit is repaired before the task can count as a schema-valid proposal", async () => {
  const planning: SubagentInput = { ...input, analysisPhase: "plan", brief: { ...brief, outputJsonSchema: {
    type: "object", properties: { description: { type: "string" } }, required: ["description"],
  } } };
  const final = await finalizeStructuredResult({ ...defaults, input: planning, output: JSON.stringify({ description: "x".repeat(17_000) }), async repair(attempt) {
    assert.match(attempt.prompt, /at most 16000 bytes/);
    return { result, output: '{"description":"same scientific plan, shorter explanation"}' };
  } });
  assert.equal(final.validation.resultValidation?.status, "passed");
});


test("a compact schema-valid proposal with modest size headroom needs no model repair", async () => {
  const planning: SubagentInput = { ...input, analysisPhase: "plan", brief: { ...brief, outputJsonSchema: {
    type: "object", properties: { description: { type: "string" } }, required: ["description"],
  } } };
  const output = JSON.stringify({ description: "x".repeat(13_292) });
  const final = await finalizeStructuredResult({ ...defaults, input: planning, output, async repair() { assert.fail("no paid format repair"); } });
  assert.equal(final.output, output);
  assert.equal(final.validation.resultValidation?.status, "passed");
});

test("format repair cannot upgrade an implementation evaluation to acceptance", async () => {
  const evaluation = { ...input, planReviewTaskId: "review", brief: { ...brief, outputJsonSchema: {
    type: "object", required: ["disposition", "findings"], properties: { disposition: { type: "string" }, findings: { type: "string" } },
  } } };
  for (const output of ['{"disposition":"REPAIR"}', "no result"]) {
    const final = await finalizeStructuredResult({ ...defaults, input: evaluation, output, async repair() {
      return { result, output: '{"disposition":"ACCEPT","findings":"ok"}' };
    } });
    assert.equal(final.validation.resultValidation?.status, "failed");
  }
});
