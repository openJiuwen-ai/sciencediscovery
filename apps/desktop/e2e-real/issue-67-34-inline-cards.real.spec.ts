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

import { expect, test as base, type Page, type TestInfo } from "@playwright/test";
import type {
  ArtifactVersionProvenance,
  PlanSnapshot,
  SessionArtifactOutput,
  SessionRunEvent,
  Subagent,
} from "@sciencediscovery/schema";

import { writeCaseMetrics } from "../../../test/helpers/case-measurements.ts";
import { realModelThinking } from "../../../test/helpers/real-model-thinking.ts";
import {
  api,
  cleanupFixture,
  createFixture,
  openSession,
  requireEnv,
  requireModelSource,
  requireStack,
  seedToken,
  sendMessage,
  showSidebar,
  waitForRun,
  type RealFixture,
  type RealRun,
} from "./support.js";

const realTags = { tag: ["@real", "@model:real", "@tier:l4"] };
const uiTimeout = 60_000;
const planPrompt =
  "请先用 todo_create 创建恰好两项任务的计划（第一项：启动 subagent 回答 2+2；第二项：汇报结果），然后调用 task 工具启动 subagent，最后用一句话汇报。";
const planFollowUp = "第二轮：直接回答 1+1 等于几。不要创建新计划，也不要启动 subagent。";
const artifactFollowUp = "第三轮：直接回答 1+1 等于几，不要写任何文件。";

const test = base.extend<{ inlineCards: RealFixture }>({
  inlineCards: async ({ page }, use, info) => {
    requireEnv(info, "E2E_API_TOKEN");
    requireModelSource(info);
    await requireStack(info);
    await seedToken(page);

    const fixture = await createFixture(page, { approvalMode: "always_allow" });
    try {
      await api(page, sessionPath(fixture), { data: realModelThinking(), method: "PATCH" });
      await openSession(page, fixture);
      await use(fixture);
    } finally {
      try {
        await writeCaseMetrics(page.request, info, fixture.session.id);
      } finally {
        await cleanupFixture(fixture);
      }
    }
  },
});

function sessionPath(fixture: RealFixture): string {
  return `/api/sessions/${encodeURIComponent(fixture.session.id)}`;
}

function eventsPath(fixture: RealFixture, run: RealRun): string {
  return `${sessionPath(fixture)}/runs/${encodeURIComponent(run.id)}/events`;
}

async function completedTurn(page: Page, fixture: RealFixture, prompt: string): Promise<RealRun> {
  const run = await sendMessage(page, fixture.session.id, prompt);
  const terminal = await waitForRun(page, fixture.session.id, run.id, 420_000);
  expect(terminal, `persisted result of run ${run.id}`).toMatchObject({ prompt, status: "completed" });
  await expect(page.getByRole("button", { name: /^(停止|Stop)$/ })).toBeHidden({ timeout: uiTimeout });
  await expect(page.locator("#composer-textarea")).toBeEditable({ timeout: uiTimeout });
  return terminal;
}

async function mainPlans(page: Page, fixture: RealFixture, run: RealRun): Promise<PlanSnapshot[]> {
  const events = await api<SessionRunEvent[]>(page, eventsPath(fixture, run));
  return events.flatMap(({ event }) =>
    event.type === "plan.updated" && event.plan.agentId === "main" ? [event.plan] : []);
}

async function selectSession(page: Page, fixture: RealFixture) {
  const row = page.locator(".side-session").filter({
    has: page.getByText(fixture.session.title, { exact: true }),
  });
  await row.click();
  await expect(page.locator(".task-head-title")).toHaveText(fixture.session.title);
}

async function reloadSession(page: Page, fixture: RealFixture, runs: RealRun[]) {
  // An answer-only turn can look the same with a stored answer fallback.
  // Observe Desktop reading each finished run's replay after the page resets.
  const replayReads = runs.map((run) => page.waitForResponse(
    (response) => response.request().method() === "GET"
      && new URL(response.url()).pathname === eventsPath(fixture, run),
    { timeout: uiTimeout },
  ));
  const [, responses] = await Promise.all([
    (async () => {
      await page.reload();
      // The subagent detail opened earlier lives in the right panel, and that
      // preference outlives the reload; ask the column back before selecting.
      await showSidebar(page);
      await selectSession(page, fixture);
    })(),
    Promise.all(replayReads),
  ]);
  for (const [index, response] of responses.entries()) {
    expect(response.ok(), response.url()).toBe(true);
    expect(await response.json()).toContainEqual(expect.objectContaining({
      event: expect.objectContaining({ type: "run.completed" }),
      runId: runs[index]!.id,
      sessionId: fixture.session.id,
    }));
  }
}

