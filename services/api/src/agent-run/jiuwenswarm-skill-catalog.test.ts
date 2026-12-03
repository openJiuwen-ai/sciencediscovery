// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import assert from "node:assert/strict";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { sessionSkillSection, skillCatalogEntries, type SessionSkill } from "./jiuwenswarm-skill-catalog.js";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

test("unclassified skills retain late triggers and restrictions until a semantic summary exists", () => {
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
    id: "idea-tree-team", name: `skill-${i}`, description: "Unused long background. ".repeat(100), loader: "skill_tool",
  }));
  const entries = skillCatalogEntries(skills);
  assert.deepEqual(entries.map(entry => entry.name), skills.map(skill => skill.name));
  assert.ok(entries.every(entry => entry.description?.endsWith("or explicit requests.")));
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

test("workflow summaries keep explicit triggers even for short packages and SDK aliases", () => {
  const skills: SessionSkill[] = [
    { id: "idea-tree-team", name: "sciencediscovery-idea-tree-team", description: "Long background. ".repeat(100), loader: "skill_tool" },
    { id: "skill-creator", name: "sciencediscovery-skill-creator", description: "Create things. ".repeat(100), loader: "skill_tool" },
    { id: "evidence-extractor", name: "evidence-extractor", description: "Background. ".repeat(100), loader: "skill_tool" },
  ];
  const entries = skillCatalogEntries(skills);
  assert.match(entries[0]?.description ?? "", /Use only for \/idea-tree, \/idea-tree-team or explicit requests/);
  assert.match(entries[1]?.description ?? "", /only when the user explicitly requests/);
  assert.match(entries[2]?.description ?? "", /not search, deduplication, report writing, synthesis or coordination/);
  assert.ok(entries.every(entry => !entry.description?.includes("…")));
  assert.equal(entries[0]?.name, "sciencediscovery-idea-tree-team");
  // Native SDK skills with a matching name do not inherit a product workflow policy.
  const native = skillCatalogEntries([{ name: "idea-tree-team", description: "Native purpose", loader: "skill_tool" }]);
  assert.equal(native[0]?.description, "Native purpose");
});

test("reviewed SDK builtin summaries replace full descriptions only for builtin source", () => {
  // Descriptions follow the reviewed workswarm0.2.6 packages; the long tail is what the summary should remove.
  const xlsx = "Open, create, read, analyze, edit, repair, or validate spreadsheet files. " + "Detailed workflow background. ".repeat(40);
  const huawei = "引导用户完成华为云 MaaS 服务购买和 API 配置。 " + "Detailed setup background. ".repeat(40);
  const skills: SessionSkill[] = [
    { name: "xlsx", description: xlsx, loader: "skill_tool", source: "builtin" },
    // Default-disabled packages can be enabled explicitly later, so they are summarized too.
    { name: "huawei-cloud-maas-setup", description: huawei, loader: "skill_tool", source: "builtin" },
    { name: "project-maintainer", description: "Custom unrelated helper. ".repeat(40), loader: "skill_tool", source: "local" },
  ];
  const before = structuredClone(skills);
  const entries = skillCatalogEntries(skills);
  assert.match(entries[0]?.description ?? "", /unpack\/edit\/pack.*openpyxl round-trip/);
  assert.match(entries[1]?.description ?? "", /user performs login, recharge, real-name verification/);
  assert.doesNotMatch(entries[0]?.description ?? "", /Detailed workflow background/);
  // A custom package reusing a builtin name keeps its own description.
  assert.equal(entries[2]?.description, "Custom unrelated helper. ".repeat(40).trim());
  assert.ok(entries.every(entry => !("source" in entry)));
  assert.deepEqual(skills, before);
});

test("builtin metadata that no longer matches the reviewed package keeps its full description", () => {
  // Same name, but a changed or user-replaced description: applying the SDK summary would misroute it.
  const description = "A user-replaced skill that manages local build caches. " + "Unrelated detail. ".repeat(40);
  const entries = skillCatalogEntries([
    { name: "xlsx", description, loader: "skill_tool", source: "builtin" },
    { name: "pdf-extraction", description: "Scanned PDF helper", loader: "skill_tool" },
    { name: "docx-pro", description: " \n ", loader: "skill_tool", source: "builtin" },
  ]);
  assert.equal(entries[0]?.description, description.trim());
  assert.equal(entries[1]?.description, "Scanned PDF helper");
  assert.equal(entries[2]?.description, undefined);
  assert.doesNotMatch(entries[0]?.description ?? "", /unpack\/edit\/pack/);
});
