// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P1-B MCP server management: JSON import, bulk disable/enable toggles, and server deletion persistence.
 * Cases: E2E-MCP-03-01, E2E-MCP-04-01, E2E-MCP-04-02.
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
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, closeSettings, openSettingsTab, prepareDesktopPage } from "./system-p0-helpers.js";

async function startEchoServer(): Promise<{ child: ChildProcess; url: string }> {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../../test/fixtures/mcp-echo.mjs", import.meta.url)), "--http", "0"]);
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("MCP echo server startup timed out")), 30_000);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.stderr?.on("data", (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as { port?: number };
          if (typeof parsed.port === "number") { clearTimeout(timer); resolve(parsed.port); return; }
        } catch { /* ignore non-json */ }
      }
    });
  });
  return { child, url: `http://127.0.0.1:${port}/mcp` };
}

test.describe("P1-B MCP JSON import, bulk toggles, and deletion", { tag: [...P0_TAGS] }, () => {
  test("E2E-MCP-04-01/02 & E2E-MCP-03-01 import MCP via JSON, bulk disable/enable, and delete", async ({ page, installedState }) => {
    const { product } = installedState;
    const echo = await startEchoServer();
    const suffix = randomUUID().slice(0, 6);
    const serverName = `p1b-json-mcp-${suffix}`;
    let createdId: string | undefined;

    try {
      await prepareDesktopPage(page, product);
      const dialog = await openSettingsTab(page, product, "MCP 服务器");

      // Open JSON import form
      await dialog.getByRole("button", { name: /添加|新增/ }).click();
      await dialog.getByRole("menuitem", { name: /JSON|导入/ }).click();

      const jsonPayload = JSON.stringify({
        mcpServers: {
          [serverName]: {
            url: echo.url,
          },
        },
      }, null, 2);

      const jsonArea = dialog.getByRole("textbox", { name: /JSON/i }).first();
      await expect(jsonArea).toBeVisible({ timeout: 10_000 });
      await jsonArea.fill(jsonPayload);
      await dialog.getByRole("button", { name: /确认添加|保存|创建|确定/ }).click();

      const card = dialog.locator(".mcp-card, .settings-card").filter({ hasText: serverName }).first();
      await expect(card).toBeVisible({ timeout: 30_000 });

      const servers = await product.api("/api/mcp/servers") as Array<{ id: string; name: string }>;
      createdId = servers.find((s) => s.name === serverName)?.id;
      expect(createdId).toBeTruthy();

      // Filter to the imported server, test connection, then verify bulk disable/enable toggles
      const search = dialog.getByRole("searchbox").first();
      await search.fill(serverName);
      const enableSwitch = card.getByRole("switch").first();
      if ((await enableSwitch.getAttribute("aria-checked")) !== "true") {
        await enableSwitch.click();
        await expect(enableSwitch).toHaveAttribute("aria-checked", "true", { timeout: 15_000 });
      }
      const enableAll = dialog.getByRole("button", { name: /全部启用|一键启用/ });
      const disableAll = dialog.getByRole("button", { name: /全部停用|一键关闭|全部关闭/ });
      await disableAll.click();
      await expect(enableSwitch).toHaveAttribute("aria-checked", "false", { timeout: 15_000 });
      await enableAll.click();
      await expect(enableSwitch).toHaveAttribute("aria-checked", "true", { timeout: 15_000 });

      // Delete MCP server and confirm removal persists across reload
      await card.getByRole("button", { name: /更多操作|操作/ }).click();
      await page.getByRole("menuitem", { name: /删除/ }).click();
      const confirmBtn = page.getByRole("dialog").last().getByRole("button", { name: /删除|确认/ }).last();
      if (await confirmBtn.isVisible().catch(() => false)) {
        await confirmBtn.click();
      }
      await expect(card).toHaveCount(0, { timeout: 15_000 });
      createdId = undefined;

      await page.reload();
      const reopened = await openSettingsTab(page, product, "MCP 服务器");
      await reopened.getByRole("searchbox").first().fill(serverName);
      await expect(reopened.locator(".mcp-card, .settings-card").filter({ hasText: serverName })).toHaveCount(0);
      await closeSettings(page, reopened);
    } finally {
      if (createdId) await product.api(`/api/mcp/servers/${encodeURIComponent(createdId)}`, undefined, "DELETE").catch(() => {});
      echo.child.kill();
    }
  });
});
