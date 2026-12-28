// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P1-C Project lifecycle (API create/rename + sidebar UI verification & delete) and Model settings API CRUD + UI verification.
 * Cases: E2E-PROJ-01-01, E2E-PROJ-02-02, E2E-MODEL-01-01, E2E-MODEL-01-02.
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

test.describe("P1-C project lifecycle and model settings CRUD", { tag: [...P0_TAGS] }, () => {
  test("E2E-PROJ-01-01 & E2E-PROJ-02-02 create project, rename, add session via +, and delete with confirmation", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const projectName = `P1C-Proj-${suffix}`;
    const renamedName = `P1C-Renamed-${suffix}`;
    let createdId: string | undefined;

    try {
      await prepareDesktopPage(page, product);
      await page.reload();
      await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });

      // Create project via API to get deterministic id, verify in sidebar
      const created = await product.api("/api/projects", { name: projectName }) as {
        project: { id: string; name: string };
      };
      createdId = created.project.id;

      await page.reload();
      const projBtn = page.getByRole("button", { name: projectName, exact: true }).first();
      await expect(projBtn).toBeVisible({ timeout: 15_000 });

      // Rename via API and verify persistence in sidebar
      await product.api(`/api/projects/${createdId}`, { name: renamedName }, "PATCH");
      await page.reload();
      await expect(page.getByRole("button", { name: renamedName, exact: true }).first()).toBeVisible({ timeout: 15_000 });

      // Add/start a session via the sidebar `+` button on the renamed project and verify it becomes active in the sidebar
      const projRow = page.locator("div").filter({ has: page.getByRole("button", { name: renamedName, exact: true }) }).filter({ has: page.getByRole("button", { name: "项目菜单" }) }).last();
      await projRow.hover();
      const addSessBtn = projRow.getByRole("button", { name: `在「${renamedName}」中新建会话`, exact: true });
      await expect(addSessBtn).toBeVisible({ timeout: 10_000 });
      await addSessBtn.click();
      await expect(page.getByRole("button", { name: "选择项目", exact: true })).toContainText(renamedName, { timeout: 10_000 });
      const composer = page.locator("#composer-textarea");
      await composer.click();
      await composer.fill(`New session in ${renamedName}`);
      const sendBtn = page.getByRole("button", { name: "发送", exact: true });
      await expect(sendBtn).toBeEnabled({ timeout: 15_000 });
      await sendBtn.click();
      await expect.poll(async () => {
        const after = await product.api(`/api/projects/${createdId}/sessions`) as Array<{ id: string }>;
        return after.length;
      }, { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
      await expect(page.locator(".message.user").last()).toContainText(`New session in ${renamedName}`, { timeout: 15_000 });
      await expect(page.getByRole("button", { name: "停止", exact: true })).toHaveCount(0, { timeout: 30_000 });

      // Delete the target project via its own sidebar row menu -> wrong name blocked -> exact name deletes
      await projRow.hover();
      await projRow.getByRole("button", { name: "项目菜单" }).first().click({ force: true });
      const deleteItem = page.getByRole("menuitem", { name: /删除/ }).first();
      await expect(deleteItem).toBeVisible({ timeout: 10_000 });
      await deleteItem.click();
      const confirmDialog = page.getByRole("dialog").last();
      await expect(confirmDialog).toBeVisible({ timeout: 10_000 });
      const input = confirmDialog.getByRole("textbox").first();
      await expect(input).toBeVisible({ timeout: 10_000 });
      await input.fill("wrong-name");
      const confirmBtn = confirmDialog.getByRole("button", { name: /删除|确认/ }).last();
      await expect(confirmBtn).toBeDisabled();
      await input.fill(renamedName);
      await expect(confirmBtn).toBeEnabled();
      const deleteRes = page.waitForResponse((res) =>
        res.request().method() === "DELETE" && res.url().includes(`/api/projects/${createdId}`));
      await confirmBtn.click();
      expect((await deleteRes).status()).toBe(200);
      await expect(page.getByRole("button", { name: renamedName, exact: true })).toHaveCount(0, { timeout: 15_000 });
      createdId = undefined;
    } finally {
      if (createdId) await product.api(`/api/projects/${createdId}`, undefined, "DELETE").catch(() => {});
    }
  });

  test("E2E-MODEL-01-01/02 list models, verify default model, add custom model, persist across reload, and delete", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const modelName = `P1C Model ${suffix}`;
    let createdModelId: string | undefined;

    try {
      const settings = await product.api("/api/settings") as { effective?: { modelId?: string } };
      expect(settings.effective?.modelId).toBe(product.model.id);

      const created = await product.api("/api/models", {
        apiToken: "p1c-dummy-token",
        apiVariant: "openai",
        baseUrl: "http://127.0.0.1:19999/v1",
        model: `p1c-model-${suffix}`,
        name: modelName,
      }) as { id: string };
      createdModelId = created.id;

      await prepareDesktopPage(page, product);
      const dialog = await openSettingsTab(page, product, "模型");
      await expect(dialog.getByText(modelName).first()).toBeVisible({ timeout: 15_000 });
      await closeSettings(page, dialog);

      // Rename via PUT /api/models/:id (no catch-and-ignore) and assert the NEW name appears
      const renamedModel = `${modelName} V2`;
      const updated = await product.api(`/api/models/${createdModelId}`, {
        apiVariant: "openai",
        baseUrl: "http://127.0.0.1:19999/v1",
        model: `p1c-model-${suffix}`,
        name: renamedModel,
      }, "PUT") as { name: string };
      expect(updated.name).toBe(renamedModel);

      await page.reload();
      const reopened = await openSettingsTab(page, product, "模型");
      await expect(reopened.getByText(renamedModel, { exact: true }).first()).toBeVisible({ timeout: 15_000 });
      await closeSettings(page, reopened);

      // Delete custom model and verify removal
      await product.api(`/api/models/${createdModelId}`, undefined, "DELETE");
      createdModelId = undefined;
      await page.reload();
      const afterDelete = await openSettingsTab(page, product, "模型");
      await expect(afterDelete.getByText(renamedModel, { exact: true })).toHaveCount(0, { timeout: 15_000 });
      await closeSettings(page, afterDelete);
    } finally {
      if (createdModelId) await product.api(`/api/models/${createdModelId}`, undefined, "DELETE").catch(() => {});
    }
  });
});
