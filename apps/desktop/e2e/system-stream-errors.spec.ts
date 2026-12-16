/**
 * E2E-META
 * Purpose: Verify stream errors through the Desktop product flow.
 * Steps:
 *   1. Verify that malformed real SSE transport frames are skipped once and terminal persisted prose repairs a missing middle delta before copy or reload.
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

test("R2-APP-021 malformed real SSE transport frames are skipped once and terminal persisted prose repairs a missing middle delta before copy or reload", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"], annotation: [{ type: "case", description: "R2-APP-021" }, { type: "boundary_fixture", description: "Transport faults only: insert malformed frames and optionally remove one delta from the exact real production SSE response" }] }, async ({ page, product, workspace }) => {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: product.desktop });
  const phase = async (sessionId: string, title: string, dropFinalDelta: boolean) => {
    await product.api(`/api/sessions/${sessionId}`, { title }, "PATCH");
    await page.reload(); await page.locator(".side-session").filter({ hasText: title }).click();
    await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText(title);
    await page.evaluate(() => {
      const seen = new WeakSet<Element>(); (window as any).round2Toasts = [];
      new MutationObserver(() => document.querySelectorAll(".toast-info").forEach(node => { if (!seen.has(node)) { seen.add(node); (window as any).round2Toasts.push(node.textContent); } })).observe(document.body, { childList: true, subtree: true });
    });
    const endpoint = `**/api/sessions/${sessionId}/messages`;
    let releaseReplay!: () => void; const replayBarrier = new Promise<void>(done => { releaseReplay = done; });
    const replayEndpoint = `**/api/sessions/${sessionId}/runs/*/events*`;
    if (dropFinalDelta) await page.route(replayEndpoint, async route => { await replayBarrier; await route.continue().catch(() => {}); });
    let removed = 0, keptPartial = 0, changed = false;
    await page.route(endpoint, async route => {
      if (route.request().method() !== "POST") return route.continue();
      const actual = await route.fetch(); const body = await actual.text();
      await test.info().attach(`real-sse-${title}`, { body, contentType: "text/plain" });
      const frames = body.split("\n\n").filter(frame => {
        if (!dropFinalDelta) return true;
        const line = frame.split("\n").find(line => line.startsWith("data:"));
        if (!line) return true;
        const event = JSON.parse(line.slice(5));
        if (event.type === "assistant.delta" && String(event.delta).includes("Owned final answer.")) { removed++; return false; }
        if (event.type === "assistant.delta" && String(event.delta).includes("Owned partial answer.")) keptPartial++;
        return true;
      });
      changed = true;
      const malformed = dropFinalDelta ? "data: {owned-malformed\n\n" : "data: {owned-malformed\n\ndata: invalid-owned-json\n\n";
      await route.fulfill({ response: actual, body: malformed + frames.join("\n\n") });
    });
    try {
      product.protocol.hold = dropFinalDelta;
      await page.locator(".composer textarea").fill(`Owned transport fault ${title}`);
      await page.getByRole("button", { name: "Send", exact: true }).click();
      if (dropFinalDelta) {
        await expect.poll(async () => {
          const run = (await product.api(`/api/sessions/${sessionId}/runs`)).at(-1);
          if (!run) return false;
          const events = await product.api(`/api/sessions/${sessionId}/runs/${run.id}/events?after=0`);
          return events.some((record: any) => record.event?.type === "assistant.delta" && record.event.delta.includes("Owned partial answer."));
        }).toBe(true);
        product.protocol.release();
      }
      await expect.poll(() => changed).toBe(true);
      await expect.poll(async () => (await product.api(`/api/sessions/${sessionId}/runs`)).at(-1)?.status).toBe("completed");
      const detail = await product.api(`/api/sessions/${sessionId}`);
      const answer = detail.messages.filter((message: any) => message.role === "assistant").at(-1).content;
      expect(answer).toBe("Owned partial answer. Owned final answer.");
      expect(removed).toBe(dropFinalDelta ? 1 : 0);
      if (dropFinalDelta) expect(keptPartial).toBe(1);
      await expect(page.locator(".message.assistant").filter({ hasNotText: "Owned existing conversation history." })).toContainText(answer);
      await expect(page.locator(".message.assistant").filter({ hasNotText: "Owned existing conversation history." }).filter({ hasText: "Owned final answer." })).toHaveCount(1);
      await page.getByRole("button", { name: "Copy answer", exact: true }).last().click();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(answer);
      const notices = await page.evaluate(() => (window as any).round2Toasts);
      expect(notices.filter((text: string) => text.includes(`Skipped ${dropFinalDelta ? 1 : 2} update`))).toHaveLength(1);
      await expect(page.locator(".messages")).not.toContainText("owned-malformed");
      await page.unroute(endpoint);
      releaseReplay(); await page.unroute(replayEndpoint);
      await page.reload(); await expect(page.locator(".message.assistant").filter({ hasNotText: "Owned existing conversation history." })).toContainText(answer);
      await expect(page.locator(".message.assistant").filter({ hasNotText: "Owned existing conversation history." }).filter({ hasText: "Owned final answer." })).toHaveCount(1);
    } finally { product.protocol.release(); releaseReplay(); await page.unroute(endpoint); await page.unroute(replayEndpoint); }
  };
  await phase(workspace.sessionId, "Two bad frames", false);
  const second = await product.api(`/api/projects/${workspace.id}/sessions`, { title: "Persisted completion repairs prose" });
  await phase(second.id, "Persisted completion repairs prose", true);
});
