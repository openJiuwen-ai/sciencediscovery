// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

/**
 * E2E-META
 * Purpose: Verify workbook cells through the Desktop product flow.
 * Steps:
 *   1. Verify that shared rich text joins the visible runs without inserting the cell phonetic guide.
 *   2. Also verify that a workbook with more than eight worksheets previews the supported window and downloads all source sheets.
 * Environment: Desktop Chromium with a loopback Control API and an isolated Store. JiuwenSwarm is attached when the system fixture starts.
 * Type: mocked
 * LLM: Deterministic local model responses when a test sends a turn.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: No external service calls required.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, app state and temporary files.
 */

import { readFile } from "node:fs/promises";
import { strToU8, zipSync } from "fflate";
import type { Page } from "@playwright/test";
import { test, expect, type Product } from "./system-fixture.js";

const mime = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const sharedNs = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const relationshipNs = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const packageRelationshipNs = "http://schemas.openxmlformats.org/package/2006/relationships";
const contentTypeNs = "http://schemas.openxmlformats.org/package/2006/content-types";

type Sheet = { name: string; rows?: string; target?: string };

function book(sheets: Sheet[], options: { date1904?: boolean; rich?: string; styles?: string } = {}) {
  const parts: Record<string, string> = {
    "_rels/.rels": `<Relationships xmlns="${packageRelationshipNs}"><Relationship Id="rId1" Type="${relationshipNs}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    "xl/workbook.xml": `<workbook xmlns="${sharedNs}" xmlns:r="${relationshipNs}">${options.date1904 ? '<workbookPr date1904="true"/>' : ""}<sheets>${
      sheets.map((sheet, index) => `<sheet name="${sheet.name}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join("")
    }</sheets></workbook>`,
  };
  const overrides = ['<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'];
  const relationships: string[] = [];
  for (const [index, sheet] of sheets.entries()) {
    const path = sheet.target ?? `worksheets/sheet${index + 1}.xml`;
    const absolute = path.startsWith("/") ? path.slice(1) : "xl/" + path;
    relationships.push(`<Relationship Id="rId${index + 1}" Type="${relationshipNs}/worksheet" Target="${path}"/>`);
    if (sheet.rows !== undefined) {
      parts[absolute] = `<worksheet xmlns="${sharedNs}"><sheetData>${sheet.rows}</sheetData></worksheet>`;
      overrides.push(`<Override PartName="/${absolute}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`);
    }
  }
  if (options.rich !== undefined) {
    parts["xl/sharedStrings.xml"] = `<sst xmlns="${sharedNs}">${options.rich}</sst>`;
    relationships.push(`<Relationship Id="shared" Type="${relationshipNs}/sharedStrings" Target="sharedStrings.xml"/>`);
    overrides.push('<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>');
  }
  if (options.styles !== undefined) {
    parts["xl/styles.xml"] = `<styleSheet xmlns="${sharedNs}">${options.styles}</styleSheet>`;
    relationships.push(`<Relationship Id="styles" Type="${relationshipNs}/styles" Target="styles.xml"/>`);
    overrides.push('<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>');
  }
  parts["xl/_rels/workbook.xml.rels"] = `<Relationships xmlns="${packageRelationshipNs}">${relationships.join("")}</Relationships>`;
  parts["[Content_Types].xml"] = `<Types xmlns="${contentTypeNs}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${overrides.join("")}</Types>`;
  return Buffer.from(zipSync(Object.fromEntries(Object.entries(parts).map(([path, content]) => [path, strToU8(content)]))));
}

const row = (...cells: string[]) => "<row>" + cells.join("") + "</row>";
const label = (value: string, address?: string) =>
  `<c${address ? ` r="${address}"` : ""} t="inlineStr"><is><t>${value}</t></is></c>`;
const numeric = (value: string | number, style?: number) => `<c${style === undefined ? "" : ` s="${style}"`}><v>${value}</v></c>`;

async function openBook(product: Product, page: Page, workspace: { sessionId: string }, filename: string, bytes: Buffer<ArrayBuffer>) {
  const session = `/api/sessions/${workspace.sessionId}`;
  await product.api(session, { title: "Owned workbook inspection" }, "PATCH");
  const form = new FormData();
  form.append("files", new Blob([bytes], { type: mime }), filename);
  const response = await fetch(product.origin + session + "/workspace/upload", {
    method: "POST", headers: { authorization: `Bearer ${product.token}` }, body: form,
  });
  expect(response.status, await response.clone().text()).toBe(201);
  expect((await response.json()).uploaded).toMatchObject([{ path: filename, size: bytes.length }]);
  await page.reload();
  await page.locator(".side-session").filter({ hasText: "Owned workbook inspection" }).click();
  const workspaceTab = page.locator(".panel-group-tab").filter({ hasText: "Workspace" });
  if (!await workspaceTab.isVisible()) await page.getByRole("button", { name: "Workspace panel", exact: true }).click();
  await workspaceTab.click();
  await page.locator(".panel-list-row").filter({ hasText: filename }).click();
  await expect(page.locator(".doc-tab.is-active")).toContainText(filename);
  return page.locator("table.data-table");
}

async function retrieve(page: Page) {
  const wait = page.waitForEvent("download");
  await page.locator(".doc-tabs-actions").getByRole("button", { name: "Download", exact: true }).click();
  const download = await wait;
  return { name: download.suggestedFilename(), contents: await readFile((await download.path())!) };
}

test.describe("Excel cell semantics through Desktop and stored workspace bytes", {
  tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:windows", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"],
}, () => {
  test("shared rich text joins the visible runs without inserting the cell phonetic guide", async ({ page, product, workspace }) => {
    const bytes = book([{ name: "Readings", rows: row(label("Sample")) + row('<c t="s"><v>0</v></c>') }], {
      rich: '<si><r><t>校</t></r><rPh sb="0" eb="1"><t>jiao</t></rPh><r><t>准 &amp; 状态</t></r></si>',
    });
    const table = await openBook(product, page, workspace, "rich-readings.xlsx", bytes);
    await expect(table.locator("tbody td").last()).toHaveText("校准 & 状态");
    await expect(table).not.toContainText("jiao");
  });

  test("inline rich text expands XML entities and excludes a phonetic annotation while downloading unchanged bytes", async ({ page, product, workspace }) => {
    const bytes = book([{ name: "Inline", rows: row(label("Station"))
      + row('<c t="inlineStr"><is><r><t>East &lt;west&gt;</t></r><rPh sb="0" eb="1"><t>ignored annotation</t></rPh><r><t> &#x2605;</t></r></is></c>') }]);
    const table = await openBook(product, page, workspace, "inline-readings.xlsx", bytes);
    await expect(table.locator("tbody td").last()).toHaveAttribute("title", "East <west> ★");
    expect(await retrieve(page)).toEqual({ name: "inline-readings.xlsx", contents: bytes });
  });

  test("a workbook using the 1904 epoch shows the same dated measurement in a non-UTC browser", async ({ page, product, workspace }) => {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setTimezoneOverride", { timezoneId: "Pacific/Honolulu" });
    const bytes = book([{ name: "Dates", rows: row(label("Measured at"), label("Elapsed")) + row(numeric(1.5, 0), numeric(0.25, 0)) }], {
      date1904: true, styles: '<cellXfs count="1"><xf numFmtId="22"/></cellXfs>',
    });
    const table = await openBook(product, page, workspace, "epoch-1904.xlsx", bytes);
    expect(await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone)).toBe("Pacific/Honolulu");
    await expect(table.locator("tbody td")).toHaveText(["1", "1904-01-02 12:00", "06:00"]);
  });

  test("the 1900 calendar renders serials on both sides of the workbook leap-day discontinuity", async ({ page, product, workspace }) => {
    const bytes = book([{ name: "Historical dates", rows: row(label("Observation date")) + row(numeric(59, 0)) + row(numeric(61, 0)) }], {
      styles: '<cellXfs count="1"><xf numFmtId="14"/></cellXfs>',
    });
    const table = await openBook(product, page, workspace, "historical-calendar.xlsx", bytes);
    await expect(table.locator("tbody tr").first().locator("td").last()).toHaveText("1900-02-28");
    await expect(table.locator("tbody tr").last().locator("td").last()).toHaveText("1900-03-01");
  });

  test("a date pattern and a quoted unit pattern remain distinct when they share the same Excel serial", async ({ page, product, workspace }) => {
    const bytes = book([{ name: "Styled values", rows: row(label("Timestamp"), label("Sample mass"))
      + row(numeric(45292, 0), numeric(45292, 1)) }], {
      styles: '<numFmts count="2"><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/><numFmt numFmtId="165" formatCode="0.00 &quot;hours&quot;"/></numFmts><cellXfs count="2"><xf numFmtId="164"/><xf numFmtId="165"/></cellXfs>',
    });
    const table = await openBook(product, page, workspace, "format-definitions.xlsx", bytes);
    await expect(table.locator("tbody td")).toHaveText(["1", "2024-01-01", "45292"]);
    await expect(table.locator("tbody td").last()).toHaveClass("is-number");
  });

  test("a worksheet part addressed by an absolute workbook relationship retains its decoded tab name and data", async ({ page, product, workspace }) => {
    const bytes = book([
      { name: "Portable &amp; shared", rows: row(label("Measurement")) + row(numeric(17)), target: "/xl/portable/readings.xml" },
      { name: "Relative", rows: row(label("Measurement")) + row(numeric(29)) },
    ]);
    const table = await openBook(product, page, workspace, "custom-relations.xlsx", bytes);
    await expect(page.getByRole("tab", { name: "Portable & shared", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(table.locator("tbody td").last()).toHaveText("17");
    await page.getByRole("tab", { name: "Relative", exact: true }).click();
    await expect(table.locator("tbody td").last()).toHaveText("29");
  });

  test("sparse columns preserve the address of values and keep Excel boolean and formula error cells legible", async ({ page, product, workspace }) => {
    const sheet = row(label("Sample", "A1"), label("Flag", "C1"), label("Formula status", "AA1"))
      + row(label("North", "A2"), '<c r="C2" t="b"><v>1</v></c>', '<c r="AA2" t="e"><f>1/0</f><v>#DIV/0!</v></c>');
    const table = await openBook(product, page, workspace, "sparse-measurements.xlsx", book([{ name: "Sparse", rows: sheet }]));
    const headers = table.locator("thead th");
    await expect(headers.nth(2)).toHaveText("Column 2");
    await expect(headers.nth(27)).toHaveText("Formula status");
    const cells = table.locator("tbody td");
    await expect(cells.nth(2)).toBeEmpty();
    await expect(cells.nth(3)).toHaveText("TRUE");
    await expect(cells.nth(27)).toHaveText("#DIV/0!");
  });

  test("a workbook with more than eight worksheets previews the supported window and downloads all source sheets", async ({ page, product, workspace }) => {
    const sheets = Array.from({ length: 10 }, (_, index) => ({
      name: `Station ${index + 1}`, rows: row(label("Output")) + row(numeric(index + 1)),
    }));
    const bytes = book(sheets);
    const table = await openBook(product, page, workspace, "ten-stations.xlsx", bytes);
    await expect(page.locator(".sheet-tabs").getByRole("tab")).toHaveCount(8);
    await page.getByRole("tab", { name: "Station 8", exact: true }).click();
    await expect(table.locator("tbody td").last()).toHaveText("8");
    await expect(page.getByRole("tab", { name: "Station 9", exact: true })).toHaveCount(0);
    expect(await retrieve(page)).toEqual({ name: "ten-stations.xlsx", contents: bytes });
  });
});
