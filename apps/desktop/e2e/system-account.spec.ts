/**
 * E2E-META
 * Purpose: Verify account through the Desktop product flow.
 * Steps:
 *   1. Verify that account devices filter offline and revoked rows and failed revoke can retry without signing out.
 *   2. Also verify that ledger page size persists and filtering plus excessive jumps remain on real bounded pages.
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

import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { test as base, expect } from "./system-fixture.js";

// The account service is an external product dependency. Its owned HTTP
// protocol fixture retains device changes and serves the complete ledger;
// no AccountPage functions, fetch results or browser state setters are mocked.
const test = base.extend<{ accountService: { calls: string[]; failedDelete: boolean; revoked: Set<string>; token: string } }>({
  accountService: async ({ product, page, workspace }, use) => {
    const token = `owned-account-${randomUUID()}`, now = new Date().toISOString();
    const state = { calls: [] as string[], failedDelete: true, revoked: new Set<string>(), token };
    const devices = [
      { id: "current", platformLabel: "Owned current Windows", current: true, online: true, revokedAt: null },
      { id: "online", platformLabel: "Owned other online", current: false, online: true, revokedAt: null },
      { id: "offline", platformLabel: "Owned offline", current: false, online: false, revokedAt: null },
      { id: "revoked", platformLabel: "Owned revoked", current: false, online: true, revokedAt: now },
    ].map(row => ({ ...row, platform: 1, deviceLabel: row.id, createdAt: now, lastSeenAt: now, expiresAt: new Date(Date.now() + 86_400_000).toISOString() }));
    const rows = Array.from({ length: 1000 }, (_, index) => ({ id: 1000 - index, delta: index < 7 ? 1000 : -1000, deltaCredits: index < 7 ? 1 : -1,
      balanceAfter: 200000, balanceAfterCredits: 200, bizType: index < 7 ? "CHECKIN" : "USAGE", bizId: `owned-${index}`,
      remark: null, createdAt: new Date(Date.now() - index * 60_000).toISOString() }));
    const user = { id: 42, openid: "owned-account", openidTail: "ount", displayName: "Owned account reader", avatarUrl: null, email: null, status: 0, createdAt: now, lastLoginAt: now };
    const credit = { balance: 200000, balanceCredits: 200, frozen: 0, frozenCredits: 0, totalEarned: 300000, totalEarnedCredits: 300, totalSpent: 100000, totalSpentCredits: 100, updatedAt: now };
    const server = createServer((request, response) => {
      state.calls.push(`${request.method} ${request.url}`); response.setHeader("content-type", "application/json");
      const send = (status: number, value: unknown) => { response.writeHead(status); response.end(JSON.stringify(value)); };
      if (request.headers.authorization !== `Bearer ${token}`) return send(401, { error: { message: "owned account token required" } });
      if (request.url === "/v1/me") return send(200, { user, credit, currentSessionId: "current", onlineSessions: 2, activeSessions: 3, checkins: { total: 7, lastDate: now.slice(0, 10) } });
      if (request.url === "/v1/models") return send(200, { data: [{ id: "owned-no-billing-model" }] });
      if (request.url === "/v1/me/sessions") return send(200, { currentSessionId: "current", items: devices.filter(row => !state.revoked.has(row.id)) });
      if (request.url === "/v1/me/sessions/online" && request.method === "DELETE") {
        if (state.failedDelete) { state.failedDelete = false; return send(503, { error: { message: "owned transient account outage" } }); }
        state.revoked.add("online"); return send(200, {});
      }
      if (request.url === "/v1/me/usage") return send(200, { days: [], records: [] });
      if (request.url === "/v1/credits/ledger?all=1") return send(200, { items: rows, nextBeforeId: null });
      return send(404, { error: { message: "unexpected owned account endpoint" } });
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done)); const port = (server.address() as { port: number }).port;
    await page.route("**/owned-accounts/**", async route => {
      const original = new URL(route.request().url());
      const actual = await route.fetch({ url: `http://127.0.0.1:${port}${original.pathname.replace(/^\/owned-accounts/u, "")}${original.search}` });
      await route.fulfill({ response: actual });
    });
    const session = { userId: 42, openId: "owned-account", displayName: user.displayName, accessToken: token, refreshToken: "owned-unused-refresh",
      accessExpiresAt: new Date(Date.now() + 86_400_000).toISOString(), balanceCredits: 200, createdAt: now, isNewUser: false };
    await page.addInitScript(value => { if (!localStorage.getItem("sciencediscovery-session")) localStorage.setItem("sciencediscovery-session", JSON.stringify(value)); }, session);
    await page.reload(); await expect(page.locator(".app-shell")).toBeVisible();
    try { await use(state); } finally { await page.unroute("**/owned-accounts/**"); server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); }
  },
});
const tags = ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"];

async function openAccount(page: Page) {
  await page.locator(".rail-user").click(); await expect(page.locator(".account-page")).toBeVisible();
}

test("R2-APP-025 account devices filter offline and revoked rows and failed revoke can retry without signing out", { tag: tags, annotation: { type: "case", description: "R2-APP-025" } }, async ({ page, accountService }) => {
  await openAccount(page);
  const devices = page.locator(".account-devices"), current = devices.locator(".account-device").filter({ hasText: "Owned current Windows" }), other = devices.locator(".account-device").filter({ hasText: "Owned other online" });
  await expect(devices.locator(".account-device")).toHaveCount(2); await expect(current).toBeVisible(); await expect(current.getByRole("button")).toHaveCount(0);
  await expect(devices).not.toContainText("Owned offline"); await expect(devices).not.toContainText("Owned revoked");
  await other.getByRole("button").click(); await expect(page.locator(".account-error")).toContainText("503");
  await expect(other).toBeVisible(); await expect(other.getByRole("button")).toBeEnabled(); expect(accountService.revoked.size).toBe(0);
  await other.getByRole("button").click(); await expect(other).toHaveCount(0); await expect(page.locator(".account-notice")).toBeVisible();
  expect([...accountService.revoked]).toEqual(["online"]); expect(accountService.calls.filter(call => call === "DELETE /v1/me/sessions/online")).toHaveLength(2);
  expect(accountService.calls.filter(call => call === "DELETE /v1/me/sessions/current")).toHaveLength(0);
  await page.reload(); await openAccount(page); await expect(devices.locator(".account-device")).toHaveCount(1); await expect(current).toBeVisible(); await expect(page.locator(".account-hero-name")).toContainText("Owned account reader");
});

test("R2-APPC-079 ledger page size persists and filtering plus excessive jumps remain on real bounded pages", { tag: tags, annotation: { type: "case", description: "R2-APPC-079" } }, async ({ page, accountService }) => {
  await openAccount(page); const size = page.locator(".account-page-size select"), rows = page.locator(".account-ledger-row"), status = page.locator(".account-page-status");
  await expect(rows).toHaveCount(10); await size.selectOption("100"); await expect(rows).toHaveCount(100);
  expect(await page.evaluate(() => localStorage.getItem("sciencediscovery-account-page-size"))).toBe("100");
  await page.reload(); await openAccount(page); await expect(size).toHaveValue("100"); await expect(rows).toHaveCount(100);
  const jump = page.locator(".account-page-jump input"); await jump.fill("10"); await jump.press("Enter"); await expect(status).toHaveText("Page 10 / 10"); await expect(rows).toHaveCount(100);
  await page.locator(".account-filter").getByRole("button", { name: "Earned", exact: true }).click(); await expect(status).toHaveText("Page 1 / 1"); await expect(rows).toHaveCount(7);
  await jump.fill("999999"); await jump.press("Enter"); await expect(status).toHaveText("Page 1 / 1"); await expect(rows).toHaveCount(7); await expect(jump).toHaveValue("");
  await expect(page.getByText("Showing the latest 1000 rows; older activity is no longer listed.", { exact: true })).toBeVisible();
  expect(accountService.calls.filter(call => call.startsWith("GET /v1/credits/ledger"))).toEqual(["GET /v1/credits/ledger?all=1", "GET /v1/credits/ledger?all=1"]);
  await page.locator(".account-filter").getByRole("button", { name: "All", exact: true }).click(); await expect(status).toHaveText("Page 1 / 10"); await expect(rows).toHaveCount(100);
});
