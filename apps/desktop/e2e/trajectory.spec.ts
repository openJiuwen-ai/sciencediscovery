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
 * E2E-META
 * Purpose: Assert the session header's 对话/轨迹 switch opens the ledger, reads a request's snapshot, and returns to the chat.
 * Steps:
 *   1. Open a mocked session and press 轨迹 in the session header.
 *   2. Read the request, user and tool rows, the duration column and the reply's timing split, then open the request's inspector.
 *   3. Fold every turn, search a tool name back into view, then fold the calls.
 *   4. Switch to 原始 JSON, press Esc twice, and check the chat is back.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: fixture access token only
 * CostSideEffects: isolated browser state only
 */

import { expect, test } from "@playwright/test";

import { TOKEN, TOKEN_STORAGE_KEY, installMockApi, makeSessionWithTranscript, trajectoryFixture } from "./fixtures.js";

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ height: 900, width: 1280 });
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

test("the trajectory board opens from the header, reads a request and returns to the chat", async ({ page }) => {
  await installMockApi(page, { sessions: [makeSessionWithTranscript({ title: "轨迹对照" })] });
  await page.goto("/");
  await expect(page.locator("#composer-textarea")).toBeVisible();
  await expect(page.locator(".side-session-name", { hasText: "轨迹对照" })).toBeVisible();

  const toggle = page.locator(".view-toggle");
  await toggle.getByRole("button", { name: "轨迹" }).click();
  await expect(toggle.getByRole("button", { name: "轨迹" })).toHaveAttribute("aria-pressed", "true");

  const board = page.locator(".trajectory");
  await expect(board).toBeVisible();
  // The request is a boundary dot, not a row; its user row, the reply and one
  // row per tool call (with the result folded in) are on screen.
  await expect(board.locator(".trajectory-row[data-kind='request']")).toHaveCount(0);
  const requestDot = board.locator(".trajectory-request-dot").first();
  await expect(requestDot).toHaveAttribute("aria-label", /请求 1/);
  // The dot sits in the row's left gutter. It must not push the kind badge of
  // the row it marks away from the badges on the rows around it.
  const kindOffsets = await board.evaluate((element) => {
    const rows = [...element.querySelectorAll(".trajectory-row:not(.trajectory-sub-row)")];
    const start = rows.findIndex((row) => row.querySelector(".trajectory-request-dot") !== null);
    const x = (row: Element | undefined): number =>
      row?.querySelector(".trajectory-kind")?.getBoundingClientRect().x ?? -1;
    return start < 0 ? [] : [x(rows[start]), x(rows[start + 1])];
  });
  expect(kindOffsets).toHaveLength(2);
  expect(kindOffsets[0]).toBeCloseTo(kindOffsets[1]!, 0);
  await expect(board).toContainText("读取结构文件");
  await expect(board).toContainText("run_shell");
  // The reply's recorded usage fills the three token cells; a tool row shows dashes.
  const columns = board.locator(".trajectory-columns");
  await expect(columns).toContainText("输入");
  await expect(columns).toContainText("输出");
  await expect(columns).toContainText("思考");
  // The last column is a duration, never a clock: the reply is measured on the
  // request that produced it (08:00:00 → 08:00:03), the tool row on its own
  // call, and a row with no end shows a dash.
  await expect(columns.locator("span").last()).toHaveText("耗时");
  const replyRow = board.locator(".trajectory-row[data-kind='assistant']");
  await expect(replyRow.locator(".trajectory-tokens")).toHaveText(["104,857", "1,048,576", "180"]);
  await expect(replyRow.locator(".trajectory-time")).toHaveText("3.0 s");
  await expect(board.locator(".trajectory-row[data-kind='tool']").first().locator(".trajectory-time")).toHaveText("5.0 s");
  await expect(board.locator(".trajectory-row[data-kind='user'] .trajectory-time").first()).toHaveText("—");
  for (const cell of await board.locator(".trajectory-time").all()) {
    await expect(cell).not.toHaveText(/\d{1,2}:\d{2}:\d{2}/);
  }
  // The clock stays readable where the 88 px column cannot hold it.
  await expect(replyRow.locator(".trajectory-time")).toHaveAttribute("title", /\d{1,2}:\d{2}:\d{2}/);
  await expect(replyRow.locator(".trajectory-time")).toHaveAttribute("title", /等待首段输出 1\.0 s · 生成 2\.0 s/);
  // The inspector reads the same numbers from the same request row.
  await replyRow.click();
  const inspector = board.locator(".trajectory-inspector");
  await expect(inspector).toContainText("用时");
  await expect(inspector).toContainText("3.0 s");
  await inspector.getByRole("tab", { name: "计时" }).click();
  const timingValues = inspector.locator("dd");
  await expect(timingValues).toHaveText([/\d{1,2}:\d{2}:\d{2}/, /\d{1,2}:\d{2}:\d{2}/, "3.0 s", "1.0 s", "2.0 s"]);
  // A tool call carries no request usage, so its three cells stay empty.
  await expect(board.locator(".trajectory-row[data-kind='tool']").first().locator(".trajectory-tokens:not(.trajectory-tokens-empty)")).toHaveCount(0);
  await expect(board).toContainText("结构已读取，晶格为立方。");
  await expect(board).toContainText('run_shell {"command":"cat a.cif"}');
  await expect(board).toContainText("lattice");
  await expect(board.locator(".trajectory-row[data-kind='tool-result']")).toHaveCount(0);

  // The task tool row expands the sub-agent's own ledger; the tool result row
  // keeps the summary the task returned.
  const taskRow = board.locator(".trajectory-row").filter({ has: page.locator(".trajectory-expand") });
  await expect(taskRow.locator(".trajectory-expand")).toContainText("2 条");
  await taskRow.locator(".trajectory-expand").click();
  await expect(board.locator(".trajectory-subagent-title")).toContainText("核查结构");
  await expect(board).toContainText("检查结构");
  await taskRow.locator(".trajectory-expand").click();
  await expect(board.locator(".trajectory-subagent-title")).toHaveCount(0);

  await requestDot.click();
  await expect(inspector).toBeVisible();
  await inspector.getByRole("tab", { name: "原始 JSON" }).click();
  await expect(inspector).toContainText("你是科研助手。");

  // The system row carries the prompt and the tool catalog as tabs.
  await board.locator(".trajectory-row[data-kind='system']").click();
  await inspector.getByRole("tab", { name: "工具" }).click();
  await expect(inspector).toContainText("Run a shell command.");
  await inspector.getByRole("tab", { name: "系统提示词" }).click();
  await expect(inspector).toContainText("你是科研助手。");

  // A tool row opens its arguments, result and schema.
  await board.locator(".trajectory-row[data-kind='tool']").first().click();
  await inspector.getByRole("tab", { name: "参数" }).click();
  await expect(inspector).toContainText("command");
  await inspector.getByRole("tab", { name: "结果" }).click();
  await expect(inspector).toContainText("lattice");
  await inspector.getByRole("tab", { name: "Schema" }).click();
  await expect(inspector).toContainText("Run a shell command.");

  // The delegation row's inspector presents the sub-agent summary.
  await board.locator(".trajectory-row").filter({ has: page.locator(".trajectory-expand") }).click();
  await expect(inspector).toContainText("核查结构");
  await expect(inspector).toContainText("completed");
  await expect(inspector).toContainText("核对完成");

  // The overview strip draws the recorded records; a block selects its row.
  await expect(board.locator(".trajectory-timeline")).toBeVisible();
  await board.locator(".trajectory-timeline-block").first().click();
  await expect(inspector).toBeVisible();

  // A drag selects its range; a right click clears it. Blocks stay inside the
  // measured track.
  const track = board.locator(".trajectory-timeline-track").first();
  const trackBox = await track.boundingBox();
  if (trackBox === null) throw new Error("the timeline track has no box");
  const lastBlock = await board.locator(".trajectory-timeline-block").last().boundingBox();
  expect((lastBlock?.x ?? 0) + (lastBlock?.width ?? 0)).toBeLessThanOrEqual(trackBox.x + trackBox.width + 1);
  await page.mouse.move(trackBox.x + 2, trackBox.y + 6);
  await page.mouse.down();
  await page.mouse.move(trackBox.x + trackBox.width - 2, trackBox.y + 6, { steps: 4 });
  await page.mouse.up();
  const selection = board.locator(".trajectory-timeline-selection");
  await expect(selection).toHaveCount(1);
  const selectionBox = await selection.boundingBox();
  expect(Math.abs((selectionBox?.width ?? 0) - (trackBox.width - 4))).toBeLessThan(8);
  // A partial drag in equal-width mode highlights the covered blocks, not a
  // time span mapped onto an index layout.
  // Keep the drag inside the first point block: its recorded span is narrow
  // relative to the domain, which is where the time-mapped highlight collapsed
  // while the covered-block highlight fills the lane.
  await page.mouse.move(trackBox.x + trackBox.width * 0.1, trackBox.y + 6);
  await page.mouse.down();
  await page.mouse.move(trackBox.x + trackBox.width * 0.22, trackBox.y + 6, { steps: 4 });
  await page.mouse.up();
  await expect(selection).toHaveCount(1);
  const partialBox = await selection.boundingBox();
  expect(partialBox?.width ?? 0).toBeGreaterThan(trackBox.width * 0.1);
  await page.mouse.click(trackBox.x + 4, trackBox.y + 6, { button: "right" });
  await expect(selection).toHaveCount(0);

  // The toolbar folds every turn; a search re-opens the fold that hides its hit.
  const turns = board.getByRole("button", { name: "轮次", exact: true });
  await turns.click();
  await expect(board.locator(".trajectory-row[data-kind='assistant']")).toHaveCount(0);
  await expect(board).toContainText("第 1 轮");
  const search = board.getByRole("searchbox");
  await expect(search).toHaveAttribute("title", /搜索标题/);
  const unfocused = await search.boundingBox();
  await search.focus();
  await page.waitForTimeout(200);
  const focused = await search.boundingBox();
  expect(focused?.width ?? 0).toBeGreaterThan((unfocused?.width ?? 0) + 40);
  await search.fill("run_shell");
  await expect(search).toHaveAttribute("title", "run_shell");
  await expect(board.locator(".trajectory-row[data-kind='tool']")).toHaveCount(1);
  await expect(board.locator(".trajectory-row[data-kind='assistant']")).toHaveCount(0);
  // The fold those buttons control is suspended while a query is active.
  await expect(turns).toBeDisabled();
  await search.fill("");
  await expect(board.locator(".trajectory-row[data-kind='assistant']")).toHaveCount(0);
  await turns.click();
  await expect(board.locator(".trajectory-row[data-kind='assistant']")).toHaveCount(1);

  // The call fold hides calls and results but leaves the delegation row, whose
  // expand control belongs to the sub-agent rather than to the call.
  const calls = board.getByRole("button", { name: "调用", exact: true });
  await calls.click();
  await expect(board.locator(".trajectory-row[data-kind='tool']")).toHaveCount(1);
  await expect(board.locator(".trajectory-expand")).toHaveCount(1);
  await calls.click();
  await expect(board.locator(".trajectory-row[data-kind='tool']")).toHaveCount(2);

  // The first Esc closes the inspector; the second returns to the chat.
  await page.keyboard.press("Escape");
  await expect(inspector).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(board).toHaveCount(0);
  await expect(page.locator("#composer-textarea")).toBeVisible();
  await expect(toggle.getByRole("button", { name: "对话" })).toHaveAttribute("aria-pressed", "true");
});
test("a running session's board appends records without a refresh click", async ({ page }) => {
  const session = makeSessionWithTranscript({ title: "实时轨迹" });
  const fixture = trajectoryFixture(session.id);
  const landed = {
    id: "entry-live", agentId: `main:${session.id}`, kind: "tool", eventType: "tool.started",
    label: "write_file", timestamp: "2026-12-04T10:00:06.000Z", turn: 1, contextId: "context:one",
    preview: "write_file live.cif",
  };
  const mock = await installMockApi(page, {
    sessions: [session],
    // A run the mock reports as live. Holding its event stream is what keeps
    // the page in the running state the board reads.
    runsBySession: {
      [session.id]: [{ run: {
        id: "run-live", sessionId: session.id, status: "running", prompt: "运行一个任务",
        createdAt: "2026-12-04T10:00:00.000Z", queueOrder: 0,
      }, events: [] }],
    },
    hold: { method: "GET", path: /\/api\/sessions\/[^/]+\/runs\/[^/]+\/events$/ },
    trajectoryFramesBySession: {
      [session.id]: [fixture.index, { ...fixture.index, entries: [...fixture.index.entries, landed] }],
    },
  });
  await page.goto("/");
  await expect(page.locator("#composer-textarea")).toBeVisible();

  await page.locator(".view-toggle").getByRole("button", { name: "轨迹" }).click();
  const board = page.locator(".trajectory");
  await expect(board).toBeVisible();
  await expect(board).toContainText("run_shell");
  await expect(board).not.toContainText("write_file");

  // The board re-reads every four seconds while the Session runs; the next
  // frame carries the record the run wrote, and it appears without 刷新.
  await expect(board).toContainText("write_file", { timeout: 12_000 });
  mock.release();
});

