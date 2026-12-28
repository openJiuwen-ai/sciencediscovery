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
 * Purpose: Exercise reviewer settings, manual/automatic review cards, version staleness/reuse and boundary/error
 *   rendering on the Desktop UI.
 * Steps:
 *   1. Verify default automatic review and Quick level, the level descriptions, manual review persistence and a
 *      running/stopped review that does not stop the main agent.
 *   2. Drive automatic-off + Deep, server-wide Reviewer off/on, read-only and upload-seed boundaries, and malformed
 *      review request recovery.
 *   3. Render multi-artifact/source review cards, artifact review tabs, v1→v2 staleness, re-review, reuse and failure
 *      retry; then render skip/failed/empty/mixed/long-Unicode boundary cards and recover with a normal review.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; deterministic fixture reviews and endpoints (real-model Deep/Quick cases live in e2e-m13-real.spec.ts).
 * WebSearch: none.
 * PaperSources: mock evidence/provenance cards only.
 * MCP: none.
 * OtherExternal: none.
 * Credentials: fixture access token only.
 * CostSideEffects: isolated browser state only.
 *
 * Case coverage for M13-05/M13-06 正/态/边 (E2E-M13-45 and E2E-M13-53 are the real-model cases in
 * e2e-m13-real.spec.ts):
 *   implemented here: E2E-M13-44, E2E-M13-46, E2E-M13-47, E2E-M13-52, E2E-M13-54, E2E-M13-55
 *   pending dimensions (not implemented in this change): 并 / 故 / 权 / 存
 *     E2E-M13-48 (并), E2E-M13-49 (故), E2E-M13-50 (权), E2E-M13-51 (存),
 *     E2E-M13-56 (并), E2E-M13-57 (故), E2E-M13-58 (权), E2E-M13-59 (存)
 */
import { expect, test, type Page } from "@playwright/test";
import {
  CREATED_AT,
  TOKEN,
  TOKEN_STORAGE_KEY,
  installMockApi,
  makeSession,
  makeSessionWithTranscript,
  type JsonRecord,
  type MockOptions,
} from "./fixtures.js";

const SESSION = "session-1";
const AT = "2026-10-01T09:00:00.000Z";

test.beforeEach(async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.addInitScript(([key, token]) => {
    localStorage.setItem(key, token);
    localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN");
  }, [TOKEN_STORAGE_KEY, TOKEN] as const);
});

function checkpointMessage(id: string, toolCallId: string): JsonRecord {
  return {
    content: "",
    createdAt: AT,
    id,
    kind: "reviewer_checkpoint",
    reviewerCheckpoint: { status: "completed", toolCallId },
    role: "assistant",
  };
}

function unusedCheckpoint(id: string, toolCallId: string, over: JsonRecord): JsonRecord {
  return {
    content: "",
    createdAt: AT,
    id,
    kind: "reviewer_checkpoint",
    reviewerCheckpoint: { toolCallId, ...over },
    role: "assistant",
  };
}

function review(over: JsonRecord = {}): JsonRecord {
  return {
    artifactContentHash: "sha256:report",
    artifactId: "artifact-report",
    artifactLogicalName: "report.md",
    artifactVersionId: "version-1",
    checkpointId: "checkpoint-1",
    checks: ["structure", "citation", "completeness"],
    completeness: {
      required: [{ path: "output/report.md", state: "present" }],
      source: "brief",
      status: "complete",
    },
    createdAt: AT,
    decision: "ACCEPT_AND_PROCEED",
    findings: [],
    finishedAt: AT,
    id: "review-1",
    reviewLevel: "quick",
    reviewerSpecialistVersion: "1",
    sessionId: SESSION,
    status: "completed",
    toolCallId: "call-1",
    ...over,
  };
}

function output(
  artifactId: string,
  name: string,
  versionId: string,
  over: { kind?: string; mediaType?: string; origin?: string; references?: JsonRecord[]; version?: number } = {},
): JsonRecord {
  return {
    artifact: {
      createdAt: AT,
      createdInSessionId: SESSION,
      createdInSessionTitle: "晶体结构分析",
      currentVersion: over.version ?? 1,
      id: artifactId,
      kind: over.kind ?? "markdown",
      logicalName: name,
      name,
      origin: over.origin ?? "run",
      projectId: "project-1",
      sessionId: SESSION,
      updatedAt: AT,
    },
    version: {
      artifactId,
      content: { hash: `sha256:${artifactId}`, size: 18 },
      createdAt: AT,
      executionRunIds: [],
      id: versionId,
      inputArtifactVersionIds: [],
      mediaType: over.mediaType ?? "text/markdown",
      projectId: "project-1",
      references: over.references,
      sessionId: SESSION,
      sourcePath: `/runs/one/${name}`,
      version: over.version ?? 1,
    },
  };
}

