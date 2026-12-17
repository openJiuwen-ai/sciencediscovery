/**
 * E2E-META
 * Purpose: Verify settings through the Desktop product flow.
 * Steps:
 *   1. Verify that a saved decimal GB quota immediately rejects oversized attachments without an upload request.
 *   2. Also verify that unlimited quota survives real Store reload and restores its finite default.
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

test.describe("Round2 Desktop real API settings", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"] }, () => {
  test("R2-APPC-038 a saved decimal GB quota immediately rejects oversized attachments without an upload request", { annotation: { type: "case", description: "R2-APPC-038" } }, async ({ product, page, openSettings }) => {
    const before = await product.api("/api/quota-settings");
    await product.api("/api/quota-settings", { ...before, uploadMaxFileBytes: 40_000_000 }, "PUT");
    try {
      const dialog = await openSettings("Run quotas");
      await dialog.getByRole("spinbutton", { name: "Upload file limit", exact: true }).fill("0.02");
      await dialog.getByRole("spinbutton", { name: "Upload file limit", exact: true }).blur();
      await expect.poll(async () => (await product.api("/api/quota-settings")).uploadMaxFileBytes).toBe(20_000_000);
      expect(await product.api("/api/quota-settings")).toEqual({ ...before, uploadMaxFileBytes: 20_000_000 });
      await page.keyboard.press("Escape");
      let uploads = 0; page.on("request", request => { if (request.method() === "POST" && request.url().includes("/workspace/upload")) uploads++; });
      await page.locator('input[type="file"]').first().setInputFiles({ name: "too-big.txt", mimeType: "text/plain", buffer: Buffer.alloc(20_000_001, 120) });
      await expect(page.getByText(/too-big.txt exceeds .* and was not uploaded/)).toBeVisible();
      expect(uploads).toBe(0);
      await page.reload();
      const reopened = await openSettings("Run quotas");
      await expect(reopened.getByRole("spinbutton", { name: "Upload file limit", exact: true })).toHaveValue("0.02");
    } finally { await product.api("/api/quota-settings", before, "PUT"); }
  });
  test("R2-APPC-036 serializes an in-flight timeout edit and persists the newest correction", { annotation: { type: "case", description: "R2-APPC-036" } }, async ({ product, page, openSettings }) => {
    const before = await product.api("/api/timeout-settings");
    await product.api("/api/timeout-settings", { ...before, gatewayIdleTimeoutMs: 40_000, gatewayTurnTimeoutMs: 60_000 }, "PUT");
    const dialog = await openSettings("Timeouts");
    const inputs = dialog.locator('input[type="number"]');
    const requests: any[] = []; let release!: () => void;
    const barrier = new Promise<void>(done => { release = done; });
    await page.route("**/api/timeout-settings", async route => {
      if (route.request().method() !== "PUT") return route.continue();
      requests.push(route.request().postDataJSON());
      if (requests.length === 1) { await barrier; return route.abort("failed"); }
      return route.continue();
    });
    try {
      await inputs.nth(0).fill("20"); await inputs.nth(0).blur();
      await expect.poll(() => requests.length).toBe(1);
      await inputs.nth(1).fill("30"); await inputs.nth(1).blur();
      expect(requests).toHaveLength(1); release();
      await expect.poll(async () => (await product.api("/api/timeout-settings")).gatewayTurnTimeoutMs).toBe(30_000);
      expect(requests).toHaveLength(2);
      expect(requests[1]).toMatchObject({ gatewayIdleTimeoutMs: 20_000, gatewayTurnTimeoutMs: 30_000 });
      await expect(dialog.getByRole("alert")).toHaveCount(0);
    } finally { release(); if (!page.isClosed()) { await page.unroute("**/api/timeout-settings"); } await product.api("/api/timeout-settings", before, "PUT"); }
  });

  test("R2-APPC-037 composition Enter leaves the numeric draft uncommitted; normal blur persists it", { annotation: { type: "case", description: "R2-APPC-037" } }, async ({ product, page, openSettings }) => {
    const before = await product.api("/api/timeout-settings");
    await product.api("/api/timeout-settings", { ...before, kernelIdleTimeoutMs: 60_000 }, "PUT");
    const dialog = await openSettings("Timeouts"), input = dialog.locator('input[type="number"]').nth(2);
    let writes = 0; page.on("request", request => { if (request.method() === "PUT" && request.url().endsWith("/api/timeout-settings")) writes++; });
    try {
      await input.fill("1.25");
      await input.dispatchEvent("keydown", { key: "Enter", code: "Enter", isComposing: true });
      expect(writes).toBe(0); await expect(input).toBeFocused();
      await input.press("Enter");
      await expect.poll(async () => (await product.api("/api/timeout-settings")).kernelIdleTimeoutMs).toBe(1250);
      expect(writes).toBe(1);
    } finally { await product.api("/api/timeout-settings", before, "PUT"); }
  });

  test("R2-APPC-039 unlimited quota survives real Store reload and restores its finite default", { annotation: { type: "case", description: "R2-APPC-039" } }, async ({ product, page, openSettings }) => {
    const before = await product.api("/api/quota-settings");
    await product.api("/api/quota-settings", { ...before, runnerMaxWorkspaceBytes: 5_000_000_000 }, "PUT");
    try {
      let dialog = await openSettings("Run quotas");
      const toggle = dialog.getByRole("switch").first();
      await toggle.click();
      await expect.poll(async () => (await product.api("/api/quota-settings")).runnerMaxWorkspaceBytes).toBe(0);
      await expect(dialog.locator('input[type="number"]').nth(1)).toBeDisabled();
      await page.reload(); dialog = await openSettings("Run quotas");
      await expect(dialog.getByRole("switch").first()).toHaveAttribute("aria-checked", "true");
      await dialog.getByRole("switch").first().click();
      await expect.poll(async () => (await product.api("/api/quota-settings")).runnerMaxWorkspaceBytes).toBe(10_000_000_000);
      const after = await product.api("/api/quota-settings");
      for (const key of ["runnerMaxOutputBytes", "uploadMaxFileBytes", "uploadMaxRequestBytes"]) expect(after[key]).toBe(before[key]);
    } finally { await product.api("/api/quota-settings", before, "PUT"); }
  });
});
