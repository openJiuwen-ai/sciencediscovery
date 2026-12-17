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
 * OpenEvolve on a real model, through the desktop entry.
 *
 * The design conversation writes the evaluator and the starting program, then
 * calls `create_evolve_run` with the algorithm the user typed in the composer.
 * This case reads what the population search actually produced: two distinct
 * archived candidates, a best score no lower than the baseline, and a
 * candidate whose source the task panel can open.
 */
import { createHash } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";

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
import { evolutionScorecard } from "./helpers/evolve-result.mjs";
import { realModelApiVariant, realModelThinking } from "./helpers/real-model-thinking.ts";
import { runTestCleanup } from "./helpers/test-failure.ts";

/** What a turn that ended before calling `create_evolve_run` is answered with. */
const CONTINUATION = "你决定，按文档推荐规模直接跑；使用 OpenEvolve，完成余下检查点并启动搜索。";

let desktop: ChildProcess | undefined;

test.beforeAll(async () => {
  desktop = await startDesktopEntry();
});

test.afterAll(async () => {
  await stopDesktopEntry(desktop);
});

test.describe("OpenEvolve on a real model", {
  tag: ["@category:e2e", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:real", "@tier:l4", "@sandbox:bubblewrap"],
}, () => {
  /**
   * E2E-META
   * Purpose: Run the documented text-compression task with OpenEvolve on a real
   *          model and read the population archive the search produced.
   * Steps:
   *   1. Confirm the real stack and the real model endpoint, then open a
   *      desktop Session on that model.
   *   2. Send `/evolve-design --algorithm openevolve --no-confirm` with the
   *      tutorial task, carry it through the setup dialog, and submit it.
   *   3. Wait for the design to create the search and for the search to reach a
   *      normal terminal state.
   *   4. Read the archive's candidate sources by hash, require at least two
   *      distinct programs, and require the best score to be at least the
   *      baseline.
   *   5. Open the search from the task panel, select an archived candidate, and
   *      confirm its source diff is readable.
   * Environment: Linux Swarm stack with bubblewrap, scientific Python and the
   *              evolve sidecar, plus the desktop Vite entry on 4178 proxied to
   *              that stack. E2E_EVOLVE_RUN_TIMEOUT_MS bounds design plus search
   *              (default two hours).
   * Type: real
   * LLM: Real configured model designs the evaluator and generates candidates.
   * WebSearch: none required; the compression task's corpora are generated in
   *            the sandbox.
   * PaperSources: none.
   * MCP: platform tools if selected by the Agent; no scripted model or mocked
   *      execution.
   * OtherExternal: Configured model endpoint; a first run may prepare the evolve
   *                runtime.
   * Credentials: E2E_API_TOKEN and E2E_LLM_BASE_URL, E2E_LLM_MODEL and
   *              E2E_LLM_TOKEN.
   * CostSideEffects: Billable model calls and sandbox evaluations; the temporary
   *                  Project, Session and model are removed in finally.
   */
  test("the archive holds distinct candidates and a source opens in the task panel", { tag: "@real" }, async ({ page, journey }, info) => {
    const budget = positiveNumber("E2E_EVOLVE_RUN_TIMEOUT_MS", 7_200_000);
    test.setTimeout(budget + 600_000);
    // The design and the search share one clock, so a slow design cannot hand
    // the search a second, fresh budget.
    const deadline = Date.now() + budget;
    const thinking = realModelThinking();

    const metrics: Record<string, any> = {
      case: "OPENEVOLVE-REAL",
      integration_status: "running",
      started_at: new Date().toISOString(),
      thinking,
      turns: [],
    };
    const save = (name: string, data: unknown) => writeFile(info.outputPath(name), JSON.stringify(data, null, 2));

    let fixture: DesktopFixture | undefined;
    let runId: string | undefined;
    let searches: any[] = [];
    let primaryFailure: { error: unknown } | undefined;

    const sessionRuns = () => `/api/sessions/${encodeURIComponent(fixture!.session.id)}/runs`;
    const searchList = () => `/api/evolve/runs?sessionId=${encodeURIComponent(fixture!.session.id)}`;
    const stopHeaders = () => ({
      authorization: `Bearer ${process.env.E2E_API_TOKEN?.trim() ?? ""}`,
      connection: "close",
    });

    journey.scenario({
      goal: "Run a small OpenEvolve search on a real model and read its archive and one candidate's source.",
      preconditions: ["Real model", "Working sandbox and evolve sidecar", "Desktop entry on 4178"],
    });

    try {
      const doc = await readFile(new URL("../docs/zh/domains/evolve-a-solution.md", import.meta.url), "utf8");
      const tutorial = doc.match(/```text\n([\s\S]*?)\n```/)?.[1];
      if (!tutorial?.startsWith("/evolve-design ")) throw new Error("Tutorial task prompt is missing");
      const task = tutorial.slice("/evolve-design ".length).trim()
        + "\n按文档推荐规模运行：16 次扩展、4 个 worker；OpenEvolve 要保留它评估过的不同候选。"
        + "\n搜索沿用当前会话的模型思考模式和强度，调用预算和启动工具时都不要覆盖这两个设置。";
      metrics.document = "docs/zh/domains/evolve-a-solution.md";
      metrics.task = task;
      const searchPolicy = `后台搜索必须继承当前会话的思考配置：thinking=${thinking.thinkingMode}，thinkingEffort=${thinking.thinkingEffort}；不要自行关闭思考或调整强度。`;

      await journey.step("Open a desktop Session on the real model", "The new entry reaches the workspace, not the wizard.", async () => {
        await requireRealStack(info, API_ORIGIN);
        requireRealEnv(info, "E2E_LLM_BASE_URL", "E2E_LLM_MODEL", "E2E_LLM_TOKEN");
        await seedDesktopOrigin(page);
        fixture = await createDesktopFixture(page, {
          name: "Desktop OpenEvolve",
          model: { apiVariant: realModelApiVariant(), ...thinking },
          session: thinking,
        });
        metrics.session_id = fixture.session.id;
        metrics.model = fixture.model?.model ?? null;
        await openDesktopSession(page, fixture);
      });

      await journey.step("Send the OpenEvolve command and start the design", "The typed flags reach the setup dialog and come back as one command in the composer.", async () => {
        const area = page.locator("#composer-textarea");
        await expect(area).toBeVisible({ timeout: 30_000 });
        // A `/evolve-design` draft is intercepted by the client, which opens the
        // setup dialog with the command's choices already carried into it.
        await area.fill(`/evolve-design --algorithm openevolve --no-confirm ${task}\n${searchPolicy}`);
        await area.press("Enter");

        const dialog = page.locator(".evolve-create");
        await expect(dialog).toContainText("新建程序演进实验", { timeout: 60_000 });
        await expect(dialog.getByLabel("任务描述")).toHaveValue(`${task}\n${searchPolicy}`);
        await expect(dialog.getByRole("radio", { name: /OpenEvolve/ })).toHaveAttribute("aria-checked", "true");
        await expect(dialog.getByRole("switch", { name: "检查点需要人工确认" })).not.toBeChecked();

        // The submit stays greyed until the runtime reports ready. Give the
        // status read a moment, then use the product's own preparation surface
        // when this host has not installed the runtime yet.
        const start = dialog.getByRole("button", { name: "填入输入框" });
        const readyDeadline = Date.now() + 90_000;
        while (Date.now() < readyDeadline && !(await start.isEnabled().catch(() => false))) {
          await page.waitForTimeout(1_000);
        }
        if (!(await start.isEnabled().catch(() => false))) {
          const banner = dialog.locator(".evolve-create-runtime");
          if (await banner.isVisible().catch(() => false)) {
            await banner.getByRole("button", { name: "查看详情" }).click();
            // A runtime already installing has no prepare button; closing the
            // explanation and waiting is the whole action then.
            const prepare = page.getByRole("button", { name: "准备运行时" });
            if (await prepare.isVisible().catch(() => false)) await prepare.click();
            // Two buttons read 关闭 (the header's × and the footer's); name the
            // footer's.
            await page.locator(".evolve-runtime-dialog .modal-footer").getByRole("button", { name: "关闭" }).click();
          }
        }
        await expect(start).toBeEnabled({ timeout: 15 * 60_000 });
        await start.click();
        await expect(dialog).toBeHidden({ timeout: 60_000 });

        // The dialog places the flags as a token and the task as the sentence
        // after it; the send is the confirmation.
        await expect(area).toHaveValue(`${task}\n${searchPolicy}`);
        await expect(page.locator(".composer-command")).toContainText("openevolve");
        await expect(page.locator(".composer-command")).toContainText("--no-confirm");
        const before = new Set((await api<DesktopRun[]>(page, sessionRuns())).map((run) => run.id));
        await area.press("Enter");
        runId = (await waitForNewRun(page, fixture!.session.id, before)).id;
        metrics.turns.push({ id: runId, kind: "design", prompt: task });
      });

      await journey.step("Wait for the search to start and finish", "The design calls create_evolve_run and the population search reaches a normal terminal state.", async () => {
        let nudges = 0;
        let completedSince = 0;
        while (Date.now() < deadline) {
          const runs = await api<DesktopRun[]>(page, sessionRuns());
          searches = await api<any[]>(page, searchList());
          metrics.latest_run = runs.find((run) => run.id === runId) ?? runs.at(-1) ?? null;
          metrics.searches = searches;
          await save("evolve-metrics.json", metrics);
          if (searches.length > 0) break;

          const current = runs.find((run) => run.id === runId) ?? runs.at(-1);
          if (current?.status === "failed") {
            throw new Error(`Main run failed before any search: ${String((current as any).error ?? "see trajectory")}`);
          }
          if (current?.status === "cancelled") {
            throw new Error("Main run cancelled before any search: see trajectory");
          }
          const active = runs.some((run) => run.status === "queued" || run.status === "running");
          if (current?.status === "completed" && !active) {
            // The no-confirm client carries an unattended design forward by
            // itself. Only after it has gone quiet without an answer does the
            // case send the documented continuation, a bounded number of times.
            completedSince ||= Date.now();
            if (Date.now() - completedSince > 20_000) {
              if (nudges++ >= 3) throw new Error("No search started after three continuation replies");
              const before = new Set(runs.map((run) => run.id));
              const next = await sendMessage(page, fixture!.session.id, CONTINUATION);
              metrics.turns.push({ id: next.id, kind: "continuation", prompt: CONTINUATION });
              runId = next.id;
              completedSince = 0;
            }
          } else {
            completedSince = 0;
          }
          await page.waitForTimeout(10_000);
        }

        expect(searches.length, "The design must call create_evolve_run within the run budget").toBeGreaterThan(0);
        const latest = [...searches].sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt))).at(-1)!;
        expect(latest.goal.thinking, "background search must inherit the session thinking mode").toBe(thinking.thinkingMode);
        if (thinking.thinkingMode !== "disabled") {
          expect(latest.goal.thinkingEffort, "background search must inherit the session effort").toBe(thinking.thinkingEffort);
        }
        const terminal = new Set(["succeeded", "budget_exhausted", "failed", "stopped"]);
        let events: any[] = [];
        await expect.poll(async () => {
          const current = (await api<any[]>(page, searchList())).find((run) => run.id === latest.id);
          events = await api<any[]>(page, `/api/evolve/runs/${encodeURIComponent(latest.id)}/events`);
          metrics.search = current ?? latest;
          metrics.event_count = events.length;
          await save("evolve-metrics.json", metrics);
          return terminal.has(current?.status ?? latest.status);
        }, {
          timeout: Math.max(60_000, deadline - Date.now()),
          intervals: [10_000, 15_000, 30_000],
          message: "the OpenEvolve search should reach a terminal status",
        }).toBe(true);

        const finished = (await api<any[]>(page, searchList())).find((run) => run.id === latest.id)!;
        // The poll's last read can predate the terminal event by one poll; read
        // the log once more so `search_finished` and the final scorecard are in
        // the evidence this case folds.
        events = await api<any[]>(page, `/api/evolve/runs/${encodeURIComponent(latest.id)}/events`);
        metrics.search = finished;
        metrics.events = events;
        await save("evolve-events.json", events);
        expect(finished.algorithm, "The command must select OpenEvolve").toBe("openevolve");
        expect(["succeeded", "budget_exhausted"], "The search must finish normally").toContain(finished.status);
      });

      await journey.step("Read the archive and compare its best score with the baseline", "At least two distinct candidates were archived, and the best did not score below the baseline.", async () => {
        const search = metrics.search as any;
        const events = metrics.events as any[];
        const expanded = events.filter((record) => record.event?.type === "expanded"
          && typeof record.event.codeHash === "string" && record.event.codeHash.length > 0);

        // One source per hash, and the content hash proves the sources are
        // genuinely different rather than one program tried twice.
        const byHash = new Map<string, any>();
        for (const record of expanded) byHash.set(record.event.codeHash, record);
        const candidates: any[] = [];
        for (const [hash, record] of byHash) {
          let source: string;
          try {
            source = (await api<{ hash: string; source: string }>(page,
              `/api/evolve/runs/${encodeURIComponent(search.id)}/candidates/${encodeURIComponent(hash)}`)).source;
          } catch (error) {
            throw new Error(`Candidate ${hash} could not be read: ${error instanceof Error ? error.message : String(error)}`);
          }
          expect(source.trim().length, `Candidate ${hash} must have readable source`).toBeGreaterThan(0);
          candidates.push({
            hash,
            nodeIndex: record.event.nodeIndex,
            parentIndex: record.event.parentIndex ?? null,
            valid: record.event.valid,
            score: record.event.score ?? null,
            codeChars: record.event.codeChars ?? source.length,
            sourceChars: source.length,
            contentHash: createHash("sha256").update(source).digest("hex"),
            source,
          });
        }

        const distinct = new Set(candidates.map((candidate) => candidate.contentHash));
        metrics.candidates = candidates.map(({ source, ...rest }) => rest);
        metrics.distinct_candidates = distinct.size;
        await save("candidates.json", candidates);
        await info.attach("candidates", {
          body: JSON.stringify(candidates.map(({ source, ...rest }) => rest), null, 2),
          contentType: "application/json",
        });
        expect(distinct.size, "The archive must hold at least two distinct candidate programs").toBeGreaterThanOrEqual(2);

        const scorecard = evolutionScorecard(search, events);
        metrics.evaluation = scorecard;
        await save("quality-scorecard.json", scorecard);
        await info.attach("quality-scorecard", {
          path: info.outputPath("quality-scorecard.json"),
          contentType: "application/json",
        });
        const finite = (value: unknown): number | undefined => (
          typeof value === "number" && Number.isFinite(value) ? value : undefined
        );
        const baseline = finite(scorecard.baseline_gate_score);
        const evaluated = events
          .filter((record) => record.event?.type === "evaluated")
          .map((record) => finite(record.event.gateScore))
          .filter((score): score is number => score !== undefined);
        const best = finite(scorecard.best_gate_score) ?? (evaluated.length ? Math.max(...evaluated) : undefined);
        expect(baseline, "The search must record its baseline score").toBeDefined();
        expect(best, "The best candidate must have a gate score").toBeDefined();
        expect(best!, "The best candidate must not score below the baseline").toBeGreaterThanOrEqual(baseline!);
        metrics.baseline_gate_score = baseline;
        metrics.best_gate_score = best;
        await save("evolve-metrics.json", metrics);

        // Keep the candidate the panel will open alive for the next step.
        const hashByNode = new Map<number, string>(candidates.map((candidate) => [candidate.nodeIndex, candidate.hash]));
        const chosen = candidates.find((candidate) => candidate.valid
            && (candidate.parentIndex === null || !hashByNode.has(candidate.parentIndex)))
          ?? candidates.find((candidate) => candidate.valid)
          ?? candidates[0]!;
        metrics.panel_candidate = { hash: chosen.hash, node_index: chosen.nodeIndex };
      });

      await journey.step("Open an archived candidate from the task panel", "The search is reachable in the task panel and one candidate's source diff is readable.", async () => {
        const chosen = metrics.panel_candidate as { hash: string; node_index: number };
        const runs = page.locator(".evolve-runs");
        await expect(runs).toBeVisible({ timeout: 120_000 });
        await runs.locator(".evolve-run-open").first().click();
        await expect(page.locator("#evolve-panel-title")).toBeVisible({ timeout: 60_000 });

        const row = page.locator(".evolve-node-row")
          .filter({ hasText: new RegExp(`Node #${chosen.node_index}\\b`) }).first();
        await expect(row).toBeVisible({ timeout: 120_000 });
        await row.click();

        const drawer = page.locator(".evolve-drawer");
        await expect(drawer).toBeVisible();
        await expect(drawer.locator(".evolve-drawer-source")).toBeVisible();
        // The source is fetched after the drawer opens, so wait for its diff
        // lines rather than for the drawer frame alone.
        await expect.poll(async () => (await drawer.locator(".evolve-diff-text").allInnerTexts())
          .join("\n").trim().length, { timeout: 60_000, message: "the candidate's source should render" }).toBeGreaterThan(0);
        await page.screenshot({ path: info.outputPath("candidate-source.png"), fullPage: true });
        metrics.integration_status = "passed";
        await save("evolve-metrics.json", metrics);
      });
    } catch (error) {
      primaryFailure = { error };
      metrics.integration_status = "failed";
      metrics.error = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      await runTestCleanup(primaryFailure, async () => {
        metrics.finished_at = new Date().toISOString();
        if (fixture) {
          const prefix = `/api/sessions/${encodeURIComponent(fixture.session.id)}`;
          await save("session.json", await api(prefix).catch(() => null));
          await save("children.json", await api(`${prefix}/subagents`).catch(() => []));
          await save("artifacts.json", await api(`${prefix}/artifacts`).catch(() => []));
          searches = await api<any[]>(page, searchList()).catch(() => searches);
          for (const search of searches) {
            await save(`evolve-${search.id}.json`, {
              search,
              events: await api(`/api/evolve/runs/${encodeURIComponent(search.id)}/events`).catch(() => []),
            });
            if (["pending", "running"].includes(search.status)) {
              await page.request.post(`${API_ORIGIN}/api/evolve/runs/${encodeURIComponent(search.id)}/stop`, {
                headers: stopHeaders(),
              }).catch(() => undefined);
            }
          }
          if (runId) {
            await page.request.post(`${API_ORIGIN}${prefix}/runs/${encodeURIComponent(runId)}/cancel`, {
              headers: stopHeaders(),
            }).catch(() => undefined);
          }
        }
        await save("evolve-metrics.json", metrics);
        await cleanupDesktopFixture(fixture);
      });
    }
  });
});
