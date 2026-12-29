// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { expect, type Page, type TestInfo } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { apiBaseUrl, authorizationHeader } from "../../../test/e2e-auth.ts";
import {
  cleanupJourney,
  createProjectAndSession,
  waitForRunTerminal,
} from "../../../test/helpers/journeys.ts";
import type { JourneyFixture } from "../../../test/helpers/journeys.ts";
import { scriptedModel } from "../../../test/helpers/scripted-model.ts";
import { openProjectSession, requireRealStack, seedToken, sendUserMessage, test } from "./benchmark-support.ts";

test.use({ locale: "en-US" });

type JsonObject = Record<string, any>;
type ApiJson = JsonObject | JsonObject[] | null;

interface ApiResult {
  status: number;
  ok: boolean;
  text: string;
  json: ApiJson;
  headers: Record<string, string>;
}

interface RawApiOptions {
  headers?: Record<string, string>;
  data?: string | Buffer;
  timeoutMs?: number;
}

interface CapturedExchange {
  method: string;
  path: string;
  requestBody: JsonObject | null;
  status: number;
  responseBody: JsonObject | null;
}

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../../..");

function asObject(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
}

function parseJson(text: string): ApiJson {
  if (!text) return null;
  try {
    return JSON.parse(text) as ApiJson;
  } catch {
    return null;
  }
}

function messageList(session: JsonObject): JsonObject[] {
  return Array.isArray(session.messages) ? session.messages as JsonObject[] : [];
}

function messageBodies(session: JsonObject): Array<{ role: string; content: string }> {
  return messageList(session).map((message) => ({
    role: String(message.role ?? ""),
    content: String(message.content ?? ""),
  }));
}

function writeEvidence(testInfo: TestInfo, relativePath: string, value: unknown): void {
  const target = testInfo.outputPath("evidence", relativePath);
  mkdirSync(dirname(target), { recursive: true });
  if (Buffer.isBuffer(value)) writeFileSync(target, value);
  else if (typeof value === "string") writeFileSync(target, value);
  else writeFileSync(target, JSON.stringify(value, null, 2));
}

async function screenshot(page: Page, testInfo: TestInfo, relativePath: string, name: string): Promise<void> {
  const target = testInfo.outputPath("evidence", relativePath);
  mkdirSync(dirname(target), { recursive: true });
  await page.screenshot({ path: target });
  await testInfo.attach(name, { path: target, contentType: "image/png" });
}

async function apiRequest(page: Page, method: string, path: string, options: RawApiOptions = {}): Promise<ApiResult> {
  const headers: Record<string, string> = {
    ...authorizationHeader(),
    ...(options.headers ?? {}),
  };
  const response = await page.request.fetch(`${apiBaseUrl()}${path}`, {
    method,
    headers,
    data: options.data,
    timeout: options.timeoutMs ?? 120_000,
  });
  const text = await response.text();
  return {
    status: response.status(),
    ok: response.ok(),
    text,
    json: parseJson(text),
    headers: response.headers(),
  };
}

async function readSession(page: Page, sessionId: string): Promise<JsonObject> {
  const result = await apiRequest(page, "GET", `/api/sessions/${encodeURIComponent(sessionId)}`);
  expect(result.status, `read session ${sessionId}: ${result.text}`).toBe(200);
  return asObject(result.json);
}

async function listProjectSessions(page: Page, projectId: string): Promise<JsonObject[]> {
  const result = await apiRequest(page, "GET", `/api/projects/${encodeURIComponent(projectId)}/sessions?state=all`);
  expect(result.status, `list project sessions ${projectId}: ${result.text}`).toBe(200);
  return Array.isArray(result.json) ? result.json as JsonObject[] : [];
}

async function openSessionViaSidebar(
  page: Page,
  projectName: string,
  sessionId: string,
  options: { expectComposer?: boolean } = {},
): Promise<void> {
  const session = await readSession(page, sessionId);
  const project = page.locator(".side-project-toggle").filter({
    has: page.getByText(projectName, { exact: true }),
  });
  await expect(project, `project ${projectName} is in the sidebar`).toBeVisible({ timeout: 30_000 });
  if (await project.getAttribute("aria-expanded") === "false") await project.click();
  const group = project.locator("xpath=../..");
  const row = group.locator(".side-row.side-sub").filter({
    has: page.locator(".side-session-name").and(page.getByText(String(session.title), { exact: true })),
  });
  await expect(row, `session ${String(session.title)} is in the sidebar`).toBeVisible({ timeout: 30_000 });
  await row.locator(".side-session").click();
  await expect(row).toHaveClass(/\bis-active\b/, { timeout: 30_000 });
  await expect(page.locator("main[data-session-id]")).toHaveAttribute("data-session-id", sessionId, { timeout: 30_000 });
  if (options.expectComposer ?? true) {
    await expect(page.locator("#composer-textarea")).toBeEditable({ timeout: 30_000 });
  }
}

