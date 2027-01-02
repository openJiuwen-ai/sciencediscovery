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

import { rmSync } from "node:fs";

import { expect, test } from "@playwright/test";

import {
  ensureFullAccessPermission,
  type PackagedClientHandle,
} from "../support.ts";
import { prepareElectronRealSession } from "../packaged-windows-real.ts";
import {
  apiFetch,
  attachEvidence,
  cleanupProjectAndModel,
  createProject,
  createProjectAndSession,
  ensureModelSelectedInWindow,
  exportPackageThroughUi,
  extractPackage,
  importPackageThroughUi,
  inspectPackage,
  listProjectSessions,
  openSessionThroughSidebar,
  patchSession,
  readArtifactContent,
  readArtifactVersions,
  readArtifacts,
  readPackagePreview,
  readSession,
  readTrajectory,
  recordEnvironment,
  reloadAndOpenSession,
  requirePackagedEnvironment,
  screenshot,
  sendPromptAndWaitRun,
  uploadWorkspaceFile,
  waitContinuationReady,
  waitForSnapshotReadOnly,
  writeEvidence,
  type SessionRecord,
} from "./support.ts";

const tags = ["@real", "@category:e2e", "@tier:l5", "@os:windows", "@arch:amd64", "@model:real", "@sandbox:none"];

function messageList(session: SessionRecord): Array<Record<string, any>> {
  return Array.isArray(session.messages) ? session.messages as Array<Record<string, any>> : [];
}

/** User prompts and assistant replies, excluding internal reviewer checkpoint cards. */
function conversationMessages(session: SessionRecord): Array<Record<string, any>> {
  return messageList(session).filter(message => (message.kind ?? "message") === "message");
}

function reviewerCheckpointMessages(session: SessionRecord): Array<Record<string, any>> {
  return messageList(session).filter(message => message.kind === "reviewer_checkpoint");
}

interface ReviewerAuditTaskSummary {
  id: string;
  status: string;
  artifactVersionIds?: string[];
}

/**
 * Automatic Reviewer Specialist audits batch artifact versions behind a quiet
 * window and publish a reviewer_checkpoint asynchronously. Wait until every
 * audit task is terminal and the latest report version has been considered,
 * so the preview, export and source snapshots all observe the same transcript.
 */
async function waitForReviewerAuditTasksSettled(
  client: PackagedClientHandle,
  sessionId: string,
  latestArtifactVersionId: string,
): Promise<void> {
  await expect.poll(async () => {
    const response = await apiFetch(client, `/api/sessions/${encodeURIComponent(sessionId)}/reviewer-audit-tasks`);
    if (!response.ok) return `HTTP ${response.status}`;
    const tasks = await response.json() as ReviewerAuditTaskSummary[];
    if (!tasks.some(task => (task.artifactVersionIds ?? []).includes(latestArtifactVersionId))) {
      return "latest-artifact-audit-task-missing";
    }
    return tasks.filter(task => task.status === "queued" || task.status === "running").length;
  }, {
    timeout: 180_000,
    message: "automatic reviewer audits settle before export",
  }).toBe(0);
}

function packageArtifacts(pkg: ReturnType<typeof extractPackage>): Array<Record<string, any>> {
  return Array.isArray(pkg.records.artifacts) ? pkg.records.artifacts as Array<Record<string, any>> : [];
}

function packageVersions(pkg: ReturnType<typeof extractPackage>): Array<Record<string, any>> {
  return packageArtifacts(pkg).flatMap(artifact => Array.isArray(artifact.versions) ? artifact.versions as Array<Record<string, any>> : []);
}

function packageWorkspacePaths(pkg: ReturnType<typeof extractPackage>): string[] {
  const sessions = Array.isArray(pkg.records.sessions) ? pkg.records.sessions as Array<Record<string, any>> : [];
  const workspace = Array.isArray(sessions[0]?.workspace) ? sessions[0].workspace as Array<Record<string, any>> : [];
  return workspace.map(file => String(file.path)).sort();
}

function packageArtifactNamed(pkg: ReturnType<typeof extractPackage>, name: string): Record<string, any> | undefined {
  return packageArtifacts(pkg).find(artifact => artifact.name === name);
}

