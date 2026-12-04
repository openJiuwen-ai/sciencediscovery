/**
 * E2E-META
 * Purpose: Exercise the Desktop previews journey against the deterministic API fixture.
 * Steps:
 *   1. Open the Desktop browser entry and drive the user-facing interaction.
 *   2. Assert the resulting UI state and fixture-side request or persistence effect.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; model behavior is deterministic fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: deterministic fixture responses only where the journey requires them.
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
 * The panel's page for each kind of file a session leaves behind.
 *
 * A script is read line by line with its words coloured, a table is a table,
 * a picture is drawn, a PDF is the browser's viewer, and a workbook is its
 * first sheets with the tabs the workbook itself has. Every one of these used
 * to be `response.text()` printed in a monospaced block, which is why the
 * fixture now serves bytes and a type rather than a string.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import { strToU8, zipSync } from "fflate";

import {
  TOKEN,
  TOKEN_STORAGE_KEY,
  installMockApi,
  makeSession,
  type FileContent,
  type MockOptions,
} from "./fixtures.js";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

const PDF = Buffer.from(
  "%PDF-1.4\n"
  + "1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n"
  + "2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n"
  + "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\n"
  + "trailer<</Root 1 0 R>>\n%%EOF\n",
  "latin1",
);

/** A workbook with two sheets, one shared string table and one inline string:
 *  enough for the reader to resolve both cell types and the sheet tabs. */
function workbook(): Buffer {
  const parts: Record<string, string> = {
    "xl/_rels/workbook.xml.rels":
      "<?xml version=\"1.0\" encoding=\"UTF-8\"?>"
      + "<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">"
      + "<Relationship Id=\"rId1\" Target=\"worksheets/sheet1.xml\" Type=\"worksheet\"/>"
      + "<Relationship Id=\"rId2\" Target=\"worksheets/sheet2.xml\" Type=\"worksheet\"/>"
      + "</Relationships>",
    "xl/sharedStrings.xml":
      "<?xml version=\"1.0\" encoding=\"UTF-8\"?>"
      + "<sst xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\" count=\"3\" uniqueCount=\"3\">"
      + "<si><t>样品</t></si><si><t>强度</t></si><si><t>A</t></si>"
      + "</sst>",
    "xl/workbook.xml":
      "<?xml version=\"1.0\" encoding=\"UTF-8\"?>"
      + "<workbook xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\""
      + " xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\">"
      + "<sheets><sheet name=\"测量\" sheetId=\"1\" r:id=\"rId1\"/><sheet name=\"汇总\" sheetId=\"2\" r:id=\"rId2\"/></sheets>"
      + "</workbook>",
    "xl/worksheets/sheet1.xml":
      "<?xml version=\"1.0\" encoding=\"UTF-8\"?>"
      + "<worksheet xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\"><sheetData>"
      + "<row r=\"1\"><c r=\"A1\" t=\"s\"><v>0</v></c><c r=\"B1\" t=\"s\"><v>1</v></c></row>"
      + "<row r=\"2\"><c r=\"A2\" t=\"s\"><v>2</v></c><c r=\"B2\"><v>12.5</v></c></row>"
      + "<row r=\"3\"><c r=\"A3\" t=\"inlineStr\"><is><t>B</t></is></c><c r=\"B3\"><v>3</v></c></row>"
      + "</sheetData></worksheet>",
    "xl/worksheets/sheet2.xml":
      "<?xml version=\"1.0\" encoding=\"UTF-8\"?>"
      + "<worksheet xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\"><sheetData>"
      + "<row r=\"1\"><c r=\"A1\" t=\"inlineStr\"><is><t>项目</t></is></c><c r=\"B1\" t=\"inlineStr\"><is><t>数值</t></is></c></row>"
      + "<row r=\"2\"><c r=\"A2\" t=\"inlineStr\"><is><t>合计</t></is></c><c r=\"B2\"><v>15.5</v></c></row>"
      + "</sheetData></worksheet>",
  };
  const files = Object.fromEntries(Object.entries(parts).map(([path, xml]) => [path, strToU8(xml)]));
  return Buffer.from(zipSync(files));
}

const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

function file(path: string, content: FileContent): { files: unknown[]; fileContents: Record<string, FileContent> } {
  const size = typeof content.body === "string" ? Buffer.byteLength(content.body) : content.body.byteLength;
  return {
    files: [{ modifiedAt: "2026-10-01T09:30:00.000Z", path, size }],
    fileContents: { [path]: content },
  };
}

