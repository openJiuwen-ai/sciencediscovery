/**
 * E2E-META
 * Purpose: Exercise the Desktop workspace journey against the deterministic API fixture.
 * Steps:
 *   1. Open the Desktop browser entry and drive the user-facing interaction.
 *   2. Assert the resulting UI state and fixture-side request or persistence effect.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; model behavior is deterministic fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: deterministic fixture responses only where the journey requires them.
 * OtherExternal: none
 * Credentials: none
 * CostSideEffects: none
 */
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

/**
 * Getting a file into the session's workspace, and the ceiling that can refuse
 * it before the request is made. The picker is the same `uploadFiles` path the
 * drop overlay and the panel use.
 */
import { expect, test, type Page } from "@playwright/test";

import { TOKEN, TOKEN_STORAGE_KEY, installMockApi, makeSession, makeSessionWithTranscript } from "./fixtures.js";

/** A drag carrying one file. The overlay reads `DataTransfer.types`, so the
 *  transfer has to be a real one rather than an empty object. */
function transfer(page: Page, name: string) {
  return page.evaluateHandle((fileName) => {
    const data = new DataTransfer();
    data.items.add(new File(["a,b\n1,2\n"], fileName, { type: "text/csv" }));
    return data;
  }, name);
}

/** A paste handed to the composer the way Chromium delivers a screenshot: an
 *  image file item and no plain text. `dispatchEvent` answers false when the
 *  handler stopped the browser's default paste. */
function pasteImage(page: Page, name: string) {
  return page.evaluate((fileName) => {
    const target = document.querySelector("#composer-textarea");
    if (target === null) throw new Error("the composer textarea was not drawn");
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array([137, 80, 78, 71])], fileName, { type: "image/png" }));
    return target.dispatchEvent(new ClipboardEvent("paste", {
      bubbles: true,
      cancelable: true,
      clipboardData: data,
    }));
  }, name);
}

/** A paste carrying plain text only. */
function pasteText(page: Page, text: string) {
  return page.evaluate((value) => {
    const target = document.querySelector("#composer-textarea");
    if (target === null) throw new Error("the composer textarea was not drawn");
    const data = new DataTransfer();
    data.setData("text/plain", value);
    return target.dispatchEvent(new ClipboardEvent("paste", {
      bubbles: true,
      cancelable: true,
      clipboardData: data,
    }));
  }, text);
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

test("a chosen file is uploaded to the open session and held in the composer's tray", async ({ page }) => {
  const mock = await installMockApi(page, { sessions: [makeSession()] });
  await page.goto("/");
  // A resumed Session replaces the composer's state when it opens, and with it
  // the files waiting there — so the gesture has to wait for that to have
  // happened. The sidebar marks the row of the Session that is open.
  await expect(page.locator(".side-row.is-active .side-session-name")).toHaveCount(1);

  // The actual gesture: the composer's attach button opens the picker.
  const chooserPromise = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "上传文件" }).click();
  await (await chooserPromise).setFiles({
    buffer: Buffer.from("a,b\n1,2\n"),
    mimeType: "text/csv",
    name: "data.csv",
  });

  // The card is the receipt: it says the file landed. The panel neither opens
  // nor changes tab for the upload, so the card is the only confirmation.
  const card = page.locator(".attach-card");
  await expect(card).toHaveCount(1);
  await expect(card.locator(".attach-name")).toHaveText("data.csv");
  await expect(card.locator(".attach-meta")).toHaveText("CSV 8B");
  expect(mock.state.files.map((file) => (file as { path: string }).path)).toEqual(["data.csv"]);
  expect(
    mock.calls.some(
      (call) =>
        call.method === "POST" &&
        call.path === "/api/sessions/session-1/workspace/upload",
    ),
  ).toBe(true);
});

