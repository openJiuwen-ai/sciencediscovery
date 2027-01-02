// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { expect, type Page } from "@playwright/test";
import type {
  ArtifactReviewRun,
  ArtifactVersionProvenance,
  ReviewerAuditTask,
} from "@sciencediscovery/schema";

import { apiBaseUrl, authorizationHeader } from "../../../test/e2e-auth.ts";
import { writeCaseMetrics } from "../../../test/helpers/case-measurements.ts";
import {
  apiJson,
  assertPng,
  createProjectSession,
  distinctReferenceIds,
  fetchArtifactByName,
  fetchArtifactVersion,
  findArtifact,
  groupStatsFromCsv,
  parseCsv,
  patchSession,
  sessionArtifacts,
  sessionMcpInvocations,
  succeededMcpSources,
  trajectoryContains,
  waitForArtifact,
} from "../../../test/helpers/docs-e2e.ts";
import { assertScientificEnvironmentReady, waitForEnvironmentSetup } from "../../../test/helpers/environment-setup.ts";
import {
  cancelActiveSessionRuns,
  cleanupJourney,
  createProjectAndSession,
  environmentSetup,
  handlePermissionsUntilTerminal,
  waitForRunChainTerminal,
} from "../../../test/helpers/journeys.ts";
import { realModelApiVariant, realModelThinking } from "../../../test/helpers/real-model-thinking.ts";
import {
  allowRealEnvException,
  openProjectSession,
  requireRealEnv,
  requireRealStack,
  sendUserMessage,
  test,
} from "./benchmark-support.ts";

const plantCsvPath = fileURLToPath(new URL("../../../docs/examples/plant-growth.csv", import.meta.url));

const PLANT_PROMPT = `请分析已上传的文件 plant-growth.csv。它记录了三种施肥处理下 45 株植物的干重。

1. 用 pandas 读取文件，报告每种处理各有多少株植物。
2. 按处理汇总 dry_mass_g（n、均值、标准差），以表格给出。
3. 用单因素方差分析（scipy.stats.f_oneway）检验各处理的 dry_mass_g 均值是否不同，再用 Tukey HSD（scipy.stats.tukey_hsd）做两两比较。报告统计量和 p 值。
4. 画出按处理分组的 dry_mass_g 箱线图，并叠加每株植物的数据点，保存为 treatment-boxplot.png。
5. 各株植物的 light_hours 也不同。检查它在各处理之间是否均衡，并说明它能否解释处理间的差异。
6. 把表格、检验结果、图和简短的局限性说明写入 growth-report.md。
7. 把 growth-report.md 和 treatment-boxplot.png 登记为产物，并在最终回复中写出它们的文件名。

使用已经装有 pandas、SciPy 和 Matplotlib 的托管 Python 环境，所有计算都要实际运行，不要在回复中估算数字。`;

const LITERATURE_PROMPT = `请就下面的问题写一份简短、带引用的证据摘要：
向土壤中添加生物炭能否提高作物产量？这种效果是否取决于土壤 pH？

分三步完成：
1. 用 literature-searcher 在 PubMed 和 Europe PMC 中找到 6 到 10 项相关研究，优先选择荟萃分析和田间试验，并记录你运行过的检索式。
2. 用 evidence-extractor 为每项研究记录研究设计、作物、土壤 pH 范围和报告的产量效应，每一行都注明来源。
3. 用 report-writer 写出 biochar-yield-summary.md：一段话的回答、证据表、研究之间的分歧和局限性。每个事实性句子都要有行内引用，指向带 DOI 或 URL 的参考文献。

保持简短：这是证据摘要，不是完整综述。把 biochar-yield-summary.md 登记为产物，并在最终回复中写出文件名。

必须实际调用 task 依次委派内置 Specialist literature-searcher、evidence-extractor、report-writer，不能由主代理跳过任何一步或自行编造文献。必须实际调用已启用的 PubMed 和 Europe PMC MCP 工具；若某次检索没有结果，改写检索式后重试。只引用工具实际返回的文献。`;

const DEEPWIKI_PROMPT = `请用 DeepWiki 连接器查看 GitHub 上的 scipy/scipy 仓库。

1. 找到 scipy.stats.tukey_hsd 的实现位置，以及它用哪种分布计算 p 值和置信区间。
2. 记录它对各组的假设，例如方差相等或样本量相等。
3. 写出 tukey-hsd-notes.md，包含简短说明、DeepWiki 报告的源文件路径，并提醒 DeepWiki 的回答是生成式摘要，需要对照代码核实。

把 tukey-hsd-notes.md 登记为产物，并在最终回复中写出文件名。必须实际调用 DeepWiki MCP 工具，不要凭记忆作答。`;

