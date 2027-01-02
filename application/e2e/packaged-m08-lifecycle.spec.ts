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
 * M08 STATE (W-d): packaged Windows client + local deterministic model, with the
 * real HyperBot tool loop.
 *
 * PKG-LIFE-01 covers preview/packaging cancellation, save-phase exit with a
 * partial `.part` file, and the retry that saves a complete archive with a
 * matching export-history row.
 *
 * PKG-LIFE-02 covers inspection-phase cancel/lock behavior, killing the client
 * while an import copy is in flight, restarting without a half-created session,
 * retrying the import, the read-only imported-session UI, and the restored
 * messages/artifacts/subagent/workspace semantics.
 *
 * Product bugs observed by these flows are tracked in #2966; this spec records
 * them as evidence and does not assert the broken behavior as required.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { expect, test, type Page, type TestInfo } from "@playwright/test";

import {
  collectM08Environment,
  createM08Api,
  createM08Evidence,
  exportStartButton,
  exportViaApi,
  launchM08Client,
  listDirectory,
  M08_SESSION_TITLE,
  openExportDialog,
  openImportDialog,
  packageOperationDirectories,
  projectPackageDirectories,
  projectSessionDirectories,
  readSessionSnapshot,
  safeHistoryRows,
  sampleWorkspaceListing,
  scanTarGz,
  selectCompleteExport,
  sessionWorkspaceDirectory,
  setupM08Fixture,
  sha256FileStream,
  startM08ModelServer,
  triggerImportInspection,
  uploadDirectories,
  waitForStablePreview,
  waitUntil,
  writeRandomFile,
  type FileListingEntry,
  type M08Api,
  type M08Evidence,
  type M08ModelServer,
  type SessionSnapshot,
} from "./m08-lifecycle-support.ts";
import {
  ensureModelSelectedInWindow,
  skipBlocked,
  stubSaveDialog,
  type PackagedClientHandle,
} from "./support.ts";

const M08_TAGS = [
  "@category:e2e",
  "@os:windows",
  "@arch:amd64",
  "@model:mock",
  "@sandbox:none",
  "@suite:m08-state",
] as const;

const BULK_NAME = "bulk.bin";
const BULK_BYTES = 192 * 1024 * 1024;

function createCaseRoot(caseId: string): string {
  // Import/export packages are ~200 MB. Keep the client data root short so a
  // deep CI results directory cannot push package paths past Windows limits.
  const configured = process.env.SD_E2E_TEMP_ROOT?.trim();
  const base = configured ? resolve(configured) : tmpdir();
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, `sd-e2e-${caseId}-`));
}

function prepareEvidenceDir(info: TestInfo, caseId: string): string {
  const base = process.env.M08_EVIDENCE_DIR?.trim();
  const dir = base ? join(base, caseId) : info.outputPath("evidence");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
}

function requirePackagedWindows(info: TestInfo, caseId: string): void {
  const exe = process.env.SD_E2E_ELECTRON_EXE?.trim() ?? "";
  if (process.platform !== "win32" || !exe || !existsSync(exe)) {
    skipBlocked(info, `${caseId} requires Windows and a packaged executable (platform=${process.platform}, SD_E2E_ELECTRON_EXE=${exe || "<unset>"})`);
  }
}

async function projectSessions(api: M08Api, projectId: string): Promise<Array<{
  id: string;
  title: string;
  role: string | null;
  state: string | null;
}>> {
  const rows = await api.get<any[]>(`/api/projects/${encodeURIComponent(projectId)}/sessions`);
  return rows.map(row => ({
    id: String(row.id),
    title: String(row.title ?? ""),
    role: row.researchSnapshot?.role ?? null,
    state: row.researchSnapshot?.state ?? null,
  }));
}

async function readExportHistory(win: Page): Promise<any[]> {
  const raw = await win.evaluate(async () => {
    const bridge = (window as any).sdShell?.exportHistory;
    if (!bridge || typeof bridge.list !== "function") throw new Error("exportHistory.list is not available");
    return await bridge.list();
  });
  const rows = Array.isArray(raw) ? raw : Array.isArray(raw?.rows) ? raw.rows : [];
  return safeHistoryRows(rows);
}

function partFiles(out: string): Array<{ name: string; directory: boolean; size?: number }> {
  return listDirectory(out).filter(entry => !entry.directory && entry.name.endsWith(".part"));
}

interface Fixture {
  sessionId: string;
  projectId: string;
  modelProfileId: string;
  sourceWorkspace: FileListingEntry[];
  sourceSnapshot: SessionSnapshot;
}

async function launchFixture(
  root: string,
  modelLog: string,
  evidence: M08Evidence,
): Promise<{
  client: PackagedClientHandle;
  win: Page;
  api: M08Api;
  model: M08ModelServer;
  environment: Record<string, any>;
} & Fixture> {
  const model = await startM08ModelServer(modelLog);
  let client: PackagedClientHandle | undefined;
  try {
    client = await launchM08Client(root);
    const win = client.window;
    const api = createM08Api(client);
    const environment = await collectM08Environment(client, root);
    evidence.stage("environment", { environment });
    expect(environment.hyperbot.health?.agentExecutor, "packaged runtime executor").toBe("hyperbot");
    expect(environment.hyperbot.health?.hyperbotConfigured, "HyperBot binding configured").toBe(true);
    const attachmentPath = join(root, "sample-data.csv");
    mkdirSync(root, { recursive: true });
    writeFileSync(attachmentPath, "group,value\nA,1\nB,2\n");
    const fixture = await setupM08Fixture(client, model.baseUrl, attachmentPath, api);
    const bulkPath = join(sessionWorkspaceDirectory(root, fixture.projectId, fixture.sessionId), BULK_NAME);
    writeRandomFile(bulkPath, BULK_BYTES);
    const sourceWorkspace = await sampleWorkspaceListing(sessionWorkspaceDirectory(root, fixture.projectId, fixture.sessionId));
    const sourceSnapshot = await readSessionSnapshot(api, fixture.sessionId);
    evidence.stage("fixture", {
      fixture,
      sourceWorkspace,
      sourceSnapshot,
      bulk: { path: bulkPath, size: statSync(bulkPath).size },
    });
    return { client, win, api, model, environment, ...fixture, sourceWorkspace, sourceSnapshot };
  } catch (error) {
    await client?.close().catch(() => undefined);
    await model.stop().catch(() => undefined);
    throw error;
  }
}

