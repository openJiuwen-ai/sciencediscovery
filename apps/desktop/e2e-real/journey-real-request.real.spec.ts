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

import { writeCaseMetrics } from "../../../test/helpers/case-measurements.ts";
import {
  environmentSetupBlockedReason,
  J5_ENVIRONMENT_SETUP_TIMEOUT_MS,
  J5_RUN_TIMEOUT_MS,
  J5_TEST_TIMEOUT_MS,
  waitForEnvironmentSetup,
} from "../../../test/helpers/environment-setup.ts";
import {
  cleanupJourney,
  createProjectAndSession,
  environmentSetup,
  waitForRunTerminal,
} from "../../../test/helpers/journeys.ts";
import { realModelApiVariant, realModelThinking } from "../../../test/helpers/real-model-thinking.ts";
import type { SessionArtifactOutput } from "../src/api/types.js";
import { artifactName } from "../src/app/artifact-labels.js";
import { api, openProjectSession, requireRealEnv, requireRealStack, sendUserMessage, test } from "./benchmark-support.ts";
import { skipReal } from "./support.js";

// Static suite metadata is inherited by each framework-expanded journey.
test.describe("journey-real-request.spec", { tag: ["@category:e2e", "@os:linux", "@arch:amd64", "@model:real", "@tier:l4", "@sandbox:bubblewrap"] }, () => {
  /**
   * E2E-META
   * Purpose: A real user request can generate measurements, calculate summary statistics, and deliver a referenced Markdown result through the full stack.
   * Steps:
   *   1. Gate real credentials/full-stack health, allow the full managed Python bootstrap retry window, then register the requested model and prepare a Project/Session.
   *   2. Ask naturally for generated measurement data, mean/standard deviation, and a Markdown report whose filename the model chooses.
   *   3. Observe running/terminal feedback and at least one user-visible code-execution-class tool step.
   *   4. Verify a non-empty answer, at least one previewable .md Artifact, and a filename mentioned by the answer that matches the Artifact catalog.
   * Environment: Desktop on an isolated stack at E2E_BASE_URL with API/Runner/Gateway healthy and managed Python ready.
   * Type: real
   * LLM: live OpenAI-compatible provider selected by E2E_LLM_BASE_URL and E2E_LLM_MODEL; wording, filenames, and tool sequence vary.
   * WebSearch: none requested
   * PaperSources: none
   * MCP: local workspace/code/artifact tools only; exact tool name and call count are intentionally not fixed.
   * OtherExternal: configured live LLM endpoint; generated code executes in the offline local sandbox.
   * Credentials: E2E_API_TOKEN, E2E_LLM_BASE_URL, E2E_LLM_MODEL, and E2E_LLM_TOKEN.
   * CostSideEffects: billable provider tokens/rate limits; temporary local model and Project records are deleted in finally.
   */
  test("J5 真实请求生成统计结果并交付 Markdown", {
    tag: "@real",
    annotation: { type: "capability", description: "managed-python" },
  }, async ({ journey, page }, testInfo) => {
    test.setTimeout(J5_TEST_TIMEOUT_MS);
    journey.scenario({
      goal: "一位不关心内部机制的研究员，只想像跟同事说话一样提一个需求，然后拿到能打开的结果文件。"
        + "这条旅程回答的是「用户那样说，产品自己走得通吗」。",
      preconditions: [
        "E2E_REAL=1 或 CI_ALLOW_REAL=1，且已配置 API 与真实模型凭据（缺失即判 BLOCKED）",
        "API / Runner / Gateway 健康，托管 Python base 已就绪",
        "模型是真实服务，措辞、文件名与工具顺序都不确定，只断言用户目标是否达成",
      ],
    });

    let real!: Record<string, string>;
    await journey.step(
      "确认真实模型凭据与整套栈的健康状态",
      `缺少任一真实模型环境变量、栈不健康、托管 Python 安装失败或等待 ${J5_ENVIRONMENT_SETUP_TIMEOUT_MS / 1000} 秒仍未就绪时，本旅程判为前置未满足（BLOCKED）。`,
      async () => {
        if (process.env.E2E_REAL !== "1" && process.env.CI_ALLOW_REAL !== "1") {
          skipReal(testInfo, "BLOCKED", "set E2E_REAL=1 or CI_ALLOW_REAL=1 to opt in to real execution");
        }
        real = requireRealEnv(testInfo, "E2E_API_TOKEN", "E2E_LLM_BASE_URL", "E2E_LLM_MODEL", "E2E_LLM_TOKEN");
        await requireRealStack(testInfo);
        const setup = await waitForEnvironmentSetup(
          timeoutMs => environmentSetup(page, timeoutMs),
          { timeoutMs: J5_ENVIRONMENT_SETUP_TIMEOUT_MS },
        );
        await testInfo.attach("environment-setup-diagnostics", {
          body: JSON.stringify(setup, null, 2),
          contentType: "application/json",
        });
        testInfo.skip(setup.state !== "ready", environmentSetupBlockedReason(setup));
      },
    );

    const thinking = realModelThinking();
    const fixture = await createProjectAndSession(page, {
      approvalMode: "always_allow",
      ...thinking,
      model: {
        apiToken: real.E2E_LLM_TOKEN!,
        baseUrl: real.E2E_LLM_BASE_URL!,
        model: real.E2E_LLM_MODEL!,
        name: `J5 real model ${Date.now()}`,
        apiVariant: realModelApiVariant(),
        ...thinking,
      },
      projectName: `J5 real request ${Date.now()}`,
      sessionTitle: `J5 statistics session ${Date.now()}`,
    });

    const markdownFilename = /(?:[\w.-]+\/)*[\w.-]+\.md\b/gi;
    const panel = page.locator(".workspace-panel");
    const rows = panel.locator(".panel-output")
      .filter({ has: page.locator(".panel-output-head.is-current") })
      .locator("button.panel-list-row");
    let mentioned: string[] = [];
    let report: SessionArtifactOutput | undefined;

    try {
      await journey.step(
        "用自然语言提出一个真实的分析需求",
        "任务发出后出现可点的停止按钮，随后运行走到完成态；全程用户没有指定任何工具或文件名。",
        async () => {
          await openProjectSession(page, fixture);
          const run = await sendUserMessage(
            page,
            fixture.session.id,
            "Generate a small set of measurement data, calculate its mean and standard deviation with code, and save a concise Markdown report. Tell me the report filename when you finish.",
          );
          const stop = page.getByRole("button", { name: /^(Stop|停止)$/ });
          await expect(stop).toBeVisible({ timeout: 30_000 });
          await expect(stop).toBeEnabled();
          const terminal = await waitForRunTerminal(page, fixture.session.id, run.id, J5_RUN_TIMEOUT_MS);
          expect(terminal.status).toBe("completed");
        },
      );

      await journey.step(
        "确认产品确实动手算了，而不是只在聊天",
        "时间线里至少出现一次代码执行类的工具步骤；用户不关心它选的是 shell 还是 Python，所以不锁死工具与次数。",
        async () => {
          const activity = page.locator(".message.assistant details.run-fold").last();
          if (await activity.getAttribute("open") === null) {
            await activity.locator(":scope > summary").click();
          }
          const codeStep = activity.locator("details.tool-card > summary .collapse-title").filter({
            hasText: /\b(?:run[ _-](?:python|(?:direct[ _-])?shell|r|code)|execute(?:[ _-]\w+)?|code[ _-]execution)\b/i,
          });
          await expect(codeStep.first(), "the journey should visibly include at least one code-execution-class tool step")
            .toBeVisible();
        },
      );

      await journey.step(
        "看最终答复里给出的交付文件名",
        "助手的答复不为空，并且点名了一个 Markdown 文件；具体叫什么由模型决定，不做措辞断言。",
        async () => {
          const assistant = page.locator(".message.assistant > .body > .text").last();
          await expect(assistant).toHaveText(/\S/);
          await expect.poll(async () => {
            mentioned = [...(await assistant.innerText()).matchAll(markdownFilename)].map((match) => match[0]);
            return mentioned.length;
          }, { message: "the final answer should mention its Markdown deliverable filename" }).toBeGreaterThan(0);
        },
      );

      await journey.step(
        "在产物目录里找到答复提到的那份文件",
        "产物目录里至少有一份 Markdown 产物，且答复里提到的文件名能和它对上——说明「说写好了」不等于「写好了」这件事成立。",
        async () => {
          const openPanel = page.getByRole("button", { name: /^(Workspace panel|工作区面板)$/ });
          if (await openPanel.isVisible()) await openPanel.click();
          await panel.getByRole("tab", { name: /^(Artifacts|产物)$/ }).click();
          await expect.poll(() => rows.count(), {
            message: "at least one declared Artifact should appear after the real run",
            timeout: 60_000,
          }).toBeGreaterThan(0);

          // The catalog can show a human-readable title instead of the declared filename.
          const outputs = await api<SessionArtifactOutput[]>(page,
            `/api/sessions/${encodeURIComponent(fixture.session.id)}/artifact-outputs`);
          const markdownArtifacts = outputs.filter(({ artifact }) => artifact.name.toLowerCase().endsWith(".md"));
          expect(markdownArtifacts.length, "the real run should declare at least one Markdown Artifact")
            .toBeGreaterThan(0);
          report = markdownArtifacts.find(({ artifact }) => mentioned.some((name) =>
            artifact.name === name || artifact.name.split("/").at(-1) === name.split("/").at(-1)));
          expect(report,
            `answer filenames (${mentioned.join(", ")}) should match the Artifact catalog (${markdownArtifacts.map(({ artifact }) => artifact.name).join(", ")})`,
          ).toBeDefined();
        },
      );

      await journey.step(
        "打开这份交付物看看里面确实有内容",
        "在面板内打开产物，预览区不是空的——用户拿到的是一份能读的结果，而不是一个空文件。",
        async () => {
          const label = artifactName(report!);
          await rows.filter({ has: page.locator(".label").and(page.getByText(label, { exact: true })) }).click();
          const tab = panel.getByRole("tab", { selected: true })
            .filter({ has: page.locator(".doc-tab-name").and(page.getByText(label, { exact: true })) });
          await expect(tab).toBeVisible();
          await expect(panel.locator(".doc-body .artifact-canvas .text")).toHaveText(/\S/);
        },
      );
    } finally {
      try {
        await writeCaseMetrics(page.request, testInfo, fixture.session.id);
      } finally {
        await cleanupJourney(page, fixture);
      }
    }
  });
});