const COMPUTATION_PROMPT = `请对照本 Session 中记录的代码执行检查 growth-report.md。对报告表格和检验结果中的每个数字，说明它由哪一次执行产生，并列出无法追溯到任何执行的数字。不要修改报告。把检查结果写入 computation-check.md，并登记为产物。必须实际加载 computation-reviewer Skill。`;

const GROUP_COMPARE_INSTRUCTIONS = `在上传的 CSV 中按某一列的分组比较另一列数值。
必须使用本 Skill 自带的脚本，不要只靠手算或另写一套分析：
1. 读取 $SCIENCEDISCOVERY_SKILLS_DIR/group-comparison/scripts/group_compare.py（或 read_skill 返回的资源路径）。
2. 在托管 Python 环境运行：
   python "$SCIENCEDISCOVERY_SKILLS_DIR/group-comparison/scripts/group_compare.py" <csv_path> <group_column> <value_column>
3. 不要改写脚本。确认生成 <value_column>-report.md、<value_column>-boxplot.png 和 <value_column>-summary.csv，并通过正常产物交接把三者全部登记为产物，最终回复写出文件名。
由用户指定 CSV 文件、分组列和数值列。报告每组的 n、均值和标准差，在托管 Python 环境中用 SciPy 做单因素方差分析和 Tukey HSD，画出叠加每个数据点的箱线图。`;

const GROUP_COMPARE_SCRIPT = `#!/usr/bin/env python3
"""Compare one numeric column across groups in a CSV."""
from __future__ import annotations

import sys
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
from scipy import stats


def main() -> int:
    if len(sys.argv) != 4:
        print("usage: group_compare.py <csv_path> <group_column> <value_column>", file=sys.stderr)
        return 2
    csv_path = Path(sys.argv[1])
    group_column, value_column = sys.argv[2], sys.argv[3]
    frame = pd.read_csv(csv_path)
    for column in (group_column, value_column):
        if column not in frame.columns:
            print(f"missing column: {column}", file=sys.stderr)
            return 2

    data = frame[[group_column, value_column]].dropna()
    groups = list(dict.fromkeys(data[group_column].astype(str).tolist()))
    arrays = [
        data.loc[data[group_column].astype(str) == group, value_column].astype(float).to_numpy()
        for group in groups
    ]

    rows = []
    for group, values in zip(groups, arrays):
        rows.append(
            {
                "group": group,
                "n": int(values.size),
                "mean": float(np.mean(values)) if values.size else 0.0,
                "std": float(np.std(values, ddof=1)) if values.size > 1 else 0.0,
            }
        )
    summary = pd.DataFrame(rows, columns=["group", "n", "mean", "std"])
    summary.to_csv(f"{value_column}-summary.csv", index=False)

    lines = [
        f"# {value_column} by {group_column}",
        "",
        "## Group summary",
        "",
        "| group | n | mean | std |",
        "| --- | ---: | ---: | ---: |",
    ]
    for row in rows:
        lines.append(
            f"| {row['group']} | {row['n']} | {row['mean']:.4f} | {row['std']:.4f} |"
        )
    lines += ["", "## One-way ANOVA", ""]
    if len(arrays) >= 2 and all(values.size > 1 for values in arrays):
        f_stat, p_value = stats.f_oneway(*arrays)
        lines.append(f"- F = {float(f_stat):.6g}")
        lines.append(f"- p = {float(p_value):.6g}")
    else:
        lines.append("- Not enough groups or observations for ANOVA.")
    lines += ["", "## Tukey HSD", ""]
    try:
        tukey = stats.tukey_hsd(*arrays)
        for i in range(len(groups)):
            for j in range(i + 1, len(groups)):
                lines.append(
                    f"- {groups[i]} vs {groups[j]}: p = {float(tukey.pvalue[i, j]):.6g}"
                )
    except Exception as error:  # pragma: no cover - diagnostic text for the report
        lines.append(f"- Tukey HSD unavailable: {error}")
    lines += [
        "",
        "## Notes",
        "",
        "- Calculations were executed on the uploaded CSV in the managed Python environment.",
        "- This report is descriptive; association does not establish causation.",
        "",
    ]
    Path(f"{value_column}-report.md").write_text("\\n".join(lines), encoding="utf-8")

    figure, axis = plt.subplots(figsize=(8, 5))
    positions = list(range(len(groups)))
    axis.boxplot(arrays, positions=positions, widths=0.55, showfliers=False)
    rng = np.random.default_rng(0)
    for position, values in zip(positions, arrays):
        jitter = rng.normal(position, 0.04, size=values.size)
        axis.scatter(jitter, values, s=14, alpha=0.65)
    axis.set_xticks(positions)
    axis.set_xticklabels(groups)
    axis.set_xlabel(group_column)
    axis.set_ylabel(value_column)
    axis.set_title(f"{value_column} by {group_column}")
    figure.tight_layout()
    figure.savefig(f"{value_column}-boxplot.png", dpi=150)
    plt.close(figure)
    print(
        f"Wrote {value_column}-report.md, {value_column}-boxplot.png, {value_column}-summary.csv"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
`;

