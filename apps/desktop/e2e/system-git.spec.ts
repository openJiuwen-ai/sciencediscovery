/**
 * E2E-META
 * Purpose: Verify git through the Desktop product flow.
 * Steps:
 *   1. Verify that cancelling the old real repository inspection before changing URL keeps the current commit snapshot and imports only its actual bytes.
 *   2. Also verify that actual Git inspection pages retain manually unticked packages and extend a complete selection before one pinned import.
 * Environment: Desktop Chromium with a loopback Control API and an isolated Store. JiuwenSwarm is attached when the system fixture starts.
 * Type: mocked
 * LLM: Deterministic local model responses when a test sends a turn.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: Owned loopback Git service and local git.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, app state and temporary files.
 */

import { test, expect } from "./git-protocol-fixture.js";
import type { Page, Locator } from "@playwright/test";
import type { Product } from "./system-fixture.js";

async function openGit(page: Page, settings: Locator) {
  await settings.getByRole("button", { name: "Add skill", exact: true }).click();
  await page.getByRole("menuitem", { name: "Import from GitHub", exact: true }).click();
  return page.getByRole("dialog", { name: "Import from GitHub", exact: true });
}
async function importOne(page: Page, product: Product, dialog: Locator) {
  const request = page.waitForRequest(request => request.method() === "POST" && new URL(request.url()).pathname === "/api/skills/import-git/jobs");
  const response = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === "/api/skills/import-git/jobs");
  await dialog.getByRole("button", { name: "Import 1 selected", exact: true }).click();
  const started = await (await response).json();
  await expect.poll(async () => (await product.api(`/api/skills/import-git/jobs/${started.id}`)).status, { timeout: 30_000 }).toBe("done");
  expect((await product.api(`/api/skills/import-git/jobs/${started.id}`)).failures).toEqual([]);
  await expect(dialog).toHaveCount(0); return (await request).postDataJSON();
}
test.describe("Round2 real Git HTTPS protocol, CLI checkout and Skill Store", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"] }, () => {
  test("R2-APPC-062 cancelling the old real repository inspection before changing URL keeps the current commit snapshot and imports only its actual bytes", { annotation: [{ type: "case", description: "R2-APPC-062" }, { type: "boundary_fixture", description: "Owned HTTPS git-http-backend repositories and scoped CA trust; no product API replacement. URL is disabled during inspection, so the reachable replacement uses the real Cancel action first." }] }, async ({ page, product, git, openSettings }) => {
    const settings = await openSettings("Skills"), dialog = await openGit(page, settings);
    const url = dialog.getByRole("textbox", { name: "Repository URL", exact: true });
    let held = false, release!: () => void; const barrier = new Promise<void>(done => { release = done; });
    const endpoint = "**/api/skills/import-git/inspect";
    await page.route(endpoint, async route => {
      if (route.request().postDataJSON().repositoryUrl !== git.first.url) return route.continue();
      const actual = await route.fetch(); expect(actual.ok()).toBe(true); held = true; await barrier; await route.fulfill({ response: actual }).catch(() => {});
    });
    try {
      await url.fill(git.first.url); await dialog.getByRole("button", { name: "Inspect", exact: true }).click(); await expect.poll(() => held, { timeout: 30_000 }).toBe(true);
      await expect(url).toBeDisabled(); await dialog.locator(".skill-git-progress").getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(url).toBeEnabled(); await url.fill(git.second.url);
      await dialog.getByRole("button", { name: "Inspect", exact: true }).click();
      await expect(dialog.locator(".skill-candidate")).toHaveCount(1);
      await expect(dialog.locator(".skill-candidate")).toContainText("owned-second-only");
      await expect(dialog.locator(".skill-git-results-head")).toContainText(git.second.commit.slice(0, 12));
      release(); await expect(dialog.locator(".skill-candidate")).not.toContainText("owned-first-only");
      const body = await importOne(page, product, dialog);
      expect(body).toMatchObject({ repositoryUrl: git.second.url, commit: git.second.commit, items: [{ subdirectory: "owned-second-only" }] });
      const catalog = await product.api("/api/skills"), skill = catalog.find((entry: any) => entry.name === "owned-second-only");
      expect(skill).toBeTruthy(); expect(catalog.some((entry: any) => entry.name === "owned-first-only")).toBe(false);
      expect(JSON.stringify(await product.api(`/api/skills/${skill.id}`))).toContain("Use only owned fixture data.");
      await product.api(`/api/skills/${skill.id}`, undefined, "DELETE");
      expect(git.requests.some(request => request.includes("first.git/info/refs"))).toBe(true); expect(git.requests.some(request => request.includes("second.git/info/refs"))).toBe(true);
    } finally { release(); await page.unroute(endpoint); }
  });

  test("R2-APPC-063 actual Git inspection pages retain manually unticked packages and extend a complete selection before one pinned import", { annotation: [{ type: "case", description: "R2-APPC-063" }, { type: "boundary_fixture", description: "Owned HTTPS git-http-backend with 1005 real committed SKILL.md packages; native Git clone and real production inspection/import." }] }, async ({ page, product, git, openSettings }) => {
    const settings = await openSettings("Skills"), dialog = await openGit(page, settings);
    const bodies: any[] = []; page.on("request", request => { if (request.method() === "POST" && new URL(request.url()).pathname === "/api/skills/import-git/inspect") bodies.push(request.postDataJSON()); });
    await dialog.getByRole("textbox", { name: "Repository URL", exact: true }).fill(git.paged.url);
    await dialog.getByRole("button", { name: "Inspect", exact: true }).click();
    await expect(dialog.locator(".skill-candidate")).toHaveCount(500, { timeout: 30_000 });
    await expect(dialog.locator('.skill-candidate input:checked')).toHaveCount(500);
    const remoteReads = git.requests.filter(request => request.includes("paged.git/info/refs")).length;
    const first = dialog.locator(".skill-candidate").filter({ hasText: "owned-page-0000" }).getByRole("checkbox"); await first.uncheck();
    await dialog.getByRole("button", { name: "Load more", exact: true }).click();
    await expect(dialog.locator(".skill-candidate")).toHaveCount(1000);
    await expect(first).not.toBeChecked(); await expect(dialog.locator('.skill-candidate input:checked')).toHaveCount(499);
    await expect(dialog.locator(".skill-candidate").filter({ hasText: "owned-page-0001" }).getByRole("checkbox")).toBeChecked();
    await expect(dialog.locator(".skill-candidate").filter({ hasText: "owned-page-0500" }).getByRole("checkbox")).not.toBeChecked();
    await dialog.getByRole("checkbox", { name: "Select all", exact: true }).check();
    await expect(dialog.locator('.skill-candidate input:checked')).toHaveCount(1000);
    await dialog.getByRole("button", { name: "Load more", exact: true }).click();
    await expect(dialog.locator(".skill-candidate")).toHaveCount(1005);
    await expect(dialog.locator('.skill-candidate input:checked')).toHaveCount(1005);
    expect(git.requests.filter(request => request.includes("paged.git/info/refs"))).toHaveLength(remoteReads);
    expect(bodies.slice(1)).toHaveLength(2); for (const body of bodies.slice(1)) expect(body).toMatchObject({ repositoryUrl: git.paged.url, commit: git.paged.commit });
    await dialog.getByRole("checkbox", { name: "Select all", exact: true }).uncheck();
    await dialog.locator(".skill-candidate").filter({ hasText: "owned-page-1004" }).getByRole("checkbox").check();
    const body = await importOne(page, product, dialog);
    expect(body).toMatchObject({ repositoryUrl: git.paged.url, commit: git.paged.commit, items: [{ subdirectory: "owned-page-1004" }] });
    const skill = (await product.api("/api/skills")).find((entry: any) => entry.name === "owned-page-1004");
    expect(JSON.stringify(await product.api(`/api/skills/${skill.id}`))).toContain("Use only owned fixture data.");
    await product.api(`/api/skills/${skill.id}`, undefined, "DELETE");
  });
});
