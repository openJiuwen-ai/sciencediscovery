/**
 * E2E-META
 * Purpose: Verify auth through the Electron shell.
 * Steps:
 *   1. Verify that actual non-health 401 responses on both UI and control API origins open the native token recovery page.
 * Environment: Native Windows Electron and an isolated local product stack. JiuwenSwarm is attached when the system fixture starts.
 * Type: mocked
 * LLM: Deterministic local model responses when a test sends a turn.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: No external service calls required.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, app state and temporary files.
 */

import { test, expect } from "./native-fixture.js";

test.describe("Round2 native Windows local token recovery", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:windows", "@arch:amd64", "@model:mock", "@mocked"] }, () => {
  test("R2-APPC-008 actual non-health 401 responses on both UI and control API origins open the native token recovery page", { annotation: { type: "case", description: "R2-APPC-008" } }, async ({ native, product }) => {
    const unauthorized = await fetch(`${product.origin}/api/models`, { headers: { authorization: "Bearer owned-invalid-token" } });
    expect(unauthorized.status).toBe(401);
    await native.renderer(async () => { await fetch("/api/models", { headers: { authorization: "Bearer owned-invalid-token" } }).catch(() => {}); }).catch(() => {});
    await expect.poll(() => native.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.getURL())).toMatch(/\/fallback\.html$/);
    expect(await native.renderer(() => Boolean((window as any).sdShell))).toBe(true);
    await native.restart();
    expect(await native.renderer(() => Boolean(document.querySelector(".app-shell")))).toBe(true);
    await native.app.evaluate(async ({ BrowserWindow }, url) => {
      await BrowserWindow.getAllWindows()[0]!.webContents.executeJavaScript(`fetch(${JSON.stringify(url)}, { headers: { authorization: "Bearer owned-invalid-token" } }).catch(() => {})`).catch(() => {});
    }, `${product.origin}/api/models`);
    await expect.poll(() => native.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.getURL())).toMatch(/\/fallback\.html$/);
    expect(await native.renderer(() => Boolean(document.querySelector("input")))).toBe(true);
  });
});
