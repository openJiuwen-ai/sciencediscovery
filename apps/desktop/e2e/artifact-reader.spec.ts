/**
 * E2E-META
 * Purpose: Exercise the artifact dialog's reading mode, retry entry, and the reader's type size against the deterministic API fixture.
 * Steps:
 *   1. Open a report in the workspace panel and enter full screen with the shortcut.
 *   2. Change the type size and read it back, then leave with Escape.
 *   3. Reload and check the size was remembered.
 *   4. Open an artifact chip's dialog, stretch it over the window, and leave it one layer at a time.
 *   5. Fail the preview content read, press 重试, and read the version content again.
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

/**
 * The reading mode's two remaining surfaces from #1807: the artifact dialog can
 * now stretch over the window, and both readers offer the three type sizes and
 * the Ctrl/Cmd+Shift+F shortcut.
 *
 * The facts here are the ones a screenshot cannot state: which element owns
 * the mode, what the keyboard does to one layer at a time, the computed type
 * size, and the value the browser keeps after a reload.
 */
import { expect, test, type Page } from "@playwright/test";

import { RIGHT_PANEL_STORAGE_KEY } from "../src/state/storage.js";
import {
  TOKEN,
  TOKEN_STORAGE_KEY,
  installMockApi,
  makeSession,
  makeSessionWithTranscript,
  type JsonRecord,
} from "./fixtures.js";

const SESSION = "session-1";
const FONT_KEY = "sciencediscovery-desktop:reader-font";

const SENTENCE = "晶体结构分析是材料科学的基础方法之一，通过衍射数据确定原子在晶胞中的位置，"
  + "进而理解材料的物理与化学性质。本报告汇总了本次任务的采样参数、处理步骤与主要结论。";

const REPORT = ["# 晶体结构分析报告", "", "## 一、背景", "", SENTENCE, "", SENTENCE, "", "## 二、结论", "", SENTENCE].join("\n");

/** The report the dialog opens: two chips, so the dialog can be opened from the
 *  panel with a press rather than a search — one prose artifact and one table. */
const CHIP_REPORT = "# 报告\n\n甲烷转化率提升 [artifact1]，原始数据见 [artifact2]。\n";

function output(
  artifactId: string,
  version: number,
  over: { kind?: string; mediaType?: string; name: string; references?: JsonRecord[]; versionId: string },
): JsonRecord {
  return {
    artifact: {
      createdAt: "2026-10-01T08:00:00.000Z",
      createdInSessionId: SESSION,
      createdInSessionTitle: "晶体结构分析",
      currentVersion: version,
      id: artifactId,
      kind: over.kind ?? "markdown",
      logicalName: over.name,
      name: over.name,
      origin: "run",
      projectId: "project-1",
      sessionId: SESSION,
      updatedAt: "2026-10-01T09:00:00.000Z",
    },
    version: {
      artifactId,
      content: { hash: `sha256:${artifactId}`, size: 18 },
      createdAt: "2026-10-01T09:00:00.000Z",
      executionRunIds: [],
      id: over.versionId,
      inputArtifactVersionIds: [],
      mediaType: over.mediaType ?? "text/markdown",
      projectId: "project-1",
      references: over.references,
      sessionId: SESSION,
      sourcePath: `/runs/one/${over.name}`,
      version,
    },
  };
}

const CHIP_REPORT_OUTPUT = output("artifact-report", 1, {
  name: "report.md",
  references: [
    { id: "artifact-summary", kind: "artifact", label: "artifact1", version: 1 },
    { id: "artifact-table", kind: "artifact", label: "artifact2", version: 1 },
  ],
  versionId: "version-1",
});

const SUMMARY_OUTPUT = output("artifact-summary", 1, {
  name: "summary.md",
  versionId: "summary-version-1",
});

const TABLE_OUTPUT = output("artifact-table", 1, {
  kind: "table",
  mediaType: "text/csv",
  name: "previous.csv",
  versionId: "table-version-1",
});

/** More rows than the window is high, so a full-screen table has to scroll. */
const CSV = `${["sample", "intensity"].join(",")}\n${
  Array.from({ length: 60 }, (_, index) => `S${index + 1},${index * 1.5}`).join("\n")}\n`;

