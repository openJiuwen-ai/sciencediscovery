/**
 * E2E-META
 * Purpose: Verify advanced settings through the Desktop product flow.
 * Steps:
 *   1. Verify that late week analytics cannot replace today and refresh remains range scoped.
 *   2. Also verify that unavailable Idea Tree retries and refuses bad numbers while empty tokens mean no cap.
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

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { test, expect, type Product } from "./system-fixture.js";

const tags = ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"];
// Persist historical/partially reported input through the real Store. The UI's
// analytics requests, aggregation, filters, response and rendering stay real.
async function seedUsage(product: Product, workspace: { id: string; sessionId: string }, rows: { at: string; input: number | null; output: number | null; total: number }[]) {
  const records = rows.map(row => ({ id: randomUUID(), invocationId: randomUUID(), attemptIndex: 0, invocationKind: "task", projectId: workspace.id,
    sessionId: workspace.sessionId, modelProfileId: product.model.id, modelProfileName: "Round2 local model", model: "round2-local",
    startedAt: row.at, finishedAt: row.at, inputTokens: row.input, outputTokens: row.output, totalTokens: row.total,
    cacheReadTokens: null, cacheWriteTokens: null, costUsd: null, usageStatus: "reported" }));
  const module = pathToFileURL(resolve("services/api/dist/store.js")).href;
  await promisify(execFile)(process.execPath, ["--input-type=module", "--eval", `import {SessionStore} from ${JSON.stringify(module)}; const store = new SessionStore(${JSON.stringify(product.data)}); await store.load(); try { for (const row of ${JSON.stringify(records)}) await store.appendModelInvocationUsage(row); } finally { store.close(); }`]);
}

test.describe("Round2 advanced settings through Desktop and product API", { tag: tags }, () => {
  test.use({ timezoneId: "UTC" });
  test("R2-APPC-040 late week analytics cannot replace today and refresh remains range scoped", { annotation: { type: "case", description: "R2-APPC-040" } }, async ({ page, product, workspace, openSettings }) => {
    const now = new Date(), yesterday = new Date(now.getTime() - 86_400_000);
    await seedUsage(product, workspace, [{ at: now.toISOString(), input: 3, output: 4, total: 7 }, { at: yesterday.toISOString(), input: 50, output: 61, total: 111 }]);
    let release!: () => void, held = false, deliveredWeek = false, refreshHeld = false, releaseRefresh!: () => void, cachedWeekHeld = false, releaseCached!: () => void;
    const barrier = new Promise<void>(done => { release = done; }), refreshBarrier = new Promise<void>(done => { releaseRefresh = done; });
    const cachedBarrier = new Promise<void>(done => { releaseCached = done; });
    let reads = 0; const filters: URLSearchParams[] = [];
    await page.route("**/api/usage/analytics?*", async route => {
      filters.push(new URL(route.request().url()).searchParams); const index = ++reads;
      const actual = await route.fetch();
      if (index === 1) { held = true; await barrier; }
      if (index === 3) { cachedWeekHeld = true; await cachedBarrier; }
      if (index === 4) { refreshHeld = true; await refreshBarrier; }
      await route.fulfill({ response: actual }).catch(() => {});
      if (index === 1) deliveredWeek = true;
    });
    try {
      const dialog = await openSettings("Model usage");
      await expect.poll(() => held).toBe(true);
      await expect(dialog.getByRole("button", { name: "Refreshing…", exact: true })).toBeDisabled();
      await dialog.getByRole("button", { name: "Today", exact: true }).click();
      await expect(dialog.locator(".usage-settings-metric").first().locator("dd")).toHaveAttribute("title", "7");
      release(); await expect.poll(() => deliveredWeek).toBe(true);
      await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
      await expect(dialog.locator(".usage-settings-metric").first().locator("dd")).toHaveAttribute("title", "7");
      expect(filters[0]!.get("from")).not.toBe(filters[1]!.get("from")); expect(filters[1]!.get("from")).toBe(filters[1]!.get("to"));
      await dialog.getByRole("button", { name: "Last 7 days", exact: true }).click();
      await expect.poll(() => cachedWeekHeld).toBe(true);
      // The cancelled first week request is intentionally not cached. A
      // current week reply must land before that range has a remembered value.
      releaseCached();
      await expect(dialog.locator(".usage-settings-metric").first().locator("dd")).toHaveAttribute("title", "118");
      await dialog.getByRole("button", { name: "Refresh", exact: true }).click(); await expect.poll(() => refreshHeld).toBe(true);
      await expect(dialog.getByRole("button", { name: "Refreshing…", exact: true })).toBeDisabled(); releaseRefresh();
      await expect(dialog.getByRole("button", { name: "Refresh", exact: true })).toBeEnabled();
      expect(filters[3]!.toString()).toBe(filters[0]!.toString());
      await expect(dialog.locator(".usage-settings-metric").first().locator("dd")).toHaveAttribute("title", "118");
    } finally { release(); releaseRefresh(); releaseCached(); await page.unroute("**/api/usage/analytics?*"); }
  });

  test("R2-APPC-041 unknown input and output stay unreported until a complete persisted report is refreshed", { annotation: { type: "case", description: "R2-APPC-041" } }, async ({ page, product, workspace, openSettings }) => {
    await seedUsage(product, workspace, [{ at: new Date().toISOString(), input: null, output: null, total: 17 }]);
    let shownSummary: any;
    // Ask the real backend for a different supported zone. No response fields
    // are invented: this verifies the renderer uses the returned server zone.
    await page.route("**/api/usage/analytics?*", async route => {
      const url = new URL(route.request().url()); url.searchParams.set("timeZone", "Pacific/Honolulu");
      const actual = await route.fetch({ url: url.href }); shownSummary = await actual.json(); await route.fulfill({ response: actual });
    });
    const dialog = await openSettings("Model usage");
    const metrics = dialog.locator(".usage-settings-metric dd");
    await expect(metrics.nth(0)).toHaveAttribute("title", "17");
    for (const index of [1, 2]) { await expect(metrics.nth(index)).toHaveText("—"); await expect(metrics.nth(index)).toHaveAttribute("title", "Not reported"); }
    const row = dialog.getByRole("table").locator("tbody tr"); await expect(row.locator("td").nth(0)).toHaveText("—"); await expect(row.locator("td").nth(1)).toHaveText("—");
    await expect(dialog.getByRole("status")).toContainText("Only reported usage");
    const summary = shownSummary;
    expect(summary.filters.timeZone).toBe("Pacific/Honolulu");
    const updated = new Intl.DateTimeFormat("en", { dateStyle: "short", timeStyle: "short", timeZone: summary.filters.timeZone }).format(new Date(summary.generatedAt));
    await expect(dialog.locator(".settings-detail-meta")).toContainText(updated);
    // Remove the source through the public API, then report a complete new task.
    await product.api(`/api/sessions/${workspace.sessionId}`, { confirmationId: workspace.sessionId }, "DELETE");
    const next = await product.api(`/api/projects/${workspace.id}/sessions`, { title: "Complete usage" });
    await seedUsage(product, { ...workspace, sessionId: next.id }, [{ at: new Date().toISOString(), input: 3, output: 4, total: 7 }]);
    await dialog.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(metrics.nth(0)).toHaveAttribute("title", "7"); await expect(metrics.nth(1)).toHaveText("3"); await expect(metrics.nth(2)).toHaveText("4");
    await expect(dialog.getByText("Only reported usage is included. Actual usage may be higher.", { exact: true })).toHaveCount(0);
    await page.unroute("**/api/usage/analytics?*");
  });

  test("R2-APPC-042 edits made during an Idea Tree PUT survive the late saved answer", { annotation: { type: "case", description: "R2-APPC-042" } }, async ({ product, page, openSettings }) => {
    const before = await product.api("/api/settings/idea-tree");
    let release!: () => void, releaseReload!: () => void; const barrier = new Promise<void>(done => { release = done; });
    const reloadBarrier = new Promise<void>(done => { releaseReload = done; }); const writes: any[] = []; let holdReload = false, reloadHeld = false, reloadDelivered = false;
    await page.route("**/api/settings/idea-tree", async route => {
      if (route.request().method() !== "PUT") {
        if (!holdReload) return route.continue();
        const actual = await route.fetch(); reloadHeld = true; await reloadBarrier; await route.fulfill({ response: actual }).catch(() => {}); reloadDelivered = true; return;
      }
      writes.push(route.request().postDataJSON());
      const actual = await route.fetch(); if (writes.length === 1) await barrier; await route.fulfill({ response: actual }).catch(() => {});
    });
    try {
      const dialog = await openSettings("Idea Tree");
      await dialog.getByRole("button", { name: "Design stage Default/Custom", exact: true }).click();
      await page.getByRole("option", { name: "Custom", exact: true }).click();
      const prompt = dialog.getByRole("textbox", { name: "Design stage", exact: true });
      const pageSave = dialog.locator(".settings-actions.is-end button.primary-button");
      await prompt.fill("round2 design v1"); await pageSave.click(); await expect.poll(() => writes.length).toBe(1);
      await prompt.fill("round2 design v2"); await dialog.getByRole("spinbutton", { name: "Maximum depth", exact: true }).fill("8"); release();
      await expect(pageSave).toBeEnabled();
      await expect(prompt).toHaveValue("round2 design v2"); await expect(dialog.getByText("Saved; it applies to later researches.", { exact: true })).toHaveCount(0);
      expect((await product.api("/api/settings/idea-tree")).designSystemPrompt).toBe("round2 design v1");
      holdReload = true;
      await pageSave.click(); await expect.poll(() => writes.length).toBe(2);
      expect(writes[1]).toMatchObject({ designSystemPrompt: "round2 design v2", maxDepth: 8 });
      const supported = ["templateId", "explorationIntensity", "scoreDirection", "maxDepth", "maxNodes", "maxTokens", "designSystemPrompt", "aggregatorSystemPrompt", "propagateInsightSystemPrompt"];
      for (const key of Object.keys(writes[1])) expect(supported).toContain(key);
      for (const key of supported.slice(0, 7)) expect(writes[1]).toHaveProperty(key);
      await expect.poll(() => reloadHeld).toBe(true);
      await prompt.fill("round2 design v3 during reload"); releaseReload(); await expect.poll(() => reloadDelivered).toBe(true);
      await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
      await expect(prompt).toHaveValue("round2 design v3 during reload"); await expect(dialog.getByText("Saved; it applies to later researches.", { exact: true })).toHaveCount(0);
      holdReload = false; await pageSave.click();
      await expect(dialog.getByText("Saved; it applies to later researches.", { exact: true })).toBeVisible(); await page.reload();
      const reopened = await openSettings("Idea Tree"); await expect(reopened.getByRole("textbox", { name: "Design stage", exact: true })).toHaveValue("round2 design v3 during reload");
      await expect(reopened.getByRole("spinbutton", { name: "Maximum depth", exact: true })).toHaveValue("8");
    } finally { release(); releaseReload(); await page.unroute("**/api/settings/idea-tree"); await product.api("/api/settings/idea-tree", before, "PUT"); }
  });

  test("R2-APPC-043 unavailable Idea Tree retries and refuses bad numbers while empty tokens mean no cap", { annotation: { type: "case", description: "R2-APPC-043" } }, async ({ product, page, openSettings }) => {
    const before = await product.api("/api/settings/idea-tree"); let unavailable = true; const writes: any[] = [];
    await page.route("**/api/settings/idea-tree", async route => {
      if (route.request().method() === "GET" && unavailable) return route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "owned sidecar unavailable" }) });
      if (route.request().method() === "PUT") writes.push(route.request().postDataJSON()); return route.continue();
    });
    try {
      const dialog = await openSettings("Idea Tree"); await expect(dialog.getByText(/not ready yet/)).toBeVisible(); unavailable = false;
      await dialog.getByRole("button", { name: "Retry", exact: true }).click();
      const depth = dialog.getByRole("spinbutton", { name: "Maximum depth", exact: true }), nodes = dialog.getByRole("spinbutton", { name: "Maximum nodes", exact: true }), tokens = dialog.getByRole("spinbutton", { name: "Token limit", exact: true });
      const save = dialog.locator(".settings-actions.is-end button.primary-button");
      await tokens.fill(""); await tokens.pressSequentially("1e");
      expect(await tokens.evaluate((input: HTMLInputElement) => input.validity.badInput)).toBe(true); await expect(save).toBeDisabled(); expect(writes).toHaveLength(0);
      await tokens.fill(""); await depth.fill("21"); await expect(save).toBeDisabled(); await expect(depth).toHaveAttribute("aria-invalid", "true");
      await depth.fill(""); await expect(save).toBeDisabled(); await depth.fill("9"); await nodes.fill(""); await expect(save).toBeDisabled();
      await nodes.fill("25");
      const prompts = [["Design stage", "designSystemPrompt"], ["Aggregate stage", "aggregatorSystemPrompt"], ["Insight propagation", "propagateInsightSystemPrompt"]] as const;
      for (const [label, key] of prompts) {
        await dialog.getByRole("button", { name: `${label} Default/Custom`, exact: true }).click();
        await page.getByRole("option", { name: "Custom", exact: true }).click();
        await dialog.getByRole("textbox", { name: label, exact: true }).fill(`round2 ${key}`);
      }
      await save.click(); await expect.poll(() => writes.length).toBe(1); expect(writes[0]).toMatchObject({ maxTokens: null, maxDepth: 9, maxNodes: 25 });
      await expect(dialog.getByText("Saved; it applies to later researches.", { exact: true })).toBeVisible(); await page.reload(); const reopened = await openSettings("Idea Tree");
      await expect(reopened.getByRole("spinbutton", { name: "Token limit", exact: true })).toHaveValue("");
      await expect(reopened.getByRole("spinbutton", { name: "Maximum depth", exact: true })).toHaveValue("9");
      await expect(reopened.getByRole("spinbutton", { name: "Maximum nodes", exact: true })).toHaveValue("25");
      const saved = await product.api("/api/settings/idea-tree");
      for (const key of ["templateId", "explorationIntensity", "scoreDirection"]) expect(saved[key]).toBe(before[key]);
      for (const [label, key] of prompts) await expect(reopened.getByRole("textbox", { name: label, exact: true })).toHaveValue(`round2 ${key}`);
    } finally { await page.unroute("**/api/settings/idea-tree"); await product.api("/api/settings/idea-tree", before, "PUT"); }
  });
});
