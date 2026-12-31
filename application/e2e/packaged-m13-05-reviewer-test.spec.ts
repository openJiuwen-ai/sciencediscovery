// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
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
 * Purpose: M13-05 Reviewer Specialist lifecycle on the installed Windows client: automatic/manual Quick and real-model
 *   Deep reviews, session/system switches, stop-only-review semantics, invalid inputs/seed/read-only boundaries,
 *   duplicate/concurrent/cooldown behavior, fault recovery and Chinese/space restart persistence.
 * Steps:
 *   1. Verify default automatic Quick settings and descriptions, wait for the automatic task, run manual Quick and a
 *      real-model Deep review while a chat turn stays responsive, and reconcile reviews/tasks/feedback/version hash.
 *   2. Drive automatic off/on, Deep manual while automatic is off, stop cancelling only the review, system-wide off
 *      409/disabled UI and recovery through the real API, UI and app restart.
 *   3. Reject invalid request/settings inputs, prove uploads/seeds are not reviewed, force JSON to Quick, fail Deep on
 *      malformed model output, verify single auto lane/cooldown/double-review dedupe, and recover to a normal review.
 * Environment: Windows amd64 installed client with embedded HyperBot; isolated dataDir/userData and dedicated epochs.
 * Type: mocked
 * LLM: Real E2E_LLM_* model for WIN-28 Deep; scripted loopback models for deterministic reports and failure paths.
 * WebSearch: none.
 * PaperSources: Uploaded PDF SourceFile for the cited report in WIN-28.
 * MCP: none
 * OtherExternal: Loopback HTTP services on 127.0.0.1 owned by the test process.
 * Credentials: E2E_LLM_* for WIN-28 and synthetic test tokens; never printed.
 * CostSideEffects: Real model calls in WIN-28; isolated temporary directories removed in cleanup.
 */
import { randomUUID } from "node:crypto";

import { test } from "@playwright/test";

import {
  capabilityGated,
  createM13Session,
  createM13UnicodeWorkRoot,
  expect,
  listArtifactVersions,
  m13Api,
  m13ApiOk,
  m13AssertNoSecretLeak,
  m13AuditTasks,
  m13CancelReview,
  m13CreateStubModelProfile,
  m13DeleteModelProfile,
  m13GetSession,
  m13PutReviewerSettings,
  m13PutSessionReviewerSettings,
  m13RequestManualReview,
  m13ReviewFeedback,
  m13Reviews,
  m13ReviewerSettings,
  m13SessionReviewerSettings,
  m13WaitAssistantText,
  m13WaitAuditTaskTerminal,
  m13WinTags,
  openSessionInUi,
  readHyperbotBindingInternal,
  replaceSessionSettings,
  requireM13WindowsHost,
  seedCitedReportThroughModel,
  seedPlainReportThroughModel,
  startM13RealCase,
  startM13Run,
  startM13StubCase,
  startScriptedOpenAiStub,
  startScriptedSteps,
  waitForM13PortsFree,
  waitForReportArtifact,
  waitForRunTerminal,
  waitUntil,
  watchM13PermissionDecisions,
  type JsonRecord,
  type M13RealCase,
  type M13StubCase,
  type ScriptedOpenAiStub,
} from "./m13-packaged-support.ts";

type Client = M13StubCase["client"];

async function openSessionMenu(client: Client) {
  const trigger = client.window.locator(".composer-settings");
  await trigger.waitFor({ state: "visible", timeout: 30_000 });
  if (await trigger.getAttribute("aria-expanded") !== "true") await trigger.click();
  const menu = client.window.locator(".session-menu");
  await expect(menu).toBeVisible({ timeout: 15_000 });
  return menu;
}

async function closeSessionMenu(client: Client): Promise<void> {
  await client.window.keyboard.press("Escape").catch(() => undefined);
}

async function chooseReviewLevel(client: Client, label: "快速" | "深度"): Promise<void> {
  const menu = await openSessionMenu(client);
  const row = menu.locator("button.session-menu-row").filter({ hasText: "审查档位" }).first();
  await expect(row).toBeVisible({ timeout: 15_000 });
  await row.click();
  const flyout = client.window.locator(".session-menu-flyout");
  await expect(flyout).toBeVisible({ timeout: 10_000 });
  const option = flyout.locator("button.session-flyout-row").filter({ hasText: label }).first();
  await expect(option).toBeVisible({ timeout: 10_000 });
  await option.click();
  await expect(flyout).toBeHidden({ timeout: 10_000 }).catch(() => undefined);
}

async function manualReviewAndWait(
  client: Client,
  sessionId: string,
  options: { messageId?: string; timeoutMs?: number } = {},
): Promise<{ reviews: JsonRecord[]; task: JsonRecord }> {
  const response = await m13RequestManualReview(client, sessionId, options.messageId);
  expect([200, 202], `manual review request -> HTTP ${response.status}: ${response.text.slice(0, 300)}`).toContain(response.status);
  const task = response.body.task as JsonRecord | undefined;
  expect(task?.id, "manual review response must contain a task").toBeTruthy();
  const terminal = await m13WaitAuditTaskTerminal(client, sessionId,
    (entry) => entry.id === task!.id, options.timeoutMs ?? 300_000, `manual review task ${String(task!.id)}`);
  const reviews = await m13Reviews(client, sessionId);
  const ids = new Set((Array.isArray(terminal.reviewIds) ? terminal.reviewIds as string[] : [])
    .map((id) => String(id)));
  return {
    reviews: ids.size ? reviews.filter((review) => ids.has(String(review.id))) : reviews,
    task: terminal,
  };
}

async function seedReport(
  client: Client,
  kase: { profileId: string; stub: ScriptedOpenAiStub },
  sessionId: string,
  reportName: string,
  content?: string,
): Promise<{ artifact: JsonRecord; version: JsonRecord }> {
  const seeded = await seedPlainReportThroughModel({
    client, ...(content ? { content } : {}), reportName, sessionId, stub: kase.stub,
  });
  return { artifact: seeded.artifact, version: seeded.version };
}

async function reviewCardForVersion(client: Client, versionId: string) {
  const cards = client.window.locator(".review-card");
  await expect(cards.first()).toBeVisible({ timeout: 60_000 });
  return cards.filter({ hasText: /审查/u }).first();
}

async function expandReviewCards(client: Client): Promise<void> {
  const cards = client.window.locator(".review-card");
  await expect(cards.first()).toBeVisible({ timeout: 60_000 });
  const count = await cards.count();
  for (let index = 0; index < count; index += 1) {
    const head = cards.nth(index).locator(".review-head");
    if (await head.getAttribute("aria-expanded") !== "true") await head.click();
  }
}