async function openPanelFile(page: Page): Promise<void> {
  // The panel's open state is remembered, so after a reload it may already be
  // on screen; pressing the rail control then would close it. Wait for the
  // shell to render first, or a boot in progress reads as closed and the click
  // then looks for a control the open panel has renamed.
  await expect(page.locator(".workspace-panel")).toBeAttached();
  if (!(await page.locator(".workspace-panel").isVisible())) {
    await page.getByRole("button", { name: "工作区面板" }).click();
  }
  const panel = page.locator(".workspace-panel");
  await panel.getByRole("tab", { name: "工作区" }).click();
  await panel.getByRole("button", { name: /report\.md/u }).click();
  await expect(panel.locator(".doc-body")).toContainText("晶体结构分析");
}

async function openArtifactDialog(page: Page, chip = 0): Promise<void> {
  const panel = page.locator(".workspace-panel");
  await page.getByRole("button", { name: "工作区面板" }).click();
  await panel.getByRole("tab", { name: "产物" }).click();
  await panel.getByRole("button", { name: "report.md" }).click();
  await expect(panel.locator(".doc-body")).toContainText("甲烷转化率提升");
  await panel.locator(".graph-chip").nth(chip).click();
  await expect(page.locator(".artifact-dialog")).toBeVisible();
}

/** The fixture the dialog journeys share: the chip report, one prose artifact
 *  and one table. */
function artifactOptions(): NonNullable<Parameters<typeof installMockApi>[1]> {
  return {
    artifactContents: {
      "summary-version-1": REPORT,
      "table-version-1": CSV,
      "version-1": CHIP_REPORT,
    },
    artifactsBySession: { [SESSION]: [CHIP_REPORT_OUTPUT, SUMMARY_OUTPUT, TABLE_OUTPUT] },
    artifactVersions: {
      [`${SESSION}|artifact-report`]: [CHIP_REPORT_OUTPUT.version],
      [`${SESSION}|artifact-summary`]: [SUMMARY_OUTPUT.version],
      [`${SESSION}|artifact-table`]: [TABLE_OUTPUT.version],
    },
    sessions: [makeSessionWithTranscript()],
  };
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [TOKEN_STORAGE_KEY, TOKEN] as const);
});

