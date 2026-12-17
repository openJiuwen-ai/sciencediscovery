/**
 * E2E-META
 * Purpose: Verify evolve candidates through the Desktop product flow.
 * Steps:
 *   1. Verify that actual candidate and parent source reads keep the latest selection and dismiss only the top source sheet.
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
import { seedEvolveHistory } from "./evolve-history.fixture.js";

test("R2-APPC-081 actual candidate and parent source reads keep the latest selection and dismiss only the top source sheet", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"], annotation: [{ type: "case", description: "R2-APPC-081" }, { type: "boundary_fixture", description: "Explicit historical EvolutionStore/event-log/candidate migration; real public API source reads. Delays preserve original HTTP responses and hashes; no fake search execution." }] }, async ({ page, product, workspace }) => {
  const response = await fetch(product.origin + `/api/sessions/${workspace.sessionId}/messages`, { method: "POST", headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" }, body: JSON.stringify({ content: "Record the owned historical comparison." }) }); expect(response.ok).toBe(true); await response.text();
  await product.api(`/api/sessions/${workspace.sessionId}`, { title: "Owned evolve candidates" }, "PATCH");
  const history = await seedEvolveHistory(product, workspace.sessionId, workspace.id);
  let held = 0, delivered = 0, rootReads = 0, release!: () => void; const barrier = new Promise<void>(done => { release = done; });
  const sourcePath = `**/api/evolve/runs/${history.runId}/candidates/*`;
  await page.route(sourcePath, async route => {
    const url = new URL(route.request().url()); const hash = decodeURIComponent(url.pathname.split("/").at(-1)!);
    const hold = hash === history.hashes[1] || (hash === history.hashes[0] && rootReads++ === 0);
    const actual = await route.fetch(); expect(actual.ok()).toBe(true); const record = await actual.json(); expect(record.hash).toBe(hash);
    if (hold) { held++; await barrier; } await route.fulfill({ response: actual }); if (hold) delivered++;
  });
  try {
    await page.reload(); await expect(page.locator(".app-shell")).toBeVisible(); await page.locator(".side-session").filter({ hasText: "Owned evolve candidates" }).click();
    await page.locator(".evolve-run-open").click(); await expect(page.locator(".evolve-detail")).toBeVisible();
    await page.locator(".evolve-node-row").nth(1).click(); await expect.poll(() => held).toBe(2);
    await page.locator(".evolve-node-row").nth(2).press("Enter"); await expect(page.locator(".evolve-drawer")).toContainText("OWNED_B"); await expect(page.locator(".evolve-drawer")).not.toContainText("OWNED_A");
    release(); await expect.poll(() => delivered).toBe(2); await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    await expect(page.locator(".evolve-drawer")).toContainText("OWNED_B"); await expect(page.locator(".evolve-drawer")).not.toContainText("OWNED_A");
    await page.locator(".evolve-drawer-expand").click(); await expect(page.locator(".evolve-source-modal")).toContainText("OWNED_B"); await page.keyboard.press("Escape"); await expect(page.locator(".evolve-source-modal")).toHaveCount(0); await expect(page.locator(".evolve-detail")).toBeVisible();
    await page.locator(".evolve-drawer-expand").click();
    // The source sheet has no focus trap. Keyboard activation of a candidate
    // row changes the selection while it is open, exercising automatic close.
    await page.locator(".evolve-node-row").nth(0).press("Enter"); await expect(page.locator(".evolve-source-modal")).toHaveCount(0);
    await expect(page.locator(".evolve-drawer")).toContainText("return x"); await expect(page.locator(".evolve-drawer")).not.toContainText("OWNED_B"); await expect(page.locator(".evolve-diff-row.is-removed")).toHaveCount(0);
    expect((await product.api(`/api/evolve/runs?sessionId=${workspace.sessionId}`)).find((run: any) => run.id === history.runId).status).toBe("succeeded");
  } finally { release(); await page.unroute(sourcePath); }
});
