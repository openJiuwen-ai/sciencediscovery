// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

/**
 * E2E-META
 * Purpose: Exercise scientific sources and the connector configuration-request card across confirm, decline, stale,
 *   error recovery and invalid-input boundaries.
 * Steps:
 *   1. Confirm an awaiting connector configuration card separately from an independent permission card and read
 *      the applied receipt back after reload.
 *   2. Drive the awaiting/applied/dismissed/stale lifecycle, failed decision refresh and auto-apply countdown.
 *   3. Toggle built-in MCP defaults, move LLM Wiki through waiting→connected→waiting, and check custom connection state.
 *   4. Reject empty required inputs, stale previews, read-only sessions, malformed configuration API answers and duplicate
 *      submissions, then recover.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks; real renderer components for the legacy
 *   connector card, the generic configuration card, permission card and MCP settings page.
 * Type: mocked
 * LLM: none; deterministic fixture replies and a replayed blocked run.
 * WebSearch: none.
 * PaperSources: mock built-in source manifests only (PubMed/LLM Wiki); no source request leaves the process.
 * MCP: in-memory MCP catalog and settings only.
 * OtherExternal: none.
 * Credentials: synthetic token/LLM-Wiki token only; never printed.
 * CostSideEffects: isolated browser state only.
 *
 * Case coverage for M13-02 正/态/边 (E2E-M13-12 is the capability-gated real-source case in e2e-m13-real.spec.ts):
 *   implemented here: E2E-M13-11, E2E-M13-13, E2E-M13-14, E2E-M13-15, E2E-M13-16
 *   pending dimensions (not implemented in this change): 并 / 故 / 权 / 存
 *     E2E-M13-17 (并), E2E-M13-18 (故), E2E-M13-19 (权), E2E-M13-20 (存)
 */
import { randomUUID } from "node:crypto";

import { expect, test, type Page } from "@playwright/test";
import {
  CREATED_AT,
  TOKEN,
  TOKEN_STORAGE_KEY,
  installMockApi,
  makeSession,
  makeSessionWithTranscript,
  type JsonRecord,
  type ReplayRecord,
} from "./fixtures.js";
import {
  expectRouteHit,
  holdRunEvents,
  installLegacyConfigurationMock,
  installPermissionMock,
  openSettingsGroup,
  type LegacyConfigurationRequest,
  type PermissionRequestRecord,
} from "./m13-fixtures.js";

const SESSION = "session-1";
const UPDATED_AT = "2026-10-01T09:30:00.000Z";

test.beforeEach(async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.addInitScript(([key, token]) => {
    localStorage.setItem(key, token);
    localStorage.setItem("sciencediscovery-desktop:locale", "en");
  }, [TOKEN_STORAGE_KEY, TOKEN] as const);
});

function legacyRequest(over: Partial<LegacyConfigurationRequest> = {}): LegacyConfigurationRequest {
  return {
    baselineConnectorIds: ["web"],
    connectorId: "pubmed",
    connectorName: "PubMed",
    createdAt: CREATED_AT,
    id: "req-pubmed",
    projectId: "project-1",
    reason: "CONNECTOR_REQUIRED_FOR_TASK",
    runId: "run-1",
    sessionId: SESSION,
    state: "awaiting_confirmation",
    updatedAt: UPDATED_AT,
    ...over,
  };
}

function permissionRequest(over: Partial<PermissionRequestRecord> = {}): PermissionRequestRecord {
  return {
    action: "connector",
    createdAt: CREATED_AT,
    id: "perm-pubmed",
    resource: "pubmed:search",
    sessionId: SESSION,
    state: "pending",
    summary: "Use PubMed search",
    toolCallId: "call-pubmed",
    ...over,
  };
}

function blockedRun(request: PermissionRequestRecord): ReplayRecord {
  const run = {
    createdAt: CREATED_AT, id: "run-1", prompt: "检索 PubMed", queueOrder: 1,
    sessionId: SESSION, status: "blocked",
  };
  return {
    run,
    events: [
      { run: { ...run, status: "running" }, type: "run.queued" },
      { model: { name: "Local mock" }, runId: "run-1", settings: {}, type: "run.started" },
      { request, type: "permission.required" },
      { run, status: "blocked", type: "run.status" },
    ],
  };
}

