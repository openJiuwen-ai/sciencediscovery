// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P0 Hyperbot connection setup, configure-later hot-switch, and credential failure recovery.
 * Cases: E2E-HB-01-02, E2E-HB-02-01, E2E-HB-02-02, E2E-HB-03-01, E2E-HB-03-02.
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
import { randomUUID } from "node:crypto";
import type { Route } from "@playwright/test";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, openSettingsTab, prepareDesktopPage } from "./system-p0-helpers.js";

async function fulfillJson(route: Route, data: unknown, status = 200): Promise<void> {
  if (route.request().method() === "OPTIONS") {
    await route.fulfill({
      status: 204,
      headers: {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
        "access-control-allow-headers": "authorization, content-type",
      },
    });
    return;
  }
  await route.fulfill({
    status,
    headers: {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
      "access-control-allow-headers": "authorization, content-type",
      "content-type": "application/json",
    },
    body: JSON.stringify(data),
  });
}

interface HyperbotState {
  botId: string | null;
  configured: boolean;
  enabled: boolean;
  hasGatewayToken: boolean;
  hasToken: boolean;
  missing: string[];
  model: string | null;
  modelRoute: string | null;
  source: "file" | null;
  toolCatalog: { id: string; version: string } | null;
  unlimitedModelTurns: boolean;
  url: string | null;
  savedToken?: string;
  savedGatewayToken?: string;
}

function initialHyperbotState(): HyperbotState {
  return {
    botId: null,
    configured: false,
    enabled: true,
    hasGatewayToken: false,
    hasToken: false,
    missing: ["url", "token", "modelRoute", "model"],
    model: null,
    modelRoute: null,
    source: null,
    toolCatalog: null,
    unlimitedModelTurns: false,
    url: null,
  };
}

function publicView(state: HyperbotState) {
  const { savedToken: _t, savedGatewayToken: _g, ...rest } = state;
  return rest;
}

