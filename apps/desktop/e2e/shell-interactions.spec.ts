/**
 * E2E-META
 * Purpose: Exercise the Desktop shell interactions journey against the deterministic API fixture.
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
 * The shell around the conversation: the header's panel control, the welcome
 * page's starter prompts, the toasts, the dialogs, and the star count.
 *
 * Each of these is state that outlives a render — a draft that has to be
 * cleared, a toast that has to leave on a timer, a dialog that has to keep the
 * settings page behind it open. None of it can be proved by a static string of
 * markup, which is why these are browser cases.
 */
import { expect, test, type Page } from "@playwright/test";

import {
  TOKEN,
  TOKEN_STORAGE_KEY,
  CREATED_AT,
  installMockApi,
  makeSession,
  makeSessionWithTranscript,
  type Mock,
} from "./fixtures.js";

const CATEGORY = "文献调研";
const TOPIC = "研究现状综述";
const TOPIC_PROMPT = "请检索并综述近三年水体中微塑料检测方法的研究现状，列出主要技术路线、代表工作和仍未解决的问题。";

async function upload(page: Page, name = "data.csv"): Promise<void> {
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "上传文件" }).click();
  await (await chooser).setFiles({ buffer: Buffer.from("a,b\n1,2\n"), mimeType: "text/csv", name });
}

/** 设置 › 沙箱网络 writes the sandbox policy and answers with the one info-tone
 *  notice the app still raises: an upload that lands is reported by its card,
 *  so the toast tests need a different gesture. The fixture starts on 开放网络,
 *  which makes 无网络 a change worth writing. */