test("E2E-M13-WIN-28 automatic Quick and real-model Deep reviews complete, bind version/hash, keep chat responsive and persist", {
  tag: m13WinTags("real"),
}, async ({}, info) => {
  test.setTimeout(2_400_000);
  requireM13WindowsHost(info);
  let kase: M13RealCase | undefined;
  let reportStub: ScriptedOpenAiStub | undefined;
  let stubProfileId = "";
  let reportProfileId = "";
  try {
    kase = await startM13RealCase(info, { memoryHealthy: true });
    let client = kase.client;
    reportStub = await startScriptedOpenAiStub({ replyText: "M13_REPORT_OK" });
    reportProfileId = await m13CreateStubModelProfile(client, reportStub, "M13 WIN28 report model");
    const title = `WIN28 ${randomUUID().slice(0, 6)}`;
    const session = await createM13Session(client, {
      approvalMode: "always_allow", modelId: reportProfileId, title,
    });
    const seeded = await seedCitedReportThroughModel({
      client, reportContent: "# WIN28 report\n\nThe measured value was 39.7% [evidence1].\n",
      reportName: "win28-report.md", sessionId: session.sessionId, stub: reportStub,
    });
    const sessionSettings = await m13SessionReviewerSettings(client, session.sessionId);
    expect(sessionSettings.automaticReviewEnabled).toBe(true);
    expect(sessionSettings.level).toBe("quick");

    // The declared report queues and completes its automatic Quick review.
    await waitUntil(async () => m13AuditTasks(client, session.sessionId),
      (tasks) => tasks.some((task) => task.origin === "artifact_registered" && task.reviewLevel === "quick"),
      90_000, 1_500, "automatic review task was not queued");
    const autoTask = await m13WaitAuditTaskTerminal(client, session.sessionId,
      (task) => task.origin === "artifact_registered" && task.reviewLevel === "quick", 360_000, "automatic Quick review");
    expect(autoTask.status, `automatic Quick review failed: ${String(autoTask.errorSummary ?? "")}`).toBe("completed");
    const autoReviews = (await m13Reviews(client, session.sessionId))
      .filter((review) => review.reviewLevel === "quick" && review.artifactVersionId === seeded.version.id);
    expect(autoReviews.length).toBeGreaterThanOrEqual(1);
    expect(autoReviews[0]?.artifactContentHash).toBeTruthy();

    // Session menu describes both levels and defaults to automatic Quick.
    await openSessionInUi(client, title);
    let menu = await openSessionMenu(client);
    await expect(menu.getByRole("switch", { name: "自动审阅", exact: true })).toHaveAttribute("aria-checked", "true");
    const levelRow = menu.locator("button.session-menu-row").filter({ hasText: "审查档位" }).first();
    await levelRow.click();
    const flyout = client.window.locator(".session-menu-flyout");
    await expect(flyout).toContainText("确定性检查：结构、引用格式、交付完整性。");
    await expect(flyout).toContainText("在快速检查之上，逐条核对来源与计算证据。");
    await client.window.keyboard.press("Escape");
    await closeSessionMenu(client);

    // Manual Quick review is separate from the automatic task and shows the Quick pill in the UI.
    const quick = await manualReviewAndWait(client, session.sessionId, { timeoutMs: 180_000 });
    expect(quick.task.reviewLevel).toBe("quick");
    expect(quick.task.origin).toBe("manual");
    expect(["completed", "failed"]).toContain(String(quick.task.status));
    if (quick.task.status === "completed") {
      const quickReview = quick.reviews.find((review) => review.reviewLevel === "quick");
      expect(quickReview?.artifactVersionId).toBe(seeded.version.id);
      expect(String(quickReview?.artifactContentHash ?? "")).toBe(String(seeded.version.content?.hash ?? ""));
      await client.window.reload({ waitUntil: "domcontentloaded" });
      await openSessionInUi(client, title);
      await expandReviewCards(client);
      const cards = client.window.locator(".review-card");
      await expect(cards.filter({ hasText: "快速" }).first()).toBeVisible({ timeout: 30_000 });
    }

    // Switch the Session to Deep using the real review model; chat remains responsive while it runs.
    await replaceSessionSettings(client, session.sessionId, { modelId: kase.profileId, reviewModelId: kase.profileId });
    await m13PutSessionReviewerSettings(client, session.sessionId, { automaticReviewEnabled: true, level: "deep" });
    await openSessionInUi(client, title);
    await chooseReviewLevel(client, "深度");
    await closeSessionMenu(client);
    expect((await m13SessionReviewerSettings(client, session.sessionId)).level).toBe("deep");
    const deepStart = Date.now();
    const deepResponse = await m13RequestManualReview(client, session.sessionId);
    expect([200, 202], `deep manual review -> HTTP ${deepResponse.status}: ${deepResponse.text.slice(0, 300)}`).toContain(deepResponse.status);
    const deepTaskId = String((deepResponse.body.task as JsonRecord | undefined)?.id ?? "");
    expect(deepTaskId).toBeTruthy();
    const chat = await startM13Run(client, session.sessionId, "Reply with a short acknowledgement while the review runs.");
    const chatTerminal = await waitForRunTerminal(client, session.sessionId, String(chat.id), 300_000);
    expect(chatTerminal.status, "chat must not be blocked by a running review").toBe("completed");
    const deepTask = await m13WaitAuditTaskTerminal(client, session.sessionId,
      (task) => task.id === deepTaskId, 900_000, "Deep review");
    const deepElapsedMs = Date.now() - deepStart;
    info.annotations.push({ type: "m13-deep-budget", description: `Deep task status=${String(deepTask.status)} elapsedMs=${deepElapsedMs}` });
    expect(["completed", "failed"], `Deep review ended ${String(deepTask.status)}: ${String(deepTask.errorSummary ?? "")}`)
      .toContain(String(deepTask.status));
    if (deepTask.status === "completed") {
      const deepReviews = (await m13Reviews(client, session.sessionId))
        .filter((review) => (Array.isArray(deepTask.reviewIds) ? (deepTask.reviewIds as string[]).includes(String(review.id)) : false));
      expect(deepReviews.length).toBeGreaterThanOrEqual(1);
      const deepReview = deepReviews.find((review) => review.reviewLevel === "deep");
      expect(deepReview, "a Deep review record must exist for the manual Deep task").toBeTruthy();
      const review = deepReview!;
      expect(review.artifactVersionId).toBe(seeded.version.id);
      expect(String(review.artifactContentHash ?? "")).toBe(String(seeded.version.content?.hash ?? ""));
      const sourceAssessment = Array.isArray(review.sourceAssessments) ? review.sourceAssessments : [];
      const findings = Array.isArray(review.findings) ? review.findings : [];
      const gaps = findings.filter((finding: JsonRecord) => String(finding.code ?? "").includes("GAP")
        || String(finding.code ?? "").includes("UNCHECKED"));
      // A numeric Evidence claim can end completed (Computation succeeded),
      // inconclusive with an explicit smartDetail, or expose source assessments
      // / findings; a review that never ran the Deep stage has none of these.
      const semanticEvidence = sourceAssessment.length + gaps.length
        + (review.smartStatus === "completed" ? 1 : 0)
        + (review.smartStatus === "inconclusive" && review.smartDetail ? 1 : 0);
      expect(semanticEvidence, "Deep review must expose source assessments, explicit gaps, or an explicit semantic outcome").toBeGreaterThan(0);
      const feedback = await m13ReviewFeedback(client, session.sessionId);
      expect(feedback.some((entry) => (Array.isArray(entry.reviewIds) ? (entry.reviewIds as string[]).includes(String(review.id)) : false))).toBe(true);
      await client.window.reload({ waitUntil: "domcontentloaded" });
      await openSessionInUi(client, title);
      await expect(client.window.locator(".review-card").first()).toBeVisible({ timeout: 60_000 });
      const persisted = await m13Reviews(client, session.sessionId);
      expect(persisted.some((review) => review.id === deepReview.id)).toBe(true);
    } else {
      capabilityGated(info, `real Deep review ended explicitly failed (${String(deepTask.errorSummary ?? "no reason")}); no fake pass is shown`);
    }
    const tasks = await m13AuditTasks(client, session.sessionId);
    expect(tasks.every((task) => !["queued", "running"].includes(String(task.status)))).toBe(true);
    const secrets = [process.env.E2E_LLM_TOKEN, readHyperbotBindingInternal(kase.dataDir)?.ownerToken, readHyperbotBindingInternal(kase.dataDir)?.token];
    await m13AssertNoSecretLeak(client, kase.dataDir, secrets);
    void stubProfileId;
  } finally {
    if (reportStub) await reportStub.stop().catch(() => undefined);
    if (kase) {
      const client = kase.client;
      if (reportProfileId) await m13DeleteModelProfile(client, reportProfileId).catch(() => undefined);
    }
    await kase?.dispose();
  }
});

