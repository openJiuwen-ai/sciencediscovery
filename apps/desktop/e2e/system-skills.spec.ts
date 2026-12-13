/**
 * E2E-META
 * Purpose: Verify skills through the Desktop product flow.
 * Steps:
 *   1. Verify that skill document links open only existing package resources and reuse their actual lazy-read cache.
 *   2. Also verify that cancelling dirty skill exit preserves drafts and Ctrl-S saves only the selected file.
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

import { test, expect, type Product } from "./system-fixture.js";
import type { Page } from "@playwright/test";
import { randomUUID } from "node:crypto";

async function seed(product: Product, name: string) {
  return product.api("/api/skills", { name: `round2-${name}-${randomUUID().slice(0, 8)}`, description: "Owned multi-file editing fixture", instructions: "Read references/a.md before acting.", resources: [{ path: "references/a.md", content: "Original A" }, { path: "references/b.md", content: "Original B" }] });
}
async function edit(page: Page, dialog: ReturnType<Page["getByRole"]>, name: string) {
  await dialog.locator(".settings-card").filter({ hasText: name }).locator(".settings-card-main").click();
  await dialog.locator(".skill-detail-page-actions").getByRole("button", { name: "Edit", exact: true }).click();
  await expect(dialog.locator(".skill-editor-page")).toBeVisible();
}
async function select(dialog: ReturnType<Page["getByRole"]>, name: string) {
  await dialog.locator(".skill-tree-open").filter({ hasText: name }).click();
  await expect(dialog.getByRole("textbox", { name: "Content", exact: true })).toBeVisible();
  return dialog.getByRole("textbox", { name: "Content", exact: true });
}

test.describe("Round2 Desktop actual skill files and revisions", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@model:mock", "@mocked"] }, () => {
  test("R2-APPC-061 skill document links open only existing package resources and reuse their actual lazy-read cache", { annotation: { type: "case", description: "R2-APPC-061" } }, async ({ product, page, openSettings }) => {
    const legacy = { name: `round2-links-${randomUUID().slice(0, 8)}`, description: "Owned relative links", instructions: "Read [Reference](references/a.md), [Missing](references/missing.md), and [Outside](../../outside.md).", resources: [{ path: "references/a.md", content: "# Owned reference\n\n[Back](../SKILL.md)" }] };
    await product.api("/api/skills", legacy, "POST", 400);
    const skill = await product.api("/api/skills", { ...legacy, instructions: "Read [Reference](references/a.md)." });
    // Simulate a legacy document with broken links. Resource reads still use the actual API.
    await page.route(`**/api/skills/${skill.id}`, async route => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...await response.json(), instructions: legacy.instructions } });
    });
    const reads: string[] = []; page.on("request", request => { if (request.method() === "GET" && request.url().includes(`/api/skills/${skill.id}/resources/`)) reads.push(request.url()); });
    try {
      const dialog = await openSettings("Skills");
      await dialog.locator(".settings-card").filter({ hasText: skill.name }).locator(".settings-card-main").click();
      await dialog.getByRole("tab", { name: "Files", exact: true }).click();
      await dialog.getByRole("link", { name: "Reference", exact: true }).click();
      await expect(dialog.locator(".skill-file-head")).toContainText("references/a.md");
      await expect(dialog.getByRole("heading", { name: "Owned reference", exact: true })).toBeVisible();
      expect(reads).toHaveLength(1);
      await dialog.getByRole("link", { name: "Back", exact: true }).click();
      await expect(dialog.locator(".skill-file-head")).toContainText("SKILL.md");
      const appOrigin = new URL(page.url()).origin;
      await dialog.getByRole("link", { name: "Missing", exact: true }).click();
      await expect(dialog.locator(".skill-file-head")).toContainText("SKILL.md");
      await dialog.getByRole("link", { name: "Outside", exact: true }).click();
      await expect(dialog.locator(".skill-file-head")).toContainText("SKILL.md");
      expect(new URL(page.url()).origin).toBe(appOrigin); expect(reads).toHaveLength(1);
      await dialog.getByRole("link", { name: "Reference", exact: true }).click();
      await expect(dialog.getByRole("heading", { name: "Owned reference", exact: true })).toBeVisible();
      expect(reads).toHaveLength(1);
    } finally { await product.api(`/api/skills/${skill.id}`, undefined, "DELETE"); }
  });
  test("R2-APPC-057 a partial serial skill save keeps only the failed file dirty and retries at the committed revision", { annotation: { type: "case", description: "R2-APPC-057" } }, async ({ product, page, openSettings }) => {
    const skill = await seed(product, "partial"); const writes: { path: string; body: any }[] = []; let failed = false;
    await page.route(`**/api/skills/${skill.id}/**`, route => {
      if (route.request().method() !== "PUT") return route.continue();
      writes.push({ path: new URL(route.request().url()).pathname, body: route.request().postDataJSON() });
      if (route.request().url().endsWith("/files/references%2Fb.md") && !failed) { failed = true; return route.abort("failed"); }
      return route.continue();
    });
    try {
      const dialog = await openSettings("Skills"); await edit(page, dialog, skill.name);
      const markdown = dialog.getByRole("textbox", { name: "Content", exact: true });
      await markdown.fill((await markdown.inputValue()) + "\nSaved instruction update\n");
      await (await select(dialog, "a.md")).fill("Saved A update");
      await (await select(dialog, "b.md")).fill("Retry B update");
      await dialog.getByRole("button", { name: "Save", exact: true }).click();
      await expect(dialog.getByRole("alert")).toBeVisible();
      await expect(markdown).toHaveValue("Retry B update");
      expect((await product.api(`/api/skills/${skill.id}/skill-md`)).content).toContain("Saved instruction update");
      expect((await product.api(`/api/skills/${skill.id}/resources/references%2Fa.md`)).content).toBe("Saved A update");
      expect((await product.api(`/api/skills/${skill.id}/resources/references%2Fb.md`)).content).toBe("Original B");
      await dialog.getByRole("button", { name: "Save", exact: true }).click();
      await expect(dialog.locator(".skill-editor-page")).toHaveCount(0);
      expect((await product.api(`/api/skills/${skill.id}/resources/references%2Fb.md`)).content).toBe("Retry B update");
      expect(writes.map(write => write.path.split("/").at(-1))).toEqual(["skill-md", "references%2Fa.md", "references%2Fb.md", "references%2Fb.md"]);
      expect(writes[3]!.body.expectedRevision).toBe(writes[2]!.body.expectedRevision);
      expect(writes[1]!.body.expectedRevision).toBeGreaterThan(writes[0]!.body.expectedRevision);
    } finally { if (!page.isClosed()) await page.unroute(`**/api/skills/${skill.id}/**`); await product.api(`/api/skills/${skill.id}`, undefined, "DELETE"); }
  });

  test("R2-APPC-058 renaming a real skill directory moves the selected dirty draft to the new resource path", { annotation: { type: "case", description: "R2-APPC-058" } }, async ({ product, page, openSettings }) => {
    const skill = await seed(product, "rename");
    try {
      const dialog = await openSettings("Skills"); await edit(page, dialog, skill.name);
      const content = await select(dialog, "a.md"); await content.fill("Dirty content survives folder rename");
      await dialog.locator(".skill-tree-row.is-folder").filter({ hasText: "references" }).hover();
      await dialog.getByRole("button", { name: "Rename references", exact: true }).click();
      await dialog.getByRole("textbox", { name: "Rename references", exact: true }).fill("renamed");
      await dialog.getByRole("textbox", { name: "Rename references", exact: true }).press("Enter");
      await expect(dialog.locator(".skill-file-head")).toHaveText("renamed/a.md");
      await expect(content).toHaveValue("Dirty content survives folder rename");
      await dialog.getByRole("button", { name: "Save", exact: true }).click();
      await expect(dialog.locator(".skill-editor-page")).toHaveCount(0);
      expect((await product.api(`/api/skills/${skill.id}/resources/renamed%2Fa.md`)).content).toBe("Dirty content survives folder rename");
      await product.api(`/api/skills/${skill.id}/resources/references%2Fa.md`, undefined, "GET", 404);
      expect((await product.api(`/api/skills/${skill.id}/resources/renamed%2Fb.md`)).content).toBe("Original B");
    } finally { await product.api(`/api/skills/${skill.id}`, undefined, "DELETE"); }
  });

  test("R2-APPC-059 deleting a skill subtree requires confirmation and clears its dirty draft before returning to SKILL.md", { annotation: { type: "case", description: "R2-APPC-059" } }, async ({ product, page, openSettings }) => {
    const skill = await seed(product, "delete"); let deletes = 0;
    page.on("request", request => { if (request.method() === "DELETE" && request.url().includes(`/api/skills/${skill.id}/files/`)) deletes++; });
    try {
      const dialog = await openSettings("Skills"); await edit(page, dialog, skill.name);
      await (await select(dialog, "a.md")).fill("A draft that will be removed");
      await dialog.locator(".skill-tree-row.is-folder").filter({ hasText: "references" }).hover();
      await dialog.getByRole("button", { name: "Delete references", exact: true }).click();
      const confirm = page.getByRole("dialog", { name: "Delete this item?", exact: true });
      await confirm.getByRole("button", { name: "Cancel", exact: true }).click(); expect(deletes).toBe(0);
      await expect(dialog.getByRole("textbox", { name: "Content", exact: true })).toHaveValue("A draft that will be removed");
      await dialog.locator(".skill-tree-row.is-folder").filter({ hasText: "references" }).hover();
      await dialog.getByRole("button", { name: "Delete references", exact: true }).click();
      await confirm.getByRole("button", { name: "OK", exact: true }).click();
      await expect(dialog.locator(".skill-file-head")).toHaveText("SKILL.md");
      await expect(dialog.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
      expect((await product.api(`/api/skills/${skill.id}`)).resources).toHaveLength(0);
      expect(deletes).toBe(1);
    } finally { await product.api(`/api/skills/${skill.id}`, undefined, "DELETE"); }
  });

  test("R2-APP-034 an in-flight skill save preserves newer typing and leaves it available for a second real save", { annotation: { type: "case", description: "R2-APP-034" } }, async ({ product, page, openSettings }) => {
    const skill = await seed(product, "late-save"); let release!: () => void, held = false;
    const barrier = new Promise<void>(done => { release = done; });
    await page.route(`**/api/skills/${skill.id}/files/references%2Fa.md`, async route => {
      if (route.request().method() !== "PUT" || held) return route.continue();
      held = true; await barrier; return route.continue();
    });
    try {
      const dialog = await openSettings("Skills"); await edit(page, dialog, skill.name);
      const content = await select(dialog, "a.md"); await content.fill("Snapshot being saved");
      await dialog.getByRole("button", { name: "Save", exact: true }).click();
      await expect.poll(() => held).toBe(true); await content.fill("Newer draft entered while saving"); release();
      await expect.poll(async () => (await product.api(`/api/skills/${skill.id}/resources/references%2Fa.md`)).content).toBe("Snapshot being saved");
      await expect(content).toHaveValue("Newer draft entered while saving");
      await dialog.getByRole("button", { name: "Save", exact: true }).click();
      await expect.poll(async () => (await product.api(`/api/skills/${skill.id}/resources/references%2Fa.md`)).content).toBe("Newer draft entered while saving");
    } finally { release(); if (!page.isClosed()) await page.unroute(`**/api/skills/${skill.id}/files/references%2Fa.md`); await product.api(`/api/skills/${skill.id}`, undefined, "DELETE"); }
  });

  test("R2-APPC-060 cancelling dirty skill exit preserves drafts and Ctrl-S saves only the selected file", { annotation: { type: "case", description: "R2-APPC-060" } }, async ({ product, page, openSettings }) => {
    const skill = await seed(product, "shortcut");
    try {
      const dialog = await openSettings("Skills"); await edit(page, dialog, skill.name);
      await (await select(dialog, "a.md")).fill("Unsaved A survives shortcut");
      const current = await select(dialog, "b.md"); await current.fill("Saved B via shortcut");
      await dialog.getByRole("button", { name: "Exit editing", exact: true }).click();
      const confirm = page.getByRole("dialog", { name: "Unsaved changes", exact: true });
      await confirm.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(current).toHaveValue("Saved B via shortcut"); await current.press("Control+s");
      await expect.poll(async () => (await product.api(`/api/skills/${skill.id}/resources/references%2Fb.md`)).content).toBe("Saved B via shortcut");
      expect((await product.api(`/api/skills/${skill.id}/resources/references%2Fa.md`)).content).toBe("Original A");
      await expect(dialog.locator(".skill-editor-page")).toBeVisible();
      await expect(await select(dialog, "a.md")).toHaveValue("Unsaved A survives shortcut");
    } finally { await product.api(`/api/skills/${skill.id}`, undefined, "DELETE"); }
  });
});
