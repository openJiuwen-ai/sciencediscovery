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

import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { apiBaseUrl, authorizationHeader } from "./e2e-auth.js";
import { expect, type Page } from "@playwright/test";

import { test } from "./helpers/e2e.ts";
import { isHyperbotBackend } from "./helpers/task-delegation.ts";
import {
  cleanupJourney,
  expandToolStep,
  handlePermissionsUntilTerminal,
  openProjectSession,
  requireFirstRunState,
  scriptedModel,
  sendUserMessage,
  waitForMcpTool,
  type ScriptedModelStep,
  type JourneyFixture,
  type JourneyModel,
  type JourneyProject,
  type JourneySession,
} from "./helpers/journeys.ts";

// Static suite metadata is inherited by each framework-expanded journey.
test.describe("journey-first-run.spec", { tag: ["@isolation:global", "@category:e2e", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@sandbox:bubblewrap"] }, () => {

test.use({ locale: "zh-CN" });

/**
 * E2E-META
 * Purpose: A first-time Chinese user can configure a model, create a Project, run two tasks, and return to the persisted work.
 * Steps:
 *   1. Open an empty zh-CN workbench and configure a Chat Completions reasoning variant through System settings.
 *   2. Create a Project through the UI, then explicitly select the newly registered model for the task.
 *   3. Verify empty sessions keep a neutral heading and usable composer with no connectors, literature connectors, or PubMed/UniProt.
 *   4. Send a shell-backed request, inspect its marked tool input/output, and observe completion.
 *   5. Send a second request proving Workspace files persist at the path the Shell reports while Shell cwd/export do not, and publish the verified file with provenance.
 *   6. Reload and verify the same Project, Session, messages with their send times, and expandable tool history remain.
 * Environment: Isolated local stack at E2E_BASE_URL with an empty model/project catalog; zh-CN browser locale and persisted UI locale.
 * Type: mocked
 * LLM: journey-owned OpenAI-compatible HTTP stub on 127.0.0.1; two deterministic user turns.
 * WebSearch: none
 * PaperSources: none
 * MCP: Real SDK stdio echo in the second Run.
 * OtherExternal: none — shell runs inside the local sandbox and non-local browser requests are aborted.
 * Credentials: E2E_API_TOKEN for the isolated local API only; the stub token has no external access.
 * CostSideEffects: no external cost; temporary model and Project records are deleted in finally.
 */
test("J1 首次进入即可完成并恢复两轮分析", { tag: "@mocked" }, async ({ journey, page, playwright }, testInfo) => {
  test.setTimeout(240_000);
  journey.scenario({
    goal: "一位第一次打开 ScienceDiscovery 的中文用户，要把工作台配起来，"
      + "并确认产品真的在本机执行命令、保留工作区文件而不继承 Shell 状态，刷新之后工作也还在。",
    preconditions: [
      "隔离栈已启动，浏览器已持有本实例的访问 token",
      "实例内没有可用模型、没有项目：本旅程只在运行自己拥有该栈时清掉上一次运行的残留（见 E2E_ALLOW_STACK_RESET），否则记为前置未满足；自己创建的记录在结束时清理",
      "浏览器语言与界面语言均为 zh-CN",
      "模型由旅程自带的本地 stub 驱动，不访问任何外部服务",
    ],
  });
  await page.addInitScript(() => window.localStorage.setItem("sciencediscovery-locale", "zh-CN"));

  const firstMarker = `J1-FIRST-${Date.now()}`;
  const persistedFileValue = `J1-FILE-${Date.now()}`;
  const secondMarker = `J1-SECOND-${Date.now()}`;
  const mcpMarker = `first-run-mcp-${Date.now()}`;
  // Settings supply the tool name after the API has discovered the connector.
  const echoStep: ScriptedModelStep = { tool: "", arguments: { text: mcpMarker } };
  const stub = await scriptedModel([
    [
      {
        arguments: {
          command: `mkdir -p scratch && cd scratch && export J1_VAR=first-process-only && printf '%s' '${persistedFileValue}' > value.txt && echo ${firstMarker}`,
        },
        delayMs: 700,
        tool: "run_shell",
      },
      { text: `首次分析已完成，工具输出标记为 ${firstMarker}。` },
    ],
    [
      {
        arguments: {
          // A new Shell starts at the workspace root and reports the directory
          // it really runs in: /workspace where the sandbox mounts the workspace
          // there, the host path under Seatbelt (#2071). The path it reports
          // has to open a file the earlier call wrote.
          command: `here="$(pwd -P)" && test -f "$here/scratch/value.txt" && test -z "\${J1_VAR-}" && printf '${secondMarker}:%s\\n' "$(cat "$here/scratch/value.txt")" && echo FRESH-SHELL`,
        },
        delayMs: 700,
        tool: "run_shell",
      },
      echoStep,
      { arguments: { path: "scratch/value.txt" }, tool: "declare_artifact" },
      { text: `第二次分析已完成，从工作区文件读回 ${persistedFileValue}，Shell 状态没有继承。` },
    ],
  ]);

  const firstPrompt = "把一个值保存到工作区文件，并把本轮标记打印出来。";
  const secondPrompt = "用新的 Shell 读回工作区文件，确认 cwd 和环境变量没有继承。";
  let fixture: JourneyFixture | undefined;
  let modelName = "";
  let providerName = "";
  let providerId = "";
  let model: JourneyModel | undefined;
  let mcpId: string | undefined;
  let skill: { id: string; hash: string } | undefined;

  const apiJsonSafe = async (path: string, init?: { data?: unknown; method?: string }) => {
    const response = await page.request.fetch(`${apiBaseUrl()}${path}`, {
      ...(init?.data === undefined ? {} : { data: init.data }),
      headers: authorizationHeader(),
      method: init?.method ?? "GET",
    });
    if (!response.ok()) return undefined;
    return response.json() as Promise<unknown>;
  };

  // Cleanup runs in `finally` after the page may already be gone, so it uses a
  // standalone request context instead of `page.request` (which silently fails
  // once the page fixture is gone). Disposed at the very end of `finally`.
  const api = await playwright.request.newContext({
    baseURL: apiBaseUrl(),
    extraHTTPHeaders: authorizationHeader(),
  });

  try {
    await journey.step(
      "打开工作台首页",
      "首页标题与侧栏品牌是 ScienceDiscovery，并给出「创建项目」「配置模型」这两个上手入口。",
      async () => {
        // A crashed earlier run can leave a Project or Provider behind, and the
        // first-run entry points this step reads only exist while the instance
        // is empty. The gate clears that residue when this run owns the stack,
        // and blocks the journey rather than touching a stack it does not.
        await requireFirstRunState(page, testInfo);
        await page.goto("/");
        await expect(page).toHaveTitle("ScienceDiscovery");
        await expect(page.getByText("ScienceDiscovery").first()).toBeVisible();
        await expect(page.getByText("创建项目", { exact: true })).toBeVisible();
        await expect(page.getByText("配置模型", { exact: true })).toBeVisible();
      },
    );

    await journey.step(
      "在模型注册表确认服务商与模型已就位且重开仍在",
      "注册表以添加服务商为唯一新建入口：没有独立的添加 Provider 表单，编辑器只在显式编辑后出现；本步经 API 预置服务商与模型（界面创建路径由添加服务商旅程覆盖），随后核对行内计数、模型行与重开持久化。",
      async () => {
        providerName = `J1 自定义服务商 ${Date.now()}`;
        // 界面新建入口已并入添加服务商向导（向导旅程覆盖）；本旅程聚焦分析主路径，
        // 服务商与模型经 API 预置。向导的连通性探针由后端发起且需要非流式响应，
        // 与 scriptedModel 的 SSE 形态不兼容，因此不在本旅程走向导提交。
        const created = await apiJsonSafe("/api/providers", {
          data: {
            apiProtocol: "openai-chat-completions",
            apiToken: stub.apiToken,
            apiVariant: "deepseek",
            baseUrl: stub.baseUrl,
            modelDiscovery: "openai-models",
            name: providerName,
            proxyPolicy: "inherit",
            tokenOptional: false,
          },
          method: "POST",
        }) as { id: string; name: string } | undefined;
        expect(created).toBeDefined();
        providerId = created!.id;
        model = await apiJsonSafe(`/api/providers/${encodeURIComponent(providerId)}/models`, {
          data: { model: stub.model },
          method: "POST",
        }) as JourneyModel | undefined;
        expect(model).toBeDefined();

        await page.getByRole("button", { name: /^系统设置/ }).click();
        const settings = page.getByRole("dialog", { name: "系统设置" });
        await settings.getByRole("navigation", { name: "设置分组" })
          .getByRole("button", { name: /^模型注册表/ })
          .click();
        await expect(settings.getByRole("heading", { name: "模型注册表" })).toBeVisible();
        // The editor only appears when explicitly editing an existing row,
        // and there is no standalone add-provider form anymore.
        await expect(settings.getByRole("region", { name: "服务商编辑器" })).toHaveCount(0);
        await expect(settings.getByRole("button", { name: /添加 Provider/ })).toHaveCount(0);

        // 服务商行显示已添加计数；行内模型行在展开后可见。
        const row = settings.locator(".provider-row").filter({ hasText: providerName });
        await expect(row).toContainText("已添加 1");
        if (!await row.locator(".provider-row-detail").count()) {
          await row.locator(".provider-row-summary").click();
        }
        await expect(row.locator(".provider-model-row").filter({ hasText: stub.model })).toBeVisible();

        // 关闭后重开：服务商与已添加模型仍在。
        await settings.getByRole("button", { name: "取消并关闭" }).filter({ hasText: "取消并关闭" }).click();
        await expect(settings).toBeHidden();
        await page.getByRole("button", { name: /^系统设置/ }).click();
        const reopened = page.getByRole("dialog", { name: "系统设置" });
        await reopened.getByRole("navigation", { name: "设置分组" })
          .getByRole("button", { name: /^模型注册表/ })
          .click();
        await expect(reopened.locator(".provider-row").filter({ hasText: providerName }))
          .toContainText("已添加 1");
        const reopenedRow = reopened.locator(".provider-row").filter({ hasText: providerName });
        if (!await reopenedRow.locator(".provider-row-detail").count()) {
          await reopenedRow.locator(".provider-row-summary").click();
        }
        await expect(reopenedRow.locator(".provider-model-row").filter({ hasText: stub.model })).toBeVisible();
        await reopened.getByRole("button", { name: "取消并关闭" }).filter({ hasText: "取消并关闭" }).click();
        await expect(reopened).toBeHidden();
      },
    );

    await journey.step(
      "创建项目并为这次任务选择模型",
      "项目创建后自动打开它的第一个会话；在「本任务使用的模型」里能选中刚配置好的模型。",
      async () => {
        const projectName = `J1 首次分析 ${Date.now()}`;
        await page.getByRole("button", { name: "添加项目" }).click();
        const createProject = page.getByRole("dialog", { name: "创建项目" });
        await createProject.getByLabel("项目名称").fill(projectName);
        const projectResponsePromise = page.waitForResponse((response) =>
          response.request().method() === "POST" && new URL(response.url()).pathname === "/api/projects");
        await createProject.getByRole("button", { name: "创建项目", exact: true }).click();
        const created = await (await projectResponsePromise).json() as {
          firstSession: JourneySession;
          project: JourneyProject;
        };
        fixture = { model: model!, project: created.project, session: created.firstSession };

        // The API stores its locale-neutral default as "Untitled session", while the
        // zh-CN workbench deliberately localizes that title for display.
        await expect(page.getByRole("heading", { name: "未命名会话" })).toBeVisible();
        // The composer trigger opens the connector-style popover; the model row
        // carries the manually registered model. Close the popover with Escape
        // (the popover has no explicit close button).
        await page.getByLabel("本任务使用的模型").click();
        const picker = page.getByRole("dialog", { name: "选择模型" });
        const modelOption = picker.getByRole("option", { name: new RegExp(stub.model.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")) });
        await modelOption.click();
        await expect(modelOption).toHaveAttribute("aria-selected", "true");
        await page.keyboard.press("Escape");
        await expect(picker).toBeHidden();
        await expect(page.locator(".model-picker-trigger-name")).toContainText(stub.model);
        // 手动添加不再写思考默认值，新档案落在省略思考控制字段的「模型默认」上。
        await expect(page.locator(".model-picker-trigger-thinking")).toContainText("\u6a21\u578b\u9ed8\u8ba4");
      },
    );

    await journey.step(
      "空会话不推荐与任务无关的示例",
      "无连接器、文献连接器和 PubMed/UniProt 会话都只显示中性的标题，输入框仍可编辑。",
      async () => {
        const sessionPath = `/api/sessions/${fixture!.session.id}`;
        const original = await apiJsonSafe(sessionPath) as { enabledConnectorIds: string[] };
        try {
          for (const enabledConnectorIds of [[], ["arxiv", "pubmed"], ["pubmed", "uniprot"]]) {
            const response = await api.patch(sessionPath, { data: { enabledConnectorIds } });
            expect(response.ok()).toBeTruthy();
            expect((await response.json()).enabledConnectorIds).toEqual(enabledConnectorIds);
            // Reload retains the selected session. Its default title is localized
            // in this zh-CN journey, unlike the raw title returned by the API.
            await page.reload();
            await expect(page.getByRole("heading", { name: "未命名会话", exact: true })).toBeVisible();
            const intro = page.locator(".session-intro");
            await expect(intro.getByRole("heading")).toBeVisible();
            await expect(intro).not.toContainText(/CSV|TP53/);
            const composer = page.locator("form.composer").getByRole("textbox");
            await expect(composer).toBeEditable();
            await composer.fill("我的研究问题");
            await expect(composer).toHaveValue("我的研究问题");
            await composer.fill("");
          }
        } finally {
          const response = await api.patch(sessionPath, { data: { enabledConnectorIds: original.enabledConnectorIds } });
          expect(response.ok()).toBeTruthy();
        }
        await page.reload();
        await expect(page.getByRole("heading", { name: "未命名会话", exact: true })).toBeVisible();
      },
    );

    await journey.step("给首个会话启用本地 MCP 和 Skill", "会话保留两个能力，MCP 工具目录和 Skill 哈希可查。", async () => {
      const connector = await api.post("/api/mcp/servers", { data: {
        name: mcpMarker, command: process.execPath,
        args: [fileURLToPath(new URL("./fixtures/mcp-echo.mjs", import.meta.url))], enabled: true,
      } });
      expect(connector.status()).toBe(201);
      mcpId = (await connector.json() as { id: string }).id;
      const echo = await waitForMcpTool(page, mcpId, "echo");
      echoStep.tool = `mcp__${mcpId}__${echo.id}`;
      const created = await api.post("/api/skills", { data: {
        name: mcpMarker, description: "Local onboarding research skill", instructions: "# Workflow\n\nCheck the workspace evidence before publishing.",
      } });
      expect(created.status()).toBe(201);
      const { id, hash } = await created.json() as { id: string; hash: string };
      skill = { id, hash };
      expect(await apiJsonSafe(`/api/skills/${skill.id}`)).toMatchObject(skill!);
      const updated = await api.patch(`/api/sessions/${fixture!.session.id}`, { data: {
        enabledConnectorIds: [mcpId], enabledSkillIds: [skill.id], skillSelectionMode: "selected",
      } });
      expect(updated.ok()).toBe(true);
      expect(await updated.json()).toMatchObject({ enabledConnectorIds: [mcpId] });
      await page.reload();
    });

    await journey.step(
      "发出第一条分析任务并批准权限请求",
      "任务发出后主按钮变成可点的「停止当前运行」；受控动作的审批卡出现在主对话，批准后本轮运行完成。",
      async () => {
        const firstRun = await sendUserMessage(page, fixture!.session.id, firstPrompt);
        await expect(page.getByRole("button", { name: "停止当前运行" })).toBeVisible();
        const { decisions, run: firstTerminal } = await handlePermissionsUntilTerminal(
          page,
          fixture!.session.id,
          firstRun.id,
          { decision: "allow-matching" },
        );
        expect(decisions).toBe(1);
        expect(firstTerminal.status).toBe("completed");
      },
    );

    await journey.step(
      "查看第一轮的执行过程与结束态",
      "展开工具步骤能看到本轮的输出标记；助手给出答复，主按钮回到「运行分析」，可以再发一条。",
      async () => {
        const firstTool = await expandToolStep(page, { contains: firstMarker });
        await expect(firstTool).toContainText(firstMarker);
        await expect(page.locator(".message.assistant").last()).toContainText("首次分析已完成");
        // Completion can schedule a separate notification turn. Check backend
        // quiescence as well as the visible composer; never reload to hide a
        // stale running indicator or count a queued turn as idle.
        await expect.poll(async () => {
          const runs = await apiJsonSafe(`/api/sessions/${fixture!.session.id}/runs`) as Array<{ status: string }>;
          return runs.filter((run) => ["queued", "running", "waiting_permission"].includes(run.status)).map((run) => run.status);
        }, { message: "User and completion-notification turns must finish" }).toEqual([]);
        await expect(page.getByRole("button", { name: "运行分析" })).toBeVisible();
      },
    );

    await journey.step(
      "再发一条任务，确认文件保留但 Shell 状态不继承",
      "第二条命令从工作区文件读回保存的值，同时确认 cwd 回到工作区根、上一条 export 不存在。",
      async () => {
        const secondRun = await sendUserMessage(page, fixture!.session.id, secondPrompt);
        const { run: secondTerminal } = await handlePermissionsUntilTerminal(page, fixture!.session.id, secondRun.id);
        expect(secondTerminal.status).toBe("completed");
        const secondTool = await expandToolStep(page, { contains: secondMarker });
        await expect(secondTool).toContainText(`${secondMarker}:${persistedFileValue}`);
        await expect(secondTool).toContainText("FRESH-SHELL");
        await expect(page.locator(".message.assistant").last()).toContainText(persistedFileValue);
      },
    );

    await journey.step("读取批准执行生成的产物及来源", "产物只有一个版本，字节与首次批准执行写入的值一致。", async () => {
      const scope = `/api/sessions/${fixture!.session.id}`;
      const artifacts = await apiJsonSafe(`${scope}/artifacts`) as Array<{ id: string }>;
      expect(artifacts).toHaveLength(1);
      const versions = await apiJsonSafe(`${scope}/artifacts/${artifacts[0]!.id}/versions`) as Array<{
        id: string; content: { hash: string }; version: number;
      }>;
      expect(versions).toHaveLength(1);
      const version = versions[0]!;
      expect(await apiJsonSafe(`${scope}/mcp/invocations`)).toContainEqual(expect.objectContaining({ sourceId: mcpId, status: "succeeded" }));
      expect(await apiJsonSafe(`${scope}/prompt-manifests`)).toEqual(expect.arrayContaining([
        expect.objectContaining({ skillRefs: expect.arrayContaining([expect.objectContaining(skill!)]) }),
      ]));
      expect(version.version).toBe(1);
      expect(version.content.hash).toBe(createHash("sha256").update(persistedFileValue).digest("hex"));
      const content = await api.get(`${scope}/artifact-versions/${version.id}/content`);
      expect(content.ok()).toBe(true);
      expect(await content.text()).toBe(persistedFileValue);
      const provenance = await apiJsonSafe(`${scope}/artifact-versions/${version.id}/provenance`);
      expect(provenance).toMatchObject({ version: { id: version.id, content: version.content } });
      const file = await apiJsonSafe(`${scope}/workspace/provenance?path=scratch%2Fvalue.txt`);
      expect(file).toMatchObject({ currentRevision: { toolName: "run_shell", contentHash: version.content.hash } });
    });

    await journey.step(
      "刷新页面后回到同一个会话",
      "两轮的用户消息都还在，各自带发送时间；工具步骤都还在，展开后仍能看到上一轮读回的值。",
      async () => {
        await page.reload();
        await openProjectSession(page, fixture!);
        await expect(page.locator(".message.user").filter({ hasText: firstPrompt })).toBeVisible();
        await expect(page.locator(".message.user").filter({ hasText: secondPrompt })).toBeVisible();
        // 每条消息显示发送时间（本地时间，YYYY-MM-DD HH:MM:SS），刷新后仍可读。
        await expect(page.locator(".message.user").filter({ hasText: firstPrompt })
          .locator(".message-time")).toHaveText(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
        // Discovery is retained too; verify the exact tool identities after reload.
        // Hyperbot offers deferred names in its host catalog and discloses the
        // schema natively, so a mounted connector needs no tool_search turn.
        const toolNames = page.getByRole("region", { name: "Agent 活动" })
          .locator("details.timeline-disclosure.tool > summary .timeline-label > small");
        const expectedTools = [echoStep.tool, "run_shell", "run_shell", "declare_artifact",
          ...(isHyperbotBackend() ? [] : ["tool_search"])];
        await expect.poll(async () => (await toolNames.allTextContents()).sort())
          .toEqual(expectedTools.sort());
        await expect(await expandToolStep(page, { contains: secondMarker })).toContainText(persistedFileValue);
      },
    );

    await journey.step(
      "删除服务商：确认后模型一并移除，注册表回到空态",
      "先删除项目释放会话引用，再在服务商行点“编辑”后点“删除”：确认后 DELETE 命中该服务商；其未被引用的模型一并删除，注册表回到“还没有服务商”的空态。",
      async () => {
        // The project/session referencing the journey model must go first so
        // the provider delete is accepted.
        await cleanupJourney(page, fixture!);
        fixture = undefined;
        await page.getByRole("button", { name: /^系统设置/ }).click();
        const settings = page.getByRole("dialog", { name: "系统设置" });
        await settings.getByRole("navigation", { name: "设置分组" })
          .getByRole("button", { name: /^模型注册表/ })
          .click();
        const row = settings.locator(".provider-row").filter({ hasText: providerName });
        if (!await row.locator(".provider-row-detail").count()) {
          await row.locator(".provider-row-summary").click();
        }
        await row.getByRole("button", { name: "编辑", exact: true }).click();
        const editor = settings.getByRole("region", { name: "服务商编辑器" });
        // A manually added model may have become the global default; clear the
        // runtime-setting reference first so the provider delete is accepted.
        if (model) {
          const current = await apiJsonSafe("/api/settings") as { overrides?: Record<string, unknown> } | undefined;
          const overrides2 = { ...(current?.overrides ?? {}) };
          let changed = false;
          for (const key of ["modelId", "reviewModelId"]) {
            if (overrides2[key] === model.id) {
              delete overrides2[key];
              changed = true;
            }
          }
          if (changed) await apiJsonSafe("/api/settings", { data: overrides2, method: "PUT" });
        }
        const deleteResponse = page.waitForResponse((response) => response.request().method() === "DELETE"
          && new URL(response.url()).pathname === `/api/providers/${providerId}`);
        await editor.getByRole("button", { name: "删除" }).click();
        await page.getByRole("dialog", { name: /删除服务商/ }).getByRole("button", { name: "删除", exact: true }).click();
        expect((await deleteResponse).status()).toBe(200);
        await expect(settings.locator(".provider-row")).toHaveCount(0);
        await expect(settings.getByText("还没有服务商——在上方点「添加服务商」并填入 API Key。")).toBeVisible();
        // The unreferenced model profile is deleted together with the provider.
        model = undefined;
        const registryCount = await apiJsonSafe("/api/models");
        expect((registryCount as unknown[]).length).toBe(0);
        await settings.getByRole("button", { name: "取消并关闭" }).filter({ hasText: "取消并关闭" }).click();
        await expect(settings).toBeHidden();
      },
    );
  } finally {
    try {
      if (fixture) {
        await api.delete(`/api/projects/${encodeURIComponent(fixture.project.id)}`, {
          data: { confirmationId: fixture.project.id },
        }).catch(() => undefined);
      }
      if (model) {
        // A manually added model may have become the global default, so clear
        // the runtime-setting reference before deleting it.
        const settingsRaw: unknown = await api.get("/api/settings").then((r) => r.json());
        const settings = settingsRaw as { overrides?: Record<string, unknown> } | undefined;
        const overrides = { ...(settings?.overrides ?? {}) };
        let changed = false;
        for (const key of ["modelId", "reviewModelId"]) {
          if (overrides[key] === model.id) {
            delete overrides[key];
            changed = true;
          }
        }
        if (changed) await api.put("/api/settings", { data: overrides }).catch(() => undefined);
        await api.delete(`/api/models/${encodeURIComponent(model.id)}`).catch(() => undefined);
      }
      if (providerId) {
        await api.delete(`/api/providers/${encodeURIComponent(providerId)}`).catch(() => undefined);
      }
    } catch {
      // Best-effort cleanup; the journey result is authoritative.
    }
    if (mcpId) await api.delete(`/api/mcp/servers/${mcpId}`).catch(() => undefined);
    if (skill) await api.delete(`/api/skills/${skill.id}`).catch(() => undefined);
    await api.dispose().catch(() => undefined);
    await stub.stop();
  }
});

});
