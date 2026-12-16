/**
 * E2E-META
 * Purpose: Verify runner files through the Desktop product flow.
 * Steps:
 *   1. Verify that actual rewrites refresh only changed open files and late reads cannot reopen a closed tab.
 * Environment: Desktop Chromium with a loopback Control API and an isolated Store. The local Runner requires Linux and Bubblewrap. JiuwenSwarm is attached when the system fixture starts.
 * Type: mocked
 * LLM: Deterministic local model responses when a test sends a turn.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: No external service calls required.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, app state and temporary files.
 */

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test, expect } from "./system-fixture.js";

test.use({ productEnvironment: { ROUND2_REAL_RUNNER: "1" } });

test.describe("Round2 Desktop live files from actual Runner writes", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"] }, () => {
  // Catches rereading every open file, replacing useful text on a read failure,
  // failing to refresh a changed file, and resurrecting a closed document.
  test("R2-APPC-074 actual rewrites refresh only changed open files and late reads cannot reopen a closed tab", { annotation: { type: "case", description: "R2-APPC-074" } }, async ({ product, page, workspace }) => {
    await page.setViewportSize({ width: 1920, height: 1100 });
    await product.api(`/api/sessions/${workspace.sessionId}`, { title: "Runner live document" }, "PATCH");
    await product.api(`/api/sessions/${workspace.sessionId}`, { approvalMode: "always_allow" }, "PATCH");
    const form = new FormData();
    form.append("files", new Blob(["unchanged owned text"]), "steady.txt");
    form.append("files", new Blob(["original owned text"]), "changed.txt");
    expect((await fetch(`${product.origin}/api/sessions/${workspace.sessionId}/workspace/upload?conflict=rename`, { method: "POST", headers: { authorization: `Bearer ${product.token}` }, body: form })).status).toBe(201);
    await page.reload(); await page.locator(".side-session").filter({ hasText: "Runner live document" }).click();
    await expect(page.locator(".task-head-title")).toHaveText("Runner live document");
    if (!await page.locator(".panel-group-tab").filter({ hasText: "Workspace" }).isVisible()) await page.getByRole("button", { name: "Workspace panel", exact: true }).click();
    await page.locator(".panel-group-tab").filter({ hasText: "Workspace" }).click();
    for (const name of ["steady.txt", "changed.txt"]) {
      await page.locator(".panel-list-row").filter({ hasText: name }).click();
      await expect(page.locator(".doc-tab.is-active")).toContainText(name);
    }
    await expect(page.locator(".tab-content-source")).toHaveText("original owned text");
    const reads: string[] = [];
    page.on("request", request => { const url = new URL(request.url()); if (url.pathname === `/api/sessions/${workspace.sessionId}/file`) reads.push(url.searchParams.get("path")!); });
    const endpoint = `**/api/sessions/${workspace.sessionId}/file?*`;
    let phase = "fail", held = false, release!: () => void;
    const barrier = new Promise<void>(done => { release = done; });
    await page.route(endpoint, async route => {
      if (new URL(route.request().url()).searchParams.get("path") !== "changed.txt") return route.continue();
      if (phase === "fail") return route.abort("failed");
      if (phase === "hold") { held = true; await barrier; }
      return route.continue().catch(() => {});
    });
    const rewrite = async (content: string) => {
      const before = (await product.api(`/api/sessions/${workspace.sessionId}/runs`)).length;
      product.protocol.toolCalls.push({ name: "run_shell", arguments: { command: `printf '%s' '${content}' > changed.txt` } });
      await page.locator(".composer textarea").fill(`Rewrite the owned open document with ${content}`);
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await expect.poll(async () => { const runs = await product.api(`/api/sessions/${workspace.sessionId}/runs`); return runs.length === before + 1 && runs.at(-1)?.status === "completed"; }).toBe(true);
      expect(await readFile(resolve(product.data, "projects", workspace.id, "sessions", workspace.sessionId, "workspace", "changed.txt"), "utf8")).toBe(content);
      await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
    };
    try {
      await rewrite("first actual rewrite is longer");
      await expect.poll(() => reads.filter(path => path === "changed.txt").length).toBeGreaterThan(0);
      await expect(page.locator(".tab-content-source")).toHaveText("original owned text");
      expect(reads).not.toContain("steady.txt");
      const beforeSecond = reads.length; phase = "pass";
      await rewrite("second actual rewrite updates this same document successfully");
      await expect(page.locator(".tab-content-source")).toHaveText("second actual rewrite updates this same document successfully");
      await expect(page.locator(".doc-tab").filter({ hasText: "changed.txt" })).toHaveCount(1);
      expect(reads.length).toBeGreaterThan(beforeSecond); expect(reads).not.toContain("steady.txt");
      phase = "hold";
      await rewrite("third actual rewrite waits until its tab is closed before the read lands");
      await expect.poll(() => held).toBe(true);
      await page.locator(".doc-tab.is-active").getByRole("button", { name: "Close tab", exact: true }).click();
      await expect(page.locator(".doc-tab").filter({ hasText: "changed.txt" })).toHaveCount(0);
      const finished = page.waitForEvent("requestfinished", request => new URL(request.url()).pathname.endsWith("/file") && new URL(request.url()).searchParams.get("path") === "changed.txt");
      release(); await finished;
      await expect(page.locator(".doc-tab").filter({ hasText: "changed.txt" })).toHaveCount(0);
      await expect(page.locator(".tab-content-source")).toHaveText("unchanged owned text");
      expect(reads).not.toContain("steady.txt");
    } finally { release(); await page.unroute(endpoint); await product.api(`/api/sessions/${workspace.sessionId}/runs/current/cancel`, {}, "POST"); }
  });
});
