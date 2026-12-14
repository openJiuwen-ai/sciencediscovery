// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import type { SessionRun, Subagent } from "@sciencediscovery/schema";

export interface WorkflowContract {
  required: readonly string[];
  after: ReadonlyMap<string, readonly string[]>;
  analysisPreflight?: { engineerId: string; reviewerId: string };
}

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function ids(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 16 || value.some(id => typeof id !== "string" || !id.trim() || id.length > 128)) {
    throw new Error("Workflow execution_contract requires at most 16 nonempty Specialist IDs");
  }
  return [...new Set(value.map(id => id.trim()))];
}

/** Only explicit metadata on the selected frozen packages activates enforcement. */
export function selectedWorkflowContract(skills: readonly { id: string; metadata?: Record<string, unknown> }[], explicitSkillIds?: ReadonlySet<string>): WorkflowContract | undefined {
  const after = new Map<string, string[]>();
  let analysisPreflight: WorkflowContract["analysisPreflight"];
  for (const skill of skills) {
    if (explicitSkillIds && !explicitSkillIds.has(skill.id)) continue;
    const raw = skill.metadata?.execution_contract;
    if (raw === undefined) continue;
    if (!record(raw) || raw.version !== 1 || Object.keys(raw).some(key => !["version", "required_specialist_ids", "after", "analysis_preflight"].includes(key))) {
      throw new Error(`Invalid workflow execution_contract in ${skill.id}`);
    }
    const required = ids(raw.required_specialist_ids);
    if (!required.length) throw new Error(`Workflow execution_contract in ${skill.id} requires at least one Specialist`);
    for (const id of required) if (!after.has(id)) after.set(id, []);
    if (raw.analysis_preflight !== undefined) {
      const value = raw.analysis_preflight;
      if (!record(value) || Object.keys(value).some(key => !["engineer_id", "reviewer_id"].includes(key))
        || typeof value.engineer_id !== "string" || typeof value.reviewer_id !== "string"
        || value.engineer_id === value.reviewer_id || !required.includes(value.engineer_id) || !required.includes(value.reviewer_id)) {
        throw new Error("analysis_preflight requires distinct engineer_id and reviewer_id from the required Specialists");
      }
      const next = { engineerId: value.engineer_id, reviewerId: value.reviewer_id };
      if (analysisPreflight && (analysisPreflight.engineerId !== next.engineerId || analysisPreflight.reviewerId !== next.reviewerId)) {
        throw new Error("Selected workflows declare conflicting analysis preflights");
      }
      analysisPreflight = next;
    }
    if (raw.after !== undefined) {
      if (!record(raw.after)) throw new Error("Workflow execution_contract after must map Specialist IDs to prerequisites");
      for (const [id, value] of Object.entries(raw.after)) {
        const dependencies = ids(value);
        if (!required.includes(id) || dependencies.some(dependency => !required.includes(dependency))) {
          throw new Error("Workflow prerequisites must name required Specialists in the same contract");
        }
        after.set(id, [...new Set([...(after.get(id) ?? []), ...dependencies])]);
      }
    }
  }
  if (!after.size) return undefined;
  if (after.size > 16) throw new Error("Selected workflow contracts require more than 16 Specialists");
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const visit = (id: string) => {
    if (visiting.has(id)) throw new Error("Workflow execution_contract prerequisites contain a cycle");
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dependency of after.get(id) ?? []) visit(dependency);
    visiting.delete(id); visited.add(id);
  };
  for (const id of after.keys()) visit(id);
  return { required: [...after.keys()], after, ...(analysisPreflight ? { analysisPreflight } : {}) };
}

/** User follow-ups start a new scope; only host-recorded continuations inherit it. */
export function workflowRunIds(runs: readonly Pick<SessionRun, "id" | "automaticWake" | "wakeAfterRunId" | "configurationContinuation">[], currentId: string): Set<string> {
  const byId = new Map(runs.map(run => [run.id, run]));
  const scope = new Set<string>();
  let id: string | undefined = currentId;
  while (id) {
    if (scope.has(id)) throw new Error("Workflow continuation lineage contains a cycle");
    const run = byId.get(id);
    if (!run) throw new Error(`Workflow continuation lineage is unavailable: ${id}`);
    scope.add(id);
    id = run.configurationContinuation?.sourceRunId ?? (run.automaticWake ? run.wakeAfterRunId : undefined);
  }
  return scope;
}

export type WorkflowTask = Pick<Subagent, "id" | "specialistId" | "status" | "turnCount" | "parentTurnId"> & {
  input: Pick<Subagent["input"], "specialistId" | "analysisPhase" | "planReviewTaskId" | "planTaskId">;
  delivery?: { digest?: string; implementationId?: string; disposition?: string; evaluationId?: string };
  resultValidation?: Pick<NonNullable<Subagent["resultValidation"]>, "status">;
};

function completed(tasks: readonly WorkflowTask[], scope: ReadonlySet<string>) {
  return tasks.filter(task => scope.has(task.parentTurnId) && task.status === "completed" && task.turnCount > 0
    && task.resultValidation?.status !== "failed");
}

