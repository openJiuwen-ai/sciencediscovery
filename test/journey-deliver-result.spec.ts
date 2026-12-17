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

import { expect, type Page } from "@playwright/test";

import { test } from "./helpers/e2e.ts";
import { collectFinalDelivery } from "./helpers/real-delivery.ts";
import {
  artifactTree,
  cleanupJourney,
  createProjectAndSession,
  expandToolStep,
  expectNoArtifactCatalog,
  openProjectSession,
  scriptedModel,
  sendUserMessage,
  waitForRunChainTerminal,
} from "./helpers/journeys.ts";

// Static suite metadata is inherited by each framework-expanded journey.
test.describe("journey-deliver-result.spec", { tag: ["@isolation:session", "@category:e2e", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@sandbox:bubblewrap"] }, () => {

/**
 * E2E-META
 * Purpose: A researcher can receive one declared report, inspect and download it, update it as a new version, and distinguish scratch files from Artifacts.
 * Steps:
 *   1. Prepare a local stub model and an isolated Project/Session; confirm the Artifact catalog is empty.
 *   2. Ask for an analysis; recover from a malformed artifacts alias and declare the existing Markdown summary.
 *   3. Inspect marked tool I/O, preview/download the report, check desktop/mobile tab alignment, and inspect its working-directory/process provenance.
 *   4. Ask for an update of the same report and verify one Artifact has two switchable versions.
 *   5. Verify @ suggestions include only the declared report while the separate workspace-file tree also exposes the scratch CSV.
 * Environment: Isolated local stack at E2E_BASE_URL with managed Python ready and a journey-owned Project/Session.
 * Type: mocked
 * LLM: journey-owned OpenAI-compatible HTTP stub on 127.0.0.1; two deterministic user turns.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none — Python executes in the offline local sandbox and non-local browser requests are aborted.
 * Credentials: E2E_API_TOKEN for the isolated local API only; the stub token has no external access.
 * CostSideEffects: no external cost; one local download and temporary records deleted in finally.
 */
test("J2 交付的报告可预览下载并保留版本", { tag: "@mocked" }, async ({ journey, page }) => {
  test.setTimeout(210_000);
  const firstMarker = `J2-FIRST-${Date.now()}`;
  const secondMarker = `J2-SECOND-${Date.now()}`;
  const stub = await scriptedModel([
    [
      {
        arguments: {
          command: "python3 - <<'PY'\n" + [
            "from pathlib import Path",
            "Path('scratch').mkdir(exist_ok=True)",
            "Path('results').mkdir(exist_ok=True)",
            "Path('scratch/intermediate.csv').write_text('value\\n40\\n44\\n', encoding='utf-8')",
            "Path('results/summary.md').write_text('# Summary\\n\\nmean=42.0\\n', encoding='utf-8')",
            `print('${firstMarker}')`,
          ].join("\n") + "\nPY",
        },
        delayMs: 500,
        tool: "run_shell",
      },
      { arguments: { artifacts: [{ name: "missing path" }] }, tool: "declare_artifact" },
      { arguments: { artifacts: [{ path: "results/summary.md", name: "ignored alias name" }] }, tool: "declare_artifact" },
      { text: "The analysis is complete. Download or preview results/summary.md; its mean is 42.0." },
    ],
    [
      {
        arguments: {
          // Exercise the asynchronous contract even on a fast runner. The
          // scripted model must observe completion before declaring v2.
          background: true,
          command: "python3 - <<'PY'\n" + [
            "from pathlib import Path",
            "Path('results/summary.md').write_text('# Summary\\n\\nmean=50.0\\n', encoding='utf-8')",
            `print('${secondMarker}')`,
          ].join("\n") + "\nPY",
        },
        tool: "run_shell",
      },
      { arguments: { path: "results/summary.md" }, tool: "declare_artifact" },
      { text: "The updated results/summary.md now reports mean=50.0." },
    ],
  ], undefined, { captureContext: true, waitForShellCompletion: true });
  const fixture = await createProjectAndSession(page, {
    approvalMode: "always_allow",
    model: {
      apiToken: stub.apiToken,
      baseUrl: stub.baseUrl,
      model: stub.model,
      name: `J2 local model ${Date.now()}`,
    },
    projectName: `J2 deliver result ${Date.now()}`,
    sessionTitle: `J2 report session ${Date.now()}`,
  });

  journey.scenario({
    goal: "一位做数据分析的研究员，要的不是聊天里贴出的数字，而是项目里多出一份能预览、能下载、"
      + "改过之后还能看到上一版的交付物；同时不希望中间临时文件冒充成果。",
    preconditions: [
      "隔离栈已启动，托管 Python 可用",
      "已有一个由旅程创建的项目与会话，审批模式为「始终允许」，产物目录初始为空",
      "模型由旅程自带的本地 stub 驱动：第一轮写中间 CSV 与 summary 并只声明 summary，第二轮改写同一份 summary",
    ],
  });

  let tree!: Awaited<ReturnType<typeof artifactTree>>;
  let firstVersionId: string | undefined;
  try {
    await journey.step(
      "进入会话，确认还没有任何产物",
      "右栏还没有产物区——产物区要等真的产出东西才出现，所以后面看到的东西确实是这次分析产生的。",
      async () => {
        await openProjectSession(page, fixture);
        await expectNoArtifactCatalog(page);
      },
    );

    await journey.step(
      "提出分析需求并等待运行结束",
      "运行结束后，展开代码执行步骤能看到本轮的输出标记，说明计算真的在本机跑过。",
      async () => {
        const firstRun = await sendUserMessage(
          page,
          fixture.session.id,
          "Analyze the small measurement set, keep intermediate data private, and deliver a Markdown summary.",
        );
        const firstChain = await waitForRunChainTerminal(page, fixture.session.id, firstRun.id);
        expect(firstChain.run.status).toBe("completed");
        const firstDelivery = await collectFinalDelivery(page, fixture.session.id, firstChain.run.id, firstRun.id);
        expect(firstDelivery.status, firstDelivery.errors.join("; ")).toBe("passed");
        expect(firstDelivery.artifacts[0]?.text).toContain("mean=42.0");
        expect(stub.calls.some(call => call.turn === 0 && call.toolResults?.some(result =>
          result.includes("artifacts[].path") && result.includes("paths")))).toBe(true);
        firstVersionId = firstDelivery.artifacts[0]?.version;
        expect(stub.calls.some(call => call.turn === 0
          && call.toolResults?.some(result => result.includes(firstMarker)))).toBe(true);
        const tool = await expandToolStep(page, { contains: firstMarker });
        await expect(tool).toContainText(firstMarker);
      },
    );

    await journey.step(
      "在右栏看到唯一的一份交付物",
      "产物区出现 results/summary.md，归在当前会话分组下，计数为 1；"
        + "同一次执行写出的 scratch/intermediate.csv 因为没有被声明，不出现在这里。",
      async () => {
        tree = await artifactTree(page);
        await expect(tree.artifactCount).toHaveText("1", { timeout: 30_000 });
        await expect(tree.artifacts).toHaveCount(1);
        await expect(tree.sessionGroups.first()).toContainText(fixture.session.title);
        await expect(tree.catalog.getByRole("button", { name: "Open results/summary.md" })).toBeVisible();
        await expect(tree.catalog.getByRole("button", { name: /scratch\/intermediate\.csv/ })).toHaveCount(0);
      },
    );

    await journey.step(
      "预览、下载这份报告并查看它的来源",
      "报告在面板内预览出第一版内容，可下载为 summary.md；溯源里能看到这次执行的工作目录与进程环境。",
      async () => {
        await tree.catalog.getByRole("button", { name: "Open results/summary.md" }).click();
        const modal = page.getByRole("dialog", { name: "Artifact: results/summary.md" });
        await expect(modal.locator(".manuscript-preview")).toContainText("mean=42.0");
        const originalViewport = page.viewportSize()!;
        for (const viewport of [originalViewport, { width: 390, height: 844 }]) {
          await page.setViewportSize(viewport);
          const tabs = modal.locator(":scope > .artifact-mode-tabs");
          await expect(tabs.getByRole("button", { name: "Preview", exact: true })).toBeVisible();
          // Measure in one frame so the dialog entrance animation cannot skew comparisons.
          await expect.poll(() => tabs.evaluate((nav) => {
            const panel = nav.closest(".artifact-modal-panel")!;
            const title = panel.querySelector("h2")!.getBoundingClientRect();
            const [preview, provenance] = [...nav.querySelectorAll("button")].map((button) => button.getBoundingClientRect());
            return {
              aligned: Math.abs(preview!.x - title.x) <= 1,
              sameRow: Math.abs(preview!.y - provenance!.y) <= 1,
              contained: provenance!.right <= panel.getBoundingClientRect().right,
            };
          })).toEqual({ aligned: true, sameRow: true, contained: true });
        }
        await page.setViewportSize(originalViewport);
        const downloadPromise = page.waitForEvent("download");
        await modal.getByRole("button", { name: "Download current version" }).click();
        const download = await downloadPromise;
        expect(download.suggestedFilename()).toBe("summary.md");
        await modal.getByRole("button", { name: "Provenance" }).click();
        await expect(modal).toContainText("Working directory");
        await expect(modal).toContainText(/Process environment/);
        await modal.getByRole("button", { name: "Close artifact viewer" }).click();
      },
    );

    await journey.step(
      "要求改一版，确认它还是同一份交付物",
      "第二轮运行结束后，产物区仍然只有一条 results/summary.md，而不是多出第二份同名文件。",
      async () => {
        const secondRun = await sendUserMessage(
          page,
          fixture.session.id,
          "Revise the existing summary with the updated measurements; keep it as the same deliverable.",
        );
        const secondChain = await waitForRunChainTerminal(page, fixture.session.id, secondRun.id);
        expect(secondChain.run.status, secondChain.run.error).toBe("completed");
        const secondDelivery = await collectFinalDelivery(page, fixture.session.id, secondChain.run.id, secondRun.id);
        expect(secondDelivery.status, secondDelivery.errors.join("; ")).toBe("passed");
        expect(secondDelivery.artifacts[0]?.text).toContain("mean=50.0");
        expect(secondDelivery.artifacts[0]?.version).not.toBe(firstVersionId);
        expect(stub.calls.some(call => call.turn === 1 && call.tool === "execution_status")).toBe(true);
        expect(stub.calls.some(call => call.turn === 1
          && call.toolResults?.some(result => result.includes(secondMarker)))).toBe(true);
        await expect(await expandToolStep(page, { contains: secondMarker })).toContainText(secondMarker);
        tree = await artifactTree(page);
        await expect(tree.artifactCount).toHaveText("1", { timeout: 30_000 });
        await expect(tree.artifacts).toHaveCount(1);
      },
    );

    await journey.step(
      "在版本之间来回切换，确认旧版本没有丢",
      "版本选择器给出两个版本；默认显示新版本的数值，切回上一版能重新看到旧数值。",
      async () => {
        await tree.catalog.getByRole("button", { name: "Open results/summary.md" }).click();
        const modal = page.getByRole("dialog", { name: "Artifact: results/summary.md" });
        const versionSelect = modal.getByLabel("Artifact version");
        await expect(versionSelect.locator("option")).toHaveCount(2);
        await expect(modal.locator(".manuscript-preview")).toContainText("mean=50.0");
        const olderVersion = await versionSelect.locator("option").nth(1).getAttribute("value");
        expect(olderVersion).toBeTruthy();
        await versionSelect.selectOption(olderVersion!);
        await expect(modal.locator(".manuscript-preview")).toContainText("mean=42.0");
        await modal.getByRole("button", { name: "Close artifact viewer" }).click();
      },
    );

    await journey.step(
      "在输入框用 @ 引用产物",
      "候选里只有已声明的 results/summary.md，并显示包含目录的完整名字；未声明的中间文件不在候选里。",
      async () => {
        const candidates = await tree.mentionCandidates();
        await expect(candidates).toHaveCount(1);
        await expect(candidates.first()).toContainText("results/summary.md");
        await expect(candidates.filter({ hasText: "scratch/intermediate.csv" })).toHaveCount(0);
        await page.locator("form.composer").getByRole("textbox").fill("");
      },
    );

    await journey.step(
      "打开「工作区文件」核对中间文件确实存在",
      "中间文件本身没有丢：在这棵独立的工作区文件树里能看到它，它只是没有资格进入产物目录。",
      async () => {
        await tree.openPhysicalFiles();
        await expect(page.locator("details.physical-files > summary strong")).toHaveText("Workspace files");
        await expect(tree.physicalFiles.filter({ hasText: "summary.md" })).toHaveCount(1);
        await expect(tree.physicalFiles.filter({ hasText: "intermediate.csv" })).toHaveCount(1);
        await expect(page.getByRole("button", { name: "Open scratch/intermediate.csv" })).toBeVisible();
      },
    );
  } finally {
    await cleanupJourney(page, fixture);
    await stub.stop();
  }
});

/**
 * E2E-META
 * Purpose: Declared Session output versions establish delivery even when the final chat reply omits the file name.
 * Steps:
 *   1. Use a local scripted model to write and declare one answer file.
 *   2. Complete the Run with a short acknowledgement that does not mention the file.
 *   3. Wait for the main Run chain and validate the versioned final output through the real API.
 * Environment: Isolated local Web/API/Runner/Swarm stack with a journey-owned Project and Session.
 * Type: mocked
 * LLM: Local deterministic OpenAI-compatible HTTP stub.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: Isolated E2E API token only.
 * CostSideEffects: No external cost; temporary records are deleted in finally.
 */
test("declared output passes when the final reply only says done", { tag: "@mocked" }, async ({ page, journey }) => {
  test.setTimeout(120_000);
  journey.scenario({ goal: "Validate the declared report even when the last reply only acknowledges completion" });
  const stub = await scriptedModel([[
    { tool: "run_shell", arguments: { command: "mkdir -p results && printf 'Final answer\n' > results/answer.txt" } },
    { tool: "declare_artifact", arguments: { path: "results/answer.txt" } },
    { text: "Done." },
  ]]);
  const fixture = await createProjectAndSession(page, {
    approvalMode: "always_allow",
    model: { apiToken: stub.apiToken, baseUrl: stub.baseUrl, model: stub.model, name: `Delivery local model ${Date.now()}` },
    projectName: `Versioned delivery ${Date.now()}`,
    sessionTitle: "Versioned final output",
  });
  try {
    await openProjectSession(page, fixture);
    const root = await sendUserMessage(page, fixture.session.id, "Produce and declare results/answer.txt.");
    const settled = await waitForRunChainTerminal(page, fixture.session.id, root.id);
    expect(settled.run.status).toBe("completed");
    const delivery = await collectFinalDelivery(page, fixture.session.id, settled.run.id, root.id);
    expect(delivery.answer).toBe("Done.");
    expect(delivery.status, delivery.errors.join("; ")).toBe("passed");
    expect(delivery.artifacts[0]?.text).toBe("Final answer\n");
  } finally {
    await cleanupJourney(page, fixture);
    await stub.stop();
  }
});

/**
 * E2E-META
 * Purpose: A single Playwright API read timeout does not abort Run-chain settlement.
 * Steps:
 *   1. Make the first read of Session Runs fail with Playwright's timeout message.
 *   2. Return a completed root Run and idle Agent activity on the next reads.
 *   3. Verify settlement uses those reads and returns the root Run.
 * Environment: Mocked E2E stack with the Playwright API reads stubbed locally.
 * Type: mocked
 * LLM: none
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: Isolated E2E API token only.
 * CostSideEffects: No external cost or persistent records.
 */
test("run-chain polling retries a Playwright request timeout", { tag: "@mocked" }, async ({ journey }) => {
  journey.scenario({ goal: "Settle the Run chain after one transient API read timeout" });
  const reads: string[] = [];
  const page = { request: { fetch: async (url: string, options: { timeout?: number; method?: string }) => {
    // The waiter also approves pending permissions; that read is not a
    // run-chain poll and carries no timeout.
    if (url.includes("/api/permission-requests")) return { ok: () => true, json: async () => [] as unknown[] };
    const endpoint = url.endsWith("/runs") ? "runs" : "activity";
    reads.push(endpoint);
    expect(options.method).toBe("GET");
    // Run-chain reads use the remaining deadline, capped at 30 s, so a slow
    // loopback read recovers instead of aborting on a fixed budget.
    expect(options.timeout).toBeGreaterThan(0);
    expect(options.timeout).toBeLessThanOrEqual(10_000);
    if (reads.length === 1) throw new Error("apiRequestContext.fetch: Timeout 5000ms exceeded.");
    return { ok: () => true, json: async () => endpoint === "runs"
      ? [{ id: "root", queueOrder: 1, status: "completed" }]
      : { executions: [], timers: [] } };
  } } } as unknown as Page;
  const result = await waitForRunChainTerminal(page, "session", "root", { quietMs: 0, timeout: 10_000 });
  expect(result.run.id).toBe("root");
  expect(reads).toEqual(["runs", "runs", "activity"]);
});

});
