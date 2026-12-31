/**
 * E2E-META
 * Purpose: Verify runner environments through the Desktop product flow.
 * Steps:
 *   1. Verify that real installation polls before catalog reads and a held old Runner poll cannot replace the selected second Runner.
 *   2. Also verify that a real custom environment retains failed package input then installs a new revision while its starter remains read only.
 * Environment: Desktop Chromium with a loopback Control API and an isolated Store. The local Runner requires Linux and Bubblewrap. JiuwenSwarm is attached when the system fixture starts.
 * Type: mocked
 * LLM: Deterministic local model responses when a test sends a turn.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: Pinned micromamba and configured Conda package source.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Owns local app data, Runner environments and package cache entries.
 */

import { test, expect } from "./system-fixture.js";
import { STARTER_SETUP_TIMEOUT_MS, waitForEnvironmentSetup } from "../../../test/helpers/environment-setup.js";

test.use({ productEnvironment: { ROUND2_REAL_RUNNER: "1", ROUND2_REAL_SCIENCE: "1" } });
test.describe("Round2 Desktop actual managed scientific environments", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"] }, () => {
  test("R2-APPC-050 a real custom environment retains failed package input then installs a new revision while its starter remains read only", { annotation: { type: "case", description: "R2-APPC-050" } }, async ({ product, page, openSettings }) => {
    // The two subsequent operations can each take three minutes.
    test.setTimeout(STARTER_SETUP_TIMEOUT_MS + 2 * 180_000 + 60_000);
    await product.runner!.releaseSetup();
    const setup = await waitForEnvironmentSetup(
      () => product.api("/api/runners/local/environment-setup"),
      { timeoutMs: STARTER_SETUP_TIMEOUT_MS },
    );
    expect(setup.state, JSON.stringify({ phase: setup.phase, message: setup.message, error: setup.error,
      retry: setup.components?.conda?.retry })).toBe("ready");
    if (process.env.ROUND2_CONDA_CACHE) expect(setup).toMatchObject({ networkPolicy: "offline-cache" });
    const dialog = await openSettings("Runtime environments");
    await dialog.locator(".settings-card.is-machine").filter({ hasText: "Built-in Runner" }).locator("button.settings-card-main").click();
    const starter = (await product.api("/api/runners/local/environments")).find((entry: any) => entry.id === "starter-python");
    await dialog.locator(".settings-card-main").filter({ hasText: starter.name }).click();
    const detail = page.getByRole("dialog", { name: starter.name, exact: true });
    await expect(detail.locator("textarea")).toHaveCount(0); await expect(detail.getByRole("button", { name: "Delete", exact: true })).toHaveCount(0);
    await detail.locator(".settings-modal-close").click();
    await dialog.getByRole("button", { name: "Create environment", exact: true }).click();
    const creation = page.getByRole("dialog", { name: "Create environment", exact: true });
    await creation.getByRole("textbox", { name: "Name", exact: true }).fill("Owned retry environment");
    await creation.getByRole("button", { name: "Create environment", exact: true }).click();
    await expect(creation).toHaveCount(0, { timeout: 180_000 });
    const custom = (await product.api("/api/runners/local/environments")).find((entry: any) => entry.name === "Owned retry environment"); expect(custom.kind).toBe("task");
    await dialog.locator(".settings-card-main").filter({ hasText: custom.name }).click();
    const editor = page.getByRole("dialog", { name: custom.name, exact: true }), input = editor.getByRole("textbox", { name: `${custom.name} · Packages to install`, exact: true });
    const endpoint = `**/api/runners/local/environments/${custom.id}/install`;
    let release!: () => void, held = false; const barrier = new Promise<void>(done => { release = done; }); let attempts = 0;
    await page.route(endpoint, async route => { attempts++; if (attempts === 1) { held = true; await barrier; return route.abort("failed"); } return route.continue(); });
    try {
      await input.fill("pip, python"); await editor.getByRole("button", { name: "Install", exact: true }).click();
      await expect.poll(() => held).toBe(true); await expect(input).toBeDisabled(); await expect(editor.getByRole("button", { name: "Install", exact: true })).toBeDisabled();
      expect(attempts).toBe(1); release();
      await expect(editor.getByRole("alert")).toBeVisible(); await expect(input).toHaveValue("pip, python");
      expect((await product.api("/api/runners/local/environments")).find((entry: any) => entry.id === custom.id).currentRevisionId).toBe(custom.currentRevisionId);
      await input.fill("pip"); await editor.getByRole("button", { name: "Install", exact: true }).click();
      await expect(input).toHaveValue("", { timeout: 180_000 }); expect(attempts).toBe(2);
      const updated = (await product.api("/api/runners/local/environments")).find((entry: any) => entry.id === custom.id);
      expect(updated.currentRevisionId).not.toBe(custom.currentRevisionId); await expect(editor.locator(".environment-version code")).toHaveText(updated.currentRevisionId);
      expect((await product.api("/api/runners/local/environment-revisions")).find((entry: any) => entry.id === updated.currentRevisionId).packages.some((name: string) => name.startsWith("pip"))).toBe(true);
      await editor.getByRole("button", { name: "Delete", exact: true }).click();
      await page.locator(".confirm-dialog .confirm-footer").getByRole("button", { name: "Cancel", exact: true }).click(); await expect(editor).toBeVisible();
      expect((await product.api("/api/runners/local/environments")).some((entry: any) => entry.id === custom.id)).toBe(true);
      await editor.getByRole("button", { name: "Delete", exact: true }).click(); await page.locator(".confirm-dialog").getByRole("button", { name: "Delete", exact: true }).click();
      await expect(editor).toHaveCount(0); expect((await product.api("/api/runners/local/environments")).some((entry: any) => entry.id === custom.id)).toBe(false);
      expect((await product.api("/api/runners/local/environments")).find((entry: any) => entry.id === starter.id).currentRevisionId).toBe(starter.currentRevisionId);
    } finally { release(); await page.unroute(endpoint); if ((await product.api("/api/runners/local/environments")).some((entry: any) => entry.id === custom.id)) await product.api(`/api/runners/local/environments/${custom.id}`, undefined, "DELETE"); }
  });
});
