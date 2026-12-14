// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { JsonSchema, Subagent, SubagentBrief, SubagentInput } from "@sciencediscovery/schema";
import type { WorkflowContract } from "./workflow-contract.js";

const READ_TOOLS = ["read_file", "list_files", "read_artifact", "read_project_artifact", "read_tool_output",
  "read_skill", "search_skills", "read_tool_result", "tool_search", "execution_status", "execution_logs", "execution_cancel"];
const DIMENSIONS = ["measure", "exposure", "population", "time_horizon", "units"];
const CHECKS = [...DIMENSIONS, "useful_statistics", "independence"];
export const MAX_GROUPING_PLAN_BYTES = 16_000;
const text = { type: "string", minLength: 1, maxLength: 800 };
const reasonText = { type: "string", minLength: 1, maxLength: 1_500 };
const fields = { type: "array", minItems: 1, maxItems: 12, uniqueItems: true, items: { type: "string", minLength: 1, maxLength: 80 } };
const dimension = { oneOf: [
  { type: "object", additionalProperties: false, required: ["fields"], properties: { fields } },
  { type: "object", additionalProperties: false, required: ["not_applicable"], properties: { not_applicable: text } },
] };

const PLAN_SCHEMA: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["group_by", "comparability_fields", "dimensions", "normalization_rules", "representative_groups", "statistics"],
  properties: {
    group_by: fields, comparability_fields: fields,
    dimensions: { type: "object", additionalProperties: false, required: DIMENSIONS,
      properties: Object.fromEntries(DIMENSIONS.map(name => [name, dimension])) },
    normalization_rules: { type: "array", maxItems: 12, items: text },
    representative_groups: { type: "array", minItems: 1, maxItems: 8, items: {
      type: "object", additionalProperties: false, required: ["keys", "source_rows", "rationale"], properties: {
        keys: { type: "object", minProperties: 1, maxProperties: 12, additionalProperties: { type: "string", maxLength: 200 } },
        source_rows: { type: "array", minItems: 1, maxItems: 8, items: text }, rationale: text,
      },
    } },
    statistics: { type: "object", additionalProperties: false,
      required: ["minimum_group_size", "planned_summary", "singleton_policy", "independence_policy"], properties: {
        minimum_group_size: { type: "integer", minimum: 2, maximum: 100 },
        planned_summary: text, singleton_policy: text, independence_policy: text,
      } },
  },
};

const PLAN_INSTRUCTIONS = "Read representative rows from the delivered evidence. Return a compact grouping proposal, not analysis code. Map the five dimensions to source or explicitly proposed normalized columns (or justify not_applicable). Document derivations in normalization_rules and show projected representative values with actual source-row locators. State minimum group size, singleton handling and correlated-study handling. Check whether the proposed keys over-split the evidence so that no useful descriptive groups remain. A legitimate evidence gap is preferable to combining unlike exposures or horizons. Target 12000 UTF-8 bytes; the hard limit is 16000 bytes. Do not remove scientific conditions merely to shorten the proposal.";
const REVIEW_INSTRUCTIONS = "Independently inspect the proposed grouping against the delivered evidence before full coding. Spot-check actual exposure/contrast, horizons, populations, metric units, observation dependence, and whether over-specific keys leave only singletons. ACCEPT requires every check to PASS. Useful statistics may explicitly be unavailable when evidence cannot support comparable groups; never force pooling. Return REVISE with minimal concrete corrections for failed or uncertain checks. Do not re-extract all studies or review implementation code.";

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

type TaskReceipt = NonNullable<NonNullable<Subagent["handoff"]>["sourceSnapshots"]>[number];
type EvidenceReceipt = TaskReceipt | NonNullable<NonNullable<Subagent["handoff"]>["parentSnapshot"]>;

function sourceReceipts(task: Pick<Subagent, "handoff">): EvidenceReceipt[] {
  const handoff = task.handoff;
  const receipts: EvidenceReceipt[] = [...(handoff?.parentSnapshot ? [handoff.parentSnapshot] : []), ...(handoff?.sourceSnapshots ?? [])];
  if (!receipts.length || !handoff?.inputPaths.length || handoff.inputPaths.some(path => !receipts.some(receipt => receipt.paths.some(source => path === source || path === `inputs/${source}`)))) {
    throw new Error("Analysis preflight requires immutable delivery receipts for every parent or task evidence input; deliver files using inputPaths and/or inputSources");
  }
  if (receipts.reduce((count, receipt) => count + receipt.paths.length, 0) > 50) {
    throw new Error("Analysis preflight evidence must fit 50 file paths; provide compact evidence tables rather than whole workspaces");
  }
  return receipts;
}

