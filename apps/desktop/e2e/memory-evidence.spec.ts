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
 * E2E-META
 * Purpose: Keep the deterministic UI regression for every citation source type, WebPage provenance card, metadata and cross-session shared-id resolution against the mocked API fixture (E2E-M07-15); Windows installed real journeys are the acceptance evidence.
 * Steps:
 *   1. Open a report citing Evidence, SourceFile, DbRecord, WebPage, Paper, uploaded files and cross-session Evidence; read preview, provenance and meta fields, including the WebPage card (E2E-M07-15).
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; model behavior is deterministic fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: fixture access token only
 * CostSideEffects: isolated browser state only
 */
import { expect, test, type Page } from "@playwright/test";

import {
  TOKEN,
  TOKEN_STORAGE_KEY,
  installMockApi,
  makeSessionWithTranscript,
  type JsonRecord,
  type MockOptions,
} from "./fixtures.js";

const SESSION = "session-1";
const OTHER_SESSION = "session-2";
const TITLE = "证据会话";

const REPORT_OUTPUT: JsonRecord = {
  artifact: {
    createdAt: "2026-10-01T08:00:00.000Z",
    createdInSessionId: SESSION,
    createdInSessionTitle: TITLE,
    currentVersion: 1,
    id: "artifact-report",
    kind: "markdown",
    logicalName: "report.md",
    name: "report.md",
    origin: "run",
    projectId: "project-1",
    sessionId: SESSION,
    updatedAt: "2026-10-01T09:00:00.000Z",
  },
  version: {
    artifactId: "artifact-report",
    content: { hash: "sha256:report", size: 18 },
    createdAt: "2026-10-01T09:00:00.000Z",
    executionRunIds: [],
    id: "report-version-1",
    inputArtifactVersionIds: [],
    mediaType: "text/markdown",
    projectId: "project-1",
    sessionId: SESSION,
    sourcePath: "/runs/one/report.md",
    version: 1,
  },
};

function reportOptions(body: string, references: JsonRecord[]): MockOptions {
  return {
    artifactContents: { "report-version-1": body },
    artifactsBySession: { [SESSION]: [{ ...REPORT_OUTPUT, version: { ...REPORT_OUTPUT.version, references } }] },
    sessions: [makeSessionWithTranscript({ id: SESSION, title: TITLE })],
  };
}

async function openReport(page: Page, bodyText = "甲烷转化率提升"): Promise<void> {
  const head = page.locator(".task-head-title");
  if (!(await head.isVisible().catch(() => false)) || await head.textContent() !== TITLE) {
    await page.locator(".side-session-name", { hasText: TITLE }).click();
  }
  await expect(head).toHaveText(TITLE);
  const panel = page.locator(".workspace-panel");
  if (!(await panel.isVisible().catch(() => false))) await page.getByRole("button", { name: "工作区面板" }).click();
  await expect(panel).toBeVisible();
  await panel.getByRole("tab", { name: "产物" }).click();
  await panel.getByRole("button", { name: "report.md" }).click();
  await expect(panel.locator(".doc-body")).toContainText(bodyText);
}

function chain(nodes: JsonRecord[]): JsonRecord {
  return { edges: [], nodes, total: nodes.length, truncated: false };
}

function callsTo(mock: { calls: { body?: string; path: string }[] }, path: string): JsonRecord[] {
  return mock.calls.filter((call) => call.path === path);
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ height: 900, width: 1280 });
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

