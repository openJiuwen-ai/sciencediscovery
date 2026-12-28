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
 * Purpose: Deterministic auxiliary regressions for Reviewer Specialist negative API/read-only/seed boundaries
 *   (final-case JSON E2E-M13-47) and skip/failed/empty/mixed/long-Unicode review card rendering (E2E-M13-55);
 *   NOT Windows acceptance evidence.
 * Steps:
 *   1. Verify a read-only snapshot Session disables review entries; reject invalid message ids, invalid settings,
 *      global-off reviews, no-report reviews and idle cancel through the mock API contract with no task created;
 *      recover after a failed review request, keep long Unicode titles stable, and leave uploaded seeds unreviewed.
 *   2. Render skip reasons, failed card, empty checkpoint, JSON-forced Quick pill, mixed stale/current multi-artifact
 *      summaries and long Unicode names safely, then recover with a normal review.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; deterministic fixture reviews and endpoints.
 * WebSearch: none.
 * PaperSources: none
 * MCP: none
 * OtherExternal: none.
 * Credentials: fixture access token only.
 * CostSideEffects: isolated browser state only.
 *
 * Final-case mapping: auxiliary E2E-M13-47 and E2E-M13-55 (realRequired=false). Windows acceptance lives in
 * E2E-M13-WIN-30/WIN-37 (packaged-m13-05/06 specs).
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
      createdAt: AT, createdInSessionId: SESSION, createdInSessionTitle: "晶体结构分析",
      currentVersion: over.version ?? 1, id: artifactId, kind: over.kind ?? "markdown",
      logicalName: name, name, origin: over.origin ?? "run", projectId: "project-1",
      sessionId: SESSION, updatedAt: AT,
    },
    version: {
      artifactId, content: { hash: `sha256:${artifactId}`, size: 18 }, createdAt: AT,
      executionRunIds: [], id: versionId, inputArtifactVersionIds: [],
      mediaType: over.mediaType ?? "text/markdown", projectId: "project-1",
      references: over.references, sessionId: SESSION, sourcePath: `/runs/one/${name}`,
      version: over.version ?? 1,
    },
  };
}

const REPORT_OUTPUT = output("artifact-report", "report.md", "version-1");

async function openMenu(page: Page) {
  await page.getByRole("button", { name: "会话设置" }).click();
  return page.locator(".session-menu");
}

function reviewPosts(mock: { calls: Array<{ body?: string; method: string; path: string }> }) {
  return mock.calls.filter(
    (call) => call.method === "POST" && call.path === `/api/sessions/${SESSION}/reviewer-specialist/review`,
  );
}

