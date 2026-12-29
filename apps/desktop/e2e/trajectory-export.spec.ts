// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { readFile } from "node:fs/promises";

import { expect, test } from "@playwright/test";

import { TOKEN, TOKEN_STORAGE_KEY, installMockApi, makeSession, revealAndClick } from "./fixtures.js";

/**
 * E2E-META
 * Purpose: Export a Session's trajectory evidence from the session menu's 导出 panel.
 * Steps:
 *   1. Open the session menu, hover 导出, export the trajectory.
 *   2. Check the suggested NDJSON filename, and the file's first and last lines.
 *   3. Check the success notice names the file and is actually visible.
 *   4. Keyboard: Escape closes the panel without reopening it, then the menu.
 *   5. With the browser save picker, an empty 200 response aborts the picked file without writing or downloading.
 * Environment: Desktop app with a journey-owned in-memory control plane.
 * Type: mocked
 * LLM: none. WebSearch: none. PaperSources: none. MCP: none.
 * OtherExternal: none. Credentials: fixture token only. CostSideEffects: local fixtures only.
 */
test.beforeEach(async ({ page }) => {
  await page.addInitScript(([key, value]) => {
    localStorage.setItem(key, value);
    // The browser's own save picker cannot be driven by a test, and leaving it
    // in place would hang on a dialog nobody can close. The download path it
    // falls back to is exactly what this spec asserts.
    Object.defineProperty(window, "showSaveFilePicker", { configurable: true, value: undefined });
  }, [TOKEN_STORAGE_KEY, TOKEN]);
});

