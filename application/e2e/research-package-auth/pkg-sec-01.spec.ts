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

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, parse } from "node:path";

import { expect, test, type Page } from "@playwright/test";

import {
  createPackagedTestDirectory,
  ensureFullAccessPermission,
  ensureModelSelectedInWindow,
  launchPackagedClient,
  type PackagedClientHandle,
} from "../support.ts";
import { scriptedModel, type ScriptedModel } from "../../../test/helpers/scripted-model.ts";
import {
  appendTarGzipEntry,
  attachEvidence,
  cleanupProjectAndModel,
  closeImportDialog,
  createProject,
  createProjectAndSession,
  disableAutomaticReview,
  exportPackageThroughUi,
  findNamedEntries,
  importPackageBytes,
  importValidPackageThroughUi,
  listProjectSessions,
  listUploadDirectories,
  openImportDialog,
  readSession,
  recordEnvironment,
  registerModel,
  reloadAndOpenSession,
  requirePackagedEnvironment,
  screenshot,
  sendPromptAndWaitRun,
  sha256File,
  snapshotTree,
  waitForConversationSettled,
  waitForSnapshotReadOnly,
  writeEvidence,
  type ProjectRecord,
  type SessionRecord,
  type TarMutation,
  type TreeEntry,
} from "./support.ts";

const tags = ["@category:e2e", "@os:windows", "@arch:amd64", "@model:mock", "@sandbox:none", "@suite:m08-auth"];

function messageList(session: { messages?: unknown[] }): Array<Record<string, any>> {
  return Array.isArray(session.messages) ? session.messages as Array<Record<string, any>> : [];
}

function filesOf(tree: TreeEntry[]): string[] {
  return tree.filter(entry => entry.kind === "file").map(entry => entry.path).sort();
}

interface MaliciousVariant {
  name: string;
  attack: string;
  mutation: TarMutation;
  /** Sentence the server must put in the refusal, and the UI must surface. */
  expectedSnippet: string;
  expectedPattern: RegExp;
}

