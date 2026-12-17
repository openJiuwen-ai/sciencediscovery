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

// #2401: the settings pages draw one light panel per group instead of one card
// per row. This pins the shared rules at the source level, so a page can rely
// on them and a refactor cannot quietly bring the per-row cards back.

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("../src/styles/system-settings.css", import.meta.url), "utf8");
const settingsCss = readFileSync(new URL("../src/styles/settings.css", import.meta.url), "utf8");

test("a group's rows share one light panel", () => {
  assert.match(css, /\.settings-group-detail \.settings-section\.is-row-panel > \.settings-row \{[^}]*background: var\(--surface-subtle\)/u,
    "the row surface is the shared token");
  assert.match(css, /\.settings-group-detail \.settings-section\.is-row-panel > \.settings-row \{[^}]*padding: 16px/u,
    "rows keep the 16px inset");
  assert.match(css, /\.settings-group-detail \.settings-section\.is-row-panel > \.settings-row \{[^}]*border: 0/u,
    "no per-row border");
  assert.match(css, /\.settings-group-detail \.settings-section\.is-row-panel > \.settings-row \{[^}]*border-radius: 0/u,
    "rounded only at the group's edges");
});

test("neighbours are separated by a hairline", () => {
  assert.match(css, /\.settings-section\.is-row-panel > \.settings-row \+ \.settings-row \{[^}]*border-top: 1px solid #ededed/u,
    "consecutive rows are divided by 1px #ededed");
});

test("only the group's outer corners are rounded, and a lone row gets all four", () => {
  assert.match(css, /\.settings-section\.is-row-panel > \.settings-row:not\(\.settings-row \+ \.settings-row\) \{[^}]*border-radius: 6px 6px 0 0/u);
  assert.match(css, /\.settings-section\.is-row-panel > \.settings-row:not\(:has\(\+ \.settings-row\)\) \{[^}]*border-radius: 0 0 6px 6px/u);
  assert.match(css, /\.settings-section\.is-row-panel > \.settings-row:not\(\.settings-row \+ \.settings-row\):not\(:has\(\+ \.settings-row\)\) \{[^}]*border-radius: 6px/u);
});

test("groups keep a small gap and rows inside cards keep their own lines", () => {
  assert.match(css, /\.settings-group-detail \.settings-section\.is-row-panel \{[^}]*margin: 0 0 16px/u);
  const panelRule = css.slice(css.indexOf(".settings-group-detail .settings-section.is-row-panel > .settings-row {"));
  assert.ok(panelRule.includes(">"), "the panel rule is direct-child scoped");
  assert.ok(panelRule.includes(".is-row-panel"), "the panel is opt-in per section");
  assert.ok(!panelRule.includes(".proxy-card"), "the proxy card is not re-styled here");
});

test("the runner environment catalog is one panel with hairlines", () => {
  assert.match(settingsCss,
    /\.settings-list:has\(> \.environment-card\) > \.environment-card \{[^}]*background: var\(--surface-subtle\)/u,
    "an environment card lost the shared panel surface");
  assert.match(settingsCss,
    /\.settings-list:has\(> \.environment-card\) > \.environment-card \{[^}]*padding: 16px/u);
  assert.match(settingsCss,
    /\.settings-list:has\(> \.environment-card\) > \.environment-card \{[^}]*border: 0/u);
  assert.match(settingsCss,
    /\.settings-list:has\(> \.environment-card\) > \.environment-card \{[^}]*border-radius: 6px/u);
  assert.match(settingsCss, /\.settings-list:has\(> \.environment-card\) \{[^}]*gap: 0/u,
    "the environment catalog kept its card gaps");
  assert.match(settingsCss,
    /\.settings-list:has\(> \.environment-card\) > \.environment-card \+ \.environment-card \{[^}]*border-top: 1px solid #ededed/u,
    "consecutive environments are not divided by a hairline");
  assert.match(settingsCss,
    /\.settings-list:has\(> \.environment-card\) > \.environment-card:first-child \{[^}]*border-radius: 6px 6px 0 0/u);
  assert.match(settingsCss,
    /\.settings-list:has\(> \.environment-card\) > \.environment-card:last-child \{[^}]*border-radius: 0 0 6px 6px/u);
  assert.match(settingsCss,
    /\.settings-list:has\(> \.environment-card\) > \.environment-card:only-child \{[^}]*border-radius: 6px/u);
});
