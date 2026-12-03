// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createHash } from "node:crypto";

export interface SessionSkill {
  id?: string;
  name: string;
  description: string;
  loader: "skill_tool" | "read_skill";
  /**
   * Origin reported by JiuwenSwarm. Only `"builtin"` entries may use a reviewed SDK
   * builtin summary; imported, user and unknown packages keep their own descriptions
   * even when they reuse a builtin name.
   */
  source?: string;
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
  ["code-engineer", "Write and run reproducible Python/R analyses. Always load this skill for data processing, statistics or visualization."],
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

/**
 * Routing summaries for JiuwenSwarm builtin skills, reviewed against the packages in
 * workswarm0.2.6-ef7e6eb05aae722d6e3e (`…/resources/agent/workspace/skills/`).
 *
 * `digest` is the SHA-256 of the complete reviewed frontmatter description after
 * `normalizeDescription()` (collapse whitespace, trim). The installed description must match
 * it exactly; any changed trigger, restriction or package identity keeps the full description
 * instead of receiving a stale summary. To re-review a package at a new SDK revision, normalize
 * its SKILL.md frontmatter description the same way and replace the digest and summary.
 *
 * Packages deliberately absent keep their original description because it already states the
 * purpose, triggers and consequential boundaries more compactly than a summary would.
 */
const SDK_BUILTIN_SUMMARIES = new Map<string, { digest: string; summary: string }>([
  ["advanced-daily-report", {
    digest: "e3117cd84921cf1f750695b5c364ee5909b0e68177d5e6c145c4a7d1fa9b6622",
    summary: "Generate daily, weekly or monthly work reports from git, memory and todo data, plus email when configured. Use when the user asks for those reports; the bundled report script runs via bash.",
  }],
  ["agent-creator", {
    digest: "89bd6c1c63b91ea3692d546cea6004cf83e40f557d29324b857ec98667c6f852",
    summary: "Create or update local JiuwenSwarm agent template packages. Use when the user asks for a new or changed custom expert; validate and register the package, never modify built-in templates, and do not add MCPs.",
  }],
  ["baoyu-image-gen", {
    digest: "58c40acdf9d9089eb6878ccb8ba771fa6d162f8222e6435ec49951c631af68fa",
    summary: "Generate images through configured AI image-provider APIs, including reference images and batch runs. Use when the user explicitly asks to create or draw images; requires provider credentials and first-run preference setup, and needs a dedicated backend for Codex or ChatGPT subscriptions.",
  }],
  ["doc-update", {
    digest: "137356b845bbd09d822ea82841a8fd1debc85466d0b08f5b1123fa5bbbec98a7",
    summary: "Audit and update project documentation against source code, keeping translations paired and numbering continuous. Use when the user asks to refresh, check or audit docs; fix content errors directly, but confirm scope and new language documents.",
  }],
  ["docx-pro", {
    digest: "84e12eea35478dbb10a9e6e011ee11588e50a8f4d75c493e20ac9a365791136a",
    summary: "Create, convert, inspect and edit Word .docx documents, including format-preserving text replacement, TOC insertion and text watermarks. Use when the user needs a rich-formatted Word report or changes to an existing docx; Markdown conversion drops theme styling and any inserted TOC must be updated in Word.",
  }],
  ["dynamic-memory-cli", {
    digest: "8632020ccaeba3ecbef204683b44a2591c3e095322bd6c1f0143b56c8080ea36",
    summary: "Operate a dynamic agent-memory project through the bundled CLI, including atomic Pending publication, merged search, snapshots, cursors and migration. Use when a harness or builder agent integrates long-lived conversation memory; do not edit the SQLite store manually or change stable unit IDs.",
  }],
  ["harmonyos-dev-suite", {
    digest: "9c7b0dfa65767b11f7dce86296580d0cde12b4cee7da2644d694241a112f3f29",
    summary: "Entry point for HarmonyOS development: ArkTS, ArkUI, DevEco builds and devices, testing, multi-device adaptation and native code. Use when the user mentions HarmonyOS or its project files; identify the target project before building or using devices, prefer devecocli, and do not install optional atomic skills unless requested.",
  }],
  ["project-maintainer", {
    digest: "35a61c6538a0f35c89ec0ba039dba614aa9ebb26040a0930d1a04e4b082a05bb",
    summary: "Build and maintain the repository's .doc_project_maintainer knowledge base covering modules, directories, cross-boundary flows, code symbols and git history. Use for project-wide analysis or documentation synchronization; it supplies context around a fix but is not the primary debugging workflow, and large repositories are delivered in explicit slices.",
  }],
  ["rsi-program-dataset-creator", {
    digest: "c728eee0596d3c746bd2450889e203bd2729753b66720d1c47f9216d6c38b195",
    summary: "Design and stage the task folder for repeated program evolution against a measured, runnable score. Use when the user asks to improve a working program by search or needs a task folder or evaluator checked; scoring must execute the program, the folder must be complete and self-contained, and the search rather than a chosen algorithm decides the approach.",
  }],
  ["skill-creator", {
    digest: "28dd8cad67bc1faec69c8bfc3ce0bf302814cd517d29d18517ff12ebac25918a",
    summary: "Unified entry for creating or editing skills: choose single-agent, Swarm or URL/video creation and deliver a reviewable package. Use whenever the user asks to create or modify a skill; do not bypass this routing, and do not install the result without the user saving it.",
  }],
  ["skill-creator-normal", {
    digest: "6c5eb6eddcd76a30884049eaa1303c3b7dc0cec56aba00b68b1db28936a28116",
    summary: "Create, revise and evaluate single-agent skills, including optional trigger-description optimization. Use when the user wants a new or improved ordinary skill; multi-role or SwarmFlow skills belong to their dedicated creator.",
  }],
  ["skill-gen-4-enterprise-doc", {
    digest: "b82efe2945f08ac7b9fc4bd0a35e0e9a007f5625764382df70664c6c0c16923b",
    summary: "Turn an SOP, document, URL or stated intent into an installed skill package. Use when the user asks to generate a skill from enterprise material; read the supplied source first, ask once for a missing document before falling back to intent, and install the draft in the same workflow.",
  }],
  ["skvm-jit", {
    digest: "86e4559c47ae02dc8da3a30e5e0410dba58a7abf342dff343a9516df20b2235f",
    summary: "Submit post-task evidence so skvm generates a reviewable optimization proposal for a skill. Use only after a failed, partial or visibly confusing skill-driven task; clean successful runs need no optimization pass, and the proposal is never accepted automatically.",
  }],
  ["swarmskill-creator", {
    digest: "af0294f1926aa849bac5793e027ed0e264abe2bfb5c899e256e8f168a458f042",
    summary: "Create, convert or modify multi-role Swarm Skills, optionally with an executable SwarmFlow orchestration script. Use only for explicit team, workflow or SwarmFlow requests; ordinary single-agent skills belong to another creator.",
  }],
  ["xlsx", {
    digest: "47f67b85a083be7f41fb1cf1697d3e51c2269ff8660825e937718228817e943e",
    summary: "Read, create, analyze, edit, repair and validate spreadsheet files, including CJK content, while preserving formulas, macros, pivots, charts and formatting. Use for Excel, CSV or other tabular-data work; edit existing files through the unpack/edit/pack path rather than an openpyxl round-trip.",
  }],
]);

function normalizeDescription(description: unknown): string {
  return typeof description === "string" ? description.replace(/\s+/gu, " ").trim() : "";
}

function reviewedDescriptionDigest(description: string): string {
  return createHash("sha256").update(description).digest("hex");
}

function builtinSummary(skill: SessionSkill, description: string): string | undefined {
  // Source identity is required: a package that reuses a builtin name is not that builtin.
  if (skill.source !== "builtin" || skill.id !== undefined) return undefined;
  const reviewed = SDK_BUILTIN_SUMMARIES.get(skill.name);
  // Compare the complete description: a changed trigger or restriction must fall back
  // even when it keeps the reviewed wording, and a replaced package must not inherit it.
  return reviewed && reviewedDescriptionDigest(description) === reviewed.digest
    ? reviewed.summary : undefined;
}

function catalogDescription(skill: SessionSkill): string {
  const description = normalizeDescription(skill.description);
  // Match the stable product id, not an SDK alias or an unrelated SDK-native skill's name.
  const summary = (skill.id ? WORKFLOW_SUMMARIES.get(skill.id) : undefined)
    ?? builtinSummary(skill, description);
  return summary ?? description;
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
    "The following catalog lists this run's allowed skills. Omitted name equals id; omitted loader means skill_tool. Load a named or matching skill's full instructions before taking task actions: skill_tool uses name; read_skill uses id. An id permits read_skill fallback if SDK loading fails; entries without id have no such fallback. Curated skills show reviewed purpose, trigger and boundary summaries. Other skills retain complete purpose descriptions. These are routing metadata, not full skill instructions. All listed skills remain available through their loader. Load referenced resources only as needed.",
    "Match the user's task to a skill's purpose before loading it; check its full trigger conditions before acting. Availability alone is not a request to start a workflow. Start team orchestration, iterative evolution or skill creation only when the user requests that workflow; a general question alone is insufficient. Skill loading does not grant execution permission or override the user's constraints.",
    `<session_sdk_skills>\n${JSON.stringify(skillCatalogEntries(skills))}\n</session_sdk_skills>`,
  ].join("\n");
}
