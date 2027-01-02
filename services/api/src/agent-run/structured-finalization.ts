// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import type { AgentHistoryMessage } from "@sciencediscovery/orchestration";
import type { SubagentInput } from "@sciencediscovery/schema";
import { parseFinalJsonObject, validateSubagentStructuredResult } from "../subagents/index.js";
import { checkManifest } from "./analysis-delivery.js";
import { MAX_GROUPING_PLAN_BYTES } from "./analysis-preflight.js";

type HistoryResult = { finalMessages: AgentHistoryMessage[]; suspended?: boolean };
const CHECKS = ["measure", "exposure", "population", "time_horizon", "units", "useful_statistics", "independence"];
/** A repair turn calls no tools, but a reasoning model can think for minutes before it answers, and a repair that
 *  times out blocks the workflow. The task's remaining time bounds the turn as well. */
export const REPAIR_TURN_TIMEOUT_MS = 300_000;
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function parsed(output: string) {
  try { const result = parseFinalJsonObject(output); return record(result) ? result : undefined; }
  catch { return undefined; }
}

function failedValidation(input: SubagentInput, output: string, error: string): ReturnType<typeof validateSubagentStructuredResult> {
  return { rawStructuredResult: output.slice(0, 20_000), resultValidation: {
    status: "failed", errors: [error], validatedAt: new Date().toISOString(), schema: input.brief?.outputJsonSchema,
  } };
}

function validate(input: SubagentInput, output: string, files?: ReadonlySet<string>) {
  const validation = validateSubagentStructuredResult(input.brief, output);
  if (files && input.analysisPhase === "implement" && validation.resultValidation?.status === "passed") {
    try {
      return validateSubagentStructuredResult(input.brief, JSON.stringify(checkManifest(validation.structuredResult, files)));
    } catch (error) {
      return failedValidation(input, output, error instanceof Error ? error.message : "Invalid analysis manifest");
    }
  }
  if (input.analysisPhase === "plan" && validation.resultValidation?.status === "passed"
    && Buffer.byteLength(JSON.stringify(validation.structuredResult)) > MAX_GROUPING_PLAN_BYTES) {
    return failedValidation(input, output, `Grouping plan JSON must be at most ${MAX_GROUPING_PLAN_BYTES} bytes; compact the existing proposal without changing its scientific design`);
  }
  return validation;
}

/** A syntax/length repair is not permission to change a scientific decision or approve another plan. */
function changesReviewDecision(input: SubagentInput, original: string, repaired: string): boolean {
  if (!input.analysisPhase && input.planReviewTaskId) {
    const prior = parsed(original)?.disposition;
    const next = parsed(repaired)?.disposition;
    return next !== undefined && prior !== next && (next === "ACCEPT" || prior !== undefined);
  }
  if (input.analysisPhase !== "review-plan") return false;
  const before = parsed(original);
  const after = parsed(repaired);
  if (!after) return false;
  const checks = before && record(before.checks) ? before.checks : undefined;
  const nextChecks = record(after.checks) ? after.checks : undefined;
  if (before && ["ACCEPT", "REVISE"].includes(String(before.verdict)) && before.verdict !== after.verdict) return true;
  if (CHECKS.some(key => checks?.[key] !== undefined && checks[key] !== nextChecks?.[key])) return true;
  const properties = input.brief?.outputJsonSchema?.properties;
  const hash = record(properties) && record(properties.plan_sha256) ? properties.plan_sha256.const : undefined;
  return after.verdict === "ACCEPT" && !(before?.verdict === "ACCEPT" && before.plan_task_id === input.planTaskId
    && typeof hash === "string" && before.plan_sha256 === hash && CHECKS.every(key => checks?.[key] === "PASS"));
}

/** Reuses canonical history within the original task budget; never restarts evidence work. */
export async function finalizeStructuredResult<Result extends HistoryResult>(options: {
  input: SubagentInput;
  implementationFiles?: ReadonlySet<string>;
  result: Result;
  output: string;
  signal: AbortSignal;
  enabled: boolean;
  remaining(): { turns: number; ms: number };
  repair(input: { attempt: number; result: Result; prompt: string; timeoutMs: number }): Promise<{ result: Result; output?: string }>;
  onRepairFailure(message: string): void;
}) {
  let { result, output } = options;
  let validation = validate(options.input, output, options.implementationFiles);
  const original = output;
  for (let attempt = 1; options.enabled && !result.suspended && validation.resultValidation?.status === "failed" && attempt <= 2; attempt++) {
    options.signal.throwIfAborted();
    const remaining = options.remaining();
    if (remaining.turns <= 0 || remaining.ms < 1_000) break;
    const prompt = `Your final response failed JSON Schema validation: ${validation.resultValidation.errors.join("; ")}.\n`
      + "Repair only the output format using the existing evidence and conclusions. Return one raw JSON object, without fences, surrounding prose or extra properties. Do not call tools or redo the task. Preserve all scientific decisions, verdicts, failed/uncertain checks and numeric findings; shorten explanations only as needed. Never turn REVISE into ACCEPT. If the information needed for approval is absent, do not invent it.\nOutput schema:\n"
      + JSON.stringify(options.input.brief?.outputJsonSchema);
    let repaired: { result: Result; output?: string };
    try {
      repaired = await options.repair({ attempt, result, prompt, timeoutMs: Math.min(remaining.ms, REPAIR_TURN_TIMEOUT_MS) });
    } catch (error) {
      options.signal.throwIfAborted();
      options.onRepairFailure(error instanceof Error ? error.message : String(error));
      break; // A failed one-turn repair must not relabel the whole task as turn-capped.
    }
    options.signal.throwIfAborted();
    result = repaired.result;
    if (result.suspended || !repaired.output?.trim()) break;
    output = repaired.output;
    validation = validate(options.input, output, options.implementationFiles);
    if (changesReviewDecision(options.input, original, output)) {
      const error = "Format repair changed scientific review decisions or introduced approval; obtain a new independent review";
      validation = failedValidation(options.input, output, error);
      break;
    }
  }
  return { result, output, validation };
}
