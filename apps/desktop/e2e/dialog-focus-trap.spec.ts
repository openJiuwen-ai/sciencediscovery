/**
 * E2E-META
 * Purpose: Prove a dialog keeps the field it focused itself, and gives the focus back to the control that opened it.
 * Steps:
 *   1. Open the Desktop browser entry with the deterministic API fixture and one Session.
 *   2. Open the new-project prompt from the sidebar `+`, require 项目名称 — not the header's × — to hold the focus and receive typing, then press Escape and require the 新建项目 control to have it back.
 *   3. Open 信息反馈 → 填写反馈 and require its body field to hold the focus and receive typing.
 *   4. Delete the last feedback record and require the keyboard to stay inside the dialog after a Tab.
 *   5. Operate the feedback menu with Enter/Arrow/Home/End/Escape, require closing either it or the dialog to return focus to the entry, and require the menu to match the entry width in both locales.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; model behavior is deterministic fixture data.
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

/**
 * #1745: a trap that always focuses `controls()[0]` steals the focus from a
 * field the dialog focused itself. The header's × is first in DOM order, so the
 * reader's first keystrokes went nowhere and Enter cancelled the dialog.
 *
 * `react-test-renderer` has no DOM and no `autoFocus`, so the unit layer cannot
 * see this. These cases open the real dialog and check where the focus is.
 */
import { expect, test } from "@playwright/test";

import { TOKEN, TOKEN_STORAGE_KEY, installMockApi, makeSession, revealAndClick } from "./fixtures.js";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

test("the new-project prompt opens on its name field and hands the focus back", async ({ page }) => {
  await installMockApi(page, { sessions: [makeSession()] });
  await page.goto("/");

  // Named, not classed: every Project's `+` shares `.side-mini-button.is-add`
  // with this one, and only this one is called 新建项目.
  const opener = page.getByRole("button", { name: "新建项目", exact: true });
  await revealAndClick(page, opener);

  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  const field = dialog.getByLabel("项目名称");
  await expect(field).toBeFocused();

  // Typing is what tells a focused field from a reported one: the header's ×
  // would have swallowed these keys and Enter would have cancelled instead.
  await field.pressSequentially("钙钛矿");
  await expect(field).toHaveValue("钙钛矿");

  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(opener).toBeFocused();
});

test("the feedback dialog opens on its body field, not on its close button", async ({ page }) => {
  await installMockApi(page, { sessions: [makeSession()] });
  await page.goto("/");

  // The feedback entry lives in the column's footer row, not in a `.side-row`,
  // so it is clicked where it stands instead of being revealed by a hover.
  const opener = page.locator(".side-feedback");
  await opener.click();
  await page.getByRole("menuitem", { name: "填写反馈" }).click();

  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  const body = dialog.locator("textarea.feedback-body");
  await expect(body).toBeFocused();

  await body.pressSequentially("第一条反馈");
  await expect(body).toHaveValue("第一条反馈");

  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(opener).toBeFocused();
});

test("the feedback menu is keyboard-operable and returns focus on Escape", async ({ page }) => {
  await installMockApi(page, { sessions: [makeSession()] });
  await page.goto("/");
  const trigger = page.locator(".side-feedback");
  const compose = page.getByRole("menuitem", { name: "填写反馈" });
  const history = page.getByRole("menuitem", { name: "我的反馈" });

  await trigger.focus();
  await page.keyboard.press("Enter");
  await expect(compose).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(history).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(compose).toBeFocused();
  await page.keyboard.press("End");
  await expect(history).toBeFocused();
  await page.keyboard.press("Home");
  await expect(compose).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(trigger).toBeFocused();

  await page.keyboard.press("ArrowUp");
  await expect(history).toBeFocused();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("tab", { name: "我的反馈" })).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test("the feedback menu matches its trigger width in both locales", async ({ page }) => {
  await installMockApi(page, { sessions: [makeSession()] });
  await page.goto("/");
  for (const locale of ["zh-CN", "en"] as const) {
    await page.evaluate((value) => localStorage.setItem("sciencediscovery-desktop:locale", value), locale);
    await page.reload();
    const trigger = page.locator(".side-feedback");
    await expect(trigger).toBeVisible();
    await trigger.click();
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    // The panel slides up 4px over 120ms when it opens; measure where it lands.
    await menu.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
    const triggerBox = await trigger.boundingBox();
    const menuBox = await menu.boundingBox();
    expect(triggerBox).not.toBeNull();
    expect(menuBox).not.toBeNull();
    expect(Math.abs(menuBox!.x - triggerBox!.x)).toBeLessThan(1);
    expect(Math.abs(menuBox!.width - triggerBox!.width)).toBeLessThan(1);
    expect(menuBox!.y + menuBox!.height).toBeLessThanOrEqual(triggerBox!.y + 1);
    await page.keyboard.press("Escape");
  }
});

test("deleting the last feedback record keeps the keyboard in the dialog", { tag: "@ui-st" }, async ({ page }) => {
  const historyKey = "sciencediscovery-desktop:feedback-history";
  const record = {
    excerpt: "运行到第三步时卡住。",
    kind: "bug",
    receipt: "FB-DDDD-3456",
    status: "submitted",
    submittedAt: "2026-12-02T03:34:53.398Z",
    title: "导出流程卡住",
  };
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [historyKey, JSON.stringify([record])] as const,
  );
  await installMockApi(page, { sessions: [makeSession()] });
  await page.goto("/");

  await page.getByRole("button", { name: "信息反馈" }).click();
  await page.getByRole("menuitem", { name: "我的反馈" }).click();
  await page.getByRole("button", { name: "删除" }).click();
  await expect(page.getByText("还没有提交过反馈")).toBeVisible();

  // The emptied list is a tabIndex=-1 container with no focusable descendant, so
  // the reseat has to fall back to the panel: a focus there is what the trap's
  // node branch cycles from (#1745 review). Without that, Tab reaches the rail
  // behind the backdrop.
  await expect.poll(() => page.evaluate(() => {
    const active = document.activeElement as HTMLElement | null;
    return active !== null && active.closest(".feedback-dialog") !== null;
  })).toBe(true);
  await page.keyboard.press("Tab");
  await expect.poll(() => page.evaluate(() => {
    const active = document.activeElement as HTMLElement | null;
    return active !== null && active.closest(".feedback-dialog") !== null;
  })).toBe(true);
});
test("the new-project dialog opened from the composer chip returns the focus to the chip", async ({ page }) => {
  // The chip's menu closes itself before it opens the dialog, so the menu row
  // that acted as the opener is unmounted in the same commit. The chip stays,
  // and is the fallback the dialog is given (F7).
  await installMockApi(page, { sessions: [makeSession()] });
  await page.goto("/");

  const chip = page.getByRole("button", { name: "选择项目", exact: true });
  await chip.click();
  await page.getByRole("menuitem", { name: /新建项目/u }).click();

  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("项目名称")).toBeFocused();

  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(chip).toBeFocused();
});
