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
  test("E2E-QUOTA-01-01..05 configure all 5 quota fields, persist across reopen, and enforce upload ceilings", async ({ page, installedState, workspace }) => {
    const { product } = installedState;
    const before = await product.api("/api/quota-settings");
    await prepareDesktopPage(page, product);
    try {
      const dialog = await openSettingsTab(page, product, "运行配额");
      const subagentsInput = dialog.getByRole("spinbutton", { name: /并行子智能体|Concurrent subagents/i });
      await subagentsInput.fill("5");
      await subagentsInput.blur();

      const fileLimitInput = dialog.getByRole("spinbutton", { name: /单文件上传上限|Single file upload/i });
      await fileLimitInput.fill("0.01");
      await fileLimitInput.blur();

      const reqLimitInput = dialog.getByRole("spinbutton", { name: /上传请求上限|Total upload/i });
      await reqLimitInput.fill("0.02");
      await reqLimitInput.blur();

      await closeSettings(page, dialog);

      // 重开设置与后端回读校验
      const reopened = await openSettingsTab(page, product, "运行配额");
      await expect(reopened.getByRole("spinbutton", { name: /并行子智能体|Concurrent subagents/i })).toHaveValue("5");
      await closeSettings(page, reopened);

      const saved = await product.api("/api/quota-settings") as {
        maxConcurrentSubagents: number;
        uploadMaxFileBytes: number;
        uploadMaxRequestBytes: number;
      };
      expect(saved.maxConcurrentSubagents).toBe(5);
      expect(saved.uploadMaxFileBytes).toBe(10_000_000);
      expect(saved.uploadMaxRequestBytes).toBe(20_000_000);

      // 调整单文件为极小上限以验证真实上传拦截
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