function receivedEvidence(task: Pick<Subagent, "handoff">, receipt: EvidenceReceipt): boolean {
  const observed = "subagentId" in receipt
    ? task.handoff?.sourceSnapshots?.find(source => source.subagentId === receipt.subagentId)
    : task.handoff?.parentSnapshot;
  return !!observed && observed.workspaceId === receipt.workspaceId && observed.snapshot.digest === receipt.snapshot.digest
    && receipt.paths.every(path => observed.paths.includes(path));
}

function boundTask(id: string | undefined, role: string, phase: SubagentInput["analysisPhase"],
  getTask: (id: string) => Subagent | undefined, scope: ReadonlySet<string>): Subagent {
  const task = id ? getTask(id) : undefined;
  if (!task || !scope.has(task.parentTurnId) || task.status !== "completed" || task.turnCount < 1
    || (task.specialistId ?? task.input.specialistId) !== role || task.input.analysisPhase !== phase
    || task.resultValidation?.status !== "passed" || !record(task.structuredResult)) {
    throw new Error(`Analysis preflight requires a completed, validated ${phase} task from ${role} in this request (received ID: ${JSON.stringify(id ?? null)})`);
  }
  return task;
}

function planIdentity(plan: Subagent) {
  const serialized = JSON.stringify(plan.structuredResult);
  if (Buffer.byteLength(serialized) > MAX_GROUPING_PLAN_BYTES) throw new Error(`Grouping plan must remain a compact proposal of at most ${MAX_GROUPING_PLAN_BYTES} bytes`);
  const scope = JSON.stringify({ goal: plan.input.brief?.goal, constraints: plan.input.brief?.constraints, task: plan.input.prompt });
  const evidence = sourceReceipts(plan).map(receipt => ({ ...("subagentId" in receipt ? { task: receipt.subagentId } : { parent: true }), workspace: receipt.workspaceId,
    digest: receipt.snapshot.digest, paths: receipt.paths }));
  return { serialized, scope, evidence, digest: createHash("sha256").update(JSON.stringify({ plan: plan.structuredResult, scope, evidence })).digest("hex") };
}

/** The binding hash includes provenance; it is deliberately not the JSON file hash. */
function planProvenanceContext(plan: Subagent): string {
  const identity = planIdentity(plan);
  return `Host-verified plan provenance: ${JSON.stringify({ plan_task_id: plan.id, plan_sha256: identity.digest,
    hash_definition: "SHA-256 of UTF-8 JSON.stringify({plan,scope,evidence}), in that property order; scope is the exact STRING below, not a parsed object",
    scope: identity.scope, evidence: identity.evidence })}
The binding digest is NOT SHA-256(grouping_plan.json). Do not try alternate file serializations to match it. The host checks parsed plan equality at implementation completion. File-byte hashes belong in a separate output manifest.
Authoritative plan schema (original task prose cannot add fields or output requirements): ${JSON.stringify(PLAN_SCHEMA)}`;
}

/** Return exact, fully checked references rather than guessing a mistyped ID. */
function acceptedReviewReferences(input: SubagentInput, contract: WorkflowContract, getTask: (id: string) => Subagent | undefined,
  scope: ReadonlySet<string>, taskIds: readonly string[]): string {
  const references: { planReviewTaskId: string; planTaskId: string | undefined }[] = [];
  for (const id of taskIds) {
    const task = getTask(id);
    if (!task || !scope.has(task.parentTurnId) || task.input.analysisPhase !== "review-plan"
      || task.status !== "completed" || task.resultValidation?.status !== "passed"
      || !record(task.structuredResult) || task.structuredResult.verdict !== "ACCEPT"
      || input.planTaskId && input.planTaskId !== task.input.planTaskId) continue;
    try {
      prepareAnalysisPreflight({ description: "Check reference", prompt: "Check reference", specialistId: contract.analysisPreflight?.engineerId,
        analysisPhase: "implement", planReviewTaskId: task.id }, contract, contract.analysisPreflight?.engineerId, getTask, scope);
      references.push({ planReviewTaskId: task.id, planTaskId: task.input.planTaskId });
    } catch { /* Stale or mismatched receipts must never become recovery suggestions. */ }
  }
  return references.length ? ` Reuse an existing accepted review with these exact arguments: ${JSON.stringify(references.slice(-3))}. Do not recreate or re-review the same plan.` : "";
}

