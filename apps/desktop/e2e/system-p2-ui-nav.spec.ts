// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P2 UI navigation, sidebar collapse/expand, onboarding guide replay, feedback dialog, message actions, and trajectory view.
 * Cases: E2E-NAV-01-01, E2E-NAV-01-02, E2E-ONBOARD-01-01, E2E-FB-01-01, E2E-TURN-01-01, E2E-TRAJ-01-01.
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
import { errors } from "@playwright/test";
import { GUIDE_STORAGE_KEY } from "../src/state/storage.js";
import { scriptedModel } from "../../../test/helpers/journeys.ts";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, closeSettings, createBoundSession, openSession, openSettingsTab, prepareDesktopPage } from "./system-p0-helpers.js";

test.describe("P2 UI navigation, onboarding, feedback, turn actions, and trajectory", { tag: [...P0_TAGS] }, () => {
  test("E2E-NAV-01-01/02 collapse/expand sidebar and navigate rail entries cleanly", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });

    const collapseBtn = page.getByRole("button", { name: "收起侧栏", exact: true });
    await expect(collapseBtn).toBeVisible({ timeout: 10_000 });
    await collapseBtn.click();
    const expandBtn = page.getByRole("button", { name: /展开侧栏|显示侧栏/ }).first();
    await expect(expandBtn).toBeVisible({ timeout: 10_000 });
    await expandBtn.click();
    await expect(collapseBtn).toBeVisible({ timeout: 10_000 });

    for (const tab of ["技能", "MCP 服务器", "专家", "通用"]) {
      const dialog = await openSettingsTab(page, product, tab);
      await expect(dialog).toBeVisible();
      await closeSettings(page, dialog);
    }
  });

  test("E2E-FB-01-01 feedback dialog opens from sidebar button and closes cleanly", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });

    await page.getByRole("button", { name: "信息反馈", exact: true }).click();
    await page.getByRole("menuitem", { name: "填写反馈", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "提交反馈", exact: true });
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0, { timeout: 10_000 });
  });

  test("E2E-ONBOARD-01-01 first-run guide reappears after clearing its flag and stays dismissed after reload", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    await page.evaluate((key) => {
      window.localStorage.removeItem(key);
    }, GUIDE_STORAGE_KEY);
    await page.reload();
    await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });

    const tourOverlay = page.locator(".tour-overlay");
    await expect(tourOverlay).toBeVisible({ timeout: 10_000 });
    await tourOverlay.getByRole("button", { name: /跳过|完成|知道了/ }).first().click();
    await expect(tourOverlay).toHaveCount(0, { timeout: 10_000 });
    expect(await page.evaluate((key) => window.localStorage.getItem(key), GUIDE_STORAGE_KEY)).toBe("1");

    await page.reload();
    await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });
    // The first-run guide opens 400 ms after boot is ready.
    await expect(tourOverlay.waitFor({ state: "attached", timeout: 1_000 })).rejects.toThrow(errors.TimeoutError);
  });

  test("E2E-TURN-01-01 & E2E-TRAJ-01-01 copy/menu actions and trajectory view toggle render on completed turn", async ({ page, installedState }) => {
    const { product } = installedState;
    const stub = await scriptedModel([[{ text: "P2_TURN_OK" }]]);
    try {
      const { session } = await createBoundSession(product, stub, "turn-actions", { forceStub: true });
      await prepareDesktopPage(page, product);
      await openSession(page, product, session);
      const composer = page.locator("#composer-textarea");
      await composer.click();
      await composer.fill("请只回复 P2_TURN_OK");
      const sendBtn = page.getByRole("button", { name: "发送", exact: true });
      await expect(sendBtn).toBeEnabled({ timeout: 30_000 });
      await sendBtn.click();
      await expect(page.locator(".message.assistant").last()).toContainText("P2_TURN_OK", { timeout: 60_000 });

      const copyBtn = page.getByRole("button", { name: "复制回答", exact: true }).last();
      await expect(copyBtn).toBeVisible({ timeout: 10_000 });
      await copyBtn.click();

      const replyMenu = page.getByRole("button", { name: "回复菜单", exact: true }).last();
      await expect(replyMenu).toBeVisible({ timeout: 10_000 });
      await replyMenu.click();
      await page.keyboard.press("Escape");

      // E2E-TRAJ-01-01: switch to the trajectory view, assert the pane renders, and switch back to chat
      const trajGroup = page.getByRole("group", { name: "轨迹" });
      await expect(trajGroup).toBeVisible({ timeout: 10_000 });
      await trajGroup.getByRole("button", { name: "轨迹", exact: true }).click();
      await expect(trajGroup.getByRole("button", { name: "轨迹", exact: true })).toHaveAttribute("aria-pressed", "true", { timeout: 10_000 });
      await expect(page.locator("section.trajectory")).toBeVisible({ timeout: 15_000 });
      await trajGroup.getByRole("button", { name: "对话", exact: true }).click();
      await expect(trajGroup.getByRole("button", { name: "对话", exact: true })).toHaveAttribute("aria-pressed", "true", { timeout: 10_000 });

      // L2 assertion (#2067): user message bubble must remain text-selectable
      const userSelect = await page.locator(".message.user").last().evaluate((el) => window.getComputedStyle(el).userSelect);
      expect(userSelect).not.toBe("none");
    } finally {
      await stub.stop();
    }
  });

  test("E2E-NAV-01-03 L2 narrow viewport guards: 820px Settings nav reachable (#2514) and <720px layout stays usable (#2205)", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    await page.setViewportSize({ width: 820, height: 700 });
    const dialog = await openSettingsTab(page, product, "通用");
    const aboutBtn = dialog.getByRole("button", { name: "关于", exact: true }).first();
    await aboutBtn.scrollIntoViewIfNeeded();
    await expect(aboutBtn).toBeVisible({ timeout: 10_000 });
    await closeSettings(page, dialog);

    await page.setViewportSize({ width: 680, height: 700 });
    await expect(page.locator(".app-shell")).toBeVisible({ timeout: 10_000 });
    await expect(page.locator("#composer-textarea")).toBeVisible({ timeout: 10_000 });
    await page.setViewportSize({ width: 1440, height: 900 });
  });
});
