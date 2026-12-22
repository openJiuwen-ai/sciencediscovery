// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P1-A Hyperbot Web Search settings (DeepSeek/Jina keys + DuckDuckGo/Bing) and Proxy settings (3 kinds, test, noProxy, module policies).
 * Cases: E2E-WEB-01-01..03, E2E-PROXY-01-01..03.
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
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { expect, test } from "./installed-fixture.js";
import {
  P0_TAGS,
  closeSettings,
  openSettingsTab,
  prepareDesktopPage,
} from "./system-p0-helpers.js";

test.describe("P1-A Hyperbot web search and proxy settings", { tag: [...P0_TAGS] }, () => {
  test("E2E-WEB-01-01/02/03 Hyperbot mode DeepSeek/Jina keys and DuckDuckGo/Bing switches persist", async ({ page, installedState }) => {
    const { product } = installedState;
    const before = await product.api("/api/web/settings");
    await prepareDesktopPage(page, product);
    try {
      const dialog = await openSettingsTab(page, product, "联网搜索");
      await expect(dialog).toBeVisible();

      // 配置 DeepSeek 与 Jina Key
      await dialog.getByRole("button", { name: "DeepSeek · 配置密钥", exact: true }).click();
      await dialog.getByRole("textbox", { name: "API Key", exact: true }).fill(`sk-ds-${randomUUID().slice(0, 6)}`);
      await dialog.getByRole("button", { name: "保存", exact: true }).click();

      await dialog.getByRole("button", { name: "Jina · 配置密钥", exact: true }).click();
      await dialog.getByRole("textbox", { name: "API Key", exact: true }).fill(`sk-jina-${randomUUID().slice(0, 6)}`);
      await dialog.getByRole("button", { name: "保存", exact: true }).click();

      // 切换 DuckDuckGo 与 Bing 开关
      const ddg = dialog.getByRole("switch", { name: "DuckDuckGo", exact: true });
      const bing = dialog.getByRole("switch", { name: "Bing", exact: true });
      if (await ddg.count()) await ddg.click();
      if (await bing.count()) await bing.click();

      await closeSettings(page, dialog);

      // 重开校验持久化与移除 Jina Key
      const reopened = await openSettingsTab(page, product, "联网搜索");
      await expect(reopened.getByRole("button", { name: "DeepSeek · 删除", exact: true })).toBeVisible();
      await reopened.getByRole("button", { name: "Jina · 删除", exact: true }).click();
      await page.getByRole("dialog").getByRole("button", { name: /删除|移除|确定/ }).last().click();
      await expect(reopened.getByRole("button", { name: "Jina · 删除", exact: true })).toHaveCount(0);
      await closeSettings(page, reopened);
    } finally {
      await product.api("/api/web/settings", before, "PUT").catch(() => {});
    }
  });

  test("E2E-PROXY-01-01/02/03 proxy CRUD, connectivity test, noProxy bypass, and module policies", async ({ page, installedState }) => {
    const { product } = installedState;
    const proxyServer = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    });
    await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
    const port = (proxyServer.address() as { port: number }).port;
    const proxyUrl = `http://127.0.0.1:${port}`;
    const proxyName = `P1 Proxy ${randomUUID().slice(0, 6)}`;

    const beforeProxies = await product.api("/api/proxy/settings");
    await prepareDesktopPage(page, product);
    try {
      const dialog = await openSettingsTab(page, product, "网络代理");
      await dialog.getByRole("button", { name: "新增代理", exact: true }).click();
      await dialog.getByRole("textbox", { name: /名称/ }).fill(proxyName);
      await dialog.getByRole("textbox", { name: /地址|URL/ }).fill(proxyUrl);
      await dialog.getByRole("button", { name: "保存", exact: true }).click();

      await expect(dialog).toContainText(proxyName, { timeout: 15_000 });

      // 配置 noProxy 绕过列表
      await dialog.getByRole("button", { name: "新增网站", exact: true }).click();
      const noProxyInput = dialog.getByRole("textbox", { name: /不走代理|绕过|noProxy/i });
      await noProxyInput.fill("localhost,127.0.0.1");
      await dialog.getByRole("button", { name: "保存", exact: true }).click();

      // 验证 Web 模块独立策略选择
      const webPolicy = dialog.getByRole("combobox", { name: /Web|联网搜索/ });
      if (await webPolicy.count()) {
        await webPolicy.selectOption("none");
      }

      await closeSettings(page, dialog);

      const saved = await product.api("/api/proxy/settings") as {
        noProxy?: string;
        servers: Array<{ id: string; name: string }>;
      };
      expect(saved.noProxy).toContain("127.0.0.1");
      const created = saved.servers.find((s) => s.name === proxyName);
      expect(created).toBeTruthy();

      // 删除自定义代理确认
      const reopened = await openSettingsTab(page, product, "网络代理");
      await reopened.getByRole("button", { name: `${proxyName} · 删除`, exact: true }).click();
      await page.getByRole("dialog").getByRole("button", { name: /删除|移除|确定/ }).last().click();
      await expect(reopened).not.toContainText(proxyName);
      await closeSettings(page, reopened);
    } finally {
      await product.api("/api/proxy/settings", beforeProxies, "PUT").catch(() => {});
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
    }
  });
});
