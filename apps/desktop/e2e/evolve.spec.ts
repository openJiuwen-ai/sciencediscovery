/**
 * E2E-META
 * Purpose: Exercise the Desktop evolve journey against the deterministic API fixture.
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
 * Program evolution as a desktop surface: the card at the foot of the
 * transcript that keeps a search reachable, the 任务 tab of the right column
 * that reads one, and the two ways in — the create dialog and the command
 * typed into the composer.
 *
 * The searches are started by the conversation, not by a form, so the mock
 * serves a run that already exists and lets the specs read it as a reader
 * would: open it, pick a candidate, see why it was rejected, stop it.
 */
import { expect, test, type Page } from "@playwright/test";

import {
  CREATED_AT,
  TOKEN,
  TOKEN_STORAGE_KEY,
  installMockApi,
  makeSession,
  makeSessionWithTranscript,
  type EvolveFixture,
  type Mock,
  type RecordedCall,
} from "./fixtures.js";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

/** One search that the user stopped after it had already produced a candidate,
 *  leaving another selected but never measured. The engine's own sentence is on
 *  both `error` and `reason`, exactly as `cancelled_text()` writes it. */
function stoppedBeforeEvaluation(): EvolveFixture {
  const fixture = liveRun();
  const reason = "not evaluated: cancelled by a user stop";
  fixture.events = [
    ...fixture.events,
    {
      codeHash: "sha256:b",
      depth: 1,
      error: reason,
      nodeIndex: 2,
      parentIndex: 0,
      score: null,
      type: "expanded",
      valid: false,
    },
    { accepted: false, category: "cancelled", nodeIndex: 2, reason, type: "merged" },
    {
      depth: 1,
      error: "Traceback (most recent call last): boom",
      nodeIndex: 3,
      parentIndex: 0,
      score: null,
      type: "expanded",
      valid: false,
    },
    {
      accepted: false,
      category: "candidate-failed",
      nodeIndex: 3,
      reason: "the candidate did not run",
      type: "merged",
    },
  ];
  fixture.run = {
    ...fixture.run,
    candidates: 4,
    lastSeq: fixture.events.length,
    status: "stopped",
    stopReason: "user",
  };
  return fixture;
}

/** Open the Session's search and its 任务 tab, the way a reader does. A
 *  reload can restore the Session itself, so only click the sidebar row when it
 *  is offered. */
async function openStoppedSearch(page: Page): Promise<void> {
  await page.goto("/");
  const session = page.locator(".side-session-name", { hasText: "晶体结构分析" });
  if (await session.count() > 0) await session.click();
  await expect(page.locator(".evolve-run-card")).toBeVisible();
  await page.locator(".evolve-run-open").first().click();
  await expect(page.locator("#evolve-panel-title")).toHaveText("让压缩比更高");
  await expect(page.locator(".evolve-node-row")).toHaveCount(4);
}

