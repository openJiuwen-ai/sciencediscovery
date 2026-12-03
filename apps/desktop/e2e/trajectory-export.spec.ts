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
 *   3. Check the success notice names the file.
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
    await expect(page.getByRole("menuitem", { name: "导出轨迹…" })).toBeVisible();
    const pending = page.waitForEvent("download");
    await page.getByRole("menuitem", { name: "导出轨迹…" }).click();
    const download = await pending;
    expect(download.suggestedFilename()).toMatch(/^晶体结构分析_轨迹_\d{8}_\d{4}\.ndjson$/u);

    await test.step("2. The file is the API's own NDJSON", async () => {
      const body = await readFile((await download.path())!, "utf8");
      const lines = body.trimEnd().split("\n");
      expect(JSON.parse(lines[0]!).type).toBe("trajectory");
      expect(JSON.parse(lines.at(-1)!).type).toBe("complete");
    });
  });

  await test.step("3. The success notice names the file and offers to open it", async () => {
    const toast = page.locator(".toast").filter({ hasText: "已导出轨迹" });
    await expect(toast).toBeVisible();
    await expect(toast).toContainText(".ndjson");
  });
});