async function saveNetworkPolicy(page: Page): Promise<void> {
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  await dialog.getByRole("button", { name: "沙箱网络", exact: true }).click();
  await dialog.getByRole("button", { name: "无网络", exact: true }).click();
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

test.describe("SessionBar", () => {
  test("the panel control opens the panel and hands over to its own collapse", async ({ page }) => {
    // The bar's only entry is this header, and an empty Session is the welcome
    // page with no header (#2217): the fixture opens a conversation that has one.
    await installMockApi(page, { sessions: [makeSessionWithTranscript()] });
    await page.goto("/");

    const panel = page.locator(".workspace-panel");
    const toggle = page.getByRole("button", { name: "工作区面板" });
    await expect(toggle).toBeVisible();
    // The panel is rendered for the whole task page so its splitter keeps its
    // identity across a toggle; the closed state is the shell's class, and the
    // stylesheet turns it into a hidden column.
    await expect(page.locator(".app-shell")).toHaveClass(/workspace-hidden/u);
    await expect(panel).toBeHidden();

    await toggle.click();

    await expect(page.locator(".app-shell")).toHaveClass(/panel-open/u);
    await expect(panel).toBeVisible();
    await expect(page.getByRole("tab", { name: "产物" })).toBeVisible();
    // Two controls for one action would be the same button drawn twice.
    await expect(toggle).toHaveCount(0);

    await page.getByRole("button", { name: "收起面板" }).click();
    await expect(page.locator(".app-shell")).toHaveClass(/workspace-hidden/u);
    await expect(panel).toBeHidden();
    await expect(page.getByRole("button", { name: "工作区面板" })).toBeVisible();
  });

  test("the rename prompt refuses an empty name and Escape keeps the old one", async ({ page }) => {
    // The bar's only entry is this header, and an empty Session is the welcome
    // page with no header (#2217): the fixture opens a conversation that has one.
    const mock = await installMockApi(page, { sessions: [makeSessionWithTranscript()] });
    await page.goto("/");

    const title = page.locator(".task-head-title");
    // The element is there before the session is: double-clicking a title the
    // page has not loaded yet is a click on a span with no handler.
    await expect(title).toHaveText("晶体结构分析");
    await title.dblclick();

    const dialog = page.getByRole("dialog");
    const field = dialog.getByLabel("会话名称");
    await expect(field).toHaveValue("晶体结构分析");
    await field.fill("   ");
    await expect(dialog.getByRole("button", { name: "确认" })).toBeDisabled();

    await field.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(page.locator(".task-head-title")).toHaveText("晶体结构分析");
    expect(mock.calls.some((call) => call.method === "PATCH")).toBe(false);
  });
});

test.describe("欢迎页", () => {
  test("a category opens its topics, a topic fills the composer, and the chip clears", async ({ page }) => {
    await installMockApi(page);
    await page.goto("/");

    await page.getByRole("button", { name: CATEGORY, exact: true }).click();
    await page.getByRole("button", { name: TOPIC, exact: true }).click();

    // The prompt is placed, not sent: it stays editable in the composer.
    const composer = page.getByPlaceholder("有什么需要我帮忙的…");
    await expect(composer).toHaveValue(TOPIC_PROMPT);
    await expect(page.locator(".composer-tag-label")).toHaveText(CATEGORY);
    // Picking the topic folds the row back to the three categories.
    await expect(page.getByRole("button", { name: TOPIC, exact: true })).toHaveCount(0);

    await page.getByRole("button", { name: "取消分类" }).click();
    await expect(page.locator(".composer-tag")).toHaveCount(0);
    // The prompt the reader was given is theirs still; clearing the chip only
    // drops the subject.
    await expect(composer).toHaveValue(TOPIC_PROMPT);
  });
});

test.describe("Toast", () => {
  test("a notice leaves on its own, an error stays long enough to be read", async ({ page }) => {
    await page.clock.install();
    await installMockApi(page, { sessions: [makeSession()] });
    await page.goto("/");

    await saveNetworkPolicy(page);
    const notice = page.locator(".toast.toast-info");
    await expect(notice).toContainText("沙箱网络已保存");

    await page.clock.fastForward(3_900);
    await expect(notice).toBeVisible();
    await page.clock.fastForward(200);
    await expect(page.locator(".toast.toast-info")).toHaveCount(0);
  });

  test("a failure is still on screen when a notice would have gone", async ({ page }) => {
    await page.clock.install();
    await installMockApi(page, {
      fail: { message: "workspace is read-only", method: "POST", path: "/api/sessions/session-1/workspace/upload" },
      sessions: [makeSession()],
    });
    await page.goto("/");

    await upload(page);
    const failure = page.locator(".toast.toast-error");
    await expect(failure).toContainText("workspace is read-only");

    await page.clock.fastForward(4_500);
    await expect(failure).toBeVisible();
    await page.clock.fastForward(3_600);
    await expect(page.locator(".toast.toast-error")).toHaveCount(0);
  });

  test("a toast can be dismissed before its timer runs out", async ({ page }) => {
    await installMockApi(page, { sessions: [makeSession()] });
    await page.goto("/");

    await saveNetworkPolicy(page);
    const notice = page.locator(".toast.toast-info");
    await expect(notice).toBeVisible();
    // The toast's × dismisses the notification; it is not a 取消 (#1790).
    await notice.getByRole("button", { name: "关闭通知", exact: true }).click();
    await expect(page.locator(".toast")).toHaveCount(0);
  });
});

test.describe("确认框", () => {
  test("Escape answers the confirmation and does not accept it", async ({ page }) => {
    const mock = await installMockApi(page, {
      runners: [{
        alias: "gpu-01",
        capabilities: { platform: "Linux" },
        connectionKind: "ssh",
        createdAt: "2026-10-01T08:00:00.000Z",
        hasPrivateKey: true,
        id: "runner-1",
        runnerCommand: "sciencediscovery-runner",
        runnerStatus: { hostId: "runner-1", state: "disconnected" },
        status: "ready",
        updatedAt: "2026-10-01T08:00:00.000Z",
      }],
    });
    await page.goto("/");
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "设置" });
    await settings.getByRole("button", { name: "运行环境", exact: true }).click();
    // The machine's own page holds its controls: the list row selects it.
    await settings.getByRole("button", { name: /gpu-01/u }).first().click();
    await settings.getByRole("button", { name: "删除", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "删除机器「gpu-01」？" })).toBeVisible();

    await page.keyboard.press("Escape");

    await expect(page.getByRole("dialog", { name: "删除机器「gpu-01」？" })).toHaveCount(0);
    expect(mock.calls.some((call) => call.method === "DELETE")).toBe(false);
    // One Escape answers one dialog: the confirmation takes the key as "no",
    // and the settings page behind it stays where it is. Both listen for
    // Escape, so this is also the proof that the outer one reads
    // `defaultPrevented` rather than closing on any Escape it sees.
    await expect(settings).toBeVisible();
  });

  test("开放网络 asks before it is written, and cancelling keeps the mode", async ({ page }) => {
    const mock = await installMockApi(page, {
      sandboxNetwork: { allowedDomains: [], mode: "none" },
      sessions: [makeSession()],
    });
    await page.goto("/");
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "设置" });
    await settings.getByRole("button", { name: "沙箱网络", exact: true }).click();
    const none = settings.getByRole("button", { name: "无网络", exact: true });
    const open = settings.getByRole("button", { name: "开放网络", exact: true });
    const writes = () => mock.calls.filter((call) => call.method === "PUT" && call.path === "/api/sandbox-network-settings");
    await expect(none).toHaveAttribute("aria-pressed", "true");

    // The warning question comes first, and cancelling it writes nothing.
    await open.click();
    const confirm = page.getByRole("dialog", { name: "开放网络" });
    await expect(confirm).toContainText("确定要这样吗？");
    expect(writes()).toHaveLength(0);

    // #2427 draws the question as one decision: a ~400×173px panel holding the
    // title, the consequence and the two answers, with no chip, no × and no
    // rules, over a scrim that dims without blurring. The × is gone, so Escape
    // is checked here as the keyboard exit that has to stay reachable.
    // The panel animates in (modalIn, 200ms): measure once it has settled, or
    // the box is a mid-transition scale rather than the layout's size.
    await confirm.evaluate(async (el) => {
      await Promise.all(el.getAnimations({ subtree: true }).map((animation) => animation.finished));
    });
    const box = (await confirm.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(396);
    expect(box.width).toBeLessThanOrEqual(404);
    expect(box.height).toBeGreaterThanOrEqual(166);
    expect(box.height).toBeLessThanOrEqual(182);
    await expect(confirm.locator(".modal-close")).toHaveCount(0);
    await expect(confirm.locator(".modal-eyebrow")).toHaveCount(0);
    await expect(confirm.getByRole("button", { name: "确定", exact: true })).toBeVisible();
    const shell = await confirm.evaluate((el) => ({
      blur: getComputedStyle(el.closest(".modal-backdrop")!).backdropFilter,
      footerRule: getComputedStyle(el.querySelector(".modal-footer")!).borderTopWidth,
      headerRule: getComputedStyle(el.querySelector(".modal-header")!).borderBottomWidth,
    }));
    expect(shell).toEqual({ blur: "none", footerRule: "0px", headerRule: "0px" });

    await page.keyboard.press("Escape");
    await expect(confirm).toHaveCount(0);
    await expect(none).toHaveAttribute("aria-pressed", "true");
    expect(writes()).toHaveLength(0);

    // The footer's 取消 is the other way out, and it writes nothing either.
    await open.click();
    await expect(confirm).toBeVisible();
    await confirm.getByRole("button", { name: "取消", exact: true }).click();
    await expect(confirm).toHaveCount(0);
    await expect(none).toHaveAttribute("aria-pressed", "true");
    expect(writes()).toHaveLength(0);

    // Accepting writes the open mode once and says it landed.
    await open.click();
    await expect(confirm).toBeVisible();
    await confirm.getByRole("button", { name: "确定", exact: true }).click();
    await expect(open).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".toast.toast-info")).toContainText("沙箱网络已保存");
    expect(writes()).toHaveLength(1);
    expect(JSON.parse(writes()[0]!.body ?? "{}")).toMatchObject({ allowedDomains: [], mode: "open" });
  });

  test("pressing the mode that is already active asks nothing and writes nothing", async ({ page }) => {
    const mock = await installMockApi(page, {
      sandboxNetwork: { allowedDomains: [], mode: "open" },
      sessions: [makeSession()],
    });
    await page.goto("/");
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "设置" });
    await settings.getByRole("button", { name: "沙箱网络", exact: true }).click();
    const open = settings.getByRole("button", { name: "开放网络", exact: true });
    await expect(open).toHaveAttribute("aria-pressed", "true");

    await open.click();

    // Before the fix this raised the confirmation anyway; accepting it then
    // wrote nothing and said nothing. Neither the question nor a write belongs
    // to a press on the mode the page already shows.
    await expect(page.getByRole("dialog", { name: "开放网络" })).toHaveCount(0);
    expect(mock.calls.filter((call) => call.method === "PUT")).toHaveLength(0);
  });
});