test("E2E-M07-15 an Evidence citation renders every source type, metadata and a cross-session shared id", async ({ page }) => {
  test.setTimeout(90_000);
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nWQAAAAASUVORK5CYII=", "base64");

  const EVIDENCE: JsonRecord = {
    label: "Evidence",
    id: "evidence-1",
    sessionId: SESSION,
    excerpt: "甲烷转化率提升至 92%",
    createdAt: "2026-10-01T10:00:00.000Z",
    extra: {
      confidence: "high",
      content: "在 350 °C 下，甲烷转化率提升至 92%。",
      evidence_id: "evidence-1",
      evidence_type: "measurement",
      locator: "图 2",
      source_excerpt: "Figure 2 reports 92% conversion at 350 °C.",
      strength: "strong",
    },
  };
  const CROSS: JsonRecord = {
    label: "Evidence",
    id: "evidence-cross",
    sessionId: OTHER_SESSION,
    excerpt: "跨会话证据",
    createdAt: "2026-10-01T10:30:00.000Z",
    extra: { content: "来自上一会话的证据内容。", evidence_id: "evidence-cross", evidence_type: "observation", locator: "表 1" },
  };
  const SOURCE_IMAGE: JsonRecord = {
    label: "SourceFile",
    id: `source_file:session:${SESSION}:image.png`,
    excerpt: "image.png",
    createdAt: "2026-10-01T09:10:00.000Z",
    extra: { name: "image.png", path: "image.png", media_type: "image/png", link: "https://example.org/img" },
  };
  const DBRECORD: JsonRecord = {
    label: "DbRecord",
    id: "db-record-1",
    excerpt: "数据库记录",
    createdAt: "2026-10-01T09:20:00.000Z",
    extra: {
      identifier: "DR-2026-001",
      media_type: "text/csv",
      name: "主数据记录",
      path: "records/DR-2026-001.csv",
      title: "主数据记录",
      url: "javascript:alert(1)",
    },
  };
  const PAPER: JsonRecord = {
    label: "Paper",
    id: "paper-1",
    extra: {
      abstract: "<h4>Results</h4><p>Nickel catalysts reach 92% conversion at 350 °C.</p>",
      identifier: "10.1000/example",
      link: "https://europepmc.org/article/MED/1",
      title: "A paper on &lt;i&gt;methane&lt;/i&gt;",
    },
  };
  const WEBPAGE: JsonRecord = {
    label: "WebPage",
    id: "web-1",
    extra: { link: "https://example.org/page", snippet: "网页摘要内容", title: "网页标题" },
  };
  const CSV_SOURCE: JsonRecord = {
    label: "SourceFile",
    id: `source_file:session:${SESSION}:data.csv`,
    extra: { name: "data.csv", path: "data.csv" },
  };
  const PDF_SOURCE: JsonRecord = {
    label: "SourceFile",
    id: `source_file:session:${SESSION}:paper.pdf`,
    extra: { name: "paper.pdf", path: "paper.pdf" },
  };
  const CODE: JsonRecord = { label: "Code", id: "code-1", extra: { code_id: "codeq", tool: "python" } };

  const references = [
    { id: "evidence-1", kind: "evidence", label: "evidence1" },
    { id: "evidence-cross", kind: "evidence", label: "evidence2" },
    { id: SOURCE_IMAGE.id, kind: "sourcefile", label: "sourcefile1" },
    { id: "db-record-1", kind: "dbrecord", label: "dbrecord1" },
  ];
  const memory: MockOptions["memory"] = {
    hits: [EVIDENCE, SOURCE_IMAGE, DBRECORD],
    pages: {
      [`${SESSION}|Evidence`]: { hits: [EVIDENCE] },
      "unscoped|Evidence": { hits: [EVIDENCE, CROSS] },
      [`${SESSION}|SourceFile`]: { hits: [SOURCE_IMAGE] },
      [`${SESSION}|DbRecord`]: { hits: [DBRECORD] },
    },
    chains: {
      "evidence-1|viewSourcePaper": chain([EVIDENCE, PAPER, WEBPAGE, SOURCE_IMAGE, CSV_SOURCE, PDF_SOURCE, CODE]),
      "evidence-cross|viewSourcePaper": chain([CROSS, PAPER]),
    },
  };
  const mock = await installMockApi(page, {
    ...reportOptions("# 报告\n\n甲烷转化率提升 [evidence1] [evidence2] [sourcefile1] [dbrecord1]。\n", references),
    fileContents: {
      "data.csv": { body: "a,b\n1,2\n", contentType: "text/csv" },
      "image.png": { body: PNG, contentType: "image/png" },
      "paper.pdf": { body: "%PDF-1.4\n%%EOF\n", contentType: "application/pdf" },
    },
    memory,
  });
  await page.goto("/");
  await openReport(page);

  const chip = (alias: string) => page.locator(".workspace-panel .graph-chip").filter({ hasText: alias });
  const dialog = page.locator(".memory-dialog");

  // Evidence preview shows the claim and excerpt with all recorded metadata.
  await chip("evidence1").click();
  await expect(dialog.locator(".memory-kind-chip")).toHaveText("证据");
  await expect(dialog.locator(".evidence-title")).toHaveText("在 350 °C 下，甲烷转化率提升至 92%。");
  await expect(dialog.locator(".evidence-content-label")).toHaveText(["证据内容", "来源摘录"]);
  await expect(dialog.locator(".evidence-content-text")).toHaveText([
    "在 350 °C 下，甲烷转化率提升至 92%。",
    "Figure 2 reports 92% conversion at 350 °C.",
  ]);
  await expect(dialog.locator(".evidence-meta-prop").filter({ hasText: "证据类型" })).toContainText("measurement");
  await expect(dialog.locator(".evidence-meta-prop").filter({ hasText: "定位" })).toContainText("图 2");
  await expect(dialog.locator(".evidence-meta-prop").filter({ hasText: "置信度" })).toContainText("high");
  await expect(dialog.locator(".evidence-meta-prop").filter({ hasText: "记录时间" })).toContainText(/\S/u);
  const firstRead = callsTo(mock, "/api/memory/query/by-node-type").at(-1);
  expect(JSON.parse(firstRead!.body!)).toEqual({ node_types: ["Evidence"], session_id: SESSION });

  // 溯源 renders one card per upstream source in Paper, SourceFile, WebPage, other order.
  await dialog.getByRole("button", { name: "溯源" }).click();
  const cards = dialog.locator(".evidence-source-paper");
  await expect(cards.locator(".evidence-source-paper-label")).toHaveText(["文献", "上传文件", "上传文件", "上传文件", "网页", "代码"]);
  const paper = cards.filter({ hasText: "A paper on methane" });
  await expect(paper.locator(".evidence-source-paper-title")).toHaveText("A paper on methane");
  await expect(paper.locator(".evidence-source-paper-abstract")).toHaveText("Nickel catalysts reach 92% conversion at 350 °C.");
  await expect(paper.locator(".evidence-source-paper-link")).toHaveText("https://europepmc.org/article/MED/1");
  await expect(paper).not.toContainText("<h4>");
  const web = cards.filter({ hasText: "网页标题" });
  await expect(web.locator(".evidence-source-paper-abstract")).toHaveText("网页摘要内容");
  await expect(web.locator(".evidence-source-paper-link")).toHaveText("https://example.org/page");
  const image = cards.filter({ hasText: "image.png" });
  await expect(image.locator("img.evidence-source-image")).toHaveAttribute("alt", "image.png");
  await expect.poll(() => image.locator("img.evidence-source-image").evaluate((element: HTMLImageElement) => element.naturalWidth)).toBeGreaterThan(0);
  const pdf = cards.filter({ hasText: "paper.pdf" });
  await expect(pdf.locator("iframe.evidence-source-frame")).toHaveAttribute("title", "paper.pdf");
  const csv = cards.filter({ hasText: "data.csv" });
  const download = csv.locator("a.evidence-source-paper-link");
  await expect(download).toHaveText("下载 data.csv");
  await expect(download).toHaveAttribute("download", "data.csv");
  await expect(csv).toContainText("text/csv");
  const codeCard = cards.filter({ hasText: "python" });
  await expect(codeCard.locator(".evidence-source-paper-title")).toHaveText("python");
  // The Evidence node itself is never one of its own sources.
  await expect(cards.filter({ hasText: "在 350 °C 下，甲烷转化率提升至 92%。" })).toHaveCount(0);
  const chainCall = callsTo(mock, "/api/memory/query/chain").at(-1);
  expect(JSON.parse(chainCall!.body!)).toEqual({ kind: "viewSourcePaper", node_id: "evidence-1", session_id: SESSION });
  await page.keyboard.press("Escape");

  // Direct SourceFile and DbRecord citations show the record's own fields; only
  // http(s) links become anchors.
  await chip("sourcefile1").click();
  await expect(dialog.locator(".memory-kind-chip")).toHaveText("文件");
  await expect(dialog.locator(".evidence-title")).toHaveText("image.png");
  await expect(dialog.locator(".memory-fact").filter({ hasText: "名称" })).toContainText("image.png");
  await expect(dialog.locator(".memory-fact").filter({ hasText: "路径" })).toContainText("image.png");
  await expect(dialog.locator(".memory-fact").filter({ hasText: "媒体类型" })).toContainText("image/png");
  await expect(dialog.locator(".memory-fact").filter({ hasText: "来源" }).locator("a")).toHaveAttribute("href", "https://example.org/img");
  await expect(dialog.getByRole("button", { name: "删除这条记忆" })).toHaveCount(0);
  await page.keyboard.press("Escape");

  await chip("dbrecord1").click();
  await expect(dialog.locator(".memory-kind-chip")).toHaveText("数据记录");
  await expect(dialog.locator(".evidence-title")).toHaveText("主数据记录");
  await expect(dialog.locator(".memory-fact").filter({ hasText: "定位" })).toContainText("DR-2026-001");
  await expect(dialog.locator(".memory-fact").filter({ hasText: "路径" })).toContainText("records/DR-2026-001.csv");
  await expect(dialog.locator(".memory-fact").filter({ hasText: "媒体类型" })).toContainText("text/csv");
  await expect(dialog.locator(".memory-fact").filter({ hasText: "记录时间" })).toContainText(/\S/u);
  await expect(dialog.locator(".memory-facts a")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "删除这条记忆" })).toHaveCount(0);
  await page.keyboard.press("Escape");

  // A citation with no Session is first read in the report's Session, then
  // once without a Session, and lands on the cross-session Evidence.
  await chip("evidence2").click();
  await expect(dialog.locator(".evidence-title")).toHaveText("来自上一会话的证据内容。");
  await expect(dialog.locator(".evidence-content-text")).toHaveText("来自上一会话的证据内容。");
  const evidenceReads = mock.calls
    .map((call, index) => ({ body: call.path === "/api/memory/query/by-node-type" ? JSON.parse(call.body!) : undefined, index, path: call.path }))
    .filter((entry) => entry.body?.node_types?.[0] === "Evidence");
  const unscoped = evidenceReads.find((entry) => entry.body.session_id === undefined);
  expect(unscoped, "a citation without session_id tries an unscoped Evidence read").toBeDefined();
  const before = evidenceReads.find((entry) => entry.index < unscoped!.index && entry.body.session_id === SESSION);
  expect(before, "the scoped read comes before the unscoped read").toBeDefined();

  // Its provenance chain is read in the node's own Session.
  await dialog.getByRole("button", { name: "溯源" }).click();
  await expect(dialog.locator(".evidence-source-paper")).toHaveCount(1);
  const crossChainCall = callsTo(mock, "/api/memory/query/chain").at(-1);
  expect(JSON.parse(crossChainCall!.body!)).toEqual({
    kind: "viewSourcePaper",
    node_id: "evidence-cross",
    session_id: OTHER_SESSION,
  });
  expect(pageErrors).toEqual([]);
});
