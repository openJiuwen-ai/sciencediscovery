/**
 * E2E-META
 * Purpose: Verify proxies through the Desktop product flow.
 * Steps:
 *   1. Verify that failed MCP proxy policy write rolls back and retry leaves Web and registry policies intact.
 *   2. Also verify that deleting the selected proxy requires confirmation and reloads the real fallback after retry.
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
import type { Locator, Page } from "@playwright/test";

/** The proxy page draws its own select: a combobox button plus a portalled
 *  `listbox`. A native-only `selectOption` fails here, so open the trigger and
 *  click the option by its label (issue #2425). */
async function chooseOption(page: Page, trigger: Locator, name: string | RegExp): Promise<void> {
  await trigger.click();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await page.getByRole("listbox").getByRole("option", { name }).click();
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
}

test.describe("Round2 Desktop real API proxy settings", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"] }, () => {
  test("R2-APPC-045 failed MCP proxy policy write rolls back and retry leaves Web and registry policies intact", { annotation: { type: "case", description: "R2-APPC-045" } }, async ({ product, page, openSettings }) => {
    const before = await product.api("/api/proxy/settings"), web = await product.api("/api/web/settings"), mcp = await product.api("/api/mcp/proxy-policies");
    const sources = await product.api("/api/mcp/sources");
    const source = sources.find((entry: any) => entry.manifest.transport?.mcpServerId);
    expect(source, "Owned API must supply a real MCP registry target").toBeDefined();
    const id = source.manifest.transport.mcpServerId;
    const server = await product.api("/api/proxy/servers", { name: "Independent module route", kind: "custom_url", url: "http://127.0.0.1:19093" });
    const initialPolicies = { ...mcp.policies, [id]: "none" };
    await product.api("/api/mcp/proxy-policies", { policies: initialPolicies }, "PUT");
    const mcpLabels = sources.filter((entry: any) => entry.manifest.transport?.mcpServerId === id).map((entry: any) => entry.manifest.displayName ?? entry.manifest.id);
    let writes = 0;
    await page.route("**/api/mcp/proxy-policies", route => route.request().method() !== "PUT" ? route.continue() : ++writes === 1 ? route.abort("failed") : route.continue());
    try {
      const dialog = await openSettings("Network proxies");
      const policy = dialog.getByRole("button", { name: `MCP services · ${mcpLabels.join(", ")}`, exact: true });
      await chooseOption(page, policy, /Independent module route/u);
      await expect(dialog.getByRole("alert")).toBeVisible();
      await expect(policy).toHaveAttribute("data-value", "none");
      expect((await product.api("/api/mcp/proxy-policies")).policies).toEqual(initialPolicies);
      await chooseOption(page, policy, /Independent module route/u);
      await expect.poll(async () => (await product.api("/api/mcp/proxy-policies")).policies).toEqual({ ...initialPolicies, [id]: `proxy:${server.id}` });
      expect((await product.api("/api/web/settings")).proxyPolicy).toBe(web.proxyPolicy);
      const registry = await product.api("/api/proxy/settings");
      expect(registry.defaultPolicy).toBe(before.defaultPolicy); expect(registry.noProxy).toBe(before.noProxy);
      expect(registry.servers).toHaveLength(before.servers.length + 1);
      await dialog.getByRole("button", { name: "Timeouts", exact: true }).click();
      await dialog.getByRole("button", { name: "Network proxies", exact: true }).click();
      await expect(policy).toHaveAttribute("data-value", `proxy:${server.id}`);
      expect(writes).toBe(2);
    } finally {
      if (!page.isClosed()) await page.unroute("**/api/mcp/proxy-policies");
      await product.api("/api/mcp/proxy-policies", { policies: mcp.policies }, "PUT");
      await product.api(`/api/proxy/servers/${server.id}`, undefined, "DELETE");
    }
  });
  test("R2-APPC-044 retrying a proxy rename preserves the stored secret URL and the failed draft", { annotation: { type: "case", description: "R2-APPC-044" } }, async ({ product, page, openSettings }) => {
    const server = await product.api("/api/proxy/servers", { name: "Credential route", kind: "custom_url", url: "http://owned-user:owned-secret@127.0.0.1:19091" });
    const { DatabaseSync } = await import("node:sqlite");
    const { resolve } = await import("node:path");
    const database = new DatabaseSync(resolve(product.data, "catalog.sqlite"), { readOnly: true });
    const secretBefore = database.prepare("SELECT encrypted_url FROM proxy_server_secrets WHERE server_id = ?").get(server.id);
    const dialog = await openSettings("Network proxies");
    const row = dialog.locator(".proxy-server-row").filter({ hasText: "Credential route" });
    const sent: any[] = [];
    await page.route(`**/api/proxy/servers/${server.id}`, route => {
      if (route.request().method() !== "PUT") return route.continue();
      sent.push(route.request().postDataJSON());
      return sent.length === 1 ? route.abort("failed") : route.continue();
    });
    try {
      await row.getByRole("button", { name: "Credential route · Edit", exact: true }).click();
      const editor = page.getByRole("dialog", { name: "Edit · Credential route", exact: true });
      await expect(editor.getByRole("textbox", { name: "Proxy URL", exact: true })).toHaveValue("");
      await expect(editor).not.toContainText("owned-secret");
      await editor.getByRole("textbox", { name: "Name", exact: true }).fill("Renamed route");
      await editor.getByRole("button", { name: "Save", exact: true }).click();
      await expect(editor.locator('[role="alert"]')).toBeVisible();
      await expect(editor.getByRole("textbox", { name: "Name", exact: true })).toHaveValue("Renamed route");
      expect((await product.api("/api/proxy/settings")).servers.find((x: any) => x.id === server.id).name).toBe("Credential route");
      await editor.getByRole("textbox", { name: "Name", exact: true }).fill("Corrected route");
      await editor.getByRole("button", { name: "Save", exact: true }).click();
      await expect(editor).toHaveCount(0);
      const stored = (await product.api("/api/proxy/settings")).servers.find((x: any) => x.id === server.id);
      expect(stored).toMatchObject({ name: "Corrected route", hasUrl: true });
      expect(stored.url).toBe("http://owned-user:owned-secret@127.0.0.1:19091/");
      expect(sent).toEqual([{ name: "Renamed route", kind: "custom_url" }, { name: "Corrected route", kind: "custom_url" }]);
      // Compare the encrypted owned Store record without disclosing the URL.
      expect(database.prepare("SELECT encrypted_url FROM proxy_server_secrets WHERE server_id = ?").get(server.id)).toEqual(secretBefore);
    } finally { database.close(); if (!page.isClosed()) { await page.unroute(`**/api/proxy/servers/${server.id}`); } await product.api(`/api/proxy/servers/${server.id}`, undefined, "DELETE"); }
  });

  test("R2-APPC-046 deleting the selected proxy requires confirmation and reloads the real fallback after retry", { annotation: { type: "case", description: "R2-APPC-046" } }, async ({ product, page, openSettings }) => {
    const before = await product.api("/api/proxy/settings");
    const server = await product.api("/api/proxy/servers", { name: "Default route", kind: "custom_url", url: "http://127.0.0.1:19092" });
    await product.api("/api/proxy/settings", { defaultPolicy: `proxy:${server.id}`, noProxy: before.noProxy }, "PUT");
    let deletes = 0;
    await page.route(`**/api/proxy/servers/${server.id}`, route => {
      if (route.request().method() !== "DELETE") return route.continue();
      deletes++; return route.continue();
    });
    try {
      const dialog = await openSettings("Network proxies");
      const remove = dialog.getByRole("button", { name: "Default route · Delete", exact: true });
      await remove.click(); await page.locator(".confirm-dialog .confirm-footer").getByRole("button", { name: "Cancel", exact: true }).click();
      expect(deletes).toBe(0);
      await remove.click(); await page.locator(".confirm-dialog").getByRole("button", { name: "Delete", exact: true }).click();
      await expect(dialog.getByRole("alert")).toBeVisible();
      await expect(dialog.getByRole("alert")).toContainText("referenced");
      expect((await product.api("/api/proxy/settings")).defaultPolicy).toBe(`proxy:${server.id}`);
      await expect(remove).toBeVisible();
      // The production contract rejects referenced resources. Resolve that
      // reference through the actual selector before retrying deletion.
      const defaultPolicy = dialog.getByRole("button", { name: "Default policy", exact: true });
      await chooseOption(page, defaultPolicy, "Do not use a proxy");
      await expect(defaultPolicy).toHaveAttribute("data-value", "none");
      await expect.poll(async () => (await product.api("/api/proxy/settings")).defaultPolicy).toBe("none");
      await remove.click(); await page.locator(".confirm-dialog").getByRole("button", { name: "Delete", exact: true }).click();
      await expect(remove).toHaveCount(0);
      const saved = await product.api("/api/proxy/settings");
      expect(saved.servers.some((x: any) => x.id === server.id)).toBe(false);
      expect(saved.defaultPolicy).not.toBe(`proxy:${server.id}`);
      await expect(defaultPolicy).toHaveAttribute("data-value", saved.defaultPolicy);
      expect(deletes).toBe(2);
    } finally { if (!page.isClosed()) { await page.unroute(`**/api/proxy/servers/${server.id}`); } await product.api("/api/proxy/settings", { defaultPolicy: before.defaultPolicy, noProxy: before.noProxy }, "PUT"); }
  });
});