test.describe("GitHub star", () => {
  test("the count is fetched once and then read from its cache", async ({ page }) => {
    let requests = 0;
    await page.route("https://api.github.com/repos/**", async (route) => {
      requests += 1;
      await route.fulfill({
        body: JSON.stringify({ stargazers_count: 5432 }),
        contentType: "application/json",
        status: 200,
      });
    });
    await installMockApi(page);
    await page.goto("/");

    await expect(page.locator(".side-star-count")).toHaveText("5.4k");
    expect(requests).toBe(1);

    await page.reload();
    await expect(page.locator(".side-star-count")).toHaveText("5.4k");
    // A day is long enough that a reload is served from the local copy.
    expect(requests).toBe(1);
  });

  test("an offline machine shows the link without a number", async ({ page }) => {
    await page.route("https://api.github.com/repos/**", (route) => route.abort());
    await installMockApi(page);
    await page.goto("/");

    await expect(page.getByRole("link", { name: "在 GitHub 上加星" })).toBeVisible();
    await expect(page.locator(".side-star-count")).toHaveCount(0);
  });
});

/** The task column's own width, as the shell lays it out. */
const SIDEBAR_WIDTH_KEY = "sciencediscovery-desktop:sidebar-width";
const sidebarSplitter = (page: Page) => page.getByRole("separator", { name: "调整任务列表宽度" });

async function sidebarWidth(page: Page): Promise<number> {
  const box = await page.locator(".sidebar").boundingBox();
  if (box === null) throw new Error("the task column is not on screen");
  return Math.round(box.width);
}

async function dragSidebar(page: Page, deltaX: number): Promise<void> {
  const box = await sidebarSplitter(page).boundingBox();
  if (box === null) throw new Error("the task column's splitter is not on screen");
  const x = box.x + box.width / 2;
  const y = box.y + Math.min(box.height / 2, 200);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + deltaX, y, { steps: 8 });
  await page.mouse.up();
}