test("zh: the shortcut enters the panel's reading mode, and the size is kept for the next document", async ({ page }) => {
  await installMockApi(page, {
    fileContents: { "report.md": { body: REPORT, contentType: "text/markdown" } },
    files: [{ modifiedAt: "2026-10-01T09:30:00.000Z", path: "report.md", size: REPORT.length }],
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");
  await openPanelFile(page);
  const panel = page.locator(".workspace-panel");

  // The shortcut is the second way in, beside the tab bar's control.
  await page.keyboard.press("Control+Shift+KeyF");
  await expect(panel).toHaveClass(/is-fullscreen/u);
  const sizeGroup = panel.locator(".reader-font");
  await expect(sizeGroup).toBeVisible();

  await sizeGroup.getByRole("button", { name: "正文字号 17 像素" }).click();
  const computed = await panel.locator(".doc-body .text p").first().evaluate((node) => {
    const style = getComputedStyle(node);
    return { fontSize: style.fontSize, lineHeight: style.lineHeight };
  });
  expect(computed.fontSize).toBe("17px");
  expect(computed.lineHeight).toBe("29px");
  expect(await page.evaluate((key) => localStorage.getItem(key), FONT_KEY)).toBe("17");

  // Escape leaves the mode, not the document.
  await page.keyboard.press("Escape");
  await expect(panel).not.toHaveClass(/is-fullscreen/u);
  await expect(panel.locator(".doc-body")).toContainText("晶体结构分析");

  // The choice is the reader's, so it is there again after a reload. The
  // panel's own open state is not what this test is about, so it is cleared:
  // a remembered-open panel renames the rail control and the press that opens
  // it would close it instead.
  await page.evaluate((key) => localStorage.removeItem(key), RIGHT_PANEL_STORAGE_KEY);
  await page.reload();
  await openPanelFile(page);
  await page.keyboard.press("Control+Shift+KeyF");
  await expect(panel).toHaveClass(/is-fullscreen/u);
  await expect(panel.getByRole("button", { name: "正文字号 17 像素" })).toHaveAttribute("aria-pressed", "true");
});

test("zh: plain text keeps its own size in the column and takes the reader's in full screen", async ({ page }) => {
  const prose = `晶体结构分析报告\n\n${SENTENCE}`;
  await installMockApi(page, {
    fileContents: { "notes.txt": { body: prose, contentType: "text/plain" } },
    files: [{ modifiedAt: "2026-10-01T09:30:00.000Z", path: "notes.txt", size: prose.length }],
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");
  await page.getByRole("button", { name: "工作区面板" }).click();
  const panel = page.locator(".workspace-panel");
  await panel.getByRole("tab", { name: "工作区" }).click();
  await panel.getByRole("button", { name: /notes\.txt/u }).click();
  const text = panel.locator(".doc-body .tab-content-source.is-prose");
  await expect(text).toContainText("晶体结构分析报告");
  const read = () => text.evaluate((node) => {
    const style = getComputedStyle(node);
    return { fontSize: style.fontSize, lineHeight: style.lineHeight };
  });

  // In the column the reader has not asked for anything: the page keeps the
  // size it has always had.
  const column = await read();
  expect(column.fontSize).toBe("14px");
  expect(parseFloat(column.lineHeight)).toBeCloseTo(26.6, 1);

  // The size belongs to the reading mode, and the line height follows it.
  await page.keyboard.press("Control+Shift+KeyF");
  await expect(panel).toHaveClass(/is-fullscreen/u);
  const full = await read();
  expect(full.fontSize).toBe("15px");
  expect(full.lineHeight).toBe("26px");
  await panel.getByRole("button", { name: "正文字号 20 像素" }).click();
  const large = await read();
  expect(large.fontSize).toBe("20px");
  expect(large.lineHeight).toBe("35px");
});

test("zh: a press inside a field is typed, not the reading shortcut", async ({ page }) => {
  await installMockApi(page, {
    fileContents: { "report.md": { body: REPORT, contentType: "text/markdown" } },
    files: [{ modifiedAt: "2026-10-01T09:30:00.000Z", path: "report.md", size: REPORT.length }],
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");
  await openPanelFile(page);
  const panel = page.locator(".workspace-panel");

  const composer = page.locator("textarea").first();
  await expect(composer).toBeVisible();
  await composer.click();
  await page.keyboard.press("Control+Shift+KeyF");
  await expect(panel).not.toHaveClass(/is-fullscreen/u);

  // A non-field control in the conversation is focus too: the key belongs to
  // whatever the reader is looking at, and that is not the panel here.
  await page.locator(".rail-user").focus();
  await page.keyboard.press("Control+Shift+KeyF");
  await expect(panel).not.toHaveClass(/is-fullscreen/u);
});

test("zh: a size chosen in the dialog reaches the panel's reading mode", async ({ page }) => {
  await installMockApi(page, artifactOptions());
  await page.goto("/");
  await openArtifactDialog(page);
  const dialog = page.locator(".artifact-dialog");
  await dialog.getByRole("button", { name: "全屏阅读" }).click();
  await dialog.getByRole("button", { name: "正文字号 20 像素" }).click();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(page.locator(".artifact-dialog")).toHaveCount(0);

  const panel = page.locator(".workspace-panel");
  await page.keyboard.press("Control+Shift+KeyF");
  await expect(panel).toHaveClass(/is-fullscreen/u);
  await expect(panel.getByRole("button", { name: "正文字号 20 像素" })).toHaveAttribute("aria-pressed", "true");
});

test("zh: the artifact dialog stretches over the window, and Escape leaves one layer at a time", async ({ page }) => {
  await installMockApi(page, artifactOptions());
  await page.goto("/");
  await openArtifactDialog(page);
  const dialog = page.locator(".artifact-dialog");
  await expect(dialog.locator(".artifact-dialog-head h2")).toHaveText("summary.md");

  await dialog.getByRole("button", { name: "全屏阅读" }).click();
  await expect(dialog).toHaveClass(/is-fullscreen/u);
  const box = await dialog.boundingBox();
  expect(box?.width).toBeCloseTo(1440, 0);
  expect(box?.height).toBeCloseTo(900, 0);
  // The measure is the panel's: prose is centred rather than filling the window.
  const paragraph = dialog.locator(".doc-body .text p").first();
  const measure = await paragraph.evaluate((node) => getComputedStyle(node).maxWidth);
  expect(parseFloat(measure)).toBeGreaterThan(400);
  expect(parseFloat(measure)).toBeLessThan(1440);

  // The size group is here too, and it acts on this dialog's prose.
  await dialog.getByRole("button", { name: "正文字号 20 像素" }).click();
  expect(await paragraph.evaluate((node) => getComputedStyle(node).fontSize)).toBe("20px");

  // One Escape leaves the reading mode and the dialog stays; the next closes it.
  await page.keyboard.press("Escape");
  await expect(dialog).not.toHaveClass(/is-fullscreen/u);
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator(".artifact-dialog")).toHaveCount(0);
});

test("zh: the shortcut toggles the dialog's reading mode without closing it", async ({ page }) => {
  await installMockApi(page, artifactOptions());
  await page.goto("/");
  await openArtifactDialog(page);
  const dialog = page.locator(".artifact-dialog");

  await page.keyboard.press("Control+Shift+KeyF");
  await expect(dialog).toHaveClass(/is-fullscreen/u);
  await page.keyboard.press("Control+Shift+KeyF");
  await expect(dialog).not.toHaveClass(/is-fullscreen/u);
  await expect(dialog).toBeVisible();
});

test("zh: a table fills the dialog's reading mode rather than taking the prose measure", async ({ page }) => {
  await installMockApi(page, artifactOptions());
  await page.goto("/");
  await openArtifactDialog(page, 1);
  const dialog = page.locator(".artifact-dialog");
  await expect(dialog.locator(".artifact-dialog-head h2")).toHaveText("previous.csv");

  await dialog.getByRole("button", { name: "全屏阅读" }).click();
  await expect(dialog).toHaveClass(/is-fullscreen/u);
  // A table's type is its own columns, so the size group is not offered, and
  // its scroller takes the height the prose measure leaves alone.
  await expect(dialog.locator(".reader-font")).toHaveCount(0);
  const height = await dialog.locator(".data-scroll").evaluate((node) => node.getBoundingClientRect().height);
  expect(height).toBeGreaterThan(600);
});

test("zh: a failed preview offers 重试 and re-reads the version content", async ({ page }) => {
  const options = artifactOptions();
  options.fail = {
    message: "artifact bytes are missing",
    method: "GET",
    path: /artifact-versions\/summary-version-1\/content/u,
  };
  const mock = await installMockApi(page, options);
  await page.goto("/");
  await openArtifactDialog(page);
  const dialog = page.locator(".artifact-dialog");
  const contentCalls = () => mock.calls
    .filter((call) => call.path === `/api/sessions/${SESSION}/artifact-versions/summary-version-1/content`)
    .length;

  await expect(dialog.locator(".doc-body .memory-state")).toContainText("artifact bytes are missing");
  const retry = dialog.getByRole("button", { name: "重试" });
  await expect(retry).toBeVisible();
  expect(contentCalls()).toBe(1);

  // The bytes become readable without closing the dialog; the press reads the
  // same version again instead of leaving the reader with only the error.
  delete options.fail;
  await retry.click();
  await expect(dialog.locator(".doc-body .text")).toContainText("晶体结构分析报告");
  await expect(retry).toHaveCount(0);
  expect(contentCalls()).toBe(2);
});

test("en: the dialog's reading control and size group are named in English", async ({ page }) => {
  await page.addInitScript(([key, value]) => localStorage.setItem(key, value), ["sciencediscovery-desktop:locale", "en"] as const);
  await installMockApi(page, artifactOptions());
  await page.goto("/");
  await page.getByRole("button", { name: "Workspace panel" }).click();
  const panel = page.locator(".workspace-panel");
  await panel.getByRole("tab", { name: "Artifacts" }).click();
  await panel.getByRole("button", { name: "report.md" }).click();
  await expect(panel.locator(".doc-body")).toContainText("甲烷转化率提升");
  await panel.locator(".graph-chip").first().click();
  const dialog = page.locator(".artifact-dialog");
  await expect(dialog.locator(".artifact-dialog-head h2")).toHaveText("summary.md");

  await dialog.getByRole("button", { name: "Read full screen" }).click();
  await expect(dialog).toHaveClass(/is-fullscreen/u);
  await expect(dialog.getByRole("group", { name: "Text size" })).toBeVisible();
  await dialog.getByRole("button", { name: "Text size 20 pixels" }).click();
  expect(await dialog.locator(".doc-body .text p").first().evaluate((node) => getComputedStyle(node).fontSize)).toBe("20px");
});