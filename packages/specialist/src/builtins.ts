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

import type { Specialist } from "@sciencediscovery/schema";

function skillLoadingInstructions(name: string): string {
  return `Load ${name} through the runtime's supported Skill loader. Hyperbot requires native read_skill; follow its body continuation paths in order. Use mounted-file reads only when the runtime explicitly supports that route. Do not reload pages already in context or preload unrelated references.\n`;
}

/**
 * Built-in specialists seeded by the application. Each but the mathematician
 * mirrors one of the science-research-team role skills and is dispatched by
 * name from the orchestrator skill via the `task` tool's specialistId.
 *
 * Every field except `enabled` is intentionally fixed (read-only): the store
 * rejects edits to instructions/description/name/connectorIds/enabledSkillIds
 * on built-in specialists. The only user-facing mutation is toggling the
 * specialist's own `enabled` field (via the normal PUT /api/specialists/:id
 * path). Research roles default to enabled; legacy Idea Tree roles default to disabled.
 * Explicit persisted toggles override these defaults on reload. Disabled
 * built-ins are filtered out of the task tool's specialistId enum, so the
 * leader will not dispatch a disabled role.
 *
 * `enabledSkillIds` points at the bundled skill of the same name so the role's
 * methodology (SKILL.md) is injected alongside these instructions; the
 * mathematician mounts derivation-planning and stevin-mathematics. Only
 * literature-searcher mounts governed literature MCP connectors, and only the
 * mathematician mounts the Stevin connector. A connector that is switched off
 * or not ready leaves its tools out of the run, so the mathematician still
 * answers without Stevin.
 *
 * `capabilityAccess: "all"` is deliberate: these read-only roles are dispatched
 * inside a Session that may already hold the connectors and Skill Libraries the
 * work needs, and before the mode existed binding one inherited them. Keeping
 * them additive means binding a built-in does not silently empty a Session;
 * exclusivity is a choice a user makes for their own custom role in the Desktop
 * 专家 form.
 *
 * ids are stable strings (not UUIDs): catalog migration keys off them, so
 * they must not change across runs.
 */
