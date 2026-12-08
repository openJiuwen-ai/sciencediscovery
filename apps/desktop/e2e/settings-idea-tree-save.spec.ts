/**
 * E2E-META
 * Purpose: Prove the 研究思路树 save button keeps its position when its confirmation or its failure sentence appears beside it.
 * Steps:
 *   1. Open 设置 → 研究思路树 in the Desktop Vite app and read the 保存 button's box.
 *   2. Save, and fail a save, then require the box to stay within 1px of where it was.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; model behavior is deterministic fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: deterministic fixture responses only where the journey requires them.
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

/**
 * #1907: 保存 must not move when its own confirmation appears.
 *
 * The row is right-packed, so a message that joins it used to widen the content box
 * and slide the button left by that width — permanently, until the next edit. jsdom
 * has no layout, so the unit suite cannot see it; this case measures the button in
 * the browser and requires its box to stay put across idle → saved and idle → failed.
 */
import { expect, test, type Page } from "@playwright/test";

import { DEFAULT_PROJECT, TOKEN, TOKEN_STORAGE_KEY, installMockApi, makeSession } from "./fixtures.js";

const DETAILS = {
  aggregatorSystemPrompt: "",
  designSystemPrompt: "",
  explorationIntensity: "standard",
  maxDepth: 5,
  maxNodes: 120,
  maxTokens: null,
  propagateInsightSystemPrompt: "",
  scoreDirection: "maximize",
  templateId: "scientific-hypothesis-general/v1",
};

/** Answer the idea-tree settings route: `saveStatus` makes the write fail. */
async function mockIdeaTreeSettings(page: Page, saveStatus?: number): Promise<void> {
  await page.route("**/api/settings/idea-tree", async (route) => {
    if (route.request().method() === "PUT" && saveStatus !== undefined) {
      await route.fulfill({ status: saveStatus, contentType: "application/json", body: JSON.stringify({ detail: "boom" }) });
      return;
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(DETAILS) });
  });
}

async function openIdeaTreePane(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "研究思路树", exact: true }).click();
  return dialog;
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
  await installMockApi(page, {
    projects: [DEFAULT_PROJECT],
    sessions: [makeSession({ id: "session-1", title: "晶体结构分析" })],
  } as never);
});

test("保存 keeps its box when the confirmation appears and when it is cleared @mocked", async ({ page }) => {
  await mockIdeaTreeSettings(page);
  const dialog = await openIdeaTreePane(page);
  const save = dialog.locator(".settings-actions.is-end button.primary-button");
  // Both labels live in the button so its width is the wider one; only one is visible.
  await expect(save.locator('.settings-action-label[data-visible="true"]')).toHaveText("保存");

  const before = await save.boundingBox();
  expect(before).not.toBeNull();

  // Edit a field, then save: the confirmation joins the row.
  const depth = dialog.getByLabel("最大深度", { exact: true });
  await depth.fill("6");
  await save.click();
  await expect(dialog.locator(".settings-actions.is-end [role=status]")).toBeVisible();

  const afterSaved = await save.boundingBox();
  expect(Math.abs(afterSaved!.x - before!.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(afterSaved!.width - before!.width)).toBeLessThanOrEqual(1);

  // The next edit clears the message; the button must not move back either.
  await depth.fill("7");
  await expect(dialog.locator(".settings-actions.is-end [role=status]")).toHaveCount(0);
  const afterClear = await save.boundingBox();
  expect(Math.abs(afterClear!.x - before!.x)).toBeLessThanOrEqual(1);
});

test("保存 keeps its box when the save fails with a sentence @mocked", async ({ page }) => {
  await mockIdeaTreeSettings(page, 503);
  const dialog = await openIdeaTreePane(page);
  const save = dialog.locator(".settings-actions.is-end button.primary-button");
  // Both labels live in the button so its width is the wider one; only one is visible.
  await expect(save.locator('.settings-action-label[data-visible="true"]')).toHaveText("保存");
  const before = await save.boundingBox();

  await dialog.getByLabel("最大深度", { exact: true }).fill("6");
  await save.click();
  const alert = dialog.locator(".settings-actions.is-end [role=alert]");
  await expect(alert).toBeVisible();

  const afterFailed = await save.boundingBox();
  expect(Math.abs(afterFailed!.x - before!.x)).toBeLessThanOrEqual(1);
  // The message is clipped to its column instead of wrapping the row taller.
  const clipped = await alert.evaluate((el) => el.scrollWidth > el.clientWidth + 1 || getComputedStyle(el).textOverflow === "ellipsis");
  expect(clipped).toBe(true);
});
