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
 * Packaged M08 fault journeys: export packaging failure, download start
 * timeout, mid-download stall and locked save destination. Every case drives
 * the installed Windows build, injects only the failure under test, and
 * records the API/file evidence next to screenshots. The interrupted-import
 * case (PKG-FAULT-03) runs at the R layer in
 * apps/desktop/e2e-stack/research-package-fault.spec.ts.
 */
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { expect, test, type Page, type TestInfo } from "@playwright/test";

import { skipBlocked, stubSaveDialog, type PackagedClientHandle } from "./support.ts";
import {
  assertM08Fixture,
  collectM08Environment,
  createM08Evidence,
  createM08Api,
  exportViaApi,
  installM08FaultProxy,
  launchM08FaultClient,
  M08_PORT_EPOCH,
  M08_SESSION_TITLE,
  openExportDialog,
  openImportDialog,
  packageOperationDirectories,
  partFiles,
  prepareEvidenceDir,
  projectPackageDirectories,
  projectSessionDirectories,
  projectSessions,
  readExportHistory,
  readM08FaultState,
  readSessionSnapshot,
  readJsonIfExists,
  sampleWorkspaceListing,
  selectCompleteExport,
  sessionWorkspaceDirectory,
  setM08FaultMode,
  setupM08Fixture,
  sha256Bytes,
  startM08ModelServer,
  triggerImportInspection,
  uploadDirectories,
  waitForM08PortsFree,
  waitUntil,
  type FileListingEntry,
  type M08Api,
  type M08Evidence,
  type M08ModelServer,
  type SessionSnapshot,
} from "./m08-fault-support.ts";

const M08_TAGS = [
  "@category:e2e",
  "@os:windows",
  "@arch:amd64",
  "@model:mock",
  "@sandbox:none",
  "@suite:m08-fault",
] as const;

function requirePackagedWindows(info: TestInfo, caseId: string): void {
  const exe = process.env.SD_E2E_ELECTRON_EXE?.trim() ?? "";
  if (process.platform !== "win32" || !exe || !existsSync(exe)) {
    skipBlocked(info, `${caseId} requires Windows and a packaged executable (platform=${process.platform}, SD_E2E_ELECTRON_EXE=${exe || "<unset>"})`);
  }
}

function createCaseRoot(caseId: string): string {
  const base = process.env.SD_E2E_TEMP_ROOT?.trim() || tmpdir();
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, `sd-e2e-${caseId.toLowerCase()}-`));
}

function evidenceBase(testInfo: TestInfo): string {
  return process.env.M08_EVIDENCE_DIR?.trim() || testInfo.outputPath("evidence");
}

interface Run {
  root: string;
  out: string;
  evidence: M08Evidence;
  model: M08ModelServer;
  client: PackagedClientHandle;
  win: Page;
  api: M08Api;
  fixture: { sessionId: string; projectId: string; modelProfileId: string };
  sourceWorkspace: FileListingEntry[];
  sourceSnapshot: SessionSnapshot;
  environment: Record<string, any>;
}

