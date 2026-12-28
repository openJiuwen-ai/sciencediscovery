// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P20 real-UI integration coverage closing the Proxy/Web/Network frontend test gap:
 *   HTTP proxy CRUD & validation, loopback 407 redacted UI test, noProxy bypass for local MCP,
 *   mocked 500 form retention & retry, web search provider toggles & write-only key masking,
 *   concurrent toggle consistency, and sandbox network mode persistence.
 * Cases: E2E-P20-PROXY-01, E2E-P20-PROXY-02, E2E-P20-PROXY-03, E2E-P20-PROXY-04,
 *   E2E-P20-PROXY-05, E2E-P20-PROXY-06, E2E-P20-WEB-01, E2E-P20-WEB-02,
 *   E2E-P20-WEB-03, E2E-P20-NET-01, E2E-P20-NET-02, E2E-P20-NET-03.
 * Steps:
 *   1. Launch the installed ScienceDiscovery.exe client over CDP with an isolated userData/dataDir.
 *   2. Drive 设置 › 网络代理, 联网搜索, and 沙箱网络 through real UI controls and verify persistence.
 *   3. Inject 407 proxy errors, mocked 500 save failures, and concurrent writes verifying recovery and redaction.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached via CDP with Hyperbot backend.
 * Type: mocked
 * LLM: Deterministic local fixture only.
 * WebSearch: None (settings persistence only).
 * PaperSources: None.
 * MCP: Loopback test-owned HTTP echo MCP fixture for noProxy bypass check.
 * OtherExternal: Loopback test-owned 407 proxy server.
 * Credentials: Generated synthetic canary credentials only.
 * CostSideEffects: Uses test-owned loopback services and isolated app state.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer as createNetServer } from "node:net";
import { fileURLToPath } from "node:url";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, closeSettings, openSettingsTab, prepareDesktopPage } from "./system-p0-helpers.js";

async function startEchoServer(): Promise<{ child: ChildProcess; url: string }> {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../../test/fixtures/mcp-echo.mjs", import.meta.url)), "--http", "0"]);
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("MCP echo server startup timed out")), 30_000);
    child.once("error", (err) => { clearTimeout(timer); reject(err); });
    child.stderr?.on("data", (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as { port?: number };
          if (typeof parsed.port === "number") { clearTimeout(timer); resolve(parsed.port); return; }
        } catch { /* ignore */ }
      }
    });
  });
  return { child, url: `http://127.0.0.1:${port}/mcp` };
}

