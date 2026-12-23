/**
 * E2E-META
 * Purpose: Verify session settings through the Desktop product flow.
 * Steps:
 *   1. Verify that late approval, expert and reviewer writes stay with A while B retains its own displayed and stored preferences.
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

import { requireValue } from "../../../test/helpers/st-assertions.js";
import { test, expect } from "./system-fixture.js";

// R2-APP-032 switches a Session to Full access (approvalMode always_allow),
// which the F16 governance gate only allows when the execution provider proves
// a usable sandbox. These preference cases therefore run against the real
// bubblewrap Runner like the other Runner-backed system specs.
test.use({ productEnvironment: { ROUND2_REAL_RUNNER: "1" } });

test.describe("Round2 session preferences through actual API persistence", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"] }, () => {
  test("R2-APP-032 late approval, expert and reviewer writes stay with A while B retains its own displayed and stored preferences", { annotation: { type: "case", description: "R2-APP-032" } }, async ({ page, product, workspace }) => {
    const expertA = await product.api("/api/specialists", { name: "Owned expert A", description: "A specialist", instructions: "Stay in owned A" });
    const expertB = await product.api("/api/specialists", { name: "Owned expert B", description: "B specialist", instructions: "Stay in owned B" });
    const expertNew = await product.api("/api/specialists", { name: "Owned new expert A", description: "New A specialist", instructions: "Persist only in owned A" });
    const second = await product.api(`/api/projects/${workspace.id}/sessions`, { title: "Preferences B" });
    const reviewerPath = (id: string) => `/api/sessions/${id}/reviewer-specialist/settings`;
    const open = async (title: string) => {
      await page.keyboard.press("Escape");
      await page.locator(".side-session").filter({ hasText: title }).click();
      await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText(title);
    };
    const menu = async () => { await page.getByRole("button", { name: "Session settings", exact: true }).click(); await expect(page.locator(".session-menu")).toBeVisible(); };
    const checkB = async () => {
      await expect.soft(page.locator(".composer-permission")).toHaveText("Ask for approval");
      await menu();
      await expect.soft(page.locator(".session-menu-row").filter({ hasText: "Experts" }).locator(".session-menu-value-text")).toHaveText("Owned expert B");
      await expect.soft(page.getByRole("switch", { name: "Auto-review", exact: true })).toHaveAttribute("aria-checked", "true");
      await expect.soft(page.locator(".session-menu-row").filter({ hasText: "Review level" }).locator(".session-menu-value-text")).toHaveText("Deep");
      await page.keyboard.press("Escape");
      expect((await product.api(`/api/sessions/${second.id}`))).toMatchObject({ approvalMode: "ask_for_dangerous", specialistId: expertB.id });
      expect(await product.api(reviewerPath(second.id))).toMatchObject({ automaticReviewEnabled: true, level: "deep" });
    };
    const seed = async () => {
      await product.api(`/api/sessions/${workspace.sessionId}`, { title: "Preferences A", specialistId: expertA.id }, "PATCH");
      await product.api(`/api/sessions/${workspace.sessionId}`, { approvalMode: "ask_for_dangerous" }, "PATCH");
      await product.api(`/api/sessions/${second.id}`, { specialistId: expertB.id }, "PATCH");
      await product.api(`/api/sessions/${second.id}`, { approvalMode: "ask_for_dangerous" }, "PATCH");
      await product.api(reviewerPath(workspace.sessionId), { automaticReviewEnabled: true, level: "quick" }, "PUT");
      await product.api(reviewerPath(second.id), { automaticReviewEnabled: true, level: "deep" }, "PUT");
      await page.reload(); await open("Preferences A");
    };
    const delayed = async (path: string, method: string, stimulus: () => Promise<void>, fail: boolean, checkA: () => Promise<void>) => {
      let held = false, release!: () => void; const barrier = new Promise<void>(done => { release = done; });
      const endpoint = `**${path}`;
      await page.route(endpoint, async route => {
        if (route.request().method() !== method) return route.continue();
        const actual = fail ? undefined : await route.fetch(); held = true; await barrier;
        await (fail ? route.abort("failed") : route.fulfill({ response: requireValue(actual, "actual") })).catch(() => {});
      });
      try {
        await stimulus(); await expect.poll(() => held).toBe(true);
        await open("Preferences B"); await checkB();
        const completed = page.waitForEvent(fail ? "requestfailed" : "requestfinished", request => request.method() === method && new URL(request.url()).pathname === path);
        release(); await completed;
        await checkB();
        await page.reload(); await open("Preferences B"); await checkB();
        await open("Preferences A"); await checkA();
      } finally { release(); await page.unroute(endpoint); }
    };
    try {
      await seed();
      await delayed(`/api/sessions/${workspace.sessionId}`, "PATCH", async () => {
        await page.locator(".composer-permission").click(); await page.locator(".session-menu-flyout").getByRole("button", { name: "Full access", exact: true }).click();
      }, false, async () => { await expect.soft(page.locator(".composer-permission")).toHaveText("Full access"); expect((await product.api(`/api/sessions/${workspace.sessionId}`)).approvalMode).toBe("always_allow"); });
      await seed();
      await delayed(`/api/sessions/${workspace.sessionId}`, "PATCH", async () => {
        await menu(); await page.locator(".session-menu-row").filter({ hasText: "Experts" }).click(); await page.locator(".expert-row").filter({ hasText: "Owned new expert A" }).click();
      }, false, async () => { await menu(); await expect.soft(page.locator(".session-menu-row").filter({ hasText: "Experts" }).locator(".session-menu-value-text")).toHaveText("Owned new expert A"); await page.keyboard.press("Escape"); expect((await product.api(`/api/sessions/${workspace.sessionId}`)).specialistId).toBe(expertNew.id); });
      await seed();
      await delayed(reviewerPath(workspace.sessionId), "PUT", async () => { await menu(); await page.getByRole("switch", { name: "Auto-review", exact: true }).click(); }, false, async () => { await menu(); await expect.soft(page.getByRole("switch", { name: "Auto-review", exact: true })).toHaveAttribute("aria-checked", "false"); await page.keyboard.press("Escape"); expect(await product.api(reviewerPath(workspace.sessionId))).toMatchObject({ automaticReviewEnabled: false, level: "quick" }); });
      await seed();
      await delayed(`/api/sessions/${workspace.sessionId}`, "PATCH", async () => { await page.locator(".composer-permission").click(); await page.locator(".session-menu-flyout").getByRole("button", { name: "Full access", exact: true }).click(); }, true, async () => { await expect.soft(page.locator(".composer-permission")).toHaveText("Ask for approval"); });
      await seed();
      await delayed(`/api/sessions/${workspace.sessionId}`, "PATCH", async () => { await menu(); await page.locator(".session-menu-row").filter({ hasText: "Experts" }).click(); await page.locator(".expert-row").filter({ hasText: "Owned new expert A" }).click(); }, true, async () => { await menu(); await expect.soft(page.locator(".session-menu-row").filter({ hasText: "Experts" }).locator(".session-menu-value-text")).toHaveText("Owned expert A"); await page.keyboard.press("Escape"); });
      await seed();
      await delayed(reviewerPath(workspace.sessionId), "PUT", async () => { await menu(); await page.getByRole("switch", { name: "Auto-review", exact: true }).click(); }, true, async () => { await menu(); await expect.soft(page.getByRole("switch", { name: "Auto-review", exact: true })).toHaveAttribute("aria-checked", "true"); await page.keyboard.press("Escape"); });
    } finally {
      await product.api(`/api/sessions/${workspace.sessionId}`, { specialistId: null }, "PATCH");
      await product.api(`/api/sessions/${second.id}`, { specialistId: null }, "PATCH");
      for (const expert of [expertA, expertB, expertNew]) await product.api(`/api/specialists/${expert.id}`, undefined, "DELETE");
    }
  });
});
