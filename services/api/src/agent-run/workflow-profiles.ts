// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import type { SessionRun, SubagentInput } from "@sciencediscovery/schema";
import { selectedWorkflowContract, type WorkflowContract } from "./workflow-contract.js";

type Skill = { id: string; hash: string; metadata?: Record<string, unknown> };
type Selection = NonNullable<SessionRun["workflowSelection"]>;
export interface WorkflowProfiles {
  skillId: string;
  skillHash: string;
  profiles: Array<{ id: string; description: string; contract: WorkflowContract }>;
  after: Record<string, string[]>;
}
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function contractMetadata(contract: WorkflowContract) {
  return { version: 1, required_specialist_ids: [...contract.required], after: Object.fromEntries(contract.after),
    ...(contract.analysisPreflight ? { analysis_preflight: { engineer_id: contract.analysisPreflight.engineerId, reviewer_id: contract.analysisPreflight.reviewerId } } : {}) };
}

export interface WorkflowProfileInspection {
  available: WorkflowProfiles[];
  missingProfiles: string[];
  invalidProfiles: string[];
}

/** Availability exposes choices; it never activates their work. Unselected broken packages remain isolated. */
export function inspectWorkflowProfiles(skills: readonly Skill[], explicit: ReadonlySet<string>): WorkflowProfileInspection {
  const result: WorkflowProfiles[] = [];
  const missingProfiles: string[] = [];
  const invalidProfiles: string[] = [];
  for (const skill of skills) {
    const raw = skill.metadata?.execution_profiles;
    if (raw === undefined) {
      missingProfiles.push(skill.id);
      continue;
    }
    try {
      if (!record(raw) || raw.version !== 1 || Object.keys(raw).some(key => !["version", "profiles", "after"].includes(key))
        || !record(raw.profiles) || !Object.keys(raw.profiles).length || Object.keys(raw.profiles).length > 8) throw new Error("Invalid execution_profiles");
      const profiles = Object.entries(raw.profiles).map(([id, value]) => {
        if (!/^[a-z][a-z0-9-]{0,63}$/.test(id) || !record(value) || typeof value.description !== "string"
          || !value.description.trim() || value.description.length > 600 || Object.keys(value).some(key => !["description", "execution_contract"].includes(key))) throw new Error("Invalid workflow profile");
        const contract = selectedWorkflowContract([{ id: skill.id, metadata: { execution_contract: value.execution_contract } }]);
        if (!contract) throw new Error("Workflow profile requires an execution_contract");
        return { id, description: value.description, contract };
      });
      const roles = new Set(profiles.flatMap(profile => profile.contract.required));
      const after: Array<[string, string[]]> = [];
      if (raw.after !== undefined) {
        if (!record(raw.after)) throw new Error("Invalid conditional workflow prerequisites");
        for (const [role, dependencies] of Object.entries(raw.after)) {
          if (!roles.has(role) || !Array.isArray(dependencies) || dependencies.length > 16
            || dependencies.some(id => typeof id !== "string" || !roles.has(id))) throw new Error("Conditional prerequisites must name declared workflow roles");
          after.push([role, [...new Set(dependencies)]]);
        }
      }
      result.push({ skillId: skill.id, skillHash: skill.hash, profiles, after: Object.fromEntries(after) });
    } catch (error) {
      if (explicit.has(skill.id)) throw error;
      invalidProfiles.push(skill.id);
    }
  }
  return {
    available: result,
    missingProfiles: missingProfiles.sort(),
    invalidProfiles: invalidProfiles.sort(),
  };
}

export function availableWorkflowProfiles(skills: readonly Skill[], explicit: ReadonlySet<string>): WorkflowProfiles[] {
  return inspectWorkflowProfiles(skills, explicit).available;
}