async function startRun(testInfo: TestInfo, caseId: string): Promise<Run> {
  const root = createCaseRoot(caseId);
  const out = join(root, "out");
  mkdirSync(out, { recursive: true });
  const evidence = createM08Evidence(prepareEvidenceDir(evidenceBase(testInfo), caseId));
  evidence.data.case = caseId;
  evidence.data.root = root;
  evidence.data.out = out;
  evidence.data.command = process.env.M08_COMMAND?.trim() ?? null;
  evidence.data.sourceSha = process.env.M08_SOURCE_SHA?.trim() ?? "unknown";
  evidence.data.test = {
    title: testInfo.title,
    file: testInfo.file,
    line: testInfo.line,
    project: testInfo.project.name,
    retry: testInfo.retry,
    repeatEachIndex: testInfo.repeatEachIndex,
  };
  let model: M08ModelServer | undefined;
  let client: PackagedClientHandle | undefined;
  try {
    model = await startM08ModelServer(join(evidence.dir, "model-requests.ndjson"));
    client = await launchM08FaultClient(root);
    const api = createM08Api(client);
    const environment = await collectM08Environment(client, root);
    evidence.data.environment = environment;
    evidence.stage("environment", { environment });
    expect(environment.hyperbot.health?.agentExecutor, "packaged runtime executor").toBe("hyperbot");
    expect(environment.hyperbot.health?.hyperbotConfigured, "HyperBot binding configured").toBe(true);
    const attachmentPath = join(root, "sample-data.csv");
    writeFileSync(attachmentPath, "group,value\nA,1\nB,2\n");
    const fixture = await setupM08Fixture(client, model.baseUrl, attachmentPath, api);
    const sourceWorkspace = await sampleWorkspaceListing(sessionWorkspaceDirectory(root, fixture.projectId, fixture.sessionId));
    const sourceSnapshot = await readSessionSnapshot(api, fixture.sessionId);
    await assertM08Fixture(api, fixture, sourceWorkspace, sourceSnapshot);
    evidence.stage("fixture", { fixture, sourceWorkspace, sourceSnapshot });
    return {
      root,
      out,
      evidence,
      model,
      client,
      win: client.window,
      api,
      fixture,
      sourceWorkspace,
      sourceSnapshot,
      environment,
    };
  } catch (error) {
    await client?.close().catch(() => undefined);
    await model?.stop().catch(() => undefined);
    rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
    throw error;
  }
}