/** One live search that has produced one accepted candidate. */
function liveRun(): EvolveFixture {
  return {
    events: [
      { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
      { baselineScore: 0.41, codeHash: "sha256:root", nodeIndex: 0, type: "seeded" },
      // PUCT names the parent it expands in `selected`; the child appears only
      // in `expanded`, already scored.
      { ancestorVisits: [{ nodeIndex: 0, visits: 1 }], nodeIndex: 0, type: "selected" },
      {
        changeSummary: "缓存 fit 的结果",
        codeHash: "sha256:a",
        depth: 1,
        nodeIndex: 1,
        parentIndex: 0,
        score: 0.58,
        valid: true,
        type: "expanded",
      },
      { gateScore: 0.61, nodeIndex: 1, rolloutScore: 0.58, type: "evaluated" },
      { accepted: true, nodeIndex: 1, type: "merged" },
    ],
    run: {
      algorithm: "puct",
      candidates: 2,
      costCents: 12,
      createdAt: CREATED_AT,
      goal: {
        algorithm: "puct",
        budget: {
          candidateTimeoutSeconds: 120,
          expansions: 20,
          maxCostCents: 200,
          maxSeconds: 900,
          maxTokens: 100_000,
          workers: 1,
        },
        scorecard: { hash: "sha256:card" },
        statement: "让压缩比更高",
      },
      id: "evolve-1",
      lastSeq: 6,
      sessionId: "session-1",
      startedAt: CREATED_AT,
      status: "running",
      tokens: 5_000,
    },
  };
}

/** 会话设置's first row is the way into a search: the header no longer
 *  carries an evolve capsule of its own. The dialog it opens collects the
 *  task, so a test that has one to give fills it there. */
async function startDesign(page: Page, options: { unisolated?: boolean } = {}): Promise<void> {
  const dialog = page.getByRole("dialog", { name: "新建程序演进实验" });
  await dialog.getByRole("button", { name: "填入输入框" }).click();
  // On a host with no sandbox the command leaves only after the consent is
  // answered, and that answer is a second surface over the same dialog.
  if (options.unisolated) {
    await page.getByRole("alertdialog").getByRole("button", { name: "仍然继续" }).click();
  }
  await expect(dialog).toBeHidden();
  // The dialog places the command in the composer; sending is the user's.
  await page.getByRole("button", { name: "发送", exact: true }).click();
}

async function openEvolve(page: Page): Promise<void> {
  // Boot replaces the welcome composer when the saved conversation opens.
  await expect(page.locator("main .message.assistant")).toContainText("晶格常数是 5.43 Å。");
  const composer = page.locator("main .composer:not(.is-landing)");
  const settings = composer.getByRole("button", { name: "会话设置", exact: true });
  await settings.click();
  await expect(settings).toHaveAttribute("aria-expanded", "true");
  await composer.getByRole("button", { name: "程序演进实验", exact: true }).click();
}

test("a search stays reachable after its turn and opens in the task tab", { tag: "@ui-st" }, async ({ page }) => {
  const mock = await installMockApi(page, {
    evolveRunsBySession: { "session-1": [liveRun()] },
    evolveSources: {
      "sha256:a": "def fit(x):\n    cache = {}\n    return x\n",
      "sha256:root": "def fit(x):\n    return x\n",
    },
    // The card is the last block of the answer that started the search, so the
    // session has to have one: a conversation with no transcript shows the
    // landing view instead.
    sessions: [makeSession({
      messages: [
        { content: "让压缩比更高", createdAt: CREATED_AT, id: "message-user", role: "user" },
        {
          content: "评分装置能明确区分好坏候选，搜索已在后台启动。",
          createdAt: CREATED_AT,
          id: "message-assistant",
          role: "assistant",
        },
      ],
    })],
  });
  await page.goto("/");

  // The card lives in the transcript, so the search is reached the way its
  // answer is: by opening the session it belongs to.
  await page.locator(".side-session-name", { hasText: "晶体结构分析" }).click();
  await expect(page.locator(".evolve-run-card")).toBeVisible();
  await expect(page.locator(".evolve-run-title")).toHaveText("让压缩比更高");
  // The opening target says what pressing it does: the task panel, not an
  // inline expand. The hint is a span inside that button.
  await expect(page.locator(".evolve-run-panel-hint")).toBeVisible();
  await expect(page.locator(".evolve-run-panel-hint")).toHaveText("打开任务面板");
  await expect(page.locator(".evolve-run-open").first()).toHaveAttribute(
    "title",
    /打开任务面板/,
  );
  await page.locator(".evolve-run-open").first().click();

  // The detail is a mode of the right column, not a dialog over the page: the
  // conversation stays readable while the search is watched.
  const panel = page.locator(".workspace-panel");
  await expect(panel).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(panel.getByRole("tab", { name: "任务" })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#evolve-panel-title")).toHaveText("让压缩比更高");
  await expect(page.locator(".evolve-overview-value").first()).toContainText("0.6100");
  await expect(page.locator(".evolve-chart-line")).toBeVisible();
  await expect(page.locator(".evolve-node-row")).toHaveCount(2);
  // The title row carries the stop control and the full-screen toggle, and no
  // close button: leaving the task is a tab change or the column's own
  // collapse.
  await expect(page.locator(".evolve-task-head").getByRole("button")).toHaveCount(2);

  await page.locator(".evolve-node-row").filter({ hasText: "Node #1" }).click();
  await expect(page.locator(".evolve-drawer")).toContainText("缓存 fit 的结果");
  await expect(page.locator(".evolve-diff-row.is-added")).toContainText("cache");
  // The drawer sits over the column, as the handoff draws it, so it is closed
  // before the title row is used again.
  await page.locator(".evolve-drawer-close").first().click();
  await expect(page.locator(".evolve-drawer")).toHaveCount(0);

  // A node opens the same detail wherever it is drawn: the tree and the chart
  // name the same candidate as the list does, and pressing one is not a pan.
  await page.locator(".evolve-tree-node").filter({ hasText: "#1" }).click();
  await expect(page.locator(".evolve-drawer")).toContainText("缓存 fit 的结果");
  await page.locator(".evolve-drawer-close").first().click();

  await page.locator(".evolve-chart-hit[aria-label^='#1']").click();
  await expect(page.locator(".evolve-drawer")).toContainText("缓存 fit 的结果");
  await page.locator(".evolve-drawer-close").first().click();

  await page.locator(".evolve-task-stop").click();
  // The stop is a request, not a status: the control turns busy at once and
  // stays that way until the record settles, saying what is still winding
  // down instead of returning to 停止 while the run is still live.
  await expect(page.locator(".evolve-task-stop")).toHaveText("正在停止…");
  await expect(page.locator(".evolve-task-stop")).toBeDisabled();
  await expect(page.locator(".evolve-stop-bar")).toContainText(
    "正在结束进行中的候选",
  );
  expect(
    mock.calls.some(
      (call) => call.method === "POST" && call.path === "/api/evolve/runs/evolve-1/stop",
    ),
  ).toBe(true);

  // Switching back to the artifacts is how the detail is left; Escape is not
  // a way out of a column.
  await panel.getByRole("tab", { name: "产物" }).click();
  await expect(page.locator(".evolve-detail")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(panel).toBeVisible();
  // The card remains in the transcript: leaving the task is not stopping the
  // search.
  await expect(page.locator(".evolve-run-card")).toBeVisible();
});

test("a stopped candidate reads as not evaluated in the drawer, the tree and the list", async ({ page }, testInfo) => {
  await installMockApi(page, {
    evolveRunsBySession: { "session-1": [stoppedBeforeEvaluation()] },
    evolveSources: {
      "sha256:a": "def fit(x):\n    cache = {}\n    return x\n",
      "sha256:b": "def fit(x):\n    return x * x\n",
      "sha256:root": "def fit(x):\n    return x\n",
    },
    sessions: [makeSession({
      messages: [
        { content: "让压缩比更高", createdAt: CREATED_AT, id: "message-user", role: "user" },
        {
          content: "评分装置能明确区分好坏候选，搜索已在后台启动。",
          createdAt: CREATED_AT,
          id: "message-assistant",
          role: "assistant",
        },
      ],
    })],
  });

  await openStoppedSearch(page);
  await page.locator(".evolve-tree-layout").screenshot({ path: testInfo.outputPath("1611-cancelled-tree-zh.png") });

  // The tree and the list must not borrow the failure colour for a candidate
  // the search never measured.
  await expect(page.locator(".evolve-node-row.is-cancelled")).toHaveCount(1);
  await expect(page.locator(".evolve-node-row.is-failed")).toHaveCount(1);
  await expect(page.locator(".evolve-tree-node.is-cancelled")).toHaveCount(1);
  await expect(page.locator(".evolve-tree-node.is-failed")).toHaveCount(1);

  await page.locator(".evolve-node-row").filter({ hasText: "Node #2" }).click();
  const drawer = page.locator(".evolve-drawer");
  await expect(drawer).toBeVisible();
  await drawer.screenshot({ path: testInfo.outputPath("1611-cancelled-drawer-zh.png") });

  // 未评估（被停止） is the product's explanation; the engine's sentence is
  // reachable only behind 原始信息, and the failure section is not shown at all.
  await expect(drawer.locator(".evolve-drawer-note")).toHaveText("未评估（被停止）");
  await expect(drawer.locator(".evolve-drawer-error.is-not-evaluated h3")).toHaveText("未评估");
  await expect(drawer.locator(".evolve-drawer-error.is-not-evaluated")).toContainText("还没有参与评估");
  await expect(drawer.getByRole("heading", { name: "失败原因", exact: true })).toHaveCount(0);
  await expect(drawer.getByRole("heading", { name: "评估失败", exact: true })).toHaveCount(0);
  const raw = drawer.locator("details.evolve-drawer-raw");
  await expect(raw).not.toHaveAttribute("open", "");
  await expect(raw.locator("summary")).toHaveText("原始信息");
  await raw.locator("summary").click();
  await expect(raw.locator("pre")).toHaveText("not evaluated: cancelled by a user stop");

  // A real failure keeps the failure section and its message.
  await page.locator(".evolve-drawer-close").first().click();
  await page.locator(".evolve-node-row").filter({ hasText: "Node #3" }).click();
  await expect(drawer.getByRole("heading", { name: "评估失败", exact: true })).toBeVisible();
  await expect(drawer).toContainText("Traceback (most recent call last): boom");
  await page.locator(".evolve-drawer-close").first().click();

  // The English dictionary carries the same state, not the raw sentence.
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    ["sciencediscovery-desktop:locale", "en"] as const,
  );
  await page.reload();
  await openStoppedSearch(page);
  await page.locator(".evolve-node-row").filter({ hasText: "Node #2" }).click();
  await expect(drawer.locator(".evolve-drawer-note")).toHaveText("Not evaluated (search stopped)");
  await expect(drawer.locator(".evolve-drawer-error.is-not-evaluated h3")).toHaveText("Not evaluated");
  await expect(drawer.getByRole("heading", { name: "Failure", exact: true })).toHaveCount(0);
  await drawer.screenshot({ path: testInfo.outputPath("1611-cancelled-drawer-en.png") });
});

test("a long goal reads back in full, and full screen leaves it where it was", async ({ page }) => {
  const goal = "写一对标准库 Python 函数 pack(text: str) -> bytes 与 unpack(blob: bytes) -> str，两者都必须无损往返，并拒绝损坏的输入";
  const fixture = liveRun();
  fixture.run.goal.statement = goal;
  await installMockApi(page, {
    evolveRunsBySession: { "session-1": [fixture] },
    sessions: [makeSession({
      messages: [
        { content: "让压缩比更高", createdAt: CREATED_AT, id: "message-user", role: "user" },
        {
          content: "评分装置能明确区分好坏候选，搜索已在后台启动。",
          createdAt: CREATED_AT,
          id: "message-assistant",
          role: "assistant",
        },
      ],
    })],
  });
  await page.goto("/");
  await page.locator(".side-session-name", { hasText: "晶体结构分析" }).click();
  await page.locator(".evolve-run-card").first().click();

  // The eyebrow names the surface; the title is the one-line reading and says
  // that it is one by ending in an ellipsis.
  await expect(page.locator(".evolve-task-eyebrow")).toHaveText("程序演进");
  await expect(page.locator("#evolve-panel-title")).toHaveText(/…$/);
  const fullGoal = page.locator(".evolve-task-goal p");
  await expect(fullGoal).toBeHidden();
  await page.locator(".evolve-task-goal summary").click();
  await expect(fullGoal).toHaveText(goal);

  // The toggle is a real button, so it works from the keyboard: focus it and
  // press Enter, then leave the same way a keyboard user would.
  const toggle = page.getByRole("button", { name: "全屏", exact: true });
  await toggle.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "退出全屏", exact: true })).toBeFocused();

  const detail = page.locator(".evolve-detail");
  await expect(detail).toHaveClass(/is-fullscreen/);
  const box = await detail.boundingBox();
  const viewport = page.viewportSize();
  expect(box).not.toBeNull();
  expect(viewport).not.toBeNull();
  if (box === null || viewport === null) throw new Error("the full-screen sheet and the viewport were not measured");
  expect([Math.round(box.x), Math.round(box.y)]).toEqual([0, 0]);
  expect([Math.round(box.width), Math.round(box.height)]).toEqual([viewport.width, viewport.height]);
  // The whole reading came with it, not a blank sheet with a header.
  await expect(page.locator(".evolve-overview")).toBeVisible();
  await expect(page.locator(".evolve-chart-line")).toBeVisible();

  // Narrowing the window after entering the mode must not hide the sheet with
  // the column the shell would otherwise hide: the task still fills the window
  // and both header controls stay reachable.
  await page.setViewportSize({ width: 720, height: 700 });
  await expect(detail).toHaveClass(/is-fullscreen/);
  await expect(page.getByRole("button", { name: "退出全屏", exact: true })).toBeVisible();
  await expect(page.locator(".evolve-task-stop")).toBeVisible();
  const narrowed = await detail.boundingBox();
  expect(narrowed).not.toBeNull();
  if (narrowed === null) throw new Error("the narrowed full-screen sheet was not measured");
  expect([Math.round(narrowed.x), Math.round(narrowed.y)]).toEqual([0, 0]);
  expect([Math.round(narrowed.width), Math.round(narrowed.height)]).toEqual([720, 700]);
  await page.setViewportSize({ width: viewport.width, height: viewport.height });

  await page.keyboard.press("Escape");
  await expect(detail).not.toHaveClass(/is-fullscreen/);
  await expect(page.getByRole("button", { name: "全屏", exact: true })).toBeFocused();
  // Leaving the mode does not reset the panel: the goal is still open, the run
  // still live and the stop control still there.
  await expect(fullGoal).toHaveText(goal);
  await expect(page.locator(".evolve-overview")).toBeVisible();
  await expect(page.locator(".evolve-task-stop")).toBeVisible();
});

test("a search started in this window opens its task tab by itself", async ({ page }) => {
  await installMockApi(page, { sessions: [makeSessionWithTranscript()] });
  // The run appears only once this window has sent the command, which is the
  // case the auto-open is for: a run already on record must not steal the
  // column when its Session is merely opened.
  let started = false;
  const fixture = liveRun();
  await page.route(
    (url) => url.pathname === "/api/evolve/runs",
    async (route) => {
      const sessionId = new URL(route.request().url()).searchParams.get("sessionId");
      const now = new Date().toISOString();
      const runs = started && sessionId === "session-1"
        ? [{ ...fixture.run, createdAt: now, startedAt: now }]
        : [];
      await route.fulfill({
        body: JSON.stringify(runs),
        contentType: "application/json",
        status: 200,
      });
    },
  );
  await page.goto("/");
  await page.waitForLoadState("networkidle");

  started = true;
  await page.locator("#composer-textarea").fill("/evolve-design 让压缩比更高");
  await page.locator("#composer-textarea").press("Enter");
  await startDesign(page);

  await expect(page.locator(".evolve-detail")).toBeVisible({ timeout: 10_000 });
  await expect(
    page.locator(".workspace-panel").getByRole("tab", { name: "任务" }),
  ).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#evolve-panel-title")).toHaveText("让压缩比更高");
});

/** The same search after it stopped spending: still in the Session's list, no
 *  longer holding it. */
function finishedRun(): EvolveFixture {
  const fixture = liveRun();
  return { ...fixture, run: { ...fixture.run, status: "succeeded" } };
}

