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
 * Purpose: Exercise scientific-memory citations, the memory switch, delete cancellation/confirmation and delete-error
 *   classification in the Desktop UI.
 * Steps:
 *   1. Open a report, inspect an Evidence citation's preview and provenance, open the artifact citation dialog, and
 *      delete one Evidence while keeping other evidence, artifacts and the report usable.
 *   2. Toggle 设置 › 科学记忆 off/on, verify the status row visibility, reload persistence and delete cancellation.
 *   3. Inject 404/400/409/502 delete answers and malformed/long citation data and verify the UI classifies each error
 *      without dropping the card or dirtying the record.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; deterministic report/evidence fixture data.
 * WebSearch: none.
 * PaperSources: mock Paper provenance records only.
 * MCP: none.
 * OtherExternal: none.
 * Credentials: fixture token only.
 * CostSideEffects: isolated browser state only.
 *
 * Case coverage for M13-03 正/态/边 (E2E-M13-22 is the real-model case in e2e-m13-real.spec.ts):
 *   implemented here: E2E-M13-21, E2E-M13-23, E2E-M13-24
 *   pending dimensions (not implemented in this change): 并 / 故 / 权 / 存
 *     E2E-M13-25 (并), E2E-M13-26 (故), E2E-M13-27 (权), E2E-M13-28 (存)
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
import { openSettingsGroup } from "./m13-fixtures.js";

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
    logical_name: "previous.csv",
    media_type: "text/csv",
    path: "/runs/one/previous.csv",
    session_id: SESSION,
    version: 1,
  },
};

const PAPER: JsonRecord = {
  label: "Paper",
  id: "paper-1",
  extra: {
    abstract: "<h4>Results</h4><p>Methane conversion rises with temperature up to 350 °C.</p>",
    identifier: "10.1000/example",
    link: "https://europepmc.org/article/MED/12345678",
    title: "A paper on methane",
  },
};

function chain(nodes: JsonRecord[]): JsonRecord {
  return { edges: [], nodes, total: nodes.length, truncated: false };
}

const REPORT_BODY = "# 报告\n\n甲烷转化率提升 [evidence1]，选择性保持 [evidence2]。原始数据见 [artifact1]。\n";

const REPORT_REFERENCES = [
  { id: "evidence-1", kind: "evidence", label: "evidence1" },
  { id: "evidence-2", kind: "evidence", label: "evidence2" },
  { id: "artifact-input", kind: "artifact", label: "artifact1", version: 1 },
];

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

const REPORT_OUTPUT = output("artifact-report", "version-1", "report.md", REPORT_REFERENCES);
const DATA_OUTPUT = output("artifact-input", "data-version-1", "previous.csv", undefined, "table", "text/csv");

function memoryFixture(over: { hits?: JsonRecord[]; reason?: string; chains?: Record<string, JsonRecord> } = {}): NonNullable<MockOptions["memory"]> {
  return {
    hits: over.hits ?? [EVIDENCE_ONE, EVIDENCE_TWO, REPORT_INPUT, DATA_ARTIFACT],
    ...(over.reason === undefined ? {} : { reason: over.reason }),
    chains: over.chains ?? {
      "evidence-1|viewSourcePaper": chain([EVIDENCE_ONE, PAPER]),
      "evidence-2|viewSourcePaper": chain([EVIDENCE_TWO]),
    },
  };
}

