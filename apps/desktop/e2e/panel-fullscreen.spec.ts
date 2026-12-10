/**
 * E2E-META
 * Purpose: Exercise the Desktop workspace panel's full screen against the deterministic API fixture.
 * Steps:
 *   1. Open a document in the panel and read part of it.
 *   2. Turn full screen on with its control and off with Escape, and check what the reader sees each time.
 *   3. Leave full screen by collapsing the panel, and share the window with the structure viewer's own full screen.
 *   4. Read a table and a PDF in full screen.
 *   5. Find the control by its English names.
 *   6. Open the account page, the search palette and the research package dialog from the session column while reading full screen.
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
 * Full screen in the workspace panel: the panel stretched over the conversation
 * column, with the document in it.
 *
 * What has to hold is a set of facts about the page's geometry and about what
 * stays the same, none of which a render can show: the panel's left edge lands
 * where the conversation column's was, the column keeps its own width under the
 * panel, the document is not mounted again, and the reader's place survives
 * the document being wrapped again at the other width.
 */
import { expect, test as base, type Locator, type Page } from "@playwright/test";

import { createJourneyReporter, type JourneyReporter } from "../../../test/helpers/journey-report.ts";

import {
  TOKEN,
  TOKEN_STORAGE_KEY,
  installMockApi,
  makeSession,
  makeSessionWithTranscript,
  revealAndClick,
  type FileContent,
  type MockOptions,
} from "./fixtures.js";

const test = base.extend<{ journey: JourneyReporter }>({ journey: async ({ page }, use, info) => {
  const reporter = createJourneyReporter(page, info); try { await use(reporter); } finally { await reporter.finalize(); }
} });

/** Two atoms of alanine, enough for Mol* to recognise a PDB. */
const PDB = [
  "ATOM      1  CA  ALA A   1      11.104  13.207   8.783  1.00 20.00           C",
  "ATOM      2  CB  ALA A   1      12.560  13.600   8.783  1.00 20.00           C",
  "END",
  "",
].join("\n");

const PDF = Buffer.from(
  "%PDF-1.4\n"
  + "1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n"
  + "2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n"
  + "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\n"
  + "trailer<</Root 1 0 R>>\n%%EOF\n",
  "latin1",
);

const SENTENCE = "晶体结构分析是材料科学的基础方法之一，通过衍射数据确定原子在晶胞中的位置，"
  + "进而理解材料的物理与化学性质。本报告汇总了本次任务的采样参数、处理步骤与主要结论。";

/** A report long enough to scroll in the narrow panel and in full screen, with
 *  a heading, a table and numbered paragraphs to find a place by. */
const REPORT = [
  "# 晶体结构分析报告",
  "",
  "| 指标 | 数值 | 说明 |",
  "| --- | --- | --- |",
  "| 晶格常数 a | 3.905 Å | 立方相 |",
  "",
  ...Array.from({ length: 40 }, (_, index) => `## 第 ${index + 1} 节\n\n${SENTENCE}${SENTENCE}\n`),
].join("\n");

/** A table with more rows than the document area is high. */
const CSV = `${["sample", "intensity", "note"].join(",")}\n${
  Array.from({ length: 60 }, (_, index) => `S${index + 1},${index * 1.5},row ${index + 1}`).join("\n")}\n`;

/** The control's names and the group tab that holds workspace files. */
const WORDS = {
  en: { exit: "Exit full screen", files: "Workspace", open: "Read full screen", panel: "Workspace panel" },
  zh: { exit: "退出全屏", files: "工作区", open: "全屏阅读", panel: "工作区面板" },
} as const;

function file(path: string, content: FileContent): { files: unknown[]; fileContents: Record<string, FileContent> } {
  const size = typeof content.body === "string" ? Buffer.byteLength(content.body) : content.body.byteLength;
  return {
    files: [{ modifiedAt: "2026-10-01T09:30:00.000Z", path, size }],
    fileContents: { [path]: content },
  };
}

/** Several workspace files at once. */
function files(...entries: readonly (readonly [string, FileContent])[]): {
  files: unknown[];
  fileContents: Record<string, FileContent>;
} {
  const merged = { files: [] as unknown[], fileContents: {} as Record<string, FileContent> };
  for (const [path, content] of entries) {
    const one = file(path, content);
    merged.files.push(...one.files);
    merged.fileContents = { ...merged.fileContents, ...one.fileContents };
  }
  return merged;
}

