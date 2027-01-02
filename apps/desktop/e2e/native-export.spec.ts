// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

/**
 * E2E-META
 * Purpose: Verify export through the Electron shell.
 * Steps:
 *   1. Verify that a cancelled chooser leaves an earlier selected native destination available for its own save.
 *   2. Also verify that an orderly native quit clears an active part file before starting the next shell.
 * Environment: Native Windows Electron and an isolated local product stack. JiuwenSwarm is attached when the system fixture starts.
 * Type: mocked
 * LLM: Deterministic local model responses when a test sends a turn.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: No external service calls required.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, app state and temporary files.
 */

import { requireValue } from "../../../test/helpers/st-assertions.js";
import type { ElectronApplication } from "@playwright/test";
import { mkdir, readFile, readdir, rename, rmdir, writeFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { test, expect } from "./native-fixture.js";

type HistoryRow = { id: string; token: string; filename: string; bytes: number; exists: boolean; level?: string; path?: string };
type SaveResult = { canceled: boolean; token: string | null };

async function renderer<T>(app: ElectronApplication, expression: string): Promise<T> {
  return app.evaluate(({ BrowserWindow }, source) => BrowserWindow.getAllWindows()[0]!.webContents.executeJavaScript(source), expression);
}

const call = <T>(app: ElectronApplication, area: "exportFile" | "exportHistory", method: string, ...args: unknown[]) =>
  renderer<T>(app, `window.sdShell.${area}.${method}(...${JSON.stringify(args)})`);
const listed = (app: ElectronApplication) => call<HistoryRow[]>(app, "exportHistory", "list");
const chunk = (app: ElectronApplication, token: string, bytes: number[]) =>
  renderer(app, `window.sdShell.exportFile.streamChunk(${JSON.stringify(token)}, Uint8Array.from(${JSON.stringify(bytes)}).buffer)`);

async function selectDestination(app: ElectronApplication, target: string | null, name = "suggested.sdresearch", options?: unknown) {
  // Replace the OS chooser only. Its real caller, preload, IPC and file writers all run unchanged.
  await app.evaluate(({ dialog }, path) => {
    dialog.showSaveDialog = async (_windowOrOptions, options) => {
      (globalThis as typeof globalThis & { selectedExportOptions?: unknown }).selectedExportOptions = options;
      return { canceled: path === null, filePath: path ?? undefined };
    };
  }, target);
  return call<SaveResult>(app, "exportFile", "saveDialog", name, options);
}

async function begin(app: ElectronApplication, target: string) {
  const selection = await selectDestination(app, target);
  expect(selection.canceled).toBe(false);
  expect(selection.token).toEqual(expect.any(String));
  await call(app, "exportFile", "streamBegin", selection.token);
  return requireValue(selection.token, "selection.token");
}

async function save(app: ElectronApplication, target: string, bytes: number[], id: string) {
  const token = await begin(app, target);
  await chunk(app, token, bytes);
  await call(app, "exportFile", "streamEnd", token, { recordId: id, level: "complete" });
  return token;
}

const parts = async (directory: string) => (await readdir(directory)).filter(name => name.endsWith(".part"));

const write = (app: ElectronApplication, token: string | null, bytes: number[], meta?: unknown) =>
  renderer(app, `window.sdShell.exportFile.write(${JSON.stringify(token)}, Uint8Array.from(${JSON.stringify(bytes)}).buffer, ${JSON.stringify(meta)})`);

test.describe("Native export IPC on Windows", {
  tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:windows", "@arch:amd64", "@model:mock", "@mocked"],
}, () => {
  test("a cancelled chooser leaves an earlier selected native destination available for its own save", async ({ native }) => {
    const chosen = resolve(native.directory, "previous-authorized-choice.sdresearch");
    const { token } = await selectDestination(native.app, chosen);
    await expect(selectDestination(native.app, null)).resolves.toEqual({ canceled: true, token: null });
    await expect(write(native.app, null, [5])).rejects.toThrow("保存位置无效");
    expect(await write(native.app, token, [5, 6], { recordId: "first-choice" })).toEqual({ ok: true });
    expect(await readFile(chosen)).toEqual(Buffer.from([5, 6]));
    expect((await listed(native.app)).map(row => row.id)).toEqual(["first-choice"]);
  });

  test("the thirty-third dialog choice evicts the oldest unused token but retains its immediate successor", async ({ native }) => {
    await native.app.evaluate(({ dialog }, directory) => {
      let index = 0;
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: directory + "/choice-" + (++index) + ".sdresearch" });
    }, native.directory);
    const issued = [];
    for (let index = 0; index < 33; index++) {
      const selection = await call<SaveResult>(native.app, "exportFile", "saveDialog", "choose.sdresearch");
      expect(selection.canceled).toBe(false);
      issued.push(selection.token);
    }
    expect(new Set(issued).size).toBe(33);
    await expect(write(native.app, issued[0]!, [1])).rejects.toThrow("保存位置无效");
    expect(await write(native.app, issued[1]!, [2], { recordId: "second-choice" })).toEqual({ ok: true });
    await expect(readFile(resolve(native.directory, "choice-1.sdresearch"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(resolve(native.directory, "choice-2.sdresearch"))).toEqual(Buffer.from([2]));
  });

  test("an unused dialog choice expires when the native app restarts and a new choice can save there", async ({ native }) => {
    const target = resolve(native.directory, "uncommitted-choice.sdresearch");
    const { token } = await selectDestination(native.app, target);
    await native.restart();
    await expect(call(native.app, "exportFile", "streamBegin", token)).rejects.toThrow("保存位置无效");
    expect(await listed(native.app)).toEqual([]);
    const newToken = await save(native.app, target, [12, 1], "after-uncommitted-choice");
    expect(newToken).not.toBe(token);
    expect(await readFile(target)).toEqual(Buffer.from([12, 1]));
  });

  test("a completed native export token can reveal from durable history after restart while a write requires a new choice", async ({ native }) => {
    const target = resolve(native.directory, "durable-reveal-only.sdresearch");
    const token = await save(native.app, target, [3, 7], "durable-reveal-only");
    await native.restart();
    await native.app.evaluate(({ shell }) => {
      shell.showItemInFolder = path => { Reflect.set(globalThis, "ownedLastRevealedPath", path); };
    });
    await expect(write(native.app, token, [8, 8])).rejects.toThrow("保存位置无效");
    expect(await call(native.app, "exportHistory", "reveal", token)).toEqual({ missing: false, ok: true });
    expect(await native.app.evaluate(() => Reflect.get(globalThis, "ownedLastRevealedPath"))).toBe(target);
    expect(await readFile(target)).toEqual(Buffer.from([3, 7]));
  });

  test("a cancelled save in the next process does not displace the last directory selected in the previous process", async ({ native }) => {
    const directory = resolve(native.directory, "allocated export location");
    await mkdir(directory);
    await selectDestination(native.app, resolve(directory, "first.sdresearch"));
    await native.restart();
    const result = await selectDestination(native.app, null, "next.sdresearch");
    expect(result).toEqual({ canceled: true, token: null });
    const options = await native.app.evaluate(() => Reflect.get(globalThis, "selectedExportOptions"));
    expect(options.defaultPath).toBe(resolve(directory, "next.sdresearch"));
    const persisted = JSON.parse(await readFile(resolve(native.userData, "export-state.json"), "utf8"));
    expect(persisted.lastExportDir).toBe(directory);
    expect(await listed(native.app)).toEqual([]);
  });

  test("a single-buffer save rejects a malformed data value and can retry on the same selected destination", async ({ native }) => {
    const target = resolve(native.directory, "valid-bytes-after-retry.sdresearch");
    const { token } = await selectDestination(native.app, target);
    await expect(call(native.app, "exportFile", "write", token, "not a byte buffer", { recordId: "malformed" })).rejects.toThrow("导出数据无效");
    expect(await listed(native.app)).toEqual([]);
    await expect(readFile(target)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await write(native.app, token, [0, 190], { recordId: "corrected" })).toEqual({ ok: true });
    expect(await readFile(target)).toEqual(Buffer.from([0, 190]));
    expect((await listed(native.app)).map(row => row.id)).toEqual(["corrected"]);
  });

  test("forgetting the first of two native history records leaves the second choice for the same destination intact", async ({ native }) => {
    const target = resolve(native.directory, "selected-anew.sdresearch");
    const first = await save(native.app, target, [2], "historical-research");
    const second = await save(native.app, target, [7, 9], "current-research");
    expect(first).not.toBe(second);
    expect(await call(native.app, "exportHistory", "forget", "historical-research")).toEqual({ ok: true });
    await expect(write(native.app, first, [9])).rejects.toThrow("保存位置无效");
    expect((await listed(native.app)).map(row => [row.id, row.token])).toEqual([["current-research", second]]);
    expect(await readFile(target)).toEqual(Buffer.from([7, 9]));
  });

  test("streaming delays replacement and history until the native process commits every chunk", async ({ native }) => {
    const target = resolve(native.directory, "retained.sdresearch");
    await writeFile(target, "prior bytes");
    const token = await begin(native.app, target);
    await chunk(native.app, token, [0, 0xff, 0x12]);
    await chunk(native.app, token, [0x7f, 0, 0x69]);
    expect(await readFile(target, "utf8")).toBe("prior bytes");
    expect(await parts(native.directory)).toHaveLength(1);
    expect(await listed(native.app)).toEqual([]);

    expect(await call(native.app, "exportFile", "streamEnd", token, { recordId: "multi-chunk", level: "necessary" })).toEqual({ ok: true });
    expect(await readFile(target)).toEqual(Buffer.from([0, 0xff, 0x12, 0x7f, 0, 0x69]));
    expect(await parts(native.directory)).toEqual([]);
    await native.restart();
    const rows = await listed(native.app);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: "multi-chunk", filename: basename(target), bytes: 6, exists: true, level: "necessary", token });
    expect(rows[0]?.path).toBeUndefined();
  });

  test("a cancelled native save choice preserves the previous directory after restarting", async ({ native }) => {
    const directory = resolve(native.directory, "chosen");
    await mkdir(directory);
    const target = resolve(directory, "first.sdresearch");
    await save(native.app, target, [0x41], "first-choice");
    await native.restart();
    const result = await selectDestination(native.app, null);
    expect(result).toEqual({ canceled: true, token: null });
    const options = await native.app.evaluate(() => (globalThis as typeof globalThis & { selectedExportOptions: { defaultPath: string } }).selectedExportOptions);
    expect(options.defaultPath).toBe(resolve(directory, "suggested.sdresearch"));
    expect((await listed(native.app)).map(row => row.id)).toEqual(["first-choice"]);
    expect(await readdir(directory)).toEqual(["first.sdresearch"]);
  });

  test("restarting a stream on the same native token discards the partial bytes before retry", async ({ native }) => {
    const target = resolve(native.directory, "retry.sdresearch");
    const token = await begin(native.app, target);
    await chunk(native.app, token, [1, 2, 3]);
    await call(native.app, "exportFile", "streamBegin", token);
    expect(await parts(native.directory)).toHaveLength(1);
    await chunk(native.app, token, [4, 5]);
    await call(native.app, "exportFile", "streamEnd", token, { recordId: "retry" });
    expect(await readFile(target)).toEqual(Buffer.from([4, 5]));
    expect((await listed(native.app)).map(row => [row.id, row.bytes])).toEqual([["retry", 2]]);
    expect(await parts(native.directory)).toEqual([]);
  });

  test("an empty stream refuses to replace an existing file or create a history row", async ({ native }) => {
    const target = resolve(native.directory, "empty.sdresearch");
    await writeFile(target, "keep existing package");
    const token = await begin(native.app, target);
    await chunk(native.app, token, []);
    await expect(call(native.app, "exportFile", "streamEnd", token, { recordId: "empty-refused" })).rejects.toThrow("导出数据为空");
    expect(await readFile(target, "utf8")).toBe("keep existing package");
    expect(await parts(native.directory)).toEqual([]);
    expect(await listed(native.app)).toEqual([]);
  });

  test("a native destination that becomes a directory cannot publish and can be retried after repair", async ({ native }) => {
    const target = resolve(native.directory, "occupied.sdresearch");
    const token = await begin(native.app, target);
    await chunk(native.app, token, [1, 2, 3]);
    await mkdir(target);
    await expect(call(native.app, "exportFile", "streamEnd", token, { recordId: "retry-after-rename" })).rejects.toThrow(/rename/i);
    expect(await readdir(target)).toEqual([]);
    expect(await listed(native.app)).toEqual([]);
    await call(native.app, "exportFile", "streamAbort", token);
    expect(await parts(native.directory)).toEqual([]);
    await rmdir(target);
    await save(native.app, target, [4, 5], "retry-after-rename");
    expect(await readFile(target)).toEqual(Buffer.from([4, 5]));
    expect((await listed(native.app)).map(row => [row.id, row.bytes])).toEqual([["retry-after-rename", 2]]);
  });

  test("a renderer crash clears all pending export files while preserving both previously saved destinations", async ({ native }) => {
    const paths = [resolve(native.directory, "first.sdresearch"), resolve(native.directory, "second.sdresearch")];
    for (const target of paths) {
      await writeFile(target, basename(target));
      const token = await begin(native.app, target);
      await chunk(native.app, token, [6, 7, 8]);
    }
    expect(await parts(native.directory)).toHaveLength(2);
    await native.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.forcefullyCrashRenderer());
    await expect.poll(() => parts(native.directory)).toEqual([]);
    for (const target of paths) expect(await readFile(target, "utf8")).toBe(basename(target));
    await native.restart();
    expect(await listed(native.app)).toEqual([]);
  });

  test("re-saving an export replaces its history row and preserves the old file without restoring its write token", async ({ native }) => {
    const first = resolve(native.directory, "original.sdresearch");
    const next = resolve(native.directory, "replacement.sdresearch");
    const oldToken = await save(native.app, first, [0x41], "resaved-task");
    const newToken = await save(native.app, next, [0x42, 0x43], "resaved-task");
    await native.restart();
    const rows = await listed(native.app);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: "resaved-task", token: newToken, filename: basename(next), bytes: 2, exists: true });
    await expect(call(native.app, "exportFile", "streamBegin", oldToken)).rejects.toThrow("保存位置无效");
    await expect(call(native.app, "exportFile", "streamBegin", newToken)).rejects.toThrow("保存位置无效");
    expect(await readFile(first)).toEqual(Buffer.from([0x41]));
    expect(await readFile(next)).toEqual(Buffer.from([0x42, 0x43]));
  });

  test("history detects an externally moved file and forgetting its row preserves the moved bytes", async ({ native }) => {
    const target = resolve(native.directory, "before-move.sdresearch");
    const moved = resolve(dirname(target), "after-move.sdresearch");
    const token = await save(native.app, target, [0x64, 0x65], "removed-row");
    await rename(target, moved);
    await native.restart();
    expect(await listed(native.app)).toMatchObject([{ id: "removed-row", exists: false }]);
    expect(await call(native.app, "exportHistory", "reveal", token)).toEqual({ missing: true, ok: false });
    expect(await call(native.app, "exportHistory", "forget", "removed-row")).toEqual({ ok: true });
    await native.restart();
    expect(await listed(native.app)).toEqual([]);
    expect(await readFile(moved)).toEqual(Buffer.from([0x64, 0x65]));
  });

  test("a durable history write failure leaves the finished package available and records the failure", async ({ native }) => {
    const target = resolve(native.directory, "written.sdresearch");
    await mkdir(resolve(native.userData, "export-history.json.tmp"));
    const token = await begin(native.app, target);
    await chunk(native.app, token, [0, 0x69]);
    expect(await call(native.app, "exportFile", "streamEnd", token, { recordId: "package-without-history" })).toEqual({ ok: true });
    expect(await readFile(target)).toEqual(Buffer.from([0, 0x69]));
    expect(await readFile(resolve(native.userData, "logs", "shell.log"), "utf8")).toContain("[export] history row not recorded");
    await native.restart();
    expect(await listed(native.app)).toEqual([]);
    expect(await readFile(target)).toEqual(Buffer.from([0, 0x69]));
  });

  test("aborting one of two active destinations leaves the sibling stream open through commit", async ({ native }) => {
    const first = resolve(native.directory, "abort-one.sdresearch");
    const second = resolve(native.directory, "keep-one.sdresearch");
    await writeFile(first, "Retained original");
    const a = await begin(native.app, first);
    const b = await begin(native.app, second);
    await chunk(native.app, a, [10, 20]);
    await chunk(native.app, b, [30]);
    expect(await call(native.app, "exportFile", "streamAbort", a)).toEqual({ ok: true });
    expect(await parts(native.directory)).toHaveLength(1);
    await chunk(native.app, b, [40]);
    await call(native.app, "exportFile", "streamEnd", b, { recordId: "kept-stream" });
    expect(await readFile(first, "utf8")).toBe("Retained original");
    expect(await readFile(second)).toEqual(Buffer.from([30, 40]));
    expect(await parts(native.directory)).toEqual([]);
    expect((await listed(native.app)).map(row => row.id)).toEqual(["kept-stream"]);
  });

  test("an aborted native stream refuses finish, then accepts a clean restart on the same choice", async ({ native }) => {
    const target = resolve(native.directory, "explicit-retry.sdresearch");
    const handle = await begin(native.app, target);
    await chunk(native.app, handle, [21, 22]);
    await call(native.app, "exportFile", "streamAbort", handle);
    await expect(call(native.app, "exportFile", "streamEnd", handle, { recordId: "aborted" })).rejects.toThrow("导出数据为空");
    expect(await listed(native.app)).toEqual([]);
    expect(await readdir(native.directory)).not.toContain(basename(target));
    await call(native.app, "exportFile", "streamBegin", handle);
    await chunk(native.app, handle, [23]);
    await call(native.app, "exportFile", "streamEnd", handle, { recordId: "after-abort" });
    expect(await readFile(target)).toEqual(Buffer.from([23]));
    expect((await listed(native.app)).map(row => row.id)).toEqual(["after-abort"]);
  });

  test("a duplicate finish preserves the first completed record and its bytes", async ({ native }) => {
    const target = resolve(native.directory, "single-finish.sdresearch");
    const handle = await save(native.app, target, [24, 25], "first-finish");
    const history = await listed(native.app);
    await expect(call(native.app, "exportFile", "streamEnd", handle, { recordId: "second-finish" })).rejects.toThrow("导出数据为空");
    expect(await listed(native.app)).toEqual(history);
    expect(await readFile(target)).toEqual(Buffer.from([24, 25]));
    expect(await parts(native.directory)).toEqual([]);
  });

  test("the native skill save dialog uses its own label extension and Unicode proposed filename", async ({ native }) => {
    const selection = await selectDestination(native.app, null, "  实验记录.zip  ", {
      title: "  Export skill  ", buttonLabel: "  Save ZIP  ",
      filters: [{ name: "  ZIP archive  ", extensions: ["zip", ""] }, { name: "No valid extension", extensions: [] }],
    });
    expect(selection).toEqual({ canceled: true, token: null });
    const options = await native.app.evaluate(() => (globalThis as typeof globalThis & { selectedExportOptions: unknown }).selectedExportOptions);
    expect(options).toMatchObject({
      defaultPath: expect.stringMatching(/实验记录\.zip$/),
      title: "Export skill",
      buttonLabel: "Save ZIP",
      filters: [{ name: "ZIP archive", extensions: ["zip"] }],
    });
  });

  test("a save with no usable custom presentation restores the research package defaults", async ({ native }) => {
    await selectDestination(native.app, null, "  ", {
      title: "  ", buttonLabel: "  ", filters: [null, { name: "Bad", extensions: [false, " "] }],
    });
    const options = await native.app.evaluate(() => (globalThis as typeof globalThis & { selectedExportOptions: unknown }).selectedExportOptions);
    expect(options).toMatchObject({
      defaultPath: expect.stringMatching(/research\.sdresearch$/),
      title: "导出研究包",
      buttonLabel: "保存",
      filters: [{ name: "ScienceDiscovery 研究包", extensions: ["sdresearch"] }],
    });
    expect(await listed(native.app)).toEqual([]);
  });

  test("single-buffer ZIP save durably records file size and omits unsupported export levels", async ({ native }) => {
    const target = resolve(native.directory, "归档.zip");
    const { token } = await selectDestination(native.app, target, basename(target));
    expect(token).toEqual(expect.any(String));
    const result = await renderer(native.app, `window.sdShell.exportFile.write(${JSON.stringify(token)}, new Uint8Array([80,75,5,6,0]).buffer, {recordId:"  skill-save  ", level:"unknown"})`);
    expect(result).toEqual({ ok: true });
    expect(await readFile(target)).toEqual(Buffer.from([80, 75, 5, 6, 0]));
    await native.restart();
    expect(await listed(native.app)).toMatchObject([{ id: "skill-save", filename: "归档.zip", bytes: 5, exists: true }]);
    expect((await listed(native.app))[0]?.level).toBeUndefined();
  });

  test("a destination without its parent can begin writing after the parent is recreated", async ({ native }) => {
    const parent = resolve(native.directory, "removed-chosen-folder");
    await mkdir(parent);
    const target = resolve(parent, "result.sdresearch");
    const { token } = await selectDestination(native.app, target);
    await rmdir(parent);
    await expect(call(native.app, "exportFile", "streamBegin", token)).rejects.toThrow(/ENOENT/);
    expect(await listed(native.app)).toEqual([]);
    await mkdir(parent);
    await call(native.app, "exportFile", "streamBegin", token);
    await chunk(native.app, requireValue(token, "token"), [30, 31]);
    await call(native.app, "exportFile", "streamEnd", token, { recordId: "restored-parent" });
    expect(await readFile(target)).toEqual(Buffer.from([30, 31]));
    expect(await readdir(parent)).toEqual(["result.sdresearch"]);
  });

  test("an orderly native quit clears an active part file before starting the next shell", async ({ native }) => {
    const target = resolve(native.directory, "stop-while-saving.sdresearch");
    await writeFile(target, "Already published");
    const token = await begin(native.app, target);
    await chunk(native.app, token, [31, 32, 33]);
    expect(await parts(native.directory)).toHaveLength(1);
    await native.restartFromTray();
    expect(await parts(native.directory)).toEqual([]);
    expect(await readFile(target, "utf8")).toBe("Already published");
    expect(await listed(native.app)).toEqual([]);
  });
});
