// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import assert from "node:assert/strict";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { sessionSkillSection, skillCatalogEntries, type SessionSkill } from "./jiuwenswarm-skill-catalog.js";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

test("skill catalogs retain complete descriptions including later trigger conditions", () => {
  const description = "Analyze scientific data. " + "Workflow background. ".repeat(20) + "Use only for explicitly requested sequence analysis.";
  const skill: SessionSkill = { name: "research", description, loader: "skill_tool" };
  assert.equal(skillCatalogEntries([skill])[0]?.description, description);
  const section = sessionSkillSection([skill]);
  assert.ok(section.includes(description));
  assert.match(section, /Load a matching skill's instructions directly/);
  assert.doesNotMatch(section, /discover_skills/);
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

test("description budget never removes a skill or changes how it is loaded", () => {
  const skills: SessionSkill[] = [
    { id: "long", name: "long-alias", description: "Long instructions. ".repeat(10), loader: "skill_tool" },
    { name: "short", description: "研究😀", loader: "skill_tool" },
    { id: "fallback", name: "fallback", description: "Use for data tables.", loader: "read_skill" },
  ];
  const before = structuredClone(skills);
  const entries = skillCatalogEntries(skills, 3);
  assert.equal(entries.length, skills.length);
  assert.equal(entries[0]?.description, undefined);
  assert.equal(entries[1]?.description, "研究😀");
  assert.equal(entries[2]?.description, undefined);
  assert.deepEqual(entries, [
    { id: "long", name: "long-alias" }, { name: "short", description: "研究😀" }, { id: "fallback", loader: "read_skill" },
  ]);
  assert.deepEqual(skills, before);
  assert.deepEqual(skillCatalogEntries(skills, 0), entries.map(({ description: _description, ...entry }) => entry));
});

test("large catalogs bound descriptions while keeping all available names", () => {
  const skills: SessionSkill[] = Array.from({ length: 40 }, (_, i) => ({
    name: `skill-${i}`, description: "研究".repeat(500), loader: "skill_tool",
  }));
  const entries = skillCatalogEntries(skills);
  assert.deepEqual(entries.map(entry => entry.name), skills.map(skill => skill.name));
  assert.equal(entries.reduce((sum, entry) => sum + Array.from(entry.description ?? "").length, 0), 12_000);
  assert.ok(entries.filter(entry => entry.description === undefined).length > 0);
  assert.deepEqual(skillCatalogEntries(skills), entries);
});

test("empty skill catalogs add no prompt section", () => {
  assert.equal(sessionSkillSection([]), "");
});
