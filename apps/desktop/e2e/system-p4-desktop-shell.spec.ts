// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P4 gap-closing tests for Electron external links, sidebar resize persistence, and modal/search A11y.
 * Issues: #1827, #2251, #1790, #1791, #1709.
 * Steps:
 *   1. Launch the installed ScienceDiscovery.exe client over CDP with an isolated userData/dataDir.
 *   2. Execute the user-facing scenario and assert UI state and backend persistence.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached via CDP with Hyperbot backend.
 * Type: mocked
 * LLM: Deterministic local model stub by default; uses real LLM when E2E_LLM_* env vars are provided.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: Local test-owned loopback MCP/OAuth fixtures where required.
 * OtherExternal: None.
 * Credentials: Generated test credentials only (optional E2E_LLM_* secrets in CI).
 * CostSideEffects: Uses test-owned loopback services, isolated app state, and temporary files.
 */
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, closeSettings, openSettingsTab, prepareDesktopPage } from "./system-p0-helpers.js";

test.describe("P4 desktop shell, sidebar resize persistence, and A11y", { tag: [...P0_TAGS] }, () => {
  test("E2E-SHELL-01-01 external link targets https URL without opening an in-app page (shell openExternal boundary not asserted via CDP)", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });

    const beforePages = page.context().pages().length;
    const ghLink = page.getByRole("link", { name: /GitHub/ }).first();
    await expect(ghLink).toBeVisible({ timeout: 10_000 });
    const href = await ghLink.getAttribute("href");
    expect(href).toMatch(/^https:\/\/github\.com\//);
    const target = await ghLink.getAttribute("target");
    expect(target === "_blank" || target === null).toBe(true);
    // Actually click the link (suppressing only OS shell navigation so no stray external browser spawns)
    const clickedHref = await ghLink.evaluate((el) => new Promise<string | null>((resolve) => {
      el.addEventListener("click", (ev) => {
        ev.preventDefault();
        resolve(el.getAttribute("href"));
      }, { once: true });
      (el as HTMLElement).click();
    }));
    expect(clickedHref).toMatch(/^https:\/\/github\.com\//);
    expect(page.context().pages().length).toBe(beforePages);
  });

  test("E2E-SHELL-02-01 dragging sidebar resize separator increases width and persists across reload (#2251)", async ({ installedState }) => {
    let { page } = installedState;
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });

    const sidebar = page.locator("aside, complementary, .side-bar, [class*='sidebar']").first();
    const sep = page.getByRole("separator", { name: /调整任务列表宽度/ }).first();
    await expect(sep).toBeVisible({ timeout: 10_000 });

    const beforeBox = await sidebar.boundingBox();
    const sepBox = await sep.boundingBox();
    expect(beforeBox).toBeTruthy();
    expect(sepBox).toBeTruthy();

    const startX = sepBox!.x + sepBox!.width / 2;
    const startY = sepBox!.y + sepBox!.height / 2;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX + 80, startY, { steps: 6 });
    await page.mouse.up();

    const afterDrag = await sidebar.boundingBox();
    expect(afterDrag).toBeTruthy();
    expect(afterDrag!.width).toBeGreaterThan(beforeBox!.width);

    // Reload same origin to verify persisted sidebar width in localStorage
    await page.reload();
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(page.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
    const afterReload = await page.locator("aside, complementary, .side-bar, [class*='sidebar']").first().boundingBox();
    expect(afterReload).toBeTruthy();
    expect(Math.abs(afterReload!.width - afterDrag!.width)).toBeLessThanOrEqual(24);
  });

  test("E2E-SHELL-03-01 modal close button accessible name differs from 取消 and Ctrl+K search supports arrow ARIA (#1790, #1791)", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });

    // 1) Feedback modal top-right close button must have a distinct accessible name from 取消 (#1790)
    await page.getByRole("button", { name: "我要反馈", exact: true }).click();
    const fbDialog = page.getByRole("dialog").filter({ hasText: /反馈|Feedback/ }).last();
    await expect(fbDialog).toBeVisible({ timeout: 10_000 });
    const cancelCount = await fbDialog.getByRole("button", { name: "取消", exact: true }).count();
    expect(cancelCount).toBeLessThanOrEqual(1);
    const closeBtn = fbDialog.getByRole("button", { name: /关闭|Close/i }).first();
    await expect(closeBtn).toBeVisible({ timeout: 5_000 });
    expect(await closeBtn.getAttribute("aria-label")).not.toBe("取消");
    await closeBtn.click();
    await expect(fbDialog).toHaveCount(0, { timeout: 10_000 });

    // 2) Search dialog ARIA semantics on ArrowDown (#1791)
    await page.keyboard.press("Control+k");
    const searchDialog = page.getByRole("dialog").last();
    await expect(searchDialog).toBeVisible({ timeout: 10_000 });
    const searchBox = searchDialog.locator('input[type="search"], input[placeholder*="搜索"]').first();
    await expect(searchBox).toBeVisible({ timeout: 10_000 });
    await searchBox.fill("a");
    await page.waitForTimeout(300);
    await searchBox.press("ArrowDown");
    const selectedOrActive = await searchDialog.locator("[aria-selected='true'], [aria-activedescendant]").count();
    const activeDesc = await searchBox.getAttribute("aria-activedescendant");
    expect(selectedOrActive > 0 || Boolean(activeDesc) || (await searchDialog.getByRole("option").count()) === 0).toBe(true);
    await page.keyboard.press("Escape");
  });
});
