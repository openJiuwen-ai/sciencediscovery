// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import type { Subagent, SubagentInput } from "@sciencediscovery/schema";
import { prepareAnalysisPreflight } from "./analysis-preflight.js";
import { analysisPlanAttempts, assertWorkflowDispatch, type WorkflowContract, type WorkflowTask } from "./workflow-contract.js";

interface Dispatch {
  input: SubagentInput;
  role?: string;
  contract?: WorkflowContract;
  tasks: readonly WorkflowTask[];
  scope: ReadonlySet<string>;
  getTask: (id: string) => Subagent | undefined;
  publishedPaths: (id: string) => string[];
  continuationId?: string;
}

function choose(label: string, candidates: readonly WorkflowTask[]) {
  if (candidates.length > 1) {
    throw new Error(`Multiple eligible ${label} tasks. Select an exact ID explicitly: ${candidates.map(task => task.id).join(", ")}`);
  }
  return candidates[0];
}

function filesFrom(source: WorkflowTask, dispatch: Dispatch) {
  const paths = dispatch.publishedPaths(source.id);
  if (!paths.length || paths.length > 50) {
    throw new Error(`Select explicit inputSources from task ${source.id} using subagent_files. No unambiguous published file set fits the handoff.`);
  }
  return [{ subagentId: source.id, paths }];
}

/** Infer only missing bindings. Explicit references still go through scope, digest and receipt checks. */
function route(dispatch: Dispatch, contract: WorkflowContract, tasks: readonly WorkflowTask[]): SubagentInput {
  const { input, role, getTask, scope } = dispatch;
  const config = contract.analysisPreflight;
  if (!config || dispatch.continuationId || (role !== config.engineerId && role !== config.reviewerId)) return input;
  const completed = tasks.filter(t => t.status === "completed" && t.turnCount > 0 && t.resultValidation?.status !== "failed");
  const forRole = (t: WorkflowTask) => t.specialistId ?? t.input.specialistId;
  const plans = completed.filter(t => forRole(t) === config.engineerId && t.input.analysisPhase === "plan" && t.resultValidation?.status === "passed");
  const implementations = completed.filter(t => forRole(t) === config.engineerId && t.input.analysisPhase === "implement");
  const reviews = completed.filter(t => forRole(t) === config.reviewerId && t.input.analysisPhase === "review-plan" && t.resultValidation?.status === "passed");
  const pending = plans.filter(plan => !reviews.some(review => review.input.planTaskId === plan.id));
  const hasFiles = input.inputPaths?.length || input.inputSources?.length;
  if (input.planReviewTaskId && (input.analysisPhase === "plan" || input.analysisPhase === "review-plan")) {
    throw new Error("A planning or review request cannot reuse a planReviewTaskId. Use the approval for implementation.");
  }
  if (role === config.reviewerId) {
    if (input.analysisPhase && input.analysisPhase !== "review-plan") return input;
    const selected = implementations.filter(t => input.inputSources?.some(source => source.subagentId === t.id));
    const evaluating = choose("implementation", selected);
    if (evaluating && (input.analysisPhase || input.planTaskId && evaluating.input.planTaskId !== input.planTaskId
      || input.planReviewTaskId && evaluating.input.planReviewTaskId !== input.planReviewTaskId)) {
      throw new Error("Evaluation references must match the selected implementation and its approved plan.");
    }
    if (input.analysisPhase === "review-plan" || (!evaluating && !input.planReviewTaskId && (input.planTaskId || pending.length))) {
      const planTaskId = input.planTaskId ?? choose("unreviewed plan", pending)?.id;
      if (!planTaskId) throw new Error("No unreviewed plan. Reuse the existing review or dispatch a corrected plan first.");
      if (tasks.some(t => t.status === "running" && t.input.analysisPhase === "review-plan" && t.input.planTaskId === planTaskId)) {
        throw new Error(`Plan ${planTaskId} already has a running review. Wait for its result.`);
      }
      return { ...input, analysisPhase: "review-plan", planTaskId };
    }
    if (!hasFiles) {
      const implementation = choose("implementation", implementations.filter(t =>
        (!input.planReviewTaskId || t.input.planReviewTaskId === input.planReviewTaskId)
        && (!input.planTaskId || t.input.planTaskId === input.planTaskId)));
      if (implementation) return { ...input, inputSources: filesFrom(implementation, dispatch) };
    }
    return input;
  }
  if (input.analysisPhase === "review-plan" || input.planReviewTaskId) return input;
  if (tasks.some(t => t.status === "running" && t.input.analysisPhase === "plan")) {
    throw new Error("A grouping plan is running. Wait for its result before dispatching another plan.");
  }
  if (input.analysisPhase !== "plan") {
    const waiting = pending.filter(t => !input.planTaskId || t.id === input.planTaskId);
    if (waiting.length) {
      const plan = choose("unreviewed plan", waiting);
      throw new Error(`Dispatch specialistId="${config.reviewerId}" analysisPhase="review-plan" planTaskId="${plan?.id}" before implementation.`);
    }
    const eligible = reviews.filter(t => {
      if (input.planTaskId && input.planTaskId !== t.input.planTaskId) return false;
      try {
        prepareAnalysisPreflight({ description: input.description, prompt: input.prompt, analysisPhase: "implement", planReviewTaskId: t.id }, contract, role, getTask, scope);
        return true;
      } catch { return false; }
    });
    const review = choose("accepted review", eligible);
    if (review && !input.planTaskId && review.input.planTaskId !== plans.at(-1)?.id) {
      throw new Error("Latest plan has no eligible approval. Submit a corrected analysisPhase=plan or explicitly select a different approved review.");
    }
    if (review) return { ...input, analysisPhase: "implement", planReviewTaskId: review.id };
    if (input.planTaskId || plans.length || input.analysisPhase === "implement") {
      throw new Error("No eligible approval for this implementation. Correct the failed scientific checks with analysisPhase=plan or select the matching planReviewTaskId and approved inputs.");
    }
  }
  if (input.planTaskId) throw new Error("A new plan cannot reuse a planTaskId. Select the reviewer for an existing plan.");
  const planning = { ...input, analysisPhase: "plan" as const };
  if (hasFiles) return planning;
  const prerequisites = contract.after.get(config.engineerId) ?? [];
  const evidence = choose("evidence", completed.filter(t => prerequisites.includes(forRole(t) ?? "") && !t.input.analysisPhase));
  return evidence ? { ...planning, inputSources: filesFrom(evidence, dispatch) } : planning;
}

