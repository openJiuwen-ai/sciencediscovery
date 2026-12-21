/**
 * E2E-META
 * Purpose: An uploaded file, registered as a user_upload Artifact without a turn, appears in 产物 and opens from its citation chip; the same holds for a file uploaded through the composer.
 * Steps:
 *   1. Open a Session whose uploaded file is in /artifacts but not in artifact-outputs.
 *   2. Open 产物 and assert the uploaded file row is listed.
 *   3. Open the report that cites it, press the artifact citation, and assert ArtifactDialog shows the upload with its two versions.
 *   4. Upload a file through the composer while 产物 is open; it stays on 产物, lists the new row, and opens it.
 *   5. Upload while a document tab is open; the document and 产物 stay in place.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; model behavior is deterministic fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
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
 * Issue #1659: an uploaded file is an Artifact with no `turnId`. It is absent
 * from `artifact-outputs` by design, so 产物 has to read `/artifacts` plus the
 * Artifact's versions. The same upload must resolve from the report's
 * `[artifact1]` chip, where the dialog used to answer `artifactMissing`.
 *
 * The fixture keeps the two lists different on purpose: `artifact-outputs`
 * holds only the run-written report, while `/artifacts` also holds the
 * `user_upload` record and its two versions.
 */
import { expect, test, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";

import {
  TOKEN,
  TOKEN_STORAGE_KEY,
  installMockApi,
  makeSessionWithTranscript,
  type JsonRecord,
} from "./fixtures.js";

const SESSION = "session-1";
const UPLOAD_ID = "artifact-upload";
const REPORT_ID = "artifact-report";
const REPORT_BODY = "# 报告\n\n原始数据见 [artifact1]。\n";

const UPLOAD_ARTIFACT: JsonRecord = {
  createdAt: "2026-10-01T08:00:00.000Z",
  createdInSessionId: SESSION,
  createdInSessionTitle: "晶体结构分析",
  currentVersion: 2,
  id: UPLOAD_ID,
  kind: "dataset",
  logicalName: "experiment.csv",
  name: "experiment.csv",
  origin: "user_upload",
  projectId: "project-1",
  sessionId: SESSION,
  updatedAt: "2026-10-01T09:30:00.000Z",
};

function uploadVersion(version: number): JsonRecord {
  return {
    artifactId: UPLOAD_ID,
    content: { hash: `sha256:upload-${version}`, size: 24 },
    createdAt: version === 1
      ? "2026-10-01T08:00:00.000Z"
      : "2026-10-01T09:30:00.000Z",
    executionRunIds: [],
    id: `upload-v${version}`,
    inputArtifactVersionIds: [],
    mediaType: "text/csv",
    projectId: "project-1",
    sessionId: SESSION,
    sourcePath: "experiment.csv",
    version,
  };
}

const REPORT_OUTPUT: JsonRecord = {
  artifact: {
    createdAt: "2026-10-01T08:10:00.000Z",
    createdInSessionId: SESSION,
    createdInSessionTitle: "晶体结构分析",
    currentVersion: 1,
    id: REPORT_ID,
    kind: "markdown",
    logicalName: "report.md",
    name: "report.md",
    origin: "llm_declared",
    projectId: "project-1",
    sessionId: SESSION,
    updatedAt: "2026-10-01T09:00:00.000Z",
  },
  version: {
    artifactId: REPORT_ID,
    content: { hash: "sha256:report", size: REPORT_BODY.length },
    createdAt: "2026-10-01T09:00:00.000Z",
    executionRunIds: ["run-1"],
    id: "report-v1",
    inputArtifactVersionIds: [],
    mediaType: "text/markdown",
    projectId: "project-1",
    references: [{ id: UPLOAD_ID, kind: "artifact", label: "artifact1" }],
    sessionId: SESSION,
    sourcePath: "reports/report.md",
    turnId: "run-1",
    version: 1,
  },
};

/** One frame per state and locale, only when the caller asks for review
 *  evidence, so an ordinary run writes nothing. */
async function capture(page: Page, name: string): Promise<void> {
  const dir = process.env.ARTIFACT_SCREENSHOTS_DIR;
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  await page.screenshot({ animations: "disabled", path: resolve(dir, name) });
}

for (const locale of ["zh-CN", "en"]) {
  const en = locale === "en";
  test(`the uploaded Artifact is in 产物 and opens from its citation (${locale})`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 950 });
    await page.addInitScript(
      ([tokenKey, token, localeKey, language]) => {
        localStorage.setItem(tokenKey, token);
        localStorage.setItem(localeKey, language);
      },
      [TOKEN_STORAGE_KEY, TOKEN, "sciencediscovery-desktop:locale", locale] as const,
    );

    const mock = await installMockApi(page, {
      artifactContents: {
        "report-v1": REPORT_BODY,
        "upload-v1": "signal,value\n0.31,1\n",
        "upload-v2": "signal,value\n0.42,2\n",
      },
      // The run-written report is the only turn output. The upload is not in
      // this list, exactly as the service's `!version.turnId` filter leaves it.
      artifactsBySession: { [SESSION]: [REPORT_OUTPUT] },
      artifactVersions: {
        [`${SESSION}|${REPORT_ID}`]: [REPORT_OUTPUT.version],
        [`${SESSION}|${UPLOAD_ID}`]: [uploadVersion(1), uploadVersion(2)],
      },
      // The catalog holds both: `/artifacts` is what 产物 now reads.
      sessionArtifacts: { [SESSION]: [UPLOAD_ARTIFACT, REPORT_OUTPUT.artifact] },
      sessions: [makeSessionWithTranscript()],
    });

    await page.goto("/");
    await page.getByRole("button", { name: en ? "Workspace panel" : "工作区面板" }).click();
    const panel = page.locator(".workspace-panel");
    await panel.getByRole("tab", { name: en ? "Artifacts" : "产物" }).click();
    await expect(panel.locator(".panel-list-title")).toHaveText(en ? "All artifacts" : "所有产物");

    const uploadRow = panel.getByRole("button", { name: "experiment.csv" });
    // The directory read is asynchronous. Waiting softly keeps the baseline
    // capture possible: on the old source this row never appears, but the
    // report and its citation still let the dialog's missing state be captured.
    await uploadRow.waitFor({ state: "visible", timeout: 5_000 }).catch(() => {});
    await capture(page, `01-artifacts-upload-${locale}.png`);
    await expect.soft(uploadRow, "the upload must be listed in 产物").toBeVisible();

    await panel.getByRole("button", { name: "report.md" }).click();
    await expect(panel.locator(".doc-body")).toContainText("原始数据见");
    await panel.locator(".graph-chip").filter({ hasText: "artifact1" }).click();

    const dialog = page.locator(".artifact-dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.locator(".artifact-dialog-body")).toHaveAttribute("aria-busy", "false");
    await capture(page, `02-dialog-upload-${locale}.png`);

    await expect(dialog.locator("h2")).toHaveText("experiment.csv");
    const picker = dialog.getByLabel(en ? "Artifact version" : "产物版本");
    await expect(picker).toBeVisible();
    await expect(picker.locator("option")).toHaveCount(2);
    await expect(picker).toHaveValue("upload-v2");
    await expect(dialog.locator(".artifact-dialog-body")).toContainText("0.42");

    // Both reads are part of the fix: the turn list remains the attribution
    // source, and the catalog is what makes the upload reachable.
    expect(mock.calls.some((call) => call.method === "GET"
      && call.path === `/api/sessions/${SESSION}/artifact-outputs`)).toBe(true);
    expect(mock.calls.some((call) => call.method === "GET"
      && call.path === `/api/sessions/${SESSION}/artifacts`)).toBe(true);
  });
}