async function waitOperation(
  page: Page,
  sourceSessionId: string,
  operationId: string,
  timeout = 180_000,
): Promise<JsonObject> {
  let latest: JsonObject | undefined;
  await expect.poll(async () => {
    const result = await apiRequest(
      page,
      "GET",
      `/api/sessions/${encodeURIComponent(sourceSessionId)}/research-continuations/${encodeURIComponent(operationId)}`,
    );
    if (result.status !== 200) return `http-${result.status}`;
    latest = asObject(result.json);
    return String(latest.state ?? "");
  }, {
    timeout,
    intervals: [200, 500, 1_000],
    message: `research operation ${operationId} should reach a terminal state`,
  }).toMatch(/^(ready|failed)$/);
  if (latest?.state !== "ready") throw new Error(`research operation ${operationId} failed: ${JSON.stringify(latest)}`);
  return latest;
}

async function waitExportCompleted(page: Page, projectId: string, taskId: string, timeout = 180_000): Promise<JsonObject> {
  let latest: JsonObject | undefined;
  await expect.poll(async () => {
    const result = await apiRequest(
      page,
      "GET",
      `/api/projects/${encodeURIComponent(projectId)}/research-package/exports/${encodeURIComponent(taskId)}`,
    );
    if (result.status !== 200) return `http-${result.status}`;
    latest = asObject(result.json);
    return String(latest.status ?? "");
  }, {
    timeout,
    intervals: [200, 500, 1_000],
    message: `export task ${taskId} should reach a terminal state`,
  }).toMatch(/^(completed|failed|canceled)$/);
  if (latest?.status !== "completed") throw new Error(`export task ${taskId} did not complete: ${JSON.stringify(latest)}`);
  return latest;
}