test("session menu exports the trajectory as NDJSON", { tag: "@ui-st" }, async ({ page }) => {
  await installMockApi(page, { sessions: [makeSession()] });
  await page.goto("/");

  await test.step("1. Open the export panel and export the trajectory", async () => {
    await revealAndClick(page, page.getByRole("button", { name: "会话菜单" }));
    // Hovering the row is the whole gesture: the panel opens without a press.
    await page.getByRole("menuitem", { name: "导出", exact: true }).hover();
    await expect(page.getByRole("menuitem", { name: "导出轨迹" })).toBeVisible();
    const pending = page.waitForEvent("download");
    await page.getByRole("menuitem", { name: "导出轨迹" }).click();
    const download = await pending;
    expect(download.suggestedFilename()).toMatch(/^晶体结构分析_轨迹_\d{8}_\d{4}\.ndjson$/u);

    await test.step("2. The file is the API's own NDJSON", async () => {
      const body = await readFile((await download.path())!, "utf8");
      const lines = body.trimEnd().split("\n");
      expect(JSON.parse(lines[0]!).type).toBe("trajectory");
      expect(JSON.parse(lines.at(-1)!).type).toBe("complete");
    });
  });

  await test.step("3. The success notice names the file and is actually visible", async () => {
    const toast = page.locator(".toast").filter({ hasText: "已导出轨迹" });
    await expect(toast).toBeVisible();
    // `toBeVisible` ignores opacity, and the stylesheet draws the row at 0
    // unless the mount effect adds `visible`; assert the painted style.
    await expect(toast).toHaveCSS("opacity", "1");
    await expect(toast).toContainText(".ndjson");
  });

  await test.step("4. Keyboard: Escape closes the panel without reopening it, then the menu", async () => {
    await revealAndClick(page, page.getByRole("button", { name: "会话菜单" }));
    const trigger = page.getByRole("menuitem", { name: "导出", exact: true });
    // Focus alone opens the panel.
    await trigger.focus();
    await expect(page.getByRole("menuitem", { name: "导出轨迹" })).toBeVisible();
    await page.keyboard.press("ArrowRight");
    // ArrowRight moves into the panel and focuses its first entry.
    await expect(page.getByRole("menuitem", { name: "导出会话" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.locator(".ctx-submenu")).toHaveCount(0);
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    // Focus came back to the trigger, and its open-on-focus did not fire again.
    await expect(trigger).toBeFocused();
    await expect(page.getByRole("menu")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
  });
});
/** The browser save picker the Desktop sees in a real Chromium build. The
 *  stub records its options and written blobs so the spec can assert the exact
 *  suggested name, types and bytes without opening an OS dialog. */
type PickerState = {
  aborted: number;
  calls: Array<{ suggestedName?: string; types?: Array<{ accept: Record<string, string[]>; description?: string }> }>;
  closed: number;
  mode: "ok" | "abort" | "reject" | "writeFail";
  releasePicker?: () => void;
  wait: boolean;
  writes: string[];
};
async function installPicker(page: import("@playwright/test").Page): Promise<void> {
  await page.addInitScript(() => {
    const state = {
      aborted: 0, calls: [], closed: 0, mode: "ok" as const, wait: false, writes: [],
    } as unknown as PickerState & { releasePicker?: () => void };
    (window as unknown as { __picker: PickerState }).__picker = state;
    Object.defineProperty(window, "showSaveFilePicker", {
      configurable: true,
      value: async (options: PickerState["calls"][number]) => {
        state.calls.push(options);
        if (state.wait) await new Promise<void>((resolve) => { state.releasePicker = resolve; });
        if (state.mode === "abort") throw new DOMException("The user aborted a request.", "AbortError");
        if (state.mode === "reject") throw new Error("picker denied");
        return {
          createWritable: async () => {
            if (state.mode === "reject") throw new Error("createWritable denied");
            return {
              abort: async () => { state.aborted += 1; },
              close: async () => { state.closed += 1; },
              write: async (blob: Blob) => {
                if (state.mode === "writeFail") throw new Error("disk full");
                state.writes.push(await blob.text());
              },
            };
          },
        };
      },
    });
  });
}
async function pickerState(page: import("@playwright/test").Page): Promise<PickerState> {
  return page.evaluate(() => (window as unknown as { __picker: PickerState }).__picker);
}
async function setPicker(page: import("@playwright/test").Page, patch: Partial<PickerState>): Promise<void> {
  await page.evaluate((next) => {
    const state = (window as unknown as { __picker: PickerState }).__picker;
    Object.assign(state, next);
  }, patch);
}
async function exportTrajectoryFrom(page: import("@playwright/test").Page, sessionTitle?: string): Promise<void> {
  const row = sessionTitle === undefined
    ? page.locator(".side-row, .side-label-row").filter({ has: page.getByRole("button", { name: "会话菜单" }) }).first()
    : page.locator(".side-row").filter({ hasText: sessionTitle }).first();
  const menu = page.getByRole("menu");
  if (await menu.count() > 0) {
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
  }
  if (sessionTitle === undefined) {
    await revealAndClick(page, page.getByRole("button", { name: "会话菜单", exact: true }).first());
  } else {
    const trigger = row.getByRole("button", { name: "会话菜单", exact: true });
    await row.hover();
    await trigger.click();
  }
  await expect(menu).toBeVisible({ timeout: 10_000 });
  const exportItem = page.getByRole("menuitem", { name: "导出", exact: true });
  await expect(exportItem).toBeVisible({ timeout: 10_000 });
  await exportItem.hover();
  const exportTrajectory = page.getByRole("menuitem", { name: "导出轨迹" });
  await expect(exportTrajectory).toBeVisible({ timeout: 10_000 });
  await exportTrajectory.click();
  await expect(menu).toHaveCount(0, { timeout: 10_000 });
}

/** Parse the NDJSON the API streams and check its own internal counts. */
function parseNdjson(body: string): { header: Record<string, unknown>; entries: Record<string, unknown>[]; footer: Record<string, unknown> } {
  const lines = body.trimEnd().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  const header = lines[0]!;
  const footer = lines.at(-1)!;
  return { entries: lines.slice(1, -1), footer, header };
}

test("E2E-M07-37 browser picker and download fallback write the complete NDJSON with the scrubbed name", async ({ page }) => {
  test.setTimeout(90_000);
  await installPicker(page);
  const downloads: string[] = [];
  page.on("download", (download) => downloads.push(download.suggestedFilename()));
  await installMockApi(page, { sessions: [makeSession({ messages: [
    { content: "问题", createdAt: "2026-10-01T08:00:00.000Z", id: "m1", role: "user" },
    { content: "回答", createdAt: "2026-10-01T08:00:01.000Z", id: "m2", role: "assistant" },
  ] })] });
  await page.goto("/");

  // 1. The picker path chooses a destination, receives the whole NDJSON and
  // never falls back to a browser download.
  await exportTrajectoryFrom(page);
  await expect.poll(async () => (await pickerState(page)).writes.length).toBe(1);
  const state = await pickerState(page);
  expect(state.calls).toHaveLength(1);
  expect(state.calls[0]!.suggestedName).toMatch(/^晶体结构分析_轨迹_\d{8}_\d{4}\.ndjson$/u);
  expect(state.calls[0]!.types).toEqual([{ accept: { "application/x-ndjson": [".ndjson"] }, description: "轨迹文件（NDJSON）" }]);
  const parsed = parseNdjson(state.writes[0]!);
  expect(parsed.header.type).toBe("trajectory");
  expect(parsed.header.sessionId).toBe("session-1");
  const headerEntries = [...(parsed.header.entries as unknown[]), ...((parsed.header.untimedEntries as unknown[]) ?? [])];
  expect(parsed.entries).toHaveLength(headerEntries.length);
  expect(parsed.footer).toMatchObject({ type: "complete", entries: headerEntries.length });
  expect(parsed.entries.every((entry) => entry.type === "entry")).toBe(true);
  expect(state.closed).toBe(1);
  expect(downloads).toHaveLength(0);
  const toast = page.locator(".toast.toast-info").filter({ hasText: "已导出轨迹：晶体结构分析_轨迹_" });
  await expect(toast).toBeVisible();
  await expect(toast).toHaveCSS("opacity", "1");
  await expect(toast.getByRole("button", { name: "打开文件位置" })).toHaveCount(0);

  // 2. Without a picker the download manager gets the same complete NDJSON and
  // the suggested filename matches the scrubbed title.
  await page.evaluate(() => { Object.defineProperty(window, "showSaveFilePicker", { configurable: true, value: undefined }); });
  const pending = page.waitForEvent("download");
  await exportTrajectoryFrom(page);
  const download = await pending;
  const fallbackName = download.suggestedFilename();
  expect(fallbackName).toMatch(/^晶体结构分析_轨迹_\d{8}_\d{4}\.ndjson$/u);
  const body = await readFile((await download.path())!, "utf8");
  const fallback = parseNdjson(body);
  expect(fallback.header.sessionId).toBe("session-1");
  expect(fallback.footer.entries).toBe(fallback.entries.length);
  expect(fallback.entries.length).toBeGreaterThan(0);
  await expect(page.locator(".toast.toast-info").filter({ hasText: `已导出轨迹：${fallbackName}` })).toBeVisible();

  // 3. A refused picker or a failed write shows the error toast, opens no
  // download and calls abort on the handle; a retry succeeds.
  await installPicker(page);
  await page.evaluate(() => undefined);
  await page.reload();
  await setPicker(page, { mode: "reject" });
  await exportTrajectoryFrom(page);
  await expect(page.locator(".toast.toast-error")).toContainText("导出轨迹失败");
  expect(downloads).toHaveLength(1);
  await setPicker(page, { mode: "writeFail" });
  await exportTrajectoryFrom(page);
  await expect.poll(async () => (await pickerState(page)).aborted).toBeGreaterThan(0);
  await expect(page.locator(".toast.toast-error").last()).toContainText("导出轨迹失败");
  expect(downloads).toHaveLength(1);
  await setPicker(page, { mode: "ok" });
  await exportTrajectoryFrom(page);
  await expect.poll(async () => (await pickerState(page)).writes.length).toBe(1);
  expect(downloads).toHaveLength(1);
});

test("E2E-M07-40 browser picker cancel, write abort and a delayed picker across Session switch", async ({ page }) => {
  test.setTimeout(90_000);
  await installPicker(page);
  const exportRequests: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.endsWith("/trajectory/export")) exportRequests.push(url.pathname);
  });
  const sessionA = makeSession({ id: "session-a", messages: [
    { content: "A 问题", createdAt: "2026-10-01T08:00:00.000Z", id: "a1", role: "user" },
    { content: "A 回答", createdAt: "2026-10-01T08:00:01.000Z", id: "a2", role: "assistant" },
  ], title: "晶格甲" });
  const sessionB = makeSession({ id: "session-b", messages: [
    { content: "B 问题", createdAt: "2026-10-01T08:10:00.000Z", id: "b1", role: "user" },
    { content: "B 回答", createdAt: "2026-10-01T08:10:01.000Z", id: "b2", role: "assistant" },
  ], title: "晶格乙" });
  await installMockApi(page, { sessions: [sessionA, sessionB] });
  await page.goto("/");

  // Cancel resolves AbortError: no export request, no toast, no download.
  await setPicker(page, { mode: "abort" });
  await exportTrajectoryFrom(page, "晶格甲");
  await expect.poll(async () => (await pickerState(page)).calls.length).toBe(1);
  await page.waitForTimeout(300);
  expect(exportRequests).toHaveLength(0);
  await expect(page.locator(".toast")).toHaveCount(0);

  // createWritable refusing is an error toast, no fallback download; retry works.
  await setPicker(page, { mode: "reject" });
  await exportTrajectoryFrom(page, "晶格甲");
  await expect(page.locator(".toast.toast-error")).toContainText("导出轨迹失败");
  expect(exportRequests).toHaveLength(0);
  await setPicker(page, { mode: "writeFail" });
  await exportTrajectoryFrom(page, "晶格甲");
  await expect.poll(async () => (await pickerState(page)).aborted).toBeGreaterThan(0);
  await expect(page.locator(".toast.toast-error").last()).toContainText("导出轨迹失败");
  expect(exportRequests).toHaveLength(1);
  await setPicker(page, { mode: "ok" });
  await exportTrajectoryFrom(page, "晶格甲");
  await expect.poll(async () => (await pickerState(page)).writes.length).toBe(1);
  let parsed = parseNdjson((await pickerState(page)).writes[0]!);
  expect(parsed.header.sessionId).toBe("session-a");
  expect(parsed.footer.entries).toBe(parsed.entries.length);

  // A picker left open while the reader switches to another Session still
  // writes the Session the export was started from.
  await page.evaluate(() => {
    const state = (window as unknown as { __picker: PickerState }).__picker;
    state.writes = [];
    state.calls = [];
  });
  await setPicker(page, { mode: "ok", wait: true });
  await exportTrajectoryFrom(page, "晶格甲");
  await expect.poll(async () => (await pickerState(page)).calls.length).toBe(1);
  await page.locator(".side-session-name", { hasText: "晶格乙" }).click();
  await expect(page.locator(".task-head-title")).toHaveText("晶格乙");
  await page.evaluate(() => {
    const state = (window as unknown as { __picker: PickerState & { releasePicker?: () => void } }).__picker;
    state.releasePicker?.();
  });
  await expect.poll(async () => (await pickerState(page)).writes.length).toBe(1);
  const switched = await pickerState(page);
  expect(switched.calls[0]!.suggestedName).toMatch(/^晶格甲_轨迹_\d{8}_\d{4}\.ndjson$/u);
  parsed = parseNdjson(switched.writes[0]!);
  expect(parsed.header.sessionId).toBe("session-a");
  await expect(page.locator(".toast.toast-info").filter({ hasText: "已导出轨迹：晶格甲_轨迹_" })).toBeVisible();
  await expect(page.locator(".task-head-title")).toHaveText("晶格乙");
  expect(page.url()).not.toContain("error");
});

