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
 * Purpose: Deterministic auxiliary regression for connector configuration request cards: applied/dismissed/stale/cancelled
 *   lifecycle, failed-decision recovery, invalid/stale submissions and correction (final-case JSON E2E-M13-15,
 *   merging E2E-M13-13); this is NOT Windows acceptance evidence.
 * Steps:
 *   1. Drive awaiting cards through apply/dismiss/cancel, stale receipts, auto-apply countdown and a failed decision
 *      that recovers on refresh without a second POST.
 *   2. On the generic configuration card, reject empty/invalid required values without writing, surface a stale
 *      revision conflict, recover after refresh/correction, and assert a double-click submits one decision.
 *   3. Assert malformed/invalid decision bodies are rejected and terminal requests refuse late decisions.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks; real renderer cards.
 * Type: mocked
 * LLM: none; deterministic fixture transcripts.
 * WebSearch: none.
 * PaperSources: mock connector manifests only.
 * MCP: none
 * OtherExternal: none.
 * Credentials: fixture access token only.
 * CostSideEffects: isolated browser state only.
 *
 * Final-case mapping: auxiliary E2E-M13-15 (realRequired=false; mergedFrom E2E-M13-13). Windows acceptance lives in
 * E2E-M13-WIN-08/WIN-09 (packaged-m13-02-sources-test.spec.ts). Error codes and response payloads are auxiliary;
 * rejections are asserted by outcome (rejected + no side effect + recoverable).
 */
