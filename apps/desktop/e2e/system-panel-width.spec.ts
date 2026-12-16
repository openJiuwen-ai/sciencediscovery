// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

/**
 * E2E-META
 * Purpose: Verify panel width through the Desktop product flow.
 * Steps:
 *   1. Verify that keyboard resizing persists the new panel width through a full renderer reload.
 *   2. Also verify that a legacy string width falls back to the default until the first valid interactive write.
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

import type { Locator, Page } from "@playwright/test";
import { expect, test, type Product } from "./system-fixture.js";

const tags = ["@category:st", "@status:reviewed", "@isolation:global", "@os:windows", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"];
const widthKey = "sciencediscovery-desktop:panel-width";
const sessionTitle = "Owned panel sizing session";

function splitter(page: Page) {
  return page.getByRole("separator", { name: "Resize panel", exact: true });
}

function storedWidth(page: Page) {
  return page.evaluate(key => localStorage.getItem(key), widthKey);
}

async function writeWidth(page: Page, value: string) {
  await page.evaluate(([key, saved]) => localStorage.setItem(key, saved), [widthKey, value] as const);
}

async function showPanel(page: Page) {
  const handle = splitter(page);
  const open = page.getByRole("button", { name: "Workspace panel", exact: true });
  const panel = page.locator(".workspace-panel");
  await expect.poll(async () => await open.isVisible() || await panel.isVisible()).toBe(true);
  if (!await panel.isVisible()) await open.click();
  // A list-only panel is compact and intentionally has no resize handle.
  // Open a real document before testing the reading panel's width.
  if (!await handle.isVisible()) {
    await panel.getByRole("tab", { name: "Workspace", exact: true }).click();
    await panel.locator(".panel-list-row").filter({ hasText: "owned-panel-sizing.txt" }).click();
  }
  await expect(handle).toBeVisible();
  return handle;
}

async function openSession(page: Page) {
  const heading = page.locator(".task-head-title");
  const row = page.locator(".side-session").filter({ hasText: sessionTitle });
  await expect.poll(async () => (await heading.allTextContents())[0] === sessionTitle || await row.isVisible()).toBe(true);
  if ((await heading.allTextContents())[0] !== sessionTitle) await row.click();
  await expect(heading).toHaveText(sessionTitle);
  return showPanel(page);
}

async function prepare(product: Product, page: Page, workspace: { sessionId: string }, seed?: string) {
  await product.api(`/api/sessions/${workspace.sessionId}`, { title: sessionTitle }, "PATCH");
  const form = new FormData();
  form.append("files", new Blob(["Owned panel resize document."], { type: "text/plain" }), "owned-panel-sizing.txt");
  const uploaded = await fetch(`${product.origin}/api/sessions/${workspace.sessionId}/workspace/upload`, {
    method: "POST", headers: { authorization: `Bearer ${product.token}` }, body: form,
  });
  expect(uploaded.status).toBe(201);
  await page.setViewportSize({ width: 2200, height: 1000 });
  if (seed !== undefined) await writeWidth(page, seed);
  await page.reload();
  return openSession(page);
}

async function hasWidth(handle: Locator, expected: number) {
  await expect(handle).toHaveAttribute("aria-valuenow", String(expected));
}

async function startDrag(page: Page, handle: Locator) {
  const box = await handle.boundingBox();
  expect(box).not.toBeNull();
  const { x, y, width, height } = box!;
  const point = { x: Math.round(x + width / 2), y: Math.round(y + height / 2) };
  await page.mouse.move(point.x, point.y);
  await page.mouse.down();
  await expect(page.locator("body")).toHaveClass(/is-resizing/);
  return point;
}

test("keyboard resizing persists the new panel width through a full renderer reload", { tag: tags }, async ({ page, workspace, product }) => {
  const handle = await prepare(product, page, workspace);
  await hasWidth(handle, 720);
  await handle.press("ArrowLeft");
  await hasWidth(handle, 736);
  expect(await storedWidth(page)).toBe("736");
  await page.reload();
  await hasWidth(await openSession(page), 736);
});

test("shift arrows resize the visible workspace panel by four steps in both directions", { tag: tags }, async ({ page, workspace, product }) => {
  const handle = await prepare(product, page, workspace, "800");
  await handle.press("Shift+ArrowLeft");
  await hasWidth(handle, 864);
  await handle.press("Shift+ArrowRight");
  await hasWidth(handle, 800);
  expect(await storedWidth(page)).toBe("800");
});

test("an in-progress pointer drag changes the visible panel while storage retains the last completed width", { tag: tags }, async ({ page, workspace, product }) => {
  const handle = await prepare(product, page, workspace, "700");
  const point = await startDrag(page, handle);
  await page.mouse.move(point.x - 120, point.y, { steps: 4 });
  await hasWidth(handle, 820);
  expect(await storedWidth(page)).toBe("700");
  await page.mouse.move(point.x - 150, point.y);
  await page.mouse.up();
  await hasWidth(handle, 850);
  expect(await storedWidth(page)).toBe("850");
  await expect(page.locator("body")).not.toHaveClass(/is-resizing/);
});

test("cancelling a captured pointer ends the resize and later pointer moves cannot mutate the committed layout", { tag: tags }, async ({ page, workspace, product }) => {
  const handle = await prepare(product, page, workspace, "700");
  const point = await startDrag(page, handle);
  await page.mouse.move(point.x + 90, point.y);
  await hasWidth(handle, 610);
  await handle.dispatchEvent("pointercancel", { pointerId: 1, pointerType: "mouse" });
  await expect(page.locator("body")).not.toHaveClass(/is-resizing/);
  await page.mouse.move(point.x - 180, point.y);
  await page.mouse.up();
  await hasWidth(handle, 610);
  expect(await storedWidth(page)).toBe("610");
});

test("resizing the browser clamps the panel temporarily and widening restores the requested width", { tag: tags }, async ({ page, workspace, product }) => {
  const handle = await prepare(product, page, workspace, "1000");
  await hasWidth(handle, 1000);
  await expect(page.locator(".sidebar")).toBeVisible();
  await page.setViewportSize({ width: 1550, height: 1000 });
  await hasWidth(handle, 658);
  expect(await storedWidth(page)).toBe("1000");
  await page.setViewportSize({ width: 2200, height: 1000 });
  await hasWidth(handle, 1000);
});

test("widening via keyboard while already at the viewport ceiling preserves the saved wider preference", { tag: tags }, async ({ page, workspace, product }) => {
  const handle = await prepare(product, page, workspace, "980");
  await page.setViewportSize({ width: 1550, height: 1000 });
  await hasWidth(handle, 658);
  await handle.press("ArrowLeft");
  await hasWidth(handle, 658);
  expect(await storedWidth(page)).toBe("980");
  await page.setViewportSize({ width: 2200, height: 1000 });
  await hasWidth(handle, 980);
});

test("deliberately narrowing the panel with a key at the viewport ceiling persists the new requested width", { tag: tags }, async ({ page, workspace, product }) => {
  const handle = await prepare(product, page, workspace, "980");
  await page.setViewportSize({ width: 1550, height: 1000 });
  await hasWidth(handle, 658);
  await handle.press("ArrowRight");
  await hasWidth(handle, 642);
  expect(await storedWidth(page)).toBe("642");
  await page.setViewportSize({ width: 2200, height: 1000 });
  await hasWidth(handle, 642);
});

test("a legacy string width falls back to the default until the first valid interactive write", { tag: tags }, async ({ page, workspace, product }) => {
  const handle = await prepare(product, page, workspace, '"873"');
  await hasWidth(handle, 720);
  expect(await storedWidth(page)).toBe('"873"');
  await handle.press("ArrowRight");
  await hasWidth(handle, 704);
  expect(await storedWidth(page)).toBe("704");
  await page.reload();
  await hasWidth(await openSession(page), 704);
});
