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
  exportPackageThroughUi,
  extractPackage,
  importPackageThroughUi,
  inspectPackage,
  listProjectSessions,
  openSessionThroughSidebar,
  readArtifactContent,
  readArtifactVersions,
  readArtifacts,
  readPackagePreview,
  readSession,
  recordEnvironment,
  registerModel,
  reloadAndOpenSession,
  requirePackagedEnvironment,
  screenshot,
  sendPromptAndWaitRun,
  uploadWorkspaceFile,
  waitContinuationReady,
  waitForConversationSettled,
  waitForSnapshotReadOnly,
  writeEvidence,
  type ArtifactRecord,
  type SessionRecord,
} from "./support.ts";

const tags = ["@category:e2e", "@tier:l5", "@os:windows", "@arch:amd64", "@model:mock", "@sandbox:none"];

function messageList(session: SessionRecord): Array<Record<string, any>> {
  return Array.isArray(session.messages) ? session.messages as Array<Record<string, any>> : [];
}

function artifactVersions(pkg: ReturnType<typeof extractPackage>): Array<Record<string, any>> {
  const artifacts = Array.isArray(pkg.records.artifacts) ? pkg.records.artifacts as Array<Record<string, any>> : [];
  return artifacts.flatMap(artifact => Array.isArray(artifact.versions) ? artifact.versions as Array<Record<string, any>> : []);
}

function workspacePaths(pkg: ReturnType<typeof extractPackage>): string[] {
  const sessions = Array.isArray(pkg.records.sessions) ? pkg.records.sessions as Array<Record<string, any>> : [];
  const workspace = Array.isArray(sessions[0]?.workspace) ? sessions[0].workspace as Array<Record<string, any>> : [];
  return workspace.map(file => String(file.path)).sort();
}

function artifactNamed(pkg: ReturnType<typeof extractPackage>, name: string): Record<string, any> | undefined {
  const artifacts = Array.isArray(pkg.records.artifacts) ? pkg.records.artifacts as Array<Record<string, any>> : [];
  return artifacts.find(artifact => artifact.name === name);
}

function expectPreviewMatchesPackage(
  pkg: ReturnType<typeof extractPackage>,
  preview: Record<string, any>,
  label: string,
): void {
  expect(preview.exportProfile, `${label}: preview export profile must equal manifest export profile`).toEqual(pkg.manifest.exportProfile);
  expect(pkg.manifest.omissions, `${label}: manifest omissions must equal preview omissions`).toEqual(preview.omissions);
  expect(pkg.manifest.exportProfile?.level, `${label}: export level`).toBe(preview.exportProfile?.level);
  expect(pkg.records.exportProfile, `${label}: records export profile must match manifest`).toEqual(pkg.manifest.exportProfile);
  const included = preview.exportProfile.included as Record<string, number>;
  const sessions = Array.isArray(pkg.records.sessions) ? pkg.records.sessions as Array<Record<string, any>> : [];
  const messages = Array.isArray(sessions[0]?.messages) ? sessions[0].messages as unknown[] : [];
  const versions = artifactVersions(pkg);
  const workspace = workspacePaths(pkg);
  expect(included.sessions, `${label}: preview sessions count`).toBe(sessions.length);
  expect(included.messages, `${label}: preview messages count`).toBe(messages.length);
  expect(included.artifacts, `${label}: preview artifacts count`).toBe((pkg.records.artifacts as unknown[] | undefined)?.length ?? 0);
  expect(included.artifactVersions, `${label}: preview artifactVersions count`).toBe(versions.length);
  expect(included.workspaceFiles, `${label}: preview workspaceFiles count`).toBe(workspace.length);
  const selected = (preview.files as Array<{ path: string; selected: boolean }>)
    .filter(file => file.selected).map(file => file.path).sort();
  expect(selected, `${label}: selected workspace files must equal records workspace`).toEqual(workspace);
  expect(versions.length, `${label}: package must have artifact versions`).toBeGreaterThan(0);
  expect(pkg.inventory.some(entry => entry.kind === "records" && entry.path === "records.json"), `${label}: records member`).toBe(true);
  expect(pkg.inventory.some(entry => entry.kind === "readme" && entry.path === "README.md"), `${label}: readme member`).toBe(true);
  for (const entry of pkg.inventory) {
    const file = pkg.files.get(String(entry.path));
    expect(file, `${label}: package member ${String(entry.path)}`).toBeTruthy();
    expect(file!.byteLength, `${label}: size of ${String(entry.path)}`).toBe(entry.sizeBytes);
  }
}

