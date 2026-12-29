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

import { existsSync, rmSync, statSync } from "node:fs";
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
  recordEnvironment,
  registerModel,
  reloadAndOpenSession,
  requirePackagedEnvironment,
  screenshot,
  sendPromptAndWaitRun,
  sha256File,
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

function packageSession(pkg: ParsedPackage): Record<string, any> {
  const sessions = Array.isArray(pkg.records.sessions) ? pkg.records.sessions as Array<Record<string, any>> : [];
  expect(sessions.length, "package carries exactly one source session").toBe(1);
  return sessions[0]!;
}

function packageRunEventSummary(session: Record<string, any>): Map<string, { main: number; total: number; streamShape: string[] }> {
  const summaries = new Map<string, { main: number; total: number; streamShape: string[] }>();
  for (const run of Array.isArray(session.runs) ? session.runs as Array<Record<string, any>> : []) {
    summaries.set(String(run.id), { main: 0, total: 0, streamShape: [] });
  }
  for (const runEvents of Array.isArray(session.runEvents) ? session.runEvents as Array<Record<string, any>> : []) {
    const streams = Array.isArray(runEvents.streams) ? runEvents.streams as Array<Record<string, any>> : [];
    let main = 0;
    let total = 0;
    const streamShape: string[] = [];
    for (const stream of streams) {
      const count = Array.isArray(stream.events) ? stream.events.length : 0;
      const streamId = String(stream.streamId ?? "main");
      if (streamId === "main") main += count;
      total += count;
      if (count > 0) {
        const kind = streamId === "main" ? "main"
          : streamId.startsWith("subagent-") ? "subagent"
            : streamId.startsWith("tool-") ? "tool" : "other";
        streamShape.push(`${kind}:${count}`);
      }
    }
    summaries.set(String(runEvents.runId), { main, total, streamShape: streamShape.sort() });
  }
  return summaries;
}

function sortedRunSummary(runs: Array<Record<string, any>>): Array<Record<string, any>> {
  return runs
    .map(run => ({
      prompt: run.prompt,
      status: run.status,
      eventCount: run.eventCount ?? run.eventsCount ?? 0,
      totalEventsCount: run.totalEventsCount ?? 0,
      streamShape: run.streamShape ?? [],
    }))
    .sort((left, right) => String(left.prompt).localeCompare(String(right.prompt))
      || String(left.status).localeCompare(String(right.status))
      || Number(left.eventCount) - Number(right.eventCount));
}

