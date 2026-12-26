// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

/**
 * E2E-META
 * Purpose: Verify swarm configuration through the Desktop product flow.
 * Steps:
 *   1. Verify that Desktop reloads a live connector proposal and confirms its current revision into the same Swarm run.
 *   2. Also verify that Desktop opens a new reversal review from a historical Swarm configuration receipt and restores the prior connector selection.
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

import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Page } from "@playwright/test";
import type { ConfigurationRequestView, CustomMcpServerDetails, SessionRun } from "@sciencediscovery/schema";
import { verifySwarmRuntime } from "../../../test/api/swarm-runtime.fixture.js";
import { expect, test as base, type Product } from "./system-fixture.js";

const test = base.extend<{ instrumentUrl: string }>({
  instrumentUrl: async ({}, use) => {
    const server = createServer(async (request, response) => {
      if (request.method === "DELETE") {
        response.writeHead(200).end();
        return;
      }
      if (request.method !== "POST") {
        response.writeHead(405).end();
        return;
      }
      let raw = "";
      for await (const chunk of request) raw += chunk;
      const { id, method, params } = JSON.parse(raw);
      if (id === undefined) {
        response.writeHead(202).end();
        return;
      }
      const result = method === "initialize"
        ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "owned-calibration", version: "1" } }
        : method === "tools/list"
          ? { tools: [{ name: "instrument_status", description: "Report status of the owned calibration instrument", inputSchema: { type: "object", properties: {} } }] }
          : undefined;
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        jsonrpc: "2.0", id, ...(result ? { result } : { error: { code: -32601, message: "Unknown fixture method" } }),
      }));
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    try {
      await use("http://127.0.0.1:" + (server.address() as AddressInfo).port + "/mcp");
    } finally {
      server.closeAllConnections();
      await new Promise<void>(done => server.close(() => done()));
    }
  },
});
// [windows-desktop, issue #1690] These sessions run with `always_allow`, which
// the API now refuses unless a sandboxed provider backs it (F16). Without a
// Runner the execution route reads as unsandboxed and the session write fails
// with 409 APPROVAL_MODE_REQUIRES_SANDBOX, so the real bubblewrap Runner is
// started for this spec like the other Runner-backed system specs.
test.use({ productEnvironment: { SCIENCE_AGENT_EXECUTOR: "jiuwenswarm", ROUND2_REAL_RUNNER: "1" } });
test.beforeAll(verifySwarmRuntime);

const tag = ["@category:st", "@status:external", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked", "@swarm:required"];
const title = "Calibration settings review";
const currentCard = (page: Page) => page.locator(".desktop-configuration .conversation-configuration-card");

async function selectSession(page: Page, sessionTitle: string) {
  const heading = page.locator(".task-head-title");
  if (!await heading.isVisible() || await heading.textContent() !== sessionTitle) {
    await page.locator(".side-session-name").filter({ hasText: sessionTitle }).click();
  }
  await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText(sessionTitle);
}

async function setup(page: Page, product: Product, session: string, url: string) {
  const root = "/api/sessions/" + session;
  const source = await product.api("/api/mcp/servers", {
    name: "Owned calibration " + randomUUID(), url, transport: "http", enabled: true, timeoutSeconds: 5,
  }) as CustomMcpServerDetails;
  const discovered = await product.api("/api/mcp/servers/" + source.id + "/test", {}) as CustomMcpServerDetails;
  expect(discovered.status).toBe("ready");
  expect(discovered.tools.map(tool => tool.name)).toEqual(["instrument_status"]);
  await product.api(root, { title, enabledSkillIds: [], skillSelectionMode: "selected" }, "PATCH");
  await product.api(root, { approvalMode: "always_allow" }, "PATCH");
  await product.api(root + "/settings", { enabledConnectorIds: [] }, "PUT");
  await page.reload();
  await selectSession(page, title);
  const listing = () => product.api(root + "/configuration-requests") as Promise<{ items: ConfigurationRequestView[] }>;
  const request = (id: string) => product.api(root + "/configuration-requests/" + id) as Promise<ConfigurationRequestView>;
  const runs = () => product.api(root + "/runs") as Promise<SessionRun[]>;
  const connectors = async () => (await product.api(root + "/settings")).effective.enabledConnectorIds as string[];
  const start = async (prompt: string) => {
    product.protocol.toolCalls.push({ name: "configuration", arguments: {
      action: "propose", capabilityId: "connector.enable", values: { connectorId: source.sourceId },
    } });
    await page.locator("#composer-textarea").fill(prompt);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    const find = async () => (await listing()).items.find(row => row.liveWait && row.state === "awaiting_confirmation");
    await expect.poll(async () => (await find())?.capabilityId, { timeout: 40_000 }).toBe("connector.enable");
    const pending = (await find())!;
    expect(await runs()).toEqual([expect.objectContaining({ id: pending.runId, prompt, status: "running" })]);
    await expect(currentCard(page)).toBeVisible();
    expect(await connectors()).toEqual([]);
    return pending;
  };
  const settled = async (pending: ConfigurationRequestView, state: string, runStatus: string) => {
    await expect.poll(async () => (await listing()).items.find(row => row.id === pending.id)?.state).toBe(state);
    await expect.poll(async () => (await runs()).map(row => [row.id, row.status]), { timeout: 40_000 }).toEqual([[pending.runId, runStatus]]);
    await expect(currentCard(page)).toHaveCount(0);
    expect((await listing()).items.map(row => row.id)).toEqual([pending.id]);
    return request(pending.id);
  };
  return { connectors, request, settled, source, start };
}

test("Desktop reloads a live connector proposal and confirms its current revision into the same Swarm run", { tag }, async ({ page, product, workspace, instrumentUrl }) => {
  const f = await setup(page, product, workspace.sessionId, instrumentUrl);
  const pending = await f.start("Wait for a connector decision before finishing the calibration.");
  await page.reload();
  await selectSession(page, title);
  const review = await f.request(pending.id);
  expect(review).toMatchObject({ liveWait: true, runId: pending.runId, revision: pending.revision });
  const response = page.waitForResponse(item => item.request().method() === "POST" && new URL(item.url()).pathname.endsWith("/" + pending.id + "/decision"));
  await currentCard(page).getByRole("button", { name: "Confirm", exact: true }).click();
  const decision = await response;
  expect(decision.ok(), await decision.text()).toBe(true);
  expect(decision.request().postDataJSON()).toMatchObject({ revision: review.revision, previewDigest: review.previewDigest, decision: "apply" });
  const applied = await f.settled(pending, "applied", "completed");
  expect(applied.activation).toMatchObject({ mode: "same_run", state: "active" });
  expect(applied.choiceReceipt).toMatchObject({ configurationWritten: true, scope: "session" });
  expect(await f.connectors()).toEqual([f.source.sourceId]);
});

test("Desktop keeps a pending Swarm connector decision owned by its session when switching to a sibling and returning", { tag }, async ({ page, product, workspace, instrumentUrl }) => {
  const f = await setup(page, product, workspace.sessionId, instrumentUrl);
  const siblingTitle = "Independent instrument notes";
  const sibling = await product.api("/api/projects/" + workspace.id + "/sessions", { title: siblingTitle });
  await page.reload();
  await selectSession(page, title);
  const pending = await f.start("Leave the instrument proposal pending when browsing an independent session.");
  await selectSession(page, siblingTitle);
  await expect(currentCard(page)).toHaveCount(0);
  expect((await product.api("/api/sessions/" + sibling.id + "/configuration-requests")).items).toEqual([]);
  expect((await f.request(pending.id)).liveWait).toBe(true);
  await selectSession(page, title);
  await currentCard(page).getByRole("button", { name: "Cancel", exact: true }).click();
  const dismissed = await f.settled(pending, "dismissed", "completed");
  expect(dismissed.choiceReceipt).toMatchObject({ configurationWritten: false });
  expect(await f.connectors()).toEqual([]);
});

test("Desktop Stop cancels a live Swarm configuration request and reload shows the cancelled decision without authorizing the resource", { tag }, async ({ page, product, workspace, instrumentUrl }) => {
  const f = await setup(page, product, workspace.sessionId, instrumentUrl);
  const pending = await f.start("Stop this calibration before deciding about the instrument.");
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  const cancelled = await f.settled(pending, "cancelled", "cancelled");
  expect(cancelled.liveWait).not.toBe(true);
  expect(cancelled.choiceReceipt).toBeUndefined();
  await page.reload();
  await selectSession(page, title);
  await expect(currentCard(page)).toHaveCount(0);
  expect((await f.request(pending.id)).state).toBe("cancelled");
  expect(await f.connectors()).toEqual([]);
});

test("Desktop refreshes a rejected stale configuration decision before confirming the still pending Swarm task", { tag }, async ({ page, product, workspace, instrumentUrl }) => {
  const f = await setup(page, product, workspace.sessionId, instrumentUrl);
  const pending = await f.start("Review the current calibration connector before applying its settings.");
  const decisionPath = "**/configuration-requests/" + pending.id + "/decision";
  await page.route(decisionPath, async route => {
    const decision = route.request().postDataJSON();
    await route.continue({ postData: { ...decision, revision: pending.revision + 1 } });
  }, { times: 1 });

  const card = currentCard(page);
  const confirm = card.getByRole("button", { name: "Confirm", exact: true });
  const stale = page.waitForResponse(response => response.request().method() === "POST"
    && new URL(response.url()).pathname.endsWith("/" + pending.id + "/decision"));
  await confirm.click();
  expect((await stale).status()).toBe(409);
  expect(await f.connectors()).toEqual([]);
  expect(await f.request(pending.id)).toMatchObject({ state: "awaiting_confirmation", liveWait: true, revision: pending.revision });
  await expect(card.getByRole("alert")).toBeVisible();
  await expect(confirm).toBeDisabled();
  await card.getByRole("button", { name: "Refresh current state", exact: true }).click();
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await f.settled(pending, "applied", "completed");
  expect(await f.connectors()).toEqual([f.source.sourceId]);
});