/** Open the workspace panel, switch it to the workspace files and open one of them. */
async function openFile(page: Page, options: MockOptions, path: string, locale: "en" | "zh" = "zh"): Promise<Locator> {
  await installMockApi(page, { sessions: [makeSessionWithTranscript()], ...options });
  await page.goto("/");
  await page.getByRole("button", { name: WORDS[locale].panel }).click();
  const panel = page.locator(".workspace-panel");
  await panel.getByRole("tab", { name: WORDS[locale].files }).click();
  const name = path.slice(path.lastIndexOf("/") + 1);
  const row = panel.getByRole("button", { name: new RegExp(name.replace(/\./gu, "\\."), "u") });
  await expect(row).toBeVisible();
  await row.click();
  await expect(panel.locator(".doc-body")).toBeVisible();
  return panel;
}

/** Where the conversation column and the panel are, and whether the column takes the keyboard. */
function layout(page: Page): Promise<{
  conversation: { left: number; width: number };
  inert: boolean;
  panel: { left: number; width: number };
  viewport: number;
}> {
  return page.evaluate(() => {
    const box = (selector: string) => {
      const rect = document.querySelector(selector)!.getBoundingClientRect();
      return { left: rect.left, width: rect.width };
    };
    return {
      conversation: box(".main-area"),
      inert: document.querySelector(".main-area")!.hasAttribute("inert"),
      panel: box(".workspace-panel"),
      viewport: window.innerWidth,
    };
  });
}

/** Scroll the document until the n-th section heading has started 30px above the document's top edge. */
async function readFrom(page: Page, section: number): Promise<void> {
  const body = page.locator(".doc-body");
  await body.evaluate((node, index) => {
    const heading = node.querySelectorAll("h2")[index]!;
    node.scrollTop += heading.getBoundingClientRect().top - node.getBoundingClientRect().top + 30;
  }, section);
}

