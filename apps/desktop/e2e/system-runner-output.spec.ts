/**
 * E2E-META
 * Purpose: Verify runner output through the Desktop product flow.
 * Steps:
 *   1. Verify that reopening an actual running command lazily reads persisted partial output and caches unchanged status.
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

import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test, expect } from "./system-fixture.js";

test.use({ productEnvironment: { ROUND2_REAL_RUNNER: "1" } });

test.describe("Round2 Desktop actual Runner output lifecycle", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"] }, () => {
  test("R2-APPC-077 reopening an actual running command lazily reads persisted partial output and caches unchanged status", { annotation: { type: "case", description: "R2-APPC-077" } }, async ({ product, page, workspace }) => {
    await product.api(`/api/sessions/${workspace.sessionId}`, { title: "Runner output source" }, "PATCH");
    await product.api(`/api/sessions/${workspace.sessionId}`, { approvalMode: "always_allow" }, "PATCH");
    await product.api(`/api/projects/${workspace.id}/sessions`, { title: "Runner output other" });
    await page.reload(); await page.locator(".side-session").filter({ hasText: "Runner output source" }).click();
    await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText("Runner output source");
    const openFold = async () => {
      const fold = page.locator(".run-fold"); await expect(fold).toHaveCount(1);
      if (await fold.getAttribute("open") === null) await fold.locator(":scope > summary").click();
    };
    const releaseCommand = async () => {
      // This is an owned process barrier, not product input: uploads correctly
      // wait for the running command's workspace mutation lock.
      await writeFile(resolve(product.data, "projects", workspace.id, "sessions", workspace.sessionId, "workspace", "release-output.txt"), "release");
    };
    product.protocol.toolCalls.push({ name: "run_shell", arguments: { command: "printf 'owned-partial-output\\n'; while ! test -f release-output.txt; do sleep 0.1; done; printf 'owned-final-output\\n'", wait_ms: 30000 } });
    try {
      await page.locator(".composer textarea").fill("Run the owned command and wait for its release file");
      await page.getByRole("button", { name: "Send", exact: true }).click();
      const runsPath = `/api/sessions/${workspace.sessionId}/runs`;
      await expect.poll(async () => (await product.api(runsPath)).length, { message: "the Runner turn is recorded" }).toBe(1);
      const run = (await product.api(runsPath))[0];
      const eventsPath = `${runsPath}/${run.id}/events?after=0`;
      await expect.poll(async () => (await product.api(eventsPath)).map((record: any) => record.event.type),
        { message: "the recorded run starts the real Runner tool" }).toContain("tool.started");
      await expect(page.locator(".tool-card.is-running")).toHaveCount(1);
      const events = await product.api(eventsPath);
      const trace = events.find((record: any) => record.event.type === "tool.started").event.trace;
      expect(trace.outputStream).toBe(`tool-${trace.id}`);
      const outputPath = `/api/sessions/${workspace.sessionId}/runs/${run.id}/streams/tool-${trace.id}/events?after=0`;
      await expect.poll(async () => JSON.stringify(await product.api(outputPath))).toContain("owned-partial-output");
      await page.locator(".side-session").filter({ hasText: "Runner output other" }).click();
      await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText("Runner output other");
      await page.locator(".side-session").filter({ hasText: "Runner output source" }).click();
      await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText("Runner output source");
      const reads: string[] = [];
      page.on("request", request => { if (request.url().includes(`/streams/tool-${trace.id}/events`)) reads.push(request.url()); });
      await openFold();
      const card = page.locator(".tool-card.is-running");
      await card.locator("summary").click();
      const result = card.locator('.tool-io-block[data-section-id="result"]');
      await expect(result).toHaveCount(1);
      await expect(result).toContainText("owned-partial-output");
      expect(reads).toHaveLength(1);
      await card.locator("summary").click(); await card.locator("summary").click();
      await expect(result).toContainText("owned-partial-output"); expect(reads).toHaveLength(1);
      await releaseCommand();
      const finalOutput = page.locator('.tool-card.is-completed .tool-io-block[data-section-id="stdout"]');
      await expect(finalOutput).toHaveCount(1);
      await expect(finalOutput).toContainText("owned-final-output");
      expect(reads).toHaveLength(2);
      await expect.poll(async () => (await product.api(`/api/sessions/${workspace.sessionId}/runs`)).at(-1)?.status).toBe("completed");
      // A real transport read failure is cached for this unchanged status.
      await page.reload();
      await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText("Runner output source");
      const endpoint = `**/api/sessions/${workspace.sessionId}/runs/${run.id}/streams/tool-${trace.id}/events*`;
      await page.route(endpoint, route => route.abort("failed"));
      reads.length = 0;
      await openFold();
      const completed = page.locator(".tool-card.is-completed");
      await completed.locator("summary").click();
      await expect(completed).toContainText("The result is temporarily unavailable.");
      expect(reads).toHaveLength(1);
      await page.unroute(endpoint);
      await completed.locator("summary").click(); await completed.locator("summary").click();
      await expect(completed).toContainText("The result is temporarily unavailable."); expect(reads).toHaveLength(1);
      // A held old result cannot fill the different tool in the new session.
      await page.locator(".side-session").filter({ hasText: "Runner output other" }).click();
      await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText("Runner output other");
      await page.locator(".side-session").filter({ hasText: "Runner output source" }).click();
      await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText("Runner output source");
      await openFold();
      let held = false, releaseRead!: () => void;
      const barrier = new Promise<void>(done => { releaseRead = done; });
      await page.route(endpoint, async route => { held = true; await barrier; await route.continue().catch(() => {}); });
      try {
        await page.locator(".tool-card.is-completed summary").click(); await expect.poll(() => held).toBe(true);
        await page.locator(".side-session").filter({ hasText: "Runner output other" }).click();
        await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText("Runner output other");
        const otherId = (await product.api(`/api/projects/${workspace.id}/sessions`)).find((session: any) => session.title === "Runner output other").id;
        await product.api(`/api/sessions/${otherId}`, { approvalMode: "always_allow" }, "PATCH");
        product.protocol.toolCalls.push({ name: "run_shell", arguments: { command: "printf 'different-tool-owned-output'" } });
        await page.locator(".composer textarea").fill("Read only the different command output");
        await page.getByRole("button", { name: "Send", exact: true }).click();
        await expect.poll(async () => (await product.api(`/api/sessions/${otherId}/runs`)).at(-1)?.status).toBe("completed");
        await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
        await expect(page.locator(".message.assistant").filter({ hasNotText: "Owned existing conversation history." })).toContainText("Owned final answer.");
        const current = page.locator(".tool-card.is-completed"); await expect(current).toHaveCount(1);
        await openFold();
        await current.locator("summary").click();
        const currentOutput = current.locator('.tool-io-block[data-section-id="stdout"]');
        await expect(currentOutput).toHaveCount(1);
        await expect(currentOutput).toContainText("different-tool-owned-output");
        const finished = page.waitForEvent("requestfinished", request => request.url().includes(`/streams/tool-${trace.id}/events`));
        releaseRead(); await finished;
        await expect(current).toContainText("different-tool-owned-output");
        await expect(current).not.toContainText("owned-partial-output"); await expect(current).not.toContainText("owned-final-output");
        await expect.poll(async () => (await product.api(`/api/sessions/${otherId}/runs`)).at(-1)?.status).toBe("completed");
      } finally { releaseRead(); await page.unroute(endpoint); }
    } finally {
      await releaseCommand();
      await product.api(`/api/sessions/${workspace.sessionId}/runs/current/cancel`, {}, "POST");
      await expect.poll(async () => (await product.api(`/api/sessions/${workspace.sessionId}/runs`)).some((run: any) => ["queued", "running"].includes(run.status))).toBe(false);
    }
  });
});