/** Open the workspace panel, switch it to 工作区 and open one file's row. */
async function openFile(page: Page, options: MockOptions, path: string): Promise<Locator> {
  await installMockApi(page, { sessions: [makeSession()], ...options });
  await page.goto("/");
  // A resumed Session reads its file tree on open; the row's absence before
  // that is a wait, not a failure.
  await page.getByRole("button", { name: "工作区面板" }).click();
  const panel = page.locator(".workspace-panel");
  await panel.getByRole("tab", { name: "工作区" }).click();
  const name = path.slice(path.lastIndexOf("/") + 1);
  const row = panel.getByRole("button", { name: new RegExp(name.replace(/\./gu, "\\."), "u") });
  await expect(row).toBeVisible();
  await row.click();
  await expect(panel.locator(".doc-body")).toBeVisible();
  return panel;
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

test.describe("文件预览", () => {
  test("a Python file is a numbered, coloured source page", async ({ page }) => {
    const source = [
      "import math",
      "",
      "def area(radius):",
      "    # 圆的面积",
      "    return math.pi * radius ** 2",
      "",
    ].join("\n");
    const panel = await openFile(page, file("plot.py", { body: source, contentType: "text/plain" }), "plot.py");

    // Five lines of code; the trailing newline is not a sixth empty line.
    await expect(panel.locator(".code-block")).toHaveAttribute("aria-label", "plot.py");
    await expect(panel.locator(".code-line")).toHaveCount(5);
    await expect(panel.locator(".code-line-number").first()).toHaveText("1");
    await expect(panel.locator(".code-line-number").nth(3)).toHaveText("4");
    await expect(panel.locator(".tok-keyword").first()).toHaveText("import");
    await expect(panel.locator(".tok-definition")).toHaveText("area");
    await expect(panel.locator(".tok-comment")).toHaveText("# 圆的面积");
    await expect(panel.locator(".tok-number").first()).toHaveText("2");
  });

  test("a CSV file is a table with a gutter, a numeric column and a row count", async ({ page }) => {
    const csv = "样品,强度\nA,12.5\nB,3\n";
    const panel = await openFile(page, file("samples.csv", { body: csv, contentType: "text/csv" }), "samples.csv");

    await expect(panel.locator(".data-table thead th:not(.data-gutter)")).toHaveText(["样品", "强度"]);
    await expect(panel.locator(".data-table tbody tr")).toHaveCount(2);
    // Numbers are set flush right; the sample names are not.
    await expect(panel.locator(".data-table tbody tr").first().locator("td.is-number")).toHaveText("12.5");
    await expect(panel.locator(".data-caption")).toHaveText("共 2 行");
  });

  test("a PNG is drawn from its bytes and toggles between fit and actual size", async ({ page }) => {
    const panel = await openFile(
      page,
      file("figure.png", { body: PNG, contentType: "image/png" }),
      "figure.png",
    );

    const image = panel.locator(".image-view img");
    await expect(image).toHaveAttribute("src", /^data:image\/png;base64,/u);
    await expect(image).toHaveAttribute("alt", "figure.png 的预览");
    await expect(panel.locator(".image-view")).not.toHaveClass(/is-actual/u);

    await panel.locator(".image-frame").click();
    await expect(panel.locator(".image-view")).toHaveClass(/is-actual/u);
    await expect(panel.locator(".image-frame")).toHaveAttribute("aria-pressed", "true");
    await panel.locator(".image-frame").click();
    await expect(panel.locator(".image-view")).not.toHaveClass(/is-actual/u);
  });

  test("a PDF is the browser's viewer, with a download beside it", async ({ page }) => {
    const panel = await openFile(
      page,
      file("paper.pdf", { body: PDF, contentType: "application/pdf" }),
      "paper.pdf",
    );

    const frame = panel.locator(".pdf-view iframe");
    await expect(frame).toHaveAttribute("title", "paper.pdf");
    await expect(frame).toHaveAttribute("src", /^data:application\/pdf;base64,/u);
    await expect(panel.locator(".pdf-view a")).toHaveAttribute("download", "paper.pdf");
  });

  test("a workbook is a table per sheet, with the workbook's own tabs", async ({ page }) => {
    const panel = await openFile(
      page,
      file("results.xlsx", { body: workbook(), contentType: XLSX_TYPE }),
      "results.xlsx",
    );

    await expect(panel.getByRole("tab", { name: "测量" })).toHaveAttribute("aria-selected", "true");
    await expect(panel.locator(".data-table thead th:not(.data-gutter)")).toHaveText(["样品", "强度"]);
    await expect(panel.locator(".data-table tbody tr")).toHaveCount(2);
    await expect(panel.locator(".data-table tbody")).toContainText("B");

    await panel.getByRole("tab", { name: "汇总" }).click();
    await expect(panel.locator(".data-table thead th:not(.data-gutter)")).toHaveText(["项目", "数值"]);
    await expect(panel.locator(".data-table tbody tr").first()).toContainText("15.5");
    await expect(panel.getByRole("tab", { name: "汇总" })).toHaveAttribute("aria-selected", "true");
  });

  test("a workbook this build cannot read says so instead of drawing an empty sheet", async ({ page }) => {
    const panel = await openFile(
      page,
      file("broken.xlsx", { body: Buffer.from("not a zip at all"), contentType: XLSX_TYPE }),
      "broken.xlsx",
    );

    await expect(panel.locator(".doc-placeholder")).toHaveText("这个工作簿无法读取，请下载后查看。");
    await expect(panel.locator(".data-table")).toHaveCount(0);
  });
});

/** An alanine residue: enough for Mol* to recognise a PDB, and small enough
 *  that the structure box is about the browser, not the file. */
const PDB = [
  "ATOM      1  CA  ALA A   1      11.104  13.207   8.783  1.00 20.00           C",
  "ATOM      2  CB  ALA A   1      12.560  13.600   8.783  1.00 20.00           C",
  "END",
  "",
].join("\n");

/**
 * A report long enough to be read somewhere in the middle, with the two things
 * a reading measure must not narrow: a wide table and a source line.
 */
function longReport(): string {
  const paragraphs = Array.from({ length: 40 }, (_, index) => (
    `第 ${index + 1} 段：这一节记录的是催化剂在 350 °C 下的转化率，以及每次测量之间的间隔。`
  )).join("\n\n");
  const table = [
    "| 样品 | 温度 | 转化率 | 备注 |",
    "| --- | --- | --- | --- |",
    "| 镍基催化剂样品 A | 350 °C | 92% | 每次测量间隔十五分钟，共取三次的平均值 |",
    "| 镍基催化剂样品 B | 400 °C | 87% | 积碳之后活性下降，第二次读数明显偏低 |",
  ].join("\n");
  return `# 实验报告\n\n${paragraphs}\n\n## 数据\n\n${table}\n`;
}

/** The body of the panel's document, opened full screen by its own control. */
async function readFullScreen(page: Page, options: MockOptions, path: string): Promise<Locator> {
  const panel = await openFile(page, options, path);
  await panel.getByRole("button", { name: "全屏阅读" }).click();
  const body = panel.locator(".doc-body");
  await expect(body).toHaveClass(/is-reader/u);
  return panel;
}

test.describe("全屏阅读", () => {
  /**
   * E2E-META
   * Purpose: Prove the full-screen reading mode is the same document, not a second copy of it.
   * Steps:
   *   1. Open a markdown report, scroll it, and enter full screen from the panel's control.
   *   2. Assert the scroll container is the window-sized overlay, not re-mounted, and that exiting returns offset and focus.
   * Environment: Isolated Desktop Vite app with deterministic local API mocks.
   * Type: mocked
   * LLM: none; model behavior is deterministic fixture data.
   * WebSearch: none
   * PaperSources: none
   * MCP: deterministic fixture responses only where the journey requires them.
   * OtherExternal: none
   * Credentials: none
   * CostSideEffects: none
   */
  test("full screen is the same document: no remount, the same offset, and focus comes back", async ({ page }) => {
    const panel = await openFile(
      page,
      file("report.md", { body: longReport(), contentType: "text/markdown" }),
      "report.md",
    );
    const body = panel.locator(".doc-body");
    // The page is read somewhere in the middle, and the marker is how a
    // re-render that threw the element away would show up.
    await body.evaluate((element) => {
      element.dataset.readerProbe = "same-node";
      element.scrollTop = 240;
    });
    expect(await body.evaluate((element) => element.scrollTop)).toBe(240);

    const trigger = panel.getByRole("button", { name: "全屏阅读" });
    await trigger.click();

    await expect(body).toHaveClass(/is-reader/u);
    await expect(body).toHaveAttribute("data-reader-probe", "same-node");
    expect(await body.evaluate((element) => element.scrollTop)).toBe(240);
    // The overlay is the window, not the 720px column it was read in.
    const box = await body.boundingBox();
    const viewport = page.viewportSize()!;
    expect(Math.round(box!.width)).toBe(viewport.width);
    expect(Math.round(box!.height)).toBe(viewport.height);

    // Focus follows the mode, and Escape hands it back to the control that
    // opened it — with the offset still where the reader left it.
    await expect(panel.getByRole("button", { name: "退出全屏" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(body).not.toHaveClass(/is-reader/u);
    await expect(trigger).toBeFocused();
    expect(await body.evaluate((element) => element.scrollTop)).toBe(240);
  });

  /**
   * E2E-META
   * Purpose: Prove the full-screen document survives the narrow-window breakpoint that hides the panel.
   * Steps:
   *   1. Open a report in a 1400px window and enter full screen.
   *   2. Narrow the window to 1000px and assert the document still fills the window.
   * Environment: Isolated Desktop Vite app with deterministic local API mocks.
   * Type: mocked
   * LLM: none; model behavior is deterministic fixture data.
   * WebSearch: none
   * PaperSources: none
   * MCP: deterministic fixture responses only where the journey requires them.
   * OtherExternal: none
   * Credentials: none
   * CostSideEffects: none
   */
  test("the full-screen document stays visible when the window narrows below the panel breakpoint", async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    const panel = await readFullScreen(
      page,
      file("report.md", { body: longReport(), contentType: "text/markdown" }),
      "report.md",
    );
    const body = panel.locator(".doc-body");

    // Below 1100px the shell hides the panel outright; the mode is the sheet,
    // not the column, so the host has to come back with it.
    await page.setViewportSize({ width: 1000, height: 800 });

    await expect(body).toBeVisible();
    await expect(body.locator(".text p").first()).toBeVisible();
    const box = await body.boundingBox();
    expect(box!.width).toBeGreaterThanOrEqual(990);
    expect(box!.height).toBeGreaterThanOrEqual(790);
  });

  /**
   * E2E-META
   * Purpose: Prove the keyboard entry is the modifier combination and nothing on its own.
   * Steps:
   *   1. Open a report and press a bare F, then Ctrl+Shift+F.
   *   2. Assert only the combination enters the reading mode.
   * Environment: Isolated Desktop Vite app with deterministic local API mocks.
   * Type: mocked
   * LLM: none; model behavior is deterministic fixture data.
   * WebSearch: none
   * PaperSources: none
   * MCP: deterministic fixture responses only where the journey requires them.
   * OtherExternal: none
   * Credentials: none
   * CostSideEffects: none
   */
  test("Ctrl+Shift+F opens the reading mode and a bare F does not", async ({ page }) => {
    const panel = await openFile(
      page,
      file("report.md", { body: longReport(), contentType: "text/markdown" }),
      "report.md",
    );
    const body = panel.locator(".doc-body");

    await page.keyboard.press("f");
    await expect(body).not.toHaveClass(/is-reader/u);

    await page.keyboard.press("Control+Shift+F");
    await expect(body).toHaveClass(/is-reader/u);

    // An entry made with the keyboard has no button of its own, so leaving
    // hands focus to the document's tab rather than dropping it on the body.
    await page.keyboard.press("Escape");
    await expect(panel.getByRole("tab", { name: "report.md" })).toBeFocused();

    // With the panel folded away there is no document on screen to fill, and
    // the key must not put an overlay over a column the reader closed.
    await panel.getByRole("button", { name: "收起面板" }).click();
    await page.keyboard.press("Control+Shift+F");
    await expect(panel.locator(".doc-body.is-reader")).toHaveCount(0);
  });

  /**
   * E2E-META
   * Purpose: Prove the shortcut is ignored when the panel has no document to fill.
   * Steps:
   *   1. Open the panel on an empty list and press Ctrl+Shift+F.
   *   2. Assert the placeholder did not become a full-screen overlay.
   * Environment: Isolated Desktop Vite app with deterministic local API mocks.
   * Type: mocked
   * LLM: none; model behavior is deterministic fixture data.
   * WebSearch: none
   * PaperSources: none
   * MCP: deterministic fixture responses only where the journey requires them.
   * OtherExternal: none
   * Credentials: none
   * CostSideEffects: none
   */
  test("the shortcut does nothing while no document is open", async ({ page }) => {
    await installMockApi(page, { sessions: [makeSession()] });
    await page.goto("/");
    await page.getByRole("button", { name: "工作区面板" }).click();
    const panel = page.locator(".workspace-panel");
    await expect(panel.locator(".doc-placeholder")).toBeVisible();

    await page.keyboard.press("Control+Shift+F");
    // The key is a request to read this document, and a panel saying
    // "nothing is open" has none: the placeholder must stay where it is.
    await expect(panel.locator(".doc-body.is-reader")).toHaveCount(0);
  });

  /**
   * E2E-META
   * Purpose: Prove the body is read at a bounded measure and at the size the reader picks.
   * Steps:
   *   1. Open a report in a wide window and measure a paragraph against the document's width.
   *   2. Enter full screen, pick the largest size, and assert the paragraph and the table react.
   *   3. Reload, reopen the document, and assert the stored size is the one it opens at.
   * Environment: Isolated Desktop Vite app with deterministic local API mocks.
   * Type: mocked
   * LLM: none; model behavior is deterministic fixture data.
   * WebSearch: none
   * PaperSources: none
   * MCP: deterministic fixture responses only where the journey requires them.
   * OtherExternal: none
   * Credentials: none
   * CostSideEffects: none
   */
  test("the reader bounds the measure, sets the type size, and remembers it", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const options = file("report.md", { body: longReport(), contentType: "text/markdown" });
    const panel = await readFullScreen(page, options, "report.md");
    const body = panel.locator(".doc-body");
    const paragraph = body.locator(".text p").first();

    // A paragraph is a column of text, not the whole width of a 1440px window.
    const paragraphBox = await paragraph.boundingBox();
    const bodyBox = await body.boundingBox();
    expect(paragraphBox!.width).toBeLessThan(bodyBox!.width * 0.7);
    // A table is read by its columns, so it keeps the width the measure gives up.
    const tableBox = await body.locator(".text table").boundingBox();
    expect(tableBox!.width).toBeGreaterThan(paragraphBox!.width);
    // One column, not three: the measure is resolved in the body's type size,
    // so a 30px h1 starts on the paragraph's left edge instead of drifting to
    // the page's (review 6164376140).
    const heading = body.locator(".text h1").first();
    const headingBox = await heading.boundingBox();
    expect(Math.abs(headingBox!.x - paragraphBox!.x)).toBeLessThan(2);

    await panel.getByRole("button", { name: "字号 20 像素" }).click();
    await expect(paragraph).toHaveCSS("font-size", "20px");
    // The size changes both, and they keep sharing the edge.
    const scaledHeading = await heading.boundingBox();
    const scaledParagraph = await paragraph.boundingBox();
    expect(Math.abs(scaledHeading!.x - scaledParagraph!.x)).toBeLessThan(2);
    expect(await page.evaluate(() => localStorage.getItem("sciencediscovery-desktop:reader-font"))).toBe("20");

    // The column reads at the same size: it is one preference, not a mode.
    await page.keyboard.press("Escape");
    await expect(paragraph).toHaveCSS("font-size", "20px");

    // A restart reads the stored size: the panel is still open after the
    // reload, and the document is opened again from its row.
    await page.reload();
    const reopened = page.locator(".workspace-panel");
    await reopened.getByRole("tab", { name: "工作区" }).click();
    await reopened.getByRole("button", { name: /report\.md/u }).click();
    await expect(reopened.locator(".doc-body .text p").first()).toHaveCSS("font-size", "20px");
  });

  /**
   * E2E-META
   * Purpose: Prove the keyboard stays inside the window-filling reading layer.
   * Steps:
   *   1. Open a report and enter the reading mode from its control.
   *   2. Assert the chrome the overlay covers is inert, then walk backwards from the exit control and assert every stop is inside the layer.
   *   3. Press Tab from the exit control and assert it wraps to the first control of the layer.
   * Environment: Isolated Desktop Vite app with deterministic local API mocks.
   * Type: mocked
   * LLM: none; model behavior is deterministic fixture data.
   * WebSearch: none
   * PaperSources: none
   * MCP: deterministic fixture responses only where the journey requires them.
   * OtherExternal: none
   * Credentials: none
   * CostSideEffects: none
   */
  test("the keyboard stays inside the reading layer instead of walking onto covered controls", async ({ page }) => {
    const panel = await readFullScreen(
      page,
      file("report.md", { body: longReport(), contentType: "text/markdown" }),
      "report.md",
    );
    const exit = panel.getByRole("button", { name: "退出全屏" });
    await expect(exit).toBeFocused();

    // The strip, its actions and the list paint under the 380 layer, so they
    // leave the tab order and the accessibility tree while it is open: a
    // control that kept them could download the file or switch the tab where
    // the reader cannot see it (review round 4).
    await expect(panel.locator(".doc-tabbar")).toHaveAttribute("inert", "");
    await expect(panel.locator(".panel-list")).toHaveAttribute("inert", "");

    // Backwards from the way out: the three sizes, then the way out again. The
    // covered controls are not in this list, which is what the covered column
    // used to hand the focus to.
    const stops: string[] = [];
    for (let press = 0; press < 4; press += 1) {
      await page.keyboard.press("Shift+Tab");
      stops.push(await page.evaluate(() => {
        const active = document.activeElement as HTMLElement | null;
        const inside = active?.closest(".reader-toolbar, .doc-body.is-reader") !== null && active !== null;
        return `${inside ? "inside" : "outside"}:${active?.getAttribute("aria-label") ?? active?.textContent?.trim() ?? ""}`;
      }));
    }
    expect(stops).toEqual([
      "inside:字号 20 像素",
      "inside:字号 17 像素",
      "inside:字号 15 像素",
      "inside:退出全屏",
    ]);

    // Forwards from the last control wraps to the first one, so the layer has
    // two ends and nothing outside them.
    await page.keyboard.press("Tab");
    await expect(panel.getByRole("button", { name: "字号 15 像素" })).toBeFocused();
  });

  /**
   * E2E-META
   * Purpose: Prove a full-screen table scrolls under its own sticky header instead of the page scrolling.
   * Steps:
   *   1. Open a 120-row CSV and enter full screen.
   *   2. Scroll the table's own box and assert the header stays at its top edge.
   * Environment: Isolated Desktop Vite app with deterministic local API mocks.
   * Type: mocked
   * LLM: none; model behavior is deterministic fixture data.
   * WebSearch: none
   * PaperSources: none
   * MCP: deterministic fixture responses only where the journey requires them.
   * OtherExternal: none
   * Credentials: none
   * CostSideEffects: none
   */
  test("a full-screen table scrolls under its own sticky header", async ({ page }) => {
    const rows = Array.from({ length: 120 }, (_, index) => `样品${index},${index}`).join("\n");
    const panel = await readFullScreen(
      page,
      file("rows.csv", { body: `样品,强度\n${rows}\n`, contentType: "text/csv" }),
      "rows.csv",
    );
    const scroller = panel.locator(".data-scroll");
    const body = panel.locator(".doc-body");
    const header = panel.locator(".data-table thead th").first();

    const scrollerBox = await scroller.boundingBox();
    const bodyBox = await body.boundingBox();
    // Bounded: the rows scroll inside the table, not with the page.
    expect(scrollerBox!.height).toBeLessThan(bodyBox!.height);
    expect(await scroller.evaluate((element) => element.scrollHeight)).toBeGreaterThan(scrollerBox!.height);

    await scroller.evaluate((element) => {
      element.scrollTop = 200;
    });
    const headerBox = await header.boundingBox();
    expect(Math.abs(headerBox!.y - scrollerBox!.y)).toBeLessThan(3);
    // The document itself did not move: only the table's box scrolled.
    expect(await body.evaluate((element) => element.scrollTop)).toBe(0);
  });

  /**
   * E2E-META
   * Purpose: Prove a full-screen code page keeps its line numbers while the code scrolls sideways.
   * Steps:
   *   1. Open a Python file whose lines are wider than the window, and enter full screen.
   *   2. Scroll the code sideways and assert the gutter stays at the left edge.
   * Environment: Isolated Desktop Vite app with deterministic local API mocks.
   * Type: mocked
   * LLM: none; model behavior is deterministic fixture data.
   * WebSearch: none
   * PaperSources: none
   * MCP: deterministic fixture responses only where the journey requires them.
   * OtherExternal: none
   * Credentials: none
   * CostSideEffects: none
   */
  test("a full-screen code page keeps its line numbers while the code scrolls sideways", async ({ page }) => {
    const source = Array.from(
      { length: 30 },
      (_, index) => `value_${index} = "${"x".repeat(260)}"`,
    ).join("\n");
    const panel = await readFullScreen(
      page,
      file("long.py", { body: `${source}\n`, contentType: "text/plain" }),
      "long.py",
    );
    const block = panel.locator(".code-block");
    const gutter = panel.locator(".code-line-number").first();
    const blockBox = await block.boundingBox();

    await block.evaluate((element) => {
      element.scrollLeft = 240;
    });
    expect(await block.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
    const gutterBox = await gutter.boundingBox();
    // The numbers are a fixed column, not a prefix that scrolls away with the line.
    expect(Math.abs(gutterBox!.x - blockBox!.x)).toBeLessThan(3);
  });

  /**
   * E2E-META
   * Purpose: Prove a full-screen PDF follows the viewport height instead of the column's box.
   * Steps:
   *   1. Open a PDF and enter full screen in a 1440x900 window.
   *   2. Assert the browser's viewer fills most of the window.
   * Environment: Isolated Desktop Vite app with deterministic local API mocks.
   * Type: mocked
   * LLM: none; model behavior is deterministic fixture data.
   * WebSearch: none
   * PaperSources: none
   * MCP: deterministic fixture responses only where the journey requires them.
   * OtherExternal: none
   * Credentials: none
   * CostSideEffects: none
   */
  test("a full-screen PDF follows the viewport", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const panel = await readFullScreen(
      page,
      file("paper.pdf", { body: PDF, contentType: "application/pdf" }),
      "paper.pdf",
    );
    const frameBox = await panel.locator(".pdf-view iframe").boundingBox();
    expect(frameBox!.height).toBeGreaterThan(900 * 0.7);
  });

  /**
   * E2E-META
   * Purpose: Prove the type-size control reaches a plain-text page and is not offered where it cannot act.
   * Steps:
   *   1. Open a .txt report, enter full screen, and set the size to 17px.
   *   2. Assert the prose changed size; then open a .py and a .json file and assert no size group is offered.
   * Environment: Isolated Desktop Vite app with deterministic local API mocks.
   * Type: mocked
   * LLM: none; model behavior is deterministic fixture data.
   * WebSearch: none
   * PaperSources: none
   * MCP: deterministic fixture responses only where the journey requires them.
   * OtherExternal: none
   * Credentials: none
   * CostSideEffects: none
   */
  test("the size reaches a plain-text page, and a code or JSON page offers none", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const panel = await openFile(page, {
      fileContents: {
        "notes.txt": { body: longReport(), contentType: "text/plain" },
        "plot.py": { body: "import math\n", contentType: "text/plain" },
        "bundle.json": { body: "{\"steps\": [1, 2]}\n", contentType: "application/json" },
      },
      files: ["notes.txt", "plot.py", "bundle.json"].map((path) => ({
        modifiedAt: "2026-10-01T09:30:00.000Z",
        path,
        size: 120,
      })),
    }, "notes.txt");

    // A .txt is set as a page rather than as a listing: the size must reach it.
    const prose = panel.locator(".tab-content-source.is-prose");
    await expect(prose).toHaveCSS("font-size", "15px");
    await panel.getByRole("button", { name: "全屏阅读" }).click();
    await panel.getByRole("button", { name: "字号 17 像素" }).click();
    await expect(prose).toHaveCSS("font-size", "17px");

    // The page is a measured column centred in the window: the slack is shared
    // between the two sides, not left on the right of a left-pinned block
    // (review 6164699354).
    const gaps = await page.evaluate(() => {
      const body = document.querySelector(".workspace-panel .doc-body")!;
      const page = body.querySelector(".tab-content-source.is-prose")!;
      const style = getComputedStyle(body);
      const frame = body.getBoundingClientRect();
      const text = page.getBoundingClientRect();
      return {
        left: Math.round(text.left - (frame.left + Number.parseFloat(style.paddingLeft))),
        right: Math.round(frame.right - Number.parseFloat(style.paddingRight) - text.right),
      };
    });
    expect(Math.abs(gaps.left - gaps.right)).toBeLessThan(2);
    expect(gaps.left).toBeGreaterThan(40);
    await page.keyboard.press("Escape");

    // A source file and a JSON document are set in their own columns, so the
    // control is left out rather than offered and ignored.
    for (const name of ["plot.py", "bundle.json"]) {
      await panel.getByRole("button", { name: new RegExp(name.replace(/\./gu, "\\."), "u") }).click();
      await panel.getByRole("button", { name: "全屏阅读" }).click();
      await expect(panel.locator(".reader-toolbar")).toBeVisible();
      await expect(panel.getByRole("group", { name: "字号" })).toHaveCount(0);
      await expect(panel.getByRole("button", { name: /字号 \d+ 像素/u })).toHaveCount(0);
      await page.keyboard.press("Escape");
    }
  });

  /**
   * E2E-META
   * Purpose: Prove one Escape closes one layer when a structure's full screen is opened over the reading overlay.
   * Steps:
   *   1. Open a structure file, enter the reading mode, and open the model's own full screen over it.
   *   2. Press Escape once and assert the structure closes while the document stays full screen; press again to leave the document.
   * Environment: Isolated Desktop Vite app with deterministic local API mocks.
   * Type: mocked
   * LLM: none; model behavior is deterministic fixture data.
   * WebSearch: none
   * PaperSources: none
   * MCP: deterministic fixture responses only where the journey requires them.
   * OtherExternal: none
   * Credentials: none
   * CostSideEffects: none
   */
  test("one Escape closes the structure view, the next the reading overlay", async ({ page }) => {
    const panel = await openFile(
      page,
      { fileContents: { "crystal.pdb": PDB }, files: [{ modifiedAt: "2026-10-01T09:30:00.000Z", path: "crystal.pdb", size: PDB.length }] },
      "crystal.pdb",
    );
    const body = panel.locator(".doc-body");
    // Mol* is loaded on first use, so the box takes a while to draw.
    const viewer = panel.getByRole("group", { name: "crystal.pdb 的三维结构" });
    await expect(viewer).toBeVisible({ timeout: 30_000 });
    const full = panel.locator(".molstar-shell.is-fullscreen");

    // The structure view owns the window first, so the shortcut must not put a
    // reading overlay underneath it — the first Escape would then close the
    // layer nobody can see.
    await viewer.click({ position: { x: 4, y: 4 } });
    await expect(full).toBeVisible();
    // The entry control is not rendered behind the full screen: a control left
    // in the tab order would open a layer nobody can see, and its Escape token
    // would then sit above the structure's.
    await expect(panel.getByRole("button", { name: "全屏阅读" })).toHaveCount(0);
    await page.keyboard.press("Control+Shift+F");
    await expect(body).not.toHaveClass(/is-reader/u);
    await page.keyboard.press("Escape");
    // That Escape left the structure view, not a layer added behind it.
    await expect(full).toHaveCount(0);
    await expect(panel.getByRole("button", { name: "全屏阅读" })).toBeVisible();

    await panel.getByRole("button", { name: "全屏阅读" }).click();
    await expect(body).toHaveClass(/is-reader/u);
    await viewer.click({ position: { x: 4, y: 4 } });
    await expect(full).toBeVisible();

    // The reading bar is a sibling of the 380 layer and the structure's own
    // full screen paints inside it, so a bar left standing would cover the
    // structure header and its ✕. It is withdrawn while that view is open.
    await expect(panel.locator(".reader-toolbar")).toHaveCount(0);
    const head = full.locator(".molstar-head");
    await expect(head).toBeVisible();
    const headBox = (await head.boundingBox())!;
    expect(headBox.y).toBeLessThan(2);
    // What the pointer reaches at the header is the header, not a bar over it.
    const reachesHeader = await page.evaluate(({ x, y }) => (
      document.elementFromPoint(x, y)?.closest(".molstar-head") !== null
    ), { x: headBox.x + Math.min(20, headBox.width / 4), y: headBox.y + headBox.height / 2 });
    expect(reachesHeader).toBe(true);
    // And the structure's own way out is usable, which is the control the bar
    // used to hide.
    const structureClose = full.getByRole("button", { name: "退出全屏" });
    await expect(structureClose).toBeVisible();

    // The structure's full screen is its own layer, so the window-filling
    // reading layer hands it the keyboard: from the last control it draws, Tab
    // wraps inside the structure instead of reaching the covered panel or
    // sidebar (review 6166249711). Before this, the focus fell to <body> and
    // then to the sidebar's rail behind the overlay.
    await structureClose.focus();
    await expect(structureClose).toBeFocused();
    const shellStops = await page.evaluate(() => {
      const shell = document.querySelector<HTMLElement>(".molstar-shell.is-fullscreen");
      if (shell === null) return 0;
      const focusable = [...shell.querySelectorAll<HTMLElement>("a[href], button, iframe, input, select, textarea, [tabindex]")]
        .filter((element) => element.tabIndex >= 0 && !element.matches(":disabled") && element.getClientRects().length > 0);
      focusable.at(-1)?.focus();
      return focusable.length;
    });
    expect(shellStops).toBeGreaterThan(1);
    const walked: string[] = [];
    for (let press = 0; press < 6; press += 1) {
      await page.keyboard.press("Tab");
      walked.push(await page.evaluate(() => {
        const active = document.activeElement as HTMLElement | null;
        const inside = active !== null && active !== document.body
          && document.querySelector(".molstar-shell.is-fullscreen")?.contains(active) === true;
        return `${inside ? "structure" : "outside"}:${active?.tagName ?? ""}`;
      }));
    }
    expect(walked.every((stop) => stop.startsWith("structure:"))).toBe(true);

    await page.keyboard.press("Escape");
    await expect(full).toHaveCount(0);
    await expect(body).toHaveClass(/is-reader/u);
    // The bar comes back with the document it belongs to.
    await expect(panel.locator(".reader-toolbar")).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(body).not.toHaveClass(/is-reader/u);
  });
});
