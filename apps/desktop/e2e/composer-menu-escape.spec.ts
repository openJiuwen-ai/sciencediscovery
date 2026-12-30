/**
 * E2E-META
 * Purpose: Prove the composer's model menu closes with Escape and that clicking
 *   the model pill while the menu is open toggles it closed (#2975).
 * Steps: 1. Open a Session so the composer's model pill is on screen.
 *   2. Open the model menu, focus a row, press Escape; require the menu gone
 *      and focus back on the model pill.
 *   3. Reopen the menu and click the model pill; require it closes and stays
 *      closed instead of reopening after the pointerdown/click sequence.
 *   4. Reopen, choose another model; require the pill updates and the menu closes.
 *   5. Reopen and click outside; require the outside press still dismisses.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; the answer is fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: none
 * CostSideEffects: isolated browser records only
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

import { CREATED_AT, TOKEN, TOKEN_STORAGE_KEY, installMockApi, makeSession, type ModelRecord } from "./fixtures.js";

const MODEL_A: ModelRecord = { id: "model-a", model: "qwen-max", name: "Qwen Max" };
const MODEL_B: ModelRecord = { id: "model-b", model: "deepseek-chat", name: "DeepSeek Chat" };

const SESSION = makeSession({
  messages: [
    { content: "研究一下通量衰减", createdAt: CREATED_AT, id: "message-user", role: "user" },
    { content: "晶格常数是 5.43 Å。", createdAt: CREATED_AT, id: "message-assistant", role: "assistant" },
  ],
  modelId: MODEL_A.id,
});

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

test("the model menu closes with Escape, toggles on the pill, and keeps selection and outside dismissal", async ({ page }) => {
  await installMockApi(page, { models: [MODEL_A, MODEL_B], sessions: [SESSION] });
  await page.goto("/");
  await page.locator(".side-session-name").first().click();

  const pill = page.locator(".composer-model-pill");
  const menu = page.locator(".composer-dropdown.is-models");
  await expect(pill).toContainText(MODEL_A.name);

  // Escape closes the menu even while focus is on one of its rows, and hands
  // focus back to the trigger instead of losing it with the unmounted row.
  await pill.click();
  await expect(menu).toBeVisible();
  await menu.locator(".model-option").first().focus();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(pill).toHaveAttribute("aria-expanded", "false");
  await expect(pill).toBeFocused();

  // The real pointerdown -> click order on the trigger toggles the menu shut:
  // pointerdown must not dismiss it first or the click reopens it.
  await pill.click();
  await expect(menu).toBeVisible();
  await pill.click();
  await expect(menu).toHaveCount(0);
  await expect(pill).toHaveAttribute("aria-expanded", "false");
  // Give a delayed reopen a chance to surface; the menu must stay closed.
  await page.waitForTimeout(100);
  await expect(menu).toHaveCount(0);

  // A press inside the menu still selects a model and closes the menu.
  await pill.click();
  await expect(menu).toBeVisible();
  await menu.locator(".model-option").filter({ hasText: MODEL_B.name }).click();
  await expect(menu).toHaveCount(0);
  await expect(pill).toContainText(MODEL_B.name);
  await expect(pill).toHaveAttribute("data-model-id", MODEL_B.id);

  // A press outside the menu still dismisses it.
  await pill.click();
  await expect(menu).toBeVisible();
  await page.locator("#composer-textarea").click({ position: { x: 8, y: 8 } });
  await expect(menu).toHaveCount(0);
  await expect(pill).toHaveAttribute("aria-expanded", "false");
});

test("the other composer menus also close with Escape and toggle from their triggers", async ({ page }) => {
  await installMockApi(page, { models: [MODEL_A], sessions: [SESSION] });
  await page.goto("/");
  await page.locator(".side-session-name").first().click();

  const cases = [
    { menu: ".composer-dropdown.is-context", row: undefined, trigger: ".composer-context" },
    { menu: ".composer-dropdown.is-settings", row: ".session-menu-row:not([disabled])", trigger: ".composer-settings" },
    { menu: ".composer-dropdown.is-permission", row: ".session-flyout-row", trigger: ".composer-permission" },
  ];

  for (const item of cases) {
    const trigger = page.locator(item.trigger);
    const menu = page.locator(item.menu);

    await trigger.click();
    await expect(menu).toBeVisible();
    if (item.row !== undefined) await menu.locator(item.row).first().focus();
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(trigger).toBeFocused();

    await trigger.click();
    await expect(menu).toBeVisible();
    await trigger.click();
    await expect(menu).toHaveCount(0);
  }
});