function transcript(page: Page) {
  return page.locator(".conversation > .messages");
}

async function expectTurnOrder(page: Page, expected: string[]) {
  const rows = transcript(page).locator(
    ":scope > .message.user, :scope > .message.assistant:not(.is-notice, .is-divider), :scope > .turn-artifacts",
  );
  await expect.poll(() => rows.evaluateAll((elements) => elements.map((row) => {
    if (row.matches(".message.user")) return row.querySelector(".text")?.textContent?.trim();
    if (row.matches(".turn-artifacts")) {
      return Array.from(row.querySelectorAll(".turn-artifact-name"), (name) => name.textContent?.trim()).join(", ");
    }
    return row.querySelector(".subagent-line") ? "assistant with subagent" : "assistant";
  })), { message: "transcript turns and their attached records in display order", timeout: uiTimeout }).toEqual(expected);
}

async function screenshot(page: Page, info: TestInfo, name: string) {
  await page.screenshot({ path: info.outputPath(name), fullPage: true });
}

test.describe("issue-67-34-inline-cards.spec", {
  tag: ["@category:e2e", "@os:linux", "@arch:amd64", "@sandbox:bubblewrap"],
}, () => {
  test.describe.configure({ timeout: 900_000 });

  /**
   * E2E-META
   * Purpose: A real two-item plan persists and Desktop replays the delegated
   *   subagent in the first turn after a follow-up, reload and session switch.
   * Steps: 1. Submit a plan and delegation prompt.
   *   2. Follow up and open the child record.
   *   3. Reload and switch away and back to the same Session.
   * Environment: Desktop real stack with JiuwenSwarm task delegation.
   * Type: real
   * LLM: Configured real model.
   * WebSearch: None.
   * PaperSources: None.
   * MCP: Local planning and delegation tools.
   * OtherExternal: Configured model endpoint.
   * Credentials: E2E_API_TOKEN and E2E_MODEL_ID or E2E_LLM_*.
   * CostSideEffects: Billable model calls, temporary owned records, screenshots.
   */
  test("workspace plan and run-anchored subagent survive follow-up and reload", realTags,
    async ({ page, inlineCards: fixture }, info) => {
      const first = await completedTurn(page, fixture, planPrompt);
      // Desktop does not project plan.updated into a Workspace Plans card.
      // Read the committed main-agent snapshots from the producing run.
      const plans = await mainPlans(page, fixture, first);
      expect(plans[0]?.items, "initial main-agent plan").toHaveLength(2);
      const items = plans.at(-1)!.items;
      expect(items, "final main-agent plan").toHaveLength(2);
      for (const item of items) {
        expect(item.step.trim()).not.toBe("");
        expect(item.status).toMatch(/^(completed|in_progress|pending)$/);
      }

      const childrenPath = `${sessionPath(fixture)}/subagents`;
      const children = await api<Subagent[]>(page, childrenPath);
      expect(children).toEqual([expect.objectContaining({ parentTurnId: first.id, status: "completed" })]);
      const child = children[0]!;
      expect(child.id).toBeTruthy();
      const task = child.input.description.trim()
        || (child.input.prompt.split("\n").map((entry) => entry.trim()).find(Boolean) ?? "");
      expect(task, "the persisted subagent task").not.toBe("");
      const conversation = transcript(page);
      const fold = conversation.locator(":scope > .message.assistant:not(.is-notice, .is-divider)").first().locator(".run-fold");
      const line = fold.locator(".subagent-line");
      const lineTask = line.locator(".subagent-line-text");
      const detail = page.locator(".workspace-panel .subagent-detail");
      await expectTurnOrder(page, [planPrompt, "assistant with subagent"]);
      await expect(fold.locator(":scope > summary")).toBeVisible();
      await expect(fold).not.toHaveAttribute("open", "");
      await expect(lineTask).toHaveText(task);
      await expect(line).toBeHidden();
      await expect(detail).toHaveCount(0);
      await screenshot(page, info, "01-collapsed.png");

      const second = await completedTurn(page, fixture, planFollowUp);
      const order = [planPrompt, "assistant with subagent", planFollowUp, "assistant"];
      async function assertReplay() {
        await expectTurnOrder(page, order);
        await expect(conversation.locator(".subagent-line")).toHaveCount(1);
        await expect(lineTask).toHaveText(task);
        const replayed = await api<Subagent[]>(page, childrenPath);
        expect(replayed.map(({ id, parentTurnId }) => ({ id, parentTurnId }))).toEqual([
          { id: child.id, parentTurnId: first.id },
        ]);
        expect(await mainPlans(page, fixture, first)).toEqual(plans);
        expect(await mainPlans(page, fixture, second)).toEqual([]);
      }
      await assertReplay();
      await screenshot(page, info, "02-anchored-after-migration.png");

      await fold.locator(":scope > summary").click();
      await expect(fold).toHaveAttribute("open", "");
      await expect(line).toBeVisible();
      await line.click();
      await expect(detail.locator(".subagent-status.is-completed")).toBeVisible();
      await expect(detail.locator(".subagent-output")).toContainText(/\b4\b|四/, { timeout: uiTimeout });
      await screenshot(page, info, "03-expanded.png");

      await reloadSession(page, fixture, [first, second]);
      await assertReplay();
      await expect(fold).not.toHaveAttribute("open", "");
      await expect(line).toBeHidden();
      await expect(detail).toHaveCount(0);
      await screenshot(page, info, "04-after-reload.png");

      // Switching away needs a second Session to land on, and the `+` writes an
      // untitled one. That draft is a page, not a row: the column lists a
      // Session only once a message has named it (`withConversation`, and the
      // test that pins it in `tests/session-order.test.ts`), because a row for
      // every button press would arrive before the reader has asked anything.
      // Empty Sessions open the welcome composer and draw no title bar.
      const activeProject = page.locator(".side-row.side-project.is-active");
      await activeProject.hover();
      const projectSessions = `/api/projects/${encodeURIComponent(fixture.project.id)}/sessions`;
      const [created] = await Promise.all([
        page.waitForResponse((response) => response.request().method() === "POST"
          && new URL(response.url()).pathname === projectSessions),
        activeProject.locator(".is-add").click(),
      ]);
      expect(created.ok()).toBe(true);
      await expect(page.locator(".landing #composer-textarea")).toBeVisible();
      // No Session row is open now, which is the same statement from the
      // column's side: the draft has no row to carry `is-active`.
      await expect(page.locator(".side-row.side-sub.is-active")).toHaveCount(0);
      await expect(conversation.locator(".message.user")).toHaveCount(0);
      await selectSession(page, fixture);
      await assertReplay();
      await screenshot(page, info, "05-after-session-switch.png");
    });

  /**
   * E2E-META
   * Purpose: Declared Markdown versions appear once in their producing turns,
   *   open as fixed versions, and retain placement and provenance after reload.
   * Steps: 1. Write and declare one file per turn.
   *   2. Send a plain answer prompt.
   *   3. Check the two strips, version preview, and replay.
   * Environment: Desktop real stack with a sandboxed Runner.
   * Type: real
   * LLM: Configured real model.
   * WebSearch: None.
   * PaperSources: None.
   * MCP: Local workspace and artifact tools.
   * OtherExternal: Configured model endpoint.
   * Credentials: E2E_API_TOKEN and E2E_MODEL_ID or E2E_LLM_*.
   * CostSideEffects: Billable model calls, temporary owned records, screenshots.
   */
  test("markdown outputs anchor to their producing runs without duplicates", realTags,
    async ({ page, inlineCards: fixture }, info) => {
      const files = [
        { name: "findings-a.md", marker: "INLINE-CARDS-FINDING-A" },
        { name: "findings-b.md", marker: "INLINE-CARDS-FINDING-B" },
      ] as const;
      const outputPath = `${sessionPath(fixture)}/artifact-outputs`;
      const conversation = transcript(page);
      const strips = conversation.locator(".turn-artifacts");
      const outputs: SessionArtifactOutput[] = [];
      const runs: RealRun[] = [];
      const order: string[] = [];

      for (const { name, marker } of files) {
        const prompt = `请调用 run_shell 工具在工作区根目录写入 Markdown 文件 ${name}，内容为“# ${marker}”。然后显式调用 declare_artifact 发布该文件，名称为 ${name}，最后用一句话汇报。`;
        const run = await completedTurn(page, fixture, prompt);
        runs.push(run);
        order.push(prompt, "assistant", name);
        await expectTurnOrder(page, order);

        const catalog = await api<SessionArtifactOutput[]>(page, outputPath);
        const output = catalog.filter(({ artifact, version }) =>
          artifact.name === name && version.sourcePath === name && version.turnId === run.id)
          .sort((a, b) => b.version.version - a.version.version)[0];
        expect(output, `declared version of ${name} produced by ${run.id}`).toBeDefined();
        expect(output!.artifact).toMatchObject({ kind: "markdown", origin: "llm_declared" });
        outputs.push(output!);
      }

      runs.push(await completedTurn(page, fixture, artifactFollowUp));
      order.push(artifactFollowUp, "assistant");

      async function assertOutputs() {
        await expectTurnOrder(page, order);
        await expect(strips).toHaveCount(2);
        await expect(conversation.locator(".turn-artifact")).toHaveCount(2);
        await expect(strips.nth(0).getByRole("button", { name: /^findings-a\.md ·/ })).toBeVisible();
        await expect(strips.nth(1).getByRole("button", { name: /^findings-b\.md ·/ })).toBeVisible();

        const catalog = await api<SessionArtifactOutput[]>(page, outputPath);
        expect(catalog.map(({ version }) => version.id)).toEqual(
          expect.arrayContaining(outputs.map(({ version }) => version.id)),
        );
        expect(new Set(catalog.map(({ artifact }) => artifact.id))).toEqual(
          new Set(outputs.map(({ artifact }) => artifact.id)),
        );
        expect(catalog.some(({ version }) => version.turnId === runs[2]!.id)).toBe(false);
        for (const { artifact, version } of outputs) {
          const provenance = await api<ArtifactVersionProvenance>(
            page, `${sessionPath(fixture)}/artifact-versions/${encodeURIComponent(version.id)}/provenance`,
          );
          expect(provenance.version).toMatchObject({
            artifactId: artifact.id,
            executionRunIds: version.executionRunIds,
            id: version.id,
            sourcePath: version.sourcePath,
            turnId: version.turnId,
          });
          expect(version.executionRunIds, `execution that wrote ${artifact.name}`).not.toHaveLength(0);
          expect(provenance.code.some(({ runId, tool }) =>
            tool === "run_shell" && version.executionRunIds.includes(runId))).toBe(true);
          expect(provenance.executionLog.some(({ runId }) => version.executionRunIds.includes(runId))).toBe(true);
        }
      }

      await assertOutputs();
      await screenshot(page, info, "06-artifacts-anchored.png");

      const firstContent = `${sessionPath(fixture)}/artifact-versions/${encodeURIComponent(outputs[0]!.version.id)}/content`;
      const [preview] = await Promise.all([
        page.waitForResponse((response) => response.request().method() === "GET"
          && new URL(response.url()).pathname === firstContent),
        strips.nth(0).getByRole("button", { name: /^findings-a\.md ·/ }).click(),
      ]);
      expect(preview.ok(), firstContent).toBe(true);
      const panel = page.locator(".workspace-panel");
      await expect(panel.locator(".doc-body")).toContainText(files[0].marker, { timeout: uiTimeout });
      await screenshot(page, info, "07-artifact-expanded.png");
      await panel.getByRole("button", { name: /^(收起面板|Collapse panel)$/ }).click();
      await expect(panel).toBeHidden();

      await reloadSession(page, fixture, runs);
      await assertOutputs();
      await screenshot(page, info, "08-artifacts-after-reload.png");
    });
});