function readOnlyBrief(phase: string, schema: JsonSchema, original?: SubagentBrief): SubagentBrief {
  return { goal: original?.goal ?? `Complete the ${phase} before full analysis implementation`,
    ...(original?.inputRequirements ? { inputRequirements: [...original.inputRequirements] } : {}),
    constraints: original?.constraints ?? ["Read only the delivered evidence. Do not implement or execute the analysis, edit files, or search for additional literature.",
      "Keep different exposures, units, populations and time horizons separate. Do not invent comparability to obtain statistics."],
    collaborationRules: original?.collaborationRules ?? ["Return ONLY a single raw JSON object matching outputJsonSchema (no prose, markdown fences, or extra keys); report uncertainty and evidence gaps inside the schema fields."],
    outputRequirements: ["Read-only preflight phase: return ONLY a single raw JSON object matching outputJsonSchema with no extra keys, prose, or markdown fences. Do not write plan files, implement code, edit files, run scripts, search literature, or declare artifacts, even if other prompt text mentions them."], outputJsonSchema: structuredClone(schema) };
}

/** Called before child creation. Planning/review ceilings and result schemas are host-owned. */
export function prepareAnalysisPreflight(input: SubagentInput, contract: WorkflowContract | undefined, role: string | undefined,
  getTask: (id: string) => Subagent | undefined, scope: ReadonlySet<string>, planAttempts = { validated: 0, failed: 0 }, taskIds: readonly string[] = []): SubagentInput {
  const config = contract?.analysisPreflight;
  if (!config) {
    if (input.analysisPhase || input.planTaskId || input.planReviewTaskId) throw new Error("Analysis phase fields require an explicitly selected analysis_preflight workflow");
    return input;
  }
  const phase = input.analysisPhase ?? (role === config.engineerId ? "implement" : undefined);
  if (!phase) {
    if (role !== config.reviewerId) return input;
    for (const source of input.inputSources ?? []) {
      const implementation = getTask(source.subagentId);
      if (!implementation || !scope.has(implementation.parentTurnId) || implementation.status !== "completed" || implementation.turnCount < 1
        || implementation.resultValidation?.status === "failed"
        || (implementation.specialistId ?? implementation.input.specialistId) !== config.engineerId || implementation.input.analysisPhase !== "implement") continue;
      prepareAnalysisPreflight(implementation.input, contract, config.engineerId, getTask, scope);
      return { ...input, planReviewTaskId: implementation.input.planReviewTaskId,
        inputSources: input.inputSources?.map(item => item === source ? { ...item, paths: [...new Set([...item.paths, "grouping_plan.json"])] } : item) };
    }
    throw new Error("Full result evaluation requires inputSources from a completed implementation; a plan review is not the final evaluation");
  }
  if ((phase === "review-plan" ? role !== config.reviewerId : role !== config.engineerId)
    || !["plan", "review-plan", "implement"].includes(phase)) throw new Error("Analysis phase does not match the configured Specialist");
  if (phase === "plan") {
    if (planAttempts.validated >= 3) throw new Error("Analysis preflight exhausted three validated planning attempts; report the unresolved grouping problem");
    if (planAttempts.failed >= 3) throw new Error("Analysis preflight exhausted three failed planning attempts; recover the retained task instead of repeating evidence inspection");
    if (!input.inputSources?.length && !input.inputPaths?.length) throw new Error("Grouping planning requires evidence files in inputPaths and/or inputSources; parent and task inputs may be combined");
    return { ...input, analysisPhase: phase, brief: readOnlyBrief("grouping plan", PLAN_SCHEMA, input.brief),
      tools: READ_TOOLS.filter(name => input.tools == null || input.tools.includes(name)) };
  }
  if (phase === "implement" && !input.planReviewTaskId) {
    const references = acceptedReviewReferences(input, contract, getTask, scope, taskIds);
    throw new Error(`Analysis preflight requires a completed, validated review-plan task from ${config.reviewerId} in this request.${references || ` First dispatch specialistId="${config.reviewerId}" with analysisPhase="review-plan" and planTaskId=<plan task ID>, then pass planReviewTaskId=<review task ID>.`}`);
  }
  let review: Subagent | undefined;
  if (phase === "implement") {
    try { review = boundTask(input.planReviewTaskId, config.reviewerId, "review-plan", getTask, scope); }
    catch (error) {
      throw new Error(`${error instanceof Error ? error.message : String(error)}${acceptedReviewReferences(input, contract, getTask, scope, taskIds)}`);
    }
  }
  const planId = review ? review.input.planTaskId : input.planTaskId;
  if (review && input.planTaskId && input.planTaskId !== planId) throw new Error("Plan task does not match the selected plan review");
  const plan = boundTask(planId, config.engineerId, "plan", getTask, scope);
  const { digest } = planIdentity(plan);
  const receipts = sourceReceipts(plan);
  if (review) {
    const result = review.structuredResult;
    const checks = record(result) && record(result.checks) ? result.checks : undefined;
    if (!record(result) || result.verdict !== "ACCEPT" || result.plan_task_id !== plan.id || result.plan_sha256 !== digest
      || CHECKS.some(check => checks?.[check] !== "PASS")) {
      throw new Error("Grouping plan has not passed independent scientific review; repair the plan and obtain a new review before implementation");
    }
    for (const receipt of receipts) {
      if (!receivedEvidence(review, receipt)) throw new Error("Plan review did not receive the same evidence snapshot as the planner");
    }
  }
  const pinned = receipts.filter((receipt): receipt is TaskReceipt => "subagentId" in receipt)
    .map(receipt => ({ subagentId: receipt.subagentId, paths: [...receipt.paths], snapshotFromTaskId: review?.id ?? plan.id }));
  const parent = plan.handoff?.parentSnapshot;
  const pinnedParent = parent ? { inputPaths: [...parent.paths], inputSnapshotFromTaskId: review?.id ?? plan.id } : undefined;
  if (phase === "review-plan") {
    for (const id of taskIds) {
      const existing = getTask(id);
      if (!existing || !scope.has(existing.parentTurnId) || existing.status !== "completed" || existing.turnCount < 1
        || (existing.specialistId ?? existing.input.specialistId) !== config.reviewerId
        || existing.input.analysisPhase !== "review-plan" || existing.input.planTaskId !== plan.id
        || existing.resultValidation?.status !== "passed" || !record(existing.structuredResult)
        || existing.structuredResult.plan_sha256 !== digest || existing.structuredResult.plan_task_id !== plan.id
        || !["ACCEPT", "REVISE"].includes(String(existing.structuredResult.verdict))
        || receipts.some(receipt => !receivedEvidence(existing, receipt))) continue;
      throw new Error(`This exact plan and evidence already have a validated review: planReviewTaskId="${existing.id}", planTaskId="${plan.id}", verdict=${existing.structuredResult.verdict}. Reuse that result; ACCEPT permits implementation, REVISE requires a corrected plan. Do not re-review unchanged inputs. After full evaluation, repair the implementation's reported defects without returning to plan review unless the scientific plan changes.`);
    }
    const schema: JsonSchema = { type: "object", additionalProperties: false,
      required: ["plan_task_id", "plan_sha256", "verdict", "checks", "reasons"], properties: {
        plan_task_id: { const: plan.id }, plan_sha256: { const: digest }, verdict: { enum: ["ACCEPT", "REVISE"] },
        checks: { type: "object", additionalProperties: false, required: CHECKS,
          properties: Object.fromEntries(CHECKS.map(name => [name, { enum: ["PASS", "FAIL", "UNCERTAIN"] }])) },
        reasons: { type: "array", maxItems: 12, items: reasonText },
      } };
    return { ...input, analysisPhase: phase, planTaskId: plan.id, inputPaths: pinnedParent?.inputPaths ?? [],
      inputSnapshotFromTaskId: pinnedParent?.inputSnapshotFromTaskId, inputSources: pinned,
      brief: readOnlyBrief("independent grouping-plan review", schema, input.brief), tools: READ_TOOLS.filter(name => input.tools == null || input.tools.includes(name)) };
  }
  if (parent && (input.inputPaths?.some(path => !parent.paths.includes(path.replace(/^\/workspace\/+/, "").replace(/^\.\/+/, "")))
    || input.inputSnapshotFromTaskId && ![review?.id, plan.id].includes(input.inputSnapshotFromTaskId))) {
    throw new Error("Implementation requests parent evidence outside the approved plan; create a new plan and review");
  }
  const pinnedIds = new Set(pinned.map(source => source.subagentId));
  for (const source of input.inputSources ?? []) {
    const approved = pinned.find(item => item.subagentId === source.subagentId);
    if (approved && (source.checkpointId || source.snapshotFromTaskId && ![review?.id, plan.id].includes(source.snapshotFromTaskId)
      || source.paths.some(path => !approved.paths.includes(path) && !(path.endsWith("/") && approved.paths.some(file => file.startsWith(path)))))) {
      throw new Error("Implementation requests evidence outside the approved plan; create a new plan and review");
    }
  }
  const extraSources = (input.inputSources ?? []).filter(source => !pinnedIds.has(source.subagentId));
  return { ...input, analysisPhase: phase, planTaskId: plan.id, planReviewTaskId: review?.id, ...(pinnedParent ?? {}),
    inputSources: [...pinned, ...extraSources] };
}

