/**
 * E2E-META
 * Purpose: Verify permission group through the Desktop product flow.
 * Steps:
 *   1. Verify that matching permission cards lock as a group and the real decision JSON settles both before delayed SSE.
 * Environment: Desktop Chromium with a loopback Control API and an isolated Store. JiuwenSwarm is attached when the system fixture starts.
 * Type: mocked
 * LLM: Deterministic local model responses when a test sends a turn.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: Owned loopback MCP probe tools; no public transport.
 * OtherExternal: No external service calls required.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, app state and temporary files.
 */

import { replyWithDiscovery } from "../../../test/helpers/tool-discovery.mjs";
import { requireValue } from "../../../test/helpers/st-assertions.js";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { test, expect } from "./system-fixture.js";

test.use({ productEnvironment: { SCIENCE_AGENT_JIUWENSWARM_TOOLS: "jiuwenswarm" } });

test("R2-APP-023 matching permission cards lock as a group and the real decision JSON settles both before delayed SSE", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked", "@swarm:required"], annotation: { type: "case", description: "R2-APP-023" } }, async ({ product, page, workspace }) => {
  // Public web reads are Auto-approved. Owned third-party MCP tools retain
  // the consent boundary this scenario needs, without public network traffic.
  const executed: string[] = [];
  await product.api(`/api/sessions/${workspace.sessionId}`, { title: "Owned grouped permissions" }, "PATCH");
  await product.api(`/api/sessions/${workspace.sessionId}`, { approvalMode: "ask_for_dangerous" }, "PATCH");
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
    if (request.url === "/mcp") {
      if (body.id === undefined) { response.writeHead(202).end(); return; }
      const tools = ["grouped_probe", "independent_probe"].map(name => ({ name, description: "Owned permission probe", inputSchema: { type: "object", properties: { label: { type: "string" } }, required: ["label"] } }));
      const result = body.method === "initialize"
        ? { protocolVersion: body.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "owned-permissions", version: "1" } }
        : body.method === "tools/list" ? { tools }
        : body.method === "tools/call" ? (executed.push(body.params.arguments.label), { content: [{ type: "text", text: "Owned probe completed" }] }) : {};
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
      return;
    }
    if (!body.stream) { response.setHeader("content-type", "application/json"); response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "Owned non-stream answer" } }] })); return; }
    const names: string[] = body.tools?.map((tool: { function?: { name: string } }) => tool.function?.name) ?? [];
    const grouped = names.find(name => /__grouped_probe(?:_[a-f0-9]+)?$/.test(name));
    const independent = names.find(name => /__independent_probe(?:_[a-f0-9]+)?$/.test(name));
    if (!issued && (!grouped || !independent)) {
      const probes = body.messages.filter((message: { role: string }) => message.role === "system")
        .flatMap((message: { content: string }) => message.content.match(/mcp__[\w-]+__(?:grouped|independent)_probe(?:_[a-f0-9]+)?\b/g) ?? []);
      if (replyWithDiscovery(body, probes, response)) return;
      response.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: `Owned MCP probes were not offered: ${JSON.stringify(names)}` } }));
      return;
    }
    const toolCalls = !issued && grouped && independent ? [
      { index: 0, id: "owned-group-a", type: "function", function: { name: grouped, arguments: JSON.stringify({ label: "Owned grouped probe A" }) } },
      { index: 1, id: "owned-group-b", type: "function", function: { name: grouped, arguments: JSON.stringify({ label: "Owned grouped probe B" }) } },
      { index: 2, id: "owned-independent-c", type: "function", function: { name: independent, arguments: JSON.stringify({ label: "Owned independent probe C" }) } },
    ] : undefined;
    if (toolCalls) issued = true;
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({ id: randomUUID(), choices: [{ index: 0, delta: { role: "assistant", ...(toolCalls ? { tool_calls: toolCalls } : { content: "Owned permission decisions finished." }) }, finish_reason: toolCalls ? "tool_calls" : "stop" }] })}\n\n`); response.end("data: [DONE]\n\n");
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done)); const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const source = await product.api("/api/mcp/servers", { name: "Owned grouped permission tools", url: `${origin}/mcp`, transport: "http", enabled: true, timeoutSeconds: 5 });
  expect((await product.api(`/api/mcp/servers/${source.id}/test`, {})).status).toBe("ready");
  await product.api(`/api/sessions/${workspace.sessionId}/settings`, { enabledConnectorIds: [source.sourceId] }, "PUT");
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
    await expect.poll(async () => {
      const requests = await product.api(`/api/permission-requests?sessionId=${workspace.sessionId}`);
      return requests.filter((row: any) => row.state === "pending" && /__grouped_probe(?:_[a-f0-9]+)?$/.test(row.resource)).length;
    }, { message: "the API records both pending grouped permissions" }).toBe(2);
    const cards = page.locator(".permission-card"); await expect(cards).toHaveCount(3);
    const first = cards.filter({ hasText: "Owned grouped probe A" }), sibling = cards.filter({ hasText: "Owned grouped probe B" }), different = cards.filter({ hasText: "Owned independent probe C" });
    holdEvents = true;
    await first.getByRole("button", { name: "Allow this kind", exact: true }).click(); await expect.poll(() => decisionHeld).toBe(true);
    for (const card of [first, sibling]) for (const button of await card.getByRole("button").all()) await expect(button).toBeDisabled();
    for (const button of await different.getByRole("button").all()) await expect(button).toBeEnabled();
    const box = await sibling.getByRole("button", { name: "Allow this kind", exact: true }).boundingBox(); expect(box).not.toBeNull(); await page.mouse.click(requireValue(box, "box").x + requireValue(box, "box").width / 2, requireValue(box, "box").y + requireValue(box, "box").height / 2); expect(decisions).toBe(1);
    releaseDecision(); await expect(first).toHaveCount(0); await expect(sibling).toHaveCount(0); await expect(different).toBeVisible();
    expect(decisions).toBe(1); await expect.poll(() => buffered.length).toBeGreaterThan(0);
    const settled = await product.api(`/api/permission-requests?sessionId=${workspace.sessionId}`);
    expect(settled.filter((row: any) => /__grouped_probe(?:_[a-f0-9]+)?$/.test(row.resource)).map((row: any) => row.state)).toEqual(["allowed", "allowed"]);
    await different.getByRole("button", { name: "Deny", exact: true }).click(); await expect(different).toHaveCount(0); expect(decisions).toBe(2);
    holdEvents = false; for (const bytes of buffered.splice(0)) { requireValue(downstream, "downstream").write(bytes); } if (streamEnded) { requireValue(downstream, "downstream").end(); }
    await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
    expect(executed.sort()).toEqual(["Owned grouped probe A", "Owned grouped probe B"]);
    await expect(cards).toHaveCount(0); await page.reload(); await page.locator(".side-session").filter({ hasText: "Owned grouped permissions" }).click(); await expect(cards).toHaveCount(0);
  } finally {
    releaseDecision(); holdEvents = false; for (const bytes of buffered.splice(0)) { downstream?.write(bytes); } if (streamEnded) { downstream?.end(); }
    await product.api(`/api/sessions/${workspace.sessionId}/runs/current/cancel`, {}, "POST");
    await product.api(`/api/mcp/servers/${source.id}`, undefined, "DELETE");
    await page.unroute("**/api/permission-requests/*/decision"); server.closeAllConnections(); await new Promise<void>(done => server.close(() => done()));
  }
});
