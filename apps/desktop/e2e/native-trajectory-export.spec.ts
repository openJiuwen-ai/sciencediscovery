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
 * E2E-META
 * Purpose: Exercise trajectory export through the native Windows save dialog, real file system and export history (E2E-M07-36, E2E-M07-39, E2E-M07-41, E2E-M07-42).
 * Steps:
 *   1. Export a real Session's trajectory through the stubbed OS save dialog, compare bytes with the API export, reveal the file and read the export history row (E2E-M07-36).
 *   2. Cancel, overwrite, re-export and switch Sessions while the save dialog is pending; verify archived Sessions still export through the API (E2E-M07-39).
 *   3. Scrub long/illegal/blank titles, export an empty trajectory, and fail on a directory/missing parent before a valid retry (E2E-M07-41).
 *   4. Inject a 500/network failure/empty body on the export route and verify no file, no history row and recovery on retry (E2E-M07-42).
 * Environment: Native Windows/macOS Electron with the real main process, preload, API and Store; local deterministic model stub.
 * Type: mocked
 * LLM: deterministic local model fixture; no real model endpoint.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: generated test token only
 * CostSideEffects: test-owned loopback services, temporary export files and directories only
 */
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { ElectronApplication, Page } from "@playwright/test";
import type { SessionRun } from "@sciencediscovery/schema";

import { test, expect } from "./native-fixture.js";
import type { Product } from "./system-fixture.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const tag = ["@category:st", "@isolation:global", "@os:windows", "@arch:amd64", "@model:mock", "@mocked"];

type SaveOptions = {
  buttonLabel?: string;
  defaultPath?: string;
  filters?: Array<{ extensions: string[]; name: string }>;
  properties?: string[];
  title?: string;
};
type ExportRow = { id: string; token: string; filename: string; bytes: number; sessionTitle?: string; exists: boolean; directory?: string };

async function openWindow(native: { app: ElectronApplication }, title: string): Promise<Page> {
  const page = await native.app.firstWindow();
  await page.evaluate(() => {
    localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN");
    localStorage.setItem("sciencediscovery-desktop:guide", "1");
  });
  await page.reload();
  await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });
  const row = page.locator(".side-session-name", { hasText: title });
  await expect(row).toBeVisible({ timeout: 30_000 });
  await row.click();
  await expect(page.locator(".task-head-title")).toHaveText(title);
  return page;
}

async function sendTurn(page: Page, product: Product, sessionId: string, prompt: string): Promise<SessionRun> {
  await page.locator("#composer-textarea").fill(prompt);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect.poll(async () => {
    const list = await product.api(`/api/sessions/${sessionId}/runs`) as SessionRun[];
    return list.map((run) => run.status);
  }, { timeout: 60_000 }).toEqual(expect.arrayContaining(["completed"]));
  const list = await product.api(`/api/sessions/${sessionId}/runs`) as SessionRun[];
  return list.find((run) => run.prompt === prompt)!;
}

async function makeSession(product: Product, workspaceId: string, title: string): Promise<string> {
  const created = await product.api(`/api/projects/${workspaceId}/sessions`, {
    title, modelId: product.model.id,
  }) as { firstSession: { id: string } };
  await product.migrateOfflineStore(`await store.appendMessage(${JSON.stringify(created.firstSession.id)}, "assistant", "Seeded conversation.");`);
  return created.firstSession.id;
}

async function stubDialog(app: ElectronApplication, mode: {
  kind: "cancel" | "path" | "pending";
  path?: string;
}): Promise<void> {
  await app.evaluate(({ dialog }, config) => {
    const store = globalThis as typeof globalThis & {
      __saveCalls?: SaveOptions[];
      __saveResolved?: boolean;
      __resolveSave?: (value: { canceled: boolean; filePath?: string }) => void;
    };
    store.__saveCalls = [];
    store.__saveResolved = false;
    dialog.showSaveDialog = async (_window: unknown, options: unknown) => {
      store.__saveCalls!.push(options as SaveOptions);
      if (config.kind === "cancel") return { canceled: true, filePath: "" };
      if (config.kind === "pending") {
        return await new Promise<{ canceled: boolean; filePath?: string }>((resolve) => {
          store.__resolveSave = resolve;
        });
      }
      return { canceled: false, filePath: config.path };
    };
  }, mode);
}