test("the settings row starts a new design when the session's search has finished", async ({ page }) => {
  await installMockApi(page, {
    evolveRunsBySession: { "session-1": [finishedRun()] },
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");

  // The settings row is the create dialog's entry, not a shortcut into the
  // newest run: a finished search must not hide the way to design another.
  await openEvolve(page);

  const dialog = page.getByRole("dialog", { name: "新建程序演进实验" });
  await expect(dialog).toBeVisible();
  await expect(page.locator(".evolve-create-blocked")).toHaveCount(0);
  // Usable, not merely visible: the task is accepted and the form can send.
  await dialog.getByLabel("任务描述").fill("让压缩比更高");
  await expect(dialog.getByRole("button", { name: "填入输入框" })).toBeEnabled();
  await expect(page.locator(".evolve-detail")).toHaveCount(0);
});

test("the settings row still opens the create dialog while a search runs, and says why it cannot start", async ({ page }) => {
  await installMockApi(page, {
    evolveRunsBySession: { "session-1": [liveRun()] },
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");

  // The server starts one search per session, so a live one blocks the form
  // rather than hiding it: the user still reaches the same dialog, and the
  // reason names the card that leads back to the search that holds the turn.
  await openEvolve(page);

  const dialog = page.getByRole("dialog", { name: "新建程序演进实验" });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator(".evolve-create-blocked")).toHaveText(
    "本会话已有正在运行的实验。请在对话中的卡片里打开它，或等它结束后再开始新的实验。",
  );
  await dialog.getByLabel("任务描述").fill("让压缩比更高");
  await expect(dialog.getByRole("button", { name: "填入输入框" })).toBeDisabled();
  // The form stays live while it cannot start: switching the algorithm and the
  // checkpoint pace keeps the choices, and the reason keeps naming the search.
  await dialog.getByRole("radio", { name: /OpenEvolve/ }).click();
  await dialog.getByRole("switch", { name: /检查点需要人工确认/ }).uncheck();
  await expect(dialog.getByRole("radio", { name: /OpenEvolve/ })).toBeChecked();
  await expect(dialog.getByRole("switch", { name: /检查点需要人工确认/ })).not.toBeChecked();
  await expect(dialog.locator(".evolve-create-blocked")).toHaveText(
    "本会话已有正在运行的实验。请在对话中的卡片里打开它，或等它结束后再开始新的实验。",
  );
  await expect(dialog.getByRole("button", { name: "填入输入框" })).toBeDisabled();
});

test("the create dialog collects the task and hands the whole command to the composer", async ({ page }) => {
  const mock = await installMockApi(page, { sessions: [makeSessionWithTranscript()] });
  await page.goto("/");

  await openEvolve(page);
  const dialog = page.getByRole("dialog", { name: "新建程序演进实验" });
  await expect(dialog).toBeVisible();
  // The panel scales in; a box measured mid-animation is fractionally smaller,
  // which would read as the card moving the form later.
  await dialog.evaluate((node) =>
    Promise.all(
      node.getAnimations({ subtree: true }).map((animation) => animation.finished.catch(() => undefined)),
    ));
  // One form, not two dialogs in a row: the task, the search and the pace are
  // answered here before the composer sees anything.
  await expect(dialog.getByLabel("任务描述")).toBeVisible();
  // A chip raises the illustrated card over the form; the task stays exactly
  // where it was, so reading a description never moves the field being typed.
  const taskBefore = await dialog.getByLabel("任务描述").boundingBox();
  await dialog.getByRole("radio", { name: /PUCT/ }).hover();
  const algorithmCard = dialog.locator(".evolve-algorithm-detail.is-open");
  await expect(algorithmCard).toContainText("基于PUCT策略");
  expect(await dialog.getByLabel("任务描述").boundingBox()).toEqual(taskBefore);
  await page.mouse.move(0, 0);
  await expect(dialog.locator(".evolve-algorithm-detail.is-open")).toHaveCount(0);
  await expect(dialog.getByRole("switch", { name: "自定义演进参数" })).not.toBeChecked();
  // Nothing to design yet: the task is required.
  await expect(dialog.getByRole("button", { name: "填入输入框" })).toBeDisabled();
  await dialog.getByLabel("任务描述").fill("让压缩比更高，且完全无损");

  const pause = dialog.getByRole("switch", { name: /检查点需要人工确认/ });
  await expect(pause).toBeChecked();
  await pause.uncheck();
  await dialog.getByRole("radio", { name: /OpenEvolve/ }).click();
  await expect(dialog.getByLabel("上传 JSON")).toBeHidden();
  await dialog.getByRole("switch", { name: "自定义演进参数" }).check();
  await expect(dialog.getByRole("button", { name: "填入输入框" })).toBeDisabled();
  await dialog.getByLabel("上传 JSON").setInputFiles({
    name: "compression.json",
    mimeType: "application/json",
    buffer: Buffer.from('{"window":8,"capacity":32}'),
  });
  // A structured starting point with no field selected is still nothing to
  // search over: the start stays disabled until at least one field is picked.
  await expect(dialog.getByRole("button", { name: "填入输入框" })).toBeDisabled();
  await dialog.getByRole("checkbox", { name: "参与搜索 window" }).check();
  expect(posts(mock)).toHaveLength(0);

  await dialog.getByRole("button", { name: "填入输入框" }).click();

  // The command is placed in the composer as a token with the task after it,
  // and nothing is sent yet: the composer keeps the last word.
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.locator(".composer-command")).toHaveText("/evolve-design --algorithm openevolve --no-confirm");
  await expect(page.locator("#composer-textarea")).toHaveValue("让压缩比更高，且完全无损");
  expect(posts(mock)).toHaveLength(0);

  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect.poll(() =>
    mock.calls.some(
      (call) =>
        call.method === "POST" &&
        call.path === "/api/sessions/session-1/messages" &&
        call.body?.includes("/evolve-design --algorithm openevolve --no-confirm 让压缩比更高，且完全无损") === true
        && call.body?.includes("evolve-input") === true
        && call.body?.includes("window") === true,
    ),
  ).toBe(true);
  // The token belonged to that message, not to the composer.
  await expect(page.locator(".composer-command")).toHaveCount(0);
});

test("a short window scrolls the fields and keeps the start reachable", async ({ page }) => {
  await installMockApi(page, { sessions: [makeSessionWithTranscript()] });
  await page.setViewportSize({ width: 1280, height: 560 });
  await page.goto("/");

  await openEvolve(page);
  const dialog = page.getByRole("dialog", { name: "新建程序演进实验" });
  await dialog.getByLabel("任务描述").fill("让压缩比更高");

  // The fields are taller than the window; the actions are not part of them,
  // so the one button the form exists for never sits below the fold.
  const scroll = dialog.locator(".evolve-create-scroll");
  expect(await scroll.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
  const start = await dialog.getByRole("button", { name: "填入输入框" }).boundingBox();
  expect(start).not.toBeNull();
  expect(start!.y + start!.height).toBeLessThanOrEqual(560);

  // Switching the parameter panel on is a request to edit parameters, so the
  // panel comes into view instead of opening under the fold.
  await dialog.getByRole("switch", { name: "自定义演进参数" }).check();
  await expect(dialog.locator(".evolve-json-budget")).toBeInViewport();
  await expect(dialog.getByRole("button", { name: /添加参数/ })).toBeInViewport();
});

test("the create dialog can send a design that does not pause at checkpoints", async ({ page }) => {
  const mock = await installMockApi(page, { sessions: [makeSessionWithTranscript()] });
  await page.goto("/");

  await openEvolve(page);
  const dialog = page.getByRole("dialog");

  // Pausing is the default, so a user who never touches the switch keeps the
  // pace every run had before it existed.
  const pause = dialog.getByRole("switch", { name: /检查点需要人工确认/ });
  await expect(pause).toBeChecked();
  await pause.click();
  await expect(pause).not.toBeChecked();

  await dialog.getByLabel("任务描述").fill("让压缩比更高，并且要快");
  await dialog.getByRole("button", { name: "填入输入框" }).click();
  await expect(page.locator(".composer-command")).toHaveText("/evolve-design --algorithm puct --no-confirm");
  await expect(page.locator("#composer-textarea")).toHaveValue("让压缩比更高，并且要快");
  // The token survives being completed, and it is joined to the sentence on
  // the way out — the pace the switch chose is still the command's flag.
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect.poll(() =>
    mock.calls.some(
      (call) =>
        call.method === "POST" &&
        call.path === "/api/sessions/session-1/messages" &&
        call.body?.includes("/evolve-design --algorithm puct --no-confirm 让压缩比更高，并且要快") === true,
    ),
  ).toBe(true);
});

test("a host with no sandbox asks for the no-isolation confirmation before sending", async ({ page }) => {
  const mock = await installMockApi(page, {
    // What a Windows installation reports: no bubblewrap, no Seatbelt.
    evolveStatus: { canInitialize: true, sandbox: "direct", state: "ready" },
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");

  await openEvolve(page);
  const dialog = page.getByRole("dialog");
  // The risk is stated before anything is chosen, not hidden behind a switch.
  await expect(dialog.getByRole("note")).toContainText("没有沙箱的情况下运行候选代码");

  await dialog.getByLabel("任务描述").fill("让压缩比更高");
  // Starting asks first, and a dismissed alert sends nothing.
  await dialog.getByRole("button", { name: "填入输入框" }).click();
  const alert = page.getByRole("alertdialog");
  await expect(alert).toBeVisible();
  await expect(alert).toContainText("没有沙箱、没有CPU/内存限制");
  await alert.getByRole("button", { name: "取消", exact: true }).click();
  await expect(alert).toBeHidden();
  await expect(dialog).toBeVisible();
  expect(posts(mock)).toHaveLength(0);

  // The no-isolation warning is asked once, and the checkpoint pace chosen
  // beside it rides along as its own flag rather than being asked again.
  await dialog.getByRole("switch", { name: /检查点需要人工确认/ }).uncheck();
  await dialog.getByRole("button", { name: "填入输入框" }).click();
  await expect(page.getByRole("alertdialog")).toHaveCount(1, "one confirmation, not one per flag");
  await page.getByRole("alertdialog").getByRole("button", { name: "仍然继续" }).click();
  // The answer became the command's flag, and the token carries it into the
  // message the user finally sends.
  await expect(page.locator(".composer-command")).toHaveText(
    "/evolve-design --algorithm puct --no-confirm --allow-direct",
  );
  await expect(page.locator("#composer-textarea")).toHaveValue("让压缩比更高");
  expect(posts(mock)).toHaveLength(0);

  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect.poll(() =>
    mock.calls.some(
      (call) =>
        call.method === "POST" &&
        call.path === "/api/sessions/session-1/messages" &&
        call.body?.includes("/evolve-design --algorithm puct --no-confirm --allow-direct 让压缩比更高") === true,
    ),
  ).toBe(true);
});

test("a typed design command on a host with no sandbox detours through the confirmation", async ({ page }) => {
  const mock = await installMockApi(page, {
    evolveStatus: { canInitialize: true, sandbox: "direct", state: "ready" },
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");

  // The dialog is the only place this installation can collect the consent,
  // so a command typed straight into the composer does not skip it — the goal
  // is carried over rather than sent to an agent that would design a run the
  // server then refuses.
  // The landing page is remounted when the boot finishes opening the session,
  // which clears a draft typed before that; wait for the read that names the
  // Session, not only for the network to go quiet — the resume is what changes
  // the composer's key.
  await page.waitForLoadState("networkidle");
  await expect(page.locator(".task-head-title")).toHaveText("晶体结构分析");
  await page.locator("#composer-textarea").fill("/evolve-design --algorithm openevolve 让压缩比更高");
  await page.locator("#composer-textarea").press("Enter");

  const dialog = page.getByRole("dialog", { name: "新建程序演进实验" });
  await expect(dialog).toBeVisible();
  // The sentence is not asked for a second time: it was carried into the task
  // field, and it travels back to the composer with the token.
  await expect(dialog.getByLabel("任务描述")).toHaveValue("让压缩比更高");
  // The search the command named is selected, not the dialog's own default.
  await expect(dialog.getByRole("radio", { name: /OpenEvolve/ })).toHaveAttribute("aria-checked", "true");
  await expect(dialog.getByRole("note")).toContainText("没有沙箱的情况下运行候选代码");
  expect(posts(mock)).toHaveLength(0);

  await dialog.getByRole("button", { name: "填入输入框" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "仍然继续" }).click();
  await expect(page.locator(".composer-command")).toHaveText(
    "/evolve-design --algorithm openevolve --allow-direct",
  );
  await expect(page.locator("#composer-textarea")).toHaveValue("让压缩比更高");
  expect(posts(mock)).toHaveLength(0);

  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect.poll(() =>
    mock.calls.some(
      (call) =>
        call.method === "POST" &&
        call.path === "/api/sessions/session-1/messages" &&
        call.body?.includes("/evolve-design --algorithm openevolve --allow-direct 让压缩比更高") === true,
    ),
  ).toBe(true);
});

test("a pasted --allow-direct does not answer the warning in the user's place", async ({ page }) => {
  const mock = await installMockApi(page, {
    evolveStatus: { canInitialize: true, sandbox: "direct", state: "ready" },
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");

  // A pasted flag is a word typed without the warning on screen. The dialog
  // still asks, and the flag leaves only after the answer is given here.
  await page.waitForLoadState("networkidle");
  await page.locator("#composer-textarea").fill("/evolve-design --allow-direct 让压缩比更高");
  await page.locator("#composer-textarea").press("Enter");

  const dialog = page.getByRole("dialog", { name: "新建程序演进实验" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("任务描述")).toHaveValue("让压缩比更高");
  expect(posts(mock)).toHaveLength(0);

  await dialog.getByRole("button", { name: "填入输入框" }).click();
  await expect(page.getByRole("alertdialog")).toBeVisible();
  expect(posts(mock)).toHaveLength(0);

  await page.getByRole("alertdialog").getByRole("button", { name: "仍然继续" }).click();
  await expect(page.locator(".composer-command")).toHaveText("/evolve-design --algorithm puct --allow-direct");
  await expect(page.locator("#composer-textarea")).toHaveValue("让压缩比更高");
  expect(posts(mock)).toHaveLength(0);
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect.poll(() =>
    mock.calls.some(
      (call) =>
        call.method === "POST" &&
        call.path === "/api/sessions/session-1/messages" &&
        call.body?.includes("/evolve-design --algorithm puct --allow-direct 让压缩比更高") === true,
    ),
  ).toBe(true);
});

test("picking the evolve skill from the slash palette opens the setup dialog", async ({ page }) => {
  const mock = await installMockApi(page, {
    sessions: [makeSessionWithTranscript()],
    skills: [
      {
        currentRevision: 1,
        declaredVersion: "1.3.0",
        description: "设计评分卡并启动一次程序演进",
        diagnostics: [],
        hash: "hash-evolve",
        id: "evolve-design",
        name: "程序演进设计",
        readOnly: true,
        resourceSummary: { bytes: 2, files: 1, kinds: {} },
        source: "built-in",
      },
    ],
  });
  await page.goto("/");

  // The landing page is remounted when the boot finishes opening the session,
  // which clears a draft typed before that; wait for the reads to settle.
  await page.waitForLoadState("networkidle");
  await page.locator("#composer-textarea").fill("/evolve");
  const row = page.locator(".composer-skills .expert-row").first();
  await expect(row).toContainText("程序演进设计");
  await row.click();

  // The pick opens the dialog that collects the command's two flags: which
  // search, and whether it pauses at checkpoints.
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("新建程序演进实验");
  await expect(dialog.getByRole("radiogroup", { name: "选择搜索算法" })).toBeVisible();
  await expect(dialog.getByRole("radio", { name: /PUCT算法/ })).toHaveAttribute("aria-checked", "true");
  await expect(dialog.getByRole("switch", { name: /检查点需要人工确认/ })).toBeChecked();
  // The command was not merely written into the draft: the composer is empty
  // and the slash was never sent. The pick carries no task with it, so the
  // dialog asks for one before it can hand anything back.
  await expect(page.locator("#composer-textarea")).toHaveValue("");
  await expect(dialog.getByLabel("任务描述")).toHaveValue("");
  await expect(dialog.getByRole("button", { name: "填入输入框" })).toBeDisabled();
  expect(posts(mock)).toHaveLength(0);

  await dialog.getByLabel("任务描述").fill("让压缩比更高");
  await dialog.getByRole("button", { name: "填入输入框" }).click();
  await expect(page.locator(".composer-command")).toHaveText("/evolve-design --algorithm puct");
  await expect(page.locator("#composer-textarea")).toHaveValue("让压缩比更高");
  expect(posts(mock)).toHaveLength(0);
});

test("a missing runtime greys out the start and is installed from the details", async ({
  page,
}) => {
  const mock = await installMockApi(page, {
    evolveStatus: { canInitialize: true, state: "not_initialized" },
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");

  await openEvolve(page);
  const dialog = page.getByRole("dialog", { name: "新建程序演进实验" });
  // The form is not replaced by a setup pane: the search cards keep their
  // place and only the button that cannot work is disabled.
  await expect(dialog.getByRole("radiogroup", { name: "选择搜索算法" })).toBeVisible();
  await expect(dialog.getByRole("note").filter({ hasText: "优化进程不可用" })).toBeVisible();
  await dialog.getByLabel("任务描述").fill("让压缩比更高");
  await expect(dialog.getByRole("button", { name: "填入输入框" })).toBeDisabled();

  // 查看详情 explains where to look on this machine and offers the install.
  await dialog.getByRole("button", { name: "查看详情" }).click();
  const details = page.getByRole("dialog", { name: "演化运行时不可用" });
  await expect(details).toBeVisible();
  await expect(details).toContainText("api.log");
  await expect(details).toContainText("shell.log");

  await details.getByRole("button", { name: "准备运行时" }).click();
  expect(
    mock.calls.some((call) => call.method === "POST" && call.path === "/api/evolve/init"),
  ).toBe(true);

  // A ready runtime retires the explanation and unblocks the form.
  await expect(details).toBeHidden();
  await expect(dialog.getByRole("note")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "填入输入框" })).toBeEnabled();
});

test("opening the create dialog re-reads the runtime, so a sidecar that died after the app started blocks the design", async ({ page }) => {
  const mock = await installMockApi(page, { sessions: [makeSessionWithTranscript()] });
  await page.goto("/");

  // The app's own read at start has to land before the runtime "dies": this
  // journey is about the read that opening the form makes, not that one.
  const statusReadsAtStart = () => mock.calls.filter(
    (call) => call.method === "GET" && call.path === "/api/evolve/status",
  ).length;
  await expect.poll(statusReadsAtStart).toBeGreaterThan(0);
  await page.waitForLoadState("networkidle");
  expect(statusReadsAtStart()).toBeGreaterThan(0);

  // The app read a ready runtime when it started; the sidecar dies before the
  // user opens the form. The dialog's own read is the only thing that can see
  // it: the status used to be read once and trusted, which left 就绪, the
  // "runtime unavailable" banner hidden and 填入输入框 clickable over a runtime
  // that could not run the design.
  let statusReads = 0;
  await page.route("**/api/evolve/status", (route) => {
    statusReads += 1;
    return route.fulfill({
      body: JSON.stringify({ canInitialize: false, error: "sidecar exited", state: "error" }),
      contentType: "application/json",
      status: 200,
    });
  });

  await openEvolve(page);
  const dialog = page.getByRole("dialog", { name: "新建程序演进实验" });
  await expect(dialog).toBeVisible();
  // Polled, not sampled once: the re-read is a request, and a synchronous count
  // would race it. The banner below is the user-visible proof the read landed.
  await expect.poll(() => statusReads).toBeGreaterThan(0);
  await expect(dialog.getByRole("note").filter({ hasText: "优化进程不可用" })).toBeVisible();
  await dialog.getByLabel("任务描述").fill("让压缩比更高");
  await expect(dialog.getByRole("button", { name: "填入输入框" })).toBeDisabled();
});

/** The answer the design skill writes at a checkpoint: one line of prose, then
 *  the fenced block the desktop turns into a card. */
function checkpointAnswer(over: Record<string, string | number> = {}): string {
  const fields = {
    pace: "confirm",
    step: 1,
    title: "什么算“更好”",
    total: 4,
    ...over,
  };
  return [
    "评分卡已经定好，先停在这里。",
    "",
    "```evolve-checkpoint",
    ...Object.entries(fields).map(([key, value]) => `${key}: ${value}`),
    "---",
    "**度量：** 压缩比",
    "",
    "**冻结：** 不许使用现成压缩库",
    "```",
  ].join("\n");
}

test("a checkpoint arrives as a card and its confirmation is sent as the reply", async ({ page }) => {
  const mock = await installMockApi(page, {
    assistantAnswer: checkpointAnswer(),
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");

  await page.waitForLoadState("networkidle");
  await page.locator("#composer-textarea").fill("/evolve-design 让压缩比更高");
  await page.locator("#composer-textarea").press("Enter");
  await startDesign(page);

  const card = page.locator(".evolve-checkpoint");
  await expect(card).toBeVisible();
  await expect(card).toHaveAttribute("data-step", "1");
  // The band names the state and carries the step counter at its right end.
  // Four steps, three checkpoints: the last step never asks.
  await expect(card).toContainText("检查点等待确认");
  await expect(card).toContainText("1/3");
  await expect(card).toContainText("什么算“更好”");
  await expect(card).toContainText("压缩比");
  // The fence is the card, not a code block printed above it.
  await expect(page.locator("pre", { hasText: "evolve-checkpoint" })).toHaveCount(0);

  await card.getByRole("button", { name: "确认，继续" }).click();
  await expect.poll(() =>
    mock.calls.some(
      (call) =>
        call.method === "POST" &&
        call.path === "/api/sessions/session-1/messages" &&
        // The reply names the step: six identical "继续" left the model unable
        // to tell which checkpoint it was answering. It counts the checkpoints
        // the reader answers, not the steps: this card has four steps and its
        // last one is the record, so the band above says 1/3 and so does this.
        call.body?.includes("确认检查点 1/3，继续。") === true,
    ),
  ).toBe(true);
});

test("an automatic checkpoint is shown but asks for nothing, and the flow carries on", async ({ page }) => {
  const mock = await installMockApi(page, {
    assistantAnswer: checkpointAnswer({ pace: "auto", step: 3 }),
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");

  await page.waitForLoadState("networkidle");
  await page.locator("#composer-textarea").fill("/evolve-design --no-confirm 让压缩比更高");
  await page.locator("#composer-textarea").press("Enter");
  await startDesign(page);

  const card = page.locator(".evolve-checkpoint").first();
  await expect(card).toBeVisible();
  await expect(card).toHaveAttribute("data-pace", "auto");
  // A card nobody approves is a step, not a checkpoint, and carries no badge.
  await expect(card).toContainText("步骤");
  // A record is not a checkpoint: no counter, and nothing to press.
  await expect(card.locator(".evolve-checkpoint-count")).toHaveCount(0);
  await expect(card).not.toContainText("自动");
  await expect(card.getByRole("button")).toHaveCount(0);

  // Nobody is going to press anything, so the client starts the next turn: a
  // design that ends its turn on an auto card would otherwise stop at step 3.
  await expect.poll(() =>
    mock.calls.filter(
      (call) => call.method === "POST" && call.body?.includes("继续步骤 3/4。") === true,
    ).length,
  ).toBe(1);
  // Once. The mock answers the continuation with the same card, and a second
  // carry-forward would be a loop.
  await expect(page.locator(".evolve-checkpoint").nth(1)).toBeVisible();
  expect(
    mock.calls.filter((call) => call.body?.includes("继续步骤 3/4。") === true),
  ).toHaveLength(1);
});

/** E2E-M10-REQ-05: the draft Windows installed case's bound adapted to the
 *  deterministic mocked desktop journey. Ten distinct increasing auto steps
 *  are scripted; the client may submit at most eight automatic paid turns and
 *  must stop with the explicit limit notice before the ninth. */
test("E2E-M10-REQ-05 non-advancing increasing steps stop after 8 automatic paid turns", {
  annotation: [{ type: "case", description: "E2E-M10-REQ-05" }],
}, async ({ page }) => {
  const scripted = Array.from({ length: 10 }, (_, index) =>
    checkpointAnswer({ pace: "auto", step: index + 1, title: `递增第${index + 1}步`, total: 20 }));
  const mock = await installMockApi(page, {
    assistantAnswers: scripted,
    sessions: [makeSessionWithTranscript()],
  });
  await page.route("**/api/sessions/*/idea-tree/research", (route) => route.fulfill({ json: { items: [] } }));
  await page.route("**/api/sessions/*/idea-tree/graph*", (route) => route.fulfill({ json: { graph: null, hasIdeaTreeRun: false, treeIds: [] } }));
  await page.goto("/");
  await page.waitForLoadState("networkidle");
  await page.locator("#composer-textarea").fill("/evolve-design --no-confirm 递增检查点设计");
  await page.locator("#composer-textarea").press("Enter");
  await startDesign(page);

  const autoPosts = () => posts(mock).filter((call) => {
    if (call.body === undefined) return false;
    try {
      const parsed = JSON.parse(call.body) as { clientOrigin?: string };
      return parsed.clientOrigin === "auto_continue" || parsed.clientOrigin === "auto_resume";
    } catch {
      return false;
    }
  });

  const limit = page.locator('.evolve-stall[data-reason="limit"]');
  await expect(limit).toBeVisible({ timeout: 20_000 });
  // The ninth automatic turn is not submitted and no further paid POST occurs.
  expect(autoPosts()).toHaveLength(8);
  expect(posts(mock)).toHaveLength(9);
  expect(autoPosts().map((call) => JSON.parse(call.body ?? "{}").content)).toEqual(
    Array.from({ length: 8 }, (_, index) => `继续步骤 ${index + 1}/20。`),
  );
  expect(posts(mock).some((call) => call.body?.includes("继续步骤 9/20") === true)).toBe(false);

  // The stop names the automatic paid-turn limit rather than a repeated step.
  await expect(limit).toContainText("自动续跑已达上限");
  await expect(limit).toContainText("8 次自动付费回合");
  await expect(limit).not.toContainText("同一步已经自动推过一次");
  await expect(page.locator(".evolve-checkpoint")).toHaveCount(9);

  // Nothing wakes the loop after the limit notice settles either.
  await page.waitForTimeout(800);
  expect(autoPosts()).toHaveLength(8);
  expect(posts(mock)).toHaveLength(9);
});

test("a second no-confirm design is pushed although the first one started a search", async ({ page }) => {
  // The run list is per Session, so the first design's search is still in it,
  // created after that design's own command. It is finished — a live one would
  // hold the create dialog — and that is the point: the second design's
  // command is still only pending when its first turn ends, because the
  // transcript is written when the turn settles, so "does this design have a
  // search" has to answer for the design being sent, not the one already in
  // the transcript.
  const first = finishedRun();
  const mock = await installMockApi(page, {
    assistantAnswer: "我又核对了一遍评测器。",
    evolveRunsBySession: {
      "session-1": [{ ...first, run: { ...first.run, createdAt: "2026-10-01T07:30:00.000Z" } }],
    },
    sessions: [makeSession({
      messages: [
        {
          content: "/evolve-design --no-confirm 第一个目标",
          createdAt: "2026-10-01T07:00:00.000Z",
          id: "message-design-1",
          role: "user",
        },
        {
          content: "第一个设计已经启动搜索。",
          createdAt: "2026-10-01T07:05:00.000Z",
          id: "message-assistant-1",
          role: "assistant",
        },
      ],
    })],
  });
  await page.goto("/");
  await page.locator(".side-session-name", { hasText: "晶体结构分析" }).click();

  await page.locator("#composer-textarea").fill("/evolve-design --no-confirm 第二个目标");
  await page.locator("#composer-textarea").press("Enter");
  await startDesign(page);

  // The turn ended with prose, no card and no search: the client sends the one
  // sentence that names what the turn owed.
  await expect.poll(() =>
    mock.calls.filter(
      (call) => call.method === "POST" && call.body?.includes("create_evolve_run") === true,
    ).length,
  ).toBe(1);
  // Once. The mock answers the push with the same prose, and a second carry
  // forward would be a paid turn that changes nothing.
  await page.waitForTimeout(500);
  expect(
    mock.calls.filter(
      (call) => call.method === "POST" && call.body?.includes("create_evolve_run") === true,
    ),
  ).toHaveLength(1);
});

async function startDesignIn(page: Page, locale: "zh" | "en"): Promise<void> {
  const en = locale === "en";
  const dialog = page.getByRole("dialog", { name: en ? "New evolution run" : "新建程序演进实验" });
  await dialog.getByRole("button", { name: en ? "Fill input" : "填入输入框" }).click();
  await expect(dialog).toBeHidden();
  await page.getByRole("button", { name: en ? "Send" : "发送", exact: true }).click();
}

/** The answer at checkpoint 2 as the model wrote it in #1610: a numbered
 *  heading and the ask, with no `evolve-checkpoint` fence, so no card is drawn
 *  and the confirm button never appears. */
const PROSE_CHECKPOINT = [
  "现在把检查点 2 完整摆出来。",
  "",
  "**检查点 2/3 — 评估器已跑通，起始分数 0.480**",
  "",
  "度量是压缩比，起点是 0.480。",
  "",
  "请确认检查点 2，确认后进入检查点 3。",
].join("\n");

const PROSE_CHECKPOINT_EN = [
  "Checkpoint 2/3 — the evaluator runs, baseline 0.480.",
  "",
  "Confirm checkpoint 2 to move on to the sizing step.",
].join("\n");

for (const locale of ["zh", "en"] as const) {
  test(`${locale}: a checkpoint written as prose shows the confirm hint and sends its sentence`, async ({ page }) => {
    const en = locale === "en";
    if (en) {
      await page.addInitScript((key) => localStorage.setItem(key, "en"), "sciencediscovery-desktop:locale");
    }
    const mock = await installMockApi(page, {
      assistantAnswer: en ? PROSE_CHECKPOINT_EN : PROSE_CHECKPOINT,
      sessions: [makeSessionWithTranscript()],
    });
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    await page.locator("#composer-textarea").fill("/evolve-design 让压缩比更高");
    await page.locator("#composer-textarea").press("Enter");
    await startDesignIn(page, locale);

    // The fence is what draws a card, and the model wrote none: without the
    // hint the transcript is an answered card with nothing to press.
    await expect(page.locator(".evolve-checkpoint")).toHaveCount(0);
    const hint = page.locator(".evolve-stall");
    await expect(hint).toBeVisible();
    await expect(hint).toHaveAttribute("data-reason", "confirm");
    await expect(hint).toContainText(en ? "This checkpoint has no card" : "这个检查点没有生成卡片");
    await expect(hint).toContainText(
      en ? "checkpoint 2/3 arrived as plain text" : "检查点 2/3 以普通文字到达",
    );
    const sentence = en ? "Confirm checkpoint 2/3, continue." : "确认检查点 2/3，继续。";
    // The block writes out the sentence it will send, step included.
    await expect(hint.locator(".evolve-stall-send code")).toHaveText(sentence);

    // A design started with pauses is never pushed by the client. The only
    // message so far is the user's own command.
    await page.waitForTimeout(500);
    expect(posts(mock)).toHaveLength(1);

    await hint.getByRole("button", { name: en ? "Send this sentence" : "发送这句话" }).click();
    await expect.poll(() => posts(mock).length).toBe(2);
    expect(posts(mock)[1]!.body ?? "").toContain(sentence);
  });
}

/** The answer at checkpoint 3: a heading and the reply instruction, but no
 *  `请确认检查点 N` in the closing paragraph, so the client cannot prove a
 *  step and must use the step-free sentence. */
const GENERIC_CHECKPOINT = [
  "这是花钱前的最后一道关。",
  "",
  "**检查点 3/3 — 预算**",
  "",
  "确认后我就调用 create_evolve_run 启动；回复「确认/开始」即按 6 次扩展启动。",
].join("\n");

const GENERIC_CHECKPOINT_EN = [
  "This is the last gate before spending.",
  "",
  "**Checkpoint 3/3 — budget**",
  "",
  "Reply confirm/start to launch with six expansions.",
].join("\n");

for (const locale of ["zh", "en"] as const) {
  test(`${locale}: a checkpoint with no ask gets a step-free confirm hint`, async ({ page }) => {
    const en = locale === "en";
    if (en) {
      await page.addInitScript((key) => localStorage.setItem(key, "en"), "sciencediscovery-desktop:locale");
    }
    const mock = await installMockApi(page, {
      assistantAnswer: en ? GENERIC_CHECKPOINT_EN : GENERIC_CHECKPOINT,
      sessions: [makeSessionWithTranscript()],
    });
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    await page.locator("#composer-textarea").fill("/evolve-design 让压缩比更高");
    await page.locator("#composer-textarea").press("Enter");
    await startDesignIn(page, locale);

    await expect(page.locator(".evolve-checkpoint")).toHaveCount(0);
    const hint = page.locator(".evolve-stall");
    await expect(hint).toHaveAttribute("data-reason", "confirm");
    await expect(hint).toContainText(
      en ? "arrived as text without a card" : "这个检查点没有可点的卡片",
    );
    // The block names no step and prints the step-free constant.
    const sentence = en ? "Confirm and continue." : "确认，继续。";
    await expect(hint.locator(".evolve-stall-send code")).toHaveText(sentence);
    await expect(hint).not.toContainText(en ? "Confirm checkpoint" : "确认检查点");

    // Still nothing is sent by the client for a paused design.
    await page.waitForTimeout(500);
    expect(posts(mock)).toHaveLength(1);

    await hint.getByRole("button", { name: en ? "Send this sentence" : "发送这句话" }).click();
    await expect.poll(() => posts(mock).length).toBe(2);
    expect(posts(mock)[1]!.body ?? "").toContain(sentence);
    expect(posts(mock)[1]!.body ?? "").not.toContain("确认检查点");
  });
}

test("an auto-pace prose stall is still pushed once and gets no confirm hint", async ({ page }) => {
  // The hint belongs to designs that wait. With `--no-confirm` the same prose
  // ending is the unattended stall the client answers itself — exactly once,
  // and with the sentence that owes a search rather than a confirmation.
  const mock = await installMockApi(page, {
    assistantAnswer: PROSE_CHECKPOINT,
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");
  await page.waitForLoadState("networkidle");
  await page.locator("#composer-textarea").fill("/evolve-design --no-confirm 让压缩比更高");
  await page.locator("#composer-textarea").press("Enter");
  await startDesign(page);

  const pushes = () => posts(mock).filter((call) => call.body?.includes("create_evolve_run") === true);
  await expect.poll(() => pushes().length).toBe(1);
  await page.waitForTimeout(500);
  expect(pushes()).toHaveLength(1);
  expect(pushes()[0]!.body ?? "").not.toContain("确认检查点");
  await expect(page.locator('.evolve-stall[data-reason="confirm"]')).toHaveCount(0);
});

test("a checkpoint's change button writes the note in the card and sends it from there", async ({ page }) => {
  const mock = await installMockApi(page, {
    assistantAnswer: checkpointAnswer({ step: 2 }),
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");

  await page.waitForLoadState("networkidle");
  await page.locator("#composer-textarea").fill("/evolve-design 让压缩比更高");
  await page.locator("#composer-textarea").press("Enter");
  await startDesign(page);

  const card = page.locator(".evolve-checkpoint");
  await expect(card).toBeVisible();
  // The buttons are live only once the reply that carries the card has ended.
  const adjust = card.getByRole("button", { name: "需要调整" });
  await expect(adjust).toBeEnabled();
  await adjust.click();

  // The note is written where the step is, not in the composer.
  const note = card.getByRole("textbox");
  await expect(note).toBeVisible();
  await expect(page.locator("#composer-textarea")).toHaveValue("");
  // Nothing is sent until the reader has said what should change.
  expect(posts(mock)).toHaveLength(1);
  await note.fill("字数少一点，别动结构");
  // One answer while the note is open, as the card draws it: confirming is
  // what sends the change.
  await card.getByRole("button", { name: "确认，继续" }).click();

  await expect.poll(() => posts(mock).length).toBe(2);
  const sent = posts(mock)[1]!.body ?? "";
  expect(sent).toContain("我想调整这一步：字数少一点，别动结构");
  // The composer stayed out of it: the sentence was never seeded there.
  await expect(page.locator("#composer-textarea")).toHaveValue("");
});

function posts(mock: Mock): RecordedCall[] {
  return mock.calls.filter(
    (call) => call.method === "POST" && call.path === "/api/sessions/session-1/messages",
  );
}

test("the custom-parameter panel states the run limits and never rewrites a program field", async ({ page }) => {
  await installMockApi(page, { sessions: [makeSessionWithTranscript()] });
  // The contract's desktop viewport: the editor, not the reference rules, must
  // be the thing on the first screen.
  await page.setViewportSize({ width: 1500, height: 950 });
  await page.goto("/");

  await openEvolve(page);
  const dialog = page.getByRole("dialog", { name: "新建程序演进实验" });
  await dialog.getByLabel("任务描述").fill("让压缩比更高");

  // The reference is folded at rest so it cannot push the editor off the first
  // screen; the summary still carries the bounds.
  const budget = dialog.locator(".evolve-json-budget");
  await expect(budget).toContainText("运行限制参考（不是本面板的设置）");
  expect(await budget.evaluate((node) => (node as HTMLDetailsElement).open)).toBe(false);
  await expect(budget.locator("summary")).toContainText("expansions 1–40 次");
  await expect(budget.locator("summary")).toContainText("maxTokens 上限 600000 tokens");
  await expect(budget.locator("summary")).toContainText("maxSeconds 固定 7200 秒");
  // A visible control says the reference opens; a static-looking block hid the
  // rules it holds.
  const indicator = () => budget.locator("summary").evaluate((node) => {
    const style = getComputedStyle(node, "::after");
    return { content: style.content, width: style.width, transform: style.transform };
  });
  const closed = await indicator();
  expect(closed.content).not.toBe("none");
  expect(Number.parseFloat(closed.width)).toBeGreaterThan(0);

  await dialog.getByRole("switch", { name: "自定义演进参数" }).check();
  // The one thing the panel is for is on screen without scrolling.
  await expect(dialog.getByRole("button", { name: /添加参数/ })).toBeInViewport({ ratio: 1 });

  // Opening it shows each limit, the fixed value, and all three derivations.
  await budget.locator("summary").click();
  expect(await budget.evaluate((node) => (node as HTMLDetailsElement).open)).toBe(true);
  // The chevron turns when the block opens.
  await expect.poll(async () => (await indicator()).transform).not.toBe(closed.transform);
  await expect(budget.locator('[data-budget-field="expansions"]')).toContainText("整数 1–40 次");
  await expect(budget.locator('[data-budget-field="workers"]')).toContainText("expansions ≥ 4 × workers");
  await expect(budget.locator('[data-budget-field="maxTokens"]')).toContainText("上限 600000 tokens");
  await expect(budget.locator('[data-budget-field="maxSeconds"]')).toContainText("服务端固定 7200 秒，不可设置");
  const derivation = budget.locator("[data-budget-derivation]");
  await expect(derivation).toContainText("最多 37 次");
  await expect(derivation).toContainText("最多 6 次");
  await expect(derivation).toContainText("最多 4 次");
  // zh-CN terminology matches the rest of the surface; internal tool names and
  // literal translations stay out.
  await expect(budget).toContainText("检查点 3");
  await expect(budget).not.toContainText("checkpoint");
  await expect(budget).not.toContainText("get_evolve_budget");
  await expect(budget).not.toContainText("create_evolve_run");
  await expect(budget).not.toContainText("工具边界");

  await dialog.getByLabel("上传 JSON").setInputFiles({
    name: "params.json",
    mimeType: "application/json",
    buffer: Buffer.from('{"expansions":41,"maxSeconds":30}'),
  });
  await dialog.getByRole("checkbox", { name: "参与搜索 expansions" }).check();

  // 41 is a legal field of the evolved program even though the run budget would
  // refuse it: the value is carried as typed, the form still starts, and the
  // hint describes the field rather than claiming a rewrite.
  await expect(dialog.getByLabel("expansions", { exact: true })).toHaveValue("41");
  await expect(dialog.getByLabel("maxSeconds", { exact: true })).toHaveValue("30");
  // The row's hint is the accessible description of its value control.
  await expect(dialog.getByLabel("expansions", { exact: true }))
    .toHaveAttribute("aria-describedby", /-budget$/);
  await expect(dialog.locator('[data-param-field="expansions"]')).toHaveAttribute("id", /-budget$/);
  await expect(dialog.locator('[data-param-field="expansions"]')).toContainText("程序字段「expansions」");
  await expect(dialog.locator('[data-param-field="expansions"]')).toContainText("不会改变本次运行的预算");
  await expect(dialog.getByRole("button", { name: "填入输入框" })).toBeEnabled();
  await expect(dialog).not.toContainText("实际生效");
  await expect(dialog).not.toContainText("请先改正");
});

/** A transcript whose assistant turn produced the search card at its foot. */
function sessionWithSearch(title = "晶体结构分析") {
  return makeSession({
    messages: [
      { content: "让压缩比更高", createdAt: CREATED_AT, id: "message-user", role: "user" },
      {
        content: "评分装置能明确区分好坏候选，搜索已在后台启动。",
        createdAt: CREATED_AT,
        id: "message-assistant",
        role: "assistant",
      },
    ],
    title,
  });
}

/** The same search after the control plane wrote it down as failed. */
function failedRun(): EvolveFixture {
  const fixture = liveRun();
  return {
    ...fixture,
    run: {
      ...fixture.run,
      error: "the scorecard could not run",
      failure: { code: "search_failed", message: "the scorecard could not run" },
      finishedAt: CREATED_AT,
      status: "failed",
    },
  };
}

/** A search that spent its budget: terminal, but every candidate it found is
 *  still a result to read. */
function budgetExhaustedRun(): EvolveFixture {
  const fixture = liveRun();
  return {
    ...fixture,
    events: [
      ...fixture.events,
      { bestNodeIndex: 1, status: "budget_exhausted", stopReason: "budget", type: "search_finished" },
    ],
    run: { ...fixture.run, finishedAt: CREATED_AT, status: "budget_exhausted" },
  };
}

/** A search the control plane settled as failed because it restarted while the
 *  search was in flight: there is no terminal event, only the record. */
function restartedRun(): EvolveFixture {
  const fixture = liveRun();
  return {
    ...fixture,
    events: fixture.events.slice(0, 2),
    run: {
      ...fixture.run,
      createdAt: "2026-10-01T08:10:00.000Z",
      error: "control plane restarted",
      failure: {
        code: "service_restart",
        message: "control plane restarted while the search was in flight",
      },
      finishedAt: CREATED_AT,
      goal: { ...fixture.run.goal, statement: "重启中断的搜索" },
      id: "evolve-restart",
      startedAt: "2026-10-01T08:10:00.000Z",
      status: "failed",
    },
  };
}

/** The design skill's checkpoint, in English, for the locale journey. */
function englishCheckpointAnswer(): string {
  return [
    "The scorecard is set; stopping here first.",
    "",
    "```evolve-checkpoint",
    "pace: confirm",
    "step: 1",
    "title: What counts as better",
    "total: 4",
    "---",
    "**Metric:** compression ratio",
    "",
    "**Frozen:** no off-the-shelf compression libraries",
    "```",
  ].join("\n");
}

/** A finished search whose goal, like the rest of the journey, is English. */
function succeededEnglishRun(): EvolveFixture {
  const fixture = liveRun();
  return {
    ...fixture,
    events: [
      ...fixture.events,
      { bestNodeIndex: 1, status: "succeeded", type: "search_finished" },
    ],
    run: {
      ...fixture.run,
      finishedAt: CREATED_AT,
      goal: { ...fixture.run.goal, statement: "Raise the compression ratio" },
      status: "succeeded",
    },
  };
}

/**
 * E2E-META
 * Purpose: A dropped evolve event stream resumes from its cursor without losing or repeating a record.
 * Steps:
 *   1. Replay three records, close the stream, and reconnect with the folded cursor.
 *   2. Read the panel's candidates and the subscription's `after` values.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; model behavior is deterministic fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: fixture token only
 * CostSideEffects: none
 */
test("a dropped event stream resumes from its cursor without losing or repeating a record", { tag: "@ui-st" }, async ({ page }) => {
  const mock = await installMockApi(page, {
    evolveRunsBySession: { "session-1": [liveRun()] },
    // The fixture's own first three records arrive, then the connection ends;
    // the client is what has to open the stream again from sequence 3.
    evolveStreamSplit: 3,
    sessions: [sessionWithSearch()],
  });
  const subscriptions: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/evolve/runs/evolve-1/events") subscriptions.push(url.search);
  });

  await page.goto("/");
  await page.locator(".side-session-name", { hasText: "晶体结构分析" }).click();
  await page.locator(".evolve-run-open").first().click();

  // Everything the log held is on screen: the reconnect carried the three
  // records the first segment had not reached yet.
  await expect(page.locator("#evolve-panel-title")).toHaveText("让压缩比更高");
  await expect(page.locator(".evolve-node-row")).toHaveCount(2);
  await expect(page.locator(".evolve-overview-value").first()).toContainText("0.6100");
  await expect(page.locator(".evolve-overview-value").nth(1)).toHaveText("2/2");
  // A replay that overlapped the cursor would count the expansion twice; the
  // budget row is the count the fold kept, and the tree is still two rows.
  await expect(page.locator(".evolve-budget-row").nth(2)).toContainText("1 / 20");
  expect(mock.calls.filter(
    (call) => call.method === "GET" && call.path === "/api/evolve/runs/evolve-1/events",
  ).length).toBeGreaterThanOrEqual(2);
  await expect.poll(() => subscriptions.length).toBeGreaterThanOrEqual(2);
  expect(subscriptions[0]).toContain("after=0");
  expect(subscriptions.some((search) => search.includes("after=3"))).toBe(true);
});

/**
 * E2E-META
 * Purpose: Retrying a failed search starts it again from the card and the event stream keeps feeding the panel.
 * Steps:
 *   1. Read a failed search on its card and press Retry.
 *   2. Assert the retry POST, the active status and the replayed candidates.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; model behavior is deterministic fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: fixture token only
 * CostSideEffects: none
 */
test("retrying a failed search puts it back in progress and its events keep arriving", { tag: "@ui-st" }, async ({ page }) => {
  const retried = liveRun();
  retried.run = {
    ...retried.run,
    createdAt: "2026-10-01T08:05:00.000Z",
    id: "evolve-2",
    retryOfRunId: "evolve-1",
    startedAt: "2026-10-01T08:05:00.000Z",
  };
  const mock = await installMockApi(page, {
    evolveRetryRun: retried,
    evolveRunsBySession: { "session-1": [failedRun()] },
    sessions: [sessionWithSearch()],
  });
  await page.goto("/");
  await page.locator(".side-session-name", { hasText: "晶体结构分析" }).click();

  const failed = page.locator(".evolve-run-card").filter({ hasText: "失败" });
  await expect(failed.locator(".evolve-run-retry")).toHaveText("重试");
  await failed.locator(".evolve-run-retry").click();

  await expect.poll(() => mock.calls.some(
    (call) => call.method === "POST" && call.path === "/api/evolve/runs/evolve-1/retry",
  )).toBe(true);
  // The server's answer is a new run in progress; the failed record stays
  // beside it, and the card follows the live one.
  const live = page.locator(".evolve-run-card").filter({ hasText: "正在优化" });
  await expect(live).toHaveCount(1);
  await expect(failed.locator(".evolve-run-state")).toHaveText("失败");

  await live.locator(".evolve-run-open").click();
  await expect(page.locator("#evolve-panel-title")).toHaveText("让压缩比更高");
  // The re-created run has its own subscription, and the replayed log fills
  // the panel the same way a first start did.
  await expect(page.locator(".evolve-node-row")).toHaveCount(2);
  await expect(page.locator(".evolve-overview-value").first()).toContainText("0.6100");
});

/**
 * E2E-META
 * Purpose: A refused stop puts the button back, states the reason and leaves the search running.
 * Steps:
 *   1. Ask to stop a live search whose stop route answers 409.
 *   2. Assert the failure notice, the restored control and the unchanged status.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; model behavior is deterministic fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: fixture token only
 * CostSideEffects: none
 */
test("a refused stop releases the button and leaves the search running", { tag: "@ui-st" }, async ({ page }) => {
  const reason = "不能停止：搜索正在结束";
  await installMockApi(page, {
    evolveRunsBySession: { "session-1": [liveRun()] },
    fail: {
      method: "POST",
      path: "/api/evolve/runs/evolve-1/stop",
      status: 409,
      message: reason,
    },
    sessions: [sessionWithSearch()],
  });
  await page.goto("/");
  await page.locator(".side-session-name", { hasText: "晶体结构分析" }).click();
  await page.locator(".evolve-run-open").first().click();

  const stop = page.locator(".evolve-task-stop");
  await expect(stop).toHaveText("停止");
  await stop.click();

  // The reason is the server's refusal, and the control does not stay busy:
  // nothing is winding down because the request never took.
  await expect(page.locator(".toast", { hasText: reason })).toBeVisible();
  await expect(stop).toHaveText("停止");
  await expect(stop).toBeEnabled();
  await expect(page.locator(".evolve-stop-bar")).toHaveCount(0);
  // The record was not written as stopped, so neither the card nor the panel
  // may claim it was.
  await expect(page.locator(".evolve-run-state")).toHaveText("正在优化");
  await expect(page.locator(".evolve-task-stop")).toBeVisible();
});

/**
 * E2E-META
 * Purpose: Budget exhaustion and a service restart are terminal, readable, and only the restart offers retry.
 * Steps:
 *   1. Read both terminal cards: their status, reason and actions.
 *   2. Open each result and assert the candidates the search produced.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; model behavior is deterministic fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: fixture token only
 * CostSideEffects: none
 */
test("budget exhaustion and a service restart are terminal but still readable, and only the restart offers retry", { tag: "@ui-st" }, async ({ page }) => {
  await installMockApi(page, {
    evolveRunsBySession: { "session-1": [budgetExhaustedRun(), restartedRun()] },
    sessions: [sessionWithSearch()],
  });
  await page.goto("/");
  await page.locator(".side-session-name", { hasText: "晶体结构分析" }).click();

  const budget = page.locator(".evolve-run-card").filter({ hasText: "让压缩比更高" });
  const restart = page.locator(".evolve-run-card").filter({ hasText: "重启中断的搜索" });
  await expect(budget.locator(".evolve-run-state")).toHaveText("预算用尽");
  await expect(budget.locator(".evolve-run-retry")).toHaveCount(0);
  await expect(restart.locator(".evolve-run-state")).toHaveText("失败");
  await expect(restart.locator(".evolve-run-reason")).toHaveText("服务已重启，搜索被中断");
  // A run the control plane interrupted can be re-created from the goal its
  // record holds; a spent budget cannot be retried into more budget.
  await expect(restart.locator(".evolve-run-retry")).toHaveText("重试");

  // Neither end hides what the search found: the panel opens and draws the
  // candidates it produced.
  await budget.locator(".evolve-run-open").click();
  await expect(page.locator("#evolve-panel-title")).toHaveText("让压缩比更高");
  await expect(page.locator(".evolve-node-row")).toHaveCount(2);
  await expect(page.locator(".evolve-overview-value").first()).toContainText("0.6100");

  await restart.locator(".evolve-run-open").click();
  await expect(page.locator("#evolve-panel-title")).toHaveText("重启中断的搜索");
  await expect(page.locator(".evolve-notice.is-error")).toContainText("服务已重启，搜索被中断");
  await expect(page.locator(".evolve-node-row")).toHaveCount(1);
  await expect(restart.locator(".evolve-run-retry")).toBeVisible();
});

/**
 * E2E-META
 * Purpose: The English interface carries a design from creation through a checkpoint to an opened result.
 * Steps:
 *   1. Create a design from the English settings row and send its command.
 *   2. Confirm the English checkpoint card and open the finished search.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; model behavior is deterministic fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: fixture token only
 * CostSideEffects: none
 */
test("the English interface carries the whole design from creation to the result", { tag: "@ui-st" }, async ({ page }) => {
  const mock = await installMockApi(page, {
    assistantAnswer: englishCheckpointAnswer(),
    evolveRunsBySession: { "session-1": [succeededEnglishRun()] },
    sessions: [sessionWithSearch("Crystal structure analysis")],
  });
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    ["sciencediscovery-desktop:locale", "en"] as const,
  );
  await page.goto("/");
  await page.waitForLoadState("networkidle");
  const session = page.locator(".side-session-name", { hasText: "Crystal structure analysis" });
  if (await session.count() > 0) await session.click();

  // Create: the settings row and its dialog are English to the last hint.
  await page.getByRole("button", { name: "Session settings" }).click();
  await page.getByRole("button", { name: "Program evolution experiment" }).click();
  const dialog = page.getByRole("dialog", { name: "New evolution run" });
  await expect(dialog).toBeVisible();
  expect(await dialog.innerText()).not.toMatch(/[㐀-鿿]/u);
  await dialog.getByLabel("Task").fill("Raise the compression ratio");
  await dialog.getByRole("button", { name: "Fill input" }).click();
  await expect(page.locator(".composer-command")).toHaveText("/evolve-design --algorithm puct");
  await expect(page.locator("#composer-textarea")).toHaveValue("Raise the compression ratio");
  await page.getByRole("button", { name: "Send", exact: true }).click();

  // Checkpoint: the chrome is translated and the answer names the step in the
  // same English.
  const checkpoint = page.locator(".evolve-checkpoint");
  await expect(checkpoint).toBeVisible();
  await expect(checkpoint).toContainText("Checkpoint waiting for you");
  await expect(checkpoint).toContainText("What counts as better");
  await checkpoint.getByRole("button", { name: "Looks right — continue" }).click();
  await expect.poll(() => posts(mock).filter(
    (call) => call.body?.includes("Confirm checkpoint 1/3, continue.") === true,
  ).length).toBe(1);

  // Complete and open: the finished card and the result panel read English.
  const run = page.locator(".evolve-run-card");
  await expect(run.locator(".evolve-run-title")).toHaveText("Raise the compression ratio");
  await expect(run.locator(".evolve-run-state")).toHaveText("Succeeded");
  await run.locator(".evolve-run-open").click();
  await expect(page.locator("#evolve-panel-title")).toHaveText("Raise the compression ratio");
  await expect(page.locator(".evolve-task-eyebrow")).toHaveText("Program evolution");
  expect(await page.locator(".evolve-detail").innerText()).not.toMatch(/[㐀-鿿]/u);
  await expect(page.locator(".evolve-node-row")).toHaveCount(2);
});


/**
 * E2E-META
 * Purpose: A candidate whose source was pruned says so, instead of drawing an empty diff as if it were unchanged.
 * Steps:
 *   1. Open a live search and select the node whose candidate source answers 404.
 *   2. Assert the unavailable notice, no diff body, and that the full-window view cannot open.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; model behavior is deterministic fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: fixture token only
 * CostSideEffects: none
 */
test("a pruned candidate source is named as unavailable rather than shown as unchanged", async ({ page }) => {
  await installMockApi(page, {
    evolveRunsBySession: { "session-1": [liveRun()] },
    // The root is still retained; the accepted child's source is not.
    evolveSources: { "sha256:root": "def fit(x):\n    return x\n" },
    evolveUnavailableSources: ["sha256:a"],
    sessions: [sessionWithSearch()],
  });
  await page.goto("/");
  await page.locator(".side-session-name", { hasText: "晶体结构分析" }).click();
  await page.locator(".evolve-run-open").first().click();
  await page.locator(".evolve-node-row").filter({ hasText: "Node #1" }).click();

  const drawer = page.locator(".evolve-drawer");
  // A failed read is not "identical to the parent", and it is not an empty
  // program either: both would be claims the client cannot make.
  await expect(drawer.locator(".evolve-inspector-note")).toHaveText("源码不可用（可能已被清理）。");
  await expect(drawer.locator(".evolve-diff")).toHaveCount(0);
  await expect(drawer.locator(".evolve-source-hidden")).toHaveCount(0);
  // There is nothing to expand, so the full-window control is not offered as a
  // live action over a missing body.
  await expect(drawer.getByRole("button", { name: "展开代码变更" })).toBeDisabled();
});

/**
 * E2E-META
 * Purpose: A JSON starting point chosen in the setup dialog survives a reload as the composer's draft, direction included.
 * Steps:
 *   1. Collect a task and a JSON starting point in the setup dialog and fill the composer.
 *   2. Reload, assert the token and sentence come back, and send.
 *   3. Assert the message carries the original JSON baseline and selected field.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; model behavior is deterministic fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: fixture token only
 * CostSideEffects: none
 */
test("a JSON starting point survives a reload with its command and selected field", async ({ page }) => {
  const mock = await installMockApi(page, { sessions: [makeSessionWithTranscript()] });
  await page.goto("/");
  await page.waitForLoadState("networkidle");
  await expect(page.locator(".task-head-title")).toHaveText("晶体结构分析");

  await openEvolve(page);
  const dialog = page.getByRole("dialog", { name: "新建程序演进实验" });
  await dialog.getByLabel("任务描述").fill("让压缩比更高");
  await dialog.getByRole("switch", { name: "自定义演进参数" }).check();
  await dialog.getByLabel("上传 JSON").setInputFiles({
    name: "compression.json",
    mimeType: "application/json",
    buffer: Buffer.from('{"window":8,"capacity":32}'),
  });
  await dialog.getByRole("checkbox", { name: "参与搜索 window" }).check();
  await dialog.getByRole("button", { name: "填入输入框" }).click();

  const composer = page.locator("#composer-textarea");
  await expect(composer).toHaveValue("让压缩比更高");
  await expect(page.locator(".composer-command")).toHaveText("/evolve-design --algorithm puct");
  // The parameters ride with the token, so the saved draft has to carry them,
  // not only the sentence: a reload that restored the text but forgot the
  // baseline would send a search over the wrong starting values.
  await expect.poll(() => page.evaluate(() => {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (!key?.startsWith("sciencediscovery-desktop:composer-draft")) continue;
      const raw = localStorage.getItem(key) ?? "";
      if (raw.includes('"baseline"') && raw.includes("window")) return true;
    }
    return false;
  })).toBe(true);

  await page.reload();
  await expect(page.locator(".task-head-title")).toHaveText("晶体结构分析");
  await expect(composer).toHaveValue("让压缩比更高");
  await expect(page.locator(".composer-command")).toHaveText("/evolve-design --algorithm puct");

  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect.poll(() => mock.calls.some(
    (call) =>
      call.method === "POST" &&
      call.path === "/api/sessions/session-1/messages" &&
      call.body?.includes("```evolve-input") === true &&
      call.body?.includes("window") === true &&
      call.body?.includes("capacity") === true,
  )).toBe(true);
});

/**
 * E2E-META
 * Purpose: The expand control opens the source as a full-window sheet, and Escape closes that sheet without closing the node drawer.
 * Steps:
 *   1. Open an accepted node and count the diff rows drawn in the drawer.
 *   2. Press the expand control and assert the modal carries the same diff, wider than the drawer.
 *   3. Press Escape and assert only the sheet closes; the drawer keeps its rows.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; model behavior is deterministic fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: fixture token only
 * CostSideEffects: none
 */
test("the code-change sheet opens over the window, and Escape closes only that sheet", async ({ page }) => {
  await installMockApi(page, {
    evolveRunsBySession: { "session-1": [liveRun()] },
    // The same diff both surfaces read: a reader must not find a line hidden in
    // one view and shown in the other.
    evolveSources: {
      "sha256:a": "def fit(x):\n    cache = {}\n    return cache[x]\n",
      "sha256:root": "def fit(x):\n    return x\n",
    },
    sessions: [sessionWithSearch()],
  });
  await page.goto("/");
  await page.locator(".side-session-name", { hasText: "晶体结构分析" }).click();
  await page.locator(".evolve-run-open").first().click();
  await page.locator(".evolve-node-row").filter({ hasText: "Node #1" }).click();

  const drawer = page.locator(".evolve-drawer");
  const inlineRows = drawer.locator(".evolve-diff-row");
  await expect(inlineRows.first()).toBeVisible();
  const inlineCount = await inlineRows.count();
  expect(inlineCount).toBeGreaterThan(0);

  // The drawer is a 440px column; the sheet is a window-scale surface. The one
  // source is readable at either size, but only one of them is the place to
  // read a whole program.
  const drawerWidth = (await drawer.boundingBox())!.width;
  await drawer.getByRole("button", { name: "展开代码变更" }).click();
  const sheet = page.getByRole("dialog");
  await expect(sheet).toHaveAttribute("aria-modal", "true");
  await expect(sheet.getByRole("heading", { name: "代码变更" })).toBeVisible();
  await expect(sheet.locator(".evolve-diff-row")).toHaveCount(inlineCount);
  // The two views run one diff, so no line is visible in the sheet and absent
  // in the drawer behind it.
  expect((await sheet.boundingBox())!.width).toBeGreaterThan(drawerWidth);

  // Escape belongs to the sheet that took the token when it opened. It must
  // not close the node drawer underneath as well.
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  await expect(drawer).toBeVisible();
  await expect(drawer.locator(".evolve-diff-row")).toHaveCount(inlineCount);
  await expect(drawer).toContainText("缓存 fit 的结果");
});
