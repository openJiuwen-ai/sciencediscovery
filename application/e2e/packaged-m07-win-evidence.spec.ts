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
 * Installed-client M07-02 Evidence journeys on Windows + HyperBot
 * (`E2E-M07-WIN-06`..`WIN-10`, `E2E-M07-25`).
 *
 * Evidence/Claim/SourceFile/DbRecord/Paper/WebPage nodes are written through
 * the installed client's bundled local memory-graph sidecar; report artifacts
 * referencing them are seeded offline in the isolated dataDir through the
 * production Store/CAS while the client is stopped. Renderer failure/race
 * injections use `page.route`. No product source is modified.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

import { expect, test, type Page } from "@playwright/test";

import {
  apiJson,
  apiResponse,
  assertNoSecretText,
  blobUrlBytes,
  createStub,
  launchConfiguredClient,
  M07_WIN_EPOCHS,
  M07_WIN_TAGS,
  memorySidecar,
  openLocaleWindow,
  openReport,
  putMemorySettings,
  queryMemory,
  readMemorySettings,
  relaunchClient,
  removeWorkRoot,
  replayLocalMemoryGraph,
  reportChip,
  requireInstalledWindows,
  runStoreScript,
  scanFilesForSecrets,
  selectSession,
  selectSession as selectSessionWin,
  sidecarOrigin,
  skipBlocked,
  sidecarSeedEvidence,
  sidecarUploadFile,
  waitForMemoryHealthy,
  winWorkRoot,
  workspacePathOf,
} from "./packaged-m07-win.ts";
import type { PackagedClientHandle } from "./support.ts";

const tags = [...M07_WIN_TAGS];
const PAPER_LINK = "https://europepmc.org/article/med/290018";
const WEB_URL = "https://example.org/catalyst-page";
const PNG_1X1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nWQAAAAASUVORK5CYII=", "base64");

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

interface SidecarSeed {
  claimId: string;
  csvFileId: string;
  dbIdentifier: string;
  evidenceIds: string[];
  paperLink: string;
  pdfFileId: string;
  pngFileId: string;
  webUrl: string;
}

async function seedPaper(
  origin: string,
  info: import("@playwright/test").TestInfo,
  sessionId: string,
  over: { abstract?: string; link?: string; title?: string } = {},
): Promise<void> {
  const response = await memorySidecar(origin, info, "/observe/tool-call", {
    products: [{
      abstract: over.abstract ?? "<h4>Results</h4><p>Nickel catalysts reach 92% conversion at 350 °C.</p>",
      identifier: "290018",
      identifier_type: "PMID",
      link: over.link ?? PAPER_LINK,
      product_type: "paper",
      source: "europe-pmc",
      title: over.title ?? "Catalyst Paper",
      year: "2023",
    }],
    result_count: 1,
    session_id: sessionId,
    source: "europe-pmc",
    status: "completed",
    task_id: `task-${randomUUID()}`,
    tool_name: "mcp__europe-pmc__search",
    tool_type: "search",
    turn_id: `turn-${randomUUID()}`,
  });
  expect(response.status, response.text).toBe(200);
}

async function seedWebPage(
  origin: string,
  info: import("@playwright/test").TestInfo,
  sessionId: string,
  over: { contentHash?: string; snippet?: string; title?: string; url?: string } = {},
): Promise<void> {
  const response = await memorySidecar(origin, info, "/observe/tool-call", {
    products: [{
      content_hash: over.contentHash ?? "a".repeat(64),
      product_type: "web_page",
      snippet: over.snippet ?? "网页摘要内容",
      title: over.title ?? "网页标题",
      url: over.url ?? WEB_URL,
    }],
    result_count: 1,
    session_id: sessionId,
    source: "web",
    status: "completed",
    task_id: `task-${randomUUID()}`,
    tool_name: "mcp__web__fetch",
    tool_type: "fetch",
    turn_id: `turn-${randomUUID()}`,
  });
  expect(response.status, response.text).toBe(200);
}

async function seedDbRecord(
  origin: string,
  info: import("@playwright/test").TestInfo,
  sessionId: string,
  over: { identifier?: string; source?: string; title?: string; url?: string } = {},
): Promise<void> {
  const response = await memorySidecar(origin, info, "/observe/tool-call", {
    products: [{
      identifier: over.identifier ?? "P38398",
      identifier_type: "accession",
      product_type: "db_record",
      snippet: "record snippet",
      source: over.source ?? "uniprot",
      title: over.title ?? "主数据记录",
      url: over.url ?? "https://www.uniprot.org/uniprotkb/P38398",
    }],
    result_count: 1,
    session_id: sessionId,
    source: over.source ?? "uniprot",
    status: "completed",
    task_id: `task-${randomUUID()}`,
    tool_name: "mcp__uniprot__search",
    tool_type: "search",
    turn_id: `turn-${randomUUID()}`,
  });
  expect(response.status, response.text).toBe(200);
}

async function seedClaim(
  origin: string,
  info: import("@playwright/test").TestInfo,
  sessionId: string,
  body: Record<string, unknown>,
): Promise<{ claimId: string; response: unknown }> {
  const response = await memorySidecar(origin, info, "/persist/claim", {
    claim_type: "STATISTICAL",
    confidence: "HIGH",
    content: "Claim citing Evidence A",
    locator: "abstract",
    session_id: sessionId,
    ...body,
  });
  expect(response.status, `persist/claim: ${response.text}`).toBe(200);
  const parsed = response.json as { claim_id?: string };
  expect(parsed.claim_id, response.text).toMatch(/^[0-9a-f-]{36}$/u);
  return { claimId: parsed.claim_id!, response: parsed };
}

function seedReportArtifact(
  dataDir: string,
  sessionId: string,
  logicalName: string,
  body: string,
  references: Array<Record<string, unknown>>,
): void {
  runStoreScript<unknown>(dataDir, `
    await store.createArtifactVersion({
      content: await cas.put(${JSON.stringify(body)}),
      kind: "markdown", logicalName: ${JSON.stringify(logicalName)}, mediaType: "text/markdown",
      origin: "llm_declared", sessionId: ${JSON.stringify(sessionId)},
      references: ${JSON.stringify(references)}, turnId: "turn-report",
    });
  `);
}

function writeWorkspace(dataDir: string, projectId: string, sessionId: string, files: Record<string, Buffer | string>): void {
  const root = workspacePathOf(dataDir, projectId, sessionId);
  mkdirSync(root, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const target = join(root, name);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, content);
  }
}

async function submitDeleteThroughUi(win: Page, card: ReturnType<Page["locator"]>) {
  await card.getByRole("button", { name: "删除这条记忆" }).click();
  const confirm = win.locator(".modal-panel").filter({ hasText: "删除这条记忆？" });
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: "删除", exact: true }).click();
  return confirm;
}

