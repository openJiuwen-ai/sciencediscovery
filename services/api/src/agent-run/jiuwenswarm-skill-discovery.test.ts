// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import assert from "node:assert/strict";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { createSkillDiscoveryTool, skillIndexEntry, type DiscoverableSkill } from "./jiuwenswarm-skill-discovery.js";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

test("compact skill indices bound Unicode text without mutating complete metadata", () => {
  const description = "研究".repeat(100) + "。Complete matching instructions remain discoverable.";
  const skill: DiscoverableSkill = { name: "research", description, loader: "skill_tool" };
  assert.equal(Array.from(skillIndexEntry(skill).description).length, 121);
  assert.equal(skill.description, description);
  assert.equal(skillIndexEntry({ ...skill, description: "First sentence. More details." }).description, "First sentence");
});

test("compact indices preserve loader and fallback availability without repeating defaults", () => {
  const catalog: DiscoverableSkill[] = [
    { id: "same", name: "same", description: "Same-name imported skill", loader: "skill_tool" },
    { id: "fallback-id", name: "sdk-alias", description: "Aliased imported skill", loader: "skill_tool" },
    { name: "sdk-only", description: "SDK-only skill", loader: "skill_tool" },
    { id: "fallback", name: "fallback", description: "Failed import", loader: "read_skill" },
  ];
  const before = structuredClone(catalog);
  const index = catalog.map(skillIndexEntry);
  assert.equal(index[0]?.name, undefined);
  assert.equal(index[0]?.loader, undefined);
  const expanded = index.map(entry => ({ ...entry, name: entry.name ?? entry.id, loader: entry.loader ?? "skill_tool" }));
  assert.deepEqual(expanded, catalog);
  assert.deepEqual(catalog, before);
});

test("skill discovery returns complete scoped metadata with exact names or ids and bounded results", async () => {
  const description = "Analyze protein sequences. " + "Additional details. ".repeat(100);
  const catalog: DiscoverableSkill[] = [{ id: "protein", name: "sdk-protein", description, loader: "skill_tool" },
    { id: "fallback", name: "fallback", description: "Analyze protein tables", loader: "read_skill" }];
  const tool = createSkillDiscoveryTool(() => catalog);
  const exact = await tool.execute("exact", { query: "select:protein" });
  assert.deepEqual(exact.details, { skills: [catalog[0]], total: 1, truncated: false });
  const search = await tool.execute("search", { query: "protein", limit: 1 });
  const result = JSON.parse(search.content[0]!.text);
  assert.equal(result.skills.length, 1); assert.equal(result.total, 2); assert.equal(result.truncated, true);
  const absent = await tool.execute("absent", { query: "select:disabled,unselected" });
  assert.deepEqual(absent.details, { skills: [], total: 0, truncated: false });
  assert.equal(catalog[0]?.description, description);
  assert.equal((await tool.execute("bad", { query: " " })).isError, true);
  assert.equal((await tool.execute("large", { query: "protein", limit: 11 })).isError, true);
});
