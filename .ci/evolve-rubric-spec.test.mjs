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

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createTest } from "../test/support/tagged/compat.mjs";

const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"],
});

const rubricSpec = readFileSync(
  new URL("../apps/desktop/e2e-real/evolve-rubric.real.spec.ts", import.meta.url),
  "utf8",
).replaceAll("\r\n", "\n");

test("the evolve-rubric spec waits for the seeded composer before pressing Enter", () => {
  const startClick = rubricSpec.indexOf("await start.click();");
  assert.ok(startClick >= 0, "evolve-rubric must submit the setup dialog with 填入输入框");
  const dialogHidden = rubricSpec.indexOf("await expect(dialog).toBeHidden({ timeout: 60_000 });", startClick);
  assert.ok(dialogHidden > startClick, "evolve-rubric must wait for the setup dialog to close");
  const enter = rubricSpec.indexOf('await area.press("Enter");', dialogHidden);
  assert.ok(enter > dialogHidden, "evolve-rubric must press Enter after the setup dialog closes");

  const between = rubricSpec
    .slice(dialogHidden, enter)
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("//"))
    .join("\n");
  assert.match(
    between,
    /await\s+expect\(area\)\s*\.toHaveValue\(\/钙钛矿太阳能电池\/u\)\s*;/u,
    "the rubric spec must await the seeded task text before pressing Enter",
  );
  assert.match(
    between,
    /await\s+expect\(page\.locator\(["']\.composer-command["']\)\)\.toContainText\(["']\/evolve-design["']\)\s*;/u,
    "the rubric spec must await the /evolve-design composer command before pressing Enter",
  );
  assert.match(
    between,
    /await\s+expect\(page\.locator\(["']\.composer-command["']\)\)\.toContainText\(["']--no-confirm["']\)\s*;/u,
    "the rubric spec must await the --no-confirm composer command before pressing Enter",
  );
});
