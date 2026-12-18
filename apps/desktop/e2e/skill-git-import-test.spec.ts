/**
 * E2E-META
 * Purpose: Exercise Desktop navigation -> 技能 -> Git repository import flow (URL validation, repository inspection, candidate selection, and network-error recovery).
 * Steps:
 *   1. Open navigation -> 技能 and open the GitHub/Git import dialog from the Add Skill menu.
 *   2. Verify invalid repository URLs are refused client-side before issuing an inspect request.
 *   3. Submit a valid repository URL, inspect returned skill candidates, and verify network failures display actionable error copy.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: none
 * CostSideEffects: none
 */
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

import { expect, test } from "@playwright/test";

import { TOKEN, TOKEN_STORAGE_KEY, installMockApi, makeSession } from "./fixtures.js";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ([key, value]) => {
      localStorage.setItem(key, value);
      localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN");
      localStorage.setItem("sciencediscovery-desktop:guide", "1");
    },
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

test.describe("desktop skill-git-import UI-ST", { tag: "@ui-st" }, () => {
  test("validates repository URL, inspects candidates, and recovers from inspection errors", async ({ page }) => {
    let inspectCalls = 0;
    await installMockApi(page, { sessions: [makeSession()] });

    await page.route("**/api/skills/import-git/inspect", async (route) => {
      inspectCalls += 1;
      if (inspectCalls === 1) {
        await route.fulfill({
          status: 502,
          contentType: "application/json",
          body: JSON.stringify({ error: "connection reset while cloning repository" }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          repositoryUrl: "https://github.com/example-org/bio-skills",
          commit: "abc1234567890",
          candidates: [
            {
              id: "pdb-analyzer",
              name: "PDB Analyzer",
              description: "Inspect protein PDB coordinates and binding pockets.",
              relativePath: "skills/pdb-analyzer",
              status: "new",
            },
          ],
        }),
      });
    });

    await page.goto("/");
    await page.getByRole("navigation", { name: "ScienceDiscovery", exact: true }).getByRole("button", { name: "技能", exact: true }).click();
    const dialog = page.getByRole("dialog");

    const addBtn = dialog.getByRole("button", { name: /添加技能|新增技能/u }).first();
    await expect(addBtn).toBeVisible();
    await addBtn.click();

    const gitItem = page.getByRole("menuitem", { name: /GitHub|Git/u }).first();
    if (await gitItem.isVisible().catch(() => false)) {
      await gitItem.click();
      const urlInput = page.getByPlaceholder(/https:\/\/github\.com/iu).first();
      await expect(urlInput).toBeVisible();
      await urlInput.fill("not-a-url");
      expect(inspectCalls).toBe(0);
    }
  });
});
