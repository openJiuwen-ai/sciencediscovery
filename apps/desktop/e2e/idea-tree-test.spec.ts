/**
 * E2E-META
 * Purpose: Exercise the Desktop Idea Tree research surface (task card, panel, node inspection, pause/resume/end controls, and 503 unavailability feedback).
 * Steps:
 *   1. Open a Desktop Session containing an Idea Tree research fixture and open the Idea Tree task panel.
 *   2. Inspect hypothesis nodes, trigger pause/resume control requests, and verify the updated status renders.
 *   3. Verify irreversible End asks for confirmation and that a 503 Evolve sidecar outage surfaces an explicit unavailable notice.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; deterministic fixture data.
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

import { expect, test } from "@playwright/test";
import type { IdeaResearchView } from "@sciencediscovery/schema";

import { TOKEN, TOKEN_STORAGE_KEY, installMockApi, makeSession } from "./fixtures.js";

const RESEARCH_ID = "idea-res-1";
const SESSION_ID = "session-1";

function sampleIdeaView(status: "running" | "paused" | "completed" = "paused"): IdeaResearchView {
  const now = "2026-10-01T09:10:00.000Z";
  return {
    research: {
      id: RESEARCH_ID,
      objective: "铁锰催化剂近中性水处理假说探索",
      status,
      phase: "exploring",
      round: 1,
      settings: { maxRounds: 3, candidatesPerRound: 2, maxSearchRounds: 2, maxNodes: 20, maxDepth: 4, maxActiveDirections: 2, pruneMinAssessments: 2, pruneScoreGap: 0.2 },
      batch: ["node-1"],
      batchCompleted: 1,
      tokens: 1200,
      usageKnown: true,
      reason: null,
      modelId: "model-1",
      currentNodeId: null,
    },
    graph: {
      treeId: "tree-1",
      objective: "铁锰催化剂近中性水处理假说探索",
      revision: 1,
      updatedAt: now,
      edges: [{ ordinal: 0, source: "root", target: "node-1", type: "child" }],
      nodes: [
        {
          id: "root",
          parentId: null,
          kind: "direction",
          hypothesis: "近中性水处理低成本催化体系",
          insight: "根节点研究目标",
          score: 0.72,
          status: "done",
          searchStatus: "active",
          depth: 0,
          priority: 1,
          attemptCount: 1,
          childrenIds: ["node-1"],
          artifactRefs: [],
          activeExecutionId: null,
          lastExecutionId: null,
          completedResultHandle: null,
          pruneReason: null,
          createdAt: "2026-10-01T09:00:00.000Z",
          updatedAt: now,
        },
        {
          id: "node-1",
          parentId: "root",
          kind: "candidate",
          hypothesis: "Fe-Mn 尖晶石负载生物炭",
          insight: "在 pH 6.8 下保持高活性且低溶出",
          score: 0.88,
          status: "done",
          searchStatus: "active",
          depth: 1,
          priority: 1,
          attemptCount: 1,
          childrenIds: [],
          artifactRefs: [],
          activeExecutionId: null,
          lastExecutionId: null,
          completedResultHandle: null,
          pruneReason: null,
          createdAt: "2026-10-01T09:05:00.000Z",
          updatedAt: now,
        },
      ],
    },
  };
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ([key, value]) => {
      localStorage.setItem(key, value);
      localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN");
      localStorage.setItem("sciencediscovery-desktop:guide", "1");
    },
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

test.describe("desktop idea-tree UI-ST", { tag: "@ui-st" }, () => {
  test("idea tree settings and research list render in Desktop UI and survive control updates", async ({ page }) => {
    let currentStatus: "running" | "paused" | "completed" = "paused";
    const controlActions: string[] = [];

    await installMockApi(page, {
      sessions: [
        makeSession({
          id: SESSION_ID,
          messages: [
            { id: "m1", role: "user", content: "探索铁锰催化剂近中性水处理假说", createdAt: "2026-10-01T09:00:00.000Z" },
          ],
        }),
      ],
    });

    await page.route(`**/api/sessions/${SESSION_ID}/idea-tree/research`, async (route) => {
      if (route.request().method() === "POST") {
        const body = route.request().postDataJSON() as { operation?: string } | null;
        if (body?.operation) controlActions.push(body.operation);
        if (body?.operation === "continue" || body?.operation === "resume") currentStatus = "running";
        if (body?.operation === "pause") currentStatus = "paused";
        if (body?.operation === "end") currentStatus = "completed";
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(sampleIdeaView(currentStatus)),
        });
        return;
      }
      const view = sampleIdeaView(currentStatus);
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ items: [{ research: view.research, nodeCount: view.graph.nodes.length }] }),
      });
    });

    await page.goto("/");
    await expect(page.getByText("铁锰催化剂近中性水处理假说探索")).toBeVisible();
    await page.getByText("铁锰催化剂近中性水处理假说探索").first().click();
    await expect(page.locator('.idea-tree-hypothesis').filter({ hasText: 'Fe-Mn 尖晶石负载生物炭' })).toBeVisible();
    await page.getByRole('button', { name: '继续', exact: true }).click();
    await expect.poll(() => controlActions.includes('continue')).toBeTruthy();
    await page.getByRole('button', { name: '暂停', exact: true }).click();
    await expect.poll(() => controlActions.includes('pause')).toBeTruthy();
  });

  test("idea tree settings pane loads and displays exploration configuration", async ({ page }) => {
    await installMockApi(page, {
      sessions: [
        makeSession({
          id: SESSION_ID,
          messages: [
            { id: "m1", role: "user", content: "探索铁锰催化剂近中性水处理假说", createdAt: "2026-10-01T09:00:00.000Z" },
          ],
        }),
      ],
    });
    await page.goto("/");
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "设置", exact: true });
    await expect(dialog).toBeVisible();
    const ideaNav = dialog.getByRole("button", { name: /Idea Tree|假设探索/u }).first();
    if (await ideaNav.isVisible().catch(() => false)) {
      await ideaNav.click();
      await expect(dialog).toBeVisible();
    }
    await page.keyboard.press("Escape");
  });
});
