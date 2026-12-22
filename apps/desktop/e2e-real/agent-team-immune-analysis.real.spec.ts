// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import { writeFile } from "node:fs/promises";

import { expect } from "@playwright/test";
import type { Subagent } from "@sciencediscovery/schema";

import { writeCaseMetrics, measureSession } from "../../../test/helpers/case-measurements.ts";
import {
  adjustedRandIndex,
  apiJson,
  assertPng,
  fetchArtifactByName,
  generateImmuneScoresCsv,
  isNumericCell,
  parseCsv,
  patchSession,
  sessionArtifacts,
  uploadWorkspaceFile,
  waitForArtifact,
} from "../../../test/helpers/docs-e2e.ts";
import { assertScientificEnvironmentReady, waitForEnvironmentSetup } from "../../../test/helpers/environment-setup.ts";
import {
  cancelActiveSessionRuns,
  cleanupJourney,
  createProjectAndSession,
  environmentSetup,
  RunChainTimeoutError,
  waitForRunChainTerminal,
} from "../../../test/helpers/journeys.ts";
import { collectFinalDelivery } from "../../../test/helpers/real-delivery.ts";
import { deliveryFailureMessage, requiredArtifacts } from "../../../test/helpers/real-delivery.mjs";
import { realModelApiVariant, realModelThinking } from "../../../test/helpers/real-model-thinking.ts";
import { mainRunChain } from "../../../test/helpers/run-chain.ts";
import {
  allowRealEnvException,
  openProjectSession,
  requireRealEnv,
  requireRealStack,
  sendUserMessage,
  test,
} from "./benchmark-support.ts";

const REQUIRED_ARTIFACTS = [
  "report.md",
  "trace.md",
  "analysis.py",
  "correlation_matrix.csv",
  "cluster_assignments.csv",
  "correlation_heatmap.png",
  "dendrogram.png",
] as const;

const PROMPT = `请使用 science-research-team 分析我上传的 scores.csv。
每行代表一名患者。subject_id 是患者编号，cohort 是队列编码，二者不是免疫特征评分；immune_feature_01 到 immune_feature_38 是 38 项免疫特征评分。

目标：计算免疫特征评分之间的两两相关性，对特征做层次聚类，
识别一起变化的特征组合。只分析上传的数据，不做文献检索。
注意：聚类的对象是特征，不是患者。

先核对样本数、评分列、缺失值和常数列，说明处理方式。
说明选择哪种相关系数、如何转换为距离，以及采用的聚类方法。
评估合理的分组数，不要预先强制分成两组。

请由 code-engineer 完成分析，result-evaluator 复核，
再由 report-writer 整理交付。必须实际通过 task 委派内置 Specialist code-engineer、result-evaluator、report-writer，遵守 science-research-team 的工作流，最多进行 3 轮分析与复核。
输出中文报告 report.md、过程说明 trace.md、实际执行的分析代码 analysis.py、
相关性矩阵 correlation_matrix.csv、聚类归属表 cluster_assignments.csv、
相关性热图 correlation_heatmap.png 和树状图 dendrogram.png。
说明哪些结果通过复核，还有哪些限制。所有输出写入当前 Session 工作区，并通过正常产物交接登记为产物；最终回复列出全部文件名。`;