/**
 * E2E-META
 * Purpose: Verify Windows packaged research-package import refuses archive path traversal, absolute paths and link entries without writing outside the target data directory, without polluting projects/sessions or leaving staged packages, and still imports a valid package afterwards.
 * Steps:
 *   1. Launch the packaged Windows client with isolated userData/data directories, export a valid complete package from a real source session, and create an empty target project whose parent directory holds an outside sentinel.
 *   2. Build gzip(tar) variants of the valid package by appending a `../` entry, a POSIX absolute entry, a Windows drive-absolute entry, a symlink entry and a hardlink entry.
 *   3. For each variant, inspect it through the Import dialog and also import it directly through the API; assert HTTP 400 `RESEARCH_PACKAGE_INVALID`, the refusal sentence, a disabled Import action, no project/session/message growth, no residual upload directory, no new files in the target data directory, an unchanged outside sentinel, and no file at the drive-root sentinel paths.
 *   4. Import the untouched valid package through the UI into the same target project; assert HTTP 201, one new read-only snapshot session, the original baseline session still empty, no residual uploads, and the sentinel still unchanged.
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
test("PKG-SEC-01 malicious research packages are rejected without writing outside the target data directory", { tag: tags }, async ({}, info) => {
  const environment = requirePackagedEnvironment(info);
  const stamp = Date.now();
  const sourceProjectName = `PKG-SEC-01 source ${stamp}`;
  const sourceTitle = `PKG-SEC-01 来源会话 ${stamp}`;
  const targetProjectName = `PKG-SEC-01 target ${stamp}`;
  const targetSessionTitle = "PKG-SEC-01 baseline";
  const sentinelName = `pkg-sec-01-traversal-sentinel-${stamp}.txt`;
  const absoluteSentinelName = `pkg-sec-01-absolute-sentinel-${stamp}.txt`;
  const windowsSentinelName = `pkg-sec-01-windows-absolute-${stamp}.txt`;
  const sentinelBefore = `outside-data-sentinel-before-${stamp}\n`;
  const sourcePrompt = "写入并声明 auth-source.md，作为 PKG-SEC-01 的合成来源。";

  const mainSteps = [[
    { tool: "write_file", arguments: { path: "auth-source.md", content: `# AUTH source ${stamp}\n\nSynthetic source workspace for PKG-SEC-01.\n` } },
    { tool: "declare_artifact", arguments: { path: "auth-source.md" } },
    { text: "来源会话已写入并声明 auth-source.md。" },
  ]];

  let stub: ScriptedModel | undefined;
  let client: PackagedClientHandle | undefined;
  let sourceProject: ProjectRecord | undefined;
  let targetProject: ProjectRecord | undefined;
  let sourceId: string | undefined;
  let targetSessionId: string | undefined;
  let modelId: string | undefined;
  const isolatedRoot = createPackagedTestDirectory("m08-sec01-");
  const userDataDir = join(isolatedRoot, "userData");
  const dataDir = join(isolatedRoot, "data");
  const sentinelPath = join(isolatedRoot, sentinelName);
  const driveRoot = parse(isolatedRoot).root;
  // A leading `/` resolves against the drive of the process that handles the
  // tar entry, while `SD_E2E_TEMP_ROOT` may live on another drive (the L5
  // workflow maps it to S:). Cover every drive root the client, the runner
  // or the isolated test directory can resolve an absolute entry against.
  const rootDirectories = [...new Set([
    driveRoot,
    parse(process.cwd()).root,
    parse(environment.executable).root,
  ])];
  const rootSentinelPaths = (name: string): string[] => rootDirectories.map(root => join(root, name));
  const posixRootSentinels = rootSentinelPaths(absoluteSentinelName);
  const windowsRootSentinels = rootSentinelPaths(windowsSentinelName);
  const posixRootSentinel = posixRootSentinels[0] ?? join(driveRoot, absoluteSentinelName);
  const windowsRootSentinel = windowsRootSentinels[0] ?? join(driveRoot, windowsSentinelName);
  const windowsAbsoluteEntryPath = `${driveRoot.replaceAll("\\", "/")}${windowsSentinelName}`;

  try {
    mkdirSync(isolatedRoot, { recursive: true });
    writeFileSync(sentinelPath, sentinelBefore, "utf8");
    const sentinelShaBefore = sha256File(sentinelPath);

    stub = await scriptedModel(mainSteps, [], { captureContext: true });
    client = await launchPackagedClient({
      windowsL5: info,
      windowSize: { width: 1440, height: 960 },
      skipWizard: true,
      userDataDir,
      dataDir,
    });
    const win = client.window;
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
      sentinelPath,
      rootDirectories,
      posixRootSentinels,
      windowsRootSentinels,
    });

    expect(posixRootSentinels.filter(path => existsSync(path)), "drive-root POSIX sentinels must not exist before the test").toEqual([]);
    expect(windowsRootSentinels.filter(path => existsSync(path)), "drive-root Windows sentinels must not exist before the test").toEqual([]);

    const modelName = `PKG-SEC-01 local ${stamp}`;
    const model = await registerModel(client, { apiToken: stub.apiToken, baseUrl: stub.baseUrl, model: stub.model, name: modelName });
    modelId = model.id;

    const created = await createProjectAndSession(client, { projectName: sourceProjectName, sessionTitle: sourceTitle, modelId });
    sourceProject = created.project;
    sourceId = created.session.id;
    await disableAutomaticReview(client, sourceId);
    await reloadAndOpenSession(win, sourceProjectName, sourceTitle, sourceId);
    await ensureModelSelectedInWindow(win, modelId);
    await ensureFullAccessPermission(win);
    const sourceRun = await sendPromptAndWaitRun(client, win, sourceId, sourcePrompt);
    expect(sourceRun.status, "source scripted run must complete").toBe("completed");
    await expect.poll(async () => messageList(await readSession(client!, sourceId!)).length, {
      timeout: 30_000,
      message: "source session should contain one user turn and one assistant reply",
    }).toBe(2);
    await waitForConversationSettled(win);
    writeEvidence(info, "source/session.json", await readSession(client, sourceId));

    const validPath = info.outputPath("packages", "valid-source.sdresearch");
    await exportPackageThroughUi(info, win, client, "complete", validPath);
    const validBytes = readFileSync(validPath);
    expect(validBytes.byteLength, "exported valid package must not be empty").toBeGreaterThan(0);
    writeEvidence(info, "packages/valid-source.json", {
      path: validPath,
      sizeBytes: statSync(validPath).size,
      sha256: sha256File(validPath),
    });

    targetProject = await createProject(client, targetProjectName);
    targetSessionId = targetProject.firstSession.id;
    await apiJsonSessionRename(client, targetSessionId, targetSessionTitle);
    const targetSessionsBefore = await listProjectSessions(client, targetProject.id);
    expect(targetSessionsBefore.map(session => session.id), "target project starts with one empty baseline session").toEqual([targetSessionId]);
    expect(messageList(await readSession(client, targetSessionId)), "baseline target session starts without messages").toEqual([]);
    writeEvidence(info, "security/target-project-before.json", {
      project: targetProject,
      sessions: targetSessionsBefore,
      baselineMessages: messageList(await readSession(client, targetSessionId)),
    });

    await win.reload({ waitUntil: "domcontentloaded" });
    await expect(win.locator("button.side-import-button"), "sidebar import entry loads after refresh").toBeAttached({ timeout: 60_000 });

    const topLevelBefore = readdirSync(isolatedRoot).sort();
    const treeBefore = snapshotTree(client.dataDir);
    writeEvidence(info, "security/target-data-dir-tree-before.json", {
      root: client.dataDir,
      ...treeBefore,
    });
    const filesBefore = new Set(filesOf(treeBefore.entries));
    expect(listUploadDirectories(client.dataDir), "no package upload directory exists before the malicious attempts").toEqual([]);

    const variants: MaliciousVariant[] = [
      {
        name: "traversal",
        attack: "tar entry path uses ../ to target a sentinel outside the data directory",
        mutation: {
          path: `../${sentinelName}`,
          type: "0",
          content: Buffer.from(`malicious traversal payload ${stamp}\n`, "utf8"),
        },
        expectedSnippet: "Unsafe research package path",
        expectedPattern: /Unsafe research package path/u,
      },
      {
        name: "absolute-posix",
        attack: "tar entry path is POSIX-absolute",
        mutation: {
          path: `/${absoluteSentinelName}`,
          type: "0",
          content: Buffer.from(`malicious absolute payload ${stamp}\n`, "utf8"),
        },
        expectedSnippet: "Unsafe research package path",
        expectedPattern: /Unsafe research package path/u,
      },
      {
        name: "absolute-windows",
        attack: "tar entry path uses a Windows drive-absolute path",
        mutation: {
          path: windowsAbsoluteEntryPath,
          type: "0",
          content: Buffer.from(`malicious windows absolute payload ${stamp}\n`, "utf8"),
        },
        expectedSnippet: "File is not listed in the package inventory",
        expectedPattern: /File is not listed in the package inventory/u,
      },
      {
        name: "symlink",
        attack: "tar entry is a symbolic link",
        mutation: {
          path: "pkg-sec-01-symlink",
          type: "2",
          linkName: `../pkg-sec-01-symlink-target-${stamp}.txt`,
        },
        expectedSnippet: "Research package contains a non-regular file",
        expectedPattern: /Research package contains a non-regular file/u,
      },
      {
        name: "hardlink",
        attack: "tar entry is a hard link",
        mutation: {
          path: "pkg-sec-01-hardlink",
          type: "1",
          linkName: "README.md",
        },
        expectedSnippet: "Research package contains a non-regular file",
        expectedPattern: /Research package contains a non-regular file/u,
      },
    ];

    const attempts: Array<Record<string, any>> = [];
    for (const variant of variants) {
      const variantPath = info.outputPath("packages", `malicious-${variant.name}.sdresearch`);
      mkdirSync(join(variantPath, ".."), { recursive: true });
      const variantBytes = appendTarGzipEntry(validBytes, variant.mutation);
      writeFileSync(variantPath, variantBytes);
      writeEvidence(info, `packages/malicious-${variant.name}.sdresearch`, variantBytes);
      const variantMeta = {
        name: variant.name,
        attack: variant.attack,
        path: variantPath,
        sizeBytes: variantBytes.byteLength,
        sha256: sha256File(variantPath),
        expectedSnippet: variant.expectedSnippet,
      };

      await openImportDialog(win);
      const dialog = win.getByRole("dialog", { name: /^(导入会话|Import conversation)$/u });
      await dialog.locator(".research-import-select").selectOption(targetProject.id);
      const inspectPromise = win.waitForResponse(response =>
        response.request().method() === "POST"
        && new URL(response.url()).pathname.endsWith("/research-package/inspect"),
      { timeout: 60_000 });
      await dialog.locator(".research-package-upload-input").setInputFiles(variantPath);
      const inspectResponse = await inspectPromise;
      const uiStatus = inspectResponse.status();
      // Electron drops the response body from the inspector cache as soon as the
      // renderer handles the refusal, so the JSON answer is not always readable
      // here. The refusal body is asserted on the direct import below; the UI
      // must still surface the same server sentence.
      let uiBody: Record<string, any> = {};
      try {
        const text = await inspectResponse.text();
        if (text) uiBody = JSON.parse(text) as Record<string, any>;
      } catch {
        uiBody = {};
      }
      expect(uiStatus, `${variant.name}: UI inspect must be refused with HTTP 400`).toBe(400);
      const errorAlert = dialog.locator(".research-package-error");
      await expect(errorAlert, `${variant.name}: refusal must be visible in the Import dialog`).toBeVisible({ timeout: 20_000 });
      const uiErrorText = (await errorAlert.innerText()).trim();
      expect(uiErrorText, `${variant.name}: UI refusal must surface the server sentence`).toContain(variant.expectedSnippet);
      await expect(dialog.getByRole("button", { name: /^(导入|Import)$/u }), `${variant.name}: Import must stay disabled`).toBeDisabled();
      await expect(dialog.locator(".research-package-upload-input"), `${variant.name}: dialog should leave its busy state`).toBeEnabled({ timeout: 10_000 });
      const uiScreenshot = await screenshot(info, win, `screenshots/rejected-${variant.name}.png`);
      await closeImportDialog(win);

      const direct = await importPackageBytes(client, targetProject.id, targetSessionId, variantBytes);
      expect(direct.status, `${variant.name}: direct import must be refused with HTTP 400`).toBe(400);
      expect(direct.body.code, `${variant.name}: direct import refusal code`).toBe("RESEARCH_PACKAGE_INVALID");
      expect(String(direct.body.error ?? ""), `${variant.name}: direct import refusal sentence`).toMatch(variant.expectedPattern);

      const sessionsAfter = await listProjectSessions(client, targetProject.id);
      expect(sessionsAfter.map(session => session.id), `${variant.name}: rejected import must not add or remove sessions`).toEqual([targetSessionId]);
      const targetSessionAfter = await readSession(client, targetSessionId);
      expect(messageList(targetSessionAfter), `${variant.name}: rejected import must not append messages to the baseline session`).toEqual([]);
      const uploadsAfter = listUploadDirectories(client.dataDir);
      expect(uploadsAfter, `${variant.name}: rejected inspect/import must not leave staged packages`).toEqual([]);
      const treeAfter = snapshotTree(client.dataDir);
      const newDataFiles = filesOf(treeAfter.entries).filter(path => !filesBefore.has(path));
      const suspiciousNewFiles = newDataFiles.filter(path =>
        /pkg-sec-01|\.sdresearch$/iu.test(path) || path.startsWith("research-package-uploads/"),
      );
      expect(suspiciousNewFiles, `${variant.name}: rejected package must not create files in the target data directory`).toEqual([]);
      expect(readFileSync(sentinelPath, "utf8"), `${variant.name}: outside sentinel must not be overwritten`).toBe(sentinelBefore);
      expect(sha256File(sentinelPath), `${variant.name}: outside sentinel hash must not change`).toBe(sentinelShaBefore);
      expect(posixRootSentinels.filter(path => existsSync(path)), `${variant.name}: POSIX absolute target must not be written`).toEqual([]);
      expect(windowsRootSentinels.filter(path => existsSync(path)), `${variant.name}: Windows absolute target must not be written`).toEqual([]);
      const namedInIsolatedRoot = findNamedEntries(isolatedRoot, name => /pkg-sec-01/iu.test(name), new Set(["userData"]));
      expect(namedInIsolatedRoot, `${variant.name}: only the pre-created outside sentinel may carry the attack name`).toEqual([sentinelName]);
      expect(readdirSync(isolatedRoot).sort(), `${variant.name}: isolated root must keep its top-level entries`).toEqual(topLevelBefore);

      attempts.push({
        ...variantMeta,
        uiInspect: { status: uiStatus, body: uiBody, errorText: uiErrorText, screenshot: uiScreenshot },
        directImport: { status: direct.status, body: direct.body },
        targetSessions: sessionsAfter.map(session => ({ id: session.id, title: session.title, messageCount: messageList(session).length })),
        baselineMessageCount: messageList(targetSessionAfter).length,
        uploadDirectories: uploadsAfter,
        newDataFiles,
        suspiciousNewFiles,
        sentinel: {
          path: sentinelPath,
          unchanged: true,
          sha256: sha256File(sentinelPath),
        },
        rootSentinelsAbsent: {
          posix: posixRootSentinels.every(path => !existsSync(path)),
          windows: windowsRootSentinels.every(path => !existsSync(path)),
        },
        attackNamesInIsolatedRoot: namedInIsolatedRoot,
        topLevel: readdirSync(isolatedRoot).sort(),
      });
      writeEvidence(info, "security/attempts.json", {
        recordedAt: new Date().toISOString(),
        targetProjectId: targetProject.id,
        targetSessionId,
        attempts,
      });
    }

    const treeAfterRejections = snapshotTree(client.dataDir);
    writeEvidence(info, "security/target-data-dir-tree-after-rejections.json", {
      root: client.dataDir,
      ...treeAfterRejections,
    });
    writeEvidence(info, "security/target-data-dir-diff-after-rejections.json", {
      added: filesOf(treeAfterRejections.entries).filter(path => !filesBefore.has(path)),
      removed: [...filesBefore].filter(path => !filesOf(treeAfterRejections.entries).includes(path)),
    });
    const sessionsAfterRejections = await listProjectSessions(client, targetProject.id);
    expect(sessionsAfterRejections.map(session => session.id), "all rejected packages must leave the target project unpolluted").toEqual([targetSessionId]);
    expect(messageList(await readSession(client, targetSessionId)), "baseline target session must remain empty").toEqual([]);
    expect(listUploadDirectories(client.dataDir), "no staged package directories after all rejections").toEqual([]);
    expect(readFileSync(sentinelPath, "utf8"), "outside sentinel must remain unchanged after all rejections").toBe(sentinelBefore);
    expect(sha256File(sentinelPath), "outside sentinel hash must remain unchanged after all rejections").toBe(sentinelShaBefore);
    expect(posixRootSentinels.filter(path => existsSync(path)), "POSIX absolute targets must remain absent after all rejections").toEqual([]);
    expect(windowsRootSentinels.filter(path => existsSync(path)), "Windows absolute targets must remain absent after all rejections").toEqual([]);
    expect(findNamedEntries(isolatedRoot, name => /pkg-sec-01/iu.test(name), new Set(["userData"])),
      "no attack-named files other than the outside sentinel may exist").toEqual([sentinelName]);
    writeEvidence(info, "security/sessions-after-rejections.json", {
      projectSessions: sessionsAfterRejections,
      baselineSession: await readSession(client, targetSessionId),
    });

    const imported = await importValidPackageThroughUi(client, win, targetProject.id, targetSessionId, validPath);
    expect(imported.status, `valid package import failed: ${JSON.stringify(imported.receipt)}`).toBe(201);
    expect(imported.receipt.importedSessionIds, "valid package import returns one imported session").toHaveLength(1);
    const importedSessionId = imported.importedSessionId;
    expect(imported.receipt.importedSessionIds[0], "persisted receipt names the session the UI opened").toBe(importedSessionId);
    await expect(win.locator("main[data-session-id]"), "UI opens the imported snapshot").toHaveAttribute("data-session-id", importedSessionId, { timeout: 30_000 });
    await waitForSnapshotReadOnly(win);
    const importedScreenshot = await screenshot(info, win, "screenshots/valid-import-readonly.png");
    await attachEvidence(info, "valid-import-readonly", "screenshots/valid-import-readonly.png", "image/png");
    writeEvidence(info, "import/receipt.json", {
      ...imported.receipt,
      receiptSource: imported.responseBodyCaptured ? "http-response-and-disk" : "persisted-disk-receipt",
      receiptPath: imported.receiptPath,
      responseBodyCaptured: imported.responseBodyCaptured,
    });

    const sessionsAfterValidImport = await listProjectSessions(client, targetProject.id);
    expect(sessionsAfterValidImport.map(session => session.id).sort(), "valid import adds exactly one snapshot session")
      .toEqual([importedSessionId, targetSessionId].sort());
    const baselineAfterValidImport = await readSession(client, targetSessionId);
    expect(messageList(baselineAfterValidImport), "valid import must not append messages to the baseline session").toEqual([]);
    const importedSession = await readSession(client, importedSessionId);
    expect(importedSession.researchSnapshot?.role, "valid import creates a read-only evidence snapshot").toBe("imported_snapshot");
    expect(importedSession.researchSnapshot?.state, "imported snapshot is ready for read-only viewing").toBe("ready");
    expect(messageList(importedSession).length, "imported snapshot carries the source messages").toBe(2);

    const treeAfterValidImport = snapshotTree(client.dataDir);
    writeEvidence(info, "security/target-data-dir-tree-after-valid-import.json", {
      root: client.dataDir,
      ...treeAfterValidImport,
    });
    expect(listUploadDirectories(client.dataDir), "valid import must consume its staged package directory").toEqual([]);
    expect(readFileSync(sentinelPath, "utf8"), "outside sentinel must remain unchanged after the valid import").toBe(sentinelBefore);
    expect(sha256File(sentinelPath), "outside sentinel hash must remain unchanged after the valid import").toBe(sentinelShaBefore);
    expect(posixRootSentinels.filter(path => existsSync(path)), "POSIX absolute targets must remain absent after the valid import").toEqual([]);
    expect(windowsRootSentinels.filter(path => existsSync(path)), "Windows absolute targets must remain absent after the valid import").toEqual([]);
    expect(findNamedEntries(isolatedRoot, name => /pkg-sec-01/iu.test(name), new Set(["userData"])),
      "attack-named files other than the outside sentinel must stay absent after the valid import").toEqual([sentinelName]);
    expect(readdirSync(isolatedRoot).sort(), "isolated root must keep its top-level entries after the valid import").toEqual(topLevelBefore);

    writeEvidence(info, "security/sessions-after-valid-import.json", {
      projectSessions: sessionsAfterValidImport,
      baselineSession: baselineAfterValidImport,
      importedSession,
    });
    writeEvidence(info, "security/sentinel.json", {
      path: sentinelPath,
      outsideDataDirectory: true,
      contentBefore: sentinelBefore,
      contentAfter: readFileSync(sentinelPath, "utf8"),
      sha256Before: sentinelShaBefore,
      sha256After: sha256File(sentinelPath),
      unchanged: readFileSync(sentinelPath, "utf8") === sentinelBefore,
      driveRoot,
      rootDirectories,
      posixRootSentinel,
      posixRootSentinelAbsent: !existsSync(posixRootSentinel),
      posixRootSentinels,
      posixRootSentinelsAbsent: posixRootSentinels.every(path => !existsSync(path)),
      windowsRootSentinel,
      windowsRootSentinelAbsent: !existsSync(windowsRootSentinel),
      windowsRootSentinels,
      windowsRootSentinelsAbsent: windowsRootSentinels.every(path => !existsSync(path)),
    });
    writeEvidence(info, "summary.json", {
      status: "passed",
      layer: "W-d",
      sourceProjectId: sourceProject.id,
      sourceSessionId: sourceId,
      targetProjectId: targetProject.id,
      baselineTargetSessionId: targetSessionId,
      importedSessionId,
      modelId,
      modelName,
      packageSha256: sha256File(validPath),
      packageSizeBytes: statSync(validPath).size,
      maliciousAttempts: attempts.map(attempt => ({
        name: attempt.name,
        sha256: attempt.sha256,
        uiStatus: attempt.uiInspect.status,
        directStatus: attempt.directImport.status,
        refusalCode: attempt.uiInspect.body?.code,
      })),
      sentinelPath,
      sentinelSha256Before: sentinelShaBefore,
      sentinelSha256After: sha256File(sentinelPath),
      importedScreenshot,
      validImportInspectStatus: imported.inspectStatus,
      validImportReceiptStatus: imported.status,
      targetSessionsBefore: [targetSessionId],
      targetSessionsAfter: sessionsAfterValidImport.map(session => session.id),
    });
  } finally {
    await stub?.stop().catch(() => undefined);
    if (client) {
      await cleanupProjectAndModel(client, targetProject?.id, undefined);
      await cleanupProjectAndModel(client, sourceProject?.id, modelId);
      await client.close().catch(() => undefined);
      client.cleanup();
    }
    try {
      rmSync(isolatedRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
    } catch (error) {
      console.error("Could not remove isolated SEC-01 directories:", error);
    }
  }
});

async function apiJsonSessionRename(client: PackagedClientHandle, sessionId: string, title: string): Promise<void> {
  const response = await fetch(`${client.apiOrigin}/api/sessions/${encodeURIComponent(sessionId)}`, {
    method: "PATCH",
    headers: {
      authorization: `Bearer ${client.apiToken}`,
      "content-type": "application/json",
      connection: "close",
    },
    body: JSON.stringify({ title }),
  });
  if (!response.ok) throw new Error(`PATCH session title -> HTTP ${response.status}: ${await response.text()}`);
}