const REPORT_OUTPUT = output("artifact-report", "report.md", "version-1");

function reviewedSource(over: JsonRecord = {}): JsonRecord {
  return review({
    checks: undefined,
    completeness: undefined,
    decision: "REVISE_AND_RETRY",
    findings: [{
      code: "CITATION_UNCITED_CLAIM",
      evidenceRefs: [],
      id: "finding-citation",
      message: "§2 的结论没有引用。",
      severity: "warning",
      status: "open",
    }],
    sourceAssessments: [{
      assessment: {
        assessment: "SUPPORTED",
        claimId: "claim-1",
        locatorIds: ["locator-1"],
        policyVersion: "1",
        rationale: "引文原文支持该结论。",
      },
      claim: {
        artifactVersionId: "version-1",
        citationKeys: [],
        id: "claim-1",
        kind: "computation",
        requiredEvidenceLevel: "E4",
        text: "晶格常数是 5.43 Å。",
      },
      locators: [{ id: "locator-1" }],
      snapshots: [],
    }],
    ...over,
  });
}

async function openMenu(page: Page) {
  await page.getByRole("button", { name: "会话设置" }).click();
  return page.locator(".session-menu");
}

function reviewPosts(mock: { calls: Array<{ body?: string; method: string; path: string }> }) {
  return mock.calls.filter(
    (call) => call.method === "POST" && call.path === `/api/sessions/${SESSION}/reviewer-specialist/review`,
  );
}

