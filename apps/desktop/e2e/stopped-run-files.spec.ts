/**
 * E2E-META
 * Purpose: Exercise the Desktop stopped-run files journey against the deterministic API fixture.
 * Steps:
 *   1. Open a Session whose cancelled run reports the files it left in the workspace.
 *   2. Assert the previous record shows no notice, in Chinese and in English.
 *   3. Assert the transcript lists them and publishes one only when the reader asks.
 *   4. Assert the published version appears in 产物 and in the turn's strip, in both languages.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; model behavior is deterministic fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: none
 * CostSideEffects: none
 */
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

import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";

import { expect, test, type Page } from "@playwright/test";

import { CREATED_AT, TOKEN_STORAGE_KEY, TOKEN, installMockApi, makeSession } from "./fixtures.js";

// The issue's shape: a run stopped after it wrote a figure and a table, whose
// model turn never reached `declare_artifact`.
const SESSION = "session-1";
const RUN = "run-cancelled-files";
const LEFT_BEHIND = [
  { modifiedAt: CREATED_AT, path: "stats.csv", size: 2_048 },
  { modifiedAt: CREATED_AT, path: "figures/box.png", size: 81_920 },
  // A realistic long path: the row has to wrap the name rather than clip it.
  { modifiedAt: CREATED_AT, path: "analysis/round-4/final-figure-for-the-cancelled-run-with-a-long-name.png", size: 65_536 },
  // An import that was in the workspace before the run. It has no run to be
  // attributed to, so the row says so instead of offering a publish action.
  {
    modifiedAt: CREATED_AT,
    path: "experiment.csv",
    provenance: { fileId: "file-upload", origin: "upload", recordedAt: CREATED_AT, revisionId: "revision-upload" },
    size: 3_300,
  },
];

function cancelledRun(files: typeof LEFT_BEHIND | undefined) {
  const run = {
    createdAt: CREATED_AT,
    finishedAt: CREATED_AT,
    id: RUN,
    prompt: "分析这批数据并画图",
    queueOrder: 0,
    sessionId: SESSION,
    status: "cancelled",
    userMessageId: "message-user",
  };
  return {
    run,
    events: [
      { model: { name: "Qwen Max" }, runId: RUN, settings: {}, type: "run.started" },
      { responseId: "response-1", turn: 1, type: "assistant.response.started" },
      { delta: "我先写脚本，再画图。", responseId: "response-1", turn: 1, type: "assistant.delta" },
      { ...(files === undefined ? {} : { files }), reason: "Run cancelled", runId: RUN, type: "run.cancelled" },
      { run, status: "cancelled", type: "run.status" },
    ],
  };
}

/** The SessionArtifactOutput the publish route answers with, in the API's shape. */
function publishedOutput(): { artifact: Record<string, unknown>; version: Record<string, unknown> } {
  return {
    artifact: {
      createdAt: CREATED_AT,
      createdInSessionId: SESSION,
      createdInSessionTitle: "晶体结构分析",
      id: "artifact-stats",
      kind: "dataset",
      logicalName: "stats.csv",
      name: "stats.csv",
      origin: "llm_declared",
      projectId: "project-1",
      sessionId: SESSION,
      title: "stats.csv",
      updatedAt: CREATED_AT,
    },
    version: {
      artifactId: "artifact-stats",
      content: { hash: `sha256:${"0".repeat(64)}`, size: 2_048 },
      createdAt: CREATED_AT,
      executionRunIds: [],
      id: "artifact-stats-v1",
      inputArtifactVersionIds: [],
      mediaType: "text/csv",
      projectId: "project-1",
      sessionId: SESSION,
      sourcePath: "stats.csv",
      turnId: RUN,
      version: 1,
    },
  };
}

async function capture(page: Page, name: string): Promise<void> {
  const dir = process.env.E2E_CAPTURE_DIR?.trim();
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  // Let the view's entry paint settle so the frame shows the final surface.
  await page.waitForTimeout(200);
  await page.screenshot({ path: resolve(dir, `${name}.png`) });
}

