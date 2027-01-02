/**
 * E2E-META
 * Purpose: Exercise the Desktop scientific memory journey against the deterministic API fixture.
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
 * 科学记忆 as a citation, not a library: a final report's `[evidence1]` and
 * `[artifact1]` render as chips, a chip opens a card with the node's own
 * fields and the linear walk behind it, and 设置 › 科学记忆 says whether the
 * service answers right now.
 *
 * The old full-screen card list is gone on purpose. These tests assert the
 * reader's path through a report — open it, press a citation, read the card —
 * plus the two places a failure has to be visible: the card when the service
 * is off or gone, and the state beside the switch that decides it.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import { MEMORY_STATUS_POLL_MS } from "../src/views/MemoryStatus.js";
import {
  TOKEN,
  TOKEN_STORAGE_KEY,
  installMockApi,
  makeSession,
  makeSessionWithTranscript,
  type JsonRecord,
  type Mock,
  type MockOptions,
} from "./fixtures.js";
import { processEnvironmentOuterSummary } from "../../../test/helpers/artifact-provenance.ts";

const SESSION = "session-1";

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
    strength: "strong",
  },
};

const REPORT: JsonRecord = {
  label: "Artifact",
  id: "artifact-report#v1",
  sessionId: SESSION,
  excerpt: "report.md",
  createdAt: "2026-10-01T09:00:00.000Z",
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

/** The artifact the report cites as its raw data. It is a real artifact in
 *  the panel too, so 在产物面板中打开 has somewhere to land. */
const INPUT: JsonRecord = {
  label: "Artifact",
  id: "artifact-input#v1",
  sessionId: SESSION,
  excerpt: "previous.csv",
  createdAt: "2026-10-01T08:00:00.000Z",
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
  // Europe PMC returns a structured abstract as markup; the card has to read
  // the abstract out of it rather than print either the tags or the section
  // labels.
  extra: {
    abstract: "<h4>Background/purpose</h4><p>Nickel catalysts convert methane, but activity falls as coke deposits above 400 °C.</p>"
      + "<h4>Methods</h4><p>A fixed-bed reactor ran from 250 to 500 °C at 1 bar, with conversion measured by gas chromatography.</p>"
      + "<h4>Results</h4><p>Methane conversion over a nickel catalyst rises with temperature up to 350 °C.</p>",
    identifier: "10.1000/example",
    link: "https://europepmc.org/article/MED/12345678",
    title: "A paper on &lt;i&gt;methane&lt;/i&gt;",
  },
};

const CLAIM: JsonRecord = {
  label: "Claim",
  id: "claim-1",
  extra: { content: "Methane conversion is high" },
};

function chain(nodes: JsonRecord[]): JsonRecord {
  return { edges: [], nodes, total: nodes.length, truncated: false };
}

/** Evidence shows only what it was extracted from. The claim is here because
 *  the graph can walk to it; the tab must not, so the test can tell the two
 *  apart by the request it makes. */
const MEMORY: NonNullable<MockOptions["memory"]> = {
  hits: [EVIDENCE, REPORT, INPUT],
  chains: {
    "evidence-1|viewSourcePaper": chain([EVIDENCE, PAPER]),
    "evidence-1|viewCitingClaimForEvidence": chain([EVIDENCE, CLAIM]),
  },
};

const REPORT_BODY = "# 报告\n\n甲烷转化率提升 [evidence1]。原始数据见 [artifact1]。\n";

const REPORT_REFERENCES = [
  { id: "evidence-1", kind: "evidence", label: "evidence1" },
  { id: "artifact-input", kind: "artifact", label: "artifact1", version: 1 },
];

/** One artifact and one of its versions, in the shape the API answers with. */
function output(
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
      createdInSessionId: SESSION,
      createdInSessionTitle: "晶体结构分析",
      currentVersion: version,
      id: artifactId,
      kind: over.kind ?? "markdown",
      logicalName: over.name,
      name: over.name,
      origin: "run",
      projectId: "project-1",
      sessionId: SESSION,
      updatedAt: "2026-10-01T09:00:00.000Z",
    },
    version: {
      artifactId,
      content: { hash: `sha256:${artifactId}`, size: 18 },
      createdAt: "2026-10-01T09:00:00.000Z",
      executionRunIds: [],
      id: over.versionId,
      inputArtifactVersionIds: [],
      mediaType: over.mediaType ?? "text/markdown",
      projectId: "project-1",
      references: over.references,
      sessionId: SESSION,
      sourcePath: `/runs/one/${over.name}`,
      version,
    },
  };
}

const REPORT_OUTPUT = output("artifact-report", 1, {
  name: "report.md",
  references: REPORT_REFERENCES,
  versionId: "version-1",
});

const INPUT_OUTPUT = output("artifact-input", 1, {
  kind: "table",
  mediaType: "text/csv",
  name: "previous.csv",
  versionId: "input-version-1",
});

/** A second report whose one citation is the report above. Opening that
 *  citation puts a report with its own citations inside the artifact dialog,
 *  which is what lets a card open over a dialog. */
const SUMMARY_OUTPUT = output("artifact-summary", 1, {
  name: "summary.md",
  references: [{ id: "artifact-report", kind: "artifact", label: "artifact1", version: 1 }],
  versionId: "summary-version-1",
});

/** A second artifact, derived from like any other input: the 溯源 tab lists it
 *  beside the uploaded file, and pressing it is what opens the panel. */
const TREND_OUTPUT = output("artifact-trend", 1, {
  kind: "table",
  mediaType: "text/csv",
  name: "trend.csv",
  versionId: "trend-version-1",
});

/** The uploaded source file an artifact was derived from; the API resolves a
 *  graph source_file dependency to this catalog version. */
const SOURCE_RAW_OUTPUT = output("source-raw", 1, {
  kind: "dataset",
  mediaType: "text/csv",
  name: "raw.csv",
  versionId: "source-version-1",
});

/** The cited artifact's own record of how it was made, as the 溯源 tab reads
 *  it: the file it was derived from, the code that wrote it, the execution log
 *  and the environment that run used. */
const INPUT_PROVENANCE: JsonRecord = {
  code: [{
    code: "df = pd.read_csv('raw.csv')\ndf.to_csv('previous.csv')",
    language: "python",
    runId: "run-1a2b3c4d5e6f",
    tool: "python",
  }],
  dependencies: [{
    artifact: SOURCE_RAW_OUTPUT.artifact,
    kind: "source_file",
    version: SOURCE_RAW_OUTPUT.version,
  }, {
    artifact: {
      id: "artifact-trend",
      kind: "table",
      logicalName: "trend.csv",
      name: "trend.csv",
    },
    kind: "artifact",
    version: { id: "trend-version-1", version: 1 },
  }],
  environments: [{
    id: "env-1",
    language: "python",
    languageVersion: "3.12",
    packages: ["pandas=2.2.3"],
    platform: "linux-64",
    provisioner: "micromamba",
  }],
  executionLog: [{
    exitCode: 0,
    finishedAt: "2026-10-01T08:30:00.000Z",
    processEnvironment: { OMP_NUM_THREADS: "4" },
    runId: "run-1a2b3c4d5e6f",
    status: "succeeded",
    stderr: "",
    stdout: "wrote previous.csv",
    workingDirectory: "/runs/one",
  }],
  messages: [],
  review: [],
  version: INPUT_OUTPUT.version,
};