function baseOptions(memory: NonNullable<MockOptions["memory"]> = memoryFixture()): MockOptions {
  return {
    artifactContents: {
      "version-1": REPORT_BODY,
      "data-version-1": "样品,强度\nA,12.5\n",
    },
    artifactsBySession: { [SESSION]: [REPORT_OUTPUT, DATA_OUTPUT] },
    artifactVersions: { [`${SESSION}|artifact-input`]: [DATA_OUTPUT.version] },
    memory,
    sessions: [makeSessionWithTranscript()],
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

test("E2E-M13-21 evidence and artifact citations open their cards, and deleting one evidence keeps the rest usable", async ({ page }) => {
  const mock = await installMockApi(page, baseOptions());
  await page.goto("/");
  const panel = await openReport(page);
  const chips = panel.locator(".graph-chip");
  await expect(chips).toHaveText(["evidence1", "evidence2", "artifact1"]);

  // Evidence card: preview + provenance tabs, fields from the hit, source link.
  await chips.nth(0).click();
  let dialog = page.locator(".memory-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.locator(".memory-kind-chip")).toHaveText("证据");
  await expect(dialog.getByRole("button", { name: "预览" })).toHaveAttribute("aria-pressed", "true");
  await expect(dialog.getByRole("button", { name: "溯源" })).toBeVisible();
  await expect(dialog.locator(".evidence-content-text")).toHaveText("在 350 °C 下，甲烷转化率提升至 92%。");
  await expect(dialog.locator(".evidence-meta-prop").filter({ hasText: "图 2" })).toHaveCount(1);
  await expect(dialog.locator(".evidence-meta-prop").filter({ hasText: "measurement" })).toHaveCount(1);
  await dialog.getByRole("button", { name: "溯源" }).click();
  await expect(dialog.locator(".evidence-source-paper")).toHaveCount(1);
  await expect(dialog.locator(".evidence-source-paper-link")).toHaveText("https://europepmc.org/article/MED/12345678");
  const chainCalls = mock.calls.filter((call) => call.path === "/api/memory/query/chain");
  expect(chainCalls).toHaveLength(1);
  expect(JSON.parse(chainCalls[0]!.body!)).toEqual({
    kind: "viewSourcePaper", node_id: "evidence-1", session_id: SESSION,
  });

  // Closing and reopening the same citation renders the same record.
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await chips.nth(1).click();
  dialog = page.locator(".memory-dialog");
  await expect(dialog.locator(".evidence-content-text")).toHaveText("同一温度下选择性保持 88%。");
  await page.keyboard.press("Escape");

  // The artifact chip opens the artifact itself, not an Evidence card, and
  // offers no memory delete button.
  await chips.nth(2).click();
  const artifactDialog = page.locator(".artifact-dialog");
  await expect(artifactDialog).toBeVisible();
  await expect(artifactDialog.locator("h2")).toHaveText("previous.csv");
  await expect(artifactDialog.getByRole("button", { name: "删除这条记忆" })).toHaveCount(0);
  await expect(page.locator(".memory-dialog")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(artifactDialog).toHaveCount(0);

  // Delete evidence1: cancel sends nothing; confirm sends exactly one scoped
  // request; the card closes and that citation now reads "not found".
  await chips.nth(0).click();
  dialog = page.locator(".memory-dialog");
  const remove = dialog.getByRole("button", { name: "删除这条记忆" });
  await remove.click();
  const confirmation = page.locator(".modal-panel").filter({ hasText: "删除这条记忆？" });
  await expect(confirmation).toContainText("引用它的报告仍然可以打开，但引用会显示“未找到”。删除后无法恢复。");
  await confirmation.locator("button.secondary-button").click();
  await expect(confirmation).toHaveCount(0);
  await expect(dialog).toBeVisible();
  expect(mock.calls.filter((call) => call.path === "/api/memory/delete/node")).toHaveLength(0);

  await remove.click();
  await confirmation.getByRole("button", { name: "删除", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const deletions = mock.calls.filter((call) => call.path === "/api/memory/delete/node");
  expect(deletions).toHaveLength(1);
  expect(JSON.parse(deletions[0]!.body!)).toEqual({
    node_id: "evidence-1", node_type: "Evidence", session_id: SESSION,
  });

  // The report, the other evidence and the artifact remain usable.
  await expect(panel.locator(".doc-body")).toContainText("甲烷转化率提升");
  await chips.nth(0).click();
  dialog = page.locator(".memory-dialog");
  await expect(dialog).toContainText("没有找到这条记忆");
  await expect(dialog.getByRole("button", { name: "删除这条记忆" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await chips.nth(1).click();
  await expect(page.locator(".memory-dialog .evidence-content-text")).toHaveText("同一温度下选择性保持 88%。");
  await page.keyboard.press("Escape");
  await chips.nth(2).click();
  await expect(page.locator(".artifact-dialog")).toBeVisible();
  await page.keyboard.press("Escape");

  // 设置 › 科学记忆 still reports the service healthy.
  const settings = await openSettingsGroup(page, "科学记忆");
  await expect(settings.locator(".memory-status")).toContainText("运行正常");
});

test("E2E-M13-23 the memory switch hides/restores the status row, keeps data, and delete cancel/confirm behave exactly once", async ({ page }) => {
  const mock = await installMockApi(page, baseOptions());
  await page.goto("/");
  let panel = await openReport(page);

  let dialog = await openSettingsGroup(page, "科学记忆");
  const statusRow = dialog.locator(".memory-status");
  const toggle = dialog.getByRole("switch", { name: "启用科学记忆" });
  await expect(statusRow).toContainText("运行正常");
  await expect(toggle).toHaveAttribute("aria-checked", "true");

  // Turning memory off sends only {enabled:false}; the status row disappears
  // because the page stops reading the service, but nothing is deleted.
  await toggle.click();
  await expect.poll(() => mock.state.memorySettings.enabled).toBe(false);
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await expect(statusRow).toHaveCount(0);
  const writes = mock.calls.filter((call) => call.method === "PUT" && call.path === "/api/memory/settings");
  expect(writes).toHaveLength(1);
  expect(JSON.parse(writes[0]!.body!)).toEqual({ enabled: false });

  await page.reload();
  dialog = await openSettingsGroup(page, "科学记忆");
  await expect(dialog.getByRole("switch", { name: "启用科学记忆" })).toHaveAttribute("aria-checked", "false");
  await expect(dialog.locator(".memory-status")).toHaveCount(0);
  await page.keyboard.press("Escape");

  // Existing evidence remains stored: re-enabling makes the same chip resolve.
  panel = await openReport(page);
  await panel.locator(".graph-chip").nth(0).click();
  dialog = page.locator(".memory-dialog");
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");

  dialog = await openSettingsGroup(page, "科学记忆");
  await dialog.getByRole("switch", { name: "启用科学记忆" }).click();
  await expect.poll(() => mock.state.memorySettings.enabled).toBe(true);
  await expect(dialog.locator(".memory-status")).toContainText("运行正常");
  const enableWrites = mock.calls.filter((call) => call.method === "PUT" && call.path === "/api/memory/settings");
  expect(enableWrites).toHaveLength(2);
  expect(JSON.parse(enableWrites[1]!.body!)).toEqual({ enabled: true });
  await page.keyboard.press("Escape");

  // Delete: cancel sends no DELETE; confirm sends one and closes the card.
  await panel.locator(".graph-chip").nth(1).click();
  const card = page.locator(".memory-dialog");
  await card.getByRole("button", { name: "删除这条记忆" }).click();
  let confirmation = page.locator(".modal-panel").filter({ hasText: "删除这条记忆？" });
  await confirmation.locator("button.secondary-button").click();
  expect(mock.calls.filter((call) => call.path === "/api/memory/delete/node")).toHaveLength(0);
  await card.getByRole("button", { name: "删除这条记忆" }).click();
  confirmation = page.locator(".modal-panel").filter({ hasText: "删除这条记忆？" });
  await confirmation.getByRole("button", { name: "删除", exact: true }).click();
  await expect(card).toHaveCount(0);
  expect(mock.calls.filter((call) => call.path === "/api/memory/delete/node")).toHaveLength(1);
  await panel.locator(".graph-chip").nth(1).click();
  await expect(page.locator(".memory-dialog")).toContainText("没有找到这条记忆");

  // Artifact card keeps its own dialog with no delete entry; switch state
  // persists across a refresh.
  await page.keyboard.press("Escape");
  await panel.locator(".graph-chip").nth(2).click();
  await expect(page.locator(".artifact-dialog")).toBeVisible();
  await expect(page.locator(".artifact-dialog").getByRole("button", { name: "删除这条记忆" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.reload();
  const reopened = await openSettingsGroup(page, "科学记忆");
  await expect(reopened.getByRole("switch", { name: "启用科学记忆" })).toHaveAttribute("aria-checked", "true");
  await expect(reopened.locator(".memory-status")).toContainText("运行正常");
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

    // 404 node_not_found: the card stays with the failure, the record remains.
    mode = { code: "node_not_found", error: "Memory node not found", status: 404 };
    await confirmDelete();
    await expect(card.locator(".memory-delete-error")).toContainText("删除失败。");
    await expect(card.locator(".memory-delete-error")).toContainText("Memory node not found");
    await expect(card).toBeVisible();
    await expect(card.locator(".evidence-content-text")).toHaveText("在 350 °C 下，甲烷转化率提升至 92%。");

    // 400 rejected type: the same card remains, error text names the refusal.
    mode = { code: "node_type_not_deletable", error: "Memory node type is not deletable", status: 400 };
    await confirmDelete();
    await expect(card.locator(".memory-delete-error")).toContainText("Memory node type is not deletable");
    await expect(card).toBeVisible();

    // 409 graph disabled: same card, disabled explanation surfaced via message.
    mode = { code: "memory_graph_disabled", error: "Scientific memory is not enabled", status: 409 };
    await confirmDelete();
    await expect(card.locator(".memory-delete-error")).toContainText("Scientific memory is not enabled");
    await expect(card).toBeVisible();

    // 502 unauthorized: the card uses the credential copy, not a plain timeout.
    mode = { code: "memory_graph_unauthorized", error: "memory graph rejected the internal token", status: 502 };
    await confirmDelete();
    await expect(card.locator(".memory-delete-error")).toContainText("记忆服务有响应，但拒绝了本机 API 使用的内部令牌");
    await expect(card.locator(".memory-delete-error")).not.toContainText("暂时读不到科学记忆");

    // 502 unreachable: transport text is shown and the card stays.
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

    // The deleted citation is not found; remaining evidence (including the
    // long/Unicode excerpt) still renders within the viewport without overflow.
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
