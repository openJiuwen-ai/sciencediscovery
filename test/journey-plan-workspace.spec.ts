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

import { expect } from "@playwright/test";

import { test } from "./helpers/e2e.ts";
import {
  cleanupJourney,
  createProjectAndSession,
  openProjectSession,
  scriptedModel,
  sendUserMessage,
  waitForRunTerminal,
} from "./helpers/journeys.ts";

// Static suite metadata is inherited by each framework-expanded journey.
test.describe("journey-plan-workspace.spec", { tag: ["@isolation:session", "@category:e2e", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@sandbox:bubblewrap"] }, () => {

/**
 * E2E-META
 * Purpose: The Workspace shows independent current Plans for the main Agent and multiple Subagents, and clearing one Plan removes only that card.
 * Steps:
 *   1. Prepare a local scripted model whose main Agent declares a Plan and delegates two sequential Subagents.
 *   2. Let each Subagent declare its own Plan, then inspect all three cards and the main Plan's step-state icons in Workspace Tasks.
 *   3. Let the main Agent clear its Plan and verify both Subagent cards remain while the main card disappears.
 *   4. Reload the Session and verify the same two-card projection is rebuilt from the persisted Run Event Stream.
 * Environment: Isolated local stack at E2E_BASE_URL with a journey-owned Project/Session.
 * Type: mocked
 * LLM: journey-owned OpenAI-compatible HTTP stub on 127.0.0.1; main/subagent routing uses the general-purpose preset system marker.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none — non-local browser requests are aborted.
 * Credentials: E2E_API_TOKEN for the isolated local API only; the stub token has no external access.
 * CostSideEffects: no external cost; temporary model and Project records are deleted in finally.
 */
test("Workspace projects main and Subagent Plans independently", { tag: "@mocked" }, async ({ journey, page }) => {
  test.setTimeout(180_000);
  // Planning is JiuwenSwarm's own todo list, which the run shows as its Plan: todo_create starts the first item,
  // todo_modify moves statuses, and deleting every item clears the Plan. Delegation stays ScienceDiscovery's `task`.
  const productPlan = process.env.CI_E2E_BACKEND === "hyperbot";
  const longSource = `https://example.test/research/${"a".repeat(140)}`;
  const mainTodos = [
    { id: "scope", content: `Define the review scope using ${longSource}`, activeForm: "Defining the review scope", description: "Fix what the review covers." },
    { id: "delegate", content: "Delegate evidence checks", activeForm: "Delegating evidence checks", description: "Hand each source to its own worker." },
    { id: "synthesize", content: "Synthesize findings", activeForm: "Synthesizing findings", description: "Combine both checks into one answer." },
  ];
  const plan = (steps: Array<{ step: string; status: "pending" | "in_progress" | "completed" }>, delayMs?: number) => ({
    tool: "update_plan", arguments: { plan: steps }, delayMs,
  });
  const mainSteps = mainTodos.map(({ content }) => content);
  const delegatedTodo = { id: "inspect", content: "Inspect delegated evidence", activeForm: "Inspecting delegated evidence", description: "Read the assigned source." };
  const stub = await scriptedModel([
    productPlan ? plan(mainSteps.map((step, index) => ({ step, status: index === 0 ? "in_progress" : "pending" })))
      : { arguments: { call_goal: "Coordinate two independent evidence checks", tasks: mainTodos }, tool: "todo_create" },
    productPlan ? plan(mainSteps.map((step, index) => ({ step, status: index === 0 ? "completed" : index === 1 ? "in_progress" : "pending" }))) : {
      arguments: { action: "update", todos: [{ id: "scope", status: "completed" }, { id: "delegate", status: "in_progress" }] },
      tool: "todo_modify",
    },
    {
      arguments: {
        description: "Evidence check alpha",
        prompt: "Inspect evidence source alpha and report completion.",
        subagent_type: "general-purpose",
        timeout_seconds: 60,
      },
      tool: "task",
    },
    {
      arguments: {
        description: "Evidence check beta",
        prompt: "Inspect evidence source beta and report completion.",
        subagent_type: "general-purpose",
        timeout_seconds: 60,
      },
      tool: "task",
    },
    productPlan ? plan([], 12_000) : { arguments: { action: "delete", ids: mainTodos.map((todo) => todo.id) }, delayMs: 12_000, tool: "todo_modify" },
    { text: "Both delegated evidence checks are complete." },
  ], [
    productPlan ? plan([{ step: delegatedTodo.content, status: "in_progress" }]) : {
      arguments: {
        call_goal: "Inspect the delegated evidence source",
        tasks: [delegatedTodo],
      },
      tool: "todo_create",
    },
    productPlan ? plan([{ step: delegatedTodo.content, status: "completed" }])
      : { arguments: { action: "update", todos: [{ id: delegatedTodo.id, status: "completed" }] }, tool: "todo_modify" },
    { text: "The delegated evidence check is complete." },
  ]);
  const fixture = await createProjectAndSession(page, {
    approvalMode: "always_allow",
    model: {
      apiToken: stub.apiToken,
      baseUrl: stub.baseUrl,
      model: stub.model,
      name: `Plan workspace model ${Date.now()}`,
    },
    projectName: `Plan workspace ${Date.now()}`,
    sessionTitle: `Independent Plans ${Date.now()}`,
  });

  journey.scenario({
    goal: "A researcher can follow the main Agent and two delegated workers as separate Plans in the Workspace.",
    preconditions: [
      "An isolated local stack and journey-owned Project/Session are available",
      "A local scripted model declares one main Plan, two Subagent Plans, and then clears only the main Plan",
    ],
  });

  const workspace = page.locator("aside.workspace-panel");
  const tasks = workspace.locator("details.workspace-plan-section");
  const cards = tasks.locator("article.plan-card");
  let runId = "";
  const ensureWorkspaceVisible = async () => {
    if (!await workspace.count()) {
      await page.getByRole("button", { name: /^(Show workspace|显示工作区)$/ }).click();
    }
    await expect(workspace).toBeVisible();
    const folder = workspace.locator('[data-folder="tasks"]');
    if (await folder.getAttribute("open") === null) await folder.locator(":scope > summary").click();
  };

  try {
    await journey.step(
      "Run a main Plan with two delegated Plans",
      "Workspace Tasks shows three independent cards while the main Plan remains active.",
      async () => {
        await openProjectSession(page, fixture);
        await ensureWorkspaceVisible();
        runId = (await sendUserMessage(
          page,
          fixture.session.id,
          "Coordinate two independent evidence checks and track each Plan.",
        )).id;
        await expect(cards).toHaveCount(3, { timeout: 60_000 });
        if (await tasks.getAttribute("open") === null) await tasks.locator(":scope > summary").click();
        await expect(cards.filter({ hasText: "Plan · main" })).toHaveCount(1);
        await expect(cards.filter({ hasText: "Plan · subagent:" })).toHaveCount(2);
        await expect(tasks.locator("summary .fold-meta")).toHaveText("3");

        const mainCard = cards.filter({ hasText: "Plan · main" });
        await mainCard.getByRole("button").click();
        await expect(mainCard.locator(".plan-item-status.completed")).toHaveCount(1);
        await expect(mainCard.locator(".plan-item-status.in_progress")).toHaveCount(1);
        await expect(mainCard.locator(".plan-item-status.pending")).toHaveCount(1);
        // Check the active Plan before it is cleared. Unbroken task text must
        // wrap inside the card instead of overflowing the clipped Tasks fold.
        const originalViewport = page.viewportSize();
        for (const viewport of [{ width: 1366, height: 768 }, { width: 390, height: 844 }]) {
          await page.setViewportSize(viewport);
          for (const width of [260, 320]) {
            await workspace.evaluate((el, width) => { el.style.width = `${width}px`; el.style.maxWidth = `${width}px`; }, width);
            const layout = await mainCard.evaluate((el) => {
              const panel = el.closest(".workspace-panel")!.getBoundingClientRect();
              const card = el.getBoundingClientRect();
              const selectors = [".plan-card-label strong", ".plan-card-label small", ".plan-card-heading > i", ".plan-card-body", ".plan-card-body p", ".plan-item-list li > span:last-child"];
              const nodes = selectors.flatMap(selector => Array.from(el.querySelectorAll(selector)));
              return {
                cardInside: card.left >= panel.left && card.right <= panel.right,
                contentInside: nodes.every(node => {
                  const rect = node.getBoundingClientRect();
                  return rect.left >= card.left && rect.right <= card.right && (node.matches("strong") || node.scrollWidth <= node.clientWidth + 1);
                }),
                step: el.querySelector(".plan-item-list li > span:last-child")?.textContent,
              };
            });
            expect(layout.cardInside).toBe(true);
            expect(layout.contentInside).toBe(true);
            expect(layout.step).toContain(longSource);
          }
        }
        await workspace.evaluate(el => { el.style.removeProperty("width"); el.style.removeProperty("max-width"); });
        if (originalViewport) await page.setViewportSize(originalViewport);
      },
    );

    await journey.step(
      "Clear only the main Plan",
      "The main card disappears, while both Subagent cards and their aggregate remain visible.",
      async () => {
        await expect(cards).toHaveCount(2, { timeout: 30_000 });
        await expect(cards.filter({ hasText: "Plan · main" })).toHaveCount(0);
        await expect(cards.filter({ hasText: "Plan · subagent:" })).toHaveCount(2);
        await expect(tasks.locator("summary .fold-meta")).toHaveText("2");
      },
    );

    await journey.step(
      "Reload the completed Run",
      "The persisted event stream rebuilds the same two Subagent Plan cards without restoring the cleared main Plan.",
      async () => {
        expect(runId).toBeTruthy();
        expect((await waitForRunTerminal(page, fixture.session.id, runId)).status).toBe("completed");
        await page.reload();
        await ensureWorkspaceVisible();
        await expect(cards).toHaveCount(2);
        if (await tasks.getAttribute("open") === null) await tasks.locator(":scope > summary").click();
        await expect(cards).toHaveClass(["plan-card recorded", "plan-card recorded"]);
        await expect(cards.locator(".plan-card-heading > i")).toHaveText(["Completed", "Completed"]);
        await expect(cards.locator(".plan-card-label small")).toHaveText(["1/1 completed", "1/1 completed"]);
        await expect(cards.filter({ hasText: "Plan · main" })).toHaveCount(0);
        await expect(cards.filter({ hasText: "Plan · subagent:" })).toHaveCount(2);
      },
    );
    await journey.step("Read long Plan names in a narrow Workspace", "Titles truncate with the full name on hover; status badges stay on one line and do not overlap.", async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      await ensureWorkspaceVisible();
      if (await tasks.getAttribute("open") === null) await tasks.locator(":scope > summary").click();
      for (const card of await cards.all()) {
        const layout = await card.evaluate((el) => {
          const title = el.querySelector(".plan-card-label strong")!;
          const badge = el.querySelector(".plan-card-heading > i")!;
          return { titleRight: title.getBoundingClientRect().right, badgeLeft: badge.getBoundingClientRect().left,
            titleOverflow: getComputedStyle(title).textOverflow, badgeWhiteSpace: getComputedStyle(badge).whiteSpace,
            fullTitle: title.getAttribute("title"), text: title.textContent };
        });
        expect(layout.titleRight).toBeLessThan(layout.badgeLeft);
        expect(layout.titleOverflow).toBe("ellipsis");
        expect(layout.badgeWhiteSpace).toBe("nowrap");
        expect(layout.fullTitle).toBe(layout.text);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await tasks.scrollIntoViewIfNeeded();
    });
  } finally {
    await cleanupJourney(page, fixture).catch(() => undefined);
    await stub.stop();
  }
});

});
