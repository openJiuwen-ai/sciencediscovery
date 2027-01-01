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

import { expect, test } from "@playwright/test";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname } from "node:path";

import {
  ensureFullAccessPermission,
  ensureModelSelectedInWindow,
  launchPackagedClient,
  type PackagedClientHandle,
} from "../support.ts";
import { scriptedModel, type ScriptedModel } from "../../../test/helpers/scripted-model.ts";
import {
  attachEvidence,
  cleanupProjectAndModel,
  createProject,
  createProjectAndSession,
  disableAutomaticReview,
  extractPackage,
  importPackageRaw,
  importPackageThroughUi,
  inspectPackage,
  listProjectSessions,
  openExportDialog,
  readExportTask,
  readPackagePreview,
  readSession,
  recordEnvironment,
  registerModel,
  reloadAndOpenSession,
  requirePackagedEnvironment,
  screenshot,
  selectExportLevel,
  sendPromptAndWaitRun,
  sha256File,
  startContinuationRaw,
  startConversationBranchRaw,
  startExportThroughApi,
  uploadWorkspaceFile,
  waitContinuationReady,
  waitExportTerminal,
  waitForConversationSettled,
  waitForSnapshotReadOnly,
  writeEvidence,
  type ExportTask,
  type SessionRecord,
} from "./support.ts";

const tags = ["@category:e2e", "@tier:l5", "@os:windows", "@arch:amd64", "@model:mock", "@sandbox:none"];

interface RecordedExchange {
  method: string;
  path: string;
  body?: unknown;
  status?: number;
  responseBody?: unknown;
}

function messageList(session: SessionRecord): Array<Record<string, any>> {
  return Array.isArray(session.messages) ? session.messages as Array<Record<string, any>> : [];
}

function workspacePaths(pkg: ReturnType<typeof extractPackage>): string[] {
  const sessions = Array.isArray(pkg.records.sessions) ? pkg.records.sessions as Array<Record<string, any>> : [];
  const workspace = Array.isArray(sessions[0]?.workspace) ? sessions[0].workspace as Array<Record<string, any>> : [];
  return workspace.map(file => String(file.path)).sort();
}

function pseudoRandomText(bytes: number, seed: string): string {
  const chunks: string[] = [];
  let total = 0;
  let counter = 0;
  while (total < bytes) {
    const chunk = createHash("sha256").update(`${seed}:${counter++}`).digest("hex");
    chunks.push(chunk);
    total += chunk.length;
  }
  return chunks.join("").slice(0, bytes);
}

/**
 * E2E-META
 * Purpose: Verify session export/import/continuation/branch race handling in the packaged Windows client.
 * Steps:
 *   1. Launch the packaged Windows client with isolated userData/data directories, register a local deterministic scripted model and create a project/session with automatic review disabled.
 *   2. Run two scripted turns, exercise a held stale preview response while the export file selection changes, and verify double-click/pending/old-revision export intent creates at most one task per intent and keeps each task bound to its own file selection.
 *   3. Export a complete package, double-click the import confirm, retry the same package after a lost response, and verify duplicate inspection checksum and duplicate import create no second snapshot.
 *   4. Double-click Continue chatting on the imported read-only snapshot, retry the same requestId, double-click branch creation on the source, retry the same requestId, and verify requestId correlation, exact branch prefix, independent continuation and unchanged read-only snapshot.
 * Environment: Packaged Windows Electron client (ScienceDiscovery.exe) with embedded HyperBot stack and a local deterministic scripted model; isolated temporary userData/data directories.
 * Type: real
 * LLM: Local deterministic scripted model behind the real HyperBot tool loop; no external model or API key.
 * WebSearch: none requested
 * PaperSources: none requested
 * MCP: Built-in HyperBot workspace/tool execution (write_file, declare_artifact).
 * OtherExternal: Local loopback model stub only.
 * Credentials: none
 * CostSideEffects: No billable model calls; temporary projects, model registration, userData and data directories are removed in finally.
 */