async function openSession(page: Page, title: string): Promise<void> {
  const project = page.locator(".side-project-toggle").filter({ hasText: "默认项目" });
  await expect(project).toBeVisible();
  if (await project.getAttribute("aria-expanded") === "false") await project.click();
  const group = page.locator(".side-project").filter({ has: project }).locator("..");
  await group.locator(".side-session").filter({ hasText: title }).click();
  await expect(page.locator("#composer-textarea")).toBeEnabled();
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

test("a cancelled run lists the files it left behind and publishes one on request", async ({ page }) => {
  let includeFiles = false;
  let refusePublish = false;
  const published: Array<Record<string, unknown>> = [];
  const publishes: Array<{ path?: string; runId?: string }> = [];
  const session = makeSession({
    messages: [{ content: "分析这批数据并画图", createdAt: CREATED_AT, id: "message-user", role: "user" }],
  });
  await installMockApi(page, {
    runsBySession: { [SESSION]: [cancelledRun(undefined)] },
    sessions: [session],
  });
  // The replay is the reader's route back to a finished run, and the mutable
  // flag is how the same Session renders the record before and after the field
  // existed: the first frame is the previous behaviour, the second is #1605.
  await page.route(`**/api/sessions/${SESSION}/runs/${RUN}/events**`, async route => {
    await route.fulfill({
      body: JSON.stringify(cancelledRun(includeFiles ? LEFT_BEHIND : undefined).events.map((event, index) => ({
        createdAt: CREATED_AT,
        event,
        runId: RUN,
        sequence: index + 1,
        sessionId: SESSION,
      }))),
      contentType: "application/json",
      status: 200,
    });
  });
  // One route for the two halves of publishing: the write records what the
  // reader asked for, and the panel's read lists what the service stored. The
  // flag drives the refused request the retry row is there for.
  await page.route(`**/api/sessions/${SESSION}/workspace/artifacts`, async route => {
    publishes.push(route.request().postDataJSON() as { path?: string; runId?: string });
    if (refusePublish) {
      await route.fulfill({
        body: JSON.stringify({ error: "Publish refused by the service" }),
        contentType: "application/json",
        status: 500,
      });
      return;
    }
    published.push(publishedOutput());
    await route.fulfill({
      body: JSON.stringify(publishedOutput()),
      contentType: "application/json",
      status: 201,
    });
  });
  await page.route(`**/api/sessions/${SESSION}/artifact-outputs`, route => route.fulfill({
    body: JSON.stringify(published),
    contentType: "application/json",
    status: 200,
  }));
  // The Session view also reads these three surfaces; without them the mock's
  // loud 404 would sit in the evidence frame.
  await page.route(`**/api/sessions/${SESSION}/configuration-requests`, route => route.fulfill({
    body: JSON.stringify({ items: [] }), contentType: "application/json", status: 200,
  }));
  await page.route(`**/api/sessions/${SESSION}/idea-tree/research`, route => route.fulfill({
    body: JSON.stringify({ items: [] }), contentType: "application/json", status: 200,
  }));
  await page.route(`**/api/sessions/${SESSION}/idea-tree/graph*`, route => route.fulfill({
    body: JSON.stringify({ graph: null, hasIdeaTreeRun: false, treeIds: [] }),
    contentType: "application/json",
    status: 200,
  }));

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await openSession(page, session.title);

  // Before #1605 a stopped run ended on the divider alone: no file names and
  // nothing that could be published.
  await expect(page.locator(".status-divider")).toContainText("已取消");
  await expect(page.locator(".stopped-files")).toHaveCount(0);
  await capture(page, "stopped-run-files-zh-before");

  // The same absent notice in English: #1605 was not locale-specific, so the
  // evidence needs the before state in the language of its after frame.
  await page.evaluate(() => localStorage.setItem("sciencediscovery-desktop:locale", "en"));
  await page.reload();
  await expect(page.locator(".status-divider")).toContainText("Cancelled");
  await expect(page.locator(".stopped-files")).toHaveCount(0);
  await capture(page, "stopped-run-files-en-before");
  await page.evaluate(() => localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN"));

  // The record with the file list (what the run now reports) adds the notice
  // without publishing anything by itself.
  includeFiles = true;
  await page.reload();
  await openSession(page, session.title);
  const notice = page.locator(".stopped-files");
  await expect(notice).toContainText("本轮已取消；工作区中有 4 个文件。");
  await expect(notice).toContainText("stats.csv");
  await expect(notice).toContainText("2.0 KB");
  await expect(notice).toContainText("figures/box.png");
  await expect(notice).toContainText("80.0 KB");
  await expect(notice).toContainText("analysis/round-4/final-figure-for-the-cancelled-run-with-a-long-name.png");
  await expect(page.getByRole("button", { name: "将 stats.csv 发布为产物" })).toBeVisible();
  // The import is listed but not publishable: the service refuses to stamp a
  // run on a file that run did not write.
  await expect(notice).toContainText("experiment.csv");
  await expect(notice).toContainText("已导入");
  await expect(page.getByRole("button", { name: "将 experiment.csv 发布为产物" })).toHaveCount(0);
  expect(publishes).toHaveLength(0);

  // The block is as readable in a narrow window: the long path wraps instead of
  // pushing the column sideways.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(notice).toBeVisible();
  expect(await notice.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  await capture(page, "stopped-run-files-zh-narrow");
  await page.setViewportSize({ width: 1440, height: 900 });

  // 产物 is untouched until the reader presses one row.
  await page.getByRole("button", { name: "工作区面板" }).click();
  const panel = page.locator(".workspace-panel");
  await expect(panel).toBeVisible();
  await panel.getByRole("tab", { name: "产物" }).click();
  await expect(panel.locator(".panel-empty")).toContainText("还没有产物。");
  // Once the panel is open its own header carries the collapse control; the
  // bar's button only exists while it is closed.
  await panel.getByRole("button", { name: "收起面板" }).click();

  await page.getByRole("button", { name: "将 stats.csv 发布为产物" }).click();
  await expect(notice).toContainText("已发布为产物");
  expect(publishes).toEqual([{ path: "stats.csv", runId: RUN }]);
  // The frame shows all three states the issue asks for: the stopped run's
  // block, the row the reader published, and the turn's 产物 cards. The cards
  // have no heading, so the strip is found by its section's name.
  const strip = page.getByRole("region", { name: "本轮产物", exact: true });
  await expect(strip).toContainText("stats.csv");
  await strip.scrollIntoViewIfNeeded();
  await capture(page, "stopped-run-files-zh-after");

  // A refused publish keeps the row and names the retry, then the retry lands.
  const figureRow = notice.locator("li").filter({ hasText: "figures/box.png" });
  refusePublish = true;
  await page.getByRole("button", { name: "将 figures/box.png 发布为产物" }).click();
  await expect(figureRow).toContainText("重试发布");
  await expect(notice.getByRole("alert")).toContainText("发布失败，请稍后重试。");
  expect(publishes.at(-1)).toEqual({ path: "figures/box.png", runId: RUN });
  refusePublish = false;
  await page.getByRole("button", { name: "将 figures/box.png 发布为产物" }).click();
  await expect(figureRow).toContainText("已发布为产物");
  await expect(notice.getByRole("alert")).toHaveCount(0);
  expect(publishes.filter((call) => call.path === "figures/box.png")).toHaveLength(2);

  // The version went through the documented declaration path with the run as
  // its turn, which is what makes 产物 list it.
  await page.getByRole("button", { name: "工作区面板" }).click();
  await expect(panel.locator(".panel-empty")).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "stats.csv" })).toBeVisible();
  await capture(page, "stopped-run-files-zh-panel");

  // The English after frame matches the Chinese one: the panel is collapsed
  // first so the column has the same width, the published list starts empty
  // again, and the reader publishes once in English.
  await panel.getByRole("button", { name: "收起面板" }).click();
  published.length = 0;
  await page.evaluate(() => localStorage.setItem("sciencediscovery-desktop:locale", "en"));
  await page.reload();
  const english = page.locator(".stopped-files");
  await expect(english).toContainText("This run was cancelled. The workspace has 4 files.");
  await expect(english).toContainText("experiment.csv");
  await expect(english).toContainText("Imported");
  await page.getByRole("button", { name: "Publish stats.csv as an artifact" }).click();
  await expect(english).toContainText("Published as artifact");
  const englishStrip = page.getByRole("region", { name: "Produced this turn", exact: true });
  await expect(englishStrip).toContainText("stats.csv");
  await englishStrip.scrollIntoViewIfNeeded();
  await capture(page, "stopped-run-files-en-after");
});
