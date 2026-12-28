// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { readFile } from "node:fs/promises";

import { expect, test } from "@playwright/test";

import { TOKEN, TOKEN_STORAGE_KEY, installMockApi, makeSession, revealAndClick } from "./fixtures.js";

/**
 * E2E-META
 * Purpose: Export a Session's trajectory evidence from the session menu's 导出 panel.
 * Steps:
 *   1. Open the session menu, hover 导出, export the trajectory.
 *   2. Check the suggested NDJSON filename, and the file's first and last lines.
 *   3. Check the success notice names the file and is actually visible.
 *   4. Keyboard: Escape closes the panel without reopening it, then the menu.
 *   5. With the browser save picker, an empty 200 response aborts the picked file without writing or downloading.
 * Environment: Desktop app with a journey-owned in-memory control plane.
 * Type: mocked
 * LLM: none. WebSearch: none. PaperSources: none. MCP: none.
 * OtherExternal: none. Credentials: fixture token only. CostSideEffects: local fixtures only.
 */
test.beforeEach(async ({ page }) => {
  await page.addInitScript(([key, value]) => {
    localStorage.setItem(key, value);
    // The browser's own save picker cannot be driven by a test, and leaving it
    // in place would hang on a dialog nobody can close. The download path it
    // falls back to is exactly what this spec asserts.
    Object.defineProperty(window, "showSaveFilePicker", { configurable: true, value: undefined });
  }, [TOKEN_STORAGE_KEY, TOKEN]);
});

test("session menu exports the trajectory as NDJSON", { tag: "@ui-st" }, async ({ page }) => {
  await installMockApi(page, { sessions: [makeSession()] });
  await page.goto("/");

  await test.step("1. Open the export panel and export the trajectory", async () => {
    await revealAndClick(page, page.getByRole("button", { name: "会话菜单" }));
    // Hovering the row is the whole gesture: the panel opens without a press.
    await page.getByRole("menuitem", { name: "导出", exact: true }).hover();
    await expect(page.getByRole("menuitem", { name: "导出轨迹" })).toBeVisible();
    const pending = page.waitForEvent("download");
    await page.getByRole("menuitem", { name: "导出轨迹" }).click();
    const download = await pending;
    expect(download.suggestedFilename()).toMatch(/^晶体结构分析_轨迹_\d{8}_\d{4}\.ndjson$/u);

    await test.step("2. The file is the API's own NDJSON", async () => {
      const body = await readFile((await download.path())!, "utf8");
      const lines = body.trimEnd().split("\n");
      expect(JSON.parse(lines[0]!).type).toBe("trajectory");
      expect(JSON.parse(lines.at(-1)!).type).toBe("complete");
    });
  });

  await test.step("3. The success notice names the file and is actually visible", async () => {
    const toast = page.locator(".toast").filter({ hasText: "已导出轨迹" });
    await expect(toast).toBeVisible();
    // `toBeVisible` ignores opacity, and the stylesheet draws the row at 0
    // unless the mount effect adds `visible`; assert the painted style.
    await expect(toast).toHaveCSS("opacity", "1");
    await expect(toast).toContainText(".ndjson");
  });

  await test.step("4. Keyboard: Escape closes the panel without reopening it, then the menu", async () => {
    await revealAndClick(page, page.getByRole("button", { name: "会话菜单" }));
    const trigger = page.getByRole("menuitem", { name: "导出", exact: true });
    // Focus alone opens the panel.
    await trigger.focus();
    await expect(page.getByRole("menuitem", { name: "导出轨迹" })).toBeVisible();
    await page.keyboard.press("ArrowRight");
    // ArrowRight moves into the panel and focuses its first entry.
    await expect(page.getByRole("menuitem", { name: "导出会话" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.locator(".ctx-submenu")).toHaveCount(0);
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    // Focus came back to the trigger, and its open-on-focus did not fire again.
    await expect(trigger).toBeFocused();
    await expect(page.getByRole("menu")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
  });
});

test("session menu refuses an empty trajectory export without downloading", { tag: "@ui-st" }, async ({ page }) => {
  await installMockApi(page, { sessions: [makeSession()] });
  await page.route("**/api/sessions/*/trajectory/export", route => route.fulfill({
    body: "",
    contentType: "application/x-ndjson",
    status: 200,
  }));
  await page.goto("/");
  let downloads = 0;
  page.on("download", () => { downloads += 1; });

  await revealAndClick(page, page.getByRole("button", { name: "会话菜单" }));
  await page.getByRole("menuitem", { name: "导出", exact: true }).hover();
  await page.getByRole("menuitem", { name: "导出轨迹" }).click();

  const toast = page.locator(".toast").filter({ hasText: "导出轨迹失败" });
  await expect(toast).toBeVisible();
  await expect(toast).toHaveCSS("opacity", "1");
  await expect(page.locator(".toast").filter({ hasText: "已导出轨迹" })).toHaveCount(0);
  expect(downloads).toBe(0);
});

test("E2E-M07-42 the browser picker path refuses an empty 200 export without writing", { tag: "@ui-st" }, async ({ page }) => {
  test.setTimeout(60_000);
  await installMockApi(page, { sessions: [makeSession()] });
  let hits = 0;
  await page.route(/\/api\/sessions\/[^/]+\/trajectory\/export$/u, async (route) => {
    hits += 1;
    await route.fulfill({ body: "", contentType: "application/x-ndjson", status: 200 });
  });
  await page.addInitScript(() => {
    const state = { aborts: 0, closes: 0, writes: 0 };
    Object.defineProperty(window, "__trajectoryPicker", { configurable: true, value: state });
    Object.defineProperty(window, "showSaveFilePicker", {
      configurable: true,
      value: async () => ({
        createWritable: async () => ({
          abort: async () => { state.aborts += 1; },
          close: async () => { state.closes += 1; },
          write: async () => { state.writes += 1; },
        }),
      }),
    });
  });
  await page.goto("/");
  let downloads = 0;
  page.on("download", () => { downloads += 1; });

  await revealAndClick(page, page.getByRole("button", { name: "会话菜单" }));
  await page.getByRole("menuitem", { name: "导出", exact: true }).hover();
  await page.getByRole("menuitem", { name: "导出轨迹" }).click();

  const errorToast = page.locator(".toast").filter({ hasText: "导出轨迹失败" });
  await expect(errorToast).toBeVisible();
  await expect(errorToast).toHaveCSS("opacity", "1");
  await expect(page.locator(".toast").filter({ hasText: "已导出轨迹" })).toHaveCount(0);
  const picker = await page.evaluate(() => (window as unknown as {
    __trajectoryPicker?: { aborts: number; closes: number; writes: number };
  }).__trajectoryPicker);
  expect(picker).toEqual({ aborts: 1, closes: 0, writes: 0 });
  expect(hits).toBeGreaterThanOrEqual(1);
  expect(downloads).toBe(0);
});
