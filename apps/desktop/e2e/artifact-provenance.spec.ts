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
 * Purpose: Keep deterministic quick-gate regressions for artifact version provenance, version-switch races and security inputs against the mocked API fixture (E2E-M07-01, E2E-M07-06, E2E-M07-08, E2E-M07-12); Windows installed real journeys are the acceptance evidence.
 * Steps:
 *   1. Open a report pinned to an artifact version, read the picker, preview, provenance, downloads and upstream link, then switch version and session (E2E-M07-01).
 *   2. Drive missing artifacts/versions, empty or hostile provenance, long logs/code, long process environment values and a pinned version that is absent (E2E-M07-06).
 *   3. Hold late version/provenance responses while switching versions, closing the dialog and retrying; verify the last selection wins and one dialog stays (E2E-M07-08).
 *   4. Render hostile names/HTML/links, reject dangerous downloads names and verify no scripts execute (E2E-M07-12).
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; model behavior is deterministic fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: fixture access token only
 * CostSideEffects: isolated browser state and downloaded temporary files only
 */
import { readFile } from "node:fs/promises";

import { expect, test, type Page } from "@playwright/test";

import {
  TOKEN,
  TOKEN_STORAGE_KEY,
  installMockApi,
  makeSession,
  makeSessionWithTranscript,
  trajectoryFixture,
  type JsonRecord,
} from "./fixtures.js";

const PROJECT = "project-1";

function output(
  sessionId: string,
  title: string,
  artifactId: string,
  version: number,
  over: {
    kind?: string;
    mediaType?: string;
    name: string;
    references?: JsonRecord[];
    versionId: string;
  },
): JsonRecord {
  return {
    artifact: {
      createdAt: "2026-10-01T08:00:00.000Z",
      createdInSessionId: sessionId,
      createdInSessionTitle: title,
      currentVersion: version,
      id: artifactId,
      kind: over.kind ?? "table",
      logicalName: over.name,
      name: over.name,
      origin: "run",
      projectId: PROJECT,
      sessionId,
      updatedAt: "2026-10-01T09:00:00.000Z",
    },
    version: {
      artifactId,
      content: { hash: `sha256:${artifactId}-${version}`, size: 20 },
      createdAt: `2026-10-01T0${version}:00:00.000Z`,
      executionRunIds: [],
      id: over.versionId,
      inputArtifactVersionIds: [],
      mediaType: over.mediaType ?? "text/csv",
      projectId: PROJECT,
      ...(over.references === undefined ? {} : { references: over.references }),
      sessionId,
      sourcePath: `/runs/${over.versionId}/${over.name}`,
      version,
    },
  };
}

function report(sessionId: string, title: string, artifactName: string, versionId: string, references: JsonRecord[]) {
  return output(sessionId, title, `artifact-report-${artifactName}`, 1, {
    kind: "markdown",
    mediaType: "text/markdown",
    name: artifactName,
    references,
    versionId,
  });
}

function provenance(version: JsonRecord, over: JsonRecord = {}): JsonRecord {
  return {
    code: [],
    dependencies: [],
    environments: [],
    executionLog: [],
    messages: [],
    review: [],
    version,
    ...over,
  };
}

function frameWith(sessionId: string, label: string): JsonRecord {
  const fixture = trajectoryFixture(sessionId);
  const index = structuredClone(fixture.index) as JsonRecord;
  const entries = (index.entries as JsonRecord[]).map((entry) => {
    if (entry.id === "entry-1") return { ...entry, preview: `${label} 专属结论` };
    if (entry.id === "entry-2") return { ...entry, label: `tool_${label}`, preview: `tool_${label} {"command":"cat ${label}.cif"}` };
    if (entry.id === "entry-3") return { ...entry, label: `tool_${label}`, resultPreview: `lattice_${label}` };
    return entry;
  });
  const agents = (index.agents as JsonRecord[]).map((agent) => (
    agent.parentId === undefined ? agent : { ...agent, label: `核查结构${label}` }
  ));
  return { ...index, agents, entries };
}

async function openReport(page: Page, sessionTitle: string, reportName: string): Promise<void> {
  const row = page.locator(".side-session-name", { hasText: sessionTitle });
  await expect(row).toBeVisible();
  await row.click();
  await expect(page.locator(".task-head-title")).toHaveText(sessionTitle);
  const panel = page.locator(".workspace-panel");
  if (!(await panel.isVisible().catch(() => false))) {
    await page.getByRole("button", { name: "工作区面板" }).click();
  }
  await expect(panel).toBeVisible();
  await panel.getByRole("tab", { name: "产物" }).click();
  await panel.getByRole("button", { name: reportName }).click();
  await expect(panel.locator(".doc-body")).toContainText("甲烷转化率提升");
}

function lastCall(calls: { body?: string; method: string; path: string }[], path: string): { body?: string; method: string; path: string } | undefined {
  return calls.filter((call) => call.path === path).at(-1);
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ height: 900, width: 1280 });
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

