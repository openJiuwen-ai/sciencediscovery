// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P0 turn usage reconciliation between conversation popover and 设置 › 模型用量 › 今日.
 * Cases: E2E-USAGE-01-01.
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
import { scriptedModel } from "../../../test/helpers/journeys.ts";
import { expect, test } from "./installed-fixture.js";
import {
  P0_TAGS,
  closeSettings,
  createBoundSession,
  openSession,
  openSettingsTab,
  prepareDesktopPage,
  sendAndWaitForRun,
} from "./system-p0-helpers.js";

test.describe("P0 model usage reconciliation", { tag: [...P0_TAGS] }, () => {
  test("E2E-USAGE-01-01 turn usage popover matches 设置 › 模型用量 › 今日 increment", async ({ page, installedState }) => {
    const { product } = installedState;
    const stub = await scriptedModel([
      [{ text: "Usage reconciliation response." }],
    ]);
    try {
      const { modelId, session } = await createBoundSession(product, stub, "usage-check");
      await prepareDesktopPage(page, product);
      await openSession(page, product, session);

      const beforeAnalytics = await product.api("/api/usage/analytics?includeExchangeRates=false") as {
        summary?: { totalTokens?: number | null };
        models?: Array<{ modelId?: string; totalTokens?: number | null }>;
      };
      const beforeTotal = beforeAnalytics.summary?.totalTokens ?? 0;

      const terminal = await sendAndWaitForRun(page, product, session.id, "Compute token usage reconciliation");
      expect(terminal.status).toBe("completed");

      const sessionUsage = await product.api(`/api/sessions/${session.id}/usage`) as {
        invocations?: Array<{ runId?: string; totalTokens?: number }>;
      };
      const turnTokens = sessionUsage.invocations?.find((item) => item.runId === terminal.id)?.totalTokens ?? 0;
      expect(turnTokens).toBeGreaterThan(0);

      const usageBtn = page.locator(".message.assistant").last().getByRole("button", { name: /用量|Usage/ });
      await expect(usageBtn).toBeVisible({ timeout: 30_000 });
      await usageBtn.click();
      const popover = page.getByRole("dialog", { name: /本轮用量|Usage this turn/ });
      await expect(popover).toBeVisible();
      await expect(popover).toContainText(turnTokens.toLocaleString("en-US"));

      await page.keyboard.press("Escape");

      const settings = await openSettingsTab(page, product, "模型用量");
      await settings.getByRole("button", { name: "今日", exact: true }).click();
      const usageTable = settings.getByRole("table", { name: /按模型统计/ });
      await expect(usageTable).toBeVisible({ timeout: 15_000 });
      await expect.poll(async () => {
        const text = (await usageTable.innerText()).replace(/[,\u00a0\s]+/g, "");
        return text.includes(String(turnTokens));
      }, { timeout: 15_000 }).toBe(true);
      await expect(usageTable).toContainText("p0-usage-check");
      await closeSettings(page, settings);
    } finally {
      await stub.stop();
    }
  });
});
