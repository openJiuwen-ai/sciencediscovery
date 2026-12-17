/**
 * E2E-META
 * Purpose: Verify web settings through the Desktop product flow.
 * Steps:
 *   1. Verify that blank saved DeepSeek key reactivates search without changing reader and failed deletion keeps the key.
 *   2. Also verify that paid key retries retain the draft then clear it and free-engine edits never replay secrets.
 * Environment: Desktop Chromium with a loopback Control API and an isolated Store. The adapter endpoint is controlled by the spec.
 * Type: mocked
 * LLM: Deterministic local model responses when a test sends a turn.
 * WebSearch: Controlled settings or permission path; no live search provider.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: No external service calls required.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, app state and temporary files.
 */

import { randomUUID } from "node:crypto";
import { test, expect } from "./system-fixture.js";
const tags = ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"];
test.use({ productEnvironment: {
  SCIENCE_AGENT_EXECUTOR: "jiuwenswarm",
  SCIENCE_AGENT_ADAPTER_URL: "http://127.0.0.1:1",
  SCIENCE_AGENT_JIUWENSWARM_WEB_TOOLS: "jiuwenswarm",
  SCIENCE_AGENT_JIUWENSWARM_TOOLS: "jiuwenswarm",
} });
test.describe("Round2 JiuwenSwarm web settings with real encrypted credentials", { tag: tags }, () => {
  test.beforeEach(async ({ product }) => {
    expect(await product.api("/api/web/settings")).toMatchObject({ backend: "jiuwenswarm", webBackend: "jiuwenswarm" });
  });

  test("R2-APPC-047 blank saved DeepSeek key reactivates search without changing reader and failed deletion keeps the key", { annotation: { type: "case", description: "R2-APPC-047" } }, async ({ product, page, openSettings }) => {
    const secret = `owned-deepseek-${randomUUID()}`;
    await product.api("/api/web/settings", { providerApiKeys: { deepseek: secret }, deepseekEnabled: false, paidSearchProviders: [], fetchProvider: "jina" }, "PUT");
    let failDelete = true; const writes: any[] = [];
    await page.route("**/api/web/settings", route => {
      if (route.request().method() !== "PUT") { return route.continue(); } const body = route.request().postDataJSON(); writes.push(body);
      if (failDelete && body.providerApiKeys?.deepseek === null) { return route.abort("failed"); } return route.continue();
    });
    try {
      const dialog = await openSettings("Web search"), row = dialog.locator(".settings-row").filter({ has: page.locator(".row-title strong", { hasText: /^DeepSeek$/ }) });
      await expect(row).toContainText("Search inactive"); await row.getByRole("button", { name: "Configure key", exact: true }).click();
      const modal = page.getByRole("dialog", { name: "DeepSeek · API Key", exact: true }); await expect(modal.getByLabel("API Key", { exact: true })).toHaveValue(""); await modal.getByRole("button", { name: "Save", exact: true }).click();
      await expect.poll(async () => (await product.api("/api/web/settings")).deepseekEnabled).toBe(true); expect(writes[0].providerApiKeys).toBeUndefined();
      expect((await product.api("/api/web/settings")).fetchProvider).toBe("jina"); await expect(row).toContainText("Configured");
      await dialog.getByRole("combobox", { name: "Fetch with", exact: true }).selectOption("deepseek");
      await expect.poll(async () => (await product.api("/api/web/settings")).fetchProvider).toBe("deepseek");
      const beforeDelete = await product.api("/api/web/settings");
      const remove = async () => { await row.getByRole("button", { name: "DeepSeek · Delete", exact: true }).click(); await page.getByRole("dialog", { name: "Remove key?", exact: true }).getByRole("button", { name: "Delete", exact: true }).click(); };
      await remove(); await expect(dialog.getByRole("alert")).toBeVisible(); expect(await product.api("/api/web/settings")).toEqual(beforeDelete);
      failDelete = false; await remove(); await expect.poll(async () => (await product.api("/api/web/settings")).providers.find((x: any) => x.provider === "deepseek").hasApiKey).toBe(false);
      const saved = await product.api("/api/web/settings"); expect(saved.fetchProvider).toBe("jina"); expect(saved.deepseekEnabled).toBe(false); expect(saved.paidSearchProviders).not.toContain("deepseek");
      await page.reload(); const reopened = await openSettings("Web search"); expect(await reopened.innerHTML()).not.toContain(secret); expect(JSON.stringify(saved)).not.toContain(secret);
      await reopened.locator(".settings-row").filter({ has: page.locator(".row-title strong", { hasText: /^DeepSeek$/ }) }).getByRole("button", { name: "Configure key", exact: true }).click();
      await expect(page.getByRole("dialog", { name: "DeepSeek · API Key", exact: true }).getByLabel("API Key", { exact: true })).toHaveValue("");
    } finally { await page.unroute("**/api/web/settings"); }
  });

  test("R2-APPC-048 paid key retries retain the draft then clear it and free-engine edits never replay secrets", { annotation: { type: "case", description: "R2-APPC-048" } }, async ({ product, page, openSettings }) => {
    await product.api("/api/web/settings", { providerApiKeys: { jina: "owned-reader", bocha: null }, fetchProvider: "jina" }, "PUT");
    let fail = true; const writes: any[] = [];
    await page.route("**/api/web/settings", route => { if (route.request().method() !== "PUT") { return route.continue(); } writes.push(route.request().postDataJSON()); return fail ? route.abort("failed") : route.continue(); });
    try {
      const dialog = await openSettings("Web search"), row = dialog.locator(".settings-row").filter({ has: page.locator(".row-title strong", { hasText: /^Bocha$/ }) });
      const original = await product.api("/api/web/settings");
      await row.getByRole("button", { name: "Configure key", exact: true }).click(); const modal = page.getByRole("dialog", { name: "Bocha · API Key", exact: true }), input = modal.getByLabel("API Key", { exact: true });
      await input.fill("owned-first-draft"); await modal.getByRole("button", { name: "Save", exact: true }).click(); await expect(modal.getByRole("alert")).toBeVisible(); await expect(input).toHaveValue("owned-first-draft");
      expect((await product.api("/api/web/settings")).providers.find((x: any) => x.provider === "bocha").hasApiKey).toBe(false);
      fail = false; const corrected = `owned-corrected-${randomUUID()}`; await input.fill(corrected); await modal.getByRole("button", { name: "Save", exact: true }).click(); await expect(modal).toHaveCount(0);
      await expect(row).toContainText("Configured"); const before = await product.api("/api/web/settings");
      expect(writes[1]).toEqual({ providerApiKeys: { bocha: corrected } });
      expect(before.providers.filter((x: any) => x.provider !== "bocha")).toEqual(original.providers.filter((x: any) => x.provider !== "bocha"));
      expect(before.fetchProvider).toBe(original.fetchProvider);
      await row.getByRole("button", { name: "Configure key", exact: true }).click(); await expect(modal.getByLabel("API Key", { exact: true })).toHaveValue(""); await modal.getByRole("button", { name: "Cancel", exact: true }).click();
      await dialog.getByRole("switch", { name: "DuckDuckGo", exact: true }).click(); await expect.poll(() => writes.length).toBe(3);
      expect(Object.keys(writes[2])).toEqual(["freeSearchEngines"]); await expect.poll(async () => (await product.api("/api/web/settings")).freeSearchEngines.duckduckgo).toBe(!before.freeSearchEngines.duckduckgo);
      const after = await product.api("/api/web/settings"); expect(after.fetchProvider).toBe(before.fetchProvider); expect(after.providers).toEqual(before.providers);
      await page.reload(); const reopened = await openSettings("Web search"); expect(await reopened.innerHTML()).not.toContain(corrected); expect(JSON.stringify(after)).not.toContain(corrected);
      const reopenedRow = reopened.locator(".settings-row").filter({ has: page.locator(".row-title strong", { hasText: /^Bocha$/ }) });
      await expect(reopenedRow).toContainText("Configured"); await reopenedRow.getByRole("button", { name: "Configure key", exact: true }).click();
      await expect(page.getByRole("dialog", { name: "Bocha · API Key", exact: true }).getByLabel("API Key", { exact: true })).toHaveValue("");
    } finally { await page.unroute("**/api/web/settings"); }
  });
});
