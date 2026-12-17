/**
 * E2E-META
 * Purpose: The Idea Tree task panel's full-screen toggle fills the window with the
 *   panel at every width the issue names, survives narrowing below the shell's
 *   breakpoint, gives the window back with the toggle and with Escape, and keeps the
 *   tree and its reading across the round trip.
 * Steps:
 *   1. Open a Session whose Idea Tree research is on record and open its card.
 *   2. Press 全屏 / Full screen in the panel header and read the panel's box.
 *   3. Resize the window to 1440 and 1600 while the mode is open; the box follows.
 *   4. Narrow to 720, below the shell's hide-the-column breakpoint; the host is lifted.
 *   5. Press Escape; the panel returns to its column with the same tree on screen.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; the research is a recorded view, not a model call.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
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
 * The Idea Tree task panel at the whole window.
 *
 * The card in the transcript is the way in; the panel itself reads its own view
 * over `POST /api/sessions/:id/idea-tree/research`, so this spec answers that
 * pair locally rather than growing the shared fixture with a surface no other
 * spec reads. The layout claims are bounding boxes against the viewport, not
 * class names: the point of the mode is that the sheet covers the window, and
 * that its host — which the shell hides below 1100px — is lifted with it.
 */
import { expect, test } from "@playwright/test";

import { LOCALE_STORAGE_KEY } from "../src/state/storage.js";
import {
  CREATED_AT,
  TOKEN,
  TOKEN_STORAGE_KEY,
  installMockApi,
  makeSession,
} from "./fixtures.js";

const RESEARCH_ID = "research-1";
const SESSION_ID = "session-1";
const OBJECTIVE = "评估不同预处理工艺对水处理膜通量衰减的影响并给出最优参数组合";

/** One node of the chain, written the way the engine records one. */
function ideaNode(id: string, depth: number, parentId: string | null, childrenIds: string[], hypothesis: string) {
  return {
    activeExecutionId: null,
    artifactRefs: [],
    attemptCount: 0,
    childrenIds,
    completedResultHandle: null,
    createdAt: CREATED_AT,
    depth,
    hypothesis,
    id,
    insight: null,
    lastExecutionId: null,
    parentId,
    priority: 1,
    pruneReason: null,
    result: null,
    score: 0.62,
    searchStatus: "active",
    status: "done",
    updatedAt: CREATED_AT,
  };
}

/** One paused research with a chain deep enough that the drawing scrolls: the
 *  panel's own scroll position is part of what full screen must not reset. */
function ideaView() {
  return {
    graph: {
      edges: [],
      nodes: [
        ideaNode("node-1", 0, null, ["node-2"], "提高膜的亲水性可以减缓通量衰减"),
        ideaNode("node-2", 1, "node-1", ["node-3"], "亲水改性提高表面能"),
        ideaNode("node-3", 2, "node-2", ["node-4"], "接枝聚合物刷降低污染"),
        ideaNode("node-4", 3, "node-3", ["node-5"], "控制接枝密度避免堵孔"),
        ideaNode("node-5", 4, "node-4", ["node-6"], "优化清洗周期"),
        ideaNode("node-6", 5, "node-5", [], "确认长期通量稳定性"),
      ],
      objective: OBJECTIVE,
      revision: 1,
      treeId: "tree-1",
      updatedAt: CREATED_AT,
    },
    research: {
      batch: [],
      batchCompleted: 0,
      currentNodeId: "node-1",
      id: RESEARCH_ID,
      modelId: "model-1",
      objective: OBJECTIVE,
      phase: "building_tree",
      reason: null,
      round: 1,
      settings: {
        candidatesPerRound: 2,
        maxActiveDirections: 2,
        maxDepth: 3,
        maxNodes: 20,
        maxRounds: 3,
        maxSearchRounds: 2,
        maxTokens: null,
        pruneThreshold: 0.2,
      },
      status: "paused",
      tokens: 1200,
      usageKnown: true,
    },
  };
}