test("an image pasted into the composer becomes an attachment card and uploads", async ({ page }) => {
  const mock = await installMockApi(page, { sessions: [makeSession()] });
  await page.goto("/");
  // See the picker test: the resumed Session takes the tray with it when it
  // opens, so the paste has to wait for that to have happened.
  await expect(page.locator(".side-row.is-active .side-session-name")).toHaveCount(1);

  // The real handler reads `clipboardData.items`; an image-only clipboard has
  // no text to insert, so the event must be prevented rather than ignored.
  expect(await pasteImage(page, "pasted.png")).toBe(false);

  const card = page.locator(".attach-card");
  await expect(card).toHaveCount(1);
  await expect(card).toHaveClass(/is-uploaded/u);
  await expect(card.locator(".attach-name")).toHaveText("pasted.png");
  expect(mock.state.files.map((file) => (file as { path: string }).path)).toEqual(["pasted.png"]);
  expect(
    mock.calls.filter(
      (call) =>
        call.method === "POST" && call.path === "/api/sessions/session-1/workspace/upload",
    ),
  ).toHaveLength(1);
});

test("a successful upload leaves a closed workspace panel closed", async ({ page }) => {
  const mock = await installMockApi(page, { sessions: [makeSessionWithTranscript()] });
  await page.goto("/");
  await expect(page.locator(".side-row.is-active .side-session-name")).toHaveCount(1);
  await expect(page.locator(".app-shell")).toHaveClass(/workspace-hidden/u);

  const picker = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "上传文件" }).click();
  await (await picker).setFiles({
    buffer: Buffer.from("a,b\n1,2\n"),
    mimeType: "text/csv",
    name: "picked.csv",
  });
  await expect(page.locator(".attach-card.is-uploaded .attach-name")).toHaveText(["picked.csv"]);
  await expect(page.locator(".app-shell")).toHaveClass(/workspace-hidden/u);

  const dragged = await transfer(page, "dropped.csv");
  await page.dispatchEvent("body", "dragenter", { dataTransfer: dragged });
  await expect(page.locator(".drop-overlay")).toBeVisible();
  await page.dispatchEvent("body", "drop", { dataTransfer: dragged });
  await expect(page.locator(".attach-card.is-uploaded .attach-name"))
    .toHaveText(["picked.csv", "dropped.csv"]);
  await expect(page.locator(".app-shell")).toHaveClass(/workspace-hidden/u);

  expect(await pasteImage(page, "pasted.png")).toBe(false);
  await expect(page.locator(".attach-card.is-uploaded .attach-name"))
    .toHaveText(["picked.csv", "dropped.csv", "pasted.png"]);
  await expect(page.locator(".app-shell")).toHaveClass(/workspace-hidden/u);
  await expect(page.locator(".workspace-panel")).toBeHidden();
  expect(mock.state.files.map((file) => (file as { path: string }).path))
    .toEqual(["picked.csv", "dropped.csv", "pasted.png"]);

  // Opening the panel afterwards still lands on 产物: the upload did not move
  // its group to 工作区 behind the closed door either.
  await page.getByRole("button", { name: "工作区面板" }).click();
  await expect(page.locator(".workspace-panel")).toBeVisible();
  await expect(page.locator(".panel-group-tab.is-active")).toHaveText("产物");
});

test("a text-only paste adds no attachment and leaves the browser's paste alone", async ({ page }) => {
  const mock = await installMockApi(page, { sessions: [makeSession()] });
  await page.goto("/");
  await expect(page.locator(".side-row.is-active .side-session-name")).toHaveCount(1);

  // Not prevented: the browser still owns the insertion. A synthetic paste does
  // not perform that insertion itself, so the event's outcome is the assertion.
  expect(await pasteText(page, "一段文字")).toBe(true);

  await expect(page.locator(".attach-card")).toHaveCount(0);
  expect(
    mock.calls.some((call) => call.path.endsWith("/workspace/upload")),
  ).toBe(false);
});