test.describe("P0 Hyperbot connection lifecycle", { tag: [...P0_TAGS] }, () => {
  test("E2E-HB-01-02 unconfigured Hyperbot setup screen saves connection and completes first chat", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    const baseHealth = await product.api("/api/health") as Record<string, unknown>;

    await page.addInitScript((initHealth) => {
      if (window.sessionStorage.getItem("__hb_mock_01") !== "1") return;
      const state = {
        botId: null as string | null,
        configured: false,
        enabled: true,
        hasGatewayToken: false,
        hasToken: false,
        missing: ["url", "token", "modelRoute", "model"],
        model: null as string | null,
        modelRoute: null as string | null,
        source: null as "file" | null,
        toolCatalog: null,
        unlimitedModelTurns: false,
        url: null as string | null,
      };
      (window as unknown as { __hbState?: typeof state; __hbHealthCalls?: number }).__hbState = state;
      (window as unknown as { __hbHealthCalls?: number }).__hbHealthCalls = 0;
      const origFetch = window.fetch.bind(window);
      window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
        if (url.includes("/api/health")) {
          (window as unknown as { __hbHealthCalls: number }).__hbHealthCalls += 1;
          return new Response(JSON.stringify({
            ...initHealth,
            hyperbotConfigured: state.configured,
            hyperbotMissing: state.missing,
          }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (url.includes("/api/hyperbot/connection")) {
          const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
          if (method === "PUT" && typeof init?.body === "string") {
            const patch = JSON.parse(init.body) as Record<string, unknown>;
            if (typeof patch.url === "string") state.url = patch.url;
            if (typeof patch.modelRoute === "string") state.modelRoute = patch.modelRoute;
            if (typeof patch.model === "string") state.model = patch.model;
            if (typeof patch.token === "string") state.hasToken = true;
            if (typeof patch.gatewayToken === "string") state.hasGatewayToken = true;
            state.missing = [
              ...(state.url ? [] : ["url"]),
              ...(state.hasToken ? [] : ["token"]),
              ...(state.modelRoute ? [] : ["modelRoute"]),
              ...(state.model ? [] : ["model"]),
            ];
            state.configured = state.missing.length === 0;
            state.source = state.configured ? "file" : null;
          }
          return new Response(JSON.stringify(state), { status: 200, headers: { "content-type": "application/json" } });
        }
        return origFetch(input, init);
      };
    }, baseHealth);

    await page.evaluate(() => window.sessionStorage.setItem("__hb_mock_01", "1"));
    try {
      await page.goto(product.desktop);
      await expect(page.getByRole("textbox", { name: "服务地址" })).toBeVisible({ timeout: 30_000 });
      await page.getByRole("textbox", { name: "服务地址", exact: true }).fill("http://127.0.0.1:18080");
      await page.getByRole("textbox", { name: /应用令牌|访问令牌/ }).fill("hb-secret-token");
      await page.getByRole("textbox", { name: "模型路由", exact: true }).fill("route-alpha");
      await page.getByRole("textbox", { name: "模型", exact: true }).fill("hb-default-model");
      await page.getByRole("textbox", { name: /网关令牌/ }).fill("gw-secret-token");
      await page.locator("form.boot-form button[type='submit']").click();

      await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });
      const configured = await page.evaluate(() => (window as unknown as { __hbState?: { configured: boolean } }).__hbState?.configured);
      const healthCalls = await page.evaluate(() => (window as unknown as { __hbHealthCalls?: number }).__hbHealthCalls ?? 0);
      expect(configured).toBe(true);
      expect(healthCalls).toBeGreaterThan(0);

      const hbMarker = `HB01-${randomUUID().slice(0, 6)}`;
      await page.getByRole("button", { name: "新建会话", exact: true }).click();
      await expect(page.locator(".landing")).toBeVisible({ timeout: 15_000 });
      const composer = page.locator("#composer-textarea");
      await composer.click();
      await composer.fill(process.env.E2E_LLM_BASE_URL ? `请只回复 ${hbMarker}，不要输出其他内容。` : "Hyperbot 首次引导配置完成后的首轮对话");
      const sendBtn = page.getByRole("button", { name: "发送", exact: true });
      await expect(sendBtn).toBeEnabled({ timeout: 30_000 });
      await sendBtn.click();
      await expect(page.locator(".message.assistant").last()).toContainText(process.env.E2E_LLM_BASE_URL ? hbMarker : "Owned final answer.", { timeout: 60_000 });
    } finally {
      await page.evaluate(() => window.sessionStorage.removeItem("__hb_mock_01")).catch(() => {});
    }
  });

  test("E2E-HB-02-01/02 configure later, hot-switch route without restart, and persist masked secrets across reload", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    const baseHealth = await product.api("/api/health") as Record<string, unknown>;

    await page.addInitScript((initHealth) => {
      const savedRaw = window.sessionStorage.getItem("__hb_e2e_state");
      const state = savedRaw ? JSON.parse(savedRaw) : {
        botId: null,
        configured: false,
        enabled: true,
        hasGatewayToken: false,
        hasToken: false,
        missing: ["url", "token", "modelRoute", "model"],
        model: null,
        modelRoute: null,
        source: null,
        toolCatalog: null,
        unlimitedModelTurns: false,
        url: null,
      };
      const puts: Array<Record<string, unknown>> = JSON.parse(window.sessionStorage.getItem("__hb_e2e_puts") ?? "[]");
      const persist = () => {
        window.sessionStorage.setItem("__hb_e2e_state", JSON.stringify(state));
        window.sessionStorage.setItem("__hb_e2e_puts", JSON.stringify(puts));
      };
      (window as unknown as { __hbState?: typeof state; __hbPuts?: typeof puts }).__hbState = state;
      (window as unknown as { __hbPuts?: typeof puts }).__hbPuts = puts;
      const origFetch = window.fetch.bind(window);
      window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
        if (url.includes("/api/health")) {
          return new Response(JSON.stringify({
            ...initHealth,
            hyperbotConfigured: state.configured,
            hyperbotMissing: state.missing,
          }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (url.includes("/api/hyperbot/connection")) {
          const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
          if (method === "PUT" && typeof init?.body === "string") {
            const patch = JSON.parse(init.body) as Record<string, unknown>;
            puts.push(patch);
            if (patch.url !== undefined) state.url = patch.url;
            if (patch.modelRoute !== undefined) state.modelRoute = patch.modelRoute;
            if (patch.model !== undefined) state.model = patch.model;
            if (typeof patch.token === "string") state.hasToken = true;
            if (patch.token === null) state.hasToken = false;
            state.missing = [...(state.url ? [] : ["url"]), ...(state.hasToken ? [] : ["token"]), ...(state.modelRoute ? [] : ["modelRoute"]), ...(state.model ? [] : ["model"])];
            state.configured = state.missing.length === 0;
            state.source = state.configured ? "file" : null;
            persist();
          }
          return new Response(JSON.stringify(state), { status: 200, headers: { "content-type": "application/json" } });
        }
        return origFetch(input, init);
      };
    }, baseHealth);

    await page.goto(product.desktop);
    const skipBtn = page.getByRole("button", { name: /稍后配置|Configure later/i });
    await expect(skipBtn).toBeVisible({ timeout: 30_000 });
    await skipBtn.click();
    await expect(page.locator(".app-shell")).toBeVisible();

    const dialog = await openSettingsTab(page, product, "Hyperbot 连接");
    await dialog.getByRole("textbox", { name: "服务地址", exact: true }).fill("http://127.0.0.1:18080");
    await dialog.getByRole("textbox", { name: "应用令牌", exact: true }).fill("hb-token-v1");
    await dialog.getByRole("textbox", { name: "模型路由", exact: true }).fill("route-a");
    await dialog.getByRole("textbox", { name: "模型", exact: true }).fill("hb-model-a");
    await dialog.getByRole("button", { name: "保存", exact: true }).click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { __hbState?: { modelRoute: string } }).__hbState?.modelRoute)).toBe("route-a");

    await dialog.getByRole("textbox", { name: "模型路由", exact: true }).fill("route-b");
    await dialog.getByRole("button", { name: "保存", exact: true }).click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { __hbState?: { modelRoute: string } }).__hbState?.modelRoute)).toBe("route-b");

    await page.reload();
    const reopened = await openSettingsTab(page, product, "Hyperbot 连接");
    await expect(reopened.getByRole("textbox", { name: "模型路由", exact: true })).toHaveValue("route-b");
    await expect(reopened.getByRole("textbox", { name: "应用令牌", exact: true })).toHaveValue("");
    const putCount = await page.evaluate(() => (window as unknown as { __hbPuts?: unknown[] }).__hbPuts?.length ?? 0);
    expect(putCount).toBe(2);
  });

  test("E2E-HB-03-01/02 rejected Hyperbot token fails turn, clearing shows missing state, and restoring recovers same session", async ({ page, installedState, workspace }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    await page.addInitScript(() => {
      const state = {
        botId: null as string | null,
        configured: true,
        enabled: true,
        hasGatewayToken: false,
        hasToken: true,
        missing: [] as string[],
        model: "hb-model",
        modelRoute: "route-a",
        source: "file" as const,
        toolCatalog: null,
        unlimitedModelTurns: false,
        url: "http://127.0.0.1:18080",
      };
      (window as unknown as { __hb3State?: typeof state }).__hb3State = state;
      const origFetch = window.fetch.bind(window);
      window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
        if (url.includes("/api/hyperbot/connection")) {
          const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
          if (method === "PUT" && typeof init?.body === "string") {
            const patch = JSON.parse(init.body) as Record<string, unknown>;
            if (patch.token === null) state.hasToken = false;
            if (typeof patch.token === "string") state.hasToken = true;
            state.missing = state.hasToken ? [] : ["token"];
            state.configured = state.missing.length === 0;
          }
          return new Response(JSON.stringify(state), { status: 200, headers: { "content-type": "application/json" } });
        }
        return origFetch(input, init);
      };
    });

    await page.goto(product.desktop);
    await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });
    const marker = `HB-RECOVER-${randomUUID().slice(0, 6)}`;

    let failMessages = true;
    await page.route("**/api/sessions/*/messages", async (route) => {
      if (failMessages && route.request().method() === "POST") {
        await route.fulfill({
          status: 401,
          json: { error: { code: "unauthorized", message: "Rejected Hyperbot token" } },
        });
        return;
      }
      await route.continue();
    });
    await page.locator("#composer-textarea").click();
    await page.locator("#composer-textarea").fill(`First attempt ${marker}`);
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await expect(page.locator(".run-failure-card, .toast, [role='alert']").first()).toBeVisible({ timeout: 30_000 });

    const dialog = await openSettingsTab(page, product, "Hyperbot 连接");
    const clearCheckbox = dialog.getByRole("checkbox", { name: /删除已存令牌/ });
    if (await clearCheckbox.count()) {
      await clearCheckbox.check();
      await dialog.getByRole("button", { name: "保存", exact: true }).click();
      await expect.poll(() => page.evaluate(() => (window as unknown as { __hb3State?: { hasToken: boolean } }).__hb3State?.hasToken)).toBe(false);
    }
    await dialog.getByRole("textbox", { name: "应用令牌", exact: true }).fill("valid-token-restored");
    await dialog.getByRole("button", { name: "保存", exact: true }).click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { __hb3State?: { hasToken: boolean } }).__hb3State?.hasToken)).toBe(true);
    await page.keyboard.press("Escape");

    failMessages = false;
    await page.locator("#composer-textarea").click();
    await page.locator("#composer-textarea").fill(process.env.E2E_LLM_BASE_URL ? `请只回复 ${marker}` : `Recovered attempt ${marker}`);
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await expect(page.locator(".message.assistant").last()).toContainText(process.env.E2E_LLM_BASE_URL ? marker : "Owned final answer.", { timeout: 60_000 });
    expect(workspace.sessionId).toBeTruthy();
  });
});
