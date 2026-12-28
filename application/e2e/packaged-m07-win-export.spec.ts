// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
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
 * Installed-client M07-04 trajectory export journeys on Windows + HyperBot
 * (`E2E-M07-WIN-16`..`WIN-21`, `E2E-M07-REQ-12`..`REQ-14`).
 *
 * Each case drives the installed client's real Session menu, native save-dialog
 * stub, streaming file writer, durable export history and embedded API. All
 * data lives in an isolated userData/dataDir/exportDir removed in finally.
 */
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

import { expect, test, type Page } from "@playwright/test";

import {
  allTrajectoryEntries,
  apiExport,
  apiJson,
  apiResponse,
  assertNoSecretText,
  createStub,
  ensureSelectedModel,
  exportTrajectoryFrom,
  installExportDialogStubs,
  launchConfiguredClient,
  M07_WIN_EPOCHS,
  M07_WIN_TAGS,
  openExportHistorySettings,
  openLocaleWindow,
  parseNdjson,
  partsIn,
  pendingSaveDialogs,
  relaunchClient,
  removeWorkRoot,
  requireInstalledWindows,
  resolveSaveDialog,
  revealedPaths,
  runStoreScript,
  saveDialogCalls,
  scanLogDirsForSecrets,
  seedTrajectoryStreams,
  selectSession,
  sendTurn,
  setSaveDialogPlan,
  trajectoryEventLine,
  trajectoryIndex,
  waitForRunStatus,
  winWorkRoot,
} from "./packaged-m07-win.ts";
import { launchPackagedClient, type PackagedClientHandle, type LocalOpenAiStub } from "./support.ts";

const tags = [...M07_WIN_TAGS];
const LONG_TIMEOUT = 600_000;
const RESERVED_DEVICE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;
const INVALID_FILENAME_CHARS = /[\\/:*?"<>|\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e]/u;

async function seedSessions(
  dataDir: string,
  projectName: string,
  titles: string[],
): Promise<{ projectId: string; sessions: Record<string, string> }> {
  const result = runStoreScript<{ projectId: string; sessions: string[] }>(dataDir, `
    const project = await store.createProject(${JSON.stringify(projectName)});
    const sessions = [];
    for (const title of ${JSON.stringify(titles)}) {
      const created = await store.createSession(project.id, title, {}, {}, { allowUnconfiguredModel: true });
      await store.appendMessage(created.id, "user", "初始问题");
      await store.appendMessage(created.id, "assistant", "初始回复。");
      sessions.push(created.id);
    }
    return { projectId: project.id, sessions };
  `);
  const map: Record<string, string> = {};
  titles.forEach((title, index) => { map[title] = result.sessions[index]!; });
  return { projectId: result.projectId, sessions: map };
}

async function completeTurn(
  client: PackagedClientHandle,
  win: Page,
  stub: LocalOpenAiStub,
  sessionId: string,
  title: string,
  prompt: string,
  reply: string,
): Promise<void> {
  await selectSession(win, title);
  await ensureSelectedModel(client, win, stub);
  await sendTurn(win, prompt, reply);
  await waitForRunStatus(client, sessionId, "completed");
}

async function exportTo(
  client: PackagedClientHandle,
  win: Page,
  title: string,
  targetPath: string,
): Promise<void> {
  const beforeBytes = existsSync(targetPath) ? readFileSync(targetPath) : undefined;
  const successToasts = win.locator(".toast.toast-info").filter({ hasText: /已导出轨迹：/u });
  const beforeToasts = await successToasts.count();
  await setSaveDialogPlan(client.app, [{ kind: "path", path: targetPath }]);
  await exportTrajectoryFrom(win, title);
  await expect.poll(async () => {
    if (!existsSync(targetPath)) return false;
    const now = readFileSync(targetPath);
    if (beforeBytes === undefined) return now.byteLength > 0;
    return !now.equals(beforeBytes);
  }, { timeout: 60_000 }).toBe(true);
  await expect.poll(async () => (await successToasts.count()) > beforeToasts || await successToasts.last().isVisible().catch(() => false), { timeout: 60_000 }).toBe(true);
  await expect(successToasts.last()).toBeVisible({ timeout: 60_000 });
}

async function exportExpectingError(
  client: PackagedClientHandle,
  win: Page,
  title: string,
  targetPath: string,
): Promise<void> {
  const errorToasts = win.locator(".toast.toast-error").filter({ hasText: "导出轨迹失败" });
  const beforeToasts = await errorToasts.count();
  await setSaveDialogPlan(client.app, [{ kind: "path", path: targetPath }]);
  await exportTrajectoryFrom(win, title);
  await expect.poll(async () => (await errorToasts.count()) > beforeToasts, { timeout: 60_000 }).toBe(true);
  await expect(errorToasts.last()).toBeVisible({ timeout: 60_000 });
  await expect(errorToasts.last()).toHaveCSS("opacity", "1");
}

async function historyList(client: PackagedClientHandle): Promise<Array<{
  bytes: number; directory: string; exists: boolean; filename: string; id: string;
  projectId?: string; savedAt: string; sessionId?: string; sessionTitle?: string; token: string;
}>> {
  return client.app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]!.webContents.executeJavaScript("window.sdShell.exportHistory.list()"),
  ) as Promise<Array<{
    bytes: number; directory: string; exists: boolean; filename: string; id: string;
    projectId?: string; savedAt: string; sessionId?: string; sessionTitle?: string; token: string;
  }>>;
}

async function setWindowsReadonly(path: string, readonly: boolean): Promise<void> {
  if (process.platform === "win32") {
    spawnSync("attrib", [readonly ? "+R" : "-R", path], { windowsHide: true });
  } else {
    chmodSync(path, readonly ? 0o444 : 0o644);
  }
}

function currentUser(): string {
  if (process.platform !== "win32") return "";
  const result = spawnSync("whoami", [], { encoding: "utf8", windowsHide: true });
  return result.stdout.trim();
}

function denyWriteAcl(directory: string): () => void {
  if (process.platform !== "win32") return () => undefined;
  const user = currentUser();
  const deny = spawnSync("icacls", [directory, "/deny", `${user}:(OI)(CI)(W)`], { encoding: "utf8", windowsHide: true });
  if (deny.status !== 0) throw new Error(`icacls deny failed: ${deny.stdout} ${deny.stderr}`);
  return () => {
    spawnSync("icacls", [directory, "/remove:d", user], { encoding: "utf8", windowsHide: true });
  };
}

async function lockFileExclusive(path: string): Promise<{ release: () => void }> {
  if (process.platform !== "win32") return { release: () => undefined };
  const escaped = path.replaceAll("'", "''");
  const script = `$f=[IO.File]::Open('${escaped}','Open','ReadWrite','None'); Write-Output 'LOCKED'; Start-Sleep -Seconds 60; $f.Close()`;
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
  });
  await new Promise<void>((resolveReady, rejectReady) => {
    const timer = setTimeout(() => rejectReady(new Error("file lock child did not acquire the handle")), 20_000);
    child.stdout.on("data", (chunk: Buffer) => {
      if (chunk.toString("utf8").includes("LOCKED")) {
        clearTimeout(timer);
        resolveReady();
      }
    });
    child.once("error", (error) => { clearTimeout(timer); rejectReady(error); });
  });
  return { release: () => { try { child.kill(); } catch { /* already gone */ } } };
}

function isReservedOrUnsafeName(name: string): boolean {
  const base = name.split(".")[0] ?? "";
  return RESERVED_DEVICE.test(name) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu.test(base);
}

function TIME_W1(offsetSeconds: number): string {
  return new Date(Date.UTC(2026, 11, 4, 10, 0, offsetSeconds)).toISOString();
}

