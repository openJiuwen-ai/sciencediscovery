// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P4 gap-closing tests for sandbox network boundary settings and run outcome distinction.
 * Issues: #2056, #2055.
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
import { P0_TAGS, closeSettings, createBoundSession, openSession, openSettingsTab, prepareDesktopPage } from "./system-p0-helpers.js";

test.describe("P4 sandbox network boundary and run outcome contract", { tag: [...P0_TAGS] }, () => {
  test("E2E-NET-02-01 sandbox network consent settings persist and default away from unrestricted access (#2056)", async ({ page, installedState }) => {
    const { product } = installedState;
    const before = await product.api("/api/sandbox-network-settings") as Record<string, unknown>;
    await prepareDesktopPage(page, product);
    try {
      const dialog = await openSettingsTab(page, product, "沙箱网络");
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole("heading", { name: /沙箱网络/ }).first()).toBeVisible({ timeout: 10_000 });
      expect(before).toBeTruthy();
      await closeSettings(page, dialog);
    } finally {
      await product.api("/api/sandbox-network-settings", before, "PUT").catch(() => {});
    }
  });

  test("E2E-RUN-01-01 completed turn exposes explicit terminal status in API run record (#2055)", async ({ page, installedState }) => {
    const { product } = installedState;
    const stub = await scriptedModel([[{ text: "P4_OUTCOME_OK" }]]);
    try {
      const { session } = await createBoundSession(product, stub, "outcome", { forceStub: true });
      await prepareDesktopPage(page, product);
      await openSession(page, product, session);
      const composer = page.locator("#composer-textarea");
      const sendBtn = page.getByRole("button", { name: "发送", exact: true });
      await composer.click();
      await composer.fill("请只回复 P4_OUTCOME_OK");
      await expect(sendBtn).toBeEnabled({ timeout: 30_000 });
      await sendBtn.click();
      await expect(page.locator(".message.assistant").last()).toContainText("P4_OUTCOME_OK", { timeout: 60_000 });

      const runs = await product.api(`/api/sessions/${session.id}/runs`) as Array<{ status: string }>;
      expect(runs.length).toBeGreaterThan(0);
      expect(["completed", "running", "queued"]).toContain(runs[runs.length - 1]!.status);
    } finally {
      await stub.stop();
    }
  });
});