/** The heading's distance above the document's top edge, which is what the reader's place is. */
function place(page: Page, section: number): Promise<number> {
  return page.locator(".doc-body").evaluate((node, index) => {
    const heading = node.querySelectorAll("h2")[index]!;
    return heading.getBoundingClientRect().top - node.getBoundingClientRect().top;
  }, section);
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

test.describe("全屏阅读", () => {
  test("zh: full screen gives the panel the conversation column's room and gives it back", { tag: "@mocked" }, async ({ page, journey }) => {
    const panel = await openFile(page, file("report.md", { body: REPORT, contentType: "text/markdown" }), "report.md");
    journey.scenario({
      goal: "Read a long report in the panel without losing the place",
      preconditions: ["A report is open in the workspace panel"],
    });

    const before = await layout(page);
    await journey.step("读到报告中间", "文档停在某一节的开头，对话栏在面板左边。", async () => {
      await readFrom(page, 11);
      // Mark the document's box: full screen must keep this very element.
      await page.locator(".doc-body").evaluate((node) => { node.setAttribute("data-fullscreen-probe", "kept"); });
      expect(await place(page, 11)).toBeCloseTo(-30, 0);
    });

    await journey.step("点「全屏阅读」", "面板从对话栏原来的左边缘一直铺到窗口右边，文档居中限宽，表格通栏；左侧导航和会话列表还在。", async () => {
      await panel.getByRole("button", { name: WORDS.zh.open }).click();
      await expect(panel).toHaveClass(/is-fullscreen/u);

      const after = await layout(page);
      // The panel starts where the conversation column does, and ends at the window.
      expect(after.panel.left).toBeCloseTo(before.conversation.left, 0);
      expect(after.panel.left + after.panel.width).toBeCloseTo(after.viewport, 0);
      // The column is exactly where it was: covered, not resized.
      expect(after.conversation.left).toBeCloseTo(before.conversation.left, 1);
      expect(after.conversation.width).toBeCloseTo(before.conversation.width, 1);
      // The shell reports the mode through an effect, so the covered column
      // becomes inert a commit after the class appears.
      await expect.poll(async () => (await layout(page)).inert).toBe(true);

      // The document is the same element, at the same place in its content.
      await expect(page.locator('[data-fullscreen-probe="kept"]')).toHaveCount(1);
      expect(await place(page, 11)).toBeCloseTo(-30, 0);

      // The list gives the document the whole panel, and neither divider is left.
      await expect(panel.locator(".panel-list")).toBeHidden();
      await expect(panel.getByRole("separator", { name: "调整面板宽度" })).toHaveCount(0);
      await expect(panel.getByRole("separator", { name: "调整列表宽度" })).toHaveCount(0);

      // Prose keeps a measure and is centred; the heading shares its edge; the
      // table keeps the whole width.
      const measure = await page.locator(".doc-body").evaluate((node) => {
        const rect = (element: Element) => element.getBoundingClientRect();
        const body = rect(node);
        const paragraph = rect(node.querySelector(".text p")!);
        const heading = rect(node.querySelector(".text h2")!);
        const table = rect(node.querySelector(".text table")!);
        return {
          centred: Math.abs(paragraph.left - body.left - (body.right - paragraph.right)),
          headingEdge: Math.abs(heading.left - paragraph.left),
          narrower: paragraph.width < (body.width - 48) * 0.75,
          tableWider: table.width > paragraph.width + 100,
        };
      });
      expect(measure.centred).toBeLessThanOrEqual(2);
      expect(measure.headingEdge).toBeLessThanOrEqual(1);
      expect(measure.narrower).toBe(true);
      expect(measure.tableWider).toBe(true);

      // The control stays where it was and now offers the way out.
      const exit = panel.getByRole("button", { name: WORDS.zh.exit });
      await expect(exit).toBeFocused();
      await expect(exit).toHaveAttribute("aria-pressed", "true");
    });

    await journey.step("按 Esc", "面板回到右侧，文件列表和拖动条回来，文档还停在刚才读到的那一节。", async () => {
      await page.keyboard.press("Escape");
      await expect(panel).not.toHaveClass(/is-fullscreen/u);
      const again = await layout(page);
      expect(again.panel.left).toBeCloseTo(before.panel.left, 1);
      expect(again.panel.width).toBeCloseTo(before.panel.width, 1);
      expect(again.inert).toBe(false);
      await expect(panel.locator(".panel-list")).toBeVisible();
      await expect(panel.getByRole("separator", { name: "调整面板宽度" })).toHaveCount(1);
      expect(await place(page, 11)).toBeCloseTo(-30, 0);
      await expect(panel.getByRole("button", { name: WORDS.zh.open })).toBeFocused();
    });

    await journey.step("全屏时收起面板", "面板整块收起，对话栏恢复响应；再打开时落在产物页签的紧凑列表，回到工作区页签仍是原来的读取宽度。", async () => {
      await panel.getByRole("button", { name: WORDS.zh.open }).click();
      await expect(panel).toHaveClass(/is-fullscreen/u);
      await panel.getByRole("button", { name: "收起面板" }).click();
      await expect(panel).toBeHidden();
      expect((await layout(page)).inert).toBe(false);

      await page.getByRole("button", { name: WORDS.zh.panel }).click();
      await expect(panel).toBeVisible();
      await expect(panel).not.toHaveClass(/is-fullscreen/u);
      // Closing the panel resets the group to 产物 (App's `collapsePanel`), and
      // no artifact is open, so the panel comes back as the compact list. The
      // file document is still open in 工作区, and showing it returns the width
      // the reader was reading at.
      await expect(panel).toHaveClass(/is-compact/u);
      await panel.getByRole("tab", { name: "工作区" }).click();
      const reopened = await layout(page);
      expect(reopened.panel.width).toBeCloseTo(before.panel.width, 1);
    });
  });

  test("the structure viewer's own full screen is above the panel's, and Escape leaves one layer at a time", { tag: "@mocked" }, async ({ page, journey }) => {
    const panel = await openFile(page, file("crystal.pdb", { body: PDB, contentType: "chemical/x-pdb" }), "crystal.pdb");
    journey.scenario({
      goal: "Look at a structure from a full-screen panel and get back to the panel",
      preconditions: ["A structure file is open in the workspace panel"],
    });

    const viewer = panel.getByRole("group", { name: "crystal.pdb 的三维结构" });
    // Mol* is loaded on first use, so the first structure takes a while.
    await expect(viewer).toBeVisible({ timeout: 30_000 });

    await journey.step("全屏阅读时点结构模型", "三维结构占满整个窗口，盖住全屏的面板。", async () => {
      await panel.getByRole("button", { name: WORDS.zh.open }).click();
      await expect(panel).toHaveClass(/is-fullscreen/u);
      await viewer.click({ position: { x: 4, y: 4 } });
      const structure = panel.locator(".molstar-shell.is-fullscreen");
      await expect(structure).toBeVisible();
      const box = await structure.boundingBox();
      const stretched = await layout(page);
      expect(box).not.toBeNull();
      expect(box!.x).toBeLessThan(stretched.panel.left);
      expect(box!.x + box!.width).toBeCloseTo(stretched.viewport, 0);
    });

    await journey.step("按两次 Esc", "第一次回到全屏的面板，第二次面板回到右侧。", async () => {
      await page.keyboard.press("Escape");
      await expect(panel.locator(".molstar-shell.is-fullscreen")).toHaveCount(0);
      await expect(panel).toHaveClass(/is-fullscreen/u);

      await page.keyboard.press("Escape");
      await expect(panel).not.toHaveClass(/is-fullscreen/u);
    });
  });

  test("a long table keeps its header in view and a PDF fills the document area", { tag: "@mocked" }, async ({ page, journey }) => {
    journey.scenario({
      goal: "Read a long table and a PDF without the page scrolling away from them",
      preconditions: ["A table is open in the workspace panel"],
    });
    const panel = await openFile(
      page,
      files(
        ["samples.csv", { body: CSV, contentType: "text/csv" }],
        ["paper.pdf", { body: PDF, contentType: "application/pdf" }],
      ),
      "samples.csv",
    );
    const table = panel.locator(".data-scroll");
    const documentBox = () => page.locator(".doc-body").boundingBox();

    // Open the PDF as well, then return to the table: full screen hides the
    // list, so both documents have to be open before it starts.
    await panel.getByRole("button", { name: /paper\.pdf/u }).click();
    await expect(panel.locator(".pdf-view iframe")).toHaveAttribute("title", "paper.pdf");
    await panel.locator(".doc-tab", { hasText: "samples.csv" }).getByRole("tab").click();
    await expect(table).toBeVisible();

    await journey.step("全屏阅读一张长表格", "表格在文档区域内滚动，向下滚之后表头仍然看得见。", async () => {
      // In the column the table is as tall as its rows, so the page scrolls.
      const columnTable = (await table.boundingBox())!;
      expect(columnTable.height).toBeGreaterThan(900);
      await panel.getByRole("button", { name: WORDS.zh.open }).click();
      await expect(panel).toHaveClass(/is-fullscreen/u);

      const area = (await documentBox())!;
      const box = (await table.boundingBox())!;
      expect(box.height).toBeGreaterThan(300);
      expect(box.y + box.height).toBeLessThanOrEqual(area.y + area.height + 1);

      await table.evaluate((node) => { node.scrollTop = 240; });
      // The header's first cell with a name: the one before it is the row-number gutter.
      const header = (await table.locator("thead th").filter({ hasText: "sample" }).boundingBox())!;
      // It stays at the top of the scroll box, inside the box's own 1px border.
      expect(header.y - box.y).toBeGreaterThanOrEqual(0);
      expect(header.y - box.y).toBeLessThan(2);
      expect(await page.locator(".doc-body").evaluate((node) => node.scrollTop)).toBe(0);
    });

    await journey.step("全屏阅读一份 PDF", "PDF 的查看器从文档区顶部一直铺到底部。", async () => {
      await panel.locator(".doc-tab", { hasText: "paper.pdf" }).getByRole("tab").click();
      const frame = panel.locator(".pdf-view iframe");
      await expect(frame).toHaveAttribute("title", "paper.pdf");
      await expect(panel).toHaveClass(/is-fullscreen/u);

      const area = (await documentBox())!;
      const box = (await frame.boundingBox())!;
      expect(box.height).toBeGreaterThan(500);
      expect(area.y + area.height - (box.y + box.height)).toBeLessThan(80);
    });
  });

  test("en: the control is named in English", { tag: "@mocked" }, async ({ page, journey }) => {
    await page.addInitScript(
      ([key, value]) => localStorage.setItem(key, value),
      ["sciencediscovery-desktop:locale", "en"] as const,
    );
    const panel = await openFile(page, file("report.md", { body: REPORT, contentType: "text/markdown" }), "report.md", "en");
    journey.scenario({
      goal: "Find full screen in the English interface",
      preconditions: ["The interface language is English and a report is open"],
    });

    await journey.step("Click Read full screen, then Exit full screen", "The same control offers the way in and the way out.", async () => {
      await panel.getByRole("button", { name: WORDS.en.open }).click();
      await expect(panel).toHaveClass(/is-fullscreen/u);
      await expect(panel.getByRole("button", { name: WORDS.en.exit })).toBeFocused();
      await panel.getByRole("button", { name: WORDS.en.exit }).click();
      await expect(panel).not.toHaveClass(/is-fullscreen/u);
      await expect(panel.getByRole("button", { name: WORDS.en.open })).toBeFocused();
    });
  });

  test("zh: a workspace surface opened from the rail stands the reading mode down", { tag: "@mocked" }, async ({ page, journey }) => {
    const panel = await openFile(page, file("report.md", { body: REPORT, contentType: "text/markdown" }), "report.md");
    journey.scenario({
      goal: "Open the account page from the rail while a report is full screen",
      preconditions: ["A report is open in the panel and full screen"],
    });

    await journey.step("全屏时点左侧的「用户」", "阅读模式退出，账户页整页显示在面板之上。", async () => {
      await panel.getByRole("button", { name: WORDS.zh.open }).click();
      await expect(panel).toHaveClass(/is-fullscreen/u);
      // The rail's account entry, signed in or not: the mocked app has no
      // account, so its name is the sign-in one.
      await page.locator(".rail-foot").getByRole("button").click();
      // The account page is drawn below the panel's layer; the reading mode
      // gives way rather than leaving it hidden under the panel.
      await expect(panel).not.toHaveClass(/is-fullscreen/u);
      const account = page.locator(".account-page");
      await expect(account).toBeVisible();
      const onTop = await page.evaluate(() => {
        const page_ = document.querySelector(".account-page");
        if (page_ === null) return false;
        const box = page_.getBoundingClientRect();
        const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
        return hit !== null && page_.contains(hit);
      });
      expect(onTop).toBe(true);
    });
  });

  test("zh: the search palette stands the reading mode down and opens over the workspace", { tag: "@mocked" }, async ({ page, journey }) => {
    const panel = await openFile(page, file("report.md", { body: REPORT, contentType: "text/markdown" }), "report.md");
    journey.scenario({
      goal: "Search from the session column while a report is full screen",
      preconditions: ["A report is open in the panel and full screen"],
    });

    await journey.step("全屏时按 Ctrl+K", "阅读模式退出，搜索面板出现在工作区之上并把焦点放在输入框。", async () => {
      await panel.getByRole("button", { name: WORDS.zh.open }).click();
      await expect(panel).toHaveClass(/is-fullscreen/u);
      await page.keyboard.press("Control+KeyK");
      await expect(panel).not.toHaveClass(/is-fullscreen/u);
      const palette = page.locator(".search-panel");
      await expect(palette).toBeVisible();
      await expect(page.locator(".search-panel-input")).toBeFocused();
      const onTop = await page.evaluate(() => {
        const palette_ = document.querySelector(".search-panel");
        if (palette_ === null) return false;
        const box = palette_.getBoundingClientRect();
        const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
        return hit !== null && palette_.contains(hit);
      });
      expect(onTop).toBe(true);
      await page.keyboard.press("Escape");
      await expect(palette).toHaveCount(0);
      // A palette closing does not put the reading mode back: it was left.
      await expect(panel).not.toHaveClass(/is-fullscreen/u);
    });
  });

  test("zh: the research package dialog over a full-screen panel can be used", { tag: "@mocked" }, async ({ page, journey }) => {
    const panel = await openFile(page, file("report.md", { body: REPORT, contentType: "text/markdown" }), "report.md");
    journey.scenario({
      goal: "Export the session from the session column while a report is full screen",
      preconditions: ["A report is open in the panel and full screen"],
    });

    await journey.step("全屏时从左侧的会话菜单打开导出会话", "对话框显示在面板之上，按钮能获得焦点并关闭它，关掉之后被盖住的对话栏重新不响应键盘。", async () => {
      await panel.getByRole("button", { name: WORDS.zh.open }).click();
      await expect(panel).toHaveClass(/is-fullscreen/u);
      // The session column's own row menu: the first one in the document, and
      // not the conversation header's, which is covered and inert.
      await revealAndClick(page, page.getByRole("button", { name: "会话菜单", exact: true }).first());
      await page.getByRole("menuitem", { name: "导出", exact: true }).hover();
      await page.getByRole("menuitem", { name: "导出会话" }).click();

      const dialog = page.getByRole("dialog", { name: "导出会话" });
      await expect(dialog).toBeVisible();
      // The dialog lives on the body, so the covered column's `inert` does not
      // reach it: focus can land inside it.
      const close = dialog.getByRole("button", { name: "关闭" });
      await close.focus();
      expect(await page.evaluate(() => document.activeElement?.closest(".research-package-dialog") !== null)).toBe(true);
      // One Escape closes the dialog only: the token stack ranks it above the
      // reading mode, which is left on.
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await expect(panel).toHaveClass(/is-fullscreen/u);
      expect(await page.locator(".main-area").evaluate((node) => node.hasAttribute("inert"))).toBe(true);
    });
  });

  test("zh: Escape closes the surface above the reader and leaves the reading mode on", { tag: "@mocked" }, async ({ page, journey }) => {
    const versions = [1, 2, 3].map((version) => ({
      artifact: {
        createdAt: "2026-10-01T08:00:00.000Z",
        createdInSessionId: "session-1",
        createdInSessionTitle: "晶体结构分析",
        id: "artifact-1",
        kind: "document",
        logicalName: "report.md",
        name: "report.md",
        origin: "run",
        projectId: "project-1",
        sessionId: "session-1",
        title: "报告",
        updatedAt: "2026-10-01T09:30:00.000Z",
      },
      version: {
        artifactId: "artifact-1",
        content: { hash: `sha256:v${version}` },
        createdAt: "2026-10-01T09:30:00.000Z",
        executionRunIds: [],
        id: `artifact-1-v${version}`,
        inputArtifactVersionIds: [],
        mediaType: "text/markdown",
        projectId: "project-1",
        sessionId: "session-1",
        sourcePath: "reports/report.md",
        version,
      },
    }));
    await installMockApi(page, {
      artifactContents: { "artifact-1-v3": REPORT },
      artifacts: versions,
      sessions: [makeSessionWithTranscript()],
    });
    await page.goto("/");
    await page.getByRole("button", { name: WORDS.zh.panel }).click();
    const panel = page.locator(".workspace-panel");
    await panel.getByRole("tab", { name: "产物" }).click();
    await panel.getByRole("button", { name: "报告" }).click();
    await expect(panel.locator(".doc-body")).toContainText("第 1 节");
    journey.scenario({
      goal: "Use the surfaces above the reading mode one Escape at a time",
      preconditions: ["An artifact report is open in the panel and full screen"],
    });

    await journey.step("全屏时按 Esc 关掉版本菜单", "只关版本菜单，阅读模式还在。", async () => {
      await panel.getByRole("button", { name: WORDS.zh.open }).click();
      await expect(panel).toHaveClass(/is-fullscreen/u);
      await panel.getByRole("button", { name: "版本" }).click();
      const menu = panel.getByRole("menu", { name: "版本" });
      await expect(menu).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(menu).toHaveCount(0);
      await expect(panel).toHaveClass(/is-fullscreen/u);
    });

    await journey.step("全屏时按 Esc 关掉会话行菜单", "只关行菜单，阅读模式还在。", async () => {
      await revealAndClick(page, page.getByRole("button", { name: "会话菜单", exact: true }).first());
      const menu = page.locator(".ctx-menu").first();
      await expect(menu).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(menu).toHaveCount(0);
      await expect(panel).toHaveClass(/is-fullscreen/u);
    });

    await journey.step("全屏时按 Esc 关掉设置", "设置关掉，阅读模式还在。", async () => {
      await page.locator(".rail").getByRole("button", { name: "设置" }).click();
      const settings = page.getByRole("dialog");
      await expect(settings).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(settings).toHaveCount(0);
      await expect(panel).toHaveClass(/is-fullscreen/u);
    });
  });
});