/**
 * E2E-META
 * Purpose: Verify packaged Windows necessary/complete export, read-only import, conversation branching and reload with a local deterministic scripted model through the real HyperBot tool loop.
 * Steps:
 *   1. Launch the packaged Windows client with isolated userData/data directories, register a local deterministic scripted model and create a project/session with automatic review disabled.
 *   2. Run two scripted turns that declare report.md twice plus source-notes.md through a subagent, and verify the source transcript stays at exactly four messages.
 *   3. Inspect necessary and complete previews, export both packages through the UI, import the complete package into a new project and verify the read-only snapshot, messages, artifact versions and workspace files.
 *   4. Branch from the source's first assistant reply, return to the source, reload and verify the source, branch and imported snapshot state without hidden copies.
 * Environment: Packaged Windows Electron client (ScienceDiscovery.exe) with embedded HyperBot stack and a local deterministic scripted model; isolated temporary userData/data directories.
 * Type: real
 * LLM: Local deterministic scripted model behind the real HyperBot tool loop; no external model or API key.
 * WebSearch: none requested
 * PaperSources: none requested
 * MCP: Built-in HyperBot workspace/tool execution (task, write_file, declare_artifact).
 * OtherExternal: Local loopback model stub only.
 * Credentials: none
 * CostSideEffects: No billable model calls; temporary projects, model registration, userData and data directories are removed in finally.
 */
