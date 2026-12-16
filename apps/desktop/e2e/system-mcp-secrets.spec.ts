/**
 * E2E-META
 * Purpose: Verify mcp secrets through the Desktop product flow.
 * Steps:
 *   1. Verify that actual MCP header and environment edits retain hidden credentials with null, remove absent keys and focus a renamed key's missing value.
 * Environment: Desktop Chromium with a loopback Control API and an isolated Store. JiuwenSwarm is attached when the system fixture starts.
 * Type: mocked
 * LLM: Deterministic local model responses when a test sends a turn.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: Owned MCP settings, local handlers or controlled refusals.
 * OtherExternal: No external service calls required.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, app state and temporary files.
 */

import { test, expect } from "./system-fixture.js";
import { readStoredMcpSecrets } from "../../../test/helpers/mcp-secrets.js";

test("R2-APPC-066 actual MCP header and environment edits retain hidden credentials with null, remove absent keys and focus a renamed key's missing value", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"], annotation: { type: "case", description: "R2-APPC-066" } }, async ({ page, product, openSettings }) => {
  const http = await product.api("/api/mcp/servers", { name: "Owned HTTP secrets", description: "Owned header fixture", transport: "http", enabled: false, command: "", args: [], cwd: "", url: "http://127.0.0.1:1/mcp", env: {}, headers: { Authorization: "Bearer owned-http-secret", "X-Owned-Drop": "owned-drop-header" }, timeoutSeconds: 10 });
  const stdio = await product.api("/api/mcp/servers", { name: "Owned environment secrets", description: "Owned environment fixture", transport: "stdio", enabled: false, command: process.execPath, args: ["-e", "process.exit(0)"], cwd: product.data, url: "", env: { OWNED_KEEP: "owned-environment-secret", OWNED_DROP: "owned-drop-environment" }, headers: {}, timeoutSeconds: 10 });
  const writes: { id: string; body: any }[] = [];
  page.on("request", request => { const match = new URL(request.url()).pathname.match(/^\/api\/mcp\/servers\/([^/]+)$/); if (match && request.method() === "PUT") writes.push({ id: match[1]!, body: request.postDataJSON() }); });
  const saved = (id: string) => readStoredMcpSecrets(product.data, id);
  const dialog = await openSettings("MCP servers");
  const phase = async (server: any, map: "headers" | "env", label: string, keep: string, drop: string, original: string) => {
    let name = server.name;
    const edit = async () => {
      const card = dialog.locator(".mcp-server-card").filter({ hasText: name });
      await card.getByRole("button", { name: `More actions for ${name}`, exact: true }).click();
      await card.getByRole("menuitem", { name: "Edit", exact: true }).click();
      const editor = page.getByRole("dialog", { name: "Edit server", exact: true });
      await expect(editor.getByLabel(`${label} Value 1`, { exact: true })).toHaveValue("");
      await expect(editor.getByLabel(`${label} Value 1`, { exact: true })).toHaveAttribute("placeholder", "Stored; leave blank to keep");
      await expect(editor).not.toContainText(original);
      expect(JSON.stringify((await product.api("/api/mcp/servers")).find((entry: any) => entry.id === server.id))).not.toContain(original);
      return editor;
    };
    let editor = await edit();
    name += " renamed"; await editor.getByRole("textbox", { name: "Name", exact: true }).fill(name);
    await editor.getByRole("button", { name: "Save", exact: true }).click(); await expect(editor).toHaveCount(0);
    expect(writes.at(-1)).toMatchObject({ id: server.id, body: { [map]: { [keep]: null, [drop]: null } } });
    expect((await saved(server.id))[map][keep]).toBe(original);
    editor = await edit();
    await editor.locator(".mcp-secret-row").nth(1).getByRole("button", { name: "Remove this entry", exact: true }).click();
    await editor.getByRole("button", { name: "Save", exact: true }).click(); await expect(editor).toHaveCount(0);
    expect(writes.at(-1)!.body[map]).toEqual({ [keep]: null });
    expect((await saved(server.id))[map]).toEqual({ [keep]: original });
    editor = await edit(); const before = writes.length;
    await editor.getByLabel(`${label} Key 1`, { exact: true }).fill("OWNED_RENAMED");
    await editor.getByRole("button", { name: "Save", exact: true }).click();
    await expect(editor.locator(".row-note.is-error")).toHaveText("A renamed key needs its value typed again.");
    expect(writes).toHaveLength(before);
    await expect.soft(editor.getByLabel(`${label} Value 1`, { exact: true })).toBeFocused();
    await editor.getByLabel(`${label} Value 1`, { exact: true }).fill("owned-corrected-new-value");
    await editor.getByRole("button", { name: "Save", exact: true }).click(); await expect(editor).toHaveCount(0);
    expect(writes.at(-1)!.body[map]).toEqual({ OWNED_RENAMED: "owned-corrected-new-value" });
    expect((await saved(server.id))[map]).toEqual({ OWNED_RENAMED: "owned-corrected-new-value" });
  };
  try {
    await phase(http, "headers", "Headers", "Authorization", "X-Owned-Drop", "Bearer owned-http-secret");
    await phase(stdio, "env", "Environment variables", "OWNED_KEEP", "OWNED_DROP", "owned-environment-secret");
  } finally { await product.api(`/api/mcp/servers/${http.id}`, undefined, "DELETE"); await product.api(`/api/mcp/servers/${stdio.id}`, undefined, "DELETE"); }
});
