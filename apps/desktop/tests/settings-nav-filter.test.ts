// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { filterSettingsGroups, filteredSettingsGroups, settingsGroupMatches } from "../src/views/settings/nav-filter.js";
import { TEXT } from "../src/text.js";

const GROUPS = TEXT.settings.system.groups;
const CATEGORIES = [
  { groups: ["general"], id: "system" as const },
  { groups: ["models", "usage", "skills", "mcp", "specialists", "idea-tree", "memory", "web"], id: "intelligence" as const },
  { groups: ["sandbox-network", "proxies", "remote"], id: "connection" as const },
  { groups: ["timeouts", "quotas", "session-management", "export-history"], id: "workspace" as const },
  // D2 place 9: 关于 is a category of its own at the bottom of the menu.
  { groups: ["about"], id: "about" as const },
];

test("an empty query keeps the whole directory, in the order it already had", () => {
  const all = filterSettingsGroups("", GROUPS, CATEGORIES);
  assert.equal(all.length, 5, "every category survives");
  assert.deepEqual(all.flatMap((category) => category.groups), CATEGORIES.flatMap((category) => category.groups));
  const groups = all.flatMap((category) => category.groups);
  assert.equal(groups.length, 17, "all seventeen pages are reachable");
  assert.equal(new Set(groups).size, 17, "and none is drawn twice");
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
  assert.deepEqual(filterSettingsGroups("没有这一页", GROUPS, CATEGORIES), []);
  assert.deepEqual(filteredSettingsGroups("没有这一页", GROUPS, CATEGORIES), []);
});
