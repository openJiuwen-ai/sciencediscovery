// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { expect } from "@playwright/test";
import { test } from "./helpers/e2e.ts";
import { cleanupJourney, createProjectAndSession, openProjectSession } from "./helpers/journeys.ts";
import { apiBaseUrl, authorizationHeader } from "./e2e-auth.js";

test.describe("LLM Wiki configuration journey", { tag: ["@isolation:global", "@category:e2e", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@sandbox:bubblewrap"] }, () => {
  test.use({ locale: "zh-CN", actionTimeout: 15_000 });

  /**
   * E2E-META
   * Purpose: A user sees that an unconfigured Wiki cannot be selected, can save a URL and token, and sees an unreachable service reported before asking the Agent.
   * Steps:
   * 1. Open built-in MCP settings and read the unconfigured state.
   * 2. Reject an origin that carries an API path.
   * 3. Save an unreachable origin and observe the unavailable status.
   * 4. Confirm the session picker cannot newly enable it.
   * 5. Remove the URL and observe the unconfigured status again.
   * Environment: Isolated local stack and data directory built from the candidate commit.
   * Type: mocked
   * LLM: none; no model endpoint is called.
   * WebSearch: none
   * PaperSources: none
   * MCP: bundled LLM Wiki bridge; the chosen loopback port has no Wiki service.
   * OtherExternal: none; non-local browser requests blocked by the standard fixture.
   * Credentials: E2E_API_TOKEN for the isolated instance and a synthetic Wiki token.
   * CostSideEffects: Writes and clears the isolated instance's Wiki settings; removes the temporary project.
   */
  test("Configure an unavailable LLM Wiki from the UI", { tag: "@mocked" }, async ({ page, journey }) => {
    journey.scenario({ goal: "Check whether a Wiki service is usable before enabling it in a conversation", preconditions: ["Isolated stack running", "No Wiki service on loopback port 9"] });
    await page.addInitScript(() => localStorage.setItem("science-agent-locale", "zh-CN"));
    const fixture = await createProjectAndSession(page, { projectName: `Wiki settings ${Date.now()}`, sessionTitle: "Wiki readiness" });
    const settings = page.getByRole("dialog", { name: "系统设置" }).locator(".mcp-settings");
    try {
      await openProjectSession(page, fixture);
      await journey.step("查看未配置状态", "内置 LLM Wiki 显示未配置", async () => {
        await page.getByRole("button", { name: /^系统设置/ }).click();
        await page.getByRole("dialog", { name: "系统设置" }).getByRole("navigation", { name: "设置分组" }).getByRole("button", { name: /^MCP 服务器/ }).click();
        await settings.getByRole("tab", { name: /内置数据源/ }).click();
        await expect(settings.locator(".mcp-builtin").filter({ hasText: "LLM Wiki" })).toContainText("未配置");
      });
      await journey.step("拒绝无效地址", "含 API 路径的地址不会被保存", async () => {
        await settings.getByLabel("Wiki HTTP 地址").fill("http://127.0.0.1:9/api/v1");
        await settings.getByRole("button", { name: "保存并检查" }).click();
        await expect(settings.getByRole("alert")).toContainText("origin");
      });
      await journey.step("保存无法连接的服务", "设置保存但状态显示不可用，令牌不在 API 响应中泄漏", async () => {
        await settings.getByLabel("Wiki HTTP 地址").fill("http://127.0.0.1:9");
        await settings.getByLabel("Bearer 令牌").fill("fixture-secret");
        await settings.getByRole("button", { name: "保存并检查" }).click();
        await expect(settings.locator(".mcp-builtin").filter({ hasText: "LLM Wiki" })).toContainText("不可用");
        const response = await page.request.get(`${apiBaseUrl()}/api/mcp/llm-wiki/settings`, { headers: authorizationHeader() });
        expect(await response.json()).toEqual({ url: "http://127.0.0.1:9", hasToken: true });
      });
      await journey.step("检查会话入口", "不可用的 Wiki 无法被新勾选", async () => {
        await page.getByRole("dialog", { name: "系统设置" }).getByRole("button", { name: "取消并关闭" }).first().click();
        await page.locator(".connector-picker-trigger").click();
        const wiki = page.locator(".connector-picker-popover li").filter({ hasText: "LLM Wiki" });
        await expect(wiki.locator("input[type=checkbox]")).toBeDisabled();
      });
      await journey.step("移除地址", "返回未配置状态并清除已存令牌", async () => {
        const response = await page.request.put(`${apiBaseUrl()}/api/mcp/llm-wiki/settings`, {
          headers: authorizationHeader(), data: { url: "", token: null },
        });
        expect(response.ok()).toBe(true);
        expect(await response.json()).toEqual({ url: "", hasToken: false });
      });
    } finally {
      await page.request.put(`${apiBaseUrl()}/api/mcp/llm-wiki/settings`, { headers: authorizationHeader(), data: { url: "", token: "" } }).catch(() => undefined);
      await cleanupJourney(page, fixture);
    }
  });
});
