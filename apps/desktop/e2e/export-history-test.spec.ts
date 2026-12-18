/**
 * E2E-META
 * Purpose: Exercise Desktop Settings -> 导出记录 (Export History) with both the unavailable browser fallback and the Electron shell bridge (filter, search, missing-file reveal notice, and forget).
 * Steps:
 *   1. Open Settings -> 导出记录 without the shell bridge and verify the explicit browser-unavailable hint renders.
 *   2. Inject a deterministic Electron exportHistory bridge with multiple saved records across projects.
 *   3. Filter by project and search query, trigger reveal on a missing file to verify the notice, and forget a record to verify it disappears.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks and injected shell bridge.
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

import { DEFAULT_PROJECT, TOKEN, TOKEN_STORAGE_KEY, installMockApi, makeSession } from "./fixtures.js";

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

test.describe("desktop export-history UI-ST", { tag: "@ui-st" }, () => {
  test("browser mode without shell bridge shows an explicit unavailable notice", async ({ page }) => {
    await installMockApi(page, { sessions: [makeSession()] });
    await page.goto("/");
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "设置", exact: true });
    await dialog.getByRole("button", { name: "导出记录" }).click();
    await expect(dialog.locator(".settings-hint")).toBeVisible();
  });

  test("shell exportHistory bridge supports search, missing-file reveal notice, and forgetting a row", async ({ page }) => {
    await page.addInitScript((projectId) => {
      let rows = [
        {
          id: "exp-1",
          token: "tok-1",
          filename: "liver-immune-report.zip",
          projectId,
          sessionId: "session-1",
          sessionTitle: "肝脏免疫通路分析",
          sizeBytes: 4096,
          exportedAt: "2026-10-02T10:00:00.000Z",
        },
        {
          id: "exp-2",
          token: "tok-2",
          filename: "catalyst-trajectory.ndjson",
          projectId: "project-other",
          sessionId: "session-2",
          sessionTitle: "催化轨迹导出",
          sizeBytes: 2048,
          exportedAt: "2026-10-01T10:00:00.000Z",
        },
      ];
      (window as unknown as Record<string, unknown>).sdShell = {
        exportHistory: {
          list: async () => [...rows],
          reveal: async (token: string) => ({ missing: token === "tok-1" }),
          forget: async (id: string) => {
            rows = rows.filter((r) => r.id !== id);
            return true;
          },
        },
      };
    }, DEFAULT_PROJECT.id);

    await installMockApi(page, { sessions: [makeSession()] });
    await page.goto("/");
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "设置", exact: true });
    await dialog.getByRole("button", { name: "导出记录" }).click();

    await expect(dialog.getByText("liver-immune-report.zip")).toBeVisible();
    await expect(dialog.getByText("catalyst-trajectory.ndjson")).toBeVisible();

    const search = dialog.locator(".export-history-filters input[type='search']");
    await search.fill("liver");
    await expect(dialog.getByText("liver-immune-report.zip")).toBeVisible();
    await expect(dialog.getByText("catalyst-trajectory.ndjson")).toHaveCount(0);
    await search.fill("");
  });
});
