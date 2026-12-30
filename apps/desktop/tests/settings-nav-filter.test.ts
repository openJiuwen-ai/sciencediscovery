// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { filterSettingsGroups, filteredSettingsGroups, settingsGroupMatches } from "../src/views/settings/nav-filter.js";
import { TEXT } from "../src/text.js";

const GROUPS = TEXT.settings.system.groups;
// The menu as the dialog draws it (see CATEGORIES in SystemSettingsDialog.tsx).
// The search is tested against this shape, not against the dictionary: three
// pages of the dictionary (skills, mcp, specialists) live in the primary
// navigation and are not in this menu.
const CATEGORIES = [
  { groups: ["general"], id: "system" as const },
  { groups: ["models", "usage", "idea-tree", "memory", "web"], id: "intelligence" as const },
  { groups: ["sandbox-network", "github-access", "proxies", "remote"], id: "connection" as const },
  { groups: ["timeouts", "quotas", "session-management", "export-history"], id: "workspace" as const },
  // 关于 is the page a reader opens once, so it stands last, on its own.
  { groups: ["about"], id: "about" as const },
];
const PAGES = CATEGORIES.flatMap((category) => category.groups);

test("an empty query keeps the whole directory, in the order it already had", () => {
  const all = filterSettingsGroups("", GROUPS, CATEGORIES);
  assert.equal(all.length, 5, "every category survives");
  assert.deepEqual(all.flatMap((category) => category.groups), PAGES);
  const groups = all.flatMap((category) => category.groups);
  assert.equal(groups.length, PAGES.length, "all the menu's pages are reachable");
  assert.equal(new Set(groups).size, PAGES.length, "and none is drawn twice");
  // 关于 is last: it is the page a reader opens once, not one they work in.
  assert.equal(all.at(-1)?.id, "about");
  assert.deepEqual(all.at(-1)?.groups, ["about"]);
});

test("a query keeps matching pages, their category, and drops the rest", () => {
  const hit = filterSettingsGroups("超时", GROUPS, CATEGORIES);
  assert.equal(hit.length, 1, "one category holds the match");
  assert.equal(hit[0]!.id, "workspace");
  assert.deepEqual(hit[0]!.groups, ["timeouts"], "only 超时 is kept");
  assert.deepEqual(filteredSettingsGroups("超时", GROUPS, CATEGORIES), ["timeouts"]);
});

test("the description matches as well as the label, and case is ignored", () => {
  // 沙箱网络's label does not say "run_shell"; its description does.
  assert.equal(settingsGroupMatches("run_shell", GROUPS["sandbox-network"]), true);
  assert.equal(settingsGroupMatches("MCP", GROUPS.mcp), true, "a label match is case-insensitive");
  assert.equal(settingsGroupMatches("模型", GROUPS.models), true, "the Chinese label still matches");
});

test("a query nothing matches keeps no category at all", () => {
  assert.deepEqual(filteredSettingsGroups("Hyperbot", GROUPS, CATEGORIES), [], "the removed page is not searchable");
  assert.deepEqual(filterSettingsGroups("没有这一页", GROUPS, CATEGORIES), []);
  assert.deepEqual(filteredSettingsGroups("没有这一页", GROUPS, CATEGORIES), []);
});

test("D4: the 关于 page is found by its name only, since its entry has no sentence", () => {
  // The entry used to carry a description naming the build commit and build
  // time, which the search matched. Design D4 removed both the sentence and
  // what it described, so those words no longer find the page — while its
  // name still does.
  assert.equal(GROUPS.about.description, "");
  assert.deepEqual(filteredSettingsGroups("关于", GROUPS, CATEGORIES), ["about"]);
  assert.deepEqual(filteredSettingsGroups("构建提交", GROUPS, CATEGORIES), [],
    "the words of the removed build details still find the 关于 page");
  // Every other page still carries its sentence, so the search over them is
  // unchanged: 关于 is the one page of the dictionary without one.
  const withSentence = Object.values(GROUPS).filter((group) => group.description !== "").length;
  assert.equal(withSentence, Object.keys(GROUPS).length - 1, "a page other than 关于 lost its sentence");
});
