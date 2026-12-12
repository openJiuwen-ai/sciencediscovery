// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import type { ChildProcess } from "node:child_process";
import { expect } from "@playwright/test";
import { test } from "./helpers/e2e.ts";
import { api, openDesktopSession, seedDesktopOrigin, startDesktopEntry, stopDesktopEntry } from "./helpers/desktop-evolve.ts";
import { cleanupJourney, createProjectAndSession, scriptedModel, type JourneyFixture } from "./helpers/journeys.ts";

test.describe("Desktop proxy layout and bypass editing", { tag: ["@isolation:global", "@fixture:standard", "@category:e2e", "@os:linux", "@arch:amd64", "@model:mock", "@status:reviewed"] }, () => {
  let entry: ChildProcess | undefined;
  test.beforeAll(async () => { entry = await startDesktopEntry(); });
  test.afterAll(async () => { await stopDesktopEntry(entry); });
  for (const locale of ["zh-CN", "en"] as const) {
    /**
     * E2E-META
     * Purpose: Review proxy settings spacing and edit bypass hosts without losing the default route.
     * Steps:
     *   1. Open the proxy page and measure its expanded and collapsed content widths.
     *   2. Open and dismiss the policy menu with the keyboard; cancel then save a bypass host.
     *   3. Reload to verify persistence, remove the host and inspect a narrow layout.
     * Environment: Isolated API at E2E_BASE_URL; desktop Vite; pinned Chromium; 1920x1080 and 900x720 CSS pixels, DPR1.
     * Type: mocked
     * LLM: Local stub for bootstrap only; no Run or model request.
     * WebSearch: none
     * PaperSources: none
     * MCP: registry display only; no invocation.
     * OtherExternal: none; no proxy connectivity test.
     * Credentials: Isolated E2E_API_TOKEN and synthetic local model token.
     * CostSideEffects: Temporarily changes isolated proxy bypass settings, restores them and removes owned bootstrap records.
     */
    test(`${locale}: proxy spacing and persistent bypass edits`, { tag: "@mocked" }, async ({ page, journey }) => {
      const zh = locale === "zh-CN";
      const w = zh ? { settings: "设置", proxies: "网络代理", add: "新增网站", bypass: "绕过代理", save: "保存", cancel: "取消", remove: "删除", policy: "默认策略" }
        : { settings: "Settings", proxies: "Network proxies", add: "Add website", bypass: "Bypass proxy", save: "Save", cancel: "Cancel", remove: "Delete", policy: "Default policy" };
      const model = await scriptedModel([{ text: "No model call expected" }]);
      let fixture: JourneyFixture | undefined;
      const baseline = await api<{ defaultPolicy: string; noProxy?: string }>(page, "/api/proxy/settings");
      const host = `proxy-layout-${locale}.example.test`;
      const settings = page.getByRole("dialog", { name: w.settings, exact: true });
      const open = async () => {
        await page.getByRole("button", { name: w.settings, exact: true }).click();
        await settings.getByRole("button", { name: w.proxies, exact: true }).click();
      };
      journey.scenario({ goal: "Inspect centered proxy settings and persist one bypass host without changing the default policy.", preconditions: ["Isolated API and desktop entry", `${locale}; 1920x1080 and 900x720; DPR1; no external services`] });
      try {
        fixture = await createProjectAndSession(page, { model: { apiToken: model.apiToken, baseUrl: model.baseUrl, model: model.model, name: `Proxy layout ${locale}` }, projectName: `Proxy layout ${locale}`, sessionTitle: `Proxy layout ${locale}` });
        await seedDesktopOrigin(page);
        await page.addInitScript(locale => localStorage.setItem("sciencediscovery-desktop:locale", locale), locale);
        await page.setViewportSize({ width: 1920, height: 1080 });
        await openDesktopSession(page, fixture);
        await journey.step("1. Expanded proxy settings", "Four sections share a centered 1200px content area and 32px header gap.", async () => {
          await open();
          const content = settings.locator(".proxy-settings");
          await expect(content).toBeVisible();
          expect(Math.round((await content.boundingBox())!.width)).toBe(1200);
          const layout = await settings.locator(".is-proxy-page").evaluate(element => {
            const head = element.querySelector(".settings-detail-header")!.getBoundingClientRect();
            const content = element.querySelector(".proxy-settings")!.getBoundingClientRect();
            const box = element.getBoundingClientRect();
            return { gap: content.top - head.bottom, left: content.left - box.left, right: box.right - content.right };
          });
          expect(layout.gap).toBe(32); expect(Math.abs(layout.left - layout.right)).toBeLessThanOrEqual(18);
        });
        await journey.step("2. Collapsed sidebar and policy menu", "The content grows to 1400px; Escape closes only the policy menu.", async () => {
          await settings.locator(".settings-nav-head .side-toggle").click();
          expect(Math.round((await settings.locator(".proxy-settings").boundingBox())!.width)).toBe(1400);
          const policy = settings.getByRole("button", { name: w.policy, exact: true });
          await policy.click(); await expect(page.getByRole("listbox")).toBeVisible();
          await page.keyboard.press("Escape"); await expect(page.getByRole("listbox")).toHaveCount(0); await expect(settings).toBeVisible();
        });
        await journey.step("3. Cancel then save a bypass host", "Cancel leaves settings unchanged; saving adds only the requested host.", async () => {
          await settings.getByRole("button", { name: w.add, exact: true }).click();
          const modal = page.getByRole("dialog", { name: w.bypass, exact: true });
          await modal.getByRole("button", { name: w.cancel, exact: true }).click();
          expect(await api(page, "/api/proxy/settings")).toEqual(baseline);
          await settings.getByRole("button", { name: w.add, exact: true }).click();
          await modal.getByRole("textbox", { name: w.bypass, exact: true }).fill(host);
          await modal.getByRole("button", { name: w.save, exact: true }).click();
          await expect(modal).toHaveCount(0); await expect(settings.getByText(host, { exact: true })).toBeVisible();
          expect((await api<typeof baseline>(page, "/api/proxy/settings")).defaultPolicy).toBe(baseline.defaultPolicy);
        });
        await journey.step("4. Reload, narrow layout and remove", "The saved host survives reload and its removal remains reachable at 900px.", async () => {
          await page.reload(); await open(); await expect(settings.getByText(host, { exact: true })).toBeVisible();
          await page.setViewportSize({ width: 900, height: 720 });
          const remove = settings.getByRole("button", { name: `${host} · ${w.remove}`, exact: true });
          await remove.scrollIntoViewIfNeeded(); await expect(remove).toBeInViewport(); await remove.click();
          await expect(settings.getByText(host, { exact: true })).toHaveCount(0);
          // An emptied field is stored as nothing at all, not as "": the
          // response has no noProxy key, which is the expected end state here.
          expect((await api<typeof baseline>(page, "/api/proxy/settings")).noProxy?.split(",") ?? []).not.toContain(host);
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        });
      } finally {
        await api(page, "/api/proxy/settings", { method: "PUT", data: { defaultPolicy: baseline.defaultPolicy, noProxy: baseline.noProxy ?? "" } });
        if (fixture) await cleanupJourney(page, fixture);
        await model.stop();
      }
    });
  }
});