test("E2E-M13-44 default automatic Quick review, manual review task/checkpoint persistence, and no duplicate task", async ({ page }) => {
  const mock = await installMockApi(page, {
    artifactsBySession: { [SESSION]: [REPORT_OUTPUT] },
    reviewer: { reviews: [review()] },
    sessions: [makeSessionWithTranscript({ messages: [checkpointMessage("message-checkpoint-1", "call-1")] })],
  });
  await page.goto("/");
  await expect(page.locator(".side-session-name", { hasText: "晶体结构分析" }).first()).toBeVisible();

  // The session layer defaults to automatic review on and Quick, and the
  // level flyout explains both levels.
  const menu = await openMenu(page);
  await expect(menu.getByRole("switch", { name: "自动审阅" })).toHaveAttribute("aria-checked", "true");
  const level = menu.getByRole("button", { name: "审查档位" });
  await expect(level).toContainText("快速");
  await level.click();
  const options = page.locator(".session-flyout-row");
  await expect(options).toHaveCount(2);
  await expect(options.nth(0).locator(".session-flyout-label")).toHaveText("快速");
  await expect(options.nth(0).locator(".session-flyout-desc")).toHaveText("确定性检查：结构、引用格式、交付完整性。");
  await expect(options.nth(1).locator(".session-flyout-label")).toHaveText("深度");
  await expect(options.nth(1).locator(".session-flyout-desc")).toHaveText("在快速检查之上，逐条核对来源与计算证据。");
  await page.keyboard.press("Escape");

  // The existing completed Quick card is readable with its level and checks.
  const card = page.getByTestId("review-card");
  await expect(card).toBeVisible();
  await expect(card.locator(".review-summary")).toHaveText("未发现问题");
  await card.locator(".review-head").click();
  await expect(card.locator(".review-pill").first()).toHaveText("快速");
  await expect(card.locator(".review-count")).toHaveText("3 项检查");

  // Starting a manual review creates one queued task and one checkpoint; the
  // composer stays usable while it runs.
  const tasksBefore = await page.evaluate(async () => {
    const response = await fetch("/api/sessions/session-1/reviewer-audit-tasks", { headers: { authorization: "Bearer e2e-token" } });
    return (await response.json()) as unknown[];
  });
  const menu2 = await openMenu(page);
  await menu2.getByRole("button", { name: "立即审查" }).click();
  await expect(page.locator(".toast.toast-info")).toContainText("已开始审查。");
  await expect.poll(() => reviewPosts(mock).length).toBe(1);
  const posted = JSON.parse(reviewPosts(mock)[0]!.body!) as { messageId?: string };
  expect(posted.messageId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
  const task = mock.state.reviewer.tasks.find((entry) => entry.checkpointMessageId === posted.messageId);
  expect(task).toBeDefined();
  expect(task).toMatchObject({ origin: "manual", reviewLevel: "quick", sessionId: SESSION });
  const session = mock.state.sessions.find((entry) => entry.id === SESSION)!;
  const checkpoint = (session.messages as JsonRecord[]).find((message) => message.id === posted.messageId);
  expect(checkpoint).toMatchObject({ kind: "reviewer_checkpoint" });
  await expect(page.locator("#composer-textarea")).toBeEnabled();

  // Task, review and checkpoint lists agree after a reload; no duplicate task
  // is created by reloading.
  const tasksAfter = await page.evaluate(async () => {
    const response = await fetch("/api/sessions/session-1/reviewer-audit-tasks", { headers: { authorization: "Bearer e2e-token" } });
    return (await response.json()) as unknown[];
  });
  expect(tasksAfter.length).toBe(tasksBefore.length + 1);
  const reviews = await page.evaluate(async () => {
    const response = await fetch("/api/sessions/session-1/artifact-reviews", { headers: { authorization: "Bearer e2e-token" } });
    return (await response.json()) as JsonRecord[];
  });
  expect(reviews.some((entry) => entry.id === "review-1")).toBe(true);
  const queueReads = () => mock.calls.filter((call) => call.path === `/api/sessions/${SESSION}/reviewer-audit-tasks`).length;
  const reads = queueReads();
  await page.reload();
  await expect.poll(queueReads).toBeGreaterThan(reads);
  await expect(page.getByTestId("review-card").first()).toBeVisible();
  expect(reviewPosts(mock)).toHaveLength(1);
  expect(mock.calls.filter((call) => call.method === "POST" && call.path === `/api/sessions/${SESSION}/runs/.../cancel`)).toHaveLength(0);
});

test("E2E-M13-46 automatic-off keeps manual level, server-wide off disables controls with 409, stop cancels only the review, and re-enable recovers", async ({ page }) => {
  const mock = await installMockApi(page, {
    artifactsBySession: { [SESSION]: [REPORT_OUTPUT] },
    reviewer: { keepRunning: true },
    sessions: [makeSessionWithTranscript()],
  });
  await page.route(`**/api/sessions/${SESSION}/reviewer-specialist/review`, async (route) => {
    if (mock.state.reviewer.settings.enabled === false) {
      return route.fulfill({ status: 409, json: { error: "Reviewer Specialist is off" } });
    }
    return route.fallback();
  });
  try {
    await page.goto("/");
    let menu = await openMenu(page);
    await menu.getByRole("switch", { name: "自动审阅" }).click();
    await expect.poll(() => mock.state.reviewer.sessionSettings[SESSION]?.automaticReviewEnabled).toBe(false);
    const levelRow = menu.getByRole("button", { name: "审查档位" });
    await expect(levelRow).toBeEnabled();
    await expect(levelRow).toHaveAttribute("title", "自动审阅已关闭；立即审查仍会使用这个档位。");
    await levelRow.click();
    await page.locator(".session-flyout-row", { hasText: "深度" }).click();
    await expect.poll(() => mock.state.reviewer.sessionSettings[SESSION]?.level).toBe("deep");
    const writes = mock.calls.filter((call) => call.method === "PUT" && call.path === `/api/sessions/${SESSION}/reviewer-specialist/settings`);
    expect(JSON.parse(writes.at(-1)!.body!)).toEqual({ automaticReviewEnabled: false, level: "deep" });
    // The level write carries both fields, not just the changed one.
    expect(JSON.parse(writes.at(-1)!.body!)).toHaveProperty("automaticReviewEnabled", false);

    // Manual review uses the saved Deep level even with automatic off.
    menu = await openMenu(page);
    await menu.getByRole("button", { name: "立即审查" }).click();
    await expect(page.locator(".toast.toast-info")).toContainText("已开始审查。");
    await expect.poll(() => reviewPosts(mock).length).toBe(1);
    const task = mock.state.reviewer.tasks.at(-1)!;
    expect(task).toMatchObject({ origin: "manual", reviewLevel: "deep" });
    const running = await openMenu(page);
    await expect(running.getByRole("button", { name: "停止审查" })).toBeVisible();
    await running.getByRole("button", { name: "停止审查" }).click();
    await expect(page.locator(".toast.toast-info").filter({ hasText: "已停止审查。" })).toBeVisible();
    await expect.poll(() => mock.state.reviewer.tasks.at(-1)?.status).toBe("cancelled");
    // Stopping the review never routes to the main Agent run controller.
    expect(mock.calls.filter((call) => call.path.includes("/runs/") && call.path.endsWith("/cancel"))).toHaveLength(0);

    // The system-wide switch off: the desktop says why and disables every
    // review control; a direct POST is refused with 409.
    const off = await page.evaluate(async () => {
      const response = await fetch("/api/reviewer-specialist/settings", {
        body: JSON.stringify({ enabled: false }),
        headers: { authorization: "Bearer e2e-token", "content-type": "application/json" },
        method: "PUT",
      });
      return response.status;
    });
    expect(off).toBe(200);
    await page.reload();
    menu = await openMenu(page);
    await expect(menu.locator(".session-menu-note")).toContainText("审查专家已关闭，此会话的自动审阅不会生效。");
    await expect(menu.getByRole("switch", { name: "自动审阅" })).toBeDisabled();
    await expect(menu.getByRole("button", { name: "审查档位" })).toBeDisabled();
    await expect(menu.getByRole("button", { name: "立即审查" })).toBeDisabled();
    const refused = await page.evaluate(async () => {
      const response = await fetch("/api/sessions/session-1/reviewer-specialist/review", {
        body: JSON.stringify({ messageId: crypto.randomUUID() }),
        headers: { authorization: "Bearer e2e-token", "content-type": "application/json" },
        method: "POST",
      });
      return response.status;
    });
    expect(refused).toBe(409);

    // Re-enabling restores the controls and a fresh review succeeds.
    await page.evaluate(async () => {
      await fetch("/api/reviewer-specialist/settings", {
        body: JSON.stringify({ enabled: true }),
        headers: { authorization: "Bearer e2e-token", "content-type": "application/json" },
        method: "PUT",
      });
    });
    await page.reload();
    menu = await openMenu(page);
    await expect(menu.getByRole("button", { name: "立即审查" })).toBeEnabled();
    await menu.getByRole("button", { name: "立即审查" }).click();
    await expect(page.locator(".toast.toast-info")).toContainText("已开始审查。");
    await expect.poll(() => reviewPosts(mock).length).toBe(2);
  } finally {
    await page.unroute(`**/api/sessions/${SESSION}/reviewer-specialist/review`);
  }
});

test("E2E-M13-47 read-only/evidence and upload-seed boundaries, failed review request recovery, and long Unicode titles", async ({ page }) => {
  // A read-only imported evidence Session shows no composer review entry.
  await installMockApi(page, {
    sessions: [makeSession({
      id: SESSION,
      researchSnapshot: { role: "imported_snapshot", state: "ready" },
      title: "只读证据快照",
    })],
  });
  await page.goto("/");
  await expect(page.locator(".side-session-name", { hasText: "只读证据快照" }).first()).toBeVisible();
  await page.locator(".side-session-name", { hasText: "只读证据快照" }).first().click();
  await expect(page.locator(".research-readonly-badge")).toContainText("只读");
  await expect(page.getByText("当前为只读快照").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "上传文件" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "发送" })).toBeDisabled();
  await expect(page.locator(".review-card")).toHaveCount(0);

  // Normal Session: a failed review request shows an error and creates no
  // task; retrying after the failure succeeds.
  const mock = await installMockApi(page, {
    artifactsBySession: { [SESSION]: [REPORT_OUTPUT] },
    sessions: [makeSessionWithTranscript({ title: "长标题-🧪-".repeat(12) })],
  });
  let failReview = true;
  await page.route(`**/api/sessions/${SESSION}/reviewer-specialist/review`, async (route) => {
    if (failReview) {
      failReview = false;
      return route.fulfill({ status: 400, json: { error: "A valid reviewer message id is required" } });
    }
    return route.fallback();
  });
  try {
    await page.goto("/");
    const menu = await openMenu(page);
    await menu.getByRole("button", { name: "立即审查" }).click();
    await expect(page.locator(".toast.toast-error")).toContainText("A valid reviewer message id is required");
    expect(mock.state.reviewer.tasks).toEqual([]);
    await menu.getByRole("button", { name: "立即审查" }).click();
    await expect(page.locator(".toast.toast-info")).toContainText("已开始审查。");
    await expect.poll(() => mock.state.reviewer.tasks.length).toBe(1);
    const task = mock.state.reviewer.tasks[0]!;
    expect(task.origin).toBe("manual");
    expect(String(task.checkpointMessageId)).toMatch(/^[0-9a-f-]{36}$/u);
    // Long Unicode Session title does not break the layout.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    expect(task.reviewLevel).toBe("quick");

    // Uploading a seed is not reviewed: no new task or review appears.
    const tasksBefore = mock.state.reviewer.tasks.length;
    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "上传文件" }).click();
    await (await chooser).setFiles([{
      buffer: Buffer.from("# Seed\n"),
      mimeType: "text/markdown",
      name: "seed.md",
    }]);
    await expect(page.locator(".attach-card.is-uploaded")).toHaveCount(1);
    expect(mock.state.reviewer.tasks).toHaveLength(tasksBefore);
    expect(mock.state.reviewer.reviews).toEqual([]);
    await expect(page.getByTestId("review-card")).toHaveCount(0);
  } finally {
    await page.unroute(`**/api/sessions/${SESSION}/reviewer-specialist/review`);
  }
});

