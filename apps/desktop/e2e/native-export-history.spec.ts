// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

/**
 * E2E-META
 * Purpose: Verify export history through the Electron shell.
 * Steps:
 *   1. Verify that project and filename filters intersect using metadata persisted by native export IPC.
 *   2. Also verify that removing the last visible history record shows an empty state through restart while the saved file remains.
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

import { readFile, rename } from "node:fs/promises";
import { resolve } from "node:path";
import type { ElectronApplication, Locator, Page } from "@playwright/test";
import { test, expect } from "./native-fixture.js";

/** The project filter draws the app's ListSelect: a button trigger plus a
 *  portalled `listbox`. A native-only `selectOption` fails here, so open the
 *  trigger and click the option by the project's own name (issue #2695). */
async function chooseProject(page: Page, trigger: Locator, name: string): Promise<void> {
  await trigger.click();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await page.getByRole("listbox").getByRole("option", { name, exact: true }).click();
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
}

type Metadata = { recordId: string; projectId?: string; sessionId?: string; sessionTitle?: string };

async function save(app: ElectronApplication, target: string, meta: Metadata, bytes = [31, 10, 2]) {
  await app.evaluate(({ dialog }, dest) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: dest });
  }, target);
  const source = `(async () => {
    const handle = await window.sdShell.exportFile.saveDialog("owned.sdresearch");
    await window.sdShell.exportFile.streamBegin(handle.token);
    await window.sdShell.exportFile.streamChunk(handle.token, Uint8Array.from(${JSON.stringify(bytes)}).buffer);
    return window.sdShell.exportFile.streamEnd(handle.token, ${JSON.stringify(meta)});
  })()`;
  const result = await app.evaluate(({ BrowserWindow }, script) =>
    BrowserWindow.getAllWindows()[0]!.webContents.executeJavaScript(script), source);
  expect(result).toEqual({ ok: true });
}

async function english(app: ElectronApplication) {
  const page = await app.firstWindow();
  await page.evaluate(() => {
    localStorage.setItem("sciencediscovery-desktop:locale", "en");
    localStorage.setItem("sciencediscovery-desktop:guide", "1");
  });
  await page.reload();
  await expect(page.locator(".app-shell")).toBeVisible();
  return page;
}

async function history(page: Page) {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await dialog.getByRole("button", { name: "Export history", exact: true }).click();
  const pane = dialog.locator(".export-history-settings");
  await expect(pane).toBeVisible();
  return pane;
}

const tags = ["@category:st", "@status:reviewed", "@isolation:global", "@os:windows", "@arch:amd64", "@model:mock", "@mocked"];

test.describe("Desktop settings with real Electron export history", { tag: tags }, () => {
  test("project and filename filters intersect using metadata persisted by native export IPC", async ({ native, product }) => {
    const first = await product.api("/api/projects", { name: "Owned history project A" });
    const second = await product.api("/api/projects", { name: "Owned history project B" });
    await save(native.app, resolve(native.directory, "north-observations.sdresearch"), {
      recordId: "north", projectId: first.id, sessionId: first.firstSession.id, sessionTitle: "North session",
    });
    await save(native.app, resolve(native.directory, "south-observations.sdresearch"), {
      recordId: "south", projectId: second.id, sessionId: second.firstSession.id, sessionTitle: "South session",
    });
    const page = await english(native.app);
    const pane = await history(page);
    const rows = pane.locator(".export-history-name");
    await expect(rows).toHaveCount(2);
    const filter = pane.getByRole("button", { name: "All projects", exact: true });
    await chooseProject(page, filter, first.name);
    await expect(rows).toHaveText(["north-observations.sdresearch"]);
    await pane.getByRole("searchbox").fill("south");
    await expect(pane.getByText("No saved package matches the current filter.")).toBeVisible();
    await chooseProject(page, filter, "All projects");
    await expect(rows).toHaveText(["south-observations.sdresearch"]);
  });

  test("history search accepts trimmed case-insensitive session titles and clearing it restores unfiltered rows", async ({ native }) => {
    await save(native.app, resolve(native.directory, "observation-x.sdresearch"), {
      recordId: "history-session-search", sessionTitle: "NonASCII 观察记录",
    });
    await save(native.app, resolve(native.directory, "observation-y.sdresearch"), { recordId: "other-observation" });
    const pane = await history(await english(native.app));
    await pane.getByRole("searchbox").fill("   nonascii 观察记录    ");
    const names = pane.locator(".export-history-name");
    await expect(names).toHaveText(["observation-x.sdresearch"]);
    await expect(pane.getByText("NonASCII 观察记录", { exact: true })).toBeVisible();
    await pane.getByRole("searchbox").clear();
    await expect(names).toHaveCount(2);
  });

  test("when a displayed file moves, revealing it shows the notice and refreshes the stored row's actions", async ({ native }) => {
    const original = resolve(native.directory, "before-relocation.sdresearch");
    const moved = resolve(native.directory, "after-relocation.sdresearch");
    await save(native.app, original, { recordId: "moved-displayed-file" });
    const pane = await history(await english(native.app));
    const reveal = pane.getByRole("button", { name: "Show in folder" });
    await expect(reveal).toBeVisible();
    await rename(original, moved);
    await reveal.click();
    await expect(pane.getByRole("status")).toHaveText("The file was moved or deleted; you can remove this record.");
    await expect(pane.getByText("File moved or deleted", { exact: true })).toBeVisible();
    await expect(reveal).toHaveCount(0);
    await expect(pane.getByRole("button", { name: "Remove record" })).toBeVisible();
    expect(await readFile(moved)).toEqual(Buffer.from([31, 10, 2]));
  });

  test("revealing a saved record from settings resolves the original native file selected for that row", async ({ native }) => {
    const file = resolve(native.directory, "reveal-saved-record.sdresearch");
    await save(native.app, file, { recordId: "record-to-reveal" });
    // Observe the platform action without opening Windows Explorer.
    await native.app.evaluate(({ shell }) => {
      shell.showItemInFolder = path => { (globalThis as typeof globalThis & { shownExportPath?: string }).shownExportPath = path; };
    });
    const pane = await history(await english(native.app));
    await pane.getByRole("button", { name: "Show in folder" }).click();
    await expect.poll(() => native.app.evaluate(() => (globalThis as typeof globalThis & { shownExportPath?: string }).shownExportPath)).toBe(file);
    await expect(pane.locator(".export-history-name")).toHaveText(["reveal-saved-record.sdresearch"]);
    expect(await readFile(file)).toEqual(Buffer.from([31, 10, 2]));
  });

  test("removing the last visible history record shows an empty state through restart while the saved file remains", async ({ native }) => {
    const target = resolve(native.directory, "retained-after-removal.sdresearch");
    await save(native.app, target, { recordId: "removed-from-settings" });
    const pane = await history(await english(native.app));
    await pane.getByRole("button", { name: "Remove record" }).click();
    await expect(pane.getByText("No study package has been saved yet.")).toBeVisible();
    await native.restart();
    const records = await native.app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.webContents.executeJavaScript("window.sdShell.exportHistory.list()"));
    expect(records).toEqual([]);
    expect(await readFile(target)).toEqual(Buffer.from([31, 10, 2]));
  });
});
