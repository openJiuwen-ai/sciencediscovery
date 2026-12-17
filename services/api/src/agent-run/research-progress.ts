// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import { committedWorkspaceSnapshot, workspaceSnapshotFiles, type AgentStateRef, type VersionStore } from "@sciencediscovery/cas";
import type { Subagent, SubagentHandoff, SubagentInput, SubagentStep } from "@sciencediscovery/schema";
import type { WorkflowContract } from "./workflow-contract.js";

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function id(value: unknown) {
  if (typeof value !== "string" && typeof value !== "number") return;
  const text = String(value).trim();
  return /^[\w.-]{1,96}$/.test(text) ? text : undefined;
}

function identifiers(row: Record<string, unknown>, kind: "pmid" | "doi") {
  const citation = typeof row.citation === "string" ? row.citation : "";
  const pattern = kind === "pmid" ? /\bPMID\s*[:#]?\s*(\d{1,10})\b/gi
    : /\b(10\.\d{4,9}\/[-._;()/:a-z0-9]+)/gi;
  const direct = row[kind] ?? row[kind.toUpperCase()];
  const values = typeof direct === "string" || typeof direct === "number" ? [String(direct)] : [];
  for (const match of citation.matchAll(pattern)) {
    if (match[1]) values.push(match[1]);
  }
  return new Set(values.map(value => value.trim().toLowerCase().replace(/^https?:\/\/(?:dx\.)?doi\.org\//, "")
    .replace(/[.;]+$/, "")).filter(value => kind === "pmid" ? /^\d{1,10}$/.test(value)
      : /^10\.\d{4,9}\/[-._;()/:a-z0-9]{1,200}$/.test(value)));
}

/** Compare explicit identifiers only. No title matching, inferred citations or changes to source bytes. */
export function evidenceIndex(packages: readonly unknown[]) {
  const references = new Map<string, Record<string, unknown> | null>();
  for (const pkg of packages) {
    if (!record(pkg) || !Array.isArray(pkg.sources)) continue;
    for (const source of pkg.sources) {
      if (!record(source)) continue;
      const key = id(source.ref ?? source.source_id ?? source.id);
      if (key) references.set(key, references.has(key) ? null : source);
    }
  }
  if (!references.size) return;
  return (document: unknown) => {
    if (!record(document)) return;
    const errors = new Set<string>();
    sections: for (const section of ["observations", "sources_without_usable_estimates"]) {
      const rows = document[section];
      if (!Array.isArray(rows)) continue;
      for (const row of rows) {
        if (!record(row)) continue;
        const key = id(row.source_id);
        const source = key && references.get(key);
        if (!key || !source) continue;
        for (const kind of ["pmid", "doi"] as const) {
          const expected = identifiers(source, kind);
          const actual = identifiers(row, kind);
          if (expected.size !== 1 || actual.size !== 1 || expected.has([...actual][0] ?? "")) continue;
          errors.add(`${section}[${key}] ${kind.toUpperCase()} ${[...actual][0]} differs from delivered source ${[...expected][0]}`);
          if (errors.size >= 4) break sections;
        }
      }
    }
    if (errors.size) return `Evidence identifier conflict: ${[...errors].join("; ")}. Verify against the delivered records, correct only conflicting citations and revalidate before publishing. Do not change estimates or guess identifiers.`;
  };
}

const maxJsonBytes = 4 * 1024 * 1024;

function parseJson(text: unknown) {
  if (typeof text !== "string" || text.length > maxJsonBytes) return;
  try { return JSON.parse(text) as unknown; } catch { return; }
}

async function* readPackages(versions: VersionStore, snapshot: AgentStateRef, selected?: string[]) {
  const paths = selected?.filter(path => /\.json$/i.test(path));
  if (paths && !paths.length) return;
  const files = await workspaceSnapshotFiles(versions, snapshot, paths);
  for (const file of files) {
    if (!/\.json$/i.test(file.path) || file.content.size > maxJsonBytes || (paths ? !paths.includes(file.path)
      : /^(inputs\/|tracks\/|subagents\/|handoff\.json$)/.test(file.path))) continue;
    const doc = parseJson((await versions.readData(file.content)).toString("utf8"));
    if (record(doc) && (doc.sources || doc.observations || doc.sources_without_usable_estimates)) yield doc;
  }
}

export async function deliveredReferences(versions: VersionStore, handoff: SubagentHandoff) {
  const packages: unknown[] = [];
  for (const receipt of [...handoff.sourceSnapshots ?? [], handoff.parentSnapshot]) {
    if (!receipt) continue;
    for await (const doc of readPackages(versions, receipt.snapshot, receipt.paths)) {
      if (Array.isArray(doc.sources)) packages.push(doc);
    }
  }
  return evidenceIndex(packages);
}

export async function evidenceConflict(versions: VersionStore, root: string, check: ReturnType<typeof evidenceIndex>) {
  if (!check) return;
  for await (const doc of readPackages(versions, await committedWorkspaceSnapshot(versions, root))) {
    const conflict = check(doc);
    if (conflict) return conflict;
  }
}

/** An explicitly selected checkpoint can predate the extractor's final correction. */
export async function assertPlanningEvidence(versions: VersionStore, handoff: SubagentHandoff, getTask: (id: string) => Subagent | undefined) {
  for (const receipt of handoff.sourceSnapshots ?? []) {
    const task = getTask(receipt.subagentId);
    if (!task?.handoff || (task.specialistId ?? task.input.specialistId) !== "builtin-evidence-extractor") continue;
    const check = await deliveredReferences(versions, task.handoff);
    if (!check) continue;
    for await (const doc of readPackages(versions, receipt.snapshot, receipt.paths)) {
      if (check(doc)) throw new Error(`Selected evidence from ${task.id} conflicts with its source identifiers. Select the corrected extraction before planning.`);
    }
  }
}

/** One execution-local state machine. Milestones are suggestions, never tool restrictions or proof of correctness. */
export function researchProgress(contract: WorkflowContract | undefined, role: string | undefined,
  input: SubagentInput, check?: ReturnType<typeof evidenceIndex>, recheck?: () => Promise<string | undefined>) {
  if (!role || !contract?.required.includes(role) || input.analysisPhase === "plan" || input.analysisPhase === "review-plan") return;
  const search = role === "builtin-literature-searcher";
  const extract = role === "builtin-evidence-extractor";
  const engineer = role === (contract.analysisPreflight?.engineerId ?? "builtin-code-engineer");
  if (!search && !extract && !engineer) return;
  const seen = new Set<string>();
  const sent = new Set<string>();
  const messages = new Map<string, string>();
  let repeated = 0;
  let reads = 0;
  let published = false;
  let changed = false;
  function suggest(key: string, message: string) {
    if (!sent.has(key) && !published) messages.set(key, message);
  }
  return {
    observe(step: SubagentStep) {
      if (step.kind !== "tool" || step.status !== "completed") return;
      const name = step.toolName;
      const detail = record(step.details) ? step.details : {};
      if (name === "declare_artifact") {
        published = true;
        messages.clear();
      }
      if (search && name?.startsWith("mcp__") && Array.isArray(detail.records)) {
        const before = seen.size;
        for (const row of detail.records) {
          if (record(row) && typeof row.identifier === "string" && row.identifier) {
            seen.add(`${row.identifierType}:${row.identifier.toLowerCase()}`);
          }
        }
        repeated = before === seen.size ? repeated + 1 : 0;
        if (seen.size >= 5) suggest("coverage", "Screen the retrieved candidates now and save verified keepers with identifiers. Continue only for a named evidence gap or explicit user minimum. Candidate count alone does not establish coverage.");
        if (seen.size && repeated >= 2) suggest("overlap", "Successive searches added no new indexed identifiers. Consolidate the shortlist and document gaps before further targeted searches.");
      }
      const shell = name === "run_shell" || name === "execute_python";
      const successful = shell && detail.exitCode === 0 && (detail.outcome === undefined || detail.outcome === "succeeded");
      const files = successful && Array.isArray(detail.createdFiles) ? detail.createdFiles : [];
      if (extract && (successful || name === "read_file" || name === "fetch_webpage") && ++reads >= 5 && !sent.has("delivery")) {
        suggest("capture", "Record verified observations incrementally now, keyed by delivered source IDs. Reuse the source identifiers verbatim. Batch remaining checks and pursue only missing evidence.");
      }
      if (engineer && successful && files.some(path => typeof path === "string" && /\.(csv|tsv|json|xlsx|parquet|rds)$/i.test(path))) {
        suggest("outputs", "Execution produced data files. Verify required checks and save a checkpoint before further edits. Publish verified deliverables now. Only reopen code for a concrete defect, not optional polish.");
      }
      if (engineer && name === "subagent_files" && step.args?.operation === "checkpoint") {
        messages.delete("outputs");
        suggest("checkpoint", "Checkpoint saved. Confirm the required files, summary and validation agree. Publish remaining requested artifacts and finish unless a specific check fails.");
      }
      const modified = successful && Array.isArray(detail.modifiedFiles) ? detail.modifiedFiles : [];
      if (extract && check && (name === "edit_file" && typeof step.args?.path === "string" && /\.json$/i.test(step.args.path)
        || [...files, ...modified].some(path => typeof path === "string" && /\.json$/i.test(path)))) changed = true;
      if ((search || extract) && name === "write_file" && typeof step.args?.path === "string") {
        const doc = parseJson(step.args.content);
        if (extract && !doc && typeof step.args.content === "string" && /"observations"\s*:/.test(step.args.content)
          && /\.json$/i.test(step.args.path)) {
          suggest("syntax", "Check the evidence JSON syntax before publication. Preserve the observations and repair only malformed fields.");
        }
        if (record(doc) && (search && Array.isArray(doc.sources) || extract && Array.isArray(doc.observations))) {
          messages.clear();
          const conflict = check?.(doc);
          if (conflict) messages.set("conflict", conflict);
          else suggest("delivery", "The structured package was written. Check required fields and source links, publish the requested files and report remaining gaps. Avoid reopening completed searches.");
        }
      }
    },
    async take() {
      if (changed && recheck) {
        changed = false;
        messages.delete("syntax");
        messages.delete("conflict");
        const conflict = await recheck();
        if (conflict) return conflict;
      }
      const next = messages.entries().next().value;
      if (!next) return;
      messages.delete(next[0]);
      sent.add(next[0]);
      return next[1];
    },
  };
}