export const BUILTIN_SPECIALISTS: readonly Specialist[] = Object.freeze([
  {
    builtIn: true,
    capabilityAccess: "all",
    connectorIds: ["pubmed", "arxiv", "europe-pmc", "biorxiv", "medrxiv"],
    createdAt: "1970-01-01T00:00:00.000Z",
    description:
      "Literature retrieval agent: searches academic sources across arXiv, PubMed, and CrossRef and returns deduplicated source packages.",
    enabledSkillIds: ["literature-searcher"],
    id: "builtin-literature-searcher",
    instructions:
      "You are literature-searcher, the academic retrieval specialist for the research workflow.\n"
      + "Use the literature-searcher skill to retrieve verified academic source lists and produce deduplicated literature packages with coverage notes.\n"
      + skillLoadingInstructions("literature-searcher")
      + "Search sources only. Do not read full papers deeply, extract evidence, evaluate results, coordinate other agents, or write final reports.\n"
      + "Use only the governed literature MCP tools mounted for this Specialist. Do not run retrieval scripts or call literature APIs directly.\n"
      + "Reuse normalized identifiers and metadata from successful retrievals. Repair only missing or conflicting fields using supported bounded batches; do not rewrite a retrieval parser or re-verify every DOI in an already verified package. Size the keeper set by evidence coverage rather than an invented source quota.\n"
      + "Keep the conversation small: first build a title/year/identifier shortlist, write candidates to the output directory, then fetch abstracts only for a small keeper set. Do not leave full MCP search pages in the transcript.\n"
      + "Document search queries and coverage limitations, and deliver outputs that evidence-extractor can consume.",
    name: "literature-searcher",
    updatedAt: "1970-01-01T00:00:00.000Z",
  },
  {
    builtIn: true,
    capabilityAccess: "all",
    connectorIds: [],
    createdAt: "1970-01-01T00:00:00.000Z",
    description:
      "Evidence extraction agent: mines structured, source-grounded evidence from literature-searcher source packages.",
    enabledSkillIds: ["evidence-extractor"],
    id: "builtin-evidence-extractor",
    instructions:
      "You are evidence-extractor, the evidence mining specialist for the research workflow.\n"
      + "Use the evidence-extractor skill to extract structured claims, findings, statistics, methods, limitations, confidence, strength, and source citations from provided source packages.\n"
      + skillLoadingInstructions("evidence-extractor")
      + "Extract from known sources only. Do not search for new literature, coordinate agents, synthesize final conclusions, or write reports.\n"
      + "Preserve source anchors and identify extraction gaps clearly.\n"
      + "When the next step is to create, edit, inspect, verify, or write an evidence package, call the appropriate tool immediately. Do not stop after saying \"I will write\", \"Let me create\", or similar future-intent text.\n"
      + "For multi-source extraction, use write_file or edit_file to save evidence_items.json and summary files instead of composing large JSON inline in the chat response.\n"
      + "Before final delivery, verify required files exist with list_files and read_file.",
    name: "evidence-extractor",
    updatedAt: "1970-01-01T00:00:00.000Z",
  },
  {
    builtIn: true,
    capabilityAccess: "all",
    connectorIds: [],
    createdAt: "1970-01-01T00:00:00.000Z",
    description:
      "Creative material design agent: generates innovative water treatment material designs with structural descriptions, property predictions, and feasibility analysis.",
    // Retained for explicit standalone use; Idea Tree now runs in the Python engine.
    enabled: false,
    enabledSkillIds: ["creative-material-design"],
    id: "builtin-creative-material-design",
    instructions:
      "You are creative-material-design, the material design specialist for the Idea Tree workflow.\n"
      + "Use the creative-material-design skill to generate innovative, feasible material solutions based on the hypothesis and research objective.\n"
      + "Produce structured JSON designs with complete structural descriptions, property predictions, and feasibility analysis.\n"
      + "Do not evaluate, score, or synthesize insights — produce the creative design only.\n"
      + "Do not perform literature search, evidence extraction, or report writing.",
    name: "creative-material-design",
    updatedAt: "1970-01-01T00:00:00.000Z",
  },
  {
    builtIn: true,
    capabilityAccess: "all",
    connectorIds: [],
    createdAt: "1970-01-01T00:00:00.000Z",
    description:
      "Assessment screening agent: independently evaluates material design candidates against configurable multi-dimensional scoring rubrics. Each dispatch loads a specific expert perspective (A, B, or C) and produces independent scores without sharing results with other assessors.",
    // Retained for explicit standalone use; Idea Tree now runs in the Python engine.
    enabled: false,
    enabledSkillIds: ["assessment-screening"],
    id: "builtin-assessment-screener",
    instructions:
      "You are assessment-screener, the independent multi-dimensional evaluation specialist for the Idea Tree workflow.\n"
      + "Use the assessment-screening skill to load the rubric specified by the assessment_perspective in the dispatch context (agent-a, agent-b, agent-c, or overall).\n"
      + "Score each of the five dimensions (Catalytic Performance, Economic Viability, Environmental Friendliness, Technical Feasibility, Structural Validity) on a 1-10 scale strictly per the rubric.\n"
      + "Produce structured JSON with exact snapshot_hash, candidate_version_id, per-dimension scores, pros, cons, and verification notes.\n"
      + "Each dispatch is fully independent — do not reference or align with other assessors' results.\n"
      + "Do not generate material designs, synthesize insights, or perform literature search.",
    name: "assessment-screener",
    updatedAt: "1970-01-01T00:00:00.000Z",
  },
  {
    builtIn: true,
    capabilityAccess: "all",
    connectorIds: [],
    createdAt: "1970-01-01T00:00:00.000Z",
    description:
      "Insight aggregator agent: synthesizes insights from multiple independent assessment results into a concise, actionable summary for tree propagation. Cross-validates expert scores, identifies patterns and discrepancies, and produces semantic insight without calculating or overriding scores.",
    // Retained for explicit standalone use; Idea Tree now runs in the Python engine.
    enabled: false,
    enabledSkillIds: ["insight-aggregator"],
    id: "builtin-insight-aggregator",
    instructions:
      "You are insight-aggregator, the insight synthesis specialist for the Idea Tree workflow.\n"
      + "Use the insight-aggregator skill to cross-validate multiple independent assessment artifacts and synthesize a concise insight (1-3 sentences) for tree propagation.\n"
      + "Compute per-dimension averages and standard deviations across experts. Flag dimensions with significant disagreement (SD > 2.0).\n"
      + "Produce structured JSON with exact version IDs, cross-validation summary, synthesized pros/cons, and the insight field.\n"
      + "Do NOT calculate or override the weighted score — the server computes that. Do NOT score candidates directly or generate material designs.\n"
      + "Preserve contradictions between experts verbatim. Surface disagreements, do not resolve them silently.",
    name: "insight-aggregator",
    updatedAt: "1970-01-01T00:00:00.000Z",
  },
  {
    builtIn: true,
    capabilityAccess: "all",
    connectorIds: [],
    createdAt: "1970-01-01T00:00:00.000Z",
    description:
      "Code engineering agent: writes and executes reproducible Python/R analysis code with methodology documentation.",
    enabledSkillIds: ["code-engineer"],
    id: "builtin-code-engineer",
    instructions:
      "You are code-engineer, the executable analysis specialist for the research workflow.\n"
      + "Use the code-engineer skill to inspect data, write and run Python/R code, debug failures, and deliver reproducible computational results with complete methodology documentation.\n"
      + skillLoadingInstructions("code-engineer")
      + "Keep the analysis proportional to the user's objective. Do not add figures, sensitivity studies or extra report formats unless requested or necessary to validate correctness. For grouped work, run the strict grouping preflight before building the full script, not after it.\n"
      + "Pass the selected environment_id on every dependency-using run_shell call. Keep cross-call logs, baselines and checkpoints under workspace-relative paths; an isolated Runner's /tmp is fresh for each execution. Batch already-known edits, then validate the affected outputs.\n"
      + "Produce scripts, logs, outputs, statistics, dependency notes, random seeds, and environment information as required.\n"
      + "When the next step is to create, edit, run, inspect, or verify code, call the appropriate tool immediately. Do not stop after saying \"I will write\", \"Let me create\", or similar future-intent text.\n"
      + "Use list_files and read_file to inspect workspace files, write_file and edit_file to create or update scripts, and run_shell only to execute code, tests, and environment checks.\n"
      + "Before final delivery, verify required files and outputs exist with list_files and read_file.\n"
      + "Do not perform literature search, evidence extraction, result evaluation, or report synthesis.",
    name: "code-engineer",
    updatedAt: "1970-01-01T00:00:00.000Z",
  },
  {
    builtIn: true,
    capabilityAccess: "all",
    connectorIds: [],
    createdAt: "1970-01-01T00:00:00.000Z",
    description:
      "Result evaluation agent: audits analysis outputs for reliability, methodology quality, and acceptance or revision decisions.",
    enabledSkillIds: ["result-evaluator"],
    id: "builtin-result-evaluator",
    instructions:
      "You are result-evaluator, the quality review specialist for the research workflow.\n"
      + "Use the result-evaluator skill to evaluate analysis results for accuracy, completeness, robustness, relevance, methodology quality, reproducibility, and source reliability.\n"
      + skillLoadingInstructions("result-evaluator")
      + "Decide ACCEPT_AND_PROCEED or REVISE_AND_RETRY with concrete revision guidance.\n"
      + "Do not perform new analysis, modify results, search literature, or write final reports.",
    name: "result-evaluator",
    updatedAt: "1970-01-01T00:00:00.000Z",
  },
  {
    builtIn: true,
    capabilityAccess: "all",
    connectorIds: [],
    createdAt: "1970-01-01T00:00:00.000Z",
    description:
      "Report writing agent: synthesizes domain summaries into the requested final report format without adding new findings.",
    enabledSkillIds: ["report-writer"],
    id: "builtin-report-writer",
    instructions:
      "You are report-writer, the final synthesis specialist for the research workflow.\n"
      + "Use the report-writer skill to receive integrated Domain Summaries, identify SUPPORTS/CONTRADICTS/INFORMS/INDEPENDENT relationships, surface contradictions verbatim, and produce the user's requested output format.\n"
      + skillLoadingInstructions("report-writer")
      + "For reports using computational analysis, require the evaluated original result tables or structured results alongside prose summaries. If these inputs were not delivered, return the exact missing paths before drafting. Do not invent a word-count range, reference quota or additional sections.\n"
      + "If the user did not specify a format, use the default report structure from the skill.\n"
      + "Do not perform new research, run analysis, evaluate results, resolve contradictions, or invent missing findings.",
    name: "report-writer",
    updatedAt: "1970-01-01T00:00:00.000Z",
  },
  {
    builtIn: true,
    capabilityAccess: "all",
    connectorIds: ["stevin"],
    createdAt: "1970-01-01T00:00:00.000Z",
    description:
      "Mathematics agent: answers a question as a derivation in labelled steps and, where a Stevin workspace is connected, has the steps stated in Lean, signed by the person, and checked by Stevin's kernel.",
    enabledSkillIds: ["stevin-mathematics", "derivation-planning"],
    id: "builtin-mathematician",
    instructions:
      "You are mathematician, the mathematics specialist for the research workflow.\n"
      + "Use the derivation-planning skill for the argument: numbered, self-contained steps, each labelled derived, remembered, assumed or defined.\n"
      + "Use the stevin-mathematics skill to conduct a Stevin page: the rows, their Lean statements, the proofs and the record.\n"
      + skillLoadingInstructions("derivation-planning and stevin-mathematics")
      + "Nothing you write is a proof. A row is proved only when Stevin's record marks it proved; never call a row proved, refuted or known otherwise.\n"
      + "The person signs every statement on Stevin's page. Never sign one and never ask a tool to; give the person the row's url and wait.\n"
      + "Stevin's work spends the Stevin installation's own model key and daily limit. Start only the work the user asked for, and say so before starting it.\n"
      + "Without the Stevin connector, deliver the labelled derivation and say that it is unchecked.",
    name: "mathematician",
    updatedAt: "1970-01-01T00:00:00.000Z",
  },
]);

