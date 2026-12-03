/**
 * E2E-META
 * Purpose: Verify permission group through the Desktop product flow.
 * Steps:
 *   1. Verify that matching permission cards lock as a group and the real decision JSON settles both before delayed SSE.
 * Environment: Desktop Chromium with a loopback Control API and an isolated Store. JiuwenSwarm is attached when the system fixture starts.
 * Type: mocked
 * LLM: Deterministic local model responses when a test sends a turn.
 * WebSearch: Controlled settings or permission path; no live search provider.
 * PaperSources: None.
 * MCP: Owned MCP settings, local handlers or controlled refusals.
 * OtherExternal: No external service calls required.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, app state and temporary files.
 */

import { requireValue } from "../../../test/helpers/st-assertions.js";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { test, expect } from "./system-fixture.js";

test.use({ productEnvironment: { SCIENCE_AGENT_JIUWENSWARM_TOOLS: "ours" } });

test("R2-APP-023 matching permission cards lock as a group and the real decision JSON settles both before delayed SSE", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@model:mock", "@mocked"], annotation: { type: "case", description: "R2-APP-023" } }, async ({ product, page, workspace }) => {
  const before = await product.api("/api/web/settings");
  // No retrieval is required by this permission scenario. An allowed search
  // reaches the real broker's explicit no-engine error; no public request or
  // paid service is used. The independent fetch is denied before transport.
  await product.api("/api/web/settings", { freeSearchEngines: { duckduckgo: false, bing: false, "brave-html": false }, paidSearchProviders: [], deepseekEnabled: false }, "PUT");
  await product.api(`/api/sessions/${workspace.sessionId}`, { title: "Owned grouped permissions" }, "PATCH");
  await product.api(`/api/sessions/${workspace.sessionId}`, { approvalMode: "ask_for_dangerous" }, "PATCH");
  await product.api(`/api/sessions/${workspace.sessionId}/settings`, { enabledConnectorIds: ["web"] }, "PUT");
  let issued = false, holdEvents = false, decisionHeld = false, releaseDecision!: () => void;
  const decisionBarrier = new Promise<void>(done => { releaseDecision = done; });
  const buffered: Buffer[] = []; let downstream: import("node:http").ServerResponse | undefined; let streamEnded = false;
  const server = createServer(async (request, response) => {
    response.setHeader("access-control-allow-origin", product.desktop);
    response.setHeader("access-control-allow-headers", "authorization,content-type");
    response.setHeader("access-control-allow-methods", "POST,OPTIONS");
    if (request.method === "OPTIONS") { response.writeHead(204); response.end(); return; }
    let raw = ""; for await (const chunk of request) raw += chunk;
    if (request.url === "/owned-stream") {
      const actual = await fetch(`${product.origin}/api/sessions/${workspace.sessionId}/messages`, { method: "POST", headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" }, body: raw });
      response.writeHead(actual.status, { "content-type": "text/event-stream", "cache-control": "no-cache" }); downstream = response;
      // A transparent real HTTP bridge changes delivery timing only. The
      // original bytes, order and real API decision remain authoritative.
      for await (const chunk of requireValue(actual.body, "actual.body")) { const bytes = Buffer.from(chunk); if (holdEvents) buffered.push(bytes); else response.write(bytes); }
      streamEnded = true; if (!holdEvents) { response.end(); } return;
    }
    const body = raw ? JSON.parse(raw) : {};
    if (!body.stream) { response.setHeader("content-type", "application/json"); response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "Owned non-stream answer" } }] })); return; }
    const offeredWebSearch = body.tools?.some((tool: { function?: { name: string } }) => tool.function?.name === "web_search");
    const toolCalls = !issued && offeredWebSearch ? [
      { index: 0, id: "owned-search-a", type: "function", function: { name: "web_search", arguments: JSON.stringify({ query: "Owned grouped search A" }) } },
      { index: 1, id: "owned-search-b", type: "function", function: { name: "web_search", arguments: JSON.stringify({ query: "Owned grouped search B" }) } },
      { index: 2, id: "owned-fetch-c", type: "function", function: { name: "web_fetch", arguments: JSON.stringify({ url: "https://example.com/owned-denied-fetch" }) } },
    ] : undefined;
    if (toolCalls) issued = true;
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({ id: randomUUID(), choices: [{ index: 0, delta: { role: "assistant", ...(toolCalls ? { tool_calls: toolCalls } : { content: "Owned permission decisions finished." }) }, finish_reason: toolCalls ? "tool_calls" : "stop" }] })}\n\n`); response.end("data: [DONE]\n\n");
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done)); const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const model = await product.api("/api/models", { name: "Owned concurrent permissions", model: "owned-permissions", apiToken: "owned-key", apiVariant: "openai", baseUrl: `${origin}/v1` });
  await product.api(`/api/sessions/${workspace.sessionId}`, { modelId: model.id }, "PATCH");
  let decisions = 0;
  await page.route(`${origin}/**`, route => route.continue());
  await page.route(`**/api/sessions/${workspace.sessionId}/messages`, route => route.fulfill({ status: 307, headers: { location: `${origin}/owned-stream`, "access-control-allow-origin": product.desktop } }));
  await page.route("**/api/permission-requests/*/decision", async route => {
    decisions++;
    if (route.request().postDataJSON().decision === "allow_matching") { decisionHeld = true; await decisionBarrier; }
    await route.continue();
  });
  try {
    await page.reload(); await page.locator(".side-session").filter({ hasText: "Owned grouped permissions" }).click();
    await page.locator(".composer textarea").fill("Exercise the three owned permission prompts"); await page.getByRole("button", { name: "Send", exact: true }).click();
    const cards = page.locator(".permission-card"); await expect(cards).toHaveCount(3);
    const requests = await product.api(`/api/permission-requests?sessionId=${workspace.sessionId}`);
    expect(requests.filter((row: any) => row.state === "pending" && row.resource === "web:search")).toHaveLength(2);
    const first = cards.filter({ hasText: "Owned grouped search A" }), sibling = cards.filter({ hasText: "Owned grouped search B" }), different = cards.filter({ hasText: "example.com" });
    holdEvents = true;
    await first.getByRole("button", { name: "Allow this kind", exact: true }).click(); await expect.poll(() => decisionHeld).toBe(true);
    for (const card of [first, sibling]) for (const button of await card.getByRole("button").all()) await expect(button).toBeDisabled();
    for (const button of await different.getByRole("button").all()) await expect(button).toBeEnabled();
    const box = await sibling.getByRole("button", { name: "Allow this kind", exact: true }).boundingBox(); expect(box).not.toBeNull(); await page.mouse.click(requireValue(box, "box").x + requireValue(box, "box").width / 2, requireValue(box, "box").y + requireValue(box, "box").height / 2); expect(decisions).toBe(1);
    releaseDecision(); await expect(first).toHaveCount(0); await expect(sibling).toHaveCount(0); await expect(different).toBeVisible();
    expect(decisions).toBe(1); await expect.poll(() => buffered.length).toBeGreaterThan(0);
    const settled = await product.api(`/api/permission-requests?sessionId=${workspace.sessionId}`);
    expect(settled.filter((row: any) => row.resource === "web:search").map((row: any) => row.state)).toEqual(["allowed", "allowed"]);
    await different.getByRole("button", { name: "Deny", exact: true }).click(); await expect(different).toHaveCount(0); expect(decisions).toBe(2);
    holdEvents = false; for (const bytes of buffered.splice(0)) { requireValue(downstream, "downstream").write(bytes); } if (streamEnded) { requireValue(downstream, "downstream").end(); }
    await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
    await expect(cards).toHaveCount(0); await page.reload(); await page.locator(".side-session").filter({ hasText: "Owned grouped permissions" }).click(); await expect(cards).toHaveCount(0);
  } finally {
    releaseDecision(); holdEvents = false; for (const bytes of buffered.splice(0)) { downstream?.write(bytes); } if (streamEnded) { downstream?.end(); }
    await product.api(`/api/sessions/${workspace.sessionId}/runs/current/cancel`, {}, "POST");
    await product.api("/api/web/settings", { freeSearchEngines: before.freeSearchEngines, paidSearchProviders: before.paidSearchProviders, deepseekEnabled: before.deepseekEnabled, fetchProvider: before.fetchProvider }, "PUT");
    await page.unroute("**/api/permission-requests/*/decision"); server.closeAllConnections(); await new Promise<void>(done => server.close(() => done()));
  }
});
