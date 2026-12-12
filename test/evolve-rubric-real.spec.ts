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
 * Rubric scoring on a real model, through the desktop entry.
 *
 * The task has no dataset and no numeric metric: its quality is what another
 * model says it is. The task text therefore requires `llm_judge` explicitly,
 * names the rubric it must freeze, and forbids the deterministic modes, because
 * the scoring mode is the design's own argument and nothing else in the desktop
 * command pins it. The design freezes the rubric and gives the run a judge
 * model; the case reads the frozen scorecard back from the search record and
 * the scores from the event log, so it proves the judge ran rather than
 * inferring quality from a terminal status.
 */
import type { ChildProcess } from "node:child_process";
import { writeFile } from "node:fs/promises";

import { expect } from "@playwright/test";

import { requireRealEnv, requireRealStack, test } from "./helpers/e2e.ts";
import {
  API_ORIGIN,
  api,
  cleanupDesktopFixture,
  createDesktopFixture,
  openDesktopSession,
  seedDesktopOrigin,
  sendMessage,
  startDesktopEntry,
  stopDesktopEntry,
  waitForNewRun,
  type DesktopFixture,
  type DesktopRun,
} from "./helpers/desktop-evolve.ts";
import { positiveNumber } from "./helpers/deepresearchbench.ts";
import { realModelApiVariant, realModelThinking } from "./helpers/real-model-thinking.ts";

/** A task whose quality only another model can judge, with the rubric it must
 *  use. The scoring mode is part of the goal, not something the design may
 *  pick: `mode` is the design's own `create_evolve_run` argument, the composer
 *  command carries no scoring flag, and once the first turn has created a
 *  search the wait loop below breaks instead of sending the continuation, so
 *  this first-turn text is the only reliable place for the requirement. */
const TASK = "写一段不超过 120 字的技术摘要，说明钙钛矿太阳能电池的稳定性问题，并按准确性、结构、简洁三条标准接受另一个模型的评分。评分模式必须使用 llm_judge（由评分模型按这三条 rubric 按 0-10 打分），不得改用 custom_script、dataset_metric、test_gate 或 npu_job。";
const RUBRIC = [
  "准确性：只陈述给定材料支持的结论，不编造数字或实验。",
  "结构：结论先行，再给依据。",
  "简洁：不超过 120 字，无重复和空话。",
].join("\n");

/** The design is allowed to finish a no-confirm turn with a sentence rather
 *  than the tool call; one bounded continuation is enough. */
const SEARCH_SETTINGS = "搜索用 4 次扩展和 2 个 worker，预算工具和启动工具均沿用当前会话的模型思考模式和强度。";

const CONTINUATION = "请按上面的三条标准作为冻结 rubric，使用 llm_judge 评分模式（由评分模型按 0-10 打分），完成余下检查点并启动搜索。不得改用 custom_script、dataset_metric、test_gate 或 npu_job。" + SEARCH_SETTINGS;

let desktop: ChildProcess | undefined;

test.beforeAll(async () => {
  desktop = await startDesktopEntry();
});

test.afterAll(async () => {
  await stopDesktopEntry(desktop);
});