test("E2E-M13-52 a completed multi-artifact review card, its source row and citation, and the artifact dialog review tab stay version-bound", async ({ page }) => {
  const report = output("artifact-report", "report.md", "version-1", {
    references: [
      { id: "evidence-1", kind: "evidence", label: "evidence1", sessionId: SESSION },
      { id: "artifact-appendix", kind: "artifact", label: "artifact1", version: 1 },
    ],
  });
  const appendix = output("artifact-appendix", "appendix.md", "version-appendix");
  const mock = await installMockApi(page, {
    artifactContents: {
      "version-1": "# 报告\n\n晶格常数是 5.43 Å [evidence1]。附录见 [artifact1]。\n",
      "version-appendix": "# Appendix\n\n附录内容。\n",
    },
    artifactsBySession: { [SESSION]: [report, appendix] },
    artifactVersions: {
      [`${SESSION}|artifact-report`]: [report.version],
      [`${SESSION}|artifact-appendix`]: [appendix.version],
    },
    memory: {
      hits: [{
        createdAt: AT,
        excerpt: "晶格常数是 5.43 Å",
        extra: {
          content: "在 300 K 下，晶格常数测定为 5.43 Å。",
          evidence_id: "evidence-1",
          locator: "表 1",
        },
        id: "evidence-1",
        label: "Evidence",
        sessionId: SESSION,
      }],
    },
    reviewer: {
      reviews: [
        reviewedSource(),
        review({
          artifactId: "artifact-appendix",
          artifactLogicalName: "appendix.md",
          artifactVersionId: "version-appendix",
          completeness: {
            required: [{ path: "output/appendix.md", state: "present" }],
            source: "brief",
            status: "complete",
          },
          checks: ["structure", "citation"],
          findings: [],
          id: "review-2",
          toolCallId: "call-1",
        }),
      ],
      tasks: [{
        artifactVersionIds: ["version-1", "version-appendix"],
        checkpointMessageId: "message-checkpoint-1",
        createdAt: AT,
        feedbackPolicy: "record",
        id: "task-1",
        inputFingerprint: "qp",
        origin: "manual",
        reviewIds: ["review-1", "review-2"],
        reviewLevel: "quick",
        sessionId: SESSION,
        status: "completed",
        toolCallId: "call-1",
      }],
    },
    sessions: [makeSession({ messages: [checkpointMessage("message-checkpoint-1", "call-1")] })],
  });
  await page.goto("/");

  const card = page.getByTestId("review-card");
  await expect(card).toBeVisible();
  await expect(card).toHaveClass(/is-warn/u);
  await expect(card.locator(".review-count").first()).toHaveText("1 通过 · 1 需处理");
  await card.locator(".review-head").click();
  const sections = card.locator(".review-artifact");
  await expect(sections).toHaveCount(2);
  await expect(sections.nth(0).locator(".review-artifact-name")).toHaveText("report.md");
  await expect(sections.nth(1).locator(".review-artifact-name")).toHaveText("appendix.md");
  // Each artifact section names its verdict, level pill and source/issue rows.
  await expect(sections.nth(0).locator(".review-pill").first()).toHaveText("快速");
  const sourceRows = sections.nth(0).locator(".review-item");
  await expect(sourceRows).toHaveCount(2);
  await expect(sourceRows.nth(0).locator(".review-item-label")).toHaveText("引用");
  await expect(sourceRows.nth(1).locator(".review-item-label")).toHaveText("来源");
  await expect(sourceRows.nth(1).locator(".review-item-body")).toContainText("引文原文支持该结论。");
  await expect(sections.nth(0)).toContainText("§2 的结论没有引用。");
  await expect(sections.nth(1)).toHaveClass(/is-pass/u);

  // A citation in the reviewed report opens the source evidence card.
  await page.getByRole("button", { name: "工作区面板" }).click();
  const panel = page.locator(".workspace-panel");
  await panel.getByRole("tab", { name: "产物" }).click();
  await panel.getByRole("button", { name: "report.md" }).click();
  await expect(panel.locator(".doc-body")).toContainText("晶格常数是 5.43 Å");
  await panel.locator(".graph-chip").filter({ hasText: "evidence1" }).click();
  const source = page.locator(".memory-dialog");
  await expect(source).toContainText("在 300 K 下，晶格常数测定为 5.43 Å。");
  await page.keyboard.press("Escape");

  // The artifact citation opens the appendix dialog; its 审查 tab shows only
  // the appendix version's review, not the report's.
  await panel.locator(".graph-chip").filter({ hasText: "artifact1" }).click();
  const artifactDialog = page.locator(".artifact-dialog");
  await expect(artifactDialog).toBeVisible();
  await expect(artifactDialog.locator("h2")).toHaveText("appendix.md");
  await artifactDialog.getByRole("button", { name: "审查", exact: true }).click();
  await expect(artifactDialog.locator(".review-artifact")).toBeVisible();
  await expect(artifactDialog.locator(".review-artifact")).not.toContainText("§2 的结论没有引用。");
  await expect(artifactDialog.locator(".review-artifact")).not.toContainText("晶格常数是 5.43 Å。");
  await expect(artifactDialog.locator(".review-artifact")).toContainText("结构检查通过");
  await page.keyboard.press("Escape");

  const reviews = await page.evaluate(async () => {
    const response = await fetch("/api/sessions/session-1/artifact-reviews", { headers: { authorization: "Bearer e2e-token" } });
    return (await response.json()) as JsonRecord[];
  });
  expect(reviews.filter((entry) => entry.artifactVersionId === "version-1")).toHaveLength(1);
  expect(reviews.filter((entry) => entry.artifactVersionId === "version-appendix")).toHaveLength(1);
  expect(reviews.find((entry) => entry.artifactVersionId === "version-appendix")?.artifactLogicalName).toBe("appendix.md");

  // Reload keeps the card's completed result readable; no duplicate tasks.
  const tasksBefore = mock.state.reviewer.tasks.length;
  await page.reload();
  await expect(page.getByTestId("review-card")).toBeVisible();
  expect(mock.state.reviewer.tasks).toHaveLength(tasksBefore);
});