/**
 * E2E-META
 * Purpose: Exercise the published Agent Team immune-feature analysis walkthrough on the DA-14-1-shaped data:
 *   the coordinator delegates to code-engineer, result-evaluator and report-writer, and delivers the full set of
 *   Chinese report, trace, code, correlation matrix, feature clusters, heatmap and dendrogram artifacts.
 * Steps:
 *   1. Gate the isolated real stack and managed Python environment; create an owned project/session and upload a
 *      deterministic 3,948-patient, 38-score scores.csv with four planted feature groups.
 *   2. Submit the documented science-research-team clustering prompt with literature connectors disabled and wait
 *      for the delegated run chain to reach a terminal state.
 *   3. Verify required artifacts, all 38 feature assignments and a scientifically matching clustering (ARI), plot
 *      signatures, Chinese report/trace content, and the three built-in Specialist executions.
 * Environment: Isolated Desktop real stack with healthy Runner, task delegation and managed Python environment.
 * Type: real
 * LLM: Configured real generator for the coordinator and delegated Specialists.
 * WebSearch: none requested; connectors are disabled for the Session.
 * PaperSources: none; the prompt explicitly forbids literature search.
 * MCP: none; Session enabledConnectorIds is empty.
 * OtherExternal: Real model endpoint, local API/Runner/browser and managed Python (pandas/NumPy/SciPy/Matplotlib).
 * Credentials: E2E_API_TOKEN and E2E_LLM_MODEL_ID or E2E_LLM_BASE_URL/E2E_LLM_MODEL/E2E_LLM_TOKEN.
 * CostSideEffects: Billable LLM calls and temporary Project/Session/model records removed in finally.
 */