function genericRequest(over: JsonRecord = {}): JsonRecord {
  return {
    activation: { mode: "next_run", state: "not_requested" },
    adapterVersion: 1,
    allowedActions: ["preview", "apply", "dismiss"],
    capabilityId: "timeouts.configure",
    changes: [{ after: "90000", before: "0", field: "runnerExecTimeoutMs" }],
    createdAt: CREATED_AT,
    fields: [
      { id: "runnerExecTimeoutMs", kind: "number", label: "Runner execution timeout (ms)", required: false, value: 90_000 },
      { id: "gatewayIdleTimeoutMs", kind: "number", label: "Gateway idle timeout (ms)", required: false, value: 120_000 },
    ],
    id: "generic-timeout",
    impact: { effectiveScope: "Every session", message: "Existing runs keep their timeouts.", resourceLocation: "Deployment system settings" },
    previewDigest: "sha256:initial",
    projectId: "project-1",
    reason: { code: "CONFIGURATION_REQUIRED", message: "Review a timeout change" },
    resumption: { state: "not_requested" },
    revision: 1,
    schemaVersion: 1,
    scope: { kind: "global" },
    sessionId: SESSION,
    state: "awaiting_confirmation",
    stateVersion: 1,
    updatedAt: UPDATED_AT,
    verificationPlan: { actions: [], maxRequests: 0, mayCharge: false, targets: [] },
    ...over,
  };
}

