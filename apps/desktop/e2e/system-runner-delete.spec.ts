/**
 * E2E-META
 * Purpose: Verify runner delete through the Desktop product flow.
 * Steps:
 *   1. Verify that real pointer cancel and confirm reach the Runner deletion overlay and only confirmation removes the actual registered host.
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

test("R2-APPC-056 real pointer cancel and confirm reach the Runner deletion overlay and only confirmation removes the actual registered host", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"], annotation: { type: "case", description: "R2-APPC-056" } }, async ({ page, product, openSettings }) => {
  const host = await product.api("/api/remote-hosts", { alias: "owned-pointer-runner", runnerName: "Owned pointer Runner", connectionKind: "direct", endpoint: { host: "127.0.0.1", port: 1, protocol: "http" }, token: "owned-disconnected-runner-token" }, "POST", 201);
  const deletes: string[] = [];
  page.on("request", request => { if (request.method() === "DELETE" && new URL(request.url()).pathname === `/api/remote-hosts/${host.id}`) deletes.push(request.url()); });
  try {
    const dialog = await openSettings("Runtime environments");
    const card = dialog.locator(".settings-card.is-machine").filter({ hasText: "Owned pointer Runner" });
    await card.locator("button.settings-card-main").click();
    await expect(dialog.getByRole("button", { name: "Back to runtime environments", exact: true })).toBeVisible();
    await card.getByRole("button", { name: "Delete", exact: true }).click();
    const confirmation = page.locator(".confirm-dialog");
    await expect(confirmation).toContainText('Delete the machine "Owned pointer Runner"?');
    await confirmation.locator(".confirm-footer").getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(confirmation).toHaveCount(0); expect(deletes).toHaveLength(0);
    expect((await product.api("/api/remote-hosts")).some((entry: any) => entry.id === host.id)).toBe(true);
    await card.getByRole("button", { name: "Delete", exact: true }).click();
    const completed = page.waitForResponse(response => response.request().method() === "DELETE" && new URL(response.url()).pathname === `/api/remote-hosts/${host.id}`);
    await confirmation.getByRole("button", { name: "Delete", exact: true }).click();
    expect((await completed).status()).toBe(200); expect(deletes).toHaveLength(1);
    await expect(card).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "Back to runtime environments", exact: true })).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "Add a remote Runner", exact: true })).toBeVisible();
    expect((await product.api("/api/remote-hosts")).some((entry: any) => entry.id === host.id)).toBe(false);
  } finally { if ((await product.api("/api/remote-hosts")).some((entry: any) => entry.id === host.id)) await product.api(`/api/remote-hosts/${host.id}`, undefined, "DELETE"); }
});