test("PKG-RACE-01 export, import, continuation and branch intents stay single-effect under double click, retry and stale responses", { tag: tags }, async ({}, info) => {
  const environment = requirePackagedEnvironment(info);
  const stamp = Date.now();
  const sourceProjectName = `PKG-RACE-01 source ${stamp}`;
  const sourceTitle = `PKG-RACE-01 来源会话 ${stamp}`;
  const importProjectName = `PKG-RACE-01 import ${stamp}`;
  const firstPrompt = "写入报告并声明产物，完成第一轮。";
  const secondPrompt = "更新报告版本并补一句说明。";

  const mainSteps = [[
    { tool: "write_file", arguments: { path: "report.md", content: "# Report v1\n\nRace scenario first version.\n" } },
    { tool: "declare_artifact", arguments: { path: "report.md" } },
    { text: "第一轮完成：已写入并声明 report.md。" },
  ], [
    { tool: "write_file", arguments: { path: "report.md", content: "# Report v2\n\nRace scenario second version.\n" } },
    { tool: "declare_artifact", arguments: { path: "report.md", force_new_version: true } },
    { text: "第二轮完成：report.md 已更新到第二版。" },
  ]];

  let stub: ScriptedModel | undefined;
  let client: PackagedClientHandle | undefined;
  let sourceProject: { id: string; name: string; firstSession: { id: string } } | undefined;
  let importProject: { id: string; name: string; firstSession: { id: string } } | undefined;
  let modelId: string | undefined;
  let modelName = "";

  try {
    stub = await scriptedModel(mainSteps, [], { captureContext: true });
    client = await launchPackagedClient({ windowsL5: info, windowSize: { width: 1440, height: 960 }, skipWizard: true });
    const win = client.window;
    await win.waitForURL(url => url.origin === client!.apiOrigin, { timeout: 90_000 });
    await win.evaluate(() => {
      localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN");
      localStorage.setItem("sciencediscovery-desktop:guide", "1");
    });
    await win.reload({ waitUntil: "domcontentloaded" });
    await recordEnvironment(info, client, environment, { layer: "W-d", model: "local deterministic scripted model" });

    modelName = `PKG-RACE-01 local ${stamp}`;
    const model = await registerModel(client, { apiToken: stub.apiToken, baseUrl: stub.baseUrl, model: stub.model, name: modelName });
    modelId = model.id;

    const created = await createProjectAndSession(client, { projectName: sourceProjectName, sessionTitle: sourceTitle, modelId });
    sourceProject = created.project;
    const sourceId = created.session.id;
    const reviewerSettings = await disableAutomaticReview(client, sourceId);
    writeEvidence(info, "reviewer-settings.json", reviewerSettings);
    await reloadAndOpenSession(win, sourceProjectName, sourceTitle, sourceId);
    await ensureModelSelectedInWindow(win, modelId);
    await ensureFullAccessPermission(win);

    await uploadWorkspaceFile(client, sourceId, "side-notes.md", "# Side notes\n\nUploaded attachment for PKG-RACE-01.\n");
    await uploadWorkspaceFile(client, sourceId, "extra.md", "# Extra\n\nA second uploaded workspace file.\n");
    await uploadWorkspaceFile(client, sourceId, "big.md", pseudoRandomText(2_400_000, `pkg-race-01-${stamp}`));

    const firstRun = await sendPromptAndWaitRun(client, win, sourceId, firstPrompt);
    expect(firstRun.status, "first scripted run must complete").toBe("completed");
    const secondRun = await sendPromptAndWaitRun(client, win, sourceId, secondPrompt);
    expect(secondRun.status, "second scripted run must complete").toBe("completed");
    await expect.poll(async () => messageList(await readSession(client!, sourceId)).length, {
      timeout: 30_000,
      message: "source session should contain two user turns and two assistant replies",
    }).toBe(4);
    const sourceBefore = await readSession(client, sourceId);
    const sourceMessagesBefore = messageList(sourceBefore);
    expect(sourceMessagesBefore.length).toBe(4);

    // ---------------------------------------------------------------------
    // API trail and page request/response trail used as race evidence.
    // ---------------------------------------------------------------------
    const exchanges: RecordedExchange[] = [];
    const byRequest = new Map<unknown, RecordedExchange>();
    win.on("request", request => {
      if (!request.url().startsWith(client!.apiOrigin)) return;
      const url = new URL(request.url());
      if (!url.pathname.startsWith("/api/")) return;
      let body: unknown;
      try { body = request.postDataJSON(); } catch { body = undefined; }
      const entry: RecordedExchange = { method: request.method(), path: `${url.pathname}${url.search}`, body };
      exchanges.push(entry);
      byRequest.set(request, entry);
    });
    win.on("response", response => {
      const entry = byRequest.get(response.request());
      if (!entry) return;
      entry.status = response.status();
      const contentType = response.headers()["content-type"] ?? "";
      if (contentType.includes("application/json")) {
        void response.json().then(json => { entry.responseBody = json; }).catch(() => undefined);
      }
    });

    const sourceBeforeProjectSessions = await listProjectSessions(client, sourceProject.id);
    expect(sourceBeforeProjectSessions.map(session => session.id)).toEqual([sourceId]);

    // ---------------------------------------------------------------------
    // 1. Stale preview response must not authorize the newer selection.
    // ---------------------------------------------------------------------
    await openExportDialog(win);
    await selectExportLevel(win, "complete");
    const dialog = win.getByRole("dialog", { name: /^(导出会话|Export conversation)$/u });
    const fileInput = (path: string) => dialog.locator(".research-file-grid label").filter({ hasText: path }).locator("input[type=checkbox]");
    await expect(fileInput("report.md")).toBeVisible({ timeout: 30_000 });
    // Clear every selected file, then build S1 = [report.md].
    await dialog.locator(".research-select-all input").uncheck();
    await expect(fileInput("report.md")).not.toBeChecked();
    let releaseStalePreview!: () => void;
    const stalePreviewGate = new Promise<void>(resolve => { releaseStalePreview = resolve; });
    const heldPreviewUrls: string[] = [];
    const previewRoute = async (route: any) => {
      const url = new URL(route.request().url());
      const paths = url.searchParams.getAll("filePath").sort();
      if (url.pathname.endsWith("/research-package/preview")
        && url.searchParams.get("customFiles") === "1"
        && paths.length === 1 && paths[0] === "report.md") {
        heldPreviewUrls.push(url.toString());
        await Promise.race([stalePreviewGate, new Promise<void>(resolve => setTimeout(resolve, 15_000))]);
      }
      await route.continue();
    };
    await win.route("**/research-package/preview?*", previewRoute);
    await fileInput("report.md").check();
    await expect.poll(() => heldPreviewUrls.length, { timeout: 15_000, message: "the S1 preview request should be held" }).toBe(1);
    // Move to S2 before S1 answers: [report.md, side-notes.md].
    await fileInput("side-notes.md").check();
    const startButton = dialog.getByRole("button", { name: /^(开始导出|Start export)$/u });
    await expect(startButton).toBeEnabled({ timeout: 30_000 });
    releaseStalePreview();
    await win.waitForTimeout(750);
    await expect(startButton, "stale S1 preview must not disable or re-authorize S2").toBeEnabled();
    await win.unroute("**/research-package/preview?*", previewRoute);
    writeEvidence(info, "export/stale-preview.json", { heldPreviewUrls, activeSelection: ["report.md", "side-notes.md"] });

    // ---------------------------------------------------------------------
    // 2. Fill the serial export queue, then start export A through a single
    //    click. A stays queued/running while the file selection changes.
    // ---------------------------------------------------------------------
    const previewForBlocker = await readPackagePreview(client, sourceProject.id, sourceId, "complete", ["big.md"]);
    const blockers: ExportTask[] = [];
    for (let index = 0; index < 6; index += 1) {
      const started = await startExportThroughApi(client, sourceProject.id, {
        sessionId: sourceId,
        level: "complete",
        revision: String(previewForBlocker.revision),
        filePaths: ["big.md"],
      });
      expect(started.status, `blocker ${index} should be accepted: ${started.text}`).toBe(202);
      blockers.push(started.json as ExportTask);
    }
    const exportAPath = info.outputPath("exports", "race-a.sdresearch");
    const exportBPath = info.outputPath("exports", "race-b.sdresearch");
    mkdirSync(dirname(exportAPath), { recursive: true });
    // Queued exports complete one after the other; hand each terminal download
    // its own Save As target so the second stub cannot overwrite the first.
    await client.app.evaluate(async ({ dialog }, paths) => {
      let next = 0;
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: paths[Math.min(next++, paths.length - 1)] });
    }, [exportAPath, exportBPath]);
    const beforeA = exchanges.filter(entry => entry.method === "POST" && entry.path.endsWith("/research-package/exports")).length;
    await startButton.click();
    await expect.poll(() => exchanges.filter(entry => entry.method === "POST" && entry.path.endsWith("/research-package/exports")).length, {
      timeout: 20_000,
      message: "clicking Start export should send exactly one export POST",
    }).toBe(beforeA + 1);
    await expect(dialog).toBeHidden({ timeout: 30_000 });
    const exportAPost = exchanges.filter(entry => entry.method === "POST" && entry.path.endsWith("/research-package/exports"))[beforeA]!;
    const exportATaskId = String((exportAPost.responseBody as { id?: string } | undefined)?.id ?? "");
    expect(exportATaskId, "export A response should carry the task id").toBeTruthy();
    // The task must still be active behind the blockers when we change selection.
    const activeA = await readExportTask(client, sourceProject.id, exportATaskId);
    expect(["queued", "running"], "export A should still be active while the selection is changed").toContain(activeA.status);
    const activeARequest = exportAPost.body as Record<string, any>;
    expect([...(activeARequest.filePaths ?? [])].sort(), "export A POST must carry its own S2 selection").toEqual(["report.md", "side-notes.md"]);

    await openExportDialog(win);
    await selectExportLevel(win, "complete");
    await expect(fileInput("report.md")).toBeVisible({ timeout: 30_000 });
    await dialog.locator(".research-select-all input").uncheck();
    await expect(fileInput("report.md")).not.toBeChecked();
    await fileInput("report.md").check();
    await expect(fileInput("report.md")).toBeChecked();
    await expect(dialog.getByRole("button", { name: /^(开始导出|Start export)$/u })).toBeEnabled({ timeout: 30_000 });
    const afterSelectionChange = await readExportTask(client, sourceProject.id, exportATaskId);
    expect(afterSelectionChange.status, "changing the dialog selection must not cancel or restart export A").toMatch(/^(queued|running|completed)$/u);
    const postsAfterSelectionChange = exchanges.filter(entry => entry.method === "POST" && entry.path.endsWith("/research-package/exports")).length;
    expect(postsAfterSelectionChange, "changing the dialog selection must not start another export task").toBe(beforeA + 1);

    const beforeB = exchanges.filter(entry => entry.method === "POST" && entry.path.endsWith("/research-package/exports")).length;
    const startB = dialog.getByRole("button", { name: /^(开始导出|Start export)$/u });
    await startB.click();
    await expect.poll(() => exchanges.filter(entry => entry.method === "POST" && entry.path.endsWith("/research-package/exports")).length, {
      timeout: 20_000,
      message: "starting export B should send exactly one export POST",
    }).toBe(beforeB + 1);
    await expect(dialog).toBeHidden({ timeout: 30_000 });
    const exportBPost = exchanges.filter(entry => entry.method === "POST" && entry.path.endsWith("/research-package/exports"))[beforeB]!;
    expect((exportBPost.body as Record<string, any>).filePaths?.slice().sort(), "export B POST must carry the new selection").toEqual(["report.md"]);
    const exportBTaskId = String((exportBPost.responseBody as { id?: string } | undefined)?.id ?? "");
    expect(exportBTaskId).toBeTruthy();
    const exportATask = await waitExportTerminal(client, sourceProject.id, exportATaskId);
    const exportBTask = await waitExportTerminal(client, sourceProject.id, exportBTaskId);
    expect(exportATask.status, `export A failed: ${exportATask.error ?? ""}`).toBe("completed");
    expect(exportBTask.status, `export B failed: ${exportBTask.error ?? ""}`).toBe("completed");
    await expect.poll(() => existsSync(exportAPath) && existsSync(exportBPath), { timeout: 120_000, message: "both saved packages should land on disk" }).toBe(true);
    const packageA = extractPackage(exportAPath);
    const packageB = extractPackage(exportBPath);
    expect(workspacePaths(packageA), "export A package keeps the selection it started with").toEqual(["report.md", "side-notes.md"]);
    expect(workspacePaths(packageB), "export B package reflects the changed selection").toEqual(["report.md"]);
    writeEvidence(info, "export/tasks.json", {
      exportATask,
      exportBTask,
      blockers: await Promise.all(blockers.map(async task => ({ id: task.id, terminal: await readExportTask(client!, sourceProject!.id, task.id) }))),
      exportAPackageFiles: workspacePaths(packageA),
      exportBPackageFiles: workspacePaths(packageB),
      exportAPost: exportAPost.body,
      exportBPost: exportBPost.body,
    });

    // ---------------------------------------------------------------------
    // 3. Old preview revision must not authorize an export after content moved.
    // ---------------------------------------------------------------------
    const oldPreview = await readPackagePreview(client, sourceProject.id, sourceId, "complete");
    const oldRevision = String(oldPreview.revision);
    await uploadWorkspaceFile(client, sourceId, "late.md", "# Late file\n\nAdded after the preview was computed.\n");
    const staleExport = await startExportThroughApi(client, sourceProject.id, {
      sessionId: sourceId,
      level: "complete",
      revision: oldRevision,
    });
    expect(staleExport.status, "the stale revision request is accepted only as a task that must fail its revision check").toBe(202);
    const staleTask = await waitExportTerminal(client, sourceProject.id, String((staleExport.json as ExportTask).id));
    expect(staleTask.status, "old preview revision must invalidate the export").toBe("failed");
    expect(String(staleTask.error), "stale export reports the revision invalidation").toContain("会话内容已更新");
    const freshPreview = await readPackagePreview(client, sourceProject.id, sourceId, "complete");
    expect(String(freshPreview.revision), "content change must produce a new preview revision").not.toBe(oldRevision);
    const freshExport = await startExportThroughApi(client, sourceProject.id, {
      sessionId: sourceId,
      level: "complete",
      revision: String(freshPreview.revision),
    });
    expect(freshExport.status).toBe(202);
    const freshTask = await waitExportTerminal(client, sourceProject.id, String((freshExport.json as ExportTask).id));
    expect(freshTask.status, `fresh revision export failed: ${freshTask.error ?? ""}`).toBe("completed");
    writeEvidence(info, "export/revision-invalidation.json", { oldRevision, staleTask, freshPreviewRevision: freshPreview.revision, freshTask, lateFile: "late.md" });

    // ---------------------------------------------------------------------
    // 4. Import: double-click confirms one import; retry with the consumed
    //    inspection checksum is refused; retry the same package dedupes.
    // ---------------------------------------------------------------------
    importProject = await createProject(client, importProjectName);
    const importProjectId = importProject.id;
    const importBaselineSessionId = importProject.firstSession.id;
    expect((await listProjectSessions(client, importProjectId)).length, "import project starts with its empty session").toBe(1);
    await win.reload({ waitUntil: "domcontentloaded" });
    await expect(win.locator("button.side-import-button"), "sidebar import entry loads after refresh").toBeAttached({ timeout: 60_000 });

    const beforeImport = exchanges.length;
    // The UI import dialog is opened by the helper; install a one-shot request
    // recorder for the confirm click by watching the exchange list around it.
    const importResult = await importPackageThroughUi(client, win, importProjectId, exportAPath, { doubleClick: true });
    expect(importResult.status, `UI import failed: ${JSON.stringify(importResult.receipt)}`).toBe(201);
    const importPosts = exchanges.slice(beforeImport).filter(entry => entry.method === "POST" && entry.path.includes("/research-package/import"));
    expect(importPosts.length, "a double-clicked import confirm must send exactly one import POST").toBe(1);
    const inspectionChecksum = new URL(`http://local${importPosts[0]!.path}`).searchParams.get("inspectionChecksum") ?? "";
    expect(inspectionChecksum, "the UI import should carry the inspection checksum").toBeTruthy();
    expect(importResult.receipt.importedSessionIds, "first import returns one imported session").toHaveLength(1);
    const importedSessionId = String(importResult.receipt.importedSessionIds[0]);
    await expect(win.locator("main[data-session-id]"), "UI opens the imported snapshot").toHaveAttribute("data-session-id", importedSessionId, { timeout: 30_000 });
    await waitForSnapshotReadOnly(win);
    const importSessionsAfterFirst = await listProjectSessions(client, importProjectId);
    expect(importSessionsAfterFirst.length, "import project has baseline + imported snapshot").toBe(2);
    expect(importSessionsAfterFirst.filter(session => session.researchSnapshot?.role === "imported_snapshot").length).toBe(1);
    const importedSnapshotBefore = await readSession(client, importedSessionId);
    expect(importedSnapshotBefore.researchSnapshot?.role).toBe("imported_snapshot");
    expect(messageList(importedSnapshotBefore).length).toBe(4);
    await screenshot(info, win, "screenshots/imported-readonly.png");
    await attachEvidence(info, "imported-readonly", "screenshots/imported-readonly.png", "image/png");

    const parsedPackageA = extractPackage(exportAPath);
    // Reuse the checksum consumed by the UI import: with an empty body the
    // server refuses it, and a fresh inspect is needed before reusing it again.
    const consumedRetry = await importPackageRaw(client, importProjectId, undefined, parsedPackageA, inspectionChecksum);
    expect(consumedRetry.status, "a consumed inspection checksum must be refused").toBe(409);
    expect(consumedRetry.text.toLowerCase()).toContain("expired");
    const inspectA = await inspectPackage(client, importProjectId, parsedPackageA);
    // A lost-response retry of the same package re-uploads it and dedupes to the existing snapshot.
    const duplicateImport = await importPackageRaw(client, importProjectId, undefined, parsedPackageA);
    expect(duplicateImport.status, `duplicate import failed: ${duplicateImport.text}`).toBe(201);
    expect(duplicateImport.json.alreadyImported, "same package import must report alreadyImported").toBe(true);
    expect(duplicateImport.json.importedSessionIds, "dup retry points back to the existing imported session").toEqual([importedSessionId]);
    const importSessionsAfterRetry = await listProjectSessions(client, importProjectId);
    expect(importSessionsAfterRetry.length, "duplicate import must not add a second copy or session").toBe(2);
    expect(importSessionsAfterRetry.filter(session => session.researchSnapshot?.role === "imported_snapshot").length).toBe(1);
    const importedSnapshotAfterRetry = await readSession(client, importedSessionId);
    expect(messageList(importedSnapshotAfterRetry).map(message => message.content)).toEqual(messageList(importedSnapshotBefore).map(message => message.content));
    writeEvidence(info, "import/race.json", {
      importResultReceipt: importResult.receipt,
      uiImportPosts: importPosts.length,
      inspectionChecksum,
      consumedRetry: { status: consumedRetry.status, text: consumedRetry.text },
      freshInspection: { packageChecksum: inspectA.packageChecksum, valid: inspectA.valid },
      duplicateImport: { status: duplicateImport.status, receipt: duplicateImport.json },
      sessionsAfterFirst: importSessionsAfterFirst.map(session => ({ id: session.id, role: session.researchSnapshot?.role })),
      sessionsAfterRetry: importSessionsAfterRetry.map(session => ({ id: session.id, role: session.researchSnapshot?.role })),
      importedSessionId,
    });

    // ---------------------------------------------------------------------
    // 5. Continue chatting: double-click, lost-response retry with the same
    //    requestId, then a new initiation with a new requestId.
    // ---------------------------------------------------------------------
    const importedMessagesBeforeContinue = messageList(importedSnapshotBefore);
    const snapshotBeforeContinue = JSON.stringify(importedSnapshotBefore.researchSnapshot);
    const continueButton = win.locator(".research-package-resume").getByRole("button", { name: /^(继续聊天|Continue chatting)$/u });
    await expect(continueButton).toBeVisible({ timeout: 20_000 });
    const continuePostsBefore = exchanges.filter(entry => entry.method === "POST" && entry.path.endsWith("/research-continuations")).length;
    await continueButton.dblclick();
    await expect.poll(() => exchanges.filter(entry => entry.method === "POST" && entry.path.endsWith("/research-continuations")).length, {
      timeout: 30_000,
      message: "double-clicking Continue chatting should send exactly one continuation POST",
    }).toBe(continuePostsBefore + 1);
    await win.waitForTimeout(500);
    const continuePosts = exchanges.filter(entry => entry.method === "POST" && entry.path.endsWith("/research-continuations")).slice(continuePostsBefore);
    expect(continuePosts.length, "double-clicking Continue chatting must not start two operations").toBe(1);
    const continueRequestId = String((continuePosts[0]!.body as { requestId?: string }).requestId ?? "");
    expect(continueRequestId, "continuation POST carries a requestId").toBeTruthy();
    const continueOperationId = String((continuePosts[0]!.responseBody as { id?: string } | undefined)?.id ?? "");
    expect(continueOperationId).toBeTruthy();
    const continueOperation = await waitContinuationReady(client, importedSessionId, continueOperationId);
    const continuedSessionId = String(continueOperation.entrySessionId);
    expect(continuedSessionId).not.toBe(importedSessionId);
    await expect(win.locator("main[data-session-id]"), "UI opens the continuation entry session").toHaveAttribute("data-session-id", continuedSessionId, { timeout: 30_000 });
    const sessionsAfterContinue = await listProjectSessions(client, importProjectId);
    expect(sessionsAfterContinue.length, "one continuation adds exactly one session").toBe(3);
    expect(sessionsAfterContinue.filter(session => session.id === continuedSessionId).length).toBe(1);

    const continueRetry = await startContinuationRaw(client, importedSessionId, continueRequestId);
    expect(continueRetry.status, "retrying the same requestId must be accepted idempotently").toBe(202);
    expect(continueRetry.json.id, "same requestId maps to the same operation id").toBe(continueOperationId);
    const continueRetryReady = await waitContinuationReady(client, importedSessionId, String(continueRetry.json.id));
    expect(continueRetryReady.entrySessionId, "same requestId maps to the same entry session").toBe(continuedSessionId);
    const sessionsAfterContinueRetry = await listProjectSessions(client, importProjectId);
    expect(sessionsAfterContinueRetry.length, "retrying continuation must not add a second session").toBe(3);

    const freshContinueRequestId = `race-cont-new-${stamp}-${Math.random().toString(16).slice(2)}`;
    const freshContinue = await startContinuationRaw(client, importedSessionId, freshContinueRequestId);
    expect(freshContinue.status).toBe(202);
    expect(freshContinue.json.id, "a new requestId is distinguishable from the retry").not.toBe(continueOperationId);
    const freshContinueReady = await waitContinuationReady(client, importedSessionId, String(freshContinue.json.id));
    const secondContinuedSessionId = String(freshContinueReady.entrySessionId);
    expect(secondContinuedSessionId, "a new initiation creates a distinct session").not.toBe(continuedSessionId);
    const sessionsAfterFreshContinue = await listProjectSessions(client, importProjectId);
    expect(sessionsAfterFreshContinue.length, "each distinct initiation creates one independent entry session").toBe(4);
    const importedSnapshotAfterContinue = await readSession(client, importedSessionId);
    expect(importedSnapshotAfterContinue.researchSnapshot?.role, "continuation leaves the imported snapshot read-only").toBe("imported_snapshot");
    expect(JSON.stringify(importedSnapshotAfterContinue.researchSnapshot), "continuation leaves snapshot metadata unchanged").toBe(snapshotBeforeContinue);
    expect(messageList(importedSnapshotAfterContinue).map(message => message.content), "continuation leaves imported messages unchanged").toEqual(
      importedMessagesBeforeContinue.map(message => message.content),
    );
    writeEvidence(info, "continuation/race.json", {
      uiRequestId: continueRequestId,
      operationId: continueOperationId,
      entrySessionId: continuedSessionId,
      retry: { status: continueRetry.status, operation: continueRetry.json, ready: continueRetryReady },
      fresh: { requestId: freshContinueRequestId, status: freshContinue.status, operation: freshContinue.json, ready: freshContinueReady },
      sessionsAfterContinue: sessionsAfterContinue.map(session => ({ id: session.id, role: session.researchSnapshot?.role })),
      sessionsAfterFreshContinue: sessionsAfterFreshContinue.map(session => ({ id: session.id, role: session.researchSnapshot?.role })),
      importedSnapshotAfter: importedSnapshotAfterContinue.researchSnapshot,
    });

    // ---------------------------------------------------------------------
    // 6. Branch: double-click, exact anchor prefix, retry same requestId and
    //    a new requestId producing a distinct branch.
    // ---------------------------------------------------------------------
    await reloadAndOpenSession(win, sourceProjectName, sourceTitle, sourceId);
    await ensureModelSelectedInWindow(win, modelId);
    await waitForConversationSettled(win);
    await expect(win.getByRole("button", { name: "回复菜单" })).toHaveCount(2, { timeout: 20_000 });
    const anchorIndex = sourceMessagesBefore.findIndex(message => message.role === "assistant");
    expect(anchorIndex, "source has a completed assistant anchor").toBeGreaterThanOrEqual(0);
    const anchor = sourceMessagesBefore[anchorIndex]!;
    const anchorAssistantOrdinal = sourceMessagesBefore
      .slice(0, anchorIndex + 1)
      .filter(message => message.role === "assistant").length - 1;
    await win.getByRole("button", { name: "回复菜单" }).nth(anchorAssistantOrdinal).click();
    await win.getByRole("menuitem", { name: "创建新分支聊天" }).click();
    const branchDialog = win.getByRole("dialog");
    await expect(branchDialog).toBeVisible({ timeout: 20_000 });
    const branchPostsBefore = exchanges.filter(entry => entry.method === "POST" && entry.path.endsWith("/conversation-branches")).length;
    await branchDialog.getByRole("button", { name: "创建新分支聊天", exact: true }).dblclick();
    await expect.poll(() => exchanges.filter(entry => entry.method === "POST" && entry.path.endsWith("/conversation-branches")).length, {
      timeout: 30_000,
      message: "double-clicking branch creation should send exactly one branch POST",
    }).toBe(branchPostsBefore + 1);
    await win.waitForTimeout(500);
    const branchPosts = exchanges.filter(entry => entry.method === "POST" && entry.path.endsWith("/conversation-branches")).slice(branchPostsBefore);
    expect(branchPosts.length, "double-clicking branch creation must not submit two branch intents").toBe(1);
    const branchRequest = branchPosts[0]!.body as { requestId?: string; messageId?: string };
    const branchRequestId = String(branchRequest.requestId ?? "");
    const branchMessageId = String(branchRequest.messageId ?? anchor.id);
    expect(branchRequestId, "branch POST carries a requestId").toBeTruthy();
    expect(branchMessageId, "branch POST carries the anchor message id").toBe(anchor.id);
    const branchOperationId = String((branchPosts[0]!.responseBody as { id?: string } | undefined)?.id ?? "");
    expect(branchOperationId).toBeTruthy();
    const branchOperation = await waitContinuationReady(client, sourceId, branchOperationId);
    const branchId = String(branchOperation.entrySessionId);
    await expect(win.locator("main[data-session-id]"), "UI opens the branch session").toHaveAttribute("data-session-id", branchId, { timeout: 30_000 });
    const branchSession = await readSession(client, branchId);
    const branchMessages = messageList(branchSession);
    expect(branchMessages.map(message => message.content), "branch is an exact prefix of the source up to the anchor").toEqual(
      sourceMessagesBefore.slice(0, anchorIndex + 1).map(message => message.content),
    );
    expect(branchMessages.length, "branch contains exactly the anchored prefix").toBe(anchorIndex + 1);
    expect((branchSession.conversationBranch as Record<string, any> | undefined)?.sourceMessageId, "branch records the anchor id").toBe(anchor.id);
    const sourceAfterBranch = await readSession(client, sourceId);
    expect(messageList(sourceAfterBranch).map(message => message.content), "branching leaves the source unchanged").toEqual(
      sourceMessagesBefore.map(message => message.content),
    );
    const sessionsAfterFirstBranch = await listProjectSessions(client, sourceProject.id);
    expect(sessionsAfterFirstBranch.map(session => session.id).sort()).toEqual([branchId, sourceId].sort());

    const branchRetryResult = await startConversationBranchRaw(client, sourceId, anchor.id, branchRequestId);
    expect(branchRetryResult.status, "retrying the branch requestId is idempotent").toBe(202);
    expect(branchRetryResult.json.id, "same branch requestId maps to the same operation id").toBe(branchOperationId);
    const branchRetryReady = await waitContinuationReady(client, sourceId, String(branchRetryResult.json.id));
    expect(branchRetryReady.entrySessionId, "same branch requestId returns the same branch").toBe(branchId);
    const sessionsAfterBranchRetry = await listProjectSessions(client, sourceProject.id);
    expect(sessionsAfterBranchRetry.length, "retrying the branch requestId must not create a second branch").toBe(2);

    const freshBranchRequestId = `race-branch-new-${stamp}-${Math.random().toString(16).slice(2)}`;
    const freshBranch = await startConversationBranchRaw(client, sourceId, anchor.id, freshBranchRequestId);
    expect(freshBranch.status).toBe(202);
    expect(freshBranch.json.id, "a new branch requestId is distinct").not.toBe(branchOperationId);
    const freshBranchReady = await waitContinuationReady(client, sourceId, String(freshBranch.json.id));
    const secondBranchId = String(freshBranchReady.entrySessionId);
    expect(secondBranchId, "a new branch initiation creates a distinct branch").not.toBe(branchId);
    const secondBranchSession = await readSession(client, secondBranchId);
    expect(messageList(secondBranchSession).map(message => message.content), "the second branch is also an exact anchor prefix").toEqual(
      sourceMessagesBefore.slice(0, anchorIndex + 1).map(message => message.content),
    );
    const sessionsAfterFreshBranch = await listProjectSessions(client, sourceProject.id);
    expect(sessionsAfterFreshBranch.length, "a distinct branch initiation adds exactly one branch").toBe(3);
    const sourceAfterAllBranches = await readSession(client, sourceId);
    expect(messageList(sourceAfterAllBranches).map(message => message.content), "source stays unchanged after both branches").toEqual(
      sourceMessagesBefore.map(message => message.content),
    );
    writeEvidence(info, "branch/race.json", {
      anchorMessageId: anchor.id,
      anchorIndex,
      uiRequestId: branchRequestId,
      operationId: branchOperationId,
      branchId,
      branchMessages: branchMessages.map(message => ({ id: message.id, role: message.role, content: message.content })),
      retry: { status: branchRetryResult.status, operation: branchRetryResult.json, ready: branchRetryReady },
      fresh: { requestId: freshBranchRequestId, status: freshBranch.status, operation: freshBranch.json, ready: freshBranchReady },
      sessionsAfterFirstBranch: sessionsAfterFirstBranch.map(session => ({ id: session.id, role: session.researchSnapshot?.role })),
      sessionsAfterFreshBranch: sessionsAfterFreshBranch.map(session => ({ id: session.id, role: session.researchSnapshot?.role })),
      sourceUnchanged: true,
    });

    await screenshot(info, win, "screenshots/branch-open.png");
    await attachEvidence(info, "branch-open", "screenshots/branch-open.png", "image/png");
    writeEvidence(info, "api/exchanges.json", exchanges.map(entry => ({
      method: entry.method,
      path: entry.path,
      body: entry.body,
      status: entry.status,
      responseBody: entry.responseBody,
    })));
    writeEvidence(info, "summary.json", {
      status: "passed",
      layer: "W-d",
      sourceProjectId: sourceProject.id,
      sourceSessionId: sourceId,
      importProjectId,
      importBaselineSessionId,
      importedSessionId,
      continuedSessionId,
      secondContinuedSessionId,
      branchId,
      secondBranchId,
      anchorMessageId: anchor.id,
      anchorIndex,
      exportAPath,
      exportBSha256: sha256File(exportBPath),
      exportASha256: sha256File(exportAPath),
      modelId,
      modelName,
      heldPreviewUrls,
      uiImportPostCount: importPosts.length,
      continuationUiPostCount: continuePosts.length,
      branchUiPostCount: branchPosts.length,
      sourceMessages: sourceMessagesBefore.length,
      branchMessages: branchMessages.length,
    });
    expect(readFileSync(exportAPath).byteLength).toBeGreaterThan(0);
  } finally {
    await stub?.stop().catch(() => undefined);
    if (client) {
      await cleanupProjectAndModel(client, importProject?.id, undefined);
      await cleanupProjectAndModel(client, sourceProject?.id, modelId);
      await client.close().catch(() => undefined);
      client.cleanup();
    }
  }
});
