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
 * E2E-META
 * Purpose: Deterministic auxiliary regression for scientific-memory Evidence card delete/query error classification
 *   and long/Unicode citation boundary rendering (final-case JSON E2E-M13-24); this is NOT Windows acceptance evidence.
 * Steps:
 *   1. Open a report and an Evidence card, then inject 404 node_not_found, 400 non-deletable, 409 disabled,
 *      502 unauthorized and 502 unreachable delete responses; verify each stays classified and keeps the card.
 *   2. Recover with a successful delete and confirm the remaining long/Unicode Evidence still renders safely.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; deterministic report/evidence fixture data.
 * WebSearch: none.
 * PaperSources: mock Paper provenance records only.
 * MCP: none
 * OtherExternal: none.
 * Credentials: fixture token only.
 * CostSideEffects: isolated browser state only.
 *
 * Final-case mapping: auxiliary E2E-M13-24 (realRequired=false). Windows acceptance lives in E2E-M13-WIN-16
 * (packaged-m13-03-memory-test.spec.ts).
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  TOKEN,
  TOKEN_STORAGE_KEY,
  installMockApi,
  makeSessionWithTranscript,
  type JsonRecord,
  type MockOptions,
} from "./fixtures.js";

const SESSION = "session-1";
const AT = "2026-10-01T09:00:00.000Z";

const EVIDENCE_ONE: JsonRecord = {
  label: "Evidence",
  id: "evidence-1",
  sessionId: SESSION,
  excerpt: "甲烷转化率提升至 92%",
  createdAt: AT,
  extra: {
    confidence: "high",
    content: "在 350 °C 下，甲烷转化率提升至 92%。",
    evidence_id: "evidence-1",
    evidence_type: "measurement",
    locator: "图 2",
    strength: "strong",
  },
};

const EVIDENCE_TWO: JsonRecord = {
  label: "Evidence",
  id: "evidence-2",
  sessionId: SESSION,
  excerpt: "选择性保持 88%",
  createdAt: AT,
  extra: {
    confidence: "medium",
    content: "同一温度下选择性保持 88%。",
    evidence_id: "evidence-2",
    evidence_type: "measurement",
    locator: "表 1",
    strength: "moderate",
  },
};

const REPORT_INPUT: JsonRecord = {
  label: "Artifact",
  id: "artifact-report#v1",
  sessionId: SESSION,
  excerpt: "report.md",
  createdAt: AT,
  extra: {
    artifact_id: "artifact-report",
    content_hash: "sha256:report",
    logical_name: "report.md",
    media_type: "text/markdown",
    path: "/runs/one/report.md",
    session_id: SESSION,
    version: 1,
  },
};

const DATA_ARTIFACT: JsonRecord = {
  label: "Artifact",
  id: "artifact-input#v1",
  sessionId: SESSION,
  excerpt: "previous.csv",
  createdAt: AT,
  extra: {
    artifact_id: "artifact-input",
    content_hash: "sha256:input",
    logical_name: "previous.csv",
    media_type: "text/csv",
    path: "/runs/one/previous.csv",
    session_id: SESSION,
    version: 1,
  },
};

function output(artifactId: string, versionId: string, name: string, references?: JsonRecord[], kind = "markdown", mediaType = "text/markdown") {
  return {
    artifact: {
      createdAt: AT, createdInSessionId: SESSION, createdInSessionTitle: "晶体结构分析", currentVersion: 1,
      id: artifactId, kind, logicalName: name, name, origin: "run", projectId: "project-1",
      sessionId: SESSION, updatedAt: AT,
    },
    version: {
      artifactId, content: { hash: `sha256:${artifactId}`, size: 18 }, createdAt: AT, executionRunIds: [],
      id: versionId, inputArtifactVersionIds: [], mediaType, projectId: "project-1",
      ...(references === undefined ? {} : { references }), sessionId: SESSION, sourcePath: `/runs/one/${name}`, version: 1,
    },
  };
}

const REPORT_BODY = "# 报告\n\n甲烷转化率提升 [evidence1]，选择性保持 [evidence2]。原始数据见 [artifact1]。\n";
const REPORT_REFERENCES = [
  { id: "evidence-1", kind: "evidence", label: "evidence1" },
  { id: "evidence-2", kind: "evidence", label: "evidence2" },
  { id: "artifact-input", kind: "artifact", label: "artifact1", version: 1 },
];
const REPORT_OUTPUT = output("artifact-report", "version-1", "report.md", REPORT_REFERENCES);
const DATA_OUTPUT = output("artifact-input", "data-version-1", "previous.csv", undefined, "table", "text/csv");

function memoryFixture(over: { hits?: JsonRecord[]; reason?: string } = {}): NonNullable<MockOptions["memory"]> {
  return {
    hits: over.hits ?? [EVIDENCE_ONE, EVIDENCE_TWO, REPORT_INPUT, DATA_ARTIFACT],
    ...(over.reason === undefined ? {} : { reason: over.reason }),
    chains: {},
  };
}

async function openReport(page: Page): Promise<Locator> {
  await expect(page.locator(".side-session-name").first()).toBeVisible();
  const panel = page.locator(".workspace-panel");
  if (!(await panel.isVisible().catch(() => false))) {
    await page.getByRole("button", { name: "工作区面板" }).click();
  }
  await panel.getByRole("tab", { name: "产物" }).click();
  await panel.getByRole("button", { name: "report.md" }).click();
  await expect(panel.locator(".doc-body")).toContainText("甲烷转化率提升");
  return panel;
}