function contributions(contract: WorkflowContract, tasks: readonly WorkflowTask[], scope: ReadonlySet<string>) {
  const finished = completed(tasks, scope);
  const config = contract.analysisPreflight;
  const implementation = finished.filter(task => (task.specialistId ?? task.input.specialistId) === config?.engineerId
    && task.input.analysisPhase === "implement").at(-1);
  const evaluation = finished.filter(task => (task.specialistId ?? task.input.specialistId) === config?.reviewerId
    && !task.input.analysisPhase && task.input.planReviewTaskId && task.input.planReviewTaskId === implementation?.input.planReviewTaskId
    && (!implementation?.delivery?.digest || task.delivery?.implementationId === implementation.id
      && task.delivery.digest === implementation.delivery.digest)).at(-1);
  const writer = finished.findLast(task => (task.specialistId ?? task.input.specialistId) === "builtin-report-writer");
  return finished.filter((task, index) => {
    if (task.input.analysisPhase === "plan" || task.input.analysisPhase === "review-plan") return false;
    const role = task.specialistId ?? task.input.specialistId;
    if (config && role === config.engineerId) return task.input.analysisPhase === "implement";
    if (config && role === config.reviewerId) return task === evaluation && (!implementation?.delivery?.digest || task.delivery?.disposition === "ACCEPT");
    if (config && role === "builtin-report-writer" && implementation?.delivery?.digest) {
      return task === writer && !!evaluation && task.delivery?.evaluationId === evaluation.id && task.delivery.digest === implementation.delivery.digest;
    }
    if (writer && role && contract.after.get(role)?.includes("builtin-report-writer")) return index > finished.indexOf(writer);
    return true;
  });
}

/** Formatting/execution failures cannot consume scientific revision slots or retry indefinitely. */
export function analysisPlanAttempts(contract: WorkflowContract, tasks: readonly WorkflowTask[], scope: ReadonlySet<string>, excludeId?: string) {
  const plans = tasks.filter(task => task.id !== excludeId && scope.has(task.parentTurnId) && task.turnCount > 0
    && task.status !== "running" && task.input.analysisPhase === "plan"
    && (task.specialistId ?? task.input.specialistId) === contract.analysisPreflight?.engineerId);
  const validated = plans.filter(task => task.status === "completed" && task.resultValidation?.status === "passed").length;
  return { validated, failed: plans.length - validated };
}

export function assertWorkflowDispatch(contract: WorkflowContract | undefined, role: string | undefined,
  tasks: readonly WorkflowTask[], scope: ReadonlySet<string>, phase?: Subagent["input"]["analysisPhase"]): void {
  if (!contract) return;
  if (!role || !contract.required.includes(role)) {
    const completedRoles = new Set(contributions(contract, tasks, scope).map(task => task.specialistId ?? task.input.specialistId));
    const pending = contract.required.filter(id => !completedRoles.has(id));
    if (pending.length) {
      const ready = pending.filter(id => (contract.after.get(id) ?? []).every(dependency => completedRoles.has(dependency)));
      throw new Error(`Workflow contract requires a declared specialistId while required experts are incomplete: ${pending.join(", ")}. General or unrelated specialists cannot replace them. Next eligible roles: ${ready.join(", ")}. Reuse retained task outputs.`);
    }
    return;
  }
  const finished = phase === "review-plan" ? completed(tasks, scope) : contributions(contract, tasks, scope);
  const roles = new Set(finished.map(task => task.specialistId ?? task.input.specialistId));
  const missing = (contract.after.get(role) ?? []).filter(id => !roles.has(id));
  if (missing.length) throw new Error(`Workflow stage ${role} requires completed experts: ${missing.join(", ")}. Complete the prerequisites first and reuse their outputs.`);
}

export function workflowCompletionFeedback(contract: WorkflowContract, tasks: readonly WorkflowTask[], scope: ReadonlySet<string>): string | undefined {
  const finished = contributions(contract, tasks, scope);
  const missing = contract.required.filter(id => !finished.some(task => (task.specialistId ?? task.input.specialistId) === id));
  if (!missing.length) return undefined;
  const existing = tasks.filter(task => scope.has(task.parentTurnId) && contract.required.includes(task.specialistId ?? task.input.specialistId ?? "")).slice(-32).map(task => ({
    task_id: task.id, specialist_id: task.specialistId ?? task.input.specialistId, status: task.status, analysis_phase: task.input.analysisPhase, disposition: task.delivery?.disposition,
  }));
  return `Workflow completion is not accepted. Required experts have not completed: ${missing.join(", ")}.\n`
    + `Recent workflow tasks (at most 32): ${JSON.stringify(existing)}\n`
    + "Complete only the missing contributions in prerequisite order. Reuse existing artifacts and retained task files; inspect subagent_files for interrupted work. Do not repeat completed research or rebuild working code. Wait for any existing running task instead of creating a duplicate. Delegate to the actual Specialist IDs; doing their work yourself does not satisfy the contract. If a prerequisite cannot be completed, report the blocker honestly instead of claiming success.";
}
