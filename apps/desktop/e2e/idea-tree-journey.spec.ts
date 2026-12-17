/**
 * E2E-META
 * Purpose: The core Idea Tree journey through the default desktop UI: read the saved
 *   parameters in 设置, send the `/idea-tree` command from a Session, watch the research
 *   the agent started open in the task panel, read a round and one node's detail, pause
 *   and resume it from the panel, and reload into the same tree.
 * Steps:
 *   1. Open 设置 → 研究思路树 and read the saved parameters.
 *   2. Send `/idea-tree <task>` from the composer; the parameters card opens.
 *   3. Confirm the card, send the token it seeds, and read the command that left.
 *   4. The research the agent created opens the task panel; read the round and the batch.
 *   5. Select the root node and read its design, score and insight.
 *   6. Pause, resume, pause again; the panel's progress follows the engine.
 *   7. Reload, reopen the card, and the tree with its paused state is back.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; the research is fixture data, not a model call.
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
 * #2090 I09: the Idea Tree journey on the desktop app as a reader walks it.
 *
 * Every step goes through the surface the app offers: the settings pane, the composer
 * and its parameters card, the card at the foot of the answer, and the panel's own
 * controls. The research is a recorded one — the engine creates it during the agent's
 * turn, so the mock starts it when the command leaves and then answers the list, the
 * `get` and the two controls the panel sends. Nothing here reaches a model.
 */
import { expect, test } from "@playwright/test";

import { CREATED_AT, TOKEN, TOKEN_STORAGE_KEY, installMockApi, makeSession } from "./fixtures.js";
import { sessionSettingsDetails } from "./session-settings-fixture.js";

const SESSION_ID = "session-1";
const RESEARCH_ID = "research-1";
const OBJECTIVE = "评估不同预处理工艺对水处理膜通量衰减的影响，并给出最优参数组合";
const ROOT_HYPOTHESIS = "提高膜的亲水性可以减缓通量衰减";
const ROOT_DESIGN = "以聚醚砜为基底接枝两性离子聚合物刷，接触角目标 35°。";
const ROOT_INSIGHT = "亲水改性在 0.1 MPa 下把通量衰减从 38% 降到 12%，但接枝密度超过 0.8 链/nm² 后堵孔重新出现。";

const SETTINGS = {
  aggregatorSystemPrompt: "",
  designSystemPrompt: "",
  explorationIntensity: "standard",
  maxDepth: 5,
  maxNodes: 120,
  maxTokens: null,
  propagateInsightSystemPrompt: "",
  scoreDirection: "maximize",
  templateId: "scientific-hypothesis-general/v1",
};

/** One node of the chain, written the way the engine records one. */
function ideaNode(
  id: string,
  depth: number,
  parentId: string | null,
  childrenIds: string[],
  hypothesis: string,
  extra: Record<string, unknown> = {},
) {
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
    stages: undefined as Record<string, unknown> | undefined,
    status: "done",
    updatedAt: CREATED_AT,
    ...extra,
  };
}