async function stopRun(run: Pick<Run, "root" | "client" | "model"> | undefined): Promise<void> {
  if (!run) return;
  await run.client.close().catch(() => undefined);
  await run.model.stop().catch(() => undefined);
  await waitForM08PortsFree(M08_PORT_EPOCH, 30_000).catch(() => undefined);
  rmSync(run.root, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
}

async function assertSourceUnchanged(run: Run): Promise<void> {
  expect(await readSessionSnapshot(run.api, run.fixture.sessionId), "source session snapshot").toEqual(run.sourceSnapshot);
  expect(await sampleWorkspaceListing(
    sessionWorkspaceDirectory(run.root, run.fixture.projectId, run.fixture.sessionId),
  ), "source workspace bytes").toEqual(run.sourceWorkspace);
}

async function historyRows(win: Page): Promise<any[]> {
  return await readExportHistory(win);
}

async function waitForHistory(win: Page, expected: number, timeoutMs = 30_000): Promise<any[]> {
  return await waitUntil(async () => {
    const rows = await readExportHistory(win);
    return rows.length === expected ? rows : false;
  }, `${expected} export history row(s)`, timeoutMs, 250);
}

function assertHistoryMatchesFile(row: any, target: string, projectId: string, sessionId: string, expectedBytes: number): void {
  expect(row.bytes, "history bytes").toBe(expectedBytes);
  expect(row.filename, "history filename").toBe(basename(target));
  expect(row.directory, "history directory").toBe(dirname(target));
  expect(row.level, "history level").toBe("complete");
  expect(row.projectId, "history projectId").toBe(projectId);
  expect(row.sessionId, "history sessionId").toBe(sessionId);
  expect(row.sessionTitle, "history sessionTitle").toBe(M08_SESSION_TITLE);
  expect(row.exists, "history file exists").toBe(true);
}

function assertGzipArchive(target: string): { size: number; sha256: string } {
  expect(existsSync(target), `target archive ${target}`).toBe(true);
  const bytes = readFileSync(target);
  expect(bytes.byteLength, "target archive size").toBeGreaterThan(0);
  expect(bytes.subarray(0, 2).toString("hex"), "gzip magic").toBe("1f8b");
  return { size: bytes.byteLength, sha256: sha256Bytes(bytes) };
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

async function projectIds(api: M08Api): Promise<string[]> {
  const raw = await api.get<any>("/api/projects");
  const rows = Array.isArray(raw) ? raw : Array.isArray(raw?.projects) ? raw.projects : [];
  return rows.map((row: any) => String(row.id)).sort();
}

interface ImportLog {
  inspectRequests: Array<{ at: number; url: string }>;
  importRequests: Array<{ at: number; url: string }>;
  importResponses: Array<{ at: number; status: number; json: any }>;
  importFailures: Array<{ at: number; url: string; failure: string }>;
}

function attachImportListeners(page: Page, log: ImportLog): void {
  page.on("request", req => {
    if (req.method() !== "POST") return;
    const pathname = new URL(req.url()).pathname;
    if (pathname.endsWith("/research-package/inspect")) log.inspectRequests.push({ at: Date.now(), url: req.url() });
    if (pathname.endsWith("/research-package/import")) log.importRequests.push({ at: Date.now(), url: req.url() });
  });
  page.on("response", async resp => {
    if (resp.request().method() !== "POST") return;
    const pathname = new URL(resp.url()).pathname;
    if (pathname.endsWith("/research-package/import")) {
      let json: any;
      try { json = await resp.json(); } catch { /* error bodies can be empty */ }
      log.importResponses.push({ at: Date.now(), status: resp.status(), json });
    }
  });
  page.on("requestfailed", req => {
    if (req.method() !== "POST") return;
    const pathname = new URL(req.url()).pathname;
    if (pathname.endsWith("/research-package/import")) {
      log.importFailures.push({ at: Date.now(), url: req.url(), failure: req.failure()?.errorText ?? "request failed" });
    }
  });
}

function newImportLog(): ImportLog {
  return { inspectRequests: [], importRequests: [], importResponses: [], importFailures: [] };
}

async function waitForImportOutcome(log: ImportLog, responsesBefore: number, failuresBefore: number, timeoutMs = 180_000): Promise<{
  responses: ImportLog["importResponses"];
  failures: ImportLog["importFailures"];
}> {
  return await waitUntil(() => {
    const responses = log.importResponses.slice(responsesBefore);
    const failures = log.importFailures.slice(failuresBefore);
    return responses.length > 0 || failures.length > 0 ? { responses, failures } : false;
  }, "import HTTP response or transport failure", timeoutMs, 100);
}

async function importDialogErrorText(dialog: ReturnType<Page["locator"]>): Promise<string> {
  const alert = dialog.locator("div[role=alert].research-package-error p");
  await expect(alert, "import failure alert").toBeVisible({ timeout: 30_000 });
  return (await alert.innerText()).trim();
}

async function readImportMeta(dialog: ReturnType<Page["locator"]>, timeoutMs = 120_000): Promise<string> {
  const meta = dialog.locator(".research-import-meta");
  await expect(meta).toBeVisible({ timeout: timeoutMs });
  return (await meta.innerText()).trim();
}

async function selectImportTarget(dialog: ReturnType<Page["locator"]>, projectId: string): Promise<void> {
  await expect(dialog.locator(`select.research-import-select option[value=${JSON.stringify(projectId)}]`))
    .toBeAttached({ timeout: 30_000 });
  await dialog.locator("select.research-import-select").selectOption(projectId);
}

test.describe("packaged-electron-m08-fault (windows-amd64)", { tag: [...M08_TAGS] }, () => {
  test.describe.configure({ mode: "serial" });

  test("PKG-FAULT-01a packaging failure is distinguishable, leaves no state and a new request recovers", async ({}, testInfo) => {
    requirePackagedWindows(testInfo, "PKG-FAULT-01a");
    test.setTimeout(600_000);
    let run: Run | undefined;
    try {
      run = await startRun(testInfo, "PKG-FAULT-01a");
      const { win, api, out, evidence, fixture } = run;
      const target = join(out, "fault-01a-target.sdresearch");
      const sentinel = Buffer.from("M08-FAULT-01a-SENTINEL");
      writeFileSync(target, sentinel);
      const targetBefore = { size: statSync(target).size, sha256: sha256Bytes(readFileSync(target)) };
      const historyBefore = await historyRows(win);
      expect(historyBefore, "fresh session has no export history").toEqual([]);

      await installM08FaultProxy(win);
      await setM08FaultMode(win, "pack-fail");
      await stubSaveDialog(run.client.app, target);
      const dialog = await openExportDialog(win, M08_SESSION_TITLE);
      const start = await selectCompleteExport(dialog);
      await start.click();
      await waitUntil(async () => (await readM08FaultState(win)).packRequests.length >= 1, "packaging POST under the fault", 30_000, 50);
      await expect(win.locator(".modal-panel.research-package-dialog")).toHaveCount(0, { timeout: 20_000 });
      await expect(win.locator(".research-toast-text").filter({ hasText: "操作失败" }).first()).toBeVisible({ timeout: 30_000 });

      const failedDialog = await openExportDialog(win, M08_SESSION_TITLE);
      const failedRow = failedDialog.locator(".research-package-saved-row").filter({ hasText: "fault-package.sdresearch" }).first();
      await expect(failedRow.locator(".is-error")).toHaveText("操作失败");
      await expect(failedRow.locator(".research-package-raw code")).toContainText("PKG_FAULT_PACKAGING_SERVICE_UNAVAILABLE");
      await expect(failedRow.getByRole("button", { name: "重新保存", exact: true })).toHaveCount(0);
      await win.screenshot({ path: join(evidence.dir, "pack-failed.png") }).catch(() => undefined);
      expect(readFileSync(target)).toEqual(sentinel);
      expect({ size: statSync(target).size, sha256: sha256Bytes(readFileSync(target)) }).toEqual(targetBefore);
      expect(partFiles(out), "packaging failure must not leave a partial archive").toEqual([]);
      expect(await historyRows(win), "failed packaging must not enter history").toEqual(historyBefore);
      await assertSourceUnchanged(run);
      evidence.stage("packaging-failure", {
        targetBefore,
        historyBefore,
        historyAfterFailure: await historyRows(win),
        out: readdirSync(out).sort(),
        partFiles: partFiles(out),
        faultRequests: (await readM08FaultState(win)).packRequests,
      });

      // A new request must not reuse the permanently failed operation.
      await setM08FaultMode(win, "off");
      const recoveredTarget = join(out, "fault-01a-recovered.sdresearch");
      await stubSaveDialog(run.client.app, recoveredTarget);
      const packResponses: Array<{ status: number; body: any }> = [];
      const onResponse = async (response: any) => {
        const request = response.request();
        if (request.method() !== "POST") return;
        if (!new URL(response.url()).pathname.endsWith("/research-package/exports")) return;
        let body: any;
        try { body = await response.json(); } catch { /* response may be gone */ }
        packResponses.push({ status: response.status(), body });
      };
      win.on("response", onResponse);
      const retryStart = await selectCompleteExport(failedDialog);
      await retryStart.click();
      await expect(win.locator(".research-toast-text").filter({ hasText: "证据包已保存" }).first()).toBeVisible({ timeout: 240_000 });
      win.off("response", onResponse);
      const recovered = assertGzipArchive(recoveredTarget);
      const rows = await waitForHistory(win, 1, 60_000);
      assertHistoryMatchesFile(rows[0], recoveredTarget, fixture.projectId, fixture.sessionId, recovered.size);
      expect(partFiles(out), "recovered save must not leave a .part file").toEqual([]);
      expect(packResponses.some(entry => entry.body?.id && entry.body.id !== "fault-pack-1"),
        "the recovery must create a new packaging task").toBe(true);
      await assertSourceUnchanged(run);
      await win.screenshot({ path: join(evidence.dir, "recovered.png") }).catch(() => undefined);
      evidence.stage("recovered", {
        recoveredTarget,
        recovered,
        packResponses,
        history: rows,
        out: readdirSync(out).sort(),
        partFiles: partFiles(out),
      });
      evidence.save();
    } finally {
      await stopRun(run);
    }
  });

  test("PKG-FAULT-01b download start timeout is visible, keeps the target and retry saves", async ({}, testInfo) => {
    requirePackagedWindows(testInfo, "PKG-FAULT-01b");
    test.setTimeout(600_000);
    let run: Run | undefined;
    try {
      run = await startRun(testInfo, "PKG-FAULT-01b");
      const { win, out, evidence, fixture } = run;
      const target = join(out, "fault-01b-target.sdresearch");
      const sentinel = Buffer.from("M08-FAULT-01b-SENTINEL");
      writeFileSync(target, sentinel);
      const targetBefore = { size: statSync(target).size, sha256: sha256Bytes(readFileSync(target)) };
      const historyBefore = await historyRows(win);
      expect(historyBefore, "fresh session has no export history").toEqual([]);

      await installM08FaultProxy(win);
      await setM08FaultMode(win, "header-hang");
      await stubSaveDialog(run.client.app, target);
      const dialog = await openExportDialog(win, M08_SESSION_TITLE);
      const start = await selectCompleteExport(dialog);
      const startedAt = Date.now();
      await start.click();
      await waitUntil(async () => (await readM08FaultState(win)).downloadRequests.length >= 1, "download GET under the fault", 30_000, 50);
      await expect(win.locator(".research-toast-text").filter({ hasText: "等待证据包开始下载超时" }).first()).toBeVisible({ timeout: 60_000 });
      const elapsed = Date.now() - startedAt;
      expect(elapsed, "header timeout must wait for the 30 s client budget").toBeGreaterThanOrEqual(25_000);
      await expect(win.locator(".modal-panel.research-package-dialog")).toHaveCount(0, { timeout: 20_000 });
      const failedDialog = await openExportDialog(win, M08_SESSION_TITLE);
      const failedRow = failedDialog.locator(".research-package-saved-row").first();
      await expect(failedRow.locator(".is-error")).toContainText("等待证据包开始下载超时");
      await expect(failedRow.locator(".research-package-raw code")).toContainText("Timed out waiting for research package response headers");
      const retry = failedRow.getByRole("button", { name: "重新保存", exact: true });
      await expect(retry).toBeVisible();
      await win.screenshot({ path: join(evidence.dir, "header-timeout.png") }).catch(() => undefined);
      expect(readFileSync(target)).toEqual(sentinel);
      expect({ size: statSync(target).size, sha256: sha256Bytes(readFileSync(target)) }).toEqual(targetBefore);
      expect(partFiles(out), "timeout before the body must not create a .part file").toEqual([]);
      expect(await historyRows(win), "timed-out export must not enter history").toEqual(historyBefore);
      await assertSourceUnchanged(run);
      evidence.stage("header-timeout", {
        elapsedMs: elapsed,
        targetBefore,
        historyAfterFailure: await historyRows(win),
        partFiles: partFiles(out),
        faultRequests: (await readM08FaultState(win)).downloadRequests,
      });

      await setM08FaultMode(win, "off");
      await retry.click();
      await expect(win.locator(".research-toast-text").filter({ hasText: "证据包已保存" }).first()).toBeVisible({ timeout: 240_000 });
      const recovered = assertGzipArchive(target);
      const rows = await waitForHistory(win, 1, 60_000);
      assertHistoryMatchesFile(rows[0], target, fixture.projectId, fixture.sessionId, recovered.size);
      expect(partFiles(out), "retry must not leave a .part file").toEqual([]);
      await assertSourceUnchanged(run);
      await win.screenshot({ path: join(evidence.dir, "header-timeout-recovered.png") }).catch(() => undefined);
      evidence.stage("recovered", {
        target,
        recovered,
        history: rows,
        out: readdirSync(out).sort(),
        partFiles: partFiles(out),
      });
      evidence.save();
    } finally {
      await stopRun(run);
    }
  });

  test("PKG-FAULT-01c mid-download stall removes the partial file and retry saves", async ({}, testInfo) => {
    requirePackagedWindows(testInfo, "PKG-FAULT-01c");
    test.setTimeout(600_000);
    let run: Run | undefined;
    try {
      run = await startRun(testInfo, "PKG-FAULT-01c");
      const { win, out, evidence, fixture } = run;
      const target = join(out, "fault-01c-target.sdresearch");
      const sentinel = Buffer.from("M08-FAULT-01c-SENTINEL");
      writeFileSync(target, sentinel);
      const targetBefore = { size: statSync(target).size, sha256: sha256Bytes(readFileSync(target)) };
      const historyBefore = await historyRows(win);
      expect(historyBefore, "fresh session has no export history").toEqual([]);

      await installM08FaultProxy(win);
      await setM08FaultMode(win, "stall");
      await stubSaveDialog(run.client.app, target);
      const dialog = await openExportDialog(win, M08_SESSION_TITLE);
      const start = await selectCompleteExport(dialog);
      await start.click();
      await waitUntil(async () => (await readM08FaultState(win)).downloadRequests.length >= 1, "download GET under the stall", 30_000, 50);
      const partial = await waitUntil(async () => {
        const rows = partFiles(out).filter(entry => (entry.size ?? 0) > 0);
        return rows.length > 0 ? rows[0] : false;
      }, "non-empty .part file while the body is stalled", 30_000, 100);
      await win.screenshot({ path: join(evidence.dir, "stalled-part.png") }).catch(() => undefined);
      await expect(win.locator(".research-toast-text").filter({ hasText: "证据包下载长时间没有收到数据" }).first()).toBeVisible({ timeout: 60_000 });
      await expect(win.locator(".modal-panel.research-package-dialog")).toHaveCount(0, { timeout: 20_000 });
      const failedDialog = await openExportDialog(win, M08_SESSION_TITLE);
      const failedRow = failedDialog.locator(".research-package-saved-row").first();
      await expect(failedRow.locator(".is-error")).toContainText("证据包下载长时间没有收到数据");
      await expect(failedRow.locator(".research-package-raw")).toHaveCount(0);
      const retry = failedRow.getByRole("button", { name: "重新保存", exact: true });
      await expect(retry).toBeVisible();
      await win.screenshot({ path: join(evidence.dir, "stall-failed.png") }).catch(() => undefined);
      await waitUntil(() => partFiles(out).length === 0, "stalled download must delete its .part file", 30_000, 100);
      expect(readFileSync(target)).toEqual(sentinel);
      expect({ size: statSync(target).size, sha256: sha256Bytes(readFileSync(target)) }).toEqual(targetBefore);
      expect(await historyRows(win), "stalled export must not enter history").toEqual(historyBefore);
      await assertSourceUnchanged(run);
      evidence.stage("stalled", {
        partial,
        targetBefore,
        historyAfterFailure: await historyRows(win),
        partFiles: partFiles(out),
        out: readdirSync(out).sort(),
      });

      await setM08FaultMode(win, "off");
      await retry.click();
      await expect(win.locator(".research-toast-text").filter({ hasText: "证据包已保存" }).first()).toBeVisible({ timeout: 240_000 });
      const recovered = assertGzipArchive(target);
      const rows = await waitForHistory(win, 1, 60_000);
      assertHistoryMatchesFile(rows[0], target, fixture.projectId, fixture.sessionId, recovered.size);
      expect(partFiles(out), "retry must not leave a .part file").toEqual([]);
      await assertSourceUnchanged(run);
      await win.screenshot({ path: join(evidence.dir, "stall-recovered.png") }).catch(() => undefined);
      evidence.stage("recovered", {
        target,
        recovered,
        history: rows,
        out: readdirSync(out).sort(),
        partFiles: partFiles(out),
      });
      evidence.save();
    } finally {
      await stopRun(run);
    }
  });

  test("PKG-FAULT-02 a locked destination fails recognizably and retry saves after unlock", async ({}, testInfo) => {
    requirePackagedWindows(testInfo, "PKG-FAULT-02");
    test.setTimeout(600_000);
    let run: Run | undefined;
    try {
      run = await startRun(testInfo, "PKG-FAULT-02");
      const { win, out, evidence, fixture } = run;
      const target = join(out, "fault-02-target.sdresearch");
      const sentinel = Buffer.from("M08-FAULT-02-SENTINEL");
      writeFileSync(target, sentinel);
      const targetBefore = { size: statSync(target).size, sha256: sha256Bytes(readFileSync(target)) };
      const historyBefore = await historyRows(win);
      expect(historyBefore, "fresh session has no export history").toEqual([]);

      chmodSync(target, 0o444);
      // Prove the lock blocks the shell's replace-rename before relying on it.
      const probe = join(out, "fault-02-probe.tmp");
      writeFileSync(probe, "probe");
      let lockError: { code?: string; message: string } | undefined;
      try {
        renameSync(probe, target);
      } catch (error) {
        lockError = { code: (error as NodeJS.ErrnoException).code, message: error instanceof Error ? error.message : String(error) };
      } finally {
        rmSync(probe, { force: true });
      }
      expect(lockError, "Windows read-only target must refuse replacement").toBeTruthy();
      expect(lockError, "Windows read-only rename error").toBeTruthy();
      expect(["EPERM", "EACCES"], "Windows read-only rename error code").toContain(lockError?.code);
      expect(readFileSync(target)).toEqual(sentinel);
      expect({ size: statSync(target).size, sha256: sha256Bytes(readFileSync(target)) }).toEqual(targetBefore);
      await stubSaveDialog(run.client.app, target);
      const dialog = await openExportDialog(win, M08_SESSION_TITLE);
      const start = await selectCompleteExport(dialog);
      await start.click();
      await expect(win.locator(".research-toast-text").filter({ hasText: "保存证据包失败" }).first()).toBeVisible({ timeout: 240_000 });
      await expect(win.locator(".modal-panel.research-package-dialog")).toHaveCount(0, { timeout: 20_000 });
      const failedDialog = await openExportDialog(win, M08_SESSION_TITLE);
      const failedRow = failedDialog.locator(".research-package-saved-row").first();
      await expect(failedRow.locator(".is-error")).toContainText("保存证据包失败");
      await expect(failedRow.locator(".research-package-raw")).toHaveCount(0);
      const retry = failedRow.getByRole("button", { name: "重新保存", exact: true });
      await expect(retry).toBeVisible();
      await win.screenshot({ path: join(evidence.dir, "save-failed.png") }).catch(() => undefined);
      await waitUntil(() => partFiles(out).length === 0, "locked save must delete its .part file", 30_000, 100);
      expect(readFileSync(target)).toEqual(sentinel);
      expect({ size: statSync(target).size, sha256: sha256Bytes(readFileSync(target)) }).toEqual(targetBefore);
      expect(await historyRows(win), "failed save must not enter history").toEqual(historyBefore);
      await assertSourceUnchanged(run);
      evidence.stage("save-locked", {
        lockError,
        targetBefore,
        historyAfterFailure: await historyRows(win),
        partFiles: partFiles(out),
        out: readdirSync(out).sort(),
      });

      chmodSync(target, 0o666);
      accessSync(target, constants.W_OK);
      await retry.click();
      await expect(win.locator(".research-toast-text").filter({ hasText: "证据包已保存" }).first()).toBeVisible({ timeout: 240_000 });
      const recovered = assertGzipArchive(target);
      const rows = await waitForHistory(win, 1, 60_000);
      assertHistoryMatchesFile(rows[0], target, fixture.projectId, fixture.sessionId, recovered.size);
      expect(partFiles(out), "retry must not leave a .part file").toEqual([]);
      await assertSourceUnchanged(run);
      await win.screenshot({ path: join(evidence.dir, "save-recovered.png") }).catch(() => undefined);
      evidence.stage("recovered", {
        target,
        recovered,
        history: rows,
        out: readdirSync(out).sort(),
        partFiles: partFiles(out),
      });
      evidence.save();
    } finally {
      await stopRun(run);
    }
  });

});
