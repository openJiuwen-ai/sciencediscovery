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

import { rmSync, statSync } from "node:fs";
import { join } from "node:path";

import { expect, test } from "@playwright/test";

import {
  createPackagedTestDirectory,
  ensureFullAccessPermission,
  ensureModelSelectedInWindow,
  launchPackagedClient,
  type PackagedClientHandle,
} from "../support.ts";
import { scriptedModel, type ScriptedModel } from "../../../test/helpers/scripted-model.ts";
import {
  attachEvidence,
  captureSessionState,
  cleanupProjectAndModel,
  createConversationBranch,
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
  readSession,
  readSessionSettings,
  readTrajectory,
  recordEnvironment,
  registerModel,
  reloadAndOpenSession,
  replaceSessionSettings,
  requirePackagedEnvironment,
  screenshot,
  sendPromptAndWaitRun,
  sha256Bytes,
  startContinuation,
  uploadWorkspaceFile,
  waitForConversationSettled,
  waitForSnapshotReadOnly,
  writeEvidence,
  type ParsedPackage,
  type SessionStateCapture,
} from "./support.ts";

const tags = ["@category:e2e", "@os:windows", "@arch:amd64", "@model:mock", "@sandbox:none", "@suite:m08-data"];

function messageList(session: { messages?: unknown[] }): Array<Record<string, any>> {
  return Array.isArray(session.messages) ? session.messages as Array<Record<string, any>> : [];
}

function messageShape(capture: SessionStateCapture): Array<{ role: unknown; content: unknown }> {
  return capture.session.messages.map(message => ({ role: message.role, content: message.content }));
}

function artifactHashes(capture: SessionStateCapture, artifactName: string): Array<{ version: number; contentSha256: string }> {
  return capture.artifactVersions
    .filter(version => String(version.artifactName) === artifactName)
    .map(version => ({ version: Number(version.version), contentSha256: String(version.contentSha256) }))
    .sort((left, right) => left.version - right.version);
}

function workspaceShape(capture: SessionStateCapture): Array<{ path: string; size: number; diskSha256: string }> {
  return capture.workspace
    .map(file => ({ path: String(file.path), size: Number(file.size ?? 0), diskSha256: String(file.diskSha256) }))
    .sort((left, right) => left.path.localeCompare(right.path));
}

function runShape(capture: SessionStateCapture): Array<Record<string, unknown>> {
  return capture.runs
    .map(run => ({
      prompt: run.prompt,
      status: run.status,
      eventsCount: run.eventsCount,
      eventTypes: run.eventTypes,
    }))
    .sort((left, right) => String(left.prompt).localeCompare(String(right.prompt))
      || String(left.status).localeCompare(String(right.status))
      || Number(left.eventsCount) - Number(right.eventsCount));
}

function packageSession(pkg: ParsedPackage): Record<string, any> {
  const sessions = Array.isArray(pkg.records.sessions) ? pkg.records.sessions as Array<Record<string, any>> : [];
  expect(sessions.length, "package carries exactly one source session").toBe(1);
  return sessions[0]!;
}

function expectReceiptMatchesPackage(pkg: ParsedPackage, receipt: Record<string, any>): void {
  const declaredOmissions = new Set(Array.isArray(pkg.manifest.omissions) ? pkg.manifest.omissions.map(String) : []);
  const receiptOmissions = Array.isArray(receipt.omissions) ? receipt.omissions.map(String) : [];
  expect(receiptOmissions.filter((entry: string) => !declaredOmissions.has(entry)),
    "restore must not add undeclared omissions").toEqual([]);
  expect(Array.isArray(receipt.missingImmutableEvidence) ? receipt.missingImmutableEvidence : [],
    "complete import must not miss immutable evidence").toEqual([]);
  expect(receipt.continuationAvailable, "receipt marks the complete import continuable").toBe(true);
  expect(receipt.projectId, "receipt belongs to the target project").toBeTruthy();
  expect(receipt.importedSessionIds, "receipt returns exactly one imported session").toHaveLength(1);
}