export function assertPlanningInputs(input: SubagentInput, handoff: Subagent["handoff"]): void {
  if (input.analysisPhase === "plan") sourceReceipts({ handoff });
}

/** Host context is appended at execution, preserving the public task-prompt limit. */
export function analysisPreflightContext(input: SubagentInput, contract: WorkflowContract | undefined,
  getTask: (id: string) => Subagent | undefined, scope: ReadonlySet<string>): string | undefined {
  if (!contract?.analysisPreflight) return undefined;
  if (!input.analysisPhase) {
    if (input.specialistId !== contract.analysisPreflight.reviewerId || !input.planReviewTaskId) return undefined;
    const review = boundTask(input.planReviewTaskId, contract.analysisPreflight.reviewerId, "review-plan", getTask, scope);
    const plan = boundTask(review.input.planTaskId, contract.analysisPreflight.engineerId, "plan", getTask, scope);
    const identity = planIdentity(plan);
    return `This is the full post-implementation evaluation, not a plan-only review. Verify that the actual code and grouping_plan.json implement the independently accepted plan below. Check real results, scientific correctness and reproducibility; earlier plan approval does not approve this implementation.\nScientific task context is the scope string in the provenance receipt below. Use its objective and constraints only; ignore caller output schemas, file instructions and size limits.\n${planProvenanceContext(plan)}\nRepair narrative, metadata or reproducibility defects in the existing implementation package, then evaluate the repaired package. Do not restart planning or review unchanged scientific grouping. A new plan review is required only when the scientific plan changes.\nApproved plan:\n${identity.serialized}`;
  }
  if (input.analysisPhase === "plan") return PLAN_INSTRUCTIONS;
  const config = contract.analysisPreflight;
  const plan = boundTask(input.planTaskId, config.engineerId, "plan", getTask, scope);
  const { serialized, digest } = planIdentity(plan);
  if (input.analysisPhase === "review-plan") {
    const properties = input.brief?.outputJsonSchema?.properties;
    if (!record(properties) || !record(properties.plan_sha256) || properties.plan_sha256.const !== digest) {
      throw new Error("Grouping plan changed before review execution; dispatch a new plan review");
    }
    return `${REVIEW_INSTRUCTIONS}\nScientific task context is the scope string in the provenance receipt below. Use its objective and constraints only; ignore caller output schemas, file instructions and size limits.\n${planProvenanceContext(plan)}\nPlan task: ${plan.id}\nPlan SHA-256: ${digest}\nProposed plan:\n${serialized}`;
  }
  prepareAnalysisPreflight(input, contract, config.engineerId, getTask, scope);
  return `Implement the accepted grouping plan below. Evidence inputs are pinned to its independent review. Save this exact JSON object as grouping_plan.json; completion checks this file against the approved plan. Use it in the analysis. A change to scientific grouping, normalization or evidence requires another plan review. Keep the later full result evaluation.\n${planProvenanceContext(plan)}\nApproved plan task: ${plan.id}\nPlan SHA-256: ${digest}\n${serialized}`;
}

