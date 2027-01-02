// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import { execFile } from "node:child_process";
import { realModelThinking } from "../../../test/helpers/real-model-thinking.ts";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { readFile, writeFile } from "node:fs/promises";
import { expect } from "@playwright/test";
import { test, requireRealEnv, requireRealStack, allowRealEnvException } from "./benchmark-support.ts";
import { openProjectSession } from "./benchmark-support.ts";
import { measureSession } from "../../../test/helpers/case-measurements.ts";
import { cleanupJourney, createProjectAndSession } from "../../../test/helpers/journeys.ts";
import { runTestCleanup } from "../../../test/helpers/test-failure.ts";
import { drbApi, positiveNumber } from "../../../test/helpers/deepresearchbench.ts";
import { deliveryOutcome, evolutionScorecard } from "../../../test/helpers/evolve-result.mjs";
import { EvolveCompressionWait } from "../../../test/helpers/evolve-compression-wait.ts";
import { apiBaseUrl, authorizationHeader } from "../../../test/e2e-auth.ts";
import type { ModelApiVariant } from "@sciencediscovery/schema";
import { THINKING_CONTROL_VARIANTS, THINKING_EFFORT_VARIANTS } from "@sciencediscovery/schema";

function optionalModelSetting<T extends string>(value: string | undefined, name: string, allowed: readonly T[]): T | undefined {
  if (value === undefined || value === "") return undefined;
  if (!allowed.includes(value as T)) throw new Error(`${name} must be one of: ${allowed.join(", ")}`);
  return value as T;
}

/**
 * E2E-META
 * Purpose: Guard the documented PUCT text compression tutorial through real design and search, recording whether the search published its result.
 * Steps:
 *   1. Read the tutorial prompt, create a session and choose PUCT in the browser.
 *   2. Confirm the evolution settings and submit the task; acknowledge any design checkpoints.
 *   3. Wait for the main Agent and actual background search to finish; read its terminal state and record the delivery outcome.
 *   4. Record the search's held-out score independently, without improvement or minimum-score assertions.
 * Environment: Linux Swarm stack with platform task delegation, bubblewrap, scientific Python and evolve sidecar.
 * Type: real
 * LLM: Real configured model designs the evaluator and generates search candidates.
 * WebSearch: Not required; text corpora are generated in the sandbox.
 * PaperSources: None.
 * MCP: Real platform tools if selected by the Agent; no scripted model or mocked execution.
 * OtherExternal: Configured model endpoint; first environment setup may download packages.
 * Credentials: E2E_API_TOKEN and E2E_LLM_MODEL_ID or E2E_LLM_BASE_URL/E2E_LLM_MODEL/E2E_LLM_TOKEN.
 * CostSideEffects: Billable model calls and sandbox evaluations; temporary project, session and model; retained score and artifacts.
 */
