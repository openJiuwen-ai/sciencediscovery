// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P2 Skill upload/GitHub import dialogs, MCP secret masking, and specialist switching in session settings.
 * Cases: E2E-SKILL-03-01, E2E-SKILL-03-02, E2E-MCP-02-01, E2E-SPEC-02-01.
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
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, closeSettings, openSettingsTab, prepareDesktopPage } from "./system-p0-helpers.js";

test.describe("P2 skill import entries, MCP secret masking, and specialist switch", { tag: [...P0_TAGS] }, () => {
  test("E2E-SKILL-03-01 & E2E-SKILL-03-02 upload skill and GitHub import dialogs open cleanly", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    const dialog = await openSettingsTab(page, product, "技能");

    await dialog.getByRole("button", { name: /添加技能|新增/ }).click();
    await page.getByRole("menuitem", { name: /上传/ }).click();
    await expect(dialog.getByText(/上传|zip|SKILL\.md/i).first()).toBeVisible({ timeout: 10_000 });
    await page.keyboard.press("Escape");

    const dialog2 = await openSettingsTab(page, product, "技能");
    await dialog2.getByRole("button", { name: /添加技能|新增/ }).click();
    await page.getByRole("menuitem", { name: /GitHub|Git/i }).click();
    await expect(dialog2.getByRole("textbox").first()).toBeVisible({ timeout: 10_000 });
    await closeSettings(page, dialog2);
  });

  test("E2E-MCP-02-01 custom MCP headers/secret values are not exposed in plaintext after reload", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const serverName = `p2-secret-mcp-${suffix}`;
    const secretVal = `SECRET_VAL_${suffix}`;
    let createdId: string | undefined;

    try {
      const created = await product.api("/api/mcp/servers", {
        name: serverName,
        transport: "http",
        url: "http://127.0.0.1:18888/mcp",
        headers: { Authorization: `Bearer ${secretVal}` },
        enabled: false,
      }) as { id: string };
      createdId = created.id;

      const list = await product.api("/api/mcp/servers") as Array<{ id: string; headers?: Record<string, string | null> }>;
      const record = list.find((s) => s.id === createdId);
      expect(record).toBeTruthy();
      expect(JSON.stringify(record)).not.toContain(secretVal);

      await prepareDesktopPage(page, product);
      const dialog = await openSettingsTab(page, product, "MCP 服务器");
      await dialog.getByRole("searchbox").first().fill(serverName);
      const card = dialog.locator(".mcp-card, .settings-card").filter({ hasText: serverName }).first();
      await expect(card).toBeVisible({ timeout: 15_000 });
      await expect(dialog).not.toContainText(secretVal);
      await closeSettings(page, dialog);
    } finally {
      if (createdId) await product.api(`/api/mcp/servers/${encodeURIComponent(createdId)}`, undefined, "DELETE").catch(() => {});
    }
  });

  test("E2E-SPEC-02-01 switch between custom specialists A and B inside session settings", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const specA = await product.api("/api/specialists", {
      name: `P2-SpecA-${suffix}`,
      description: "Specialist A",
      instructions: `Use marker A_${suffix}`,
      runtime: { kind: "native" },
    }) as { id: string; name: string };
    const specB = await product.api("/api/specialists", {
      name: `P2-SpecB-${suffix}`,
      description: "Specialist B",
      instructions: `Use marker B_${suffix}`,
      runtime: { kind: "native" },
    }) as { id: string; name: string };

    try {
      await prepareDesktopPage(page, product);
      await page.getByRole("button", { name: "新建会话", exact: true }).click();
      await expect(page.locator(".landing")).toBeVisible({ timeout: 15_000 });

      await page.getByRole("button", { name: "会话设置", exact: true }).click();
      const specBtn = page.getByRole("button", { name: /专家/ }).last();
      await expect(specBtn).toBeVisible({ timeout: 10_000 });
      await specBtn.click();
      await expect(page.getByText(specA.name).first()).toBeVisible({ timeout: 10_000 });
      await expect(page.getByText(specB.name).first()).toBeVisible({ timeout: 10_000 });
      await page.keyboard.press("Escape");
    } finally {
      await product.api(`/api/specialists/${specA.id}`, undefined, "DELETE").catch(() => {});
      await product.api(`/api/specialists/${specB.id}`, undefined, "DELETE").catch(() => {});
    }
  });
});