async function assertFixture(client: PackagedClientHandle, api: M08Api, fixture: {
  sessionId: string;
  projectId: string;
  modelProfileId: string;
}, sourceWorkspace: FileListingEntry[], sourceSnapshot: SessionSnapshot): Promise<void> {
  const detail = await api.get<any>(`/api/sessions/${encodeURIComponent(fixture.sessionId)}`);
  expect(detail.title).toBe(M08_SESSION_TITLE);
  // HyperBot persists the visible user turn and the final assistant reply;
  // intermediate tool calls live in the assistant message's model context.
  // Ignore the internal Reviewer Specialist checkpoint row, which may be
  // appended asynchronously after the fixture turn and is omitted by the
  // package exporter.
  const visibleMessages = (detail.messages ?? []).filter((message: any) => message.kind !== "reviewer_checkpoint" && message.reviewerCheckpoint === undefined);
  expect(visibleMessages).toHaveLength(2);
  expect(sourceSnapshot.session.messages).toHaveLength(2);
  expect(sourceSnapshot.artifacts).toHaveLength(2);
  const finding = sourceSnapshot.artifacts.find(artifact => artifact.name === "finding.md");
  expect(finding).toMatchObject({ origin: "llm_declared", currentVersion: 2 });
  expect(finding?.versions).toHaveLength(2);
  const upload = sourceSnapshot.artifacts.find(artifact => artifact.name === "sample-data.csv");
  expect(upload).toMatchObject({ origin: "user_upload", currentVersion: 1 });
  expect(upload?.versions).toHaveLength(1);
  expect(sourceSnapshot.subagents).toHaveLength(1);
  expect(sourceSnapshot.subagents[0].status).toBe("completed");
  expect(sourceSnapshot.subagents[0].handoffManifestPath).toBeTruthy();
  expect(sourceWorkspace.map(entry => entry.path)).toEqual([BULK_NAME, "reports/finding.md", "sample-data.csv"]);
  expect(sourceWorkspace.find(entry => entry.path === BULK_NAME)?.size).toBe(BULK_BYTES);
  expect(sourceWorkspace.find(entry => entry.path === "reports/finding.md")?.sha256).toBeTruthy();
  expect(sourceWorkspace.find(entry => entry.path === "sample-data.csv")?.sha256).toBeTruthy();
  // Keep the client/model references in the signature so callers cannot forget
  // that this assertion runs against a real packaged app.
  expect(client.app.process().exitCode).toBeNull();
  expect(fixture.modelProfileId).toBeTruthy();
}

async function createCdp(win: Page): Promise<any> {
  const cdp = await win.context().newCDPSession(win);
  await cdp.send("Network.enable");
  return cdp;
}

async function throttleNetwork(cdp: any, uploadThroughput: number, downloadThroughput: number): Promise<void> {
  await cdp.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: 0,
    downloadThroughput,
    uploadThroughput,
  });
}

async function readImportDialogState(win: Page): Promise<{
  open: boolean;
  closeDisabled: boolean | null;
  cancelDisabled: boolean | null;
  primaryDisabled: boolean | null;
  primaryText: string;
  selectDisabled: boolean | null;
  metaVisible: boolean;
  backdrop: boolean;
}> {
  return await win.evaluate(() => {
    const dialog = document.querySelector<HTMLElement>(".research-package-dialog.is-import");
    const close = dialog?.querySelector<HTMLButtonElement>(".modal-close");
    const cancel = dialog?.querySelector<HTMLButtonElement>(".modal-footer .secondary-button");
    const primary = dialog?.querySelector<HTMLButtonElement>(".modal-footer .primary-button");
    const select = dialog?.querySelector<HTMLSelectElement>("select.research-import-select");
    const meta = dialog?.querySelector<HTMLElement>(".research-import-meta");
    return {
      open: Boolean(dialog),
      closeDisabled: close ? close.disabled : null,
      cancelDisabled: cancel ? cancel.disabled : null,
      primaryDisabled: primary ? primary.disabled : null,
      primaryText: (primary?.textContent ?? "").trim(),
      selectDisabled: select ? select.disabled : null,
      metaVisible: Boolean(meta && meta.getClientRects().length > 0),
      backdrop: Boolean(document.querySelector(".modal-backdrop")),
    };
  });
}

function normalizeMessages(snapshot: SessionSnapshot): Array<{ role: string; kind: string; content: unknown }> {
  return snapshot.session.messages.map(message => ({
    role: message.role,
    kind: message.kind,
    content: message.content,
  }));
}

function normalizeArtifacts(snapshot: SessionSnapshot): Array<{
  name: string;
  kind: string;
  origin: string;
  currentVersion: number;
  versions: Array<{ version: number; mediaType: string; hash: string; size: number }>;
}> {
  return snapshot.artifacts.map(artifact => ({
    name: artifact.name,
    kind: artifact.kind,
    origin: artifact.origin,
    currentVersion: artifact.currentVersion,
    versions: artifact.versions.map(version => ({
      version: version.version,
      mediaType: version.mediaType,
      hash: version.hash,
      size: version.size,
    })),
  }));
}