async function uploadThroughComposer(
  page: Page,
  name: string,
  buffer: Buffer,
  mimeType: string,
): Promise<void> {
  const uploaded = page.waitForResponse(
    (response) => response.request().method() === "POST"
      && new URL(response.url()).pathname.endsWith("/workspace/upload"),
  );
  const chooserPromise = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "上传文件" }).click();
  await (await chooserPromise).setFiles({ name, mimeType, buffer });
  expect((await uploaded).status(), `upload ${name}`).toBe(201);
}

async function runToCompletion(
  page: Page,
  sessionId: string,
  prompt: string,
  timeoutMs: number,
): Promise<void> {
  const run = await sendUserMessage(page, sessionId, prompt);
  const finished = await waitForRunChainTerminal(page, sessionId, run.id, { timeout: timeoutMs });
  expect(
    finished.run.status,
    `Run chain ended ${finished.run.status}: ${finished.run.error ?? "no error"}`,
  ).toBe("completed");
}

async function disableAutomaticReview(page: Page, sessionId: string): Promise<void> {
  const settings = await apiJson<{ level?: string }>(
    page,
    `/api/sessions/${encodeURIComponent(sessionId)}/reviewer-specialist/settings`,
  );
  await apiJson(page, `/api/sessions/${encodeURIComponent(sessionId)}/reviewer-specialist/settings`, {
    data: { automaticReviewEnabled: false, level: settings.level ?? "quick" },
    method: "PUT",
  });
}

/**
 * E2E-META
 * Purpose: Walk the published quick-start case end to end: upload the sample CSV, run real statistics with a permission card,
 *   gather literature evidence, use an external MCP server, run computation review and a second report version, verify
 *   provenance, then reuse a newly created group-comparison Skill on a new Session.
 * Steps:
 *   1. Create a Project and Session, upload plant-growth.csv, run the statistics prompt while approving the real
 *      permission card, and verify growth-report.md, treatment-boxplot.png and the automatic Quick review.
 *   2. Enable PubMed and Europe PMC, start the three literature Specialists, and verify the cited biochar summary.
 *   3. Add the public DeepWiki Streamable HTTP MCP server, run its tool, and verify tukey-hsd-notes.md.
 *   4. Run computation-reviewer and revise growth-report.md into a second registered version without changing numbers.
 *   5. Verify figure command/log/package provenance, user-upload origin and the Session approval mode.
 *   6. Create the group-comparison Skill with its script, run it in a new Session on light_hours, and verify outputs.
 * Environment: Isolated Desktop real stack, healthy Runner and managed Python environment with pandas/SciPy/Matplotlib.
 * Type: real
 * LLM: Configured real generator for every Session and the built-in three-role literature team.
 * WebSearch: Live configured providers available to the literature Session.
 * PaperSources: Live PubMed and Europe PMC MCP sources.
 * MCP: Live PubMed, Europe PMC and public https://mcp.deepwiki.com/mcp Streamable HTTP server.
 * OtherExternal: Real model endpoint, literature services, DeepWiki, local API/Runner/browser and managed Python packages.
 * Credentials: E2E_API_TOKEN and E2E_LLM_MODEL_ID or E2E_LLM_BASE_URL/E2E_LLM_MODEL/E2E_LLM_TOKEN.
 * CostSideEffects: Billable LLM calls, live external requests, and a temporary Project/Session/model, Skill and MCP server
 *   removed in finally.
 */
