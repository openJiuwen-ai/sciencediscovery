/**
 * E2E-META
 * Purpose: Verify interrupted through the Desktop product flow.
 * Steps:
 *   1. Verify that an offline migrated interrupted run retains its actual partial answer and tool record through reopen reload and a new turn.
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

test("R2-APPC-107 an offline migrated interrupted run retains its actual partial answer and tool record through reopen reload and a new turn", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"], annotation: [{ type: "case", description: "R2-APPC-107" }, { type: "boundary_fixture", description: "Actual Desktop creates a run with partial answer and completed tool; while the API is stopped, the production SessionStore migrates this historical run to interrupted without error and appends its real status record. No product API responses are rewritten." }], timeout: 300_000 }, async ({ product, page, workspace }) => {
  await product.api(`/api/sessions/${workspace.sessionId}`, { title: "Owned interrupted history" }, "PATCH");
  await product.api(`/api/projects/${workspace.id}/sessions`, { title: "Interrupted temporary view" });
  const form = new FormData(); form.append("files", new Blob(['{"owned":"interrupted tool evidence"}'], { type: "application/json" }), "interrupted.json");
  expect((await fetch(`${product.origin}/api/sessions/${workspace.sessionId}/workspace/upload?conflict=rename`, { method: "POST", headers: { authorization: `Bearer ${product.token}` }, body: form })).status).toBe(201);
  await page.reload(); await page.locator(".side-session").filter({ hasText: "Owned interrupted history" }).click();
  await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText("Owned interrupted history");
  product.protocol.toolCalls.push({ name: "declare_artifact", arguments: { path: "interrupted.json", force_new_version: true } }); product.protocol.hold = true;
  try {
    await page.locator(".composer textarea").fill("Keep this partial answer and its actual tool before interruption");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.locator(".message.assistant").filter({ hasNotText: "Owned existing conversation history." })).toContainText("Owned partial answer.");
    await expect(page.locator(".tool-card.is-completed")).toHaveCount(1);
    const run = (await product.api(`/api/sessions/${workspace.sessionId}/runs`)).at(-1);
    const before = await product.api(`/api/sessions/${workspace.sessionId}/runs/${run.id}/events?after=0`);
    const tool = before.find((record: any) => record.event.type === "tool.completed"
      && record.event.trace?.name === "declare_artifact").event.trace;
    // Stop the active turn cleanly before shutting down the API; otherwise aborting
    // the held Hyperbot model stream emits run.failed during teardown, which makes
    // replay render the error card instead of the migrated interrupted divider.
    await product.api(`/api/sessions/${workspace.sessionId}/runs/current/cancel`, {}, "POST");
    product.protocol.release();
    await expect.poll(async () => (await product.api(`/api/sessions/${workspace.sessionId}/runs`)).find((entry: any) => entry.id === run.id)?.status).toBe("cancelled");
    await product.migrateOfflineStore(`const run = await store.updateSessionRunStatus(${JSON.stringify(workspace.sessionId)}, ${JSON.stringify(run.id)}, "interrupted", { error: undefined, blockedReason: undefined, finishedAt: new Date().toISOString() }); await store.appendSessionRunEvent(${JSON.stringify(workspace.sessionId)}, run.id, { type: "run.status", run, status: "interrupted" });`);
    const stored = (await product.api(`/api/sessions/${workspace.sessionId}/runs`)).find((entry: any) => entry.id === run.id);
    expect(stored.status).toBe("interrupted"); expect(stored.error).toBeUndefined();
    await page.reload(); await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText("Owned interrupted history");
    const check = async () => {
      await expect(page.locator(".status-divider").filter({ hasText: "Interrupted" })).toHaveCount(1);
      await expect(page.locator(".message.assistant").filter({ hasNotText: "Owned existing conversation history." }).filter({ hasText: "Owned partial answer." })).toHaveCount(1);
      await expect(page.locator(".tool-card.is-completed")).toHaveCount(1);
      await expect(page.locator(".composer textarea")).toBeEditable();
      await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
      const records = await product.api(`/api/sessions/${workspace.sessionId}/runs/${run.id}/events?after=0`);
      expect(records.filter((record: any) => record.event.type === "tool.completed" && record.event.trace.id === tool.id)).toHaveLength(1);
    };
    await check();
    await page.locator(".side-session").filter({ hasText: "Interrupted temporary view" }).click();
    await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText("Interrupted temporary view");
    await page.locator(".side-session").filter({ hasText: "Owned interrupted history" }).click();
    await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText("Owned interrupted history"); await check();
    await page.locator(".composer textarea").fill("Start a new independent turn after interruption"); await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect.poll(async () => (await product.api(`/api/sessions/${workspace.sessionId}/runs`)).at(-1)?.status).toBe("completed");
    await expect(page.locator(".status-divider").filter({ hasText: "Interrupted" })).toHaveCount(1);
    await expect(page.locator(".message.assistant").filter({ hasNotText: "Owned existing conversation history." }).filter({ hasText: "Owned final answer." })).toHaveCount(1);
    await expect(page.locator(".tool-card.is-completed")).toHaveCount(1);
    expect((await product.api(`/api/sessions/${workspace.sessionId}/runs`)).find((entry: any) => entry.id === run.id).status).toBe("interrupted");
    await page.reload(); await expect(page.locator(".status-divider").filter({ hasText: "Interrupted" })).toHaveCount(1);
    await expect(page.locator(".message.assistant").filter({ hasNotText: "Owned existing conversation history." }).filter({ hasText: "Owned final answer." })).toHaveCount(1);
  } finally { product.protocol.release(); await product.api(`/api/sessions/${workspace.sessionId}/runs/current/cancel`, {}, "POST"); }
});