test("a running board leaves a reader at the top where they are, and follows one at the bottom", async ({ page }) => {
  const session = makeSessionWithTranscript({ title: "滚动跟随" });
  const agentId = `main:${session.id}`;
  const row = (index: number) => ({
    id: `scroll-${index}`, agentId, kind: "tool", eventType: "tool.completed", label: `tool_${index}`,
    timestamp: new Date(Date.UTC(2026, 11, 4, 10, 0, 0) + index * 1000).toISOString(),
    turn: 1, contextId: "context:one", preview: `tool_${index} done`,
  });
  const frame = (count: number) => ({
    schemaVersion: 1, sessionId: session.id, capturedAt: "2026-12-04T11:30:00.000Z",
    agents: [{ id: agentId, label: "Main" }], warnings: [],
    entries: Array.from({ length: count }, (_, index) => row(index)),
  });
  const mock = await installMockApi(page, {
    sessions: [session],
    runsBySession: {
      [session.id]: [{ run: {
        id: "run-live", sessionId: session.id, status: "running", prompt: "p",
        createdAt: "2026-12-04T10:00:00.000Z", queueOrder: 0,
      }, events: [] }],
    },
    hold: { method: "GET", path: /\/api\/sessions\/[^/]+\/runs\/[^/]+\/events$/ },
    trajectoryFramesBySession: { [session.id]: [frame(60), frame(61), frame(62)] },
  });
  let reads = 0;
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.method() === "GET" && url.pathname === `/api/sessions/${session.id}/trajectory`) reads += 1;
  });
  await page.goto("/");
  await expect(page.locator("#composer-textarea")).toBeVisible();
  await page.locator(".view-toggle").getByRole("button", { name: "轨迹" }).click();
  const board = page.locator(".trajectory");
  await expect(board).toBeVisible();
  const list = board.locator(".trajectory-list");
  const scrollTop = () => list.evaluate((element) => element.scrollTop);
  // The ledger is taller than its viewport, so a position means something.
  expect(await list.evaluate((element) => element.scrollHeight > element.clientHeight + 100)).toBe(true);
  expect(await scrollTop()).toBe(0);

  // One tick lands; a reader who has not scrolled stays at the top.
  await expect.poll(() => reads, { timeout: 12_000 }).toBeGreaterThan(1);
  await page.waitForTimeout(300);
  expect(await scrollTop()).toBe(0);

  // Scrolling to the bottom opts in; the next tick carries the reader along.
  await list.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
    element.dispatchEvent(new Event("scroll"));
  });
  await expect.poll(() => reads, { timeout: 12_000 }).toBeGreaterThan(2);
  await page.waitForTimeout(300);
  expect(await list.evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight <= 4)).toBe(true);
  mock.release();
});