/** The tree the first round grew: one root and five children down the chain. */
function ideaGraph() {
  return {
    edges: [],
    nodes: [
      ideaNode("node-1", 0, null, ["node-2"], ROOT_HYPOTHESIS, {
        insight: ROOT_INSIGHT,
        score: 0.81,
        stages: {
          aggregate: { score: 0.81, text: "三种预处理里只有亲水改性同时改善通量与污染恢复率。" },
          design: { text: ROOT_DESIGN },
        },
      }),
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
  };
}

test("the Idea Tree journey runs from 设置 to a reloaded tree", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );

  /** Set when the command leaves the composer: the engine creates the research during
   *  the turn the command starts, so the list is empty until then. */
  let started = false;
  let status: "running" | "paused" = "running";
  const operations: string[] = [];
  let sentPrompt: string | undefined;
  const view = () => ({
    graph: ideaGraph(),
    research: {
      batch: ["candidate-1", "candidate-2"],
      batchCompleted: 2,
      currentNodeId: "node-2",
      id: RESEARCH_ID,
      modelId: "model-1",
      objective: OBJECTIVE,
      phase: "building_tree",
      reason: null,
      round: 1,
      settings: {
        candidatesPerRound: 2,
        maxActiveDirections: 2,
        maxDepth: 5,
        maxNodes: 120,
        maxRounds: 3,
        maxSearchRounds: 2,
        maxTokens: null,
        pruneThreshold: 0.2,
      },
      status,
      tokens: 1200,
      usageKnown: true,
    },
  });

  await installMockApi(page, {
    // The card lives at the foot of an answer, so the Session carries one: the command
    // is a message the agent acts on, and this is the turn it answered.
    sessions: [makeSession({
      id: SESSION_ID,
      messages: [
        { content: "研究一下膜通量衰减", createdAt: CREATED_AT, id: "message-user", role: "user" },
        { content: "研究已在后台启动，打开卡片即可看树。", createdAt: CREATED_AT, id: "message-assistant", role: "assistant" },
      ],
      title: "晶体结构分析",
    })],
  });

  // Registered after the shared mock, so these win for the routes they name. The
  // settings pane reads the deployment parameters; the command's own POST is watched
  // and then handed back to the fixture, which answers the turn.
  await page.route("**/api/settings/idea-tree", (route) => route.fulfill({ json: SETTINGS }));
  // The parameters card opens on the values in force, which is the deployment's plus
  // whatever this conversation pinned. Nothing is pinned here, so the two agree.
  await page.route("**/api/sessions/session-1/settings", (route) => route.fulfill({ json: sessionSettingsDetails() }));
  await page.route("**/api/sessions/session-1/messages", async (route) => {
    if (route.request().method() === "POST") {
      started = true;
      const body = JSON.parse(route.request().postData() ?? "{}") as { content?: string };
      sentPrompt = body.content;
    }
    await route.fallback();
  });
  await page.route(
    (url) => url.pathname === `/api/sessions/${SESSION_ID}/idea-tree/research`,
    async (route) => {
      const request = route.request();
      if (request.method() === "POST") {
        const body = JSON.parse(request.postData() ?? "{}") as { operation?: string };
        if (body.operation === "pause" || body.operation === "continue") {
          operations.push(body.operation);
          status = body.operation === "continue" ? "running" : "paused";
        }
        return route.fulfill({ json: view() });
      }
      return route.fulfill({ json: { items: started ? [{ research: view().research }] : [] } });
    },
  );
  // A paused research opens no stream; a running one opens this and the mock closes it
  // at once, which is what the service does when there is nothing further to send.
  await page.route(
    (url) => url.pathname === `/api/sessions/${SESSION_ID}/idea-tree/research/${RESEARCH_ID}/events`,
    (route) => route.fulfill({ body: "", contentType: "text/event-stream", status: 200 }),
  );

  await page.goto("/");

  // 1. The pane is the default entry for the parameters, and it shows what is saved.
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "设置" });
  await expect(settings).toBeVisible();
  await settings.getByRole("button", { name: "研究思路树", exact: true }).click();
  await expect(settings.getByLabel("最大深度", { exact: true })).toHaveValue("5");
  await expect(settings.getByLabel("最大节点数", { exact: true })).toHaveValue("120");
  await page.keyboard.press("Escape");
  await expect(settings).toBeHidden();

  // 2. The command is typed where a question goes. It does not leave: the parameters
  // card opens on it first.
  await page.locator(".side-session-name", { hasText: "晶体结构分析" }).click();
  await page.getByRole("textbox").first().fill(`/idea-tree ${OBJECTIVE}`);
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const parameters = page.getByRole("dialog", { name: "研究思路树参数" });
  await expect(parameters).toBeVisible();
  await expect(parameters.getByLabel("最大深度", { exact: true })).toHaveValue("5");

  // 3. Confirming writes this conversation's parameters and seeds the token; the
  // reader's send is the one that leaves, and it carries the command and the task.
  await parameters.getByRole("button", { name: "确定", exact: true }).click();
  await expect(parameters).toBeHidden();
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect.poll(() => sentPrompt).toContain("/idea-tree");
  expect(sentPrompt).toContain(OBJECTIVE);

  // 4. The research the command started opens the task panel by itself, and the round
  // it has already run is what the progress line reads.
  const panel = page.locator(".idea-panel");
  await expect(panel).toBeVisible({ timeout: 30_000 });
  await expect(panel.locator(".idea-tree-node-button")).toHaveCount(6);
  const progress = panel.locator(".idea-panel-progress");
  await expect(progress).toContainText("进行中");
  await expect(progress).toContainText("第 1 轮");
  await expect(progress).toContainText("本轮 2/2");

  // 5. A node opens its detail: the design the round produced, its score and the
  // insight recorded with it.
  const root = panel.locator(`.idea-tree-node-button[title="${ROOT_HYPOTHESIS}"]`);
  await root.click();
  await expect(root).toHaveAttribute("aria-pressed", "true");
  const detail = page.locator(".idea-node-detail");
  await expect(detail).toBeVisible();
  await expect(detail).toContainText(ROOT_DESIGN);
  await expect(detail).toContainText(ROOT_INSIGHT);
  await expect(detail).toContainText("0.81");
  await page.screenshot({ path: testInfo.outputPath("idea-tree-journey-round.png") });

  // 6. The two controls are the engine's, and the panel reads the state each answer
  // came back with rather than guessing.
  await panel.getByRole("button", { name: "暂停", exact: true }).click();
  await expect.poll(() => operations).toEqual(["pause"]);
  await expect(progress).toContainText("已暂停");
  await panel.getByRole("button", { name: "继续", exact: true }).click();
  await expect.poll(() => operations).toEqual(["pause", "continue"]);
  await expect(progress).toContainText("进行中");
  await panel.getByRole("button", { name: "暂停", exact: true }).click();
  await expect.poll(() => operations).toEqual(["pause", "continue", "pause"]);
  await expect(progress).toContainText("已暂停");
  await page.screenshot({ path: testInfo.outputPath("idea-tree-journey-paused.png") });

  // 7. Coming back is the card's own entry: the same tree, still paused, with every
  // node it had.
  await page.reload();
  const row = page.locator(".side-session-name", { hasText: "晶体结构分析" });
  await expect(row).toBeVisible();
  await row.click();
  const card = page.locator(".idea-run-card");
  await expect(card).toBeVisible();
  await expect(card).toContainText("已暂停");
  await card.click();
  const reopened = page.locator(".idea-panel");
  await expect(reopened).toBeVisible();
  await expect(reopened.locator(".idea-tree-node-button")).toHaveCount(6);
  await expect(reopened.locator(".idea-panel-progress")).toContainText("已暂停");
  await expect(reopened.locator(".idea-panel-progress")).toContainText("第 1 轮");
});
