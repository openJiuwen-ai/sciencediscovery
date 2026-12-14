// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import type { JsonSchema, Subagent, SubagentInput, SubagentStep } from "@sciencediscovery/schema";
import type { SessionStore } from "../store.js";
import { createSubagentFilesTool } from "../subagents/index.js";
import { normalizeSubagentInputSources } from "../store/subagents.js";
import type { WorkflowContract, WorkflowTask } from "./workflow-contract.js";

const roles = ["code", "data", "results", "summary"];
const manifest: JsonSchema = { type: "object", additionalProperties: false, required: roles,
  properties: Object.fromEntries([...roles, "supporting"].map(key => [key, {
    type: "array", minItems: 1, maxItems: 49, uniqueItems: true, items: { type: "string", minLength: 1, maxLength: 2000 },
  }])) };
const evaluation: JsonSchema = { type: "object", additionalProperties: false, required: ["disposition", "findings"],
  properties: { disposition: { type: "string", enum: ["ACCEPT", "REPAIR", "REPLAN", "BLOCKED"] },
    findings: { type: "string", minLength: 1, maxLength: 6000 } } };

function structured(input: SubagentInput, schema: JsonSchema, instruction: string): SubagentInput {
  return { ...input, brief: { goal: input.description, constraints: ["Use the delivered versions."],
    collaborationRules: ["Report evidence gaps honestly."], ...input.brief,
    outputRequirements: [instruction, "Return only the host JSON result. This supersedes conflicting response formats."],
    outputJsonSchema: structuredClone(schema) } };
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Persist an immutable package before reporting implementation success. */
export async function sealAnalysisBundle(store: SessionStore, task: Subagent, result: unknown) {
  if (!record(result)) throw new Error("Expected an analysis file manifest");
  const files = new Set(["grouping_plan.json"]);
  for (const role of [...roles, "supporting"]) {
    const paths = result[role];
    if (role === "supporting" && paths === undefined) continue;
    if (!Array.isArray(paths) || !paths.length) throw new Error(`Missing analysis files for ${role}`);
    for (const path of paths) {
      if (typeof path !== "string" || path !== path.trim() || /[\\\x00-\x1f]/.test(path)
        || path.split("/").some(part => !part || part === "." || part === "..")) throw new Error("Expected relative analysis file paths");
      files.add(path);
    }
  }
  const paths = [...files];
  const { details } = await createSubagentFilesTool(store, task.sessionId, task.id).execute("seal", { operation: "checkpoint", paths });
  if (!record(details) || typeof details.checkpoint_id !== "string" || typeof details.snapshot_id !== "string") {
    throw new Error("Missing analysis checkpoint receipt");
  }
  return { checkpointId: details.checkpoint_id, digest: details.snapshot_id, paths };
}

/** A saved checkpoint precedes later edits. Otherwise recover bounded local outputs, never duplicate pinned evidence. */
async function retained(store: SessionStore, task: Subagent, excluded: Set<string>) {
  const { details } = await createSubagentFilesTool(store, task.sessionId).execute("recover", { operation: "inspect", subagent_id: task.id });
  if (!record(details) || !Array.isArray(details.files) || !Array.isArray(details.checkpoints)) throw new Error("Missing recovery inventory");
  const checkpoint: unknown = details.checkpoints[0];
  if (checkpoint && (!record(checkpoint) || !Array.isArray(checkpoint.paths) || typeof checkpoint.checkpoint_id !== "string")) {
    throw new Error("Invalid recovery checkpoint");
  }
  if (!checkpoint && details.next_offset != null) throw new Error(`Select explicit recovery inputSources from subagent_files for ${task.id}`);
  const files: unknown[] = record(checkpoint) && Array.isArray(checkpoint.paths) ? checkpoint.paths
    : details.files.map(file => record(file) ? file.path : undefined);
  const paths = files.filter((path): path is string => typeof path === "string" && !excluded.has(path) && !path.startsWith("inputs/") && !path.includes("__pycache__/"));
  if (!paths.length) return;
  return { subagentId: task.id, paths, checkpointId: record(checkpoint) && typeof checkpoint.checkpoint_id === "string" ? checkpoint.checkpoint_id : undefined };
}

export async function prepareAnalysisDelivery(store: SessionStore, sessionId: string, input: SubagentInput, role: string | undefined,
  contract: WorkflowContract | undefined, tasks: readonly WorkflowTask[]): Promise<SubagentInput> {
  const config = contract?.analysisPreflight;
  if (!config) return input;
  const get = (id: string) => store.getSubagent(sessionId, id);
  const implementations = tasks.filter(t => t.input.analysisPhase === "implement" && t.specialistId === config.engineerId);
  if (role === config.engineerId && input.analysisPhase === "implement") {
    const previous = implementations.findLast(t => t.input.planReviewTaskId === input.planReviewTaskId
      && (t.status === "running" || t.turnCount > 0));
    let sources = [...input.inputSources ?? []];
    const prior = previous && get(previous.id);
    if (prior?.status === "running") throw new Error(`Wait for running implementation ${prior.id}`);
    if (prior?.handoff) {
      const bundle = prior.handoff.analysisBundle;
      const explicit = sources.find(s => s.subagentId === prior.id);
      const decision = tasks.filter(t => t.status === "completed" && t.specialistId === config.reviewerId
        && t.delivery?.implementationId === prior.id).at(-1);
      if (decision?.delivery?.disposition === "REPLAN" || decision?.delivery?.disposition === "BLOCKED") {
        throw new Error(`Evaluation ${decision.id} requires ${decision.delivery.disposition}. Resolve its findings before reusing this plan.`);
      }
      if (bundle && explicit) {
        if (explicit.checkpointId && explicit.checkpointId !== bundle.checkpointId
          || explicit.snapshotFromTaskId && explicit.snapshotFromTaskId !== decision?.id) throw new Error("Repair references a different analysis version");
        sources = sources.filter(s => s !== explicit);
      }
      const excluded = new Set([...(input.inputPaths ?? []), ...sources.flatMap(s => s.paths)]);
      const recovery = bundle ? { subagentId: prior.id, paths: bundle.paths.filter(p => !excluded.has(p)), checkpointId: bundle.checkpointId }
        : explicit ? undefined : await retained(store, prior, excluded);
      if (recovery?.paths.length) sources.push(recovery);
    }
    return structured({ ...input, inputSources: normalizeSubagentInputSources(sources) }, manifest,
      (prior ? "Resume retained work. Inspect existing code, logs and results first. Repair only failed checks, verify and publish. " : "")
      + "Checkpoint successful files before edits. Regenerate the summary from the final results. Return workspace-relative file lists for code, data, results, summary and optional supporting files (logs/config). Include runnable inputs. The host adds grouping_plan.json.");
  }
  if (input.analysisPhase) return input;
  const writing = role === "builtin-report-writer";
  if (!writing && role !== config.reviewerId) return input;
  const latest = implementations.filter(t => t.status === "completed" && t.turnCount > 0).at(-1);
  const bundle = latest && get(latest.id)?.handoff?.analysisBundle;
  if (!latest || !bundle) return input;
  const sources = input.inputSources ?? [];
  const selected = sources.find(s => s.subagentId === latest.id);
  if (sources.some(s => s.subagentId !== latest.id && get(s.subagentId)?.input.analysisPhase === "implement")
    || selected?.checkpointId && selected.checkpointId !== bundle.checkpointId
    || selected?.paths.some(path => !bundle.paths.some(p => p === path || path.endsWith("/") && p.startsWith(path)))) {
    throw new Error(`Use the complete current implementation ${latest.id} without stale analysis sources`);
  }
  const source = { subagentId: latest.id, paths: bundle.paths };
  const extra = sources.filter(s => s.subagentId !== latest.id);
  const names = new Set(bundle.paths.map(path => path.split("/").at(-1)));
  if ([...input.inputPaths ?? [], ...extra.flatMap(s => s.paths)].some(path => names.has(path.split("/").at(-1)))) {
    throw new Error("Omit duplicate analysis inputs. The evaluated package supplies all manifest files.");
  }
  const decision = tasks.filter(t => t.status === "completed" && t.turnCount > 0 && t.specialistId === config.reviewerId
    && t.delivery?.implementationId === latest.id && t.delivery.digest === bundle.digest).at(-1);
  if (!writing) {
    if (decision?.delivery?.disposition) {
      throw new Error(`This snapshot already has evaluation ${decision.id} (${decision.delivery.disposition}). Follow that disposition before evaluating a new version.`);
    }
    if (selected?.snapshotFromTaskId || input.planReviewTaskId !== latest.input.planReviewTaskId) throw new Error("Select the current implementation checkpoint");
    return structured({ ...input, inputSources: [{ ...source, checkpointId: bundle.checkpointId }, ...extra] }, evaluation,
      "Check code, comparability, statistical results, summary counts, denominators, units, ratio direction and reproducibility. ACCEPT only consistent outputs. REPAIR local defects. REPLAN only for evidence or grouping changes. BLOCKED for unresolved prerequisites. Give concrete findings.");
  }
  if (!decision || decision.delivery?.disposition !== "ACCEPT" || selected?.snapshotFromTaskId && selected.snapshotFromTaskId !== decision.id) {
    throw new Error("Report writing requires the latest accepted evaluation snapshot");
  }
  return { ...input, inputSources: [{ ...source, snapshotFromTaskId: decision.id }, ...extra] };
}

/** Keep user-configured checker scope separate from scientific and report authoring work. */
export function researchRoleContext(role: string | undefined, allowed: readonly string[] | undefined, contract?: WorkflowContract) {
  if (!contract || !role || !contract.required.includes(role)) return;
  if (role === "builtin-literature-searcher") {
    return "Cover the assigned evidence gaps. Deduplicate by DOI, PMID or study identity and report gaps and overlap. Stop at sufficient coverage unless the user explicitly requires a minimum.";
  }
  if (role === "builtin-report-writer" && contract.analysisPreflight) {
    return "Use only the evaluated package for analysis claims. Cross-check each reported number, denominator, unit, ratio direction and citation against it before publication. Leave deterministic section checks to the designated checker.";
  }
  if (sectionChecker(role, allowed, contract)) {
    return "The configured specialist is limited to section verification. Pass the unchanged supplied report to deliverable_check and return its actual result and report identity. Do not add research review, recalculation, rewriting or citation checks, even if the coordinator requests them.";
  }
}

function sectionChecker(role: string | undefined, allowed: readonly string[] | undefined, contract?: WorkflowContract) {
  const tool = allowed?.length === 1 ? allowed[0] : undefined;
  return role && contract?.after.get(role)?.includes("builtin-report-writer") && tool && /(?:^|__)deliverable_check$/.test(tool)
    ? tool : undefined;
}

/** A coordinator or reviewer assertion alone cannot substitute for the configured checker. */
export function assertDeliveryCheck(role: string | undefined, allowed: readonly string[] | undefined,
  contract: WorkflowContract | undefined, steps: readonly SubagentStep[]) {
  const tool = sectionChecker(role, allowed, contract);
  if (!tool) return;
  const step = steps.findLast(item => item.kind === "tool" && item.toolName === tool);
  if (step?.status !== "completed") throw new Error("The designated deliverable_check invocation did not complete");
  let payload: unknown;
  try { payload = JSON.parse(step.content); } catch { /* Read the structured MCP receipt below. */ }
  let confirmed = false;
  for (const value of [step.details, payload]) {
    if (!record(value)) continue;
    const data = record(value.data) ? value.data : value;
    let result = record(data.structuredContent) ? data.structuredContent : data;
    if (result.ok === undefined && Array.isArray(data.content) && data.content.length === 1) {
      const block: unknown = data.content[0];
      if (record(block) && block.type === "text" && typeof block.text === "string") {
        try {
          const parsed: unknown = JSON.parse(block.text);
          if (record(parsed)) result = parsed;
        } catch { /* A prose answer supplies no deterministic verdict. */ }
      }
    }
    if (result.ok === false) {
      const missing = Array.isArray(result.missing) ? result.missing.filter(item => typeof item === "string").join(", ").slice(0, 500) : "";
      throw new Error(`deliverable_check reported missing sections (${missing}). Repair the reported defects and check the revised report.`);
    }
    if (result.ok === true) confirmed = true;
  }
  if (!confirmed) throw new Error("The designated deliverable_check returned no verifiable ok result");
}