test("the board stays usable and aligned as the window narrows", async ({ page }) => {
  await installMockApi(page, { sessions: [makeSessionWithTranscript({ title: "窄屏轨迹" })] });
  await page.goto("/");
  await expect(page.locator("#composer-textarea")).toBeVisible();
  await page.locator(".view-toggle").getByRole("button", { name: "轨迹" }).click();
  const board = page.locator(".trajectory");
  await expect(board).toBeVisible();
  await expect(board.locator(".trajectory-row[data-kind='assistant']")).toBeVisible();

  for (const width of [1280, 1024, 900, 760, 700, 560]) {
    await page.setViewportSize({ width, height: 900 });
    await page.waitForTimeout(120);
    // Every toolbar button keeps one line and its content width.
    for (const button of await board.locator(".trajectory-actions button:visible").all()) {
      const box = await button.boundingBox();
      const scrollWidth = await button.evaluate((element) => element.scrollWidth);
      if (box === null) throw new Error(`a toolbar button has no box at ${width}`);
      expect(box.height, `button height at ${width}`).toBeLessThan(34);
      expect(box.width + 1, `button width at ${width}`).toBeGreaterThanOrEqual(scrollWidth);
    }
    // Rows never overlap, whatever the width.
    const rows = await board.locator(".trajectory-list .trajectory-row:visible").all();
    const boxes = [];
    for (const row of rows) {
      const box = await row.boundingBox();
      if (box !== null) boxes.push(box);
    }
    for (let index = 1; index < boxes.length; index += 1) {
      expect(boxes[index]!.y, `rows overlap at ${width}`).toBeGreaterThanOrEqual(boxes[index - 1]!.y + boxes[index - 1]!.height - 1);
    }
    // Long counts and request metadata stay inside their cells: the token and
    // meta cells clip, and every cell stays within the row.
    for (const row of rows) {
      const fit = await row.evaluate((element) => {
        const clipped = (selector: string): boolean => [...element.querySelectorAll(selector)].every((node) => {
          const style = getComputedStyle(node);
          return style.overflow === "hidden" && style.textOverflow === "ellipsis";
        });
        const rowBox = element.getBoundingClientRect();
        const within = [...element.children].every((child) => {
          const box = child.getBoundingClientRect();
          // A column hidden at this breakpoint has no box of its own.
          if (box.width === 0 && box.height === 0) return true;
          return box.left >= rowBox.left - 1 && box.right <= rowBox.right + 1;
        });
        return { clippedMeta: clipped(".trajectory-meta-text"), clippedTokens: clipped(".trajectory-tokens"), within };
      });
      expect(fit.within, `cell paints outside its row at ${width}`).toBe(true);
      expect(fit.clippedMeta, `request meta does not clip at ${width}`).toBe(true);
      expect(fit.clippedTokens, `token cells do not clip at ${width}`).toBe(true);
    }
    // The header and the rows share one column template: the event column
    // starts at the same x, and while the token columns are shown their header
    // and their cell do too.
    const header = board.locator(".trajectory-columns");
    const headerEvent = await header.locator("span").first().boundingBox();
    const row = board.locator(".trajectory-list .trajectory-row").first();
    const rowEvent = await row.locator(":scope > span").first().boundingBox();
    if (headerEvent === null || rowEvent === null) throw new Error(`no box at ${width}`);
    expect(Math.abs(headerEvent.x - rowEvent.x), `event column at ${width}`).toBeLessThan(2);
    if (width > 700) {
      const headerInput = await header.locator("span").nth(1).boundingBox();
      const tokenCell = await board.locator(".trajectory-row[data-kind='assistant'] .trajectory-tokens").first().boundingBox();
      if (headerInput === null || tokenCell === null) throw new Error(`no token box at ${width}`);
      expect(Math.abs(headerInput.x - tokenCell.x), `token column at ${width}`).toBeLessThan(2);
    }
  }
});