test.describe("packaged-electron-m08-state (windows-amd64)", { tag: [...M08_TAGS] }, () => {
  test("PKG-LIFE-01 exports through preview cancel, packaging cancel, save-phase exit and retry", async ({}, testInfo) => {
    requirePackagedWindows(testInfo, "PKG-LIFE-01");
    test.setTimeout(600_000);
    const root = createCaseRoot("PKG-LIFE-01");
    const out = join(root, "out");
    mkdirSync(out, { recursive: true });
    const evidence = createM08Evidence(prepareEvidenceDir(testInfo, "PKG-LIFE-01"));
    let client: PackagedClientHandle | undefined;
    let model: M08ModelServer | undefined;
    try {
      const fixture = await launchFixture(root, join(root, "requests.ndjson"), evidence);
      client = fixture.client;
      let win = fixture.win;
      let api = fixture.api;
      model = fixture.model;
      const { sessionId, projectId, modelProfileId, sourceWorkspace, sourceSnapshot } = fixture;
      await assertFixture(client, api, { sessionId, projectId, modelProfileId }, sourceWorkspace, sourceSnapshot);

      const preview = await waitForStablePreview(api, projectId, sessionId, "complete");
      const previewSummary = {
        revision: preview.revision ?? null,
        estimatedBytes: preview.estimatedBytes ?? null,
        archiveBytes: preview.archiveBytes ?? null,
        downloadBytes: preview.downloadBytes ?? null,
        files: Array.isArray(preview.files) ? preview.files.length : null,
      };
      evidence.stage("preview", { preview: previewSummary });

      const exportPosts: Array<{ at: number; url: string }> = [];
      const cancelPosts: Array<{ at: number; url: string }> = [];
      const previewGets: number[] = [];
      const exportResponses: Array<{ at: number; status: number; body: any }> = [];
      let exportTaskId = "";
      const observeExportRequests = (page: Page) => {
        page.on("request", req => {
          const url = new URL(req.url());
          if (req.method() !== "POST") return;
          if (url.pathname.endsWith("/research-package/exports")) exportPosts.push({ at: Date.now(), url: req.url() });
          if (/\/research-package\/exports\/[^/]+\/cancel$/u.test(url.pathname)) cancelPosts.push({ at: Date.now(), url: req.url() });
        });
        page.on("response", async resp => {
          const url = new URL(resp.url());
          if (resp.request().method() === "GET" && url.pathname.endsWith("/research-package/preview")) previewGets.push(Date.now());
          if (resp.request().method() === "POST" && url.pathname.endsWith("/research-package/exports")) {
            try {
              const body = await resp.json();
              exportResponses.push({ at: Date.now(), status: resp.status(), body });
              if (body?.id) exportTaskId = String(body.id);
            } catch { /* response may be aborted */ }
          }
        });
      };
      observeExportRequests(win);

      // 1) The export dialog's preview itself never starts an export, whether it
      // is dismissed with Cancel or with the close button.
      await stubSaveDialog(client.app, join(out, "preview-target.sdresearch"));
      let dialog = await openExportDialog(win, M08_SESSION_TITLE);
      await expect(exportStartButton(dialog)).toBeEnabled({ timeout: 120_000 });
      await dialog.locator(".modal-footer .secondary-button").click();
      await expect(dialog).toBeHidden({ timeout: 20_000 });
      expect(exportPosts).toHaveLength(0);
      expect(cancelPosts).toHaveLength(0);
      expect(listDirectory(out)).toEqual([]);
      expect(await readExportHistory(win)).toEqual([]);

      dialog = await openExportDialog(win, M08_SESSION_TITLE);
      await expect(exportStartButton(dialog)).toBeEnabled({ timeout: 120_000 });
      await dialog.locator(".modal-close").click();
      await expect(dialog).toBeHidden({ timeout: 20_000 });
      expect(exportPosts).toHaveLength(0);
      expect(cancelPosts).toHaveLength(0);
      expect(listDirectory(out)).toEqual([]);
      expect(await readExportHistory(win)).toEqual([]);
      evidence.stage("preview-cancel", {
        previewGets: previewGets.length,
        exportPosts: exportPosts.length,
        cancelPosts: cancelPosts.length,
        out: listDirectory(out),
        history: [],
      });

      // 2) Cancel while the server is packaging: no target file, no `.part`,
      // no history row, and the source session is unchanged.
      const cancelTarget = join(out, "cancel-target.sdresearch");
      await stubSaveDialog(client.app, cancelTarget);
      dialog = await openExportDialog(win, M08_SESSION_TITLE);
      let start = await selectCompleteExport(dialog);
      const exportsBeforeCancel = exportPosts.length;
      await start.click();
      await waitUntil(() => exportPosts.length > exportsBeforeCancel, "export POST after clicking start", 30_000, 50);
      const cancelButton = win.locator(".research-package-progress-list button").filter({ hasText: "取消" }).first();
      let packagingStage = "";
      await waitUntil(async () => {
        const text = (await win.locator(".research-export-stage").first().textContent().catch(() => "")) ?? "";
        if (!text.includes("正在打包")) return false;
        packagingStage = text.trim();
        const list = win.locator(".research-package-progress-list");
        if (!(await list.isVisible().catch(() => false))) {
          const toggle = win.locator(".research-package-progress-toggle");
          if (await toggle.isVisible().catch(() => false)) await toggle.click().catch(() => undefined);
        }
        if (!(await cancelButton.isVisible().catch(() => false))) return false;
        await cancelButton.click().catch(() => undefined);
        return true;
      }, "packaging cancel button while stage is 正在打包", 90_000, 20);
      await expect(win.locator(".research-toast-text").filter({ hasText: "已取消导出" }).first())
        .toBeVisible({ timeout: 30_000 });
      await waitUntil(() => cancelPosts.length > 0, "export cancel POST", 30_000, 100);
      await win.waitForTimeout(1_000);
      expect(existsSync(cancelTarget), "canceled export must not leave a target").toBe(false);
      expect(partFiles(out), "canceled export must not leave a .part file").toEqual([]);
      expect(listDirectory(out), "canceled export must not leave files in the destination").toEqual([]);
      expect(await readExportHistory(win), "canceled export must not enter history").toEqual([]);
      expect(await readSessionSnapshot(api, sessionId), "source session after packaging cancel").toEqual(sourceSnapshot);
      evidence.stage("packaging-cancel", {
        packagingStage,
        exportTaskId,
        exportPosts: exportPosts.length,
        cancelPosts: cancelPosts.length,
        out: listDirectory(out),
        history: await readExportHistory(win),
      });

      // 3) Exit while the archive is being saved to its destination. The CDP
      // throttle keeps the save open long enough to observe the `.part` file
      // and close the packaged app while it exists.
      const savingTarget = join(out, "saving-target.sdresearch");
      await stubSaveDialog(client.app, savingTarget);
      dialog = await openExportDialog(win, M08_SESSION_TITLE);
      start = await selectCompleteExport(dialog);
      const exportCdp = await createCdp(win);
      await throttleNetwork(exportCdp, 200 * 1024, 200 * 1024);
      await start.click();
      await waitUntil(async () => {
        const text = (await win.locator(".research-export-stage").first().textContent().catch(() => "")) ?? "";
        return text.includes("正在保存证据包");
      }, "saving package stage", 180_000, 100);
      const part = await waitUntil(() => {
        const rows = partFiles(out).filter(entry => entry.name.startsWith(basename(savingTarget)) && (entry.size ?? 0) > 0);
        return rows.length > 0 ? rows[0] : false;
      }, "partial .part file in the save destination", 180_000, 100);
      await win.screenshot({ path: join(evidence.dir, "saving-part.png") }).catch(() => undefined);
      const outDuringSave = listDirectory(out);
      evidence.stage("saving-exit-before-close", {
        part,
        out: outDuringSave,
        exportTaskId,
      });
      const closing = client;
      client = undefined;
      await closing.close();
      expect(existsSync(savingTarget), "save-phase exit must not leave the target archive").toBe(false);
      expect(partFiles(out), "will-quit must remove the .part file").toEqual([]);
      const outAfterExit = listDirectory(out);
      evidence.stage("saving-exit-after-close", { out: outAfterExit });

      // 4) Cold restart: the partially saved export is not in history, the
      // destination is clean, and the source session is still intact.
      client = await launchM08Client(root);
      win = client.window;
      observeExportRequests(win);
      api = createM08Api(client);
      await ensureModelSelectedInWindow(win, modelProfileId);
      expect(await readExportHistory(win), "restart must not resurrect the aborted export").toEqual([]);
      expect(existsSync(savingTarget)).toBe(false);
      expect(await readSessionSnapshot(api, sessionId), "source session after save-phase exit and restart").toEqual(sourceSnapshot);
      evidence.stage("restart-after-exit", { out: listDirectory(out), history: await readExportHistory(win) });

      // 5) Retry the same target and save the complete archive. The history row
      // must describe the file that was actually written.
      await stubSaveDialog(client.app, savingTarget);
      dialog = await openExportDialog(win, M08_SESSION_TITLE);
      start = await selectCompleteExport(dialog);
      await start.click();
      // The save runs for ~200 MB; watch the success toast and any localized
      // failure at the same time so a fast failure is reported with its own
      // message instead of ending as an unexplained 240 s timeout.
      const retryToasts: string[] = [];
      let retryFailure = "";
      await waitUntil(async () => {
        const observed = await win.evaluate(() => ({
          toasts: [...document.querySelectorAll(".research-toast-text")].map(node => node.textContent ?? ""),
          errorAlerts: [...document.querySelectorAll(".research-package-error")].map(node => node.textContent ?? ""),
          stages: [...document.querySelectorAll(".research-export-stage")].map(node => node.textContent ?? ""),
        })).catch(() => undefined);
        if (!observed) return false;
        for (const text of observed.toasts) {
          if (text && !retryToasts.includes(text)) retryToasts.push(text);
        }
        if (retryToasts.some(text => text.includes("证据包已保存"))) return true;
        const failure = observed.errorAlerts.join(" | ")
          || retryToasts.find(text => !text.includes("证据包已保存"))
          || "";
        if (failure) { retryFailure = failure; return true; }
        return false;
      }, "save retry success toast", 240_000, 100);
      const retrySnapshot = {
        toasts: retryToasts,
        failure: retryFailure,
        exportPosts: exportPosts.length,
        exportResponses,
        exportTaskId,
        out: listDirectory(out),
        history: await readExportHistory(win),
      };
      evidence.stage("retry-outcome", retrySnapshot);
      expect(retryFailure, `save retry ended with an error: ${JSON.stringify(retrySnapshot)}`).toBe("");
      await expect(win.locator(".research-toast-text").filter({ hasText: "证据包已保存" }).first())
        .toBeVisible({ timeout: 20_000 });
      await waitUntil(() => existsSync(savingTarget) && statSync(savingTarget).size > 0
        && partFiles(out).length === 0, "saved complete archive without .part", 240_000, 500);
      const history = await waitUntil(async () => {
        const rows = await readExportHistory(win);
        return rows.length === 1 ? rows : false;
      }, "one export history row after save", 30_000, 250);
      const targetSize = statSync(savingTarget).size;
      expect(history[0].bytes).toBe(targetSize);
      expect(history[0].filename).toBe(basename(savingTarget));
      expect(history[0].directory).toBe(dirname(savingTarget));
      expect(history[0].level).toBe("complete");
      expect(history[0].projectId).toBe(projectId);
      expect(history[0].sessionId).toBe(sessionId);
      expect(history[0].sessionTitle).toBe(M08_SESSION_TITLE);
      expect(history[0].exists).toBe(true);
      expect(history[0].token).toBeUndefined();
      expect(listDirectory(out).map(entry => entry.name)).toEqual([basename(savingTarget)]);

      const archive = await scanTarGz(savingTarget);
      const manifest = archive.manifest;
      const names = archive.entries.map(entry => entry.name);
      expect(names).toContain("manifest.json");
      expect(names).toContain("records.json");
      expect(names).toContain("README.md");
      expect(names.some(name => name.startsWith("objects/"))).toBe(true);
      expect(manifest.exportProfile?.level).toBe("complete");
      expect(manifest.exportProfile?.included?.messages).toBe(2);
      expect(manifest.exportProfile?.included?.artifacts).toBe(2);
      expect(manifest.exportProfile?.included?.artifactVersions).toBe(3);
      expect(manifest.exportProfile?.included?.workspaceFiles).toBeGreaterThanOrEqual(3);
      expect(manifest.exportProfile?.capabilities?.continuation).toBe(true);
      expect(manifest.exportProfile?.capabilities?.historicalVersions).toBe(true);
      expect(manifest.inventory?.some((entry: any) => entry.kind === "object" && entry.sizeBytes === BULK_BYTES)).toBe(true);
      expect(manifest.source?.projectId).toBe(projectId);
      expect(manifest.source?.sessionIds).toContain(sessionId);
      const archiveSha256 = await sha256FileStream(savingTarget);
      expect(archiveSha256).toMatch(/^[0-9a-f]{64}$/u);
      expect(await readSessionSnapshot(api, sessionId), "source session after a complete export").toEqual(sourceSnapshot);
      evidence.stage("export-complete", {
        history,
        archive: {
          path: savingTarget,
          size: targetSize,
          sha256: archiveSha256,
          entries: archive.entries.length,
          objectCount: names.filter(name => name.startsWith("objects/")).length,
          readmeBytes: archive.readmeBytes,
        },
        manifestSummary: {
          packageKind: manifest.packageKind,
          source: manifest.source,
          exportProfile: manifest.exportProfile,
          inventoryKinds: manifest.inventory?.reduce((counts: Record<string, number>, entry: any) => {
            counts[entry.kind] = (counts[entry.kind] ?? 0) + 1;
            return counts;
          }, {}),
        },
      });
      evidence.stage("final", {
        case: "PKG-LIFE-01",
        sessionId,
        projectId,
        preview: previewSummary,
        canceledTarget: cancelTarget,
        savedTarget: savingTarget,
        savedSize: targetSize,
        savedSha256: archiveSha256,
        historyRows: history.length,
      });
    } finally {
      await client?.close().catch(() => undefined);
      await model?.stop().catch(() => undefined);
      rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
    }
  });

  test("PKG-LIFE-02 imports through inspection cancel, mid-copy crash and retry", async ({}, testInfo) => {
    requirePackagedWindows(testInfo, "PKG-LIFE-02");
    test.setTimeout(600_000);
    const root = createCaseRoot("PKG-LIFE-02");
    const out = join(root, "out");
    mkdirSync(out, { recursive: true });
    const evidence = createM08Evidence(prepareEvidenceDir(testInfo, "PKG-LIFE-02"));
    let client: PackagedClientHandle | undefined;
    let model: M08ModelServer | undefined;
    try {
      const fixture = await launchFixture(root, join(root, "requests.ndjson"), evidence);
      client = fixture.client;
      let win = fixture.win;
      let api = fixture.api;
      model = fixture.model;
      const { sessionId, projectId, modelProfileId, sourceWorkspace, sourceSnapshot: fixtureSnapshot } = fixture;
      await assertFixture(client, api, { sessionId, projectId, modelProfileId }, sourceWorkspace, fixtureSnapshot);

      // Build a complete package through the API so the import flows can be
      // exercised repeatedly and deterministically.
      const pkgPath = join(out, "pkg.sdresearch");
      const exported = await exportViaApi(api, projectId, sessionId, pkgPath);
      const preview = exported.preview;
      const pkgSha = exported.file.sha256;
      const pkgSize = exported.file.size;
      expect(pkgSize).toBeGreaterThan(0);
      expect(pkgSha).toMatch(/^[0-9a-f]{64}$/u);
      const packageSummary = await scanTarGz(pkgPath);
      expect(packageSummary.manifest.exportProfile?.level).toBe("complete");
      evidence.stage("api-export", {
        preview: {
          revision: preview.revision ?? null,
          estimatedBytes: preview.estimatedBytes ?? null,
          archiveBytes: preview.archiveBytes ?? null,
          downloadBytes: preview.downloadBytes ?? null,
        },
        pkg: {
          path: pkgPath,
          size: pkgSize,
          sha256: pkgSha,
          entries: packageSummary.entries.length,
          manifestSource: packageSummary.manifest.source,
          exportProfile: packageSummary.manifest.exportProfile,
        },
      });

      const target = await api.post<any>("/api/projects", { name: "M08 Import Target" });
      expect(target.status).toBe(201);
      const targetProjectId = String(target.json?.id ?? "");
      const blankSessionId = String(target.json?.firstSession?.id ?? "");
      expect(targetProjectId).not.toBe("");
      expect(blankSessionId).not.toBe("");
      await win.reload({ waitUntil: "domcontentloaded" });
      await win.waitForTimeout(3_000);
      const targetSessionsBefore = await projectSessions(api, targetProjectId);
      expect(targetSessionsBefore).toHaveLength(1);
      expect(targetSessionsBefore[0]).toMatchObject({ id: blankSessionId, role: null, state: null });
      const blankBefore = await api.get<any>(`/api/sessions/${encodeURIComponent(blankSessionId)}`);
      expect(blankBefore.researchSnapshot ?? null).toBeNull();
      expect(projectSessionDirectories(root, targetProjectId)).toEqual([blankSessionId]);
      expect(packageOperationDirectories(root, targetProjectId)).toEqual([]);
      const sourceSnapshot = await readSessionSnapshot(api, sessionId);
      expect(sourceSnapshot).toEqual(fixtureSnapshot);
      evidence.stage("target-project", {
        targetProjectId,
        blankSessionId,
        sessions: targetSessionsBefore,
        sessionDirs: projectSessionDirectories(root, targetProjectId),
      });

      const inspectRequests: Array<{ at: number; url: string }> = [];
      const inspectResponses: Array<{ status: number; json: any }> = [];
      const importRequests: Array<{ at: number; url: string }> = [];
      const importResponses: Array<{ status: number; json: any }> = [];
      const inspectFailures: Array<{ at: number; url: string; failure: string }> = [];
      const importFailures: Array<{ at: number; url: string; failure: string }> = [];
      let importedResponseBody: any;
      const attachImportListeners = (page: Page) => {
        page.on("request", req => {
          if (req.method() !== "POST") return;
          const pathname = new URL(req.url()).pathname;
          if (pathname.endsWith("/research-package/inspect")) inspectRequests.push({ at: Date.now(), url: req.url() });
          if (pathname.endsWith("/research-package/import")) importRequests.push({ at: Date.now(), url: req.url() });
        });
        page.on("response", async resp => {
          if (resp.request().method() !== "POST") return;
          const pathname = new URL(resp.url()).pathname;
          if (pathname.endsWith("/research-package/inspect")) {
            let json: any;
            try { json = await resp.json(); } catch { /* error bodies can be empty */ }
            inspectResponses.push({ status: resp.status(), json });
          }
          if (pathname.endsWith("/research-package/import")) {
            let json: any;
            try { json = await resp.json(); } catch { /* error bodies can be empty */ }
            importResponses.push({ status: resp.status(), json });
            if (resp.status() >= 200 && resp.status() < 300 && json?.importedSessionIds?.length) importedResponseBody = json;
          }
        });
        page.on("requestfailed", req => {
          if (req.method() !== "POST") return;
          const pathname = new URL(req.url()).pathname;
          const failure = req.failure()?.errorText ?? "request failed";
          if (pathname.endsWith("/research-package/inspect")) inspectFailures.push({ at: Date.now(), url: req.url(), failure });
          if (pathname.endsWith("/research-package/import")) importFailures.push({ at: Date.now(), url: req.url(), failure });
        });
      };
      attachImportListeners(win);

      // 1) Trigger inspection under an upload throttle so the dialog stays in
      // its busy state long enough to attempt close/cancel. The current build
      // locks the dialog during inspection (#2966); if a future build closes
      // the dialog here, the test takes the fixed-behavior path.
      const dialog = await openImportDialog(win);
      await expect(dialog.locator(`select.research-import-select option[value=${JSON.stringify(targetProjectId)}]`))
        .toBeAttached({ timeout: 30_000 });
      await dialog.locator("select.research-import-select").selectOption(targetProjectId);
      const cdp = await createCdp(win);
      await throttleNetwork(cdp, 2 * 1024 * 1024, -1);
      await triggerImportInspection(dialog, pkgPath);
      await waitUntil(() => inspectRequests.length > 0, "inspection POST", 30_000, 50);
      await win.waitForTimeout(200);
      const duringInspection = await readImportDialogState(win);

      const attemptClose = async (action: string) => {
        const before = await readImportDialogState(win);
        if (!before.open) return { action, attempted: false, closed: true, state: before };
        if (action === "close") {
          await win.evaluate(() => document.querySelector<HTMLButtonElement>(".research-package-dialog.is-import .modal-close")?.click());
        } else if (action === "cancel") {
          await win.evaluate(() => document.querySelector<HTMLButtonElement>(".research-package-dialog.is-import .modal-footer .secondary-button")?.click());
        } else if (action === "backdrop") {
          await win.locator(".modal-backdrop").click({ position: { x: 5, y: 5 }, force: true }).catch(() => undefined);
        } else if (action === "escape") {
          await win.keyboard.press("Escape");
        }
        await win.waitForTimeout(200);
        const after = await readImportDialogState(win);
        return { action, attempted: true, closed: !after.open, state: after };
      };
      const cancelAttempts: any[] = [];
      cancelAttempts.push(await attemptClose("close"));
      if (await win.locator(".research-package-dialog.is-import").isVisible().catch(() => false)) cancelAttempts.push(await attemptClose("cancel"));
      if (await win.locator(".research-package-dialog.is-import").isVisible().catch(() => false)) cancelAttempts.push(await attemptClose("backdrop"));
      if (await win.locator(".research-package-dialog.is-import").isVisible().catch(() => false)) cancelAttempts.push(await attemptClose("escape"));
      const inspectionCancelWorked = !(await win.locator(".research-package-dialog.is-import").isVisible().catch(() => false));
      await throttleNetwork(cdp, -1, -1);

      if (!inspectionCancelWorked) {
        await expect(dialog.locator(".research-import-meta")).toBeVisible({ timeout: 120_000 });
        const metaText = await dialog.locator(".research-import-meta").innerText();
        await win.screenshot({ path: join(evidence.dir, "import-inspection-ready.png") }).catch(() => undefined);
        const tempBeforeCancel = uploadDirectories(root);
        const opsBeforeCancel = packageOperationDirectories(root, targetProjectId);
        await dialog.locator(".modal-footer .secondary-button").click();
        await expect(dialog).toBeHidden({ timeout: 20_000 });
        expect(importRequests, "inspection cancel must not send an import POST").toHaveLength(0);
        expect(await projectSessions(api, targetProjectId)).toHaveLength(1);
        expect(projectSessionDirectories(root, targetProjectId)).toEqual([blankSessionId]);
        expect(packageOperationDirectories(root, targetProjectId)).toEqual([]);
        expect(await readSessionSnapshot(api, sessionId)).toEqual(sourceSnapshot);
        const tempAfterCancel = uploadDirectories(root);
        evidence.stage("inspection-cancel", {
          mode: "inspection-finished-then-canceled",
          duringInspection,
          cancelAttempts,
          inspectionCancelWorked,
          metaText,
          inspectResponses: inspectResponses.map(row => ({ status: row.status })),
          tempBeforeCancel,
          tempAfterCancel,
          operationsBeforeCancel: opsBeforeCancel,
          operationsAfterCancel: packageOperationDirectories(root, targetProjectId),
          importRequests: importRequests.length,
          sessions: await projectSessions(api, targetProjectId),
          knownIssue: "cancel/close was blocked while inspecting; inspection upload directory remained (#2966)",
        });
      } else {
        await waitUntil(() => inspectResponses.length > 0 || inspectFailures.length > 0, "inspection settles after cancel", 120_000, 250);
        expect(importRequests).toHaveLength(0);
        expect(await projectSessions(api, targetProjectId)).toHaveLength(1);
        expect(projectSessionDirectories(root, targetProjectId)).toEqual([blankSessionId]);
        expect(packageOperationDirectories(root, targetProjectId)).toEqual([]);
        expect(await readSessionSnapshot(api, sessionId)).toEqual(sourceSnapshot);
        evidence.stage("inspection-cancel", {
          mode: "inspection-canceled-while-busy",
          duringInspection,
          cancelAttempts,
          inspectionCancelWorked,
          inspectResponses: inspectResponses.map(row => ({ status: row.status })),
          inspectFailures,
          tempAfterCancel: uploadDirectories(root),
          importRequests: importRequests.length,
          sessions: await projectSessions(api, targetProjectId),
        });
      }

      // 2) Reopen the import dialog, inspect again, start the import, and kill
      // the packaged process as soon as the package operation root appears.
      const dialog2 = await openImportDialog(win);
      await expect(dialog2.locator(`select.research-import-select option[value=${JSON.stringify(targetProjectId)}]`))
        .toBeAttached({ timeout: 30_000 });
      await dialog2.locator("select.research-import-select").selectOption(targetProjectId);
      const tempBeforeImport = uploadDirectories(root);
      const opsBeforeImport = packageOperationDirectories(root, targetProjectId);
      const sessionsBeforeImport = await projectSessions(api, targetProjectId);
      const inspectRequestsBeforeImport = inspectRequests.length;
      await triggerImportInspection(dialog2, pkgPath);
      await expect(dialog2.locator(".research-import-meta")).toBeVisible({ timeout: 120_000 });
      await waitUntil(() => inspectRequests.length > inspectRequestsBeforeImport, "second inspection POST", 30_000, 50);
      const metaText = await dialog2.locator(".research-import-meta").innerText();
      await win.screenshot({ path: join(evidence.dir, "import-ready.png") }).catch(() => undefined);
      const importRequestsBefore = importRequests.length;
      const importResponsesBefore = importResponses.length;
      const importFailuresBefore = importFailures.length;
      const dialogBusyBeforeImport = await readImportDialogState(win);
      const opsBeforeClick = new Set(packageOperationDirectories(root, targetProjectId, pkgSha));
      await dialog2.locator(".modal-footer .primary-button").click();
      await waitUntil(() => importRequests.length > importRequestsBefore, "import POST after clicking import", 30_000, 50);
      const operationOrOutcome = await waitUntil<{ op?: string; failures?: any[]; responses?: any[] }>(() => {
        const op = packageOperationDirectories(root, targetProjectId, pkgSha).find(dir => !opsBeforeClick.has(dir));
        if (op) return { op };
        const failures = importFailures.slice(importFailuresBefore);
        const responses = importResponses.slice(importResponsesBefore);
        if (failures.length > 0 || responses.length > 0) return { failures, responses };
        return false;
      }, "import package operation root", 30_000, 25);
      expect(operationOrOutcome.op, `import ended before an operation root appeared: ${JSON.stringify(operationOrOutcome)}`).toBeTruthy();
      const newOperationDir = operationOrOutcome.op;
      const pid = client.app.process().pid;
      const proc = client.app.process();
      const exitPromise = new Promise<boolean>(resolve => {
        const timer = setTimeout(() => resolve(false), 15_000);
        proc.once("exit", () => {
          clearTimeout(timer);
          resolve(true);
        });
        if (proc.exitCode !== null) {
          clearTimeout(timer);
          resolve(true);
        }
      });
      const kill = spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 15_000,
      });
      const exited = await exitPromise;
      const responsesAtKill = importResponses.length;
      const failuresAtKill = importFailures.length;
      expect(importResponses, "the import must still be in flight when the process is killed").toHaveLength(importResponsesBefore);
      const dead = client;
      client = undefined;
      await dead.close().catch(() => undefined);
      await new Promise(resolve => setTimeout(resolve, 1_000));
      expect(exited, "taskkill must end the packaged Electron process").toBe(true);
      const tempAfterKill = uploadDirectories(root);
      const opsAfterKill = packageOperationDirectories(root, targetProjectId, pkgSha);
      const sessionDirsAfterKill = projectSessionDirectories(root, targetProjectId);
      const packageDirsAfterKill = projectPackageDirectories(root, targetProjectId);
      expect(sessionDirsAfterKill, "a mid-copy crash must not publish a session directory").toEqual([blankSessionId]);
      expect(newOperationDir).toBeTruthy();
      evidence.stage("mid-copy-kill", {
        metaText,
        dialogBusyBeforeImport,
        tempBeforeImport,
        opsBeforeImport,
        sessionsBeforeImport,
        newOperationDir,
        pid,
        taskkillStatus: kill.status,
        taskkillSignal: kill.signal,
        taskkillStdout: kill.stdout?.trim().slice(0, 500) ?? "",
        taskkillStderr: kill.stderr?.trim().slice(0, 500) ?? "",
        exited,
        importRequests: importRequests.length,
        importResponsesAtKill: responsesAtKill,
        importFailuresAtKill: failuresAtKill,
        tempAfterKill,
        opsAfterKill,
        sessionDirsAfterKill,
        packageDirsAfterKill,
      });

      // 3) Restart on the same data directory. No half-created session or
      // snapshot may appear; stale uploads/partial package roots are recorded
      // as evidence for #2966.
      client = await launchM08Client(root);
      win = client.window;
      api = createM08Api(client);
      attachImportListeners(win);
      await ensureModelSelectedInWindow(win, modelProfileId);
      const sessionsAfterRestart = await projectSessions(api, targetProjectId);
      expect(sessionsAfterRestart.map(row => row.id)).toEqual([blankSessionId]);
      expect(sessionsAfterRestart[0].role).toBeNull();
      expect(sessionsAfterRestart[0].state).toBeNull();
      const blankAfterRestart = await api.get<any>(`/api/sessions/${encodeURIComponent(blankSessionId)}`);
      expect(blankAfterRestart.researchSnapshot ?? null).toBeNull();
      expect(projectSessionDirectories(root, targetProjectId)).toEqual([blankSessionId]);
      expect(await readSessionSnapshot(api, sessionId)).toEqual(sourceSnapshot);
      const staleTempsBeforeRetry = uploadDirectories(root);
      const staleOpsBeforeRetry = packageOperationDirectories(root, targetProjectId, pkgSha);
      evidence.stage("restart-after-crash", {
        sessions: sessionsAfterRestart,
        sessionDirs: projectSessionDirectories(root, targetProjectId),
        staleTempsBeforeRetry,
        staleOpsBeforeRetry,
        packageDirs: projectPackageDirectories(root, targetProjectId),
        sourceUnchanged: true,
      });

      // 4) Retry the import through the dialog and wait for the read-only view.
      const dialog3 = await openImportDialog(win);
      await expect(dialog3.locator(`select.research-import-select option[value=${JSON.stringify(targetProjectId)}]`))
        .toBeAttached({ timeout: 30_000 });
      await dialog3.locator("select.research-import-select").selectOption(targetProjectId);
      const importRequestsBeforeRetry = importRequests.length;
      const importResponsesBeforeRetry = importResponses.length;
      const importFailuresBeforeRetry = importFailures.length;
      const inspectRequestsBeforeRetry = inspectRequests.length;
      await triggerImportInspection(dialog3, pkgPath);
      await expect(dialog3.locator(".research-import-meta")).toBeVisible({ timeout: 120_000 });
      await waitUntil(() => inspectRequests.length > inspectRequestsBeforeRetry, "retry inspection POST", 30_000, 50);
      const retryMetaText = await dialog3.locator(".research-import-meta").innerText();
      await win.screenshot({ path: join(evidence.dir, "import-retry-ready.png") }).catch(() => undefined);
      await dialog3.locator(".modal-footer .primary-button").click();
      await waitUntil(() => importResponses.length > importResponsesBeforeRetry || importFailures.length > importFailuresBeforeRetry,
        "retry import response", 240_000, 250);
      expect(importFailures.slice(importFailuresBeforeRetry), "retry import transport failures").toEqual([]);
      const retryResponse = importResponses[importResponsesBeforeRetry];
      expect(retryResponse.status).toBe(201);
      const importedId = String(retryResponse.json?.importedSessionIds?.[0] ?? importedResponseBody?.importedSessionIds?.[0] ?? "");
      expect(importedId).not.toBe("");
      expect(importedId).not.toBe(blankSessionId);
      await expect(win.locator("main[data-session-id]")).toHaveAttribute("data-session-id", importedId, { timeout: 30_000 });
      await expect(win.locator(".research-package-dialog.is-import")).toHaveCount(0, { timeout: 20_000 });
      const readonlyBadge = win.locator(".research-readonly-badge");
      await expect(readonlyBadge, "imported session read-only badge").toBeVisible({ timeout: 30_000 });
      await expect(readonlyBadge).toContainText("只读");
      const resume = win.locator(".research-package-resume");
      await expect(resume, "imported session continuation panel").toBeVisible({ timeout: 30_000 });
      const notice = resume.locator(".research-package-notice");
      await expect(notice).toContainText("只读");
      await expect(notice).toContainText("导入证据快照");
      const noticeText = await notice.innerText();
      const resumeButtonText = (await resume.locator(".primary-button").first().innerText().catch(() => "")).trim();
      await win.screenshot({ path: join(evidence.dir, "imported-readonly.png") }).catch(() => undefined);

      // 5) API semantics of the imported snapshot, messages, artifacts,
      // subagent and workspace.
      const sessionsAfterImport = await projectSessions(api, targetProjectId);
      expect(sessionsAfterImport).toHaveLength(2);
      expect(sessionsAfterImport.map(row => row.id).sort()).toEqual([blankSessionId, importedId].sort());
      const importedRow = sessionsAfterImport.find(row => row.id === importedId)!;
      expect(importedRow.title).toBe(M08_SESSION_TITLE);
      expect(importedRow.role).toBe("imported_snapshot");
      expect(importedRow.state).toBe("ready");
      const blankAfterImport = await api.get<any>(`/api/sessions/${encodeURIComponent(blankSessionId)}`);
      expect(blankAfterImport.researchSnapshot ?? null).toBeNull();

      const importedDetail = await api.get<any>(`/api/sessions/${encodeURIComponent(importedId)}`);
      const snapshot = importedDetail.researchSnapshot;
      expect(snapshot, "imported session researchSnapshot").toBeTruthy();
      expect(snapshot.role).toBe("imported_snapshot");
      expect(snapshot.state).toBe("ready");
      expect(snapshot.exportLevel).toBe("complete");
      expect(snapshot.continuationAvailable).toBe(true);
      expect(snapshot.packageChecksum).toBe(pkgSha);
      expect(snapshot.snapshotChecksum).toBe(pkgSha);
      expect(snapshot.sessionIds).toEqual([importedId]);
      expect(typeof snapshot.storagePath).toBe("string");
      expect(snapshot.storagePath.endsWith("/snapshot.sdresearch")).toBe(true);
      const frozenSnapshotPath = join(root, "data", snapshot.storagePath);
      expect(existsSync(frozenSnapshotPath), `frozen snapshot at ${frozenSnapshotPath}`).toBe(true);
      const packageRoot = dirname(frozenSnapshotPath);
      for (const name of ["receipt.json", "manifest.json", "records.json", "objects", "snapshot.sdresearch"]) {
        expect(existsSync(join(packageRoot, name)), `imported package root entry ${name}`).toBe(true);
      }
      const receipt = JSON.parse(readFileSync(join(packageRoot, "receipt.json"), "utf8"));
      expect(receipt.packageChecksum).toBe(pkgSha);
      expect(receipt.importedSessionIds).toContain(importedId);
      expect(receipt.continuationAvailable).toBe(true);
      const finalOperations = packageOperationDirectories(root, targetProjectId, pkgSha);
      const operationReceipts = finalOperations.map(operation => {
        const receiptPath = join(root, "data", "projects", targetProjectId, "research-packages", operation, "receipt.json");
        if (!existsSync(receiptPath)) return { operation, receipt: null };
        try {
          const value = JSON.parse(readFileSync(receiptPath, "utf8"));
          return {
            operation,
            receipt: {
              packageChecksum: value.packageChecksum,
              importedSessionIds: value.importedSessionIds,
              continuationAvailable: value.continuationAvailable,
              storagePath: value.storagePath,
              final: Array.isArray(value.importedSessionIds) && value.importedSessionIds.length > 0,
            },
          };
        } catch {
          return { operation, receipt: null };
        }
      });
      // A killed import may leave an early operation receipt; only the final
      // receipt carries the restored session mapping.
      const completeOperations = operationReceipts
        .filter(row => row.receipt?.final)
        .map(row => row.operation);
      expect(completeOperations).toHaveLength(1);
      expect(completeOperations[0]).toBe(operationReceipts.find(row => row.receipt?.importedSessionIds?.includes(importedId))?.operation);

      const importedSnapshot = await readSessionSnapshot(api, importedId);
      expect(importedSnapshot.session.messages).toHaveLength(2);
      expect(normalizeMessages(importedSnapshot)).toEqual(normalizeMessages(sourceSnapshot));
      expect(importedSnapshot.artifacts).toHaveLength(2);
      expect(normalizeArtifacts(importedSnapshot)).toEqual(normalizeArtifacts(sourceSnapshot));
      expect(importedSnapshot.subagents).toHaveLength(1);
      expect(importedSnapshot.subagents[0].status).toBe("completed");
      const sourceWorkspaceAfter = await sampleWorkspaceListing(sessionWorkspaceDirectory(root, projectId, sessionId));
      expect(sourceWorkspaceAfter).toEqual(sourceWorkspace);
      const importedWorkspace = await sampleWorkspaceListing(sessionWorkspaceDirectory(root, targetProjectId, importedId));
      expect(importedWorkspace).toEqual(sourceWorkspace);
      expect(importedWorkspace.find(entry => entry.path === BULK_NAME)?.size).toBe(BULK_BYTES);
      expect(await readSessionSnapshot(api, sessionId), "source session after import").toEqual(sourceSnapshot);

      const finalTemps = await waitUntil(() => {
        const dirs = uploadDirectories(root);
        return dirs.every(name => staleTempsBeforeRetry.includes(name)) ? dirs : false;
      }, "no new inspection upload directories after successful import", 30_000, 250);
      evidence.stage("import-complete", {
        importedId,
        importedRow,
        snapshot: {
          role: snapshot.role,
          state: snapshot.state,
          exportLevel: snapshot.exportLevel,
          continuationAvailable: snapshot.continuationAvailable,
          packageChecksum: snapshot.packageChecksum,
          snapshotChecksum: snapshot.snapshotChecksum,
          sessionIds: snapshot.sessionIds,
          storagePath: snapshot.storagePath,
          historyLimited: snapshot.historyLimited ?? null,
          continuationDowngraded: snapshot.continuationDowngraded ?? null,
          missingImmutableEvidence: snapshot.missingImmutableEvidence ?? null,
        },
        packageRoot,
        receiptSummary: {
          packageChecksum: receipt.packageChecksum,
          importedSessionIds: receipt.importedSessionIds,
          continuationAvailable: receipt.continuationAvailable,
          omissions: receipt.omissions,
        },
        operations: {
          staleOpsBeforeRetry,
          finalOperations,
          completeOperations,
          operationReceipts,
        },
        readonly: {
          noticeText,
          resumeButtonText,
          badgeText: (await readonlyBadge.innerText()).trim(),
        },
        messages: importedSnapshot.session.messages.length,
        artifacts: normalizeArtifacts(importedSnapshot),
        subagents: {
          source: sourceSnapshot.subagents,
          imported: importedSnapshot.subagents,
        },
        workspace: importedWorkspace,
        staleTempsBeforeRetry,
        finalTemps,
        retryMetaText,
        retryResponseStatus: retryResponse.status,
        targetSessions: await projectSessions(api, targetProjectId),
      });
      evidence.stage("final", {
        case: "PKG-LIFE-02",
        projectId,
        targetProjectId,
        blankSessionId,
        importedId,
        pkgSha,
        pkgSize,
        inspectionCancelWorked,
        staleTempsBeforeRetry,
        finalTemps,
        staleOpsBeforeRetry,
        finalOperations,
        completeOperations,
        operationReceipts,
        readonlyBadgeVisible: true,
        targetSessions: await projectSessions(api, targetProjectId),
      });
    } finally {
      await client?.close().catch(() => undefined);
      await model?.stop().catch(() => undefined);
      rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
    }
  });
});
