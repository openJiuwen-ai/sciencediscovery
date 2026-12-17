// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

/**
 * E2E-META
 * Purpose: Verify document table through the Desktop product flow.
 * Steps:
 *   1. Verify that a long table reports its visible row window while downloading the full document.
 *   2. Also verify that a single-column comma file remains raw text and repeated opening reuses its existing tab.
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
import type { Page } from "@playwright/test";
import { test, expect, type Product } from "./system-fixture.js";

const tags = ["@category:st", "@status:reviewed", "@isolation:global", "@os:windows", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"];

async function openUploaded(product: Product, page: Page, workspace: { sessionId: string }, name: string, content: string) {
  const scope = `/api/sessions/${workspace.sessionId}`;
  const title = "Owned table preview session";
  await product.api(scope, { title }, "PATCH");
  const payload = Buffer.from(content, "utf8");
  const form = new FormData();
  form.append("files", new Blob([payload]), name);
  const uploaded = await fetch(`${product.origin}${scope}/workspace/upload`, {
    method: "POST", headers: { authorization: `Bearer ${product.token}` }, body: form,
  });
  expect(uploaded.status, await uploaded.clone().text()).toBe(201);
  const receipt = await uploaded.json();
  expect(receipt.uploaded).toMatchObject([{ path: name, size: payload.length }]);
  await page.reload();
  await page.locator(".side-session").filter({ hasText: title }).click();
  await expect(page.locator(".task-head-title")).toHaveText(title);
  const tab = page.locator(".panel-group-tab").filter({ hasText: "Workspace" });
  if (!await tab.isVisible()) await page.getByRole("button", { name: "Workspace panel", exact: true }).click();
  await tab.click();
  const row = page.locator(".panel-list-row").filter({ hasText: name });
  await row.click();
  await expect(page.locator(".doc-tab.is-active")).toContainText(name);
  return { payload, row, table: page.locator("table.data-table") };
}

async function downloadActive(page: Page) {
  const pending = page.waitForEvent("download");
  await page.locator(".doc-tabs-actions").getByRole("button", { name: "Download", exact: true }).click();
  const download = await pending;
  return { name: download.suggestedFilename(), bytes: await readFile((await download.path())!) };
}

test.describe("Desktop tables backed by actual uploaded workspace bytes", { tag: tags }, () => {
  test("a long table reports its visible row window while downloading the full document", async ({ product, page, workspace }) => {
    const name = "all-measurements.csv";
    const rows = Array.from({ length: 307 }, (_, index) => `sample-${index + 1},${index * 3}`);
    const { payload, table } = await openUploaded(product, page, workspace, name, `sample,value\n${rows.join("\n")}\n`);
    await expect(table.locator("tbody tr")).toHaveCount(300);
    await expect(table.locator("tbody tr").last()).toContainText("sample-300");
    await expect(page.locator(".data-caption")).toHaveText("Showing the first 300 of 307 rows");
    expect(await downloadActive(page)).toEqual({ name, bytes: payload });
  });

  test("a quoted multiline cell stays in one table row and its quoted punctuation survives presentation", async ({ product, page, workspace }) => {
    const name = "multiline-notes.csv";
    const content = 'id,notes\r\nfirst,"line one\nline two, with ""quotes"""\r\nsecond,short\r\n';
    const { table } = await openUploaded(product, page, workspace, name, content);
    await expect(table.locator("tbody tr")).toHaveCount(2);
    await expect(table.locator("tbody tr").first().locator("td").last()).toHaveAttribute("title", 'line one\nline two, with "quotes"');
    await expect(table.locator("tbody tr").last().locator("td").last()).toHaveText("short");
  });

  test("a TSV keeps commas as literal text in both the header and the data cells", async ({ product, page, workspace }) => {
    const { table } = await openUploaded(product, page, workspace, "tab-format.tsv", "location,name\tmeasurement\nEast, station\t31\nWest, station\t45\n");
    await expect(table.getByRole("columnheader", { name: "location,name", exact: true })).toBeVisible();
    await expect(table.locator("tbody tr").first().locator("td").nth(1)).toHaveText("East, station");
    await expect(table.locator("tbody tr").first().locator("td").last()).toHaveClass("is-number");
    await expect(table.locator("tbody tr").last().locator("td").last()).toHaveText("45");
  });

  test("a ragged table labels the unnamed header and fills missing observations with empty cells", async ({ product, page, workspace }) => {
    const { table } = await openUploaded(product, page, workspace, "ragged-columns.tsv", "sample\t\nshort\nlong\t4\textra\n");
    await expect(table.locator("thead tr th")).toHaveText(["", "sample", "Column 2", "Column 3"]);
    await expect(table.locator("tbody tr").first().locator("td")).toHaveText(["1", "short", "", ""]);
    await expect(table.locator("tbody tr").last().locator("td")).toHaveText(["2", "long", "4", "extra"]);
  });

  test("a long individual cell uses a bounded tooltip while the original file bytes remain available", async ({ product, page, workspace }) => {
    const name = "long-measurement-note.csv";
    const note = "x".repeat(2000) + " preserved after the preview limit";
    const { table, payload } = await openUploaded(product, page, workspace, name, `label,note\nfirst,${note}\n`);
    const cell = table.locator("tbody tr").first().locator("td").last();
    await expect(cell).toHaveAttribute("title", "x".repeat(2000));
    expect(await cell.textContent()).not.toContain("preserved after");
    expect(await downloadActive(page)).toEqual({ name, bytes: payload });
  });

  test("a single-column comma file remains raw text and repeated opening reuses its existing tab", async ({ product, page, workspace }) => {
    const name = "one-column.csv";
    const content = "sample\nfirst\nsecond\n";
    const { row, table } = await openUploaded(product, page, workspace, name, content);
    const source = page.locator(".tab-content-source");
    await expect(table).toHaveCount(0);
    await expect(source).toBeVisible();
    expect(await source.textContent()).toBe(content);
    await row.click();
    await expect(page.locator(".doc-tab").filter({ hasText: name })).toHaveCount(1);
    expect(await source.textContent()).toBe(content);
  });
});