/**
 * E2E-META
 * Purpose: Assert the 时长 toggle switches the installed-style timeline between equal-width and recorded-duration layout while block selection, drag selection and the inspector stay consistent (G-M07-02).
 * Steps:
 *   1. Open a mocked Session trajectory and read the equal-width block layout.
 *   2. Press 时长 and verify the toggle state, title and recorded-duration block layout change.
 *   3. Click a block, drag-select on the track and right-click to clear, then toggle back to equal width with the selected row intact.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; model behavior is deterministic fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: fixture access token only
 * CostSideEffects: isolated browser state only
 */
test("E2E-M07-GAP-02 the 时长 toggle switches block layout and keeps selection and inspector usable", async ({ page }) => {
  test.setTimeout(90_000);
  await installMockApi(page, { sessions: [makeSessionWithTranscript({ title: "时长切换" })] });
  await page.goto("/");
  await expect(page.locator("#composer-textarea")).toBeVisible();
  await page.locator(".view-toggle").getByRole("button", { name: "轨迹" }).click();
  const board = page.locator(".trajectory");
  await expect(board).toBeVisible();
  const toggle = board.getByRole("button", { name: "时长", exact: true });
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(toggle).toHaveAttribute("title", "实际时长");
  const timeline = board.locator(".trajectory-timeline");
  await expect(timeline).toBeVisible();
  const blockStyles = () => timeline.locator(".trajectory-timeline-block").evaluateAll((nodes) => nodes.map((node) => ({
    key: node.getAttribute("data-row-key") ?? "",
    left: Number.parseFloat((node as HTMLElement).style.left),
    width: Number.parseFloat((node as HTMLElement).style.width),
  })));
  const equal = await blockStyles();
  expect(equal.length).toBeGreaterThan(1);
  const equalWidths = equal.map((block) => block.width);
  expect(Math.max(...equalWidths) - Math.min(...equalWidths), "equal-width layout gives blocks the same span").toBeLessThanOrEqual(1);

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(toggle).toHaveAttribute("title", "等宽");
  await expect.poll(async () => JSON.stringify(await blockStyles())).not.toBe(JSON.stringify(equal));
  const actual = await blockStyles();
  const actualWidths = actual.map((block) => block.width);
  expect(Math.max(...actualWidths) - Math.min(...actualWidths), "recorded durations produce different block spans").toBeGreaterThan(5);

  // A block click and drag selection still drive the same row and inspector.
  const firstBlock = timeline.locator(".trajectory-timeline-block").first();
  const firstKey = await firstBlock.getAttribute("data-row-key");
  expect(firstKey).toBeTruthy();
  await firstBlock.click();
  await expect(board.locator(`.trajectory-row[data-row-key="${firstKey}"]`)).toHaveAttribute("data-selected", "true");
  const inspector = board.locator(".trajectory-inspector");
  await expect(inspector).toBeVisible();
  const track = timeline.locator(".trajectory-timeline-track").first();
  const box = await track.boundingBox();
  if (box === null) throw new Error("the timeline track has no box");
  await page.mouse.move(box.x + 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.4, box.y + box.height / 2, { steps: 4 });
  await page.mouse.up();
  await expect(timeline.locator(".trajectory-timeline-selection")).toHaveCount(1);
  await timeline.locator(".trajectory-timeline-lanes").click({ button: "right", position: { x: 20, y: 10 } });
  await expect(timeline.locator(".trajectory-timeline-selection")).toHaveCount(0);

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(toggle).toHaveAttribute("title", "实际时长");
  expect(await blockStyles()).toEqual(equal);
  await expect(board.locator(`.trajectory-row[data-row-key="${firstKey}"]`)).toHaveAttribute("data-selected", "true");
  await expect(inspector).toBeVisible();
});