test("Desktop opens a new reversal review from a historical Swarm configuration receipt and restores the prior connector selection", { tag }, async ({ page, product, workspace, instrumentUrl }) => {
  const f = await setup(page, product, workspace.sessionId, instrumentUrl);
  const pending = await f.start("Enable the calibration connector for a reversible observation.");
  await currentCard(page).getByRole("button", { name: "Confirm", exact: true }).click();
  await f.settled(pending, "applied", "completed");
  expect(await f.connectors()).toEqual([f.source.sourceId]);
  await page.reload();
  await selectSession(page, title);

  const record = page.locator(".desktop-configuration .configuration-record-body").locator("..");
  await record.locator("summary").click();
  const started = page.waitForResponse(response => response.request().method() === "POST"
    && new URL(response.url()).pathname.endsWith("/" + pending.id + "/reversal"));
  await record.getByRole("button", { name: "Propose reversal", exact: true }).click();
  const response = await started;
  expect(response.status(), await response.text()).toBe(201);
  const reversal = await response.json() as ConfigurationRequestView;
  expect(reversal.id).not.toBe(pending.id);
  expect(reversal.state).toBe("awaiting_confirmation");
  expect(await f.connectors()).toEqual([f.source.sourceId]);
  await currentCard(page).getByRole("button", { name: "Confirm", exact: true }).click();
  await expect.poll(f.connectors).toEqual([]);
  expect((await f.request(pending.id)).state).toBe("applied");
  expect((await f.request(reversal.id)).state).toBe("applied");
  expect((await product.api("/api/sessions/" + workspace.sessionId + "/runs")).map((row: SessionRun) => [row.id, row.status])).toEqual([[pending.runId, "completed"]]);
});
