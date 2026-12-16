/**
 * E2E-META
 * Purpose: Verify navigation through the Desktop product flow.
 * Steps:
 *   1. Verify that retry reruns failed bootstrap and a late old catalog failure cannot replace the restored session.
 *   2. Also verify that late search success and failure cannot overwrite newer real Store hits or a cleared query and retry trims the current query.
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
import { searchButton } from "./search-locator.js";

test.describe("Round2 real Desktop bootstrap and search generations", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"] }, () => {
  test("R2-APPC-069 retry reruns failed bootstrap and a late old catalog failure cannot replace the restored session", { annotation: { type: "case", description: "R2-APPC-069" } }, async ({ page, product, workspace }) => {
    await product.api(`/api/sessions/${workspace.sessionId}`, { title: "Recovered owned workspace" }, "PATCH");
    await page.reload(); await page.locator(".side-session").filter({ hasText: "Recovered owned workspace" }).click();
    await expect(page.locator(".task-head-title")).toHaveText("Recovered owned workspace");
    let settings = 0, models = 0, held = false, release!: () => void;
    const barrier = new Promise<void>(done => { release = done; });
    await page.route("**/api/settings", route => ++settings === 1 ? route.abort("connectionrefused") : route.continue());
    await page.route("**/api/models", async route => { models++; if (models === 1) { held = true; await barrier; return route.abort("connectionrefused").catch(() => {}); } return route.continue(); });
    try {
      await page.reload(); await expect(page.locator(".boot-card.is-offline")).toBeVisible();
      await expect.poll(() => held).toBe(true);
      await page.getByRole("button", { name: "Retry", exact: true }).click();
      await expect(page.locator(".app-shell")).toBeVisible();
      await expect(page.locator(".task-head-title")).toHaveText("Recovered owned workspace");
      expect(settings).toBeGreaterThanOrEqual(2); expect(models).toBeGreaterThanOrEqual(2);
      const late = page.waitForEvent("requestfailed", request => request.url() === `${product.desktop}/api/models`);
      release(); await late;
      await expect(page.locator(".boot-card.is-offline")).toHaveCount(0);
      await expect(page.locator(".task-head-title")).toHaveText("Recovered owned workspace");
      await page.locator(".composer textarea").fill("Confirm recovery with a real stored turn");
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await expect(page.getByText("Owned final answer.", { exact: false })).toBeVisible();
      expect((await product.api(`/api/sessions/${workspace.sessionId}`)).messages.some((message: any) => message.content === "Confirm recovery with a real stored turn")).toBe(true);
      await expect.poll(async () => (await product.api(`/api/sessions/${workspace.sessionId}/runs`)).at(-1)?.status).toBe("completed");
    } finally { release(); await page.unroute("**/api/settings"); await page.unroute("**/api/models"); }
  });

  test("R2-APPC-071 late search success and failure cannot overwrite newer real Store hits or a cleared query and retry trims the current query", { annotation: { type: "case", description: "R2-APPC-071" } }, async ({ page, product, workspace }) => {
    await product.api(`/api/sessions/${workspace.sessionId}`, { title: "OldNeedle owned search A" }, "PATCH");
    const second = await product.api(`/api/projects/${workspace.id}/sessions`, { title: "NewNeedle owned search B" });
    await page.reload(); await searchButton(page).click();
    const field = page.locator(".search-panel-input");
    const phase = async (fail: boolean, clear: boolean) => {
      let held = false, release!: () => void;
      const barrier = new Promise<void>(done => { release = done; });
      const endpoint = "**/api/search?q=OldNeedle*";
      await page.route(endpoint, async route => {
        const actual = await route.fetch(); held = true; await barrier;
        await (fail ? route.abort("failed") : route.fulfill({ response: actual })).catch(() => {});
      });
      try {
        await field.fill("OldNeedle"); await expect.poll(() => held).toBe(true);
        await field.fill(clear ? "" : "NewNeedle");
        if (!clear) await expect(page.locator(".search-hit-label")).toHaveText(["NewNeedle owned search B"]);
        else await expect(page.locator(".search-hit")).toHaveCount(0);
        const done = page.waitForEvent(fail ? "requestfailed" : "requestfinished", request => new URL(request.url()).searchParams.get("q") === "OldNeedle");
        release(); await done;
        await expect(page.locator(".search-panel-note.is-error")).toHaveCount(0);
        if (clear) await expect(page.locator(".search-hit")).toHaveCount(0);
        else await expect(page.locator(".search-hit-label")).toHaveText(["NewNeedle owned search B"]);
      } finally { release(); await page.unroute(endpoint); }
    };
    await phase(false, false); await phase(true, false); await phase(false, true);
    let attempts = 0; const queries: string[] = [];
    await page.route("**/api/search*", route => { queries.push(new URL(route.request().url()).searchParams.get("q")!); return ++attempts === 1 ? route.abort("failed") : route.continue(); });
    await field.fill("  NewNeedle  "); await expect(page.locator(".search-panel-note.is-error")).toBeVisible();
    await page.locator(".search-panel-retry").click();
    await expect(page.locator(".search-hit-label")).toHaveText(["NewNeedle owned search B"]);
    expect(queries).toEqual(["NewNeedle", "NewNeedle"]);
    await page.locator(".search-hit").click();
    // Search can open a named empty session: it remains a welcome page.
    await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText("NewNeedle owned search B");
    await expect(page.locator(".task-head-title")).toHaveCount(0);
    expect((await product.api(`/api/sessions/${second.id}`)).title).toBe("NewNeedle owned search B");
  });
});
