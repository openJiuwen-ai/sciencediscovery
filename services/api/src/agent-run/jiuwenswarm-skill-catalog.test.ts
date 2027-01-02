// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import assert from "node:assert/strict";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { sessionSkillSection, skillCatalogEntries, type SessionSkill } from "./jiuwenswarm-skill-catalog.js";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

test("unreviewed skills retain late triggers and restrictions", () => {
  const description = "Analyze scientific data. " + "Workflow background. ".repeat(20) + "Use only for explicitly requested sequence analysis.";
  const skill: SessionSkill = { name: "research", description, loader: "skill_tool" };
  assert.equal(skillCatalogEntries([skill])[0]?.description, description);
  assert.equal(skill.description, description);
  const section = sessionSkillSection([skill]);
  assert.ok(section.includes(description));
  assert.match(section, /Load a named or matching skill's full instructions before taking task actions/);
  assert.doesNotMatch(section, /discover_skills|may be truncated/);
  assert.match(section, /Availability alone is not a request to start a workflow/);
});

test("skill catalog metadata preserves aliases, fallback availability and loader defaults", () => {
  const skills: SessionSkill[] = [
    { id: "same", name: "same", description: "Same-name imported skill", loader: "skill_tool" },
    { id: "fallback-id", name: "sdk-alias", description: "Aliased imported skill", loader: "skill_tool" },
    { name: "sdk-only", description: "SDK-only skill", loader: "skill_tool" },
    { id: "fallback", name: "fallback", description: "Failed import", loader: "read_skill" },
  ];
  const before = structuredClone(skills);
  const entries = skillCatalogEntries(skills);
  assert.equal(entries[0]?.name, undefined);
  assert.equal(entries[0]?.loader, undefined);
  assert.deepEqual(entries.map(entry => ({ ...entry, name: entry.name ?? entry.id, loader: entry.loader ?? "skill_tool" })), skills);
  assert.deepEqual(skills, before);
});

test("large catalogs retain complete routing information without budget truncation", () => {
  const skills: SessionSkill[] = Array.from({ length: 200 }, (_, i) => ({
    id: "idea-tree-team", name: `skill-${i}`, description: "Long background. ".repeat(100) + "Use only for explicit requests.", loader: "skill_tool",
  }));
  const entries = skillCatalogEntries(skills);
  assert.deepEqual(entries.map(entry => entry.name), skills.map(skill => skill.name));
  assert.deepEqual(entries.map(entry => entry.description), skills.map(skill => skill.description));
  assert.ok(entries.every(entry => !entry.description?.includes("…")));
  assert.deepEqual(skillCatalogEntries(skills), entries);
});

test("empty skill catalogs add no prompt section", () => {
  assert.equal(sessionSkillSection([]), "");
});

test("short descriptions normalize whitespace and empty descriptions stay absent", () => {
  const skills: SessionSkill[] = [
    { name: "short", description: "  Analyze\n data.  ", loader: "skill_tool" },
    { name: "empty", description: " \n ", loader: "skill_tool" },
  ];
  assert.deepEqual(skillCatalogEntries(skills), [
    { name: "short", description: "Analyze data." }, { name: "empty" },
  ]);
});

test("common research skills retain full purpose descriptions without modifying their source", () => {
  const description = "Research scientific questions. " + "Use for cited scientific reports. ".repeat(5);
  const skills: SessionSkill[] = [
    { id: "life-science-evidence-brief", name: "sdk-alias", description, loader: "skill_tool" },
    { name: "custom", description, loader: "skill_tool" },
  ];
  const before = structuredClone(skills);
  assert.ok(skillCatalogEntries(skills).every(entry => entry.description === description.trim()));
  assert.deepEqual(skills, before);
});

test("product skills use updated source descriptions regardless of known ids and SDK aliases", () => {
  const skills: SessionSkill[] = [
    { id: "idea-tree-team", name: "sciencediscovery-idea-tree-team", description: "Prepare Idea Tree research only on explicit request.", loader: "skill_tool", source: "sciencediscovery" },
    { id: "skill-creator", name: "sciencediscovery-skill-creator", description: "Draft skills only when requested.", loader: "skill_tool", source: "sciencediscovery" },
    { id: "evidence-extractor", name: "evidence-extractor", description: "Extract evidence from supplied sources; never search.", loader: "read_skill", source: "sciencediscovery" },
  ];
  const before = structuredClone(skills);
  const entries = skillCatalogEntries(skills);
  assert.deepEqual(entries.map(entry => entry.description), skills.map(skill => skill.description));
  assert.equal(entries[0]?.name, "sciencediscovery-idea-tree-team");
  const updated = skills.map(skill => ({ ...skill, description: `${skill.description} New restriction after editing.` }));
  assert.deepEqual(skillCatalogEntries(updated).map(entry => entry.description), updated.map(skill => skill.description));
  assert.ok(sessionSkillSection(updated).includes("New restriction after editing."));
  assert.deepEqual(skills, before);
  // SDK-native skills with a matching product name keep their own descriptions too.
  const native = skillCatalogEntries([{ name: "idea-tree-team", description: "Native purpose", loader: "skill_tool" }]);
  assert.equal(native[0]?.description, "Native purpose");
});

// Exact frontmatter descriptions from the reviewed workswarm0.2.6 packages.
const DOC_UPDATE_DESCRIPTION = "以源码为唯一事实来源，系统性核对并更新项目文档，确保内容与实现一致、多语言文档 1:1 对齐、结构完整。";
const DAILY_REPORT_DESCRIPTION = "进阶版日报生成器，支持多数据源采集、工作分析、趋势对比、周报月报聚合";
const DELAYED_RESTART_DESCRIPTION = "安排延迟重启本 Agent 所在的服务（JiuwenSwarm app）。执行后当前 Agent 进程会被终止并重新启动，当前会话会断开。用于用户要求重启、配置更新需生效、或服务异常需重载时。使用 bash 调用脚本。";

test("reviewed SDK builtin summaries replace full descriptions only for an exact builtin match", () => {
  const skills: SessionSkill[] = [
    { name: "doc-update", description: DOC_UPDATE_DESCRIPTION, loader: "skill_tool", source: "builtin" },
    // Default-disabled packages can be enabled explicitly later, so they are summarized too.
    { name: "advanced-daily-report", description: DAILY_REPORT_DESCRIPTION, loader: "skill_tool", source: "builtin" },
    // A compact original that already carries its triggers and boundaries stays intact.
    { name: "delayed-restart-app", description: DELAYED_RESTART_DESCRIPTION, loader: "skill_tool", source: "builtin" },
    { name: "project-maintainer", description: "Custom unrelated helper. ".repeat(40), loader: "skill_tool", source: "local" },
    { id: "doc-update", name: "doc-update", description: DOC_UPDATE_DESCRIPTION, loader: "skill_tool", source: "sciencediscovery" },
  ];
  const before = structuredClone(skills);
  const entries = skillCatalogEntries(skills);
  assert.match(entries[0]?.description ?? "", /refresh, check or audit docs/);
  assert.match(entries[1]?.description ?? "", /plus email when configured/);
  assert.equal(entries[2]?.description, DELAYED_RESTART_DESCRIPTION);
  // A custom package reusing a builtin name keeps its own description.
  assert.equal(entries[3]?.description, "Custom unrelated helper. ".repeat(40).trim());
  assert.equal(entries[4]?.description, DOC_UPDATE_DESCRIPTION);
  assert.ok(entries.every(entry => !("source" in entry)));
  assert.deepEqual(skills, before);
});

test("builtin metadata that keeps reviewed wording but changes a restriction keeps its full description", () => {
  // The opening wording is unchanged, but the added restriction makes the reviewed summary stale.
  const changed = `${DOC_UPDATE_DESCRIPTION} 不要更新生成目录中的文件。`;
  const entries = skillCatalogEntries([
    { name: "doc-update", description: changed, loader: "skill_tool", source: "builtin" },
    { name: "xlsx", description: "A user-replaced skill that manages local build caches.", loader: "skill_tool", source: "builtin" },
    { name: "brand-new-builtin", description: "A future builtin without a reviewed summary.", loader: "skill_tool", source: "builtin" },
    { name: "pdf-extraction", description: "Scanned PDF helper", loader: "skill_tool" },
    { name: "docx-pro", description: " \n ", loader: "skill_tool", source: "builtin" },
  ]);
  assert.equal(entries[0]?.description, changed);
  assert.equal(entries[1]?.description, "A user-replaced skill that manages local build caches.");
  assert.equal(entries[2]?.description, "A future builtin without a reviewed summary.");
  assert.equal(entries[3]?.description, "Scanned PDF helper");
  assert.equal(entries[4]?.description, undefined);
  assert.doesNotMatch(entries[0]?.description ?? "", /refresh, check or audit docs/);
});
