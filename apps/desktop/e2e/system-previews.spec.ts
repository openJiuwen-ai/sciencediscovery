/**
 * E2E-META
 * Purpose: Verify previews through the Desktop product flow.
 * Steps:
 *   1. Verify that an actual imported HTML artifact runs its chart script while sandboxing parent DOM and workspace storage.
 *   2. Also verify that PDF fallback downloads exactly the owned two-page document after another tab was opened.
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

import { test, expect, type Product } from "./system-fixture.js";
import type { Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { zipSync, strToU8 } from "fflate";

async function openFiles(product: Product, page: Page, workspace: { sessionId: string }, files: { name: string; bytes: Uint8Array; type: string }[]) {
  await product.api(`/api/sessions/${workspace.sessionId}`, { title: "Owned document previews" }, "PATCH");
  const form = new FormData();
  for (const file of files) form.append("files", new Blob([file.bytes], { type: file.type }), file.name);
  const response = await fetch(`${product.origin}/api/sessions/${workspace.sessionId}/workspace/upload?conflict=rename`, { method: "POST", headers: { authorization: `Bearer ${product.token}` }, body: form });
  expect(response.status).toBe(201);
  const uploaded = await response.json();
  await page.reload();
  await page.locator(".side-session").filter({ hasText: "Owned document previews" }).click();
  await expect(page.locator(".task-head-title")).toHaveText("Owned document previews");
  if (!await page.locator(".panel-group-tab").filter({ hasText: "Workspace" }).isVisible()) await page.getByRole("button", { name: "Workspace panel", exact: true }).click();
  await page.locator(".panel-group-tab").filter({ hasText: "Workspace" }).click();
  return uploaded;
}
async function openFile(page: Page, name: string) {
  await page.locator(".panel-list-row").filter({ hasText: name }).click();
  await expect(page.locator(".doc-tab.is-active")).toContainText(name);
}
async function downloaded(page: Page, click: () => Promise<unknown>) {
  const pending = page.waitForEvent("download"); await click(); const download = await pending;
  return { name: download.suggestedFilename(), bytes: await readFile((await download.path())!) };
}
function workbook(second: boolean) {
  return zipSync({
    "[Content_Types].xml": strToU8('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>'),
    "xl/workbook.xml": strToU8(`<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Measurements" sheetId="1" r:id="rId1"/>${second ? '<sheet name="Summary" sheetId="2" r:id="rId2"/>' : ''}</sheets></workbook>`),
    "xl/_rels/workbook.xml.rels": strToU8('<Relationships><Relationship Id="rId1" Target="worksheets/first.xml"/><Relationship Id="rId2" Target="worksheets/second.xml"/></Relationships>'),
    "xl/worksheets/first.xml": strToU8('<worksheet><sheetData><row><c t="inlineStr"><is><t>Sample</t></is></c></row><row><c t="inlineStr"><is><t>Alpha</t></is></c></row></sheetData></worksheet>'),
    "xl/worksheets/second.xml": strToU8('<worksheet><sheetData><row><c t="inlineStr"><is><t>Total</t></is></c></row><row><c><v>42</v></c></row></sheetData></worksheet>'),
  });
}
function twoPagePdf() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Contents 5 0 R >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Contents 6 0 R >>',
    '<< /Length 0 >>\nstream\n\nendstream', '<< /Length 0 >>\nstream\n\nendstream',
  ];
  let source = '%PDF-1.4\n'; const offsets = [0];
  objects.forEach((object, index) => { offsets.push(Buffer.byteLength(source)); source += `${index + 1} 0 obj\n${object}\nendobj\n`; });
  const xref = Buffer.byteLength(source);
  source += `xref\n0 7\n0000000000 65535 f \n${offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(source);
}

test.describe("Round2 Desktop actual uploaded document bytes", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"] }, () => {
  test("R2-APPC-090 an actual imported HTML artifact runs its chart script while sandboxing parent DOM and workspace storage", { annotation: { type: "case", description: "R2-APPC-090" } }, async ({ product, page, workspace }) => {
    const html = `<!doctype html><meta charset="utf-8"><h1>Owned sandbox chart</h1><div id="chart"></div><output id="result"></output><script>
      document.querySelector('#chart').innerHTML='<svg aria-label="Owned chart" width="200" height="80"><rect width="40" height="70" fill="teal"/><rect x="50" width="40" height="40" fill="blue"/></svg>';
      let parentBlocked=false, storageBlocked=false;
      try { parent.document.body.setAttribute('data-owned-compromised','true'); } catch { parentBlocked=true; }
      try { parent.localStorage.getItem('sciencediscovery-token'); } catch { storageBlocked=true; }
      document.querySelector('#result').textContent=JSON.stringify({parentBlocked,storageBlocked});
    </script>`;
    const uploaded = await openFiles(product, page, workspace, [{ name: "owned-chart.html", bytes: Buffer.from(html), type: "text/html" }]);
    product.protocol.toolCalls.push({ name: "declare_artifact", arguments: { path: uploaded.uploaded[0].path, force_new_version: true } });
    await page.locator(".composer textarea").fill("Publish the owned HTML chart as an artifact");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect.poll(async () => (await product.api(`/api/sessions/${workspace.sessionId}/runs`)).at(-1)?.status).toBe("completed");
    const run = (await product.api(`/api/sessions/${workspace.sessionId}/runs`)).at(-1);
    const records = await product.api(`/api/sessions/${workspace.sessionId}/runs/${run.id}/events?after=0`);
    const toolRecords = records.filter((record: any) => /tool|artifact/.test(record.event?.type ?? ""));
    expect(await product.api(`/api/sessions/${workspace.sessionId}/artifact-outputs`), JSON.stringify(toolRecords).slice(0, 5000)).not.toHaveLength(0);
    await page.locator(".panel-group-tab").filter({ hasText: "Artifacts" }).click();
    await page.locator(".panel-list-row").filter({ hasText: "owned-chart.html" }).click();
    const frame = page.locator("iframe.artifact-html-frame");
    await expect(frame).toHaveAttribute("sandbox", "allow-scripts");
    await expect(page.frameLocator("iframe.artifact-html-frame").getByRole("heading", { name: "Owned sandbox chart", exact: true })).toBeVisible();
    await expect(page.frameLocator("iframe.artifact-html-frame").locator('svg[aria-label="Owned chart"] rect')).toHaveCount(2);
    await expect(page.frameLocator("iframe.artifact-html-frame").locator("output")).toHaveText('{"parentBlocked":true,"storageBlocked":true}');
    expect(await page.locator("body").getAttribute("data-owned-compromised")).toBeNull();
    const originalOrigin = new URL(page.url()).origin;
    await page.locator(".doc-tab.is-active").getByRole("button", { name: "Close tab", exact: true }).click();
    await expect(frame).toHaveCount(0); await expect(page.locator(".app-shell")).toBeVisible();
    expect(new URL(page.url()).origin).toBe(originalOrigin);
    expect(await page.evaluate(() => localStorage.getItem("sciencediscovery-token"))).toBe(product.token);
  });
  test("R2-APPC-087 JSON previews format valid bytes and preserve raw malformed text across tabs and resize", { annotation: { type: "case", description: "R2-APPC-087" } }, async ({ product, page, workspace }) => {
    const good = '{"sample":"alpha","values":[2,3]}', bad = '{"sample": broken\nall malformed bytes retained';
    await openFiles(product, page, workspace, [{ name: "valid.json", bytes: Buffer.from(good), type: "application/json" }, { name: "broken.json", bytes: Buffer.from(bad), type: "application/json" }]);
    await openFile(page, "valid.json");
    await expect(page.locator(".tab-content-source")).toHaveText(JSON.stringify(JSON.parse(good), null, 2));
    const goodDownload = await downloaded(page, () => page.locator(".doc-tabs-actions").getByRole("button", { name: "Download", exact: true }).click());
    expect(goodDownload.bytes.toString()).toBe(good); expect(goodDownload.name).toBe("valid.json");
    await openFile(page, "broken.json"); await expect(page.locator(".tab-content-source")).toHaveText(bad);
    await page.getByRole("tab", { name: "valid.json", exact: true }).click();
    await page.setViewportSize({ width: 1600, height: 1100 });
    await expect(page.locator(".tab-content-source")).toHaveText(JSON.stringify(JSON.parse(good), null, 2));
    await page.getByRole("tab", { name: "broken.json", exact: true }).click();
    await expect(page.locator(".tab-content-source")).toHaveText(bad);
  });

  test("R2-APPC-088 real two-sheet XLSX switches cells, clamps the next workbook and rejects corrupt ZIP bytes", { annotation: { type: "case", description: "R2-APPC-088" } }, async ({ product, page, workspace }) => {
    const bytes = workbook(true);
    await openFiles(product, page, workspace, [{ name: "two-sheets.xlsx", bytes, type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }, { name: "one-sheet.xlsx", bytes: workbook(false), type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }, { name: "corrupt.xlsx", bytes: Buffer.from("PK not a workbook"), type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }]);
    await openFile(page, "two-sheets.xlsx");
    await expect(page.getByRole("tab", { name: "Measurements", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("cell", { name: "Alpha", exact: true })).toBeVisible();
    await page.getByRole("tab", { name: "Summary", exact: true }).click();
    await expect(page.getByRole("tab", { name: "Summary", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("cell", { name: "42", exact: true })).toBeVisible();
    const download = await downloaded(page, () => page.locator(".doc-tabs-actions").getByRole("button", { name: "Download", exact: true }).click());
    expect(download.bytes).toEqual(Buffer.from(bytes));
    await openFile(page, "one-sheet.xlsx"); await expect(page.getByRole("cell", { name: "Alpha", exact: true })).toBeVisible();
    await expect(page.getByRole("tab", { name: "Summary", exact: true })).toHaveCount(0);
    await openFile(page, "corrupt.xlsx");
    await expect(page.getByText("This workbook could not be read. Download it to open it.", { exact: true })).toBeVisible();
  });

  test("R2-APPC-089 PDF fallback downloads exactly the owned two-page document after another tab was opened", { annotation: { type: "case", description: "R2-APPC-089" } }, async ({ product, page, workspace }) => {
    const bytes = twoPagePdf();
    await openFiles(product, page, workspace, [{ name: "owned-two-pages.pdf", bytes, type: "application/pdf" }, { name: "other.json", bytes: Buffer.from('{"other":true}'), type: "application/json" }]);
    await openFile(page, "other.json"); await openFile(page, "owned-two-pages.pdf");
    const frame = page.locator('.pdf-view iframe[title="owned-two-pages.pdf"]');
    await expect(frame).toHaveAttribute("src", /^data:application\/pdf;base64,/);
    expect(Buffer.from((await frame.getAttribute("src"))!.split(",")[1], "base64")).toEqual(bytes);
    await expect(page.locator(".pdf-view")).toContainText("If the page does not appear, download it:");
    const download = await downloaded(page, () => page.locator(".pdf-view").getByRole("link", { name: "Download", exact: true }).click());
    expect(download.name).toBe("owned-two-pages.pdf"); expect(download.bytes).toEqual(bytes);
  });
});