async function saveCalls(app: ElectronApplication): Promise<SaveOptions[]> {
  return app.evaluate(() => (globalThis as { __saveCalls?: SaveOptions[] }).__saveCalls ?? []);
}

async function exportHistory(app: ElectronApplication): Promise<ExportRow[]> {
  return app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]!.webContents.executeJavaScript("window.sdShell.exportHistory.list()")) as Promise<ExportRow[]>;
}

async function exportFromMenu(page: Page, title: string): Promise<void> {
  const row = page.locator(".side-row").filter({ hasText: title }).first();
  await row.hover();
  await row.getByRole("button", { name: "会话菜单", exact: true }).click();
  await page.getByRole("menuitem", { name: "导出", exact: true }).hover();
  await page.getByRole("menuitem", { name: "导出轨迹" }).click();
}

async function apiExport(product: Product, sessionId: string): Promise<Buffer> {
  const response = await fetch(`${product.origin}/api/sessions/${sessionId}/trajectory/export`, {
    headers: { authorization: `Bearer ${product.token}` },
  });
  expect(response.ok, `export ${sessionId}: ${response.status}`).toBe(true);
  return Buffer.from(await response.arrayBuffer());
}

function parseNdjson(bytes: Buffer | string): { header: Record<string, unknown>; entries: Record<string, unknown>[]; footer: Record<string, unknown> } {
  const text = typeof bytes === "string" ? bytes : bytes.toString("utf8");
  const lines = text.trimEnd().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  return { entries: lines.slice(1, -1), footer: lines.at(-1)!, header: lines[0]! };
}

async function partsIn(directory: string): Promise<string[]> {
  return (await readdir(directory).catch(() => [])).filter((name) => name.endsWith(".part"));
}