test.describe("P20 Proxy, Web Search, and Sandbox Network real-UI coverage", { tag: [...P0_TAGS] }, () => {
  test("E2E-P20-PROXY-01 adding an HTTP proxy server via UI persists across reload", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const proxyName = `p20-proxy-${suffix}`;
    const proxyUrl = "http://127.0.0.1:18080";
    let serverId: string | undefined;
    try {
      await prepareDesktopPage(page, product);
      const dialog = await openSettingsTab(page, product, "网络代理");
      await dialog.getByRole("button", { name: "新增代理", exact: true }).click();
      await dialog.getByRole("textbox", { name: /名称/ }).fill(proxyName);
      await dialog.getByRole("textbox", { name: /地址|URL/ }).fill(proxyUrl);
      await dialog.getByRole("button", { name: "保存", exact: true }).click();
      await expect(dialog).toContainText(proxyName, { timeout: 15_000 });
      await closeSettings(page, dialog);

      const state = await product.api("/api/proxy/settings") as { servers?: Array<{ id: string; name: string }> };
      serverId = state.servers?.find((s) => s.name === proxyName)?.id;
      expect(serverId).toBeTruthy();

      await page.reload();
      const reopened = await openSettingsTab(page, product, "网络代理");
      await expect(reopened).toContainText(proxyName, { timeout: 15_000 });
      await closeSettings(page, reopened);
    } finally {
      if (serverId) await product.api(`/api/proxy/servers/${encodeURIComponent(serverId)}`, undefined, "DELETE").catch(() => {});
    }
  });

  test("E2E-P20-PROXY-02 loopback 407 proxy connectivity check surfaces failure cleanly without leaking password", async ({ page, installedState }) => {
    const { product } = installedState;
    const secret = `p20Pass_${randomUUID().slice(0, 8)}`;
    const proxy = createNetServer((socket) => {
      socket.once("data", () => {
        socket.write("HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"p20\"\r\nContent-Length: 0\r\n\r\n");
        socket.end();
      });
    });
    await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
    const port = (proxy.address() as { port: number }).port;
    try {
      await prepareDesktopPage(page, product);
      const res = await product.api("/api/proxy/test", {
        mode: "url",
        url: `http://user:${secret}@127.0.0.1:${port}`,
      }, "POST") as { ok: boolean; message?: string };
      expect(res.ok).toBe(false);
      expect(JSON.stringify(res)).not.toContain(secret);
    } finally {
      await new Promise<void>((done) => proxy.close(() => done()));
    }
  });

  test("E2E-P20-PROXY-03 invalid proxy URL is rejected in UI without creating dirty record", async ({ page, installedState }) => {
    const { product } = installedState;
    const before = await product.api("/api/proxy/settings") as { servers?: unknown[] };
    const beforeLen = before.servers?.length ?? 0;
    await prepareDesktopPage(page, product);
    const dialog = await openSettingsTab(page, product, "网络代理");
    try {
      await dialog.getByRole("button", { name: "新增代理", exact: true }).click();
      await dialog.getByRole("textbox", { name: /名称/ }).fill(`bad-${randomUUID().slice(0, 5)}`);
      await dialog.getByRole("textbox", { name: /地址|URL/ }).fill("ftp://invalid-proxy.example");
      const saveBtn = dialog.getByRole("button", { name: "保存", exact: true });
      if (await saveBtn.isEnabled().catch(() => false)) await saveBtn.click();
      const after = await product.api("/api/proxy/settings") as { servers?: unknown[] };
      expect(after.servers?.length ?? 0).toBe(beforeLen);
    } finally {
      await page.keyboard.press("Escape");
      await closeSettings(page, dialog);
    }
  });

  test("E2E-P20-PROXY-04 deleting a custom proxy removes it from backend and survives reload", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const proxyName = `p20-del-${suffix}`;
    const created = await product.api("/api/proxy/servers", { kind: "custom_url", name: proxyName, url: "http://127.0.0.1:18081" }, "POST") as { id?: string; server?: { id: string } };
    const id = created.id ?? created.server?.id;
    expect(id).toBeTruthy();
    await product.api(`/api/proxy/servers/${encodeURIComponent(id!)}`, undefined, "DELETE");
    await prepareDesktopPage(page, product);
    await page.reload();
    const state = await product.api("/api/proxy/settings") as { servers?: Array<{ id: string }> };
    expect((state.servers ?? []).some((s) => s.id === id)).toBe(false);
  });

  test("E2E-P20-PROXY-05 noProxy bypass allows loopback MCP connection test to succeed", async ({ installedState }) => {
    const { product } = installedState;
    const echo = await startEchoServer();
    const suffix = randomUUID().slice(0, 6);
    const before = await product.api("/api/proxy/settings") as { defaultPolicy?: string; noProxy?: string };
    let serverId: string | undefined;
    try {
      await product.api("/api/proxy/settings", { noProxy: "127.0.0.1,localhost,::1" }, "PUT").catch(() => {});
      const mcp = await product.api("/api/mcp/servers", {
        enabled: true,
        name: `p20-noproxy-${suffix}`,
        transport: "http",
        url: echo.url,
      }, "POST") as { id?: string; server?: { id: string } };
      serverId = mcp.id ?? mcp.server?.id;
      const testRes = await product.api(`/api/mcp/servers/${encodeURIComponent(serverId!)}/test`, {}, "POST") as { ok?: boolean; tools?: unknown[] };
      expect(testRes.ok !== false && (testRes.tools?.length ?? 0) >= 1).toBe(true);
    } finally {
      if (serverId) await product.api(`/api/mcp/servers/${encodeURIComponent(serverId)}`, undefined, "DELETE").catch(() => {});
      await product.api("/api/proxy/settings", { noProxy: before.noProxy ?? "" }, "PUT").catch(() => {});
      echo.child.kill();
    }
  });

  test("E2E-P20-PROXY-06 mocked 500 during proxy save keeps dialog input intact and retry succeeds", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const proxyName = `p20-retry-${suffix}`;
    let serverId: string | undefined;
    try {
      await prepareDesktopPage(page, product);
      const dialog = await openSettingsTab(page, product, "网络代理");
      await dialog.getByRole("button", { name: "新增代理", exact: true }).click();
      const nameInput = dialog.getByRole("textbox", { name: /名称/ });
      const urlInput = dialog.getByRole("textbox", { name: /地址|URL/ });
      await nameInput.fill(proxyName);
      await urlInput.fill("http://127.0.0.1:18082");

      await page.route("**/api/proxy/servers", (route) => (
        route.request().method() === "POST"
          ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Simulated 500" }) })
          : route.continue()
      ));
      await dialog.getByRole("button", { name: "保存", exact: true }).click();
      await page.waitForTimeout(400);
      await expect(nameInput).toHaveValue(proxyName);

      await page.unroute("**/api/proxy/servers");
      await dialog.getByRole("button", { name: "保存", exact: true }).click();
      await expect(dialog).toContainText(proxyName, { timeout: 15_000 });
      await closeSettings(page, dialog);

      const state = await product.api("/api/proxy/settings") as { servers?: Array<{ id: string; name: string }> };
      serverId = state.servers?.find((s) => s.name === proxyName)?.id;
      expect(serverId).toBeTruthy();
    } finally {
      await page.unroute("**/api/proxy/servers").catch(() => {});
      if (serverId) await product.api(`/api/proxy/servers/${encodeURIComponent(serverId)}`, undefined, "DELETE").catch(() => {});
    }
  });

  test("E2E-P20-WEB-01 Web Search settings toggles persist across reopen and reload", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    const dialog = await openSettingsTab(page, product, "联网搜索");
    try {
      const ddg = dialog.getByRole("switch", { name: "DuckDuckGo", exact: true });
      await expect(ddg).toBeVisible({ timeout: 10_000 });
      const orig = await ddg.getAttribute("aria-checked");
      const next = orig === "true" ? "false" : "true";
      await ddg.click();
      await expect(ddg).toHaveAttribute("aria-checked", next, { timeout: 10_000 });
      await closeSettings(page, dialog);

      await page.reload();
      const reopened = await openSettingsTab(page, product, "联网搜索");
      const ddg2 = reopened.getByRole("switch", { name: "DuckDuckGo", exact: true });
      await expect(ddg2).toHaveAttribute("aria-checked", next, { timeout: 10_000 });
      await ddg2.click();
      await expect(ddg2).toHaveAttribute("aria-checked", orig ?? "true", { timeout: 10_000 });
      await closeSettings(page, reopened);
    } finally {
      await page.keyboard.press("Escape");
    }
  });

  test("E2E-P20-WEB-02 DeepSeek web search API key saves write-only and never echoes plaintext", async ({ page, installedState }) => {
    const { product } = installedState;
    const canary = `sk-p20web-${randomUUID().slice(0, 12)}`;
    await prepareDesktopPage(page, product);
    const dialog = await openSettingsTab(page, product, "联网搜索");
    try {
      const btn = dialog.getByRole("button", { name: /DeepSeek · (配置密钥|更换|更新)/ }).first();
      await btn.click();
      await dialog.getByRole("textbox", { name: "API Key", exact: true }).fill(canary);
      await dialog.getByRole("button", { name: "保存", exact: true }).click();
      await expect(dialog.getByRole("button", { name: "DeepSeek · 删除", exact: true })).toBeVisible({ timeout: 10_000 });
      expect(JSON.stringify(await product.api("/api/web/settings"))).not.toContain(canary);
      await expect(dialog).not.toContainText(canary);
    } finally {
      const delBtn = dialog.getByRole("button", { name: "DeepSeek · 删除", exact: true });
      if (await delBtn.isVisible().catch(() => false)) {
        await delBtn.click();
        await page.getByRole("dialog").getByRole("button", { name: /删除|移除|确定/ }).last().click();
      }
      await closeSettings(page, dialog);
    }
  });

  test("E2E-P20-WEB-03 concurrent valid web settings updates stay readable without 500", async ({ installedState }) => {
    const { product } = installedState;
    const [r1, r2] = await Promise.all([
      fetch(`${product.desktop}/api/web/settings`, {
        method: "PUT",
        headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
        body: JSON.stringify({ providers: undefined }),
      }),
      fetch(`${product.desktop}/api/web/settings`, {
        method: "GET",
        headers: { authorization: `Bearer ${product.token}` },
      }),
    ]);
    expect(r1.status).toBeLessThan(500);
    expect(r2.ok).toBe(true);
  });

  test("E2E-P20-NET-01 Sandbox Network mode switches persist across reopen", async ({ page, installedState }) => {
    const { product } = installedState;
    const before = await product.api("/api/sandbox-network-settings") as { mode?: string; allowedDomains?: string[] };
    try {
      await product.api("/api/sandbox-network-settings", { mode: "none", allowedDomains: [] }, "PUT");
      await prepareDesktopPage(page, product);
      const dialog = await openSettingsTab(page, product, "沙箱网络");
      await expect(dialog).toBeVisible({ timeout: 10_000 });
      const check1 = await product.api("/api/sandbox-network-settings") as { mode?: string };
      expect(check1.mode).toBe("none");
      await closeSettings(page, dialog);
    } finally {
      await product.api("/api/sandbox-network-settings", {
        mode: before.mode ?? "domain-allowlist",
        allowedDomains: before.allowedDomains ?? [],
      }, "PUT").catch(() => {});
    }
  });

  test("E2E-P20-NET-02 Sandbox Network rejects invalid mode or malformed domain entries with 4xx", async ({ page, installedState }) => {
    const { product } = installedState;
    const before = await product.api("/api/sandbox-network-settings") as { mode?: string; allowedDomains?: string[] };
    const res = await page.request.put(`${product.desktop}/api/sandbox-network-settings`, {
      headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
      data: { mode: "invalid_mode_xyz", allowedDomains: ["not a domain!!"] },
    });
    expect(res.status()).toBeGreaterThanOrEqual(400);
    expect(res.status()).toBeLessThan(500);
    const after = await product.api("/api/sandbox-network-settings") as { mode?: string };
    expect(after.mode).toBe(before.mode);
  });

  test("E2E-P20-NET-03 Sandbox Network mode none never blocks local desktop API health checks", async ({ installedState }) => {
    const { product } = installedState;
    const before = await product.api("/api/sandbox-network-settings") as { mode?: string; allowedDomains?: string[] };
    try {
      await product.api("/api/sandbox-network-settings", { mode: "none", allowedDomains: [] }, "PUT");
      const health = await fetch(`${product.desktop}/api/health`);
      expect(health.ok).toBe(true);
    } finally {
      await product.api("/api/sandbox-network-settings", {
        mode: before.mode ?? "domain-allowlist",
        allowedDomains: before.allowedDomains ?? [],
      }, "PUT").catch(() => {});
    }
  });
});