test("DOC-AGENT-TEAM immune feature correlation and hierarchical clustering", {
  tag: [
    "@real",
    "@category:e2e",
    "@os:linux",
    "@arch:amd64",
    "@arch:arm64",
    "@model:real",
    "@tier:l4",
    "@sandbox:bubblewrap",
  ],
  annotation: [
    { type: "capability", description: "managed-python" },
    { type: "capability", description: "task-delegation" },
  ],
}, async ({ page, journey }, info) => {
  const budget = Number(process.env.E2E_AGENT_TEAM_BUDGET_MS || 3_600_000);
  test.setTimeout(budget + 300_000);
  requireRealEnv(info, "E2E_API_TOKEN");
  await requireRealStack(info);

  const existingModelId = process.env.E2E_LLM_MODEL_ID?.trim() || process.env.E2E_MODEL_ID?.trim();
  if (existingModelId) {
    allowRealEnvException(info, "Reuse the isolated real model profile; credentials stay server-side.");
  }
  const real = existingModelId
    ? undefined
    : requireRealEnv(info, "E2E_LLM_BASE_URL", "E2E_LLM_MODEL", "E2E_LLM_TOKEN");
  const thinking = realModelThinking();
  const fixtureData = generateImmuneScoresCsv();

  const metrics: Record<string, any> = {
    case: "DOC-AGENT-TEAM",
    prompt: PROMPT,
    started_at: new Date().toISOString(),
    budget_ms: budget,
    delivery: "not_collected",
  };
  let fixture: Awaited<ReturnType<typeof createProjectAndSession>> | undefined;
  let runId: string | undefined;
  let initialRunId: string | undefined;
  let terminal = false;
  let children: Subagent[] = [];

  journey.scenario({
    goal: "Run the documented Agent Team immune-feature analysis and verify a complete, reviewed delivery",
    preconditions: [
      "Isolated real stack with a healthy Runner and managed Python environment",
      "Task delegation enabled for the three built-in Specialists",
      "Real model credentials",
    ],
  });

  try {
    const environment = await waitForEnvironmentSetup((timeout) => environmentSetup(page, timeout), {
      timeoutMs: 600_000,
    });
    assertScientificEnvironmentReady(environment, "Agent Team managed Python environment");

    fixture = await createProjectAndSession(page, {
      approvalMode: "always_allow",
      projectName: `Agent team immune ${Date.now()}`,
      sessionTitle: "Immune feature clustering",
      ...thinking,
      ...(existingModelId
        ? { modelId: existingModelId }
        : {
          model: {
            apiToken: real!.E2E_LLM_TOKEN!,
            apiVariant: realModelApiVariant(),
            baseUrl: real!.E2E_LLM_BASE_URL!,
            model: real!.E2E_LLM_MODEL!,
            name: `Agent-team generator ${Date.now()}`,
            ...thinking,
          },
        }),
    });
    const sessionId = fixture.session.id;
    await patchSession(page, sessionId, { enabledConnectorIds: [], specialistId: null });
    const reviewer = await apiJson<{ level?: string }>(
      page,
      `/api/sessions/${encodeURIComponent(sessionId)}/reviewer-specialist/settings`,
    );
    await apiJson(page, `/api/sessions/${encodeURIComponent(sessionId)}/reviewer-specialist/settings`, {
      data: { automaticReviewEnabled: false, level: reviewer.level ?? "quick" },
      method: "PUT",
    });

    await uploadWorkspaceFile(page, sessionId, "scores.csv", fixtureData.csv, "text/csv");
    const uploaded = await waitForArtifact(page, sessionId, "scores.csv", 60_000);
    expect(uploaded.origin).toBe("user_upload");
    metrics.session_id = sessionId;
    metrics.model_id = existingModelId ?? fixture.model?.id ?? null;
    metrics.fixture_rows = 3_948;
    metrics.fixture_features = 38;

    await openProjectSession(page, fixture);
    await journey.step(
      "Submit the documented Agent Team prompt and wait for the delegated run chain",
      "The coordinator and its Specialists reach a completed terminal delivery within the generation budget.",
      async () => {
        const run = await sendUserMessage(page, sessionId, PROMPT);
        runId = run.id;
        initialRunId = run.id;
        metrics.initial_run_id = run.id;
        metrics.run_id = run.id;
        try {
          const finished = await waitForRunChainTerminal(page, sessionId, run.id, { timeout: budget });
          terminal = true;
          runId = finished.run.id;
          metrics.run_id = runId;
          metrics.run_status = finished.run.status;
          metrics.run_error = finished.run.error ?? null;
          metrics.run_chain = finished.runs.map(({ id, status, automaticWake, queueOrder }) => ({
            id,
            status,
            automatic_wake: Boolean(automaticWake),
            queue_order: queueOrder,
          }));
        } catch (error) {
          if (!(error instanceof RunChainTimeoutError)) throw error;
          metrics.run_status = "budget_exhausted";
          metrics.run_error = error.message;
          const stopped = await cancelActiveSessionRuns(page, sessionId);
          metrics.shutdown = { ...stopped, runs: undefined };
          const chain = mainRunChain(stopped.runs ?? [], run.id);
          runId = chain.at(-1)?.id ?? run.id;
          terminal = stopped.status === "stopped";
          metrics.run_id = runId;
          metrics.run_chain = chain.map(({ id, status, automaticWake, queueOrder }) => ({
            id,
            status,
            automatic_wake: Boolean(automaticWake),
            queue_order: queueOrder,
          }));
        }
        metrics.generation_duration_ms = Date.now() - Date.parse(metrics.started_at);
        await writeFile(
          info.outputPath("team-metrics.json"),
          JSON.stringify(metrics, null, 2),
        );
        expect(metrics.run_status, "the Agent Team generation must not exhaust its budget").not.toBe("budget_exhausted");
        expect(metrics.run_status).toBe("completed");
        expect(terminal, "the delegated run chain should be terminal before collecting delivery").toBe(true);
      },
    );

    const delivery = await collectFinalDelivery(page, sessionId, runId!, initialRunId!, REQUIRED_ARTIFACTS);
    metrics.delivery = {
      status: delivery.status,
      run_status: delivery.run_status,
      run_error: delivery.run_error,
      errors: delivery.errors,
      artifacts: delivery.artifacts.map((artifact) => ({
        id: artifact.id,
        name: artifact.logicalName,
        version: artifact.version,
        bytes: artifact.bytes,
      })),
    };
    expect(delivery.status, deliveryFailureMessage(delivery)).toBe("passed");
    const required = requiredArtifacts(delivery.artifacts, [...REQUIRED_ARTIFACTS]);
    metrics.required_outputs = { missing: required.missing };
    expect(required.missing, "all documented deliverables should be handed off").toEqual([]);

    // `required.found` already prefers a main-workspace handoff over a nested
    // `subagents/<id>/` copy of the same file name, so key on it rather than on
    // a basename that would let whichever copy came last win.
    const delivered = new Map([...required.found.entries()]);
    await journey.step(
      "Verify the report, trace, code, matrix, clustering, plots and delegated Specialists",
      "Artifacts are nonempty and structurally complete; the clustering recovers the planted feature groups; the "
        + "three required built-in Specialists participated.",
      async () => {
        const report = delivered.get("report.md")?.text ?? "";
        const trace = delivered.get("trace.md")?.text ?? "";
        const code = delivered.get("analysis.py")?.text ?? "";
        const matrix = delivered.get("correlation_matrix.csv")?.text ?? "";
        const assignmentsText = delivered.get("cluster_assignments.csv")?.text ?? "";
        expect(report.length, "report.md should be substantive").toBeGreaterThan(500);
        expect(trace.length, "trace.md should be substantive").toBeGreaterThan(200);
        expect(code.length, "analysis.py should be executable code").toBeGreaterThan(100);

        expect(report).toMatch(/3,?948/u);
        expect(report).toContain("38");
        expect(report).toMatch(/Pearson|Spearman|皮尔逊|斯皮尔曼/iu);
        expect(report).toMatch(/层次聚类|hierarchical|linkage|Ward|average|complete/iu);
        expect(report).toMatch(/复核|review|评估|evaluator/iu);
        expect(report).toMatch(/局限|限制|limitation/iu);
        expect((report.match(/\p{Script=Han}/gu) ?? []).length, "report.md should be in Chinese").toBeGreaterThan(100);

        expect(trace).toContain("scores.csv");
        expect(trace).toMatch(/复核|review|evaluator|迭代/iu);

        expect(code).toMatch(/scores\.csv/u);
        expect(code).toMatch(/read_csv|pandas/iu);
        expect(code).toMatch(/corr|correlation/iu);
        expect(code).toMatch(/linkage|hierarchical|cluster/iu);

        // Parse the matrix instead of counting numbers in the raw text: the
        // feature names in the header carry digits too, so a text count would
        // accept a truncated matrix.
        const matrixTable = parseCsv(matrix);
        const headerNames = matrixTable.header.map((column) => column.trim().toLowerCase());
        const featureNames = new Set(fixtureData.features.map((feature) => feature.toLowerCase()));
        const featureColumns = fixtureData.features.map((feature) => {
          const index = headerNames.indexOf(feature.toLowerCase());
          expect(index, `correlation matrix header should contain ${feature}`).toBeGreaterThanOrEqual(0);
          return index;
        });
        const labelColumn = headerNames.findIndex((column) => !featureNames.has(column));
        const rowByFeature = new Map<string, string[]>();
        if (labelColumn >= 0) {
          for (const row of matrixTable.rows) {
            const label = (row[labelColumn] ?? "").trim().toLowerCase();
            if (featureNames.has(label) && !rowByFeature.has(label)) rowByFeature.set(label, row);
          }
        } else {
          // A matrix written without a label column lists its rows in header order.
          expect(
            matrixTable.rows.length,
            "correlation matrix should have one row per feature",
          ).toBe(fixtureData.features.length);
          matrixTable.rows.forEach((row, index) => {
            rowByFeature.set(headerNames[featureColumns[index]!]!, row);
          });
        }
        let numericCells = 0;
        for (const feature of fixtureData.features) {
          const row = rowByFeature.get(feature.toLowerCase());
          expect(row, `correlation matrix should have a row for ${feature}`).toBeDefined();
          for (const column of featureColumns) {
            if (isNumericCell(row![column])) numericCells += 1;
          }
        }
        expect(
          numericCells,
          "correlation matrix should hold 38x38 finite numeric cells",
        ).toBe(fixtureData.features.length ** 2);

        const assignmentTable = parseCsv(assignmentsText);
        const featureColumn = assignmentTable.header.findIndex((column) => /feature|特征|name/iu.test(column));
        const clusterColumn = assignmentTable.header.findIndex((column) =>
          /cluster|group|分组|簇|class|label/iu.test(column));
        expect(featureColumn, "cluster_assignments.csv should have a feature column").toBeGreaterThanOrEqual(0);
        expect(clusterColumn, "cluster_assignments.csv should have a cluster column").toBeGreaterThanOrEqual(0);
        const assignments = new Map<string, string>();
        for (const row of assignmentTable.rows) {
          const feature = row[featureColumn]?.trim();
          const cluster = row[clusterColumn]?.trim();
          if (feature && cluster) assignments.set(feature, cluster);
        }
        expect(assignments.size, "every one of the 38 features should have one cluster assignment").toBe(38);
        for (const feature of fixtureData.features) {
          expect(assignments.has(feature), `missing cluster assignment for ${feature}`).toBe(true);
        }
        const clusterCount = new Set(assignments.values()).size;
        expect(clusterCount, "a multi-cluster solution should be evaluated rather than forcing two groups").toBeGreaterThanOrEqual(2);
        expect(clusterCount).toBeLessThanOrEqual(8);
        const ari = adjustedRandIndex(assignments, fixtureData.plantedGroups);
        metrics.scientific = { cluster_count: clusterCount, adjusted_rand_index: ari };
        expect(
          ari,
          `the delivered feature clusters should recover the four planted correlated groups (ARI=${ari.toFixed(3)})`,
        ).toBeGreaterThan(0.6);

        for (const name of ["correlation_heatmap.png", "dendrogram.png"]) {
          const artifact = delivered.get(name);
          expect(artifact, `${name} should be delivered`).toBeDefined();
          const content = await fetchArtifactByName(page, sessionId, name, 60_000);
          assertPng(content.buffer, name);
          expect(content.buffer.length).toBeGreaterThan(5_000);
        }

        children = await apiJson<Subagent[]>(
          page,
          `/api/sessions/${encodeURIComponent(sessionId)}/subagents`,
        );
        for (const role of ["code-engineer", "result-evaluator", "report-writer"]) {
          expect(
            children.some((child) => String(child.specialistId ?? "").includes(role)),
            `Specialist ${role} should have been delegated through task`,
          ).toBe(true);
        }
        expect(
          children.filter((child) => child.status === "completed").length,
          "at least the three required Specialists should complete",
        ).toBeGreaterThanOrEqual(3);
        metrics.children = children.map((child) => ({
          id: child.id,
          specialist_id: child.specialistId,
          status: child.status,
          turn_count: child.turnCount,
        }));
      },
    );
  } catch (error) {
    metrics.status = "failed";
    metrics.error = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    metrics.finished_at = new Date().toISOString();
    if (fixture) {
      if (runId && !terminal) {
        const stopped = await cancelActiveSessionRuns(page, fixture.session.id).catch(() => ({ status: "error" }));
        metrics.shutdown = { ...stopped, runs: undefined };
      }
      try {
        metrics.measurements = await measureSession(page.request, info, fixture.session.id);
        await writeCaseMetrics(page.request, info, fixture.session.id).catch(() => undefined);
        children = await apiJson<Subagent[]>(
          page,
          `/api/sessions/${encodeURIComponent(fixture.session.id)}/subagents`,
        ).catch(() => children);
        metrics.children = children.map((child) => ({
          id: child.id,
          specialist_id: child.specialistId,
          status: child.status,
          turn_count: child.turnCount,
        }));
        const artifacts = await sessionArtifacts(page, fixture.session.id).catch(() => []);
        metrics.artifacts = artifacts.map((artifact) => ({
          id: artifact.id,
          name: artifact.logicalName ?? artifact.name,
          origin: artifact.origin,
        }));
        await writeFile(
          info.outputPath("team-metrics.json"),
          JSON.stringify(metrics, null, 2),
        );
        await info.attach("team-metrics", {
          path: info.outputPath("team-metrics.json"),
          contentType: "application/json",
        });
      } finally {
        if (!process.env.E2E_KEEP_RESEARCH_RECORDS) {
          await cleanupJourney(page, fixture).catch((error) => {
            console.warn(`[agent-team] cleanup: ${error instanceof Error ? error.message : String(error)}`);
          });
        }
      }
    }
  }
});