import { expect, test } from "@playwright/test";
import {
  CREATED_AT,
  TOKEN,
  TOKEN_STORAGE_KEY,
  installMockApi,
  makeSessionWithTranscript,
  type JsonRecord,
} from "./fixtures.js";
import {
  expectRouteHit,
  installLegacyConfigurationMock,
  type LegacyConfigurationRequest,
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
    runId: "user-request:historical",
    sessionId: SESSION,
    state: "awaiting_confirmation",
    updatedAt: UPDATED_AT,
    ...over,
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

test("E2E-M13-15 connector configuration cards settle their lifecycle, reject invalid/stale submissions without side effects and recover after correction", async ({ page }) => {
  // Phase A: legacy card lifecycle (applied/dismissed/stale/auto/cancel), failed decision refresh and late-decision refusal.
  const requests: LegacyConfigurationRequest[] = [
    legacyRequest({ id: "req-apply", connectorName: "PubMed" }),
    legacyRequest({ id: "req-dismiss", connectorName: "arXiv", connectorId: "arxiv" }),
    legacyRequest({ id: "req-stale", connectorName: "PDB", connectorId: "pdb", state: "stale" }),
    legacyRequest({ autoApplyAt: "2099-01-01T00:00:00.000Z", connectorName: "UniProt", connectorId: "uniprot", id: "req-auto" }),
    legacyRequest({ id: "req-fail", connectorName: "ChEMBL", connectorId: "chembl" }),
  ];
  await installMockApi(page, { sessions: [makeSessionWithTranscript({ title: "Lifecycle session" })] });
  let failDecision = true;
  const legacy = await installLegacyConfigurationMock(page, SESSION, requests, {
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
    await expect(staleReceipt.getByRole("button")).toHaveCount(0);
    const auto = page.locator("#configuration-request-req-auto");
    await expect(auto.locator(".configuration-auto-apply")).toContainText(/Previously authorized automatic configuration is due in \d+s\.|Waiting for the server to review/u);

    await page.locator("#configuration-request-req-apply").getByRole("button", { name: "Confirm and enable", exact: true }).click();
    await expect(page.locator(".conversation-configuration-record").filter({ hasText: "Saved · PubMed" })).toBeVisible();
    await page.locator("#configuration-request-req-dismiss").getByRole("button", { name: "Not now", exact: true }).click();
    await expect(page.locator(".conversation-configuration-record").filter({ hasText: "Not configured · arXiv" })).toBeVisible();

    // Failed decision: card stays, error and Refresh status are offered; refresh reads the settled state once.
    const failCard = page.locator("#configuration-request-req-fail");
    await failCard.getByRole("button", { name: "Confirm and enable", exact: true }).click();
    await expect(failCard.getByRole("alert")).toBeVisible();
    await expect(failCard.getByRole("button", { name: "Refresh status", exact: true })).toBeVisible();
    const decisionPostsBeforeRefresh = legacy.calls.filter((call) => call.operation === "/req-fail/decision").length;
    legacy.requests.find((entry) => entry.id === "req-fail")!.state = "applied";
    failDecision = false;
    await failCard.getByRole("button", { name: "Refresh status", exact: true }).click();
    await expect(failCard).toHaveCount(0);
    await expect(page.locator(".conversation-configuration-record").filter({ hasText: "Saved · ChEMBL" })).toBeVisible();
    expect(legacy.calls.filter((call) => call.operation === "/req-fail/decision").length).toBe(decisionPostsBeforeRefresh);

    // Terminal requests reject late decisions; reload keeps only read-only receipts and revives no card.
    const late = await page.evaluate(async () => {
      const response = await fetch("/api/sessions/session-1/configuration-requests/req-apply/decision", {
        body: JSON.stringify({ decision: "dismiss" }),
        headers: { authorization: "Bearer e2e-token", "content-type": "application/json" },
        method: "POST",
      });
      return response.status;
    });
    expect([409, 410]).toContain(late);
    await auto.getByRole("button", { name: "Not now", exact: true }).click();
    await expect(auto).toHaveCount(0);
    await page.reload();
    await page.locator(".side-session-name", { hasText: "Lifecycle session" }).click();
    await expect(page.locator(".conversation-configuration-card")).toHaveCount(0);
    await expect(page.locator(".conversation-configuration-record").filter({ hasText: "Saved · PubMed" })).toBeVisible();
    await expect(page.locator(".conversation-configuration-record").filter({ hasText: "Saved · ChEMBL" })).toBeVisible();
    expectRouteHit(legacy.calls, "legacy configuration requests");
  } finally {
    await legacy.unroute();
  }

  // Phase B: generic card invalid input, stale conflict, correction and double-click single decision.
  const genericSession = await installMockApi(page, { sessions: [makeSessionWithTranscript({ title: "Generic config session" })] });
  let generic = genericRequest();
  let expired = legacyRequest({ id: "legacy-expired", state: "awaiting_confirmation" });
  const path = `/api/sessions/${SESSION}/configuration-requests`;
  const calls: Array<{ body?: JsonRecord; operation: string; status: number }> = [];
  const routeMatcher = (url: URL) => url.pathname === path || url.pathname.startsWith(`${path}/`);
  await page.route(routeMatcher, async (route) => {
    const request = route.request();
    const operation = new URL(request.url()).pathname.slice(path.length);
    if (operation === "" && request.method() === "GET") {
      calls.push({ operation: "list", status: 200 });
      return route.fulfill({ json: { items: [generic, expired] } });
    }
    const body = request.postDataJSON() as JsonRecord;
    if (operation === "/generic-timeout/preview" && request.method() === "POST") {
      if (body.unexpectedField !== undefined || body.expectedRevision === undefined) {
        calls.push({ body, operation, status: 400 });
        return route.fulfill({ status: 400, json: { error: "unsupported malformed configuration field" } });
      }
      if (body.expectedRevision !== generic.revision) {
        calls.push({ body, operation, status: 409 });
        return route.fulfill({ status: 409, json: { code: "STALE_PREVIEW", error: "stale revision" } });
      }
      const value = body.values?.runnerExecTimeoutMs;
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
    if (operation === "/legacy-expired/decision" && request.method() === "POST") {
      calls.push({ body, operation, status: 410 });
      return route.fulfill({ status: 410, json: { error: "configuration request expired" } });
    }
    if (operation.startsWith("/generic-timeout/preview") || operation.startsWith("/generic-timeout/decision")) {
      calls.push({ body, operation, status: 400 });
      return route.fulfill({ status: 400, json: { error: "unsupported malformed configuration field" } });
    }
    calls.push({ operation, status: 404 });
    return route.fulfill({ status: 404, json: { error: "not mocked" } });
  });
  try {
    await page.goto("/");
    await page.locator(".side-session-name", { hasText: "Generic config session" }).click();
    const card = page.locator("#configuration-request-generic-timeout");
    await expect(card).toBeVisible();
    const input = card.locator('input[name="runnerExecTimeoutMs"]');
    const confirm = card.getByRole("button", { name: "Confirm", exact: true });
    await expect(input).toHaveValue("90000");
    await expect(confirm).toBeEnabled();

    // Empty and out-of-range required input are refused before any preview/decision write.
    await input.fill("");
    await expect(confirm).toBeDisabled();
    await input.fill("-5");
    await expect(confirm).toBeDisabled();
    expect(calls.filter((call) => call.operation.endsWith("/preview") || call.operation.endsWith("/decision"))).toEqual([]);

    // Correcting the value previews once; a stale server revision rejects the decision but keeps data unchanged.
    await input.fill("93000");
    await expect(confirm).toBeEnabled();
    await expect.poll(() => calls.filter((call) => call.operation === "/generic-timeout/preview").length).toBe(1);
    generic = { ...generic, revision: 3, stateVersion: 3 };
    await confirm.click();
    await expect(card.getByRole("alert")).toBeVisible();
    expect(calls.find((call) => call.operation === "/generic-timeout/decision")?.status).toBe(409);
    expect(generic.state).toBe("awaiting_confirmation");

    // Malformed extra field and invalid decision are rejected by the API without side effects.
    const malformed = await page.evaluate(async () => {
      const response = await fetch("/api/sessions/session-1/configuration-requests/generic-timeout/preview", {
        body: JSON.stringify({ unexpectedField: true }),
        headers: { authorization: "Bearer e2e-token", "content-type": "application/json" },
        method: "POST",
      });
      return response.status;
    });
    expect(malformed).toBe(400);
    const badDecision = await page.evaluate(async () => {
      const response = await fetch("/api/sessions/session-1/configuration-requests/generic-timeout/decision", {
        body: JSON.stringify({ decision: "maybe" }),
        headers: { authorization: "Bearer e2e-token", "content-type": "application/json" },
        method: "POST",
      });
      return response.status;
    });
    expect(badDecision).toBe(400);
    const expiredDecision = await page.evaluate(async () => {
      const response = await fetch("/api/sessions/session-1/configuration-requests/legacy-expired/decision", {
        body: JSON.stringify({ decision: "apply" }),
        headers: { authorization: "Bearer e2e-token", "content-type": "application/json" },
        method: "POST",
      });
      return response.status;
    });
    expect(expiredDecision).toBe(410);

    // Refresh reads the newer revision; corrected preview+double-click decision succeeds exactly once.
    generic = { ...generic, allowedActions: ["preview", "apply", "dismiss"], revision: 4, state: "awaiting_confirmation", stateVersion: 4 };
    await page.reload();
    await page.locator(".side-session-name", { hasText: "Generic config session" }).click();
    const retryCard = page.locator("#configuration-request-generic-timeout");
    await expect(retryCard).toBeVisible();
    const previewsBeforeRetry = calls.filter((call) => call.operation === "/generic-timeout/preview").length;
    await retryCard.locator('input[name="runnerExecTimeoutMs"]').fill("94000");
    await expect(retryCard.getByRole("button", { name: "Confirm", exact: true })).toBeEnabled();
    await expect.poll(() => calls.filter((call) => call.operation === "/generic-timeout/preview").length).toBe(previewsBeforeRetry + 1);
    const decisionsBefore = calls.filter((call) => call.operation === "/generic-timeout/decision").length;
    await retryCard.getByRole("button", { name: "Confirm", exact: true }).evaluate((button) => {
      (button as HTMLButtonElement).click();
      (button as HTMLButtonElement).click();
    });
    await expect(retryCard).toHaveCount(0);
    await expect.poll(() => calls.filter((call) => call.operation === "/generic-timeout/decision").length).toBe(decisionsBefore + 1);
    expect(generic.state).toBe("applied");
    await page.reload();
    await page.locator(".side-session-name", { hasText: "Generic config session" }).click();
    await expect(page.locator(".conversation-configuration-record")).toContainText("Configure timeouts · Saved");
    expect(genericSession.state.overrides?.enabledConnectorIds).toBeUndefined();
  } finally {
    await page.unroute(routeMatcher);
  }
});
