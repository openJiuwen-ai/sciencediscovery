// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P3 Final gap coverage aligning remaining executable case IDs on the installed ScienceDiscovery.exe client (E2E-PKG-01-03 is an API-level contract check; live cloud billing E2E-ACCT-01-02 and remote SSH E2E-ENV-01-03 require external credentials/hosts and are excluded from this mocked suite).
 * Cases: E2E-HB-01-01, E2E-EXP-01-02, E2E-PKG-01-03, E2E-TURN-01-02, E2E-TURN-01-03, E2E-ENV-01-02.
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
import { scriptedModel } from "../../../test/helpers/journeys.ts";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, closeSettings, createBoundSession, openSession, openSettingsTab, prepareDesktopPage } from "./system-p0-helpers.js";

test.describe("P3 final gap cases on installed client", { tag: [...P0_TAGS] }, () => {
  test("E2E-HB-01-01 preconfigured bundled Hyperbot connects on first launch and reaches app shell", async ({ page, installedState }) => {
    const { product } = installedState;
    const health = await product.api("/api/health") as { status?: string; hyperbotConfigured?: boolean };
    expect(health.status).toBe("ok");
    expect(health.hyperbotConfigured).toBe(true);

    await prepareDesktopPage(page, product);
    await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });
    await expect(page.locator(".boot-page")).toHaveCount(0);
  });

  test("E2E-EXP-01-02 Export History page stays healthy when filtering and exposes expected empty/warning state", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    const dialog = await openSettingsTab(page, product, "导出记录");
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    const historySearch = dialog.locator(".export-history-filters").getByRole("searchbox");
    await expect(historySearch).toBeVisible({ timeout: 10_000 });
    await historySearch.fill(`__no_match_${randomUUID().slice(0, 6)}__`);
    await expect(dialog.locator(".settings-hint")).toBeVisible({ timeout: 10_000 });
    await closeSettings(page, dialog);
  });

  test("E2E-PKG-01-03 importing an invalid research package fails cleanly without polluting project or session lists", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const targetProject = await product.api("/api/projects", { name: `P3-PkgImp-${suffix}` }) as {
      project: { id: string };
      firstSession: { id: string };
    };
    const beforeRaw = await product.api("/api/projects") as Array<{ id: string }> | { projects?: Array<{ id: string }> };
    const beforeList = Array.isArray(beforeRaw) ? beforeRaw : (beforeRaw.projects ?? []);
    const beforeSessions = await product.api(`/api/projects/${encodeURIComponent(targetProject.project.id)}/sessions`) as unknown[];

    try {
      await prepareDesktopPage(page, product);
      const res = await fetch(
        `${product.origin}/api/projects/${encodeURIComponent(targetProject.project.id)}/research-package/import?sessionId=${encodeURIComponent(targetProject.firstSession.id)}`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${product.token}`,
            "content-type": "application/octet-stream",
          },
          body: new Uint8Array([1, 2, 3, 4]),
        },
      );
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
      const errBody = await res.json() as { error?: string };
      expect(errBody.error).toBeTruthy();

      const afterRaw = await product.api("/api/projects") as Array<{ id: string }> | { projects?: Array<{ id: string }> };
      const afterList = Array.isArray(afterRaw) ? afterRaw : (afterRaw.projects ?? []);
      expect(afterList.length).toBe(beforeList.length);
      const afterSessions = await product.api(`/api/projects/${encodeURIComponent(targetProject.project.id)}/sessions`) as unknown[];
      expect(afterSessions.length).toBe(beforeSessions.length);
    } finally {
      await product.api(`/api/projects/${targetProject.project.id}`, undefined, "DELETE").catch(() => {});
    }
  });

  test("E2E-TURN-01-02 & E2E-TURN-01-03 user copy action and assistant reply menu render on completed turn", async ({ page, installedState }) => {
    const { product } = installedState;
    const marker = `P3_TURN_${randomUUID().slice(0, 6)}`;
    const stub = await scriptedModel([[{ text: marker }]]);
    try {
      const { session } = await createBoundSession(product, stub, "turn-actions");
      await prepareDesktopPage(page, product);
      await openSession(page, product, session);
      const composer = page.locator("#composer-textarea");
      await composer.click();
      await composer.fill(`请只回复 ${marker}`);
      const sendBtn = page.getByRole("button", { name: "发送", exact: true });
      await expect(sendBtn).toBeEnabled({ timeout: 30_000 });
      await sendBtn.click();
      await expect(page.locator(".message.assistant").last()).toContainText(marker, { timeout: 60_000 });
      await expect(page.getByRole("button", { name: "停止", exact: true })).toHaveCount(0, { timeout: 30_000 });

      // E2E-TURN-01-02: user message copy button
      const copyPrompt = page.getByRole("button", { name: "复制提问", exact: true }).last();
      await expect(copyPrompt).toBeVisible({ timeout: 10_000 });
      await copyPrompt.click();

      // E2E-TURN-01-03: assistant reply menu opens and exposes items
      const replyMenu = page.getByRole("button", { name: "回复菜单", exact: true }).last();
      await expect(replyMenu).toBeVisible({ timeout: 10_000 });
      await replyMenu.click();
      await expect(page.getByRole("menuitem").first()).toBeVisible({ timeout: 10_000 });
      await page.keyboard.press("Escape");
    } finally {
      await stub.stop();
    }
  });

  test("E2E-ENV-01-02 runtime environment settings pane renders cleanly", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    const dialog = await openSettingsTab(page, product, "运行环境");
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    await expect(dialog.getByRole("heading", { name: /运行环境/ }).first()).toBeVisible({ timeout: 10_000 });
    await closeSettings(page, dialog);
  });
});