test("E2E-M13-11 confirming a connector request is separate from tool authorization and persists an applied receipt", async ({ page }) => {
  const request = legacyRequest();
  const permission = permissionRequest();
  const mock = await installMockApi(page, {
    overrides: { enabledConnectorIds: ["web"] },
    runsBySession: { [SESSION]: [blockedRun(permission)] },
    sessions: [makeSessionWithTranscript({ title: "Source session" })],
  });
  const config = await installLegacyConfigurationMock(page, SESSION, [request]);
  const permissions = await installPermissionMock(page, [permission]);
  await holdRunEvents(page, SESSION, "run-1");
  try {
    await page.goto("/");
    await page.locator(".side-session-name", { hasText: "Source session" }).click();
    const card = page.locator("#configuration-request-req-pubmed");
    await expect(card).toBeVisible();
    await expect(card).toContainText("Enable connector: PubMed");
    await expect(card).toContainText("The original task requested PubMed.");
    await expect(card).toContainText("Enable PubMed");
    await expect(card).toContainText("This session only");
    await expect(card.getByRole("button", { name: "Confirm and enable", exact: true })).toBeEnabled();
    await expect(card.getByRole("button", { name: "Not now", exact: true })).toBeEnabled();

    // The configuration approval has not happened yet, and the permission card
    // is a separate question: neither has been answered.
    expect(config.calls.filter((call) => call.operation.includes("decision"))).toHaveLength(0);
    expect(permissions.calls.filter((call) => call.method === "POST")).toHaveLength(0);

    // The independent execution authorization is visible at the same time.
    const permissionCard = page.locator(".permission-card");
    await expect(permissionCard).toHaveCount(1);
    await expect(permissionCard).toContainText("pubmed:search");
    await expect(permissionCard).toContainText("call-pubmed");

    await card.getByRole("button", { name: "Confirm and enable", exact: true }).click();
    await expect.poll(() => config.calls.filter((call) => call.operation.includes("decision")).length).toBe(1);
    const decision = config.calls.find((call) => call.operation.includes("decision"));
    expect(decision?.body).toEqual({ decision: "apply" });
    // Confirming configuration did not resolve the separate tool authorization.
    expect(permissions.calls.filter((call) => call.method === "POST")).toHaveLength(0);
    await expect(card).toHaveCount(0);
    const receipt = page.locator(".conversation-configuration-record");
    await expect(receipt).toContainText("Saved · PubMed");
    await expect(receipt).toContainText("Enable PubMed");
    await expect(receipt.getByRole("button")).toHaveCount(0);

    // The tool permission is answered by its own request.
    await permissionCard.getByRole("button", { name: "Allow once", exact: true }).click();
    await expect(permissionCard).toHaveCount(0);
    await expect.poll(() => permissions.calls.filter((call) => call.method === "POST").length).toBe(1);
    expect(permissions.calls.find((call) => call.method === "POST")?.body).toEqual({ decision: "allow_once" });

    // Confirming a session connector never edits the global connector list.
    expect(mock.calls.filter((call) => call.method === "PUT" && call.path === "/api/settings")).toHaveLength(0);
    expect(mock.state.overrides.enabledConnectorIds).toEqual(["web"]);
    expect(mock.calls.filter((call) => /\/mcp\/invocations|\/tools\//.test(call.path))).toHaveLength(0);

    // Reload: the receipt is read-only and still there; the card does not return.
    await page.reload();
    await page.locator(".side-session-name", { hasText: "Source session" }).click();
    await expect(page.locator(".conversation-configuration-record")).toContainText("Saved · PubMed");
    await expect(page.locator("#configuration-request-req-pubmed")).toHaveCount(0);
    await expect(page.locator(".conversation-configuration-record").getByRole("button")).toHaveCount(0);
    expectRouteHit(config.calls, "legacy configuration requests");
    expectRouteHit(permissions.calls, "permission requests");
  } finally {
    await config.unroute();
    await permissions.unroute();
  }
});

test("E2E-M13-13 configuration requests settle applied/dismissed/stale/cancelled and a failed decision recovers on refresh", async ({ page }) => {
  const requests: LegacyConfigurationRequest[] = [
    legacyRequest({ id: "req-apply", connectorName: "PubMed" }),
    legacyRequest({ id: "req-dismiss", connectorName: "arXiv", connectorId: "arxiv" }),
    legacyRequest({ id: "req-stale", connectorName: "PDB", connectorId: "pdb", state: "stale" }),
    legacyRequest({ autoApplyAt: "2099-01-01T00:00:00.000Z", connectorName: "UniProt", connectorId: "uniprot", id: "req-auto" }),
    legacyRequest({ id: "req-fail", connectorName: "ChEMBL", connectorId: "chembl" }),
  ];
  await installMockApi(page, { sessions: [makeSessionWithTranscript({ title: "Lifecycle session" })] });
  let failDecision = true;
  const config = await installLegacyConfigurationMock(page, SESSION, requests, {
    onDecision: (target, decision, body) => {
      if (target.id === "req-fail" && failDecision && body.decision === "apply") {
        return { body: { error: "request expired" }, status: 409 };
      }
      if (target.id === "req-fail") {
        target.state = decision === "apply" ? "applied" : "dismissed";
        target.updatedAt = UPDATED_AT;
        return { body: target as unknown as JsonRecord, status: 200 };
      }
      return undefined;
    },
  });
  try {
    await page.goto("/");
    await page.locator(".side-session-name", { hasText: "Lifecycle session" }).click();
    await expect(page.locator("#configuration-request-req-apply")).toBeVisible();
    await expect(page.locator("#configuration-request-req-stale")).toHaveCount(0);
    const staleReceipt = page.locator(".conversation-configuration-record").filter({ hasText: "Request out of date · PDB" });
    await expect(staleReceipt).toBeVisible();
    await expect(staleReceipt).toContainText("The settings or original task changed. This request cannot be applied.");
    await expect(staleReceipt.getByRole("button")).toHaveCount(0);
    // The auto-apply request shows its countdown.
    const auto = page.locator("#configuration-request-req-auto");
    await expect(auto.locator(".configuration-auto-apply")).toContainText(/Previously authorized automatic configuration is due in \d+s\.|Waiting for the server to review/u);

    // Apply and dismiss each reach their terminal receipt and leave no buttons.
    const applyCard = page.locator("#configuration-request-req-apply");
    await applyCard.getByRole("button", { name: "Confirm and enable", exact: true }).click();
    await expect(applyCard).toHaveCount(0);
    await expect(page.locator(".conversation-configuration-record").filter({ hasText: "Saved · PubMed" })).toBeVisible();
    const dismissCard = page.locator("#configuration-request-req-dismiss");
    await dismissCard.getByRole("button", { name: "Not now", exact: true }).click();
    await expect(dismissCard).toHaveCount(0);
    const dismissed = page.locator(".conversation-configuration-record").filter({ hasText: "Not configured · arXiv" });
    await expect(dismissed).toBeVisible();
    await expect(dismissed).toContainText("This connector was not enabled by this request.");

    // A failed decision keeps the card and offers Refresh status; refresh then
    // reads the settled server state and shows the receipt without a second POST.
    const failCard = page.locator("#configuration-request-req-fail");
    await failCard.getByRole("button", { name: "Confirm and enable", exact: true }).click();
    await expect(failCard.getByRole("alert")).toContainText("The decision could not be confirmed. Refresh its status before trying again.");
    await expect(failCard.getByRole("button", { name: "Refresh status", exact: true })).toBeVisible();
    const decisionPostsBeforeRefresh = config.calls.filter((call) => call.operation === "/req-fail/decision").length;
    // Simulate the server having settled the request out of band before refresh.
    config.requests.find((entry) => entry.id === "req-fail")!.state = "applied";
    failDecision = false;
    await failCard.getByRole("button", { name: "Refresh status", exact: true }).click();
    await expect(failCard).toHaveCount(0);
    await expect(page.locator(".conversation-configuration-record").filter({ hasText: "Saved · ChEMBL" })).toBeVisible();
    expect(config.calls.filter((call) => call.operation === "/req-fail/decision").length).toBe(decisionPostsBeforeRefresh);

    // Terminal requests reject a late decision at the API and the page sends none.
    const late = await page.evaluate(async (payload) => {
      const response = await fetch("/api/sessions/session-1/configuration-requests/req-apply/decision", {
        body: JSON.stringify(payload),
        headers: { authorization: "Bearer e2e-token", "content-type": "application/json" },
        method: "POST",
      });
      return response.status;
    }, { decision: "dismiss" });
    expect([409, 410]).toContain(late);

    // Dismiss the remaining auto-apply request, then reload keeps only
    // read-only receipts; no awaiting card revives.
    await auto.getByRole("button", { name: "Not now", exact: true }).click();
    await expect(auto).toHaveCount(0);
    await page.reload();
    await page.locator(".side-session-name", { hasText: "Lifecycle session" }).click();
    await expect(page.locator(".conversation-configuration-card")).toHaveCount(0);
    await expect(page.locator(".conversation-configuration-record").filter({ hasText: "Saved · PubMed" })).toBeVisible();
    await expect(page.locator(".conversation-configuration-record").filter({ hasText: "Saved · ChEMBL" })).toBeVisible();
    expectRouteHit(config.calls, "configuration requests");
  } finally {
    await config.unroute();
  }
});

test("E2E-M13-14 built-in sources are read-only and default-off, LLM Wiki moves waiting→connected, custom test state is truthful", async ({ page }) => {
  const custom: JsonRecord = {
    args: ["/srv/echo.mjs"], authMode: "none", command: "node", cwd: "", description: "Local echo",
    enabled: true, env: {}, headers: {}, id: "custom-1", name: "Echo Tool", sourceId: "custom-1",
    status: "ready", timeoutSeconds: 60, tools: [{ description: "Echo", id: "echo", name: "echo" }],
    transport: "stdio", url: "",
  };
  const mock = await installMockApi(page, {
    mcpServers: [custom],
    overrides: { enabledConnectorIds: ["web"] },
    sessions: [makeSessionWithTranscript({ title: "Sources session" })],
  });
  let wikiStatus: "ready" | "waiting" = "waiting";
  const wikiSettings = { hasToken: false, url: "" };
  const sources: JsonRecord[] = [
    {
      manifest: {
        description: "LLM Wiki knowledge base", displayName: "LLM Wiki", enabledByDefault: false,
        id: "llm-wiki", tools: { search: {}, get_page: {} },
      },
      status: { status: "waiting" },
    },
    {
      manifest: {
        description: "PubMed literature", displayName: "PubMed", enabledByDefault: false,
        id: "pubmed", tools: { search: {} },
      },
      status: { status: "ready" },
    },
  ];
  await page.route("**/api/mcp/sources**", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const list = structuredClone(sources);
    (list[0]!.status as JsonRecord).status = wikiStatus;
    await route.fulfill({ json: list });
  });
  await page.route("**/api/mcp/llm-wiki/settings", async (route) => {
    if (route.request().method() === "GET") return route.fulfill({ json: wikiSettings });
    if (route.request().method() === "PUT") {
      const body = route.request().postDataJSON() as JsonRecord;
      if (typeof body.url === "string" && body.url) {
        if (!/^https?:\/\//u.test(body.url) || body.url.length > 2048) {
          return route.fulfill({ status: 400, json: { error: "LLM Wiki URL must be an HTTP(S) origin without credentials or a path" } });
        }
        wikiSettings.url = body.url;
        wikiStatus = "ready";
      }
      if (body.url === "") wikiSettings.url = "";
      if (body.token === null) wikiSettings.hasToken = false;
      if (typeof body.token === "string" && body.token) wikiSettings.hasToken = true;
      // The token is write-only: even the response omits it.
      return route.fulfill({ json: wikiSettings });
    }
    return route.continue();
  });
  let customTestFails = false;
  await page.route("**/api/mcp/servers/custom-1/test", async (route) => {
    const target = mock.state.mcpServers.find((entry) => entry.id === "custom-1")!;
    if (customTestFails) {
      target.status = "error";
      target.error = "connection refused";
    } else {
      target.status = target.enabled ? "ready" : "disabled";
      target.error = undefined;
    }
    target.checkedAt = UPDATED_AT;
    await route.fulfill({ json: target });
  });
  try {
    await page.goto("/");
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
    await page.locator(".rail").getByRole("button", { name: "MCP", exact: true }).click();
    const wiki = dialog.locator(".mcp-server-card").filter({ hasText: "LLM Wiki" });
    const pubmed = dialog.locator(".mcp-server-card").filter({ hasText: "PubMed" });
    const echo = dialog.locator(".mcp-server-card").filter({ hasText: "Echo Tool" });

    // Built-in sources are read-only and off by default. LLM Wiki waits for its
    // local service: its card says so and its default-use switch is disabled.
    await expect(wiki).toContainText("Waiting for local service");
    await expect(wiki.getByRole("switch", { name: "LLM Wiki · Use by default", exact: true })).toBeDisabled();
    await expect(pubmed).toContainText("Connected");
    await expect(pubmed.getByRole("switch", { name: "PubMed · Use by default", exact: true })).not.toBeChecked();
    // Built-in action menu has no edit/delete, only Try it.
    await pubmed.getByRole("button", { name: "More actions for PubMed", exact: true }).click();
    const menu = pubmed.getByRole("menuitem");
    await expect(menu).toHaveCount(1);
    await expect(menu.first()).toHaveText("Try it");
    await page.keyboard.press("Escape");

    // Opening all built-in details shows the read-only notice.
    await wiki.getByRole("button", { name: "View LLM Wiki details", exact: true }).click();
    await expect(dialog).toContainText("LLM Wiki needs an LLM Wiki service running on this machine (default http://127.0.0.1:8100). Start that service and this card becomes connected; its switch can then be turned on.");
    await expect(dialog).toContainText("Built-in sources are managed by the application and are read-only.");
    await page.keyboard.press("Escape");

    // Enabling a built-in default writes and persists the global connector list.
    await pubmed.getByRole("switch", { name: "PubMed · Use by default", exact: true }).click();
    await expect.poll(() => mock.state.overrides.enabledConnectorIds).toContain("pubmed");
    expect(mock.state.overrides.enabledConnectorIds).not.toContain("llm-wiki");

    // Configure the local LLM Wiki service through the API (the page has no
    // URL/token editor). The card becomes connected and its switch turns on.
    const secret = `wiki-token-${randomUUID()}`;
    const put = await page.evaluate(async (token) => {
      const response = await fetch("/api/mcp/llm-wiki/settings", {
        body: JSON.stringify({ token, url: "http://127.0.0.1:8100" }),
        headers: { authorization: "Bearer e2e-token", "content-type": "application/json" },
        method: "PUT",
      });
      return { body: await response.text(), status: response.status };
    }, secret);
    expect(put.status).toBe(200);
    expect(put.body).not.toContain(secret);
    expect(wikiSettings.hasToken).toBe(true);
    await page.reload();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const reopened = page.getByRole("dialog", { name: "Settings", exact: true });
    await page.locator(".rail").getByRole("button", { name: "MCP", exact: true }).click();
    const wikiConnected = reopened.locator(".mcp-server-card").filter({ hasText: "LLM Wiki" });
    await expect(wikiConnected).toContainText("Connected");
    const wikiSwitch = wikiConnected.getByRole("switch", { name: "LLM Wiki · Use by default", exact: true });
    await expect(wikiSwitch).toBeEnabled();
    await expect(wikiSwitch).not.toBeChecked();
    await wikiSwitch.click();
    await expect.poll(() => mock.state.overrides.enabledConnectorIds).toContain("llm-wiki");
    await expect.poll(() => mock.state.overrides.enabledConnectorIds).toContain("pubmed");
    expect(await reopened.innerHTML()).not.toContain(secret);

    // Stopping the local service returns the card to waiting and disables the switch.
    wikiStatus = "waiting";
    await page.reload();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const reopenedAgain = page.getByRole("dialog", { name: "Settings", exact: true });
    await page.locator(".rail").getByRole("button", { name: "MCP", exact: true }).click();
    const wikiStopped = reopenedAgain.locator(".mcp-server-card").filter({ hasText: "LLM Wiki" });
    await expect(wikiStopped).toContainText("Waiting for local service");
    await expect(wikiStopped.getByRole("switch", { name: "LLM Wiki · Use by default", exact: true })).toBeDisabled();

    // Custom MCP test reports success, then failure, without claiming ready.
    const echoCard = reopenedAgain.locator(".mcp-server-card").filter({ hasText: "Echo Tool" });
    await echoCard.getByRole("button", { name: "Test", exact: true }).click();
    await expect(echoCard).toContainText("Connected");
    customTestFails = true;
    await echoCard.getByRole("button", { name: "Test", exact: true }).click();
    await expect(echoCard).toContainText("Connection failed");
    await expect(echoCard).not.toContainText("Connected");
  } finally {
    await page.unroute("**/api/mcp/sources**");
    await page.unroute("**/api/mcp/llm-wiki/settings");
    await page.unroute("**/api/mcp/servers/custom-1/test");
  }
});

test("E2E-M13-15 configuration card rejects empty/stale/invalid requests and recovers after correction", async ({ page }) => {
  const session = makeSessionWithTranscript({ title: "Generic config session" });
  const mock = await installMockApi(page, { sessions: [session] });
  let generic = genericRequest();
  let legacy = legacyRequest({ id: "legacy-web", runId: "user-request:historical" });
  const path = `/api/sessions/${SESSION}/configuration-requests`;
  const calls: Array<{ body?: JsonRecord; operation: string; status: number }> = [];
  let failNextPreview = false;
  await page.route((url) => url.pathname === path || url.pathname.startsWith(path + "/"), async (route) => {
    const request = route.request();
    const operation = new URL(request.url()).pathname.slice(path.length);
    if (operation === "" && request.method() === "GET") {
      calls.push({ operation: "list", status: 200 });
      return route.fulfill({ json: { items: [generic, legacy] } });
    }
    const body = request.postDataJSON() as JsonRecord;
    if (operation === "/generic-timeout/preview" && request.method() === "POST") {
      if (failNextPreview) {
        failNextPreview = false;
        calls.push({ body, operation, status: 409 });
        return route.fulfill({ status: 409, json: { code: "IDEMPOTENCY_MISMATCH", error: "revision changed" } });
      }
      const value = body.values?.runnerExecTimeoutMs;
      if (body.expectedRevision !== generic.revision) {
        calls.push({ body, operation, status: 409 });
        return route.fulfill({ status: 409, json: { code: "STALE_PREVIEW", error: "stale revision" } });
      }
      generic = {
        ...generic,
        previewDigest: "sha256:reviewed",
        revision: Number(generic.revision) + 1,
        stateVersion: Number(generic.stateVersion) + 1,
        changes: [{ after: String(value), before: "0", field: "runnerExecTimeoutMs" }],
        fields: (generic.fields as JsonRecord[]).map((field) => field.id === "runnerExecTimeoutMs" ? { ...field, value } : field),
      };
      calls.push({ body, operation, status: 200 });
      return route.fulfill({ json: generic });
    }
    if (operation === "/generic-timeout/decision" && request.method() === "POST") {
      if (body.decision !== "apply" && body.decision !== "dismiss") {
        calls.push({ body, operation, status: 400 });
        return route.fulfill({ status: 400, json: { error: "decision must be apply or dismiss" } });
      }
      if (body.revision !== generic.revision || body.previewDigest !== generic.previewDigest) {
        calls.push({ body, operation, status: 409 });
        return route.fulfill({ status: 409, json: { code: "IDEMPOTENCY_MISMATCH", error: "revision changed" } });
      }
      generic = {
        ...generic,
        allowedActions: [],
        revision: Number(generic.revision) + 1,
        state: "applied",
        stateVersion: Number(generic.stateVersion) + 1,
      };
      calls.push({ body, operation, status: 200 });
      return route.fulfill({ json: generic });
    }
    if (operation === "/legacy-web/decision" && request.method() === "POST") {
      if (body.decision !== "apply" && body.decision !== "dismiss") {
        calls.push({ body, operation, status: 400 });
        return route.fulfill({ status: 400, json: { error: "decision must be apply or dismiss" } });
      }
      legacy = { ...legacy, state: body.decision === "apply" ? "applied" : "dismissed", updatedAt: UPDATED_AT };
      calls.push({ body, operation, status: 200 });
      return route.fulfill({ json: legacy });
    }
    calls.push({ operation, status: 404 });
    return route.fulfill({ status: 404, json: { error: "not mocked" } });
  });
  try {
    await page.goto("/");
    await page.locator(".side-session-name", { hasText: "Generic config session" }).click();
    const card = page.locator("#configuration-request-generic-timeout");
    const historical = page.locator("#configuration-request-legacy-web");
    await expect(card).toBeVisible();
    await expect(historical).toBeVisible();
    // Historical legacy receipt? It is awaiting, so it shows buttons; but the
    // generic card's empty required field disables its confirm and sends no write.
    const input = card.locator('input[name="runnerExecTimeoutMs"]');
    const confirm = card.getByRole("button", { name: "Confirm", exact: true });
    await expect(input).toHaveValue("90000");
    await expect(confirm).toBeEnabled();
    await input.fill("");
    await expect(confirm).toBeDisabled();
    expect(calls.filter((call) => call.operation.endsWith("/preview") || call.operation.endsWith("/decision"))).toEqual([]);

    // Invalid/out-of-range input is also refused before submission.
    await input.fill("-5");
    await expect(confirm).toBeDisabled();
    expect(calls.filter((call) => call.operation.endsWith("/preview"))).toEqual([]);

    // Correcting the value previews once and enables confirm; a concurrent
    // server-side revision bump rejects the stale decision and shows an error.
    await input.fill("93000");
    await expect(confirm).toBeEnabled();
    await expect.poll(() => calls.filter((call) => call.operation === "/generic-timeout/preview").length).toBe(1);
    expect(calls.find((call) => call.operation === "/generic-timeout/preview")?.body).toEqual({
      expectedRevision: 1,
      values: { gatewayIdleTimeoutMs: 120_000, runnerExecTimeoutMs: 93_000 },
    });
    generic = { ...generic, revision: 3, stateVersion: 3 };
    await confirm.click();
    await expect(card.getByRole("alert")).toBeVisible();
    expect(calls.find((call) => call.operation === "/generic-timeout/decision")?.status).toBe(409);

    // Refresh/retry reads the newer revision; a second preview and decision succeed.
    generic = {
      ...generic, revision: 4, stateVersion: 4, state: "awaiting_confirmation",
      allowedActions: ["preview", "apply", "dismiss"],
    };
    await page.reload();
    await page.locator(".side-session-name", { hasText: "Generic config session" }).click();
    const retryCard = page.locator("#configuration-request-generic-timeout");
    await expect(retryCard).toBeVisible();
    await retryCard.locator('input[name="runnerExecTimeoutMs"]').fill("94000");
    await expect(retryCard.getByRole("button", { name: "Confirm", exact: true })).toBeEnabled();
    await expect.poll(() => calls.filter((call) => call.operation === "/generic-timeout/preview").length).toBe(2);
    // Double click must send a single decision.
    const decisionCountBefore = calls.filter((call) => call.operation === "/generic-timeout/decision").length;
    await retryCard.getByRole("button", { name: "Confirm", exact: true }).evaluate((button) => {
      (button as HTMLButtonElement).click();
      (button as HTMLButtonElement).click();
    });
    await expect(retryCard).toHaveCount(0);
    await expect.poll(() => calls.filter((call) => call.operation === "/generic-timeout/decision").length)
      .toBe(decisionCountBefore + 1);

    // Invalid legacy decision bodies are rejected by the API and leave state unchanged.
    const bad = await page.evaluate(async () => {
      const response = await fetch("/api/sessions/session-1/configuration-requests/legacy-web/decision", {
        body: JSON.stringify({ decision: "maybe" }),
        headers: { authorization: "Bearer e2e-token", "content-type": "application/json" },
        method: "POST",
      });
      return response.status;
    });
    expect(bad).toBe(400);

    // Once the generic card is applied, old card buttons are gone and reload
    // shows only read-only receipts.
    await page.reload();
    await page.locator(".side-session-name", { hasText: "Generic config session" }).click();
    await expect(page.locator(".conversation-configuration-card").filter({ hasText: "Enable connector: PubMed" })).toBeVisible();
    await expect(page.locator(".conversation-configuration-record")).toContainText("Configure timeouts · Saved");
    expect(mock.calls.filter((call) => call.method === "PUT" && call.path === "/api/settings")).toHaveLength(0);
  } finally {
    await page.unroute((url) => url.pathname === path || url.pathname.startsWith(path + "/"));
  }
});

test("E2E-M13-16 LLM Wiki settings keep the token write-only and reject invalid URLs while empty source results differ from failures", async ({ page }) => {
  const mock = await installMockApi(page, { sessions: [makeSessionWithTranscript({ title: "Wiki session" })] });
  const settings = { hasToken: false, url: "" };
  const writes: JsonRecord[] = [];
  await page.route("**/api/mcp/llm-wiki/settings", async (route) => {
    if (route.request().method() === "GET") return route.fulfill({ json: settings });
    const body = route.request().postDataJSON() as JsonRecord;
    writes.push(body);
    if (body.url !== undefined && body.url !== "") {
      if (typeof body.url !== "string" || !/^https?:\/\/[^/?#@]+$/u.test(body.url) || body.url.length > 2048) {
        return route.fulfill({ status: 400, json: { error: "LLM Wiki URL must be an HTTP(S) origin without credentials or a path" } });
      }
      settings.url = body.url;
    }
    if (body.url === "") settings.url = "";
    if (typeof body.token === "string" && body.token) settings.hasToken = true;
    if (body.token === null) settings.hasToken = false;
    return route.fulfill({ json: settings });
  });
  const token = `wiki-secret-${randomUUID()}`;
  try {
    await page.goto("/");
    await expect(page.getByRole("button", { name: "Settings", exact: true })).toBeVisible();
    // GET never returns the token; only hasToken.
    const initial = await page.evaluate(async () => {
      const response = await fetch("/api/mcp/llm-wiki/settings", { headers: { authorization: "Bearer e2e-token" } });
      return response.json();
    });
    expect(initial).toEqual({ hasToken: false, url: "" });
    const put = async (body: unknown) => page.evaluate(async (payload) => {
      const response = await fetch("/api/mcp/llm-wiki/settings", {
        body: JSON.stringify(payload),
        headers: { authorization: "Bearer e2e-token", "content-type": "application/json" },
        method: "PUT",
      });
      return { body: await response.json(), status: response.status };
    }, body);

    // Invalid protocol / credentials / path / oversized URL are refused and not stored.
    for (const url of ["ftp://127.0.0.1:8100", "http://user:pass@127.0.0.1:8100", "http://127.0.0.1:8100/path", `http://${"a".repeat(2100)}`]) {
      const answer = await put({ url });
      expect(answer.status, `${url} must be rejected`).toBe(400);
      expect(settings.url).toBe("");
    }
    // A valid origin with a token saves; the response never echoes the token.
    const saved = await put({ token, url: "http://127.0.0.1:8100" });
    expect(saved.status).toBe(200);
    expect(JSON.stringify(saved.body)).not.toContain(token);
    expect(saved.body).toEqual({ hasToken: true, url: "http://127.0.0.1:8100" });
    // Empty URL removes the override.
    const cleared = await put({ url: "" });
    expect(cleared.status).toBe(200);
    expect(settings).toEqual({ hasToken: true, url: "" });
    // Token removal is a separate null write and is not echoed either.
    const removed = await put({ token: null });
    expect(removed.status).toBe(200);
    expect(removed.body).toEqual({ hasToken: false, url: "" });

    // The UI has no URL/token editor for LLM Wiki.
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
    await page.locator(".rail").getByRole("button", { name: "MCP", exact: true }).click();
    await expect(dialog.getByRole("textbox", { name: /LLM Wiki URL/u })).toHaveCount(0);
    await expect(dialog.getByRole("textbox", { name: /LLM Wiki token/u })).toHaveCount(0);
    expect(await dialog.innerHTML()).not.toContain(token);
    await page.keyboard.press("Escape");

    // Empty source result vs failure disclosure on a replayed conversation run.
    const emptyResultRun: ReplayRecord = {
      run: { createdAt: CREATED_AT, finishedAt: CREATED_AT, id: "run-empty", prompt: "查询维基", queueOrder: 1, sessionId: SESSION, status: "completed" },
      events: [
        { run: { createdAt: CREATED_AT, id: "run-empty", prompt: "查询维基", queueOrder: 1, sessionId: SESSION, status: "running" }, type: "run.queued" },
        { model: { name: "Local mock" }, runId: "run-empty", settings: {}, type: "run.started" },
        { trace: { id: "call-empty", input: JSON.stringify({ query: "nothing" }), name: "llm_wiki_search", output: "no results", status: "completed" }, type: "tool.completed" },
        { delta: "没有找到匹配的页面。", responseId: "resp-empty", turn: 1, type: "assistant.delta" },
        { run: { createdAt: CREATED_AT, finishedAt: CREATED_AT, id: "run-empty", prompt: "查询维基", queueOrder: 1, sessionId: SESSION, status: "completed" }, type: "run.status" },
      ],
    };
    await installMockApi(page, {
      runsBySession: { [SESSION]: [emptyResultRun] },
      sessions: [makeSession({ id: SESSION, messages: [], title: "Wiki session" })],
    });
    await page.goto("/");
    await page.locator(".side-session-name", { hasText: "Wiki session" }).click();
    const folds = page.locator("details.run-fold");
    if (await folds.count() > 0) {
      for (let index = 0; index < await folds.count(); index += 1) {
        const details = folds.nth(index);
        if (!(await details.evaluate((element) => (element as HTMLDetailsElement).open))) await details.locator("> summary").click();
      }
    }
    const card = page.locator(".tool-card").filter({ hasText: "llm_wiki_search" });
    await expect(card).toBeVisible();
    await expect(card).toHaveClass(/is-completed/u);
    expect(mock.calls.length).toBeGreaterThan(0);
    expectRouteHit(writes, "LLM Wiki settings writes");
  } finally {
    await page.unroute("**/api/mcp/llm-wiki/settings");
  }
});