/** The same provenance when the graph-mirrored source file has no matching
 *  uploaded catalog version: the API keeps the row with an explicit reason. */
const UNRESOLVED_SOURCE_PROVENANCE: JsonRecord = {
  ...INPUT_PROVENANCE,
  dependencies: [{
    fileId: `source_file:session:${SESSION}:missing.csv`,
    kind: "source_file",
    mediaType: "text/csv",
    name: "missing.csv",
    path: "data/missing.csv",
    unavailableReason: "source_file_not_in_catalog",
  }, ...(INPUT_PROVENANCE.dependencies as JsonRecord[]).filter((dependency) => dependency.kind === "artifact")],
  version: INPUT_OUTPUT.version,
};

/** A document long enough that both of the dialog's tabs scroll: reading down
 *  the preview is what leaves the body at an offset when the tab changes. */
const LONG_SECTIONS = Array.from(
  { length: 60 },
  (_, index) => `## 第 ${index + 1} 节\n\n第 ${index + 1} 节的正文。`,
).join("\n\n");
const LONG_CODE = Array.from(
  { length: 80 },
  (_, index) => `frame_${index + 1} = pd.read_csv('raw_${index + 1}.csv')`,
).join("\n");

const LONG_OUTPUT = output("artifact-long", 1, {
  kind: "markdown",
  mediaType: "text/markdown",
  name: "long.md",
  versionId: "long-version-1",
});

const LONG_PROVENANCE: JsonRecord = {
  ...INPUT_PROVENANCE,
  code: [{ code: LONG_CODE, language: "python", runId: "run-1a2b3c4d5e6f", tool: "python" }],
  version: { id: "long-version-1", version: 1 },
};

const LONG_REPORT = output("artifact-report-long", 1, {
  name: "long-report.md",
  references: [
    { id: "evidence-1", kind: "evidence", label: "evidence1" },
    { id: "artifact-long", kind: "artifact", label: "artifact1", version: 1 },
  ],
  versionId: "long-report-version-1",
});

const LONG_REPORT_BODY = "# 报告\n\n甲烷转化率提升 [evidence1]。长文见 [artifact1]。\n";

/** Open the workspace panel on 产物 and open the report, which renders its
 *  citations as chips. */
async function openReport(page: Page, locale = "zh-CN"): Promise<Locator> {
  const en = locale === "en";
  await page.getByRole("button", { name: en ? "Workspace panel" : "工作区面板" }).click();
  const panel = page.locator(".workspace-panel");
  await panel.getByRole("tab", { name: en ? "Artifacts" : "产物" }).click();
  await panel.getByRole("button", { name: "report.md" }).click();
  await expect(panel.locator(".doc-body")).toContainText("甲烷转化率提升");
  return panel;
}

/** Review evidence for a destructive action: one PNG per state and locale, and
 *  only when REVIEW_SCREENSHOTS_DIR names a directory, so an ordinary run
 *  writes nothing. Same opt-in as research-package.spec.ts uses. */
async function capture(page: Page, state: string, locale: string): Promise<void> {
  const dir = process.env.REVIEW_SCREENSHOTS_DIR;
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  await page.screenshot({
    path: join(dir, `${state}-${locale === "en" ? "en" : "zh"}.png`),
    animations: "disabled",
  });
}

function lastCall(mock: Mock, path: string): JsonRecord | undefined {
  return mock.calls.filter((call) => call.path === path).at(-1);
}