/**
 * E2E-META
 * Purpose: Assert switching Sessions while the trajectory board is open resets the board's query, fold, duration mode and timeline selection so they never leak onto the next Session (G-M07-06).
 * Steps:
 *   1. Open Session A's trajectory, collapse turns, search a tool, switch to recorded duration and drag a timeline selection.
 *   2. Switch to Session B and reopen its trajectory, verifying the view reset and Session B's own records show.
 *   3. Verify search, fold, duration toggle and selection are all back to their defaults and Session A's records are absent.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; model behavior is deterministic fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: fixture access token only
 * CostSideEffects: isolated browser state only
 */
test("E2E-M07-GAP-06 switching Sessions resets trajectory query, fold, duration mode and selection", async ({ page }) => {
  test.setTimeout(90_000);
  const A = "session-switch-a";
  const B = "session-switch-b";
  const TITLE_A = "切换甲";
  const TITLE_B = "切换乙";
  const frameWith = (sessionId: string, label: string) => {
    const fixture = trajectoryFixture(sessionId);
    const index = structuredClone(fixture.index);
    index.entries = index.entries.map((entry) => entry.id === "entry-1" ? { ...entry, preview: `${label} 会话回答` } : entry);
    return index;
  };
  await installMockApi(page, {
    sessions: [
      makeSessionWithTranscript({ id: A, title: TITLE_A }),
      makeSessionWithTranscript({ id: B, title: TITLE_B }),
    ],
    trajectoryFramesBySession: { [A]: [frameWith(A, "甲")], [B]: [frameWith(B, "乙")] },
  });
  await page.goto("/");
  await expect(page.locator("#composer-textarea")).toBeVisible();
  await page.locator(".side-session-name", { hasText: TITLE_A }).click();
  await expect(page.locator(".task-head-title")).toHaveText(TITLE_A);
  const toggle = page.locator(".view-toggle");
  await toggle.getByRole("button", { name: "轨迹" }).click();
  const board = page.locator(".trajectory");
  await expect(board).toBeVisible();
  await expect(board).toContainText("甲 会话回答");

  // Dirty every transient control on Session A.
  await board.getByRole("button", { name: "轮次", exact: true }).click();
  await expect(board.locator(".trajectory-row[data-kind='assistant']")).toHaveCount(0);
  await board.getByRole("searchbox").fill("run_shell");
  await expect(board.locator(".trajectory-row[data-kind='tool']")).toHaveCount(1);
  await board.getByRole("button", { name: "时长", exact: true }).click();
  await expect(board.getByRole("button", { name: "时长", exact: true })).toHaveAttribute("aria-pressed", "true");
  const track = board.locator(".trajectory-timeline-track").first();
  const box = await track.boundingBox();
  if (box === null) throw new Error("the timeline track has no box");
  await page.mouse.move(box.x + 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.4, box.y + box.height / 2, { steps: 4 });
  await page.mouse.up();
  await expect(board.locator(".trajectory-timeline-selection")).toHaveCount(1);
  await board.getByRole("searchbox").fill("run_shell");
  await expect(board.getByRole("searchbox")).toHaveValue("run_shell");
  await expect(board.locator(".trajectory-row[data-kind='tool']")).toHaveCount(1);

  // Switching Sessions returns to the conversation view and a fresh board.
  await page.locator(".side-session-name", { hasText: TITLE_B }).click();
  await expect(page.locator(".task-head-title")).toHaveText(TITLE_B);
  await expect(board).toHaveCount(0);
  await toggle.getByRole("button", { name: "轨迹" }).click();
  const next = page.locator(".trajectory");
  await expect(next).toBeVisible();
  await expect(next).toContainText("乙 会话回答");
  await expect(next).not.toContainText("甲 会话回答");
  await expect(next.getByRole("searchbox")).toHaveValue("");
  await expect(next.getByRole("button", { name: "时长", exact: true })).toHaveAttribute("aria-pressed", "false");
  await expect(next.getByRole("button", { name: "轮次", exact: true })).toHaveAttribute("aria-pressed", "false");
  await expect(next.locator(".trajectory-row[data-kind='assistant']")).toHaveCount(1);
  await expect(next.locator(".trajectory-timeline-selection")).toHaveCount(0);
});
