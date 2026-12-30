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
import type { CustomMcpServerDetails, ProxyServer, ProxySettingsDetails, SandboxNetworkSettings, WebSettings } from "@sciencediscovery/schema";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, closeSettings, openSettingsTab, prepareDesktopPage } from "./system-p0-helpers.js";

async function startEchoServer(): Promise<{ child: ChildProcess; url: string }> {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../../test/fixtures/mcp-echo.mjs", import.meta.url)), "--http", "0"]);
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("MCP echo server startup timed out")), 30_000);
    child.once("error", (err) => { clearTimeout(timer); reject(err); });
    child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`MCP echo server exited (${code})`)); });
    child.stderr?.on("data", (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as { port?: number };
          if (typeof parsed.port === "number") { clearTimeout(timer); resolve(parsed.port); return; }
        } catch { /* ignore */ }
      }
    });
  }).catch((error: unknown) => { child.kill(); throw error; });
  return { child, url: `http://127.0.0.1:${port}/mcp` };
}

async function startRejectingProxy() {
  let requests = 0;
  const proxy = createNetServer((socket) => {
    socket.once("data", () => {
      requests++;
      socket.end("HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"p20\"\r\nContent-Length: 0\r\n\r\n");
    });
  });
  await new Promise<void>((resolve, reject) => {
    proxy.once("error", reject);
    proxy.listen(0, "127.0.0.1", resolve);
  });
  return {
    url: `http://127.0.0.1:${(proxy.address() as { port: number }).port}`,
    requests: () => requests,
    stop: () => new Promise<void>((done) => proxy.close(() => done())),
  };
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
    const proxy = await startRejectingProxy();
    const name = `P20 connection ${randomUUID().slice(0, 6)}`;
    let proxyId: string | undefined;
    try {
      await prepareDesktopPage(page, product);
      const created = await product.api("/api/proxy/servers", {
        kind: "custom_url", name, url: proxy.url.replace("://", `://user:${secret}@`),
      }, "POST") as ProxyServer;
      proxyId = created.id;
      const settings = await openSettingsTab(page, product, "网络代理");
      const row = settings.locator(".proxy-server-row").filter({ hasText: name });
      await expect(row).toContainText("已配置凭据");
      const testPath = "**/api/proxy/test";
      // Keep the built-in environment row from making a live network probe.
      await page.route(testPath, (route) => {
        const input = route.request().postDataJSON() as { mode: string };
        return input.mode === "environment"
          ? route.fulfill({ status: 200, json: { ok: false, message: "Environment probe disabled for this fixture" } })
          : route.continue();
      });
      try {
        const response = page.waitForResponse((reply) => new URL(reply.url()).pathname === "/api/proxy/test"
          && reply.request().postDataJSON()?.mode === "url");
        await settings.getByRole("button", { name: "测试连接", exact: true }).click();
        const result = await response;
        expect(result.status()).toBe(200);
        const body = await result.json() as { ok: boolean; message?: string };
        expect(body.ok).toBe(false);
        expect(body.message).toBeTruthy();
        expect(JSON.stringify(body)).not.toContain(secret);
        await expect(row.locator(".proxy-status.is-failed")).toContainText("连接失败");
        await expect(row.locator(".proxy-status-reason")).toHaveText(body.message!);
        await expect(row).not.toContainText(secret);
        expect(proxy.requests()).toBeGreaterThan(0);
      } finally {
        await page.unroute(testPath);
        await closeSettings(page, settings);
      }
    } finally {
      await proxy.stop();
      if (proxyId) await product.api(`/api/proxy/servers/${encodeURIComponent(proxyId)}`, undefined, "DELETE");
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
      const form = page.getByRole("dialog", { name: "新增代理", exact: true });
      await form.getByRole("button", { name: "保存", exact: true }).click();
      await expect(form.getByRole("alert")).toContainText(/http.*https.*socks5/i);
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
    const created = await product.api("/api/proxy/servers", { kind: "custom_url", name: proxyName, url: "http://127.0.0.1:18081" }, "POST") as ProxyServer;
    let deleted = false;
    try {
      await prepareDesktopPage(page, product);
      const settings = await openSettingsTab(page, product, "网络代理");
      const row = settings.locator(".proxy-server-row").filter({ hasText: proxyName });
      await row.getByRole("button", { name: `${proxyName} · 删除`, exact: true }).click();
      const confirm = page.getByRole("dialog", { name: `删除代理「${proxyName}」？` });
      await confirm.getByRole("button", { name: "删除", exact: true }).click();
      await expect(row).toHaveCount(0);
      deleted = true;
      await page.reload();
      const reopened = await openSettingsTab(page, product, "网络代理");
      await expect(reopened.locator(".proxy-server-list")).toBeVisible();
      await expect(reopened.locator(".proxy-server-row").filter({ hasText: proxyName })).toHaveCount(0);
      const state = await product.api("/api/proxy/settings") as ProxySettingsDetails;
      expect(state.servers.some((server) => server.id === created.id)).toBe(false);
      await closeSettings(page, reopened);
    } finally {
      if (!deleted) await product.api(`/api/proxy/servers/${encodeURIComponent(created.id)}`, undefined, "DELETE");
    }
  });

  test("E2E-P20-PROXY-05 configured bypass persists and loopback MCP stays direct under an active proxy", async ({ installedState }) => {
    const { product } = installedState;
    const before = await product.api("/api/proxy/settings") as ProxySettingsDetails;
    const proxy = await startRejectingProxy();
    let echo: Awaited<ReturnType<typeof startEchoServer>> | undefined;
    let proxyId: string | undefined;
    let serverId: string | undefined;
    try {
      echo = await startEchoServer();
      const suffix = randomUUID().slice(0, 6);
      const saved = await product.api("/api/proxy/servers", {
        kind: "custom_url", name: `P20 bypass relay ${suffix}`, url: proxy.url,
      }, "POST") as ProxyServer;
      proxyId = saved.id;
      const active = { defaultPolicy: `proxy:${proxyId}`, noProxy: "127.0.0.1,localhost,::1" };
      expect(await product.api("/api/proxy/settings", active, "PUT", 200)).toMatchObject(active);
      expect(await product.api("/api/proxy/settings")).toMatchObject(active);
      const input = {
        enabled: false,
        name: `P20 bypass MCP ${suffix}`,
        transport: "http",
        url: "http://p20-route.invalid/mcp",
      };
      const mcp = await product.api("/api/mcp/servers", input, "POST") as CustomMcpServerDetails;
      serverId = mcp.id;
      const endpoint = `/api/mcp/servers/${encodeURIComponent(serverId)}`;
      const probe = () => product.api(`${endpoint}/test`, {}, "POST") as Promise<CustomMcpServerDetails>;
      await probe();
      const proxied = proxy.requests();
      expect(proxied).toBeGreaterThan(0);
      await product.api(endpoint, { ...input, enabled: true, url: echo.url }, "PUT");
      const direct = await probe();
      expect(direct.status, direct.error).toBe("ready");
      expect(direct.tools).toContainEqual(expect.objectContaining({ name: "echo" }));
      expect(proxy.requests()).toBe(proxied);
    } finally {
      try {
        if (serverId) await product.api(`/api/mcp/servers/${encodeURIComponent(serverId)}`, undefined, "DELETE");
      } finally {
        try {
          if (proxyId) {
            await product.api("/api/proxy/settings", { defaultPolicy: before.defaultPolicy, noProxy: before.noProxy ?? "" }, "PUT", 200);
            await product.api(`/api/proxy/servers/${encodeURIComponent(proxyId)}`, undefined, "DELETE");
            const restored = await product.api("/api/proxy/settings") as ProxySettingsDetails;
            expect({ defaultPolicy: restored.defaultPolicy, noProxy: restored.noProxy }).toEqual({
              defaultPolicy: before.defaultPolicy, noProxy: before.noProxy,
            });
          }
        } finally {
          echo?.child.kill();
          await proxy.stop();
        }
      }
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

  test("E2E-P20-WEB-03 concurrent web settings writes persist both distinct changes", async ({ installedState }) => {
    const { product } = installedState;
    const path = "/api/web/settings";
    const before = await product.api(path) as WebSettings;
    const fetchChange = { fetchProvider: before.fetchProvider === "jina" ? "tavily" : "jina" };
    const searchChange = { freeSearchEngines: { ...before.freeSearchEngines, duckduckgo: !before.freeSearchEngines.duckduckgo } };
    try {
      const writes = await Promise.allSettled([
        product.api(path, fetchChange, "PUT", 200),
        product.api(path, searchChange, "PUT", 200),
      ]);
      for (const write of writes) if (write.status === "rejected") throw write.reason;
      expect(await product.api(path)).toMatchObject({ ...fetchChange, ...searchChange });
    } finally {
      await product.api(path, { fetchProvider: before.fetchProvider, freeSearchEngines: before.freeSearchEngines }, "PUT", 200);
    }
  });

  test("E2E-P20-NET-01 Sandbox Network mode switches persist across reopen", async ({ page, installedState }) => {
    const { product } = installedState;
    const path = "/api/sandbox-network-settings";
    const before = await product.api(path) as SandboxNetworkSettings;
    const nextMode = before.mode === "none" ? "domain-allowlist" : "none";
    const label = nextMode === "none" ? "无网络" : "域名白名单";
    try {
      if (nextMode === "domain-allowlist" && before.allowedDomains.length === 0) {
        await product.api(path, { ...before, allowedDomains: ["example.invalid"] }, "PUT", 200);
      }
      await prepareDesktopPage(page, product);
      const dialog = await openSettingsTab(page, product, "沙箱网络");
      const card = dialog.getByRole("button", { name: label, exact: true });
      await expect(card).toHaveAttribute("aria-pressed", "false");
      await card.click();
      await expect(card).toHaveAttribute("aria-pressed", "true");
      await expect.poll(async () => (await product.api(path)).mode).toBe(nextMode);
      await closeSettings(page, dialog);
      await page.reload();
      const reopened = await openSettingsTab(page, product, "沙箱网络");
      await expect(reopened.getByRole("button", { name: label, exact: true })).toHaveAttribute("aria-pressed", "true");
      await closeSettings(page, reopened);
    } finally {
      await product.api(path, before, "PUT", 200);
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

  test("E2E-P20-NET-03 the desktop Control API still creates and reads projects with sandbox mode none", async ({ installedState }) => {
    const { product } = installedState;
    const path = "/api/sandbox-network-settings";
    const before = await product.api(path) as SandboxNetworkSettings;
    let projectId: string | undefined;
    try {
      await product.api(path, { ...before, mode: "none" }, "PUT", 200);
      expect(await product.api(path)).toMatchObject({ mode: "none" });
      const name = `P20 local project ${randomUUID().slice(0, 6)}`;
      const created = await product.api("/api/projects", { name }, "POST", 201) as { project: { id: string } };
      projectId = created.project.id;
      const projects = await product.api("/api/projects") as Array<{ id: string; name: string }>;
      expect(projects).toContainEqual(expect.objectContaining({ id: projectId, name }));
    } finally {
      try {
        if (projectId) await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE");
      } finally {
        await product.api(path, before, "PUT", 200);
      }
    }
  });
});
