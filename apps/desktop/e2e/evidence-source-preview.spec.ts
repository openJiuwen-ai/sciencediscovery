/**
 * E2E-META
 * Purpose: Verify Option A Evidence source-file preview semantics in the full Desktop app: the cited snapshot is resolved first even when a newer artifact version exists or the workspace file changed, a fallback shows latest/current bytes only with an explicit drift/cited-snapshot-unavailable label, and a missing source shows an explicit missing state (adapted from archived E2E-M07-REQ-07, Issue #3027).
 * Steps:
 *   1. Open a report citation's provenance tab for a SourceFile whose content_hash matches artifact version 1 while version 2 exists and the workspace file holds version 2 bytes; assert the previewed blob is the cited v1 bytes and the snapshot indicator is shown.
 *   2. Open a cited SourceFile whose workspace bytes were edited and no artifact version matches the recorded content_hash; assert the previewed blob is the current bytes and the latest/drift indicator is shown.
 *   3. Open a cited SourceFile whose workspace file is missing and has no snapshot; assert the missing-source state is shown and no stale bytes render.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks; Chromium.
 * Type: mocked
 * LLM: none; model behavior is deterministic fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: fixture token only
 * CostSideEffects: isolated browser records only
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
import { expect, test, type Locator, type Page } from "@playwright/test";
import { createHash } from "node:crypto";

import {
  TOKEN,
  TOKEN_STORAGE_KEY,
  installMockApi,
  makeSessionWithTranscript,
  type JsonRecord,
  type MockOptions,
} from "./fixtures.js";

const SESSION = "session-1";
const REPORT_ID = "artifact-report";
const SOURCE_ID = "artifact-source";
const REPORT_BODY = "# Report\n\nSource cited [evidence1].\n";

const V1 = "%PDF-1.4\n% M07REQ07-V1-CITED\n%%EOF\n";
const V2 = "%PDF-1.4\n% M07REQ07-V2-LATEST\n%%EOF\n";
const HASH_V1 = createHash("sha256").update(V1, "utf8").digest("hex");
const HASH_V2 = createHash("sha256").update(V2, "utf8").digest("hex");

const EVIDENCE: JsonRecord = {
  createdAt: "2026-10-01T10:00:00.000Z",
  excerpt: "Cited source file claim",
  extra: {
    confidence: "high",
    content: "The cited source file supports this claim.",
    evidence_id: "evidence-1",
    evidence_type: "measurement",
    locator: "Table 1",
  },
  id: "evidence-1",
  label: "Evidence",
  sessionId: SESSION,
};

const REPORT_ARTIFACT: JsonRecord = {
  createdAt: "2026-10-01T08:00:00.000Z",
  createdInSessionId: SESSION,
  createdInSessionTitle: "晶体结构分析",
  currentVersion: 1,
  id: REPORT_ID,
  kind: "report",
  logicalName: "report.md",
  name: "report.md",
  origin: "llm_declared",
  projectId: "project-1",
  sessionId: SESSION,
  updatedAt: "2026-10-01T09:00:00.000Z",
};

const REPORT_OUTPUT: JsonRecord = {
  artifact: REPORT_ARTIFACT,
  version: {
    artifactId: REPORT_ID,
    content: { hash: "sha256:report-hash", size: REPORT_BODY.length },
    createdAt: "2026-10-01T09:00:00.000Z",
    executionRunIds: ["run-1"],
    id: "report-v1",
    inputArtifactVersionIds: [],
    mediaType: "text/markdown",
    projectId: "project-1",
    references: [{ id: EVIDENCE.id, kind: "evidence", label: "evidence1" }],
    sessionId: SESSION,
    sourcePath: "report.md",
    turnId: "run-1",
    version: 1,
  },
};

const SOURCE_ARTIFACT: JsonRecord = {
  createdAt: "2026-10-01T08:10:00.000Z",
  createdInSessionId: SESSION,
  createdInSessionTitle: "晶体结构分析",
  currentVersion: 2,
  id: SOURCE_ID,
  kind: "other",
  logicalName: "data.pdf",
  name: "data.pdf",
  origin: "user_upload",
  projectId: "project-1",
  sessionId: SESSION,
  updatedAt: "2026-10-01T09:10:00.000Z",
};

function sourceVersion(version: number, hash: string, bytes: string): JsonRecord {
  return {
    artifactId: SOURCE_ID,
    content: { hash, size: bytes.length },
    createdAt: version === 1 ? "2026-10-01T08:10:00.000Z" : "2026-10-01T09:10:00.000Z",
    executionRunIds: [],
    id: `source-v${version}`,
    inputArtifactVersionIds: [],
    mediaType: "application/pdf",
    projectId: "project-1",
    sessionId: SESSION,
    sourcePath: "data.pdf",
    version,
  };
}

function sourceFile(extra: JsonRecord): JsonRecord {
  return {
    extra: { name: "data.pdf", path: "data.pdf", ...extra },
    id: `source_file:session:${SESSION}:data.pdf`,
    label: "SourceFile",
    sessionId: SESSION,
  };
}

function chain(source: JsonRecord): JsonRecord {
  return { edges: [], nodes: [EVIDENCE, source], total: 2, truncated: false };
}

function memory(source: JsonRecord): NonNullable<MockOptions["memory"]> {
  return {
    chains: { "evidence-1|viewSourcePaper": chain(source) },
    hits: [EVIDENCE],
  };
}

async function blobBytes(page: Page, blobUrl: string): Promise<Buffer> {
  const bytes = await page.evaluate(async (href) => (
    Array.from(new Uint8Array(await (await fetch(href)).arrayBuffer()))
  ), blobUrl);
  return Buffer.from(bytes);
}

async function openProvenance(page: Page, locale: string): Promise<Locator> {
  const en = locale === "en";
  await page.getByRole("button", { name: en ? "Workspace panel" : "工作区面板" }).click();
  const panel = page.locator(".workspace-panel");
  await panel.getByRole("tab", { name: en ? "Artifacts" : "产物" }).click();
  await panel.getByRole("button", { name: "report.md" }).click();
  await expect(panel.locator(".doc-body")).toContainText("Source cited");
  await panel.locator(".graph-chip").filter({ hasText: "evidence1" }).click();
  const card = page.locator(".memory-dialog");
  await expect(card).toBeVisible();
  await card.getByRole("button", { name: en ? "Provenance" : "溯源" }).click();
  await expect(card.locator(".evidence-source-paper")).toHaveCount(1);
  return card;
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

for (const locale of ["zh-CN", "en"] as const) {
  const en = locale === "en";
  test(`E2E-M07-REQ-07 snapshot preview wins over newer version and edited workspace (${locale})`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 950 });
    await page.addInitScript((value) => localStorage.setItem("sciencediscovery-desktop:locale", value), locale);
    const source = sourceFile({ content_hash: HASH_V1 });
    const mock = await installMockApi(page, {
      artifactContents: {
        "report-v1": REPORT_BODY,
        "source-v1": V1,
        "source-v2": V2,
      },
      artifactVersions: {
        [`${SESSION}|${SOURCE_ID}`]: [
          sourceVersion(1, HASH_V1, V1),
          sourceVersion(2, HASH_V2, V2),
        ],
      },
      artifactsBySession: { [SESSION]: [REPORT_OUTPUT] },
      fileContents: { "data.pdf": { body: V2, contentType: "application/pdf" } },
      memory: memory(source),
      sessionArtifacts: { [SESSION]: [REPORT_ARTIFACT, SOURCE_ARTIFACT] },
      sessions: [makeSessionWithTranscript()],
    });
    await page.goto("/");
    const card = await openProvenance(page, locale);
    const iframe = card.locator("iframe.evidence-source-frame");
    await expect(iframe).toHaveAttribute("title", "data.pdf");
    const src = await iframe.getAttribute("src");
    expect(src).toBeTruthy();
    expect((await blobBytes(page, src!)).equals(Buffer.from(V1))).toBe(true);
    const notice = card.locator(".evidence-source-notice");
    await expect(notice).toHaveAttribute("data-source-state", "snapshot");
    await expect(notice).toHaveText(en ? "Showing the cited snapshot." : "正在显示引用时的快照。");
    expect(mock.calls.filter((call) => call.path.endsWith("/artifact-versions/source-v2/content"))).toHaveLength(0);
  });

  test(`E2E-M07-REQ-07 edited workspace without a snapshot labels latest/drift (${locale})`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 950 });
    await page.addInitScript((value) => localStorage.setItem("sciencediscovery-desktop:locale", value), locale);
    const source = sourceFile({ content_hash: HASH_V1 });
    await installMockApi(page, {
      artifactContents: { "report-v1": REPORT_BODY },
      artifactsBySession: { [SESSION]: [REPORT_OUTPUT] },
      fileContents: { "data.pdf": { body: V2, contentType: "application/pdf" } },
      memory: memory(source),
      sessionArtifacts: { [SESSION]: [REPORT_ARTIFACT] },
      sessions: [makeSessionWithTranscript()],
    });
    await page.goto("/");
    const card = await openProvenance(page, locale);
    const iframe = card.locator("iframe.evidence-source-frame");
    await expect(iframe).toHaveAttribute("title", "data.pdf");
    const src = await iframe.getAttribute("src");
    expect(src).toBeTruthy();
    expect((await blobBytes(page, src!)).equals(Buffer.from(V2))).toBe(true);
    const notice = card.locator(".evidence-source-notice");
    await expect(notice).toHaveAttribute("data-source-state", "latest");
    await expect(notice).toHaveText(en
      ? "The cited snapshot is unavailable; showing the latest content, which may have changed."
      : "引用的快照不可用，当前显示最新内容（可能已变更）。");
  });

  test(`E2E-M07-REQ-07 missing source shows missing state without stale bytes (${locale})`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 950 });
    await page.addInitScript((value) => localStorage.setItem("sciencediscovery-desktop:locale", value), locale);
    const source = sourceFile({
      content_hash: HASH_V1,
      name: "missing.pdf",
      path: "missing.pdf",
    });
    await installMockApi(page, {
      artifactContents: { "report-v1": REPORT_BODY },
      artifactsBySession: { [SESSION]: [REPORT_OUTPUT] },
      fail: {
        message: "Workspace file not found",
        method: "GET",
        path: `/api/sessions/${SESSION}/file`,
        status: 404,
      },
      memory: memory(source),
      sessionArtifacts: { [SESSION]: [REPORT_ARTIFACT] },
      sessions: [makeSessionWithTranscript()],
    });
    await page.goto("/");
    const card = await openProvenance(page, locale);
    const sourceCard = card.locator(".evidence-source-paper").first();
    await expect(sourceCard.locator(".evidence-source-notice")).toHaveCount(0);
    await expect(sourceCard).toContainText(en ? "missing.pdf could not be found." : "找不到文件 missing.pdf。");
    await expect(sourceCard).not.toContainText("M07REQ07-V1-CITED");
    await expect(sourceCard).not.toContainText("M07REQ07-V2-LATEST");
  });
}