test("E2E-M07-42 browser export failures: target before request, 401/404/500 and interrupted response", async ({ page }) => {
  test.setTimeout(90_000);
  await installPicker(page);
  let exportHits = 0;
  let mode: "ok" | 401 | 404 | 500 | "abort" = "ok";
  await installMockApi(page, {
    sessions: [makeSession({ messages: [
      { content: "问题", createdAt: "2026-10-01T08:00:00.000Z", id: "m1", role: "user" },
      { content: "回答", createdAt: "2026-10-01T08:00:01.000Z", id: "m2", role: "assistant" },
    ] })],
  });
  await page.route(/\/api\/sessions\/session-1\/trajectory\/export$/u, async (route) => {
    exportHits += 1;
    if (mode === "ok") { await route.fallback(); return; }
    if (mode === "abort") { await route.abort("failed"); return; }
    await route.fulfill({ contentType: "application/json", status: mode, body: JSON.stringify({ error: `export ${mode}` }) });
  });
  await page.goto("/");

  // The destination is chosen first: a cancelled picker asks the API for nothing
  // even when the route is configured to fail.
  mode = 500;
  await setPicker(page, { mode: "abort" });
  await exportTrajectoryFrom(page);
  await expect.poll(async () => (await pickerState(page)).calls.length).toBe(1);
  await page.waitForTimeout(250);
  expect(exportHits).toBe(0);
  await expect(page.locator(".toast")).toHaveCount(0);

  for (const status of [404, 500] as const) {
    mode = status;
    await setPicker(page, { mode: "ok" });
    await exportTrajectoryFrom(page);
    await expect(page.locator(".toast.toast-error").last()).toContainText("导出轨迹失败");
    await expect(page.locator(".toast.toast-info").filter({ hasText: "已导出轨迹" })).toHaveCount(0);
    const state = await pickerState(page);
    expect(state.writes).toHaveLength(0);
    expect(state.aborted).toBeGreaterThanOrEqual(1);
    await page.evaluate(() => { (window as unknown as { __picker: PickerState }).__picker.aborted = 0; });
  }

  // An interrupted response releases the destination and leaves no file.
  mode = "abort";
  await exportTrajectoryFrom(page);
  await expect(page.locator(".toast.toast-error").last()).toContainText("导出轨迹失败");
  expect((await pickerState(page)).writes).toHaveLength(0);
  await expect.poll(async () => (await pickerState(page)).aborted).toBeGreaterThanOrEqual(1);

  // Recovery: a normal route writes the complete NDJSON.
  await page.evaluate(() => { (window as unknown as { __picker: PickerState }).__picker.writes = []; });
  mode = "ok";
  await exportTrajectoryFrom(page);
  await expect.poll(async () => (await pickerState(page)).writes.length).toBe(1);
  const parsed = parseNdjson((await pickerState(page)).writes[0]!);
  expect(parsed.header.type).toBe("trajectory");
  expect(parsed.footer.entries).toBe(parsed.entries.length);

  // A 401 is still an export failure: the toast fires and the destination is
  // aborted; the app's global auth handling may then ask for a credential.
  mode = 401;
  await page.evaluate(() => { (window as unknown as { __picker: PickerState }).__picker.writes = []; });
  await exportTrajectoryFrom(page);
  await expect(page.locator(".toast.toast-error").last()).toContainText("导出轨迹失败");
  await expect.poll(async () => (await pickerState(page)).aborted).toBeGreaterThanOrEqual(1);
  expect((await pickerState(page)).writes).toHaveLength(0);
  expect(exportHits).toBeGreaterThanOrEqual(5);
});