export function workflowProfileDiagnostics(
  inspection: WorkflowProfileInspection,
  requestedSkillIds: readonly string[],
): NonNullable<SessionRun["workflowDiagnostics"]> {
  return {
    profilesAvailable: inspection.available.reduce((total, workflow) => total + workflow.profiles.length, 0),
    workflowSkills: inspection.available.map(workflow => ({
      skillId: workflow.skillId,
      profiles: workflow.profiles.map(profile => profile.id),
    })),
    missingProfiles: [...inspection.missingProfiles],
    invalidProfiles: [...inspection.invalidProfiles],
    requestedSkillIds: [...new Set(requestedSkillIds)].sort(),
  };
}

export function resolveWorkflowProfiles(available: readonly WorkflowProfiles[], requested: SubagentInput["workflow"], base?: WorkflowContract): { selection: Selection; contract: WorkflowContract } {
  if (!requested || typeof requested.skillId !== "string" || !Array.isArray(requested.profiles)
    || !requested.profiles.length || requested.profiles.length > 8 || requested.profiles.some(id => typeof id !== "string")) throw new Error("Select declared workflow profiles");
  const workflow = available.find(item => item.skillId === requested.skillId);
  if (!workflow) throw new Error("Workflow is not available for this request");
  const selected = [...new Set(requested.profiles)].sort();
  const profiles = selected.map(id => {
    const profile = workflow.profiles.find(item => item.id === id);
    if (!profile) throw new Error(`Unknown workflow profile: ${id}`);
    return profile;
  });
  const contracts = [...(base ? [base] : []), ...profiles.map(profile => profile.contract)];
  const roles = new Set(contracts.flatMap(contract => contract.required));
  const conditional = { version: 1, required_specialist_ids: [...roles], after: Object.fromEntries(Object.entries(workflow.after)
    .filter(([id]) => roles.has(id)).map(([id, dependencies]) => [id, dependencies.filter(dependency => roles.has(dependency))])) };
  const contract = selectedWorkflowContract([...contracts.map((item, index) => ({ id: `profile-${index}`, metadata: { execution_contract: contractMetadata(item) } })),
    { id: "conditional-order", metadata: { execution_contract: conditional } }]);
  if (!contract) throw new Error("Workflow profiles require at least one Specialist");
  return { selection: { skillId: workflow.skillId, skillHash: workflow.skillHash, profiles: selected }, contract };
}

/** Serializes declaration only, never child execution. A request cannot downgrade its accepted stages. */
export function createWorkflowActivation(options: {
  available: readonly WorkflowProfiles[]; base?: WorkflowContract; retained?: Selection; required: boolean;
  validate(contract: WorkflowContract): void;
  persist(selection: Selection): Promise<void>;
}) {
  let current = options.base;
  let selection: Selection | undefined;
  if (options.retained) {
    const restored = resolveWorkflowProfiles(options.available, options.retained, options.base);
    if (restored.selection.skillHash !== options.retained.skillHash) throw new Error("Retained workflow package changed; cannot change stages during continuation");
    options.validate(restored.contract);
    current = restored.contract; selection = restored.selection;
  }
  let pending = Promise.resolve();
  return {
    get contract() { return current; },
    get selection() { return selection; },
    get needsSelection() { return options.required && !selection; },
    async activate(requested?: SubagentInput["workflow"]) {
      const operation = pending.then(async () => {
        if (!requested) {
          if (options.required && !selection) throw new Error("Declare the requested workflow stages with task.workflow before dispatching experts");
          return;
        }
        const resolved = resolveWorkflowProfiles(options.available, requested, options.base);
        if (selection) {
          if (JSON.stringify(resolved.selection) !== JSON.stringify(selection)) throw new Error("Workflow stages are fixed for this request; do not remove completed work or change scope");
          return;
        }
        options.validate(resolved.contract);
        await options.persist(resolved.selection);
        current = resolved.contract; selection = resolved.selection;
      });
      pending = operation.catch(() => undefined);
      await operation;
    },
  };
}
