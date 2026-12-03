// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

export interface SessionSkill {
  id?: string;
  name: string;
  description: string;
  loader: "skill_tool" | "read_skill";
}

export interface SkillCatalogEntry {
  id?: string;
  /** Defaults to id; the presence of id also records read_skill fallback availability. */
  name?: string;
  description?: string;
  /** Defaults to skill_tool. */
  loader?: SessionSkill["loader"];
}

// Curated routing descriptions retain purpose, triggers and boundaries as a whole.
// Common lightweight skills use their original descriptions. Unclassified packages do too
// until a reviewed semantic summary is available; size alone cannot produce one safely.
const WORKFLOW_SUMMARIES = new Map<string, string>([
  ["literature-searcher", "Retrieve verified academic sources. Use for literature search and deduplicated source packages; not full-text reading, evidence extraction, report writing or coordination."],
  ["evidence-extractor", "Extract cited claims from supplied sources. Use for source-grounded evidence packages; not search, deduplication, report writing, synthesis or coordination."],
  ["code-engineer", "Write and run reproducible Python/R analyses. Use for data processing, statistics or visualization."],
  ["report-writer", "Synthesize supplied domain summaries into a report. Use after research or analysis; do not research, analyze, evaluate results or resolve contradictions."],
  ["result-evaluator", "Audit supplied analysis results and recommend accept/revise. Use for quality evaluation; do not alter results."],
  ["science-research-team", "Coordinate literature/evidence and analysis teams. Use only for an explicitly requested research team, systematic workflow or independently evaluated analysis loop; not Q&A, scans or single tasks."],
  ["idea-tree-team", "Prepare autonomous Idea Tree research and explain results. Use only for /idea-tree, /idea-tree-team or explicit requests."],
  ["evolve-design", "Search iteratively for better designs. Use for /evolve-design or requested measurable optimization; not one-off fixes."],
  ["skill-creator", "Draft or revise reusable skills. Use only when the user explicitly requests skill creation or revision."],
  ["antibody-design", "Run the RFdiffusion/ProteinMPNN/Protenix pipeline. Use for requested antibody design on an authorized Runner."],
  ["creative-material-design", "Generate water-treatment material candidates. Use for requested material designs before assessment."],
  ["assessment-screening", "Score supplied material candidates with independent expert rubrics. Use for candidate assessment."],
  ["insight-aggregator", "Synthesize independent material assessments. Use for cross-assessor insights; do not calculate or override scores."],
]);

function catalogDescription(skill: SessionSkill): string {
  // Match the stable product id, not an SDK alias or an unrelated SDK-native skill's name.
  const summary = skill.id ? WORKFLOW_SUMMARIES.get(skill.id) : undefined;
  return summary ?? (typeof skill.description === "string" ? skill.description.replace(/\s+/gu, " ").trim() : "");
}

/** Classify the already allowed catalog; never truncate triggers or restrictions to meet a budget. */
export function skillCatalogEntries(skills: readonly SessionSkill[]): SkillCatalogEntry[] {
  return skills.map(skill => {
    const description = catalogDescription(skill);
    return {
      ...(skill.id !== undefined ? { id: skill.id } : {}),
      ...(skill.name !== skill.id ? { name: skill.name } : {}),
      ...(skill.loader !== "skill_tool" ? { loader: skill.loader } : {}),
      ...(description ? { description } : {}),
    };
  });
}

/** Compact routing metadata stays in the system prompt; existing loaders fetch full instructions. */
export function sessionSkillSection(skills: readonly SessionSkill[]): string {
  if (!skills.length) return "";
  return [
    "The following catalog lists this run's allowed skills. Omitted name equals id; omitted loader means skill_tool. Load a named or matching skill's full instructions before taking task actions: skill_tool uses name; read_skill uses id. An id permits read_skill fallback if SDK loading fails; entries without id have no such fallback. Workflow skills show curated purpose, trigger and boundary summaries. Other skills retain complete purpose descriptions. These are routing metadata, not full skill instructions. All listed skills remain available through their loader. Load referenced resources only as needed.",
    "Match the user's task to a skill's purpose before loading it; check its full trigger conditions before acting. Availability alone is not a request to start a workflow. Start team orchestration, iterative evolution or skill creation only when the user requests that workflow; a general question alone is insufficient. Skill loading does not grant execution permission or override the user's constraints.",
    `<session_sdk_skills>\n${JSON.stringify(skillCatalogEntries(skills))}\n</session_sdk_skills>`,
  ].join("\n");
}