test("E2E-M13-47 read-only and seed boundaries, reviewer API negative inputs, failed request recovery and long Unicode titles", async ({ page }) => {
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

  // API negative boundary validation layered over the deterministic mock (registered after it so it intercepts first).
  let globalEnabled = true;
  let failNextReview = false;
  const reviewPath = /\/api\/sessions\/([^/]+)\/reviewer-specialist\/review$/;
  const settingsPath = /\/api\/sessions\/([^/]+)\/reviewer-specialist\/settings$/;
  const globalPath = /\/api\/reviewer-specialist\/settings$/;
  const cancelPath = /\/api\/sessions\/([^/]+)\/reviewer-specialist\/cancel$/;
  const mock = await installMockApi(page, {
    artifactsBySession: { [SESSION]: [REPORT_OUTPUT] },
    sessions: [
      makeSessionWithTranscript({ title: "长标题-🧪-".repeat(12) }),
      makeSession({ id: "session-empty", messages: [], title: "No report session" }),
    ],
  });
  await page.route(globalPath, async (route) => {
    if (route.request().method() === "GET") return route.fulfill({ json: { enabled: globalEnabled, feedbackPolicy: "record" } });
    if (route.request().method() === "PUT") {
      const body = route.request().postDataJSON() as { enabled?: unknown };
      if (typeof body.enabled !== "boolean") return route.fulfill({ status: 400, json: { error: "enabled must be a boolean" } });
      globalEnabled = body.enabled;
      return route.fulfill({ json: { enabled: globalEnabled, feedbackPolicy: "record" } });
    }
    return route.continue();
  });
  await page.route(settingsPath, async (route) => {
    if (route.request().method() !== "PUT") return route.continue();
    const body = route.request().postDataJSON() as JsonRecord;
    if (!(body.level === "quick" || body.level === "deep")) {
      return route.fulfill({ status: 400, json: { error: "level must be quick or deep" } });
    }
    if (typeof body.automaticReviewEnabled !== "boolean") {
      return route.fulfill({ status: 400, json: { error: "automaticReviewEnabled must be a boolean" } });
    }
    return route.continue();
  });
  await page.route(reviewPath, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const url = new URL(route.request().url());
    const sessionId = decodeURIComponent(url.pathname.split("/")[3] ?? "");
    const body = route.request().postDataJSON() as { messageId?: unknown };
    if (typeof body.messageId !== "string"
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(body.messageId.trim())) {
      return route.fulfill({ status: 400, json: { error: "A valid reviewer message id is required" } });
    }
    if (!globalEnabled) return route.fulfill({ status: 409, json: { error: "Reviewer Specialist is off" } });
    if (sessionId === "session-empty") return route.fulfill({ status: 400, json: { error: "No report artifacts to review" } });
    if (failNextReview) {
      failNextReview = false;
      return route.fulfill({ status: 503, json: { error: "review service temporarily unavailable" } });
    }
    return route.continue();
  });
  await page.route(cancelPath, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    return route.fulfill({ status: 409, json: { error: "No Reviewer Specialist review is active for this session" } });
  });
  try {
    await page.goto("/");
    const api = async (method: string, path: string, body?: unknown) => page.evaluate(async ({ method, path, body }) => {
      const response = await fetch(path, {
        method,
        headers: { authorization: "Bearer e2e-token", "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return response.status;
    }, { method, path, body });

    // Invalid messageId / settings / global-off / no-report / idle cancel are rejected without creating tasks.
    for (const messageId of ["", "not-a-uuid", "123"]) {
      expect(await api("POST", `/api/sessions/${SESSION}/reviewer-specialist/review`, { messageId })).toBe(400);
    }
    expect(await api("PUT", `/api/sessions/${SESSION}/reviewer-specialist/settings`, { automaticReviewEnabled: false, level: "ultra" })).toBe(400);
    expect(await api("PUT", `/api/sessions/${SESSION}/reviewer-specialist/settings`, { automaticReviewEnabled: "yes", level: "quick" })).toBe(400);
    expect(await api("POST", `/api/sessions/${SESSION}/reviewer-specialist/cancel`, {})).toBe(409);
    expect(await api("PUT", "/api/reviewer-specialist/settings", { enabled: false })).toBe(200);
    expect(await api("POST", `/api/sessions/${SESSION}/reviewer-specialist/review`, { messageId: "11111111-1111-4111-8111-111111111111" })).toBe(409);
    expect(mock.state.reviewer.tasks).toEqual([]);
    expect(await api("PUT", "/api/reviewer-specialist/settings", { enabled: true })).toBe(200);
    expect(await api("POST", "/api/sessions/session-empty/reviewer-specialist/review", { messageId: "22222222-2222-4222-8222-222222222222" }))
      .toBe(400);

    // Normal Session: a failed review request shows an error and creates no task; long Unicode titles stay stable.
    failNextReview = true;
    const menu = await openMenu(page);
    await menu.getByRole("button", { name: "立即审查" }).click();
    await expect(page.locator(".toast.toast-error")).toContainText("review service temporarily unavailable");
    expect(mock.state.reviewer.tasks).toEqual([]);
    await menu.getByRole("button", { name: "立即审查" }).click();
    await expect(page.locator(".toast.toast-info")).toContainText("已开始审查。");
    await expect.poll(() => mock.state.reviewer.tasks.length).toBe(1);
    const task = mock.state.reviewer.tasks[0]!;
    expect(task.origin).toBe("manual");
    expect(task.reviewLevel).toBe("quick");
    expect(String(task.checkpointMessageId)).toMatch(/^[0-9a-f-]{36}$/u);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);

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
    expect(reviewPosts(mock)).toHaveLength(1);
  } finally {
    await page.unroute(globalPath);
    await page.unroute(settingsPath);
    await page.unroute(reviewPath);
    await page.unroute(cancelPath);
  }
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
  // Mixed stale/current multi-artifact summary reports the worse one and the counts of both.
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

  // Skip reasons are named precisely; an unknown reason still says skipped rather than implying pass/failure.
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

  // Failed checkpoint stays red with its reason; an empty completed checkpoint says no review record; JSON is Quick.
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

  // Recovery: a normal manual review still succeeds after abnormal states and leaves exactly one new task.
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
