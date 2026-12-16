/**
 * E2E-META
 * Purpose: Verify key browser through the Desktop product flow.
 * Steps:
 *   1. Verify that slow home and paginated listings cannot replace a newer directory or reopen a closed browser and selecting a real file fills only its API-host path.
 *   2. Also verify that composing Enter leaves the typed key path unselected while normal Enter browses real directories and invalid paths preserve the chosen file.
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

import { test, expect } from "./system-fixture.js";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { resolve } from "node:path";

const placeholder = "A path this service can read, e.g. ~/.ssh/id_ed25519";
test.describe("Round2 API-host key metadata in the real Desktop", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"] }, () => {
  test("R2-APPC-051 slow home and paginated listings cannot replace a newer directory or reopen a closed browser and selecting a real file fills only its API-host path", { annotation: { type: "case", description: "R2-APPC-051" } }, async ({ page, product, openSettings }) => {
    const directory = resolve(product.data, "owned-key-navigation"), child = resolve(directory, "owned-child");
    await mkdir(child, { recursive: true });
    await Promise.all(Array.from({ length: 102 }, (_, index) => writeFile(resolve(child, `key-${String(index).padStart(3, "0")}`), "OWNED KEY BYTES NEVER IN BROWSER")));
    const dialog = await openSettings("Runtime environments");
    await dialog.getByRole("button", { name: "Add a remote Runner", exact: true }).click();
    const form = dialog.locator(".settings-card.is-form"), outer = form.getByPlaceholder(placeholder);
    await outer.fill(directory); await form.getByRole("button", { name: "Browse", exact: true }).click();
    const browser = page.getByRole("dialog", { name: "Files on the machine running the app", exact: true });
    await expect(browser.locator(".key-browser-directory")).toHaveText(directory);
    let hold = "home", heldHome = false, heldNext = false, releaseHome!: () => void, releaseNext!: () => void;
    const homeBarrier = new Promise<void>(done => { releaseHome = done; }), nextBarrier = new Promise<void>(done => { releaseNext = done; });
    const endpoint = "**/api/remote-hosts/key-files*";
    await page.route(endpoint, async route => {
      const url = new URL(route.request().url());
      if (hold === "home" && url.searchParams.get("path") === "~") { const actual = await route.fetch(); heldHome = true; await homeBarrier; await route.fulfill({ response: actual }).catch(() => {}); return; }
      if (hold === "next" && url.searchParams.get("offset") === "100") { const actual = await route.fetch(); heldNext = true; await nextBarrier; await route.fulfill({ response: actual }).catch(() => {}); return; }
      return route.continue();
    });
    const posts: string[] = []; page.on("request", request => { if (request.method() === "POST") posts.push(request.url()); });
    try {
      await browser.getByRole("button", { name: "Home", exact: true }).click(); await expect.poll(() => heldHome).toBe(true);
      // Loading replaces the list and disables path navigation, so the reachable
      // competing read is a close followed by reopening at another owned path.
      await browser.getByRole("button", { name: "Close settings", exact: true }).click();
      await outer.fill(child); await form.getByRole("button", { name: "Browse", exact: true }).click();
      await expect(browser.locator(".key-browser-directory")).toHaveText(child);
      await expect(browser.locator(".key-browser-list button")).toHaveCount(100);
      const homeDone = page.waitForResponse(response => new URL(response.url()).pathname === "/api/remote-hosts/key-files" && new URL(response.url()).searchParams.get("path") === "~");
      releaseHome(); await homeDone;
      await expect(browser.locator(".key-browser-directory")).toHaveText(child);
      hold = "next"; await browser.getByRole("button", { name: "Next page", exact: true }).click(); await expect.poll(() => heldNext).toBe(true);
      await browser.getByRole("button", { name: "Close settings", exact: true }).click(); await expect(browser).toHaveCount(0);
      const nextDone = page.waitForResponse(response => new URL(response.url()).pathname === "/api/remote-hosts/key-files" && new URL(response.url()).searchParams.get("offset") === "100");
      releaseNext(); await nextDone; await expect(browser).toHaveCount(0); await expect(outer).toHaveValue(child);
      hold = "none"; await form.getByRole("button", { name: "Browse", exact: true }).click();
      await expect(browser.locator(".key-browser-directory")).toHaveText(child);
      await browser.locator(".key-browser-list button").filter({ hasText: "key-000" }).click();
      await expect(browser).toHaveCount(0); await expect(outer).toHaveValue(resolve(child, "key-000"));
      expect(posts).toEqual([]); expect(await readFile(resolve(child, "key-000"), "utf8")).toBe("OWNED KEY BYTES NEVER IN BROWSER");
    } finally { releaseHome(); releaseNext(); await page.unroute(endpoint); }
  });

  test("R2-APPC-052 composing Enter leaves the typed key path unselected while normal Enter browses real directories and invalid paths preserve the chosen file", { annotation: { type: "case", description: "R2-APPC-052" } }, async ({ page, product, openSettings }) => {
    const directory = resolve(product.data, "owned-key-enter"), child = resolve(directory, "nested"), file = resolve(child, "selected-owned-key");
    await mkdir(child, { recursive: true }); await writeFile(file, "OWNED KEY METADATA ONLY");
    const dialog = await openSettings("Runtime environments");
    await dialog.getByRole("button", { name: "Add a remote Runner", exact: true }).click();
    const form = dialog.locator(".settings-card.is-form"), outer = form.getByPlaceholder(placeholder);
    await outer.fill(directory); await form.getByRole("button", { name: "Browse", exact: true }).click();
    const browser = page.getByRole("dialog", { name: "Files on the machine running the app", exact: true });
    await expect(browser.locator(".key-browser-directory")).toHaveText(directory);
    const paths: string[] = []; page.on("request", request => { if (new URL(request.url()).pathname === "/api/remote-hosts/key-files") paths.push(new URL(request.url()).searchParams.get("path") ?? ""); });
    const path = browser.getByRole("textbox");
    await path.fill(child);
    await path.evaluate(node => node.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter", isComposing: true, keyCode: 229 })));
    expect(paths).toEqual([]); await expect(browser.locator(".key-browser-directory")).toHaveText(directory); await expect(outer).toHaveValue(directory);
    await path.press("Enter"); await expect(browser.locator(".key-browser-directory")).toHaveText(child); expect(paths).toEqual([child]);
    await path.fill(file); await path.press("Enter");
    await expect.poll(() => paths.includes(file)).toBe(true); await expect(path).toHaveValue(child);
    await browser.locator(".key-browser-list button").filter({ hasText: "selected-owned-key" }).click();
    await expect(browser).toHaveCount(0); await expect(outer).toHaveValue(file);
    await form.getByRole("button", { name: "Browse", exact: true }).click(); await expect(browser.locator(".key-browser-directory")).toHaveText(child);
    await path.fill(resolve(file, "not-a-directory")); await path.press("Enter");
    await expect(browser.locator(".row-note.is-error")).toHaveText("This directory does not exist on the application machine");
    await expect(outer).toHaveValue(file); await browser.getByRole("button", { name: "Close settings", exact: true }).click();
    await expect(outer).toHaveValue(file); expect(await readFile(file, "utf8")).toBe("OWNED KEY METADATA ONLY");
  });
});
