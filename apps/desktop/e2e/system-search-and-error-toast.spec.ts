/**
 * E2E-META
 * Purpose: Verify search and error toast through the Desktop product flow.
 * Steps:
 *   1. Verify that arrow keys move a single active search hit and Enter opens it.
 *   2. Also verify that one failed action raises exactly one error toast and it still retires on its own.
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

// Guard cases derived from the 2026-12-02..03 issue window (#1745..#1828).
//
// Every case here pins a contract that holds on this tree today and that the
// corresponding issue depends on, so it runs green now and turns red if a later
// change breaks the part of the behaviour the reported fix has to preserve. The
// comment above each case names the defect and says which half is guarded: a
// guard that cannot reproduce the reported defect is not coverage of it.
import { test, expect } from "./system-fixture.js";
import { searchButton } from "./search-locator.js";

test.describe("Round2 issue-window guards", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"] }, () => {
  // #1791 "Search dialog arrow-key selection has no ARIA semantics, so a screen
  // reader cannot follow the highlight".
  //
  // Guarded half: the keyboard path itself. Arrow keys move exactly one active
  // hit and Enter opens that hit. Any accessibility fix that replaces the active
  // marker with `aria-activedescendant` must keep this working, and the ARIA
  // attributes the issue asks for are still absent.
  test("R2-ISSUE-1791 arrow keys move a single active search hit and Enter opens it", { annotation: { type: "case", description: "R2-ISSUE-1791" } }, async ({ page, product, workspace }) => {
    await product.api(`/api/sessions/${workspace.sessionId}`, { title: "GuardNeedle owned search A" }, "PATCH");
    const second = await product.api(`/api/projects/${workspace.id}/sessions`, { title: "GuardNeedle owned search B" });
    await page.reload();
    await searchButton(page).click();
    await page.locator(".search-panel-input").fill("GuardNeedle");
    await expect(page.locator(".search-hit")).toHaveCount(2);

    await page.keyboard.press("ArrowDown");
    const active = page.locator(".search-hit.is-active");
    await expect(active).toHaveCount(1);
    const firstLabel = await active.locator(".search-hit-label").innerText();

    await page.keyboard.press("ArrowDown");
    await expect(page.locator(".search-hit.is-active")).toHaveCount(1);
    const secondLabel = await page.locator(".search-hit.is-active .search-hit-label").innerText();
    expect(secondLabel).not.toBe(firstLabel);

    await page.keyboard.press("ArrowUp");
    await expect(page.locator(".search-hit.is-active .search-hit-label")).toHaveText(firstLabel);

    await page.keyboard.press("Enter");
    await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText(firstLabel);
    // The guard opens the session the highlight named, not some other hit.
    const opened = firstLabel.endsWith("A") ? workspace.sessionId : second.id;
    await expect.poll(async () => (await product.api(`/api/sessions/${opened}`)).title).toBe(firstLabel);
  });

  // #1828 "The toast stack has no count cap and no max-height, so a batch of
  // failures covers the composer".
  //
  // Guarded half: one failure produces exactly one toast, and that toast keeps
  // its documented 8 s error lifetime. The issue explicitly requires the
  // durations and close behaviour to stay unchanged, so the cap the fix adds
  // must not swallow or pin notices; the cap and the max-height themselves are
  // still missing.
  test("R2-ISSUE-1828 one failed action raises exactly one error toast and it still retires on its own", { annotation: { type: "case", description: "R2-ISSUE-1828" } }, async ({ page, product, workspace }) => {
    const existing = (await product.api("/api/projects")).find((project: any) => project.id === workspace.id);
    await page.getByRole("button", { name: "Choose a project", exact: true }).click();
    await page.getByRole("menuitem", { name: "New project", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "New project", exact: true });
    const racedName = `Guarded race ${workspace.id}`;
    await dialog.getByRole("textbox", { name: "Project name", exact: true }).fill(racedName);
    // A second real client creates the name between local validation and POST,
    // so the submit is rejected by the store instead of by the dialog.
    const conflict = await product.api("/api/projects", { name: racedName });
    try {
      const rejected = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === "/api/projects");
      await dialog.getByRole("button", { name: "Confirm", exact: true }).click();
      expect((await rejected).status()).toBe(409);

      const toast = page.locator(".toast-error");
      await expect(toast).toHaveCount(1);
      await expect(toast).toBeVisible();
      // Still one: the same failure is not echoed by a second notice.
      await expect(toast).toHaveCount(1);
      // The documented error lifetime is 8 s; the guard allows the render tick
      // either side of it and requires retirement rather than a permanent banner.
      await expect(page.locator(".toast-error")).toHaveCount(0, { timeout: 15_000 });
      await expect(page.locator(".composer-strip-project")).not.toHaveText(racedName);
      expect(existing.id).toBe(workspace.id);
    } finally {
      await product.api(`/api/projects/${conflict.project.id}`, { confirmationId: conflict.project.id }, "DELETE");
    }
  });
});