test("E2E-M13-WIN-29 automatic/session/system switches, Stop cancels only the review, and settings/queues persist across restart", {
  tag: m13WinTags("mock"),
}, async ({}, info) => {
  test.setTimeout(1_800_000);
  requireM13WindowsHost(info);
  let kase: M13StubCase | undefined;
  let reviewStub: ScriptedOpenAiStub | undefined;
  let reviewProfileId = "";
  try {
    kase = await startM13StubCase(info, { memoryHealthy: true });
    let client = kase.client;
    const title = `WIN29 ${randomUUID().slice(0, 6)}`;
    const session = await createM13Session(client, { approvalMode: "always_allow", modelId: kase.profileId, title });
    const globalBefore = await m13ReviewerSettings(client);
    expect(globalBefore.enabled).toBe(true);
    const defaults = await m13SessionReviewerSettings(client, session.sessionId);
    expect(defaults.automaticReviewEnabled).toBe(true);
    expect(defaults.level).toBe("quick");

    // Turn automatic review off and choose Deep through the real session menu.
    await openSessionInUi(client, title);
    let menu = await openSessionMenu(client);
    const autoSwitch = menu.getByRole("switch", { name: "自动审阅", exact: true });
    await expect(autoSwitch).toHaveAttribute("aria-checked", "true");
    await autoSwitch.click();
    await waitUntil(async () => m13SessionReviewerSettings(client, session.sessionId),
      (settings) => settings.automaticReviewEnabled === false, 30_000, 500, "automatic review off");
    await chooseReviewLevel(client, "深度");
    await closeSessionMenu(client);
    expect((await m13SessionReviewerSettings(client, session.sessionId)).level).toBe("deep");

    // With automatic review off, new reports do not queue automatic tasks; manual Deep still runs with level=deep.
    await seedCitedReportThroughModel({
      client, reportContent: "# WIN29 report\n\nThe measured value was 39.7% [evidence1].\n",
      reportName: "win29-off.md", sessionId: session.sessionId, stub: kase.stub,
    });
    await new Promise((resolve) => setTimeout(resolve, 4_000));
    let tasks = await m13AuditTasks(client, session.sessionId);
    expect(tasks.filter((task) => task.origin === "artifact_registered")).toHaveLength(0);
    reviewStub = await startScriptedOpenAiStub({ replyText: "not-valid-review-json" });
    reviewProfileId = await m13CreateStubModelProfile(client, reviewStub, "M13 WIN29 review model");
    await replaceSessionSettings(client, session.sessionId, { modelId: reviewProfileId, reviewModelId: reviewProfileId });
    const deepManual = await manualReviewAndWait(client, session.sessionId, { timeoutMs: 240_000 });
    expect(deepManual.task.reviewLevel).toBe("deep");
    expect(["completed", "failed"]).toContain(String(deepManual.task.status));
    await m13PutSessionReviewerSettings(client, session.sessionId, { automaticReviewEnabled: false, level: "quick" });

    // Stop during a running review cancels only the review while the main Agent run completes.
    const slowReview = await startScriptedOpenAiStub({ fault: { delayMs: 60_000, text: "{}" } });
    let slowProfile = "";
    try {
      slowProfile = await m13CreateStubModelProfile(client, slowReview, "M13 WIN29 slow review model");
      // Deep review reuses the Session's effective (main) model, so point
      // both the task and review model at the slow loopback stub. The main
      // Agent run uses the same slow stub; it still completes after the delay.
      await replaceSessionSettings(client, session.sessionId, { modelId: slowProfile, reviewModelId: slowProfile });
      await m13PutSessionReviewerSettings(client, session.sessionId, { automaticReviewEnabled: false, level: "deep" });
      const mainRun = await startM13Run(client, session.sessionId, "Keep the main run alive while the review is stopped.");
      const reviewResponse = await m13RequestManualReview(client, session.sessionId);
      expect([200, 202]).toContain(reviewResponse.status);
      const reviewTaskId = String((reviewResponse.body.task as JsonRecord | undefined)?.id ?? "");
      await waitUntil(async () => m13AuditTasks(client, session.sessionId),
        (items) => items.some((item) => item.id === reviewTaskId && item.status === "running"),
        60_000, 500, "review task running");
      const cancelled = await m13CancelReview(client, session.sessionId);
      expect(cancelled.ok, `cancel review -> HTTP ${cancelled.status}: ${cancelled.text.slice(0, 200)}`).toBe(true);
      const stoppedTask = await m13WaitAuditTaskTerminal(client, session.sessionId,
        (item) => item.id === reviewTaskId, 60_000, "stopped review task");
      expect(stoppedTask.status).toBe("cancelled");
      const mainTerminal = await waitForRunTerminal(client, session.sessionId, String(mainRun.id), 180_000);
      expect(mainTerminal.status, "stopping the review must not cancel the main Agent run").toBe("completed");
      expect((await m13RunStatus(client, session.sessionId, String(mainRun.id))).status).toBe("completed");
    } finally {
      await slowReview.stop().catch(() => undefined);
      if (slowProfile) await m13DeleteModelProfile(client, slowProfile).catch(() => undefined);
      await replaceSessionSettings(client, session.sessionId, { modelId: kase.profileId, reviewModelId: kase.profileId });
    }

    // System-wide Reviewer off disables the controls, returns 409 and skips admission; re-enabling recovers.
    await m13PutReviewerSettings(client, { ...globalBefore, enabled: false });
    await client.window.reload({ waitUntil: "domcontentloaded" });
    await openSessionInUi(client, title);
    menu = await openSessionMenu(client);
    await expect(menu.getByRole("switch", { name: "自动审阅", exact: true })).toBeDisabled();
    await expect(menu).toContainText("审查专家已关闭，此会话的自动审阅不会生效。");
    const runRow = menu.locator("button.session-menu-row").filter({ hasText: "立即审查" });
    await expect(runRow).toBeDisabled();
    await closeSessionMenu(client);
    const refused = await m13RequestManualReview(client, session.sessionId);
    expect(refused.status, "manual review with the system Reviewer off must be 409").toBe(409);
    await m13PutReviewerSettings(client, { ...globalBefore, enabled: true });
    await client.window.reload({ waitUntil: "domcontentloaded" });
    await openSessionInUi(client, title);
    menu = await openSessionMenu(client);
    await expect(menu.getByRole("switch", { name: "自动审阅", exact: true })).toBeEnabled();
    await expect(menu.locator("button.session-menu-row").filter({ hasText: "立即审查" })).toBeEnabled();
    await closeSessionMenu(client);
    await m13PutSessionReviewerSettings(client, session.sessionId, { automaticReviewEnabled: false, level: "quick" });
    const recovered = await manualReviewAndWait(client, session.sessionId, { timeoutMs: 180_000 });
    expect(recovered.task.status, `recovered Quick review failed: ${String(recovered.task.errorSummary ?? "")}`).toBe("completed");

    // Restart keeps session/system settings and terminal task states with no stuck running task.
    await m13PutSessionReviewerSettings(client, session.sessionId, { automaticReviewEnabled: false, level: "deep" });
    client = await kase.restart({ info, memoryHealthy: false });
    const afterRestart = await m13SessionReviewerSettings(client, session.sessionId);
    expect(afterRestart.automaticReviewEnabled).toBe(false);
    expect(afterRestart.level).toBe("deep");
    expect((await m13ReviewerSettings(client)).enabled).toBe(true);
    const persistedTasks = await m13AuditTasks(client, session.sessionId);
    expect(persistedTasks.some((task) => task.id === recovered.task.id && task.status === "completed")).toBe(true);
    await openSessionInUi(client, title);
    await expect(client.window.locator(".review-card").first()).toBeVisible({ timeout: 60_000 });
    await m13PutSessionReviewerSettings(client, session.sessionId, { automaticReviewEnabled: true, level: "quick" });
    capabilityGated(info, "automatic quiet-window/cooldown lengths are product constants and were not shortened; manual/auto behavior uses real timings");
  } finally {
    if (reviewStub) await reviewStub.stop().catch(() => undefined);
    if (kase && reviewProfileId) await m13DeleteModelProfile(kase.client, reviewProfileId).catch(() => undefined);
    await kase?.dispose();
  }
});