test("session menu refuses an empty trajectory export without downloading", { tag: "@ui-st" }, async ({ page }) => {
  await installMockApi(page, { sessions: [makeSession()] });
  await page.route("**/api/sessions/*/trajectory/export", route => route.fulfill({
    body: "",
    contentType: "application/x-ndjson",
    status: 200,
  }));
  await page.goto("/");
  let downloads = 0;
  page.on("download", () => { downloads += 1; });

  await revealAndClick(page, page.getByRole("button", { name: "会话菜单" }));
  await page.getByRole("menuitem", { name: "导出", exact: true }).hover();
  await page.getByRole("menuitem", { name: "导出轨迹" }).click();

  const toast = page.locator(".toast").filter({ hasText: "导出轨迹失败" });
  await expect(toast).toBeVisible();
  await expect(toast).toHaveCSS("opacity", "1");
  await expect(page.locator(".toast").filter({ hasText: "已导出轨迹" })).toHaveCount(0);
  expect(downloads).toBe(0);
});

test("E2E-M07-42 the browser picker path refuses an empty 200 export without writing", { tag: "@ui-st" }, async ({ page }) => {
  test.setTimeout(60_000);
  await installMockApi(page, { sessions: [makeSession()] });
  let hits = 0;
  await page.route(/\/api\/sessions\/[^/]+\/trajectory\/export$/u, async (route) => {
    hits += 1;
    await route.fulfill({ body: "", contentType: "application/x-ndjson", status: 200 });
  });
  await page.addInitScript(() => {
    const state = { aborts: 0, closes: 0, writes: 0 };
    Object.defineProperty(window, "__trajectoryPicker", { configurable: true, value: state });
    Object.defineProperty(window, "showSaveFilePicker", {
      configurable: true,
      value: async () => ({
        createWritable: async () => ({
          abort: async () => { state.aborts += 1; },
          close: async () => { state.closes += 1; },
          write: async () => { state.writes += 1; },
        }),
      }),
    });
  });
  await page.goto("/");
  let downloads = 0;
  page.on("download", () => { downloads += 1; });

  await revealAndClick(page, page.getByRole("button", { name: "会话菜单" }));
  await page.getByRole("menuitem", { name: "导出", exact: true }).hover();
  await page.getByRole("menuitem", { name: "导出轨迹" }).click();

  const errorToast = page.locator(".toast").filter({ hasText: "导出轨迹失败" });
  await expect(errorToast).toBeVisible();
  await expect(errorToast).toHaveCSS("opacity", "1");
  await expect(page.locator(".toast").filter({ hasText: "已导出轨迹" })).toHaveCount(0);
  const picker = await page.evaluate(() => (window as unknown as {
    __trajectoryPicker?: { aborts: number; closes: number; writes: number };
  }).__trajectoryPicker);
  expect(picker).toEqual({ aborts: 1, closes: 0, writes: 0 });
  expect(hits).toBeGreaterThanOrEqual(1);
  expect(downloads).toBe(0);
});