async function captureEnvironment(page: Page, exchanges: CapturedExchange[]): Promise<JsonObject> {
  const health = await apiRequest(page, "GET", "/api/health");
  const connection = await apiRequest(page, "GET", "/api/hyperbot/connection");
  let sourceHead: string | null = null;
  try {
    sourceHead = execFileSync("git", ["-C", REPO_ROOT, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    sourceHead = null;
  }
  const environment = {
    recordedAt: new Date().toISOString(),
    apiBaseUrl: apiBaseUrl(),
    sourceHead,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    backend: process.env.CI_E2E_BACKEND ?? null,
    hyperbotHome: process.env.SCIENCE_E2E_HYPERBOT_HOME ?? null,
    hyperbotPython: process.env.SCIENCE_E2E_HYPERBOT_PYTHON ?? null,
    health: { status: health.status, body: health.json },
    hyperbotConnection: { status: connection.status, body: connection.json },
    exchanges,
  };
  return environment;
}

async function exportAndImportPackage(
  page: Page,
  sourceProjectId: string,
  sourceSessionId: string,
  importProjectId: string,
  exchanges: CapturedExchange[],
): Promise<{
  previewRevision: unknown;
  exportTask: JsonObject;
  packageBytes: Buffer;
  packageSha256: string;
  receipt: JsonObject;
  importedSessionIds: string[];
}> {
  const previewPath = `/api/projects/${encodeURIComponent(sourceProjectId)}/research-package/preview?sessionId=${encodeURIComponent(sourceSessionId)}&level=complete&includeFullTrajectory=0&includeFullMemoryGraph=0`;
  const preview = await apiRequest(page, "GET", previewPath);
  expect(preview.status, `package preview failed: ${preview.text}`).toBe(200);
  const previewJson = asObject(preview.json);
  const previewRevision = previewJson.revision;
  expect(previewRevision, "package preview exposes a revision").toBeTruthy();
  exchanges.push({
    method: "GET",
    path: previewPath,
    requestBody: null,
    status: preview.status,
    responseBody: { revision: previewRevision },
  });

  const exportBody = {
    sessionId: sourceSessionId,
    level: "complete",
    revision: previewRevision,
    includeFullTrajectory: false,
    includeFullMemoryGraph: false,
  };
  const started = await apiRequest(
    page,
    "POST",
    `/api/projects/${encodeURIComponent(sourceProjectId)}/research-package/exports`,
    { headers: { "content-type": "application/json" }, data: JSON.stringify(exportBody) },
  );
  expect(started.status, `export start failed: ${started.text}`).toBe(202);
  const startedJson = asObject(started.json);
  const taskId = String(startedJson.id ?? startedJson.taskId ?? "");
  expect(taskId, "export start returns a task id").toBeTruthy();
  exchanges.push({
    method: "POST",
    path: `/api/projects/${encodeURIComponent(sourceProjectId)}/research-package/exports`,
    requestBody: exportBody,
    status: started.status,
    responseBody: startedJson,
  });

  const exportTask = await waitExportCompleted(page, sourceProjectId, taskId);
  const downloadPath = `/api/projects/${encodeURIComponent(sourceProjectId)}/research-package/exports/${encodeURIComponent(taskId)}/download`;
  const downloadResponse = await page.request.fetch(`${apiBaseUrl()}${downloadPath}`, {
    headers: authorizationHeader(),
    timeout: 120_000,
  });
  expect(downloadResponse.ok(), `download export ${taskId} failed with ${downloadResponse.status()}`).toBe(true);
  const packageBytes = Buffer.from(await downloadResponse.body());
  expect(packageBytes.length, "downloaded package is not empty").toBeGreaterThan(0);
  const packageSha256 = createHash("sha256").update(packageBytes).digest("hex");
  exchanges.push({
    method: "GET",
    path: downloadPath,
    requestBody: null,
    status: downloadResponse.status(),
    responseBody: {
      bytes: packageBytes.length,
      sha256: packageSha256,
      contentType: downloadResponse.headers()["content-type"] ?? null,
    },
  });

  const importPath = `/api/projects/${encodeURIComponent(importProjectId)}/research-package/import`;
  const imported = await apiRequest(page, "POST", importPath, {
    headers: { "content-type": "application/octet-stream" },
    data: packageBytes,
    timeoutMs: 180_000,
  });
  expect(imported.status, `package import failed: ${imported.text}`).toBe(201);
  const receipt = asObject(imported.json);
  const importedSessionIds = Array.isArray(receipt.importedSessionIds)
    ? receipt.importedSessionIds.map((id: unknown) => String(id))
    : [];
  expect(importedSessionIds.length, "import returns the created evidence snapshot session").toBeGreaterThan(0);
  exchanges.push({
    method: "POST",
    path: importPath,
    requestBody: { bytes: packageBytes.length, sha256: packageSha256 },
    status: imported.status,
    responseBody: receipt,
  });

  return { previewRevision, exportTask, packageBytes, packageSha256, receipt, importedSessionIds };
}

/**
 * E2E-META
 * Purpose: Research package continuations and branches stay attributed to their own operation and target while concurrent clicks, lost responses, and delayed polling race.
 * Steps:
 *   1. Create a source session with two completed turns, export it, and import the evidence snapshot into a second project.
 *   2. On two tabs, drop both the continuation and branch responses and retry the same requestIds concurrently.
 *   3. Verify each retry maps to the same operation, the branch is the exact anchor prefix, the continuation is its own copy, and the imported snapshot is unchanged.
 *   4. Continue the copy independently, then start a fresh continuation and hold its first poll while the user opens another session.
 *   5. Verify the late poll does not navigate the user away from the session they opened.
 * Environment: Isolated desktop stack with the real API, desktop UI and HyperBot runner.
 * Type: mocked
 * LLM: Local scripted OpenAI-compatible HTTP model; the desktop, API, continuation restore and branch copy are not mocked.
 * WebSearch: none
 * PaperSources: Synthetic source material only; no public literature service is called.
 * MCP: none
 * OtherExternal: none; real local API, browser, session store and research package export/import.
 * Credentials: E2E_API_TOKEN and the shared stack's HyperBot model token from the environment.
 * CostSideEffects: No billable API calls; temporary projects and model removed in finally.
 */
test(
  "PKG-RACE-02 concurrent continuation and branch survive lost responses and stale polls",
  { tag: ["@mocked", "@category:e2e", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@fixture:research"] },
  async ({ page, context, journey }, testInfo) => {
    test.setTimeout(420_000);
    await requireRealStack(testInfo);
    journey.scenario({
      goal: "Keep continuation and branch operations attributed while responses are lost and an old continuation poll resolves late",
      preconditions: ["desktop stack with real API", "imported evidence snapshot", "two browser tabs"],
    });

    const exchanges: CapturedExchange[] = [];
    const stamp = Date.now();
    const stub = await scriptedModel([
      [{ text: "PKG-RACE-02 first reply." }],
      [{ text: "PKG-RACE-02 second reply." }],
      [{ text: "PKG-RACE-02 third reply." }],
    ]);
    let sourceFixture: JourneyFixture | undefined;
    let importFixture: JourneyFixture | undefined;
    try {
      sourceFixture = await createProjectAndSession(page, {
        approvalMode: "always_allow",
        model: {
          apiToken: stub.apiToken,
          baseUrl: stub.baseUrl,
          model: stub.model,
          name: `PKG-RACE-02 model ${stamp}`,
        },
        projectName: `PKG-RACE-02 source ${stamp}`,
        sessionTitle: "PKG-RACE-02 source session",
      });
      const sourceId = sourceFixture.session.id;
      const sourceProjectId = sourceFixture.project.id;

      await openProjectSession(page, sourceFixture);
      await expect(page.locator("main[data-session-id]")).toHaveAttribute("data-session-id", sourceId, { timeout: 30_000 });
      const firstRun = await sendUserMessage(page, sourceId, "PKG-RACE-02 first request");
      expect((await waitForRunTerminal(page, sourceId, firstRun.id, 180_000)).status).toBe("completed");
      const secondRun = await sendUserMessage(page, sourceId, "PKG-RACE-02 second request");
      expect((await waitForRunTerminal(page, sourceId, secondRun.id, 180_000)).status).toBe("completed");
      await expect(page.locator(".message.assistant")).toHaveCount(2, { timeout: 30_000 });

      const sourceBefore = await readSession(page, sourceId);
      const sourceMessagesBefore = messageList(sourceBefore);
      expect(sourceMessagesBefore.length, "source session stores both completed turns").toBe(4);
      const anchorIndex = sourceMessagesBefore.findIndex((message) => message.role === "assistant");
      expect(anchorIndex, "the source contains a completed assistant anchor").toBe(1);
      const anchor = sourceMessagesBefore[anchorIndex]!;

      importFixture = await createProjectAndSession(page, {
        projectName: `PKG-RACE-02 import ${stamp}`,
        sessionTitle: "PKG-RACE-02 import session",
      });
      const importProjectId = importFixture.project.id;
      const importedBaselineId = importFixture.session.id;
      const imported = await exportAndImportPackage(page, sourceProjectId, sourceId, importProjectId, exchanges);
      expect(imported.importedSessionIds.length, "one complete package produces one imported snapshot").toBe(1);
      const importedSnapshotId = imported.importedSessionIds[0]!;
      expect(importedSnapshotId, "imported snapshot is distinct from the import baseline").not.toBe(importedBaselineId);

      const importedSessionsBefore = await listProjectSessions(page, importProjectId);
      expect(importedSessionsBefore.map((session) => session.id).sort(), "import adds exactly the baseline and the snapshot").toEqual(
        [importedBaselineId, importedSnapshotId].sort(),
      );
      const snapshotBefore = await readSession(page, importedSnapshotId);
      expect(snapshotBefore.researchSnapshot?.role, "imported session is marked as an imported evidence snapshot").toBe("imported_snapshot");
      expect(snapshotBefore.researchSnapshot?.state, "imported snapshot completes restoration").toBe("ready");
      const snapshotMessagesBefore = messageList(snapshotBefore);
      expect(messageBodies(snapshotBefore), "imported snapshot carries the four source messages").toEqual(
        messageBodies(sourceBefore),
      );
      expect(asObject(imported.receipt.sessionMapping)[sourceId], "import receipt maps the source session to the imported snapshot").toBe(importedSnapshotId);
      const snapshotSnapshotBefore = JSON.stringify(snapshotBefore.researchSnapshot);

      await openProjectSession(page, importFixture);
      await openSessionViaSidebar(page, String(importFixture.project.name), importedSnapshotId, { expectComposer: false });
      await expect(page.locator(".research-package-resume")).toBeVisible({ timeout: 30_000 });
      await expect(page.locator("#composer-textarea")).toBeHidden({ timeout: 20_000 });

      const branchPage = await context.newPage();
      await seedToken(branchPage);
      await branchPage.goto("/");
      await expect(branchPage.getByText("ScienceDiscovery").first()).toBeVisible({ timeout: 30_000 });
      await openSessionViaSidebar(branchPage, String(sourceFixture.project.name), sourceId);
      await expect(branchPage.locator(".message.assistant")).toHaveCount(2, { timeout: 30_000 });
      const replyMenus = branchPage.getByRole("button", { name: /^(Reply menu|回复菜单)$/ });
      await expect(replyMenus, "both completed assistant turns offer a reply menu").toHaveCount(2);
      await replyMenus.nth(0).click();
      await branchPage.getByRole("menuitem", { name: /^(Create branch chat|创建新分支聊天)$/ }).click();
      const branchDialog = branchPage.getByRole("dialog");
      await expect(branchDialog).toBeVisible({ timeout: 20_000 });
      const branchConfirm = branchDialog.getByRole("button", { name: /^(Create branch chat|创建新分支聊天)$/ });
      await expect(branchConfirm).toBeEnabled({ timeout: 20_000 });
      const continueButton = page.locator(".research-package-resume").getByRole("button", { name: /^(Continue chatting|继续聊天)$/ });
      await expect(continueButton).toBeEnabled({ timeout: 20_000 });

      // Drop the first response on each tab, but only after both requests reached the real API.
      const continuationPath = `/api/sessions/${encodeURIComponent(importedSnapshotId)}/research-continuations`;
      const branchPath = `/api/sessions/${encodeURIComponent(sourceId)}/conversation-branches`;
      const continuationRoute = `**${continuationPath}`;
      const branchRoute = `**${branchPath}`;
      let firstContinuationRequest: JsonObject | null = null;
      let firstBranchRequest: JsonObject | null = null;
      let firstContinuationResponse: { status: number; text: string; json: JsonObject } | null = null;
      let firstBranchResponse: { status: number; text: string; json: JsonObject } | null = null;
      let barrierArrivals = 0;
      let releaseBarrier: () => void = () => undefined;
      const barrier = new Promise<void>((resolveBarrier) => { releaseBarrier = resolveBarrier; });
      const arriveAtBarrier = () => {
        barrierArrivals += 1;
        if (barrierArrivals === 2) releaseBarrier();
      };

      await page.route(continuationRoute, async (route) => {
        if (route.request().method() !== "POST" || firstContinuationRequest) {
          await route.continue();
          return;
        }
        firstContinuationRequest = asObject(route.request().postDataJSON());
        const response = await route.fetch();
        const text = await response.text();
        firstContinuationResponse = { status: response.status(), text, json: asObject(parseJson(text)) };
        arriveAtBarrier();
        await barrier;
        await route.abort("failed");
      });
      await branchPage.route(branchRoute, async (route) => {
        if (route.request().method() !== "POST" || firstBranchRequest) {
          await route.continue();
          return;
        }
        firstBranchRequest = asObject(route.request().postDataJSON());
        const response = await route.fetch();
        const text = await response.text();
        firstBranchResponse = { status: response.status(), text, json: asObject(parseJson(text)) };
        arriveAtBarrier();
        await barrier;
        await route.abort("failed");
      });

      await Promise.all([
        continueButton.click(),
        branchConfirm.click(),
      ]);

      const continuationAlert = page.locator(".research-package-error[role='alert']").last();
      const branchAlert = branchDialog.locator(".research-package-error[role='alert']").last();
      await expect(continuationAlert, "a lost continuation response leaves an actionable error without navigating").toBeVisible({ timeout: 30_000 });
      await expect(branchAlert, "a lost branch response leaves an actionable error in the dialog").toBeVisible({ timeout: 30_000 });
      await expect(continueButton).toBeEnabled({ timeout: 20_000 });
      await expect(branchConfirm).toBeEnabled({ timeout: 20_000 });
      const firstContReq = firstContinuationRequest as unknown as JsonObject | null;
      const firstBrReq = firstBranchRequest as unknown as JsonObject | null;
      const firstContResp = firstContinuationResponse as unknown as { status: number; text: string; json: JsonObject } | null;
      const firstBrResp = firstBranchResponse as unknown as { status: number; text: string; json: JsonObject } | null;
      expect(firstContResp?.status, "first continuation request reached the real API").toBe(202);
      expect(firstBrResp?.status, "first branch request reached the real API").toBe(202);

      // Retry both operations concurrently; each retry must reuse the original requestId.
      const continuationRetryResponse = page.waitForResponse((response) =>
        response.request().method() === "POST"
        && new URL(response.url()).pathname === continuationPath, { timeout: 30_000 });
      const branchRetryResponse = branchPage.waitForResponse((response) =>
        response.request().method() === "POST"
        && new URL(response.url()).pathname === branchPath, { timeout: 30_000 });
      await Promise.all([
        (async () => { await continueButton.click(); })(),
        (async () => { await branchConfirm.click(); })(),
      ]);
      const [continuationRetry, branchRetry] = await Promise.all([
        continuationRetryResponse,
        branchRetryResponse,
      ]);
      expect(continuationRetry.status(), "continuation retry is accepted").toBe(202);
      expect(branchRetry.status(), "branch retry is accepted").toBe(202);
      const continuationRetryBody = asObject(continuationRetry.request().postDataJSON());
      const branchRetryBody = asObject(branchRetry.request().postDataJSON());
      const continuationRetryJson = asObject(await continuationRetry.json());
      const branchRetryJson = asObject(await branchRetry.json());

      expect(continuationRetryBody.requestId, "continuation retry keeps the original requestId").toBe(firstContReq?.requestId);
      expect(branchRetryBody.requestId, "branch retry keeps the original requestId").toBe(firstBrReq?.requestId);
      expect(branchRetryBody.messageId, "branch request targets the clicked assistant message").toBe(anchor.id);
      expect(firstBrReq?.messageId, "first branch request targets the clicked assistant message").toBe(anchor.id);
      expect(continuationRetryJson.id, "continuation retry resolves to the first operation id").toBe(firstContResp?.json.id);
      expect(branchRetryJson.id, "branch retry resolves to the first operation id").toBe(firstBrResp?.json.id);
      expect(continuationRetryJson.sourceSessionId, "continuation operation belongs to the imported snapshot").toBe(importedSnapshotId);
      expect(branchRetryJson.sourceSessionId, "branch operation belongs to the source session").toBe(sourceId);
      expect(branchRetryJson.sourceMessageId, "branch operation records the anchor message").toBe(anchor.id);
      const continuationOperationId = String(continuationRetryJson.id ?? "");
      const branchOperationId = String(branchRetryJson.id ?? "");
      expect(continuationOperationId).toBeTruthy();
      expect(branchOperationId).toBeTruthy();
      expect(continuationOperationId, "continuation and branch operations are distinct").not.toBe(branchOperationId);

      const continuationReady = await waitOperation(page, importedSnapshotId, continuationOperationId);
      const branchReady = await waitOperation(page, sourceId, branchOperationId);
      const continuationSessionId = String(continuationReady.entrySessionId ?? "");
      const branchSessionId = String(branchReady.entrySessionId ?? "");
      expect(continuationSessionId, "continuation operation names its entry session").toBeTruthy();
      expect(branchSessionId, "branch operation names its entry session").toBeTruthy();
      expect(Array.isArray(continuationReady.sessionIds) && continuationReady.sessionIds.length, "continuation creates exactly one session").toBe(1);
      expect(Array.isArray(branchReady.sessionIds) && branchReady.sessionIds.length, "branch creates exactly one session").toBe(1);

      await expect(page.locator("main[data-session-id]"), "the continuation tab opens the new session").toHaveAttribute("data-session-id", continuationSessionId, { timeout: 30_000 });
      await expect(branchPage.locator("main[data-session-id]"), "the branch tab opens the new branch").toHaveAttribute("data-session-id", branchSessionId, { timeout: 30_000 });

      const continuationSession = await readSession(page, continuationSessionId);
      expect(continuationSessionId, "continuation entry is distinct from the imported snapshot").not.toBe(importedSnapshotId);
      expect(continuationSession.researchSnapshot?.role, "continuation session is a research copy").toBe("research_copy");
      expect(continuationSession.researchSnapshot?.sourceSnapshotSessionId, "continuation copy keeps the package original source session id").toBe(sourceId);
      expect(messageBodies(continuationSession), "continuation copy starts with the imported snapshot messages").toEqual(snapshotMessagesBefore.map((message) => ({
        role: String(message.role ?? ""),
        content: String(message.content ?? ""),
      })));

      const branchSession = await readSession(page, branchSessionId);
      const branchMessages = messageList(branchSession);
      const branchPrefix = sourceMessagesBefore.slice(0, anchorIndex + 1);
      expect(messageBodies(branchSession), "branch is exactly the source prefix through the anchor").toEqual(
        branchPrefix.map((message) => ({ role: String(message.role ?? ""), content: String(message.content ?? "") })),
      );
      expect(branchMessages.length, "branch stops at the anchor").toBe(anchorIndex + 1);
      expect(branchSession.researchSnapshot?.role, "branch is a research copy").toBe("research_copy");
      expect(branchSession.researchSnapshot?.sourceSnapshotSessionId, "branch copy records the source session").toBe(sourceId);
      expect(branchSession.conversationBranch?.sourceSessionId, "branch records its source session").toBe(sourceId);
      expect(branchSession.conversationBranch?.sourceMessageId, "branch records its anchor message").toBe(anchor.id);
      expect(branchMessages[anchorIndex]?.id, "branch copies the anchor into a new message id").not.toBe(anchor.id);

      const sourceAfterBranch = await readSession(page, sourceId);
      expect(messageList(sourceAfterBranch).map((message) => message.id), "branching leaves source messages untouched").toEqual(
        sourceMessagesBefore.map((message) => message.id),
      );
      const snapshotAfterBranch = await readSession(page, importedSnapshotId);
      expect(JSON.stringify(snapshotAfterBranch.researchSnapshot), "branching leaves the imported snapshot metadata untouched").toBe(snapshotSnapshotBefore);
      expect(messageList(snapshotAfterBranch).map((message) => message.id), "branching leaves the imported snapshot messages untouched").toEqual(
        snapshotMessagesBefore.map((message) => message.id),
      );

      const sourceSessionsAfterRace = await listProjectSessions(page, sourceProjectId);
      const importSessionsAfterRace = await listProjectSessions(page, importProjectId);
      expect(sourceSessionsAfterRace.map((session) => session.id).sort(), "the source project gains one branch session").toEqual([sourceId, branchSessionId].sort());
      expect(importSessionsAfterRace.map((session) => session.id).sort(), "the import project gains one continuation session").toEqual(
        [importedBaselineId, importedSnapshotId, continuationSessionId].sort(),
      );

      writeEvidence(testInfo, "continuation/race.json", {
        requestId: continuationRetryBody.requestId,
        firstRequest: { body: firstContReq, status: firstContResp?.status, response: firstContResp?.json },
        retryRequest: continuationRetryBody,
        retryResponse: { status: continuationRetry.status(), body: continuationRetryJson },
        operation: continuationReady,
        entrySessionId: continuationSessionId,
        restoredMessages: messageBodies(continuationSession),
        snapshotUnchanged: true,
      });
      writeEvidence(testInfo, "branch/race.json", {
        anchorMessageId: anchor.id,
        anchorIndex,
        requestId: branchRetryBody.requestId,
        firstRequest: { body: firstBrReq, status: firstBrResp?.status, response: firstBrResp?.json },
        retryRequest: branchRetryBody,
        retryResponse: { status: branchRetry.status(), body: branchRetryJson },
        operation: branchReady,
        branchSessionId,
        branchMessages: branchMessages.map((message) => ({ id: message.id, role: message.role, content: message.content })),
        branchMetadata: branchSession.conversationBranch,
        branchSnapshot: branchSession.researchSnapshot,
        sourceMessageIdsUnchanged: messageList(sourceAfterBranch).map((message) => message.id),
        sessionsAfterRace: {
          sourceProject: sourceSessionsAfterRace.map((session) => ({ id: session.id, role: session.researchSnapshot?.role })),
          importProject: importSessionsAfterRace.map((session) => ({ id: session.id, role: session.researchSnapshot?.role })),
        },
      });
      writeEvidence(testInfo, "import/race.json", {
        sourceSessionId: sourceId,
        importProjectId,
        importedBaselineId,
        importedSnapshotId,
        package: {
          bytes: imported.packageBytes.length,
          sha256: imported.packageSha256,
          exportTask: imported.exportTask,
        },
        receipt: imported.receipt,
        importedSessionsBefore: importedSessionsBefore.map((session) => ({ id: session.id, role: session.researchSnapshot?.role })),
        importedSnapshot: {
          role: snapshotBefore.researchSnapshot?.role,
          state: snapshotBefore.researchSnapshot?.state,
          sourceSnapshotSessionId: snapshotBefore.researchSnapshot?.sourceSnapshotSessionId,
          messages: snapshotMessagesBefore.map((message) => ({ id: message.id, role: message.role, content: message.content })),
        },
      });

      await screenshot(page, testInfo, "screenshots/continuation-open.png", "continuation-open");
      await screenshot(branchPage, testInfo, "screenshots/branch-open.png", "branch-open");

      // The continuation is writable on its own: a follow-up changes only this copy.
      await expect(page.locator("#composer-textarea")).toBeEditable({ timeout: 30_000 });
      const continuationRun = await sendUserMessage(page, continuationSessionId, "PKG-RACE-02 continuation independence");
      expect((await waitForRunTerminal(page, continuationSessionId, continuationRun.id, 180_000)).status).toBe("completed");
      const continuationAfterFollowup = await readSession(page, continuationSessionId);
      const continuationMessagesAfter = messageList(continuationAfterFollowup);
      expect(continuationMessagesAfter.length, "follow-up message adds new turns to the continuation only").toBeGreaterThan(snapshotMessagesBefore.length);
      expect(continuationMessagesAfter.slice(0, snapshotMessagesBefore.length).map((message) => message.content), "the continuation keeps its imported prefix").toEqual(
        snapshotMessagesBefore.map((message) => message.content),
      );
      expect(String(continuationMessagesAfter[continuationMessagesAfter.length - 2]?.content ?? ""), "the continuation stores the follow-up prompt").toContain("PKG-RACE-02 continuation independence");
      const snapshotAfterFollowup = await readSession(page, importedSnapshotId);
      expect(JSON.stringify(snapshotAfterFollowup.researchSnapshot), "the imported snapshot stays immutable after a continuation follow-up").toBe(snapshotSnapshotBefore);
      expect(messageList(snapshotAfterFollowup).map((message) => message.id), "the imported snapshot messages stay immutable after a continuation follow-up").toEqual(
        snapshotMessagesBefore.map((message) => message.id),
      );
      const branchAfterFollowup = await readSession(page, branchSessionId);
      expect(messageList(branchAfterFollowup).map((message) => message.id), "the branch stays independent from the continuation follow-up").toEqual(
        branchMessages.map((message) => message.id),
      );
      const sourceAfterFollowup = await readSession(page, sourceId);
      expect(messageList(sourceAfterFollowup).map((message) => message.id), "the source stays independent from the continuation follow-up").toEqual(
        sourceMessagesBefore.map((message) => message.id),
      );
      writeEvidence(testInfo, "continuation/independence.json", {
        followupRun: continuationRun,
        continuationMessages: continuationMessagesAfter.map((message) => ({ id: message.id, role: message.role, content: message.content })),
        snapshotMessageIds: messageList(snapshotAfterFollowup).map((message) => message.id),
        branchMessageIds: messageList(branchAfterFollowup).map((message) => message.id),
        sourceMessageIds: messageList(sourceAfterFollowup).map((message) => message.id),
      });

      // Fresh continuation: hold the first poll on the client while the user opens another session.
      await openSessionViaSidebar(page, String(importFixture.project.name), importedSnapshotId, { expectComposer: false });
      await expect(page.locator(".research-package-resume")).toBeVisible({ timeout: 30_000 });
      await expect(page.locator("#composer-textarea")).toBeHidden({ timeout: 20_000 });
      await expect(continueButton).toBeEnabled({ timeout: 20_000 });
      await page.unroute(continuationRoute);

      let heldPoll: { url: string; status: number; body: string; json: JsonObject } | null = null;
      let releaseHeldPoll: () => void = () => undefined;
      const heldPollRelease = new Promise<void>((resolvePoll) => { releaseHeldPoll = resolvePoll; });
      let resolvePollCaptured: () => void = () => undefined;
      const pollCaptured = new Promise<void>((resolveCaptured) => { resolvePollCaptured = resolveCaptured; });
      const pollRoute = `**/api/sessions/${encodeURIComponent(importedSnapshotId)}/research-continuations/*`;
      await page.route(pollRoute, async (route) => {
        if (route.request().method() !== "GET" || heldPoll) {
          await route.continue();
          return;
        }
        const response = await route.fetch();
        const bodyBuffer = await response.body();
        const text = bodyBuffer.toString("utf8");
        heldPoll = { url: route.request().url(), status: response.status(), body: text, json: asObject(parseJson(text)) };
        resolvePollCaptured();
        await heldPollRelease;
        await route.fulfill({ status: response.status(), headers: response.headers(), body: bodyBuffer });
      });

      const secondContinuationResponse = page.waitForResponse((response) =>
        response.request().method() === "POST"
        && new URL(response.url()).pathname === continuationPath, { timeout: 30_000 });
      await continueButton.click();
      const secondContinuation = await secondContinuationResponse;
      expect(secondContinuation.status(), "fresh continuation is accepted").toBe(202);
      const secondContinuationJson = asObject(await secondContinuation.json());
      expect(secondContinuationJson.state, "a fresh continuation returns while copying").toBe("copying");
      const secondOperationId = String(secondContinuationJson.id ?? "");
      expect(secondOperationId, "fresh continuation has its own operation id").toBeTruthy();
      expect(secondOperationId, "fresh continuation is distinct from the first operation").not.toBe(continuationOperationId);
      const secondRequestId = String(asObject(secondContinuation.request().postDataJSON()).requestId ?? "");

      await expect.poll(() => heldPoll !== null, { timeout: 30_000, message: "the first continuation poll should be captured while the user switches sessions" }).toBe(true);
      const pollBeforeNavigation = heldPoll as unknown as { url: string; status: number; body: string; json: JsonObject };

      // Switch to the source session while the client is still waiting for the old poll.
      await openSessionViaSidebar(page, String(sourceFixture.project.name), sourceId, { expectComposer: true });
      await expect(page.locator("main[data-session-id]")).toHaveAttribute("data-session-id", sourceId, { timeout: 30_000 });
      const secondReady = await waitOperation(page, importedSnapshotId, secondOperationId);
      const secondSessionId = String(secondReady.entrySessionId ?? "");
      expect(secondSessionId, "fresh continuation names its entry session").toBeTruthy();
      expect(secondSessionId, "fresh continuation creates a new session").not.toBe(continuationSessionId);
      await screenshot(page, testInfo, "screenshots/delayed-poll-before-release.png", "delayed-poll-before-release");

      releaseHeldPoll();
      await page.waitForTimeout(3_000);
      const sessionAfterDelayedPoll = await page.locator("main[data-session-id]").getAttribute("data-session-id");
      const sessionsAfterDelayedPoll = await listProjectSessions(page, importProjectId);
      const snapshotAfterDelayedPoll = await readSession(page, importedSnapshotId);
      const secondSession = await readSession(page, secondSessionId);
      const bugObserved = sessionAfterDelayedPoll !== sourceId;

      writeEvidence(testInfo, "delayed-poll/race.json", {
        requestId: secondRequestId,
        startResponse: { status: secondContinuation.status(), body: secondContinuationJson },
        capturedPoll: { url: pollBeforeNavigation.url, status: pollBeforeNavigation.status, body: pollBeforeNavigation.json },
        operation: secondReady,
        secondSessionId,
        openedSessionId: sourceId,
        sessionAfterDelayedPoll,
        expectedSessionAfterDelayedPoll: sourceId,
        bugObserved,
        sessionsAfterDelayedPoll: sessionsAfterDelayedPoll.map((session) => ({ id: session.id, role: session.researchSnapshot?.role })),
        secondSessionMessages: messageBodies(secondSession),
        snapshotUnchanged: JSON.stringify(snapshotAfterDelayedPoll.researchSnapshot) === snapshotSnapshotBefore,
        expectedBehavior: "A late continuation poll must not navigate the user away from the session they opened.",
      });
      await screenshot(page, testInfo, "screenshots/delayed-poll-after.png", "delayed-poll-after");
      writeEvidence(testInfo, "summary.json", {
        sourceSessionId: sourceId,
        sourceProjectId,
        importProjectId,
        importedBaselineId,
        importedSnapshotId,
        continuationSessionId,
        branchSessionId,
        secondSessionId,
        sessionAfterDelayedPoll,
        bugObserved,
        checks: {
          retryContinuationRequestId: continuationRetryBody.requestId === firstContReq?.requestId,
          retryBranchRequestId: branchRetryBody.requestId === firstBrReq?.requestId,
          branchIsExactPrefix: branchMessages.length === anchorIndex + 1,
          continuationIsIndependent: messageList(continuationAfterFollowup).length > snapshotMessagesBefore.length,
          delayedPollKeptSession: !bugObserved,
        },
      });

      expect(
        sessionAfterDelayedPoll,
        `a delayed continuation poll must not navigate away from the session the user opened (expected ${sourceId}, got ${String(sessionAfterDelayedPoll)})`,
      ).toBe(sourceId);

      expect(secondReady.sessionIds, "fresh continuation creates exactly one session").toHaveLength(1);
      expect(sessionsAfterDelayedPoll.map((session) => session.id).sort(), "fresh continuation adds one distinct session and no duplicate").toEqual(
        [importedBaselineId, importedSnapshotId, continuationSessionId, secondSessionId].sort(),
      );
      expect(new Set(sessionsAfterDelayedPoll.map((session) => session.id)).size, "session ids remain unique").toBe(sessionsAfterDelayedPoll.length);
      expect(messageBodies(secondSession), "the fresh continuation copies the untouched snapshot, not the modified first continuation").toEqual(
        messageBodies(snapshotBefore),
      );
      expect(secondSession.researchSnapshot?.sourceSnapshotSessionId, "fresh continuation keeps the package original source session id").toBe(sourceId);
      expect(JSON.stringify(snapshotAfterDelayedPoll.researchSnapshot), "the imported snapshot stays unchanged after the delayed poll").toBe(snapshotSnapshotBefore);
      expect(messageList(snapshotAfterDelayedPoll).map((message) => message.id), "the imported snapshot messages stay unchanged after the delayed poll").toEqual(
        snapshotMessagesBefore.map((message) => message.id),
      );

      const health = await apiRequest(page, "GET", "/api/health");
      const connection = await apiRequest(page, "GET", "/api/hyperbot/connection");
      exchanges.push(
        { method: "GET", path: "/api/health", requestBody: null, status: health.status, responseBody: asObject(health.json) },
        { method: "GET", path: "/api/hyperbot/connection", requestBody: null, status: connection.status, responseBody: asObject(connection.json) },
      );
      writeEvidence(testInfo, "environment.json", await captureEnvironment(page, exchanges));
      writeEvidence(testInfo, "api/exchanges.json", exchanges);
    } finally {
      try {
        const environment = await captureEnvironment(page, exchanges).catch(() => null);
        if (environment) writeEvidence(testInfo, "environment.json", environment);
        writeEvidence(testInfo, "api/exchanges.json", exchanges);
        if (sourceFixture) await cleanupJourney(page, sourceFixture).catch(() => undefined);
        if (importFixture) await cleanupJourney(page, importFixture).catch(() => undefined);
      } finally {
        await stub.stop().catch(() => undefined);
      }
    }
  },
);