const locales = [
  {
    id: "zh-CN",
    fullscreen: "全屏",
    exitFullscreen: "退出全屏",
    paused: "研究已暂停",
  },
  {
    id: "en",
    fullscreen: "Full screen",
    exitFullscreen: "Exit full screen",
    paused: "Research paused",
  },
] as const;

for (const locale of locales) {
  test(`the Idea Tree panel fills the window and gives it back (${locale.id})`, async ({ page }, testInfo) => {
    await page.addInitScript(
      ([key, value]) => localStorage.setItem(key, value),
      [TOKEN_STORAGE_KEY, TOKEN] as const,
    );
    await page.addInitScript(
      ([key, value]) => localStorage.setItem(key, value),
      [LOCALE_STORAGE_KEY, locale.id] as const,
    );
    // The cards live at the foot of a conversation, so the Session carries one.
    await installMockApi(page, {
      sessions: [makeSession({
        messages: [
          { content: "研究一下膜通量衰减", createdAt: CREATED_AT, id: "message-user", role: "user" },
          { content: "研究已在后台启动，打开卡片即可看树。", createdAt: CREATED_AT, id: "message-assistant", role: "assistant" },
        ],
        title: "晶体结构分析",
      })],
    });
    // Registered after the shared mock, so these win for the two routes the panel
    // reads. The events route answers an empty stream: a paused research never
    // opens one, and an answer here would still close cleanly if it did.
    await page.route(
      (url) => url.pathname === `/api/sessions/${SESSION_ID}/idea-tree/research`,
      async (route) => {
        if (route.request().method() === "POST") {
          const body = JSON.parse(route.request().postData() ?? "{}") as { operation?: string };
          if (body.operation !== "get") return route.fulfill({ body: "{}", contentType: "application/json", status: 200 });
          return route.fulfill({ body: JSON.stringify(ideaView()), contentType: "application/json", status: 200 });
        }
        return route.fulfill({
          body: JSON.stringify({ items: [{ research: ideaView().research }] }),
          contentType: "application/json",
          status: 200,
        });
      },
    );
    await page.route(
      (url) => url.pathname === `/api/sessions/${SESSION_ID}/idea-tree/research/${RESEARCH_ID}/events`,
      (route) => route.fulfill({ body: "", contentType: "text/event-stream", status: 200 }),
    );

    await page.goto("/");
    await page.locator(".side-session-name", { hasText: "晶体结构分析" }).click();
    const card = page.locator(".idea-run-card");
    await expect(card).toBeVisible();
    await card.click();

    const panel = page.locator(".idea-panel");
    await expect(panel).toBeVisible();
    await expect(panel.locator(".idea-tree-node-button")).toHaveCount(6);
    const viewport = page.viewportSize();
    if (viewport === null) throw new Error("the viewport was not measured");
    const column = await panel.boundingBox();
    if (column === null) throw new Error("the panel's column was not measured");
    expect(column.width).toBeLessThan(viewport.width);
    await page.screenshot({ path: testInfo.outputPath(`idea-fullscreen-${locale.id}-before.png`) });

    // A node is selected before the mode changes, and the drawing is scrolled
    // after it: both are what the round trip must hand back. The root node sits
    // at the top of the drawing, so selecting it does not scroll the tree — the
    // position this spec then checks is the reader's, not the click's.
    const rootNode = panel.locator('.idea-tree-node-button[title="提高膜的亲水性可以减缓通量衰减"]');
    await rootNode.click();
    await expect(rootNode).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".idea-node-detail")).toBeVisible();
    const tree = page.locator(".idea-tree");
    const scrollable = await tree.evaluate((element) => ({ client: element.clientHeight, content: element.scrollHeight }));
    expect(scrollable.content).toBeGreaterThan(scrollable.client);
    const toggle = page.getByRole("button", { name: locale.fullscreen, exact: true });
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await toggle.click();
    const exit = page.getByRole("button", { name: locale.exitFullscreen, exact: true });
    await expect(exit).toHaveAttribute("aria-pressed", "true");
    await expect(exit).toBeFocused();
    await expect(panel).toHaveClass(/is-fullscreen/);
    await page.screenshot({ path: testInfo.outputPath(`idea-fullscreen-${locale.id}-after.png`) });

    // #2408: full screen fits the whole tree, not just the width — a chain too
    // tall for the column is scaled by the height too, so its drawn height
    // shrinks below the column's width-fit height (`scrollable.content`). The
    // rescale lands through a ResizeObserver, so the assertion polls until it.
    await expect.poll(async () => tree.evaluate((element) => element.scrollHeight))
      .toBeLessThan(scrollable.content);
    await expect(page.locator(".idea-tree-node-button")).toHaveCount(6);

    // Whatever the window is, the sheet is exactly it. The toggle does not
    // narrow the panel to a fixed size.
    for (const [width, height] of [[1280, 720], [1440, 900], [1600, 900]] as const) {
      await page.setViewportSize({ width, height });
      const box = await panel.boundingBox();
      if (box === null) throw new Error(`the full-screen sheet was not measured at ${width}x${height}`);
      expect([Math.round(box.x), Math.round(box.y)]).toEqual([0, 0]);
      expect([Math.round(box.width), Math.round(box.height)]).toEqual([width, height]);
      await expect(page.locator(".idea-tree-node-button")).toHaveCount(6);
      await expect.poll(async () => tree.evaluate((element) => element.scrollHeight))
        .toBeLessThan(scrollable.content);
    }
    // 720px is below the shell's breakpoint that hides `.workspace-panel`
    // (shell.css). The sheet is the mode, not the column, so both the host and
    // the panel still cover the window and both header controls stay reachable.
    await page.setViewportSize({ width: 720, height: 700 });
    const host = page.locator(".workspace-panel");
    await expect(host).toBeVisible();
    const hostBox = await host.boundingBox();
    if (hostBox === null) throw new Error("the lifted host was not measured");
    expect([Math.round(hostBox.x), Math.round(hostBox.y), Math.round(hostBox.width), Math.round(hostBox.height)])
      .toEqual([0, 0, 720, 700]);
    await expect(exit).toBeVisible();
    const narrowed = await panel.boundingBox();
    if (narrowed === null) throw new Error("the narrowed full-screen sheet was not measured");
    expect([Math.round(narrowed.x), Math.round(narrowed.y)]).toEqual([0, 0]);
    expect([Math.round(narrowed.width), Math.round(narrowed.height)]).toEqual([720, 700]);
    await expect(page.locator(".idea-panel-progress")).toContainText(locale.paused);
    // The narrow full screen still scales by the height: the drawn height stays
    // below the width-fit height even below the shell's breakpoint.
    await expect.poll(async () => tree.evaluate((element) => element.scrollHeight))
      .toBeLessThan(scrollable.content);

    // Escape is the second way out: the panel goes back to its column, the
    // toggle says 全屏 again, and the tree and its node are the same ones. The
    // window goes back to its original size first, because at 720px the shell
    // hides the column the panel belongs to — leaving the mode there would only
    // prove that the column is hidden.
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.keyboard.press("Escape");
    await expect(panel).not.toHaveClass(/is-fullscreen/);
    const restored = page.getByRole("button", { name: locale.fullscreen, exact: true });
    await expect(restored).toBeFocused();
    const back = await panel.boundingBox();
    if (back === null) throw new Error("the restored column was not measured");
    expect(back.width).toBeLessThan(viewport.width);
    expect([Math.round(back.x), Math.round(back.y)]).toEqual([Math.round(column.x), Math.round(column.y)]);
    await expect(page.locator(".idea-tree-node-button")).toHaveCount(6);
    await expect(page.locator(".idea-panel-progress")).toContainText(locale.paused);
    // The panel was not rebuilt: the node is still selected and its detail still
    // reads. Leaving full screen returns to width fit, so the drawing's height is
    // back to the column's.
    await expect(rootNode).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".idea-node-detail")).toBeVisible();
    await expect.poll(async () => tree.evaluate((element) => element.scrollHeight))
      .toBe(scrollable.content);
  });
}