/** A screenshot's device-pixel columns, read back through a canvas inside the
 *  page. A layout bug can leave a 1px line no DOM property describes, and the
 *  browser that drew it is the cheapest decoder available here. */
async function screenshotColumns(
  page: Page,
  clip: { x: number; y: number; width: number; height: number },
): Promise<number[][]> {
  const png = await page.screenshot({ animations: "disabled", clip });
  return page.evaluate(async ({ src }) => {
    const image = new Image();
    image.src = src;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("no 2d context to read the frame with");
    context.drawImage(image, 0, 0);
    const columns: number[][] = [];
    const y = Math.floor(canvas.height / 2);
    for (let x = 0; x < canvas.width; x += 1) {
      const data = context.getImageData(x, y, 1, 1).data;
      columns.push([data[0] ?? 0, data[1] ?? 0, data[2] ?? 0]);
    }
    return columns;
  }, { src: `data:image/png;base64,${png.toString("base64")}` });
}

/** The columns the splitter paints its 2px line on, as device pixels from the
 *  left of `clip`. The line is the primary blue; the surfaces either side are
 *  #f5f5f5 and #fff, so nothing else in the band can be mistaken for it. */
function paintedLineCenter(columns: number[][], x0: number): number | undefined {
  const painted = columns
    .map((column, index) => ({ column, x: x0 + index }))
    .filter(({ column }) => {
      const [red = 0, green = 0, blue = 0] = column;
      return blue >= 180 && blue - red > 60 && blue - green > 60;
    })
    .map(({ x }) => x);
  if (painted.length === 0) return undefined;
  // A 1px column at x covers [x, x+1): the band's centre is half a pixel after
  // its last pixel.
  return (Math.min(...painted) + Math.max(...painted) + 1) / 2;
}

/** The tagline's glyph boxes and the wordmark's centre, in CSS pixels. A Range
 *  per character is the browser's own measure of where each glyph is drawn;
 *  `letter-spacing` is included in a character's box, so the last box is pulled
 *  back by it to measure the glyph run rather than the run plus its trailing
 *  gap. */
async function taglineMetrics(page: Page): Promise<{
  value: string;
  glyphs: Array<{ left: number; right: number }>;
  runCenter: number;
  wordmarkCenter: number;
  brandLeft: number;
  letterSpacing: number;
}> {
  // Restoring the seeded session replaces the initial welcome page. Measure
  // the whole lockup together once the restored session is ready.
  await expect(page.locator('.main-area[data-session-id][aria-busy="false"] .landing-tagline')).toBeVisible();
  return page.evaluate(() => {
    const brand = document.querySelector<HTMLElement>(".landing-brand-text");
    if (brand === null) throw new Error("the lockup has no text column");
    const tagline = brand.querySelector<HTMLElement>(".landing-tagline");
    const wordmark = brand.querySelector<HTMLElement>(".landing-wordmark");
    if (tagline === null || wordmark === null) throw new Error("the welcome page has no lockup to measure");
    const text = tagline.firstChild;
    if (text === null) throw new Error("the tagline has no text node");
    const value = text.textContent ?? "";
    const glyphs: Array<{ left: number; right: number }> = [];
    for (let index = 0; index < value.length; index += 1) {
      if (/\s/u.test(value[index] ?? "")) continue;
      const range = document.createRange();
      range.setStart(text, index);
      range.setEnd(text, index + 1);
      const box = range.getBoundingClientRect();
      glyphs.push({ left: box.left, right: box.right });
    }
    const first = glyphs[0];
    const last = glyphs[glyphs.length - 1];
    if (first === undefined || last === undefined) throw new Error("the tagline draws no glyphs");
    const letterSpacing = Number.parseFloat(getComputedStyle(tagline).letterSpacing) || 0;
    const glyphRight = last.right - letterSpacing;
    const wordmarkBox = wordmark.getBoundingClientRect();
    return {
      value,
      glyphs,
      runCenter: (first.left + glyphRight) / 2,
      wordmarkCenter: wordmarkBox.left + wordmarkBox.width / 2,
      brandLeft: brand.getBoundingClientRect().left,
      letterSpacing,
    };
  });
}

/** The pixels a divider between the task column and the card would show at: the
 *  column's last pixel, the 6px gutter and the card's first one. Returns the
 *  columns darker than the shell surface, so an assertion on `[]` names what it
 *  found; the surfaces either side are #f5f5f5 and #fff. The pointer is never
 *  over the splitter, whose own hover/focus line is drawn inside the column. */