function packageVersionText(pkg: ReturnType<typeof extractPackage>, version: Record<string, any>): string {
  const content = version.content as { hash?: string; size?: number } | undefined;
  expect(content?.hash, "packaged artifact version records its object hash").toBeTruthy();
  const object = pkg.files.get(`objects/${String(content!.hash)}`);
  expect(object, "packaged artifact version carries its content object").toBeTruthy();
  expect(object!.byteLength, "packaged artifact version object matches its recorded size").toBe(content!.size);
  return object!.toString("utf8");
}

async function readWorkspaceText(client: PackagedClientHandle, sessionId: string, path: string): Promise<string> {
  const response = await apiFetch(client, `/api/sessions/${encodeURIComponent(sessionId)}/file?path=${encodeURIComponent(path)}`);
  const text = await response.text();
  expect(response.ok, `workspace file ${path} -> HTTP ${response.status}: ${text}`).toBe(true);
  return text;
}

function expectNecessaryPackageMatchesPreview(
  pkg: ReturnType<typeof extractPackage>,
  preview: Record<string, any>,
  sourceVersionCount: number,
  sourceWorkspaceCount: number,
  label: string,
): void {
  expect(preview.exportProfile.level, `${label}: preview level`).toBe("necessary");
  expect(pkg.manifest.exportProfile, `${label}: manifest profile equals preview profile`).toEqual(preview.exportProfile);
  expect(pkg.records.exportProfile, `${label}: records profile equals preview profile`).toEqual(preview.exportProfile);
  expect(pkg.manifest.omissions, `${label}: manifest omissions equal preview omissions`).toEqual(preview.omissions);
  expect(pkg.manifest.exportProfile.level, `${label}: manifest level`).toBe("necessary");
  const included = preview.exportProfile.included as Record<string, number>;
  const omitted = preview.exportProfile.omitted as Record<string, number>;
  const sessions = Array.isArray(pkg.records.sessions) ? pkg.records.sessions as Array<Record<string, any>> : [];
  const messages = Array.isArray(sessions[0]?.messages) ? sessions[0].messages as unknown[] : [];
  const versions = packageVersions(pkg);
  const workspace = packageWorkspacePaths(pkg);
  expect(included.sessions, `${label}: included sessions`).toBe(sessions.length);
  expect(included.messages, `${label}: included messages`).toBe(messages.length);
  expect(included.artifacts, `${label}: included artifacts`).toBe(packageArtifacts(pkg).length);
  expect(included.artifactVersions, `${label}: included artifact versions`).toBe(versions.length);
  expect(included.workspaceFiles, `${label}: included workspace files`).toBe(workspace.length);
  expect(included.artifactVersions + omitted.artifactVersions, `${label}: included plus omitted artifact versions equal source`).toBe(sourceVersionCount);
  expect(included.workspaceFiles + omitted.workspaceFiles, `${label}: included plus omitted workspace files equal source`).toBe(sourceWorkspaceCount);
  expect(omitted.artifactVersions, `${label}: omitted artifact versions equal source minus package`).toBe(sourceVersionCount - versions.length);
  expect(omitted.workspaceFiles, `${label}: omitted workspace files equal source minus package`).toBe(sourceWorkspaceCount - workspace.length);
  expect(omitted.runEvents, `${label}: necessary omits raw run events`).toBeGreaterThan(0);
  expect(omitted.trajectoryEvents, `${label}: necessary omits trajectory events`).toBeGreaterThan(0);
  expect(preview.exportProfile.omissions ?? preview.omissions, `${label}: omissions describe the necessary scope`).toEqual(expect.arrayContaining([
    expect.stringContaining("必要导出保留当前结果及依赖证据"),
  ]));
  const selected = (preview.files as Array<{ path: string; selected: boolean }>)
    .filter(file => file.selected).map(file => file.path).sort();
  expect(selected, `${label}: selected files equal packaged workspace`).toEqual(workspace);
  expect(pkg.inventory.some(entry => entry.path === "records.json" && entry.kind === "records"), `${label}: records inventory`).toBe(true);
  expect(pkg.inventory.some(entry => entry.path === "README.md" && entry.kind === "readme"), `${label}: readme inventory`).toBe(true);
  expect(pkg.manifest.exportProfile.capabilities?.historicalVersions, `${label}: necessary excludes historical versions`).toBe(false);
  expect(pkg.manifest.exportProfile.capabilities?.fullTrajectory, `${label}: UI necessary excludes full trajectory`).toBe(false);
  expect(pkg.manifest.exportProfile.capabilities?.fullMemoryGraph, `${label}: UI necessary excludes full memory graph`).toBe(false);
  expect(pkg.manifest.exportProfile.capabilities?.continuation, `${label}: necessary remains continuable`).toBe(true);
  for (const entry of pkg.inventory) {
    const file = pkg.files.get(String(entry.path));
    expect(file, `${label}: package member ${String(entry.path)}`).toBeTruthy();
    expect(file!.byteLength, `${label}: size of ${String(entry.path)}`).toBe(entry.sizeBytes);
  }
}

