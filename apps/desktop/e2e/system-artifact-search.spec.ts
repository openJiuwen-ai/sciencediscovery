/**
 * E2E-META
 * Purpose: Verify artifact search through the Desktop product flow.
 * Steps:
 *   1. Verify that a real cross-session artifact search opens the matching bytes after outputs arrive and cancels the pending open after selecting C.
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

test("R2-APPC-072 a real cross-session artifact search opens the matching bytes after outputs arrive and cancels the pending open after selecting C", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"], annotation: { type: "case", description: "R2-APPC-072" } }, async ({ page, product, workspace }) => {
  await product.api(`/api/sessions/${workspace.sessionId}`, { title: "Search source A" }, "PATCH");
  const second = await product.api(`/api/projects/${workspace.id}/sessions`, { title: "Artifact search destination B" });
  const third = await product.api(`/api/projects/${workspace.id}/sessions`, { title: "Artifact search cancellation C" });
  const form = new FormData(); form.append("files", new Blob(['{"owner":"B search artifact exact bytes"}'], { type: "application/json" }), "owned-search-report.json");
  const response = await fetch(`${product.origin}/api/sessions/${second.id}/workspace/upload?conflict=rename`, { method: "POST", headers: { authorization: `Bearer ${product.token}` }, body: form });
  expect(response.status).toBe(201); const uploaded = await response.json();
  product.protocol.toolCalls.push({ name: "declare_artifact", arguments: { path: uploaded.uploaded[0].path, force_new_version: true } });
  const run = await fetch(`${product.origin}/api/sessions/${second.id}/messages`, { method: "POST", headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" }, body: JSON.stringify({ content: "Publish this owned output" }) });
  expect(run.status).toBe(200); await run.text();
  await product.api(`/api/sessions/${second.id}`, { title: "Artifact search destination B" }, "PATCH");
  const phase = async (cancel: boolean) => {
    let held = 0, release!: () => void; const barrier = new Promise<void>(done => { release = done; });
    const endpoint = `**/api/sessions/${second.id}/artifact-outputs`;
    await page.route(endpoint, async route => { const actual = await route.fetch(); held++; await barrier; await route.fulfill({ response: actual }).catch(() => {}); });
    try {
      await page.reload(); await expect(page.locator(".app-shell")).toBeVisible();
      if (await page.getByRole("button", { name: "Show sidebar", exact: true }).isVisible()) await page.getByRole("button", { name: "Show sidebar", exact: true }).click();
      await page.locator(".side-session").filter({ hasText: "Search source A" }).click();
      await expect(page.locator(".task-head-title")).toHaveText("Search source A");
      await searchButton(page).click();
      await page.locator(".search-panel-input").fill("owned-search-report.json");
      await page.locator(".search-hit").filter({ hasText: "owned-search-report.json" }).click();
      // Artifact search opens the document beside the current conversation.
      await expect(page.locator(".task-head-title")).toHaveText("Search source A");
      await expect.poll(() => held).toBeGreaterThan(0);
      await expect(page.locator(".doc-tab").filter({ hasText: "owned-search-report.json" })).toHaveCount(0);
      if (cancel) {
        await page.locator(".side-session").filter({ hasText: "Artifact search cancellation C" }).click();
        await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText("Artifact search cancellation C");
      }
      const landed = page.waitForResponse(item => new URL(item.url()).pathname === `/api/sessions/${second.id}/artifact-outputs`);
      release(); await landed;
      if (cancel) {
        await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText("Artifact search cancellation C");
        await expect(page.locator(".doc-tab").filter({ hasText: "owned-search-report.json" })).toHaveCount(0);
        expect((await product.api(`/api/sessions/${third.id}`)).messages).toHaveLength(0);
      } else {
        await expect(page.locator(".doc-tab.is-active")).toContainText("owned-search-report.json");
        await expect(page.locator(".tab-content-source")).toContainText("B search artifact exact bytes");
        await expect(page.locator(".doc-tab").filter({ hasText: "owned-search-report.json" })).toHaveCount(1);
      }
    } finally { release(); await page.unroute(endpoint); }
  };
  await phase(false); await phase(true);
});
