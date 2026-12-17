/**
 * E2E-META
 * Purpose: Verify turn usage through the Desktop product flow.
 * Steps:
 *   1. Verify that a failed real turn usage read retries into exact model tokens and a closed old popover cannot leak into B.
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

import { requireValue } from "../../../test/helpers/st-assertions.js";
import { test, expect } from "./system-fixture.js";

test("R2-APPC-078 a failed real turn usage read retries into exact model tokens and a closed old popover cannot leak into B", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"], annotation: { type: "case", description: "R2-APPC-078" } }, async ({ page, product, workspace }) => {
  await product.api(`/api/sessions/${workspace.sessionId}`, { title: "Usage source A" }, "PATCH");
  const streamed = await fetch(`${product.origin}/api/sessions/${workspace.sessionId}/messages`, { method: "POST", headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" }, body: JSON.stringify({ content: "Produce one real model usage record" }) });
  expect(streamed.status).toBe(200); await streamed.text();
  await product.api(`/api/sessions/${workspace.sessionId}`, { title: "Usage source A" }, "PATCH");
  const other = await product.api(`/api/projects/${workspace.id}/sessions`, { title: "Usage destination B" });
  let mode: "fail" | "pass" | "hold" = "fail", held = false, release!: () => void;
  const barrier = new Promise<void>(done => { release = done; });
  const endpoint = `**/api/sessions/${workspace.sessionId}/usage`;
  await page.route(endpoint, async route => {
    if (mode === "fail") return route.abort("failed");
    if (mode === "pass") return route.continue();
    const actual = await route.fetch(); held = true; await barrier; await route.fulfill({ response: actual }).catch(() => {});
  });
  const openFailed = async () => {
    await page.reload(); await page.locator(".side-session").filter({ hasText: "Usage source A" }).click();
    await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText("Usage source A");
    await page.getByRole("button", { name: "Usage this turn", exact: true }).last().click();
    await expect(page.locator(".turn-usage-error")).toContainText("Could not load usage.");
    await expect(page.locator(".turn-usage-panel")).not.toContainText("0 tok");
  };
  try {
    await openFailed(); mode = "pass";
    await page.locator(".turn-usage-error").getByRole("button", { name: "Retry", exact: true }).click();
    await expect(page.locator(".turn-usage-error")).toHaveCount(0);
    await expect(page.locator(".turn-usage-models")).toContainText("Round2 local model");
    await expect(page.locator(".turn-usage-heading")).toContainText("7 tok");
    await expect(page.locator(".turn-usage-panel dl")).toContainText("3 tok");
    await expect(page.locator(".turn-usage-panel dl")).toContainText("4 tok");
    const box = await page.locator(".turn-usage-panel").boundingBox();
    const viewport = requireValue(page.viewportSize(), "page.viewportSize()"); expect(requireValue(box, "box").x).toBeGreaterThanOrEqual(8); expect(requireValue(box, "box").y).toBeGreaterThanOrEqual(8);
    expect(requireValue(box, "box").x + requireValue(box, "box").width).toBeLessThanOrEqual(viewport.width); expect(requireValue(box, "box").y + requireValue(box, "box").height).toBeLessThanOrEqual(viewport.height);
    await page.keyboard.press("Escape"); await expect(page.locator(".turn-usage-panel")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Usage this turn", exact: true }).last()).toBeFocused();
    mode = "fail"; await openFailed(); mode = "hold";
    await page.locator(".turn-usage-error").getByRole("button", { name: "Retry", exact: true }).click();
    await expect.poll(() => held).toBe(true);
    await expect(page.locator(".turn-usage-error button")).toHaveCount(0);
    await expect(page.locator(".turn-usage-panel")).toContainText("Loading usage…");
    await page.keyboard.press("Escape"); await expect(page.getByRole("button", { name: "Usage this turn", exact: true }).last()).toBeFocused();
    await page.locator(".side-session").filter({ hasText: "Usage destination B" }).click();
    await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText("Usage destination B");
    const completed = page.waitForResponse(response => new URL(response.url()).pathname === `/api/sessions/${workspace.sessionId}/usage`);
    release(); await completed;
    await expect(page.locator(".turn-usage-panel")).toHaveCount(0); await expect(page.locator(".turn-usage-trigger")).toHaveCount(0);
    expect((await product.api(`/api/sessions/${other.id}`)).messages).toHaveLength(0);
  } finally { release(); await page.unroute(endpoint); }
});