test("E2E-M13-54 a newer report version makes the old verdict history, re-review fills the new card, reuse names its source, and a failed card retries", async ({ page }) => {
  const first = output("artifact-report", "report.md", "version-1");
  const replacement = {
    ...output("artifact-report", "report.md", "version-2", { version: 2 }).version,
    content: { hash: "sha256:report-2", size: 20 },
    createdAt: "2026-10-02T09:00:00.000Z",
    version: 2,
  };
  const mock = await installMockApi(page, {
    artifactVersions: { [`${SESSION}|artifact-report`]: [first.version] },
    artifactsBySession: { [SESSION]: [first] },
    reviewer: { reviews: [review()] },
    sessions: [makeSession({ messages: [checkpointMessage("message-checkpoint-1", "call-1")] })],
  });
  await page.goto("/");
  const card = page.locator(".review-card");
  await expect(card).toHaveClass(/is-pass/u);

  // Publish v2: the read-time staleness marker turns the old verdict into
  // history with staleSinceVersionId and offers 重新审查.
  mock.state.artifactVersions[`${SESSION}|artifact-report`] = [first.version, replacement];
  await page.reload();
  const staleCard = page.locator(".review-card").first();
  await expect(staleCard).toHaveClass(/is-warn/u);
  await expect(staleCard.locator(".review-summary")).toHaveText("未发现问题（已过期）");
  const staleList = await page.evaluate(async () => {
    const response = await fetch("/api/sessions/session-1/artifact-reviews", { headers: { authorization: "Bearer e2e-token" } });
    return (await response.json()) as JsonRecord[];
  });
  expect(staleList[0]).toMatchObject({ stale: true, staleSinceVersionId: "version-2" });
  await staleCard.locator(".review-head").click();
  await expect(staleCard.locator(".review-banner.is-stale")).toContainText("产物已有新版本");
  await staleCard.locator(".review-rerun").click();
  await expect.poll(() => reviewPosts(mock).length).toBe(1);
  await expect(page.getByTestId("review-card-running")).toBeVisible();
  const posted = JSON.parse(reviewPosts(mock)[0]!.body!) as { messageId?: string };
  expect(posted.messageId).toMatch(/^[0-9a-f-]{36}$/u);
  expect(posted.messageId).not.toBe("message-checkpoint-1");
  const task = mock.state.reviewer.tasks.find((entry) => entry.checkpointMessageId === posted.messageId);
  expect(task).toBeDefined();

  // The coordinator finishes on v2; the new verdict joins the new card and
  // the old verdict stays as history.
  mock.state.reviewer.reviews = [...mock.state.reviewer.reviews, review({
    artifactContentHash: "sha256:report-2",
    artifactVersionId: "version-2",
    checkpointId: String(posted.messageId),
    createdAt: "2026-10-02T09:00:00.000Z",
    id: "review-2",
    toolCallId: String(task!.toolCallId),
  })];
  const fresh = page.locator(".review-card.is-pass");
  await expect(fresh).toHaveCount(1, { timeout: 15_000 });
  await expect(fresh.locator(".review-summary")).toHaveText("未发现问题");
  await expect(page.locator(".review-card.is-warn").locator(".review-summary")).toHaveText("未发现问题（已过期）");

  // Reuse notice: a review for the same version/hash names the record it
  // reused, without claiming a second model run.
  mock.state.reviewer.reviews = [
    ...mock.state.reviewer.reviews,
    review({
      artifactContentHash: "sha256:report-2",
      artifactVersionId: "version-2",
      checkpointId: "message-reuse",
      createdAt: "2026-10-02T10:00:00.000Z",
      id: "review-reused",
      reusedFromReviewId: "review-2",
      toolCallId: "automatic-review:message-reuse",
    }),
  ];
  mock.state.sessions[0]!.messages = [
    ...(mock.state.sessions[0]!.messages as JsonRecord[]),
    checkpointMessage("message-reuse", "automatic-review:message-reuse"),
  ];
  await page.reload();
  const beforeReuse = page.locator(".review-card");
  await expect(beforeReuse).toHaveCount(3);
  for (let index = 0; index < await beforeReuse.count(); index += 1) {
    const head = beforeReuse.nth(index).locator(".review-head");
    if (await head.getAttribute("aria-expanded") !== "true") await head.click();
  }
  const reusedCard = page.locator(".review-card").filter({ hasText: "复用上次相同版本的结论" });
  await expect(reusedCard).toBeVisible();
  await expect(reusedCard).toContainText("未发现问题");

  // A failed review offers 重新审查 and the corrected review settles the new
  // card while the failed one remains as history.
  mock.state.sessions[0]!.messages = [
    ...(mock.state.sessions[0]!.messages as JsonRecord[]),
    checkpointMessage("message-failed", "failed-call"),
  ];
  mock.state.reviewer.reviews = [
    ...mock.state.reviewer.reviews,
    review({
      artifactContentHash: "sha256:report-2",
      artifactVersionId: "version-2",
      checkpointId: "message-failed",
      decision: "REVISE_AND_RETRY",
      findings: [{
        code: "REVIEW_FAILED",
        evidenceRefs: [],
        id: "fail-finding",
        message: "审查模型暂时不可用",
        severity: "critical",
        status: "open",
      }],
      id: "review-failed",
      status: "failed",
      toolCallId: "failed-call",
    }),
  ];
  await page.reload();
  const failed = page.locator(".review-card").filter({ hasText: "审查失败" });
  await expect(failed).toBeVisible();
  await failed.locator(".review-head").click();
  await expect(failed).toContainText("审查模型暂时不可用");
  await failed.locator(".review-rerun").click();
  await expect.poll(() => reviewPosts(mock).length).toBe(2);
  const retryPosted = JSON.parse(reviewPosts(mock)[1]!.body!) as { messageId?: string };
  const retryTask = mock.state.reviewer.tasks.find((entry) => entry.checkpointMessageId === retryPosted.messageId);
  expect(retryTask).toBeDefined();
  mock.state.reviewer.reviews = [...mock.state.reviewer.reviews, review({
    artifactContentHash: "sha256:report-2",
    artifactVersionId: "version-2",
    checkpointId: String(retryPosted.messageId),
    id: "review-3",
    toolCallId: String(retryTask!.toolCallId),
  })];
  await expect(page.locator(".review-card.is-pass").last()).toContainText("未发现问题");
});