async function dividerColumns(page: Page, scale: number): Promise<number[][]> {
  expect(await page.evaluate(() => window.devicePixelRatio)).toBe(scale);
  const edge = await page.evaluate(() => {
    const sidebar = document.querySelector<HTMLElement>(".sidebar");
    const main = document.querySelector<HTMLElement>(".main-area");
    if (!sidebar || !main) throw new Error("the shell has no task column to measure");
    return {
      sidebarRight: sidebar.getBoundingClientRect().right,
      mainLeft: main.getBoundingClientRect().left,
      sidebarBackground: getComputedStyle(sidebar).backgroundColor,
    };
  });
  // PANEL_SHELL_GUTTER: the card starts one 6px gutter after the column ends.
  expect(edge.mainLeft - edge.sidebarRight).toBe(6);
  expect(edge.sidebarBackground).toBe("rgb(245, 245, 245)");

  const columns = await screenshotColumns(page, {
    x: edge.sidebarRight - 1,
    y: 320,
    width: 8,
    height: 2,
  });
  // The card's white is in the band, so it really crossed the boundary; a band
  // that stopped short would make the filter below pass for the wrong reason.
  expect(columns.some((column) => column.every((channel) => channel === 255))).toBe(true);
  // A painted border is #e6e6e6 (230); whatever part of it lands on a fractional
  // device pixel at 125%/150% is a blend of that and the surface, still darker.
  return columns.filter((column) => Math.min(...column) < 244);
}