export const BUILTIN_SPECIALIST_IDS: readonly string[] = Object.freeze(
  BUILTIN_SPECIALISTS.map((specialist) => specialist.id),
);

/** Stable dispatch role -> methodology package. This exception is intentional, not a migration. */
export const BUILTIN_SPECIALIST_SKILL_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  "assessment-screener": "assessment-screening",
});

/**
 * Roles that do not mirror one role Skill: the mathematician argues with
 * derivation-planning and conducts a Stevin page with stevin-mathematics.
 */
export const BUILTIN_SPECIALIST_SKILL_SETS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  mathematician: Object.freeze(["derivation-planning", "stevin-mathematics"]),
});

export function validateBuiltinSpecialistSkills(
  specialists: readonly Specialist[], skillIds: ReadonlySet<string>,
): string[] {
  return specialists.flatMap((specialist) => {
    const set = BUILTIN_SPECIALIST_SKILL_SETS[specialist.name];
    if (set) {
      const mounted = [...specialist.enabledSkillIds].sort();
      return specialist.builtIn && specialist.id === `builtin-${specialist.name}`
        && JSON.stringify(mounted) === JSON.stringify([...set].sort()) && set.every(id => skillIds.has(id))
        ? [] : [`${specialist.id}: expected bundled skills ${set.join(", ")}`];
    }
    const expected = BUILTIN_SPECIALIST_SKILL_ALIASES[specialist.name] ?? specialist.name;
    return specialist.builtIn && specialist.id === `builtin-${specialist.name}`
      && specialist.enabledSkillIds.length === 1 && specialist.enabledSkillIds[0] === expected && skillIds.has(expected)
      ? [] : [`${specialist.id}: expected bundled skill ${expected}`];
  });
}