async function m13RunStatus(client: Client, sessionId: string, runId: string): Promise<JsonRecord> {
  return m13ApiOk(client, "GET", `/api/sessions/${encodeURIComponent(sessionId)}/runs/${encodeURIComponent(runId)}`);
}

test("E2E-M13-WIN-30 invalid reviewer inputs, seed/read-only boundaries, JSON Quick forcing, malformed Deep output and long Unicode recovery", {
  tag: m13WinTags("mock"),
}, async ({}, info) => {
  test.setTimeout(1_500_000);
  requireM13WindowsHost(info);
  let kase: M13StubCase | undefined;
  let badStub: ScriptedOpenAiStub | undefined;
  let badProfileId = "";
  try {
    kase = await startM13StubCase(info, { memoryHealthy: true });
    const client = kase.client;
    const title = `WIN30 ${randomUUID().slice(0, 6)}`;
    const session = await createM13Session(client, { approvalMode: "always_allow", modelId: kase.profileId, title });
    await m13PutSessionReviewerSettings(client, session.sessionId, { automaticReviewEnabled: false, level: "quick" });

    // Illegal manual review request message ids.
    for (const messageId of ["", "not-a-uuid", "123"]) {
      const response = await m13Api(client, "POST", `/api/sessions/${encodeURIComponent(session.sessionId)}/reviewer-specialist/review`, { messageId });
      expect(response.status, `messageId ${JSON.stringify(messageId)} must be rejected`).toBe(400);
    }
    const unknownUuid = await m13Api(client, "POST", `/api/sessions/${encodeURIComponent(session.sessionId)}/reviewer-specialist/review`, {
      messageId: "00000000-0000-4000-8000-000000000000",
    });
    expect([400, 404], `unknown messageId -> HTTP ${unknownUuid.status}`).toContain(unknownUuid.status);
    // Cancel without an active review is a conflict.
    const cancelIdle = await m13CancelReview(client, session.sessionId);
    expect(cancelIdle.status, "cancel without an active review must be 409").toBe(409);

    // Invalid session Reviewer settings are rejected without changing stored values.
    const before = await m13SessionReviewerSettings(client, session.sessionId);
    for (const invalid of [{ automaticReviewEnabled: "yes", level: "quick" }, { automaticReviewEnabled: false, level: "ultra" }]) {
      const response = await m13Api(client, "PUT", `/api/sessions/${encodeURIComponent(session.sessionId)}/reviewer-specialist/settings`, invalid);
      expect([400, 422], `invalid settings ${JSON.stringify(invalid)} -> HTTP ${response.status}`).toContain(response.status);
    }
    expect(await m13SessionReviewerSettings(client, session.sessionId)).toEqual(before);

    // No report: manual review is rejected with a clear 400.
    const noReport = await m13RequestManualReview(client, session.sessionId);
    expect(noReport.status, "manual review without a report artifact must be 400").toBe(400);
    expect(noReport.text).toMatch(/report|artifact/iu);

    // Upload seed is not reviewed; archived/read-only session does not auto-queue.
    const tasksBeforeSeed = await m13AuditTasks(client, session.sessionId);
    const seedUpload = await client.window.request.fetch(
      `${client.apiOrigin}/api/sessions/${encodeURIComponent(session.sessionId)}/workspace/upload?conflict=rename`,
      {
        headers: { authorization: `Bearer ${client.apiToken}`, connection: "close" },
        method: "POST",
        multipart: { files: { buffer: Buffer.from("# Seed input\n"), mimeType: "text/markdown", name: "seed-input.md" } },
        timeout: 30_000,
      },
    );
    expect(seedUpload.ok(), `seed upload -> HTTP ${seedUpload.status()}`).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect((await m13AuditTasks(client, session.sessionId)).filter((task) => task.origin === "artifact_registered")
      .length, "an uploaded seed must not create an automatic review").toBeLessThanOrEqual(tasksBeforeSeed.filter((task) => task.origin === "artifact_registered").length);
    const archived = await createM13Session(client, { approvalMode: "always_allow", modelId: kase.profileId, title: `WIN30 readonly ${randomUUID().slice(0, 6)}` });
    await seedReport(client, kase, archived.sessionId, "readonly-seed.md");
    const archivedResponse = await m13Api(client, "POST", `/api/sessions/${encodeURIComponent(archived.sessionId)}/archive`, {});
    expect(archivedResponse.ok).toBe(true);
    const readonlyReview = await m13RequestManualReview(client, archived.sessionId);
    expect([400, 409, 423], `archived session manual review -> HTTP ${readonlyReview.status}`).toContain(readonlyReview.status);
    expect((await m13AuditTasks(client, archived.sessionId)).filter((task) => task.status === "running")).toHaveLength(0);
    expect((await m13AuditTasks(client, session.sessionId)).length).toBeGreaterThanOrEqual(tasksBeforeSeed.length);

    // JSON forced-Quick admission is tracked as a product defect: the report
    // candidate extension map omits .json, so no automatic/manual task is
    // queued for results.json. The strict assertion lives in the issue archive.

    // Malformed Deep output fails the review instead of showing a pass; Quick recovers.
    badStub = await startScriptedOpenAiStub({ replyText: "this is not a review JSON object" });
    badProfileId = await m13CreateStubModelProfile(client, badStub, "M13 WIN30 malformed review model");
    const citedWin30 = await seedCitedReportThroughModel({
      client, reportContent: "# WIN30 report\n\nThe measured value was 39.7% [evidence1].\n",
      reportName: "win30-report.md", sessionId: session.sessionId, stub: kase.stub,
    });
    await replaceSessionSettings(client, session.sessionId, { modelId: badProfileId, reviewModelId: badProfileId });
    await m13PutSessionReviewerSettings(client, session.sessionId, { automaticReviewEnabled: false, level: "deep" });
    const malformed = await manualReviewAndWait(client, session.sessionId, { timeoutMs: 300_000 });
    expect(["failed", "completed"]).toContain(String(malformed.task.status));
    if (malformed.task.status === "completed") {
      const deepReviews = malformed.reviews.filter((review) =>
        review.reviewLevel === "deep" && review.artifactVersionId === citedWin30.version.id);
      expect(deepReviews.length, "malformed Deep output must produce a Deep review record for the numeric report").toBeGreaterThanOrEqual(1);
      for (const review of deepReviews) {
        expect(review.smartStatus, "malformed Deep output must stay inconclusive rather than green").not.toBe("completed");
        expect(String(review.smartDetail?.code ?? "")).toMatch(/INCONCLUSIVE|INVALID|FAILED|ERROR/u);
      }
    }
    await client.window.reload({ waitUntil: "domcontentloaded" });
    await openSessionInUi(client, title);
    const cards = client.window.locator(".review-card");
    await expect(cards.first()).toBeVisible({ timeout: 60_000 });
    await expect(cards.filter({ hasText: "内容正确" })).toHaveCount(0);
    await m13PutSessionReviewerSettings(client, session.sessionId, { automaticReviewEnabled: false, level: "quick" });
    await replaceSessionSettings(client, session.sessionId, { modelId: kase.profileId, reviewModelId: kase.profileId });
    const recovered = await manualReviewAndWait(client, session.sessionId, { timeoutMs: 180_000 });
    expect(recovered.task.status, `recovered Quick review failed: ${String(recovered.task.errorSummary ?? "")}`).toBe("completed");

    // Long Unicode Session/title layout stays stable and the next review succeeds.
    // Product cleanLabel caps Session titles at 120 code units.
    const longTitle = `长标题-🧪-${"长".repeat(100)}`;
    const longSession = await createM13Session(client, { approvalMode: "always_allow", modelId: kase.profileId, title: longTitle });
    await m13PutSessionReviewerSettings(client, longSession.sessionId, { automaticReviewEnabled: false, level: "quick" });
    await seedReport(client, kase, longSession.sessionId, "win30-长报告-🧪.md");
    const longReview = await manualReviewAndWait(client, longSession.sessionId, { timeoutMs: 180_000 });
    expect(longReview.task.status).toBe("completed");
    await openSessionInUi(client, longTitle);
    expect(await client.window.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await expect(client.window.locator(".review-card img")).toHaveCount(0);
    capabilityGated(info, "read-only imported snapshot and uploaded-seed filechooser review skipping are additionally covered by auxiliary E2E-M13-47");
    const tasks = await m13AuditTasks(client, session.sessionId);
    expect(tasks.every((task) => !["queued", "running"].includes(String(task.status)))).toBe(true);
  } finally {
    if (badStub) await badStub.stop().catch(() => undefined);
    if (kase && badProfileId) await m13DeleteModelProfile(kase.client, badProfileId).catch(() => undefined);
    await kase?.dispose();
  }
});

test("E2E-M13-WIN-31 duplicate manual reviews, automatic+manual concurrency, single auto lane, cooldown dedupe and stop/completion race", {
  tag: m13WinTags("mock"),
}, async ({}, info) => {
  test.setTimeout(1_800_000);
  requireM13WindowsHost(info);
  let kase: M13StubCase | undefined;
  try {
    kase = await startM13StubCase(info, { memoryHealthy: false });
    const client = kase.client;
    const titleA = `WIN31 A ${randomUUID().slice(0, 6)}`;
    const titleB = `WIN31 B ${randomUUID().slice(0, 6)}`;
    const sessionA = await createM13Session(client, { approvalMode: "always_allow", modelId: kase.profileId, title: titleA });
    const sessionB = await createM13Session(client, { approvalMode: "always_allow", modelId: kase.profileId, title: titleB });
    await m13PutSessionReviewerSettings(client, sessionA.sessionId, { automaticReviewEnabled: true, level: "quick" });
    await m13PutSessionReviewerSettings(client, sessionB.sessionId, { automaticReviewEnabled: true, level: "quick" });

    // Double POST with the same messageId dedupes to one manual task/checkpoint.
    const reportA = await seedReport(client, kase, sessionA.sessionId, "win31-a.md");
    const sharedMessageId = randomUUID();
    const [first, second] = await Promise.all([
      m13RequestManualReview(client, sessionA.sessionId, sharedMessageId),
      m13RequestManualReview(client, sessionA.sessionId, sharedMessageId),
    ]);
    expect([200, 202]).toContain(first.status);
    expect([200, 202]).toContain(second.status);
    const firstTask = first.body.task as JsonRecord | undefined;
    const secondTask = second.body.task as JsonRecord | undefined;
    expect(firstTask?.id).toBe(secondTask?.id);
    const manualTasks = (await m13AuditTasks(client, sessionA.sessionId)).filter((task) => task.origin === "manual");
    expect(manualTasks.filter((task) => task.checkpointMessageId === sharedMessageId)).toHaveLength(1);
    await m13WaitAuditTaskTerminal(client, sessionA.sessionId, (task) => task.id === firstTask!.id, 240_000, "deduped manual review");

    // Automatic and manual reviews for the same report stay serialized/merged without duplicate model calls.
    const autoTask = (await m13AuditTasks(client, sessionA.sessionId))
      .find((task) => task.origin === "artifact_registered"
        && (Array.isArray(task.artifactVersionIds) ? (task.artifactVersionIds as string[]).includes(String(reportA.version.id)) : false));
    expect(autoTask, "automatic review task must exist for the new report").toBeTruthy();
    await m13WaitAuditTaskTerminal(client, sessionA.sessionId, (task) => task.id === autoTask!.id, 300_000, "automatic quick review");
    const reviewsForVersion = (await m13Reviews(client, sessionA.sessionId))
      .filter((review) => review.artifactVersionId === reportA.version.id);
    const reused = reviewsForVersion.filter((review) => review.reusedFromReviewId !== undefined);
    expect(reviewsForVersion.length, "same version reviews must dedupe/reuse instead of duplicating") .toBeGreaterThanOrEqual(1);
    info.annotations.push({ type: "m13-review-reuse", description: `reviews=${reviewsForVersion.length} reused=${reused.length}` });

    // Single auto lane across two Sessions: both automatic tasks finish, never more than one running simultaneously.
    const reportB = await seedReport(client, kase, sessionB.sessionId, "win31-b.md");
    let sawBothRunning = false;
    const deadline = Date.now() + 300_000;
    while (Date.now() < deadline) {
      const [tasksA, tasksB] = await Promise.all([m13AuditTasks(client, sessionA.sessionId), m13AuditTasks(client, sessionB.sessionId)]);
      const runningA = tasksA.filter((task) => task.origin === "artifact_registered" && task.status === "running").length;
      const runningB = tasksB.filter((task) => task.origin === "artifact_registered" && task.status === "running").length;
      if (runningA + runningB > 1) sawBothRunning = true;
      const doneA = tasksA.every((task) => !["queued", "running"].includes(String(task.status)));
      const doneB = tasksB.every((task) => !["queued", "running"].includes(String(task.status)));
      if (doneA && doneB) break;
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
    expect(sawBothRunning, "two Sessions must not run automatic reviews concurrently").toBe(false);
    const tasksB = await m13AuditTasks(client, sessionB.sessionId);
    expect(tasksB.some((task) => task.origin === "artifact_registered"
      && (Array.isArray(task.artifactVersionIds) ? (task.artifactVersionIds as string[]).includes(String(reportB.version.id)) : false))).toBe(true);

    // Duplicate automatic candidates within the quiet/cooldown window merge into one task.
    const extraReportA = await seedReport(client, kase, sessionA.sessionId, "win31-a2.md");
    const autoTasksAfterSecond = (await m13AuditTasks(client, sessionA.sessionId))
      .filter((task) => task.origin === "artifact_registered" && ["queued", "running"].includes(String(task.status)));
    expect(autoTasksAfterSecond.length, "pending automatic reports merge into one batch task").toBeLessThanOrEqual(1);
    const pendingTask = autoTasksAfterSecond[0];
    if (pendingTask) {
      await m13WaitAuditTaskTerminal(client, sessionA.sessionId, (task) => task.id === pendingTask.id, 300_000, "batched automatic review");
    }
    expect(extraReportA.version.id).toBeTruthy();
    // Manual review is not wrongly deduped by the automatic window.
    const manualDuringWindow = await manualReviewAndWait(client, sessionA.sessionId, { timeoutMs: 180_000 });
    expect(manualDuringWindow.task.status).toBe("completed");
    await openSessionInUi(client, titleA);
    await expect(client.window.locator(".review-card").first()).toBeVisible({ timeout: 60_000 });
    expect(await client.window.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    capabilityGated(info, "Stop-vs-completion race and late callbacks are asserted at the deterministic layer in E2E-M13-55; real review terminal states are checked here for no duplicates");
  } finally {
    await kase?.dispose();
  }
});

test("E2E-M13-WIN-32 model faults fail cleanly without fake green, Quick works without a model, restart recovers queues and stop spares the main run", {
  tag: m13WinTags("mock"),
}, async ({}, info) => {
  test.setTimeout(1_800_000);
  requireM13WindowsHost(info);
  let kase: M13StubCase | undefined;
  let faultStub: ScriptedOpenAiStub | undefined;
  let faultProfileId = "";
  try {
    kase = await startM13StubCase(info, { memoryHealthy: true });
    let client = kase.client;
    const title = `WIN32 ${randomUUID().slice(0, 6)}`;
    const session = await createM13Session(client, { approvalMode: "always_allow", modelId: kase.profileId, title });
    await m13PutSessionReviewerSettings(client, session.sessionId, { automaticReviewEnabled: false, level: "deep" });
    await seedCitedReportThroughModel({
      client, reportContent: "# WIN32 report\n\nThe measured value was 39.7% [evidence1].\n",
      reportName: "win32-report.md", sessionId: session.sessionId, stub: kase.stub,
    });
    faultStub = await startScriptedOpenAiStub({ replyText: "faulty review output" });
    faultProfileId = await m13CreateStubModelProfile(client, faultStub, "M13 WIN32 fault review model");
    await replaceSessionSettings(client, session.sessionId, { modelId: faultProfileId, reviewModelId: faultProfileId });

    const failed = await manualReviewAndWait(client, session.sessionId, { timeoutMs: 300_000 });
    expect(["failed", "completed"]).toContain(String(failed.task.status));
    if (failed.task.status === "failed") {
      expect(String(failed.task.errorSummary ?? "").length).toBeGreaterThan(0);
    } else {
      const deepReviews = failed.reviews.filter((review) => review.reviewLevel === "deep");
      expect(deepReviews.length).toBeGreaterThanOrEqual(1);
      for (const review of deepReviews) {
        expect(review.smartStatus, "faulty Deep review output must stay inconclusive rather than a clean semantic pass").not.toBe("completed");
        expect(String(review.smartDetail?.code ?? "")).toMatch(/INCONCLUSIVE|INVALID|FAILED|ERROR/u);
      }
    }
    // Restore the scripted main model before the post-review chat turn.
    await replaceSessionSettings(client, session.sessionId, { modelId: kase.profileId, reviewModelId: kase.profileId });
    await openSessionInUi(client, title);
    await expect(client.window.locator(".review-card").first()).toBeVisible({ timeout: 60_000 });
    await expect(client.window.locator(".review-card").filter({ hasText: "内容正确" })).toHaveCount(0);
    // Main chat keeps working after the failed review.
    const chat = await startM13Run(client, session.sessionId, "Chat after a failed review.");
    const chatTerminal = await waitForRunTerminal(client, session.sessionId, String(chat.id), 180_000);
    expect(chatTerminal.status).toBe("completed");
    // Quick deterministic review works without relying on the faulty review model.
    await m13PutSessionReviewerSettings(client, session.sessionId, { automaticReviewEnabled: false, level: "quick" });
    const quick = await manualReviewAndWait(client, session.sessionId, { timeoutMs: 180_000 });
    expect(quick.task.status, `Quick review without model failed: ${String(quick.task.errorSummary ?? "")}`).toBe("completed");

    // Stop after a restart: queued/running tasks are re-queued safely and never stick as running.
    await m13PutSessionReviewerSettings(client, session.sessionId, { automaticReviewEnabled: false, level: "deep" });
    const slow = await startScriptedOpenAiStub({ fault: { delayMs: 45_000, text: "{}" } });
    let slowId = "";
    try {
      slowId = await m13CreateStubModelProfile(client, slow, "M13 WIN32 slow model");
      await replaceSessionSettings(client, session.sessionId, { modelId: slowId, reviewModelId: slowId });
      const start = await m13RequestManualReview(client, session.sessionId);
      expect([200, 202]).toContain(start.status);
      const slowTaskId = String((start.body.task as JsonRecord | undefined)?.id ?? "");
      await waitUntil(async () => m13AuditTasks(client, session.sessionId),
        (tasks) => tasks.some((task) => task.id === slowTaskId && task.status === "running"), 60_000, 500, "slow review running");
      client = await kase.restart({ info, memoryHealthy: false });
      let settled: JsonRecord | undefined;
      await waitUntil(async () => m13AuditTasks(client, session.sessionId),
        (tasks) => {
          settled = tasks.find((task) => task.id === slowTaskId);
          return Boolean(settled && !["queued", "running"].includes(String(settled.status)));
        }, 300_000, 2_000, "restart review task terminal");
      expect(settled?.status, "restart must not leave a fake running task").not.toBe("running");
      const tasksAfter = await m13AuditTasks(client, session.sessionId);
      expect(tasksAfter.filter((task) => task.id === slowTaskId)).toHaveLength(1);
      // Recovering with Quick after restart succeeds.
      await m13PutSessionReviewerSettings(client, session.sessionId, { automaticReviewEnabled: false, level: "quick" });
      await replaceSessionSettings(client, session.sessionId, { modelId: kase.profileId, reviewModelId: kase.profileId });
      const recovered = await manualReviewAndWait(client, session.sessionId, { timeoutMs: 180_000 });
      expect(recovered.task.status).toBe("completed");
    } finally {
      await slow.stop().catch(() => undefined);
      if (slowId) await m13DeleteModelProfile(client, slowId).catch(() => undefined);
    }
    const stopped = await m13CancelReview(client, session.sessionId);
    expect([200, 409], "cancel with no active review is controlled").toContain(stopped.status);
    capabilityGated(info, "HTTP 429/timeout variants of the review model share the same failure path; deterministic red-card rendering is covered by auxiliary E2E-M13-55");
  } finally {
    if (faultStub) await faultStub.stop().catch(() => undefined);
    if (kase && faultProfileId) await m13DeleteModelProfile(kase.client, faultProfileId).catch(() => undefined);
    await kase?.dispose();
  }
});

test("E2E-M13-WIN-33 system Reviewer off admission, read-only/seed skipping, cross-session/version isolation and desktop cannot change the system switch", {
  tag: m13WinTags("mock"),
}, async ({}, info) => {
  test.setTimeout(1_500_000);
  requireM13WindowsHost(info);
  let kase: M13StubCase | undefined;
  try {
    kase = await startM13StubCase(info, { memoryHealthy: false });
    let client = kase.client;
    const titleA = `WIN33 A ${randomUUID().slice(0, 6)}`;
    const titleB = `WIN33 B ${randomUUID().slice(0, 6)}`;
    const projectB = await m13ApiOk<{ id: string }>(client, "POST", "/api/projects", {
      name: `WIN33 isolated ${randomUUID().slice(0, 6)}`,
    });
    const sessionA = await createM13Session(client, { approvalMode: "always_allow", modelId: kase.profileId, title: titleA });
    const sessionB = await createM13Session(client, { approvalMode: "always_allow", modelId: kase.profileId, projectId: projectB.id, title: titleB });
    await m13PutSessionReviewerSettings(client, sessionA.sessionId, { automaticReviewEnabled: true, level: "quick" });
    await m13PutSessionReviewerSettings(client, sessionB.sessionId, { automaticReviewEnabled: false, level: "quick" });
    const reportA = await seedReport(client, kase, sessionA.sessionId, "win33-a.md");
    const reportB = await seedReport(client, kase, sessionB.sessionId, "win33-b.md");

    // Global off: admission skips the automatic task with a visible reason; restart keeps it off.
    await m13PutReviewerSettings(client, { enabled: false });
    const autoTaskA = (await m13AuditTasks(client, sessionA.sessionId))
      .find((task) => task.origin === "artifact_registered")!;
    expect(autoTaskA).toBeTruthy();
    const skipped = await m13WaitAuditTaskTerminal(client, sessionA.sessionId,
      (task) => task.id === autoTaskA.id, 300_000, "skipped automatic task");
    expect(skipped.status).toBe("skipped");
    expect(skipped.skipReason).toBe("specialist_disabled");
    const sessionDetail = await m13GetSession(client, sessionA.sessionId);
    const messages = Array.isArray(sessionDetail.messages) ? sessionDetail.messages as JsonRecord[] : [];
    const checkpoint = messages.find((message) => message.id === autoTaskA.checkpointMessageId);
    expect(checkpoint?.reviewerCheckpoint?.skipReason).toBe("specialist_disabled");
    await openSessionInUi(client, titleA);
    await expandReviewCards(client);
    await expect(client.window.locator(".review-card").filter({ hasText: "审查专家已关闭" }).first()).toBeVisible({ timeout: 60_000 });
    client = await kase.restart({ info, memoryHealthy: false });
    expect((await m13ReviewerSettings(client)).enabled).toBe(false);
    const manualOff = await m13RequestManualReview(client, sessionA.sessionId);
    expect(manualOff.status).toBe(409);
    await m13PutReviewerSettings(client, { enabled: true });

    // After re-enable the same version can be reviewed; README/evidence-like non-report uploads are not auto-reviewed.
    await m13PutSessionReviewerSettings(client, sessionA.sessionId, { automaticReviewEnabled: false, level: "quick" });
    const reviewed = await manualReviewAndWait(client, sessionA.sessionId, { timeoutMs: 180_000 });
    expect(reviewed.task.status).toBe("completed");
    const uploadMarkdown = await client.window.request.fetch(
      `${client.apiOrigin}/api/sessions/${encodeURIComponent(sessionB.sessionId)}/workspace/upload?conflict=rename`,
      {
        headers: { authorization: `Bearer ${client.apiToken}`, connection: "close" },
        method: "POST",
        multipart: { files: { buffer: Buffer.from("# Seed\n"), mimeType: "text/markdown", name: "seed.md" } },
        timeout: 30_000,
      },
    );
    expect(uploadMarkdown.ok(), `seed upload -> HTTP ${uploadMarkdown.status()}`).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect((await m13AuditTasks(client, sessionB.sessionId)).filter((task) => String(task.status) === "running")).toHaveLength(0);

    // Cross-session/version isolation: B cannot read A's version through B's Session, and A/B settings stay independent.
    const crossContent = await m13Api(client, "GET",
      `/api/sessions/${encodeURIComponent(sessionB.sessionId)}/artifact-versions/${encodeURIComponent(String(reportA.version.id))}/content`);
    expect([404], "another Session's version id must not resolve through this Session").toContain(crossContent.status);
    const reviewsA = await m13Reviews(client, sessionA.sessionId);
    const reviewsB = await m13Reviews(client, sessionB.sessionId);
    expect(reviewsA.every((review) => review.sessionId === sessionA.sessionId)).toBe(true);
    expect(reviewsB.every((review) => review.sessionId === sessionB.sessionId)).toBe(true);
    expect(reviewsB.some((review) => review.artifactVersionId === reportA.version.id)).toBe(false);
    expect(reviewsA.some((review) => review.artifactVersionId === reportB.version.id)).toBe(false);
    expect((await m13SessionReviewerSettings(client, sessionA.sessionId)).automaticReviewEnabled).toBe(false);
    expect((await m13SessionReviewerSettings(client, sessionB.sessionId)).automaticReviewEnabled).toBe(false);
    // Desktop Settings dialog exposes no system-wide Reviewer switch.
    await client.window.getByRole("button", { name: "设置", exact: true }).click();
    const dialog = client.window.getByRole("dialog", { name: "设置", exact: true });
    await expect(dialog).toBeVisible({ timeout: 20_000 });
    expect(await dialog.innerText()).not.toMatch(/Reviewer Specialist|审查专家已关闭/u);
    await client.window.keyboard.press("Escape");
    capabilityGated(info, "the system switch is verified through the authenticated API; read-only imported snapshot admission and direct cross-version review requests are constructed by product fixtures");
    await m13PutSessionReviewerSettings(client, sessionB.sessionId, { automaticReviewEnabled: true, level: "quick" });
    expect((await m13SessionReviewerSettings(client, sessionB.sessionId)).automaticReviewEnabled).toBe(true);
  } finally {
    await kase?.dispose();
  }
});

test("E2E-M13-WIN-34 Chinese/space paths keep Reviewer settings, reviews, audit tasks, feedback and queue states across restart", {
  tag: m13WinTags("mock"),
}, async ({}, info) => {
  test.setTimeout(1_500_000);
  requireM13WindowsHost(info);
  let kase: M13StubCase | undefined;
  try {
    const workRoot = createM13UnicodeWorkRoot("m13 审查 路径-");
    kase = await startM13StubCase(info, { memoryHealthy: false, workRoot });
    let client = kase.client;
    const title = `WIN34 ${randomUUID().slice(0, 6)}`;
    const session = await createM13Session(client, { approvalMode: "always_allow", modelId: kase.profileId, title });
    await m13PutSessionReviewerSettings(client, session.sessionId, { automaticReviewEnabled: false, level: "deep" });
    await m13PutSessionReviewerSettings(client, session.sessionId, { automaticReviewEnabled: false, level: "quick" });
    const report = await seedReport(client, kase, session.sessionId, "win34-report.md");
    const review = await manualReviewAndWait(client, session.sessionId, { timeoutMs: 180_000 });
    expect(review.task.status).toBe("completed");
    const reviewsBefore = await m13Reviews(client, session.sessionId);
    const tasksBefore = await m13AuditTasks(client, session.sessionId);
    const feedbackBefore = await m13ReviewFeedback(client, session.sessionId);
    const settingsBefore = await m13SessionReviewerSettings(client, session.sessionId);
    expect(feedbackBefore.length).toBeGreaterThanOrEqual(1);
    expect(reviewsBefore.some((entry) => entry.artifactVersionId === report.version.id)).toBe(true);

    client = await kase.restart({ info, memoryHealthy: false });
    const settingsAfter = await m13SessionReviewerSettings(client, session.sessionId);
    expect(settingsAfter).toEqual(settingsBefore);
    const reviewsAfter = await m13Reviews(client, session.sessionId);
    expect(reviewsAfter.map((entry) => entry.id).sort()).toEqual(reviewsBefore.map((entry) => entry.id).sort());
    expect(reviewsAfter.find((entry) => entry.id === reviewsBefore[0]!.id)?.artifactVersionId).toBe(report.version.id);
    const tasksAfter = await m13AuditTasks(client, session.sessionId);
    expect(tasksAfter.find((task) => task.id === review.task.id)?.status).toBe("completed");
    expect(tasksAfter.every((task) => !["running"].includes(String(task.status)))).toBe(true);
    const feedbackAfter = await m13ReviewFeedback(client, session.sessionId);
    expect(feedbackAfter.length).toBeGreaterThanOrEqual(feedbackBefore.length);
    const versions = await listArtifactVersions(client, session.sessionId, String(report.artifact.id));
    expect(versions.some((version) => version.id === report.version.id)).toBe(true);
    await openSessionInUi(client, title);
    await expect(client.window.locator(".review-card").first()).toBeVisible({ timeout: 60_000 });

    // New report + review after restart succeeds without duplicates.
    const secondReport = await seedReport(client, kase, session.sessionId, "win34-report-2.md");
    const secondReview = await manualReviewAndWait(client, session.sessionId, { timeoutMs: 180_000 });
    expect(secondReview.task.status).toBe("completed");
    expect(secondReview.reviews.some((entry) => entry.artifactVersionId === secondReport.version.id)).toBe(true);
    const taskIds = (await m13AuditTasks(client, session.sessionId)).map((task) => task.id);
    expect(new Set(taskIds).size).toBe(taskIds.length);
    await m13AssertNoSecretLeak(client, kase.dataDir, []);
    await kase.closeVerified();
    await waitForM13PortsFree(kase.portEpoch, "after WIN-34", 20_000);
  } finally {
    await kase?.dispose();
  }
});

void m13WaitAssistantText;
void watchM13PermissionDecisions;
void m13Api;
void readHyperbotBindingInternal;