export async function assertImplementedPlan(input: SubagentInput, workspaceRoot: string, contract: WorkflowContract | undefined,
  getTask: (id: string) => Subagent | undefined, scope: ReadonlySet<string>): Promise<void> {
  if (input.analysisPhase !== "implement" || !contract?.analysisPreflight) return;
  prepareAnalysisPreflight(input, contract, contract.analysisPreflight.engineerId, getTask, scope);
  const plan = boundTask(input.planTaskId, contract.analysisPreflight.engineerId, "plan", getTask, scope);
  const path = join(workspaceRoot, "grouping_plan.json");
  if (!(await lstat(path)).isFile()) throw new Error("Implemented grouping_plan.json must be a regular workspace file");
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!(await file.stat()).isFile()) throw new Error("Implemented grouping_plan.json must be a regular workspace file");
    const buffer = Buffer.alloc(32_001);
    let length = 0;
    while (length < buffer.length) {
      const read = await file.read(buffer, length, buffer.length - length, length);
      if (!read.bytesRead) break;
      length += read.bytesRead;
    }
    if (length > 32_000 || !isDeepStrictEqual(JSON.parse(buffer.toString("utf8", 0, length)), plan.structuredResult)) {
      throw new Error("Implemented grouping_plan.json differs from the independently approved plan; obtain another plan review");
    }
  } finally { await file.close(); }
}
