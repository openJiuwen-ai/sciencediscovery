/**
 * E2E-META
 * Purpose: Verify models through the Desktop product flow.
 * Steps:
 *   1. Verify that failed model rename preserves the draft and retry refreshes the composer label.
 *   2. Also verify that failed provider discovery retains the saved model and forced refresh restores the local protocol catalog.
 * Environment: Desktop Chromium with a loopback Control API and an isolated Store. JiuwenSwarm is attached when the system fixture starts.
 * Type: mocked
 * LLM: Deterministic local model responses when a test sends a turn.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: No external service calls required.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, app state and temporary files.
 */

import { test, expect } from "./system-fixture.js";

test.describe("Round2 Desktop real model catalog", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"] }, () => {
  test("R2-APPC-032 failed model rename preserves the draft and retry refreshes the composer label", { annotation: { type: "case", description: "R2-APPC-032" } }, async ({ product, page, openSettings }) => {
    // A server restart migrates existing standalone models to provider-backed
    // profiles. This case owns a freshly created standalone profile.
    const model = await product.api("/api/models", {
      name: "Owned rename model", model: "round2-rename", baseUrl: product.model.baseUrl,
      apiVariant: "openai", apiToken: "owned-rename-key",
    });
    let writes = 0; const endpoint = `**/api/models/${model.id}`;
    try {
      await product.api("/api/settings", { modelId: model.id }, "PUT");
      await page.reload();
      await page.route(endpoint, route => route.request().method() !== "PUT" ? route.continue() : ++writes === 1 ? route.abort("failed") : route.continue());
      const dialog = await openSettings("Models");
      const row = dialog.locator(".model-row").filter({ hasText: "Owned rename model" });
      await row.locator(".model-row-main").click();
      await row.getByRole("textbox", { name: "Model name", exact: true }).fill("Renamed local model");
      await row.getByRole("button", { name: "Save", exact: true }).click();
      await expect(row.locator(".row-note.is-error")).toBeVisible();
      await expect(row.getByRole("textbox", { name: "Model name", exact: true })).toHaveValue("Renamed local model");
      expect((await product.api("/api/models")).find((x: any) => x.id === model.id).name).toBe("Owned rename model");
      await row.getByRole("button", { name: "Save", exact: true }).click();
      await expect(dialog.locator(".model-row").filter({ hasText: "Renamed local model" })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("button", { name: "Choose a model", exact: true })).toContainText("Renamed local model");
      await page.reload();
      await expect(page.getByRole("button", { name: "Choose a model", exact: true })).toContainText("Renamed local model");
      expect(writes).toBe(2);
    } finally {
      if (!page.isClosed()) await page.unroute(endpoint);
      await product.api(`/api/models/${model.id}`, { replacementModelId: product.model.id }, "DELETE");
    }
  });

  test("R2-APPC-033 deleting the primary model preserves it after failure and atomically selects the chosen replacement", { annotation: { type: "case", description: "R2-APPC-033" } }, async ({ product, page, openSettings }) => {
    const target = await product.api("/api/models", { name: "Temporary primary", model: "round2-other", baseUrl: product.model.baseUrl, apiVariant: "openai", apiToken: "owned-key" });
    await product.api("/api/settings", { modelId: target.id }, "PUT");
    await page.reload(); let writes = 0; const bodies: any[] = [], endpoint = `**/api/models/${target.id}`;
    await page.route(endpoint, route => {
      if (route.request().method() !== "DELETE") return route.continue();
      writes++; bodies.push(route.request().postDataJSON()); return writes === 1 ? route.abort("failed") : route.continue();
    });
    try {
      const dialog = await openSettings("Models");
      const row = dialog.locator(".model-row").filter({ hasText: "Temporary primary" });
      await row.getByRole("button", { name: "Delete", exact: true }).click();
      await page.locator(".confirm-dialog select").selectOption(product.model.id);
      await page.locator(".confirm-dialog").getByRole("button", { name: "Delete", exact: true }).click();
      await expect(row.locator(".model-row-failure")).toBeVisible();
      expect((await product.api("/api/settings")).overrides.modelId).toBe(target.id);
      await row.getByRole("button", { name: "Delete", exact: true }).click();
      await page.locator(".confirm-dialog select").selectOption(product.model.id);
      await page.locator(".confirm-dialog").getByRole("button", { name: "Delete", exact: true }).click();
      await expect(row).toHaveCount(0);
      expect((await product.api("/api/settings")).overrides.modelId).toBe(product.model.id);
      expect(bodies).toEqual([{ replacementModelId: product.model.id }, { replacementModelId: product.model.id }]);
    } finally {
      if (!page.isClosed()) await page.unroute(endpoint);
      await product.api("/api/settings", { modelId: product.model.id }, "PUT");
      if ((await product.api("/api/models")).some((x: any) => x.id === target.id)) await product.api(`/api/models/${target.id}`, { replacementModelId: product.model.id }, "DELETE");
    }
  });

  test("R2-APPC-034 rejected provider model switch rolls the selection back while keeping taken models disabled", { annotation: { type: "case", description: "R2-APPC-034" } }, async ({ product, page, openSettings }) => {
    const provider = await product.api("/api/providers", { name: "Owned picker", baseUrl: product.model.baseUrl, apiVariant: "openai", apiToken: "owned-key" });
    const saved = await product.api(`/api/providers/${provider.id}/models`, { model: "round2-local" });
    const taken = await product.api(`/api/providers/${provider.id}/models`, { model: "round2-taken" });
    await page.reload(); let writes = 0; const endpoint = `**/api/models/${saved.id}`;
    await page.route(endpoint, route => route.request().method() !== "PUT" ? route.continue() : ++writes === 1 ? route.abort("failed") : route.continue());
    try {
      const dialog = await openSettings("Models");
      // Provider names belong to the enclosing card; model rows contain only
      // their model label. Scope both identities to avoid selecting a sibling
      // provider's copy of the same model.
      const card = dialog.getByRole("region", { name: "Owned picker", exact: true });
      const row = card.locator(".model-row").filter({ has: page.locator(".model-row-title strong", { hasText: /^round2-local$/ }) });
      await row.locator(".model-row-main").click();
      const control = row.locator(".list-select-trigger");
      await expect(control).toBeEnabled(); await control.click();
      await expect(page.getByRole("option", { name: /round2-taken/ })).toHaveAttribute("aria-disabled", "true");
      await page.getByRole("option", { name: "round2-other", exact: true }).click();
      await expect(row.locator(".row-note.is-error")).toBeVisible();
      await expect(control).toContainText("round2-local");
      expect((await product.api("/api/models")).find((x: any) => x.id === saved.id).model).toBe("round2-local");
      await control.click(); await page.getByRole("option", { name: "round2-other", exact: true }).click();
      await expect(card.locator(".model-row").filter({ has: page.locator(".model-row-title strong", { hasText: /^round2-other$/ }) })).toBeVisible();
      expect((await product.api("/api/models")).find((x: any) => x.id === saved.id).model).toBe("round2-other");
      expect(writes).toBe(2);
    } finally {
      if (!page.isClosed()) await page.unroute(endpoint);
      await product.api(`/api/models/${saved.id}`, { replacementModelId: null }, "DELETE");
      await product.api(`/api/models/${taken.id}`, { replacementModelId: null }, "DELETE");
      await product.api(`/api/providers/${provider.id}`, undefined, "DELETE");
    }
  });

  test("R2-APPC-035 failed provider discovery retains the saved model and forced refresh restores the local protocol catalog", { annotation: { type: "case", description: "R2-APPC-035" } }, async ({ product, page, openSettings }) => {
    const provider = await product.api("/api/providers", { name: "Owned refresh", baseUrl: product.model.baseUrl, apiVariant: "openai", apiToken: "owned-key" });
    const saved = await product.api(`/api/providers/${provider.id}/models`, { model: "round2-local" });
    await page.reload(); let reads = 0, forced = false; const endpoint = `**/api/providers/${provider.id}/models*`;
    await page.route(endpoint, route => {
      if (route.request().method() !== "GET") return route.continue();
      reads++; forced ||= new URL(route.request().url()).searchParams.get("refresh") === "1";
      return reads === 1 ? route.abort("failed") : route.continue();
    });
    try {
      const dialog = await openSettings("Models");
      const card = dialog.getByRole("region", { name: "Owned refresh", exact: true });
      const row = card.locator(".model-row").filter({ has: page.locator(".model-row-title strong", { hasText: /^round2-local$/ }) });
      await row.locator(".model-row-main").click();
      await expect(row.locator(".row-note.is-error")).toBeVisible();
      const control = row.locator(".list-select-trigger");
      await expect(control).toContainText("round2-local");
      await row.getByRole("button", { name: "Refresh list", exact: true }).click();
      await expect(row.locator(".row-note.is-error")).toHaveCount(0);
      await control.click(); await expect(page.getByRole("option", { name: "round2-other", exact: true })).toBeVisible();
      expect(forced).toBe(true); expect(reads).toBe(2);
      expect((await product.api("/api/models")).find((x: any) => x.id === saved.id).model).toBe("round2-local");
    } finally {
      if (!page.isClosed()) await page.unroute(endpoint);
      await product.api(`/api/models/${saved.id}`, { replacementModelId: null }, "DELETE");
      await product.api(`/api/providers/${provider.id}`, undefined, "DELETE");
    }
  });
});
