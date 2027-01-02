// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

/**
 * E2E-META
 * Purpose: Verify usage settings lifecycle through the Desktop product flow.
 * Steps:
 *   1. Verify that the usage table keeps two configured profiles for the same model distinct and orders them by tokens.
 *   2. Also verify that compact totals preserve the full precision in title and model table cells.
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

import { randomUUID } from "node:crypto";
import { test, expect, type Product } from "./system-fixture.js";

const tags = ["@category:st", "@status:reviewed", "@isolation:global", "@os:windows", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"];
const now = new Date("2026-07-15T10:30:00Z");
const today = "2026-07-15T10:15:00Z";
const yesterday = "2026-07-14T18:45:00Z";
const analytics = "**/api/usage/analytics?*";
const tableRows = ".usage-settings-table tbody tr";

type Usage = {
  at: string; input: number | null; output: number | null; total: number;
  profileId?: string; profileName?: string;
};

async function seedUsage(product: Product, workspace: { id: string; sessionId: string }, rows: Usage[]) {
  const records = rows.map(row => ({
    id: randomUUID(), invocationId: randomUUID(), attemptIndex: 0, invocationKind: "task",
    projectId: workspace.id, sessionId: workspace.sessionId, model: "round2-local",
    modelProfileId: row.profileId ?? product.model.id, modelProfileName: row.profileName ?? "Round2 local model",
    startedAt: row.at, finishedAt: row.at, inputTokens: row.input, outputTokens: row.output, totalTokens: row.total,
    cacheReadTokens: null, cacheWriteTokens: null, costUsd: null, usageStatus: "reported",
  }));
  await product.migrateOfflineStore(`for (const row of ${JSON.stringify(records)}) await store.appendModelInvocationUsage(row);`);
}

test.use({ timezoneId: "Pacific/Honolulu" });
test.beforeEach(async ({ page }) => { await page.clock.setFixedTime(now); });

test("the usage table keeps two configured profiles for the same model distinct and orders them by tokens", { tag: tags }, async ({ product, workspace, openSettings }) => {
  const profile = await product.api("/api/models", {
    name: "Owned higher-use profile", model: "round2-local", apiToken: "owned-profile-marker",
    apiVariant: "openai", baseUrl: product.model.baseUrl,
  });
  await seedUsage(product, workspace, [
    { at: today, input: 3, output: 4, total: 7 },
    { at: yesterday, input: 10, output: 15, total: 25, profileId: profile.id, profileName: profile.name },
  ]);
  const dialog = await openSettings("Model usage");
  const rows = dialog.locator(tableRows);
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0).getByRole("rowheader")).toContainText("Owned higher-use profile");
  await expect(rows.nth(1).getByRole("rowheader")).toContainText("Round2 local model");
  await expect(rows.nth(0).getByRole("cell")).toHaveText(["10", "15", "25"]);
  await expect(rows.nth(1).getByRole("cell")).toHaveText(["3", "4", "7"]);
  await expect(dialog.locator(".usage-settings-metric dd").nth(0)).toHaveAttribute("title", "32");
});

test("daily usage aggregates across a profile rename and the current row uses the recent reported name", { tag: tags }, async ({ product, workspace, openSettings }) => {
  await seedUsage(product, workspace, [
    { at: yesterday, input: 3, output: 7, total: 10, profileName: "Older visible name" },
    { at: today, input: 2, output: 6, total: 8, profileName: "Newest visible name" },
  ]);
  const dialog = await openSettings("Model usage");
  const rows = dialog.locator(tableRows);
  await expect(rows).toHaveCount(1);
  await expect(rows.first().getByRole("rowheader")).toContainText("Newest visible name");
  await expect(rows.first().getByRole("rowheader")).not.toContainText("Older visible name");
  await expect(rows.first().getByRole("cell")).toHaveText(["5", "13", "18"]);
});

test("the final week day, first month day, and old history appear only in their inclusive calendar ranges", { tag: tags }, async ({ page, workspace, product, openSettings }) => {
  await seedUsage(product, workspace, [
    { at: "2026-07-09T10:00:00Z", input: 2, output: 3, total: 5 },
    { at: "2026-06-16T10:00:00Z", input: 7, output: 6, total: 13 },
    { at: "2026-06-16T09:59:59Z", input: 8, output: 9, total: 17 },
  ]);
  const reads: URLSearchParams[] = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname === "/api/usage/analytics") reads.push(url.searchParams);
  });
  const dialog = await openSettings("Model usage");
  const total = dialog.locator(".usage-settings-metric dd").nth(0);
  await expect(total).toHaveAttribute("title", "5");
  await dialog.getByRole("button", { name: "Last 30 days", exact: true }).click();
  await expect(total).toHaveAttribute("title", "18");
  await dialog.getByRole("button", { name: "All time", exact: true }).click();
  await expect(total).toHaveAttribute("title", "35");
  expect(reads.map(read => [read.get("from"), read.get("to"), read.get("includeExchangeRates")])).toEqual([
    ["2026-07-09", "2026-07-15", "false"], ["2026-06-16", "2026-07-15", "false"], [null, null, "false"],
  ]);
});