function expectCaptureMatchesPackage(pkg: ParsedPackage, capture: SessionStateCapture): void {
  const session = packageSession(pkg);
  const pkgMessages = Array.isArray(session.messages) ? session.messages as Array<Record<string, any>> : [];
  expect(capture.session.messages.map(message => ({ role: message.role, content: message.content })),
    "imported messages must match the package transcript").toEqual(
    pkgMessages.map(message => ({ role: message.role, content: message.content })),
  );

  const pkgArtifacts = Array.isArray(pkg.records.artifacts) ? pkg.records.artifacts as Array<Record<string, any>> : [];
  const pkgVersions = pkgArtifacts.flatMap(artifact => (Array.isArray(artifact.versions) ? artifact.versions as Array<Record<string, any>> : [])
    .map(version => ({
      artifactName: String(artifact.name),
      version: Number(version.version),
      contentHash: String(version.content?.hash ?? ""),
    }))).sort((left, right) => left.artifactName.localeCompare(right.artifactName) || left.version - right.version);
  const importedVersions = capture.artifactVersions.map(version => ({
    artifactName: String(version.artifactName),
    version: Number(version.version),
    contentHash: String(version.contentSha256),
  })).sort((left, right) => left.artifactName.localeCompare(right.artifactName) || left.version - right.version);
  expect(importedVersions, "imported artifact versions and content must match the package objects").toEqual(pkgVersions);
  expect(pkgVersions.length, "package must carry artifact versions").toBeGreaterThan(0);

  const pkgWorkspace = (Array.isArray(session.workspace) ? session.workspace as Array<Record<string, any>> : [])
    .map(file => ({ path: String(file.path), size: Number(file.size ?? 0), contentHash: String(file.objectPath) }))
    .sort((left, right) => left.path.localeCompare(right.path));
  const importedWorkspace = capture.workspace
    .map(file => ({ path: String(file.path), size: Number(file.size ?? 0), contentHash: String(file.diskSha256) }))
    .sort((left, right) => left.path.localeCompare(right.path));
  expect(importedWorkspace, "imported workspace files must match package files byte for byte").toEqual(pkgWorkspace);
  expect(pkgWorkspace.some(file => file.path === "side-notes.md"), "uploaded attachment is part of the package").toBe(true);

  const pkgRunEvents = packageRunEventSummary(session);
  const pkgRuns = (Array.isArray(session.runs) ? session.runs as Array<Record<string, any>> : [])
    .map(run => {
      const summary = pkgRunEvents.get(String(run.id)) ?? { main: 0, total: 0, streamShape: [] };
      return {
        prompt: run.prompt,
        status: run.status,
        eventCount: summary.main,
        totalEventsCount: summary.total,
        streamShape: summary.streamShape,
      };
    });
  const importedRuns = capture.runs.map(run => ({
    prompt: run.prompt,
    status: run.status,
    eventCount: run.eventsCount,
    totalEventsCount: run.totalEventsCount,
    streamShape: (Array.isArray(run.streams) ? run.streams as Array<Record<string, any>> : [])
      .map(stream => `${String(stream.kind)}:${Number(stream.eventsCount)}`)
      .sort(),
  }));
  expect(sortedRunSummary(importedRuns), "imported runs, main events, and all event streams must match the package").toEqual(sortedRunSummary(pkgRuns));
  expect(capture.runs.length, "package carries two main runs").toBe(2);
  for (const run of capture.runs) {
    expect(Number(run.eventsCount), `run ${String(run.id)} carries persisted main-stream events`).toBeGreaterThan(0);
    expect(Number(run.totalEventsCount), `run ${String(run.id)} carries persisted stream events`).toBeGreaterThanOrEqual(Number(run.eventsCount));
  }

  const pkgTrajectory = session.trajectory?.index ?? {};
  const pkgEntries = Array.isArray(pkgTrajectory.entries) ? pkgTrajectory.entries.length : 0;
  const pkgAgents = Array.isArray(pkgTrajectory.agents) ? pkgTrajectory.agents.length : 0;
  expect(capture.trajectory.entries, "imported trajectory entry count must match the package").toBe(pkgEntries);
  expect(capture.trajectory.agents, "imported trajectory agent count must match the package").toBe(pkgAgents);
  expect(capture.trajectory.entries, "source session recorded trajectory entries").toBeGreaterThan(0);

  expect(capture.ideaTree.hasIdeaTreeRun, "deterministic turn does not start an idea-tree run").toBe(false);
  expect(capture.ideaTree.nodes, "idea-tree node count is zero without a run").toBe(0);

  const snapshot = capture.session.researchSnapshot as Record<string, any>;
  expect(snapshot.role, "importing creates a read-only evidence snapshot").toBe("imported_snapshot");
  expect(snapshot.state, "imported snapshot is ready").toBe("ready");
  expect(snapshot.exportLevel, "complete package records the complete export level").toBe("complete");
  expect(snapshot.packageChecksum, "snapshot records the package checksum").toBe(pkg.checksum);
  expect(snapshot.continuationAvailable, "complete import remains continuable").toBe(true);
  expect(capture.snapshotFile, "imported snapshot is stored on disk").not.toBeNull();
  expect(capture.snapshotFile!.sha256, "stored snapshot bytes match snapshotChecksum").toBe(snapshot.snapshotChecksum);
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
  expect(Object.values(receipt.sessionMapping ?? {}), "session mapping points at the imported session").toContain(
    String(receipt.importedSessionIds[0]),
  );
}