test.describe("Rubric scoring on a real model", {
  tag: ["@category:e2e", "@os:linux", "@arch:amd64", "@model:real", "@tier:l4", "@sandbox:bubblewrap"],
}, () => {
  /**
   * E2E-META
   * Purpose: Run a subjective writing task with a real model, have the design
   *          freeze a rubric and score with `llm_judge` as the task requires,
   *          and read back rubric-driven candidate scores from the search
   *          record and event log.
   * Steps:
   *   1. Confirm the real stack and model, and open a desktop Session.
   *   2. Send `/evolve-design --no-confirm` with a task that states the rubric
   *      and requires `llm_judge`, carry the setup dialog through, and wait for
   *      the search.
   *   3. Fail unless the frozen scorecard names an `llm_judge` criterion with a
   *      rubric; otherwise the case would be measuring something else.
   *   4. Wait for a normal terminal state and require evaluated candidates with
   *      finite scores in the event log.
   * Environment: Linux Swarm stack, evolve sidecar and desktop Vite entry on
   *              4178 proxied to that stack.
   * Type: real
   * LLM: Real configured model writes and grades the candidates.
   * WebSearch: none.
   * PaperSources: none.
   * MCP: none.
   * OtherExternal: Configured model endpoint.
   * Credentials: E2E_API_TOKEN, E2E_LLM_BASE_URL, E2E_LLM_MODEL, E2E_LLM_TOKEN.
   * CostSideEffects: Billable model calls; the temporary Project, Session and
   *                  model are removed in finally.
   */
  test("a judged search records the rubric-driven scores", { tag: "@real" }, async ({ page, journey }, info) => {
    const budget = positiveNumber("E2E_EVOLVE_RUN_TIMEOUT_MS", 7_200_000);
    test.setTimeout(budget + 600_000);
    const deadline = Date.now() + budget;
    const thinking = realModelThinking();
    const metrics: Record<string, unknown> = {
      case: "RUBRIC-REAL",
      integration_status: "running",
      started_at: new Date().toISOString(),
      task: TASK,
      rubric: RUBRIC,
      thinking,
      turns: [],
    };
    const save = (name: string, data: unknown) => writeFile(info.outputPath(name), JSON.stringify(data, null, 2));

    let fixture: DesktopFixture | undefined;
    try {
      journey.scenario({
        goal: "A subjective task is scored by a real model against a frozen rubric, and the scores reach the event log.",
        preconditions: ["Real model", "Working sandbox and evolve sidecar", "Desktop entry on 4178"],
      });

      await journey.step("Open a desktop Session on the real model", "The entry reaches the workspace.", async () => {
        await requireRealStack(info, API_ORIGIN);
        requireRealEnv(info, "E2E_LLM_BASE_URL", "E2E_LLM_MODEL", "E2E_LLM_TOKEN");
        await seedDesktopOrigin(page);
        fixture = await createDesktopFixture(page, {
          name: "Desktop rubric",
          model: { apiVariant: realModelApiVariant(), ...thinking },
          session: thinking,
        });
        metrics.session_id = fixture.session.id;
        metrics.model = fixture.model?.model ?? null;
        await openDesktopSession(page, fixture);
      });

      const searchList = () => `/api/evolve/runs?sessionId=${encodeURIComponent(fixture!.session.id)}`;
      const sessionRuns = () => `/api/sessions/${encodeURIComponent(fixture!.session.id)}/runs`;

      await journey.step("Send the judged design", "The setup dialog keeps the task and the no-confirm pace.", async () => {
        const area = page.locator("#composer-textarea");
        await expect(area).toBeVisible({ timeout: 30_000 });
        await area.fill(`/evolve-design --no-confirm ${TASK}\n\n评分标准（冻结的 rubric）：\n${RUBRIC}\n\n${SEARCH_SETTINGS}`);
        await area.press("Enter");

        const dialog = page.locator(".evolve-create");
        await expect(dialog).toContainText("新建程序演进实验", { timeout: 60_000 });
        await expect(dialog.getByLabel("任务描述")).toContainText("钙钛矿太阳能电池");
        const start = dialog.getByRole("button", { name: "填入输入框" });
        const readyDeadline = Date.now() + 90_000;
        while (Date.now() < readyDeadline && !(await start.isEnabled().catch(() => false))) {
          await page.waitForTimeout(1_000);
        }
        if (!(await start.isEnabled().catch(() => false))) {
          const banner = dialog.locator(".evolve-create-runtime");
          if (await banner.isVisible().catch(() => false)) {
            await banner.getByRole("button", { name: "查看详情" }).click();
            const prepare = page.getByRole("button", { name: "准备运行时" });
            if (await prepare.isVisible().catch(() => false)) await prepare.click();
            await page.locator(".evolve-runtime-dialog .modal-footer").getByRole("button", { name: "关闭" }).click();
          }
        }
        await expect(start).toBeEnabled({ timeout: 15 * 60_000 });
        await start.click();
        await expect(dialog).toBeHidden({ timeout: 60_000 });

        const before = new Set((await api<DesktopRun[]>(page, sessionRuns())).map((run) => run.id));
        await area.press("Enter");
        const run = await waitForNewRun(page, fixture!.session.id, before);
        metrics.turns = [{ id: run.id, kind: "design" }];
      });

      await journey.step("Wait for the design to create the judged search", "A search exists before its terminal state is read.", async () => {
        let nudge = 0;
        let searches: any[] = [];
        let runIndex = (metrics.turns as Array<{ id: string }>).at(-1)!.id;
        let completedSince = 0;
        while (Date.now() < deadline) {
          const runs = await api<DesktopRun[]>(page, sessionRuns());
          searches = await api<any[]>(page, searchList());
          metrics.searches = searches;
          await save("evolve-rubric-metrics.json", metrics);
          if (searches.length > 0) break;
          const current = runs.find((run) => run.id === runIndex) ?? runs.at(-1);
          if (current?.status === "failed" || current?.status === "cancelled") {
            throw new Error(`the design ended ${current.status} before any search: ${String((current as any).error ?? "")}`);
          }
          const active = runs.some((run) => run.status === "queued" || run.status === "running");
          if (current?.status === "completed" && !active) {
            completedSince ||= Date.now();
            if (Date.now() - completedSince > 20_000) {
              if (nudge++ >= 2) throw new Error("no judged search started after two continuations");
              const next = await sendMessage(page, fixture!.session.id, CONTINUATION);
              (metrics.turns as unknown[]).push({ id: next.id, kind: "continuation", prompt: CONTINUATION });
              runIndex = next.id;
              completedSince = 0;
            }
          } else {
            completedSince = 0;
          }
          await page.waitForTimeout(10_000);
        }
        expect(searches.length, "the design must create a search").toBeGreaterThan(0);
      });

      await journey.step("Require rubric scoring, not a measured metric", "The frozen scorecard names llm_judge with a rubric and a judge model.", async () => {
        const searches = await api<any[]>(page, searchList());
        const latest = [...searches].sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt))).at(-1)!;
        const criteria = latest.goal?.scorecard?.criteria ?? [];
        const judged = criteria.find((criterion: any) => criterion?.measure?.kind === "llm_judge");
        if (!judged) {
          throw new Error(`the design selected ${criteria.map((c: any) => c?.measure?.kind).join(", ") || "no criterion"}; this case needs llm_judge and its rubric`);
        }
        expect(typeof judged.measure.rubricCas).toBe("string");
        expect(judged.measure.rubricCas.length).toBeGreaterThan(0);
        expect(typeof judged.measure.judgeModelId).toBe("string");
        metrics.scorecard = latest.goal.scorecard;
        metrics.search = latest;
        await save("evolve-rubric-scorecard.json", latest.goal.scorecard);
      });

      await journey.step("Wait for the judged search to finish and read its scores", "Evaluated candidates carry finite scores the judge produced.", async () => {
        const searches = await api<any[]>(page, searchList());
        const latest = [...searches].sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt))).at(-1)!;
        const terminal = new Set(["succeeded", "budget_exhausted", "failed", "stopped"]);
        let events: any[] = [];
        await expect.poll(async () => {
          const current = (await api<any[]>(page, searchList())).find((run) => run.id === latest.id);
          events = await api<any[]>(page, `/api/evolve/runs/${encodeURIComponent(latest.id)}/events`);
          metrics.event_count = events.length;
          await save("evolve-rubric-events.json", events);
          return terminal.has(current?.status ?? latest.status);
        }, {
          timeout: Math.max(60_000, deadline - Date.now()),
          intervals: [10_000, 15_000, 30_000],
          message: "the judged search should reach a terminal status",
        }).toBe(true);

        const finished = (await api<any[]>(page, searchList())).find((run) => run.id === latest.id)!;
        metrics.search = finished;
        const terminalEvent = events.map(record => record.event).findLast(event => event?.type === "search_finished");
        // Keep the failure actionable in the job log even if Playwright's full
        // trace is too large to download. The log contains no model output.
        const diagnostic = {
          failureCode: finished.failure?.code,
          stopReason: terminalEvent?.stopReason,
          attempts: terminalEvent?.attempts,
          evaluated: terminalEvent?.evaluated,
          tokens: finished.tokens,
          thinking: finished.goal?.thinking,
          maxTokensPerCall: finished.goal?.budget?.maxTokensPerCall,
        };
        expect(["succeeded", "budget_exhausted"], `the search must finish normally: ${JSON.stringify(diagnostic)}`).toContain(finished.status);
        const evaluated = events
          .map((record) => record.event)
          .filter((event) => event?.type === "evaluated"
            && typeof (event.gateScore ?? event.rolloutScore ?? event.reward) === "number"
            && Number.isFinite(event.gateScore ?? event.rolloutScore ?? event.reward));
        expect(evaluated.length, "at least one candidate was graded").toBeGreaterThan(0);
        const expanded = events.filter((record) => record.event?.type === "expanded" && record.event.valid === true);
        expect(expanded.length, "the judge accepted at least one candidate").toBeGreaterThan(0);
      });
    } finally {
      await save("evolve-rubric-metrics.json", metrics);
      await cleanupDesktopFixture(fixture);
    }
  });
});