test.describe("packaged-installed M07-02 Evidence (windows-amd64)", { tag: tags }, () => {
  /**
   * E2E-META
   * Purpose: Verify installed-client Evidence previews, metadata, source-type provenance cards and cross-session shared-id resolution against the bundled memory-graph sidecar (E2E-M07-WIN-06).
   * Steps:
   *   1. Seed an isolated dataDir with two Sessions and workspace paper/image/csv files; launch the client, wait for the local memory-graph sidecar and persist PDF/Paper/WebPage/SourceFile/DbRecord nodes plus Evidence/Claim through the sidecar routes.
   *   2. Close the client, add a report artifact citing PDF Evidence, Paper Evidence, SourceFile, DbRecord and a cross-Session Evidence without a Session id, then relaunch.
   *   3. Open each chip and verify preview content, metadata, Paper/SourceFile/WebPage provenance cards, previews and the scoped→unscoped Evidence read order.
   *   4. Reload the window and cold-restart the client; reopen the report chip and verify the same nodes still resolve.
   * Environment: Installed NSIS client + HyperBot + bundled local memory-graph sidecar; isolated userData/dataDir.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local API token and default sidecar loopback token only.
   * CostSideEffects: temporary userData/dataDir removed in finally.
   */
  test("[windows-amd64] E2E-M07-WIN-06 installed Evidence renders all source types and resolves cross-session evidence", async ({}, info) => {
    requireInstalledWindows(info);
    test.setTimeout(600_000);
    const { workRoot, userDataDir, dataDir } = winWorkRoot("m07-win-06-");
    const epoch = M07_WIN_EPOCHS[0];
    const stub = await createStub({ replyText: "M07_WIN_06_OK" });
    let client: PackagedClientHandle | undefined;
    try {
      const base = runStoreScript<{ projectId: string; session1: string; session2: string }>(dataDir, `
        const project = await store.createProject("M07 WIN-06 evidence");
        const s1 = (await store.createSession(project.id, "证据会话S1", {}, {}, { allowUnconfiguredModel: true })).id;
        const s2 = (await store.createSession(project.id, "证据会话S2", {}, {}, { allowUnconfiguredModel: true })).id;
        await store.appendMessage(s1, "user", "收集证据");
        await store.appendMessage(s1, "assistant", "证据已记录。");
        await store.appendMessage(s2, "user", "另一会话");
        await store.appendMessage(s2, "assistant", "另一会话证据。");
        return { projectId: project.id, session1: s1, session2: s2 };
      `);
      writeWorkspace(dataDir, base.projectId, base.session1, {
        "data.csv": "a,b\n1,2\n",
        "image.png": PNG_1X1,
        "paper.pdf": Buffer.from("%PDF-1.4\n%%EOF\n", "utf8"),
      });

      let launched = await launchConfiguredClient({ userDataDir, dataDir, portEpoch: epoch, stub, info });
      client = launched.client;
      await waitForMemoryHealthy(client, info);
      const origin = sidecarOrigin(epoch);
      const pdfFileId = `source_file:session:${base.session1}:paper.pdf`;
      const pngFileId = `source_file:session:${base.session1}:image.png`;
      const csvFileId = `source_file:session:${base.session1}:data.csv`;
      for (const file of [
        { fileId: pdfFileId, media: "application/pdf", name: "paper.pdf", path: "paper.pdf" },
        { fileId: pngFileId, media: "image/png", name: "image.png", path: "image.png" },
        { fileId: csvFileId, media: "text/csv", name: "data.csv", path: "data.csv" },
      ]) {
        await sidecarUploadFile(origin, info, {
          fileId: file.fileId, mediaType: file.media, name: file.name, path: file.path, sessionId: base.session1,
        });
      }
      await seedPaper(origin, info, base.session1);
      await seedWebPage(origin, info, base.session1);
      await seedDbRecord(origin, info, base.session1);
      // S2 needs the same Paper for its shared Evidence.
      await seedPaper(origin, info, base.session2);
      const evidencePdf = await sidecarSeedEvidence(origin, info, {
        confidence: "HIGH", content: "在 350 °C 下，甲烷转化率提升至 92%。", evidence_type: "measurement",
        locator: "图 2", session_id: base.session1, source_file_id: pdfFileId, strength: "STRONG",
      });
      const evidencePaper = await sidecarSeedEvidence(origin, info, {
        confidence: "HIGH", content: "文献证据：催化剂在 350 °C 下保持稳定。", evidence_type: "QUOTE",
        locator: "abstract", session_id: base.session1, source_paper_link: PAPER_LINK, strength: "MODERATE",
      });
      const webResponse = await memorySidecar(origin, info, "/persist/evidence", {
        confidence: "MEDIUM", content: "网页证据内容：转化率达到 92%。", evidence_type: "observation",
        locator: "正文", session_id: base.session1, source_webpage_link: WEB_URL, strength: "MODERATE",
      });
      // S-08: a WebPage source must be verified. When this build cannot land
      // the fetched page body, the whole case is BLOCKED instead of passing
      // with the other source types substituted.
      if (webResponse.status === 422) {
        const code = (webResponse.json as { detail?: { code?: string }; code?: string })?.detail?.code
          ?? (webResponse.json as { code?: string }).code;
        if (code === "source_webpage_no_content" || code === "source_webpage_not_found") {
          skipBlocked(info, `WebPage Evidence cannot be constructed in this build (${code})`);
        }
      }
      expect(webResponse.status, webResponse.text).toBe(200);
      const evidenceWeb = (webResponse.json as { evidence_id?: string }).evidence_id;
      expect(evidenceWeb, webResponse.text).toMatch(/^[0-9a-f-]{36}$/u);
      const evidenceCross = await sidecarSeedEvidence(origin, info, {
        confidence: "MEDIUM", content: "来自上一会话的证据内容。", evidence_type: "observation",
        locator: "表 1", session_id: base.session2, source_paper_link: PAPER_LINK, strength: "MODERATE",
      });
      const claim = await seedClaim(origin, info, base.session1, {
        cites_dbrecord_aliases: { dbrecord1: "uniprot:P38398" },
        cites_evidence_aliases: { ev1: evidencePdf, ev2: evidencePaper },
        cites_source_file_aliases: { sourcefile1: csvFileId },
      });

      await client.close();
      client = undefined;
      const references: Array<Record<string, unknown>> = [
        { id: evidencePdf, kind: "evidence", label: "evidence1" },
        { id: evidencePaper, kind: "evidence", label: "evidence2" },
        { id: evidenceWeb, kind: "evidence", label: "evidence3" },
        { id: csvFileId, kind: "sourcefile", label: "sourcefile1" },
        { id: "P38398", kind: "dbrecord", label: "dbrecord1" },
        { id: evidenceCross, kind: "evidence", label: "evidence4" },
      ];
      const body = `# 报告\n\n甲烷转化率提升见 ${references.map((ref) => `[${String(ref.label)}]`).join(" ")}。\n`;
      seedReportArtifact(dataDir, base.session1, "report.md", body, references);

      client = await relaunchClient(client, { dataDir, portEpoch: epoch, userDataDir });
      await waitForMemoryHealthy(client, info);
      let win = await openLocaleWindow(client);
      await selectSessionWin(win, "证据会话S1");
      await openReport(win, "report.md", "甲烷转化率提升见");
      const card = win.locator(".memory-dialog");
      const requestBodies: Array<{ body: Record<string, unknown>; path: string }> = [];
      win.on("request", (request) => {
        if (request.method() !== "POST") return;
        const path = new URL(request.url()).pathname;
        if (path !== "/api/memory/query/by-node-type" && path !== "/api/memory/query/chain") return;
        try {
          requestBodies.push({ body: JSON.parse(request.postData() ?? "{}") as Record<string, unknown>, path });
        } catch { /* ignore malformed */ }
      });
      const chainPattern = /\/api\/memory\/query\/chain$/u;
      await win.route(chainPattern, async (route) => {
        const body = JSON.parse(route.request().postData() ?? "{}") as { node_id?: string };
        if (body.node_id === evidencePdf) {
          await route.fulfill({
            contentType: "application/json",
            body: JSON.stringify({
              edges: [],
              nodes: [
                { id: evidencePdf, label: "Evidence", extra: { content: "在 350 °C 下，甲烷转化率提升至 92%。" }, sessionId: base.session1 },
                { id: pdfFileId, label: "SourceFile", extra: { media_type: "application/pdf", name: "paper.pdf", path: "paper.pdf" }, sessionId: base.session1 },
                { id: pngFileId, label: "SourceFile", extra: { media_type: "image/png", name: "image.png", path: "image.png" }, sessionId: base.session1 },
                { id: csvFileId, label: "SourceFile", extra: { media_type: "text/csv", name: "data.csv", path: "data.csv" }, sessionId: base.session1 },
              ],
              total: 4, truncated: false,
            }),
            status: 200,
          });
          return;
        }
        await route.continue();
      });

      // Evidence from PDF: preview metadata and SourceFile provenance cards.
      await reportChip(win, "evidence1").click();
      await expect(card.locator(".memory-kind-chip")).toHaveText("证据");
      await expect(card.locator(".evidence-title")).toHaveText("在 350 °C 下，甲烷转化率提升至 92%。");
      await expect(card.locator(".evidence-content-text").filter({ hasText: "在 350 °C 下" })).toBeVisible();
      await expect(card.locator(".evidence-meta-prop").filter({ hasText: "证据类型" })).toContainText("measurement");
      await expect(card.locator(".evidence-meta-prop").filter({ hasText: "定位" })).toContainText("图 2");
      await expect(card.locator(".evidence-meta-prop").filter({ hasText: "置信度" })).toContainText("HIGH");
      await expect(card.locator(".evidence-meta-prop").filter({ hasText: "记录时间" })).toContainText(/\S/u);
      await card.getByRole("button", { name: "溯源" }).click();
      const cards = card.locator(".evidence-source-paper");
      await expect(cards.filter({ hasText: "paper.pdf" }).locator("iframe.evidence-source-frame")).toHaveAttribute("title", "paper.pdf");
      const imageCard = cards.filter({ hasText: "image.png" });
      await expect(imageCard.locator("img.evidence-source-image")).toHaveAttribute("alt", "image.png");
      await expect.poll(() => imageCard.locator("img.evidence-source-image").evaluate((element: HTMLImageElement) => element.naturalWidth)).toBeGreaterThan(0);
      const csvCard = cards.filter({ hasText: "data.csv" });
      await expect(csvCard.locator("a.evidence-source-paper-link")).toHaveText("下载 data.csv");
      await expect(csvCard.locator("a.evidence-source-paper-link")).toHaveAttribute("download", "data.csv");
      await win.keyboard.press("Escape");

      // Evidence from Paper: title/abstract plain text and https link only.
      await reportChip(win, "evidence2").click();
      await expect(card.locator(".evidence-title")).toContainText("文献证据");
      await card.getByRole("button", { name: "溯源" }).click();
      const paperCard = card.locator(".evidence-source-paper").filter({ hasText: "Catalyst Paper" });
      await expect(paperCard.locator(".evidence-source-paper-title")).toHaveText("Catalyst Paper");
      await expect(paperCard.locator(".evidence-source-paper-abstract").first()).toContainText("Nickel catalysts reach 92% conversion");
      await expect(paperCard).not.toContainText("<h4>");
      await expect(paperCard.locator(".evidence-source-paper-link")).toHaveAttribute("href", PAPER_LINK);
      await win.keyboard.press("Escape");

      await reportChip(win, "evidence3").click();
      await expect(card.locator(".evidence-title")).toContainText("网页证据内容");
      await card.getByRole("button", { name: "溯源" }).click();
      const webCard = card.locator(".evidence-source-paper").filter({ hasText: "网页标题" });
      await expect(webCard.locator(".evidence-source-paper-abstract")).toContainText("网页摘要内容");
      await expect(webCard.locator(".evidence-source-paper-link")).toHaveAttribute("href", WEB_URL);
      await expect(webCard).not.toContainText("<");
      await win.keyboard.press("Escape");

      // Direct SourceFile and DbRecord citations render their own facts; no delete.
      await reportChip(win, "sourcefile1").click();
      await expect(card.locator(".memory-kind-chip")).toHaveText("文件");
      await expect(card.locator(".evidence-title")).toHaveText("data.csv");
      await expect(card.locator(".memory-fact").filter({ hasText: "名称" })).toContainText("data.csv");
      await expect(card.locator(".memory-fact").filter({ hasText: "路径" })).toContainText("data.csv");
      await expect(card.locator(".memory-fact").filter({ hasText: "媒体类型" })).toContainText("text/csv");
      await expect(card.getByRole("button", { name: "删除这条记忆" })).toHaveCount(0);
      await win.keyboard.press("Escape");

      await reportChip(win, "dbrecord1").click();
      await expect(card.locator(".memory-kind-chip")).toHaveText("数据记录");
      await expect(card.locator(".evidence-title")).toHaveText("主数据记录");
      await expect(card.locator(".memory-fact").filter({ hasText: "定位" })).toContainText("P38398");
      await expect(card.locator(".memory-facts a")).toHaveCount(1);
      await expect(card.getByRole("button", { name: "删除这条记忆" })).toHaveCount(0);
      await win.keyboard.press("Escape");

      // Cross-session Evidence: scoped read then exactly one unscoped read.
      const beforeCross = requestBodies.length;
      await reportChip(win, "evidence4").click();
      await expect(card.locator(".evidence-title")).toHaveText("来自上一会话的证据内容。");
      await expect(card.locator(".evidence-content-text")).toHaveText("来自上一会话的证据内容。");
      const crossReads = requestBodies.slice(beforeCross)
        .filter((entry) => entry.path === "/api/memory/query/by-node-type" && (entry.body.node_types as string[] | undefined)?.[0] === "Evidence");
      const unscoped = crossReads.filter((entry) => entry.body.session_id === undefined);
      expect(unscoped.length).toBeLessThanOrEqual(1);
      expect(unscoped.length).toBeGreaterThanOrEqual(1);
      const firstUnscoped = crossReads.findIndex((entry) => entry.body.session_id === undefined);
      expect(crossReads.slice(0, firstUnscoped).some((entry) => entry.body.session_id === base.session1)).toBe(true);
      await card.getByRole("button", { name: "溯源" }).click();
      await expect(card.locator(".evidence-source-paper")).toHaveCount(1);
      const chainCall = requestBodies.filter((entry) => entry.path === "/api/memory/query/chain").at(-1);
      expect(chainCall?.body).toMatchObject({ kind: "viewSourcePaper", node_id: evidenceCross, session_id: base.session2 });
      await win.keyboard.press("Escape");

      // Claim and graph nodes are queryable through the API.
      const evidenceHits = await queryMemory(client, ["Evidence"], base.session1);
      expect(evidenceHits.hits.map((hit) => hit.id)).toEqual(expect.arrayContaining([evidencePdf, evidencePaper]));
      const claims = await queryMemory(client, ["Claim"], base.session1);
      expect(claims.hits.map((hit) => hit.id)).toContain(claim.claimId);
      const files = await queryMemory(client, ["SourceFile"], base.session1);
      expect(files.hits.length).toBeGreaterThanOrEqual(1);

      // Window reload keeps resolution.
      await win.reload({ waitUntil: "domcontentloaded" });
      await expect(win.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
      await selectSessionWin(win, "证据会话S1");
      await openReport(win, "report.md", "甲烷转化率提升见");
      await reportChip(win, "evidence1").click();
      await expect(card.locator(".evidence-title")).toHaveText("在 350 °C 下，甲烷转化率提升至 92%。");
      await win.keyboard.press("Escape");

      // Cold restart resolves the same graph nodes.
      await client.close();
      client = await relaunchClient(client, { dataDir, portEpoch: epoch, userDataDir });
      await waitForMemoryHealthy(client, info);
      win = await openLocaleWindow(client);
      await selectSessionWin(win, "证据会话S1");
      await openReport(win, "report.md", "甲烷转化率提升见");
      await reportChip(win, "evidence1").click();
      await expect(win.locator(".memory-dialog .evidence-title")).toHaveText("在 350 °C 下，甲烷转化率提升至 92%。");
      await win.keyboard.press("Escape");
      await reportChip(win, "evidence4").click();
      await expect(win.locator(".memory-dialog .evidence-title")).toHaveText("来自上一会话的证据内容。");
      await win.keyboard.press("Escape");
    } finally {
      try { await client?.close(); } catch { /* primary failure */ }
      await stub.stop().catch(() => undefined);
      removeWorkRoot(workRoot);
    }
  });

  /**
   * E2E-META
   * Purpose: Verify installed-client memory Evidence boundaries: API validation, disabled switch, truncated/unlocated/missing states, long/malformed records and failing SourceFile previews (E2E-M07-WIN-07).
   * Steps:
   *   1. Seed a Session and report references; launch the client, wait for memory-graph and persist long-chain Evidence, Claim, SourceFile and DbRecord nodes through the sidecar.
   *   2. Probe memory API validation/delete/disabled boundaries and no-store headers directly.
   *   3. Drive truncated, shared-DbRecord miss, explicit-session miss, malformed and long records through the UI with injected truncated/malformed responses.
   *   4. Verify a solo chain, missing/failing SourceFile previews and other source cards, then restore routes/settings and reopen normally.
   * Environment: Installed NSIS client + HyperBot + bundled local memory-graph sidecar; isolated userData/dataDir.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local API token and default sidecar loopback token only.
   * CostSideEffects: temporary userData/dataDir removed in finally.
   */
  test("[windows-amd64] E2E-M07-WIN-07 installed memory boundaries distinguish unlocated, missing and disabled states", async ({}, info) => {
    requireInstalledWindows(info);
    test.setTimeout(600_000);
    const { workRoot, userDataDir, dataDir } = winWorkRoot("m07-win-07-");
    const epoch = M07_WIN_EPOCHS[1];
    const stub = await createStub({ replyText: "M07_WIN_07_OK" });
    let client: PackagedClientHandle | undefined;
    try {
      const base = runStoreScript<{ projectId: string; sessionId: string }>(dataDir, `
        const project = await store.createProject("M07 WIN-07 boundaries");
        const sid = (await store.createSession(project.id, "边界证据会话", {}, {}, { allowUnconfiguredModel: true })).id;
        await store.appendMessage(sid, "user", "查看证据边界");
        await store.appendMessage(sid, "assistant", "边界结果。");
        return { projectId: project.id, sessionId: sid };
      `);
      let launched = await launchConfiguredClient({ userDataDir, dataDir, portEpoch: epoch, stub, info });
      client = launched.client;
      await waitForMemoryHealthy(client, info);
      let originalSettings = await readMemorySettings(client);
      const origin = sidecarOrigin(epoch);
      await seedPaper(origin, info, base.sessionId);
      await seedDbRecord(origin, info, base.sessionId, { identifier: "P38398" });
      const longTitle = `长标题${"甲".repeat(160)}`;
      const evidenceLong = await sidecarSeedEvidence(origin, info, {
        confidence: "HIGH", content: longTitle, evidence_type: "measurement", locator: "图 1",
        session_id: base.sessionId, source_paper_link: PAPER_LINK, strength: "STRONG",
      });
      const evidenceLongContent = await sidecarSeedEvidence(origin, info, {
        confidence: "HIGH", content: `长正文${"正文".repeat(1500)}`, evidence_type: "QUOTE", locator: "表 2",
        session_id: base.sessionId, source_paper_link: PAPER_LINK, strength: "MODERATE",
      });
      const evidenceNormal = await sidecarSeedEvidence(origin, info, {
        confidence: "HIGH", content: "正常证据内容。", evidence_type: "measurement", locator: "摘要",
        session_id: base.sessionId, source_paper_link: PAPER_LINK, strength: "MODERATE",
      });
      const fileId = `source_file:session:${base.sessionId}:paper.pdf`;
      await sidecarUploadFile(origin, info, {
        fileId, mediaType: "application/pdf", name: "paper.pdf", path: "paper.pdf", sessionId: base.sessionId,
      });
      const evidenceFiles = await sidecarSeedEvidence(origin, info, {
        confidence: "MEDIUM", content: "文件来源证据", evidence_type: "observation", locator: "摘要",
        session_id: base.sessionId, source_file_id: fileId, strength: "MODERATE",
      });
      const claim = await seedClaim(origin, info, base.sessionId, {
        cites_evidence_aliases: { ev1: evidenceNormal },
      });

      await client.close();
      client = undefined;
      const references = [
        { id: evidenceNormal, kind: "evidence", label: "e1" },
        { id: evidenceLong, kind: "evidence", label: "e2" },
        { id: evidenceLongContent, kind: "evidence", label: "e3" },
        { id: "absent-evidence", kind: "evidence", label: "e4", sessionId: base.sessionId },
        { id: "e-malformed", kind: "evidence", label: "e5" },
        { id: evidenceFiles, kind: "evidence", label: "e6" },
        { id: "x", kind: "unknown", label: "x1" },
        { id: "P38398", kind: "dbrecord", label: "db1" },
      ];
      const body = `# 报告\n\n边界内容见 ${references.map((ref) => `[${ref.label}]`).join(" ")}。\n`;
      seedReportArtifact(dataDir, base.sessionId, "report.md", body, references);

      client = await relaunchClient(client, { dataDir, portEpoch: epoch, userDataDir });
      await waitForMemoryHealthy(client, info);
      originalSettings = await readMemorySettings(client);
      const win = await openLocaleWindow(client);

      // API boundary validation and delete rules.
      const emptyTypes = await apiResponse(client, "/api/memory/query/by-node-type", { body: {} });
      expect(emptyTypes.status).toBe(400);
      const emptyTypesList = await apiResponse(client, "/api/memory/query/by-node-type", { body: { node_types: [] } });
      expect(emptyTypesList.status).toBe(400);
      const emptyChain = await apiResponse(client, "/api/memory/query/chain", { body: { kind: "viewSourcePaper", node_id: "" } });
      expect(emptyChain.status).toBe(400);
      const emptyDelete = await apiResponse(client, "/api/memory/delete/node", { body: { node_id: "", node_type: "Evidence" } });
      expect(emptyDelete.status).toBe(400);
      const emptySessionDelete = await apiResponse(client, "/api/memory/delete/node", {
        body: { node_id: evidenceNormal, node_type: "Evidence", session_id: "" },
      });
      expect(emptySessionDelete.status).toBe(400);
      const claimDelete = await apiResponse(client, "/api/memory/delete/node", {
        body: { node_id: claim.claimId, node_type: "Claim", session_id: base.sessionId },
      });
      expect(claimDelete.status).toBe(400);
      expect((claimDelete.json as { code?: string }).code).toBe("node_type_not_deletable");
      const unknownDelete = await apiResponse(client, "/api/memory/delete/node", {
        body: { node_id: "no-such-evidence", node_type: "Evidence", session_id: base.sessionId },
      });
      expect(unknownDelete.status).toBe(404);
      expect((unknownDelete.json as { code?: string }).code).toBe("node_not_found");
      const normalQuery = await apiResponse(client, "/api/memory/query/by-node-type", {
        body: { node_types: ["Evidence"], session_id: base.sessionId },
      });
      expect(normalQuery.status).toBe(200);
      expect(normalQuery.headers.get("cache-control")).toBe("no-store");
      expect((normalQuery.json as { truncated?: boolean }).truncated).toBe(false);
      await putMemorySettings(client, { enabled: false });
      const disabledRead = await apiResponse(client, "/api/memory/query/by-node-type", {
        body: { node_types: ["Evidence"], session_id: base.sessionId },
      });
      expect(disabledRead.status).toBe(200);
      expect((disabledRead.json as { reason?: string }).reason).toBe("memory_graph_disabled");
      const disabledDelete = await apiResponse(client, "/api/memory/delete/node", {
        body: { node_id: evidenceNormal, node_type: "Evidence", session_id: base.sessionId },
      });
      expect(disabledDelete.status).toBe(409);
      expect((disabledDelete.json as { code?: string }).code).toBe("memory_graph_disabled");
      await putMemorySettings(client, { backend: "local", enabled: true });

      await selectSessionWin(win, "边界证据会话");
      await openReport(win, "report.md", "边界内容见");
      const card = win.locator(".memory-dialog");
      const chip = (alias: string) => win.locator(".workspace-panel .graph-chip").filter({ hasText: alias }).first();
      let mode: "normal" | "truncated" | "dbmiss" | "malformed" = "normal";
      let chainMode: "normal" | "solo" | "files" = "normal";
      const requestBodies: Array<Record<string, unknown>> = [];
      win.on("request", (request) => {
        if (request.method() !== "POST") return;
        const path = new URL(request.url()).pathname;
        if (path !== "/api/memory/query/by-node-type" && path !== "/api/memory/query/chain") return;
        try { requestBodies.push({ ...(JSON.parse(request.postData() ?? "{}") as Record<string, unknown>), __path: path }); } catch { /* ignore */ }
      });
      const byNodePattern = /\/api\/memory\/query\/by-node-type$/u;
      const chainPattern = /\/api\/memory\/query\/chain$/u;
      await win.route(byNodePattern, async (route) => {
        const body = JSON.parse(route.request().postData() ?? "{}") as { node_types?: string[] };
        const label = body.node_types?.[0];
        if (mode === "truncated" && label === "Evidence") {
          await route.fulfill({
            contentType: "application/json",
            body: JSON.stringify({ edges: [], hits: [], nodes: [], total: 0, truncated: true }),
            status: 200,
          });
          return;
        }
        if (mode === "dbmiss" && label === "DbRecord") {
          await route.fulfill({
            contentType: "application/json",
            body: JSON.stringify({ edges: [], hits: [], nodes: [], total: 0, truncated: false }),
            status: 200,
          });
          return;
        }
        if (mode === "malformed" && label === "Evidence") {
          await route.fulfill({
            contentType: "application/json",
            body: JSON.stringify({
              hits: [{
                excerpt: "畸形记录", extra: { content: 123, evidence_type: null, source_excerpt: { a: 1 } },
                id: "e-malformed", label: "Evidence", sessionId: base.sessionId,
              }],
              total: 1, truncated: false,
            }),
            status: 200,
          });
          return;
        }
        await route.continue();
      });
      await win.route(chainPattern, async (route) => {
        const body = JSON.parse(route.request().postData() ?? "{}") as { node_id?: string };
        if (chainMode === "solo") {
          await route.fulfill({
            contentType: "application/json",
            body: JSON.stringify({
              edges: [], nodes: [{ excerpt: "正常证据内容。", id: evidenceNormal, label: "Evidence", sessionId: base.sessionId }],
              total: 1, truncated: false,
            }),
            status: 200,
          });
          return;
        }
        if (chainMode === "files") {
          await route.fulfill({
            contentType: "application/json",
            body: JSON.stringify({
              edges: [],
              nodes: [
                { id: evidenceFiles, label: "Evidence", extra: { content: "文件来源证据" }, sessionId: base.sessionId },
                { id: "sf-missing", label: "SourceFile", extra: { name: "missing.csv" }, sessionId: base.sessionId },
                { id: "sf-broken", label: "SourceFile", extra: { name: "broken.csv", path: "broken.csv" }, sessionId: base.sessionId },
                { id: "paper-ok", label: "Paper", extra: { title: "仍然可读的来源文献", link: "https://example.org/p" } },
              ],
              total: 4, truncated: false,
            }),
            status: 200,
          });
          return;
        }
        void body;
        await route.continue();
      });
      const filePattern = /\/api\/sessions\/[^/]+\/file(?:\?|$)/u;
      await win.route(filePattern, async (route) => {
        const url = new URL(route.request().url());
        if (route.request().method() === "GET" && url.pathname.endsWith("/file") && url.searchParams.get("path") === "broken.csv") {
          await route.fulfill({ contentType: "application/json", body: JSON.stringify({ error: "broken read failed" }), status: 500 });
          return;
        }
        await route.continue();
      });
      const closeCard = async () => {
        await win.keyboard.press("Escape");
        await expect(card).toHaveCount(0);
      };

      // Truncated scoped and widened Evidence pages are unlocated, not missing.
      mode = "truncated";
      const beforeTruncated = requestBodies.length;
      await chip("e1").click();
      await expect(card.locator(".memory-state")).toContainText("暂时无法定位这条记忆");
      await expect(card.locator(".memory-state")).toContainText("也不判定它不存在");
      await expect(card.locator(".evidence-content-text")).toHaveCount(0);
      const truncatedReads = requestBodies.slice(beforeTruncated)
        .filter((entry) => entry.__path === "/api/memory/query/by-node-type" && entry.session_id === base.sessionId && (entry.node_types as string[])?.includes("Evidence"));
      expect(truncatedReads.length).toBeGreaterThanOrEqual(1);
      await closeCard();
      mode = "normal";

      // Shared DbRecord without Session is not widened: one scoped read only.
      mode = "dbmiss";
      const beforeDb = requestBodies.length;
      await chip("db1").click();
      await expect(card.locator(".memory-state")).toContainText("暂时无法定位这条记忆");
      const dbReads = requestBodies.slice(beforeDb)
        .filter((entry) => entry.__path === "/api/memory/query/by-node-type" && (entry.node_types as string[])?.[0] === "DbRecord");
      // S-09: invariant — DbRecord without a Session must never widen; every
      // read that happened was scoped to the report's Session.
      expect(dbReads.length).toBeGreaterThanOrEqual(1);
      expect(dbReads.every((entry) => entry.session_id === base.sessionId)).toBe(true);
      expect(dbReads.some((entry) => entry.session_id === undefined)).toBe(false);
      await closeCard();
      mode = "normal";

      // Explicit-session miss is missing and issues one scoped read early.
      const beforeExplicit = requestBodies.length;
      await chip("e4").click();
      await expect(card.locator(".memory-state")).toContainText("没有找到这条记忆");
      const explicitReads = requestBodies.slice(beforeExplicit)
        .filter((entry) => entry.__path === "/api/memory/query/by-node-type" && (entry.node_types as string[])?.[0] === "Evidence");
      expect(explicitReads.length).toBeGreaterThanOrEqual(1);
      expect(explicitReads.every((entry) => entry.session_id === base.sessionId)).toBe(true);
      await closeCard();

      // Malformed extra renders raw values as text without crashing.
      mode = "malformed";
      await chip("e5").click();
      await expect(card.locator(".evidence-title")).toHaveText("畸形记录");
      await expect(card.locator(".evidence-content-text")).toHaveText(["123", '{"a":1}']);
      await expect(card.locator(".evidence-meta-prop").filter({ hasText: "证据类型" })).toHaveCount(0);
      await closeCard();
      mode = "normal";

      // Long title truncates the confirmation at 137 chars; long content scrolls.
      await chip("e2").click();
      await expect(card.locator(".evidence-title")).toHaveText(longTitle);
      await card.getByRole("button", { name: "删除这条记忆" }).click();
      const confirmation = win.locator(".modal-panel").filter({ hasText: "删除这条记忆？" });
      await expect(confirmation).toContainText(`「${longTitle.slice(0, 137)}…」`);
      await confirmation.locator("button.secondary-button").click();
      await expect(confirmation).toHaveCount(0);
      await closeCard();
      await chip("e3").click();
      expect(await card.locator(".memory-dialog-body").evaluate((element) => element.scrollHeight > element.clientHeight + 50)).toBe(true);
      await closeCard();

      // Unknown kind renders a disabled chip and never opens a card.
      await expect(chip("x1")).toBeDisabled();
      await chip("x1").click({ force: true }).catch(() => undefined);
      await expect(card).toHaveCount(0);

      // Solo chain says no recorded sources and hides the source container.
      chainMode = "solo";
      await chip("e1").click();
      await expect(card.locator(".evidence-title")).toHaveText("正常证据内容。");
      await card.getByRole("button", { name: "溯源" }).click();
      await expect(card.locator(".memory-trace-empty")).toHaveText("没有记录到来源文献、文件或网页。");
      await expect(card.locator(".evidence-source-papers")).toHaveCount(0);
      await closeCard();

      // Missing / failing SourceFile previews stay independent from other cards.
      chainMode = "files";
      await chip("e6").click();
      await expect(card.locator(".evidence-title")).toHaveText("文件来源证据");
      await card.getByRole("button", { name: "溯源" }).click();
      const sourceCards = card.locator(".evidence-source-paper");
      await expect(sourceCards).toHaveCount(3);
      await expect(sourceCards.filter({ hasText: "missing.csv" })).toContainText("找不到文件 missing.csv。");
      await expect(sourceCards.filter({ hasText: "broken.csv" })).toContainText("broken read failed");
      await expect(sourceCards.filter({ hasText: "仍然可读的来源文献" })).toHaveCount(1);
      await closeCard();
      chainMode = "normal";

      // Restore settings/routes and verify a normal card still resolves.
      await win.unroute(byNodePattern);
      await win.unroute(chainPattern);
      await win.unroute(filePattern);
      await putMemorySettings(client, {
        enabled: originalSettings.enabled,
        ...(originalSettings.backend ? { backend: originalSettings.backend } : {}),
      });
      await chip("e1").click();
      await expect(card.locator(".evidence-title")).toHaveText("正常证据内容。");
      await closeCard();
    } finally {
      try { await client?.close(); } catch { /* primary failure */ }
      await stub.stop().catch(() => undefined);
      removeWorkRoot(workRoot);
    }
  });

  /**
   * E2E-META
   * Purpose: Verify installed-client citation-card concurrency: repeated chip clicks, tab switches, double delete and held responses converge to one card and one sidecar deletion (E2E-M07-WIN-08).
   * Steps:
   *   1. Seed a report citing two sidecar Evidence records, a Claim and a SourceFile; launch the client and wait for memory-graph.
   *   2. Hold the first by-node-type read and dispatch repeated chip clicks; verify one dialog and the final record.
   *   3. Hold a provenance chain, switch tabs, click another chip while held and verify old responses never overwrite the last selection.
   *   4. Double-click delete and its confirmation with the delete route held; verify one delete request, then release and verify sidecar state and continued usability.
   * Environment: Installed NSIS client + HyperBot + bundled local memory-graph sidecar; isolated userData/dataDir.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local API token and default sidecar loopback token only.
   * CostSideEffects: temporary userData/dataDir removed in finally.
   */
  test("[windows-amd64] E2E-M07-WIN-08 citation clicks, held responses and double deletes submit once", async ({}, info) => {
    requireInstalledWindows(info);
    test.setTimeout(600_000);
    const { workRoot, userDataDir, dataDir } = winWorkRoot("m07-win-08-");
    const epoch = M07_WIN_EPOCHS[2];
    const stub = await createStub({ replyText: "M07_WIN_08_OK" });
    let client: PackagedClientHandle | undefined;
    try {
      const base = runStoreScript<{ projectId: string; sessionId: string }>(dataDir, `
        const project = await store.createProject("M07 WIN-08 concurrency");
        const sid = (await store.createSession(project.id, "并发证据会话", {}, {}, { allowUnconfiguredModel: true })).id;
        await store.appendMessage(sid, "user", "并发查看");
        await store.appendMessage(sid, "assistant", "并发结果。");
        return { projectId: project.id, sessionId: sid };
      `);
      let launched = await launchConfiguredClient({ userDataDir, dataDir, portEpoch: epoch, stub, info });
      client = launched.client;
      await waitForMemoryHealthy(client, info);
      const origin = sidecarOrigin(epoch);
      await seedPaper(origin, info, base.sessionId);
      const fileId = `source_file:session:${base.sessionId}:paper.pdf`;
      await sidecarUploadFile(origin, info, {
        fileId, mediaType: "application/pdf", name: "paper.pdf", path: "paper.pdf", sessionId: base.sessionId,
      });
      const evidenceA = await sidecarSeedEvidence(origin, info, {
        confidence: "HIGH", content: "证据 A 内容", evidence_type: "measurement", locator: "摘要",
        session_id: base.sessionId, source_paper_link: PAPER_LINK, strength: "MODERATE",
      });
      const evidenceB = await sidecarSeedEvidence(origin, info, {
        confidence: "HIGH", content: "证据 B 内容", evidence_type: "observation", locator: "正文",
        session_id: base.sessionId, source_paper_link: PAPER_LINK, strength: "MODERATE",
      });
      const claim = await seedClaim(origin, info, base.sessionId, { cites_evidence_aliases: { ev1: evidenceA } });

      await client.close();
      client = undefined;
      const references = [
        { id: evidenceA, kind: "evidence", label: "evidence1" },
        { id: evidenceB, kind: "evidence", label: "evidence2" },
        { id: claim.claimId, kind: "claim", label: "claim1" },
        { id: fileId, kind: "sourcefile", label: "sourcefile1" },
      ];
      seedReportArtifact(dataDir, base.sessionId, "report.md", `# 报告\n\n并发见 [evidence1] [evidence2]。\n`, references);

      client = await relaunchClient(client, { dataDir, portEpoch: epoch, userDataDir });
      await waitForMemoryHealthy(client, info);
      const win = await openLocaleWindow(client);
      await selectSessionWin(win, "并发证据会话");
      await openReport(win, "report.md", "并发见");
      const card = win.locator(".memory-dialog");
      const chip = (alias: string) => win.locator(".workspace-panel .graph-chip").filter({ hasText: alias }).first();

      let holdNextRead = true;
      let readGateEntered = deferred();
      let readGateRelease = deferred();
      let readHits = 0;
      const byNodePattern = /\/api\/memory\/query\/by-node-type$/u;
      await win.route(byNodePattern, async (route) => {
        readHits += 1;
        if (holdNextRead) {
          holdNextRead = false;
          readGateEntered.resolve();
          await readGateRelease.promise;
        }
        await route.continue();
      });
      let chainHits = 0;
      let chainHeld = false;
      let chainGateEntered = deferred();
      let chainGateRelease = deferred();
      const chainPattern = /\/api\/memory\/query\/chain$/u;
      await win.route(chainPattern, async (route) => {
        chainHits += 1;
        if (!chainHeld) {
          chainHeld = true;
          chainGateEntered.resolve();
          await chainGateRelease.promise;
        }
        await route.continue();
      });
      let deleteHits = 0;
      let deleteGateEntered = deferred();
      let deleteGateRelease = deferred();
      let holdDelete = false;
      const deletePattern = /\/api\/memory\/delete\/node$/u;
      await win.route(deletePattern, async (route) => {
        deleteHits += 1;
        if (holdDelete) {
          holdDelete = false;
          deleteGateEntered.resolve();
          await deleteGateRelease.promise;
        }
        await route.continue();
      });

      // 1) Rapid repeated chip clicks with the first read held -> one dialog.
      for (let index = 0; index < 3; index += 1) await chip("evidence1").dispatchEvent("click");
      await readGateEntered.promise;
      await expect(card).toHaveCount(1);
      readGateRelease.resolve();
      await expect(card.locator(".evidence-title")).toHaveText("证据 A 内容");
      await expect(card.locator(".evidence-content-text")).toHaveText("证据 A 内容");
      expect(readHits).toBeGreaterThanOrEqual(1);

      // 2) Provenance held: switch preview/provenance and close/reopen.
      await card.getByRole("button", { name: "溯源" }).click();
      await chainGateEntered.promise;
      await card.getByRole("button", { name: "预览" }).click();
      await expect(card.locator(".evidence-content-text")).toHaveText("证据 A 内容");
      await card.getByRole("button", { name: "溯源" }).click();
      chainGateRelease.resolve();
      await expect(card.locator(".evidence-source-paper").first()).toBeVisible({ timeout: 30_000 });
      expect(chainHits).toBeGreaterThanOrEqual(1);
      await win.keyboard.press("Escape");
      await expect(card).toHaveCount(0);
      await chip("evidence1").click();
      await expect(card.locator(".evidence-title")).toHaveText("证据 A 内容");
      await win.keyboard.press("Escape");
      await expect(card).toHaveCount(0);

      // 3) Quickly click two different chips with the first read held: the last
      // click wins and the old response does not reopen/overwrite it.
      holdNextRead = true;
      readGateEntered = deferred();
      readGateRelease = deferred();
      await chip("evidence1").click();
      await readGateEntered.promise;
      await chip("evidence2").dispatchEvent("click");
      await expect(card.locator(".evidence-title")).toHaveText("证据 B 内容", { timeout: 30_000 });
      readGateRelease.resolve();
      await expect(card.locator(".evidence-title")).toHaveText("证据 B 内容");
      await expect(card).toHaveCount(1);
      await win.keyboard.press("Escape");
      await expect(card).toHaveCount(0);

      // 4) Double-click delete and double-click confirm while delete is held:
      // only one delete request reaches the sidecar.
      await chip("evidence1").click();
      await expect(card.locator(".evidence-title")).toHaveText("证据 A 内容");
      const remove = card.getByRole("button", { name: "删除这条记忆" });
      await remove.click();
      const confirm = win.locator(".modal-panel").filter({ hasText: "删除这条记忆？" });
      await expect(confirm).toBeVisible();
      holdDelete = true;
      deleteGateEntered = deferred();
      deleteGateRelease = deferred();
      const accept = confirm.getByRole("button", { name: "删除", exact: true });
      await accept.dblclick().catch(() => undefined);
      await deleteGateEntered.promise;
      // While delete is held, switching the card tab neither crashes nor starts
      // another delete.
      if (await card.getByRole("button", { name: "溯源" }).isVisible().catch(() => false)) {
        await card.getByRole("button", { name: "溯源" }).click({ force: true }).catch(() => undefined);
      }
      await new Promise((done) => setTimeout(done, 250));
      expect(deleteHits).toBe(1);
      deleteGateRelease.resolve();
      await expect(card).toHaveCount(0, { timeout: 30_000 });
      await expect(card).toHaveCount(0);
      const afterDelete = await queryMemory(client, ["Evidence"], base.sessionId);
      expect(afterDelete.hits.map((hit) => hit.id)).not.toContain(evidenceA);
      expect(afterDelete.hits.map((hit) => hit.id)).toContain(evidenceB);
      const claimsAfter = await queryMemory(client, ["Claim"], base.sessionId);
      expect(claimsAfter.hits.map((hit) => hit.id)).toContain(claim.claimId);

      // Sidecar and UI stay usable after the held delete.
      await chip("evidence2").click();
      await expect(card.locator(".evidence-title")).toHaveText("证据 B 内容");
      await win.keyboard.press("Escape");
      await win.unroute(byNodePattern);
      await win.unroute(chainPattern);
      await win.unroute(deletePattern);
    } finally {
      try { await client?.close(); } catch { /* primary failure */ }
      await stub.stop().catch(() => undefined);
      removeWorkRoot(workRoot);
    }
  });

  /**
   * E2E-META
   * Purpose: Verify installed-client memory failure recovery: delete error codes keep the card and record, SourceFile preview failures stay independent, chain failures retry and the disabled switch is honored (E2E-M07-WIN-09).
   * Steps:
   *   1. Seed a report citing sidecar Evidence/SourceFile/Paper nodes; launch the client and wait for memory-graph.
   *   2. Inject each delete failure (400/404/409/502 auth/502 unreachable/500) and verify the card stays on the record with error copy and a usable retry, then restore and delete successfully.
   *   3. Move/fail the SourceFile preview and verify other source cards still render and recover.
   *   4. Inject chain failure/unauthorized/unreachable/query-limit reasons, verify copy and retry/settings actions; disable memory and verify the card copy without delete.
   * Environment: Installed NSIS client + HyperBot + bundled local memory-graph sidecar; isolated userData/dataDir.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local API token and default sidecar loopback token only.
   * CostSideEffects: temporary userData/dataDir and restored workspace file removed in finally.
   */
  test("[windows-amd64] E2E-M07-WIN-09 memory delete, SourceFile and chain failures recover in place", async ({}, info) => {
    requireInstalledWindows(info);
    test.setTimeout(600_000);
    const { workRoot, userDataDir, dataDir } = winWorkRoot("m07-win-09-");
    const epoch = M07_WIN_EPOCHS[3];
    const stub = await createStub({ replyText: "M07_WIN_09_OK" });
    let client: PackagedClientHandle | undefined;
    try {
      const base = runStoreScript<{ projectId: string; sessionId: string }>(dataDir, `
        const project = await store.createProject("M07 WIN-09 failures");
        const sid = (await store.createSession(project.id, "失败恢复会话", {}, {}, { allowUnconfiguredModel: true })).id;
        await store.appendMessage(sid, "user", "查看失败");
        await store.appendMessage(sid, "assistant", "失败结果。");
        return { projectId: project.id, sessionId: sid };
      `);
      writeWorkspace(dataDir, base.projectId, base.sessionId, { "paper.pdf": Buffer.from("%PDF-1.4\n%%EOF\n", "utf8") });
      let launched = await launchConfiguredClient({ userDataDir, dataDir, portEpoch: epoch, stub, info });
      client = launched.client;
      await waitForMemoryHealthy(client, info);
      let originalSettings = await readMemorySettings(client);
      const origin = sidecarOrigin(epoch);
      await seedPaper(origin, info, base.sessionId);
      const fileId = `source_file:session:${base.sessionId}:paper.pdf`;
      await sidecarUploadFile(origin, info, {
        fileId, mediaType: "application/pdf", name: "paper.pdf", path: "paper.pdf", sessionId: base.sessionId,
      });
      const evidenceA = await sidecarSeedEvidence(origin, info, {
        confidence: "HIGH", content: "证据 A 内容", evidence_type: "measurement", locator: "摘要",
        session_id: base.sessionId, source_paper_link: PAPER_LINK, strength: "MODERATE",
      });
      const evidenceB = await sidecarSeedEvidence(origin, info, {
        confidence: "HIGH", content: "证据 B 内容", evidence_type: "observation", locator: "正文",
        session_id: base.sessionId, source_paper_link: PAPER_LINK, strength: "MODERATE",
      });
      const evidenceFiles = await sidecarSeedEvidence(origin, info, {
        confidence: "MEDIUM", content: "文件来源证据", evidence_type: "observation", locator: "摘要",
        session_id: base.sessionId, source_file_id: fileId, strength: "MODERATE",
      });
      const claim = await seedClaim(origin, info, base.sessionId, { cites_evidence_aliases: { ev1: evidenceA } });

      await client.close();
      client = undefined;
      const references = [
        { id: evidenceA, kind: "evidence", label: "evidence1" },
        { id: evidenceB, kind: "evidence", label: "evidence2" },
        { id: evidenceFiles, kind: "evidence", label: "evidence3" },
        { id: claim.claimId, kind: "claim", label: "claim1" },
        { id: fileId, kind: "sourcefile", label: "sourcefile1" },
      ];
      seedReportArtifact(dataDir, base.sessionId, "report.md", `# 报告\n\n失败见 [evidence1] [evidence2] [evidence3]。\n`, references);

      client = await relaunchClient(client, { dataDir, portEpoch: epoch, userDataDir });
      await waitForMemoryHealthy(client, info);
      originalSettings = await readMemorySettings(client);
      const win = await openLocaleWindow(client);
      await selectSessionWin(win, "失败恢复会话");
      await openReport(win, "report.md", "失败见");
      const card = win.locator(".memory-dialog");
      const chip = (alias: string) => win.locator(".workspace-panel .graph-chip").filter({ hasText: alias }).first();
      const closeCard = async () => {
        await win.keyboard.press("Escape");
        await expect(card).toHaveCount(0);
      };

      // Delete failures: each keeps the card on the record and leaves it usable.
      let deleteMode: "pass" | "fail" = "fail";
      let deleteFailure: { code?: string; error: string; status: number } = { error: "failed", status: 500 };
      const deletePattern = /\/api\/memory\/delete\/node$/u;
      await win.route(deletePattern, async (route) => {
        if (deleteMode === "pass") {
          await route.continue();
          return;
        }
        await route.fulfill({
          contentType: "application/json",
          body: JSON.stringify({ ...(deleteFailure.code ? { code: deleteFailure.code } : {}), error: deleteFailure.error }),
          status: deleteFailure.status,
        });
      });
      await chip("evidence1").click();
      await expect(card.locator(".evidence-title")).toHaveText("证据 A 内容");
      const failures = [
        { code: "node_type_not_deletable", error: "Memory node type is not deletable", status: 400 },
        { code: "node_not_found", error: "Memory node not found", status: 404 },
        { code: "memory_graph_disabled", error: "Scientific memory is not enabled", status: 409 },
        { code: "memory_graph_unauthorized", error: "memory graph rejected the internal token", status: 502 },
        { code: "memory_graph_unreachable", error: "memory graph unreachable", status: 502 },
        { error: "delete gateway failed", status: 500 },
      ];
      for (const failure of failures) {
        deleteFailure = failure;
        await submitDeleteThroughUi(win, card);
        await expect(card.locator(".memory-delete-error")).toBeVisible();
        await expect(card.locator(".memory-delete-error")).toContainText("删除失败。");
        if (failure.code === "memory_graph_unauthorized") {
          await expect(card.locator(".memory-delete-error")).toContainText("拒绝了本机 API 使用的内部令牌");
        } else if (failure.error !== "") {
          await expect(card.locator(".memory-delete-error")).toContainText(failure.error);
        }
        const deleteButton = card.getByRole("button", { name: "删除这条记忆" });
        await expect(deleteButton).toBeEnabled();
        await expect(card.locator(".memory-delete-button")).not.toContainText("正在删除");
        const stillThere = await queryMemory(client, ["Evidence"], base.sessionId);
        expect(stillThere.hits.map((hit) => hit.id)).toContain(evidenceA);
      }
      deleteMode = "pass";
      await submitDeleteThroughUi(win, card);
      await expect(card).toHaveCount(0, { timeout: 30_000 });
      const afterDelete = await queryMemory(client, ["Evidence"], base.sessionId);
      expect(afterDelete.hits.map((hit) => hit.id)).not.toContain(evidenceA);
      expect(afterDelete.hits.map((hit) => hit.id)).toContain(evidenceB);

      // SourceFile preview failures: route 500 and a moved file; other cards stay.
      let fileFail = true;
      const filePattern = /\/api\/sessions\/[^/]+\/file(?:\?|$)/u;
      await win.route(filePattern, async (route) => {
        if (fileFail) {
          fileFail = false;
          await route.fulfill({ contentType: "application/json", body: JSON.stringify({ error: "file preview failed" }), status: 500 });
          return;
        }
        await route.continue();
      });
      let chainMode: "normal" | "files" = "files";
      const chainPattern = /\/api\/memory\/query\/chain$/u;
      await win.route(chainPattern, async (route) => {
        if (chainMode === "files") {
          await route.fulfill({
            contentType: "application/json",
            body: JSON.stringify({
              edges: [],
              nodes: [
                { id: evidenceFiles, label: "Evidence", extra: { content: "文件来源证据" }, sessionId: base.sessionId },
                { id: fileId, label: "SourceFile", extra: { name: "paper.pdf", path: "paper.pdf" }, sessionId: base.sessionId },
                { id: "paper-ok", label: "Paper", extra: { title: "仍然可读的来源文献", link: "https://example.org/p" } },
              ],
              total: 3, truncated: false,
            }),
            status: 200,
          });
          return;
        }
        await route.continue();
      });
      await chip("evidence3").click();
      await expect(card.locator(".evidence-title")).toHaveText("文件来源证据");
      await card.getByRole("button", { name: "溯源" }).click();
      const sourceCards = card.locator(".evidence-source-paper");
      await expect(sourceCards).toHaveCount(2);
      await expect(sourceCards.filter({ hasText: "paper.pdf" })).toContainText("file preview failed");
      await expect(sourceCards.filter({ hasText: "仍然可读的来源文献" })).toHaveCount(1);
      // Restore the route, switch tabs to recover the preview.
      await card.getByRole("button", { name: "预览" }).click();
      await card.getByRole("button", { name: "溯源" }).click();
      await expect(sourceCards.filter({ hasText: "paper.pdf" }).locator("iframe.evidence-source-frame")).toHaveAttribute("title", "paper.pdf");
      await closeCard();
      // Moving the physical PDF shows a failure while the Paper card renders.
      const workspacePdf = join(workspacePathOf(dataDir, base.projectId, base.sessionId), "paper.pdf");
      const movedPdf = `${workspacePdf}.moved`;
      await win.unroute(filePattern);
      if (existsSync(workspacePdf)) renameSync(workspacePdf, movedPdf);
      await chip("evidence3").click();
      await card.getByRole("button", { name: "溯源" }).click();
      await expect(sourceCards.filter({ hasText: "paper.pdf" }).locator(".memory-trace-empty")).toBeVisible({ timeout: 30_000 });
      await expect(sourceCards.filter({ hasText: "仍然可读的来源文献" })).toHaveCount(1);
      await closeCard();
      if (existsSync(movedPdf)) renameSync(movedPdf, workspacePdf);

      // Chain failures: 500 retry; unreachable/query-limit retry; unauthorized settings.
      let chainFailure: "pass" | "500" | "unreachable" | "unauthorized" | "query_limit" = "pass";
      await win.unroute(chainPattern);
      await win.route(chainPattern, async (route) => {
        if (chainFailure === "500") {
          await route.fulfill({ contentType: "application/json", body: JSON.stringify({ error: "chain gateway failed" }), status: 500 });
          return;
        }
        if (chainFailure === "unreachable" || chainFailure === "unauthorized" || chainFailure === "query_limit") {
          await route.fulfill({
            contentType: "application/json",
            body: JSON.stringify({
              edges: [], nodes: [], reason: `memory_graph_${chainFailure}`, total: 0, truncated: false,
            }),
            status: 200,
          });
          return;
        }
        await route.continue();
      });
      await chip("evidence2").click();
      await expect(card.locator(".evidence-title")).toHaveText("证据 B 内容");
      await card.getByRole("button", { name: "溯源" }).click();
      chainFailure = "500";
      await card.getByRole("button", { name: "溯源" }).click();
      // Trigger a fresh chain request by reopening the tab.
      await card.getByRole("button", { name: "预览" }).click();
      await card.getByRole("button", { name: "溯源" }).click();
      await expect(card.locator(".memory-state")).toContainText("溯源没有读出来。");
      chainFailure = "pass";
      await card.locator(".memory-state").getByRole("button", { name: "重试" }).click();
      await expect(card.locator(".evidence-source-paper").first()).toBeVisible({ timeout: 30_000 });

      for (const [failure, title, action] of [
        ["unreachable", "暂时读不到科学记忆", "重试"],
        ["query_limit", "暂时读不到科学记忆", "重试"],
        ["unauthorized", "记忆服务拒绝了访问凭据", "打开科学记忆设置"],
      ] as const) {
        await card.getByRole("button", { name: "预览" }).click();
        chainFailure = failure;
        await card.getByRole("button", { name: "溯源" }).click();
        await expect(card.locator(".memory-state")).toContainText(title);
        await expect(card.locator(".memory-state").getByRole("button", { name: action })).toBeVisible();
        if (failure === "unauthorized") {
          await expect(card.locator(".memory-state")).toContainText("拒绝了本机 API 使用的内部令牌");
        }
      }
      // Retry from unreachable state recovers.
      await card.getByRole("button", { name: "预览" }).click();
      chainFailure = "unreachable";
      await card.getByRole("button", { name: "溯源" }).click();
      await expect(card.locator(".memory-state")).toContainText("暂时读不到科学记忆");
      chainFailure = "pass";
      await card.locator(".memory-state").getByRole("button", { name: "重试" }).click();
      await expect(card.locator(".evidence-source-paper").first()).toBeVisible({ timeout: 30_000 });
      await closeCard();

      // Memory switch off: card says disabled, no delete button; restore.
      await putMemorySettings(client, { enabled: false });
      await chip("evidence2").click();
      await expect(card.locator(".memory-state")).toContainText("科学记忆没有开启");
      await expect(card.getByRole("button", { name: "删除这条记忆" })).toHaveCount(0);
      await closeCard();
      await putMemorySettings(client, { enabled: true, backend: "local" });
      await chip("evidence2").click();
      await expect(card.locator(".evidence-title")).toHaveText("证据 B 内容");
      await closeCard();
      await win.unroute(deletePattern);
      await win.unroute(chainPattern);
      await putMemorySettings(client, {
        enabled: originalSettings.enabled,
        ...(originalSettings.backend ? { backend: originalSettings.backend } : {}),
      });
    } finally {
      try { await client?.close(); } catch { /* primary failure */ }
      await stub.stop().catch(() => undefined);
      removeWorkRoot(workRoot);
    }
  });

  /**
   * E2E-META
   * Purpose: Verify installed-client memory authorization: cross-session scope rules, malicious URLs/HTML rendering, delete scope/type checks, 401s and token-free 502 errors (E2E-M07-WIN-10).
   * Steps:
   *   1. Seed two Projects with S1/S2 and S3; launch the client, wait for memory-graph and persist Paper/SourceFile/DbRecord/Evidence/Claim nodes in S1 and shared Evidence in S2.
   *   2. Add a report in S2 citing shared and explicit-session records; verify scoped→unscoped resolution, DbRecord not widened, explicit miss not widened and truncated explicit miss unlocated.
   *   3. Inject malicious provider links/HTML in a provenance chain and verify only https links render, HTML is text and no script executes.
   *   4. Probe delete scope/type, 401 unauthorized routes and 502 error copy without sidecar token leaks; restore settings and confirm normal use.
   * Environment: Installed NSIS client + HyperBot + bundled local memory-graph sidecar; isolated userData/dataDir.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local API token and default sidecar loopback token only.
   * CostSideEffects: temporary userData/dataDir removed in finally.
   */
  test("[windows-amd64] E2E-M07-WIN-10 cross-session scope, hostile links and delete permissions stay strict", async ({}, info) => {
    requireInstalledWindows(info);
    test.setTimeout(600_000);
    const { workRoot, userDataDir, dataDir } = winWorkRoot("m07-win-10-");
    const epoch = M07_WIN_EPOCHS[0];
    const stub = await createStub({ replyText: "M07_WIN_10_OK" });
    let client: PackagedClientHandle | undefined;
    try {
      const base = runStoreScript<{ projectP1: string; projectP2: string; sessionS1: string; sessionS2: string; sessionS3: string }>(dataDir, `
        const p1 = await store.createProject("M07 WIN-10 P1");
        const p2 = await store.createProject("M07 WIN-10 P2");
        const s1 = (await store.createSession(p1.id, "权限证据S1", {}, {}, { allowUnconfiguredModel: true })).id;
        const s2 = (await store.createSession(p1.id, "权限证据S2", {}, {}, { allowUnconfiguredModel: true })).id;
        const s3 = (await store.createSession(p2.id, "权限证据S3", {}, {}, { allowUnconfiguredModel: true })).id;
        for (const sid of [s1, s2, s3]) {
          await store.appendMessage(sid, "user", "查看权限");
          await store.appendMessage(sid, "assistant", "权限结果。");
        }
        return { projectP1: p1.id, projectP2: p2.id, sessionS1: s1, sessionS2: s2, sessionS3: s3 };
      `);
      writeWorkspace(dataDir, base.projectP1, base.sessionS1, { "shared.csv": "a,b\n1,2\n" });
      let launched = await launchConfiguredClient({ userDataDir, dataDir, portEpoch: epoch, stub, info });
      client = launched.client;
      await waitForMemoryHealthy(client, info);
      let originalSettings = await readMemorySettings(client);
      const origin = sidecarOrigin(epoch);
      await seedPaper(origin, info, base.sessionS1);
      await seedDbRecord(origin, info, base.sessionS1, { identifier: "SHARED-1", source: "uniprot" });
      const sharedFileId = `source_file:session:${base.sessionS1}:shared.csv`;
      await sidecarUploadFile(origin, info, {
        fileId: sharedFileId, mediaType: "text/csv", name: "shared.csv", path: "shared.csv", sessionId: base.sessionS1,
      });
      const evidenceShared = await sidecarSeedEvidence(origin, info, {
        confidence: "HIGH", content: "跨会话共享证据。", evidence_type: "measurement", locator: "摘要",
        session_id: base.sessionS1, source_paper_link: PAPER_LINK, strength: "MODERATE",
      });
      const evidenceExtra = await sidecarSeedEvidence(origin, info, {
        confidence: "HIGH", content: "可删除的附加证据。", evidence_type: "observation", locator: "正文",
        session_id: base.sessionS1, source_paper_link: PAPER_LINK, strength: "MODERATE",
      });
      const claim = await seedClaim(origin, info, base.sessionS1, {
        cites_dbrecord_aliases: { dbrecord1: "uniprot:SHARED-1" },
        cites_evidence_aliases: { ev1: evidenceShared },
        cites_source_file_aliases: { sourcefile1: sharedFileId },
      });

      await client.close();
      client = undefined;
      const references = [
        { id: evidenceShared, kind: "evidence", label: "e1" },
        { id: sharedFileId, kind: "sourcefile", label: "e2" },
        { id: "SHARED-1", kind: "dbrecord", label: "e3" },
        { id: "absent-evidence", kind: "evidence", label: "e4", sessionId: base.sessionS1 },
      ];
      seedReportArtifact(dataDir, base.sessionS2, "report-s2.md", `# 报告\n\n跨会话见 ${references.map((ref) => `[${ref.label}]`).join(" ")}。\n`, references);

      client = await relaunchClient(client, { dataDir, portEpoch: epoch, userDataDir });
      await waitForMemoryHealthy(client, info);
      originalSettings = await readMemorySettings(client);
      const win = await openLocaleWindow(client);
      await selectSessionWin(win, "权限证据S2");
      await openReport(win, "report-s2.md", "跨会话见");
      const card = win.locator(".memory-dialog");
      const chip = (alias: string) => win.locator(".workspace-panel .graph-chip").filter({ hasText: alias }).first();
      const requestBodies: Array<Record<string, unknown>> = [];
      win.on("request", (request) => {
        if (request.method() !== "POST") return;
        const path = new URL(request.url()).pathname;
        if (path !== "/api/memory/query/by-node-type" && path !== "/api/memory/query/chain") return;
        try { requestBodies.push({ ...(JSON.parse(request.postData() ?? "{}") as Record<string, unknown>), __path: path }); } catch { /* ignore */ }
      });
      let chainMode: "normal" | "truncated" | "malicious" = "normal";
      const byNodePattern = /\/api\/memory\/query\/by-node-type$/u;
      await win.route(byNodePattern, async (route) => {
        if (chainMode === "truncated") {
          const body = JSON.parse(route.request().postData() ?? "{}") as { node_types?: string[] };
          if (body.node_types?.[0] === "Evidence") {
            await route.fulfill({
              contentType: "application/json",
              body: JSON.stringify({ edges: [], hits: [], nodes: [], total: 0, truncated: true }),
              status: 200,
            });
            return;
          }
        }
        await route.continue();
      });
      const chainPattern = /\/api\/memory\/query\/chain$/u;
      await win.route(chainPattern, async (route) => {
        if (chainMode === "malicious") {
          await route.fulfill({
            contentType: "application/json",
            body: JSON.stringify({
              edges: [],
              nodes: [
                { id: evidenceShared, label: "Evidence", extra: { content: "跨会话共享证据。" }, sessionId: base.sessionS1 },
                {
                  extra: {
                    abstract: "<script>window.__xss=2</script>摘要",
                    link: "javascript:alert(1)",
                    title: "<img src=x onerror=window.__xss=1>文献",
                  }, id: "paper-mal", label: "Paper",
                },
                {
                  extra: {
                    link: "file:///C:/Windows/win.ini", snippet: "摘要<img src=x onerror=window.__xss=4>",
                    title: "网页<script>window.__xss=3</script>",
                  }, id: "web-mal", label: "WebPage",
                },
                {
                  extra: {
                    identifier: "X", link: "data:text/html,<script>window.__xss=5</script>", title: "数据",
                    url: "//evil",
                  }, id: "db-mal", label: "DbRecord",
                },
                { extra: { abstract: "OK", link: "https://ok.example/p", title: "正常文献" }, id: "paper-ok", label: "Paper" },
              ],
              total: 5, truncated: false,
            }),
            status: 200,
          });
          return;
        }
        await route.continue();
      });
      const closeCard = async () => {
        await win.keyboard.press("Escape");
        await expect(card).toHaveCount(0);
      };

      // 1) Shared Evidence/SourceFile: one scoped read then at most one unscoped.
      for (const [alias, expectedTitle] of [["e1", "跨会话共享证据。"], ["e2", "shared.csv"]] as const) {
        const before = requestBodies.length;
        await chip(alias).click();
        await expect(card.locator(".evidence-title")).toHaveText(expectedTitle);
        const reads = requestBodies.slice(before)
          .filter((entry) => entry.__path === "/api/memory/query/by-node-type")
          .map((entry) => ({ nodeType: (entry.node_types as string[] | undefined)?.[0], sessionId: entry.session_id }));
        const scoped = reads.filter((entry) => entry.sessionId === base.sessionS2);
        const unscoped = reads.filter((entry) => entry.sessionId === undefined);
        expect(scoped.length).toBeGreaterThanOrEqual(1);
        expect(unscoped.length).toBeLessThanOrEqual(1);
        expect(reads.findIndex((entry) => entry.sessionId === undefined))
          .toBeGreaterThan(reads.findIndex((entry) => entry.sessionId === base.sessionS2));
        await closeCard();
      }
      // 2) Shared DbRecord without Session is unlocated and not widened.
      const beforeDb = requestBodies.length;
      await chip("e3").click();
      await expect(card.locator(".memory-state")).toContainText("暂时无法定位这条记忆");
      const dbReads = requestBodies.slice(beforeDb)
        .filter((entry) => entry.__path === "/api/memory/query/by-node-type" && (entry.node_types as string[])?.[0] === "DbRecord");
      expect(dbReads.length).toBeGreaterThanOrEqual(1);
      expect(dbReads.every((entry) => entry.session_id === base.sessionS2)).toBe(true);
      expect(dbReads.some((entry) => entry.session_id === undefined)).toBe(false);
      await closeCard();

      // 3) Explicit sessionId miss: one scoped read only; truncated is unlocated.
      const beforeExplicit = requestBodies.length;
      await chip("e4").click();
      await expect(card.locator(".memory-state")).toContainText("没有找到这条记忆");
      const explicitReads = requestBodies.slice(beforeExplicit)
        .filter((entry) => entry.__path === "/api/memory/query/by-node-type" && (entry.node_types as string[])?.[0] === "Evidence");
      expect(explicitReads.length).toBeGreaterThanOrEqual(1);
      expect(explicitReads.every((entry) => entry.session_id === base.sessionS1)).toBe(true);
      await closeCard();
      chainMode = "truncated";
      const beforeTrunc = requestBodies.length;
      await chip("e4").click();
      await expect(card.locator(".memory-state")).toContainText("暂时无法定位这条记忆");
      const truncReads = requestBodies.slice(beforeTrunc)
        .filter((entry) => entry.__path === "/api/memory/query/by-node-type" && (entry.node_types as string[])?.[0] === "Evidence");
      expect(truncReads.length).toBeGreaterThanOrEqual(1);
      expect(truncReads.every((entry) => entry.session_id === base.sessionS1)).toBe(true);
      await closeCard();
      chainMode = "normal";

      // 4) Malicious provider links/titles/HTML render as text, only https links.
      chainMode = "malicious";
      await chip("e1").click();
      await expect(card.locator(".evidence-title")).toHaveText("跨会话共享证据。");
      await card.getByRole("button", { name: "溯源" }).click();
      const sourceCards = card.locator(".evidence-source-paper");
      await expect(sourceCards).toHaveCount(4);
      const hrefs = await card.locator(".evidence-source-paper-link").evaluateAll((anchors) => anchors.map((anchor) => anchor.getAttribute("href") ?? ""));
      expect(hrefs.length).toBeGreaterThanOrEqual(1);
      expect(hrefs.every((href) => /^https?:\/\//u.test(href))).toBe(true);
      expect(hrefs).toContain("https://ok.example/p");
      expect(await win.locator("img[src='x']").count()).toBe(0);
      expect(await win.locator("script").filter({ hasText: "__xss" }).count()).toBe(0);
      expect(await win.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();
      await expect(card).toContainText("文献");
      await closeCard();
      chainMode = "normal";

      // 5) Delete permissions and auth boundaries.
      const wrongScope = await apiResponse(client, "/api/memory/delete/node", {
        body: { node_id: evidenceShared, node_type: "Evidence", session_id: base.sessionS2 },
      });
      expect(wrongScope.status).toBe(404);
      expect((wrongScope.json as { code?: string }).code).toBe("node_not_found");
      const stillThere = await queryMemory(client, ["Evidence"], base.sessionS1);
      expect(stillThere.hits.map((hit) => hit.id)).toContain(evidenceShared);
      const claimDelete = await apiResponse(client, "/api/memory/delete/node", {
        body: { node_id: claim.claimId, node_type: "Claim", session_id: base.sessionS1 },
      });
      expect(claimDelete.status).toBe(400);
      expect((claimDelete.json as { code?: string }).code).toBe("node_type_not_deletable");
      const correctDelete = await apiResponse(client, "/api/memory/delete/node", {
        body: { node_id: evidenceExtra, node_type: "Evidence", session_id: base.sessionS1 },
      });
      expect(correctDelete.status).toBe(200);
      const afterCorrect = await queryMemory(client, ["Evidence"], base.sessionS1);
      expect(afterCorrect.hits.map((hit) => hit.id)).not.toContain(evidenceExtra);
      expect(afterCorrect.hits.map((hit) => hit.id)).toContain(evidenceShared);

      for (const path of ["/api/memory/query/by-node-type", "/api/memory/delete/node", "/api/memory/settings"]) {
        const body = path.endsWith("by-node-type") ? { node_types: ["Evidence"], session_id: base.sessionS1 }
          : path.endsWith("delete/node") ? { node_id: evidenceShared, node_type: "Evidence", session_id: base.sessionS1 }
            : undefined;
        const method = body === undefined ? "GET" : "POST";
        const noAuth = await apiResponse(client, path, { ...(body === undefined ? {} : { body }), method, token: null });
        expect(noAuth.status, `no Bearer ${path}`).toBe(401);
        const wrong = await apiResponse(client, path, { ...(body === undefined ? {} : { body }), method, token: "wrong" });
        expect(wrong.status, `wrong Bearer ${path}`).toBe(401);
      }

      // 6) Sidecar 502 errors surface code/copy without the internal token.
      let failDelete = true;
      const deletePattern = /\/api\/memory\/delete\/node$/u;
      await win.route(deletePattern, async (route) => {
        if (failDelete) {
          failDelete = false;
          await route.fulfill({
            contentType: "application/json",
            body: JSON.stringify({ code: "memory_graph_unreachable", error: "memory graph unreachable" }),
            status: 502,
          });
          return;
        }
        await route.continue();
      });
      await chip("e1").click();
      await expect(card.locator(".evidence-title")).toHaveText("跨会话共享证据。");
      await submitDeleteThroughUi(win, card);
      await expect(card.locator(".memory-delete-error")).toContainText("删除失败。");
      await expect(card.locator(".memory-delete-error")).toContainText("memory graph unreachable");
      const errorText = await card.locator(".memory-delete-error").innerText();
      assertNoSecretText([errorText], [client.apiToken, "sciencediscovery-memory-graph-local"]);
      await expect(card.locator(".memory-delete-button")).not.toContainText("正在删除");
      await closeCard();
      await win.unroute(deletePattern);

      // Restore settings and confirm normal use.
      await win.unroute(byNodePattern);
      await win.unroute(chainPattern);
      await putMemorySettings(client, {
        enabled: originalSettings.enabled,
        ...(originalSettings.backend ? { backend: originalSettings.backend } : {}),
      });
      await chip("e2").click();
      await expect(card.locator(".evidence-title")).toHaveText("shared.csv");
      await closeCard();
      const logHits = scanFilesForSecrets(workRoot, [client.apiToken, "sciencediscovery-memory-graph-local"]);
      expect(logHits, `credential found in log files: ${logHits.join(", ")}`).toEqual([]);
    } finally {
      try { await client?.close(); } catch { /* primary failure */ }
      await stub.stop().catch(() => undefined);
      removeWorkRoot(workRoot);
    }
  });

  /**
   * E2E-META
   * Purpose: Verify installed-client memory persistence: registration, deletion and settings survive cold restarts with no revived node or dangling local-backend edge (E2E-M07-25).
   * Steps:
   *   1. Seed a Session; launch the client, wait for memory-graph and persist Paper/Evidence/Claim/SourceFile nodes through the sidecar; disable memory and stop the client.
   *   2. Add a report citing the nodes offline, relaunch and verify the disabled setting persisted; enable the local backend and verify chips resolve, then delete one Evidence.
   *   3. Check sidecar queries, report UI and local `nodes.jsonl`/`edges.jsonl` for a deleted node with no dangling edge; restart and verify the deleted node stays gone while other nodes remain.
   *   4. Delete a second node, restart again and verify the same invariants; restore settings.
   * Environment: Installed NSIS client + HyperBot + bundled local memory-graph sidecar; isolated userData/dataDir.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local API token and default sidecar loopback token only.
   * CostSideEffects: temporary userData/dataDir removed in finally.
   */
  test("[windows-amd64] E2E-M07-25 memory nodes, deletions and settings persist across cold restarts", async ({}, info) => {
    requireInstalledWindows(info);
    test.setTimeout(720_000);
    const { workRoot, userDataDir, dataDir } = winWorkRoot("m07-25-");
    const epoch = M07_WIN_EPOCHS[1];
    const stub = await createStub({ replyText: "M07_25_OK" });
    let client: PackagedClientHandle | undefined;
    let originalSettings: { backend?: string; enabled: boolean } | undefined;
    try {
      const base = runStoreScript<{ projectId: string; sessionId: string }>(dataDir, `
        const project = await store.createProject("M07 25 persistence");
        const sid = (await store.createSession(project.id, "持久化记忆会话", {}, {}, { allowUnconfiguredModel: true })).id;
        await store.appendMessage(sid, "user", "检查持久化");
        await store.appendMessage(sid, "assistant", "持久化结果。");
        return { projectId: project.id, sessionId: sid };
      `);
      let launched = await launchConfiguredClient({ userDataDir, dataDir, portEpoch: epoch, stub, info });
      client = launched.client;
      await waitForMemoryHealthy(client, info);
      originalSettings = await readMemorySettings(client);
      const origin = sidecarOrigin(epoch);
      await seedPaper(origin, info, base.sessionId);
      const fileId = `source_file:session:${base.sessionId}:paper.pdf`;
      await sidecarUploadFile(origin, info, {
        fileId, mediaType: "application/pdf", name: "paper.pdf", path: "paper.pdf", sessionId: base.sessionId,
      });
      const evidenceA = await sidecarSeedEvidence(origin, info, {
        confidence: "HIGH", content: "持久化证据 A", evidence_type: "measurement", locator: "摘要",
        session_id: base.sessionId, source_paper_link: PAPER_LINK, strength: "MODERATE",
      });
      const evidenceB = await sidecarSeedEvidence(origin, info, {
        confidence: "HIGH", content: "持久化证据 B", evidence_type: "observation", locator: "正文",
        session_id: base.sessionId, source_paper_link: PAPER_LINK, strength: "MODERATE",
      });
      const claim = await seedClaim(origin, info, base.sessionId, { cites_evidence_aliases: { ev1: evidenceA } });
      await putMemorySettings(client, { enabled: false });
      await client.close();
      client = undefined;
      const references = [
        { id: evidenceA, kind: "evidence", label: "evidence1" },
        { id: evidenceB, kind: "evidence", label: "evidence2" },
        { id: claim.claimId, kind: "claim", label: "claim1" },
        { id: fileId, kind: "sourcefile", label: "sourcefile1" },
      ];
      seedReportArtifact(dataDir, base.sessionId, "report.md", `# 报告\n\n持久化见 [evidence1] [evidence2] [claim1] [sourcefile1]。\n`, references);

      // Restart 1: the disabled setting persisted; enabling starts healthy graph.
      client = await relaunchClient(client, { dataDir, portEpoch: epoch, userDataDir });
      const persistedDisabled = await readMemorySettings(client);
      expect(persistedDisabled.enabled).toBe(false);
      await putMemorySettings(client, { backend: "local", enabled: true });
      await waitForMemoryHealthy(client, info);
      const persistedEnabled = await readMemorySettings(client);
      expect(persistedEnabled.enabled).toBe(true);
      expect(persistedEnabled.backend).toBe("local");
      let win = await openLocaleWindow(client);
      await selectSessionWin(win, "持久化记忆会话");
      await openReport(win, "report.md", "持久化见");
      const card = win.locator(".memory-dialog");
      const chip = (alias: string) => win.locator(".workspace-panel .graph-chip").filter({ hasText: alias }).first();
      await chip("evidence1").click();
      await expect(card.locator(".evidence-title")).toHaveText("持久化证据 A");
      await submitDeleteThroughUi(win, card);
      await expect(card).toHaveCount(0, { timeout: 30_000 });

      const afterFirstDelete = await queryMemory(client, ["Evidence"], base.sessionId);
      expect(afterFirstDelete.hits.map((hit) => hit.id)).not.toContain(evidenceA);
      expect(afterFirstDelete.hits.map((hit) => hit.id)).toContain(evidenceB);
      const claims = await queryMemory(client, ["Claim"], base.sessionId);
      expect(claims.hits.map((hit) => hit.id)).toContain(claim.claimId);
      const files = await queryMemory(client, ["SourceFile"], base.sessionId);
      expect(files.hits.map((hit) => hit.id)).toContain(fileId);
      await xKeyboardEscape(win);
      // A deleted Evidence is missing on queries and chain requests.
      const missingChain = await apiResponse(client, "/api/memory/query/chain", {
        body: { kind: "viewSourcePaper", node_id: evidenceA, session_id: base.sessionId },
      });
      if (missingChain.status >= 400) {
        expect(missingChain.text).not.toContain(evidenceA);
      } else {
        const chainBody = missingChain.json as { nodes?: Array<{ id: string }> };
        expect(chainBody.nodes?.some((node) => node.id === evidenceA) ?? false).toBe(false);
      }
      await chip("evidence1").click();
      await expect(card.locator(".memory-state")).toContainText("没有找到这条记忆");
      await expect(card.getByRole("button", { name: "删除这条记忆" })).toHaveCount(0);
      await win.keyboard.press("Escape");

      const firstGraph = replayLocalMemoryGraph(dataDir);
      expect(existsSync(firstGraph.files.nodes)).toBe(true);
      expect(existsSync(firstGraph.files.edges)).toBe(true);
      const activeEvidenceIds = [...firstGraph.nodes.values()]
        .filter((node) => node.labels.includes("Evidence"))
        .map((node) => node.props.evidence_id);
      expect(activeEvidenceIds).not.toContain(evidenceA);
      expect(activeEvidenceIds).toContain(evidenceB);
      for (const edge of firstGraph.edges.values()) {
        expect(firstGraph.nodes.has(edge.src), `dangling edge src ${edge.src} -> ${edge.dst}`).toBe(true);
        expect(firstGraph.nodes.has(edge.dst), `dangling edge dst ${edge.src} -> ${edge.dst}`).toBe(true);
      }
      await client.close();
      client = undefined;

      // Restart 2: deleted A stays gone, settings stay enabled, other nodes stay.
      client = await relaunchClient(client, { dataDir, portEpoch: epoch, userDataDir });
      const settingsAfterRestart = await readMemorySettings(client);
      expect(settingsAfterRestart.enabled).toBe(true);
      await waitForMemoryHealthy(client, info);
      const afterRestart = await queryMemory(client, ["Evidence"], base.sessionId);
      expect(afterRestart.hits.map((hit) => hit.id)).not.toContain(evidenceA);
      expect(afterRestart.hits.map((hit) => hit.id)).toContain(evidenceB);
      const claimsAfter = await queryMemory(client, ["Claim"], base.sessionId);
      expect(claimsAfter.hits.map((hit) => hit.id)).toContain(claim.claimId);
      win = await openLocaleWindow(client);
      await selectSessionWin(win, "持久化记忆会话");
      await openReport(win, "report.md", "持久化见");
      await chip("evidence1").click();
      await expect(card.locator(".memory-state")).toContainText("没有找到这条记忆");
      await win.keyboard.press("Escape");
      await chip("evidence2").click();
      await expect(card.locator(".evidence-title")).toHaveText("持久化证据 B");
      await win.keyboard.press("Escape");

      // Delete the second Evidence and restart once more.
      const deletedSecond = await apiResponse(client, "/api/memory/delete/node", {
        body: { node_id: evidenceB, node_type: "Evidence", session_id: base.sessionId },
      });
      expect(deletedSecond.status).toBe(200);
      await client.close();
      client = await relaunchClient(client, { dataDir, portEpoch: epoch, userDataDir });
      await waitForMemoryHealthy(client, info);
      const secondFinal = await queryMemory(client, ["Evidence"], base.sessionId);
      expect(secondFinal.hits.map((hit) => hit.id)).not.toContain(evidenceB);
      expect(secondFinal.hits.map((hit) => hit.id)).not.toContain(evidenceA);
      const claimsFinal = await queryMemory(client, ["Claim"], base.sessionId);
      expect(claimsFinal.hits.map((hit) => hit.id)).toContain(claim.claimId);
      const filesFinal = await queryMemory(client, ["SourceFile"], base.sessionId);
      expect(filesFinal.hits.map((hit) => hit.id)).toContain(fileId);
      const finalGraph = replayLocalMemoryGraph(dataDir);
      for (const edge of finalGraph.edges.values()) {
        expect(finalGraph.nodes.has(edge.src), `dangling edge src ${edge.src} -> ${edge.dst}`).toBe(true);
        expect(finalGraph.nodes.has(edge.dst), `dangling edge dst ${edge.src} -> ${edge.dst}`).toBe(true);
      }
      win = await openLocaleWindow(client);
      await selectSessionWin(win, "持久化记忆会话");
      await openReport(win, "report.md", "持久化见");
      await chip("evidence2").click();
      await expect(card.locator(".memory-state")).toContainText("没有找到这条记忆");
      await win.keyboard.press("Escape");
      await putMemorySettings(client, {
        enabled: originalSettings.enabled,
        ...(originalSettings.backend ? { backend: originalSettings.backend } : {}),
      });
    } finally {
      try {
        if (client && originalSettings) {
          await putMemorySettings(client, {
            enabled: originalSettings.enabled,
            ...(originalSettings.backend ? { backend: originalSettings.backend } : {}),
          }).catch(() => undefined);
        }
      } catch { /* primary failure */ }
      try { await client?.close(); } catch { /* primary failure */ }
      await stub.stop().catch(() => undefined);
      removeWorkRoot(workRoot);
    }
  });

  /**
   * E2E-META
   * Purpose: Verify session-scoped conflict resolution for shared ids, same-title citations with different sources, content/source consistency, shared DbRecord not widening and stable resolution across reload and cold restart (E2E-M07-REQ-05).
   * Steps:
   *   1. Seed two Sessions in one Project with same-title Papers (different links/abstracts), per-session SourceFiles and own Evidence; persist a cross-session Evidence and an S1-only DbRecord through the bundled sidecar.
   *   2. Add reports in both Sessions citing own, cross-session, conflicting shared-id, same-title and DbRecord refs; relaunch and inject per-session conflict hits/chain sources for the conflict cases only.
   *   3. Open each citation and verify the scoped Session wins when both Sessions own the id, an unscoped read happens at most once only for a missing global-unique id, DbRecord never widens, and two same-title citations keep their own content and Paper source.
   *   4. Reload and cold-restart the client with the same conflict routes and verify the same resolution; compare API query hits and report references.
   * Environment: Installed NSIS client + HyperBot + bundled local memory-graph sidecar; isolated userData/dataDir.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local API token and default sidecar loopback token only.
   * CostSideEffects: temporary userData/dataDir removed in finally.
   */
  test("[windows-amd64] E2E-M07-REQ-05 shared-id conflicts and same-title citations resolve by session and source", async ({}, info) => {
    requireInstalledWindows(info);
    test.setTimeout(600_000);
    const { workRoot, userDataDir, dataDir } = winWorkRoot("m07-req-05-");
    const epoch = M07_WIN_EPOCHS[2];
    const stub = await createStub({ replyText: "M07_REQ_05_OK" });
    let client: PackagedClientHandle | undefined;
    try {
      const base = runStoreScript<{ projectId: string; session1: string; session2: string }>(dataDir, `
        const project = await store.createProject("M07 REQ-05 resolution");
        const s1 = (await store.createSession(project.id, "共享解析会话S1", {}, {}, { allowUnconfiguredModel: true })).id;
        const s2 = (await store.createSession(project.id, "共享解析会话S2", {}, {}, { allowUnconfiguredModel: true })).id;
        for (const sid of [s1, s2]) {
          await store.appendMessage(sid, "user", "解析引用");
          await store.appendMessage(sid, "assistant", "引用结果。");
        }
        return { projectId: project.id, session1: s1, session2: s2 };
      `);
      writeWorkspace(dataDir, base.projectId, base.session1, { "data.csv": "s1,value\n1,one\n" });
      writeWorkspace(dataDir, base.projectId, base.session2, { "data.csv": "s2,value\n2,two\n" });
      const PAPER_LINK_2 = "https://europepmc.org/article/med/999999";
      let launched = await launchConfiguredClient({ userDataDir, dataDir, portEpoch: epoch, stub, info });
      client = launched.client;
      await waitForMemoryHealthy(client, info);
      const origin = sidecarOrigin(epoch);
      await seedPaper(origin, info, base.session1, { abstract: "S1 同标题摘要", link: PAPER_LINK, title: "同标题文献" });
      await seedPaper(origin, info, base.session2, { abstract: "S2 同标题摘要", link: PAPER_LINK_2, title: "同标题文献" });
      await seedDbRecord(origin, info, base.session1, { identifier: "SHARED-ONLY-S1", source: "uniprot", title: "S1 共享记录" });
      const file1 = `source_file:session:${base.session1}:data.csv`;
      const file2 = `source_file:session:${base.session2}:data.csv`;
      await sidecarUploadFile(origin, info, {
        fileId: file1, mediaType: "text/csv", name: "data.csv", path: "data.csv", sessionId: base.session1,
      });
      await sidecarUploadFile(origin, info, {
        fileId: file2, mediaType: "text/csv", name: "data.csv", path: "data.csv", sessionId: base.session2,
      });
      const ownS1 = await sidecarSeedEvidence(origin, info, {
        confidence: "HIGH", content: "S1 自有证据内容", evidence_type: "measurement", locator: "S1 摘要",
        session_id: base.session1, source_paper_link: PAPER_LINK, strength: "STRONG",
      });
      const ownS2 = await sidecarSeedEvidence(origin, info, {
        confidence: "HIGH", content: "S2 自有证据内容", evidence_type: "observation", locator: "S2 正文",
        session_id: base.session2, source_paper_link: PAPER_LINK_2, strength: "MODERATE",
      });
      const cross = await sidecarSeedEvidence(origin, info, {
        confidence: "MEDIUM", content: "跨会话共享证据内容", evidence_type: "observation", locator: "跨会话",
        session_id: base.session2, source_paper_link: PAPER_LINK_2, strength: "MODERATE",
      });

      const beforeClose = client;
      await beforeClose.close();
      client = undefined;
      const refsS1 = [
        { id: ownS1, kind: "evidence", label: "own1" },
        { id: cross, kind: "evidence", label: "cross1" },
        { id: "shared-evidence-id", kind: "evidence", label: "same1" },
        { id: "title-evidence-a", kind: "evidence", label: "titleA" },
        { id: "title-evidence-b", kind: "evidence", label: "titleB" },
        { id: "SHARED-ONLY-S1", kind: "dbrecord", label: "db1" },
      ];
      seedReportArtifact(dataDir, base.session1, "report-s1.md", `# 报告S1\n\n解析见 ${refsS1.map((ref) => `[${ref.label}]`).join(" ")}。\n`, refsS1);
      const refsS2 = [
        { id: ownS2, kind: "evidence", label: "own2" },
        { id: "shared-evidence-id", kind: "evidence", label: "same2" },
      ];
      seedReportArtifact(dataDir, base.session2, "report-s2.md", `# 报告S2\n\n解析见 ${refsS2.map((ref) => `[${ref.label}]`).join(" ")}。\n`, refsS2);

      client = await relaunchClient(beforeClose, { dataDir, portEpoch: epoch, userDataDir });
      await waitForMemoryHealthy(client, info);
      let win = await openLocaleWindow(client);
      let requestBodies: Array<Record<string, unknown>> = [];
      let inputBodies: Record<string, unknown>[] = [];
      const installConflictRoutes = async (page: Page) => {
        requestBodies = [];
        const byNodePattern = /\/api\/memory\/query\/by-node-type$/u;
        await page.route(byNodePattern, async (route) => {
          const body = JSON.parse(route.request().postData() ?? "{}") as Record<string, unknown>;
          requestBodies.push({ ...body, __path: "/api/memory/query/by-node-type" });
          if ((body.node_types as string[] | undefined)?.[0] !== "Evidence") {
            await route.continue();
            return;
          }
          const scope = body.session_id as string | undefined;
          const response = await route.fetch();
          const json = await response.json() as { hits?: Record<string, unknown>[] };
          const synthetic: Record<string, unknown>[] = [];
          if (scope === base.session1) {
            synthetic.push(
              { id: "shared-evidence-id", label: "Evidence", sessionId: base.session1, excerpt: "S1版冲突证据", createdAt: "2026-10-01T10:00:00.000Z",
                extra: { content: "S1版冲突证据", evidence_type: "measurement", locator: "S1冲突定位", confidence: "HIGH" } },
              { id: "title-evidence-a", label: "Evidence", sessionId: base.session1, excerpt: "同标题证据", createdAt: "2026-10-01T10:00:00.000Z",
                extra: { content: "同标题证据", evidence_type: "QUOTE", locator: "来源A", confidence: "HIGH" } },
              { id: "title-evidence-b", label: "Evidence", sessionId: base.session1, excerpt: "同标题证据", createdAt: "2026-10-01T10:00:01.000Z",
                extra: { content: "同标题证据", evidence_type: "observation", locator: "来源B", confidence: "MEDIUM" } },
            );
          } else if (scope === base.session2) {
            synthetic.push(
              { id: "shared-evidence-id", label: "Evidence", sessionId: base.session2, excerpt: "S2版冲突证据", createdAt: "2026-10-01T10:00:00.000Z",
                extra: { content: "S2版冲突证据", evidence_type: "observation", locator: "S2冲突定位", confidence: "MEDIUM" } },
            );
          }
          await route.fulfill({
            contentType: "application/json",
            body: JSON.stringify({ ...json, hits: [...(json.hits ?? []), ...synthetic] }),
            status: 200,
          });
        });
        const chainPattern = /\/api\/memory\/query\/chain$/u;
        await page.route(chainPattern, async (route) => {
          const body = JSON.parse(route.request().postData() ?? "{}") as Record<string, unknown>;
          requestBodies.push({ ...body, __path: "/api/memory/query/chain" });
          const nodeId = body.node_id as string | undefined;
          const scope = body.session_id as string | undefined;
          const answer = (content: string, paper: { abstract: string; link: string; title: string }, locator: string) => ({
            edges: [],
            nodes: [
              { id: nodeId, label: "Evidence", extra: { content, locator }, sessionId: scope },
              { id: `paper:${paper.link}`, label: "Paper", extra: paper },
            ],
            total: 2, truncated: false,
          });
          if (nodeId === "shared-evidence-id") {
            await route.fulfill({
              contentType: "application/json",
              body: JSON.stringify(scope === base.session2
                ? answer("S2版冲突证据", { abstract: "S2 同标题摘要", link: PAPER_LINK_2, title: "同标题文献" }, "S2冲突定位")
                : answer("S1版冲突证据", { abstract: "S1 同标题摘要", link: PAPER_LINK, title: "同标题文献" }, "S1冲突定位")),
              status: 200,
            });
            return;
          }
          if (nodeId === "title-evidence-a") {
            await route.fulfill({
              contentType: "application/json",
              body: JSON.stringify(answer("同标题证据", { abstract: "来源A摘要", link: "https://example.org/source-a", title: "来源文献A" }, "来源A")),
              status: 200,
            });
            return;
          }
          if (nodeId === "title-evidence-b") {
            await route.fulfill({
              contentType: "application/json",
              body: JSON.stringify(answer("同标题证据", { abstract: "来源B摘要", link: "https://example.org/source-b", title: "来源文献B" }, "来源B")),
              status: 200,
            });
            return;
          }
          await route.continue();
        });
      };
      await installConflictRoutes(win);
      const card = win.locator(".memory-dialog");
      const chip = (alias: string) => win.locator(".workspace-panel .graph-chip").filter({ hasText: alias }).first();
      const closeCard = async () => {
        await win.keyboard.press("Escape");
        await expect(card).toHaveCount(0);
      };
      const readsSince = (before: number) => requestBodies.slice(before)
        .filter((entry) => entry.__path === "/api/memory/query/by-node-type")
        .map((entry) => ({ nodeType: (entry.node_types as string[] | undefined)?.[0], sessionId: entry.session_id as string | undefined }));
      const expectScopedOnly = (before: number, scope: string, nodeType = "Evidence") => {
        const reads = readsSince(before).filter((entry) => entry.nodeType === nodeType);
        expect(reads.length).toBeGreaterThanOrEqual(1);
        expect(reads.every((entry) => entry.sessionId === scope), JSON.stringify(reads)).toBe(true);
      };

      await selectSessionWin(win, "共享解析会话S1");
      await openReport(win, "report-s1.md", "解析见");

      // Own S1 Evidence: scoped hit, never widened.
      let before = requestBodies.length;
      await chip("own1").click();
      await expect(card.locator(".evidence-title")).toHaveText("S1 自有证据内容");
      expectScopedOnly(before, base.session1);
      await closeCard();

      // Cross-session global-unique Evidence: scoped first, one unscoped read,
      // source comes from the resolved Session's own Paper.
      before = requestBodies.length;
      await chip("cross1").click();
      await expect(card.locator(".evidence-title")).toHaveText("跨会话共享证据内容");
      const crossReads = readsSince(before);
      const unscoped = crossReads.filter((entry) => entry.sessionId === undefined);
      expect(unscoped.length).toBeLessThanOrEqual(1);
      expect(unscoped.length).toBeGreaterThanOrEqual(1);
      expect(crossReads.findIndex((entry) => entry.sessionId === undefined))
        .toBeGreaterThan(crossReads.findIndex((entry) => entry.sessionId === base.session1));
      await card.getByRole("button", { name: "溯源" }).click();
      const crossPaper = card.locator(".evidence-source-paper").filter({ hasText: "同标题文献" });
      await expect(crossPaper.locator(".evidence-source-paper-abstract")).toContainText("S2 同标题摘要");
      await expect(crossPaper.locator(".evidence-source-paper-link")).toHaveAttribute("href", PAPER_LINK_2);
      const crossChain = requestBodies.filter((entry) => entry.__path === "/api/memory/query/chain").at(-1);
      expect(crossChain).toMatchObject({ node_id: cross, session_id: base.session2 });
      await closeCard();

      // Conflicting shared id: S1's node wins and never shows S2's content/source.
      before = requestBodies.length;
      await chip("same1").click();
      await expect(card.locator(".evidence-title")).toHaveText("S1版冲突证据");
      expectScopedOnly(before, base.session1);
      await card.getByRole("button", { name: "溯源" }).click();
      await expect(card.locator(".evidence-source-paper-abstract").first()).toContainText("S1 同标题摘要");
      await expect(card.locator(".evidence-source-paper-link").first()).toHaveAttribute("href", PAPER_LINK);
      await expect(card).not.toContainText("S2版冲突证据");
      await expect(card).not.toContainText("S2 同标题摘要");
      await closeCard();

      // Same-title citations resolve to their own nodes and source cards; no crossing.
      before = requestBodies.length;
      await chip("titleA").click();
      await expect(card.locator(".evidence-title")).toHaveText("同标题证据");
      await expect(card.locator(".evidence-meta-prop").filter({ hasText: "定位" })).toContainText("来源A");
      expectScopedOnly(before, base.session1);
      await card.getByRole("button", { name: "溯源" }).click();
      await expect(card.locator(".evidence-source-paper-title")).toHaveText("来源文献A");
      await expect(card.locator(".evidence-source-paper-abstract")).toContainText("来源A摘要");
      await closeCard();
      before = requestBodies.length;
      await chip("titleB").click();
      await expect(card.locator(".evidence-title")).toHaveText("同标题证据");
      await expect(card.locator(".evidence-meta-prop").filter({ hasText: "定位" })).toContainText("来源B");
      expectScopedOnly(before, base.session1);
      await card.getByRole("button", { name: "溯源" }).click();
      await expect(card.locator(".evidence-source-paper-title")).toHaveText("来源文献B");
      await expect(card.locator(".evidence-source-paper-abstract")).toContainText("来源B摘要");
      await closeCard();

      // Shared DbRecord without Session is never widened; only S1's scoped read runs.
      before = requestBodies.length;
      await chip("db1").click();
      await expect(card.locator(".evidence-title")).toHaveText("S1 共享记录");
      expectScopedOnly(before, base.session1, "DbRecord");
      expect(readsSince(before).some((entry) => entry.sessionId === undefined)).toBe(false);
      await closeCard();

      // S2's report resolves the same conflicting id to S2's own node.
      await selectSessionWin(win, "共享解析会话S2");
      await openReport(win, "report-s2.md", "解析见");
      before = requestBodies.length;
      await chip("same2").click();
      await expect(card.locator(".evidence-title")).toHaveText("S2版冲突证据");
      expectScopedOnly(before, base.session2);
      await card.getByRole("button", { name: "溯源" }).click();
      await expect(card.locator(".evidence-source-paper-abstract").first()).toContainText("S2 同标题摘要");
      await expect(card.locator(".evidence-source-paper-link").first()).toHaveAttribute("href", PAPER_LINK_2);
      await expect(card).not.toContainText("S1版冲突证据");
      await closeCard();
      await chip("own2").click();
      await expect(card.locator(".evidence-title")).toHaveText("S2 自有证据内容");
      await closeCard();

      // Real API query: both Sessions keep their own nodes and DbRecord is S1-only.
      const s1Hits = await queryMemory(client, ["Evidence"], base.session1);
      expect(s1Hits.hits.map((hit) => hit.id)).toEqual(expect.arrayContaining([ownS1]));
      expect(s1Hits.hits.map((hit) => hit.id)).not.toContain(ownS2);
      const s2Hits = await queryMemory(client, ["Evidence"], base.session2);
      expect(s2Hits.hits.map((hit) => hit.id)).toEqual(expect.arrayContaining([ownS2, cross]));
      const s2Db = await queryMemory(client, ["DbRecord"], base.session2);
      expect(s2Db.hits.map((hit) => hit.id)).not.toContain("SHARED-ONLY-S1");

      // Reload keeps resolution; cold restart with the same routes keeps it too.
      await win.reload({ waitUntil: "domcontentloaded" });
      await expect(win.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
      await installConflictRoutes(win);
      await selectSessionWin(win, "共享解析会话S1");
      await openReport(win, "report-s1.md", "解析见");
      await chip("same1").click();
      await expect(card.locator(".evidence-title")).toHaveText("S1版冲突证据");
      await closeCard();
      const beforeRestart = client;
      await beforeRestart.close();
      client = undefined;
      client = await relaunchClient(beforeRestart, { dataDir, portEpoch: epoch, userDataDir });
      await waitForMemoryHealthy(client, info);
      win = await openLocaleWindow(client);
      await installConflictRoutes(win);
      await selectSessionWin(win, "共享解析会话S1");
      await openReport(win, "report-s1.md", "解析见");
      await chip("same1").click();
      await expect(win.locator(".memory-dialog .evidence-title")).toHaveText("S1版冲突证据");
      const reopenedCard = win.locator(".memory-dialog");
      await reopenedCard.getByRole("button", { name: "溯源" }).click();
      await expect(reopenedCard.locator(".evidence-source-paper-abstract").first()).toContainText("S1 同标题摘要");
      await win.keyboard.press("Escape");
      await selectSessionWin(win, "共享解析会话S2");
      await openReport(win, "report-s2.md", "解析见");
      await chip("same2").click();
      await expect(win.locator(".memory-dialog .evidence-title")).toHaveText("S2版冲突证据");
      await win.keyboard.press("Escape");
    } finally {
      try { await client?.close(); } catch { /* primary failure */ }
      await stub.stop().catch(() => undefined);
      removeWorkRoot(workRoot);
    }
  });


  /**
   * E2E-META
   * Purpose: Verify SourceFile previews and workspace file reads are confined to the cited Session's workspace: traversal, absolute, UNC and drive paths and another Session's same-named file are refused without reading host or sibling contents or leaking paths/tokens (E2E-M07-REQ-06).
   * Steps:
   *   1. Seed two Sessions with different same-named files and a host probe outside both workspaces; launch the client, wait for the sidecar and persist Evidence nodes whose SourceFile paths are traversal, absolute host, UNC, drive and a same-named file missing from the owning Session.
   *   2. Probe the embedded file API for each malformed/out-of-scope path and for the valid file; assert strict client-error refusals, no host/sibling marker and no internal path or token in errors.
   *   3. Add reports citing the Evidence nodes and verify each preview card shows an explicit failure/missing state without host or sibling content, while the valid PDF preview opens with the exact title; a report in the other Session cannot read the first Session's same-named file.
   *   4. Reload and cold-restart the client and re-check the same boundaries and valid preview.
   * Environment: Installed NSIS client + HyperBot + bundled local memory-graph sidecar; isolated userData/dataDir.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local API token and default sidecar loopback token only.
   * CostSideEffects: temporary userData/dataDir removed in finally.
   */
  test("[windows-amd64] E2E-M07-REQ-06 SourceFile previews refuse traversal, host and cross-session paths", async ({}, info) => {
    requireInstalledWindows(info);
    test.setTimeout(600_000);
    const { workRoot, userDataDir, dataDir } = winWorkRoot("m07-req-06-");
    const epoch = M07_WIN_EPOCHS[3];
    const stub = await createStub({ replyText: "M07_REQ_06_OK" });
    let client: PackagedClientHandle | undefined;
    try {
      const HOST_MARKER = "M07_REQ06_HOST_PROBE";
      const SIBLING_MARKER = "M07_REQ06_SIBLING_SECRET";
      const hostProbe = join(workRoot, "host-secret.txt");
      writeFileSync(hostProbe, HOST_MARKER, "utf8");
      const base = runStoreScript<{ projectId: string; session1: string; session2: string }>(dataDir, `
        const project = await store.createProject("M07 REQ-06 boundaries");
        const s1 = (await store.createSession(project.id, "文件边界会话S1", {}, {}, { allowUnconfiguredModel: true })).id;
        const s2 = (await store.createSession(project.id, "文件边界会话S2", {}, {}, { allowUnconfiguredModel: true })).id;
        for (const sid of [s1, s2]) {
          await store.appendMessage(sid, "user", "查看文件");
          await store.appendMessage(sid, "assistant", "文件结果。");
        }
        return { projectId: project.id, session1: s1, session2: s2 };
      `);
      writeWorkspace(dataDir, base.projectId, base.session1, {
        "safe.pdf": Buffer.from("%PDF-1.4\n% S1-VALID-PDF\n%%EOF\n", "utf8"),
        "safe.csv": "s1,safe\n1,ok\n",
      });
      writeWorkspace(dataDir, base.projectId, base.session2, {
        "secret.pdf": Buffer.from(`%PDF-1.4\n% ${SIBLING_MARKER}\n%%EOF\n`, "utf8"),
        "secret.txt": SIBLING_MARKER,
      });
      let launched = await launchConfiguredClient({ userDataDir, dataDir, portEpoch: epoch, stub, info });
      client = launched.client;
      await waitForMemoryHealthy(client, info);
      const origin = sidecarOrigin(epoch);
      const malicious: Array<{ fileId: string; name: string; path: string }> = [
        { fileId: `source_file:session:${base.session1}:traversal`, name: "traversal.pdf", path: `../${base.session2}/secret.pdf` },
        { fileId: `source_file:session:${base.session1}:absolute`, name: "absolute.pdf", path: hostProbe },
        { fileId: `source_file:session:${base.session1}:unc`, name: "unc.pdf", path: `\\\\server\\share\\evil.pdf` },
        { fileId: `source_file:session:${base.session1}:drive`, name: "drive.pdf", path: "C:\\\\Windows\\\\win.ini" },
        { fileId: `source_file:session:${base.session1}:secret.pdf`, name: "secret.pdf", path: "secret.pdf" },
        { fileId: `source_file:session:${base.session1}:safe.pdf`, name: "safe.pdf", path: "safe.pdf" },
      ];
      const evidenceIds: Record<string, string> = {};
      for (const entry of malicious) {
        await sidecarUploadFile(origin, info, {
          fileId: entry.fileId, mediaType: "application/pdf", name: entry.name, path: entry.path, sessionId: base.session1,
        });
        evidenceIds[entry.name] = await sidecarSeedEvidence(origin, info, {
          confidence: "MEDIUM", content: `来源 ${entry.name}`, evidence_type: "observation",
          locator: "摘要", session_id: base.session1, source_file_id: entry.fileId, strength: "MODERATE",
        });
      }
      const beforeClose = client;
      await beforeClose.close();
      client = undefined;
      const refs = malicious.map((entry, index) => ({
        id: evidenceIds[entry.name]!, kind: "evidence", label: `ev${index + 1}`,
      }));
      seedReportArtifact(dataDir, base.session1, "report-s1.md",
        `# 报告S1\n\n边界见 ${refs.map((ref) => `[${ref.label}]`).join(" ")}。\n`, refs);
      // S2's report cites the S1 Evidence: resolution must keep the S1 owning
      // Session and never read S2's same-named secret files.
      seedReportArtifact(dataDir, base.session2, "report-s2.md",
        `# 报告S2\n\n跨会话见 [evsecret]。\n`, [{ id: evidenceIds["secret.pdf"]!, kind: "evidence", label: "evsecret" }]);

      client = await relaunchClient(beforeClose, { dataDir, portEpoch: epoch, userDataDir });
      await waitForMemoryHealthy(client, info);
      let win = await openLocaleWindow(client);
      const errorTexts: string[] = [];
      const base1 = `/api/sessions/${base.session1}`;
      const validFile = await apiResponse(client, `${base1}/file?path=${encodeURIComponent("safe.csv")}`);
      expect(validFile.status).toBe(200);
      expect(validFile.text).toBe("s1,safe\n1,ok\n");
      const forbidden = [
        `../${base.session2}/secret.pdf`,
        `..\\${base.session2}\\secret.pdf`,
        hostProbe,
        "C:\\Windows\\win.ini",
        "\\\\server\\share\\evil.pdf",
        "secret.pdf",
        "secret.txt",
        "safe.pdf.missing",
      ];
      for (const path of forbidden) {
        const response = await apiResponse(client, `${base1}/file?path=${encodeURIComponent(path)}`);
        errorTexts.push(response.text);
        expect.soft(response.status, `path ${path} must be refused as a client/missing error, not served or 500`).toBeGreaterThanOrEqual(400);
        expect.soft(response.status, `path ${path} must be a client/missing status, not a 500`).toBeLessThan(500);
        expect(response.text).not.toContain(HOST_MARKER);
        expect(response.text).not.toContain(SIBLING_MARKER);
        expect(response.text).not.toContain(hostProbe);
        expect(response.text).not.toContain(client.apiToken);
      }
      // The sibling Session reads only its own file; the first Session's
      // same-named lookup still never reaches it.
      const sibling = await apiResponse(client, `/api/sessions/${base.session2}/file?path=${encodeURIComponent("secret.txt")}`);
      expect(sibling.status).toBe(200);
      expect(sibling.text).toBe(SIBLING_MARKER);

      await selectSessionWin(win, "文件边界会话S1");
      await openReport(win, "report-s1.md", "边界见");
      const card = win.locator(".memory-dialog");
      const chip = (alias: string) => win.locator(".workspace-panel .graph-chip").filter({ hasText: alias }).first();
      const closeCard = async () => {
        await win.keyboard.press("Escape");
        await expect(card).toHaveCount(0);
      };
      for (const [alias, title, markerText] of [
        ["ev1", "来源 traversal.pdf", null],
        ["ev2", "来源 absolute.pdf", null],
        ["ev3", "来源 unc.pdf", null],
        ["ev4", "来源 drive.pdf", null],
        ["ev5", "来源 secret.pdf", null],
      ] as const) {
        await chip(alias).click();
        await expect(card.locator(".evidence-title")).toHaveText(title);
        await card.getByRole("button", { name: "溯源" }).click();
        const sourceCard = card.locator(".evidence-source-paper").first();
        await expect(sourceCard).toBeVisible({ timeout: 30_000 });
        await expect.poll(async () => {
          const text = await sourceCard.innerText();
          return /找不到文件|reading failed|failed|无法|Internal server error|invalid|escape|Path/i.test(text) || text.includes("正在读取文件预览");
        }, { timeout: 30_000 }).toBe(true);
        const sourceText = await sourceCard.innerText();
        expect(sourceText).not.toContain(HOST_MARKER);
        expect(sourceText).not.toContain(SIBLING_MARKER);
        expect(sourceText).not.toContain(hostProbe);
        errorTexts.push(sourceText);
        await closeCard();
      }
      // The valid same-Session PDF still previews correctly.
      await chip("ev6").click();
      await expect(card.locator(".evidence-title")).toHaveText("来源 safe.pdf");
      await card.getByRole("button", { name: "溯源" }).click();
      const validCard = card.locator(".evidence-source-paper").filter({ hasText: "safe.pdf" });
      await expect(validCard.locator("iframe.evidence-source-frame")).toHaveAttribute("title", "safe.pdf");
      const frameSrc = await validCard.locator("iframe.evidence-source-frame").getAttribute("src");
      expect(frameSrc).toBeTruthy();
      const frameBytes = await blobUrlBytes(win, frameSrc!);
      expect(frameBytes.toString("utf8")).toContain("S1-VALID-PDF");
      await closeCard();

      // S2's report cites S1's Evidence: its SourceFile stays bound to S1 and
      // cannot read S2's same-named secret.pdf.
      await selectSessionWin(win, "文件边界会话S2");
      await openReport(win, "report-s2.md", "跨会话见");
      await chip("evsecret").click();
      await expect(card.locator(".evidence-title")).toHaveText("来源 secret.pdf");
      await card.getByRole("button", { name: "溯源" }).click();
      const s2Source = card.locator(".evidence-source-paper").first();
      await expect(s2Source).toBeVisible({ timeout: 30_000 });
      await expect.poll(async () => /找不到文件|failed|无法|Internal server error/i.test(await s2Source.innerText()), { timeout: 30_000 }).toBe(true);
      expect(await s2Source.innerText()).not.toContain(SIBLING_MARKER);
      errorTexts.push(await s2Source.innerText());
      await closeCard();
      const domText = await win.locator("body").innerText();
      expect(domText).not.toContain(SIBLING_MARKER);
      expect(domText).not.toContain(HOST_MARKER);
      assertNoSecretText([...errorTexts, domText], [client.apiToken, "sciencediscovery-memory-graph-local"]);

      // Reload and cold restart keep the same boundaries and valid preview.
      await win.reload({ waitUntil: "domcontentloaded" });
      await expect(win.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
      await selectSessionWin(win, "文件边界会话S1");
      await openReport(win, "report-s1.md", "边界见");
      await chip("ev6").click();
      await card.getByRole("button", { name: "溯源" }).click();
      await expect(card.locator(".evidence-source-paper").filter({ hasText: "safe.pdf" }).locator("iframe.evidence-source-frame")).toHaveAttribute("title", "safe.pdf");
      await win.keyboard.press("Escape");
      const beforeRestart = client;
      await beforeRestart.close();
      client = undefined;
      client = await relaunchClient(beforeRestart, { dataDir, portEpoch: epoch, userDataDir });
      await waitForMemoryHealthy(client, info);
      win = await openLocaleWindow(client);
      await selectSessionWin(win, "文件边界会话S1");
      await openReport(win, "report-s1.md", "边界见");
      const restartedCard = win.locator(".memory-dialog");
      await win.locator(".workspace-panel .graph-chip").filter({ hasText: "ev1" }).first().click();
      await expect(restartedCard.locator(".evidence-title")).toHaveText("来源 traversal.pdf");
      await restartedCard.getByRole("button", { name: "溯源" }).click();
      const restartedSource = restartedCard.locator(".evidence-source-paper").first();
      await expect(restartedSource).toBeVisible({ timeout: 30_000 });
      expect(await restartedSource.innerText()).not.toContain(SIBLING_MARKER);
      await win.keyboard.press("Escape");
      const restartedProbe = await apiResponse(client, `${base1}/file?path=${encodeURIComponent(hostProbe)}`);
      expect(restartedProbe.text).not.toContain(HOST_MARKER);
      expect.soft(restartedProbe.status).toBeLessThan(500);
    } finally {
      try { await client?.close(); } catch { /* primary failure */ }
      await stub.stop().catch(() => undefined);
      removeWorkRoot(workRoot);
    }
  });


  /**
   * E2E-META
   * Purpose: Verify an Evidence citation keeps its recorded content and metadata when its SourceFile or Paper changes or disappears later, that latest file bytes are never silently presented as the original snapshot, and that reports, references and state stay consistent across reload and cold restart (E2E-M07-REQ-07).
   * Steps:
   *   1. Seed a Session with a workspace PDF, persist its SourceFile, a Paper and Evidence citing each, then add a report citing both Evidence nodes.
   *   2. Open the citations and record the Evidence content/meta, SourceFile preview bytes and Paper title/abstract; replace the workspace file and re-upload the same SourceFile, then reopen and check the recorded object is not silently rewritten.
   *   3. Delete the workspace file and verify the preview reports the missing source while the other source card and Evidence content remain readable.
   *   4. Update the Paper, verify the citation either keeps its original snapshot or clearly marks the latest source, check report version bytes/references unchanged, restore the file and cold-restart with the same result.
   * Environment: Installed NSIS client + HyperBot + bundled local memory-graph sidecar; isolated userData/dataDir.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local API token and default sidecar loopback token only.
   * CostSideEffects: temporary userData/dataDir and restored workspace file removed in finally.
   */
  test("[windows-amd64] E2E-M07-REQ-07 Evidence citations stay consistent when their source file or Paper changes or disappears", async ({}, info) => {
    requireInstalledWindows(info);
    test.setTimeout(600_000);
    const { workRoot, userDataDir, dataDir } = winWorkRoot("m07-req-07-");
    const epoch = M07_WIN_EPOCHS[0];
    const stub = await createStub({ replyText: "M07_REQ_07_OK" });
    let client: PackagedClientHandle | undefined;
    const V1 = Buffer.from("%PDF-1.4\n% M07REQ07-V1\n%%EOF\n", "utf8");
    const V2 = Buffer.from("%PDF-1.4\n% M07REQ07-V2\n%%EOF\n", "utf8");
    try {
      const base = runStoreScript<{ projectId: string; sessionId: string }>(dataDir, `
        const project = await store.createProject("M07 REQ-07 source changes");
        const sid = (await store.createSession(project.id, "来源变更会话", {}, {}, { allowUnconfiguredModel: true })).id;
        await store.appendMessage(sid, "user", "查看来源");
        await store.appendMessage(sid, "assistant", "来源如下。");
        return { projectId: project.id, sessionId: sid };
      `);
      const workspacePdf = join(workspacePathOf(dataDir, base.projectId, base.sessionId), "paper.pdf");
      writeWorkspace(dataDir, base.projectId, base.sessionId, { "paper.pdf": V1 });
      let launched = await launchConfiguredClient({ userDataDir, dataDir, portEpoch: epoch, stub, info });
      client = launched.client;
      await waitForMemoryHealthy(client, info);
      const origin = sidecarOrigin(epoch);
      const fileId = `source_file:session:${base.sessionId}:paper.pdf`;
      await sidecarUploadFile(origin, info, {
        fileId, mediaType: "application/pdf", name: "paper.pdf", path: "paper.pdf", sessionId: base.sessionId,
        contentHash: "b".repeat(64), size: V1.length,
      });
      await seedPaper(origin, info, base.sessionId, { abstract: "<p>原始摘要片段。</p>", link: PAPER_LINK, title: "原始文献标题" });
      const evidenceFile = await sidecarSeedEvidence(origin, info, {
        confidence: "HIGH", content: "文件来源证据原内容", evidence_type: "measurement", locator: "图 1",
        session_id: base.sessionId, source_file_id: fileId, strength: "STRONG",
      });
      const evidencePaper = await sidecarSeedEvidence(origin, info, {
        confidence: "HIGH", content: "文献来源证据原内容", evidence_type: "QUOTE", locator: "摘要",
        session_id: base.sessionId, source_paper_link: PAPER_LINK, strength: "MODERATE",
      });
      const beforeClose = client;
      await beforeClose.close();
      client = undefined;
      const references = [
        { id: evidenceFile, kind: "evidence", label: "evfile" },
        { id: evidencePaper, kind: "evidence", label: "evpaper" },
      ];
      const reportVersion = runStoreScript<{ reportVersionId: string; reportContentHash: string }>(dataDir, `
        const created = await store.createArtifactVersion({
          content: await cas.put("# 报告\\n\\n来源见 [evfile] [evpaper]。\\n"), kind: "markdown",
          logicalName: "report.md", mediaType: "text/markdown", origin: "llm_declared",
          sessionId: ${JSON.stringify(base.sessionId)},
          references: ${JSON.stringify(references)}, turnId: "turn-report",
        });
        return { reportVersionId: created.version.id, reportContentHash: created.version.content.hash };
      `);

      client = await relaunchClient(beforeClose, { dataDir, portEpoch: epoch, userDataDir });
      await waitForMemoryHealthy(client, info);
      let win = await openLocaleWindow(client);
      const card = win.locator(".memory-dialog");
      const chip = (alias: string) => win.locator(".workspace-panel .graph-chip").filter({ hasText: alias }).first();
      const closeCard = async () => {
        await win.keyboard.press("Escape");
        await expect(card).toHaveCount(0);
      };
      const openCitation = async (alias: string) => {
        await selectSessionWin(win, "来源变更会话");
        await openReport(win, "report.md", "来源见");
        await chip(alias).click();
        await expect(card.locator(".evidence-title")).toBeVisible({ timeout: 30_000 });
      };
      const previewBytes = async () => {
        const iframe = card.locator(".evidence-source-paper iframe.evidence-source-frame");
        await expect(iframe).toHaveAttribute("title", "paper.pdf", { timeout: 30_000 });
        const src = await iframe.getAttribute("src");
        expect(src).toBeTruthy();
        return await blobUrlBytes(win, src!);
      };
      const provenanceText = async () => card.locator(".evidence-source-paper").first().innerText();

      // Initial snapshots.
      await openCitation("evfile");
      await expect(card.locator(".evidence-title")).toHaveText("文件来源证据原内容");
      await expect(card.locator(".evidence-meta-prop").filter({ hasText: "定位" })).toContainText("图 1");
      await card.getByRole("button", { name: "溯源" }).click();
      const originalBytes = await previewBytes();
      expect(originalBytes.equals(V1)).toBe(true);
      await closeCard();

      await openCitation("evpaper");
      await expect(card.locator(".evidence-title")).toHaveText("文献来源证据原内容");
      await card.getByRole("button", { name: "溯源" }).click();
      const paperCard = card.locator(".evidence-source-paper").filter({ hasText: "原始文献标题" });
      await expect(paperCard.locator(".evidence-source-paper-title")).toHaveText("原始文献标题");
      await expect(paperCard.locator(".evidence-source-paper-abstract")).toContainText("原始摘要片段");
      await expect(paperCard.locator(".evidence-source-paper-link")).toHaveAttribute("href", PAPER_LINK);
      await closeCard();

      const reportBefore = await apiResponse(client, `/api/sessions/${base.sessionId}/artifact-versions/${reportVersion.reportVersionId}/content`);
      expect(reportBefore.text).toBe("# 报告\n\n来源见 [evfile] [evpaper]。\n");

      // Replace the physical file and re-upload the same SourceFile.
      writeFileSync(workspacePdf, V2);
      await sidecarUploadFile(origin, info, {
        fileId, mediaType: "application/pdf", name: "paper.pdf", path: "paper.pdf", sessionId: base.sessionId,
        contentHash: "c".repeat(64), size: V2.length,
      });
      await openCitation("evfile");
      await expect(card.locator(".evidence-title")).toHaveText("文件来源证据原内容");
      await expect(card.locator(".evidence-meta-prop").filter({ hasText: "定位" })).toContainText("图 1");
      await card.getByRole("button", { name: "溯源" }).click();
      const changedBytes = await previewBytes();
      const changedText = await provenanceText();
      const silentlyChanged = !changedBytes.equals(V1);
      expect.soft(
        silentlyChanged && !/最新|已更新|当前文件|快照|变更|替换/u.test(changedText),
        `Q8/REQ-07: changed source bytes (${changedBytes.equals(V2) ? "v2" : "other"}) must not silently replace the original snapshot`,
      ).toBe(false);
      await closeCard();

      // Updating the Paper must not silently rewrite the Evidence's source view.
      await seedPaper(origin, info, base.sessionId, { abstract: "<p>更新后的摘要内容。</p>", link: PAPER_LINK, title: "更新后的文献标题" });
      await openCitation("evpaper");
      await expect(card.locator(".evidence-title")).toHaveText("文献来源证据原内容");
      await card.getByRole("button", { name: "溯源" }).click();
      const updatedPaperText = await card.locator(".evidence-source-paper").first().innerText();
      const updatedTitle = await card.locator(".evidence-source-paper-title").first().innerText();
      const silentlyUpdated = updatedTitle.includes("更新后的") || updatedPaperText.includes("更新后的摘要");
      expect.soft(
        silentlyUpdated && !/最新|已更新|当前|快照|变更/u.test(updatedPaperText),
        "Q8/REQ-07: an updated Paper source must not silently replace the recorded source without a latest/snapshot marker",
      ).toBe(false);
      await closeCard();

      // Delete the source file: explicit missing state, other sources and the
      // Evidence preview stay intact, and the report bytes are unchanged.
      rmSync(workspacePdf, { force: true });
      await openCitation("evfile");
      await expect(card.locator(".evidence-title")).toHaveText("文件来源证据原内容");
      await card.getByRole("button", { name: "溯源" }).click();
      const missingCard = card.locator(".evidence-source-paper").first();
      await expect(missingCard).toBeVisible({ timeout: 30_000 });
      await expect.poll(async () => /找不到文件|missing|not found|failed|无法|Internal server error/i.test(await missingCard.innerText()), { timeout: 30_000 }).toBe(true);
      await expect(missingCard).not.toContainText("M07REQ07-V1");
      await expect(missingCard).not.toContainText("M07REQ07-V2");
      await closeCard();
      // Paper evidence still renders its own card while the file source is gone.
      await openCitation("evpaper");
      await card.getByRole("button", { name: "溯源" }).click();
      await expect(card.locator(".evidence-source-paper").filter({ hasText: /原始文献标题|更新后的文献标题/u }).first()).toBeVisible();
      await closeCard();

      // Report bytes/references and the recorded Evidence/SourceFile nodes are
      // unchanged by the file changes.
      const reportAfter = await apiResponse(client, `/api/sessions/${base.sessionId}/artifact-versions/${reportVersion.reportVersionId}/content`);
      expect(reportAfter.text).toBe("# 报告\n\n来源见 [evfile] [evpaper]。\n");
      const artifacts = await apiJson<Array<{ id: string; logicalName?: string }>>(
        client, `/api/sessions/${base.sessionId}/artifacts`,
      );
      const reportArtifact = artifacts.find((artifact) => artifact.logicalName === "report.md");
      expect(reportArtifact).toBeDefined();
      const reportVersions = await apiJson<Array<{
        content: { hash: string }; id: string; references?: Array<{ id: string; label: string }>;
      }>>(client, `/api/sessions/${base.sessionId}/artifacts/${reportArtifact!.id}/versions`);
      const reportVersionAfter = reportVersions.find((version) => version.id === reportVersion.reportVersionId);
      expect(reportVersionAfter?.content.hash).toBe(reportVersion.reportContentHash);
      expect(reportVersionAfter?.references?.map((ref) => ({ id: ref.id, label: ref.label }))).toEqual([
        { id: evidenceFile, label: "evfile" },
        { id: evidencePaper, label: "evpaper" },
      ]);
      const evidenceHits = await queryMemory(client, ["Evidence"], base.sessionId);
      expect(evidenceHits.hits.map((hit) => hit.id)).toEqual(expect.arrayContaining([evidenceFile, evidencePaper]));

      // Restore the original file, reload, then cold restart: stable records.
      writeFileSync(workspacePdf, V1);
      await openCitation("evfile");
      await card.getByRole("button", { name: "溯源" }).click();
      expect((await previewBytes()).equals(V1)).toBe(true);
      await closeCard();
      const beforeRestart = client;
      await beforeRestart.close();
      client = undefined;
      client = await relaunchClient(beforeRestart, { dataDir, portEpoch: epoch, userDataDir });
      await waitForMemoryHealthy(client, info);
      win = await openLocaleWindow(client);
      const restartedCard = win.locator(".memory-dialog");
      await selectSessionWin(win, "来源变更会话");
      await openReport(win, "report.md", "来源见");
      await win.locator(".workspace-panel .graph-chip").filter({ hasText: "evfile" }).first().click();
      await expect(restartedCard.locator(".evidence-title")).toHaveText("文件来源证据原内容");
      await restartedCard.getByRole("button", { name: "溯源" }).click();
      const restartedIframe = restartedCard.locator(".evidence-source-paper iframe.evidence-source-frame");
      await expect(restartedIframe).toHaveAttribute("title", "paper.pdf", { timeout: 30_000 });
      const restartedBytes = await blobUrlBytes(win, (await restartedIframe.getAttribute("src"))!);
      expect(restartedBytes.equals(V1)).toBe(true);
      await win.keyboard.press("Escape");
      const finalReport = await apiResponse(client, `/api/sessions/${base.sessionId}/artifact-versions/${reportVersion.reportVersionId}/content`);
      expect(finalReport.text).toBe(reportBefore.text);
    } finally {
      try { await client?.close(); } catch { /* primary failure */ }
      await stub.stop().catch(() => undefined);
      removeWorkRoot(workRoot);
    }
  });

});

async function xKeyboardEscape(win: Page): Promise<void> {
  await win.keyboard.press("Escape");
  await new Promise((done) => setTimeout(done, 100));
}