/**
 * E2E-META
 * Purpose: Verify packaged Windows necessary export, read-only import, writable continuation and reload with a live model through the embedded HyperBot tool loop.
 * Steps:
 *   1. Launch the packaged Windows client with isolated userData/data directories, register a live OpenAI-compatible model and create a project/session.
 *   2. Upload attachment-notes.md and run two live prompts that produce report.md versions plus subagent-declared source-notes.md, then wait for reviewer audit tasks to settle.
 *   3. Inspect the necessary preview, export the package through the UI, import it into a new project and verify the read-only snapshot, messages, artifacts and attachment.
 *   4. Continue from the imported snapshot into a writable entry, send a live follow-up, reload and reopen the entry and imported snapshot, verifying the source transcript and artifacts are unchanged without hidden copies.
 * Environment: Packaged Windows Electron client (ScienceDiscovery.exe) with embedded HyperBot stack and live OpenAI-compatible model; isolated temporary userData/data directories.
 * Type: real
 * LLM: Live OpenAI-compatible model configured by E2E_LLM_BASE_URL, E2E_LLM_MODEL, E2E_LLM_TOKEN.
 * WebSearch: none requested
 * PaperSources: none requested
 * MCP: Built-in HyperBot workspace/tool execution (task, write_file, declare_artifact).
 * OtherExternal: Configured live LLM endpoint.
 * Credentials: CI_ALLOW_REAL=1, E2E_LLM_BASE_URL, E2E_LLM_MODEL, E2E_LLM_TOKEN.
 * CostSideEffects: Billable live LLM calls; temporary projects, model registration, userData and data directories are removed in finally.
 */
