// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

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

/**
 * Routing summaries for JiuwenSwarm builtin skills, reviewed against the packages in
 * workswarm0.2.6-ef7e6eb05aae722d6e3e (`…/resources/agent/workspace/skills/`). Re-review
 * a package when its SKILL.md changes; `anchor` is a phrase from the reviewed SDK
 * description, and a builtin whose current description no longer contains it keeps its
 * full description instead of receiving a stale summary.
 *
 * Default-disabled packages are included on purpose: enabling one later should not
 * reintroduce an unbudgeted full description.
 */
const SDK_BUILTIN_SUMMARIES = new Map<string, { anchor: string; summary: string }>([
  ["advanced-daily-report", {
    anchor: "进阶版日报生成器",
    summary: "Draft daily, weekly or monthly work reports from git, email, memory and todo data. Use only when the user requests those reports; requires the configured repository and email credentials, and runs the report script via bash.",
  }],
  ["agent-creator", {
    anchor: "agent 模板包的创建与更新器",
    summary: "Create or update local JiuwenSwarm agent template packages. Use when the user asks for a new or changed custom expert; validate and register the package, never modify built-in templates, and do not add MCPs.",
  }],
  ["akg-agents", {
    anchor: "AKG 算子任务",
    summary: "Execute AKG operator tasks: prepare the fixed AKG repository and environment, then generate and validate backend code. Use for writing, modifying or verifying AKG operators; requires the user's ~/.akg/settings.json and runs the kernelgen workflow in the foreground; not general code generation.",
  }],
  ["ascend-moe-optimizer-auto-trace", {
    anchor: "MoeTracing",
    summary: "Add Ascend operator profiling with TRACE_POINT/MoeTracing and connect the build, sample and trace-collection chain to produce Chrome traces. Use for explicit operator instrumentation or profiling in an Ascend/CANN project; does not change operator business logic and must complete the full chain rather than only inserting markers.",
  }],
  ["ascend-moe-optimizer-trace-analyzer", {
    anchor: "Chrome/Perfetto",
    summary: "Analyze a supplied Chrome/Perfetto trace.json into phase, core-group, overlap and bubble reports with deterministic diagnosis. Use for Ascend operator performance investigation; requires a trace file, and the default phase map covers UMDK FusedDeepMoe traces only until a replacement mapping is supplied.",
  }],
  ["baoyu-image-gen", {
    anchor: "AI image generation",
    summary: "Generate images through configured AI image-provider APIs, including reference images and batch runs. Use when the user explicitly asks to create or draw images; requires provider credentials and first-run preference setup, and needs a dedicated backend for Codex or ChatGPT subscriptions.",
  }],
  ["cross-channel-history-retrieval", {
    anchor: "跨会话检索聊天原文",
    summary: "Search prior chat history across sessions when memory cannot answer questions about past conversations. Use for retrospective questions about earlier events, dates or people; requires local session history and mcp_exec_command, and reports the searched scope when nothing matches.",
  }],
  ["deepep-to-cam-converter", {
    anchor: "CAM算子",
    summary: "Convert DeepEP MoE code in place from CUDA/NCCL to Ascend CAM operators. Use when the user asks to migrate code that imports deep_ep to NPU; verify actual runtime parameters and require the user to choose the A2/A3 operator mode and how unsupported features are handled.",
  }],
  ["delayed-restart-app", {
    anchor: "延迟重启",
    summary: "Restart the JiuwenSwarm app that hosts the current agent. Use only when the user explicitly asks to restart the service after a configuration change or a fault; it terminates the agent process and disconnects the session.",
  }],
  ["doc-update", {
    anchor: "以源码为唯一事实来源",
    summary: "Audit and update project documentation using source code as the authority, keeping translations paired and section numbering continuous. Use when the user asks to refresh or audit project docs; content errors are fixed directly, while scope and new language documents need user confirmation.",
  }],
  ["docx-pro", {
    anchor: "Professional Word (.docx)",
    summary: "Create, convert, inspect and edit Word .docx documents, including format-preserving text replacement, TOC insertion and text watermarks. Use when the user needs a rich-formatted Word report or changes to an existing docx; Markdown conversion drops theme styling and any inserted TOC must be updated in Word.",
  }],
  ["dynamic-memory-cli", {
    anchor: "UT-backed agent memory",
    summary: "Operate a dynamic agent-memory project through the bundled CLI, including atomic Pending publication, merged search, snapshots, cursors and migration. Use when a harness or builder agent integrates long-lived conversation memory; do not edit the SQLite store manually or change stable unit IDs.",
  }],
  ["financial-document-parser", {
    anchor: "invoices, receipts, bank statements",
    summary: "Parse invoices, receipts and bank statements into structured totals, line items and expense categories. Use when the user supplies financial PDFs, images or statements to analyze; amounts must stay exact and parsed account data is redacted.",
  }],
  ["gitcode-api", {
    anchor: "gitcode-api 命令行",
    summary: "Query GitCode repositories, issues, pull requests, files, users and search results through the gitcode-api CLI. Use for GitCode data lookups or repository change summaries; requires GITCODE_ACCESS_TOKEN, and it does not perform the wider development workflow.",
  }],
  ["harmonyos-dev-suite", {
    anchor: "Unified HarmonyOS development entry skill",
    summary: "Entry point for HarmonyOS development: ArkTS, ArkUI, DevEco builds and devices, testing, multi-device adaptation and native code. Use when the user mentions HarmonyOS or its project files; identify the target project before building or using devices, prefer devecocli, and do not install optional atomic skills unless requested.",
  }],
  ["huawei-cloud-maas-setup", {
    anchor: "华为云 MaaS",
    summary: "Guide Huawei Cloud MaaS subscription and API configuration with browser-automation scripts. Use for first-time MaaS setup or API credential configuration; the user performs login, recharge, real-name verification and model selection, and writes only additive configuration that takes effect after a restart.",
  }],
  ["llm-wiki", {
    anchor: "persistent knowledge base (LLM Wiki)",
    summary: "Maintain a persistent local knowledge base from ingested PDFs, Markdown and text files, including queries and link linting. Use when the user adds to or asks from their own wiki; raw sources stay immutable and only compiled wiki pages are edited.",
  }],
  ["local-doc-ocr", {
    anchor: "本地离线 OCR",
    summary: "Extract text from scanned PDFs and images with a local offline OCR engine, or optionally by multimodal page reading for tables, handwriting and seals. Use when normal PDF text extraction returns nothing or the user asks to OCR a scan; the offline path keeps data on the machine, while multimodal privacy depends on the runtime, and sensitive material should not be sent out.",
  }],
  ["openJiuwen-DeepSearch", {
    anchor: "知识增强型深度检索",
    summary: "Run a multi-agent deep-research workflow that plans queries, collects information and writes a Markdown, Word or HTML report. Use when the user asks for a deep research report; requires the skill's own Python environment and a user-created .env, runs as a background process for about 15 minutes, and never accepts API keys from chat.",
  }],
  ["pdf-extraction", {
    anchor: "pdfplumber",
    summary: "Extract text, tables and metadata from native-text PDFs with pdfplumber. Use when the user supplies a PDF to read, inspect or convert; scanned image PDFs need OCR first, and this skill does not edit PDFs.",
  }],
  ["plugin-creator", {
    anchor: "Plugin 插件包的创建与更新器",
    summary: "Create or update local JiuwenSwarm plugin packages with skills, tools or rails. Use when the user explicitly asks for a new plugin or capability pack; work only under the local plugin tree, never modify built-ins, validate before registering, and include at least one real component.",
  }],
  ["ppt-creation", {
    anchor: "创建、读取、解析、提取、编辑",
    summary: "Create, read or edit PowerPoint decks using the bundled template, evidence plan and visual QA. Use when the user asks for a presentation or deck revision; record evidence sources, never fabricate facts or citations, and preserve an existing user template.",
  }],
  ["pptx-generator", {
    anchor: "Generate, edit, and read PowerPoint presentations",
    summary: "Generate, edit or read PowerPoint presentations with PptxGenJS and XML workflows. Use for generic PPTX creation, editing or text extraction, especially when the richer ppt-creation skill is unavailable.",
  }],
  ["project-maintainer", {
    anchor: "project-maintenance docs",
    summary: "Build and maintain the repository's .doc_project_maintainer knowledge base covering modules, directories, cross-boundary flows, code symbols and git history. Use for project-wide analysis or documentation synchronization; it supplies context around a fix but is not the primary debugging workflow, and large repositories are delivered in explicit slices.",
  }],
  ["rsi-program-dataset-creator", {
    anchor: "program evolution",
    summary: "Design and stage the task folder for repeated program evolution against a measured, runnable score. Use when the user asks to improve a working program by search or needs a task folder or evaluator checked; scoring must execute the program, the folder must be complete and self-contained, and the search rather than a chosen algorithm decides the approach.",
  }],
  ["skill-creator", {
    anchor: "Unified entry point for all Skill creators",
    summary: "Unified entry for creating or editing skills: choose single-agent, Swarm or URL/video creation and deliver a reviewable package. Use whenever the user asks to create or modify a skill; do not bypass this routing, and do not install the result without the user saving it.",
  }],
  ["skill-creator-normal", {
    anchor: "single-agent skills",
    summary: "Create, revise and evaluate single-agent skills, including optional trigger-description optimization. Use when the user wants a new or improved ordinary skill; multi-role or SwarmFlow skills belong to their dedicated creator.",
  }],
  ["skill-gen-4-enterprise-doc", {
    anchor: "Turn SOPs, URLs, or stated intent into an installed skill package",
    summary: "Turn an SOP, document, URL or stated intent into an installed skill package. Use when the user asks to generate a skill from enterprise material; read the supplied source first, ask once for a missing document before falling back to intent, and install the draft in the same workflow.",
  }],
  ["skill-omni-creation", {
    anchor: "从这个链接/URL生成skill",
    summary: "Build a skill from a URL, web page or video by scraping content, downloading images or extracting frames, then writing the skill files and any verified scripts. Use when the user asks to make a skill from a link or video; requires its Python, Playwright, ffmpeg and yt-dlp tooling, and does not cover image- or audio-only sources.",
  }],
  ["skvm-general", {
    anchor: "Drive the skvm CLI",
    summary: "Drive the skvm CLI to profile models, AOT-compile skills, run a skill task, benchmark variants and review proposals. Use when the user asks for skvm profiling, compilation, benchmarking or proposal inspection; requires the skvm binary and LLM API keys for model-calling commands, and never accepts a proposal without an explicit deploy request.",
  }],
  ["skvm-jit", {
    anchor: "jit-optimize",
    summary: "Submit post-task evidence so skvm generates a reviewable optimization proposal for a skill. Use only after a failed, partial or visibly confusing skill-driven task; clean successful runs need no optimization pass, and the proposal is never accepted automatically.",
  }],
  ["swarmskill-creator", {
    anchor: "Creates, converts, or modifies Swarm Skills",
    summary: "Create, convert or modify multi-role Swarm Skills, optionally with an executable SwarmFlow orchestration script. Use only for explicit team, workflow or SwarmFlow requests; ordinary single-agent skills belong to another creator.",
  }],
  ["xlsx", {
    anchor: "Open, create, read, analyze, edit, repair, or validate spreadsheet files",
    summary: "Read, create, analyze, edit, repair and validate spreadsheet files, including CJK content, while preserving formulas, macros, pivots, charts and formatting. Use for Excel, CSV or other tabular-data work; edit existing files through the unpack/edit/pack path rather than an openpyxl round-trip.",
  }],
]);

function normalizeDescription(description: unknown): string {
  return typeof description === "string" ? description.replace(/\s+/gu, " ").trim() : "";
}

function builtinSummary(skill: SessionSkill, description: string): string | undefined {
  // Source identity is required: a package that reuses a builtin name is not that builtin.
  if (skill.source !== "builtin" || skill.id !== undefined) return undefined;
  const reviewed = SDK_BUILTIN_SUMMARIES.get(skill.name);
  // A changed or replaced package keeps its full description instead of a stale summary.
  return reviewed && description.toLowerCase().includes(reviewed.anchor.toLowerCase())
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
