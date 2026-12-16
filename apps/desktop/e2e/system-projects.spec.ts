/**
 * E2E-META
 * Purpose: Verify projects through the Desktop product flow.
 * Steps:
 *   1. Verify that duplicate names fail locally, concurrent conflicts preserve context and a corrected project adopts its real first session.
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

test.describe("Round2 Desktop actual project creation", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"] }, () => {
  test("R2-APPC-104 duplicate names fail locally, concurrent conflicts preserve context and a corrected project adopts its real first session", { annotation: { type: "case", description: "R2-APPC-104" } }, async ({ product, page, workspace }) => {
    const existing = (await product.api("/api/projects")).find((project: any) => project.id === workspace.id);
    const startLabel = await page.locator(".composer-strip-project").innerText();
    let posts = 0; const opened: string[] = [];
    page.on("request", request => {
      const path = new URL(request.url()).pathname;
      if (request.method() === "POST" && path === "/api/projects") posts++;
      const match = path.match(/^\/api\/sessions\/([^/]+)$/);
      if (request.method() === "GET" && match) opened.push(match[1]!);
    });
    const create = async () => {
      await page.getByRole("button", { name: "Choose a project", exact: true }).click();
      await page.getByRole("menuitem", { name: "New project", exact: true }).click();
      return page.getByRole("dialog", { name: "New project", exact: true });
    };
    const dialog = await create();
    await dialog.getByRole("textbox", { name: "Project name", exact: true }).fill(`  ${existing.name.toUpperCase().replaceAll(" ", "   ")}  `);
    await dialog.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(dialog.getByRole("alert")).toContainText("already exists"); expect(posts).toBe(0);
    const racedName = `Concurrent project ${workspace.id}`;
    await dialog.getByRole("textbox").fill(racedName);
    await expect(dialog.getByRole("alert")).toHaveCount(0);
    // A second real client wins between local validation and the POST.
    const conflict = await product.api("/api/projects", { name: racedName });
    let created: any;
    try {
      const rejected = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === "/api/projects");
      await dialog.getByRole("button", { name: "Confirm", exact: true }).click();
      expect((await rejected).status()).toBe(409);
      await expect(page.locator(".toast-error")).toBeVisible();
      await expect(page.locator(".composer-strip-project")).toHaveText(startLabel);
      const retry = await create();
      await retry.getByRole("textbox", { name: "Project name", exact: true }).fill(`Corrected project ${workspace.id}`);
      const accepted = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === "/api/projects");
      await retry.getByRole("button", { name: "Confirm", exact: true }).click();
      const response = await accepted; expect(response.status()).toBe(201); created = await response.json();
      await expect(page.locator(".task-head-meta")).toContainText(created.project.name);
      await expect.poll(() => opened.includes(created.firstSession.id)).toBe(true);
      expect(await product.api(`/api/projects/${created.project.id}/sessions?state=active`)).toHaveLength(1);
      expect(posts).toBe(2);
    } finally {
      await product.api(`/api/projects/${conflict.project.id}`, { confirmationId: conflict.project.id }, "DELETE");
      if (created) await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE");
    }
  });
});