test("a paste in a read-only evidence session is refused with the read-only reason", async ({ page }) => {
  const mock = await installMockApi(page, {
    sessions: [makeSession({
      researchSnapshot: { role: "imported_snapshot", state: "ready" },
    })],
  });
  await page.goto("/");
  await expect(page.locator(".side-row.is-active .side-session-name")).toHaveCount(1);
  // The imported snapshot opens on the landing arrangement, where the composer
  // is drawn after the record is read.
  await expect(page.locator("#composer-textarea")).toBeVisible();

  // The evidence Session's textarea is enabled but the Session takes no
  // writes, so the paste has to say why rather than disappear.
  expect(await pasteImage(page, "pasted.png")).toBe(false);

  await expect(page.getByText("这个会话是只读的，不能再写入。", { exact: false })).toBeVisible();
  await expect(page.locator(".attach-card")).toHaveCount(0);
  expect(mock.state.files).toHaveLength(0);
  expect(mock.calls.some((call) => call.path.endsWith("/workspace/upload"))).toBe(false);
});

test("a paste while another upload is on the wire is refused with its own message", async ({ page }) => {
  const mock = await installMockApi(page, {
    sessions: [makeSession()],
    uploadDelayMs: 750,
  });
  await page.goto("/");
  await expect(page.locator(".side-row.is-active .side-session-name")).toHaveCount(1);

  expect(await pasteImage(page, "first.png")).toBe(false);
  await expect(page.locator(".attach-card.is-uploading")).toHaveCount(1);

  expect(await pasteImage(page, "second.png")).toBe(false);
  await expect(page.getByText("还有附件在上传，等当前上传完成后再添加。", { exact: false })).toBeVisible();

  // The second file is not queued: one card, one request, and the first file
  // is the only one that lands.
  await expect(page.locator(".attach-card.is-uploaded")).toHaveCount(1);
  await expect(page.locator(".attach-card")).toHaveCount(1);
  expect(mock.state.files.map((file) => (file as { path: string }).path)).toEqual(["first.png"]);
  expect(
    mock.calls.filter((call) => call.path.endsWith("/workspace/upload")),
  ).toHaveLength(1);
});

test("a file over the health-reported ceiling is refused without a request", async ({ page }) => {
  const mock = await installMockApi(page, { sessions: [makeSessionWithTranscript()] });
  await page.goto("/");
  await expect(page.locator("main .message.assistant")).toContainText("晶格常数是 5.43 Å。");
  const upload = page.locator("main .composer:not(.is-landing)")
    .getByRole("button", { name: "上传文件", exact: true });
  await expect(upload).toHaveAttribute("title", /单个文件最大 10 MiB/);

  // The fixture reports a 10 MiB ceiling; go one byte over it.
  const chooserPromise = page.waitForEvent("filechooser");
  await upload.click();
  await (await chooserPromise).setFiles({
    buffer: Buffer.alloc(10 * 1024 * 1024 + 1),
    mimeType: "application/octet-stream",
    name: "sample.bin",
  });

  await expect(page.getByText("sample.bin 超过 10 MiB，没有上传。", { exact: false })).toBeVisible();
  expect(mock.state.files).toHaveLength(0);
  expect(
    mock.calls.some((call) => call.path.endsWith("/workspace/upload")),
  ).toBe(false);
});

test("a file dragged over the window is announced, and dropping it uploads it", async ({ page }) => {
  const mock = await installMockApi(page, { sessions: [makeSession()] });
  await page.goto("/");
  // See the first test: the resumed Session takes the tray with it when it opens.
  await expect(page.locator(".side-row.is-active .side-session-name")).toHaveCount(1);

  const dragged = await transfer(page, "dropped.csv");
  await page.dispatchEvent("body", "dragenter", { dataTransfer: dragged });

  // The whole window is the target, and the card says what will happen before
  // the reader commits to it.
  await expect(page.locator(".drop-overlay")).toBeVisible();
  await expect(page.getByText("松开即上传")).toBeVisible();
  await expect(page.getByText("单个文件最大 10 MiB", { exact: false })).toBeVisible();

  await page.dispatchEvent("body", "drop", { dataTransfer: dragged });

  await expect(page.locator(".drop-overlay")).toHaveCount(0);
  await expect(page.locator(".attach-card .attach-name")).toHaveText("dropped.csv");
  expect(mock.state.files.map((file) => (file as { path: string }).path)).toEqual(["dropped.csv"]);
});