/**
 * E2E-META
 * Purpose: Verify a complete research package imported through the packaged Windows UI restores every persisted item and keeps the read-only evidence snapshot intact across a full application restart.
 * Steps:
 *   1. Launch the packaged Windows client with isolated userData/data directories, register a local deterministic scripted model and create a source project/session with two turns, two report.md versions, a subagent artifact and an uploaded attachment.
 *   2. Export a complete package through the UI, inspect it, import it through the UI into a fresh project, and record the receipt, manifest, messages, artifacts, versions, workspace bytes, runs, run events, trajectory, idea-tree and snapshot file.
 *   3. Close the packaged client, relaunch it with the same userData/data directories and capture the imported session again.
 *   4. Verify the package, manifest, versions, references, files, counts and read-only UI state are identical before and after restart.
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
test("PKG-PERSIST-01 packaged import restores the complete package across restart", { tag: tags }, async ({}, info) => {
  const environment = requirePackagedEnvironment(info);
  const stamp = Date.now();
  const sourceProjectName = `PKG-PERSIST-01 source ${stamp}`;
  const sourceTitle = `PKG-PERSIST-01 来源会话 ${stamp}`;
  const importProjectName = `PKG-PERSIST-01 import ${stamp}`;
  const sourcePrompt = "整理来源笔记并写出第一版报告，随后修订为第二版并声明产物；同时委派一个子任务整理来源笔记。";
  const followUpPrompt = "保留两版报告，补一句后续说明并保留全部附件。";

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
    { tool: "write_file", arguments: { path: "report.md", content: "# Report v1\n\nFirst synthesized version for PERSIST-01.\n" } },
    { tool: "declare_artifact", arguments: { path: "report.md" } },
    { tool: "write_file", arguments: { path: "report.md", content: "# Report v2\n\nSecond synthesized version for PERSIST-01.\n" } },
    { tool: "declare_artifact", arguments: { path: "report.md", force_new_version: true } },
    { text: "第一轮完成：已整理来源笔记，并声明 report.md 的两版产物。" },
  ], [
    { text: "第二轮补充：两版报告保留，来源笔记与附件均在会话工作区。" },
  ]];

  const subagentSteps = [[
    { tool: "write_file", arguments: { path: "source-notes.md", content: "# Source notes\n\nChild task gathered deterministic source notes for PERSIST-01.\n" } },
    { tool: "declare_artifact", arguments: { path: "source-notes.md" } },
    { text: "子任务完成，已写入并声明 source-notes.md。" },
  ]];

  let stub: ScriptedModel | undefined;
  let client: PackagedClientHandle | undefined;
  let sourceProject: { id: string; name: string; firstSession: { id: string } } | undefined;
  let importProject: { id: string; name: string; firstSession: { id: string } } | undefined;
  let modelId: string | undefined;
  let modelName = "";
  const isolatedRoot: string = createPackagedTestDirectory("m08-persist01-");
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

    modelName = `PKG-PERSIST-01 local ${stamp}`;
    const model = await registerModel(client, { apiToken: stub.apiToken, baseUrl: stub.baseUrl, model: stub.model, name: modelName });
    modelId = model.id;

    const created = await createProjectAndSession(client, { projectName: sourceProjectName, sessionTitle: sourceTitle, modelId });
    sourceProject = created.project;
    const sourceId = created.session.id;
    await disableAutomaticReview(client, sourceId);
    await reloadAndOpenSession(win, sourceProjectName, sourceTitle, sourceId);
    await ensureModelSelectedInWindow(win, modelId);
    await ensureFullAccessPermission(win);
    await uploadWorkspaceFile(client, sourceId, "side-notes.md", "# Side notes\n\nUploaded attachment for PKG-PERSIST-01.\n");

    const firstRun = await sendPromptAndWaitRun(client, win, sourceId, sourcePrompt);
    expect(firstRun.status, "first scripted run must complete").toBe("completed");
    await expect.poll(async () => (await readArtifacts(client!, sourceId)).filter(artifact => artifact.name === "report.md").length, {
      timeout: 30_000,
      message: "report.md artifact should be declared",
    }).toBe(1);
    await expect.poll(async () => {
      const artifacts = await readArtifacts(client!, sourceId);
      const report = artifacts.find(artifact => artifact.name === "report.md");
      return report ? (await readArtifactVersions(client!, sourceId, report.id)).length : 0;
    }, { timeout: 30_000, message: "report.md should have two declared versions" }).toBe(2);
    const reportAfterFirst = (await readArtifacts(client, sourceId)).find(artifact => artifact.name === "report.md");
    expect(reportAfterFirst, "report.md artifact must exist").toBeTruthy();
    const versions = await readArtifactVersions(client, sourceId, reportAfterFirst!.id);
    expect(versions.map(version => version.version).sort()).toEqual([1, 2]);
    expect(await readArtifactContent(client, sourceId, String(versions.find(version => version.version === 1)!.id))).toContain("Report v1");
    expect(await readArtifactContent(client, sourceId, String(versions.find(version => version.version === 2)!.id))).toContain("Report v2");
    expect((await readArtifacts(client, sourceId)).some(artifact => artifact.name === "source-notes.md"), "subagent artifact exists").toBe(true);
    expect(stub.calls.some(call => call.route === "subagent" && call.tool === "write_file"), "subagent write_file should execute").toBe(true);
    expect(stub.calls.some(call => call.route === "main" && call.tool === "task"), "main run should delegate a task").toBe(true);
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
    await waitForConversationSettled(win);
    const sourceBefore = await readSession(client, sourceId);
    expect(messageList(sourceBefore).length).toBe(4);
    writeEvidence(info, "source/session.json", sourceBefore);
    await screenshot(info, win, "screenshots/source-before-export.png");

    const completePath = info.outputPath("exports", "complete.sdresearch");
    await exportPackageThroughUi(info, win, client, "complete", completePath);
    const complete = extractPackage(completePath);
    const completeInspect = await inspectPackage(client, sourceProject.id, complete);
    writeEvidence(info, "packages/complete-inspect.json", completeInspect);
    writeEvidence(info, "packages/complete-manifest.json", complete.manifest);
    expect(complete.manifest.exportProfile?.level, "exported package is complete").toBe("complete");
    expect(complete.manifest.inventory, "inspection inventory equals the extracted inventory").toEqual(complete.inventory);

    importProject = await createProject(client, importProjectName);
    const importProjectId = importProject.id;
    const importProjectSessionId = importProject.firstSession.id;
    expect((await listProjectSessions(client, importProjectId)).length, "import project starts with one empty baseline session").toBe(1);
    await win.reload({ waitUntil: "domcontentloaded" });
    await expect(win.locator("button.side-import-button"), "sidebar import entry loads after refresh").toBeAttached({ timeout: 60_000 });
    const imported = await importPackageThroughUi(client, win, importProjectId, completePath);
    expect(imported.status, `UI import failed: ${JSON.stringify(imported.receipt)}`).toBe(201);
    const importedSessionId = String(imported.receipt.importedSessionIds[0]);
    expect(imported.receipt.importedSessionIds, "UI import returns one imported session").toHaveLength(1);
    expectReceiptMatchesPackage(complete, imported.receipt);
    await expect(win.locator("main[data-session-id]"), "UI opens the imported snapshot").toHaveAttribute("data-session-id", importedSessionId, { timeout: 30_000 });
    await waitForSnapshotReadOnly(win);
    await screenshot(info, win, "screenshots/imported-readonly.png");
    await attachEvidence(info, "imported-readonly", "screenshots/imported-readonly.png", "image/png");
    writeEvidence(info, "import/receipt.json", imported.receipt);

    const importedSession = await readSession(client, importedSessionId);
    const importedTitle = importedSession.title;
    expect(importedSession.researchSnapshot?.role, "import creates an imported snapshot").toBe("imported_snapshot");
    expect(importedSession.researchSnapshot?.state, "imported snapshot is ready").toBe("ready");
    expect(messageList(importedSession).length, "imported snapshot carries four messages").toBe(4);

    const importSessionsBefore = await listProjectSessions(client, importProjectId);
    expect(importSessionsBefore.length, "import project has exactly baseline + imported session").toBe(2);
    expect(importSessionsBefore.filter(session => session.researchSnapshot?.role === "imported_snapshot").length, "no hidden imported copies").toBe(1);
    expect(importSessionsBefore.map(session => session.id)).toEqual(expect.arrayContaining([importProjectSessionId, importedSessionId]));
    writeEvidence(info, "import/sessions-before-restart.json", importSessionsBefore);
    writeEvidence(info, "import/session-before-restart.json", importedSession);

    const snapshotPathBefore = join(dataDir, String(importedSession.researchSnapshot?.storagePath ?? ""));
    expect(existsSync(snapshotPathBefore), "stored snapshot file exists on disk").toBe(true);
    const snapshotPackage = extractPackage(snapshotPathBefore);
    expect(snapshotPackage.checksum, "stored snapshot checksum equals snapshotChecksum").toBe(String(importedSession.researchSnapshot?.snapshotChecksum));
    expect(snapshotPackage.manifest.inventory, "stored snapshot preserves the manifest inventory").toEqual(complete.manifest.inventory);
    writeEvidence(info, "import/snapshot-file.json", {
      path: snapshotPathBefore,
      size: statSync(snapshotPathBefore).size,
      sha256: sha256File(snapshotPathBefore),
      checksum: snapshotPackage.checksum,
      manifestOmissions: snapshotPackage.manifest.omissions,
    });

    const beforeRestart = await captureSessionState(client, importProjectId, importedSessionId);
    expectCaptureMatchesPackage(complete, beforeRestart);
    writeEvidence(info, "restart/state-before.json", beforeRestart);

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

    const importSessionsAfter = await listProjectSessions(client, importProjectId);
    expect(importSessionsAfter.map(session => session.id).sort(), "restart preserves exactly the same project sessions").toEqual(
      importSessionsBefore.map(session => session.id).sort(),
    );
    expect(importSessionsAfter.length, "restart does not duplicate imported sessions").toBe(2);
    expect(importSessionsAfter.filter(session => session.researchSnapshot?.role === "imported_snapshot").length, "still exactly one imported snapshot").toBe(1);

    await openSessionThroughSidebar(win, importProjectName, importedTitle, importedSessionId, { expectComposer: false });
    await expect(win.locator("main[data-session-id]"), "imported snapshot opens from the sidebar after restart").toHaveAttribute(
      "data-session-id",
      importedSessionId,
      { timeout: 30_000 },
    );
    await waitForSnapshotReadOnly(win);
    await expect(win.getByText("第一轮完成：已整理来源笔记，并声明 report.md 的两版产物。").first(), "restored transcript is visible").toBeVisible({ timeout: 20_000 });
    await screenshot(info, win, "screenshots/imported-after-restart.png");
    await attachEvidence(info, "imported-after-restart", "screenshots/imported-after-restart.png", "image/png");

    const afterRestart = await captureSessionState(client, importProjectId, importedSessionId);
    writeEvidence(info, "restart/state-after.json", afterRestart);
    expect(afterRestart.stateHash, "persisted session state hash is unchanged across restart").toBe(beforeRestart.stateHash);
    expect(afterRestart.session.messages, "messages are unchanged across restart").toEqual(beforeRestart.session.messages);
    expect(afterRestart.artifactVersions, "artifact versions and contents are unchanged across restart").toEqual(beforeRestart.artifactVersions);
    expect(afterRestart.workspace, "workspace files and on-disk hashes are unchanged across restart").toEqual(beforeRestart.workspace);
    expect(afterRestart.runs, "runs and run-event hashes are unchanged across restart").toEqual(beforeRestart.runs);
    expect(afterRestart.trajectory, "trajectory is unchanged across restart").toEqual(beforeRestart.trajectory);
    expect(afterRestart.ideaTree, "idea-tree graph is unchanged across restart").toEqual(beforeRestart.ideaTree);
    expect(afterRestart.settings, "session settings are unchanged across restart").toEqual(beforeRestart.settings);
    expect(afterRestart.snapshotFile, "snapshot file bytes are unchanged across restart").toEqual(beforeRestart.snapshotFile);
    expect(afterRestart.session.researchSnapshot, "research snapshot metadata is unchanged across restart").toEqual(beforeRestart.session.researchSnapshot);
    expect(afterRestart.session.researchSnapshot?.role, "snapshot remains read-only after restart").toBe("imported_snapshot");
    expect(afterRestart.ideaTree.nodes, "idea-tree node count remains zero").toBe(0);
    expect(afterRestart.runs.reduce((total, run) => total + Number(run.eventsCount ?? 0), 0),
      "persisted run-event count remains non-zero").toBeGreaterThan(0);
    writeEvidence(info, "restart/session-after.json", await readSession(client, importedSessionId));

    writeEvidence(info, "summary.json", {
      status: "passed",
      layer: "W-d",
      sourceProjectId: sourceProject.id,
      sourceSessionId: sourceId,
      importProjectId,
      importedSessionId,
      importedSessionTitle: importedTitle,
      modelId,
      modelName,
      packageSha256: complete.checksum,
      packageSizeBytes: statSync(completePath).size,
      manifestInventoryEntries: complete.inventory.length,
      manifestOmissions: complete.manifest.omissions ?? [],
      receiptOmissions: imported.receipt.omissions ?? [],
      messagesBefore: beforeRestart.session.messages.length,
      messagesAfter: afterRestart.session.messages.length,
      artifactVersionsBefore: beforeRestart.artifactVersions.length,
      artifactVersionsAfter: afterRestart.artifactVersions.length,
      workspaceFilesBefore: beforeRestart.workspace.length,
      workspaceFilesAfter: afterRestart.workspace.length,
      runsBefore: beforeRestart.runs.length,
      runsAfter: afterRestart.runs.length,
      runEventsBefore: beforeRestart.runs.reduce((total, run) => total + Number(run.eventsCount ?? 0), 0),
      runEventsAfter: afterRestart.runs.reduce((total, run) => total + Number(run.eventsCount ?? 0), 0),
      ideaTreeNodes: afterRestart.ideaTree.nodes,
      snapshotChecksum: afterRestart.snapshotFile?.sha256,
      stateHashBefore: beforeRestart.stateHash,
      stateHashAfter: afterRestart.stateHash,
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
      console.error("Could not remove isolated PERSIST-01 directories:", error);
    }
  }
});
