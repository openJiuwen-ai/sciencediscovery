// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

/**
 * E2E-META
 * Purpose: Verify auth recovery through the Electron shell.
 * Steps:
 *   1. Verify that a whitespace-only token submitted from the fallback keeps the existing local credential.
 *   2. Also verify that the tray recreates a destroyed last window in the same shell process and reconnects its renderer to the same API.
 * Environment: Native Windows Electron and an isolated local product stack. JiuwenSwarm is attached when the system fixture starts.
 * Type: mocked
 * LLM: Deterministic local model responses when a test sends a turn.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: No external service calls required.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, app state and temporary files.
 */

import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Page } from "@playwright/test";
import { test, expect } from "./native-fixture.js";

const tags = ["@category:st", "@status:reviewed", "@isolation:global", "@os:windows", "@arch:amd64", "@model:mock", "@mocked"];

async function askForToken(page: Page) {
  await page.evaluate(async () => {
    await fetch("/api/models", { headers: { authorization: "Bearer rejected-owned-fixture" } }).catch(() => {});
  }).catch(() => {});
  await expect(page).toHaveURL(/\/fallback\.html$/);
  await expect(page.locator("#token")).toBeFocused();
}

test.describe("Windows Electron recovery with an actual local credential store", { tag: tags }, () => {
  test("a whitespace-only token submitted from the fallback keeps the existing local credential", async ({ native, product }) => {
    const page = await native.app.firstWindow();
    const tokenFile = resolve(product.data, "secrets", "auth-token");
    const saved = await readFile(tokenFile, "utf8");
    await askForToken(page);
    await page.locator("#token").fill("   ");
    await page.locator("#token").press("Enter");
    await expect(page.locator("#msg")).toHaveText("令牌不能为空。");
    await expect(page.locator("#save")).toBeEnabled();
    await expect(page).toHaveURL(/\/fallback\.html$/);
    expect(await readFile(tokenFile, "utf8")).toEqual(saved);
  });

  test("saving a trimmed replacement from the actual fallback reconnects the current renderer and survives restart", async ({ native, product }) => {
    const page = await native.app.firstWindow();
    const tokenFile = resolve(product.data, "secrets", "auth-token");
    await writeFile(tokenFile, "superseded-owned-fixture", "utf8");
    await askForToken(page);
    await page.locator("#token").fill(`  ${product.token}  `);
    await page.locator("#token").press("Enter");
    await expect(page.locator(".app-shell")).toBeVisible();
    expect(await readFile(tokenFile, "utf8")).toEqual(product.token);
    await native.restart();
    const reopened = await native.app.firstWindow();
    await expect(reopened.locator(".app-shell")).toBeVisible();
    await expect.poll(() => reopened.evaluate(async () => {
      const name = "sciencediscovery-token";
      const response = await fetch("/api/models", {
        headers: { authorization: "Bearer " + localStorage.getItem(name) },
      });
      return response.status;
    })).toBe(200);
  });

  test("the tray recreates a destroyed last window in the same shell process and reconnects its renderer to the same API", async ({ native, product }) => {
    const before = await native.app.evaluate(({ BrowserWindow }) => {
      return { pid: process.pid, content: BrowserWindow.getAllWindows()[0]!.webContents.id };
    });
    await native.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.destroy());
    await expect.poll(() => native.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(0);
    const reopenedPromise = native.app.waitForEvent("window");
    await native.app.evaluate(() => {
      const menu = (globalThis as { round2TrayMenu?: Electron.Menu }).round2TrayMenu;
      const command = menu?.items.find(item => item.label === "打开 ScienceDiscovery");
      if (!command) throw new Error("Missing production tray show command");
      command.click({}, undefined, undefined);
    });
    const reopened = await reopenedPromise;
    await expect(reopened.locator(".app-shell")).toBeVisible();
    const after = await native.app.evaluate(({ BrowserWindow }) => {
      return { pid: process.pid, count: BrowserWindow.getAllWindows().length, content: BrowserWindow.getAllWindows()[0]!.webContents.id };
    });
    expect(after.pid).toBe(before.pid);
    expect(after.count).toBe(1);
    expect(after.content).not.toBe(before.content);
    await expect(reopened).toHaveURL(new RegExp(`^${product.desktop.replaceAll(".", "\\.")}`));
    expect(() => process.kill(product.pid, 0)).not.toThrow();
  });
});
