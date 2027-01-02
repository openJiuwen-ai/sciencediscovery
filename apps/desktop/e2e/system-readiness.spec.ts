/**
 * E2E-META
 * Purpose: Verify readiness through the Desktop product flow.
 * Steps:
 *   1. Verify that newer readiness push wins over old pull and false pull holds sending until a ready push.
 *   2. Also verify that missing readiness verdict falls back after five seconds and retries failed adapter info before real sending.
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

async function installBridge(page: Page, pullNull = false) {
  await page.addInitScript(({ pullNull }) => {
    const host = window as any;
    const listeners = new Set<(state: { ready: boolean }) => void>();
    const pulls: ((state: { ready: boolean } | null) => void)[] = [];
    host.sdShell = {
      onJiuwenState(callback: (state: { ready: boolean }) => void) { listeners.add(callback); return () => listeners.delete(callback); },
      getJiuwenState() { return pullNull ? Promise.resolve(null) : new Promise(resolve => pulls.push(resolve)); },
    };
    host.round2Readiness = {
      push(ready: boolean) { for (const listener of listeners) listener({ ready }); },
      pull(ready: boolean) { for (const resolve of pulls.splice(0)) resolve({ ready }); },
      subscribed() { return listeners.size > 0; },
    };
  }, { pullNull });
}
async function openOwned(page: Page, product: Product, session: string, title: string) {
  await product.api(`/api/sessions/${session}`, { title }, "PATCH");
  await page.reload();
  await page.locator(".side-session").filter({ hasText: title }).click();
  await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText(title);
  await expect.poll(() => page.evaluate(() => (window as any).round2Readiness.subscribed())).toBe(true);
}
async function assertBlocked(page: Page) {
  await expect(page.locator(".jw-banner")).toBeVisible();
  await expect(page.locator(".composer textarea")).toBeDisabled();
  await expect(page.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
}
async function sendAndReadStore(page: Page, product: Product, session: string, content: string) {
  await expect(page.locator(".jw-banner")).toHaveCount(0);
  await expect(page.locator(".composer textarea")).toBeEditable();
  let submitted = 0;
  const record = (request: any) => { if (request.method() === "POST" && request.url().endsWith(`/api/sessions/${session}/messages`)) submitted++; };
  page.on("request", record);
  await page.locator(".composer textarea").fill(content);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByText("Owned final answer.", { exact: false })).toBeVisible();
  await expect.poll(async () => (await product.api(`/api/sessions/${session}/runs`)).at(-1)?.status).toBe("completed");
  const detail = await product.api(`/api/sessions/${session}`);
  expect(detail.messages.filter((message: any) => message.role === "user" && message.content === content)).toHaveLength(1);
  expect(detail.messages.filter((message: any) => message.role === "assistant" && message.content.includes("Owned final answer."))).toHaveLength(1);
  expect(submitted).toBe(1); page.off("request", record);
}

test.describe("Round2 readiness signals through real Desktop and API/Store", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"] }, () => {
  test("R2-APP-001 newer readiness push wins over old pull and false pull holds sending until a ready push", { annotation: [{ type: "case", description: "R2-APP-001" }, { type: "boundary_fixture", description: "sdShell readiness input; actual Desktop/API/Store, no Native Electron/OS claim" }] }, async ({ page, product, workspace }) => {
    await installBridge(page);
    await openOwned(page, product, workspace.sessionId, "Readiness push before old pull");
    await assertBlocked(page);
    await page.evaluate(() => (window as any).round2Readiness.push(true));
    await expect(page.locator(".composer textarea")).toBeEditable();
    await page.evaluate(() => (window as any).round2Readiness.pull(false));
    await sendAndReadStore(page, product, workspace.sessionId, "Persist only after the newer ready push");
    const second = await product.api(`/api/projects/${workspace.id}/sessions`, { title: "Readiness false pull" });
    await openOwned(page, product, second.id, "Readiness false pull");
    await page.evaluate(() => (window as any).round2Readiness.pull(false));
    await assertBlocked(page);
    expect((await product.api(`/api/sessions/${second.id}`)).messages).toHaveLength(0);
    await page.evaluate(() => (window as any).round2Readiness.push(true));
    await sendAndReadStore(page, product, second.id, "Persist after false pull then ready push");
  });

  test("R2-APP-002 missing readiness verdict falls back after five seconds and retries failed adapter info before real sending", { annotation: [{ type: "case", description: "R2-APP-002" }, { type: "boundary_fixture", description: "sdShell and /agent/info external readiness protocol; actual Desktop/API/Store, no Native Electron/OS claim" }] }, async ({ page, product, workspace }) => {
    await installBridge(page, true);
    // Establish the paused clock before loading the app and arming its timers.
    const start = new Date();
    await page.clock.install({ time: start });
    await page.clock.pauseAt(new Date(start.getTime() + 60_000));
    let attempts = 0;
    let held = false, release!: () => void;
    const barrier = new Promise<void>(done => { release = done; });
    await page.route("**/agent/info", async route => {
      attempts++;
      if (attempts === 1) return route.abort("connectionrefused");
      if (attempts === 3) { held = true; await barrier; }
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ jiuwenswarm: { reachable: true } }) }).catch(() => {});
    });
    await openOwned(page, product, workspace.sessionId, "Readiness fallback persists real message");
    await assertBlocked(page); await page.clock.runFor(4999); expect(attempts).toBe(0);
    await page.clock.runFor(1); await expect.poll(() => attempts).toBe(1); await assertBlocked(page);
    await page.clock.runFor(2999); expect(attempts).toBe(1);
    await page.clock.runFor(1); await expect.poll(() => attempts).toBe(2);
    await page.clock.resume();
    await sendAndReadStore(page, product, workspace.sessionId, "Fallback readiness unlocks exactly one real stored turn");
    const second = await product.api(`/api/projects/${workspace.id}/sessions`, { title: "Fresh page rejects old readiness" });
    // Pause before loading the second view, with enough lead time for CDP
    // dispatch even when the browser is busy.
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 60_000));
    await openOwned(page, product, second.id, "Fresh page rejects old readiness");
    await page.clock.runFor(5000); await expect.poll(() => held).toBe(true);
    try {
      await page.reload(); await expect(page.locator(".app-shell")).toBeVisible();
      await page.locator(".side-session").filter({ hasText: "Fresh page rejects old readiness" }).click();
      await assertBlocked(page);
      release(); await page.clock.runFor(10);
      await assertBlocked(page); expect(attempts).toBe(3);
      expect((await product.api(`/api/sessions/${second.id}`)).messages).toHaveLength(0);
      await page.evaluate(() => (window as any).round2Readiness.push(true));
      await page.clock.resume();
      await sendAndReadStore(page, product, second.id, "Fresh page accepts only its current readiness push");
    } finally { release(); }
  });
});
