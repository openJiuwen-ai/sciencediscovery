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

// Regression guard for the collapsed settings-directory toggle position:
// 1. `.settings-main-fold` keeps the same vertical offset from the panel top as
//    the expanded toggle inside `.settings-nav-head` (taking `.settings-main`'s
//    top margin into account).
// 2. When the directory is folded away, the detail pane reserves enough
//    inline-start padding so `.settings-main-fold` never overlaps the page title
//    or subtitle on narrower viewports, while capability pages without
//    `.settings-main-fold` keep their centered 1400px / 24px inset.

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

function readCss(name: string): string {
  return readFileSync(new URL(`../src/styles/${name}`, import.meta.url), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "");
}

function firstPx(ruleBody: string, property: string): number {
  const match = new RegExp(`${property}\\s*:\\s*([0-9.]+)px`, "u").exec(ruleBody);
  assert.ok(match, `expected ${property} in px inside:\n${ruleBody}`);
  return Number(match[1]);
}

function extractRule(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, "u").exec(css);
  assert.ok(match, `expected rule for selector ${selector}`);
  return match[1]!;
}

test("collapsed settings toggle aligns vertically with the expanded nav-head toggle", () => {
  const settingsCss = readCss("system-settings.css");
  const designCss = readCss("design.css");

  const navHead = extractRule(settingsCss, ".settings-nav-head");
  const mainInDesign = extractRule(designCss, ".settings-main");
  const mainFold = extractRule(settingsCss, ".settings-main-fold");

  // `.settings-nav-head` sits at the top of `.settings-group-nav` (y = 0 in `.config-panel`)
  // and its 28px toggle is taller than the 15px heading, so the toggle's top equals
  // `.settings-nav-head`'s padding-top.
  const navHeadPaddingTop = firstPx(navHead, "padding");
  // `.settings-main` sits inside `.config-panel` with a vertical margin from `design.css`.
  const mainMarginTop = firstPx(mainInDesign, "margin");
  const foldTop = firstPx(mainFold, "top");

  assert.equal(
    mainMarginTop + foldTop,
    navHeadPaddingTop,
    `collapsed toggle y (${mainMarginTop} + ${foldTop}) must equal expanded toggle y (${navHeadPaddingTop})`,
  );
});

test("collapsed settings detail clears the fixed toggle button on narrow and wide viewports", () => {
  const settingsCss = readCss("system-settings.css");
  const designCss = readCss("design.css");

  const mainFold = extractRule(settingsCss, ".settings-main-fold");
  const foldLeft = firstPx(mainFold, "left");
  const toggleRule = extractRule(designCss, ".side-toggle.icon-btn,\n.bar-icon-button,\n.panel-icon-button");
  const toggleWidth = firstPx(toggleRule, "width");
  const toggleRightEdge = foldLeft + toggleWidth;

  // Desktop / standard width: collapsed detail with `.settings-main-fold` keeps at least
  // a 12px gap past the toggle's right edge while still centering at 1400px on wide screens.
  const desktopMatch = /\.config-panel\.is-nav-collapsed \.settings-main:has\(> \.settings-main-fold\) \.settings-group-detail\s*\{[^}]*padding-inline-start:\s*max\(([0-9.]+)px,\s*calc\(\(100% - 1400px\) \/ 2\)\)/u.exec(settingsCss);
  assert.ok(desktopMatch, "expected collapsed detail rule reserving left inset for .settings-main-fold");
  const desktopMinInset = Number(desktopMatch[1]);
  assert.ok(
    desktopMinInset >= toggleRightEdge + 12,
    `desktop min padding-inline-start (${desktopMinInset}px) must clear toggle right edge (${toggleRightEdge}px) by at least 12px`,
  );

  // Narrow media query (`<= 820px`) must preserve the same clearance.
  const narrowBlock = /@media \(max-width: 820px\)\s*\{[^}]*\.config-panel\.is-nav-collapsed[\s\S]*?\n\}/u.exec(settingsCss);
  assert.ok(narrowBlock, "expected @media (max-width: 820px) collapsed block");
  const narrowMatch = /\.config-panel\.is-nav-collapsed \.settings-main:has\(> \.settings-main-fold\) \.settings-group-detail\s*\{[^}]*padding-inline-start:\s*([0-9.]+)px/u.exec(narrowBlock[0]);
  assert.ok(narrowMatch, "expected narrow-viewport rule reserving left inset for .settings-main-fold");
  const narrowInset = Number(narrowMatch[1]);
  assert.ok(
    narrowInset >= toggleRightEdge + 12,
    `narrow padding-inline-start (${narrowInset}px) must clear toggle right edge (${toggleRightEdge}px) by at least 12px`,
  );
});
