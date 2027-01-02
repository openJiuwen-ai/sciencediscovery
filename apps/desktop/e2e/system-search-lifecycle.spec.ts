// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

/**
 * E2E-META
 * Purpose: Verify search lifecycle through the Desktop product flow.
 * Steps:
 *   1. Verify that debouncing rapid input sends only the final trimmed query to the real search route.
 *   2. Also verify that switching from a matching session to the empty artifact filter keeps the query and cached answer.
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

import type { APIResponse, Page } from "@playwright/test";
import { test, expect, type Product } from "./system-fixture.js";
import { searchButton } from "./search-locator.js";

const tags = ["@category:st", "@status:reviewed", "@isolation:global", "@os:windows", "@os:linux",
  "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"];
const searchPath = (url: URL) => url.pathname === "/api/search";
const searchTerm = (url: string) => new URL(url).searchParams.get("q");

async function open(page: Page) {
  const reveal = page.getByRole("button", { name: "Show sidebar", exact: true });
  if (await reveal.isVisible()) await reveal.click();
  await searchButton(page).click();
  const dialog = page.locator(".search-panel");
  const input = dialog.locator("input");
  await expect(input).toBeFocused();
  return { dialog, input, hits: dialog.locator(".search-hit"), labels: dialog.locator(".search-hit-label") };
}

async function session(product: Product, id: string, title: string) {
  const created = await product.api(`/api/projects/${id}/sessions`, { title }, "POST", 201);
  return created.id as string;
}

async function send(product: Product, id: string, content: string) {
  const result = await fetch(`${product.origin}/api/sessions/${id}/messages`, {
    method: "POST",
    headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
    body: JSON.stringify({ content }),
  });
  expect(result.status).toBe(200);
  await result.text();
}

function latch() {
  let release!: () => void;
  const promise = new Promise<void>(done => { release = done; });
  return { promise, release };
}

test.describe("Desktop search across a live Control API", { tag: tags }, () => {
  test("debouncing rapid input sends only the final trimmed query to the real search route", async ({ page, product, workspace }) => {
    await session(product, workspace.id, "Combustion conditions");
    const requests: Array<string | null> = [];
    page.on("request", request => {
      if (searchPath(new URL(request.url()))) requests.push(searchTerm(request.url()));
    });
    const pane = await open(page);
    await pane.input.evaluate((element) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      for (const value of ["C", "Comb", "   Combustion   "]) {
        setter.call(element, value);
        element.dispatchEvent(new Event("input", { bubbles: true }));
      }
    });
    await expect(pane.labels).toHaveText(["Combustion conditions"]);
    expect(requests).toEqual(["Combustion"]);
  });

  test("retry after a failed search uses the original query and restores real persisted results", async ({ page, product, workspace }) => {
    await session(product, workspace.id, "Retained mixture report");
    const requests: Array<string | null> = [];
    await page.route(searchPath, async route => {
      requests.push(searchTerm(route.request().url()));
      if (requests.length === 1) {
        await route.fulfill({ status: 503, json: { error: "Owned search temporarily unavailable" } });
      } else {
        await route.continue();
      }
    });
    const pane = await open(page);
    await pane.input.fill("mixture");
    await expect(pane.dialog.getByRole("alert")).toContainText("Owned search temporarily unavailable");
    await pane.dialog.locator(".search-panel-retry").click();
    await expect(pane.labels).toHaveText(["Retained mixture report"]);
    await expect(pane.dialog.getByRole("alert")).toHaveCount(0);
    expect(requests).toEqual(["mixture", "mixture"]);
  });

  test("a late successful search response leaves the latest query result on screen", async ({ page, product, workspace }) => {
    await session(product, workspace.id, "Older assembly notes");
    await session(product, workspace.id, "Current observation notes");
    const reached = latch(), resume = latch();
    await page.route(searchPath, async route => {
      if (searchTerm(route.request().url()) !== "assembly") return route.continue();
      const actual = await route.fetch();
      reached.release();
      await resume.promise;
      await route.fulfill({ response: actual });
    });
    try {
      const pane = await open(page);
      await pane.input.fill("assembly");
      await reached.promise;
      await pane.input.fill("observation");
      await expect(pane.labels).toHaveText(["Current observation notes"]);
      const prior = page.waitForResponse(response => searchTerm(response.url()) === "assembly");
      resume.release();
      await (await prior).finished();
      await expect(pane.labels).toHaveText(["Current observation notes"]);
    } finally { resume.release(); }
  });

  test("a superseded search failure leaves the latest result selectable and displays no stale error", async ({ page, product, workspace }) => {
    await session(product, workspace.id, "Verified oxidation notes");
    const reached = latch(), resume = latch();
    await page.route(searchPath, async route => {
      if (searchTerm(route.request().url()) !== "outdated") return route.continue();
      reached.release();
      await resume.promise;
      await route.fulfill({ status: 503, json: { error: "Old transport error" } });
    });
    try {
      const pane = await open(page);
      await pane.input.fill("outdated");
      await reached.promise;
      await pane.input.fill("oxidation");
      await expect(pane.labels).toHaveText(["Verified oxidation notes"]);
      const prior = page.waitForResponse(response => searchTerm(response.url()) === "outdated");
      resume.release();
      await (await prior).finished();
      await expect(pane.dialog.getByRole("alert")).toHaveCount(0);
      await pane.hits.first().click();
      await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText("Verified oxidation notes");
    } finally { resume.release(); }
  });

  test("clearing the field while a real response is held restores the empty prompt without rendering late results", async ({ page, product, workspace }) => {
    await session(product, workspace.id, "Membrane study");
    const reached = latch(), resume = latch();
    await page.route(searchPath, async route => {
      if (searchTerm(route.request().url()) !== "membrane") return route.continue();
      const actual = await route.fetch();
      reached.release();
      await resume.promise;
      await route.fulfill({ response: actual });
    });
    try {
      const pane = await open(page);
      await pane.input.fill("membrane");
      await reached.promise;
      await pane.input.fill("   ");
      const pending = page.waitForResponse(response => searchTerm(response.url()) === "membrane");
      resume.release();
      await (await pending).finished();
      await expect(pane.input).toHaveValue("   ");
      await expect(pane.hits).toHaveCount(0);
      await expect(pane.dialog.locator(".search-panel-note")).toBeVisible();
    } finally { resume.release(); }
  });

  test("changing a search query resets keyboard selection before the next deliberate navigation", async ({ page, product, workspace }) => {
    // Freeze a genuine initial listing before either searchable Session exists.
    // This must not depend on whether boot happens to list after the API writes.
    const listing = (url: URL) => url.pathname === `/api/projects/${workspace.id}/sessions`;
    const reached = latch(), resume = latch();
    let held = false;
    let snapshot: APIResponse;
    await page.route(listing, async route => {
      if (!held) {
        held = true;
        snapshot = await route.fetch();
        reached.release();
      } else {
        await reached.promise;
      }
      await resume.promise;
      await route.fulfill({ response: snapshot });
    });
    let target: string;
    try {
      await page.reload();
      await reached.promise;
      await session(product, workspace.id, "Absorption worksheet");
      target = await session(product, workspace.id, "Release worksheet");
      const oldListing = page.waitForResponse(response => listing(new URL(response.url())) && response.ok());
      resume.release();
      await (await oldListing).finished();
      await expect(page.locator(".side-session-name").filter({ hasText: "Release worksheet" })).toHaveCount(0);
      const pane = await open(page);
      await pane.input.fill("absorption");
      await expect(pane.labels).toHaveText(["Absorption worksheet"]);
      await pane.input.press("ArrowDown");
      await expect(pane.dialog.locator(".search-hit.is-active")).toContainText("Absorption worksheet");
      await pane.input.fill("release");
      await expect(pane.labels).toHaveText(["Release worksheet"]);
      await expect(pane.dialog.locator(".search-hit.is-active")).toHaveCount(0);
      await pane.input.press("Enter");
      await expect(pane.dialog).toBeVisible();
      await pane.input.press("ArrowDown");
      await expect(pane.dialog.locator(".search-hit.is-active")).toContainText("Release worksheet");
      const opened = page.waitForResponse(response =>
        new URL(response.url()).pathname === `/api/sessions/${target}`
        && response.request().method() === "GET" && response.ok());
      // Stop replaying the genuine stale listing before navigation. The product
      // must initiate a new server read to reconcile this newly discovered hit.
      await page.unroute(listing);
      await pane.input.press("Enter");
      expect(await (await opened).json()).toMatchObject({ id: target, title: "Release worksheet", messages: [] });
      await expect(pane.dialog).toHaveCount(0);
      await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText("Release worksheet");
    } finally {
      resume.release();
      await page.unroute(listing);
    }
  });

  test("a transcript-only match shows its excerpt and opens the session containing the original message", async ({ page, product, workspace }) => {
    await product.api(`/api/sessions/${workspace.sessionId}`, { title: "Search starting conversation" }, "PATCH");
    const id = await session(product, workspace.id, "Laboratory correspondence");
    await send(product, id, "The fluorescence maximum moved by three bins.");
    await page.reload();
    await expect(page.locator(".app-shell")).toBeVisible();
    await page.locator(".side-session").filter({ hasText: "Search starting conversation" }).click();
    await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText("Search starting conversation");
    const pane = await open(page);
    await pane.input.fill("fluorescence maximum");
    await expect(pane.labels).toHaveText(["Laboratory correspondence"]);
    await expect(pane.dialog.locator(".search-hit-snippet")).toContainText("fluorescence maximum moved by three bins");
    await pane.hits.first().click();
    await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText("Laboratory correspondence");
    await expect(page.locator(".message.user")).toContainText("The fluorescence maximum moved by three bins.");
  });

  test("switching from a matching session to the empty artifact filter keeps the query and cached answer", async ({ page, product, workspace }) => {
    await session(product, workspace.id, "Controlled chromatography series");
    const requests: Array<string | null> = [];
    page.on("request", request => { if (searchPath(new URL(request.url()))) requests.push(searchTerm(request.url())); });
    const pane = await open(page);
    await pane.input.fill("chromatography");
    await expect(pane.labels).toHaveText(["Controlled chromatography series"]);
    const filters = pane.dialog.locator(".search-kind");
    await filters.nth(3).click();
    await expect(filters.nth(3)).toHaveAttribute("aria-pressed", "true");
    await expect(pane.hits).toHaveCount(0);
    await expect(pane.dialog.locator(".search-panel-note")).toContainText("chromatography");
    await filters.nth(2).click();
    await expect(filters.nth(2)).toHaveAttribute("aria-pressed", "true");
    await expect(pane.labels).toHaveText(["Controlled chromatography series"]);
    expect(requests).toEqual(["chromatography"]);
  });
});
