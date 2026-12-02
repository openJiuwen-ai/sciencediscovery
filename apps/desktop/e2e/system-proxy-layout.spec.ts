// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

/**
 * E2E-META
 * Purpose: Review proxy settings spacing and edit bypass hosts without losing the default route.
 * Steps:
 *   1. Open Network proxies and measure the expanded and collapsed layouts.
 *   2. Open and dismiss the policy menu, then cancel and save a bypass host.
 *   3. Reload to verify persistence, remove the host at a narrow width and check for overflow.
 * Environment: Desktop System Chromium with an isolated Control API and Store.
 * Type: mocked
 * LLM: No model request.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: Registry display only.
 * OtherExternal: No proxy connectivity test.
 * Credentials: Temporary credentials from the system fixture.
 * CostSideEffects: Restores the isolated proxy settings after each case.
 */

import { expect, test } from "./system-fixture.js";

test.describe("Desktop proxy layout and bypass editing", {
  tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"],
}, () => {
  for (const locale of ["zh-CN", "en"] as const) {
    const labels = locale === "zh-CN"
      ? { settings: "设置", proxies: "网络代理", add: "新增网站", bypass: "绕过代理", save: "保存", cancel: "取消", remove: "删除", policy: "默认策略" }
      : { settings: "Settings", proxies: "Network proxies", add: "Add website", bypass: "Bypass proxy", save: "Save", cancel: "Cancel", remove: "Delete", policy: "Default policy" };

    test.describe(() => {
      test.use({ desktopLanguage: locale, viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });

      test(locale + ": proxy spacing and persistent bypass edits", async ({ page, product, workspace }) => {
        const settingsPath = "/api/proxy/settings";
        const baseline = await product.api(settingsPath);
        const host = "proxy-layout-" + locale + ".example.test";
        const settings = page.getByRole("dialog", { name: labels.settings, exact: true });
        const content = settings.locator(".proxy-settings");
        const width = async () => Math.round((await content.boundingBox())?.width ?? 0);
        const open = async () => {
          await expect(page.locator("html")).toHaveAttribute("lang", locale);
          await page.getByRole("navigation", { name: "ScienceDiscovery", exact: true })
            .getByRole("button", { name: labels.settings, exact: true }).click();
          await settings.getByRole("button", { name: labels.proxies, exact: true }).click();
        };

        try {
          await test.step("Open the expanded proxy page", async () => {
            await open();
            await expect(content).toBeVisible();
            await expect.poll(width).toBe(1200);
            const layout = await settings.locator(".is-proxy-page").evaluate(element => {
              const header = element.querySelector(".settings-detail-header")!.getBoundingClientRect();
              const content = element.querySelector(".proxy-settings")!.getBoundingClientRect();
              const box = element.getBoundingClientRect();
              return { gap: content.top - header.bottom, left: content.left - box.left, right: box.right - content.right };
            });
            expect(layout.gap).toBe(32);
            expect(Math.abs(layout.left - layout.right)).toBeLessThanOrEqual(18);
          });

          await test.step("Collapse the sidebar and dismiss the policy menu", async () => {
            await settings.locator(".settings-nav-head .side-toggle").click();
            await expect.poll(width).toBe(1400);
            const policy = settings.getByRole("button", { name: labels.policy, exact: true });
            await policy.click();
            const choices = page.getByRole("listbox");
            await expect(choices).toBeVisible();
            await page.keyboard.press("Escape");
            await expect(choices).toHaveCount(0);
            await expect(settings).toBeVisible();
          });

          await test.step("Cancel and save a bypass host", async () => {
            const add = settings.getByRole("button", { name: labels.add, exact: true });
            const modal = page.getByRole("dialog", { name: labels.bypass, exact: true });
            await add.click();
            await modal.getByRole("button", { name: labels.cancel, exact: true }).click();
            await expect(modal).toHaveCount(0);
            expect(await product.api(settingsPath)).toEqual(baseline);

            await add.click();
            await modal.getByRole("textbox", { name: labels.bypass, exact: true }).fill(host);
            await modal.getByRole("button", { name: labels.save, exact: true }).click();
            await expect(modal).toHaveCount(0);
            await expect(settings.getByText(host, { exact: true })).toBeVisible();
            expect((await product.api(settingsPath)).defaultPolicy).toBe(baseline.defaultPolicy);
          });

          await test.step("Reload and remove the saved bypass host at a narrow width", async () => {
            await page.reload();
            await open();
            await expect(settings.getByText(host, { exact: true })).toBeVisible();
            await page.setViewportSize({ width: 900, height: 720 });
            const remove = settings.getByRole("button", { name: host + " · " + labels.remove, exact: true });
            await remove.scrollIntoViewIfNeeded();
            await expect(remove).toBeInViewport();
            await remove.click();
            await expect(settings.getByText(host, { exact: true })).toHaveCount(0);
            expect((await product.api(settingsPath)).noProxy?.split(",") ?? []).not.toContain(host);
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
          });
        } finally {
          await product.api(settingsPath, { defaultPolicy: baseline.defaultPolicy, noProxy: baseline.noProxy ?? "" }, "PUT");
        }
      });
    });
  }
});
