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
  // Repeated identical failures coalesce into one row whose badge counts them
  // (#1828), so a new failure raises the row count rather than always adding a row.
  const errorToastTotal = async () => {
    const rowCount = await errorToasts.count();
    let total = 0;
    for (let index = 0; index < rowCount; index += 1) {
      const badge = errorToasts.nth(index).locator(".toast-count");
      const text = await badge.count() ? (await badge.innerText()).trim() : "";
      const match = /^×(\d+)$/u.exec(text);
      total += match ? Number(match[1]) : 1;
    }
    return total;
  };
  const beforeToasts = await errorToastTotal();
  await setSaveDialogPlan(client.app, [{ kind: "path", path: targetPath }]);
  await exportTrajectoryFrom(win, title);
  await expect.poll(async () => (await errorToastTotal()) > beforeToasts, { timeout: 60_000 }).toBe(true);
  await expect(errorToasts.last()).toBeVisible({ timeout: 60_000 });
  await expect(errorToasts.last()).toHaveCSS("opacity", "1");
}

function exportLinesWithoutCaptureTime(bytes: Buffer): string[] {
  return bytes.toString("utf8").split("\n").filter(Boolean).map((line) => {
    const row = JSON.parse(line) as Record<string, unknown>;
    if (row.type === "trajectory" || row.type === "complete") delete row.capturedAt;
    return JSON.stringify(row);
  });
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

  /**
   * E2E-META
   * Purpose: Verify installed-client export failures from API 401/404/500/aborted streams and native directory/missing-parent/read-only/ACL/locked targets leave no partial file, no history row and preserve the original target, and that retry recovers (E2E-M07-WIN-19).
   * Steps:
   *   1. Seed one Session with a real stub turn, complete it, create an existing target file with old bytes and install the save-dialog stubs.
   *   2. Inject API 404/500/aborted responses and fail on directory, missing-parent, read-only, ACL-denied and cross-process locked targets; after each check error toast, unchanged target, no .part, no extra files and unchanged history.
   *   3. Remove the faults and retry to the existing target; verify complete NDJSON records equal the API export apart from the per-export capturedAt timestamp and history gains exactly one successful row.
   *   4. Confirm the app stays usable for a subsequent export without credentials in errors/DOM/logs.
   *   5. Inject API 401 on the export request and verify the packaged shell's auth gate switches to its token-entry fallback page while the target/history stay unchanged and no success toast is shown.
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

      // API failures (401 is handled below by the global auth gate).
      let apiMode: "404" | "500" | "abort" = "404";
      let apiHits = 0;
      const exportPattern = /\/api\/sessions\/[^/]+\/trajectory\/export$/u;
      await win.route(exportPattern, async (route) => {
        apiHits += 1;
        if (apiMode === "abort") { await route.abort("failed"); return; }
        await route.fulfill({ contentType: "application/json", status: Number(apiMode), body: JSON.stringify({ error: `api-${apiMode}` }) });
      });
      for (const mode of ["404", "500", "abort"] as const) {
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
        // The deny-write ACE also blocks this process from enumerating the
        // directory; restore it before checking that no file was written.
        restoreAcl();
        restoreAcl = undefined;
        expect(readdirSync(deniedDir)).toEqual([]);
        await assertClean("acl target");
      }

      const lockedTarget = join(exportDir, "locked.ndjson");
      writeFileSync(lockedTarget, "old", "utf8");
      filesBefore.splice(0, filesBefore.length, ...readdirSync(exportDir).sort());
      lockedFile = await lockFileExclusive(lockedTarget);
      await exportExpectingError(client, win, "失败恢复导出会话", lockedTarget);
      // The exclusive lock that forced the export failure also blocks this
      // process from reading the target until the lock process exits.
      lockedFile.release();
      lockedFile = undefined;
      await expect.poll(() => {
        try { return readFileSync(lockedTarget, "utf8"); } catch { return "<locked>"; }
      }, { timeout: 15_000 }).toBe("old");
      expect(readFileSync(target, "utf8")).toBe("old");
      expect(partsIn(exportDir)).toEqual([]);
      expect(await historyList(client)).toHaveLength(historyBefore);

      // Retry to the existing target succeeds; history gains one row.
      await exportTo(client, win, "失败恢复导出会话", target);
      expect(exportLinesWithoutCaptureTime(readFileSync(target))).toEqual(exportLinesWithoutCaptureTime(apiA));
      expect(parseNdjson(readFileSync(target)).header.sessionId).toBe(idA);
      expect(await historyList(client)).toHaveLength(historyBefore + 1);
      expect(partsIn(exportDir)).toEqual([]);
      // App and exporter remain usable afterwards.
      const followUp = join(exportDir, "follow-up.ndjson");
      await exportTo(client, win, "后续导出对照", followUp);
      expect(exportLinesWithoutCaptureTime(readFileSync(followUp))).toEqual(
        exportLinesWithoutCaptureTime(await apiExport(client, idB)),
      );
      const errorTexts = await win.locator(".toast.toast-error").allInnerTexts();
      assertNoSecretText([errorTexts.join("\n"), await win.locator("body").innerText()], [client.apiToken, stub.apiToken]);
      const logHits = scanLogDirsForSecrets([join(dataDir, "logs"), join(userDataDir, "logs")], [client.apiToken, stub.apiToken]);
      expect(logHits).toEqual([]);

      // API 401 belongs to the packaged shell's auth gate: the main process
      // sees the 401 and switches the window to its token-entry fallback page;
      // no export error toast is expected, while the target and history stay
      // untouched.
      const targetBefore401 = readFileSync(target);
      const historyBefore401 = (await historyList(client)).length;
      const filesBefore401 = readdirSync(exportDir).sort();
      const successToasts = win.locator(".toast.toast-info").filter({ hasText: /已导出轨迹：/u });
      const successCountBefore401 = await successToasts.count();
      await win.route(exportPattern, async (route) => {
        apiHits += 1;
        await route.fulfill({ contentType: "application/json", status: 401, body: JSON.stringify({ error: "api-401" }) });
      });
      const hitsBefore401 = apiHits;
      await setSaveDialogPlan(client.app, [{ kind: "path", path: target }]);
      await exportTrajectoryFrom(win, "失败恢复导出会话");
      await expect.poll(async () => apiHits > hitsBefore401, { timeout: 60_000 }).toBe(true);
      await expect.poll(() => win.url(), { timeout: 60_000 }).toMatch(/fallback\.html$/u);
      await expect(win.locator("h1", { hasText: "需要本地服务访问令牌" })).toBeVisible();
      await expect(win.locator("#token")).toBeVisible();
      expect(readFileSync(target).equals(targetBefore401)).toBe(true);
      expect(await historyList(client)).toHaveLength(historyBefore401);
      expect(partsIn(exportDir)).toEqual([]);
      expect(readdirSync(exportDir).sort()).toEqual(filesBefore401);
      expect(await successToasts.count()).toBeLessThanOrEqual(successCountBefore401);
      await win.unroute(exportPattern).catch(() => undefined);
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
});