/**
 * The journey the Issue actually reports: a file uploaded through the composer
 * is registered as a `user_upload` Artifact with no turn, and the post-upload
 * refresh has to bring it into 产物. The fixture registers it on the upload
 * route (`uploadsRegisterArtifacts`), so nothing is seeded: the row can only
 * come from the refresh that follows the upload.
 */
for (const locale of ["zh-CN", "en"]) {
  const en = locale === "en";
  test(`an uploaded file reaches 产物 after the upload refresh and opens (${locale})`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 950 });
    await page.addInitScript(
      ([tokenKey, token, localeKey, language]) => {
        localStorage.setItem(tokenKey, token);
        localStorage.setItem(localeKey, language);
      },
      [TOKEN_STORAGE_KEY, TOKEN, "sciencediscovery-desktop:locale", locale] as const,
    );

    const mock = await installMockApi(page, {
      artifactContents: { "report-v1": REPORT_BODY },
      // Only the run-written report exists before the upload. The uploaded
      // Artifact is created by the upload route, not seeded.
      artifactsBySession: { [SESSION]: [REPORT_OUTPUT] },
      artifactVersions: { [`${SESSION}|${REPORT_ID}`]: [REPORT_OUTPUT.version] },
      sessionArtifacts: { [SESSION]: [REPORT_OUTPUT.artifact] },
      sessions: [makeSessionWithTranscript()],
      uploadsRegisterArtifacts: true,
    });

    await page.goto("/");
    await page.getByRole("button", { name: en ? "Workspace panel" : "工作区面板" }).click();
    const panel = page.locator(".workspace-panel");
    await panel.getByRole("tab", { name: en ? "Artifacts" : "产物" }).click();
    await expect(panel.getByRole("button", { name: "report.md" })).toBeVisible();
    await expect(panel.getByRole("button", { name: "measurements.csv" })).toHaveCount(0);
    await capture(page, `03-artifacts-before-upload-${locale}.png`);

    // The real gesture: the composer's attach button opens the picker and the
    // chosen file goes through POST /workspace/upload.
    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: en ? "Upload file" : "上传文件" }).click();
    await (await chooser).setFiles({
      buffer: Buffer.from("signal,value\n0.42,1\n"),
      mimeType: "text/csv",
      name: "measurements.csv",
    });

    // An upload leaves the panel where it was: 产物 stays active and its list
    // stays in place instead of being replaced by the 工作区 tree.
    await expect(panel.locator(".panel-group-tab.is-active"))
      .toHaveText(en ? "Artifacts" : "产物");
    await expect(panel.locator(".panel-list-title")).toHaveText(en ? "All artifacts" : "所有产物");

    const uploadRow = panel.getByRole("button", { name: "measurements.csv" });
    await expect(uploadRow, "the upload is listed in 产物 after the upload refresh").toBeVisible();
    const uploadAt = mock.calls.findIndex((call) => call.method === "POST"
      && call.path === `/api/sessions/${SESSION}/workspace/upload`);
    const artifactsAfterUpload = mock.calls.findIndex((call, index) => index > uploadAt
      && call.method === "GET" && call.path === `/api/sessions/${SESSION}/artifacts`);
    expect(uploadAt, "the upload request happened").toBeGreaterThanOrEqual(0);
    expect(artifactsAfterUpload, "the post-upload refresh read the artifact directory")
      .toBeGreaterThan(uploadAt);
    await capture(page, `04-artifacts-after-upload-${locale}.png`);

    // A row opens the document it shows; the upload is no exception.
    await uploadRow.click();
    await expect(panel.locator(".doc-tab-name")).toHaveText("measurements.csv");
    await expect(panel.locator(".doc-tab")).toBeVisible();
    await capture(page, `05-upload-opened-${locale}.png`);
  });

  test(`an upload keeps an open document and its tab in place (${locale})`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 950 });
    await page.addInitScript(
      ([tokenKey, token, localeKey, language]) => {
        localStorage.setItem(tokenKey, token);
        localStorage.setItem(localeKey, language);
      },
      [TOKEN_STORAGE_KEY, TOKEN, "sciencediscovery-desktop:locale", locale] as const,
    );

    await installMockApi(page, {
      artifactContents: { "report-v1": REPORT_BODY },
      artifactsBySession: { [SESSION]: [REPORT_OUTPUT] },
      artifactVersions: { [`${SESSION}|${REPORT_ID}`]: [REPORT_OUTPUT.version] },
      sessionArtifacts: { [SESSION]: [REPORT_OUTPUT.artifact] },
      sessions: [makeSessionWithTranscript()],
      uploadsRegisterArtifacts: true,
    });

    await page.goto("/");
    await page.getByRole("button", { name: en ? "Workspace panel" : "工作区面板" }).click();
    const panel = page.locator(".workspace-panel");
    await panel.getByRole("tab", { name: en ? "Artifacts" : "产物" }).click();
    await panel.getByRole("button", { name: "report.md" }).click();
    await expect(panel.locator(".doc-tab.is-active .doc-tab-name")).toHaveText("report.md");
    await expect(panel.locator(".doc-body")).toContainText("原始数据见");

    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: en ? "Upload file" : "上传文件" }).click();
    await (await chooser).setFiles({
      buffer: Buffer.from("signal,value\n0.42,1\n"),
      mimeType: "text/csv",
      name: "kept.csv",
    });

    await expect(page.locator(".attach-card.is-uploaded .attach-name")).toHaveText("kept.csv");
    await expect(panel.locator(".panel-group-tab.is-active"))
      .toHaveText(en ? "Artifacts" : "产物");
    await expect(panel.locator(".panel-list-title")).toHaveText(en ? "All artifacts" : "所有产物");
    await expect(panel.locator(".doc-tab.is-active .doc-tab-name")).toHaveText("report.md");
    await expect(panel.locator(".doc-body")).toContainText("原始数据见");
  });
}
