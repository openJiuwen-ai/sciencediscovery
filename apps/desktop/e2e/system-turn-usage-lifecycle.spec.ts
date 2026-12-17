// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

/**
 * E2E-META
 * Purpose: Verify turn usage lifecycle through the Desktop product flow.
 * Steps:
 *   1. Verify that the two saved answers each show usage for their own durable run after a fresh browser load.
 *   2. Also verify that resizing the viewport closes an anchored usage popover and reopening preserves the real usage.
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
import type { Page } from "@playwright/test";
import type { SessionUsageSummary } from "@sciencediscovery/schema";
import { test, expect, type Product } from "./system-fixture.js";

const tags = ["@category:st", "@status:reviewed", "@isolation:global", "@os:windows", "@os:linux",
  "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"];
const panel = (page: Page) => page.getByRole("dialog", { name: "Usage this turn", exact: true });
const buttons = (page: Page) => page.locator(".message.assistant").filter({ hasNotText: "Owned existing conversation history." }).getByRole("button", { name: "Usage this turn", exact: true });
const now = "2026-07-15T10:15:00.000Z";

async function run(product: Product, sessionId: string, prompt: string) {
  const root = `/api/sessions/${sessionId}`;
  const response = await fetch(product.origin + root + "/messages", {
    method: "POST", headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
    body: JSON.stringify({ content: prompt }),
  });
  expect(response.status).toBe(200);
  await response.text();
  const rows = await product.api(root + "/runs") as { id: string; prompt: string; status: string; assistantMessageId?: string }[];
  const completed = rows.find(row => row.prompt === prompt);
  expect(completed?.status).toBe("completed");
  expect(completed?.assistantMessageId).toBeTruthy();
  return completed!;
}

async function open(page: Page, title = "Owned turn usage") {
  await page.reload();
  await page.locator(".side-session").filter({ hasText: title }).click();
  await expect(page.locator(".task-head-title")).toHaveText(title);
}

async function name(product: Product, sessionId: string, title = "Owned turn usage") {
  await product.api(`/api/sessions/${sessionId}`, { title }, "PATCH");
}

async function usageForRun(product: Product, sessionId: string, runId: string) {
  const summary = await product.api(`/api/sessions/${sessionId}/usage`) as SessionUsageSummary;
  const value = summary.byRun.find(row => row.key === runId);
  expect(value?.totalTokens).toBeGreaterThan(0);
  return value!;
}

async function seed(product: Product, workspace: { id: string; sessionId: string }, runId: string | undefined, extra: Record<string, unknown>) {
  const saved = {
    id: randomUUID(), invocationId: randomUUID(), attemptIndex: 0, invocationKind: "task",
    projectId: workspace.id, sessionId: workspace.sessionId, model: "round2-local",
    modelProfileId: product.model.id, modelProfileName: "Round2 local model",
    startedAt: now, finishedAt: now, runId, inputTokens: 500, outputTokens: 20, totalTokens: 520,
    cacheReadTokens: null, cacheWriteTokens: null, costUsd: null, usageStatus: "reported", ...extra,
  };
  await product.migrateOfflineStore(`await store.appendModelInvocationUsage(${JSON.stringify(saved)});`);
}

test("the two saved answers each show usage for their own durable run after a fresh browser load", { tag: tags }, async ({ page, product, workspace }) => {
  const first = await run(product, workspace.sessionId, "Calibrate the reference instrument.");
  const second = await run(product, workspace.sessionId, "Report the water temperature.");
  await name(product, workspace.sessionId);
  const firstTotal = (await usageForRun(product, workspace.sessionId, first.id)).totalTokens!;
  const secondTotal = (await usageForRun(product, workspace.sessionId, second.id)).totalTokens!;
  await seed(product, workspace, second.id, { inputTokens: 2000, outputTokens: 37, totalTokens: 2037 });
  expect((await usageForRun(product, workspace.sessionId, first.id)).totalTokens).toBe(firstTotal);
  expect((await usageForRun(product, workspace.sessionId, second.id)).totalTokens).toBe(secondTotal + 2037);
  await open(page);
  await expect(buttons(page)).toHaveCount(2);
  await expect(buttons(page).first()).toHaveText(`Usage ${firstTotal} tok`);
  await expect(buttons(page).last()).toHaveText("Usage 2K tok");
  await buttons(page).last().click();
  await expect(panel(page).locator(".turn-usage-heading")).toContainText(`${(secondTotal + 2037).toLocaleString("en-US")} tok`);
});

test("provider-reported zero cache tokens are displayed while absent cache and reasoning fields stay hidden", { tag: tags }, async ({ page, product, workspace }) => {
  const task = await run(product, workspace.sessionId, "Show provider accounting for this run.");
  await name(product, workspace.sessionId);
  await seed(product, workspace, task.id, { cacheReadTokens: 0, cacheWriteTokens: null });
  await open(page);
  await buttons(page).click();
  const breakdown = panel(page).locator("dl");
  await expect(breakdown.getByText("Cache read", { exact: true })).toBeVisible();
  await expect(breakdown.getByText("0 tok", { exact: true })).toBeVisible();
  await expect(breakdown.getByText("Cache write", { exact: true })).toHaveCount(0);
  await expect(breakdown.getByText("Reasoning", { exact: true })).toHaveCount(0);
});

test("a provider's partial invocation displays the reported sum and an incomplete status on that answer", { tag: tags }, async ({ page, product, workspace }) => {
  const task = await run(product, workspace.sessionId, "Produce one measured reading.");
  await name(product, workspace.sessionId);
  const baseline = await usageForRun(product, workspace.sessionId, task.id);
  await seed(product, workspace, task.id, { inputTokens: null, outputTokens: 17, totalTokens: null });
  await open(page);
  await buttons(page).click();
  await expect(panel(page).locator(".turn-usage-heading")).toContainText(`${baseline.totalTokens} tok`);
  await expect(panel(page).getByText("Includes reported usage only; actual usage may be higher.")).toBeVisible();
  await expect(panel(page).locator("dl").getByText(`${baseline.outputTokens! + 17} tok`, { exact: true })).toBeVisible();
});

test("usage recorded without a run does not count against an adjacent saved answer", { tag: tags }, async ({ page, product, workspace }) => {
  const task = await run(product, workspace.sessionId, "Produce a stable calibration readback.");
  await name(product, workspace.sessionId);
  const baseline = await usageForRun(product, workspace.sessionId, task.id);
  await seed(product, workspace, undefined, { invocationKind: "session_title", inputTokens: 6000, outputTokens: 0, totalTokens: 6000 });
  const usage = await product.api(`/api/sessions/${workspace.sessionId}/usage`);
  expect(usage.invocations.some((row: { totalTokens: number; runId?: string }) => row.totalTokens === 6000 && !row.runId)).toBe(true);
  await open(page);
  await expect(buttons(page)).toHaveText(`Usage ${baseline.totalTokens} tok`);
  await buttons(page).click();
  await expect(panel(page).locator(".turn-usage-heading")).toContainText(`${baseline.totalTokens} tok`);
  await expect(panel(page)).not.toContainText("6,000 tok");
});

test("a failed run index read can be retried independently from the successful usage HTTP response", { tag: tags }, async ({ page, product, workspace }) => {
  const task = await run(product, workspace.sessionId, "Index usage from the durable run.");
  await name(product, workspace.sessionId);
  const baseline = await usageForRun(product, workspace.sessionId, task.id);
  const path = `/api/sessions/${workspace.sessionId}`;
  let phase: "usage-unavailable" | "index-unavailable" | "healthy" = "usage-unavailable";
  await page.route(url => url.pathname === path + "/usage" || url.pathname === path + "/runs", async route => {
    const location = new URL(route.request().url()).pathname;
    const blocked = location === path + "/usage" ? phase === "usage-unavailable" : phase === "index-unavailable";
    if (route.request().method() === "GET" && blocked) return route.fulfill({ status: 503, json: { error: "Owned temporary failure" } });
    await route.continue();
  });
  await open(page);
  await buttons(page).click();
  await expect(panel(page).getByRole("alert")).toContainText("Could not load usage.");
  phase = "index-unavailable";
  const chargedResponse = page.waitForResponse(response => new URL(response.url()).pathname === path + "/usage" && response.status() === 200);
  const indexRefusal = page.waitForResponse(response => new URL(response.url()).pathname === path + "/runs" && response.status() === 503);
  await panel(page).getByRole("button", { name: "Retry", exact: true }).click();
  await Promise.all([chargedResponse, indexRefusal]);
  await expect(panel(page).getByRole("alert")).toContainText("Could not load usage.");
  phase = "healthy";
  await panel(page).getByRole("button", { name: "Retry", exact: true }).click();
  await expect(panel(page).locator(".turn-usage-heading")).toContainText(`${baseline.totalTokens} tok`);
  await expect(panel(page).getByRole("alert")).toHaveCount(0);
});

test("a usage popover stays open for pointer activity inside and clears its anchor when clicking outside", { tag: tags }, async ({ page, product, workspace }) => {
  await run(product, workspace.sessionId, "Read the instrument safely.");
  await name(product, workspace.sessionId);
  await open(page);
  await buttons(page).click();
  await expect(buttons(page)).toHaveAttribute("aria-expanded", "true");
  await panel(page).locator(".turn-usage-heading").click();
  await expect(panel(page)).toBeVisible();
  await page.locator(".task-head-title").click();
  await expect(panel(page)).toHaveCount(0);
  await expect(buttons(page)).toHaveAttribute("aria-expanded", "false");
});

test("resizing the viewport closes an anchored usage popover and reopening preserves the real usage", { tag: tags }, async ({ page, product, workspace }) => {
  const task = await run(product, workspace.sessionId, "Summarize the second instrument.");
  await name(product, workspace.sessionId);
  const baseline = await usageForRun(product, workspace.sessionId, task.id);
  await open(page);
  await buttons(page).click();
  await expect(panel(page).locator(".turn-usage-heading")).toContainText(`${baseline.totalTokens} tok`);
  await page.setViewportSize({ width: 1080, height: 780 });
  await expect(panel(page)).toHaveCount(0);
  await expect(buttons(page)).toHaveAttribute("aria-expanded", "false");
  await buttons(page).click();
  await expect(panel(page).locator(".turn-usage-heading")).toContainText(`${baseline.totalTokens} tok`);
});