/** How many times the page asked the control plane how it is doing. */
function healthCalls(mock: Mock): number {
  return mock.calls.filter((call) => call.path === "/api/health").length;
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

test("a report's evidence chip opens its details and provenance", async ({ page }) => {
  const mock = await installMockApi(page, {
    artifactContents: {
      "input-version-1": "样品,强度\nA,12.5\n",
      "version-1": REPORT_BODY,
    },
    artifactsBySession: { [SESSION]: [REPORT_OUTPUT, INPUT_OUTPUT] },
    memory: MEMORY,
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");
  const panel = await openReport(page);

  // The chip is the alias the report wrote, with no second vocabulary.
  const chips = panel.locator(".graph-chip");
  await expect(chips).toHaveText(["evidence1", "artifact1"]);

  await chips.nth(0).click();
  const dialog = page.locator(".memory-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.locator(".memory-kind-chip")).toHaveText("证据");
  await expect(dialog.locator("h2")).toHaveText("在 350 °C 下，甲烷转化率提升至 92%。");
  // 预览 is the old UI's evidence tab: the claim, then a compact meta strip.
  await expect(dialog.getByRole("button", { name: "预览" })).toHaveAttribute("aria-pressed", "true");
  await expect(dialog.locator(".evidence-content-text")).toHaveText("在 350 °C 下，甲烷转化率提升至 92%。");
  await expect(dialog.locator(".evidence-meta-prop").filter({ hasText: "图 2" })).toHaveCount(1);
  await expect(dialog.locator(".evidence-meta-prop").filter({ hasText: "measurement" })).toHaveCount(1);

  // The detail read is one scoped request, not a graph dump.
  const call = lastCall(mock, "/api/memory/query/by-node-type");
  expect(JSON.parse(call!.body!)).toEqual({ node_types: ["Evidence"], session_id: SESSION });

  // Provenance is one paper card, as in the old UI: no numbered step, no
  // "来源" heading, and the abstract is the body of the card.
  await dialog.getByRole("button", { name: "溯源" }).click();
  await expect(dialog.locator(".evidence-source-paper")).toHaveCount(1);
  await expect(dialog.locator(".evidence-source-paper-label")).toHaveText("文献");
  // The record stores its title with escaped markup; the card shows the words.
  await expect(dialog.locator(".evidence-source-paper-title")).toHaveText("A paper on methane");
  // The abstract reads as its sentences, one paragraph per block: no tag and
  // none of the source's section labels reach the reader.
  await expect(dialog.locator(".evidence-source-paper-abstract")).toHaveText([
    "Nickel catalysts convert methane, but activity falls as coke deposits above 400 °C.",
    "A fixed-bed reactor ran from 250 to 500 °C at 1 bar, with conversion measured by gas chromatography.",
    "Methane conversion over a nickel catalyst rises with temperature up to 350 °C.",
  ]);
  await expect(dialog).not.toContainText("<h4>");
  await expect(dialog).not.toContainText("<p>");
  await expect(dialog).not.toContainText("Background/purpose");
  await expect(dialog).not.toContainText("Methods");
  await expect(dialog).not.toContainText("Results");
  // The DOI-bearing record links out to where it was read.
  await expect(dialog.locator(".evidence-source-paper-link")).toHaveText("https://europepmc.org/article/MED/12345678");
  await expect(dialog.getByText("来源", { exact: true })).toHaveCount(0);
  await expect(dialog.getByText("Methane conversion is high")).toHaveCount(0);
  const chainCalls = mock.calls.filter((call) => call.path === "/api/memory/query/chain");
  expect(chainCalls).toHaveLength(1);
  expect(JSON.parse(chainCalls[0]!.body!).kind).toBe("viewSourcePaper");
});

// The journey runs once per locale: the delete affordance, the confirmation and
// the post-delete not-found chip are user-facing text, and the review evidence
// (REVIEW_SCREENSHOTS_DIR) has to show each of them in both languages.
for (const locale of ["zh-CN", "en"]) {
test(`a citation card deletes one evidence record and the report keeps working (${locale})`, async ({ page }) => {
  const en = locale === "en";
  const deleteLabel = en ? "Delete this memory" : "删除这条记忆";
  const notFoundTitle = en ? "This memory was not found" : "没有找到这条记忆";
  await page.addInitScript((value) => localStorage.setItem("sciencediscovery-desktop:locale", value), locale);
  const mock = await installMockApi(page, {
    artifactContents: {
      "input-version-1": "样品,强度\nA,12.5\n",
      "version-1": REPORT_BODY,
    },
    artifactsBySession: { [SESSION]: [REPORT_OUTPUT, INPUT_OUTPUT] },
    memory: MEMORY,
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");
  const panel = await openReport(page, locale);

  await panel.locator(".graph-chip").filter({ hasText: "evidence1" }).click();
  const card = page.locator(".memory-dialog");
  await expect(card).toBeVisible();
  const remove = card.getByRole("button", { name: deleteLabel });
  await expect(remove).toBeVisible();
  await capture(page, "20-citation-card-delete", locale);

  await remove.click();
  const confirmation = page.locator(".modal-panel").filter({ hasText: en ? "Delete this memory?" : "删除这条记忆？" });
  await expect(confirmation).toBeVisible();
  await expect(confirmation).toContainText("在 350 °C 下，甲烷转化率提升至 92%。");
  await expect(confirmation).toContainText(en ? "citation will show “not found”" : "引用会显示“未找到”");
  await capture(page, "21-confirm-delete", locale);

  // Cancel sends nothing and leaves the card, and its record, in place.
  await confirmation.locator("button.secondary-button").click();
  await expect(card).toBeVisible();
  expect(mock.calls.filter((call) => call.path === "/api/memory/delete/node")).toHaveLength(0);

  await remove.click();
  await confirmation.getByRole("button", { name: en ? "Delete" : "删除", exact: true }).click();
  await expect(card).toHaveCount(0);
  const deletion = lastCall(mock, "/api/memory/delete/node");
  expect(JSON.parse(deletion!.body!)).toEqual({
    node_id: "evidence-1",
    node_type: "Evidence",
    session_id: SESSION,
  });

  // The report is still readable; its chip now opens the existing not-found
  // card, without a delete action for a record that no longer exists.
  await expect(panel.locator(".doc-body")).toContainText("甲烷转化率提升");
  await panel.locator(".graph-chip").filter({ hasText: "evidence1" }).click();
  await expect(card).toContainText(notFoundTitle);
  await expect(card.getByRole("button", { name: deleteLabel })).toHaveCount(0);
  await capture(page, "22-chip-not-found", locale);
});
}

test("a report's artifact chip opens the artifact itself, in a dialog over the report", async ({ page }) => {
  const mock = await installMockApi(page, {
    artifactContents: {
      "input-version-1": "样品,强度\nA,12.5\n",
      "source-version-1": "raw,value\n1,2\n",
      "version-1": REPORT_BODY,
    },
    artifactProvenance: { "input-version-1": INPUT_PROVENANCE },
    artifactsBySession: { [SESSION]: [REPORT_OUTPUT, INPUT_OUTPUT, SOURCE_RAW_OUTPUT] },
    artifactVersions: { [`${SESSION}|artifact-input`]: [INPUT_OUTPUT.version] },
    memory: MEMORY,
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");
  const panel = await openReport(page);

  // Record what the dialog holds the first moment it exists in the DOM. The
  // frame is drawn from the press — the title comes from the reference the
  // report cited, not from the answer that follows — so the reader gets the
  // dialog without waiting for two round trips.
  await page.evaluate(() => {
    const record = window as unknown as { firstFrame?: unknown };
    record.firstFrame = null;
    new MutationObserver(() => {
      if (record.firstFrame !== null) return;
      const dialog = document.querySelector(".artifact-dialog");
      if (dialog === null) return;
      record.firstFrame = {
        hasTitle: dialog.querySelector(".artifact-dialog-head h2") !== null,
      };
    }).observe(document.body, { childList: true, subtree: true });
  });

  // The chip is a way into the artifact, not into a description of it: a
  // dialog in the middle of the window draws the same document the 产物 row
  // does, the report stays open behind it, and nothing reads the graph.
  await panel.locator(".graph-chip").nth(1).click();
  const dialog = page.locator(".artifact-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.locator(".memory-kind-chip")).toHaveText("table");
  await expect(dialog.locator("h2")).toHaveText("previous.csv");
  await expect(dialog.locator(".artifact-dialog-source")).toHaveText("更新于会话 晶体结构分析");
  await expect(dialog.locator(".data-table tbody tr")).toHaveCount(1);
  await expect(page.locator(".memory-dialog")).toHaveCount(0);
  // The press draws the frame before the bytes land: at the first moment a
  // dialog exists in the DOM it already names the artifact it is opening.
  const firstFrame = await page.evaluate(
    () => (window as unknown as { firstFrame: { hasTitle: boolean } }).firstFrame,
  );
  expect(firstFrame.hasTitle).toBe(true);
  // The old UI's tabs, and the version download beside them.
  await expect(dialog.getByRole("button", { name: "预览" })).toHaveAttribute("aria-pressed", "true");
  await expect(dialog.getByRole("button", { name: "下载当前版本" })).toBeEnabled();
  // The report the reader was in is still the panel's open document.
  await expect(panel.locator(".doc-tab.is-active .doc-tab-name")).toHaveText("report.md");
  expect(mock.calls.filter((call) => call.path.startsWith("/api/memory/"))).toHaveLength(0);

  // 溯源 is the version's own record, as the old UI showed it: the file it was
  // derived from, the code that wrote it, the execution log and its
  // environment. Nothing here is a graph read.
  await dialog.getByRole("button", { name: "溯源" }).click();
  const provenance = dialog.locator(".memory-artifact-provenance");
  await expect(provenance).toBeVisible();
  const sourceFileDependency = provenance.locator("button.memory-dependency.is-file");
  await expect(sourceFileDependency).toContainText("raw.csv");
  await expect(provenance.locator(".memory-code-body")).toContainText("pd.read_csv");
  await expect(provenance.getByRole("button", { name: "下载脚本" })).toBeVisible();
  await expect(provenance.locator(".memory-log-body")).toContainText("wrote previous.csv");
  await expect(provenance.locator(".memory-process-environment")).toContainText("进程环境");
  await expect(provenance.locator(".memory-environment")).toContainText("pandas=2.2.3");
  expect(mock.calls.filter((call) => call.path.startsWith("/api/memory/"))).toHaveLength(0);

  // Escape returns to the report without changing either surface.
  await page.keyboard.press("Escape");
  await expect(page.locator(".artifact-dialog")).toHaveCount(0);
  await expect(panel.locator(".doc-tab.is-active .doc-tab-name")).toHaveText("report.md");
});

test("a long process-environment value keeps the outer disclosure summary targetable", async ({ page }) => {
  const longValue = `C:\\Users\\runner\\AppData\\Local\\Temp\\${"sd-packaged-smoke-".repeat(10)}\\value`;
  const longProvenance: JsonRecord = {
    ...INPUT_PROVENANCE,
    executionLog: [{
      ...(INPUT_PROVENANCE.executionLog as JsonRecord[])[0],
      processEnvironment: { LONG_ENV_VALUE: longValue, OMP_NUM_THREADS: "4" },
    }],
  };
  await installMockApi(page, {
    artifactContents: {
      "input-version-1": "样品,强度\nA,12.5\n",
      "version-1": REPORT_BODY,
    },
    artifactProvenance: { "input-version-1": longProvenance },
    artifactsBySession: { [SESSION]: [REPORT_OUTPUT, INPUT_OUTPUT] },
    artifactVersions: { [`${SESSION}|artifact-input`]: [INPUT_OUTPUT.version] },
    memory: MEMORY,
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");
  const panel = await openReport(page);

  await panel.locator(".graph-chip").nth(1).click();
  const dialog = page.locator(".artifact-dialog");
  await expect(dialog.locator("h2")).toHaveText("previous.csv");
  await dialog.getByRole("button", { name: "溯源" }).click();
  const provenance = dialog.locator(".memory-artifact-provenance");
  await expect(provenance).toBeVisible();
  const environment = provenance.locator(".memory-execution").first().locator(".memory-process-environment");
  await expect(environment).toBeVisible();

  // Values over 160 characters render a nested <details><summary>; the outer
  // summary must still be the only element the shared locator resolves to.
  const longRow = environment.locator(".memory-process-environment-row").filter({ hasText: "LONG_ENV_VALUE" });
  await expect(longRow.locator("summary")).toHaveCount(1);
  const summary = processEnvironmentOuterSummary(environment);
  await expect(summary).toHaveText("进程环境（2 个变量）");
  await summary.click();
  await expect(environment.locator(".memory-process-environment-row")).toHaveCount(2);
  await expect(longRow.locator("summary")).toContainText(longValue.slice(0, 160));
  await longRow.locator("summary").click();
  await expect(longRow.locator("pre")).toHaveText(longValue);
});

test("Escape closes the card opened over a report's dialog, not the dialog under it", async ({ page }) => {
  await installMockApi(page, {
    artifactContents: {
      "input-version-1": "样品,强度\nA,12.5\n",
      "summary-version-1": "本轮结论汇总见 [artifact1]。\n",
      "version-1": REPORT_BODY,
    },
    artifactsBySession: { [SESSION]: [SUMMARY_OUTPUT, REPORT_OUTPUT, INPUT_OUTPUT] },
    artifactVersions: { [`${SESSION}|artifact-report`]: [REPORT_OUTPUT.version] },
    memory: MEMORY,
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");
  await page.getByRole("button", { name: "工作区面板" }).click();
  const panel = page.locator(".workspace-panel");
  await panel.getByRole("tab", { name: "产物" }).click();
  await panel.getByRole("button", { name: "summary.md" }).click();
  await expect(panel.locator(".doc-body")).toContainText("本轮结论汇总见");

  // summary.md cites report.md, and the dialog report.md opens in draws that
  // report's own citations.
  await panel.locator(".graph-chip").click();
  const dialog = page.locator(".artifact-dialog");
  await expect(dialog.locator("h2")).toHaveText("report.md");
  const chips = dialog.locator(".graph-chip");
  await expect(chips).toHaveText(["evidence1", "artifact1"]);

  // A citation pressed inside the dialog opens its card over it: the reader
  // went one surface deeper, so both are open at once.
  await chips.nth(0).click();
  const card = page.locator(".memory-dialog");
  await expect(card).toBeVisible();
  await expect(card.locator("h2")).toHaveText("在 350 °C 下，甲烷转化率提升至 92%。");

  // Escape undoes the last press. The card goes and the document it was
  // opened in stays, which is the promise the card makes when it closes: the
  // reader is left where the chip was pressed, not on a blank panel.
  await page.keyboard.press("Escape");
  await expect(card).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await expect(dialog.locator("h2")).toHaveText("report.md");

  // The dialog's own way out is a second Escape.
  await page.keyboard.press("Escape");
  await expect(page.locator(".artifact-dialog")).toHaveCount(0);
  await expect(panel.locator(".doc-tab.is-active .doc-tab-name")).toHaveText("summary.md");
});

test("a chip press draws the dialog's frame before the version's bytes land", async ({ page }) => {
  await installMockApi(page, {
    artifactContents: {
      "input-version-1": "样品,强度\nA,12.5\n",
      "version-1": REPORT_BODY,
    },
    artifactsBySession: { [SESSION]: [REPORT_OUTPUT, INPUT_OUTPUT] },
    memory: MEMORY,
    sessions: [makeSessionWithTranscript()],
  });
  // Hold the version's bytes so the frame it is drawn before can be observed:
  // on a local API the gap is milliseconds and a test that only waits for the
  // table would pass with or without the placeholder.
  await page.route(/\/api\/sessions\/[^/]+\/artifact-versions\/[^/]+\/content$/, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 400));
    await route.fallback();
  });
  await page.goto("/");
  const panel = await openReport(page);

  await panel.locator(".graph-chip").nth(1).click();
  const dialog = page.locator(".artifact-dialog");
  await expect(dialog).toBeVisible();
  // The title is the reference's, so it is there before the answer is.
  await expect(dialog.locator(".artifact-dialog-head h2")).toHaveText("previous.csv");
  await expect(dialog.locator(".artifact-dialog-body")).toHaveAttribute("aria-busy", "true");
  await expect(dialog.locator(".artifact-dialog-body .doc-note")).toHaveText("正在打开产物…");
  // The document replaces the placeholder in the same dialog.
  await expect(dialog.locator(".data-table tbody tr")).toHaveCount(1);
  await expect(dialog.locator(".doc-note")).toHaveCount(0);
});

test("a provenance tab opens at its first line, not where the preview was left", async ({ page }) => {
  await installMockApi(page, {
    artifactContents: {
      "long-report-version-1": LONG_REPORT_BODY,
      "long-version-1": LONG_SECTIONS,
    },
    artifactProvenance: { "long-version-1": LONG_PROVENANCE },
    artifactsBySession: { [SESSION]: [LONG_REPORT, LONG_OUTPUT] },
    memory: MEMORY,
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");
  await page.getByRole("button", { name: "工作区面板" }).click();
  const panel = page.locator(".workspace-panel");
  await panel.getByRole("tab", { name: "产物" }).click();
  await panel.getByRole("button", { name: "long-report.md" }).click();
  await expect(panel.locator(".doc-body")).toContainText("甲烷转化率提升");

  await panel.locator(".graph-chip").filter({ hasText: "artifact1" }).click();
  const dialog = page.locator(".artifact-dialog");
  await expect(dialog.locator(".artifact-dialog-head h2")).toHaveText("long.md");
  const body = dialog.locator(".artifact-dialog-body");

  // Read to the end of the preview, as a reader does before checking where a
  // figure came from.
  await body.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await expect.poll(() => body.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);

  // 溯源 is its own page, so it opens at its own first line rather than
  // halfway down at the preview's offset.
  await dialog.getByRole("button", { name: "溯源" }).click();
  await expect(dialog.locator(".memory-artifact-provenance")).toBeVisible();
  await expect.poll(() => body.evaluate((el) => el.scrollTop)).toBe(0);
});

test("a 上游文件 link opens the dependency beside the dialog, not in place of it", async ({ page }) => {
  const mock = await installMockApi(page, {
    artifactContents: {
      "input-version-1": "样品,强度\nA,12.5\n",
      "source-version-1": "raw,value\n1,2\n",
      "trend-version-1": "月,值\n1,3\n",
      "version-1": REPORT_BODY,
    },
    artifactProvenance: { "input-version-1": INPUT_PROVENANCE },
    artifactsBySession: { [SESSION]: [REPORT_OUTPUT, INPUT_OUTPUT, SOURCE_RAW_OUTPUT, TREND_OUTPUT] },
    artifactVersions: {
      [`${SESSION}|artifact-input`]: [INPUT_OUTPUT.version],
      [`${SESSION}|artifact-trend`]: [TREND_OUTPUT.version],
    },
    memory: MEMORY,
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");
  const panel = await openReport(page);

  await panel.locator(".graph-chip").nth(1).click();
  const dialog = page.locator(".artifact-dialog");
  await expect(dialog.locator("h2")).toHaveText("previous.csv");
  await dialog.getByRole("button", { name: "溯源" }).click();
  const provenance = dialog.locator(".memory-artifact-provenance");

  // A resolved source_file dependency opens its exact uploaded catalog
  // version beside the dialog, just like an upstream artifact dependency.
  const sourceFileDependency = provenance.locator("button.memory-dependency.is-file");
  await expect(sourceFileDependency).toContainText("raw.csv");
  await sourceFileDependency.click();
  await expect(panel.locator(".doc-tab.is-active .doc-tab-name")).toHaveText("raw.csv");
  await expect(panel.locator(".data-table tbody")).toContainText("1");
  expect(lastCall(mock, `/api/sessions/${SESSION}/artifact-versions/source-version-1/content`)).toBeDefined();
  await expect(dialog.locator("h2")).toHaveText("previous.csv");
  await provenance.getByRole("button", { name: /trend\.csv/u }).click();

  // The dialog is still the document the link was pressed in: the question was
  // about previous.csv, and swapping it would take the context away.
  await expect(dialog.locator("h2")).toHaveText("previous.csv");
  await dialog.getByRole("button", { name: "预览" }).click();
  await expect(dialog.locator(".data-table tbody")).toContainText("A");
  // The dependency opened beside it, and the surfaces keep their own chrome:
  // no ring is drawn on either one.
  await expect(panel.locator(".doc-tab.is-active .doc-tab-name")).toHaveText("trend.csv");
  await expect(panel.locator(".data-table tbody")).toContainText("1");
  await expect(panel).not.toHaveClass(/is-linked/u);
  await expect(dialog).not.toHaveClass(/is-linked/u);
  // Nothing occludes anything: the dialog stops where the panel begins.
  const panelBox = (await panel.boundingBox())!;
  const dialogBox = (await dialog.boundingBox())!;
  expect(dialogBox.x + dialogBox.width).toBeLessThanOrEqual(panelBox.x + 1);

  // The version the link named is the one that was read, not the newest.
  expect(lastCall(mock, `/api/sessions/${SESSION}/artifact-versions/trend-version-1/content`)).toBeDefined();

  // Closing the dialog ends the gesture; the panel keeps what it opened.
  await page.keyboard.press("Escape");
  await expect(page.locator(".artifact-dialog")).toHaveCount(0);
  await expect(panel.locator(".doc-tab.is-active .doc-tab-name")).toHaveText("trend.csv");
});

test("an unresolved source_file dependency stays a visible button with its explicit reason", async ({ page }) => {
  await installMockApi(page, {
    artifactContents: {
      "input-version-1": "样品,强度\nA,12.5\n",
      "version-1": REPORT_BODY,
    },
    artifactProvenance: { "input-version-1": UNRESOLVED_SOURCE_PROVENANCE },
    artifactsBySession: { [SESSION]: [REPORT_OUTPUT, INPUT_OUTPUT] },
    artifactVersions: { [`${SESSION}|artifact-input`]: [INPUT_OUTPUT.version] },
    memory: MEMORY,
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");
  const panel = await openReport(page);
  await panel.locator(".graph-chip").nth(1).click();
  const dialog = page.locator(".artifact-dialog");
  await expect(dialog.locator("h2")).toHaveText("previous.csv");
  await dialog.getByRole("button", { name: "溯源" }).click();
  const provenance = dialog.locator(".memory-artifact-provenance");

  const missing = provenance.locator("button.memory-dependency.is-file.is-unavailable");
  await expect(missing).toBeVisible();
  await expect(missing).toContainText("missing.csv");
  await expect(missing).toContainText("不可用（产物目录中没有对应版本）");
  expect(await missing.evaluate((element) => element.tagName)).toBe("BUTTON");
  await expect(missing).toHaveAttribute("aria-disabled", "true");
  await expect(missing).toHaveAttribute("title", "不可用（产物目录中没有对应版本）");

  // The unavailable row stays explanatory: pressing it does not pretend to open
  // a version or replace what the dialog and panel already show.
  await missing.dispatchEvent("click");
  await expect(dialog.locator("h2")).toHaveText("previous.csv");
  await expect(panel.locator(".doc-tab.is-active .doc-tab-name")).toHaveText("report.md");
});

test("the card names a rejected credential instead of blaming a timeout", async ({ page }) => {
  // Issue #1352: the memory service answered 401, so it is up and this
  // installation's internal token is wrong. The card must not repeat the
  // "did not answer" story, and retrying the same token cannot help.
  await installMockApi(page, {
    artifactContents: { "version-1": REPORT_BODY },
    artifactsBySession: { [SESSION]: [REPORT_OUTPUT] },
    memory: { hits: [], reason: "memory_graph_unauthorized" },
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");
  const panel = await openReport(page);

  await panel.locator(".graph-chip").nth(0).click();
  const dialog = page.locator(".memory-dialog");
  await expect(dialog.getByText("记忆服务拒绝了访问凭据")).toBeVisible();
  await expect(dialog.getByText(/内部令牌/u)).toBeVisible();
  await expect(dialog.getByText("暂时读不到科学记忆")).toHaveCount(0);
  await expect(dialog.getByText("记忆服务没有响应。稍后再试一次。")).toHaveCount(0);
  // The status line in settings is where the same state is explained.
  await expect(dialog.getByRole("button", { name: "打开科学记忆设置" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "重试" })).toHaveCount(0);
});

test("a disabled memory graph says so in the card instead of an empty story", async ({ page }) => {
  await installMockApi(page, {
    artifactContents: { "version-1": REPORT_BODY },
    artifactsBySession: { [SESSION]: [REPORT_OUTPUT] },
    memory: { reason: "memory_graph_disabled" },
    memorySettings: { enabled: false },
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");
  const panel = await openReport(page);

  await panel.locator(".graph-chip").nth(0).click();
  const dialog = page.locator(".memory-dialog");
  await expect(dialog.getByText("科学记忆没有开启")).toBeVisible();
  await expect(dialog.locator(".evidence-source-papers")).toHaveCount(0);

  // The way out is the switch, and it is one press away. The graph is off, not
  // temporarily gone, so there is nothing a re-read could change.
  await expect(dialog.getByRole("button", { name: "重试" })).toHaveCount(0);
  await dialog.getByRole("button", { name: "打开科学记忆设置" }).click();
  await expect(page.locator(".config-panel")).toBeVisible();
  await expect(page.locator(".settings-group-detail h3")).toHaveText("科学记忆");
});

/** Both reasons the graph gives for a temporary refusal mean "could not answer
 *  now", not "nothing was recorded": the card has to keep the reference it was
 *  opened for and re-read it where it stands. */
for (const reason of ["memory_graph_unreachable", "memory_graph_query_limit"]) {
  test(`the card retries a citation after ${reason} and shows it once the graph answers`, async ({ page }) => {
    // The fixture reads this object on every request, so clearing `reason`
    // here is what the graph answering again looks like to the running app.
    const memory: { hits: JsonRecord[]; reason?: string } = { hits: [EVIDENCE], reason };
    const mock = await installMockApi(page, {
      artifactContents: { "version-1": REPORT_BODY },
      artifactsBySession: { [SESSION]: [REPORT_OUTPUT] },
      memory,
      sessions: [makeSessionWithTranscript()],
    });
    await page.goto("/");
    const panel = await openReport(page);

    await panel.locator(".graph-chip").nth(0).click();
    const dialog = page.locator(".memory-dialog");
    await expect(dialog.getByText("暂时读不到科学记忆")).toBeVisible();
    await expect(dialog.locator(".evidence-content-text")).toHaveCount(0);
    // The copy invites another try, and the card offers exactly that. A
    // settings page cannot bring a restarting sidecar or a spent budget back,
    // so it is not where a temporary outage sends the reader.
    await expect(dialog.getByRole("button", { name: "重试" })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "打开科学记忆设置" })).toHaveCount(0);

    const firstRead = mock.calls.filter((call) => call.path === "/api/memory/query/by-node-type");
    expect(firstRead).toHaveLength(1);

    // The service comes back without the card being closed or reopened. The
    // press re-reads the same reference and the evidence lands in this card.
    memory.reason = undefined;
    await dialog.getByRole("button", { name: "重试" }).click();
    await expect(dialog.locator(".evidence-content-text")).toHaveText("在 350 °C 下，甲烷转化率提升至 92%。");

    const reads = mock.calls.filter((call) => call.path === "/api/memory/query/by-node-type");
    expect(reads).toHaveLength(2);
    expect(JSON.parse(reads[1]!.body!)).toEqual(JSON.parse(reads[0]!.body!));
  });
}

test("the card retries a citation when the query request itself fails", async ({ page }) => {
  const mock = await installMockApi(page, {
    artifactContents: { "version-1": REPORT_BODY },
    artifactsBySession: { [SESSION]: [REPORT_OUTPUT] },
    fail: { message: "gateway timed out", method: "POST", path: "/api/memory/query/by-node-type", status: 500 },
    memory: { hits: [EVIDENCE] },
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");
  const panel = await openReport(page);

  await panel.locator(".graph-chip").nth(0).click();
  const dialog = page.locator(".memory-dialog");
  await expect(dialog.getByText("读取失败")).toBeVisible();
  await expect(dialog.getByText("gateway timed out")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "重试" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "打开科学记忆设置" })).toHaveCount(0);

  // A request failure is retried as a request: the press issues a second read
  // of the same reference instead of leaving the reader to close the card.
  await dialog.getByRole("button", { name: "重试" }).click();
  await expect.poll(() => mock.calls.filter((call) => call.path === "/api/memory/query/by-node-type").length)
    .toBe(2);
  await expect(dialog.getByText("gateway timed out")).toBeVisible();
});

test("a provenance hop that cannot reach the graph is an error, not an empty story", async ({ page }) => {
  await installMockApi(page, {
    artifactContents: { "version-1": REPORT_BODY },
    artifactsBySession: { [SESSION]: [REPORT_OUTPUT] },
    memory: {
      hits: [EVIDENCE],
      chains: {
        "evidence-1|viewSourcePaper": {
          edges: [],
          nodes: [],
          reason: "memory_graph_unreachable",
          total: 0,
          truncated: false,
        },
      },
    },
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");
  const panel = await openReport(page);

  await panel.locator(".graph-chip").nth(0).click();
  const dialog = page.locator(".memory-dialog");
  await dialog.getByRole("button", { name: "溯源" }).click();

  await expect(dialog.getByText("记忆服务没有响应。稍后再试一次。")).toBeVisible();
  await expect(dialog.locator(".evidence-source-papers")).toHaveCount(0);
});

test("a provenance hop that is refused for its credential offers the settings route", async ({ page }) => {
  // The list and the provenance tab classify the same reason the same way: a
  // 401 is not a timeout, so the tab shows the auth copy and the settings
  // action instead of a Retry that would resend the same token.
  await installMockApi(page, {
    artifactContents: { "version-1": REPORT_BODY },
    artifactsBySession: { [SESSION]: [REPORT_OUTPUT] },
    memory: {
      hits: [EVIDENCE],
      chains: {
        "evidence-1|viewSourcePaper": {
          edges: [],
          nodes: [],
          reason: "memory_graph_unauthorized",
          total: 0,
          truncated: false,
        },
      },
    },
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");
  const panel = await openReport(page);

  await panel.locator(".graph-chip").nth(0).click();
  const dialog = page.locator(".memory-dialog");
  await dialog.getByRole("button", { name: "溯源" }).click();

  await expect(dialog.getByText("记忆服务拒绝了访问凭据")).toBeVisible();
  await expect(dialog.getByText(/内部令牌/u)).toBeVisible();
  await expect(dialog.getByText("记忆服务没有响应。稍后再试一次。")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "打开科学记忆设置" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "重试" })).toHaveCount(0);
});

test("the memory state reads beside the switch, and only while the switch is on", async ({ page }) => {
  const mock = await installMockApi(page, {
    memorySettings: { enabled: false },
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");

  // The task header says what the page is about; a question about storage is
  // answered where the reader can act on it.
  await expect(page.locator(".task-head .memory-status")).toHaveCount(0);

  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  await dialog.getByRole("button", { name: "科学记忆" }).click();
  await expect(dialog.locator(".settings-group-detail h3")).toHaveText("科学记忆");

  const enabled = dialog.getByRole("switch", { name: "启用科学记忆" });
  // #2688: the explanation is always visible below the title, not behind "!".
  const enabledRow = dialog.locator(".settings-row").filter({ hasText: "启用科学记忆" });
  await expect(enabledRow.locator(".row-hint-affordance")).toHaveCount(0);
  const enabledHint = enabledRow.locator(".row-title small");
  await expect(enabledHint).toHaveText("关闭后不再写入或读取记忆，已有数据保留。");
  await expect(enabledHint).toBeVisible();
  const status = dialog.locator(".memory-status");
  await expect(enabled).toHaveAttribute("aria-checked", "false");

  // Off is off: nothing to report, and nothing to ask. The page reads the
  // service only once the switch turns it on.
  await expect(status).toHaveCount(0);
  const probes = healthCalls(mock);
  await page.waitForTimeout(500);
  expect(healthCalls(mock)).toBe(probes);

  await enabled.click();
  await expect.poll(() => mock.state.memorySettings.enabled).toBe(true);
  await expect(status).toHaveClass(/is-healthy/u);
  await expect(status).toContainText("运行正常");
  expect(healthCalls(mock)).toBeGreaterThan(probes);

  // 重新检查 asks at once rather than waiting for the line's own next turn.
  mock.state.memorySettings.memoryGraphStatus = "degraded";
  await status.getByRole("button", { name: "重新检查" }).click();
  await expect(status).toHaveClass(/is-degraded/u);
  await expect(status).toContainText("连接失败");

  // A service that answers but refuses this installation's token is not
  // "cannot connect": the row names the credential and never claims the
  // installation is running normally.
  mock.state.memorySettings.memoryGraphStatus = "unauthorized";
  await status.getByRole("button", { name: "重新检查" }).click();
  await expect(status).toHaveClass(/is-unauthorized/u);
  await expect(status).toContainText("凭据被拒绝");
  await expect(status).not.toContainText("运行正常");

  // A store that has not been given its credential is the memory service's own
  // configuration; this window has no field to enter one, so it reads as any
  // service that is not working rather than naming a step the reader cannot
  // take from here.
  mock.state.memorySettings.memoryGraphStatus = "needs-password";
  await status.getByRole("button", { name: "重新检查" }).click();
  await expect(status).toHaveClass(/is-degraded/u);
  await expect(status).toContainText("连接失败");
  await expect(dialog.getByText("需要密码")).toHaveCount(0);

  // Recovery is not the reader's job either (Issue #1384): the line the reader
  // is looking at asks again on its own, so a service that comes back while
  // this pane stays open stops reading 连接失败 within one interval, without a
  // reload and without another press.
  mock.state.memorySettings.memoryGraphStatus = "healthy";
  await expect(status).toHaveClass(/is-healthy/u, { timeout: MEMORY_STATUS_POLL_MS + 5_000 });
  await expect(status).toContainText("运行正常");

  // Turning it off takes the line, and the question, away again.
  await enabled.click();
  await expect.poll(() => mock.state.memorySettings.enabled).toBe(false);
  const write = mock.calls.findLast((call) => call.path === "/api/memory/settings" && call.method === "PUT");
  expect(JSON.parse(write?.body ?? "null")).toEqual({ enabled: false });
  await expect(status).toHaveCount(0);

  // The switch is the page's whole surface: where the graph is stored is the
  // memory service's configuration, not something this window asks about.
  await expect(page.getByRole("button", { name: "存储后端" })).toHaveCount(0);
  await expect(page.getByLabel("密码")).toHaveCount(0);
});

/** A report whose one citation pins an artifact at an older version, while the
 *  catalog's newest version is a second one. */
const HISTORY_BODY = "# 报告\n\n甲烷转化率提升 [artifact1]。\n";

const HISTORY_REPORT = output("artifact-report", 1, {
  name: "report.md",
  references: [{ id: "artifact-data", kind: "artifact", label: "artifact1", version: 1 }],
  versionId: "version-1",
});

const DATA_V1 = output("artifact-data", 1, {
  kind: "table",
  mediaType: "text/csv",
  name: "data.csv",
  versionId: "data-version-1",
});

const DATA_V2 = output("artifact-data", 2, {
  kind: "table",
  mediaType: "text/csv",
  name: "data.csv",
  versionId: "data-version-2",
});

const DATA_V3 = output("artifact-data", 3, {
  kind: "table",
  mediaType: "text/csv",
  name: "data.csv",
  versionId: "data-version-3",
});

/** The uploaded PDF an Evidence was extracted from. Uploads reach the card as
 *  a SourceFile node whose id names the Session and the file, and whose bytes
 *  are read back through the workspace file route because the upload never
 *  registered a catalog artifact. */
const PDF_SOURCE: JsonRecord = {
  label: "SourceFile",
  id: "source_file:session:session-1:uploaded-paper.pdf",
  extra: { name: "uploaded-paper.pdf", path: "uploaded-paper.pdf" },
};

const PDF_MEMORY: NonNullable<MockOptions["memory"]> = {
  hits: [EVIDENCE],
  chains: {
    "evidence-1|viewSourcePaper": chain([EVIDENCE, PDF_SOURCE]),
  },
};

/**
 * E2E-META
 * Purpose: A refused 科学记忆 settings write keeps the switch where it was and names the reason.
 * Steps:
 *   1. Open 设置 › 科学记忆 with the switch on and make PUT /api/memory/settings fail.
 *   2. Flip the switch off and let the write be refused.
 *   3. Assert the switch is still on and the server's reason is shown.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; model behavior is deterministic fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: fixture token only
 * CostSideEffects: isolated browser records only
 */
test("a refused settings save leaves the switch on and shows the reason", async ({ page }) => {
  const mock = await installMockApi(page, {
    fail: {
      message: "memory settings could not be saved",
      method: "PUT",
      path: "/api/memory/settings",
      status: 500,
    },
    memorySettings: { enabled: true },
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");

  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  await dialog.getByRole("button", { name: "科学记忆" }).click();
  await expect(dialog.locator(".settings-group-detail h3")).toHaveText("科学记忆");

  const enabled = dialog.getByRole("switch", { name: "启用科学记忆" });
  await expect(enabled).toHaveAttribute("aria-checked", "true");

  await enabled.click();
  await expect.poll(() => mock.calls.filter((call) => (
    call.method === "PUT" && call.path === "/api/memory/settings"
  )).length).toBe(1);

  // The write is refused, so the switch falls back to the loaded value: the
  // page cannot claim memory is off when the service still has it on.
  await expect(dialog.locator(".row-note.is-error")).toHaveText("memory settings could not be saved");
  await expect(enabled).toHaveAttribute("aria-checked", "true");
  await expect(enabled).not.toBeDisabled();
  expect(mock.state.memorySettings.enabled).toBe(true);

  // The press sent exactly one write, and it named the value the reader meant.
  const writes = mock.calls.filter((call) => call.method === "PUT" && call.path === "/api/memory/settings");
  expect(writes).toHaveLength(1);
  expect(JSON.parse(writes[0]!.body!)).toEqual({ enabled: false });
});

/**
 * E2E-META
 * Purpose: An uploaded PDF is an Evidence's provenance, and deleting the evidence leaves the citation not found.
 * Steps:
 *   1. Open the report citation whose source chain is an uploaded PDF.
 *   2. Open 溯源 and read the PDF preview from the workspace file route.
 *   3. Delete the evidence and reopen the same citation.
 *   4. Assert the card says the memory was not found instead of rendering blank or an error.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; model behavior is deterministic fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: fixture token only
 * CostSideEffects: isolated browser records only
 */
test("an uploaded PDF is the provenance of evidence, and a deletion leaves the citation not found", async ({ page }) => {
  await installMockApi(page, {
    artifactContents: { "version-1": REPORT_BODY },
    artifactsBySession: { [SESSION]: [REPORT_OUTPUT] },
    fileContents: {
      "uploaded-paper.pdf": {
        body: "%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n",
        contentType: "application/pdf",
      },
    },
    memory: PDF_MEMORY,
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");
  const panel = await openReport(page);

  await panel.locator(".graph-chip").filter({ hasText: "evidence1" }).click();
  const card = page.locator(".memory-dialog");
  await expect(card).toBeVisible();

  // 溯源 shows the uploaded file as its own source card, and the PDF is drawn
  // in a frame rather than offered as a download link.
  await card.getByRole("button", { name: "溯源" }).click();
  await expect(card.locator(".evidence-source-paper-label")).toHaveText("上传文件");
  await expect(card.locator(".evidence-source-paper-title")).toHaveText("uploaded-paper.pdf");
  const frame = card.locator("iframe.evidence-source-frame");
  await expect(frame).toHaveAttribute("title", "uploaded-paper.pdf");
  await expect(card.locator(".memory-trace-empty")).toHaveCount(0);

  // Deleting the evidence is a real write; the card closes on success.
  await card.getByRole("button", { name: "删除这条记忆" }).click();
  const confirmation = page.locator(".modal-panel").filter({ hasText: "删除这条记忆？" });
  await confirmation.getByRole("button", { name: "删除", exact: true }).click();
  await expect(card).toHaveCount(0);

  // The same citation now resolves to nothing recorded: a not-found card, not
  // a blank provenance tab and not a read failure.
  await panel.locator(".graph-chip").filter({ hasText: "evidence1" }).click();
  await expect(card).toContainText("没有找到这条记忆");
  await expect(card.locator(".evidence-source-papers")).toHaveCount(0);
  await expect(card.getByText("读取失败")).toHaveCount(0);
  await expect(card.getByText("暂时读不到科学记忆")).toHaveCount(0);
});

/**
 * E2E-META
 * Purpose: A report chip pinned to an older artifact version opens that version, not the newest one.
 * Steps:
 *   1. Open a report whose citation fixes the artifact at version 1, with version 2 in the catalog.
 *   2. Press the chip and read the version picker and the preview.
 *   3. Assert the pinned version's id and bytes are shown, and the newest version's bytes are not.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; model behavior is deterministic fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: fixture token only
 * CostSideEffects: isolated browser records only
 */
test("a report chip pinned to an old artifact version opens that version, not the latest", async ({ page }) => {
  await installMockApi(page, {
    artifactContents: {
      "data-version-1": "样品,值\nA,旧值\n",
      "data-version-2": "样品,值\nA,新值\n",
      "version-1": HISTORY_BODY,
    },
    artifactVersions: { [`${SESSION}|artifact-data`]: [DATA_V1.version, DATA_V2.version] },
    artifactsBySession: { [SESSION]: [HISTORY_REPORT, DATA_V2] },
    memory: MEMORY,
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");
  const panel = await openReport(page);

  await panel.locator(".graph-chip").filter({ hasText: "artifact1" }).click();
  const dialog = page.locator(".artifact-dialog");
  await expect(dialog.locator("h2")).toHaveText("data.csv");

  // The pin travels with the chip, so the picker settles on v1 while v2 is
  // the artifact's current version.
  const picker = dialog.getByRole("combobox", { name: "产物版本" });
  await expect(picker).toHaveValue("data-version-1");
  await expect(picker.locator("option:checked")).toContainText("v1 ·");
  // The header's version badge only appears from v2, which the pinned v1 is not.
  await expect(dialog.locator(".artifact-dialog-version")).toHaveCount(0);

  // The bytes are the pinned version's, not the newest one's.
  const table = dialog.locator(".data-table tbody");
  await expect(table).toContainText("旧值");
  await expect(table).not.toContainText("新值");
});

/**
 * E2E-META
 * Purpose: A report chip pinned to a version missing from the artifact's catalog shows an explicit missing-version state instead of the newest version.
 * Steps:
 *   1. Open a report whose citation fixes artifact-data at version 1, while the catalog only has versions 2 and 3.
 *   2. Press the chip and read the dialog's cited version and missing-version message.
 *   3. Assert version 3's content was neither requested nor displayed and the preview loading state ended.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; model behavior is deterministic fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: fixture token only
 * CostSideEffects: isolated browser records only
 */
test("a report chip pinned to a missing artifact version shows missing state, not the latest", async ({ page }) => {
  const mock = await installMockApi(page, {
    artifactContents: {
      "data-version-2": "样品,值\nA,第二版\n",
      "data-version-3": "样品,值\nA,最新版\n",
      "version-1": HISTORY_BODY,
    },
    artifactVersions: { [`${SESSION}|artifact-data`]: [DATA_V2.version, DATA_V3.version] },
    artifactsBySession: { [SESSION]: [HISTORY_REPORT, DATA_V3] },
    memory: MEMORY,
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");
  const panel = await openReport(page);

  await panel.locator(".graph-chip").filter({ hasText: "artifact1" }).click();
  const dialog = page.locator(".artifact-dialog");
  await expect(dialog.locator("h2")).toHaveText("data.csv");
  await expect(dialog.locator(".artifact-dialog-version")).toHaveText("v1");
  await expect(dialog.locator(".memory-state")).toContainText("引用的版本 v1 不存在。");
  await expect(dialog.locator(".doc-body")).toHaveAttribute("aria-busy", "false");
  await expect(dialog.locator(".doc-body")).not.toContainText("正在打开产物…");
  await expect(dialog).not.toContainText("最新版");

  await page.waitForTimeout(250);
  expect(mock.calls.filter((call) => call.path.endsWith("/artifact-versions/data-version-3/content"))).toHaveLength(0);
  expect(mock.calls.filter((call) => call.path.endsWith("/artifact-versions/data-version-3/provenance"))).toHaveLength(0);
  expect(mock.calls.filter((call) => call.path.endsWith("/artifact-versions/data-version-2/content"))).toHaveLength(0);
});

/**
 * E2E-META
 * Purpose: Escape after switching the provenance tab closes only the top card and leaves the report dialog open.
 * Steps:
 *   1. Open summary.md, press its citation to open report.md in a dialog.
 *   2. Press an evidence chip inside the dialog and switch the card to 溯源.
 *   3. Press Escape once and assert only the card closed.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; model behavior is deterministic fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: fixture token only
 * CostSideEffects: isolated browser records only
 */
test("Escape after switching tabs closes only the card above the report dialog", async ({ page }) => {
  await installMockApi(page, {
    artifactContents: {
      "input-version-1": "样品,强度\nA,12.5\n",
      "summary-version-1": "本轮结论汇总见 [artifact1]。\n",
      "version-1": REPORT_BODY,
    },
    artifactVersions: { [`${SESSION}|artifact-report`]: [REPORT_OUTPUT.version] },
    artifactsBySession: { [SESSION]: [SUMMARY_OUTPUT, REPORT_OUTPUT, INPUT_OUTPUT] },
    memory: MEMORY,
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");
  await page.getByRole("button", { name: "工作区面板" }).click();
  const panel = page.locator(".workspace-panel");
  await panel.getByRole("tab", { name: "产物" }).click();
  await panel.getByRole("button", { name: "summary.md" }).click();
  await expect(panel.locator(".doc-body")).toContainText("本轮结论汇总见");

  // summary.md cites report.md, which opens with its own citations.
  await panel.locator(".graph-chip").click();
  const dialog = page.locator(".artifact-dialog");
  await expect(dialog.locator("h2")).toHaveText("report.md");

  // The evidence chip opens a card over the dialog, and the card's own tab is
  // a page the reader can be on when they ask to go back.
  await dialog.locator(".graph-chip").filter({ hasText: "evidence1" }).click();
  const card = page.locator(".memory-dialog");
  await expect(card).toBeVisible();
  await card.getByRole("button", { name: "溯源" }).click();
  await expect(card.locator(".evidence-source-paper")).toHaveCount(1);

  await page.keyboard.press("Escape");
  await expect(card).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await expect(dialog.locator("h2")).toHaveText("report.md");
  await expect(panel.locator(".doc-tab.is-active .doc-tab-name")).toHaveText("summary.md");
});