test("PKG-POS-01 real-model necessary export, import, continuation and reload", { tag: tags }, async ({}, info) => {
  test.setTimeout(2_400_000);
  const environment = requirePackagedEnvironment(info);
  const stamp = Date.now();
  const sourceProjectName = `PKG-POS-01 source ${stamp}`;
  const sourceTitle = `PKG-POS-01 来源会话 ${stamp}`;
  const importProjectName = `PKG-POS-01 import ${stamp}`;
  const entryTitle = `PKG-POS-01 续聊 ${stamp}`;
  const firstPrompt = "请完成一个离线合成研究任务（不要联网）。先用 task 工具委派一个子任务，让子任务写入 source-notes.md 并声明为产物；然后基于工作区附件 attachment-notes.md 和子任务笔记写入 report.md 第一版，在正文开头标注 REPORT-V1，并调用 declare_artifact 声明 report.md。";
  const revisePrompt = "请把 report.md 修订为第二版：保留原有结构，补充一段“修订说明”，并在正文开头标注 REPORT-V2，然后重新声明 report.md 为新的产物版本，保留第一版历史版本。不要联网。";
  const continuePrompt = "请仅用一段文字回答：确认已恢复 report.md 第二版的内容与附件，并说明续聊会话可以独立读写。不要联网，不要创建新产物。";

  const { client, workRoot, modelProfileId } = await prepareElectronRealSession(info);
  const win = client.window;
  let sourceProject: { id: string; name: string; firstSession: { id: string } } | undefined;
  let importProject: { id: string; name: string; firstSession: { id: string } } | undefined;

  try {
    await recordEnvironment(info, client, environment, { layer: "W-l", modelProfileId, model: "live OpenAI-compatible model configured through first-run UI" });

    const created = await createProjectAndSession(client, { projectName: sourceProjectName, sessionTitle: sourceTitle, modelId: modelProfileId });
    sourceProject = created.project;
    const sourceId = created.session.id;
    await reloadAndOpenSession(win, sourceProjectName, sourceTitle, sourceId);
    await ensureModelSelectedInWindow(win, modelProfileId);
    await ensureFullAccessPermission(win);
    await uploadWorkspaceFile(client, sourceId, "attachment-notes.md", "# Attachment notes\n\nUploaded fixture attachment for PKG-POS-01.\n");

    const firstRun = await sendPromptAndWaitRun(client, win, sourceId, firstPrompt, 1_200_000);
    expect(firstRun.status, "real-model first run must complete").toBe("completed");
    await expect.poll(async () => (await readArtifacts(client, sourceId)).some(artifact => artifact.name === "report.md"), {
      timeout: 60_000,
      message: "real model should declare report.md",
    }).toBe(true);
    const reportArtifact = (await readArtifacts(client, sourceId)).find(artifact => artifact.name === "report.md")!;
    await expect.poll(async () => (await readArtifactVersions(client, sourceId, reportArtifact.id)).length, {
      timeout: 60_000,
      message: "real model should declare the first report version",
    }).toBeGreaterThanOrEqual(1);
    const firstReportVersions = await readArtifactVersions(client, sourceId, reportArtifact.id);
    const firstReportContent = await readArtifactContent(client, sourceId, String(firstReportVersions.at(-1)!.id));
    expect(firstReportContent.trim().length, "first report version should have content").toBeGreaterThan(0);

    const reviseRun = await sendPromptAndWaitRun(client, win, sourceId, revisePrompt, 1_200_000);
    expect(reviseRun.status, "real-model revision run must complete").toBe("completed");
    await expect.poll(async () => (await readArtifactVersions(client, sourceId, reportArtifact.id)).length, {
      timeout: 60_000,
      message: "real model should declare a second report version",
    }).toBeGreaterThanOrEqual(2);
    const reportVersions = await readArtifactVersions(client, sourceId, reportArtifact.id);
    expect(reportVersions.length, "two report versions are available").toBeGreaterThanOrEqual(2);
    const latestReportVersion = reportVersions.toSorted((a, b) => b.version - a.version)[0]!;
    const latestReportContent = await readArtifactContent(client, sourceId, String(latestReportVersion.id));
    expect(latestReportContent, "second report version matches the revision prompt").toContain("REPORT-V2");
    const sourceArtifacts = await readArtifacts(client, sourceId);
    const sourceVersionCount = (await Promise.all(sourceArtifacts.map(artifact => readArtifactVersions(client, sourceId, artifact.id))))
      .reduce((sum, versions) => sum + versions.length, 0);
    expect(sourceVersionCount, "source has multiple artifact versions").toBeGreaterThanOrEqual(2);
    await waitForReviewerAuditTasksSettled(client, sourceId, String(latestReportVersion.id));
    await expect.poll(async () => conversationMessages(await readSession(client, sourceId)).length, {
      timeout: 30_000,
      message: "source has two user turns and two assistant replies",
    }).toBe(4);
    await expect.poll(async () => reviewerCheckpointMessages(await readSession(client, sourceId))
      .filter(message => message.reviewerCheckpoint?.status === "running").length, {
      timeout: 60_000,
      message: "source reviewer checkpoints settle before export",
    }).toBe(0);
    const sourceBefore = await readSession(client, sourceId);
    const sourceConversation = conversationMessages(sourceBefore);
    expect(sourceConversation.map(message => message.role), "source has two user turns and two assistant replies")
      .toEqual(["user", "assistant", "user", "assistant"]);
    const sourceMessageCount = messageList(sourceBefore).length;
    const sourceMessageKinds = messageList(sourceBefore).reduce<Record<string, number>>((counts, message) => {
      const kind = String(message.kind ?? "message");
      counts[kind] = (counts[kind] ?? 0) + 1;
      return counts;
    }, {});
    expect(sourceMessageCount, "source carries the four conversation messages plus any reviewer checkpoints")
      .toBe(4 + reviewerCheckpointMessages(sourceBefore).length);
    writeEvidence(info, "diagnostics/source-messages.json", { kinds: sourceMessageKinds, messageCount: sourceMessageCount });
    const sourceWorkspaceBefore = (await readPackagePreview(client, sourceProject.id, sourceId, "necessary")).files as Array<Record<string, any>>;
    expect(sourceWorkspaceBefore.length, "source workspace has attachment and outputs").toBeGreaterThanOrEqual(2);
    const sourceWorkspaceCount = sourceWorkspaceBefore.length;

    const necessaryPreview = await readPackagePreview(client, sourceProject.id, sourceId, "necessary");
    writeEvidence(info, "previews/necessary.json", necessaryPreview);
    expect(necessaryPreview.exportProfile.omitted.runEvents, "necessary preview omits the raw run event stream").toBeGreaterThan(0);
    expect(necessaryPreview.exportProfile.omitted.trajectoryEvents, "necessary preview omits the full trajectory").toBeGreaterThan(0);
    expect(
      necessaryPreview.exportProfile.included.artifactVersions + necessaryPreview.exportProfile.omitted.artifactVersions,
      "necessary preview accounts for every source artifact version",
    ).toBe(sourceVersionCount);
    expect(
      necessaryPreview.exportProfile.included.workspaceFiles + necessaryPreview.exportProfile.omitted.workspaceFiles,
      "necessary preview accounts for every source workspace file",
    ).toBe(sourceWorkspaceCount);
    const necessaryPath = info.outputPath("exports", "necessary.sdresearch");
    await exportPackageThroughUi(info, win, client, "necessary", necessaryPath);
    const necessary = extractPackage(necessaryPath);
    const inspection = await inspectPackage(client, sourceProject.id, necessary);
    writeEvidence(info, "packages/necessary-inspect.json", inspection);
    writeEvidence(info, "packages/necessary-manifest.json", necessary.manifest);
    writeEvidence(info, "packages/necessary-profile.json", {
      checksum: necessary.checksum,
      sha256: necessary.checksum,
      sizeBytes: necessary.bytes.byteLength,
      exportProfile: necessary.manifest.exportProfile,
      omissions: necessary.manifest.omissions,
    });
    expectNecessaryPackageMatchesPreview(necessary, necessaryPreview, sourceVersionCount, sourceWorkspaceCount, "necessary");

    const necessaryReport = packageArtifactNamed(necessary, "report.md");
    expect(necessaryReport, "necessary package carries report.md").toBeTruthy();
    const necessaryReportVersions = necessaryReport!.versions as Array<Record<string, any>>;
    expect(necessaryReportVersions.length, "necessary package carries the current report version").toBeGreaterThanOrEqual(1);
    expect(
      necessaryReportVersions.some(version => packageVersionText(necessary, version).includes("REPORT-V2")),
      "necessary package carries the latest report version content",
    ).toBe(true);
    expect(packageWorkspacePaths(necessary), "necessary workspace includes the attachment").toEqual(expect.arrayContaining(["attachment-notes.md"]));
    await screenshot(info, win, "screenshots/source-after-necessary-export.png");

    importProject = await createProject(client, importProjectName);
    const importProjectId = importProject.id;
    const importProjectSessionId = importProject.firstSession.id;
    expect((await listProjectSessions(client, importProjectId)).length, "import project starts with its empty session").toBe(1);
    // The import dialog's destination list is the renderer's project list; the
    // project was just created through the API, so reload to make it selectable.
    await win.reload({ waitUntil: "domcontentloaded" });
    await expect(win.locator("button.side-import-button"), "sidebar import entry loads after refresh").toBeAttached({ timeout: 60_000 });
    const imported = await importPackageThroughUi(client, win, importProjectId, necessaryPath);
    expect(imported.status, `necessary UI import failed: ${JSON.stringify(imported.receipt)}`).toBe(201);
    expect(imported.receipt.importedSessionIds, "necessary UI import returns one imported session").toHaveLength(1);
    expect(imported.receipt.exportProfile?.level, "necessary UI import reports the necessary level").toBe("necessary");
    expect(imported.receipt.continuationAvailable, "necessary import remains continuable").toBe(true);
    const importedSessionId = String(imported.receipt.importedSessionIds[0]);
    await expect(win.locator("main[data-session-id]"), "UI opens the imported snapshot").toHaveAttribute("data-session-id", importedSessionId, { timeout: 30_000 });
    await waitForSnapshotReadOnly(win);
    await screenshot(info, win, "screenshots/imported-necessary-readonly.png");

    const importedBefore = await readSession(client, importedSessionId);
    const importedTitle = importedBefore.title;
    expect(importedBefore.researchSnapshot?.role, "necessary import creates an imported snapshot").toBe("imported_snapshot");
    expect(importedBefore.researchSnapshot?.state, "imported snapshot is ready").toBe("ready");
    expect(importedBefore.researchSnapshot?.exportLevel, "imported snapshot is necessary").toBe("necessary");
    expect(importedBefore.researchSnapshot?.historyLimited, "necessary snapshot is history limited").toBe(true);
    expect(messageList(importedBefore).length, "imported snapshot carries all source messages").toBe(sourceMessageCount);
    expect(conversationMessages(importedBefore).map(message => message.content), "imported snapshot carries the source conversation").toEqual(
      sourceConversation.map(message => message.content),
    );
    const importedArtifacts = await readArtifacts(client, importedSessionId);
    const importedReport = importedArtifacts.find(artifact => artifact.name === "report.md");
    expect(importedReport, "imported snapshot carries report.md").toBeTruthy();
    const importedReportVersions = await readArtifactVersions(client, importedSessionId, importedReport!.id);
    expect(importedReportVersions.length, "necessary import carries every packaged report version").toBe(necessaryReportVersions.length);
    const importedReportContents = await Promise.all(importedReportVersions.map(version => readArtifactContent(client, importedSessionId, String(version.id))));
    expect(importedReportContents.some(content => content.includes("REPORT-V2")), "imported report carries the second version").toBe(true);
    const importedArtifactVersions = await Promise.all(importedArtifacts.map(artifact => readArtifactVersions(client, importedSessionId, artifact.id)));
    expect(
      importedArtifactVersions.reduce((sum, versions) => sum + versions.length, 0),
      "imported snapshot carries every artifact version in the necessary package",
    ).toBe(necessaryPreview.exportProfile.included.artifactVersions);
    expect(importedArtifacts.map(artifact => artifact.name), "imported snapshot carries the subagent artifact").toEqual(expect.arrayContaining(["source-notes.md"]));
    expect(await readWorkspaceText(client, importedSessionId, "attachment-notes.md"), "imported workspace restores the attachment").toContain("Uploaded fixture attachment");
    const importSessionsBefore = await listProjectSessions(client, importProjectId);
    expect(importSessionsBefore.length, "import project has baseline plus imported snapshot before continuation").toBe(2);
    writeEvidence(info, "import/session.json", importedBefore);
    writeEvidence(info, "import/receipt.json", imported.receipt);
    writeEvidence(info, "import/sessions.json", importSessionsBefore);

    const continuationResponsePromise = win.waitForResponse(response =>
      response.request().method() === "POST"
      && /\/api\/sessions\/[^/]+\/research-continuations$/u.test(new URL(response.url()).pathname),
    { timeout: 60_000 });
    await win.locator(".research-package-resume").getByRole("button", { name: "继续聊天", exact: true }).click();
    const continuationResponse = await continuationResponsePromise;
    expect(continuationResponse.status(), "continue-chat should start a continuation operation").toBe(202);
    const continuationOperation = await continuationResponse.json() as { id: string };
    const continuation = await waitContinuationReady(client, importedSessionId, continuationOperation.id);
    const entrySessionId = String(continuation.entrySessionId);
    expect(entrySessionId, "continuation returns a distinct writable entry").not.toBe(importedSessionId);
    await expect(win.locator("main[data-session-id]"), "UI opens the continuation entry").toHaveAttribute("data-session-id", entrySessionId, { timeout: 30_000 });
    const entryBefore = await readSession(client, entrySessionId);
    writeEvidence(info, "continuation/operation.json", continuation);
    writeEvidence(info, "continuation/entry-before-patch.json", entryBefore);
    expect(entryBefore.researchSnapshot?.exportLevel, "entry carries the necessary export level").toBe("necessary");
    expect(entryBefore.researchSnapshot?.historyLimited, "entry remains history limited").toBe(true);
    expect(messageList(entryBefore).length, "entry restores the imported messages").toBe(sourceMessageCount);
    expect(conversationMessages(entryBefore).map(message => message.content), "entry restores the imported conversation").toEqual(
      sourceConversation.map(message => message.content),
    );
    expect(entryBefore.projectId, "continuation entry remains in the import project").toBe(importProjectId);

    const patchedEntry = await patchSession(client, entrySessionId, { modelId: modelProfileId, title: entryTitle });
    expect(patchedEntry.modelId, "entry model selection is set for the real follow-up").toBe(modelProfileId);
    await win.reload({ waitUntil: "domcontentloaded" });
    await expect(win.locator("main[data-session-id]")).toBeVisible({ timeout: 30_000 });
    await openSessionThroughSidebar(win, importProjectName, entryTitle, entrySessionId);
    await ensureModelSelectedInWindow(win, modelProfileId);
    await ensureFullAccessPermission(win);
    await screenshot(info, win, "screenshots/continuation-entry-ready.png");

    const continueRun = await sendPromptAndWaitRun(client, win, entrySessionId, continuePrompt, 600_000);
    expect(continueRun.status, "continuation real-model run must complete").toBe("completed");
    await expect.poll(async () => conversationMessages(await readSession(client, entrySessionId)).length, {
      timeout: 60_000,
      message: "continuation entry adds the follow-up user/assistant pair",
    }).toBe(6);
    const entryAfterRun = await readSession(client, entrySessionId);
    expect(entryAfterRun.modelId, "entry keeps its selected model").toBe(modelProfileId);
    const entryConversation = conversationMessages(entryAfterRun);
    expect(entryConversation.length, "entry restores the imported conversation and adds the follow-up pair").toBe(6);
    expect(messageList(entryAfterRun).length, "entry restores the full imported transcript").toBeGreaterThanOrEqual(6);
    expect(entryConversation.slice(0, sourceConversation.length).map(message => message.content), "entry preserves the imported context").toEqual(
      sourceConversation.map(message => message.content),
    );
    const entryReport = (await readArtifacts(client, entrySessionId)).find(artifact => artifact.name === "report.md");
    expect(entryReport, "entry carries report.md").toBeTruthy();
    const entryReportVersions = await readArtifactVersions(client, entrySessionId, entryReport!.id);
    expect(entryReportVersions.length, "entry carries every packaged report version").toBe(necessaryReportVersions.length);
    const entryReportContents = await Promise.all(entryReportVersions.map(version => readArtifactContent(client, entrySessionId, String(version.id))));
    expect(entryReportContents.some(content => content.includes("REPORT-V2")), "entry report carries the second version").toBe(true);
    expect(await readWorkspaceText(client, entrySessionId, "attachment-notes.md"), "entry restores the attachment bytes").toContain("Uploaded fixture attachment");
    const entryTrajectory = await readTrajectory(client, entrySessionId);
    const entryRuns = await apiFetch(client, `/api/sessions/${encodeURIComponent(entrySessionId)}/runs`);
    expect(entryRuns.ok).toBe(true);
    const runs = await entryRuns.json() as Array<Record<string, any>>;
    expect(runs.some(run => run.id === continueRun.id && run.status === "completed"), "real continuation run is persisted").toBe(true);
    expect(Array.isArray(entryTrajectory.entries) ? entryTrajectory.entries.length : 0, "real HyperBot trajectory has persisted entries").toBeGreaterThan(0);
    writeEvidence(info, "continuation/runs.json", runs);
    writeEvidence(info, "continuation/trajectory.json", entryTrajectory);
    writeEvidence(info, "continuation/entry-after-run.json", entryAfterRun);
    await screenshot(info, win, "screenshots/continuation-after-run.png");

    // Reload and reopen both the writable entry and the unchanged read-only snapshot.
    await win.reload({ waitUntil: "domcontentloaded" });
    await expect(win.locator("main[data-session-id]")).toBeVisible({ timeout: 30_000 });
    await openSessionThroughSidebar(win, importProjectName, entryTitle, entrySessionId);
    await ensureModelSelectedInWindow(win, modelProfileId);
    const entryAfterReload = await readSession(client, entrySessionId);
    expect(conversationMessages(entryAfterReload).length, "entry conversation survives reload").toBe(6);
    expect(messageList(entryAfterReload).length, "entry messages survive reload").toBeGreaterThanOrEqual(6);
    expect(entryAfterReload.modelId, "entry model setting survives reload").toBe(modelProfileId);
    expect(await readWorkspaceText(client, entrySessionId, "attachment-notes.md"), "entry attachment survives reload").toContain("Uploaded fixture attachment");
    const entryReportAfterReload = (await readArtifacts(client, entrySessionId)).find(artifact => artifact.name === "report.md");
    expect(entryReportAfterReload, "entry artifact survives reload").toBeTruthy();
    expect((await readArtifactVersions(client, entrySessionId, entryReportAfterReload!.id)).length, "entry artifact version count survives reload").toBe(necessaryReportVersions.length);

    await openSessionThroughSidebar(win, importProjectName, importedTitle, importedSessionId, { expectComposer: false });
    await waitForSnapshotReadOnly(win);
    const importedAfter = await readSession(client, importedSessionId);
    expect(importedAfter.researchSnapshot?.role, "original snapshot remains an imported snapshot").toBe("imported_snapshot");
    expect(importedAfter.researchSnapshot?.state, "original snapshot remains ready").toBe("ready");
    expect(messageList(importedAfter).length, "original snapshot messages are unchanged").toBe(sourceMessageCount);
    expect(messageList(importedAfter).map(message => message.content), "original snapshot content is unchanged").toEqual(
      messageList(importedBefore).map(message => message.content),
    );
    const importedAfterReport = (await readArtifacts(client, importedSessionId)).find(artifact => artifact.name === "report.md");
    expect((await readArtifactVersions(client, importedSessionId, importedAfterReport!.id)).length, "original snapshot keeps its packaged report versions").toBe(importedReportVersions.length);
    await screenshot(info, win, "screenshots/imported-necessary-after-continuation.png");

    const sourceAfter = await readSession(client, sourceId);
    const sourceAfterMessages = messageList(sourceAfter);
    // Automatic Reviewer Specialist audits publish a reviewer_checkpoint on the
    // source session after a report version is declared (QUICK_BATCH_QUIET_MS),
    // so the source transcript may grow by that checkpoint while import and
    // continuation run. Import/continuation must not alter anything else: every
    // pre-existing message stays byte-identical, and only checkpoints may be
    // appended.
    expect(sourceAfterMessages.length, "source session never loses messages").toBeGreaterThanOrEqual(sourceMessageCount);
    expect(
      sourceAfterMessages.slice(0, sourceMessageCount).map(message => ({ id: message.id, content: message.content })),
      "source messages are unchanged by import and continuation",
    ).toEqual(messageList(sourceBefore).map(message => ({ id: message.id, content: message.content })));
    expect(
      sourceAfterMessages.slice(sourceMessageCount).every(message => message.kind === "reviewer_checkpoint"),
      "only asynchronous reviewer checkpoints may be appended to the source",
    ).toBe(true);
    expect(conversationMessages(sourceAfter).map(message => message.content), "source conversation is unchanged").toEqual(
      sourceConversation.map(message => message.content),
    );
    const sourceReportAfter = (await readArtifacts(client, sourceId)).find(artifact => artifact.name === "report.md");
    expect((await readArtifactVersions(client, sourceId, sourceReportAfter!.id)).length, "source keeps its historical report versions").toBe(reportVersions.length);
    expect((await listProjectSessions(client, sourceProject.id)).length, "source project has no hidden continuation copy").toBe(1);
    const importSessionsAfter = await listProjectSessions(client, importProjectId);
    expect(importSessionsAfter.length, "import project has baseline, snapshot and one entry").toBe(3);
    expect(importSessionsAfter.filter(session => session.researchSnapshot?.role === "imported_snapshot").length, "one imported snapshot remains").toBe(1);
    expect(importSessionsAfter.filter(session => session.id === entrySessionId).length, "one continuation entry is attached").toBe(1);
    expect(importSessionsAfter.map(session => session.id)).toEqual(expect.arrayContaining([importProjectSessionId, importedSessionId, entrySessionId]));
    writeEvidence(info, "reload/entry.json", entryAfterReload);
    writeEvidence(info, "reload/imported.json", importedAfter);
    writeEvidence(info, "reload/source.json", sourceAfter);
    writeEvidence(info, "reload/project-sessions.json", importSessionsAfter);
    writeEvidence(info, "summary.json", {
      status: "passed",
      layer: "W-l",
      modelProfileId,
      sourceProjectId: sourceProject.id,
      sourceSessionId: sourceId,
      importedProjectId: importProjectId,
      importedSessionId,
      entrySessionId,
      necessaryChecksum: necessary.checksum,
      sourceVersionCount,
      sourceMessages: sourceMessageCount,
      sourceMessagesAfter: sourceAfterMessages.length,
      sourceConversationMessages: conversationMessages(sourceAfter).length,
      entryMessages: messageList(entryAfterReload).length,
      continuationRunId: continueRun.id,
      trajectoryEntries: Array.isArray(entryTrajectory.entries) ? entryTrajectory.entries.length : 0,
    });
    await attachEvidence(info, "source-after-export", "screenshots/source-after-necessary-export.png", "image/png");
    await attachEvidence(info, "imported-readonly", "screenshots/imported-necessary-readonly.png", "image/png");
    await attachEvidence(info, "continuation-entry", "screenshots/continuation-entry-ready.png", "image/png");
    await attachEvidence(info, "continuation-after-run", "screenshots/continuation-after-run.png", "image/png");
    await attachEvidence(info, "imported-after-continuation", "screenshots/imported-necessary-after-continuation.png", "image/png");
  } finally {
    await cleanupProjectAndModel(client, importProject?.id, undefined);
    await cleanupProjectAndModel(client, sourceProject?.id, modelProfileId);
    await client.close().catch(() => undefined);
    rmSync(workRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
  }
});
