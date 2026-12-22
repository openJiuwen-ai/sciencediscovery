/**
 * E2E-META
 * Purpose: Verify permission replay through the Desktop product flow.
 * Steps:
 *   1. Verify that authoritative permission catalog removes a migrated terminal residual card while a pending negative control stays disabled.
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

test("R2-APP-022 authoritative permission catalog removes a migrated terminal residual card while a pending negative control stays disabled", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"], annotation: [{ type: "case", description: "R2-APP-022" }, { type: "boundary_fixture", description: "Offline production SessionStore migration adds legacy required-only permission histories to actual completed Desktop turns. The catalog records allow_once for one and retains pending for the other; no API responses or renderer state are synthesized." }], timeout: 300_000 }, async ({ product, page, workspace }) => {
  await product.api(`/api/sessions/${workspace.sessionId}`, { title: "Allowed residual history" }, "PATCH");
  await product.api(`/api/sessions/${workspace.sessionId}`, { approvalMode: "ask_for_dangerous" }, "PATCH");
  const negative = await product.api(`/api/projects/${workspace.id}/sessions`, { title: "Pending residual history", approvalMode: "ask_for_dangerous" });
  await page.reload();
  for (const [id, title] of [[workspace.sessionId, "Allowed residual history"], [negative.id, "Pending residual history"]]) {
    const activeRow = page.locator(".side-row.is-active .side-session-name");
    const activeTitle = (await activeRow.count()) > 0 ? await activeRow.first().textContent() : null;
    if (activeTitle?.trim() !== title) {
      const loaded = page.waitForResponse(
        (response) =>
          response.request().method() === "GET" &&
          new URL(response.url()).pathname === `/api/sessions/${encodeURIComponent(id)}` &&
          response.ok(),
      );
      await page.locator(".side-session").filter({ hasText: title }).click();
      await loaded;
    }
    await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText(title);
    const prompt = `Create an actual completed turn for ${title}`;
    const composer = page.locator(".composer textarea");
    await composer.fill(prompt);
    await expect(composer).toHaveValue(prompt);
    const send = page.getByRole("button", { name: "Send", exact: true });
    await expect(send).toBeEnabled();
    await send.click();
    await expect.poll(async () => (await product.api(`/api/sessions/${id}/runs`)).at(-1)?.status).toBe("completed");
    await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
  }
  await product.migrateOfflineStore(`
    for (const [sessionId, allowed] of ${JSON.stringify([[workspace.sessionId, true], [negative.id, false]])}) {
      const run = (await store.listSessionRuns(sessionId)).at(-1);
      const permission = await store.requestPermission(sessionId, "artifact_download", "artifact:owned-replay-" + sessionId, "Owned migrated residual artifact download", { executionId: run.id, toolCallId: "owned-residual-" + sessionId });
      if (permission.allowed) throw new Error("Migration requires an actual pending request");
      await store.appendSessionRunEvent(sessionId, run.id, { type: "permission.required", request: permission.request });
      if (allowed) await store.decidePermissionRequest(permission.request.id, "allow_once");
      await store.appendSessionRunEvent(sessionId, run.id, { type: "run.status", run, status: "completed" });
    }
  `);
  const allowed = (await product.api(`/api/permission-requests?sessionId=${workspace.sessionId}`)).find((entry: any) => entry.summary === "Owned migrated residual artifact download");
  const pending = (await product.api(`/api/permission-requests?sessionId=${negative.id}`)).find((entry: any) => entry.summary === "Owned migrated residual artifact download");
  expect(allowed.state).toBe("allowed"); expect(pending.state).toBe("pending");
  for (const id of [workspace.sessionId, negative.id]) {
    const run = (await product.api(`/api/sessions/${id}/runs`)).at(-1);
    const records = await product.api(`/api/sessions/${id}/runs/${run.id}/events?after=0`);
    expect(records.some((record: any) => record.event.type === "permission.required")).toBe(true);
    expect(records.some((record: any) => record.event.type === "permission.resolved")).toBe(false);
    expect(run.status).toBe("completed");
  }
  let decisions = 0; page.on("request", request => { if (request.method() === "POST" && request.url().includes("/permission-requests/")) decisions++; });
  const check = async (title: string, visible: boolean) => {
    await page.locator(".side-session").filter({ hasText: title }).click(); await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText(title);
    await expect(page.locator(".permission-card")).toHaveCount(visible ? 1 : 0);
    if (visible) for (const button of await page.locator(".permission-card").getByRole("button").all()) await expect(button).toBeDisabled();
    await expect(page.locator(".message.assistant").filter({ hasNotText: "Owned existing conversation history." })).toContainText("Owned final answer.");
  };
  await page.reload();
  await check("Allowed residual history", false);
  await page.reload(); await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText("Allowed residual history"); await expect(page.locator(".permission-card")).toHaveCount(0);
  await check("Pending residual history", true);
  await page.reload(); await check("Pending residual history", true);
  for (const button of await page.locator(".permission-card").getByRole("button").all()) await expect(button).toBeDisabled();
  expect(decisions).toBe(0);
});