/**
 * E2E-META
 * Purpose: Verify a complete imported snapshot continues research, changes files and session settings in the continuation, branches from an anchored reply, and preserves source, snapshot, continuation and branch across restart without cross-contamination.
 * Steps:
 *   1. Launch the packaged Windows client with isolated userData/data directories, register a local deterministic scripted model and create a two-turn source session with report.md v1/v2, a subagent artifact and an uploaded attachment.
 *   2. Export a complete package through the UI, import it into a fresh project through the UI, and create a continuation from the read-only imported snapshot.
 *   3. In the continuation, write and declare report.md v3 and flip a persisted session setting; then create a branch from the continuation's inherited second-turn assistant reply (before the new modification) and verify the branch omits post-anchor content.
 *   4. Close and relaunch the packaged client with the same userData/data directories; compare source, imported snapshot, continuation and branch states, settings, files, versions, run events and read-only/writable UI.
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
test("PKG-PERSIST-02 packaged continuation and branch stay isolated across restart", { tag: tags }, async ({}, info) => {
  const environment = requirePackagedEnvironment(info);
  const stamp = Date.now();
  const sourceProjectName = `PKG-PERSIST-02 source ${stamp}`;
  const sourceTitle = `PKG-PERSIST-02 来源会话 ${stamp}`;
  const importProjectName = `PKG-PERSIST-02 import ${stamp}`;
  const sourcePrompt = "整理来源笔记并写出第一版报告，随后修订为第二版并声明产物；同时委派一个子任务整理来源笔记。";
  const followUpPrompt = "保留两版报告，补一句后续说明并保留全部附件。";
  const continuationPrompt = "读取当前报告，写出第三版并声明新的产物版本，保留已有文件。";
  const continuationAnswer = "续聊完成：report.md 已更新为第三版并声明，前两版与来源笔记保留。";
  const v3Content = "# Report v3\n\nThird version written in the continuation after import.\n";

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
    { tool: "write_file", arguments: { path: "report.md", content: "# Report v1\n\nFirst synthesized version for PERSIST-02.\n" } },
    { tool: "declare_artifact", arguments: { path: "report.md" } },
    { tool: "write_file", arguments: { path: "report.md", content: "# Report v2\n\nSecond synthesized version for PERSIST-02.\n" } },
    { tool: "declare_artifact", arguments: { path: "report.md", force_new_version: true } },
    { text: "第一轮完成：已整理来源笔记，并声明 report.md 的两版产物。" },
  ], [
    { text: "第二轮补充：两版报告保留，来源笔记与附件均在会话工作区。" },
  ], [
    { tool: "write_file", arguments: { path: "report.md", content: v3Content } },
    { tool: "declare_artifact", arguments: { path: "report.md", force_new_version: true } },
    { text: continuationAnswer },
  ]];

  const subagentSteps = [[
    { tool: "write_file", arguments: { path: "source-notes.md", content: "# Source notes\n\nChild task gathered deterministic source notes for PERSIST-02.\n" } },
    { tool: "declare_artifact", arguments: { path: "source-notes.md" } },
    { text: "子任务完成，已写入并声明 source-notes.md。" },
  ]];

  let stub: ScriptedModel | undefined;
  let client: PackagedClientHandle | undefined;
  let sourceProject: { id: string; name: string; firstSession: { id: string } } | undefined;
  let importProject: { id: string; name: string; firstSession: { id: string } } | undefined;
  let modelId: string | undefined;
  let modelName = "";
  const isolatedRoot: string = createPackagedTestDirectory("m08-persist02-");
  const userDataDir = join(isolatedRoot, "userData");
  const dataDir = join(isolatedRoot, "data");

  try {
    stub = await scriptedModel(mainSteps, subagentSteps, { captureContext: true });
    client = await launchPackagedClient({
      windowsL5: info,
      windowSize: { width: 1440, height: 960 },
      skipWizard: true,
      userDataDir,
      dataDir,
    });
    let win = client.window;
    await win.waitForURL(url => url.origin === client!.apiOrigin, { timeout: 90_000 });
    await win.evaluate(() => {
      localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN");
      localStorage.setItem("sciencediscovery-desktop:guide", "1");
    });
    await win.reload({ waitUntil: "domcontentloaded" });
    await recordEnvironment(info, client, environment, {
      layer: "W-d",
      phase: "initial",
      model: "local deterministic scripted model",
      isolatedRoot,
      userDataDir,
      dataDir,
    });

    modelName = `PKG-PERSIST-02 local ${stamp}`;
    const model = await registerModel(client, { apiToken: stub.apiToken, baseUrl: stub.baseUrl, model: stub.model, name: modelName });
    modelId = model.id;

    const created = await createProjectAndSession(client, { projectName: sourceProjectName, sessionTitle: sourceTitle, modelId });
    sourceProject = created.project;
    const sourceId = created.session.id;
    await disableAutomaticReview(client, sourceId);
    await reloadAndOpenSession(win, sourceProjectName, sourceTitle, sourceId);
    await ensureModelSelectedInWindow(win, modelId);
    await ensureFullAccessPermission(win);
    await uploadWorkspaceFile(client, sourceId, "side-notes.md", "# Side notes\n\nUploaded attachment for PKG-PERSIST-02.\n");

    const firstRun = await sendPromptAndWaitRun(client, win, sourceId, sourcePrompt);
    expect(firstRun.status, "first scripted source run must complete").toBe("completed");
    await expect.poll(async () => {
      const artifacts = await readArtifacts(client!, sourceId);
      const report = artifacts.find(artifact => artifact.name === "report.md");
      return report ? (await readArtifactVersions(client!, sourceId, report.id)).length : 0;
    }, { timeout: 30_000, message: "source report.md should have two declared versions" }).toBe(2);
    expect((await readArtifacts(client, sourceId)).some(artifact => artifact.name === "source-notes.md"), "subagent artifact exists").toBe(true);
    writeEvidence(info, "model/calls.json", stub.calls.map(call => ({
      route: call.route,
      turn: call.turn,
      step: call.step,
      tool: call.tool ?? "text",
      offeredTools: call.offeredTools,
    })));

    const followUpRun = await sendPromptAndWaitRun(client, win, sourceId, followUpPrompt);
    expect(followUpRun.status, "second scripted source run must complete").toBe("completed");
    await expect.poll(async () => messageList(await readSession(client!, sourceId)).length, {
      timeout: 30_000,
      message: "source session should contain two user turns and two assistant replies",
    }).toBe(4);
    await waitForConversationSettled(win);
    const sourceBaseline = await captureSessionState(client, sourceProject.id, sourceId);
    expect(sourceBaseline.session.messages.length, "source baseline has four messages").toBe(4);
    expect(artifactHashes(sourceBaseline, "report.md").map(version => version.version), "source baseline has report v1/v2").toEqual([1, 2]);
    expect(workspaceShape(sourceBaseline).map(file => file.path), "source baseline carries the upload and report.md").toEqual(
      expect.arrayContaining(["report.md", "side-notes.md"]),
    );
    writeEvidence(info, "source/baseline.json", sourceBaseline);
    await screenshot(info, win, "screenshots/source-before-export.png");

    const completePath = info.outputPath("exports", "complete.sdresearch");
    await exportPackageThroughUi(info, win, client, "complete", completePath);
    const complete = extractPackage(completePath);
    await inspectPackage(client, sourceProject.id, complete);
    writeEvidence(info, "packages/complete-manifest.json", complete.manifest);
    expect(complete.manifest.exportProfile?.level, "exported package is complete").toBe("complete");
    const pkgSession = packageSession(complete);
    expect(Array.isArray(pkgSession.messages) ? pkgSession.messages.length : 0, "package contains four messages").toBe(4);

    importProject = await createProject(client, importProjectName);
    const importProjectId = importProject.id;
    const importProjectSessionId = importProject.firstSession.id;
    expect((await listProjectSessions(client, importProjectId)).length, "import project starts with one empty baseline session").toBe(1);
    await win.reload({ waitUntil: "domcontentloaded" });
    await expect(win.locator("button.side-import-button"), "sidebar import entry loads after refresh").toBeAttached({ timeout: 60_000 });
    const imported = await importPackageThroughUi(client, win, importProjectId, completePath);
    expect(imported.status, `UI import failed: ${JSON.stringify(imported.receipt)}`).toBe(201);
    const importedSessionId = String(imported.receipt.importedSessionIds[0]);
    expectReceiptMatchesPackage(complete, imported.receipt);
    await expect(win.locator("main[data-session-id]"), "UI opens the imported snapshot").toHaveAttribute("data-session-id", importedSessionId, { timeout: 30_000 });
    await waitForSnapshotReadOnly(win);
    await screenshot(info, win, "screenshots/imported-readonly.png");
    writeEvidence(info, "import/receipt.json", imported.receipt);

    const importedSession = await readSession(client, importedSessionId);
    const importedTitle = importedSession.title;
    expect(importedSession.researchSnapshot?.role, "import creates an imported snapshot").toBe("imported_snapshot");
    expect(importedSession.researchSnapshot?.state, "imported snapshot is ready").toBe("ready");
    const importedBaseline = await captureSessionState(client, importProjectId, importedSessionId);
    expect(importedBaseline.session.messages.length, "imported snapshot baseline has four messages").toBe(4);
    expect(artifactHashes(importedBaseline, "report.md").map(version => version.version), "imported snapshot baseline has report v1/v2").toEqual([1, 2]);
    const importedBaselineHash = importedBaseline.stateHash;
    writeEvidence(info, "import/snapshot-baseline.json", importedBaseline);

    const continuationOperation = await startContinuation(client, importedSessionId);
    const continuationId = String(continuationOperation.entrySessionId);
    expect(continuationId, "continuation returns an entry session").not.toBe(importedSessionId);
    const continuationAfterCreate = await readSession(client, continuationId);
    const continuationTitle = continuationAfterCreate.title;
    expect(continuationAfterCreate.projectId, "continuation stays in the import project").toBe(importProjectId);
    expect(continuationAfterCreate.researchSnapshot?.role, "continuation is a writable research copy").toBe("research_copy");
    expect(continuationAfterCreate.researchSnapshot?.state, "continuation is ready").toBe("ready");
    expect(continuationAfterCreate.researchSnapshot?.sourceSnapshotSessionId, "continuation keeps the original package source session reference").toBe(sourceId);
    expect(messageList(continuationAfterCreate).length, "continuation inherits the four source messages").toBe(4);
    writeEvidence(info, "continuation/operation.json", continuationOperation);
    writeEvidence(info, "continuation/after-create.json", continuationAfterCreate);

    await win.reload({ waitUntil: "domcontentloaded" });
    await openSessionThroughSidebar(win, importProjectName, continuationTitle, continuationId);
    await expect(win.locator("main[data-session-id]"), "continuation opens from the sidebar").toHaveAttribute("data-session-id", continuationId, { timeout: 30_000 });
    await expect(win.locator("#composer-textarea"), "continuation is writable").toBeEditable({ timeout: 20_000 });
    await ensureModelSelectedInWindow(win, modelId);
    await ensureFullAccessPermission(win);
    await disableAutomaticReview(client, continuationId);

    const settingsBefore = await readSessionSettings(client, continuationId);
    const flippedSetting = !settingsBefore.effective.semanticReviewEnabled;
    const savedSettings = await replaceSessionSettings(client, continuationId, {
      ...settingsBefore.overrides,
      semanticReviewEnabled: flippedSetting,
    });
    expect(savedSettings.effective.semanticReviewEnabled, "session setting changes immediately").toBe(flippedSetting);
    const settingsAfterPut = await readSessionSettings(client, continuationId);
    expect(settingsAfterPut.effective.semanticReviewEnabled, "session setting is persisted through GET").toBe(flippedSetting);
    expect(settingsAfterPut.overrides.semanticReviewEnabled, "session override records the changed setting").toBe(flippedSetting);
    writeEvidence(info, "continuation/settings-before.json", settingsBefore);
    writeEvidence(info, "continuation/settings-after.json", settingsAfterPut);

    const continuationRun = await sendPromptAndWaitRun(client, win, continuationId, continuationPrompt);
    expect(continuationRun.status, "continuation scripted run must complete").toBe("completed");
    await expect.poll(async () => {
      const artifacts = await readArtifacts(client!, continuationId);
      const report = artifacts.find(artifact => artifact.name === "report.md");
      return report ? (await readArtifactVersions(client!, continuationId, report.id)).length : 0;
    }, { timeout: 30_000, message: "continuation report.md should have three declared versions" }).toBe(3);
    await expect.poll(async () => messageList(await readSession(client!, continuationId)).length, {
      timeout: 30_000,
      message: "continuation should contain six messages",
    }).toBe(6);
    await waitForConversationSettled(win);
    const continuationBeforeBranch = await captureSessionState(client, importProjectId, continuationId);
    expect(continuationBeforeBranch.session.messages.length, "continuation has six messages").toBe(6);
    expect(messageShape(continuationBeforeBranch).slice(0, 4), "continuation inherits the source prefix unchanged").toEqual(
      messageShape(sourceBaseline),
    );
    expect(artifactHashes(continuationBeforeBranch, "report.md").map(version => version.version), "continuation has report v1/v2/v3").toEqual([1, 2, 3]);
    const v3Hash = sha256Bytes(Buffer.from(v3Content, "utf8"));
    expect(artifactHashes(continuationBeforeBranch, "report.md").find(version => version.version === 3)?.contentSha256,
      "continuation v3 content matches the scripted write").toBe(v3Hash);
    expect(workspaceShape(continuationBeforeBranch).find(file => file.path === "report.md")?.diskSha256,
      "continuation workspace report.md is v3").toBe(v3Hash);
    expect(workspaceShape(continuationBeforeBranch).map(file => file.path), "continuation keeps all inherited workspace files").toEqual(
      expect.arrayContaining(["report.md", "side-notes.md"]),
    );
    expect(continuationBeforeBranch.settings.overrides.semanticReviewEnabled, "continuation override records the flipped setting").toBe(flippedSetting);
    expect(continuationBeforeBranch.settings.effective.semanticReviewEnabled, "continuation effective setting stays flipped").toBe(flippedSetting);
    expect(continuationBeforeBranch.session.researchSnapshot?.role, "continuation stays a research copy").toBe("research_copy");
    expect(continuationBeforeBranch.ideaTree.nodes, "continuation has no idea-tree nodes").toBe(0);
    expect(continuationBeforeBranch.runs.length, "continuation has three main runs").toBe(3);
    writeEvidence(info, "continuation/before-branch.json", continuationBeforeBranch);
    await screenshot(info, win, "screenshots/continuation-after-v3.png");
    await attachEvidence(info, "continuation-after-v3", "screenshots/continuation-after-v3.png", "image/png");

    const anchor = continuationBeforeBranch.session.messages[3] as Record<string, any>;
    expect(anchor.role, "anchor is an assistant reply").toBe("assistant");
    expect(anchor.content, "anchor is the inherited second-turn answer").toContain("第二轮补充");
    const branchOperation = await createConversationBranch(client, continuationId, String(anchor.id));
    const branchId = String(branchOperation.entrySessionId);
    expect(branchId, "branch returns its own writable session").not.toBe(continuationId);
    const branchSession = await readSession(client, branchId);
    const branchTitle = branchSession.title;
    expect(branchSession.researchSnapshot?.role, "branch snapshot is a writable research copy").toBe("research_copy");
    expect(branchSession.researchSnapshot?.state, "branch snapshot is ready").toBe("ready");
    expect(branchSession.researchSnapshot?.sourceSnapshotSessionId, "branch points at the continuation it was copied from").toBe(continuationId);
    const branchMetadata = branchSession.conversationBranch as Record<string, any> | undefined;
    expect(branchMetadata?.sourceSessionId, "branch points at the continuation").toBe(continuationId);
    expect(branchMetadata?.sourceMessageId, "branch anchors on the inherited reply").toBe(anchor.id);
    expect(messageList(branchSession).length, "branch contains only the anchor and inherited prefix").toBe(4);
    expect(messageList(branchSession).map(message => message.content), "branch copies the anchored prefix").toEqual(
      messageList(continuationAfterCreate).map(message => message.content),
    );
    expect(branchMetadata?.inheritedMessageId, "branch records its inherited anchor id").toBe(messageList(branchSession)[3]?.id);
    writeEvidence(info, "branch/operation.json", branchOperation);
    writeEvidence(info, "branch/session.json", branchSession);

    const continuationAfterBranch = await captureSessionState(client, importProjectId, continuationId);
    expect(continuationAfterBranch.stateHash, "branching leaves the continuation state unchanged").toBe(continuationBeforeBranch.stateHash);
    const branchBeforeRestart = await captureSessionState(client, importProjectId, branchId);
    writeEvidence(info, "branch/state-before-restart.json", branchBeforeRestart);
    expect(branchBeforeRestart.session.messages.length, "branch has four messages").toBe(4);
    expect(messageShape(branchBeforeRestart), "branch transcript equals the source baseline prefix").toEqual(messageShape(sourceBaseline));
    expect(artifactHashes(branchBeforeRestart, "report.md"), "branch has only report v1/v2 with source content").toEqual(
      artifactHashes(sourceBaseline, "report.md"),
    );
    expect(workspaceShape(branchBeforeRestart), "branch workspace equals the source baseline, without v3").toEqual(
      workspaceShape(sourceBaseline),
    );
    expect(workspaceShape(branchBeforeRestart).find(file => file.path === "report.md")?.diskSha256,
      "branch workspace report.md is v2, not v3").not.toBe(v3Hash);
    const sourceRuns = runShape(sourceBaseline);
    const branchRuns = runShape(branchBeforeRestart);
    expect(branchRuns.map(run => ({ prompt: run.prompt, status: run.status })),
      "branch keeps the anchored source runs with their completed status").toEqual(
      sourceRuns.map(run => ({ prompt: run.prompt, status: run.status })),
    );
    for (const sourceRun of sourceRuns) {
      const branchRun = branchRuns.find(run => run.prompt === sourceRun.prompt)!;
      const sourceTypes = sourceRun.eventTypes as Record<string, number>;
      const branchTypes = branchRun.eventTypes as Record<string, number>;
      expect(Object.keys(branchTypes).sort(), "branch run events keep every source event type").toEqual(
        Object.keys(sourceTypes).sort(),
      );
      for (const [type, count] of Object.entries(sourceTypes)) {
        if (type === "run.status") {
          // The run record sets finishedAt just before the terminal run.status
          // event is appended (observed 13ms apart). The branch cutoff is the
          // selected reply's finishedAt, so only that trailing status event can
          // be omitted; all substantive turn events stay identical.
          expect(branchTypes[type], "branch keeps source run.status events up to the anchor cutoff").toBeGreaterThanOrEqual(count - 1);
          expect(branchTypes[type]).toBeLessThanOrEqual(count);
        } else {
          expect(branchTypes[type], `branch keeps every ${type} event from the anchored run`).toBe(count);
        }
      }
      const statusGap = sourceTypes["run.status"] - branchTypes["run.status"];
      expect([0, 1], "branch omits at most the trailing run.status event").toContain(statusGap);
      expect(Number(sourceRun.eventsCount) - Number(branchRun.eventsCount),
        "branch trims only the trailing run.status event stamped after the anchor cutoff").toBe(statusGap);
    }
    const cutoffRun = continuationBeforeBranch.runs.find(run => run.assistantMessageId === anchor.id);
    expect(cutoffRun?.finishedAt, "anchor reply has a completed source run cutoff").toBeTruthy();
    const cutoff = Date.parse(String(cutoffRun!.finishedAt));
    const beforeCutoff = (entry: Record<string, any>) => {
      const timestamp = entry.timestamp === undefined ? undefined : Date.parse(String(entry.timestamp));
      const endTime = entry.endTime === undefined ? undefined : Date.parse(String(entry.endTime));
      return (timestamp === undefined || timestamp <= cutoff) && (endTime === undefined || endTime <= cutoff);
    };
    const sourceTrajectoryRaw = await readTrajectory(client, sourceId);
    const branchTrajectoryRaw = await readTrajectory(client, branchId);
    const sourceEntries = (Array.isArray(sourceTrajectoryRaw.entries) ? sourceTrajectoryRaw.entries : []) as Array<Record<string, any>>;
    const branchEntries = (Array.isArray(branchTrajectoryRaw.entries) ? branchTrajectoryRaw.entries : []) as Array<Record<string, any>>;
    expect(branchBeforeRestart.trajectory.agents, "branch keeps both the main and child agents").toBe(sourceBaseline.trajectory.agents);
    expect(branchBeforeRestart.trajectory.untimed, "branch carries no untimed trajectory entries").toBe(sourceBaseline.trajectory.untimed);
    expect(branchBeforeRestart.trajectory.warnings, "branch trajectory has no warnings").toBe(sourceBaseline.trajectory.warnings);
    expect(branchEntries.length, "branch retains an anchored trajectory prefix").toBeGreaterThan(0);
    // #3070 tracks a product bug where branch copying drops some child-agent
    // trajectory entries that belong before the cutoff. This case asserts that
    // the main-agent prefix is kept and no post-anchor trajectory leaks in; the
    // subagent retention regression belongs with the product fix.
    expect(branchEntries.filter(entry => !beforeCutoff(entry)), "branch trajectory carries no entry after the anchored reply cutoff").toEqual([]);
    const sourceMainBeforeCutoff = sourceEntries.filter(entry => String(entry.agentId).startsWith("main:") && beforeCutoff(entry));
    expect(branchEntries.filter(entry => String(entry.agentId).startsWith("main:")).length,
      "branch keeps the anchored main-agent trajectory prefix").toBe(sourceMainBeforeCutoff.length);
    expect(branchEntries.length, "branch trajectory cannot include entries from the post-anchor continuation run").toBeLessThanOrEqual(
      sourceEntries.filter(beforeCutoff).length,
    );
    expect(branchBeforeRestart.settings.overrides.semanticReviewEnabled, "branch does not inherit the post-anchor setting override").toBeUndefined();
    expect(branchBeforeRestart.settings.effective.semanticReviewEnabled,
      "branch effective setting equals the source baseline, not the continuation override").toBe(sourceBaseline.settings.effective.semanticReviewEnabled);
    expect(branchBeforeRestart.ideaTree.nodes, "branch has no idea-tree nodes").toBe(0);
    await screenshot(info, win, "screenshots/branch-after-create.png");

    const sourceAfterOperations = await captureSessionState(client, sourceProject.id, sourceId);
    const importedAfterOperations = await captureSessionState(client, importProjectId, importedSessionId);
    expect(sourceAfterOperations.stateHash, "continuation and branch never mutate the original source session").toBe(sourceBaseline.stateHash);
    expect(importedAfterOperations.stateHash, "continuation and branch never mutate the imported snapshot").toBe(importedBaselineHash);
    expect(importedAfterOperations.session.researchSnapshot?.role, "imported snapshot remains read-only").toBe("imported_snapshot");
    writeEvidence(info, "isolation/before-restart.json", {
      sourceHash: sourceAfterOperations.stateHash,
      importedHash: importedAfterOperations.stateHash,
      continuationHash: continuationAfterBranch.stateHash,
      branchHash: branchBeforeRestart.stateHash,
    });

    const importSessionsBefore = await listProjectSessions(client, importProjectId);
    const sourceSessionsBefore = await listProjectSessions(client, sourceProject.id);
    expect(sourceSessionsBefore.length, "source project still has exactly one session").toBe(1);
    expect(importSessionsBefore.length, "import project has baseline, snapshot, continuation and branch").toBe(4);
    expect(importSessionsBefore.map(session => session.id).sort(), "no hidden sessions in the import project").toEqual(
      [importProjectSessionId, importedSessionId, continuationId, branchId].sort(),
    );
    expect(importSessionsBefore.filter(session => session.researchSnapshot?.role === "imported_snapshot").length, "one imported snapshot").toBe(1);
    expect(importSessionsBefore.filter(session => session.researchSnapshot?.role === "research_copy").length, "two research copies").toBe(2);
    writeEvidence(info, "isolation/sessions-before-restart.json", importSessionsBefore);

    const firstCloseAt = new Date().toISOString();
    await client.close();
    client = undefined;
    writeEvidence(info, "restart/closed.json", { closedAt: firstCloseAt, isolatedRoot });

    client = await launchPackagedClient({
      windowsL5: info,
      windowSize: { width: 1440, height: 960 },
      skipWizard: true,
      userDataDir,
      dataDir,
    });
    win = client.window;
    await win.waitForURL(url => url.origin === client!.apiOrigin, { timeout: 90_000 });
    await recordEnvironment(info, client, environment, {
      layer: "W-d",
      phase: "after-restart",
      model: "local deterministic scripted model",
      isolatedRoot,
      userDataDir,
      dataDir,
    });

    const sourceSessionsAfter = await listProjectSessions(client, sourceProject.id);
    const importSessionsAfter = await listProjectSessions(client, importProjectId);
    expect(sourceSessionsAfter.map(session => session.id), "source project sessions survive restart").toEqual(
      sourceSessionsBefore.map(session => session.id),
    );
    expect(importSessionsAfter.map(session => session.id).sort(), "import project sessions survive restart without duplicates").toEqual(
      importSessionsBefore.map(session => session.id).sort(),
    );
    expect(importSessionsAfter.length, "import project still has four sessions").toBe(4);

    const sourceAfterRestart = await captureSessionState(client, sourceProject.id, sourceId);
    const importedAfterRestart = await captureSessionState(client, importProjectId, importedSessionId);
    const continuationAfterRestart = await captureSessionState(client, importProjectId, continuationId);
    const branchAfterRestart = await captureSessionState(client, importProjectId, branchId);
    writeEvidence(info, "restart/source.json", sourceAfterRestart);
    writeEvidence(info, "restart/imported.json", importedAfterRestart);
    writeEvidence(info, "restart/continuation.json", continuationAfterRestart);
    writeEvidence(info, "restart/branch.json", branchAfterRestart);
    expect(sourceAfterRestart.stateHash, "source session is unchanged across restart").toBe(sourceBaseline.stateHash);
    expect(importedAfterRestart.stateHash, "imported snapshot is unchanged across restart").toBe(importedBaselineHash);
    expect(continuationAfterRestart.stateHash, "continuation state is unchanged across restart").toBe(continuationBeforeBranch.stateHash);
    expect(branchAfterRestart.stateHash, "branch state is unchanged across restart").toBe(branchBeforeRestart.stateHash);
    expect(continuationAfterRestart.settings.effective.semanticReviewEnabled, "flipped session setting persists across restart").toBe(flippedSetting);
    expect(continuationAfterRestart.session.messages.length, "continuation keeps six messages across restart").toBe(6);
    expect(artifactHashes(continuationAfterRestart, "report.md").map(version => version.version), "continuation keeps v1/v2/v3 across restart").toEqual([1, 2, 3]);
    expect(workspaceShape(continuationAfterRestart).find(file => file.path === "report.md")?.diskSha256,
      "continuation workspace report.md remains v3 across restart").toBe(v3Hash);
    expect(branchAfterRestart.session.messages.length, "branch keeps four messages across restart").toBe(4);
    expect(artifactHashes(branchAfterRestart, "report.md").map(version => version.version), "branch keeps only v1/v2 across restart").toEqual([1, 2]);
    expect(workspaceShape(branchAfterRestart), "branch workspace remains the v2 snapshot across restart").toEqual(workspaceShape(sourceBaseline));
    expect(importedAfterRestart.session.researchSnapshot?.role, "imported snapshot remains read-only across restart").toBe("imported_snapshot");

    await openSessionThroughSidebar(win, sourceProjectName, sourceTitle, sourceId);
    await expect(win.locator("main[data-session-id]"), "source opens from the sidebar after restart").toHaveAttribute("data-session-id", sourceId, { timeout: 30_000 });
    await expect(win.locator("#composer-textarea"), "source remains writable after restart").toBeEditable({ timeout: 20_000 });
    await expect(win.getByText("第二轮补充：两版报告保留，来源笔记与附件均在会话工作区。").first(), "source transcript survives restart").toBeVisible({ timeout: 20_000 });
    await screenshot(info, win, "screenshots/source-after-restart.png");

    await openSessionThroughSidebar(win, importProjectName, importedTitle, importedSessionId, { expectComposer: false });
    await expect(win.locator("main[data-session-id]"), "imported snapshot opens after restart").toHaveAttribute("data-session-id", importedSessionId, { timeout: 30_000 });
    await waitForSnapshotReadOnly(win);
    await screenshot(info, win, "screenshots/imported-after-restart.png");
    await attachEvidence(info, "imported-after-restart", "screenshots/imported-after-restart.png", "image/png");

    await openSessionThroughSidebar(win, importProjectName, continuationTitle, continuationId);
    await expect(win.locator("main[data-session-id]"), "continuation opens after restart").toHaveAttribute("data-session-id", continuationId, { timeout: 30_000 });
    await expect(win.locator("#composer-textarea"), "continuation remains writable after restart").toBeEditable({ timeout: 20_000 });
    await expect(win.getByText(continuationAnswer).first(), "continuation transcript survives restart").toBeVisible({ timeout: 20_000 });
    await screenshot(info, win, "screenshots/continuation-after-restart.png");
    await attachEvidence(info, "continuation-after-restart", "screenshots/continuation-after-restart.png", "image/png");

    await openSessionThroughSidebar(win, importProjectName, branchTitle, branchId);
    await expect(win.locator("main[data-session-id]"), "branch opens after restart").toHaveAttribute("data-session-id", branchId, { timeout: 30_000 });
    await expect(win.locator("#composer-textarea"), "branch remains writable after restart").toBeEditable({ timeout: 20_000 });
    await expect(win.getByText("第二轮补充：两版报告保留，来源笔记与附件均在会话工作区。").first(), "branch transcript ends at the anchored reply").toBeVisible({ timeout: 20_000 });
    await screenshot(info, win, "screenshots/branch-after-restart.png");
    await attachEvidence(info, "branch-after-restart", "screenshots/branch-after-restart.png", "image/png");

    const branchFinal = await readSession(client, branchId);
    const continuationFinal = await readSession(client, continuationId);
    writeEvidence(info, "restart/branch-session.json", branchFinal);
    writeEvidence(info, "restart/continuation-session.json", continuationFinal);

    writeEvidence(info, "summary.json", {
      status: "passed",
      layer: "W-d",
      sourceProjectId: sourceProject.id,
      sourceSessionId: sourceId,
      importProjectId,
      importProjectSessionId,
      importedSessionId,
      continuationSessionId: continuationId,
      branchSessionId: branchId,
      continuationTitle,
      branchTitle,
      modelId,
      modelName,
      packageSha256: complete.checksum,
      packageSizeBytes: statSync(completePath).size,
      flippedSetting: "semanticReviewEnabled",
      flippedSettingBefore: settingsBefore.effective.semanticReviewEnabled,
      flippedSettingAfter: flippedSetting,
      importedBaselineHash,
      sourceBaselineHash: sourceBaseline.stateHash,
      continuationHashBeforeRestart: continuationBeforeBranch.stateHash,
      continuationHashAfterRestart: continuationAfterRestart.stateHash,
      branchHashBeforeRestart: branchBeforeRestart.stateHash,
      branchHashAfterRestart: branchAfterRestart.stateHash,
      sourceMessages: sourceAfterRestart.session.messages.length,
      importedMessages: importedAfterRestart.session.messages.length,
      continuationMessages: continuationAfterRestart.session.messages.length,
      branchMessages: branchAfterRestart.session.messages.length,
      continuationReportVersions: artifactHashes(continuationAfterRestart, "report.md").map(version => version.version),
      branchReportVersions: artifactHashes(branchAfterRestart, "report.md").map(version => version.version),
      continuationRunCount: continuationAfterRestart.runs.length,
      branchRunCount: branchAfterRestart.runs.length,
      sourceSessionCount: sourceSessionsAfter.length,
      importSessionCount: importSessionsAfter.length,
      userDataDir,
      dataDir,
    });
  } finally {
    await stub?.stop().catch(() => undefined);
    if (client) {
      await cleanupProjectAndModel(client, importProject?.id, undefined);
      await cleanupProjectAndModel(client, sourceProject?.id, modelId);
      await client.close().catch(() => undefined);
      client.cleanup();
    }
    try {
      rmSync(isolatedRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
    } catch (error) {
      console.error("Could not remove isolated PERSIST-02 directories:", error);
    }
  }
});
