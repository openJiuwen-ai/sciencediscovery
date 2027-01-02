// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

/**
 * E2E-META
 * Purpose: Verify idea parameters through the Desktop product flow.
 * Steps:
 *   1. Verify that a conversation override persists across restart and clearing it restores live inheritance.
 *   2. Also verify that a rejected parameters save keeps the draft and retries before seeding the composer.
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

import type { Page } from "@playwright/test";
import { test, expect } from "./system-fixture.js";

const globalPath = "/api/settings/idea-tree";
const sessionPath = (id: string) => `/api/sessions/${id}`;

async function selectSession(page: Page, title: string, sessionId?: string) {
  const showSidebar = page.getByRole("button", { name: "Show sidebar", exact: true });
  if (await showSidebar.isVisible()) await showSidebar.click();
  const row = page.locator(".side-session").filter({ hasText: title });
  const activeRow = page.locator(".side-row.is-active .side-session-name");
  const activeTitle = (await activeRow.count()) > 0 ? await activeRow.first().textContent() : null;
  if (activeTitle?.trim() !== title) {
    const loaded = sessionId
      ? page.waitForResponse(
          (response) =>
            response.request().method() === "GET" &&
            new URL(response.url()).pathname === `/api/sessions/${encodeURIComponent(sessionId)}` &&
            response.ok(),
        )
      : undefined;
    await row.click();
    if (loaded) await loaded;
  }
  await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText(title);
}

async function openParameters(page: Page) {
  await page.getByRole("button", { name: "Session settings", exact: true }).click();
  await page.getByRole("button", { name: "Idea Tree", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Idea Tree parameters", exact: true });
  await expect(dialog.getByRole("spinbutton", { name: "Maximum depth" })).toBeEditable();
  return dialog;
}

test.describe("Idea Tree session parameters in Desktop", {
  tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"],
}, () => {
  test("a conversation override persists across restart and clearing it restores live inheritance", async ({ page, product, workspace }) => {
    const global = await product.api(globalPath, { maxDepth: 4 }, "PUT");
    const a = sessionPath(workspace.sessionId);
    await product.api(a, { title: "Research with its own settings" }, "PATCH");
    const b = await product.api(`/api/projects/${workspace.id}/sessions`, { title: "Research using defaults" });
    const pins = async (path: string) => (await product.api(`${path}/settings`)).overrides?.ideaTreeOverride;

    await selectSession(page, "Research with its own settings", workspace.sessionId);
    let dialog = await openParameters(page);
    await expect(dialog.getByRole("spinbutton", { name: "Maximum depth" })).toHaveValue("4");
    await dialog.getByRole("spinbutton", { name: "Maximum depth" }).fill("7");
    await dialog.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(dialog).toBeHidden();
    expect(await pins(a)).toEqual({ maxDepth: 7 });
    expect(await pins(sessionPath(b.id))).toBeUndefined();
    expect(await product.api(globalPath)).toEqual(global);

    await product.restartApi();
    await page.reload();
    await selectSession(page, "Research using defaults", b.id);
    dialog = await openParameters(page);
    await expect(dialog.getByRole("spinbutton", { name: "Maximum depth" })).toHaveValue("4");
    await expect(dialog.getByRole("note")).toHaveCount(0);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).last().click();
    await selectSession(page, "Research with its own settings", workspace.sessionId);
    dialog = await openParameters(page);
    await expect(dialog.getByRole("spinbutton", { name: "Maximum depth" })).toHaveValue("7");
    await expect(dialog.getByRole("note")).toContainText("pins some parameters");
    await dialog.getByRole("spinbutton", { name: "Maximum depth" }).fill("4");
    await dialog.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(dialog).toBeHidden();
    expect(await pins(a)).toBeUndefined();

    await product.api(globalPath, { maxDepth: 6 }, "PUT");
    dialog = await openParameters(page);
    await expect(dialog.getByRole("spinbutton", { name: "Maximum depth" })).toHaveValue("6");
    await expect(dialog.getByRole("note")).toHaveCount(0);
  });

  test("editing one deployment default from a pinned conversation preserves its other pins", async ({ page, product, workspace }) => {
    const a = sessionPath(workspace.sessionId);
    await product.api(a, { title: "Research with a depth pin", ideaTreeOverride: { maxDepth: 7 } }, "PATCH");
    const before = await product.api(globalPath, { maxDepth: 4, maxNodes: 20 }, "PUT");
    await selectSession(page, "Research with a depth pin", workspace.sessionId);
    const dialog = await openParameters(page);
    const depth = dialog.getByRole("spinbutton", { name: "Maximum depth" });
    const nodes = dialog.getByRole("spinbutton", { name: "Maximum nodes" });
    const save = dialog.getByRole("button", { name: "Overwrite global settings", exact: true });
    await expect(depth).toHaveValue("7");
    await expect(nodes).toHaveValue("20");

    const writes: unknown[] = [];
    page.on("request", request => {
      if (request.method() === "PUT" && new URL(request.url()).pathname === globalPath) {
        writes.push(request.postDataJSON());
      }
    });
    await save.click();
    await expect(dialog.getByRole("status")).toContainText("Nothing was changed here");
    expect(writes).toEqual([]);
    await nodes.fill("30");
    await save.click();
    await expect(dialog.getByRole("status")).toHaveText("Written to the global settings");
    expect(writes).toEqual([{ maxNodes: 30 }]);
    expect(await product.api(globalPath)).toEqual({ ...before, maxNodes: 30 });
    expect((await product.api(`${a}/settings`)).overrides.ideaTreeOverride).toEqual({ maxDepth: 7 });
    await expect(depth).toHaveValue("7");
    await expect(nodes).toHaveValue("30");
    await expect(dialog.getByRole("note")).toContainText("pins some parameters");
  });

  test("a rejected parameters save keeps the draft and retries before seeding the composer", async ({ page, product, workspace }) => {
    const a = sessionPath(workspace.sessionId);
    await product.api(a, { title: "Research with a pending draft" }, "PATCH");
    await product.api(globalPath, { maxDepth: 4 }, "PUT");
    await selectSession(page, "Research with a pending draft", workspace.sessionId);
    const composer = page.locator(".composer");
    const objective = "Compare two methods on a small synthetic dataset.";
    await composer.getByRole("textbox").fill(objective);
    const dialog = await openParameters(page);
    const depth = dialog.getByRole("spinbutton", { name: "Maximum depth" });
    const confirm = dialog.getByRole("button", { name: "Confirm", exact: true });
    await depth.fill("8");
    let refused = false;
    await page.route(`**${a}`, async route => {
      if (route.request().method() !== "PATCH" || refused) return route.continue();
      refused = true;
      await route.fulfill({ status: 503, json: { error: "Parameters service temporarily unavailable" } });
    });
    await confirm.click();
    await expect(dialog.getByRole("alert")).toContainText("Parameters service temporarily unavailable");
    await expect(depth).toHaveValue("8");
    expect((await product.api(`${a}/settings`)).overrides?.ideaTreeOverride).toBeUndefined();
    const before = await product.api(`${a}/runs`);

    await confirm.click();
    await expect(dialog).toBeHidden();
    await expect(composer.getByRole("textbox")).toHaveValue(objective);
    await expect(composer.getByText("/idea-tree-team", { exact: true })).toBeVisible();
    expect((await product.api(`${a}/settings`)).overrides.ideaTreeOverride).toEqual({ maxDepth: 8 });
    expect(await product.api(`${a}/runs`)).toEqual(before);
  });
});