test("today uses the browser's non-UTC midnight to exclude an earlier same-UTC-day report", { tag: tags }, async ({ page, workspace, product, openSettings }) => {
  await seedUsage(product, workspace, [
    { at: "2026-07-15T09:59:59Z", input: 7, output: 8, total: 15 },
    { at: "2026-07-15T10:00:00Z", input: 2, output: 4, total: 6 },
  ]);
  const dialog = await openSettings("Model usage");
  const total = dialog.locator(".usage-settings-metric dd").nth(0);
  await expect(total).toHaveAttribute("title", "21");
  const requested = page.waitForRequest(request => new URL(request.url()).searchParams.get("from") === "2026-07-15");
  await dialog.getByRole("button", { name: "Today", exact: true }).click();
  const params = new URL((await requested).url()).searchParams;
  expect(params.get("timeZone")).toBe("Pacific/Honolulu");
  await expect(total).toHaveAttribute("title", "6");
});

test("a reported zero is drawn as zero while an unreported input next to it stays unknown", { tag: tags }, async ({ product, workspace, openSettings }) => {
  await seedUsage(product, workspace, [{ at: today, input: null, output: 0, total: 0 }]);
  const dialog = await openSettings("Model usage");
  const metrics = dialog.locator(".usage-settings-metric dd");
  await expect(metrics.nth(0)).toHaveAttribute("title", "0");
  await expect(metrics.nth(1)).toHaveText("—");
  await expect(metrics.nth(1)).toHaveAttribute("title", "Not reported");
  await expect(metrics.nth(2)).toHaveText("0");
  await expect(dialog.locator(tableRows).getByRole("cell")).toHaveText(["—", "0", "0"]);
  await expect(dialog.getByRole("status")).toContainText("Only reported usage");
});

test("an initial analytics error can be retried in the selected period without leaving settings", { tag: tags }, async ({ page, product, workspace, openSettings }) => {
  await seedUsage(product, workspace, [{ at: today, input: 3, output: 2, total: 5 }]);
  const reads: string[] = [];
  await page.route(analytics, async route => {
    reads.push(new URL(route.request().url()).search);
    if (reads.length === 1) await route.fulfill({ status: 503, json: { error: "Owned analytics is temporarily unavailable." } });
    else await route.continue();
  });
  const dialog = await openSettings("Model usage");
  await expect(dialog.getByText("Owned analytics is temporarily unavailable.", { exact: true })).toBeVisible();
  await expect(dialog.locator(tableRows)).toHaveCount(0);
  await dialog.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(dialog.locator(".usage-settings-metric dd").nth(0)).toHaveAttribute("title", "5");
  expect(reads).toHaveLength(2);
  expect(reads[1]).toBe(reads[0]);
});

test("a failed manual refresh preserves the rendered usage until a successful retry replaces it", { tag: tags }, async ({ page, product, workspace, openSettings }) => {
  await seedUsage(product, workspace, [{ at: today, input: 3, output: 2, total: 5 }]);
  const dialog = await openSettings("Model usage");
  const total = dialog.locator(".usage-settings-metric dd").nth(0);
  await expect(total).toHaveAttribute("title", "5");
  await page.route(analytics, route => route.fulfill({ status: 503, json: { error: "Owned refresh failed." } }), { times: 1 });
  await dialog.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(dialog.getByText("Owned refresh failed.", { exact: true })).toBeVisible();
  await expect(total).toHaveAttribute("title", "5");
  await seedUsage(product, workspace, [{ at: today, input: 1, output: 6, total: 7 }]);
  await dialog.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(total).toHaveAttribute("title", "12");
  await expect(dialog.getByText("Owned refresh failed.", { exact: true })).toHaveCount(0);
});

test("compact totals preserve the full precision in title and model table cells", { tag: tags }, async ({ workspace, product, openSettings }) => {
  await seedUsage(product, workspace, [{ at: today, input: 1_234_500, output: 67, total: 1_234_567 }]);
  const dialog = await openSettings("Model usage");
  const total = dialog.locator(".usage-settings-metric dd").nth(0);
  await expect(total).toHaveText("1.2M");
  await expect(total).toHaveAttribute("title", "1,234,567");
  await expect(dialog.locator(tableRows).getByRole("cell")).toHaveText(["1,234,500", "67", "1,234,567"]);
});