test("PUCT-COMPRESS documented text compression search", {
  tag: ["@real", "@category:e2e", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:real", "@tier:l4", "@judge:llm", "@sandbox:bubblewrap"],
}, async ({ page, journey }, info) => {
  const budget = positiveNumber("E2E_EVOLVE_RUN_TIMEOUT_MS", 7_200_000);
  const llmAudit = process.env.E2E_PUCT_LLM_EVALUATION === "1";
  const evaluationBudget = positiveNumber("E2E_PUCT_EVAL_TIMEOUT_MS", 3_900_000);
  test.setTimeout(budget + (llmAudit ? evaluationBudget : 0) + 240_000);
  await requireRealStack(info);
  const modelId = process.env.E2E_LLM_MODEL_ID;
  if (modelId) allowRealEnvException(info, "Use the configured real server-side model.");
  const env = modelId ? undefined : requireRealEnv(info, "E2E_LLM_BASE_URL", "E2E_LLM_MODEL", "E2E_LLM_TOKEN");
  const apiVariant = optionalModelSetting(process.env.E2E_LLM_API_VARIANT, "E2E_LLM_API_VARIANT",
    ["openai", "deepseek"] as const) as ModelApiVariant | undefined;
  const thinking = realModelThinking();
  const headers = authorizationHeader();
  const api = <T = any>(path: string) => drbApi<T>(page, path);
  const save = (name: string, data: unknown) => writeFile(info.outputPath(name), JSON.stringify(data, null, 2));
  const metrics: any = { case: "PUCT-COMPRESS", integration_status: "running", started_at: new Date().toISOString(), turns: [] };
  let fixture: Awaited<ReturnType<typeof createProjectAndSession>> | undefined;
  let runId: string | undefined;
  let searches: any[] = [];
  let primaryFailure: { error: unknown } | undefined;
  journey.scenario({ goal: "Complete the documented PUCT compression task and report its own final score",
    preconditions: ["Real model", "Working sandbox, Python environment and evolve sidecar"] });
  try {
    const doc = await readFile(new URL("../../../docs/zh/domains/evolve-a-solution.md", import.meta.url), "utf8");
    const prompt = doc.match(/```text\n([\s\S]*?)\n```/)?.[1];
    if (!prompt?.startsWith("/evolve-design ")) throw new Error("Tutorial task prompt is missing");
    metrics.document = "docs/zh/domains/evolve-a-solution.md";
    metrics.prompt = prompt;
    metrics.thinking = thinking;
    fixture = await createProjectAndSession(page, { approvalMode: "always_allow", ...thinking, projectName: `PUCT compression ${Date.now()}`,
      sessionTitle: "PUCT text compression", ...(modelId ? { modelId } : { model: {
        apiToken: env!.E2E_LLM_TOKEN!, baseUrl: env!.E2E_LLM_BASE_URL!, model: env!.E2E_LLM_MODEL!, name: "PUCT tutorial generator",
        ...(apiVariant ? { apiVariant } : {}), ...thinking,
      } }) });
    const prefix = `/api/sessions/${fixture.session.id}`;
    metrics.session_id = fixture.session.id;
    await openProjectSession(page, fixture);
    const box = page.locator("#composer-textarea");
    await expect(box, "Desktop session composer should be visible before starting billable research").toBeVisible({ timeout: 15_000 });
    const task = prompt.slice("/evolve-design ".length).trim()
      + `\nBackground candidate generation must inherit this Run's thinking mode (${thinking.thinkingMode}) and effort (${thinking.thinkingEffort}); do not override them in the proposal.`;
    await page.getByRole("button", { name: /^(Session settings|会话设置)$/ }).click({ timeout: 15_000 });
    await page.getByRole("button", { name: /^(Program evolution experiment|程序演进实验)$/ }).click({ timeout: 15_000 });
    const design = page.getByRole("dialog", { name: /^(New evolution run|新建程序演进实验)$/ });
    const puct = design.getByRole("radio", { name: /PUCT/ });
    await puct.click({ timeout: 15_000 });
    await expect(puct).toHaveAttribute("aria-checked", "true");
    await design.getByLabel(/^(Task|任务描述)$/).fill(task, { timeout: 15_000 });
    const fillInput = design.getByRole("button", { name: /^(Fill input|填入输入框)$/ });
    await expect(fillInput, "The provisioned evolution runtime must be ready").toBeEnabled({ timeout: 120_000 });
    await fillInput.click({ timeout: 15_000 });
    // Linux CI requires bubblewrap. If the product asks for direct execution,
    // the setup did not meet that prerequisite; do not approve the fallback.
    await expect(design).toBeHidden({ timeout: 15_000 });
    const command = page.locator(".composer-command");
    await expect(command).toHaveText("/evolve-design --algorithm puct");
    await expect(box).toHaveValue(task);
    await page.screenshot({ path: info.outputPath("selected-puct.png") });

    const send = async (text: string, useSeededDraft = false) => {
      // Desktop draws Stop instead of Send while a run (including auto-continue) is active.
      const sendButton = page.locator(".composer").getByRole("button", { name: /^(Send|Add to queue|发送|加入队列)$/ });
      await expect(sendButton, "Composer should be idle with a Send button before the next turn").toBeVisible({ timeout: 30_000 });
      if (!useSeededDraft) await box.fill(text, { timeout: 15_000 });
      await expect(sendButton, "Composer Send button should be enabled before the next turn").toBeEnabled({ timeout: 15_000 });
      const before = new Set((await api<any[]>(`${prefix}/runs`)).map(run => run.id));
      await sendButton.click({ timeout: 15_000 });
      let created: any;
      // Slash commands may expand into skill context, so compare persisted identities, not rewritten prompt text.
      await expect.poll(async () => {
        created = (await api<any[]>(`${prefix}/runs`)).find(run => !before.has(run.id));
        return created?.id;
      }, { timeout: 30_000 }).toBeTruthy();
      metrics.turns.push({ id: created.id, prompt: text });
      return created.id as string;
    };
    const initialRunId = await send(`/evolve-design --algorithm puct ${task}`, true);
    runId = initialRunId;
    const deadline = Date.now() + budget;
    let confirmations = 0;
    let complete = false;
    const waiter = new EvolveCompressionWait(initialRunId);
    while (Date.now() < deadline) {
      const runs = await api<any[]>(`${prefix}/runs`);
      searches = await api<any[]>(`/api/evolve/runs?sessionId=${fixture.session.id}`);
      const decision = waiter.observe(runs, searches, Date.now());
      runId = decision.runId;
      metrics.run = decision.run; metrics.searches = searches;
      await save("evolve-metrics.json", metrics);
      if (decision.action === "failed") throw new Error(decision.error);
      if (decision.action === "complete") {
        complete = true;
        break;
      }
      if (decision.action === "send") {
        if (confirmations++ >= 4) throw new Error("No search started after four design-checkpoint replies");
        const nextRunId = await send("你决定，按文档推荐规模直接跑；使用 PUCT，完成余下检查点并启动搜索。");
        waiter.adopt(nextRunId);
        runId = nextRunId;
      }
      await new Promise(resolve => setTimeout(resolve, 10_000));
    }
    expect(complete, "Main run and background search must finish within the run budget").toBe(true);
    const search = [...searches].sort((a, b) => a.createdAt.localeCompare(b.createdAt)).at(-1)!;
    metrics.search = search;
    const events = await api<any[]>(`/api/evolve/runs/${search.id}/events`);
    await save("evolve-events.json", events);
    // Quality never gates completion, including absent test scores and a winner equal to the seed.
    metrics.evaluation = evolutionScorecard(search, events);
    await save("quality-scorecard.json", metrics.evaluation);
    await info.attach("quality-scorecard", { path: info.outputPath("quality-scorecard.json"), contentType: "application/json" });
    expect(search.algorithm).toBe("puct");
    const supportsThinking = apiVariant !== undefined && THINKING_CONTROL_VARIANTS.includes(apiVariant);
    const expectedGoalThinking = thinking.thinkingMode === "disabled" && !supportsThinking ? "enabled" : thinking.thinkingMode;
    expect(search.goal.thinking, "Background mutations inherit the Run's thinking mode").toBe(expectedGoalThinking);
    if (apiVariant !== undefined && THINKING_EFFORT_VARIANTS.includes(apiVariant) && thinking.thinkingMode === "enabled") {
      expect(search.goal.thinkingEffort, "Background mutations inherit the Run's thinking effort").toBe(thinking.thinkingEffort);
    }
    expect(["succeeded", "budget_exhausted"], "Background search must complete normally").toContain(search.status);
    const finished = events.findLast(record => record.event.type === "search_finished");
    const eventStatus = finished?.event.status;
    const completionMatchesPersistedState = eventStatus === search.status
      || (search.status === "budget_exhausted" && eventStatus === "stopped");
    expect(completionMatchesPersistedState, "Completion event must agree with persisted search state").toBe(true);

    // Publication follows the product rule, not the case: finish() hands a winner
    // over only for a succeeded search that names a result node, publishWinner()
    // saves nothing when the seed staying best means there is no improvement, and
    // a budget stop publishes nothing. Require the artifact only when the search
    // actually had something to deliver, and record why delivery was skipped so
    // the results artifact can tell "nothing to deliver" from "delivery missing".
    const bestIndex = finished?.event.bestNodeIndex;
    const delivery = deliveryOutcome(search, bestIndex);
    metrics.search_status = search.status;
    metrics.best_node_index = bestIndex ?? null;
    if (!delivery.skipped) {
      // Match the actual selected code, not a fixed filename or an intermediate seed upload.
      const expectedHash = events.findLast(record => record.event.type === "expanded" && record.event.nodeIndex === bestIndex)
        ?.event.codeHash?.replace(/^sha256:/, "");
      expect(expectedHash, "Improving search identifies its result code").toBeTruthy();
      let artifact: any;
      let versions: any[] = [];
      let latest: any;
      await expect.poll(async () => {
        const catalog = await api<any[]>(`${prefix}/artifacts`);
        for (const item of catalog.filter(item => item.originMeta?.evolveRunId === search.id)) {
          const rows = await api<any[]>(`${prefix}/artifacts/${item.id}/versions`);
          const version = rows.find(v => v.content?.hash === expectedHash);
          if (version) { artifact = item; versions = rows; latest = version; return version.id; }
        }
        return undefined;
      }, { timeout: 30_000, message: "Search result code must be persisted as an artifact" }).toBeTruthy();
      const response = await page.request.get(`${apiBaseUrl()}${prefix}/artifact-versions/${latest.id}/content`, { headers });
      expect(response.ok()).toBe(true);
      const code = await response.text();
      expect(code.trim().length).toBeGreaterThan(0);
      await writeFile(info.outputPath("result.py"), code);
      metrics.delivery = { ...delivery, artifact_id: artifact.id, version_id: latest.id, logical_name: artifact.logicalName, versions };
    } else {
      metrics.delivery = delivery;
    }
    metrics.integration_status = "passed";
    if (llmAudit) {
      await save("evolve-metrics.json", metrics);
      try {
        await promisify(execFile)(process.env.PUCT_JUDGE_PYTHON ?? "python3", [
          fileURLToPath(new URL("../../../test/benchmarks/evolve-compression/judge.py", import.meta.url)),
          "--input", info.outputPath(), "--output", info.outputPath("llm-scorecard.json"),
        ], { timeout: evaluationBudget });
        metrics.llm_evaluation = JSON.parse(await readFile(info.outputPath("llm-scorecard.json"), "utf8"));
      } catch (error) {
        metrics.llm_evaluation = { status: "error", gating: false, total_score: null,
          error: error instanceof Error ? error.message : String(error) };
        await save("llm-scorecard.json", metrics.llm_evaluation);
      }
    }
    await page.screenshot({ path: info.outputPath("completed.png"), fullPage: true });
  } catch (error) {
    primaryFailure = { error };
    metrics.integration_status = "failed";
    metrics.error = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    await runTestCleanup(primaryFailure, async () => {
      metrics.finished_at = new Date().toISOString();
      if (fixture) {
        const prefix = `/api/sessions/${fixture.session.id}`;
        await save("session.json", await api(prefix).catch(() => null));
        await save("children.json", await api(`${prefix}/subagents`).catch(() => []));
        await save("artifacts.json", await api(`${prefix}/artifacts`).catch(() => []));
        searches = await api<any[]>(`/api/evolve/runs?sessionId=${fixture.session.id}`).catch(() => searches);
        for (const search of searches) {
          await save(`evolve-${search.id}.json`, { search, events: await api(`/api/evolve/runs/${search.id}/events`).catch(() => []) });
          if (["pending", "running"].includes(search.status)) await page.request.post(`${apiBaseUrl()}/api/evolve/runs/${search.id}/stop`, { headers }).catch(() => {});
        }
        if (runId) await page.request.post(`${apiBaseUrl()}${prefix}/runs/${runId}/cancel`, { headers }).catch(() => {});
        // Shared numeric measurements join this case's only metrics document.
        metrics.measurements = await measureSession(page.request, info, fixture.session.id,
          { evolveRunIds: searches.map(search => search.id) });
      }
      await save("evolve-metrics.json", metrics);
      if (fixture && process.env.E2E_KEEP_RESEARCH_RECORDS !== "1") await cleanupJourney(page, fixture);
    });
  }
});