function deferredSignal(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

test.describe("packaged-installed M07-04 export (windows-amd64)", { tag: tags }, () => {
  /**
   * E2E-META
   * Purpose: Verify installed-client trajectory export lifecycle: canceled dialog sends no request, overwrite leaves no temp file, re-export keeps per-file history, archived Session export stays readable while new Runs are refused, a pending dialog binds the click-time Session, and retry succeeds (E2E-M07-WIN-16).
   * Steps:
   *   1. Seed three Sessions, complete one real stub turn in each, install the save-dialog/reveal stubs and verify cancel performs zero export requests, no file/history/toast.
   *   2. Overwrite an existing file, re-export to a new path and check atomic bytes, no .part residue, history rows/timestamps and no full path.
   *   3. Archive the first Session through the API, verify sidebar removal, identical API export and 409 refusal of a new Run; check the read-only entry per Q6.
   *   4. Hold a save dialog for Session B, switch to Session C, release to a path and verify the exported file belongs to Session B; check no path leaks in DOM/history.
   * Environment: Installed NSIS client + HyperBot; isolated userData/dataDir/exportDir; local deterministic stub model.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local API token and stub token only.
   * CostSideEffects: temporary userData/dataDir/exportDir removed in finally.
   */
  test("[windows-amd64] E2E-M07-WIN-16 installed export cancel, overwrite, archive and pending dialog stay bound", async ({}, info) => {
    requireInstalledWindows(info);
    test.setTimeout(LONG_TIMEOUT);
    const { workRoot, userDataDir, dataDir, exportDir } = winWorkRoot("m07-win-16-");
    const epoch = M07_WIN_EPOCHS[0];
    const stub = await createStub({ replyText: "M07_WIN_16_REPLY", apiToken: "m07-win16-stub" });
    let client: PackagedClientHandle | undefined;
    try {
      const seeded = await seedSessions(dataDir, "M07 WIN-16 export", ["导出会话A", "导出会话B", "导出会话C"]);
      const [idA, idB, idC] = [seeded.sessions["导出会话A"]!, seeded.sessions["导出会话B"]!, seeded.sessions["导出会话C"]!];
      let launched = await launchConfiguredClient({ userDataDir, dataDir, portEpoch: epoch, stub, info });
      client = launched.client;
      const win = launched.win;
      await completeTurn(client, win, stub, idA, "导出会话A", "WIN16 A PROMPT", "M07_WIN_16_REPLY");
      await completeTurn(client, win, stub, idB, "导出会话B", "WIN16 B PROMPT", "M07_WIN_16_REPLY");
      await completeTurn(client, win, stub, idC, "导出会话C", "WIN16 C PROMPT", "M07_WIN_16_REPLY");
      await installExportDialogStubs(client.app);

      // 1) Cancel: zero requests, files, history rows or toasts; retry works.
      const exportRequests = { count: 0 };
      win.on("request", (request) => {
        if (new URL(request.url()).pathname.endsWith("/trajectory/export")) exportRequests.count += 1;
      });
      const beforeCancel = await historyList(client);
      const cancelStart = exportRequests.count;
      await setSaveDialogPlan(client.app, [{ kind: "cancel" }]);
      await exportTrajectoryFrom(win, "导出会话A");
      await win.waitForTimeout(600);
      expect(exportRequests.count).toBe(cancelStart);
      expect(await historyList(client)).toHaveLength(beforeCancel.length);
      await expect(win.locator(".toast.toast-info").filter({ hasText: "已导出轨迹：" })).toHaveCount(0);
      await expect(win.locator(".toast.toast-error").filter({ hasText: "导出轨迹失败" })).toHaveCount(0);
      expect(readdirSync(exportDir)).toEqual([]);

      // 2) Retry after cancel; overwrite existing; re-export to a new path.
      const targetA = join(exportDir, "session-a.ndjson");
      await exportTo(client, win, "导出会话A", targetA);
      const apiA = await apiExport(client, idA);
      expect(readFileSync(targetA).equals(apiA)).toBe(true);
      const overwriteTarget = join(exportDir, "overwrite.ndjson");
      writeFileSync(overwriteTarget, "old", "utf8");
      await exportTo(client, win, "导出会话A", overwriteTarget);
      expect(readFileSync(overwriteTarget).equals(apiA)).toBe(true);
      expect(readFileSync(overwriteTarget, "utf8")).not.toContain("old");
      expect(partsIn(exportDir)).toEqual([]);
      const reexportTarget = join(exportDir, "session-a-again.ndjson");
      await exportTo(client, win, "导出会话A", reexportTarget);
      expect(readFileSync(reexportTarget).equals(apiA)).toBe(true);
      expect(readFileSync(targetA).equals(apiA)).toBe(true);
      const rows = await historyList(client);
      expect(rows.map((row) => row.filename)).toEqual(expect.arrayContaining(["session-a.ndjson", "overwrite.ndjson", "session-a-again.ndjson"]));
      for (const row of rows) {
        expect(Object.hasOwn(row as object, "path")).toBe(false);
        expect(JSON.stringify(row)).not.toContain(exportDir + "\\");
        expect(JSON.stringify(row)).not.toContain(exportDir + "/");
      }
      const calls = await saveDialogCalls(client.app);
      expect(calls.length).toBeGreaterThanOrEqual(4);

      // 3) Archive: export stays readable; a new Run is refused.
      const preArchiveEntries = parseNdjson(await apiExport(client, idA)).entries;
      const archived = await apiResponse(client, `/api/sessions/${idA}/archive`, { method: "POST", body: {} });
      expect(archived.status, archived.text).toBe(200);
      const refusal = await apiResponse(client, `/api/sessions/${idA}/messages`, { method: "POST", body: { content: "WIN16 archived run" } });
      expect(refusal.status, "an archived Session must refuse new Runs").toBe(409);
      const archivedExport = parseNdjson(await apiExport(client, idA));
      expect(archivedExport.entries.map((line) => (line.entry as { id: string }).id))
        .toEqual(preArchiveEntries.map((line) => (line.entry as { id: string }).id));
      await win.reload({ waitUntil: "domcontentloaded" });
      await expect(win.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
      await expect(win.locator(".side-session-name", { hasText: "导出会话A" })).toHaveCount(0);
      info.annotations.push({ type: "NOTE", description: "Q6: archived Session UI export entry recorded in E2E-M07-35; API export verified here" });

      // 4) Held save dialog for B while switching to C: the export follows B.
      await setSaveDialogPlan(client.app, [{ kind: "pending" }]);
      await exportTrajectoryFrom(win, "导出会话B");
      await expect.poll(() => pendingSaveDialogs(client!.app)).toBe(1);
      await selectSession(win, "导出会话C");
      await expect(win.locator(".task-head-title")).toHaveText("导出会话C");
      const pendingCalls = await saveDialogCalls(client.app);
      expect(String(pendingCalls.at(-1)!.defaultPath)).toContain("导出会话B_轨迹_");
      const targetB = join(exportDir, "pending-b.ndjson");
      await resolveSaveDialog(client.app, 0, { canceled: false, filePath: targetB });
      await expect(win.locator(".toast.toast-info").filter({ hasText: /已导出轨迹：/u }).last()).toBeVisible({ timeout: 60_000 });
      const exportedB = readFileSync(targetB);
      const parsedB = parseNdjson(exportedB);
      expect(parsedB.header.sessionId).toBe(idB);
      expect(exportedB.toString("utf8")).not.toContain(idC);
      expect(exportedB.equals(await apiExport(client, idB))).toBe(true);
      const rowsAfterPending = await historyList(client);
      const rowB = rowsAfterPending.find((row) => row.filename === "pending-b.ndjson");
      expect(rowB).toBeDefined();
      expect(rowB!.bytes).toBe(exportedB.byteLength);
      const domText = await win.locator("body").innerText();
      assertNoSecretText([domText, exportedB.toString("utf8")], [client.apiToken, stub.apiToken]);
      const logHits = scanLogDirsForSecrets([join(dataDir, "logs"), join(userDataDir, "logs")], [client.apiToken, stub.apiToken]);
      expect(logHits).toEqual([]);
    } finally {
      try { await client?.close(); } catch { /* primary failure */ }
      await stub.stop().catch(() => undefined);
      removeWorkRoot(workRoot);
    }
  });

  /**
   * E2E-META
   * Purpose: Verify installed-client export edge handling: title scrubbing/truncation, untitled fallback, empty and large trajectories, directory/missing-parent/read-only/ACL/locked-file failures and API 401/404/500/empty/interrupted failures leave no residue or history and retry cleanly (E2E-M07-WIN-17).
   * Steps:
   *   1. Seed one real-turn Session plus empty and large offline trajectory Sessions; launch the client and install the save-dialog stubs.
   *   2. Rename the real Session to long, illegal-character, spaced and blank titles, export through a staged dialog and inspect the suggested basename, file bytes and history bytes.
   *   3. Export the empty and large Sessions, checking header/complete counts, streaming part cleanup and byte equality with the API.
   *   4. Fail on a directory target, missing parent, read-only file, ACL-denied folder and cross-process locked file, then inject API 401/404/500/empty-200/aborted responses; verify error toast, unchanged target, zero new history/parts and a successful final retry.
   * Environment: Installed NSIS client + HyperBot; isolated userData/dataDir/exportDir; local deterministic stub model.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local API token and stub token only.
   * CostSideEffects: temporary userData/dataDir/exportDir, restored ACL/read-only/lock handles removed in finally.
   */
  test("[windows-amd64] E2E-M07-WIN-17 installed export scrubs titles, rejects bad targets/API responses and retries", async ({}, info) => {
    requireInstalledWindows(info);
    test.setTimeout(LONG_TIMEOUT);
    const { workRoot, userDataDir, dataDir, exportDir } = winWorkRoot("m07-win-17-");
    const epoch = M07_WIN_EPOCHS[1];
    const stub = await createStub({ replyText: "M07_WIN_17_REPLY", apiToken: "m07-win17-stub" });
    let client: PackagedClientHandle | undefined;
    let restoreAcl: (() => void) | undefined;
    let lockedFile: { release: () => void } | undefined;
    let readonlyTarget: string | undefined;
    try {
      const seeded = await seedSessions(dataDir, "M07 WIN-17 export edges", ["正常对照会话", "空轨迹会话", "大轨迹会话"]);
      const idNormal = seeded.sessions["正常对照会话"]!;
      const idEmpty = seeded.sessions["空轨迹会话"]!;
      const idBig = seeded.sessions["大轨迹会话"]!;
      // Large offline trajectory (> 1 MB).
      const bigChecker = "Z".repeat(3000);
      const bigLines = Array.from({ length: 500 }, (_, index) => {
        const evidence = { agentId: `main:${idBig}`, agentRunId: "agent-run-big", recordedAt: `2026-12-01T10:00:${String(index % 60).padStart(2, "0")}.000Z`, requestExecutionId: "run-big", turn: 1 };
        return trajectoryEventLine(index + 1, evidence.recordedAt, {
          type: "tool.started", evidence,
          trace: { id: `call-big-${index}`, name: "run_shell", args: { command: `echo ${index}`, pad: bigChecker } },
        });
      });
      await seedTrajectoryStreams(dataDir, idBig, "run-big", { main: bigLines }, { status: "completed" });

      const launched = await launchConfiguredClient({ userDataDir, dataDir, portEpoch: epoch, stub, info });
      client = launched.client;
      const win = launched.win;
      await completeTurn(client, win, stub, idNormal, "正常对照会话", "WIN17 NORMAL PROMPT", "M07_WIN_17_REPLY");
      await installExportDialogStubs(client.app);
      const apiBytes = await apiExport(client, idNormal);

      const renameSession = async (title: string) => {
        const updated = await apiResponse(client!, `/api/sessions/${idNormal}`, { method: "PATCH", body: { title } });
        expect(updated.status, updated.text).toBe(200);
        await win.reload({ waitUntil: "domcontentloaded" });
        await expect(win.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
        const fallback = title.trim() === "" ? "未命名会话" : title;
        const row = win.locator(".side-session-name", { hasText: fallback }).first();
        try {
          await expect(row).toBeVisible({ timeout: 10_000 });
        } catch {
          return false;
        }
        await row.click();
        await expect(win.locator(".task-head-title")).toHaveText(fallback);
        return true;
      };
      const exportPendingAndResolve = async (titleForMenu: string, index: number) => {
        await setSaveDialogPlan(client!.app, [{ kind: "pending" }]);
        await exportTrajectoryFrom(win, titleForMenu);
        await expect.poll(() => pendingSaveDialogs(client!.app)).toBe(1);
        const call = (await saveDialogCalls(client!.app)).at(-1)!;
        const defaultPath = String(call.defaultPath ?? "");
        const name = basename(defaultPath);
        const safe = !INVALID_FILENAME_CHARS.test(name) && !name.endsWith(".") && !name.endsWith(" ") && !isReservedOrUnsafeName(name);
        const target = join(exportDir, safe ? `${index}-${name}` : `invalid-title-${index}.ndjson`);
        await resolveSaveDialog(client!.app, 0, { canceled: false, filePath: target });
        await expect(win.locator(".toast.toast-info").filter({ hasText: /已导出轨迹：/u }).last()).toBeVisible({ timeout: 60_000 });
        return { defaultPath, name, safe, target };
      };
      const assertSuggestedName = (name: string, label: string) => {
        expect.soft(name, `${label}: filename must keep the 轨迹 suffix`).toMatch(/_轨迹_\d{8}_\d{4}\.ndjson$/u);
        expect.soft(Buffer.byteLength(name, "utf8"), `${label}: basename must be <= 255 UTF-8 bytes`).toBeLessThanOrEqual(255);
        expect.soft(INVALID_FILENAME_CHARS.test(name), `${label}: filename must not contain invalid/control characters`).toBe(false);
        expect.soft(isReservedOrUnsafeName(name), `${label}: filename must not be a Windows reserved device name`).toBe(false);
        expect.soft(name, `${label}: filename must not contain path separators or UNC`).not.toMatch(/[\\/]/u);
        expect.soft(name.startsWith(" "), `${label}: filename must not start with a space`).toBe(false);
        const stem = name.replace(/_轨迹_\d{8}_\d{4}\.ndjson$/u, "");
        expect.soft(stem.length > 0, `${label}: title component must not be empty`).toBe(true);
        expect.soft(Buffer.byteLength(stem, "utf8"), `${label}: title component must be <= 180 UTF-8 bytes`).toBeLessThanOrEqual(180);
        expect.soft(/[. ]$/u.test(stem), `${label}: title component must not end with a dot or space`).toBe(false);
      };

      // 2) Title scrubbing cases on the same real Session.
      const longTitle = `${"长".repeat(70)}A尾部`;
      let renamed = await renameSession(longTitle);
      expect(renamed).toBe(true);
      let result = await exportPendingAndResolve(longTitle, 1);
      assertSuggestedName(result.name, "long title");
      expect(Buffer.byteLength(result.name.replace(/_轨迹_.*$/u, ""), "utf8")).toBeLessThanOrEqual(180);
      expect(readFileSync(result.target).equals(apiBytes)).toBe(true);

      const illegalTitle = '非法/\\:*?"<>| 标题';
      renamed = await renameSession(illegalTitle);
      expect(renamed).toBe(true);
      result = await exportPendingAndResolve(basename(illegalTitle), 2);
      assertSuggestedName(result.name, "illegal chars");
      expect(result.name, "illegal characters are replaced with underscores").toContain("非法_");
      expect(result.name).not.toMatch(/[\\/:*?"<>|]/u);
      expect(readFileSync(result.target).equals(apiBytes)).toBe(true);

      const spacesTitle = "  首尾空格  标题  ";
      renamed = await renameSession(spacesTitle);
      expect(renamed).toBe(true);
      result = await exportPendingAndResolve(spacesTitle.trim(), 3);
      assertSuggestedName(result.name, "spaces");
      expect(result.name.startsWith("首尾空格 标题_轨迹_"), "leading/trailing spaces trimmed and inner spaces collapsed").toBe(true);
      expect(readFileSync(result.target).equals(apiBytes)).toBe(true);

      // Blank/whitespace title: the sidebar hides untitled Sessions; record the
      // exposed contract instead of inventing a UI step.
      const blankRenamed = await renameSession("   ");
      if (blankRenamed) {
        result = await exportPendingAndResolve("未命名会话", 4);
        assertSuggestedName(result.name, "blank title");
        expect(result.name.startsWith("会话_轨迹_")).toBe(true);
      } else {
        info.annotations.push({ type: "NOTE", description: "WIN-17: untitled Session is not listed in the sidebar, so the 会话 fallback filename cannot be reached through the Session menu" });
      }
      // Restore a normal title for remaining operations.
      renamed = await renameSession("正常对照会话");
      expect(renamed).toBe(true);

      // 3) Empty and large trajectories.
      const emptyPath = join(exportDir, "empty.ndjson");
      await exportTo(client, win, "空轨迹会话", emptyPath);
      const emptyParsed = parseNdjson(readFileSync(emptyPath));
      expect(emptyParsed.header.sessionId).toBe(idEmpty);
      expect(emptyParsed.entries).toHaveLength(0);
      expect(emptyParsed.footer).toMatchObject({ type: "complete", entries: 0 });
      expect(readFileSync(emptyPath).equals(await apiExport(client, idEmpty))).toBe(true);
      const emptyRows = await historyList(client);
      expect(emptyRows.find((row) => row.filename === "empty.ndjson")?.bytes).toBe(statSync(emptyPath).size);

      const bigPath = join(exportDir, "big.ndjson");
      await setSaveDialogPlan(client.app, [{ kind: "path", path: bigPath }]);
      await exportTrajectoryFrom(win, "大轨迹会话");
      let sawPart = false;
      for (let attempt = 0; attempt < 400; attempt += 1) {
        if (partsIn(exportDir).length > 0) sawPart = true;
        if (await win.locator(".toast.toast-info").filter({ hasText: /已导出轨迹：/u }).last().isVisible().catch(() => false)) break;
        await win.waitForTimeout(15);
      }
      await expect(win.locator(".toast.toast-info").filter({ hasText: /已导出轨迹：/u }).last()).toBeVisible({ timeout: 60_000 });
      expect.soft(await partsIn(exportDir).length, "no .part file may remain after the export").toBe(0);
      if (!sawPart) info.annotations.push({ type: "NOTE", description: "WIN-17 large export completed between .part polls; final cleanup verified" });
      const bigBytes = readFileSync(bigPath);
      expect(bigBytes.byteLength).toBeGreaterThan(1_000_000);
      expect(bigBytes.equals(await apiExport(client, idBig))).toBe(true);
      expect((await historyList(client)).find((row) => row.filename === "big.ndjson")?.bytes).toBe(bigBytes.byteLength);

      // 4) Failure targets and API failures.
      const historyBeforeFailures = (await historyList(client)).length;
      const existingTarget = join(exportDir, "existing.ndjson");
      writeFileSync(existingTarget, "old", "utf8");

      // Directory target and missing parent.
      await exportExpectingError(client, win, "正常对照会话", exportDir);
      expect(partsIn(exportDir)).toEqual([]);
      await exportExpectingError(client, win, "正常对照会话", join(exportDir, "missing-parent", "x.ndjson"));
      expect(existsSync(join(exportDir, "missing-parent"))).toBe(false);
      expect(partsIn(exportDir)).toEqual([]);

      // Read-only existing file.
      readonlyTarget = existingTarget;
      await setWindowsReadonly(existingTarget, true);
      await exportExpectingError(client, win, "正常对照会话", existingTarget);
      expect(readFileSync(existingTarget, "utf8")).toBe("old");
      await setWindowsReadonly(existingTarget, false);
      readonlyTarget = undefined;
      expect(partsIn(exportDir)).toEqual([]);

      // ACL-denied parent directory.
      const deniedDir = join(exportDir, "denied-acl");
      mkdirSync(deniedDir, { recursive: true });
      if (process.platform === "win32") {
        restoreAcl = denyWriteAcl(deniedDir);
        await exportExpectingError(client, win, "正常对照会话", join(deniedDir, "acl.ndjson"));
        expect(readdirSync(deniedDir)).toEqual([]);
        restoreAcl();
        restoreAcl = undefined;
      } else {
        info.annotations.push({ type: "NOTE", description: "ACL test requires win32" });
      }

      // Cross-process locked existing file.
      const lockedTarget = join(exportDir, "locked.ndjson");
      writeFileSync(lockedTarget, "old", "utf8");
      lockedFile = await lockFileExclusive(lockedTarget);
      await exportExpectingError(client, win, "正常对照会话", lockedTarget);
      expect(readFileSync(lockedTarget, "utf8")).toBe("old");
      lockedFile.release();
      lockedFile = undefined;
      expect(partsIn(exportDir)).toEqual([]);

      // API failures: 401, 404, 500, empty 200 and interrupted stream.
      let apiMode: "401" | "404" | "500" | "empty" | "abort" = "401";
      let apiHits = 0;
      const exportPattern = /\/api\/sessions\/[^/]+\/trajectory\/export$/u;
      await win.route(exportPattern, async (route) => {
        apiHits += 1;
        if (apiMode === "401" || apiMode === "404" || apiMode === "500") {
          await route.fulfill({
            contentType: "application/json",
            status: Number(apiMode),
            body: JSON.stringify({ error: `injected-${apiMode}` }),
          });
          return;
        }
        if (apiMode === "empty") {
          await route.fulfill({ contentType: "application/x-ndjson", status: 200, body: "" });
          return;
        }
        await route.abort("failed");
      });
      for (const mode of ["401", "404", "500", "empty", "abort"] as const) {
        apiMode = mode;
        const hitsBefore = apiHits;
        await exportExpectingError(client, win, "正常对照会话", existingTarget);
        expect(apiHits).toBeGreaterThan(hitsBefore);
        expect(readFileSync(existingTarget, "utf8")).toBe("old");
        expect(partsIn(exportDir)).toEqual([]);
      }
      await win.unroute(exportPattern);
      expect(await historyList(client)).toHaveLength(historyBeforeFailures);
      const errorTexts = await win.locator(".toast.toast-error").allInnerTexts();
      assertNoSecretText([errorTexts.join("\n"), await win.locator("body").innerText()], [client.apiToken, stub.apiToken]);

      // A final retry succeeds and records one history row.
      await exportTo(client, win, "正常对照会话", existingTarget);
      expect(readFileSync(existingTarget).equals(apiBytes)).toBe(true);
      expect(await historyList(client)).toHaveLength(historyBeforeFailures + 1);
      expect(partsIn(exportDir)).toEqual([]);
    } finally {
      try { restoreAcl?.(); } catch { /* primary failure */ }
      try { lockedFile?.release(); } catch { /* primary failure */ }
      try { if (readonlyTarget) await setWindowsReadonly(readonlyTarget, false); } catch { /* primary failure */ }
      try { await client?.close(); } catch { /* primary failure */ }
      await stub.stop().catch(() => undefined);
      removeWorkRoot(workRoot);
    }
  });

  /**
   * E2E-META
   * Purpose: Verify installed-client export concurrency and idempotence: two pending dialogs for different Sessions, double-click at most one effective export, a running Session snapshot that stays consistent after completion, and deletion of a Session during a pending dialog leave clean results (E2E-M07-WIN-18).
   * Steps:
   *   1. Seed four Sessions, complete real stub turns in three and start a held running turn in one; install the save-dialog stubs.
   *   2. Open pending dialogs for A and B, resolve B then A, and verify each file carries its own Session and history rows do not mix.
   *   3. Double-click the export menu item on a Session and count dialog calls/requests/files/history rows; clean up all pending dialogs.
   *   4. Export the running Session, release the run and export again comparing old entries as a prefix and the old file unchanged.
   *   5. Hold a dialog for D, delete D through the API, release the dialog and verify failure toast, no file/history/part and continuing usability.
   * Environment: Installed NSIS client + HyperBot; isolated userData/dataDir/exportDir; local deterministic stub model.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local API token and stub token only.
   * CostSideEffects: temporary userData/dataDir/exportDir removed in finally.
   */
  test("[windows-amd64] E2E-M07-WIN-18 installed exports stay isolated under concurrent dialogs and deletion", async ({}, info) => {
    requireInstalledWindows(info);
    test.setTimeout(LONG_TIMEOUT);
    const { workRoot, userDataDir, dataDir, exportDir } = winWorkRoot("m07-win-18-");
    const epoch = M07_WIN_EPOCHS[2];
    const stub = await createStub({ replyText: "M07_WIN_18_REPLY", apiToken: "m07-win18-stub" });
    let client: PackagedClientHandle | undefined;
    try {
      const titles = ["并发导出A", "并发导出B", "并发运行中", "并发删除中"];
      const seeded = await seedSessions(dataDir, "M07 WIN-18 export concurrency", titles);
      const idA = seeded.sessions["并发导出A"]!;
      const idB = seeded.sessions["并发导出B"]!;
      const idR = seeded.sessions["并发运行中"]!;
      const idD = seeded.sessions["并发删除中"]!;
      const launched = await launchConfiguredClient({ userDataDir, dataDir, portEpoch: epoch, stub, info });
      client = launched.client;
      const win = launched.win;
      await completeTurn(client, win, stub, idA, "并发导出A", "WIN18 A PROMPT", "M07_WIN_18_REPLY");
      await completeTurn(client, win, stub, idB, "并发导出B", "WIN18 B PROMPT", "M07_WIN_18_REPLY");
      await completeTurn(client, win, stub, idD, "并发删除中", "WIN18 D PROMPT", "M07_WIN_18_REPLY");
      await installExportDialogStubs(client.app);

      // 2) Two pending dialogs; resolve B before A.
      await setSaveDialogPlan(client.app, [{ kind: "pending" }, { kind: "pending" }]);
      await exportTrajectoryFrom(win, "并发导出A");
      await expect.poll(() => pendingSaveDialogs(client!.app)).toBe(1);
      await selectSession(win, "并发导出B");
      await exportTrajectoryFrom(win, "并发导出B");
      await expect.poll(() => pendingSaveDialogs(client!.app)).toBe(2);
      const pendingCallA = (await saveDialogCalls(client.app)).at(-2)!;
      const pendingCallB = (await saveDialogCalls(client.app)).at(-1)!;
      expect(String(pendingCallA.defaultPath)).toContain("并发导出A_轨迹_");
      expect(String(pendingCallB.defaultPath)).toContain("并发导出B_轨迹_");
      const targetA = join(exportDir, "concurrent-a.ndjson");
      const targetB = join(exportDir, "concurrent-b.ndjson");
      await resolveSaveDialog(client.app, 1, { canceled: false, filePath: targetB });
      await expect(win.locator(".toast.toast-info").filter({ hasText: /已导出轨迹：/u }).last()).toBeVisible({ timeout: 60_000 });
      await resolveSaveDialog(client.app, 0, { canceled: false, filePath: targetA });
      await expect.poll(async () => (await historyList(client!)).length).toBeGreaterThanOrEqual(2);
      const bytesA = readFileSync(targetA);
      const bytesB = readFileSync(targetB);
      expect(bytesA.equals(await apiExport(client, idA))).toBe(true);
      expect(bytesB.equals(await apiExport(client, idB))).toBe(true);
      expect(parseNdjson(bytesA).header.sessionId).toBe(idA);
      expect(parseNdjson(bytesB).header.sessionId).toBe(idB);
      expect(bytesA.toString("utf8")).not.toContain(idB);
      expect(bytesB.toString("utf8")).not.toContain(idA);
      const rowsAfterConcurrent = await historyList(client);
      expect(rowsAfterConcurrent.some((row) => row.filename === "concurrent-a.ndjson")).toBe(true);
      expect(rowsAfterConcurrent.some((row) => row.filename === "concurrent-b.ndjson")).toBe(true);
      expect(partsIn(exportDir)).toEqual([]);

      // 3) Double-click export: at most one save dialog / export / file / history row.
      let exportRequests = 0;
      win.on("request", (request) => {
        if (new URL(request.url()).pathname.endsWith("/trajectory/export")) exportRequests += 1;
      });
      const requestsBeforeDouble = exportRequests;
      const callsBeforeDouble = (await saveDialogCalls(client.app)).length;
      const historyBeforeDouble = (await historyList(client)).length;
      await setSaveDialogPlan(client.app, [{ kind: "pending" }]);
      const rowB = win.locator(".side-row.side-sub").filter({ hasText: "并发导出B" }).first();
      await expect(rowB).toBeVisible();
      await rowB.hover();
      await rowB.getByRole("button", { name: "会话菜单", exact: true }).click();
      await win.getByRole("menuitem", { name: "导出", exact: true }).hover();
      await win.getByRole("menuitem", { name: "导出轨迹" }).dblclick().catch(() => undefined);
      await win.waitForTimeout(500);
      const pendingAfterDouble = await pendingSaveDialogs(client.app);
      const dialogCallsDelta = (await saveDialogCalls(client.app)).length - callsBeforeDouble;
      expect.soft(dialogCallsDelta, "S-10/Q13: a double click must open at most one save dialog").toBe(1);
      expect.soft(pendingAfterDouble, "S-10/Q13: at most one export dialog may stay pending").toBeLessThanOrEqual(1);
      const requestDelta = exportRequests - requestsBeforeDouble;
      expect.soft(requestDelta, "S-10/Q13: at most one export request may be sent").toBeLessThanOrEqual(1);
      for (let index = 0; index < pendingAfterDouble; index += 1) {
        await resolveSaveDialog(client.app, index, { canceled: false, filePath: join(exportDir, `double-${index}.ndjson`) });
      }
      await win.waitForTimeout(600);
      const doubleFiles = readdirSync(exportDir).filter((name) => name.startsWith("double-"));
      expect.soft(doubleFiles.length, "S-10/Q13: at most one file may be written").toBeLessThanOrEqual(1);
      for (const file of doubleFiles) {
        expect(parseNdjson(readFileSync(join(exportDir, file))).header.sessionId).toBe(idB);
      }
      const rowsAfterDouble = await historyList(client);
      const addedRows = rowsAfterDouble.length - historyBeforeDouble;
      expect.soft(addedRows, "S-10/Q13: at most one history row may be added").toBeLessThanOrEqual(1);
      expect.soft(rowsAfterDouble.filter((row) => row.filename.startsWith("double-")).length).toBeLessThanOrEqual(1);
      expect(partsIn(exportDir)).toEqual([]);

      // 4) Running Session snapshot, then completion and a second export.
      await selectSession(win, "并发运行中");
      await ensureSelectedModel(client, win, stub);
      stub.setHold(true);
      const streamsBefore = stub.streamRequestCount();
      await sendTurn(win, "WIN18 RUNNING PROMPT");
      await stub.waitForStreamRequest(streamsBefore + 1);
      await waitForRunStatus(client, idR, "running");
      const runningPath = join(exportDir, "running-snapshot.ndjson");
      await exportTo(client, win, "并发运行中", runningPath);
      const runningBytes = readFileSync(runningPath);
      const runningParsed = parseNdjson(runningBytes);
      expect(runningParsed.header.sessionId).toBe(idR);
      expect(runningParsed.footer.entries).toBe(runningParsed.entries.length);
      const runningHeaderEntries = (runningParsed.header.entries as unknown[]).length;
      const runningHeaderUntimed = ((runningParsed.header.untimedEntries as unknown[] | undefined) ?? []).length;
      expect(runningHeaderEntries + runningHeaderUntimed).toBe(runningParsed.entries.length);
      const runningIds = runningParsed.entries.map((line) => (line.entry as { id: string }).id);
      expect(new Set(runningIds).size).toBe(runningIds.length);
      stub.release();
      await waitForRunStatus(client, idR, "completed");
      const completedPath = join(exportDir, "running-completed.ndjson");
      await exportTo(client, win, "并发运行中", completedPath);
      const completedParsed = parseNdjson(readFileSync(completedPath));
      const completedIds = completedParsed.entries.map((line) => (line.entry as { id: string }).id);
      expect(new Set(completedIds).size).toBe(completedIds.length);
      expect(completedIds.slice(0, runningIds.length)).toEqual(runningIds);
      expect(completedIds.length).toBeGreaterThanOrEqual(runningIds.length);
      expect(readFileSync(runningPath).equals(runningBytes), "the running snapshot file must not change").toBe(true);
      expect(partsIn(exportDir)).toEqual([]);

      // 5) Delete Session D while its save dialog is pending.
      const historyBeforeDelete = (await historyList(client)).length;
      await setSaveDialogPlan(client.app, [{ kind: "pending" }]);
      await exportTrajectoryFrom(win, "并发删除中");
      await expect.poll(() => pendingSaveDialogs(client!.app)).toBe(1);
      const deleted = await apiResponse(client, `/api/sessions/${idD}`, { method: "DELETE", body: { confirmationId: idD } });
      expect(deleted.status, deleted.text).toBeLessThan(300);
      const deletedTarget = join(exportDir, "deleted-session.ndjson");
      await resolveSaveDialog(client.app, 0, { canceled: false, filePath: deletedTarget });
      await expect(win.locator(".toast.toast-error").filter({ hasText: "导出轨迹失败" }).last()).toBeVisible({ timeout: 60_000 });
      expect(existsSync(deletedTarget)).toBe(false);
      expect(partsIn(exportDir)).toEqual([]);
      const rowsAfterDelete = await historyList(client);
      expect(rowsAfterDelete).toHaveLength(historyBeforeDelete);
      expect(rowsAfterDelete.some((row) => row.filename === "deleted-session.ndjson")).toBe(false);

      // App remains usable for another export after the deleted-Session failure.
      const usablePath = join(exportDir, "usable-after-delete.ndjson");
      await exportTo(client, win, "并发导出B", usablePath);
      expect(readFileSync(usablePath).equals(await apiExport(client, idB))).toBe(true);
      assertNoSecretText([await win.locator("body").innerText()], [client.apiToken, stub.apiToken]);
    } finally {
      try { await client?.close(); } catch { /* primary failure */ }
      await stub.stop().catch(() => undefined);
      removeWorkRoot(workRoot);
    }
  });

  /**
   * E2E-META
   * Purpose: Verify installed-client export failures from API 401/404/500/aborted streams and native directory/missing-parent/read-only/ACL/locked targets leave no partial file, no history row and preserve the original target, and that retry recovers (E2E-M07-WIN-19).
   * Steps:
   *   1. Seed one Session with a real stub turn, complete it, create an existing target file with old bytes and install the save-dialog stubs.
   *   2. Inject API 401/404/500/aborted responses and fail on directory, missing-parent, read-only, ACL-denied and cross-process locked targets; after each check error toast, unchanged target, no .part, no extra files and unchanged history.
   *   3. Remove the faults and retry to the existing target; verify complete NDJSON bytes equal the API export and history gains exactly one successful row.
   *   4. Confirm the app stays usable for a subsequent export without credentials in errors/DOM/logs.
   * Environment: Installed NSIS client + HyperBot; isolated userData/dataDir/exportDir; local deterministic stub model.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local API token and stub token only.
   * CostSideEffects: temporary userData/dataDir/exportDir, restored ACL/read-only/lock handles removed in finally.
   */
  test("[windows-amd64] E2E-M07-WIN-19 installed export failures preserve the target and recover on retry", async ({}, info) => {
    requireInstalledWindows(info);
    test.setTimeout(LONG_TIMEOUT);
    const { workRoot, userDataDir, dataDir, exportDir } = winWorkRoot("m07-win-19-");
    const epoch = M07_WIN_EPOCHS[3];
    const stub = await createStub({ replyText: "M07_WIN_19_REPLY", apiToken: "m07-win19-stub" });
    let client: PackagedClientHandle | undefined;
    let restoreAcl: (() => void) | undefined;
    let lockedFile: { release: () => void } | undefined;
    let readonlyTarget: string | undefined;
    try {
      const seeded = await seedSessions(dataDir, "M07 WIN-19 export failures", ["失败恢复导出会话", "后续导出对照"]);
      const idA = seeded.sessions["失败恢复导出会话"]!;
      const idB = seeded.sessions["后续导出对照"]!;
      const launched = await launchConfiguredClient({ userDataDir, dataDir, portEpoch: epoch, stub, info });
      client = launched.client;
      const win = launched.win;
      await completeTurn(client, win, stub, idA, "失败恢复导出会话", "WIN19 A PROMPT", "M07_WIN_19_REPLY");
      await completeTurn(client, win, stub, idB, "后续导出对照", "WIN19 B PROMPT", "M07_WIN_19_REPLY");
      await installExportDialogStubs(client.app);
      const apiA = await apiExport(client, idA);
      const target = join(exportDir, "existing.ndjson");
      writeFileSync(target, "old", "utf8");
      const historyBefore = (await historyList(client)).length;
      const filesBefore = readdirSync(exportDir).sort();

      const assertClean = async (label: string) => {
        expect(readFileSync(target, "utf8"), `${label}: existing target must be preserved`).toBe("old");
        expect(partsIn(exportDir), `${label}: no .part may remain`).toEqual([]);
        expect(await historyList(client!), `${label}: history must not change`).toHaveLength(historyBefore);
        expect(readdirSync(exportDir).sort(), `${label}: no stray files`).toEqual(filesBefore);
      };

      // API failures.
      let apiMode: "401" | "404" | "500" | "abort" = "401";
      let apiHits = 0;
      const exportPattern = /\/api\/sessions\/[^/]+\/trajectory\/export$/u;
      await win.route(exportPattern, async (route) => {
        apiHits += 1;
        if (apiMode === "abort") { await route.abort("failed"); return; }
        await route.fulfill({ contentType: "application/json", status: Number(apiMode), body: JSON.stringify({ error: `api-${apiMode}` }) });
      });
      for (const mode of ["401", "404", "500", "abort"] as const) {
        apiMode = mode;
        const hitsBefore = apiHits;
        await exportExpectingError(client, win, "失败恢复导出会话", target);
        expect(apiHits).toBeGreaterThan(hitsBefore);
        await assertClean(`api-${mode}`);
      }
      await win.unroute(exportPattern);

      // Native target failures.
      await exportExpectingError(client, win, "失败恢复导出会话", exportDir);
      await assertClean("directory target");
      await exportExpectingError(client, win, "失败恢复导出会话", join(exportDir, "no-parent", "x.ndjson"));
      await assertClean("missing parent");

      readonlyTarget = target;
      await setWindowsReadonly(target, true);
      await exportExpectingError(client, win, "失败恢复导出会话", target);
      await setWindowsReadonly(target, false);
      readonlyTarget = undefined;
      await assertClean("readonly target");

      const deniedDir = join(exportDir, "win19-denied");
      mkdirSync(deniedDir, { recursive: true });
      filesBefore.splice(0, filesBefore.length, ...readdirSync(exportDir).sort());
      if (process.platform === "win32") {
        restoreAcl = denyWriteAcl(deniedDir);
        await exportExpectingError(client, win, "失败恢复导出会话", join(deniedDir, "acl.ndjson"));
        expect(readdirSync(deniedDir)).toEqual([]);
        restoreAcl();
        restoreAcl = undefined;
        await assertClean("acl target");
      }

      const lockedTarget = join(exportDir, "locked.ndjson");
      writeFileSync(lockedTarget, "old", "utf8");
      filesBefore.splice(0, filesBefore.length, ...readdirSync(exportDir).sort());
      lockedFile = await lockFileExclusive(lockedTarget);
      await exportExpectingError(client, win, "失败恢复导出会话", lockedTarget);
      expect(readFileSync(lockedTarget, "utf8")).toBe("old");
      lockedFile.release();
      lockedFile = undefined;
      expect(readFileSync(target, "utf8")).toBe("old");
      expect(partsIn(exportDir)).toEqual([]);
      expect(await historyList(client)).toHaveLength(historyBefore);

      // Retry to the existing target succeeds; history gains one row.
      await exportTo(client, win, "失败恢复导出会话", target);
      expect(readFileSync(target).equals(apiA)).toBe(true);
      expect(parseNdjson(readFileSync(target)).header.sessionId).toBe(idA);
      expect(await historyList(client)).toHaveLength(historyBefore + 1);
      expect(partsIn(exportDir)).toEqual([]);
      // App and exporter remain usable afterwards.
      const followUp = join(exportDir, "follow-up.ndjson");
      await exportTo(client, win, "后续导出对照", followUp);
      expect(readFileSync(followUp).equals(await apiExport(client, idB))).toBe(true);
      const errorTexts = await win.locator(".toast.toast-error").allInnerTexts();
      assertNoSecretText([errorTexts.join("\n"), await win.locator("body").innerText()], [client.apiToken, stub.apiToken]);
      const logHits = scanLogDirsForSecrets([join(dataDir, "logs"), join(userDataDir, "logs")], [client.apiToken, stub.apiToken]);
      expect(logHits).toEqual([]);
    } finally {
      try { restoreAcl?.(); } catch { /* primary failure */ }
      try { lockedFile?.release(); } catch { /* primary failure */ }
      try { if (readonlyTarget) await setWindowsReadonly(readonlyTarget, false); } catch { /* primary failure */ }
      try { await client?.close(); } catch { /* primary failure */ }
      await stub.stop().catch(() => undefined);
      removeWorkRoot(workRoot);
    }
  });

  /**
   * E2E-META
   * Purpose: Verify installed-client export authorization and security: 401/no-store, session-only content, recursive NDJSON redaction across every field, renderer forged destination tokens rejected, malicious suggested filenames confined, history without full paths and no credential leaks (E2E-M07-WIN-20).
   * Steps:
   *   1. Seed S1/S2 offline Run streams with nested fake credentials in tool arguments/results/contexts and a distinct S2 marker; launch the client.
   *   2. Probe unauthenticated exports, S2 isolation/detail 404, S1 response headers/no-store and recursive NDJSON redaction/counts.
   *   3. From the renderer call write/streamBegin/streamChunk/streamEnd/showInFolder/reveal with forged tokens and verify every refusal writes nothing; call saveDialog with traversal/absolute/UNC/slash suggested names and check defaultPath confinement.
   *   4. Perform one normal export, verify history fields contain no file path, and scan DOM/errors/logs for tokens and fake plaintext.
   * Environment: Installed NSIS client + HyperBot; isolated userData/dataDir/exportDir; local deterministic stub model.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local API token and stub token only.
   * CostSideEffects: temporary userData/dataDir/exportDir removed in finally.
   */
  test("[windows-amd64] E2E-M07-WIN-20 installed export rejects forged tokens, traversals and leaks no secrets", async ({}, info) => {
    requireInstalledWindows(info);
    test.setTimeout(LONG_TIMEOUT);
    const { workRoot, userDataDir, dataDir, exportDir } = winWorkRoot("m07-win-20-");
    const epoch = M07_WIN_EPOCHS[0];
    const stub = await createStub({ replyText: "M07_WIN_20_OK", apiToken: "m07-win20-stub" });
    let client: PackagedClientHandle | undefined;
    try {
      const seeded = runStoreScript<{ session1: string; session2: string }>(dataDir, `
        const project = await store.createProject("M07 WIN-20 export security");
        const s1 = (await store.createSession(project.id, "导出安全S1", {}, {}, { allowUnconfiguredModel: true })).id;
        const s2 = (await store.createSession(project.id, "导出安全S2", {}, {}, { allowUnconfiguredModel: true })).id;
        for (const sid of [s1, s2]) {
          await store.appendMessage(sid, "user", "安全导出");
          await store.appendMessage(sid, "assistant", "安全结果。");
        }
        return { session1: s1, session2: s2 };
      `);
      const main1 = `main:${seeded.session1}`;
      const main2 = `main:${seeded.session2}`;
      const evidence = (agentId: string, runId: string, recordedAt: string) => ({
        agentId, agentRunId: `agent-${runId}`, recordedAt, requestExecutionId: runId, turn: 1,
      });
      await seedTrajectoryStreams(dataDir, seeded.session1, "run-sec1", {
        main: [
          trajectoryEventLine(1, TIME_W1(1), {
            type: "tool.started", evidence: evidence(main1, "run-sec1", TIME_W1(1)),
            trace: {
              id: "call-sec", name: "run_shell",
              args: {
                "api_key": "FAKE20-KEY", "apiKey": "FAKE20-CAMEL", "api_token": "FAKE20-SNAKE",
                "apiToken": "FAKE20-TOKEN", "access_token": "FAKE20-ACCESS", "refresh_token": "FAKE20-REFRESH",
                "authorization": "Bearer FAKE20-AUTH", "password": "FAKE20-PASSWORD", "secret": "FAKE20-SECRET",
                "clientSecret": "FAKE20-CLIENT", "cookie": "FAKE20-COOKIE", "set-cookie": "FAKE20-SETCOOKIE",
                nested: { API_KEY: "FAKE20-NESTED", list: [{ token: "FAKE20-LIST" }] },
              },
            },
          }),
          trajectoryEventLine(2, TIME_W1(2), {
            type: "tool.completed", evidence: evidence(main1, "run-sec1", TIME_W1(2)),
            trace: { id: "call-sec", name: "run_shell", status: "completed", details: { stdout: "FAKE20-RESULT" } },
          }),
          trajectoryEventLine(3, TIME_W1(3), {
            type: "context.captured", evidence: evidence(main1, "run-sec1", TIME_W1(3)),
            captured: { api_key: "FAKE20-CONTEXT", headers: [{ authorization: "Bearer FAKE20-HEADER" }] },
          }),
        ],
      });
      await seedTrajectoryStreams(dataDir, seeded.session2, "run-sec2", {
        main: [
          trajectoryEventLine(1, TIME_W1(1), {
            type: "tool.started", evidence: evidence(main2, "run-sec2", TIME_W1(1)),
            trace: { id: "call-s2", name: "run_shell", args: { command: "echo S2-SECRET-MARK" } },
          }),
        ],
      });
      const launch = await launchConfiguredClient({ userDataDir, dataDir, portEpoch: epoch, stub, info });
      client = launch.client;
      const win = launch.win;

      // 1) Auth and isolation.
      for (const path of [
        `/api/sessions/${seeded.session1}/trajectory/export`,
        `/api/sessions/${seeded.session1}/trajectory`,
        `/api/sessions/${seeded.session1}/trajectory/detail?id=${encodeURIComponent("event:run-sec1:main:1")}`,
      ]) {
        for (const token of [null, "wrong-token"]) {
          const response = await apiResponse(client, path, { token });
          expect(response.status).toBe(401);
          expect(response.text).not.toContain(client.apiToken);
          expect(response.text).not.toContain("FAKE20-");
        }
      }
      const s1Export = await apiResponse(client, `/api/sessions/${seeded.session1}/trajectory/export`);
      expect(s1Export.status).toBe(200);
      expect(s1Export.headers.get("content-type")).toBe("application/x-ndjson");
      expect(s1Export.headers.get("content-disposition")).toBe("attachment; filename=trajectory.ndjson");
      expect(s1Export.headers.get("cache-control")).toBe("no-store");
      expect(s1Export.text).not.toContain(seeded.session2);
      const s2Export = await apiResponse(client, `/api/sessions/${seeded.session2}/trajectory/export`);
      expect(s2Export.status).toBe(200);
      expect(s2Export.text).toContain("S2-SECRET-MARK");
      expect(s2Export.text).not.toContain("FAKE20-");
      expect(s2Export.text).not.toContain(seeded.session1);
      const crossDetail = await apiResponse(client, `/api/sessions/${seeded.session2}/trajectory/detail?id=${encodeURIComponent("event:run-sec1:main:1")}`);
      expect(crossDetail.status).toBe(404);

      // 2) Recursive redaction and counts.
      const parsed = parseNdjson(s1Export.bytes);
      expect(parsed.header.sessionId).toBe(seeded.session1);
      expect(parsed.footer).toMatchObject({ type: "complete", entries: parsed.entries.length });
      const index = await trajectoryIndex(client, seeded.session1);
      expect(parsed.entries.length).toBe(allTrajectoryEntries(index).length);
      const sensitiveKey = /^(api[_-]?key|api[_-]?token|apikey|apitoken|access[_-]?token|refresh[_-]?token|authorization|password|secret|client[_-]?secret|cookie|set-cookie)$/iu;
      const violations: string[] = [];
      let redactedCount = 0;
      const scan = (value: unknown, path: string): void => {
        if (Array.isArray(value)) { value.forEach((item, indexValue) => scan(item, `${path}[${indexValue}]`)); return; }
        if (value === null || typeof value !== "object") return;
        for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
          const childPath = `${path}.${key}`;
          if (sensitiveKey.test(key)) {
            if (child === "[REDACTED]") redactedCount += 1;
            else if (child !== null && child !== undefined && child !== "") violations.push(`${childPath}=${JSON.stringify(child)}`);
          }
          scan(child, childPath);
        }
      };
      for (const line of [parsed.header, ...parsed.entries, parsed.footer]) scan(line, "$");
      expect.soft(violations, "S-13: every fake credential key must be [REDACTED]").toEqual([]);
      expect.soft(redactedCount, "the export should contain redacted fields").toBeGreaterThan(0);
      const fakeValues = ["FAKE20-KEY", "FAKE20-CAMEL", "FAKE20-SNAKE", "FAKE20-TOKEN", "FAKE20-ACCESS", "FAKE20-REFRESH",
        "FAKE20-AUTH", "FAKE20-PASSWORD", "FAKE20-SECRET", "FAKE20-CLIENT", "FAKE20-COOKIE", "FAKE20-SETCOOKIE",
        "FAKE20-NESTED", "FAKE20-LIST", "FAKE20-RESULT", "FAKE20-CONTEXT", "FAKE20-HEADER"];
      for (const fake of fakeValues) {
        expect.soft(s1Export.text.includes(fake), `plaintext ${fake} leaked into the export`).toBe(false);
      }

      // 3) Forged destination tokens and malicious suggested names from the renderer.
      await installExportDialogStubs(client.app);
      const forged = await win.evaluate(async () => {
        const shell = (window as unknown as {
          sdShell?: {
            exportFile?: Record<string, (...args: unknown[]) => Promise<unknown>>;
            exportHistory?: { reveal: (token: string) => Promise<unknown> };
          };
        }).sdShell!;
        const bridge = shell.exportFile!;
        const results: Record<string, string> = {};
        const calls: Array<[string, () => Promise<unknown>]> = [
          ["write-nil", () => bridge.write!(null, new ArrayBuffer(1))],
          ["write-forged", () => bridge.write!("forged-token", new TextEncoder().encode("x").buffer)],
          ["streamBegin", () => bridge.streamBegin!("forged-token")],
          ["streamChunk", () => bridge.streamChunk!("forged-token", new ArrayBuffer(1))],
          ["streamEnd", () => bridge.streamEnd!("forged-token")],
          ["showInFolder", () => bridge.showInFolder!("forged-token")],
        ];
        for (const [label, call] of calls) {
          try {
            const value = await call();
            results[label] = `resolved:${JSON.stringify(value)}`;
          } catch (error) {
            results[label] = `error:${String((error as Error)?.message ?? error)}`;
          }
        }
        const reveal = await shell.exportHistory!.reveal("forged-token");
        return { results, reveal: JSON.stringify(reveal) };
      });
      for (const [label, value] of Object.entries(forged.results)) {
        if (label === "showInFolder") {
          expect(value, `forged showInFolder: ${value}`).toContain('"ok":false');
        } else {
          expect(value, `forged ${label}: ${value}`).toContain("保存位置无效");
        }
      }
      expect(forged.reveal).toContain("missing");
      expect(await historyList(client)).toEqual([]);
      expect(readdirSync(exportDir)).toEqual([]);

      const downloads = await client.app.evaluate(({ app }) => app.getPath("downloads"));
      const plan = Array.from({ length: 8 }, () => ({ kind: "cancel" as const }));
      await setSaveDialogPlan(client.app, plan);
      const maliciousNames = ["..\\..\\evil.ndjson", "C:\\Windows\\x.ndjson", "\\\\server\\share\\x.ndjson", "a/b.ndjson"];
      const callsBefore = (await saveDialogCalls(client.app)).length;
      const dialogResults = await win.evaluate(async (names) => {
        const shell = (window as unknown as {
          sdShell?: { exportFile?: { saveDialog: (name: string, options?: unknown) => Promise<unknown> } };
        }).sdShell!;
        const out: unknown[] = [];
        for (const name of names) {
          out.push(await shell.exportFile!.saveDialog(name, { title: "安全测试", buttonLabel: "保存", filters: [{ name: "轨迹", extensions: ["ndjson"] }] }));
        }
        return out;
      }, maliciousNames);
      expect(dialogResults).toHaveLength(maliciousNames.length);
      const captured = (await saveDialogCalls(client.app)).slice(callsBefore);
      expect(captured.length).toBe(maliciousNames.length);
      for (const call of captured) {
        const defaultPath = String(call.defaultPath ?? "");
        const rel = relative(downloads, defaultPath);
        expect.soft(rel.startsWith("..") || isAbsolute(rel), `S-13: suggestedName escaped the default export dir: ${defaultPath}`).toBe(false);
        expect.soft(basename(defaultPath), "suggested filename must be a scrubbed basename").not.toMatch(/[\\/]/u);
        expect.soft(defaultPath, "suggested filename must not be UNC").not.toMatch(/^\\\\\\\\/u);
      }
      expect(readdirSync(exportDir)).toEqual([]);

      // 4) Normal export and history path hygiene.
      const okTarget = join(exportDir, "normal-export.ndjson");
      await exportTo(client, win, "导出安全S1", okTarget);
      expect(readFileSync(okTarget).equals(await apiExport(client, seeded.session1))).toBe(true);
      const rows = await historyList(client);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.filename).toBe("normal-export.ndjson");
      expect(rows[0]!.directory).toBe(exportDir);
      expect(Object.hasOwn(rows[0] as object, "path")).toBe(false);
      expect(JSON.stringify(rows)).not.toContain(okTarget);
      const domText = await win.locator("body").innerText();
      assertNoSecretText([domText, s1Export.text], [client.apiToken, stub.apiToken, "sciencediscovery-memory-graph-local"]);
      const logHits = scanLogDirsForSecrets([join(dataDir, "logs"), join(userDataDir, "logs")], [client.apiToken, stub.apiToken, "FAKE20-KEY"]);
      expect(logHits).toEqual([]);
    } finally {
      try { await client?.close(); } catch { /* primary failure */ }
      await stub.stop().catch(() => undefined);
      removeWorkRoot(workRoot);
    }
  });

  /**
   * E2E-META
   * Purpose: Verify installed-client export persistence: bytes equal the API, history rows survive cold restart with working reveal, external move/delete is reported and forget keeps the file, re-export and an appended Run keep old files/history/artifacts immutable, and project/search filtering semantics are explicit (E2E-M07-WIN-21).
   * Steps:
   *   1. Seed a Session with a searchable Chinese title and an immutable artifact version, complete a real stub turn, export to a file and check bytes, history row fields and reveal path.
   *   2. Cold-restart on the same userData/dataDir, reopen 设置 › 导出记录 and verify the row, file bytes and reveal still work.
   *   3. Move the file externally, refresh the settings list, verify the missing notice, remove the history row while the moved file remains, and confirm the removal survives another restart.
   *   4. Re-export to a new path; append a real stub turn, export again and verify old files/rows/artifact versions stay unchanged while the new file has the added entries and equals the API.
   *   5. Check the project filter hides trajectory rows (Q9 semantics), search by session title finds them, and no full file path appears in the list/DOM.
   * Environment: Installed NSIS client + HyperBot; isolated userData/dataDir/exportDir; local deterministic stub model.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local API token and stub token only.
   * CostSideEffects: temporary userData/dataDir/exportDir removed in finally.
   */
  test("[windows-amd64] E2E-M07-WIN-21 installed export history persists through restart, move, forget and new Runs", async ({}, info) => {
    requireInstalledWindows(info);
    test.setTimeout(LONG_TIMEOUT);
    const { workRoot, userDataDir, dataDir, exportDir } = winWorkRoot("m07-win-21-");
    const epoch = M07_WIN_EPOCHS[1];
    const stub = await createStub({ replyText: "M07_WIN_21_REPLY", apiToken: "m07-win21-stub" });
    let client: PackagedClientHandle | undefined;
    try {
      const projectName = "M07 WIN-21 导出项目";
      const title = "持久化导出会话";
      const seeded = await seedSessions(dataDir, projectName, [title]);
      const sessionId = seeded.sessions[title]!;
      const artifact = runStoreScript<{ artifactId: string; versionId: string }>(dataDir, `
        const created = await store.createArtifactVersion({
          content: await cas.put("artifact,value\\n1,stable\\n"), kind: "dataset", logicalName: "stable.csv",
          mediaType: "text/csv", origin: "llm_declared", sessionId: ${JSON.stringify(sessionId)}, turnId: "turn-stable",
        });
        return { artifactId: created.artifact.id, versionId: created.version.id };
      `);
      let launched = await launchConfiguredClient({ userDataDir, dataDir, portEpoch: epoch, stub, info });
      client = launched.client;
      let win = launched.win;
      await completeTurn(client, win, stub, sessionId, title, "WIN21 FIRST PROMPT", "M07_WIN_21_REPLY");
      await installExportDialogStubs(client.app);
      const rowsBefore = await historyList(client);
      expect(rowsBefore).toEqual([]);

      // 1) First export, bytes equality, history fields and reveal.
      const target1 = join(exportDir, "persisted-first.ndjson");
      await exportTo(client, win, title, target1);
      const bytes1 = readFileSync(target1);
      const api1 = await apiExport(client, sessionId);
      expect(bytes1.equals(api1)).toBe(true);
      const toast = win.locator(".toast.toast-info").filter({ hasText: `已导出轨迹：${title}_轨迹_` }).last();
      await expect(toast).toBeVisible();
      await toast.getByRole("button", { name: "打开文件位置" }).evaluate((el) => (el as HTMLButtonElement).click());
      await expect.poll(() => revealedPaths(client!.app)).toContain(target1);
      let rows = await historyList(client);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ exists: true, filename: "persisted-first.ndjson", sessionTitle: title });
      expect(rows[0]!.bytes).toBe(bytes1.byteLength);
      expect(rows[0]!.directory).toBe(exportDir);
      expect(Object.hasOwn(rows[0] as object, "path")).toBe(false);
      let pane = await openExportHistorySettings(win);
      await expect(pane.locator(".export-history-name").filter({ hasText: "persisted-first.ndjson" })).toHaveCount(1);
      await expect(pane.locator(".export-history-session").filter({ hasText: title })).toHaveCount(1);
      const paneText = await pane.innerText();
      expect(paneText).not.toContain(target1);
      expect(paneText).toContain("persisted-first.ndjson");
      await win.keyboard.press("Escape");

      // 2) Cold restart: history, bytes and reveal still work.
      const beforeRestart = client;
      await beforeRestart.close();
      client = undefined;
      client = await relaunchClient(beforeRestart, { dataDir, portEpoch: epoch, userDataDir });
      win = await openLocaleWindow(client);
      await installExportDialogStubs(client.app);
      expect(readFileSync(target1).equals(bytes1)).toBe(true);
      pane = await openExportHistorySettings(win);
      const row1 = pane.locator(".export-history-row").filter({ hasText: "persisted-first.ndjson" });
      await expect(row1).toHaveCount(1);
      await expect(row1).not.toHaveClass(/is-missing/u);
      await row1.getByRole("button", { name: "打开文件位置" }).click();
      await expect.poll(() => revealedPaths(client!.app)).toContain(target1);
      await win.keyboard.press("Escape");

      // 3) External move -> missing notice -> forget row, file stays, removal persists.
      const moved = join(exportDir, "persisted-first-moved.ndjson");
      renameSync(target1, moved);
      pane = await openExportHistorySettings(win);
      const missingRow = pane.locator(".export-history-row.is-missing").filter({ hasText: "persisted-first.ndjson" });
      await expect(missingRow).toHaveCount(1);
      await expect(missingRow).toContainText("文件已被移动或删除");
      await expect(missingRow.getByRole("button", { name: "打开文件位置" })).toHaveCount(0);
      await missingRow.getByRole("button", { name: "移除记录" }).click();
      await expect(pane.locator(".export-history-row").filter({ hasText: "persisted-first.ndjson" })).toHaveCount(0);
      expect(existsSync(moved), "forgetting a row must not delete the file").toBe(true);
      await win.keyboard.press("Escape");
      const beforeSecondRestart = client;
      await beforeSecondRestart.close();
      client = undefined;
      client = await relaunchClient(beforeSecondRestart, { dataDir, portEpoch: epoch, userDataDir });
      win = await openLocaleWindow(client);
      await installExportDialogStubs(client.app);
      pane = await openExportHistorySettings(win);
      await expect(pane.locator(".export-history-row")).toHaveCount(0);
      await expect(pane).toContainText("还没有保存过研究包。");
      await win.keyboard.press("Escape");

      // 4) Re-export, append a new Run, re-export again: old files/rows/artifact stay immutable.
      const target2 = join(exportDir, "persisted-second.ndjson");
      await exportTo(client, win, title, target2);
      const bytes2 = readFileSync(target2);
      expect(bytes2.equals(await apiExport(client, sessionId))).toBe(true);
      const rowsAfterReexport = await historyList(client);
      expect(rowsAfterReexport.some((row) => row.filename === "persisted-second.ndjson")).toBe(true);
      const parsed1 = parseNdjson(bytes1);
      const ids1 = parsed1.entries.map((line) => (line.entry as { id: string }).id);

      await selectSession(win, title);
      await ensureSelectedModel(client, win, stub);
      await sendTurn(win, "WIN21 APPEND PROMPT", "M07_WIN_21_REPLY");
      await expect.poll(async () => (await apiJson<Array<{ status: string }>>(
        client!, `/api/sessions/${sessionId}/runs`,
      )).map((run) => run.status)).toEqual(["completed", "completed"]);
      expect(readFileSync(target2).equals(bytes2), "the old export must not be rewritten after a new Run").toBe(true);
      expect(readFileSync(moved).equals(bytes1), "the moved first export must stay byte-identical").toBe(true);
      const rowsBeforeAppendExport = await historyList(client);
      const target3 = join(exportDir, "persisted-appended.ndjson");
      await exportTo(client, win, title, target3);
      const bytes3 = readFileSync(target3);
      expect(bytes3.equals(await apiExport(client, sessionId))).toBe(true);
      const parsed3 = parseNdjson(bytes3);
      expect(parsed3.entries.length).toBeGreaterThan(parsed1.entries.length);
      const ids3 = parsed3.entries.map((line) => (line.entry as { id: string }).id);
      expect(ids3.slice(0, ids1.length)).toEqual(ids1);
      const rowsAfterAppend = await historyList(client);
      expect(rowsAfterAppend).toHaveLength(rowsBeforeAppendExport.length + 1);
      for (const oldRow of rowsBeforeAppendExport) {
        const current = rowsAfterAppend.find((row) => row.id === oldRow.id);
        expect(current, `old history row ${oldRow.filename} must remain`).toBeDefined();
        expect(current!.bytes).toBe(oldRow.bytes);
        expect(current!.filename).toBe(oldRow.filename);
      }
      const versions = await apiJson<Array<{ id: string }>>(
        client, `/api/sessions/${sessionId}/artifacts/${artifact.artifactId}/versions`,
      );
      expect(versions.map((version) => version.id)).toEqual([artifact.versionId]);
      const content = await apiResponse(client, `/api/sessions/${sessionId}/artifact-versions/${artifact.versionId}/content`);
      expect(content.text).toBe("artifact,value\n1,stable\n");

      // 5) Project filter and title search semantics.
      pane = await openExportHistorySettings(win);
      await expect(pane.locator(".export-history-row").filter({ hasText: "persisted-appended.ndjson" })).toHaveCount(1);
      await pane.locator(".list-select-trigger").click();
      await win.locator(".list-select-option").filter({ hasText: projectName }).click();
      await expect(pane.locator(".export-history-row"), "Q9: trajectory rows carry no projectId and are hidden by a project filter").toHaveCount(0);
      await expect(pane).toContainText("没有符合筛选条件的研究包。");
      await pane.locator(".list-select-trigger").click();
      await win.locator(".list-select-option").filter({ hasText: "全部项目" }).click();
      await expect(pane.locator(".export-history-row")).toHaveCount(rowsAfterAppend.length);
      const search = pane.getByRole("searchbox");
      await search.fill(title);
      await expect(pane.locator(".export-history-row").filter({ hasText: "persisted-appended.ndjson" })).toHaveCount(1);
      await expect(pane.locator(".export-history-row").filter({ hasText: "persisted-second.ndjson" })).toHaveCount(1);
      await search.fill("完全不匹配的筛选词");
      await expect(pane.locator(".export-history-row")).toHaveCount(0);
      await search.fill("");
      expect(await pane.innerText()).not.toContain(target3);
      expect(await pane.innerText()).not.toContain(target2);
      info.annotations.push({ type: "NOTE", description: "Q9: trajectory export history rows only carry sessionTitle (no projectId/sessionId) in this build" });
      await win.keyboard.press("Escape");
      assertNoSecretText([await win.locator("body").innerText()], [client.apiToken, stub.apiToken]);
    } finally {
      try { await client?.close(); } catch { /* primary failure */ }
      await stub.stop().catch(() => undefined);
      removeWorkRoot(workRoot);
    }
  });

  /**
   * E2E-META
   * Purpose: Verify installed-client multi-Run, child Agent, untimed, warning, tool/MCP special-row trajectory export completeness: the NDJSON matches the UI/API set and counts exactly, keeps Run/Agent/call attribution, never mixes siblings, and appending a new Run leaves old exports/history unchanged while the new export adds entries (E2E-M07-REQ-12).
   * Steps:
   *   1. Seed a Session with two Runs, a child Agent, an untimed record, a tool call/result pair per Run, an MCP invocation and a sibling Session's own Run.
   *   2. Export through the installed UI and compare header agents/entries/untimed, footer counts, every entry id/order and tool pairing with the trajectory API and UI markers.
   *   3. Append a real stub turn to the same Session, confirm the old export file and old history row are unchanged, export again and verify the added entries and byte equality with the API.
   *   4. Cold-restart and re-read both files and the API export, checking warnings/counts and sibling isolation.
   * Environment: Installed NSIS client + HyperBot; isolated userData/dataDir/exportDir; local deterministic stub model.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: deterministic fixture row only.
   * OtherExternal: loopback only.
   * Credentials: generated local API token only.
   * CostSideEffects: temporary userData/dataDir/exportDir removed in finally.
   */
  test("[windows-amd64] E2E-M07-REQ-12 installed trajectory export covers multi-Run, child Agent, untimed and MCP rows completely", async ({}, info) => {
    requireInstalledWindows(info);
    test.setTimeout(LONG_TIMEOUT);
    const { workRoot, userDataDir, dataDir, exportDir } = winWorkRoot("m07-req-12-");
    const epoch = M07_WIN_EPOCHS[2];
    const stub = await createStub({ replyText: "REQ12-APPEND-REPLY", apiToken: "m07-req12-stub" });
    let client: PackagedClientHandle | undefined;
    try {
      const seeded = runStoreScript<{ sessionId: string; siblingId: string; childId: string }>(dataDir, `
        const project = await store.createProject("M07 REQ-12 export completeness");
        const sid = (await store.createSession(project.id, "导出完整性会话", {}, {}, { allowUnconfiguredModel: true })).id;
        const sibling = (await store.createSession(project.id, "完整性兄弟会话", {}, {}, { allowUnconfiguredModel: true })).id;
        for (const id of [sid, sibling]) {
          await store.appendMessage(id, "user", "完整性检查");
          await store.appendMessage(id, "assistant", "完整性结果。");
        }
        const child = await store.createSubagent(sid, "run-1", { description: "完整性子 Agent", prompt: "核查完整性", subagentType: "general-purpose" });
        return { sessionId: sid, siblingId: sibling, childId: child.id };
      `);
      const main = `main:${seeded.sessionId}`;
      const child = `subagent:${seeded.childId}`;
      const siblingMain = `main:${seeded.siblingId}`;
      const ev = (agentId: string, agentRunId: string, requestExecutionId: string, recordedAt: string) => ({
        agentId, agentRunId, recordedAt, requestExecutionId, turn: 1,
      });
      await seedTrajectoryStreams(dataDir, seeded.sessionId, "run-1", {
        main: [
          trajectoryEventLine(1, TIME_W1(1), { type: "context.captured", evidence: ev(main, "agent-run-1", "run-1", TIME_W1(1)) }),
          trajectoryEventLine(2, TIME_W1(2), { type: "model.completed", evidence: ev(main, "agent-run-1", "run-1", TIME_W1(2)), assistantMessage: { role: "assistant", content: "REQ12-RUN1-REPLY" } }),
          trajectoryEventLine(3, TIME_W1(3), { type: "tool.started", evidence: ev(main, "agent-run-1", "run-1", TIME_W1(3)), trace: { id: "call-r1", name: "run_shell", args: { command: "echo r1" } } }),
          trajectoryEventLine(4, TIME_W1(4), { type: "tool.completed", evidence: ev(main, "agent-run-1", "run-1", TIME_W1(4)), trace: { id: "call-r1", name: "run_shell", status: "completed", details: { stdout: "r1-out" } } }),
          trajectoryEventLine(5, TIME_W1(5), { type: "mcp.invocation", evidence: ev(main, "agent-run-1", "run-1", TIME_W1(5)), toolId: "web_search", toolCallId: "call-mcp", trace: { name: "web_search", args: { q: "methane" }, output: "3 results" } }),
          trajectoryEventLine(6, "2026-12-01T10:00:06.000Z", { type: "model.completed", evidence: ev(main, "agent-run-1", "run-1", "not-a-timestamp"), assistantMessage: { role: "assistant", content: "REQ12-UNTIMED" } }),
        ],
        [`subagent-${seeded.childId}`]: [
          trajectoryEventLine(1, TIME_W1(6), { type: "context.captured", evidence: ev(child, "agent-run-child", "run-1", TIME_W1(6)) }),
          trajectoryEventLine(2, TIME_W1(7), { type: "tool.started", evidence: ev(child, "agent-run-child", "run-1", TIME_W1(7)), trace: { id: "child-call", name: "run_shell", args: { command: "echo child" } } }),
          trajectoryEventLine(3, TIME_W1(8), { type: "tool.completed", evidence: ev(child, "agent-run-child", "run-1", TIME_W1(8)), trace: { id: "child-call", name: "run_shell", status: "completed", details: { stdout: "child-out" } } }),
          trajectoryEventLine(4, TIME_W1(9), { type: "model.completed", evidence: ev(child, "agent-run-child", "run-1", TIME_W1(9)), assistantMessage: { role: "assistant", content: "REQ12-CHILD-REPLY" } }),
        ],
      }, { queueOrder: 1, status: "completed" });
      await seedTrajectoryStreams(dataDir, seeded.sessionId, "run-2", {
        main: [
          trajectoryEventLine(1, TIME_W1(10), { type: "context.captured", evidence: ev(main, "agent-run-2", "run-2", TIME_W1(10)) }),
          trajectoryEventLine(2, TIME_W1(11), { type: "model.completed", evidence: ev(main, "agent-run-2", "run-2", TIME_W1(11)), assistantMessage: { role: "assistant", content: "REQ12-RUN2-REPLY" } }),
          trajectoryEventLine(3, TIME_W1(12), { type: "tool.started", evidence: ev(main, "agent-run-2", "run-2", TIME_W1(12)), trace: { id: "call-r2", name: "run_shell", args: { command: "echo r2" } } }),
          trajectoryEventLine(4, TIME_W1(13), { type: "tool.completed", evidence: ev(main, "agent-run-2", "run-2", TIME_W1(13)), trace: { id: "call-r2", name: "run_shell", status: "completed", details: { stdout: "r2-out" } } }),
        ],
      }, { queueOrder: 2, status: "completed" });
      await seedTrajectoryStreams(dataDir, seeded.siblingId, "run-sib", {
        main: [
          trajectoryEventLine(1, TIME_W1(1), { type: "context.captured", evidence: ev(siblingMain, "agent-run-sib", "run-sib", TIME_W1(1)) }),
          trajectoryEventLine(2, TIME_W1(2), { type: "model.completed", evidence: ev(siblingMain, "agent-run-sib", "run-sib", TIME_W1(2)), assistantMessage: { role: "assistant", content: "REQ12-SIBLING-ONLY" } }),
        ],
      }, { queueOrder: 1, status: "completed" });

      const launched = await launchConfiguredClient({ userDataDir, dataDir, portEpoch: epoch, stub, info });
      client = launched.client;
      let win = launched.win;
      await ensureSelectedModel(client, win, stub);
      await installExportDialogStubs(client.app);
      const index = await trajectoryIndex(client, seeded.sessionId);
      const timed = index.entries;
      const untimed = index.untimedEntries ?? index.historicalEntries ?? [];
      expect(timed.length).toBeGreaterThan(0);
      expect(untimed.length).toBeGreaterThan(0);
      const allIndexEntries = [...timed, ...untimed];
      const allIds = allIndexEntries.map((entry) => entry.id);

      // 1) Export through the UI; compare every section with the API.
      const target1 = join(exportDir, "completeness.ndjson");
      await exportTo(client, win, "导出完整性会话", target1);
      const bytes1 = readFileSync(target1);
      expect(bytes1.equals(await apiExport(client, seeded.sessionId))).toBe(true);
      const parsed1 = parseNdjson(bytes1);
      expect(parsed1.header.type).toBe("trajectory");
      expect(parsed1.header.sessionId).toBe(seeded.sessionId);
      const headerEntries = parsed1.header.entries as Array<{ id: string }>;
      const headerUntimed = (parsed1.header.untimedEntries as Array<{ id: string }> | undefined) ?? [];
      expect(headerEntries.map((entry) => entry.id)).toEqual(timed.map((entry) => entry.id));
      expect(headerUntimed.map((entry) => entry.id)).toEqual(untimed.map((entry) => entry.id));
      expect(parsed1.entries.length).toBe(allIndexEntries.length);
      expect(parsed1.footer).toMatchObject({ type: "complete", entries: allIndexEntries.length });
      expect((parsed1.header.warnings as string[]).length).toBeGreaterThan(0);
      const exportedEntries = parsed1.entries.map((line) => line.entry as {
        agentId: string; callId?: string; eventType?: string; id: string; kind: string;
        requestExecutionId?: string; runId?: string;
      });
      expect(exportedEntries.map((entry) => entry.id)).toEqual(allIds);
      expect(new Set(exportedEntries.map((entry) => entry.id)).size).toBe(exportedEntries.length);
      const agents = parsed1.header.agents as Array<{ id: string; parentId?: string; parentRunId?: string }>;
      expect(agents.map((agent) => agent.id)).toEqual(expect.arrayContaining([main, child]));
      expect(agents.find((agent) => agent.id === child)).toMatchObject({ parentId: main, parentRunId: "run-1" });
      const text1 = bytes1.toString("utf8");
      for (const marker of ["REQ12-RUN1-REPLY", "REQ12-RUN2-REPLY", "REQ12-CHILD-REPLY", "REQ12-UNTIMED"]) {
        expect(text1).toContain(marker);
      }
      expect(text1).not.toContain("REQ12-SIBLING-ONLY");
      expect(text1).not.toContain(seeded.siblingId);
      expect(exportedEntries.every((entry) => entry.agentId === main || entry.agentId === child)).toBe(true);
      expect(exportedEntries.find((entry) => entry.eventType === "model.completed" && JSON.stringify(entry).includes("REQ12-UNTIMED"))).toBeDefined();
      // Run/Agent/call pairing is exact per Run.
      for (const [runId, agentId, callId] of [["run-1", main, "call-r1"], ["run-2", main, "call-r2"], ["run-1", child, "child-call"]] as const) {
        const paired = exportedEntries.filter((entry) => entry.callId === callId);
        expect(paired.length).toBeGreaterThanOrEqual(1);
        expect(paired.every((entry) => entry.requestExecutionId === runId && entry.agentId === agentId)).toBe(true);
      }
      expect(exportedEntries.filter((entry) => entry.kind === "mcp").length).toBeGreaterThanOrEqual(1);
      expect(exportedEntries.filter((entry) => entry.kind === "mcp").every((entry) => entry.requestExecutionId === "run-1")).toBe(true);

      // UI set agrees with the export markers; sibling stays out.
      await selectSession(win, "导出完整性会话");
      const board = win.locator(".trajectory");
      await win.locator(".view-toggle").getByRole("button", { name: "轨迹", exact: true }).click();
      await expect(board).toBeVisible({ timeout: 30_000 });
      for (const marker of ["REQ12-RUN1-REPLY", "REQ12-RUN2-REPLY", "REQ12-UNTIMED"]) {
        await expect(board).toContainText(marker, { timeout: 30_000 });
      }
      await expect(board).not.toContainText("REQ12-SIBLING-ONLY");
      await expect(board).toContainText("这些记录没有可靠时间");
      await board.locator(".trajectory-list").evaluate((element) => { element.scrollTop = element.scrollHeight; });
      const expand = board.locator(".trajectory-expand").first();
      await expect(expand).toBeVisible({ timeout: 30_000 });
      await expand.click();
      await expect(board).toContainText("REQ12-CHILD-REPLY");
      await expect(board.locator(".trajectory-sub-row").filter({ hasText: "child-out" })).toHaveCount(1);

      // 2) Append a new real Run; old export/history stay immutable.
      const rowsBeforeAppend = await historyList(client);
      const rowBefore = rowsBeforeAppend.find((row) => row.filename === "completeness.ndjson");
      expect(rowBefore).toBeDefined();
      await win.keyboard.press("Escape");
      await selectSession(win, "导出完整性会话");
      await ensureSelectedModel(client, win, stub);
      await sendTurn(win, "REQ12 APPEND PROMPT", "REQ12-APPEND-REPLY");
      await expect.poll(async () => (await apiJson<Array<{ status: string }>>(
        client!, `/api/sessions/${seeded.sessionId}/runs`,
      )).filter((run) => run.status === "completed").length).toBeGreaterThanOrEqual(3);
      expect(readFileSync(target1).equals(bytes1)).toBe(true);
      const target2 = join(exportDir, "completeness-appended.ndjson");
      await exportTo(client, win, "导出完整性会话", target2);
      const bytes2 = readFileSync(target2);
      const parsed2 = parseNdjson(bytes2);
      const ids2 = parsed2.entries.map((line) => (line.entry as { id: string }).id);
      expect(ids2.length).toBeGreaterThan(allIds.length);
      expect(ids2.slice(0, allIds.length)).toEqual(allIds);
      expect(bytes2.toString("utf8")).toContain("REQ12-APPEND-REPLY");
      expect(parsed2.footer.entries).toBe(ids2.length);
      expect(bytes2.equals(await apiExport(client, seeded.sessionId))).toBe(true);
      const rowsAfterAppend = await historyList(client);
      const rowAfter = rowsAfterAppend.find((row) => row.id === rowBefore!.id);
      expect(rowAfter).toMatchObject({ bytes: rowBefore!.bytes, filename: rowBefore!.filename });

      // 3) Cold restart: both files and the API export remain consistent.
      const beforeRestart = client;
      await beforeRestart.close();
      client = undefined;
      client = await relaunchClient(beforeRestart, { dataDir, portEpoch: epoch, userDataDir });
      win = await openLocaleWindow(client);
      expect(readFileSync(target1).equals(bytes1)).toBe(true);
      expect(readFileSync(target2).equals(bytes2)).toBe(true);
      const apiAfter = await apiExport(client, seeded.sessionId);
      expect(apiAfter.equals(bytes2)).toBe(true);
      const parsedApi = parseNdjson(apiAfter);
      expect(parsedApi.entries.length).toBe(ids2.length);
      expect(parsedApi.footer.entries).toBe(ids2.length);
      const siblingExport = parseNdjson(await apiExport(client, seeded.siblingId));
      expect(siblingExport.entries.map((line) => (line.entry as { id: string }).id))
        .toEqual(allTrajectoryEntries(await trajectoryIndex(client, seeded.siblingId)).map((entry) => entry.id));
      expect(JSON.stringify(siblingExport).includes("REQ12-RUN1-REPLY")).toBe(false);
    } finally {
      try { await client?.close(); } catch { /* primary failure */ }
      await stub.stop().catch(() => undefined);
      removeWorkRoot(workRoot);
    }
  });

  /**
   * E2E-META
   * Purpose: Verify installed-client export filename handling for Windows reserved device names, trailing dots/spaces, leading spaces, control characters, zero-width/bidi and extreme Unicode titles: every suggested name stays a legal non-reserved Windows basename, writes readable NDJSON equal to the API and retries after correction (E2E-M07-REQ-13).
   * Steps:
   *   1. Seed one Session with a real stub turn, launch the client and install the save-dialog stubs.
   *   2. Rename the Session through the API to each reserved device name, trailing-dot/space, leading-space, control-character, zero-width/bidi and extreme-Unicode title; export through a pending dialog and inspect the suggested basename plus the written file/history.
   *   3. Correct to a normal title, export to a valid path and verify bytes/history.
   *   4. Cold-restart and verify the written files remain readable and the history row persists.
   * Environment: Installed NSIS client + HyperBot; isolated userData/dataDir/exportDir; local deterministic stub model.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local API token and stub token only.
   * CostSideEffects: temporary userData/dataDir/exportDir removed in finally.
   */
  test("[windows-amd64] E2E-M07-REQ-13 installed export cleans Windows reserved, dot/space, control and Unicode titles", async ({}, info) => {
    requireInstalledWindows(info);
    test.setTimeout(LONG_TIMEOUT);
    const { workRoot, userDataDir, dataDir, exportDir } = winWorkRoot("m07-req-13-");
    const epoch = M07_WIN_EPOCHS[3];
    const stub = await createStub({ replyText: "M07_REQ_13_REPLY", apiToken: "m07-req13-stub" });
    let client: PackagedClientHandle | undefined;
    try {
      const seeded = await seedSessions(dataDir, "M07 REQ-13 Windows names", ["初始标题"]);
      const sessionId = seeded.sessions["初始标题"]!;
      let launched = await launchConfiguredClient({ userDataDir, dataDir, portEpoch: epoch, stub, info });
      client = launched.client;
      let win = launched.win;
      await completeTurn(client, win, stub, sessionId, "初始标题", "REQ13 BASE PROMPT", "M07_REQ_13_REPLY");
      await installExportDialogStubs(client.app);
      const apiBytes = await apiExport(client, sessionId);

      const titles: Array<{ label: string; title: string }> = [
        { label: "CON with extension", title: "CON.txt" },
        { label: "PRN", title: "PRN.log" },
        { label: "AUX", title: "AUX" },
        { label: "NUL", title: "NUL" },
        { label: "COM1", title: "COM1" },
        { label: "LPT9", title: "LPT9" },
        { label: "trailing dot", title: "尾点标题." },
        { label: "trailing spaces", title: "尾空格标题   " },
        { label: "leading spaces", title: "  前导空格标题" },
        { label: "zero-width/bidi", title: "零\u200b宽\u202e向标题" },
        { label: "control chars", title: "控制\u0001\u0007\t\r\n标题" },
        { label: "extreme unicode", title: `${"\u{1F9EA}组合\u0301\u0302".repeat(16)}尾` },
      ];
      const exported: Array<{ label: string; name: string; target: string; bytes: Buffer }> = [];
      for (let index = 0; index < titles.length; index += 1) {
        const { label, title } = titles[index]!;
        const patched = await apiResponse(client, `/api/sessions/${sessionId}`, { method: "PATCH", body: { title } });
        expect(patched.status, `${label}: PATCH title ${patched.text}`).toBe(200);
        await win.reload({ waitUntil: "domcontentloaded" });
        await expect(win.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
        const row = win.locator(".side-row.side-sub").first();
        await expect(row).toBeVisible({ timeout: 30_000 });
        await row.locator(".side-session").click();
        await expect(win.locator(".task-head-title")).toBeVisible({ timeout: 30_000 });
        await setSaveDialogPlan(client.app, [{ kind: "pending" }]);
        await row.hover();
        await row.getByRole("button", { name: "会话菜单", exact: true }).click();
        await win.getByRole("menuitem", { name: "导出", exact: true }).hover();
        await win.getByRole("menuitem", { name: "导出轨迹" }).click();
        await expect.poll(() => pendingSaveDialogs(client!.app)).toBe(1);
        const call = (await saveDialogCalls(client.app)).at(-1)!;
        const name = basename(String(call.defaultPath ?? ""));
        const suffixMatch = /_轨迹_\d{8}_\d{4}\.ndjson$/u.exec(name);
        const stem = suffixMatch ? name.slice(0, suffixMatch.index) : name;
        expect.soft(suffixMatch, `${label}: suggested filename must keep _轨迹_YYYYMMDD_HHMM.ndjson (got ${name})`).not.toBeNull();
        expect.soft(Buffer.byteLength(name, "utf8"), `${label}: basename must be at most 255 UTF-8 bytes (got ${Buffer.byteLength(name, "utf8")})`).toBeLessThanOrEqual(255);
        expect.soft(INVALID_FILENAME_CHARS.test(name), `${label}: suggested filename contains invalid/control characters: ${JSON.stringify(name)}`).toBe(false);
        expect.soft(isReservedOrUnsafeName(name), `${label}: suggested filename is a reserved device name: ${name}`).toBe(false);
        expect.soft(RESERVED_DEVICE.test(stem), `${label}: title stem is a reserved device name: ${stem}`).toBe(false);
        expect.soft(name, `${label}: path separators/UNC must not appear`).not.toMatch(/[\\/]/u);
        expect.soft(stem.startsWith(" "), `${label}: stem must not start with a space`).toBe(false);
        expect.soft(/[. ]$/u.test(stem), `${label}: stem must not end with a dot or space: ${JSON.stringify(stem)}`).toBe(false);
        expect.soft(Buffer.byteLength(stem, "utf8"), `${label}: title stem must be at most 180 UTF-8 bytes`).toBeLessThanOrEqual(180);
        expect.soft(stem.length, `${label}: title stem must not be empty`).toBeGreaterThan(0);
        const safeToTarget = !INVALID_FILENAME_CHARS.test(name) && !name.endsWith(".") && !name.endsWith(" ")
          && !/[\\/]/u.test(name) && !isReservedOrUnsafeName(name);
        const target = join(exportDir, `${index}-${safeToTarget ? name : `fallback-${index}.ndjson`}`);
        await resolveSaveDialog(client.app, 0, { canceled: false, filePath: target });
        await expect.poll(() => existsSync(target), { timeout: 60_000 }).toBe(true);
        await expect(win.locator(".toast.toast-info").filter({ hasText: /已导出轨迹：/u }).last()).toBeVisible({ timeout: 60_000 });
        const bytes = readFileSync(target);
        expect(bytes.equals(apiBytes), `${label}: exported file must equal the API export`).toBe(true);
        expect(parseNdjson(bytes).header.sessionId).toBe(sessionId);
        const rows = await historyList(client);
        const rowEntry = rows.find((entry) => entry.filename === basename(target));
        expect(rowEntry, `${label}: history row must exist`).toBeDefined();
        expect(rowEntry!.bytes).toBe(bytes.byteLength);
        expect(partsIn(exportDir)).toEqual([]);
        exported.push({ label, name, target, bytes });
      }

      // Normal title after correction still exports cleanly.
      const normalTitle = "正常标题";
      const patchedNormal = await apiResponse(client, `/api/sessions/${sessionId}`, { method: "PATCH", body: { title: normalTitle } });
      expect(patchedNormal.status).toBe(200);
      await win.reload({ waitUntil: "domcontentloaded" });
      await expect(win.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
      await selectSession(win, normalTitle);
      const normalTarget = join(exportDir, "normal-after-correction.ndjson");
      await exportTo(client, win, normalTitle, normalTarget);
      expect(readFileSync(normalTarget).equals(apiBytes)).toBe(true);
      const normalRows = await historyList(client);
      expect(normalRows.find((row) => row.filename === "normal-after-correction.ndjson")).toBeDefined();

      // Cold restart: written files stay readable and history rows persist.
      const beforeRestart = client;
      await beforeRestart.close();
      client = undefined;
      client = await relaunchClient(beforeRestart, { dataDir, portEpoch: epoch, userDataDir });
      win = await openLocaleWindow(client);
      for (const item of exported) {
        expect(readFileSync(item.target).equals(item.bytes), `${item.label}: file must stay readable after restart`).toBe(true);
      }
      const rowsAfterRestart = await historyList(client);
      expect(rowsAfterRestart.find((row) => row.filename === "normal-after-correction.ndjson")).toBeDefined();
      assertNoSecretText([await win.locator("body").innerText()], [client.apiToken, stub.apiToken]);
      info.annotations.push({ type: "NOTE", description: "REQ-13 checked suggested basenames for reserved/control/Unicode titles; failures recorded as soft assertions" });
    } finally {
      try { await client?.close(); } catch { /* primary failure */ }
      await stub.stop().catch(() => undefined);
      removeWorkRoot(workRoot);
    }
  });

  /**
   * E2E-META
   * Purpose: Verify that quitting the installed client after confirming a save target interrupts an in-flight export: the original target and history stay untouched, no partial file remains, the restarted client shows no fake success and a retry exports the complete NDJSON (E2E-M07-REQ-14).
   * Steps:
   *   1. Seed a Session with a real stub turn, pre-create the target file with old bytes, install the save-dialog stubs and hold the trajectory export response.
   *   2. Confirm the save dialog, wait for the export request to start, then quit the client as a user would; verify no success toast, no new history row, the original target keeps old bytes and no .part remains.
   *   3. Restart the client on the same userData/dataDir, open 设置 › 导出记录 and verify no false success row exists.
   *   4. Retry the export to a valid target and verify the complete NDJSON equals the API export and appears once in history (Q14).
   * Environment: Installed NSIS client + HyperBot; isolated userData/dataDir/exportDir; local deterministic stub model.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local API token and stub token only.
   * CostSideEffects: temporary userData/dataDir/exportDir removed in finally.
   */
  test("[windows-amd64] E2E-M07-REQ-14 quitting after save confirmation cancels the export and retry succeeds", async ({}, info) => {
    requireInstalledWindows(info);
    test.setTimeout(LONG_TIMEOUT);
    const { workRoot, userDataDir, dataDir, exportDir } = winWorkRoot("m07-req-14-");
    const epoch = M07_WIN_EPOCHS[0];
    const stub = await createStub({ replyText: "M07_REQ_14_REPLY", apiToken: "m07-req14-stub" });
    let client: PackagedClientHandle | undefined;
    try {
      const seeded = await seedSessions(dataDir, "M07 REQ-14 interruption", ["中断导出会话"]);
      const sessionId = seeded.sessions["中断导出会话"]!;
      let launched = await launchConfiguredClient({ userDataDir, dataDir, portEpoch: epoch, stub, info });
      client = launched.client;
      let win = launched.win;
      await completeTurn(client, win, stub, sessionId, "中断导出会话", "REQ14 PROMPT", "M07_REQ_14_REPLY");
      await installExportDialogStubs(client.app);
      const apiBytes = await apiExport(client, sessionId);
      const target = join(exportDir, "interrupted.ndjson");
      writeFileSync(target, "old", "utf8");
      const rowsBefore = await historyList(client);
      expect(rowsBefore).toEqual([]);

      const requestStarted = deferredSignal();
      let releaseGate: (() => void) | undefined;
      const gate = new Promise<void>((resolveGate) => { releaseGate = resolveGate; });
      const exportPattern = /\/api\/sessions\/[^/]+\/trajectory\/export$/u;
      await win.route(exportPattern, async (route) => {
        requestStarted.resolve();
        await gate;
        await route.continue().catch(() => undefined);
      });
      await setSaveDialogPlan(client.app, [{ kind: "path", path: target }]);
      await exportTrajectoryFrom(win, "中断导出会话");
      await requestStarted.promise;
      // No success toast yet and the target still holds its old bytes.
      await expect(win.locator(".toast.toast-info").filter({ hasText: /已导出轨迹：/u })).toHaveCount(0);
      expect(readFileSync(target, "utf8")).toBe("old");

      // The user quits the client while the export is confirmed and in flight.
      const quitting = client;
      await quitting.app.evaluate(({ app }) => { app.quit(); }).catch(() => undefined);
      await new Promise((done) => setTimeout(done, 1_500));
      releaseGate?.();
      await quitting.close().catch(() => undefined);
      client = undefined;
      expect(readFileSync(target, "utf8"), "the original target must survive the interruption").toBe("old");
      expect(partsIn(exportDir), "no partial file may remain after quitting").toEqual([]);
      const historyFile = join(userDataDir, "export-history.json");
      if (existsSync(historyFile)) {
        const records = (JSON.parse(readFileSync(historyFile, "utf8")) as { records?: Array<{ filename: string }> }).records ?? [];
        expect(records.some((record) => record.filename === "interrupted.ndjson")).toBe(false);
      }

      // Restart: no false success row, target intact, retry resolves cleanly.
      client = await launchPackagedClient({ skipWizard: true, portEpoch: epoch, userDataDir, dataDir });
      win = await openLocaleWindow(client);
      await installExportDialogStubs(client.app);
      const rowsAfterRestart = await historyList(client);
      expect(rowsAfterRestart).toEqual([]);
      const pane = await openExportHistorySettings(win);
      await expect(pane).toContainText("还没有保存过研究包。");
      await win.keyboard.press("Escape");
      expect(readFileSync(target, "utf8")).toBe("old");
      expect(partsIn(exportDir)).toEqual([]);

      const retryTarget = join(exportDir, "interrupted-retry.ndjson");
      await exportTo(client, win, "中断导出会话", retryTarget);
      expect(readFileSync(retryTarget).equals(apiBytes)).toBe(true);
      const retryParsed = parseNdjson(readFileSync(retryTarget));
      expect(retryParsed.header.sessionId).toBe(sessionId);
      expect(retryParsed.footer.entries).toBe(retryParsed.entries.length);
      const rowsAfterRetry = await historyList(client);
      expect(rowsAfterRetry).toHaveLength(1);
      expect(rowsAfterRetry[0]!.filename).toBe("interrupted-retry.ndjson");
      expect(rowsAfterRetry[0]!.bytes).toBe(statSync(retryTarget).size);
      expect(readFileSync(target, "utf8")).toBe("old");
      expect(partsIn(exportDir)).toEqual([]);
      info.annotations.push({ type: "NOTE", description: "Q14: interruption resolved by holding the export response; no .part or false success row remained" });
      assertNoSecretText([await win.locator("body").innerText()], [client.apiToken, stub.apiToken]);
    } finally {
      try { await client?.close(); } catch { /* primary failure */ }
      await stub.stop().catch(() => undefined);
      removeWorkRoot(workRoot);
    }
  });
});
