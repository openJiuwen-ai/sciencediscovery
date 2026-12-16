/**
 * E2E-META
 * Purpose: Verify mcp oauth through the Desktop product flow.
 * Steps:
 *   1. Verify that local OAuth grants test the right server once and cancelled late exchanges cannot revive authorization.
 * Environment: Desktop Chromium with a loopback Control API and an isolated Store. JiuwenSwarm is attached when the system fixture starts.
 * Type: mocked
 * LLM: Deterministic local model responses when a test sends a turn.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: Owned MCP settings, local handlers or controlled refusals.
 * OtherExternal: Owned loopback OAuth provider.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, app state and temporary files.
 */

import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { test, expect } from "./system-fixture.js";

test("R2-APPC-065 local OAuth grants test the right server once and cancelled late exchanges cannot revive authorization", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"], annotation: [{ type: "case", description: "R2-APPC-065" }, { type: "boundary_fixture", description: "Real local authorization server, PKCE/token exchange and MCP transport; public production API responses are not replaced." }] }, async ({ page, product, openSettings }) => {
  const { startOAuthFixture } = await import(pathToFileURL(resolve("test/fixtures/mcp-oauth.mjs")).href);
  const provider = await startOAuthFixture();
  const providerRoute = `${provider.origin}/**`;
  await page.context().route(providerRoute, route => route.continue());
  let release!: () => void;
  const save = (name: string) => product.api("/api/mcp/servers", { name, description: name, transport: "http", enabled: true, command: "", args: [], cwd: "", url: provider.mcpUrl, authMode: "oauth", env: {}, headers: {}, timeoutSeconds: 10 });
  const first = await save("Owned OAuth first"), second = await save("Owned OAuth second");
  const tests: string[] = [];
  page.on("request", request => { const match = new URL(request.url()).pathname.match(/^\/api\/mcp\/servers\/([^/]+)\/test$/); if (match && request.method() === "POST") tests.push(match[1]!); });
  const details = page.getByRole("dialog", { name: "Server details", exact: true });
  const open = async (name: string) => { await page.locator(".mcp-server-card").filter({ hasText: name }).locator(".mcp-card-identity").click(); await expect(details.getByRole("heading", { name, exact: true })).toBeVisible(); };
  const begin = async () => {
    const popupPromise = page.waitForEvent("popup"); await details.getByRole("button", { name: "Authorize", exact: true }).click(); const popup = await popupPromise;
    await popup.waitForURL(provider.origin + "/authorize**"); expect(await popup.evaluate(() => window.opener)).toBeNull(); await expect(details.locator(".mcp-authorization")).toContainText("Waiting for authorization"); return popup;
  };
  try {
    await openSettings("MCP servers"); await open(first.name);
    const popup = await begin(); await popup.getByRole("link", { name: "Allow test access", exact: true }).click();
    await expect(details.locator(".mcp-authorization")).toContainText("Authorized"); await expect.poll(() => tests).toEqual([first.id]); await expect(details.locator(".mcp-detail-tools")).toContainText("echo"); await popup.close();
    await details.getByRole("button", { name: "Clear authorization", exact: true }).click(); await expect(details.getByRole("button", { name: "Authorize", exact: true })).toBeEnabled();
    let hold = false, held = false, delivered = false, releasePoll!: () => void; const pollGate = new Promise<void>(done => { releasePoll = done; });
    await page.route("**/api/mcp/servers", async route => { if (route.request().method() !== "GET" || !hold || held) { return route.continue(); } const actual = await route.fetch(); held = true; await pollGate; await route.fulfill({ response: actual }); delivered = true; });
    const latePopup = await begin(); hold = true; await expect.poll(() => held).toBe(true);
    await page.keyboard.press("Escape"); await expect(details).toHaveCount(0); await open(second.name);
    releasePoll(); await expect.poll(() => delivered).toBe(true); await expect(details.getByRole("heading", { name: second.name, exact: true })).toBeVisible(); await expect(details.locator(".mcp-authorization")).not.toContainText("Authorized");
    await page.keyboard.press("Escape"); await open(first.name);
    const gate = new Promise<void>(done => { release = done; }); provider.setTokenDelay(gate);
    void latePopup.getByRole("link", { name: "Allow test access", exact: true }).click().catch(() => undefined);
    await expect.poll(() => provider.counts.exchanges).toBe(2);
    await details.getByRole("button", { name: "Cancel authorization", exact: true }).click();
    await expect(details.getByRole("button", { name: "Authorize", exact: true })).toBeEnabled(); release();
    await expect.poll(async () => (await product.api("/api/mcp/servers")).find((row: any) => row.id === first.id).authorization.state).not.toBe("authorizing");
    await latePopup.waitForLoadState().catch(() => undefined); await page.waitForTimeout(1800);
    await expect(details.getByRole("button", { name: "Authorize", exact: true })).toBeEnabled(); await expect(details.locator(".mcp-authorization")).not.toContainText("Authorized"); expect(tests).toEqual([first.id]); expect(provider.counts.pkce).toBe(2);
    await latePopup.close(); await page.unroute("**/api/mcp/servers");
  } finally { release?.(); await page.context().unroute(providerRoute); await product.api(`/api/mcp/servers/${first.id}`, undefined, "DELETE"); await product.api(`/api/mcp/servers/${second.id}`, undefined, "DELETE"); await provider.close(); }
});