test.describe("Native trajectory export on Windows Electron", { tag }, () => {
  test("E2E-M07-36 exporting from the session menu saves the API's NDJSON through the native dialog and records history", async ({ native, product, workspace }) => {
    test.setTimeout(180_000);
    const title = "晶体结构分析";
    const sessionId = workspace.sessionId;
    await product.api(`/api/sessions/${sessionId}`, { title, modelId: product.model.id }, "PATCH");
    const page = await openWindow(native, title);
    await sendTurn(page, product, sessionId, "导出轨迹的原生回合");
    const target = resolve(native.directory, "native-trajectory.ndjson");

    await stubDialog(native.app, { kind: "pending", path: target });
    await native.app.evaluate(({ shell }) => {
      shell.showItemInFolder = (path: string) => {
        (globalThis as { __revealedPath?: string }).__revealedPath = path;
      };
    });
    const exportRequests: string[] = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.pathname.endsWith("/trajectory/export")) exportRequests.push(url.pathname);
    });

    await exportFromMenu(page, title);
    await expect.poll(async () => (await saveCalls(native.app)).length).toBe(1);
    const options = (await saveCalls(native.app))[0]!;
    expect(options.title).toBe("导出轨迹（包含完整对话和工具结果，请妥善保管）");
    expect(options.buttonLabel).toBe("保存");
    expect(options.filters).toEqual([{ extensions: ["ndjson"], name: "轨迹文件（NDJSON）" }]);
    expect(options.properties).toEqual(expect.arrayContaining(["showOverwriteConfirmation", "createDirectory"]));
    expect(basename(options.defaultPath ?? "")).toMatch(/^晶体结构分析_轨迹_\d{8}_\d{4}\.ndjson$/u);
    // Choosing the destination happens before the export request is opened.
    expect(exportRequests).toHaveLength(0);

    await native.app.evaluate(({ }, path) => {
      const store = globalThis as { __resolveSave?: (value: { canceled: boolean; filePath?: string }) => void };
      store.__resolveSave?.({ canceled: false, filePath: path });
    }, target);
    const toast = page.locator(".toast.toast-info").filter({ hasText: "已导出轨迹：晶体结构分析_轨迹_" });
    await expect(toast).toBeVisible({ timeout: 30_000 });
    await expect(toast).toHaveCSS("opacity", "1");
    await expect.poll(() => partsIn(native.directory)).toEqual([]);

    const saved = await readFile(target);
    const apiBytes = await apiExport(product, sessionId);
    expect(saved.equals(apiBytes)).toBe(true);
    const parsed = parseNdjson(saved);
    expect(parsed.header.type).toBe("trajectory");
    expect(parsed.entries.every((entry) => entry.type === "entry")).toBe(true);
    expect(parsed.footer).toMatchObject({ type: "complete", entries: parsed.entries.length });
    expect(parsed.entries.length).toBeGreaterThan(0);

    // The success action reveals the exact saved file through the shell.
    await toast.getByRole("button", { name: "打开文件位置" }).click();
    await expect.poll(() => native.app.evaluate(() => (globalThis as { __revealedPath?: string }).__revealedPath)).toBe(target);

    // 设置 › 导出记录 lists the saved trajectory row without the full path.
    const rows = await exportHistory(native.app);
    const row = rows.find((item) => item.filename === basename(target));
    expect(row).toBeDefined();
    expect(row!.bytes).toBe(saved.length);
    expect(row!.sessionTitle).toBe(title);
    expect(JSON.stringify(row)).not.toContain(native.directory);
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "设置" });
    await settings.getByRole("button", { name: "导出记录" }).click();
    const pane = settings.locator(".export-history-settings");
    await expect(pane).toBeVisible();
    await expect(pane.locator(".export-history-name").filter({ hasText: basename(target) })).toHaveCount(1);
    await expect(pane).toContainText(title);
    await expect(pane).not.toContainText(native.directory);
  });

  test("E2E-M07-39 cancel, overwrite, re-export, archived API export and a pending dialog across Session switch", async ({ native, product, workspace }) => {
    test.setTimeout(180_000);
    const titleA = "导出会话甲";
    const titleB = "导出会话乙";
    const sessionA = workspace.sessionId;
    await product.api(`/api/sessions/${sessionA}`, { title: titleA, modelId: product.model.id }, "PATCH");
    const sessionB = await makeSession(product, workspace.id, titleB);
    const page = await openWindow(native, titleA);
    await sendTurn(page, product, sessionA, "会话甲的回合");
    const exportRequests: string[] = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.pathname.endsWith("/trajectory/export")) exportRequests.push(url.pathname);
    });

    // Cancel: no export request, no file, no history row, no toast.
    await stubDialog(native.app, { kind: "cancel" });
    await exportFromMenu(page, titleA);
    await expect.poll(async () => (await saveCalls(native.app)).length).toBe(1);
    await page.waitForTimeout(300);
    expect(exportRequests).toHaveLength(0);
    expect(await exportHistory(native.app)).toEqual([]);
    await expect(page.locator(".toast").filter({ hasText: "已导出轨迹" })).toHaveCount(0);
    await expect(page.locator(".toast.toast-error")).toHaveCount(0);

    // Cancelling and retrying with a new target succeeds.
    const firstTarget = resolve(native.directory, "first-export.ndjson");
    await stubDialog(native.app, { kind: "path", path: firstTarget });
    await exportFromMenu(page, titleA);
    await expect(page.locator(".toast.toast-info").filter({ hasText: "已导出轨迹：" })).toBeVisible({ timeout: 30_000 });
    const firstRows = await exportHistory(native.app);
    expect(firstRows).toHaveLength(1);
    expect(firstRows[0]!.sessionTitle).toBe(titleA);

    // Choosing an existing file replaces it atomically and adds a new row (the
    // token is the record id for a trajectory row).
    await writeFile(firstTarget, "old");
    await exportFromMenu(page, titleA);
    await expect.poll(async () => (await exportHistory(native.app)).length).toBe(2);
    const overwritten = await readFile(firstTarget);
    expect(overwritten.toString("utf8")).not.toBe("old");
    const parsed = parseNdjson(overwritten);
    expect(parsed.header.type).toBe("trajectory");
    expect(parsed.footer.entries).toBe(parsed.entries.length);
    expect(await partsIn(native.directory)).toEqual([]);
    const secondRows = await exportHistory(native.app);
    expect(secondRows.some((row) => row.filename === basename(firstTarget))).toBe(true);

    // A new path for the same Session adds another row.
    const secondTarget = resolve(native.directory, "second-export.ndjson");
    await stubDialog(native.app, { kind: "path", path: secondTarget });
    await exportFromMenu(page, titleA);
    await expect.poll(async () => (await exportHistory(native.app)).length).toBe(3);
    expect((await readFile(secondTarget)).equals(await apiExport(product, sessionA))).toBe(true);

    // An archived Session still exports the same committed trajectory through
    // the API and refuses new runs; the Sidebar entry is gone after archive.
    const beforeArchive = await apiExport(product, sessionA);
    const archived = await fetch(`${product.origin}/api/sessions/${sessionA}/archive`, {
      method: "POST", headers: { authorization: `Bearer ${product.token}` },
    });
    expect(archived.ok).toBe(true);
    expect((await apiExport(product, sessionA)).equals(beforeArchive)).toBe(true);
    const refusedRun = await fetch(`${product.origin}/api/sessions/${sessionA}/runs`, {
      method: "POST",
      headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
      body: JSON.stringify({ content: "归档会话不应增长" }),
    });
    expect(refusedRun.status).toBe(409);
    await page.reload();
    await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });
    await expect(page.locator(".side-session-name", { hasText: titleA })).toHaveCount(0);

    // A pending dialog bound to Session A while the reader switches to B still
    // writes A's trajectory and filename.
    const sessionC = await makeSession(product, workspace.id, "切换目标会话");
    await page.reload();
    await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });
    await page.locator(".side-session-name", { hasText: "切换目标会话" }).click();
    await expect(page.locator(".task-head-title")).toHaveText("切换目标会话");
    await page.locator(".side-session-name", { hasText: titleB }).click();
    await expect(page.locator(".task-head-title")).toHaveText(titleB);
    const pendingTarget = resolve(native.directory, "pending-export.ndjson");
    await stubDialog(native.app, { kind: "pending", path: pendingTarget });
    await exportFromMenu(page, titleB);
    await expect.poll(async () => (await saveCalls(native.app)).length).toBeGreaterThan(0);
    await page.locator(".side-session-name", { hasText: "切换目标会话" }).click();
    await expect(page.locator(".task-head-title")).toHaveText("切换目标会话");
    await native.app.evaluate(({ dialog }, target) => {
      const store = globalThis as { __resolveSave?: (value: { canceled: boolean; filePath?: string }) => void };
      store.__resolveSave?.({ canceled: false, filePath: target });
    }, pendingTarget);
    await expect(page.locator(".toast.toast-info").filter({ hasText: "已导出轨迹：导出会话乙_轨迹_" })).toBeVisible({ timeout: 30_000 });
    const pendingBytes = await readFile(pendingTarget);
    const pendingParsed = parseNdjson(pendingBytes);
    expect(pendingParsed.header.sessionId).toBe(sessionB);
    await expect(page.locator(".task-head-title")).toHaveText("切换目标会话");
    expect(sessionC).not.toBe(sessionB);
  });

  test("E2E-M07-41 scrubbed titles, empty trajectories and failing save targets behave without leftovers", async ({ native, product, workspace }) => {
    test.setTimeout(180_000);
    const longTitle = `超长标题${"中".repeat(120)}`;
    const illegalTitle = '非法/名:*?"<>| 空白';
    const longSession = await makeSession(product, workspace.id, longTitle);
    const illegalSession = await makeSession(product, workspace.id, illegalTitle);
    const emptySession = await makeSession(product, workspace.id, "空轨迹导出");
    const page = await openWindow(native, illegalTitle);
    await sendTurn(page, product, illegalSession, "非法标题会话回合");

    // Illegal characters become underscores, whitespace collapses and the
    // suffix survives; the bytes match the API export.
    const illegalTarget = resolve(native.directory, "illegal.ndjson");
    await stubDialog(native.app, { kind: "path", path: illegalTarget });
    await exportFromMenu(page, illegalTitle);
    await expect.poll(async () => (await saveCalls(native.app)).length).toBe(1);
    const illegalName = basename((await saveCalls(native.app))[0]!.defaultPath ?? "");
    expect(illegalName).toMatch(/^非法_名_{8} 空白_轨迹_\d{8}_\d{4}\.ndjson$/u);
    expect(illegalName).not.toMatch(/[\\/:*?"<>|]/u);
    await expect.poll(async () => (await exportHistory(native.app)).length).toBe(1);
    expect((await readFile(illegalTarget)).equals(await apiExport(product, illegalSession))).toBe(true);

    // A long Chinese title is capped so the whole basename stays under 255
    // bytes and the title part under 180 UTF-8 bytes.
    await page.locator(".side-session-name", { hasText: longTitle.slice(0, 6) }).click();
    await expect(page.locator(".task-head-title")).toHaveText(longTitle);
    const longTarget = resolve(native.directory, "long-title.ndjson");
    await stubDialog(native.app, { kind: "path", path: longTarget });
    await exportFromMenu(page, longTitle);
    await expect.poll(async () => (await saveCalls(native.app)).length).toBe(1);
    const longName = basename((await saveCalls(native.app))[0]!.defaultPath ?? "");
    expect(longName.endsWith(".ndjson")).toBe(true);
    expect(longName).toContain("_轨迹_");
    expect(Buffer.byteLength(longName, "utf8")).toBeLessThanOrEqual(255);
    const titlePart = longName.replace(/_轨迹_\d{8}_\d{4}\.ndjson$/u, "");
    expect(Buffer.byteLength(titlePart, "utf8")).toBeLessThanOrEqual(180);
    await expect.poll(async () => (await exportHistory(native.app)).length).toBe(2);
    expect((await readFile(longTarget)).equals(await apiExport(product, longSession))).toBe(true);

    // An empty trajectory is a valid NDJSON with header + complete (0 entries)
    // and still records a history row.
    await page.locator(".side-session-name", { hasText: "空轨迹导出" }).click();
    await expect(page.locator(".task-head-title")).toHaveText("空轨迹导出");
    const emptyTarget = resolve(native.directory, "empty.ndjson");
    await stubDialog(native.app, { kind: "path", path: emptyTarget });
    await exportFromMenu(page, "空轨迹导出");
    await expect.poll(async () => (await exportHistory(native.app)).length).toBe(3);
    const emptyParsed = parseNdjson(await readFile(emptyTarget));
    expect(emptyParsed.header.type).toBe("trajectory");
    expect(emptyParsed.entries).toEqual([]);
    expect(emptyParsed.footer).toMatchObject({ type: "complete", entries: 0 });

    // Failure targets: an existing directory and a missing parent both fail
    // with the error toast, leave no `.part`, and record no history row.
    const historyBeforeFailure = (await exportHistory(native.app)).length;
    const targetDirectory = resolve(native.directory, "target-dir");
    await mkdir(targetDirectory, { recursive: true });
    await stubDialog(native.app, { kind: "path", path: targetDirectory });
    await exportFromMenu(page, "空轨迹导出");
    await expect(page.locator(".toast.toast-error").last()).toContainText("导出轨迹失败");
    const missingParentTarget = resolve(native.directory, "missing-parent", "out.ndjson");
    await stubDialog(native.app, { kind: "path", path: missingParentTarget });
    await exportFromMenu(page, "空轨迹导出");
    await expect(page.locator(".toast.toast-error").last()).toContainText("导出轨迹失败");
    expect((await exportHistory(native.app)).length).toBe(historyBeforeFailure);
    expect(await partsIn(native.directory)).toEqual([]);
    await expect(readFile(missingParentTarget)).rejects.toBeDefined();
    expect(await readdir(targetDirectory)).toEqual([]);

    // Retry to a valid path succeeds and only the new success is recorded.
    const retryTarget = resolve(native.directory, "retry.ndjson");
    await stubDialog(native.app, { kind: "path", path: retryTarget });
    await exportFromMenu(page, "空轨迹导出");
    await expect.poll(async () => (await exportHistory(native.app)).length).toBe(historyBeforeFailure + 1);
    expect(parseNdjson(await readFile(retryTarget)).footer).toMatchObject({ entries: 0 });
    expect(await partsIn(native.directory)).toEqual([]);
  });

  test("E2E-M07-42 native export failures: 500, interrupted response and empty body leave no file or history", async ({ native, product, workspace }) => {
    test.setTimeout(180_000);
    const title = "失败导出会话";
    const sessionId = workspace.sessionId;
    await product.api(`/api/sessions/${sessionId}`, { title, modelId: product.model.id }, "PATCH");
    const page = await openWindow(native, title);
    await sendTurn(page, product, sessionId, "失败导出回合");
    let exportHits = 0;
    let mode: "ok" | 500 | "abort" | "empty" = "ok";
    await page.route(/\/api\/sessions\/[^/]+\/trajectory\/export$/u, async (route) => {
      exportHits += 1;
      if (mode === "ok") { await route.continue(); return; }
      if (mode === "abort") { await route.abort("failed"); return; }
      if (mode === "empty") {
        await route.fulfill({ body: "", contentType: "application/x-ndjson", status: 200 });
        return;
      }
      await route.fulfill({ contentType: "application/json", status: 500, body: JSON.stringify({ error: "export failed" }) });
    });

    // Cancel with a failing route still sends no request.
    await stubDialog(native.app, { kind: "cancel" });
    await exportFromMenu(page, title);
    await expect.poll(async () => (await saveCalls(native.app)).length).toBe(1);
    await page.waitForTimeout(250);
    expect(exportHits).toBe(0);
    expect(await exportHistory(native.app)).toEqual([]);

    for (const failure of [500, "abort", "empty"] as const) {
      mode = failure;
      const target = resolve(native.directory, `failure-${String(failure)}.ndjson`);
      await stubDialog(native.app, { kind: "path", path: target });
      await exportFromMenu(page, title);
      await expect(page.locator(".toast.toast-error").last()).toContainText("导出轨迹失败", { timeout: 30_000 });
      await expect(page.locator(".toast.toast-info").filter({ hasText: "已导出轨迹" })).toHaveCount(0);
      await expect(readFile(target)).rejects.toBeDefined();
      expect(await partsIn(native.directory)).toEqual([]);
      expect(await exportHistory(native.app)).toEqual([]);
    }
    expect(exportHits).toBe(3);

    // Recovery: a normal response writes the complete NDJSON and one history row.
    mode = "ok";
    const okTarget = resolve(native.directory, "recovered.ndjson");
    await stubDialog(native.app, { kind: "path", path: okTarget });
    await exportFromMenu(page, title);
    await expect(page.locator(".toast.toast-info").filter({ hasText: "已导出轨迹：" })).toBeVisible({ timeout: 30_000 });
    await expect.poll(async () => (await exportHistory(native.app)).length).toBe(1);
    const recovered = await readFile(okTarget);
    expect(recovered.equals(await apiExport(product, sessionId))).toBe(true);
    expect(await partsIn(native.directory)).toEqual([]);
  });
});