test("E2E-M13-55 skip/failed/empty/mixed/long-Unicode review states render safely and a normal review still succeeds", async ({ page }) => {
  const longName = `很长的产物名称-${"长".repeat(120)}.md`;
  const mock = await installMockApi(page, {
    reviewer: {
      reviews: [
        review({
          artifactId: "artifact-report",
          artifactLogicalName: longName,
          artifactVersionId: "version-long",
          id: "review-current",
          toolCallId: "mixed",
        }),
        review({
          artifactId: "artifact-appendix",
          artifactLogicalName: "appendix.md",
          artifactVersionId: "version-appendix",
          checks: ["citation"],
          completeness: undefined,
          decision: "REVISE_AND_RETRY",
          findings: [{
            code: "CITATION_UNCITED_CLAIM",
            evidenceRefs: [],
            id: "finding-appendix",
            message: "§2 的结论没有引用。",
            severity: "warning",
            status: "open",
          }],
          id: "review-stale",
          stale: true,
          toolCallId: "mixed",
        }),
      ],
    },
    sessions: [makeSession({
      messages: [
        checkpointMessage("message-mixed", "mixed"),
        unusedCheckpoint("message-global-off", "global-off", { skipReason: "specialist_disabled", status: "skipped" }),
        unusedCheckpoint("message-session-off", "session-off", { skipReason: "automatic_review_disabled", status: "skipped" }),
        unusedCheckpoint("message-unknown-skip", "unknown-skip", { skipReason: "future_reason", status: "skipped" }),
        unusedCheckpoint("message-failed", "failed", { error: "审查模型输出无法解析", status: "failed" }),
        {
          content: "", createdAt: AT, id: "message-empty", kind: "reviewer_checkpoint",
          reviewerCheckpoint: { status: "completed", toolCallId: "empty" }, role: "assistant",
        },
        {
          content: "", createdAt: AT, id: "message-json", kind: "reviewer_checkpoint",
          reviewerCheckpoint: { status: "completed", toolCallId: "json-quick" }, role: "assistant",
        },
      ],
    })],
  });
  // The JSON artifact review is forced to Quick by the coordinator.
  mock.state.reviewer.reviews.push(review({
    artifactContentHash: "sha256:json",
    artifactId: "artifact-json",
    artifactLogicalName: "results/table.json",
    artifactVersionId: "version-json",
    checks: ["structure"],
    completeness: undefined,
    id: "review-json",
    reviewLevel: "quick",
    toolCallId: "json-quick",
  }));
  await page.goto("/");

  const cards = page.locator(".review-card");
  await expect(cards.first()).toBeVisible();
  // Mixed stale/current multi-artifact summary reports the worse one and the
  // counts of both.
  const mixed = page.locator(".review-card").filter({ hasText: "1 通过 · 1 需处理" });
  await expect(mixed).toBeVisible();
  await expect(mixed).toHaveClass(/is-warn/u);
  await mixed.locator(".review-head").click();
  const sections = mixed.locator(".review-artifact");
  await expect(sections).toHaveCount(2);
  await expect(sections.nth(0).locator(".review-artifact-name")).toContainText("很长的产物名称-");
  await expect(sections.nth(0)).toHaveClass(/is-pass/u);
  await expect(sections.nth(1)).toHaveClass(/is-warn/u);
  await expect(sections.nth(1).locator(".review-banner.is-stale")).toContainText("产物已有新版本");

  // Skip reasons are named precisely; an unknown reason still says skipped
  // rather than implying a pass or a failure.
  const allCards = page.locator(".review-card");
  const cardCount = await allCards.count();
  for (let index = 0; index < cardCount; index += 1) {
    const head = allCards.nth(index).locator(".review-head");
    if (await head.getAttribute("aria-expanded") !== "true") await head.click();
  }
  const skipped = page.locator(".review-card").filter({ hasText: "已跳过审查" });
  await expect(skipped).toHaveCount(3);
  await expect(page.locator(".review-card").filter({ hasText: "审查专家已关闭，本次没有产生审查结论。" })).toHaveCount(1);
  await expect(page.locator(".review-card").filter({ hasText: "此会话已关闭自动审阅，本次没有产生审查结论。" })).toHaveCount(1);

  // Failed checkpoint stays red with its reason; an empty completed checkpoint
  // says there is no review record; the JSON review is a Quick pill.
  const failed = page.locator(".review-card.is-fail");
  await expect(failed).toHaveCount(1);
  await expect(failed.locator(".review-empty")).toHaveText("审查模型输出无法解析");
  const empty = page.locator(".review-card").filter({ hasText: "这个检查点没有产生审查记录。" });
  await expect(empty).toHaveCount(1);
  const jsonCard = page.locator(".review-card").filter({ hasText: "results/table.json" });
  await expect(jsonCard).toBeVisible();
  await expect(jsonCard.locator(".review-pill").first()).toHaveText("快速");
  // Long/Unicode names do not break layout or inject markup.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await expect(page.locator(".review-card img")).toHaveCount(0);

  // Recovery: a normal manual review still succeeds after all the abnormal
  // states and leaves exactly one new task.
  const tasksBefore = mock.state.reviewer.tasks.length;
  const menu = await openMenu(page);
  await menu.getByRole("button", { name: "立即审查" }).click();
  await expect(page.locator(".toast.toast-info")).toContainText("已开始审查。");
  await expect.poll(() => mock.state.reviewer.tasks.length).toBe(tasksBefore + 1);
  expect(mock.state.reviewer.tasks.at(-1)).toMatchObject({ origin: "manual", status: "completed" });
  // Reload reads the same abnormal outcomes back without turning them into passes.
  await page.reload();
  await expect(page.locator(".review-card.is-fail")).toHaveCount(1);
  await expect(page.locator(".review-card.is-pass").first()).toBeVisible();
});