test.beforeEach(async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.addInitScript(([key, token]) => {
    localStorage.setItem(key, token);
    localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN");
  }, [TOKEN_STORAGE_KEY, TOKEN] as const);
});

test("E2E-M13-24 delete errors are classified precisely, keep the card, and boundary citation data renders safely", async ({ page }) => {
  const longExcerpt = `长证据-${"证".repeat(600)}`;
  const UNICODE_EVIDENCE: JsonRecord = {
    label: "Evidence",
    id: `证据-${"ξ".repeat(200)}`,
    sessionId: SESSION,
    excerpt: longExcerpt,
    createdAt: AT,
    extra: {
      content: longExcerpt,
      evidence_id: `证据-${"ξ".repeat(200)}`,
      evidence_type: "measurement",
    },
  };
  const references = [
    ...REPORT_REFERENCES,
    { id: String(UNICODE_EVIDENCE.id), kind: "evidence", label: "evidence3" },
  ];
  const report = output("artifact-report-long", "version-long", "report.md", references);
  const mock = await installMockApi(page, {
    artifactContents: { "version-long": `${REPORT_BODY}\n长证据 [evidence3]。\n` },
    artifactsBySession: { [SESSION]: [report, DATA_OUTPUT] },
    memory: memoryFixture({ hits: [EVIDENCE_ONE, EVIDENCE_TWO, UNICODE_EVIDENCE, REPORT_INPUT] }),
    sessions: [makeSessionWithTranscript()],
  });
  let mode: { error?: string; code?: string; status: number } = { status: 200 };
  let deleteCalls = 0;
  await page.route("**/api/memory/delete/node", async (route) => {
    deleteCalls += 1;
    if (mode.status === 200) return route.fallback();
    return route.fulfill({ body: JSON.stringify({ error: mode.error, code: mode.code }), contentType: "application/json", status: mode.status });
  });
  try {
    await page.goto("/");
    const panel = await openReport(page);
    const chip = panel.locator(".graph-chip").nth(0);
    await chip.click();
    const card = page.locator(".memory-dialog");
    await expect(card).toBeVisible();
    const deleteAction = card.getByRole("button", { name: "删除这条记忆" });

    const confirmDelete = async () => {
      await deleteAction.click();
      const confirm = page.locator(".modal-panel").filter({ hasText: "删除这条记忆？" });
      await confirm.getByRole("button", { name: "删除", exact: true }).click();
    };

    // Each failure is classified, leaves the card/record intact, and does not pretend success.
    mode = { code: "node_not_found", error: "Memory node not found", status: 404 };
    await confirmDelete();
    await expect(card.locator(".memory-delete-error")).toContainText("删除失败。");
    await expect(card.locator(".memory-delete-error")).toContainText("Memory node not found");
    await expect(card).toBeVisible();
    await expect(card.locator(".evidence-content-text")).toHaveText("在 350 °C 下，甲烷转化率提升至 92%。");

    mode = { code: "node_type_not_deletable", error: "Memory node type is not deletable", status: 400 };
    await confirmDelete();
    await expect(card.locator(".memory-delete-error")).toContainText("Memory node type is not deletable");
    await expect(card).toBeVisible();

    mode = { code: "memory_graph_disabled", error: "Scientific memory is not enabled", status: 409 };
    await confirmDelete();
    await expect(card.locator(".memory-delete-error")).toContainText("Scientific memory is not enabled");
    await expect(card).toBeVisible();

    // 502 unauthorized uses the credential copy rather than a plain timeout.
    mode = { code: "memory_graph_unauthorized", error: "memory graph rejected the internal token", status: 502 };
    await confirmDelete();
    await expect(card.locator(".memory-delete-error")).toContainText("记忆服务有响应，但拒绝了本机 API 使用的内部令牌");
    await expect(card.locator(".memory-delete-error")).not.toContainText("暂时读不到科学记忆");

    mode = { code: "memory_graph_unreachable", error: "memory graph unreachable", status: 502 };
    await confirmDelete();
    await expect(card.locator(".memory-delete-error")).toContainText("memory graph unreachable");
    await expect(card).toBeVisible();
    expect(deleteCalls).toBe(5);

    // Recovery: once the sidecar accepts, the same card deletes the record.
    mode = { status: 200 };
    await confirmDelete();
    await expect(card).toHaveCount(0);
    await expect.poll(() => deleteCalls).toBe(6);
    const lastDelete = mock.calls.filter((call) => call.path === "/api/memory/delete/node").at(-1);
    expect(JSON.parse(lastDelete!.body!)).toEqual({
      node_id: "evidence-1", node_type: "Evidence", session_id: SESSION,
    });

    // The deleted citation is not found; long/Unicode evidence still renders within the viewport without overflow.
    await chip.click();
    await expect(page.locator(".memory-dialog")).toContainText("没有找到这条记忆");
    await page.keyboard.press("Escape");
    await panel.locator(".graph-chip").nth(1).click();
    await expect(page.locator(".memory-dialog .evidence-content-text")).toHaveText("同一温度下选择性保持 88%。");
    await page.keyboard.press("Escape");
    await panel.locator(".graph-chip").nth(3).click();
    const longCard = page.locator(".memory-dialog");
    await expect(longCard).toBeVisible();
    await expect(longCard.locator(".evidence-content-text")).toContainText("长证据-");
    expect(await longCard.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await page.keyboard.press("Escape");
  } finally {
    await page.unroute("**/api/memory/delete/node");
  }
});
