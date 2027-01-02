/**
 * E2E-META
 * Purpose: Verify evolve stream through the Desktop product flow.
 * Steps:
 *   1. Verify that genuine event bytes reordered and replayed by transport retain maximum cursor and finite resume budget.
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

test("R2-APPC-080 genuine event bytes reordered and replayed by transport retain maximum cursor and finite resume budget", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"], annotation: [{ type: "case", description: "R2-APPC-080" }, { type: "boundary_fixture", description: "Historical EvolutionStore log plus transparent byte fault transport: frames retain real production event JSON, reordered/replayed/closed only. Actual run metadata remains authoritative." }] }, async ({ page, product, workspace }) => {
  const response = await fetch(product.origin + `/api/sessions/${workspace.sessionId}/messages`, { method: "POST", headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" }, body: JSON.stringify({ content: "Record owned stream history." }) }); expect(response.ok).toBe(true); await response.text();
  await product.api(`/api/sessions/${workspace.sessionId}`, { title: "Owned stream history" }, "PATCH");
  const history = await seedEvolveHistory(product, workspace.sessionId, workspace.id);
  const cursors: number[] = []; let original: string[] = [], reads = 0, disconnect = false;
  page.on("request", request => { if (new URL(request.url()).pathname === "/api/evolve/runs" && cursors.length) reads++; });
  await page.route(`**/api/evolve/runs/${history.runId}/events?*`, async route => {
    cursors.push(Number(new URL(route.request().url()).searchParams.get("after") ?? 0));
    if (disconnect) return route.abort("failed");
    const actual = await route.fetch(); expect(actual.ok()).toBe(true); const body = await actual.text();
    if (!original.length) { original = body.split("\n\n").filter(frame => frame.includes("data:")); expect(original).toHaveLength(4); }
    const selected = cursors.length === 1 ? [original[0], original[2], original[1]] : cursors.length === 2 ? [original[2], original[3]] : [original[3]];
    await route.fulfill({ response: actual, body: selected.join("\n\n") + "\n\n" });
  });
  await page.reload(); await expect(page.locator(".app-shell")).toBeVisible(); await page.locator(".side-session").filter({ hasText: "Owned stream history" }).click(); await page.locator(".evolve-run-open").click();
  await expect.poll(() => cursors).toEqual([0, 3, 4, 4]); await expect(page.locator(".evolve-node-row")).toHaveCount(3); await expect.poll(() => reads).toBeGreaterThanOrEqual(1);
  await page.waitForTimeout(2300); expect(cursors).toEqual([0, 3, 4, 4]); expect((await product.api(`/api/evolve/runs?sessionId=${workspace.sessionId}`))[0].status).toBe("succeeded");
  // Close and reopen with a transport failure. Closing the panel while its
  // two-second reconnect timer is pending must dispose that timer.
  await page.getByRole("button", { name: "Collapse panel", exact: true }).click(); disconnect = true;
  await page.locator(".evolve-run-open").click(); await expect.poll(() => cursors.length).toBe(5); await page.getByRole("button", { name: "Collapse panel", exact: true }).click();
  await page.waitForTimeout(2500); expect(cursors).toHaveLength(5);
});