test("PKG-POS-02 packaged export, inspect, import, branch and reload journey", { tag: tags }, async ({}, info) => {
  const environment = requirePackagedEnvironment(info);
  const stamp = Date.now();
  const sourceProjectName = `PKG-POS-02 source ${stamp}`;
  const sourceTitle = `PKG-POS-02 来源会话 ${stamp}`;
  const importProjectName = `PKG-POS-02 import ${stamp}`;
  const sourcePrompt = "综合来源笔记写出第一版报告，随后修订为第二版并声明产物；同时委派一个子任务整理来源笔记。";
  const followUpPrompt = "保留两版报告，补一句后续说明。";

  const mainSteps = [[
    {
      tool: "task",
      arguments: {
        description: "整理来源笔记",
        subagent_type: "general-purpose",
        prompt: "写入并声明 source-notes.md，记录本例的合成来源。",
        max_turns: 8,
        timeout_seconds: 120,
      },
    },
    { tool: "write_file", arguments: { path: "report.md", content: "# Report v1\n\nFirst synthesized version from source notes.\n" } },
    { tool: "declare_artifact", arguments: { path: "report.md" } },
    { tool: "write_file", arguments: { path: "report.md", content: "# Report v2\n\nSecond synthesized version from source notes.\n" } },
    { tool: "declare_artifact", arguments: { path: "report.md", force_new_version: true } },
    { text: "第一轮完成：已整理来源笔记，并声明 report.md 的两版产物。" },
  ], [
    { text: "第二轮补充：两版报告保留，来源笔记与附件均在会话工作区。" },
  ]];

  const subagentSteps = [[
    { tool: "write_file", arguments: { path: "source-notes.md", content: "# Source notes\n\nChild task gathered deterministic source notes.\n" } },
    { tool: "declare_artifact", arguments: { path: "source-notes.md" } },
    { text: "子任务完成，已写入并声明 source-notes.md。" },
  ]];

  let stub: ScriptedModel | undefined;
  let client: PackagedClientHandle | undefined;
  let sourceProject: { id: string; name: string; firstSession: { id: string } } | undefined;
  let importProject: { id: string; name: string; firstSession: { id: string } } | undefined;
  let modelId: string | undefined;
  let modelName = "";

  try {
    stub = await scriptedModel(mainSteps, subagentSteps, { captureContext: true });
    client = await launchPackagedClient({ windowsL5: info, windowSize: { width: 1440, height: 960 }, skipWizard: true });
    const win = client.window;
    await win.waitForURL(url => url.origin === client!.apiOrigin, { timeout: 90_000 });
    await win.evaluate(() => {
      localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN");
      localStorage.setItem("sciencediscovery-desktop:guide", "1");
    });
    await win.reload({ waitUntil: "domcontentloaded" });
    await recordEnvironment(info, client, environment, { layer: "W-d", model: "local deterministic scripted model" });

    modelName = `PKG-POS-02 local ${stamp}`;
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

    await uploadWorkspaceFile(client, sourceId, "side-notes.md", "# Side notes\n\nUploaded attachment for PKG-POS-02.\n");

    const firstRun = await sendPromptAndWaitRun(client, win, sourceId, sourcePrompt);
    expect(firstRun.status, "first scripted run must complete").toBe("completed");
    await expect.poll(async () => (await readArtifacts(client!, sourceId)).filter(a => a.name === "report.md").length, {
      timeout: 30_000,
      message: "report.md artifact should be declared",
    }).toBe(1);
    const artifactsAfterFirst = await readArtifacts(client, sourceId);
    expect(artifactsAfterFirst.map(artifact => artifact.name)).toEqual(expect.arrayContaining(["report.md", "source-notes.md"]));
    const reportArtifact = artifactsAfterFirst.find(artifact => artifact.name === "report.md") as ArtifactRecord;
    await expect.poll(async () => (await readArtifactVersions(client!, sourceId, reportArtifact.id)).length, {
      timeout: 30_000,
      message: "report.md should have two declared versions",
    }).toBe(2);
    const reportVersions = await readArtifactVersions(client, sourceId, reportArtifact.id);
    expect(reportVersions.map(version => version.version).sort()).toEqual([1, 2]);
    const reportV1 = await readArtifactContent(client, sourceId, String(reportVersions.find(v => v.version === 1)!.id));
    const reportV2 = await readArtifactContent(client, sourceId, String(reportVersions.find(v => v.version === 2)!.id));
    expect(reportV1).toContain("Report v1");
    expect(reportV2).toContain("Report v2");
    const notesArtifact = artifactsAfterFirst.find(artifact => artifact.name === "source-notes.md") as ArtifactRecord;
    expect(notesArtifact, "subagent-declared source-notes.md must be present").toBeTruthy();
    expect(stub.calls.some(call => call.route === "subagent" && call.tool === "write_file"), "subagent write_file should execute").toBe(true);
    expect(stub.calls.some(call => call.route === "main" && call.tool === "write_file"), "main write_file should execute").toBe(true);
    expect(stub.calls.some(call => call.route === "main" && call.tool === "task"), "main run should delegate a task").toBe(true);
    expect(stub.calls.every(call => call.offeredTools?.includes("write_file")), "write_file is offered in every model request").toBe(true);
    writeEvidence(info, "model/calls.json", stub.calls.map(call => ({
      route: call.route,
      turn: call.turn,
      step: call.step,
      tool: call.tool ?? "text",
      offeredTools: call.offeredTools,
    })));

    const followUpRun = await sendPromptAndWaitRun(client, win, sourceId, followUpPrompt);
    expect(followUpRun.status, "second scripted run must complete").toBe("completed");
    await expect.poll(async () => messageList(await readSession(client!, sourceId)).length, {
      timeout: 30_000,
      message: "source session should contain two user turns and two assistant replies",
    }).toBe(4);
    const sourceBefore = await readSession(client, sourceId);
    expect(messageList(sourceBefore).length).toBe(4);

    const necessaryPreview = await readPackagePreview(client, sourceProject.id, sourceId, "necessary");
    const completePreview = await readPackagePreview(client, sourceProject.id, sourceId, "complete");
    writeEvidence(info, "previews/necessary.json", necessaryPreview);
    writeEvidence(info, "previews/complete.json", completePreview);
    expect(necessaryPreview.exportProfile.level).toBe("necessary");
    expect(completePreview.exportProfile.level).toBe("complete");
    expect(necessaryPreview.exportProfile.omitted.artifactVersions, "necessary omits the older report version").toBe(1);
    expect(completePreview.exportProfile.omitted.artifactVersions, "complete keeps every artifact version").toBe(0);
    expect(necessaryPreview.exportProfile.included.messages).toBe(4);
    expect(completePreview.exportProfile.included.messages).toBe(4);

    const necessaryPath = info.outputPath("exports", "necessary.sdresearch");
    const completePath = info.outputPath("exports", "complete.sdresearch");
    await exportPackageThroughUi(info, win, client, "necessary", necessaryPath);
    await exportPackageThroughUi(info, win, client, "complete", completePath);

    const necessary = extractPackage(necessaryPath);
    const complete = extractPackage(completePath);
    const necessaryInspect = await inspectPackage(client, sourceProject.id, necessary);
    const completeInspect = await inspectPackage(client, sourceProject.id, complete);
    writeEvidence(info, "packages/necessary-inspect.json", necessaryInspect);
    writeEvidence(info, "packages/complete-inspect.json", completeInspect);
    expectPreviewMatchesPackage(necessary, necessaryPreview, "necessary");
    expectPreviewMatchesPackage(complete, completePreview, "complete");

    expect(necessary.manifest.exportProfile.omitted.artifactVersions).toBe(1);
    expect(complete.manifest.exportProfile.omitted.artifactVersions).toBe(0);
    const necessaryReport = artifactNamed(necessary, "report.md");
    const completeReport = artifactNamed(complete, "report.md");
    expect(necessaryReport, "necessary package carries report.md").toBeTruthy();
    expect(completeReport, "complete package carries report.md").toBeTruthy();
    expect((necessaryReport!.versions as Array<Record<string, any>>).map(v => v.version), "necessary keeps only the newest report version").toEqual([2]);
    expect((completeReport!.versions as Array<Record<string, any>>).map(v => v.version), "complete keeps both report versions").toEqual([1, 2]);
    expect(workspacePaths(necessary)).toEqual(workspacePaths(complete));
    expect(workspacePaths(complete)).toEqual(expect.arrayContaining(["side-notes.md"]));
    expect(artifactNamed(complete, "source-notes.md"), "complete package carries the subagent artifact").toBeTruthy();
    expect(artifactNamed(necessary, "source-notes.md"), "necessary package carries the current subagent artifact").toBeTruthy();
    expect(complete.checksum).not.toBe(necessary.checksum);

    importProject = await createProject(client, importProjectName);
    const importProjectId = importProject.id;
    const importProjectSessionId = importProject.firstSession.id;
    expect((await listProjectSessions(client, importProjectId)).length, "import project starts with its empty session").toBe(1);
    await win.reload({ waitUntil: "domcontentloaded" });
    await expect(win.locator("button.side-import-button"), "sidebar import entry loads after refresh").toBeAttached({ timeout: 60_000 });
    const imported = await importPackageThroughUi(client, win, importProjectId, completePath);
    expect(imported.status, `UI import failed: ${JSON.stringify(imported.receipt)}`).toBe(201);
    expect(imported.receipt.importedSessionIds, "UI import returns one imported session").toHaveLength(1);
    expect(imported.receipt.exportProfile?.level, "UI import reports the complete export level").toBe("complete");
    expect(imported.receipt.continuationAvailable, "complete import can continue research").toBe(true);
    const importedSessionId = String(imported.receipt.importedSessionIds[0]);
    await expect(win.locator("main[data-session-id]"), "UI opens the imported snapshot").toHaveAttribute("data-session-id", importedSessionId, { timeout: 30_000 });
    await waitForSnapshotReadOnly(win);
    await screenshot(info, win, "screenshots/imported-readonly.png");
    await attachEvidence(info, "imported-readonly", "screenshots/imported-readonly.png", "image/png");

    const importedSnapshot = await readSession(client, importedSessionId);
    expect(importedSnapshot.researchSnapshot?.role, "import creates an imported snapshot").toBe("imported_snapshot");
    expect(importedSnapshot.researchSnapshot?.state, "imported snapshot is ready").toBe("ready");
    expect(importedSnapshot.researchSnapshot?.exportLevel, "imported snapshot records complete level").toBe("complete");
    expect(messageList(importedSnapshot).length, "imported snapshot carries all messages").toBe(4);
    const importedArtifacts = await readArtifacts(client, importedSessionId);
    const importedReport = importedArtifacts.find(artifact => artifact.name === "report.md");
    expect(importedReport, "imported snapshot carries report.md").toBeTruthy();
    const importedVersions = await readArtifactVersions(client, importedSessionId, importedReport!.id);
    expect(importedVersions.map(v => v.version).sort(), "imported report keeps both versions").toEqual([1, 2]);
    const importedContents = await Promise.all(importedVersions.map(v => readArtifactContent(client!, importedSessionId, String(v.id))));
    expect(importedContents.some(content => content.includes("Report v1"))).toBe(true);
    expect(importedContents.some(content => content.includes("Report v2"))).toBe(true);
    expect(importedArtifacts.map(artifact => artifact.name)).toEqual(expect.arrayContaining(["source-notes.md"]));
    const importSessions = await listProjectSessions(client, importProjectId);
    expect(importSessions.length, "import project has exactly baseline + imported session").toBe(2);
    expect(importSessions.filter(session => session.researchSnapshot?.role === "imported_snapshot").length, "no hidden imported copies").toBe(1);
    expect(importSessions.map(session => session.id)).toEqual(expect.arrayContaining([importProjectSessionId, importedSessionId]));
    writeEvidence(info, "import/session.json", importedSnapshot);
    writeEvidence(info, "import/sessions.json", importSessions);
    writeEvidence(info, "import/receipt.json", imported.receipt);

    // Branching is done from the original writable source, not from the read-only
    // imported snapshot (the server rejects that with HTTP 409 by design).
    await reloadAndOpenSession(win, sourceProjectName, sourceTitle, sourceId);
    await ensureModelSelectedInWindow(win, modelId);
    await expect(win.getByText("第一轮完成：已整理来源笔记，并声明 report.md 的两版产物。")).toBeVisible({ timeout: 20_000 });
    await expect(win.getByText("第二轮补充：两版报告保留，来源笔记与附件均在会话工作区。")).toBeVisible({ timeout: 20_000 });
    await expect(win.getByRole("button", { name: "回复菜单" })).toHaveCount(2, { timeout: 20_000 });
    await waitForConversationSettled(win);
    await screenshot(info, win, "screenshots/source-before-branch.png");

    await win.getByRole("button", { name: "回复菜单" }).first().click();
    await win.getByRole("menuitem", { name: "创建新分支聊天" }).click();
    const branchDialog = win.getByRole("dialog");
    await expect(branchDialog).toBeVisible({ timeout: 20_000 });
    const branchResponsePromise = win.waitForResponse(response =>
      response.request().method() === "POST"
      && new URL(response.url()).pathname === `/api/sessions/${sourceId}/conversation-branches`,
    { timeout: 60_000 });
    await branchDialog.getByRole("button", { name: "创建新分支聊天", exact: true }).click();
    const branchResponse = await branchResponsePromise;
    expect(branchResponse.status(), "conversation branch should be accepted").toBe(202);
    const branchOperation = await branchResponse.json() as { id: string };
    const branchOp = await waitContinuationReady(client, sourceId, branchOperation.id);
    const branchId = String(branchOp.entrySessionId);
    await expect(win.locator("main[data-session-id]"), "UI opens the new branch").toHaveAttribute("data-session-id", branchId, { timeout: 30_000 });

    const sourceMessages = messageList(sourceBefore);
    const anchor = sourceMessages.find(message => message.role === "assistant");
    expect(anchor, "source has an assistant reply anchor").toBeTruthy();
    const anchorIndex = sourceMessages.findIndex(message => message.id === anchor!.id);
    expect(anchorIndex, "first assistant reply is the second message").toBe(1);
    const branch = await readSession(client, branchId);
    const branchMessages = messageList(branch);
    expect(branchMessages.length, "branch keeps only the anchor and earlier messages").toBe(anchorIndex + 1);
    expect(branchMessages.map(message => message.content), "branch copies the anchored prefix").toEqual(
      sourceMessages.slice(0, anchorIndex + 1).map(message => message.content),
    );
    expect(branchMessages.at(-1)?.content, "branch includes the first turn answer").toContain("第一轮完成");
    expect(branchMessages[1]?.id, "branch remaps the anchored message id").not.toBe(anchor!.id);
    expect((branch.conversationBranch as Record<string, any> | undefined)?.sourceSessionId, "branch points at the source session").toBe(sourceId);
    expect((branch.conversationBranch as Record<string, any> | undefined)?.sourceMessageId, "branch points at the original anchor id").toBe(anchor!.id);
    expect((branch.conversationBranch as Record<string, any> | undefined)?.inheritedMessageId, "branch records the inherited message id").toBe(branchMessages.at(-1)?.id);
    expect(branch.researchSnapshot?.role, "branch snapshot is a writable research copy").toBe("research_copy");
    expect(branch.researchSnapshot?.state, "branch snapshot is ready").toBe("ready");
    const sourceAfterBranch = await readSession(client, sourceId);
    expect(messageList(sourceAfterBranch).length, "branching leaves the source messages unchanged").toBe(4);
    expect(messageList(sourceAfterBranch).map(message => message.content)).toEqual(sourceMessages.map(message => message.content));
    const sourceArtifactsAfterBranch = await readArtifacts(client, sourceId);
    const sourceReportAfterBranch = sourceArtifactsAfterBranch.find(artifact => artifact.name === "report.md");
    expect(sourceReportAfterBranch, "branching leaves source artifacts intact").toBeTruthy();
    expect((await readArtifactVersions(client, sourceId, sourceReportAfterBranch!.id)).length, "source report keeps both versions").toBe(2);
    await screenshot(info, win, "screenshots/branch-open.png");
    await attachEvidence(info, "branch-open", "screenshots/branch-open.png", "image/png");
    writeEvidence(info, "branch/session.json", branch);

    const returnButton = win.locator(".research-package-source").getByRole("button", { name: "返回来源会话" });
    await expect(returnButton).toBeVisible({ timeout: 20_000 });
    await returnButton.click();
    await expect(win.locator("main[data-session-id]"), "return button navigates to the source").toHaveAttribute("data-session-id", sourceId, { timeout: 30_000 });
    await expect(win.locator("#composer-textarea"), "returned source remains writable").toBeEditable({ timeout: 20_000 });
    await win.reload({ waitUntil: "domcontentloaded" });
    await expect(win.locator("main[data-session-id]"), "a session is restored after reload").toBeVisible({ timeout: 30_000 });
    const resumedSessionId = await win.locator("main[data-session-id]").getAttribute("data-session-id");
    expect([sourceId, branchId], "reload restores one of the two sessions").toContain(resumedSessionId);
    await openSessionThroughSidebar(win, sourceProjectName, sourceTitle, sourceId);
    await expect(win.locator("main[data-session-id]"), "source opens from the sidebar after reload").toHaveAttribute("data-session-id", sourceId, { timeout: 30_000 });
    await expect(win.locator("#composer-textarea"), "source composer remains available after reload").toBeEditable({ timeout: 20_000 });
    const sourceAfterReload = await readSession(client, sourceId);
    expect(messageList(sourceAfterReload).length, "source messages survive return and reload").toBe(4);
    expect(messageList(sourceAfterReload).map(message => message.content)).toEqual(sourceMessages.map(message => message.content));
    const sourceReportAfterReload = (await readArtifacts(client, sourceId)).find(artifact => artifact.name === "report.md");
    expect(sourceReportAfterReload, "source artifact survives return and reload").toBeTruthy();
    expect((await readArtifactVersions(client, sourceId, sourceReportAfterReload!.id)).length, "source versions survive return and reload").toBe(2);
    const sourceSessions = await listProjectSessions(client, sourceProject.id);
    expect(sourceSessions.length, "source project has exactly source + branch, no hidden duplicates").toBe(2);
    expect(sourceSessions.map(session => session.id)).toEqual(expect.arrayContaining([sourceId, branchId]));
    expect(sourceSessions.filter(session => session.researchSnapshot?.role === "research_copy").length, "one branch copy").toBe(1);
    expect(sourceSessions.filter(session => session.researchSnapshot?.role === "imported_snapshot").length, "source project has no imported copy").toBe(0);
    const importedAfter = await readSession(client, importedSessionId);
    expect(importedAfter.researchSnapshot?.role, "imported snapshot remains unchanged").toBe("imported_snapshot");
    expect(messageList(importedAfter).length, "imported snapshot keeps all messages").toBe(4);
    await screenshot(info, win, "screenshots/source-after-return.png");
    await attachEvidence(info, "source-after-return", "screenshots/source-after-return.png", "image/png");
    writeEvidence(info, "branch/source-after-reload.json", sourceAfterReload);
    writeEvidence(info, "branch/source-sessions.json", sourceSessions);
    writeEvidence(info, "summary.json", {
      status: "passed",
      layer: "W-d",
      sourceProjectId: sourceProject.id,
      sourceSessionId: sourceId,
      importedProjectId: importProjectId,
      importedSessionId,
      branchSessionId: branchId,
      modelId,
      modelName,
      sourceMessages: messageList(sourceAfterReload).length,
      branchMessages: branchMessages.length,
      necessaryOmittedArtifactVersions: necessary.manifest.exportProfile.omitted.artifactVersions,
      completeOmittedArtifactVersions: complete.manifest.exportProfile.omitted.artifactVersions,
      necessarySha256: necessary.checksum,
      completeSha256: complete.checksum,
    });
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