test("E2E-M07-01 a cited artifact opens the pinned version with its own provenance, downloads and upstream", async ({ page }) => {
  test.setTimeout(90_000);
  const TITLE_A = "分析会话A";
  const TITLE_B = "分析会话B";
  const A = "session-a";
  const B = "session-b";
  const reportA = report(A, TITLE_A, "report.md", "report-a-v1", [
    { id: "artifact-a", kind: "artifact", label: "artifact1", version: 1 },
  ]);
  const reportB = report(B, TITLE_B, "report-b.md", "report-b-v1", [
    { id: "artifact-b", kind: "artifact", label: "artifact1", version: 1 },
  ]);
  const aV1 = output(A, TITLE_A, "artifact-a", 1, { name: "结果.csv", versionId: "a-v1" });
  const aV2 = output(B, TITLE_B, "artifact-a", 2, { name: "结果.csv", versionId: "a-v2" });
  const bV1 = output(B, TITLE_B, "artifact-b", 1, { name: "结果.csv", versionId: "b-v1" });
  const bV2 = output(B, TITLE_B, "artifact-b", 2, { name: "结果.csv", versionId: "b-v2" });
  const trend = output(A, TITLE_A, "artifact-trend-a", 2, { name: "trend.csv", versionId: "trend-a-v2" });

  const codeA1 = "import pandas as pd\ndf = pd.read_csv('raw-a-1.csv')\ndf.to_csv('结果.csv')";
  const codeA2 = "import pandas as pd\ndf = pd.read_csv('raw-a-2.csv')\ndf.to_csv('结果.csv')";
  const provA1 = provenance(aV1.version, {
    code: [{ code: codeA1, language: "python", runId: "run-a1b2c3d4e5f6", tool: "python" }],
    dependencies: [
      { artifact: { id: "source-raw-a", kind: "dataset", logicalName: "raw-a-1.csv", name: "raw-a-1.csv" }, kind: "source_file", version: { id: "source-a1", version: 1 } },
      { artifact: { id: "artifact-trend-a", kind: "table", logicalName: "trend.csv", name: "trend.csv" }, kind: "artifact", version: { id: "trend-a-v2", sessionId: A, version: 2 } },
    ],
    environments: [{ id: "env-a1", language: "python", languageVersion: "3.12", packages: ["pandas=2.1.0"], platform: "linux-64", provisioner: "micromamba" }],
    executionLog: [{ exitCode: 0, finishedAt: "2026-10-01T08:30:00.000Z", processEnvironment: { OMP_NUM_THREADS: "4" }, runId: "run-a1b2c3d4e5f6", status: "succeeded", stderr: "", stdout: "wrote a-v1", workingDirectory: "/runs/a1" }],
  });
  const provA2 = provenance(aV2.version, {
    code: [{ code: codeA2, language: "python", runId: "run-b9c8d7e6f5a4", tool: "python" }],
    dependencies: [
      { artifact: { id: "source-raw-b", kind: "dataset", logicalName: "raw-a-2.csv", name: "raw-a-2.csv" }, kind: "source_file", version: { id: "source-a2", version: 2 } },
    ],
    environments: [{ id: "env-a2", language: "python", languageVersion: "3.12", packages: ["pandas=2.2.0"], platform: "linux-64", provisioner: "micromamba" }],
    executionLog: [{ exitCode: 0, finishedAt: "2026-10-01T09:30:00.000Z", processEnvironment: { OMP_NUM_THREADS: "8" }, runId: "run-b9c8d7e6f5a4", status: "succeeded", stderr: "", stdout: "wrote a-v2", workingDirectory: "/runs/a2" }],
  });
  const provB1 = provenance(bV1.version, {
    code: [{ code: "print('b only')", language: "python", runId: "run-bbbb11112222", tool: "python" }],
    environments: [{ id: "env-b1", language: "python", languageVersion: "3.12", packages: ["numpy=1.26"], platform: "linux-64", provisioner: "micromamba" }],
    executionLog: [{ exitCode: 0, finishedAt: "2026-10-01T08:40:00.000Z", processEnvironment: null, runId: "run-bbbb11112222", status: "succeeded", stderr: "", stdout: "wrote b-v1", workingDirectory: "/runs/b1" }],
  });

  const mock = await installMockApi(page, {
    artifactContents: {
      "report-a-v1": "# 报告\n\n甲烷转化率提升。数据见 [artifact1]。\n",
      "report-b-v1": "# 报告\n\n甲烷转化率提升。B 数据见 [artifact1]。\n",
      "a-v1": "样品,值\nA,旧值\n",
      "a-v2": "样品,值\nA,新值\n",
      "b-v1": "样品,值\nB,旧值\n",
      "b-v2": "样品,值\nB,新值\n",
      "trend-a-v2": "月,值\n1,3\n",
    },
    artifactProvenance: { "a-v1": provA1, "a-v2": provA2, "b-v1": provB1 },
    artifactsBySession: {
      [A]: [reportA, aV2, trend],
      [B]: [reportB, bV2],
    },
    artifactVersions: {
      [`${A}|artifact-report-report.md`]: [reportA.version],
      [`${B}|artifact-report-report-b.md`]: [reportB.version],
      [`${A}|artifact-a`]: [aV1.version, aV2.version],
      [`${B}|artifact-a`]: [aV1.version, aV2.version],
      [`${B}|artifact-b`]: [bV1.version, bV2.version],
      [`${A}|artifact-trend-a`]: [trend.version],
    },
    sessions: [
      makeSessionWithTranscript({ id: A, title: TITLE_A }),
      makeSessionWithTranscript({ id: B, title: TITLE_B }),
    ],
    trajectoryFramesBySession: {
      [A]: [frameWith(A, "A")],
      [B]: [frameWith(B, "B")],
    },
  });
  const downloads: { name: string; body: Buffer }[] = [];
  const collect = async (action: () => Promise<void>) => {
    const pending = page.waitForEvent("download");
    await action();
    const download = await pending;
    downloads.push({ body: await readFile((await download.path())!), name: download.suggestedFilename() });
  };

  try {
    await page.goto("/");
    await openReport(page, TITLE_A, "report.md");
    await page.locator(".workspace-panel .graph-chip").filter({ hasText: "artifact1" }).click();
    const dialog = page.locator(".artifact-dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.locator("h2")).toHaveText("结果.csv");

    // Cross-source versions carry the source Session in the picker; the header
    // names the pinned version's own source.
    const picker = dialog.getByRole("combobox", { name: "产物版本" });
    await expect(picker).toHaveValue("a-v1");
    await expect(dialog.locator(".artifact-dialog-source")).toHaveText(`更新于会话 ${TITLE_A}`);
    await expect(picker.locator("option")).toHaveText([
      /^v2 · 来源：分析会话B · /u,
      /^v1 · 来源：分析会话A · /u,
    ]);
    await expect(dialog.locator(".artifact-dialog-version")).toHaveCount(0);
    await expect(dialog.locator(".data-table tbody")).toContainText("旧值");
    await expect(dialog.locator(".data-table tbody")).not.toContainText("新值");
    await expect(dialog.getByRole("button", { name: "下载当前版本" })).toBeEnabled();

    await dialog.getByRole("button", { name: "溯源" }).click();
    const prov = dialog.locator(".memory-artifact-provenance");
    await expect(prov.locator(".memory-dependency.is-file")).toHaveText("raw-a-1.csv");
    await expect(prov.getByRole("button", { name: /trend\.csv/u })).toBeVisible();
    await expect(prov.locator(".memory-code-body")).toContainText("raw-a-1.csv");
    await expect(prov.locator(".memory-code-head")).toContainText("python · run-a1b2");
    await expect(prov.locator(".memory-log-body")).toContainText("wrote a-v1");
    await expect(prov.locator(".memory-environment")).toContainText("pandas=2.1.0");
    await expect(prov.locator(".memory-process-environment")).toContainText("OMP_NUM_THREADS");

    // The script download is the provenance code under artifact-v1-<runId>.py.
    await collect(() => prov.getByRole("button", { name: "下载脚本" }).click());
    expect(downloads.at(-1)!.name).toBe("artifact-v1-run-a1b2c3d4e5f6.py");
    expect(downloads.at(-1)!.body.toString("utf8")).toBe(codeA1);

    // The upstream artifact opens beside the dialog, and the dialog stays on
    // the cited version.
    await prov.getByRole("button", { name: /trend\.csv/u }).click();
    const panel = page.locator(".workspace-panel");
    await expect(panel.locator(".doc-tab.is-active .doc-tab-name")).toHaveText("trend.csv");
    await expect(panel.locator(".data-table tbody")).toContainText("3");
    await expect(dialog.locator("h2")).toHaveText("结果.csv");
    await expect(dialog.getByRole("button", { name: "溯源" })).toHaveAttribute("aria-pressed", "true");
    expect(lastCall(mock.calls, `/api/sessions/${A}/artifact-versions/trend-a-v2/content`)).toBeDefined();

    // Switching the picker updates the header, preview bytes and provenance
    // together; v1's bytes and log do not linger.
    await picker.selectOption("a-v2");
    await expect(dialog.locator(".artifact-dialog-source")).toHaveText(`更新于会话 ${TITLE_B}`);
    await expect(dialog.locator(".artifact-dialog-version")).toHaveText("第 2 版 / 共 2 版");
    await expect(prov.locator(".memory-code-body")).toContainText("raw-a-2.csv");
    await expect(prov.locator(".memory-log-body")).toContainText("wrote a-v2");
    await expect(prov.locator(".memory-log-body")).not.toContainText("wrote a-v1");
    await expect(prov.locator(".memory-environment")).toContainText("pandas=2.2.0");
    await expect(prov.locator(".memory-dependency.is-file")).toHaveText("raw-a-2.csv");

    await dialog.getByRole("button", { name: "预览" }).click();
    await expect(dialog.locator(".data-table tbody")).toContainText("新值");
    await expect(dialog.locator(".data-table tbody")).not.toContainText("旧值");
    await collect(() => dialog.getByRole("button", { name: "下载当前版本" }).click());
    expect(downloads.at(-1)!.name).toBe("结果.csv");
    expect(downloads.at(-1)!.body.toString("utf8")).toBe("样品,值\nA,新值\n");
    await dialog.getByRole("button", { name: "溯源" }).click();
    await expect(prov.locator(".memory-code-body")).toContainText("raw-a-2.csv");
    await collect(() => prov.getByRole("button", { name: "下载脚本" }).click());
    expect(downloads.at(-1)!.name).toBe("artifact-v2-run-b9c8d7e6f5a4.py");
    expect(downloads.at(-1)!.body.toString("utf8")).toBe(codeA2);

    await picker.selectOption("a-v1");
    await dialog.getByRole("button", { name: "预览" }).click();
    await collect(() => dialog.getByRole("button", { name: "下载当前版本" }).click());
    expect(downloads.at(-1)!.name).toBe("结果.csv");
    expect(downloads.at(-1)!.body.toString("utf8")).toBe("样品,值\nA,旧值\n");
    await page.keyboard.press("Escape");
    await expect(page.locator(".artifact-dialog")).toHaveCount(0);

    // The other Session's same-named artifact shows only its own bytes and
    // provenance, never Session A's.
    await openReport(page, TITLE_B, "report-b.md");
    await page.locator(".workspace-panel .graph-chip").filter({ hasText: "artifact1" }).click();
    await expect(dialog.locator("h2")).toHaveText("结果.csv");
    await expect(picker).toHaveValue("b-v1");
    await expect(dialog.locator(".artifact-dialog-source")).toHaveText(`更新于会话 ${TITLE_B}`);
    await expect(dialog.locator(".data-table tbody")).toContainText("B旧值");
    await expect(dialog.locator(".data-table tbody")).not.toContainText("A旧值");
    await dialog.getByRole("button", { name: "溯源" }).click();
    await expect(prov.locator(".memory-code-body")).toContainText("print('b only')");
    await expect(prov).not.toContainText("raw-a-1.csv");
    await expect(prov).not.toContainText("wrote a-v1");
    await page.keyboard.press("Escape");

    // The trajectory of the current Session shows its own tool result and
    // sub-agent, not the sibling Session's.
    await page.locator(".view-toggle").getByRole("button", { name: "轨迹" }).click();
    const board = page.locator(".trajectory");
    await expect(board).toBeVisible();
    await expect(board).toContainText("B 专属结论");
    await expect(board).toContainText("tool_B");
    await expect(board).toContainText("lattice_B");
    await expect(board).not.toContainText("A 专属结论");
    await expect(board).not.toContainText("tool_A");
    const taskRow = board.locator(".trajectory-row").filter({ has: page.locator(".trajectory-expand") });
    await taskRow.locator(".trajectory-expand").click();
    await expect(board.locator(".trajectory-subagent-title")).toContainText("核查结构B");

    expect(mock.calls.filter((call) => call.path.startsWith("/api/memory/"))).toHaveLength(0);
  } finally {
    await page.unroute(/\/api\/.*/u).catch(() => undefined);
  }
});

test("E2E-M07-06 boundaries: missing artifact/version, empty or hostile provenance, long content and environment", async ({ page }) => {
  test.setTimeout(90_000);
  const SESSION = "session-1";
  const TITLE = "边界会话";
  const LONG_CODE = Array.from({ length: 80 }, (_, index) => `frame_${index + 1} = pd.read_csv('raw_${index + 1}.csv')`).join("\n");
  const BIG_STDOUT = `${"stdout-line-".repeat(14)}\n`.repeat(1700);
  const LONG_ENV = "v".repeat(200);

  const missingReport = report(SESSION, TITLE, "missing-report.md", "missing-report-v1", [
    { id: "artifact-absent", kind: "artifact", label: "artifact1", version: 1 },
  ]);
  const brokenReport = report(SESSION, TITLE, "broken-report.md", "broken-report-v1", [
    { id: "artifact-broken", kind: "artifact", label: "artifact1", version: 1 },
    { id: "artifact-hostile", kind: "artifact", label: "artifact2", version: 1 },
    { id: "", kind: "artifact", label: "artifact3", version: 1 },
    { id: "artifact-ok", kind: "artifact", label: "unknownref", version: 1 },
    { id: "artifact-other", kind: "unknownkind", label: "artifact4", version: 1 },
    { id: "artifact-ok", kind: "artifact", label: "artifact5", version: 1 },
  ]);
  const emptyProvReport = report(SESSION, TITLE, "empty-prov.md", "empty-prov-v1", [
    { id: "artifact-empty", kind: "artifact", label: "artifact1", version: 1 },
  ]);
  const longReport = report(SESSION, TITLE, "long-report.md", "long-report-v1", [
    { id: "artifact-long", kind: "artifact", label: "artifact1", version: 1 },
  ]);
  const envReport = report(SESSION, TITLE, "env-report.md", "env-report-v1", [
    { id: "artifact-env", kind: "artifact", label: "artifact1", version: 1 },
  ]);
  const pinnedReport = report(SESSION, TITLE, "pinned-report.md", "pinned-report-v1", [
    { id: "artifact-pinned", kind: "artifact", label: "artifact1", version: 1 },
  ]);
  const brokenV1 = output(SESSION, TITLE, "artifact-broken", 1, { name: "broken.csv", versionId: "broken-v1" });
  const hostileV1 = output(SESSION, TITLE, "artifact-hostile", 1, {
    name: "<img src=x onerror=window.__xss=1>.md",
    mediaType: "text/markdown",
    versionId: "hostile-v1",
  });
  const emptyV1 = output(SESSION, TITLE, "artifact-empty", 1, { name: "empty.csv", versionId: "empty-v1" });
  const longV1 = output(SESSION, TITLE, "artifact-long", 1, { name: "long.csv", versionId: "long-v1" });
  const envV1 = output(SESSION, TITLE, "artifact-env", 1, { name: "env.csv", versionId: "env-v1" });
  const envV2 = output(SESSION, TITLE, "artifact-env", 2, { name: "env.csv", versionId: "env-v2" });
  const envV3 = output(SESSION, TITLE, "artifact-env", 3, { name: "env.csv", versionId: "env-v3" });
  const pinnedV2 = output(SESSION, TITLE, "artifact-pinned", 2, { name: "pinned.csv", versionId: "pinned-v2" });
  const pinnedV3 = output(SESSION, TITLE, "artifact-pinned", 3, { name: "pinned.csv", versionId: "pinned-v3" });
  const okV1 = output(SESSION, TITLE, "artifact-ok", 1, { name: "ok.csv", versionId: "ok-v1" });

  await installMockApi(page, {
    artifactContents: {
      "missing-report-v1": "# 报告\n\n甲烷转化率提升。见 [artifact1]。\n",
      "broken-report-v1": "# 报告\n\n甲烷转化率提升。见 [artifact1] [artifact2] [artifact3] [unknownref] [artifact4] [artifact5]。\n",
      "empty-prov-v1": "# 报告\n\n甲烷转化率提升。见 [artifact1]。\n",
      "long-report-v1": "# 报告\n\n甲烷转化率提升。见 [artifact1]。\n",
      "env-report-v1": "# 报告\n\n甲烷转化率提升。见 [artifact1]。\n",
      "pinned-report-v1": "# 报告\n\n甲烷转化率提升。见 [artifact1]。\n",
      "broken-v1": "x,y\n1,2\n",
      "hostile-v1": "hostile <img src=x onerror=window.__xss=2>",
      "empty-v1": "x,y\n1,2\n",
      "long-v1": "x,y\n1,2\n",
      "env-v1": "x,y\n1,2\n",
      "env-v2": "x,y\n1,2\n",
      "env-v3": "x,y\n1,2\n",
      "pinned-v2": "样品,值\nA,新值\n",
      "pinned-v3": "样品,值\nA,最新值\n",
      "ok-v1": "x,y\n1,2\n",
    },
    artifactProvenance: {
      "ok-v1": provenance(okV1.version, {
        executionLog: [{ exitCode: 0, finishedAt: "2026-10-01T08:30:00.000Z", processEnvironment: null, runId: "run-ok11112222", status: "succeeded", stderr: "", stdout: "ok log", workingDirectory: "/runs/ok" }],
      }),
      "broken-v1": provenance(brokenV1.version, {
        code: [{ code: LONG_CODE, language: "python", runId: "run-111122223333", tool: "python" }],
        dependencies: [{ artifact: { id: "source-broken", kind: "dataset", logicalName: "../../secret.txt", name: "../../secret.txt" }, kind: "source_file", version: { id: "source-broken-1", version: 1 } }],
        executionLog: [{ exitCode: 1, finishedAt: "2026-10-01T08:30:00.000Z", processEnvironment: null, runId: "run-111122223333", status: "failed", stderr: "stderr-tail", stdout: BIG_STDOUT, workingDirectory: "/runs/broken" }],
      }),
      "hostile-v1": provenance(hostileV1.version, {
        code: [{ code: "<script>window.__xss=3</script>", language: "python", runId: "../../run-evil", tool: "python" }],
        executionLog: [{ exitCode: 0, finishedAt: "2026-10-01T08:30:00.000Z", processEnvironment: { EVIL: "<img src=x onerror=window.__xss=4>" }, runId: "../../run-evil", status: "succeeded", stderr: "", stdout: "<img src=x onerror=window.__xss=5>", workingDirectory: "/runs/hostile" }],
      }),
      "empty-v1": provenance(emptyV1.version),
      "long-v1": provenance(longV1.version, {
        code: [{ code: LONG_CODE, language: "python", runId: "run-aaaa11112222", tool: "python" }],
        executionLog: [{ exitCode: 0, finishedAt: "2026-10-01T08:30:00.000Z", processEnvironment: null, runId: "run-aaaa11112222", status: "succeeded", stderr: "stderr-tail", stdout: BIG_STDOUT, workingDirectory: "/runs/long" }],
      }),
      "env-v1": provenance(envV1.version, {
        executionLog: [{ exitCode: 0, finishedAt: "2026-10-01T08:30:00.000Z", processEnvironment: null, runId: "run-env11112222", stderr: "", stdout: "ok", status: "succeeded", workingDirectory: "/runs/env" }],
      }),
      "env-v2": provenance(envV2.version, {
        executionLog: [{ exitCode: 0, finishedAt: "2026-10-01T08:30:00.000Z", processEnvironment: {}, runId: "run-env11112222", stderr: "", stdout: "ok", status: "succeeded", workingDirectory: "/runs/env" }],
      }),
      "env-v3": provenance(envV3.version, {
        executionLog: [{ exitCode: 0, finishedAt: "2026-10-01T08:30:00.000Z", processEnvironment: { LONG: LONG_ENV, SHORT: "1" }, runId: "run-env11112222", stderr: "", stdout: "ok", status: "succeeded", workingDirectory: "/runs/env" }],
      }),
    },
    artifactsBySession: {
      [SESSION]: [
        missingReport, brokenReport, emptyProvReport, longReport, envReport, pinnedReport,
        brokenV1, hostileV1, emptyV1, longV1, envV3, pinnedV3, okV1,
      ],
    },
    artifactVersions: {
      [`${SESSION}|artifact-report-missing-report.md`]: [missingReport.version],
      [`${SESSION}|artifact-broken`]: [brokenV1.version],
      [`${SESSION}|artifact-hostile`]: [hostileV1.version],
      [`${SESSION}|artifact-empty`]: [emptyV1.version],
      [`${SESSION}|artifact-long`]: [longV1.version],
      [`${SESSION}|artifact-env`]: [envV1.version, envV2.version, envV3.version],
      [`${SESSION}|artifact-pinned`]: [pinnedV2.version, pinnedV3.version],
      [`${SESSION}|artifact-ok`]: [okV1.version],
    },
    sessions: [makeSessionWithTranscript({ id: SESSION, title: TITLE })],
  });
  await page.goto("/");

  const openDoc = async (name: string) => {
    const panel = page.locator(".workspace-panel");
    if (!(await panel.isVisible().catch(() => false))) await page.getByRole("button", { name: "工作区面板" }).click();
    await panel.getByRole("tab", { name: "产物" }).click();
    await panel.getByRole("button", { name }).click();
    await expect(panel.locator(".doc-body")).toContainText("甲烷转化率提升");
  };
  const panel = page.locator(".workspace-panel");
  const dialog = page.locator(".artifact-dialog");

  // (a) An artifact id no list contains is a missing record with a retry.
  await openDoc("missing-report.md");
  await panel.locator(".graph-chip").filter({ hasText: "artifact1" }).click();
  await expect(dialog).toBeVisible();
  await expect(dialog.locator(".memory-state")).toContainText("打不开这条产物。");
  await expect(dialog.locator(".memory-state")).toContainText("产物面板里找不到这条产物。");
  await expect(dialog.getByRole("button", { name: "重试" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  // (g) Hostile names/paths/text render as text without executing scripts, an
  // empty id is a missing record, and an unknown reference kind cannot open.
  await openDoc("broken-report.md");
  const chips = panel.locator(".graph-chip");
  await expect(chips).toHaveCount(6);
  await expect(chips.nth(4)).toBeDisabled();
  await chips.nth(1).click();
  await expect(dialog.locator("h2")).toHaveText("<img src=x onerror=window.__xss=1>.md");
  await expect(dialog.locator(".artifact-dialog-source")).toHaveText(`更新于会话 ${TITLE}`);
  await dialog.getByRole("button", { name: "溯源" }).click();
  const prov = dialog.locator(".memory-artifact-provenance");
  await expect(prov.locator(".memory-code-body")).toHaveText("<script>window.__xss=3</script>");
  await expect(prov.locator(".memory-log-body")).toContainText("<img src=x onerror=window.__xss=5>");
  expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();
  await page.keyboard.press("Escape");
  await chips.nth(2).click();
  await expect(dialog.locator(".memory-state")).toContainText("打不开这条产物。");
  await page.keyboard.press("Escape");

  // (c)/(f) Empty provenance hides absent blocks; long code/stdout scroll
  // inside the dialog without crashing or losing text.
  await openDoc("empty-prov.md");
  await panel.locator(".graph-chip").filter({ hasText: "artifact1" }).click();
  await dialog.getByRole("button", { name: "溯源" }).click();
  await expect(dialog.locator(".memory-artifact-provenance")).toHaveCount(1);
  await expect(dialog.locator(".memory-provenance-block")).toHaveCount(0);
  await expect(dialog.locator(".memory-code")).toHaveCount(0);
  await expect(dialog.locator(".memory-execution")).toHaveCount(0);
  await expect(dialog.locator(".memory-environment")).toHaveCount(0);
  await page.keyboard.press("Escape");

  await openDoc("long-report.md");
  await panel.locator(".graph-chip").filter({ hasText: "artifact1" }).click();
  await dialog.getByRole("button", { name: "溯源" }).click();
  await expect(dialog.locator(".memory-code-body")).toContainText("frame_80 = pd.read_csv('raw_80.csv')");
  await expect(dialog.locator(".memory-log-body")).toContainText("stderr-tail");
  const bodyBox = dialog.locator(".artifact-dialog-body");
  expect(await bodyBox.evaluate((element) => element.scrollHeight > element.clientHeight + 100)).toBe(true);
  const overflow = await bodyBox.evaluate((element) => getComputedStyle(element).overflowY);
  expect(["auto", "scroll"]).toContain(overflow);
  await expect(dialog.locator(".memory-log-body")).toContainText("stdout-line-");
  await expect(dialog.locator(".memory-trace-empty")).toHaveText("进程环境不可用（本次运行未记录）。");
  await page.keyboard.press("Escape");

  // (f) Process environment: null, empty object and a value over 160 chars.
  await openDoc("env-report.md");
  await panel.locator(".graph-chip").filter({ hasText: "artifact1" }).click();
  const picker = dialog.getByRole("combobox", { name: "产物版本" });
  await dialog.getByRole("button", { name: "溯源" }).click();
  await expect(picker).toHaveValue("env-v1");
  await expect(dialog.locator(".memory-trace-empty")).toHaveText("进程环境不可用（本次运行未记录）。");
  await picker.selectOption("env-v2");
  const envDetails = dialog.locator("details.memory-process-environment");
  await expect(envDetails.locator("summary").first()).toHaveText("进程环境（0 个变量）");
  await expect(envDetails).toContainText("未记录环境变量。");
  await picker.selectOption("env-v3");
  await expect(envDetails.locator("summary").first()).toHaveText("进程环境（2 个变量）");
  const longSummary = envDetails.locator(".memory-process-environment-row details summary");
  await expect(longSummary).toHaveText(`${LONG_ENV.slice(0, 160)}…`);
  await envDetails.locator("summary").first().click();
  await longSummary.click();
  await expect(envDetails.locator(".memory-process-environment-row details pre")).toHaveText(LONG_ENV);
  await page.keyboard.press("Escape");

  // (c) A content read that returns 404 leaves the preview as an error rather
  // than stale bytes; the provenance tab still reads independently.
  let contentHits = 0;
  await page.route(/\/api\/sessions\/[^/]+\/artifact-versions\/ok-v1\/content$/u, async (route) => {
    contentHits += 1;
    await route.fulfill({ contentType: "application/json", status: 404, body: JSON.stringify({ error: "Artifact version not found" }) });
  });
  try {
    await openDoc("broken-report.md");
    await panel.locator(".graph-chip").nth(5).click();
    await expect(dialog.locator("h2")).toHaveText("ok.csv");
    await expect(dialog.locator(".memory-state")).toContainText("Artifact version not found");
    await dialog.getByRole("button", { name: "溯源" }).click();
    await expect(dialog.locator(".memory-artifact-provenance")).toBeVisible();
    await expect(dialog.locator(".memory-log-body")).toContainText("ok log");
    expect(contentHits).toBeGreaterThanOrEqual(1);
  } finally {
    await page.unroute(/\/api\/sessions\/[^/]+\/artifact-versions\/ok-v1\/content$/u).catch(() => undefined);
    await page.keyboard.press("Escape").catch(() => undefined);
  }
  await page.keyboard.press("Escape");
  await expect(page.locator(".artifact-dialog")).toHaveCount(0);

  // A normal artifact still opens after the failed and hostile citations.
  await openDoc("broken-report.md");
  await panel.locator(".graph-chip").nth(5).click();
  await expect(dialog.locator("h2")).toHaveText("ok.csv");
  await expect(dialog.locator(".data-table tbody")).toContainText("12");
  await page.keyboard.press("Escape");
  await expect(page.locator(".artifact-dialog")).toHaveCount(0);

  // (b) A failing version list surfaces as the artifact error with a retry and
  // recovers.
  let failVersions = true;
  let versionHits = 0;
  await page.route(/\/api\/sessions\/[^/]+\/artifacts\/artifact-ok\/versions$/u, async (route) => {
    versionHits += 1;
    if (failVersions) {
      await route.fulfill({ contentType: "application/json", status: 500, body: JSON.stringify({ error: "versions unavailable" }) });
      return;
    }
    await route.fallback();
  });
  try {
    await openDoc("broken-report.md");
    await panel.locator(".graph-chip").nth(5).click();
    await expect(dialog.locator(".memory-state")).toContainText("打不开这条产物。");
    await expect(dialog.locator(".memory-state")).toContainText("versions unavailable");
    failVersions = false;
    await dialog.getByRole("button", { name: "重试" }).click();
    await expect(dialog.locator(".data-table tbody")).toContainText("12");
    expect(versionHits).toBeGreaterThanOrEqual(2);
  } finally {
    await page.unroute(/\/api\/sessions\/[^/]+\/artifacts\/artifact-ok\/versions$/u).catch(() => undefined);
  }
});

test("E2E-M07-08 late provenance/version responses never overwrite the last selection", async ({ page }) => {
  test.setTimeout(90_000);
  const SESSION = "session-race";
  const TITLE = "竞态会话";
  const reportOut = report(SESSION, TITLE, "report.md", "race-report-v1", [
    { id: "artifact-race", kind: "artifact", label: "artifact1", version: 1 },
  ]);
  const v1 = output(SESSION, TITLE, "artifact-race", 1, { name: "结果.csv", versionId: "race-v1" });
  const v2 = output(SESSION, TITLE, "artifact-race", 2, { name: "结果.csv", versionId: "race-v2" });
  const v3 = output(SESSION, TITLE, "artifact-race", 3, { name: "结果.csv", versionId: "race-v3" });
  const prov = (version: JsonRecord, log: string) => provenance(version, {
    code: [{ code: `print('${log}')`, language: "python", runId: `run-${log}`, tool: "python" }],
    executionLog: [{ exitCode: 0, finishedAt: "2026-10-01T08:30:00.000Z", processEnvironment: null, runId: `run-${log}`, status: "succeeded", stderr: "", stdout: log, workingDirectory: "/runs/race" }],
  });
  const mock = await installMockApi(page, {
    artifactContents: {
      "race-report-v1": "# 报告\n\n甲烷转化率提升。见 [artifact1]。\n",
      "race-v1": "样品,值\nA,v1\n",
      "race-v2": "样品,值\nA,v2\n",
      "race-v3": "样品,值\nA,v3\n",
    },
    artifactProvenance: { "race-v1": prov(v1.version, "log-v1"), "race-v2": prov(v2.version, "log-v2"), "race-v3": prov(v3.version, "log-v3") },
    artifactsBySession: { [SESSION]: [reportOut, v3] },
    artifactVersions: {
      [`${SESSION}|artifact-report-report.md`]: [reportOut.version],
      [`${SESSION}|artifact-race`]: [v1.version, v2.version, v3.version],
    },
    sessions: [makeSessionWithTranscript({ id: SESSION, title: TITLE })],
  });
  const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => { resolve = done; });
    return { promise, resolve };
  };
  let held: { entered: ReturnType<typeof deferred>; release: ReturnType<typeof deferred>; version: string } | undefined;
  await page.route(/\/api\/sessions\/[^/]+\/artifact-versions\/race-v[123]\/provenance$/u, async (route) => {
    const target = held;
    if (target !== undefined && route.request().url().includes(`/${target.version}/`)) {
      target.entered.resolve();
      await target.release.promise;
    }
    await route.fallback();
  });
  const holdVersion = (version: string) => {
    held = { entered: deferred(), release: deferred(), version };
    return held;
  };
  const releaseHeld = async () => {
    const target = held;
    held = undefined;
    target?.release.resolve();
    await new Promise((done) => setTimeout(done, 150));
  };
  await page.goto("/");
  await openReport(page, TITLE, "report.md");
  await page.locator(".workspace-panel .graph-chip").filter({ hasText: "artifact1" }).click();
  const dialog = page.locator(".artifact-dialog");
  await expect(dialog).toBeVisible();
  const picker = dialog.getByRole("combobox", { name: "产物版本" });
  const provView = dialog.locator(".memory-artifact-provenance");
  await dialog.getByRole("button", { name: "溯源" }).click();
  await expect(provView.locator(".memory-log-body")).toContainText("log-v1");

  // Hold v2, switch to v3, then release v2's late response: v3 stays.
  const gateV2 = holdVersion("race-v2");
  await picker.selectOption("race-v2");
  await gateV2.entered.promise;
  await picker.selectOption("race-v3");
  await expect(provView.locator(".memory-log-body")).toContainText("log-v3");
  await releaseHeld();
  await expect(provView.locator(".memory-log-body")).toContainText("log-v3");
  await expect(provView.locator(".memory-log-body")).not.toContainText("log-v2");

  // Rapid v1 -> v2 -> v1 with v2 held: final v1 is not overwritten.
  const gateV2b = holdVersion("race-v2");
  await picker.selectOption("race-v2");
  await gateV2b.entered.promise;
  await picker.selectOption("race-v1");
  await expect(provView.locator(".memory-log-body")).toContainText("log-v1");
  await picker.selectOption("race-v3");
  await picker.selectOption("race-v1");
  await expect(provView.locator(".memory-log-body")).toContainText("log-v1");
  await releaseHeld();
  await expect(provView.locator(".memory-log-body")).toContainText("log-v1");
  await expect(provView.locator(".memory-log-body")).not.toContainText("log-v3");

  // Closing while a response is held never reopens the dialog later.
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const gateV1 = holdVersion("race-v1");
  await picker.selectOption("race-v3");
  await picker.selectOption("race-v1");
  await gateV1.entered.promise;
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await releaseHeld();
  await expect(dialog).toHaveCount(0);
  expect(pageErrors).toEqual([]);

  // First versions request fails; a rapid double retry converges on one dialog.
  let versionsHits = 0;
  let versionsFail = true;
  await page.route(/\/api\/sessions\/[^/]+\/artifacts\/artifact-race\/versions$/u, async (route) => {
    versionsHits += 1;
    if (versionsFail) {
      versionsFail = false;
      await route.fulfill({ contentType: "application/json", status: 500, body: JSON.stringify({ error: "versions temporary failure" }) });
      return;
    }
    await route.fallback();
  });
  await page.locator(".workspace-panel .graph-chip").filter({ hasText: "artifact1" }).click();
  await expect(dialog.locator(".memory-state")).toContainText("打不开这条产物。");
  await dialog.getByRole("button", { name: "重试" }).dblclick();
  await expect(dialog.locator("h2")).toHaveText("结果.csv");
  await expect(dialog.locator(".data-table tbody")).toContainText("v3");
  expect(versionsHits).toBeGreaterThanOrEqual(2);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await page.locator(".workspace-panel .graph-chip").filter({ hasText: "artifact1" }).dblclick();
  await expect(dialog).toHaveCount(1);
  expect(mock.calls.filter((call) => call.path.endsWith("/versions")).length).toBeGreaterThanOrEqual(2);
});

test("E2E-M07-12 hostile artifact names, HTML, external links and download names stay safe", async ({ page }) => {
  test.setTimeout(90_000);
  const SESSION = "session-hostile";
  const TITLE = "安全会话";
  const hostile = output(SESSION, TITLE, "artifact-hostile", 1, {
    name: "<img src=x onerror=window.__xss=1>.md",
    mediaType: "text/markdown",
    versionId: "hostile-v1",
  });
  const traversal = output(SESSION, TITLE, "artifact-traversal", 1, {
    name: "..\\..\\secret.txt",
    mediaType: "text/plain",
    versionId: "traversal-v1",
  });
  const drive = output(SESSION, TITLE, "artifact-drive", 1, {
    name: "..\\..\\C:\\Windows\\evil.txt",
    mediaType: "text/plain",
    versionId: "drive-v1",
  });
  const unc = output(SESSION, TITLE, "artifact-unc", 1, {
    name: "\\\\server\\share\\evil",
    mediaType: "text/plain",
    versionId: "unc-v1",
  });
  const reportOut = report(SESSION, TITLE, "report.md", "hostile-report-v1", [
    { id: "artifact-hostile", kind: "artifact", label: "artifact1", version: 1 },
    { id: "artifact-traversal", kind: "artifact", label: "artifact2", version: 1 },
    { id: "artifact-drive", kind: "artifact", label: "artifact3", version: 1 },
    { id: "artifact-unc", kind: "artifact", label: "artifact4", version: 1 },
    { id: "artifact-absent", kind: "artifact", label: "artifact5", version: 1 },
  ]);
  await installMockApi(page, {
    artifactContents: {
      "hostile-report-v1": "# 报告\n\n甲烷转化率提升。\n\n[恶意](javascript:alert(1)) [文件](file:///C:/Windows/win.ini) [数据](data:text/html,<script>alert(1)</script>) [正常](https://ok.example/page)\n\n见 [artifact1] [artifact2] [artifact3] [artifact4] [artifact5]。\n",
      "hostile-v1": "hostile <img src=x onerror=window.__xss=2>",
      "traversal-v1": "traversal",
      "drive-v1": "drive",
      "unc-v1": "unc",
    },
    artifactProvenance: {
      "hostile-v1": provenance(hostile.version, {
        code: [{ code: "<script>window.__xss=3</script>", language: "python", runId: "../../run-evil", tool: "python" }],
        dependencies: [{ artifact: { id: "source-hostile", kind: "dataset", logicalName: "../../secret.txt", name: "../../secret.txt" }, kind: "source_file", version: { id: "source-hostile-1", version: 1 } }],
        executionLog: [{ exitCode: 0, finishedAt: "2026-10-01T08:30:00.000Z", processEnvironment: { EVIL: "<img src=x onerror=window.__xss=4>" }, runId: "../../run-evil", status: "succeeded", stderr: "", stdout: "<img src=x onerror=window.__xss=5>", workingDirectory: "/runs/hostile" }],
      }),
    },
    artifactsBySession: { [SESSION]: [reportOut, hostile, traversal, drive, unc] },
    artifactVersions: {
      [`${SESSION}|artifact-report-report.md`]: [reportOut.version],
      [`${SESSION}|artifact-hostile`]: [hostile.version],
      [`${SESSION}|artifact-traversal`]: [traversal.version],
      [`${SESSION}|artifact-drive`]: [drive.version],
      [`${SESSION}|artifact-unc`]: [unc.version],
    },
    sessions: [makeSessionWithTranscript({ id: SESSION, title: TITLE })],
  });
  await page.goto("/");
  await openReport(page, TITLE, "report.md");
  const docBody = page.locator(".workspace-panel .doc-body");
  const hrefs = await docBody.locator("a").evaluateAll((anchors) => anchors.map((anchor) => ({
    href: anchor.getAttribute("href") ?? "", text: anchor.textContent ?? "",
  })));
  expect(hrefs.every((link) => !/^(javascript|file|data):/iu.test(link.href))).toBe(true);
  await expect(docBody.locator("a").filter({ hasText: "正常" })).toHaveAttribute("href", "https://ok.example/page");
  await expect(docBody.locator("a").filter({ hasText: "恶意" })).toHaveCount(0);
  await expect(docBody).toContainText("javascript:alert(1)");

  const dialog = page.locator(".artifact-dialog");
  const chips = page.locator(".workspace-panel .graph-chip");
  await chips.nth(0).click();
  await expect(dialog.locator("h2")).toHaveText("<img src=x onerror=window.__xss=1>.md");
  await dialog.getByRole("button", { name: "溯源" }).click();
  const prov = dialog.locator(".memory-artifact-provenance");
  await expect(prov.locator(".memory-code-body")).toHaveText("<script>window.__xss=3</script>");
  await expect(prov.locator(".memory-log-body")).toContainText("<img src=x onerror=window.__xss=5>");
  await expect(prov.locator(".memory-process-environment")).toContainText("<img src=x onerror=window.__xss=4>");
  await expect(prov.locator(".memory-dependency.is-file")).toHaveText("../../secret.txt");
  const collect = async (action: () => Promise<void>) => {
    const pending = page.waitForEvent("download");
    await action();
    const download = await pending;
    return { body: await readFile((await download.path())!), name: download.suggestedFilename() };
  };
  const content = await collect(() => dialog.getByRole("button", { name: "下载当前版本" }).click());
  expect(content.name).not.toMatch(/[\\/]/u);
  expect(content.name).not.toMatch(/^\.\./u);
  expect(content.name).not.toMatch(/^\\\\/u);
  expect(content.body.toString("utf8")).toBe("hostile <img src=x onerror=window.__xss=2>");
  const script = await collect(() => prov.getByRole("button", { name: "下载脚本" }).click());
  expect(script.name).not.toMatch(/[\\/]/u);
  expect(script.name).not.toMatch(/^\.\./u);
  expect(script.body.toString("utf8")).toBe("<script>window.__xss=3</script>");
  expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();
  await page.keyboard.press("Escape");
  for (const [index, snippet] of [[1, "secret.txt"], [2, "evil.txt"], [3, "server"]] as const) {
    await chips.nth(index).click();
    await expect(dialog.locator("h2")).toContainText(snippet);
    const download = await collect(() => dialog.getByRole("button", { name: "下载当前版本" }).click());
    expect(download.name).not.toMatch(/[\\/]/u);
    expect(download.name).not.toMatch(/^\.\./u);
    expect(download.name).not.toMatch(/^\\\\/u);
    await page.keyboard.press("Escape");
  }
  await chips.nth(4).click();
  await expect(dialog.locator(".memory-state")).toContainText("打不开这条产物。");
  expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();
});
