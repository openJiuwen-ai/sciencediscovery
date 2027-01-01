// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P1-A Quotas (5 fields) and Timeouts (5 fields) configuration, cross-field validation, and runtime enforcement on Hyperbot.
 * Cases: E2E-QUOTA-01-01..05, E2E-TIMEOUT-01-01..05.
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
import { expect, test } from "./installed-fixture.js";
import {
  P0_TAGS,
  closeSettings,
  openSession,
  openSettingsTab,
  prepareDesktopPage,
} from "./system-p0-helpers.js";

test.describe("P1-A quotas and timeouts settings + enforcement on Hyperbot", { tag: [...P0_TAGS] }, () => {
  test("E2E-QUOTA-01-01..05 configure all 5 quota fields, persist across reopen, and enforce upload ceilings", async ({ page, installedState }) => {
    const { product } = installedState;
    const before = await product.api("/api/quota-settings");
    await prepareDesktopPage(page, product);
    try {
      const dialog = await openSettingsTab(page, product, "运行配额");
      const ensureLimited = async (title: string) => {
        const sw = dialog.getByRole("switch", { name: `${title} · 不限`, exact: true });
        await expect(sw).toBeVisible();
        if ((await sw.getAttribute("aria-checked")) === "true") {
          await sw.click();
          await expect(sw).toHaveAttribute("aria-checked", "false", { timeout: 10_000 });
        }
      };
      await ensureLimited("工作区配额");
      await ensureLimited("输出保留上限");
      await ensureLimited("单文件上传上限");
      await ensureLimited("上传请求上限");

      const subagentsInput = dialog.getByRole("spinbutton", { name: /并行子智能体|Concurrent subagents/i });
      await subagentsInput.fill("5");
      await subagentsInput.blur();

      const workspaceInput = dialog.getByRole("spinbutton", { name: /工作区配额|Workspace quota/i });
      await workspaceInput.fill("0.03");
      await workspaceInput.blur();

      const outputInput = dialog.getByRole("spinbutton", { name: /输出保留上限|Output retention/i });
      await outputInput.fill("0.01");
      await outputInput.blur();

      const fileLimitInput = dialog.getByRole("spinbutton", { name: /单文件上传上限|Single file upload/i });
      await fileLimitInput.fill("0.01");
      await fileLimitInput.blur();

      const reqLimitInput = dialog.getByRole("spinbutton", { name: /上传请求上限|Total upload/i });
      await reqLimitInput.fill("0.02");
      await reqLimitInput.blur();

      await expect.poll(async () => {
        const s = await product.api("/api/quota-settings") as Record<string, number>;
        return s.maxConcurrentSubagents === 5
          && s.runnerMaxWorkspaceBytes === 30_000_000
          && s.runnerMaxOutputBytes === 10_000_000
          && s.uploadMaxFileBytes === 10_000_000
          && s.uploadMaxRequestBytes === 20_000_000;
      }, { timeout: 15_000 }).toBe(true);
      await closeSettings(page, dialog);

      // 重开设置与后端全 5 字段回读校验
      const reopened = await openSettingsTab(page, product, "运行配额");
      await expect(reopened.getByRole("spinbutton", { name: /并行子智能体|Concurrent subagents/i })).toHaveValue("5");
      await expect(reopened.getByRole("spinbutton", { name: /工作区配额|Workspace quota/i })).toHaveValue("0.03");
      await expect(reopened.getByRole("spinbutton", { name: /输出保留上限|Output retention/i })).toHaveValue("0.01");
      await expect(reopened.getByRole("spinbutton", { name: /单文件上传上限|Single file upload/i })).toHaveValue("0.01");
      await expect(reopened.getByRole("spinbutton", { name: /上传请求上限|Total upload/i })).toHaveValue("0.02");
      await closeSettings(page, reopened);

      const saved = await product.api("/api/quota-settings") as Record<string, number>;
      expect(saved.maxConcurrentSubagents).toBe(5);
      expect(saved.runnerMaxWorkspaceBytes).toBe(30_000_000);
      expect(saved.runnerMaxOutputBytes).toBe(10_000_000);
      expect(saved.uploadMaxFileBytes).toBe(10_000_000);
      expect(saved.uploadMaxRequestBytes).toBe(20_000_000);

      // 1) 单文件上限拦截：100B 上限下上传 1024B 单文件
      await product.api("/api/quota-settings", { ...saved, uploadMaxFileBytes: 100 }, "PUT");
      await page.reload();
      await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });
      await page.getByRole("button", { name: "新建会话", exact: true }).click();
      await expect(page.locator(".landing")).toBeVisible({ timeout: 15_000 });
      const chooser = page.waitForEvent("filechooser");
      await page.locator('button[aria-label="上传文件"], button[title="上传文件"]').first().click();
      await (await chooser).setFiles({
        buffer: Buffer.alloc(1024, "x"),
        mimeType: "text/plain",
        name: "too-large.txt",
      });
      await expect(page.locator(".toast, [role='alert'], .attach-card.is-failed").first()).toBeVisible({ timeout: 15_000 });

      // 2) 上传请求总上限拦截：单文件 <= 1000B，总上限 1200B，同时上传两个 700B 文件（总计 1400B > 1200B）
      await product.api("/api/quota-settings", { ...saved, uploadMaxFileBytes: 1000, uploadMaxRequestBytes: 1200 }, "PUT");
      await page.reload();
      await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });
      await page.getByRole("button", { name: "新建会话", exact: true }).click();
      await expect(page.locator(".landing")).toBeVisible({ timeout: 15_000 });
      const reqChooser = page.waitForEvent("filechooser");
      await page.locator('button[aria-label="上传文件"], button[title="上传文件"]').first().click();
      await (await reqChooser).setFiles([
        { buffer: Buffer.alloc(700, "a"), mimeType: "text/plain", name: "req-a.txt" },
        { buffer: Buffer.alloc(700, "b"), mimeType: "text/plain", name: "req-b.txt" },
      ]);
      await expect(page.locator(".toast, [role='alert'], .attach-card.is-failed").first()).toBeVisible({ timeout: 15_000 });
    } finally {
      await product.api("/api/quota-settings", before, "PUT").catch(() => {});
    }
  });

  test("E2E-TIMEOUT-01-01..05 configure all 5 timeout fields, validate turn >= idle rule, and persist across reopen", async ({ page, installedState }) => {
    const { product } = installedState;
    const before = await product.api("/api/timeout-settings");
    await prepareDesktopPage(page, product);
    try {
      const dialog = await openSettingsTab(page, product, "超时");

      const ensureLimited = async (switchName: RegExp) => {
        const sw = dialog.getByRole("switch", { name: switchName });
        if (await sw.count() && (await sw.getAttribute("aria-checked")) === "true") {
          await sw.click();
        }
      };
      await ensureLimited(/单轮超时.*不限/);
      await ensureLimited(/内核空闲超时.*不限/);
      await ensureLimited(/授权等待超时.*不限/);
      await ensureLimited(/执行超时.*不限/);

      const idleBox = dialog.getByRole("spinbutton", { name: /网关空闲超时|Gateway idle/i });
      const turnBox = dialog.getByRole("spinbutton", { name: /^单轮超时$|Gateway turn/i });
      const kernelBox = dialog.getByRole("spinbutton", { name: /内核空闲超时|Kernel idle/i });
      const permBox = dialog.getByRole("spinbutton", { name: /授权等待超时|Permission wait/i });
      const runnerBox = dialog.getByRole("spinbutton", { name: /执行超时|Runner execution/i });

      await idleBox.fill("15");
      await idleBox.blur();
      // 跨字段校验：单轮总超时小于空闲超时应提示错误
      await turnBox.fill("5");
      await turnBox.blur();
      await expect(dialog.getByRole("alert")).toBeVisible({ timeout: 10_000 });

      await turnBox.fill("30");
      await turnBox.blur();
      await kernelBox.fill("60");
      await kernelBox.blur();
      await permBox.fill("10");
      await permBox.blur();
      await runnerBox.fill("12");
      await runnerBox.blur();

      await closeSettings(page, dialog);

      const saved = await product.api("/api/timeout-settings") as Record<string, number>;
      expect(saved.gatewayIdleTimeoutMs).toBe(15_000);
      expect(saved.gatewayTurnTimeoutMs).toBe(30_000);
      expect(saved.kernelIdleTimeoutMs).toBe(60_000);
      expect(saved.permissionWaitTimeoutMs).toBe(10_000);
      expect(saved.runnerExecTimeoutMs).toBe(12_000);
    } finally {
      await product.api("/api/timeout-settings", before, "PUT").catch(() => {});
    }
  });
});