export class WorkflowDispatchBlocked extends Error {
  readonly fatal = true;
}

/** One guard per main execution. A changed request or completed analysis step gets a fresh allowance. */
export function createAnalysisDispatcher() {
  const failures = new Map<string, number>();
  return (dispatch: Dispatch): SubagentInput => {
    const { contract, role, scope, getTask, continuationId } = dispatch;
    const tasks = dispatch.tasks.filter(t => scope.has(t.parentTurnId));
    const prepare = () => {
      const input = contract ? route(dispatch, contract, tasks) : dispatch.input;
      assertWorkflowDispatch(contract, role, tasks, scope, input.analysisPhase);
      return prepareAnalysisPreflight(input, contract, role, getTask, scope,
        contract ? analysisPlanAttempts(contract, tasks, scope, continuationId) : undefined,
        tasks.filter(t => t.input.analysisPhase === "review-plan").map(t => t.id));
    };
    if (!contract?.analysisPreflight || continuationId) return prepare();
    try {
      return prepare();
    } catch (error) {
      if (!(error instanceof Error) || tasks.some(t => t.status === "running")) throw error;
      const progress = tasks.filter(t => t.status === "completed" && t.turnCount > 0 && t.resultValidation?.status !== "failed"
        && (t.input.analysisPhase || t.input.planReviewTaskId)).map(t => t.id);
      const key = JSON.stringify([role, dispatch.input.analysisPhase, progress, error.message.split(" (received ID:")[0]]);
      const count = (failures.get(key) ?? 0) + 1;
      failures.set(key, count);
      if (count < 3) throw error;
      throw new WorkflowDispatchBlocked(`Workflow blocked after ${count} repeated dispatch failures without analysis progress. ${error.message}`);
    }
  };
}
