/**
 * E2E-META
 * Purpose: Verify uploads through the Desktop product flow.
 * Steps:
 *   1. Verify that delayed successful and failed uploads from A cannot change B attachment cards or file listing.
 *   2. Also verify that duplicate basename attachment replies stay paired and retry uploads only the failed file.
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

test.describe("Round2 Desktop actual multipart upload races", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"] }, () => {
  test("R2-APP-024 delayed successful and failed uploads from A cannot change B attachment cards or file listing", { annotation: { type: "case", description: "R2-APP-024" } }, async ({ product, page, workspace }) => {
    await page.setViewportSize({ width: 1920, height: 1100 });
    await product.api(`/api/sessions/${workspace.sessionId}`, { title: "Upload source A" }, "PATCH");
    const second = await product.api(`/api/projects/${workspace.id}/sessions`, { title: "Upload destination B" });
    await page.reload();
    const phase = async (fail: boolean, aName: string, bName: string) => {
      if (await page.getByRole("button", { name: "Show sidebar", exact: true }).isVisible()) await page.getByRole("button", { name: "Show sidebar", exact: true }).click();
      await page.locator(".side-session").filter({ hasText: "Upload source A" }).click();
      await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText("Upload source A");
      const endpoint = `**/api/sessions/${workspace.sessionId}/workspace/upload*`;
      let held = false, release!: () => void; const barrier = new Promise<void>(done => { release = done; });
      await page.route(endpoint, async route => { held = true; await barrier; if (!page.isClosed()) await (fail ? route.abort("failed") : route.continue()).catch(() => {}); });
      const aFinished = page.waitForEvent(fail ? "requestfailed" : "requestfinished", request => request.url().includes(`/api/sessions/${workspace.sessionId}/workspace/upload`));
      aFinished.catch(() => {});
      try {
        const chooser = page.waitForEvent("filechooser");
        await page.getByRole("button", { name: "Upload files", exact: true }).click();
        await (await chooser).setFiles({ name: aName, mimeType: "text/csv", buffer: Buffer.from("source,value\nA,1\n") });
        await expect.poll(() => held).toBe(true);
        await page.locator(".side-session").filter({ hasText: "Upload destination B" }).click();
        await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText("Upload destination B");
        const bChooser = page.waitForEvent("filechooser");
        await page.getByRole("button", { name: "Upload files", exact: true }).click();
        await (await bChooser).setFiles({ name: bName, mimeType: "text/csv", buffer: Buffer.from("source,value\nB,2\n") });
        await expect(page.locator(".attach-card.is-uploaded")).toHaveCount(1);
        await expect(page.locator(".attach-card")).toContainText(bName);
        release(); await aFinished;
        await expect(page.locator(".attach-card.is-uploaded")).toHaveCount(1);
        await expect(page.locator(".attach-card")).toContainText(bName);
        await expect(page.locator(".attach-retry")).toHaveCount(0);
        const bFiles = await product.api(`/api/sessions/${second.id}/files`);
        expect(bFiles.every((file: any) => file.path.startsWith("b-"))).toBe(true);
        expect(bFiles.some((file: any) => file.path === bName)).toBe(true);
        const aFiles = await product.api(`/api/sessions/${workspace.sessionId}/files`);
        expect(aFiles.some((file: any) => file.path === aName)).toBe(!fail);
        if (await page.getByRole("button", { name: "Show sidebar", exact: true }).isVisible()) await page.getByRole("button", { name: "Show sidebar", exact: true }).click();
        await page.locator(".side-session").filter({ hasText: "Upload source A" }).click();
        await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText("Upload source A");
        if (!fail) {
          const bytes = await fetch(`${product.origin}/api/sessions/${workspace.sessionId}/file?path=${encodeURIComponent(aName)}`, { headers: { authorization: `Bearer ${product.token}` } });
          expect(await bytes.text()).toBe("source,value\nA,1\n");
          if (!await page.locator(".panel-group-tab").filter({ hasText: "Workspace" }).isVisible()) await page.getByRole("button", { name: "Workspace panel", exact: true }).click();
          await page.locator(".panel-group-tab").filter({ hasText: "Workspace" }).click();
          await expect(page.locator(".panel-list-row").filter({ hasText: aName })).toBeVisible();
        }
      } finally { release(); if (!page.isClosed()) await page.unroute(endpoint); }
    };
    await phase(false, "a-success.csv", "b-success.csv");
    await phase(true, "a-failed.csv", "b-after-failure.csv");
  });

  test("R2-APPC-100 duplicate basename attachment replies stay paired and retry uploads only the failed file", { annotation: { type: "case", description: "R2-APPC-100" } }, async ({ product, page, workspace }) => {
    const before = await product.api("/api/quota-settings");
    await product.api("/api/quota-settings", { ...before, uploadMaxFileBytes: 10_000 }, "PUT");
    await product.api(`/api/sessions/${workspace.sessionId}`, { title: "Duplicate upload batch" }, "PATCH");
    const original = new FormData(); original.append("files", new Blob(["existing baseline"]), "same.txt");
    expect((await fetch(`${product.origin}/api/sessions/${workspace.sessionId}/workspace/upload?conflict=rename`, { method: "POST", headers: { authorization: `Bearer ${product.token}` }, body: original })).status).toBe(201);
    await page.reload(); await page.locator(".side-session").filter({ hasText: "Duplicate upload batch" }).click();
    await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText("Duplicate upload batch");
    let held = false, release!: () => void; const barrier = new Promise<void>(done => { release = done; });
    const endpoint = `**/api/sessions/${workspace.sessionId}/workspace/upload*`;
    await page.route(endpoint, async route => { if (!held) { held = true; await barrier; } return route.continue(); });
    try {
      const first = page.waitForResponse(response => response.url().includes(`/api/sessions/${workspace.sessionId}/workspace/upload`));
      await page.locator(".composer-file-input").setInputFiles([{ name: "same.txt", mimeType: "text/plain", buffer: Buffer.from("owned small content") }, { name: "same.txt", mimeType: "text/plain", buffer: Buffer.alloc(2000, 66) }]);
      await expect.poll(() => held).toBe(true);
      // Another real client tightens the limit after local preflight. The API
      // returns one success and one per-file failure in the same wire batch.
      await product.api("/api/quota-settings", { ...before, uploadMaxFileBytes: 1000 }, "PUT"); release();
      const firstBody = await (await first).json();
      expect(firstBody.uploaded).toHaveLength(2);
      expect(firstBody.uploaded[0]).toMatchObject({ originalName: "same.txt", status: "renamed" });
      expect(firstBody.uploaded[0].path).not.toBe("same.txt");
      expect(firstBody.uploaded[1]).toMatchObject({ originalName: "same.txt", status: "failed" });
      await expect(page.locator(".attach-card").nth(0)).toHaveClass(/is-uploaded/);
      await expect(page.locator(".attach-card").nth(1)).toHaveClass(/is-failed/);
      await product.api("/api/quota-settings", { ...before, uploadMaxFileBytes: 10_000 }, "PUT");
      const retried = page.waitForResponse(response => response.url().includes(`/api/sessions/${workspace.sessionId}/workspace/upload`));
      await page.locator(".attach-card.is-failed").getByRole("button", { name: "Retry", exact: true }).click();
      const retryBody = await (await retried).json(); expect(retryBody.uploaded).toHaveLength(1);
      await expect(page.locator(".attach-card.is-uploaded")).toHaveCount(2);
      expect((await product.api(`/api/sessions/${workspace.sessionId}/files`))).toHaveLength(3);
      const small = await fetch(`${product.origin}/api/sessions/${workspace.sessionId}/file?path=${encodeURIComponent(firstBody.uploaded[0].path)}`, { headers: { authorization: `Bearer ${product.token}` } });
      const large = await fetch(`${product.origin}/api/sessions/${workspace.sessionId}/file?path=${encodeURIComponent(retryBody.uploaded[0].path)}`, { headers: { authorization: `Bearer ${product.token}` } });
      expect(await small.text()).toBe("owned small content");
      expect(Buffer.from(await large.arrayBuffer())).toEqual(Buffer.alloc(2000, 66));
    } finally { release(); if (!page.isClosed()) { await page.unroute(endpoint); } await product.api("/api/quota-settings", before, "PUT"); }
  });
});