test("a dropped file with path segments uploads only its basename", async ({ page }) => {
  const mock = await installMockApi(page, { sessions: [makeSession()] });
  await test.step("1. Open the conversation workspace", async () => {
    await page.goto("/");
    await expect(page.getByRole("button", { name: "上传文件" })).toBeVisible();
    // See the first test: the resumed Session takes the tray with it when it
    // opens, so the drop has to wait for that to have happened.
    await expect(page.locator(".side-row.is-active .side-session-name")).toHaveCount(1);
  });
  await test.step("2. Drop a file whose name contains parent path segments", async () => {
    const dragged = await transfer(page, "../outside.csv");
    await page.dispatchEvent("body", "dragenter", { dataTransfer: dragged });
    await page.dispatchEvent("body", "drop", { dataTransfer: dragged });
  });
  await test.step("3. Confirm the uploaded workspace path is a basename", async () => {
    // The card is the receipt, as it is for every other upload. It has to read
    // as stored: the answer names the file by the segment the request sent, and
    // a card that did not match that name would say 上传失败 about bytes that are
    // already in the workspace.
    const card = page.locator(".attach-card");
    await expect(card).toHaveCount(1);
    await expect(card).toHaveClass(/is-uploaded/u);
    await expect(card.locator(".attach-name")).toHaveText("../outside.csv");
    await expect(card.locator(".attach-meta")).toHaveText("CSV 8B");
    expect(mock.state.files.map((file) => (file as { path: string }).path)).toEqual(["outside.csv"]);
  });
});

test("an archived session opens from 会话管理 read-only and refuses the drop", async ({ page }) => {
  // 归档 takes the Session out of 会话 and parks it in 设置 → 会话管理, so this
  // scenario no longer starts from the sidebar: the active list holds running
  // conversations only, and nothing is resumed on boot. The guard the drop card
  // shows is still reachable — through the one place an archived Session can be
  // opened from.
  const mock = await installMockApi(page, {
    sessions: [makeSession({ archivedAt: "2026-10-02T00:00:00.000Z" })],
  });
  await page.goto("/");
  await expect(page.locator(".side-row")).toHaveCount(0);

  await test.step("1. Open it from 设置 → 会话管理", async () => {
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "设置" });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "会话管理", exact: true }).click();
    await expect(dialog.getByText("归档期间只读：恢复后可以继续对话")).toBeVisible();
    await dialog.getByRole("button", { name: "打开", exact: true }).click();
    await expect(dialog).toBeHidden();
    // The conversation opens read-only: the composer says why it is inert.
    await expect(page.getByPlaceholder("已归档的会话不能发消息，恢复后即可继续。")).toBeDisabled();
    // An archived Session keeps its bar even with an empty transcript: the bar is
    // where its read-only badge is named, and #2217 leaves archived Sessions
    // unchanged (#2217 review).
    await expect(page.locator(".task-head-title")).toHaveText("晶体结构分析");
    await expect(page.locator(".research-readonly-badge")).toBeVisible();
  });

  await test.step("2. The drop is refused and says why", async () => {
    const dragged = await transfer(page, "dropped.csv");
    await page.dispatchEvent("body", "dragenter", { dataTransfer: dragged });
    await expect(page.locator(".drop-card.is-blocked")).toBeVisible();
    await expect(page.getByText("这个会话已经归档，不能再写入。")).toBeVisible();
    await page.dispatchEvent("body", "drop", { dataTransfer: dragged });
    expect(mock.state.files).toHaveLength(0);
  });
});