test.describe("sidebar", () => {
  test("a folded sidebar is still folded after a reload", async ({ page }) => {
    await installMockApi(page, { sessions: [makeSession()] });
    await page.goto("/");

    // The column starts folded open, then the reader asks for the width.
    const shell = page.locator(".app-shell");
    await expect(shell).not.toHaveClass(/sidebar-hidden/u);
    await page.getByRole("button", { name: "收起侧栏" }).click();
    await expect(shell).toHaveClass(/sidebar-hidden/u);

    await page.reload();

    // The width the reader asked for is still theirs, like the panel's state.
    await expect(shell).toHaveClass(/sidebar-hidden/u);
    // The way back is drawn by the header an empty Session still has to keep for
    // it (#2217 review F1/F3). Wait for the welcome page to be the page first, so
    // this is asserted in the settled state and not in the frame before it.
    await expect(page.locator(".landing")).toBeVisible();
    await expect(page.locator(".task-head-title")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "显示侧栏" })).toBeVisible();
  });

  test("dragging the column changes its width, and a reload keeps it", async ({ page }) => {
    await installMockApi(page, { sessions: [makeSession()] });
    await page.goto("/");
    expect(await sidebarWidth(page)).toBe(296);

    await dragSidebar(page, 64);
    const widened = await sidebarWidth(page);
    expect(widened).toBeGreaterThan(296);
    expect(
      await page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? "null"), SIDEBAR_WIDTH_KEY),
    ).toBe(widened);

    await page.reload();

    // The width the reader dragged is theirs across a restart, like the
    // column's folded state above.
    expect(await sidebarWidth(page)).toBe(widened);
  });

  test("the splitter follows the arrow keys and resets on double-click", async ({ page }) => {
    await installMockApi(page, { sessions: [makeSession()] });
    await page.goto("/");

    const splitter = sidebarSplitter(page);
    const start = Number(await splitter.getAttribute("aria-valuenow"));
    expect(start).toBe(296);

    await splitter.focus();
    await page.keyboard.press("ArrowRight");
    await expect.poll(async () => Number(await splitter.getAttribute("aria-valuenow"))).toBe(start + 16);
    // The ends are the column's own bounds, not the window's ceiling.
    await page.keyboard.press("Home");
    await expect.poll(async () => Number(await splitter.getAttribute("aria-valuenow"))).toBe(240);
    await page.keyboard.press("End");
    await expect.poll(async () => Number(await splitter.getAttribute("aria-valuenow"))).toBe(480);

    await splitter.dblclick();
    await expect.poll(async () => Number(await splitter.getAttribute("aria-valuenow"))).toBe(296);
  });

  test("a narrow window hides the column without overwriting its width", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 800 });
    await installMockApi(page, { sessions: [makeSession()] });
    await page.goto("/");
    await dragSidebar(page, 64);
    const widened = await sidebarWidth(page);

    // <820px hides both side columns (#2205); the drag is gone with them.
    await page.setViewportSize({ width: 800, height: 800 });
    await expect(page.locator(".sidebar")).toBeHidden();
    await expect(sidebarSplitter(page)).toBeHidden();
    expect(
      await page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? "null"), SIDEBAR_WIDTH_KEY),
    ).toBe(widened);

    await page.setViewportSize({ width: 1440, height: 800 });

    // What is remembered is the width the reader chose, not the width the
    // narrow window could show.
    await expect.poll(() => sidebarWidth(page)).toBe(widened);
  });

  test("the breakpoint is 820 not 720: 821 lays the column out, 820 opens the drawer", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await installMockApi(page, { sessions: [makeSessionWithTranscript()] });
    await page.goto("/");
    await page.locator(".side-session-name", { hasText: "晶体结构分析" }).click();

    for (const width of [800, 819, 820]) {
      await page.setViewportSize({ width, height: 800 });
      await expect(page.locator(".sidebar")).toBeHidden();
      await expect(page.locator(".sidebar.is-drawer")).toHaveCount(0);
      await expect(page.getByRole("button", { name: "显示侧栏" })).toBeVisible();
    }
    await page.setViewportSize({ width: 821, height: 800 });
    await expect(page.locator(".sidebar")).toBeVisible();
    await expect(page.locator(".sidebar.is-drawer")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "显示侧栏" })).toHaveCount(0);

    // 900 is the band between the two stylesheet breakpoints: the column is
    // there, and the panel control is absent rather than a dead key.
    await page.setViewportSize({ width: 900, height: 800 });
    await expect(page.locator(".sidebar")).toBeVisible();
    await expect(page.getByRole("button", { name: "工作区面板" })).toHaveCount(0);
    await expect(page.locator(".workspace-panel")).toBeHidden();
  });

  test("below 820 the session list opens as a drawer and keeps the stored choice", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await installMockApi(page, {
      sessions: [
        makeSessionWithTranscript(),
        makeSessionWithTranscript({ id: "session-2", title: "轨道分析" }),
      ],
    });
    await page.goto("/");
    await page.locator(".side-session-name", { hasText: "晶体结构分析" }).click();
    const shell = page.locator(".app-shell");
    const flipKey = "sciencediscovery-desktop:sidebar";
    expect(await page.evaluate((key) => localStorage.getItem(key), flipKey)).toBe("1");

    await page.setViewportSize({ width: 700, height: 800 });
    await expect(shell).toHaveClass(/sidebar-hidden/u);
    const drawer = page.locator(".sidebar.is-drawer");
    await expect(drawer).toHaveCount(0);
    const expand = page.getByRole("button", { name: "显示侧栏" });
    await expect(expand).toBeVisible();
    await expect(page.locator(".rail").getByRole("button", { name: "会话", exact: true })).toBeVisible();

    // With the drawer closed below 821px, Ctrl+K still opens the search; the
    // hidden sidebar host stays mounted so the shortcut is not lost.
    await page.keyboard.press("Control+K");
    await expect(page.locator(".search-overlay")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".search-overlay")).toHaveCount(0);
    await expect(drawer).toHaveCount(0);

    await expand.click();
    await expect(drawer).toBeVisible();
    await expect(page.locator(".sidebar-drawer-scrim")).toBeVisible();
    await expect(drawer).toBeFocused();
    await expect(drawer.getByRole("separator")).toHaveCount(0);
    // The page behind the scrim is inert, so Tab cannot walk into it.
    await expect(page.locator("main.main-area")).toHaveAttribute("inert", "");
    await page.keyboard.press("Tab");
    expect(await page.evaluate(() => Boolean(document.activeElement?.closest("main.main-area")))).toBe(false);
    expect(await page.evaluate((key) => localStorage.getItem(key), flipKey)).toBe("1");

    // A search opened from the drawer sits above it; Escape closes the search
    // first and leaves the drawer up, and a second Escape closes the drawer.
    await page.keyboard.press("Control+K");
    await expect(page.locator(".search-overlay")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".search-overlay")).toHaveCount(0);
    await expect(drawer).toBeVisible();

    // Escape closes the drawer and returns the focus to the opener.
    await page.keyboard.press("Escape");
    await expect(drawer).toHaveCount(0);
    await expect(expand).toBeFocused();

    // The rail's 会话 entry opens the same drawer; the scrim closes it.
    await page.locator(".rail").getByRole("button", { name: "会话", exact: true }).click();
    await expect(drawer).toBeVisible();
    await page.locator(".sidebar-drawer-scrim").click({ position: { x: 500, y: 200 } });
    await expect(drawer).toHaveCount(0);

    // The row menu opens inline rename inside the drawer; clicking inside the
    // field must not navigate or close the drawer, and Escape leaves only the
    // rename field.
    await expand.click();
    await expect(drawer).toBeVisible();
    const otherRow = drawer.locator(".side-row.side-sub", { hasText: "轨道分析" });
    await otherRow.hover();
    await otherRow.getByRole("button", { name: "会话菜单" }).click();
    await page.getByRole("menuitem", { name: /重命名/u }).click();
    const rename = drawer.locator(".side-rename-input");
    await expect(rename).toBeVisible();
    await expect(drawer).toBeVisible();
    await rename.click();
    await expect(drawer).toBeVisible();
    await expect(rename).toBeVisible();
    await rename.press("Escape");
    await expect(rename).toHaveCount(0);
    await expect(drawer).toBeVisible();

    // Choosing another Session closes the drawer and opens that conversation.
    await drawer.locator(".side-session-name", { hasText: "轨道分析" }).click();
    await expect(drawer).toHaveCount(0);
    await expect(page.locator(".task-head-title")).toHaveText("轨道分析");
    expect(await page.evaluate((key) => localStorage.getItem(key), flipKey)).toBe("1");

    // Widening brings the ordinary column back with the stored preference.
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(shell).not.toHaveClass(/sidebar-hidden/u);
    await expect(page.locator(".sidebar")).toBeVisible();
    expect(await page.evaluate((key) => localStorage.getItem(key), flipKey)).toBe("1");

    // Fold it explicitly, open the drawer at narrow, then widen: the reader's
    // fold is what comes back, not the drawer's transient open state.
    await page.getByRole("button", { name: "收起侧栏" }).click();
    await expect(shell).toHaveClass(/sidebar-hidden/u);
    await page.setViewportSize({ width: 700, height: 800 });
    await page.getByRole("button", { name: "显示侧栏" }).click();
    await expect(drawer).toBeVisible();
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(drawer).toHaveCount(0);
    await expect(shell).toHaveClass(/sidebar-hidden/u);
    expect(await page.evaluate((key) => localStorage.getItem(key), flipKey)).toBe("0");
  });

  test("an open panel caps the dragged column instead of folding it away", async ({ page }) => {
    await page.setViewportSize({ width: 1300, height: 800 });
    // The panel's only entry is the header's 工作区面板 button, and an empty
    // Session is the welcome page with no header (#2217): open a conversation.
    await installMockApi(page, { sessions: [makeSessionWithTranscript()] });
    await page.goto("/");
    await page.locator(".side-session-name", { hasText: "晶体结构分析" }).click();
    await page.getByRole("button", { name: "工作区面板" }).click();
    await expect(page.locator(".workspace-panel")).toBeVisible();

    // 1300 - 84 - 480 - 348 = 388: the column stops where the panel's floor
    // and the composer's floor still fit, and it does not fold itself away.
    await dragSidebar(page, 400);
    expect(await sidebarWidth(page)).toBeLessThanOrEqual(388);
    await expect(page.locator(".workspace-panel")).toBeVisible();
    await expect(page.locator(".app-shell")).not.toHaveClass(/sidebar-hidden/u);

    // The drag asked past the cap, so closing the panel gives the whole
    // request back rather than the clamped width.
    await page.getByRole("button", { name: "收起面板" }).click();
    await expect.poll(() => sidebarWidth(page)).toBe(480);
  });

  // The column ends in a colour boundary, not in a line: the column's surface
  // and the shell's gutter between it and the white card are both #f5f5f5, so a
  // border here draws a grey line inside the gutter, 6px away from the edge it
  // is supposed to mark (#2074). One CSS pixel is not a whole number of device
  // pixels at 125%/150% display scale either, so the line may also arrive as a
  // blend; every scale is checked because the same defect must be gone in each.
  for (const scale of [1, 1.25, 1.5] as const) {
    test.describe(`${scale * 100}% display scale`, () => {
      test.use({ deviceScaleFactor: scale });

      test("draws no divider between the column and the card", async ({ page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        await installMockApi(page, { sessions: [makeSession()] });
        await page.goto("/");
        await expect(page.locator(".sidebar")).toBeVisible();

        expect(await dividerColumns(page, scale)).toEqual([]);
      });
    });
  }

  // The line used to be painted on the column's own inner edge, six pixels
  // short of the boundary the eye sees (`PANEL_SHELL_GUTTER` of shell surface
  // before the white card). Both ends of the width range are checked because
  // the paint's position is arithmetic on the rendered width.
  for (const width of [240, 480] as const) {
    test(`the resize line rides the visible edge at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.addInitScript(
        ([key, value]) => localStorage.setItem(key, value),
        [SIDEBAR_WIDTH_KEY, String(width)] as const,
      );
      await installMockApi(page, { sessions: [makeSession()] });
      await page.goto("/");
      await expect(page.locator(".sidebar")).toBeVisible();
      expect(await sidebarWidth(page)).toBe(width);

      const edge = await page.evaluate(() => {
        const sidebar = document.querySelector<HTMLElement>(".sidebar");
        const main = document.querySelector<HTMLElement>(".main-area");
        if (sidebar === null || main === null) throw new Error("the shell has no task column to measure");
        return {
          sidebarRight: sidebar.getBoundingClientRect().right,
          mainLeft: main.getBoundingClientRect().left,
        };
      });
      expect(edge.mainLeft - edge.sidebarRight).toBe(6);

      const handle = await sidebarSplitter(page).boundingBox();
      if (handle === null) throw new Error("the task column's splitter is not on screen");
      await page.mouse.move(handle.x + handle.width / 2, 240);
      // The hover selector paints the line; measuring before it lands would read
      // the transparent pseudo-element and find nothing.
      await expect
        .poll(() =>
          page.evaluate(() => {
            const splitter = document.querySelector<HTMLElement>(".sidebar-splitter");
            return splitter === null ? "" : getComputedStyle(splitter, "::after").backgroundColor;
          }),
        )
        .not.toBe("rgba(0, 0, 0, 0)");

      const x0 = Math.round(edge.sidebarRight) - 4;
      const painted = paintedLineCenter(
        await screenshotColumns(page, { x: x0, y: 300, width: 14, height: 2 }),
        x0,
      );
      expect(painted).not.toBeUndefined();
      // The 2px line is centred on the card's left edge; half a pixel either way
      // is the width of the line itself.
      expect(Math.abs(painted! - edge.mainLeft)).toBeLessThanOrEqual(1);
      // It is on the boundary, not inside the column: no part of it may be more
      // than one pixel left of the card.
      expect(painted! - 1).toBeGreaterThanOrEqual(edge.mainLeft - 1);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth))
        .toBeLessThanOrEqual(0);
    });
  }

  test("draws no divider beside the narrowest column either", async ({ page }) => {
    // The width is the reader's now, so the boundary is measured at the floor
    // of that range (240px) rather than at a breakpoint: a column dragged to
    // its minimum still ends in the same 6px gutter and nothing else.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.addInitScript(
      ([key, value]) => localStorage.setItem(key, value),
      [SIDEBAR_WIDTH_KEY, "240"] as const,
    );
    await installMockApi(page, { sessions: [makeSession()] });
    await page.goto("/");
    await expect(page.locator(".sidebar")).toBeVisible();
    expect(await sidebarWidth(page)).toBe(240);

    expect(await dividerColumns(page, 1)).toEqual([]);
  });

  test("the folded welcome page starts at the top, and its toggle is the only control drawn", async ({ page }) => {
    await page.setViewportSize({ height: 900, width: 1280 });
    await installMockApi(page, { sessions: [makeSession()] });
    await page.goto("/");
    await page.getByRole("button", { name: "收起侧栏" }).click();
    await page.reload();

    // The welcome page is the settled page, not the in-flight frame the header
    // is briefly drawn in (#2217 review F3).
    const landing = page.locator(".landing");
    await expect(landing).toBeVisible();
    await expect(page.locator(".task-head-title")).toHaveCount(0);

    // Only the toggle is drawn — not the bar the empty Session no longer has.
    const toggle = page.getByRole("button", { name: "显示侧栏" });
    await expect(toggle).toBeVisible();

    // The row that carries the way back must not take a header's height out of
    // the page: the welcome page starts where the session area starts (#2217
    // review F5). Polled, because the resumed Session remounts the page once more
    // when its (empty) record lands.
    await expect
      .poll(() =>
        page.evaluate(() => {
          const main = document.querySelector(".main-area");
          const landing = document.querySelector(".landing");
          if (main === null || landing === null) return null;
          return landing.getBoundingClientRect().top - main.getBoundingClientRect().top;
        }),
      )
      .toBeLessThanOrEqual(1);
    await expect(page.locator(".view-toggle")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "工作区面板" })).toHaveCount(0);
    const head = page.locator(".task-head.is-landing");
    await expect(head).toHaveCount(1);
    const box = await head.boundingBox();
    expect(box).not.toBeNull();
    // 18px icon + the button's padding; a whole bar would be var(--d-head).
    expect(box!.height).toBeLessThan(48);
  });
});

/** The welcome page's tagline is tracked out by hand, so its rendered geometry
 *  is the contract: seven CJK glyphs must share one gap, and the centred run
 *  must sit under the wordmark rather than ending short of its centre. */
test.describe("欢迎页副标题排版", () => {
  test("中文七字共用一份字距，且字形中心与 wordmark 对齐", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await installMockApi(page, { sessions: [makeSession()] });
    await page.goto("/");

    const metrics = await taglineMetrics(page);
    expect(metrics.value).toBe("科学探索更高效");
    expect(metrics.glyphs).toHaveLength(7);

    // Equal CJK advances: a space in the string would double one gap, because
    // the space is a glyph of its own and still takes the 1.7em tracking.
    const pitches = metrics.glyphs.slice(1).map((glyph, index) => glyph.left - metrics.glyphs[index]!.left);
    expect(Math.max(...pitches) - Math.min(...pitches)).toBeLessThanOrEqual(1);

    // The trailing letter-spacing is compensated, so the visible run is centred
    // under the wordmark, not half a character to its left.
    expect(Math.abs(metrics.runCenter - metrics.wordmarkCenter)).toBeLessThanOrEqual(1);
  });

  test("英文副标题文案与对齐方式保持不变", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.addInitScript(
      (key) => localStorage.setItem(key, "en"),
      "sciencediscovery-desktop:locale",
    );
    await installMockApi(page, { sessions: [makeSession()] });
    await page.goto("/");

    const metrics = await taglineMetrics(page);
    // The English lockup is left-aligned under the wordmark by design; the zh
    // fix must not re-centre it. Only the copy is pinned here, plus the fact
    // that the run has not moved to the wordmark's centre.
    expect(metrics.value).toBe("SCIENCE, EXPLORED");
    expect(metrics.glyphs[0]!.left - metrics.brandLeft).toBeLessThanOrEqual(1);
    expect(Math.abs(metrics.runCenter - metrics.wordmarkCenter)).toBeGreaterThan(1);
  });
});