test("DOC-QUICK-START published walkthrough from plant data through reusable Skill", {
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
  const budget = Number(process.env.E2E_QUICK_START_BUDGET_MS || 5_400_000);
  test.setTimeout(budget + 600_000);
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
  const plantCsvBuffer = await readFile(plantCsvPath);
  const plantCsv = plantCsvBuffer.toString("utf8");

  const metrics: Record<string, any> = {
    case: "DOC-QUICK-START",
    started_at: new Date().toISOString(),
    budget_ms: budget,
    steps: {},
  };
  let fixture: Awaited<ReturnType<typeof createProjectAndSession>> | undefined;
  let modelId: string | undefined;
  let mainSessionId: string | undefined;
  const sessionIds: string[] = [];
  let createdSkillId: string | undefined;
  let deepwikiId: string | undefined;
  let originalReviewerEnabled: boolean | undefined;
  let originalGlobalOverrides: Record<string, unknown> | undefined;

  journey.scenario({
    goal: "Follow the complete quick-start documentation on the real product and leave traceable artifacts",
    preconditions: [
      "Isolated real stack with a healthy Runner and managed Python environment",
      "Real model credentials",
      "Live PubMed, Europe PMC and DeepWiki network access",
    ],
  });

  try {
    const environment = await waitForEnvironmentSetup((timeout) => environmentSetup(page, timeout), {
      timeoutMs: 600_000,
    });
    assertScientificEnvironmentReady(environment, "Quick-start managed Python environment");

    const reviewerSettings = await apiJson<{ enabled: boolean }>(page, "/api/reviewer-specialist/settings");
    originalReviewerEnabled = reviewerSettings.enabled;
    await apiJson(page, "/api/reviewer-specialist/settings", {
      data: { enabled: true },
      method: "PUT",
    });

    const globalSettings = await apiJson<{ overrides?: Record<string, unknown> }>(page, "/api/settings");
    originalGlobalOverrides = { ...(globalSettings.overrides ?? {}) };

    fixture = await createProjectAndSession(page, {
      approvalMode: "ask_for_dangerous",
      projectName: `Quick start ${Date.now()}`,
      sessionTitle: "Plant growth statistics",
      ...thinking,
      ...(existingModelId
        ? { modelId: existingModelId }
        : {
          model: {
            apiToken: real!.E2E_LLM_TOKEN!,
            apiVariant: realModelApiVariant(),
            baseUrl: real!.E2E_LLM_BASE_URL!,
            model: real!.E2E_LLM_MODEL!,
            name: `Quick-start generator ${Date.now()}`,
            ...thinking,
          },
        }),
    });
    modelId = existingModelId ?? fixture.model?.id;
    mainSessionId = fixture.session.id;
    sessionIds.push(mainSessionId);

    await patchSession(page, mainSessionId, { enabledConnectorIds: ["web"] });
    const sessionReview = await apiJson<{ level?: string }>(
      page,
      `/api/sessions/${encodeURIComponent(mainSessionId)}/reviewer-specialist/settings`,
    );
    await apiJson(page, `/api/sessions/${encodeURIComponent(mainSessionId)}/reviewer-specialist/settings`, {
      data: { automaticReviewEnabled: true, level: sessionReview.level ?? "quick" },
      method: "PUT",
    });

    await journey.step(
      "Upload plant-growth.csv and run the statistics prompt with the permission card",
      "The uploaded CSV is a user-upload artifact, the interactive approval is exercised, and the report and PNG exist.",
      async () => {
        await openProjectSession(page, fixture!);
        await uploadThroughComposer(page, "plant-growth.csv", plantCsvBuffer, "text/csv");
        const uploaded = await waitForArtifact(page, mainSessionId!, "plant-growth.csv", 60_000);
        expect(uploaded.origin).toBe("user_upload");

        const run = await sendUserMessage(page, mainSessionId!, PLANT_PROMPT);
        const permissions = await handlePermissionsUntilTerminal(page, mainSessionId!, run.id, {
          decision: "allow-matching",
          timeout: budget,
        });
        expect(permissions.decisions, "the first local code execution should require an approval").toBeGreaterThan(0);
        const finished = await waitForRunChainTerminal(page, mainSessionId!, run.id, { timeout: budget });
        expect(
          finished.run.status,
          `Plant analysis ended ${finished.run.status}: ${finished.run.error ?? "no error"}`,
        ).toBe("completed");

        const report = await fetchArtifactByName(page, mainSessionId!, "growth-report.md", 180_000);
        expect(report.text).toContain("dry_mass_g");
        expect(report.text).toContain("light_hours");
        for (const treatment of ["control", "fertilizer_a", "fertilizer_b"]) {
          expect(report.text, `report should mention ${treatment}`).toContain(treatment);
        }
        expect(report.text).toMatch(/ANOVA|方差分析/iu);
        expect(report.text).toMatch(/Tukey/iu);
        expect(report.text).toMatch(/\b15\b/u);

        const figure = await fetchArtifactByName(page, mainSessionId!, "treatment-boxplot.png", 180_000);
        assertPng(figure.buffer, "treatment-boxplot.png");
        metrics.steps.plants = {
          report_version: report.version,
          figure_version: figure.version,
          permission_decisions: permissions.decisions,
        };
      },
    );

    let reviewSummary = "- Reviewer 指出报告中的部分数字尚未关联到产生它们的执行记录。";
    await journey.step(
      "Wait for the automatic Quick review of growth-report.md",
      "An independent Quick review completes and its read-only card names the report.",
      async () => {
        let task: ReviewerAuditTask | undefined;
        await expect.poll(async () => {
          const tasks = await apiJson<ReviewerAuditTask[]>(
            page,
            `/api/sessions/${encodeURIComponent(mainSessionId!)}/reviewer-audit-tasks`,
          );
          const growth = await findArtifact(
            await sessionArtifacts(page, mainSessionId!),
            "growth-report.md",
          );
          const versions = growth
            ? await apiJson<Array<{ id: string; version: number }>>(
              page,
              `/api/sessions/${encodeURIComponent(mainSessionId!)}/artifacts/${encodeURIComponent(growth.id)}/versions`,
            )
            : [];
          const firstVersion = versions.sort((left, right) => left.version - right.version)[0];
          const candidates = tasks.filter((entry) => entry.origin === "artifact_registered"
            && entry.reviewLevel === "quick"
            && (!firstVersion || entry.artifactVersionIds.includes(firstVersion.id)));
          task = candidates.find((entry) => entry.status === "completed") ?? candidates.at(-1);
          return task?.status;
        }, {
          message: "automatic Quick review for growth-report.md should complete",
          timeout: 240_000,
          intervals: [1_000, 2_000, 5_000],
        }).toBe("completed");
        expect(task?.reviewIds?.length ?? 0).toBeGreaterThan(0);
        const reviews = await apiJson<ArtifactReviewRun[]>(
          page,
          `/api/sessions/${encodeURIComponent(mainSessionId!)}/artifact-reviews`,
        );
        const review = reviews.find((entry) => task!.reviewIds?.includes(entry.id));
        expect(review, "the completed audit should link its review record").toBeDefined();
        const findings = review!.findings
          .map((finding) => `- [${finding.severity}] ${finding.message}`)
          .join("\n");
        if (findings.trim()) reviewSummary = findings;
        metrics.steps.review = { task_id: task!.id, review_id: review!.id, findings: review!.findings.length };

        await openProjectSession(page, fixture!);
        const card = page.getByTestId("review-card").last();
        await expect(card).toBeVisible({ timeout: 120_000 });
        if (await card.locator(".review-head").getAttribute("aria-expanded") !== "true") {
          await card.locator(".review-head").click();
        }
        await expect(card.locator(".review-artifact-name").last()).toContainText("growth-report.md");
      },
    );

    await journey.step(
      "Enable PubMed/Europe PMC and run the three-Specialist biochar evidence summary",
      "The cited summary is declared, the literature MCP calls are recorded, and the three Specialists ran.",
      async () => {
        // `PUT /api/settings` replaces the whole overrides object, and creating
        // the fixture model above may have set a global default model. Re-read
        // the live overrides so this PUT keeps them; `originalGlobalOverrides`
        // stays the pre-test snapshot that `finally` restores.
        const liveGlobal = await apiJson<{ overrides?: Record<string, unknown> }>(page, "/api/settings");
        const liveOverrides = { ...(liveGlobal.overrides ?? {}) };
        const before = (liveOverrides.enabledConnectorIds as string[] | undefined) ?? [];
        const defaults = [...new Set([...before, "web", "pubmed", "europe-pmc"])];
        await apiJson(page, "/api/settings", {
          data: {
            ...liveOverrides,
            enabledConnectorIds: defaults,
          },
          method: "PUT",
        });

        const literatureSession = await createProjectSession(
          page,
          fixture!.project.id,
          "Biochar literature evidence",
          modelId,
        );
        sessionIds.push(literatureSession.id);
        await patchSession(page, literatureSession.id, {
          enabledSkillIds: ["literature-searcher", "evidence-extractor", "report-writer"],
          enabledSkillLibraries: [],
          skillSelectionMode: "selected",
          specialistId: null,
        });
        await disableAutomaticReview(page, literatureSession.id);

        const settings = await apiJson<{ effective: { enabledConnectorIds: string[] } }>(
          page,
          `/api/sessions/${encodeURIComponent(literatureSession.id)}/settings`,
        );
        expect(settings.effective.enabledConnectorIds).toEqual(
          expect.arrayContaining(["pubmed", "europe-pmc"]),
        );

        await openProjectSession(page, { project: fixture!.project, session: literatureSession });
        await runToCompletion(page, literatureSession.id, LITERATURE_PROMPT, budget);

        const summary = await fetchArtifactByName(
          page,
          literatureSession.id,
          "biochar-yield-summary.md",
          180_000,
        );
        expect(summary.text).toMatch(/PubMed/iu);
        expect(summary.text).toMatch(/Europe\s*PMC/iu);
        const sources = distinctReferenceIds(summary.text);
        expect(
          sources.length,
          "the evidence summary should cite at least six distinct sources",
        ).toBeGreaterThanOrEqual(6);

        // The trajectory index labels an MCP entry with its tool id only, so the
        // audit trail is what proves which source actually ran.
        const invocations = await sessionMcpInvocations(page, literatureSession.id);
        const succeededSources = succeededMcpSources(invocations);
        expect(succeededSources, "PubMed MCP calls should have succeeded").toContain("pubmed");
        expect(succeededSources, "Europe PMC MCP calls should have succeeded").toContain("europe-pmc");

        const subagents = await apiJson<Array<{ specialistId?: string }>>(
          page,
          `/api/sessions/${encodeURIComponent(literatureSession.id)}/subagents`,
        );
        for (const role of ["literature-searcher", "evidence-extractor", "report-writer"]) {
          expect(
            subagents.some((subagent) => String(subagent.specialistId ?? "").includes(role)),
            `Specialist ${role} should have run`,
          ).toBe(true);
        }
        metrics.steps.literature = {
          session_id: literatureSession.id,
          artifact_version: summary.version,
          sources: sources.length,
          mcp_invocations: invocations.length,
          mcp_sources: succeededSources,
          subagents: subagents.length,
        };
      },
    );

    await journey.step(
      "Add DeepWiki and run the external MCP verification prompt",
      "The public MCP server discovers tools, the run records an MCP call, and tukey-hsd-notes.md is delivered.",
      async () => {
        const server = await apiJson<{ id: string }>(page, "/api/mcp/servers", {
          data: {
            name: "DeepWiki",
            transport: "http",
            url: "https://mcp.deepwiki.com/mcp",
            enabled: true,
          },
          method: "POST",
        });
        deepwikiId = server.id;
        await expect.poll(async () => {
          const tools = await apiJson<any[]>(
            page,
            `/api/mcp/sources/${encodeURIComponent(deepwikiId!)}/tools`,
          );
          return tools.length;
        }, {
          message: "DeepWiki MCP should discover at least one tool",
          timeout: 180_000,
          intervals: [500, 1_000, 2_000],
        }).toBeGreaterThan(0);

        const deepwikiSession = await createProjectSession(
          page,
          fixture!.project.id,
          "DeepWiki tukey_hsd notes",
          modelId,
        );
        sessionIds.push(deepwikiSession.id);
        await patchSession(page, deepwikiSession.id, {
          enabledConnectorIds: [deepwikiId],
          enabledSkillIds: [],
          enabledSkillLibraries: [],
          skillSelectionMode: "selected",
          specialistId: null,
        });
        await disableAutomaticReview(page, deepwikiSession.id);

        await openProjectSession(page, { project: fixture!.project, session: deepwikiSession });
        await runToCompletion(page, deepwikiSession.id, DEEPWIKI_PROMPT, budget);

        const notes = await fetchArtifactByName(page, deepwikiSession.id, "tukey-hsd-notes.md", 180_000);
        expect(notes.text).toMatch(/tukey_hsd/iu);
        expect(notes.text).toMatch(/scipy/iu);
        expect(notes.text).toMatch(/假设|方差|样本量|assumption/iu);
        expect(notes.text).toMatch(/生成式|核实|摘要|generated|verify/iu);
        const invocations = await sessionMcpInvocations(page, deepwikiSession.id);
        const succeededSources = succeededMcpSources(invocations);
        expect(
          succeededSources,
          "a DeepWiki MCP call should have succeeded",
        ).toContain(deepwikiId);
        metrics.steps.deepwiki = {
          session_id: deepwikiSession.id,
          artifact_version: notes.version,
          mcp_invocations: invocations.length,
          mcp_sources: succeededSources,
        };
      },
    );

    await journey.step(
      "Run computation-reviewer and revise growth-report.md into version 2",
      "The computation check is delivered without changing the report, then a second report version adds source mapping.",
      async () => {
        await openProjectSession(page, fixture!);
        const reportBefore = await fetchArtifactByName(page, mainSessionId!, "growth-report.md", 60_000);
        expect(reportBefore.versions).toHaveLength(1);
        const firstText = reportBefore.text;

        await runToCompletion(page, mainSessionId!, COMPUTATION_PROMPT, budget);
        const check = await fetchArtifactByName(page, mainSessionId!, "computation-check.md", 180_000);
        expect(check.text).toContain("growth-report.md");
        expect(check.text).toMatch(/执行|execution|trace|来源/iu);
        const afterCheck = await fetchArtifactByName(page, mainSessionId!, "growth-report.md", 60_000);
        expect(afterCheck.versions, "computation-reviewer must not modify the report").toHaveLength(1);

        const revisionPrompt = `Reviewer 卡片列出了 growth-report.md 中没有关联到记录证据的数字。实际 Reviewer findings：
${reviewSummary}

请添加一个简短的"数字来源"小节，为每个表格和检验写明产生它的脚本和结果文件，并把被指出的数值关联到这些记录。不要重新运行分析，也不要改动任何数字。保存文件，并再次登记 growth-report.md，使它成为同一产物的第 2 版。`;
        await runToCompletion(page, mainSessionId!, revisionPrompt, budget);

        const reportAfter = await fetchArtifactByName(page, mainSessionId!, "growth-report.md", 180_000);
        expect(reportAfter.versions, "growth-report.md should have exactly two versions").toHaveLength(2);
        expect(reportAfter.text).not.toBe(firstText);
        expect(reportAfter.text).toMatch(/数字来源|数据来源|溯源/iu);
        const firstNumbers = new Set(
          (firstText.match(/\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/gu) ?? [])
            .filter((token) => token.includes(".") && token.length >= 4),
        );
        expect(firstNumbers.size).toBeGreaterThan(0);
        for (const number of firstNumbers) {
          expect(reportAfter.text, `version 2 must preserve ${number}`).toContain(number);
        }
        const oldVersion = reportAfter.versions.find((version) => version.version === 1);
        expect(oldVersion, "version 1 should remain stored").toBeDefined();
        const oldContent = await fetchArtifactVersion(page, mainSessionId!, oldVersion!.id);
        expect(oldContent.text).toBe(firstText);
        metrics.steps.review_revision = {
          final_version: reportAfter.version,
          versions: reportAfter.versions.map((version) => version.version),
        };
      },
    );

    await journey.step(
      "Verify provenance, user upload origin and the Session approval mode",
      "The figure provenance contains code, execution log and managed package versions; the CSV is a user upload and "
        + "the Session remains in request-approval mode.",
      async () => {
        const figure = await fetchArtifactByName(page, mainSessionId!, "treatment-boxplot.png", 60_000);
        const provenance = await apiJson<ArtifactVersionProvenance>(
          page,
          `/api/sessions/${encodeURIComponent(mainSessionId!)}/artifact-versions/${encodeURIComponent(figure.version.id)}/provenance`,
        );
        expect(provenance.version).toMatchObject({
          artifactId: figure.artifact.id,
          id: figure.version.id,
        });
        expect(provenance.version.executionRunIds?.length ?? 0).toBeGreaterThan(0);
        expect(provenance.code.length).toBeGreaterThan(0);
        expect(provenance.executionLog.length).toBeGreaterThan(0);
        const hasManagedPackages = provenance.environments.some((revision) => {
          const packages = revision.packages.map((value) => String(value).toLowerCase());
          return ["pandas", "scipy", "matplotlib"].every((name) =>
            packages.some((value) => value.includes(name)));
        });
        expect(
          hasManagedPackages,
          "the figure provenance should record pandas, SciPy and Matplotlib",
        ).toBe(true);

        const uploaded = findArtifact(await sessionArtifacts(page, mainSessionId!), "plant-growth.csv");
        expect(uploaded?.origin).toBe("user_upload");
        const detail = await apiJson<{ approvalMode?: string }>(
          page,
          `/api/sessions/${encodeURIComponent(mainSessionId!)}`,
        );
        expect(detail.approvalMode).toBe("ask_for_dangerous");
        metrics.steps.provenance = {
          code_entries: provenance.code.length,
          execution_logs: provenance.executionLog.length,
          environments: provenance.environments.length,
        };
      },
    );

    await journey.step(
      "Create the group-comparison Skill and run it in a new Session on light_hours",
      "The new Skill carries its script, a fresh Session runs it on light_hours, and the report/plot/table match the CSV.",
      async () => {
        const skill = await apiJson<any>(page, "/api/skills", {
          data: {
            name: "group-comparison",
            description: "Compare one numeric column across groups in an uploaded CSV using the bundled script.",
            instructions: GROUP_COMPARE_INSTRUCTIONS,
            metadata: { version: "1.0.0" },
            resources: [{ path: "scripts/group_compare.py", content: GROUP_COMPARE_SCRIPT }],
          },
          method: "POST",
        });
        createdSkillId = skill.id;
        expect(
          skill.resources?.some((resource: any) =>
            resource.path === "scripts/group_compare.py" || resource.name === "scripts/group_compare.py"),
          "the Skill should contain its analysis script",
        ).toBe(true);

        const skillSession = await createProjectSession(
          page,
          fixture!.project.id,
          "Group comparison skill run",
          modelId,
        );
        sessionIds.push(skillSession.id);
        await patchSession(page, skillSession.id, {
          enabledConnectorIds: [],
          enabledSkillIds: [createdSkillId],
          enabledSkillLibraries: [],
          skillSelectionMode: "selected",
          specialistId: null,
        });
        await disableAutomaticReview(page, skillSession.id);

        await openProjectSession(page, { project: fixture!.project, session: skillSession });
        await uploadThroughComposer(page, "plant-growth.csv", plantCsvBuffer, "text/csv");
        await waitForArtifact(page, skillSession.id, "plant-growth.csv", 60_000);

        const skillPrompt = `用 group-comparison 分析 plant-growth.csv，比较不同 treatment 分组之间的 light_hours。
必须加载 group-comparison Skill，并实际运行 $SCIENCEDISCOVERY_SKILLS_DIR/group-comparison/scripts/group_compare.py（分组列 treatment，数值列 light_hours），不要改写脚本或改用其他分析脚本。
把生成的 light_hours-report.md、light_hours-boxplot.png 和 light_hours-summary.csv 通过正常产物交接登记为产物，并在最终回复写出文件名。`;
        await runToCompletion(page, skillSession.id, skillPrompt, budget);

        const report = await fetchArtifactByName(page, skillSession.id, "light_hours-report.md", 180_000);
        expect(report.text).toContain("light_hours");
        expect(report.text).toContain("treatment");
        expect(report.text).not.toContain("dry_mass_g");
        const figure = await fetchArtifactByName(page, skillSession.id, "light_hours-boxplot.png", 180_000);
        assertPng(figure.buffer, "light_hours-boxplot.png");
        const summary = await fetchArtifactByName(page, skillSession.id, "light_hours-summary.csv", 180_000);
        const observed = parseCsv(summary.text);
        const groupColumn = observed.header.findIndex((column) => /group|分组/iu.test(column));
        const nColumn = observed.header.findIndex((column) => /^n$/iu.test(column));
        const meanColumn = observed.header.findIndex((column) => /mean|均值/iu.test(column));
        const stdColumn = observed.header.findIndex((column) => /std|标准差/iu.test(column));
        expect(Math.min(groupColumn, nColumn, meanColumn, stdColumn)).toBeGreaterThanOrEqual(0);
        const expected = groupStatsFromCsv(plantCsv, "treatment", "light_hours");
        expect(expected).toHaveLength(3);
        for (const row of expected) {
          const actual = observed.rows.find((candidate) => candidate[groupColumn] === row.group);
          expect(actual, `summary should include ${row.group}`).toBeDefined();
          expect(Number(actual![nColumn])).toBe(row.n);
          expect(Math.abs(Number(actual![meanColumn]) - row.mean)).toBeLessThan(0.01);
          expect(Math.abs(Number(actual![stdColumn]) - row.std)).toBeLessThan(0.01);
        }
        expect(await trajectoryContains(page, skillSession.id, /group-comparison/iu)).toBe(true);
        expect(await trajectoryContains(page, skillSession.id, /group_compare\.py/iu)).toBe(true);
        metrics.steps.skill = {
          skill_id: createdSkillId,
          session_id: skillSession.id,
          report_version: report.version,
          summary_version: summary.version,
        };
      },
    );

    await writeFile(
      info.outputPath("quick-start-metrics.json"),
      JSON.stringify({ ...metrics, status: "passed", finished_at: new Date().toISOString() }, null, 2),
    );
    await info.attach("quick-start-metrics", {
      path: info.outputPath("quick-start-metrics.json"),
      contentType: "application/json",
    });
  } catch (error) {
    metrics.status = "failed";
    metrics.error = error instanceof Error ? error.message : String(error);
    await writeFile(
      info.outputPath("quick-start-metrics.json"),
      JSON.stringify({ ...metrics, finished_at: new Date().toISOString() }, null, 2),
    ).catch(() => undefined);
    throw error;
  } finally {
    if (fixture && !process.env.E2E_KEEP_RESEARCH_RECORDS) {
      await writeCaseMetrics(page.request, info, fixture.session.id).catch(() => undefined);
      for (const sessionId of sessionIds) {
        await cancelActiveSessionRuns(page, sessionId).catch((error) => {
          console.warn(`[quick-start] cancel ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
      await cleanupJourney(page, fixture).catch((error) => {
        console.warn(`[quick-start] cleanup: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    if (createdSkillId) {
      await page.request.delete(`${apiBaseUrl()}/api/skills/${encodeURIComponent(createdSkillId)}`, {
        headers: { ...authorizationHeader(), "content-type": "application/json" },
        data: { force: true },
      }).catch(() => undefined);
    }
    if (deepwikiId) {
      await page.request.delete(`${apiBaseUrl()}/api/mcp/servers/${encodeURIComponent(deepwikiId)}`, {
        headers: authorizationHeader(),
      }).catch(() => undefined);
    }
    if (originalReviewerEnabled !== undefined) {
      await apiJson(page, "/api/reviewer-specialist/settings", {
        data: { enabled: originalReviewerEnabled },
        method: "PUT",
      }).catch(() => undefined);
    }
    if (originalGlobalOverrides) {
      await apiJson(page, "/api/settings", {
        data: originalGlobalOverrides,
        method: "PUT",
      }).catch(() => undefined);
    }
  }
});
