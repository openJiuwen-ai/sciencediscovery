// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P1-A Hyperbot Web Search settings (DeepSeek/Jina keys + DuckDuckGo/Bing) and Proxy settings (CRUD, connectivity test request routing, noProxy persistence, module policy).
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
    const before = await product.api("/api/web/settings") as {
      freeSearchEngines: { duckduckgo: boolean; bing: boolean };
      providers: Array<{ provider: string; hasApiKey: boolean }>;
    };
    await prepareDesktopPage(page, product);
    try {
      const dialog = await openSettingsTab(page, product, "联网搜索");
      await expect(dialog).toBeVisible();

      // 配置 DeepSeek 与 Jina Key
      await dialog.getByRole("button", { name: "DeepSeek · 配置密钥", exact: true }).click();
      await dialog.getByRole("textbox", { name: "API Key", exact: true }).fill(`sk-ds-${randomUUID().slice(0, 6)}`);
      await dialog.getByRole("button", { name: "保存", exact: true }).click();
      await expect(dialog.getByRole("button", { name: "DeepSeek · 删除", exact: true })).toBeVisible({ timeout: 10_000 });

      await dialog.getByRole("button", { name: "Jina · 配置密钥", exact: true }).click();
      await dialog.getByRole("textbox", { name: "API Key", exact: true }).fill(`sk-jina-${randomUUID().slice(0, 6)}`);
      await dialog.getByRole("button", { name: "保存", exact: true }).click();
      await expect(dialog.getByRole("button", { name: "Jina · 删除", exact: true })).toBeVisible({ timeout: 10_000 });

      // 切换 DuckDuckGo 与 Bing 开关（强制断言存在与持久化）
      const ddg = dialog.getByRole("switch", { name: "DuckDuckGo", exact: true });
      const bing = dialog.getByRole("switch", { name: "Bing", exact: true });
      await expect(ddg).toBeVisible();
      await expect(bing).toBeVisible();
      const ddgNext = (await ddg.getAttribute("aria-checked")) !== "true";
      const bingNext = (await bing.getAttribute("aria-checked")) !== "true";
      await ddg.click();
      await expect(ddg).toHaveAttribute("aria-checked", String(ddgNext), { timeout: 10_000 });
      await bing.click();
      await expect(bing).toHaveAttribute("aria-checked", String(bingNext), { timeout: 10_000 });

      await expect.poll(async () => {
        const s = await product.api("/api/web/settings") as { freeSearchEngines: { duckduckgo: boolean; bing: boolean } };
        return s.freeSearchEngines.duckduckgo === ddgNext && s.freeSearchEngines.bing === bingNext;
      }, { timeout: 15_000 }).toBe(true);
      await closeSettings(page, dialog);

      // 重开校验开关与密钥持久化，并移除 Jina Key
      const reopened = await openSettingsTab(page, product, "联网搜索");
      await expect(reopened.getByRole("button", { name: "DeepSeek · 删除", exact: true })).toBeVisible();
      await expect(reopened.getByRole("switch", { name: "DuckDuckGo", exact: true })).toHaveAttribute("aria-checked", String(ddgNext));
      await expect(reopened.getByRole("switch", { name: "Bing", exact: true })).toHaveAttribute("aria-checked", String(bingNext));
      await reopened.getByRole("button", { name: "Jina · 删除", exact: true }).click();
      await page.getByRole("dialog").getByRole("button", { name: /删除|移除|确定/ }).last().click();
      await expect(reopened.getByRole("button", { name: "Jina · 删除", exact: true })).toHaveCount(0);
      await expect.poll(async () => {
        const s = await product.api("/api/web/settings") as { providers: Array<{ provider: string; hasApiKey: boolean }> };
        return s.providers.some((p) => p.provider === "jina" && p.hasApiKey);
      }, { timeout: 10_000 }).toBe(false);
      await closeSettings(page, reopened);
    } finally {
      await product.api("/api/web/settings", {
        freeSearchEngines: before.freeSearchEngines,
        providerApiKeys: { deepseek: null, jina: null },
      }, "PUT").catch(() => {});
    }
  });

  test("E2E-PROXY-01-01/02/03 proxy CRUD, connectivity test routing, noProxy persistence, and Web module policy", async ({ page, installedState }) => {
    const { product } = installedState;
    const proxyHits: string[] = [];
    const proxyServer = createServer((req, res) => {
      proxyHits.push(`${req.method ?? "GET"} ${req.url ?? "/"}`);
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    });
    proxyServer.on("connect", (req, socket) => {
      proxyHits.push(`CONNECT ${req.url ?? ""}`);
      socket.write("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
      socket.end();
    });
    await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
    const port = (proxyServer.address() as { port: number }).port;
    const proxyUrl = `http://127.0.0.1:${port}`;
    const proxyName = `P1 Proxy ${randomUUID().slice(0, 6)}`;

    const beforeProxies = await product.api("/api/proxy/settings");
    const beforeWeb = await product.api("/api/web/settings") as { proxyPolicy: string };
    await prepareDesktopPage(page, product);
    try {
      const dialog = await openSettingsTab(page, product, "网络代理");
      await dialog.getByRole("button", { name: "新增代理", exact: true }).click();
      await dialog.getByRole("textbox", { name: /名称/ }).fill(proxyName);
      await dialog.getByRole("textbox", { name: /地址|URL/ }).fill(proxyUrl);
      await dialog.getByRole("button", { name: "保存", exact: true }).click();
      await expect(dialog).toContainText(proxyName, { timeout: 15_000 });

      // 触发真实“测试连接”，校验 POST /api/proxy/test 且请求确实经过本地代理
      const row = dialog.locator(".proxy-server-row", { hasText: proxyName });
      await expect(row.locator(".proxy-status")).toContainText("未测试");
      const testRes = page.waitForResponse((res) =>
        res.url().includes("/api/proxy/test") && res.request().method() === "POST");
      await dialog.getByRole("button", { name: "测试连接", exact: true }).click();
      expect((await testRes).status()).toBe(200);
      await expect(row.locator(".proxy-status")).not.toContainText(/未测试|连接测试中/, { timeout: 15_000 });
      expect(proxyHits.length).toBeGreaterThan(0);

      // 配置 noProxy 绕过列表
      await dialog.getByRole("button", { name: "新增网站", exact: true }).click();
      const noProxyInput = dialog.getByRole("textbox", { name: /不走代理|绕过|noProxy/i });
      await noProxyInput.fill("localhost,127.0.0.1");
      await dialog.getByRole("button", { name: "保存", exact: true }).click();

      // 验证 Web 模块独立策略选择（ListSelect 控件为 button）并强制校验持久化
      const webPolicyBtn = dialog.getByRole("button", { name: "内置 Web 搜索与读取", exact: true });
      await expect(webPolicyBtn).toBeVisible({ timeout: 10_000 });
      await webPolicyBtn.click();
      const webPolicyPut = page.waitForResponse((res) =>
        res.url().includes("/api/web/settings") && res.request().method() === "PUT");
      await page.getByRole("option", { name: "不使用代理", exact: true }).click();
      expect((await webPolicyPut).status()).toBe(200);

      await closeSettings(page, dialog);

      const saved = await product.api("/api/proxy/settings") as {
        noProxy?: string;
        servers: Array<{ id: string; name: string }>;
      };
      expect(saved.noProxy).toContain("127.0.0.1");
      expect(saved.servers.find((s) => s.name === proxyName)).toBeTruthy();

      const savedWeb = await product.api("/api/web/settings") as { proxyPolicy: string };
      expect(savedWeb.proxyPolicy).toBe("none");

      // 删除自定义代理确认
      const reopened = await openSettingsTab(page, product, "网络代理");
      await reopened.getByRole("button", { name: `${proxyName} · 删除`, exact: true }).click();
      await page.getByRole("dialog").getByRole("button", { name: /删除|移除|确定/ }).last().click();
      await expect(reopened).not.toContainText(proxyName);
      await closeSettings(page, reopened);
    } finally {
      await product.api("/api/web/settings", { proxyPolicy: beforeWeb.proxyPolicy }, "PUT").catch(() => {});
      await product.api("/api/proxy/settings", beforeProxies, "PUT").catch(() => {});
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
    }
  });
});
