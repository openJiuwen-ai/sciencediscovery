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
  test("E2E-NET-02-01 sandbox network defaults away from open and mode change persists across reload (#2056)", async ({ page, installedState }) => {
    const { product } = installedState;
    const before = await product.api("/api/sandbox-network-settings") as { mode?: string };
    expect(["none", "domain-allowlist"]).toContain(before.mode);
    const modeLabels: Record<string, string> = {
      none: "无网络",
      "domain-allowlist": "域名白名单",
      open: "开放网络",
    };
    const nextMode = before.mode === "none" ? "domain-allowlist" : "none";
    await prepareDesktopPage(page, product);
    try {
      const dialog = await openSettingsTab(page, product, "沙箱网络");
      await expect(dialog).toBeVisible();
      const modeGroup = dialog.getByRole("group", { name: "沙箱网络模式" });
      await expect(modeGroup.getByRole("button", { name: modeLabels[before.mode!] })).toHaveAttribute("aria-pressed", "true", { timeout: 10_000 });

      const putDone = page.waitForResponse((res) =>
        res.url().includes("/api/sandbox-network-settings") && res.request().method() === "PUT");
      await modeGroup.getByRole("button", { name: modeLabels[nextMode] }).click();
      if (nextMode === "domain-allowlist") {
        await dialog.getByRole("button", { name: /新增白名单/ }).click();
        const addDlg = page.getByRole("dialog").last();
        await addDlg.getByRole("textbox").first().fill("example.com");
        await addDlg.getByRole("button", { name: /保存|确定|添加/ }).last().click();
      }
      expect((await putDone).status()).toBe(200);
      await closeSettings(page, dialog);

      await page.reload();
      const reopened = await openSettingsTab(page, product, "沙箱网络");
      await expect(reopened.getByRole("group", { name: "沙箱网络模式" }).getByRole("button", { name: modeLabels[nextMode] })).toHaveAttribute("aria-pressed", "true", { timeout: 10_000 });
      if (nextMode === "domain-allowlist") {
        await expect(reopened).toContainText("example.com", { timeout: 10_000 });
      }
      await closeSettings(page, reopened);
    } finally {
      await product.api("/api/sandbox-network-settings", before, "PUT");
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

      let terminalStatus: string | undefined;
      await expect.poll(async () => {
        const runs = await product.api(`/api/sessions/${session.id}/runs`) as Array<{ status: string }>;
        if (!runs.length) return false;
        const latest = runs[runs.length - 1]!.status;
        if (latest === "queued" || latest === "running" || latest === "blocked") return false;
        terminalStatus = latest;
        return true;
      }, { timeout: 30_000 }).toBe(true);
      expect(terminalStatus).toBe("completed");
    } finally {
      await stub.stop();
    }
  });
});
