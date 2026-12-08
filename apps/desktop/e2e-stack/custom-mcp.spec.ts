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

import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, test as base } from "@playwright/test";
import {
  API_ORIGIN, api, cleanupFixture, openSession, seedToken,
  sendMessage, waitForRun, type RealFixture, type RealSession,
} from "../e2e-real/support.js";
import { createJourneyReporter, type JourneyReporter } from "../../../test/helpers/journey-report.ts";
import { createProjectAndSession, scriptedModel, waitForMcpTool } from "../../../test/helpers/journeys.ts";

const test = base.extend<{ journey: JourneyReporter }>({
  journey: async ({ page }, use, info) => {
    const reporter = createJourneyReporter(page, info);
    try {
      await use(reporter);
    } finally {
      await reporter.finalize();
    }
  },
});

interface ServerDetails {
  enabled: boolean;
  id: string;
  name: string;
  timeoutSeconds: number;
  tools: Array<{ id: string }>;
  transport: string;
}

/**
 * E2E-META
 * Purpose: Import, edit, call and delete a custom MCP server from the desktop UI.
 * Steps:
 *   1. Open the add dialog and check the defaults.
 *   2. Upload JSON and confirm a disabled local STDIO import, then read back its config.
 *   3. Test the connection and verify discovery of two tools.
 *   4. Enable the server and select it as a default source.
 *   5. Edit the saved description, reload and verify persistence.
 *   6. Use Try it to open a fresh conversation, then send a prompt and verify the actual Echo result
 *      and successful invocation, then reload the conversation.
 *   7. Cancel deletion once, then confirm deletion and reload.
 * Environment: isolated loopback product stack and Desktop Vite proxy.
 * Type: mocked
 * LLM: Local deterministic OpenAI-compatible model; genuine MCP protocol call.
 * WebSearch: none
 * PaperSources: none
 * MCP: Local SDK STDIO Echo.
 * OtherExternal: none; browser egress restricted to loopback.
 * Credentials: E2E_API_TOKEN for the isolated stack; local model stub only.
 * CostSideEffects: temporary isolated project, session, model, and MCP server.
 */
test("imports, edits, calls and deletes a custom MCP server in desktop settings", { tag: "@mocked" }, async ({ page, journey }) => {
  page.setDefaultTimeout(12_000);
  page.setDefaultNavigationTimeout(25_000);
  if (!process.env.E2E_API_TOKEN?.trim()) throw new Error("BLOCKED: E2E_API_TOKEN is required");
  if (!["127.0.0.1", "localhost", "[::1]"].includes(new URL(API_ORIGIN).hostname)) {
    throw new Error("BLOCKED: the MCP stack journey requires a loopback API");
  }
  const health = await api<{ status: string; runner?: { status: string } }>(page, "/health");
  expect(health.status).toBe("ok");
  expect(health.runner?.status).toBe("ok");
  await seedToken(page);
  await page.addInitScript(() => {
    localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN");
    localStorage.setItem("sciencediscovery-desktop:guide", "1");
  });
  await page.context().route("**/*", (route) => new URL(route.request().url()).hostname === "127.0.0.1"
    ? route.continue()
    : route.abort("blockedbyclient"));
  const suffix = randomUUID().slice(0, 8);
  const name = `MCP Echo ${suffix}`;
  const marker = `mcp desktop ${suffix}`;
  const expected = marker.toUpperCase();
  const selectTool = { tool: "tool_search", arguments: { query: "" } };
  const useEcho = { tool: "", arguments: { text: marker } };
  const stub = await scriptedModel([[selectTool, useEcho, { text: expected }]], undefined, { captureContext: true });
  const getServers = () => api<ServerDetails[]>(page, "/api/mcp/servers");
  let fixture: RealFixture | undefined;
  let serverId: string | undefined;
  let triedSession: RealSession | undefined;
  journey.scenario({
    goal: "Use a custom MCP server added from desktop settings in a conversation",
    preconditions: ["Isolated real API and Runner", "Local SDK Echo server", "Deterministic local model"],
  });
  try {
    const created = await createProjectAndSession(page, {
      approvalMode: "always_allow", projectName: name, sessionTitle: name,
      model: { apiToken: stub.apiToken, baseUrl: stub.baseUrl, model: stub.model, name },
    });
    const active: RealFixture = { ...created, modelOwned: true };
    fixture = active;
    journey.note(`Project: ${active.project.id}; session: ${active.session.id}.`);
    await openSession(page, active);
    const settings = page.getByRole("dialog", { name: "设置", exact: true });
    const form = page.getByRole("dialog", { name: "新增 MCP 服务器", exact: true });
    const card = settings.locator(".settings-card").filter({ hasText: name });
    await journey.step("Open the Add MCP server dialog", "The form defaults to Streamable HTTP, a disabled server, and a 60-second tool timeout.", async () => {
      await page.getByRole("button", { name: "设置", exact: true }).click();
      await settings.getByRole("button", { name: "MCP 服务器", exact: true }).click();
      await settings.getByRole("button", { name: "新增 MCP 服务器", exact: true }).click();
      await settings.getByRole("menuitem", { name: "手动填写", exact: true }).click();
      await expect(form.getByRole("switch", { name: "启用服务" })).not.toBeChecked();
      await expect(form.getByLabel("传输方式")).toHaveValue("http");
      await expect(form.getByRole("spinbutton", { name: "超时（秒）" })).toHaveValue("60");
      await form.getByRole("button", { name: "取消", exact: true }).click();
    });
    await journey.step("Prefill the shared create dialog from JSON", "The file fills editable fields without saving; one confirmation creates a disabled STDIO server.", async () => {
      const args = [fileURLToPath(new URL("../../../test/fixtures/mcp-echo.mjs", import.meta.url)), "argument with spaces"];
      const config = { mcpServers: { [name]: { command: process.execPath, args, enabled: true, timeoutSeconds: 60 } } };
      await settings.getByRole("button", { name: "新增 MCP 服务器", exact: true }).click();
      await settings.getByRole("menuitem", { name: "导入 JSON", exact: true }).click();
      const chooser = page.waitForEvent("filechooser");
      await form.getByRole("button", { name: "上传 JSON 文件", exact: true }).click();
      await (await chooser).setFiles({ name: "mcp-servers.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(config)) });
      await expect(form.getByLabel("名称", { exact: true })).toHaveValue(name);
      await expect(form.getByLabel("参数", { exact: true })).toHaveValue(args.join("\n"));
      expect((await getServers()).some((server) => server.name === name)).toBe(false);
      await form.getByRole("button", { name: "确认添加", exact: true }).click();
      await expect(form).toBeHidden();
      await expect(card).toBeVisible();
      const server = (await getServers()).find((item) => item.name === name);
      expect(server).toMatchObject({ enabled: false, timeoutSeconds: 60, transport: "stdio", args, command: process.execPath });
      serverId = server!.id;
    });
    await journey.step("Test the saved connection", "The connection test finds two tools while the server remains disabled.", async () => {
      await card.getByRole("button", { name: "测试", exact: true }).click();
      await expect(card.getByText("2 个工具", { exact: true })).toBeVisible();
      expect((await getServers()).find((server) => server.id === serverId)).toMatchObject({ enabled: false });
    });
    await journey.step("Enable and select the validated server", "The Echo source can be selected by default independently of enabling the service.", async () => {
      const defaults = page.getByRole("dialog", { name: "服务器详情", exact: true }).getByRole("switch", { name: "默认使用", exact: true });
      await expect(card.getByRole("switch", { name: `${name} · 启用服务` })).not.toBeChecked();
      await card.getByRole("button", { name: `${name}的更多操作`, exact: true }).click();
      await card.getByRole("menuitem", { name: "编辑", exact: true }).click();
      const editor = page.getByRole("dialog", { name: "编辑服务器", exact: true });
      await editor.getByRole("switch", { name: "启用服务" }).check();
      await editor.getByRole("button", { name: "保存", exact: true }).click();
      await expect(editor).toBeHidden();
      await expect(card.getByRole("switch", { name: `${name} · 启用服务` })).toBeChecked();
      await card.getByRole("button", { name: `查看${name}详情`, exact: true }).click();
      await expect(defaults).not.toBeChecked();
      await defaults.click();
      await expect(defaults).toBeChecked();
      await page.keyboard.press("Escape");
      // Saving now schedules background discovery. Wait for the published
      // catalog, rather than assuming that an enabled server is already ready.
      let echo: { id: string } | undefined;
      await expect.poll(async () => {
        const tools = await api<Array<{ id: string; mcpToolName: string }>>(page, `/api/mcp/sources/${serverId}/tools`);
        echo = tools.find((tool) => tool.mcpToolName === "echo");
        return echo?.id;
      }, { timeout: 30_000 }).toBeTruthy();
      useEcho.tool = `mcp__${serverId}__${echo!.id}`;
      selectTool.arguments.query = `select:${useEcho.tool}`;
    });
    await journey.step("Edit the server and reload its saved configuration", "The edited description persists after reloading, and the service remains enabled.", async () => {
      await card.getByRole("button", { name: `${name}的更多操作`, exact: true }).click();
      await card.getByRole("menuitem", { name: "编辑", exact: true }).click();
      const editor = page.getByRole("dialog", { name: "编辑服务器", exact: true });
      await editor.getByLabel("说明", { exact: true }).fill("Edited local Echo server");
      await editor.getByRole("button", { name: "保存", exact: true }).click();
      await expect(editor).toBeHidden();
      await expect(card).toContainText("Edited local Echo server");
      await page.reload();
      await page.getByRole("button", { name: "设置", exact: true }).click();
      await settings.getByRole("button", { name: "MCP 服务器", exact: true }).click();
      await expect(card).toContainText("Edited local Echo server");
      const saved = (await getServers()).find((server) => server.id === serverId);
      expect(saved).toMatchObject({ description: "Edited local Echo server", enabled: true });
      await expect.poll(async () => (await getServers()).find((server) => server.id === serverId)?.tools.length,
        { timeout: 30_000 }).toBe(2);
    });
    await journey.step("Call Echo from the conversation", "The MCP service returns the uppercase marker, the invocation is recorded, and the saved answer is visible after reload.", async () => {
      const createdSession = page.waitForResponse((response) => response.request().method() === "POST"
        && /\/api\/projects\/[^/]+\/sessions$/.test(new URL(response.url()).pathname));
      await card.getByRole("button", { name: `${name}的更多操作`, exact: true }).click();
      await card.getByRole("menuitem", { name: "去试试", exact: true }).click();
      triedSession = await (await createdSession).json() as RealSession;
      await expect(settings).toBeHidden();
      const selection = await api<{ overrides: { enabledConnectorIds: string[]; modelId: string } }>(page, `/api/sessions/${triedSession.id}/settings`);
      expect(selection.overrides.enabledConnectorIds).toEqual([serverId]);
      expect(selection.overrides.modelId).toBe(active.model!.id);
      expect(await api<unknown[]>(page, `/api/sessions/${triedSession.id}/runs`)).toEqual([]);
      // Only this owned test conversation is granted permission to call the local fixture.
      await api(page, `/api/sessions/${triedSession.id}`, { method: "PATCH", data: { approvalMode: "always_allow" } });
      triedSession = await api<RealSession>(page, `/api/sessions/${triedSession.id}`, { method: "PATCH", data: { title: `${name} Try` } });
      const tried = { ...active, session: triedSession, project: { ...active.project, id: triedSession.projectId } };
      await openSession(page, tried);
      const run = await sendMessage(page, triedSession.id, `请使用 ${name} 的 echo 工具，把 ${marker} 转为大写并返回结果。`);
      const terminal = await waitForRun(page, triedSession.id, run.id, 60_000);
      expect(terminal.status).toBe("completed");
      let invocation: { id: string; sourceId: string; status: string; mcpToolName: string; rawResponse?: object } | undefined;
      await expect.poll(async () => {
        const records = await api<Array<NonNullable<typeof invocation>>>(page, `/api/sessions/${triedSession!.id}/mcp/invocations`);
        invocation = records.find((item) => item.sourceId === serverId && item.mcpToolName === "echo");
        return invocation?.status;
      }).toBe("succeeded");
      expect(invocation?.rawResponse).toBeDefined();
      expect(stub.calls.flatMap((call) => call.toolResults ?? []).join("\n")).toContain(expected);
      const answer = page.locator(".message.assistant").filter({ hasText: expected });
      await expect(answer).toBeVisible();
      await openSession(page, tried);
      await expect(answer).toBeVisible();
      journey.note(`Server: ${serverId}; run: ${run.id}; invocation: ${invocation?.id}; Echo result: ${expected}.`);
    });
    await journey.step("Cancel deletion, then delete and reload", "Cancelling keeps the server; confirming removes it from the saved list and its default-source references.", async () => {
      await page.getByRole("button", { name: "设置", exact: true }).click();
      await settings.getByRole("button", { name: "MCP 服务器", exact: true }).click();
      await card.getByRole("button", { name: `${name}的更多操作`, exact: true }).click();
      await card.getByRole("menuitem", { name: "删除", exact: true }).click();
      const confirmation = page.getByRole("dialog", { name: `删除服务器「${name}」？`, exact: true });
      await confirmation.locator(".modal-footer").getByRole("button", { name: "取消", exact: true }).press("Enter");
      await expect(card).toBeVisible();
      expect((await getServers()).some((server) => server.id === serverId)).toBe(true);
      await card.getByRole("button", { name: `${name}的更多操作`, exact: true }).click();
      await card.getByRole("menuitem", { name: "删除", exact: true }).click();
      await confirmation.getByRole("button", { name: "删除", exact: true }).press("Enter");
      await expect(card).toHaveCount(0);
      expect((await getServers()).some((server) => server.id === serverId)).toBe(false);
      const defaults = await api<{ effective: { enabledConnectorIds: string[] } }>(page, "/api/settings");
      expect(defaults.effective.enabledConnectorIds).not.toContain(serverId);
      await page.reload();
      await page.getByRole("button", { name: "设置", exact: true }).click();
      await settings.getByRole("button", { name: "MCP 服务器", exact: true }).click();
      await expect(card).toHaveCount(0);
    });
  } finally {
    try {
      if (triedSession) {
        await api(page, `/api/sessions/${triedSession.id}`, { method: "DELETE", data: { confirmationId: triedSession.id } });
        expect((await api<RealSession[]>(page, `/api/projects/${triedSession.projectId}/sessions`)).some((session) => session.id === triedSession!.id)).toBe(false);
      }
      await cleanupFixture(fixture);
      const owned = (await getServers()).find((server) => server.name === name);
      if (owned) await api(page, `/api/mcp/servers/${owned.id}`, { method: "DELETE" });
      expect((await getServers()).some((server) => server.name === name)).toBe(false);
      if (fixture) {
        const projects = await api<Array<{ id: string }>>(page, "/api/projects");
        const models = await api<Array<{ id: string }>>(page, "/api/models");
        expect(projects.some((item) => item.id === fixture!.project.id)).toBe(false);
        expect(models.some((item) => item.id === fixture!.model?.id)).toBe(false);
      }
      journey.note("Temporary MCP server, project/session and model profile removed and verified.");
    } finally {
      await stub.stop();
    }
  }
});

interface FaultState {
  endpoint: string;
  failureScope?: "endpoint" | "request";
  journal: string;
  retryAfterMs?: number;
  statusCode: number;
}

interface McpInvocationRecord {
  attempts: Array<{ errorCode?: string; errorMessage?: string; status: string; upstream?: { statusCode?: number } }>;
  error?: {
    code: string;
    message: string;
    retryable?: boolean;
    sourceHealth?: { decision?: string; statusCode?: number };
    upstreamCode?: string;
  };
  id: string;
  mcpToolName: string;
  resultCount: number;
  sourceId: string;
  status: string;
  turnId?: string;
}

/**
 * E2E-META
 * Purpose: Drive one custom MCP tool from the desktop through a returned result, a typed upstream failure, and a retry that recovers.
 * Steps:
 *   1. Register a stdio fixture whose upstream answer the test controls, and discover its tools.
 *   2. Start the owned conversation, make the fixture the default source and check its connection.
 *   3. Call the tool: the tool card, the final answer, the model-visible result and the invocation ledger agree on the result.
 *   4. Switch the fixture to HTTP 503: the card, the run and the ledger agree on one typed, retryable failure.
 *   5. Clear the fault and retry: the retry executes once, the ledger keeps all three attempts, and a reload still shows them.
 * Environment: isolated loopback product stack and Desktop Vite proxy.
 * Type: mocked
 * LLM: Local deterministic OpenAI-compatible model; genuine MCP protocol calls.
 * WebSearch: none
 * PaperSources: none
 * MCP: Local SDK STDIO echo fixture with a scripted upstream failure; server-side call journal.
 * OtherExternal: none; browser egress restricted to loopback.
 * Credentials: E2E_API_TOKEN for the isolated stack; local model stub only.
 * CostSideEffects: temporary isolated project, session, model and MCP server.
 */
test("M10: one custom MCP tool reports a result, a typed failure and a single recovering retry", { tag: "@mocked" }, async ({ page, journey }) => {
  page.setDefaultTimeout(20_000);
  page.setDefaultNavigationTimeout(30_000);
  if (!process.env.E2E_API_TOKEN?.trim()) throw new Error("BLOCKED: E2E_API_TOKEN is required");
  if (!["127.0.0.1", "localhost", "[::1]"].includes(new URL(API_ORIGIN).hostname)) {
    throw new Error("BLOCKED: the MCP fault journey requires a loopback API");
  }
  const health = await api<{ status: string; runner?: { status: string } }>(page, "/health");
  expect(health.status).toBe("ok");
  expect(health.runner?.status).toBe("ok");
  await seedToken(page);
  await page.addInitScript(() => {
    localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN");
    localStorage.setItem("sciencediscovery-desktop:guide", "1");
  });
  await page.context().route("**/*", (route) => new URL(route.request().url()).hostname === "127.0.0.1"
    ? route.continue()
    : route.abort("blockedbyclient"));

  const suffix = randomUUID().slice(0, 8);
  const name = `MCP fault ${suffix}`;
  /** The three texts the user asks for; each one is one upstream attempt. */
  const markers = ["alpha window", "beta window", "gamma window"] as const;
  const answers = ["MCP RESULT ALPHA WINDOW", "MCP FAILED BETA WINDOW", "MCP RECOVERED GAMMA WINDOW"] as const;
  // One directory owns the fault state the fixture reads before answering and
  // the journal it appends to, so every count is the server's own evidence.
  const faultDir = await mkdtemp(join(tmpdir(), "mcp-fault-"));
  const journal = join(faultDir, "attempts.ndjson");
  const faultFile = join(faultDir, "fault.json");
  await writeFile(journal, "");
  let fault: FaultState = { endpoint: "http://127.0.0.1", journal, statusCode: 0 };
  const setFault = async (patch: Partial<FaultState>): Promise<void> => {
    fault = { ...fault, ...patch };
    await writeFile(faultFile, JSON.stringify(fault));
  };
  await setFault({});
  const attempts = async () => (await readFile(journal, "utf8")).split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as { statusCode: number; text?: string });
  const getServers = () => api<ServerDetails[]>(page, "/api/mcp/servers");
  let fixture: RealFixture | undefined;
  let sourceId: string | undefined;
  let toolName = "";
  let stub: Awaited<ReturnType<typeof scriptedModel>> | undefined;
  const invocationRecords = async (): Promise<McpInvocationRecord[]> => sourceId === undefined || fixture === undefined ? []
    : (await api<McpInvocationRecord[]>(page, `/api/sessions/${fixture.session.id}/mcp/invocations`))
      .filter((record) => record.sourceId === sourceId && record.mcpToolName === "echo");
  const select = () => ({ tool: "tool_search", arguments: { query: `select:${toolName}` } });
  const call = (text: string) => ({ arguments: { text }, tool: toolName });
  /** A finished run keeps its tool calls inside a folded process line; the user
   *  opens it to read a card, so the journey does the same before asserting. */
  const openLatestRun = async (): Promise<void> => {
    const fold = page.locator(".run-fold").last();
    await expect(fold).toBeVisible();
    if (!(await fold.evaluate((node) => (node as HTMLDetailsElement).open))) {
      await fold.locator(":scope > summary").click();
      await expect.poll(() => fold.evaluate((node) => (node as HTMLDetailsElement).open)).toBe(true);
    }
  };
  journey.scenario({
    goal: "A desktop user calls one custom MCP tool, reads its typed failure, and retries until it succeeds",
    preconditions: ["Isolated real API and Runner", "Local scripted MCP fault fixture", "Deterministic local model"],
  });
  try {
    await journey.step("Register the fault-capable tool",
      "Saving the local fixture publishes its echo tool, which is what the conversation will call.", async () => {
        const saved = await api<{ id: string }>(page, "/api/mcp/servers", {
          data: {
            args: [fileURLToPath(new URL("../../../test/fixtures/mcp-echo.mjs", import.meta.url))],
            command: process.execPath,
            enabled: true,
            env: { MCP_FIXTURE_SOURCE_HEALTH_FILE: faultFile },
            name,
            timeoutSeconds: 60,
          },
          method: "POST",
        });
        sourceId = saved.id;
        toolName = `mcp__${sourceId}__${(await waitForMcpTool(page, sourceId, "echo")).id}`;
        expect((await getServers()).find((server) => server.id === sourceId)).toMatchObject({ enabled: true, transport: "stdio" });
      });
    await journey.step("Start the conversation and make the tool the default source",
      "The connection test finds the fixture's tools, and the source is stored as a default connector.", async () => {
        stub = await scriptedModel([
          [select(), call(markers[0]), { text: answers[0] }],
          [select(), call(markers[1]), { text: answers[1] }],
          [select(), call(markers[2]), { text: answers[2] }],
        ], undefined, { captureContext: true });
        const created = await createProjectAndSession(page, {
          approvalMode: "always_allow",
          model: { apiToken: stub.apiToken, baseUrl: stub.baseUrl, model: stub.model, name },
          projectName: name,
          sessionTitle: name,
        });
        fixture = { ...created, modelOwned: true };
        await openSession(page, fixture);
        await page.getByRole("button", { name: "设置", exact: true }).click();
        const settings = page.getByRole("dialog", { name: "设置", exact: true });
        await settings.getByRole("button", { name: "MCP 服务器", exact: true }).click();
        const card = settings.locator(".settings-card").filter({ hasText: name });
        await card.getByRole("button", { name: "测试", exact: true }).click();
        await expect(card.getByText("2 个工具", { exact: true })).toBeVisible();
        const defaults = page.getByRole("dialog", { name: "服务器详情", exact: true })
          .getByRole("switch", { name: "默认使用", exact: true });
        await card.getByRole("button", { name: `查看${name}详情`, exact: true }).click();
        if (!(await defaults.isChecked())) await defaults.click();
        await expect(defaults).toBeChecked();
        await page.keyboard.press("Escape");
        if (await settings.isVisible()) await page.keyboard.press("Escape");
        await expect(settings).toBeHidden();
        const settingsBody = await api<{ effective: { enabledConnectorIds: string[] } }>(page, "/api/settings");
        expect(settingsBody.effective.enabledConnectorIds).toContain(sourceId);
      });
    await journey.step("Call the tool and read its result",
      "The run completes, the answer and the completed tool card carry the returned text, and the ledger records one success.", async () => {
        const run = await sendMessage(page, fixture!.session.id, `请用 ${name} 的 echo 工具把 ${markers[0]} 转为大写并返回结果。`);
        const terminal = await waitForRun(page, fixture!.session.id, run.id, 90_000);
        expect(terminal.status).toBe("completed");
        await expect(page.getByText(answers[0], { exact: true })).toBeVisible();
        await openLatestRun();
        // The card that called the tool, not the search card whose body mentions
        // it: the label is the only place a card names its own call.
        const echoCard = page.locator(".tool-card.is-completed")
          .filter({ has: page.locator(":scope > summary", { hasText: /已调用 mcp__/ }) }).first();
        await expect(echoCard).toBeVisible();
        await echoCard.locator(":scope > summary").click();
        await expect(echoCard.locator(".tool-io-sections")).toContainText("ALPHA WINDOW");
        expect(stub!.calls.flatMap((item) => item.toolResults ?? []).join("\n")).toContain("ALPHA WINDOW");
        const records = await invocationRecords();
        expect(records).toHaveLength(1);
        expect(records[0]).toMatchObject({ status: "succeeded" });
        expect(records[0]!.attempts).toHaveLength(1);
        expect(await attempts()).toHaveLength(1);
        journey.note(`Run: ${run.id}; invocation: ${records[0]!.id}; result count: ${records[0]!.resultCount}.`);
      });
    await journey.step("Read the typed upstream failure",
      "The run still completes, one tool card is failed with the recorded diagnostic, and the ledger keeps the typed cause.", async () => {
        await setFault({ failureScope: "request", statusCode: 503 });
        const run = await sendMessage(page, fixture!.session.id, `再试一次并如实说明结果：${markers[1]}`);
        const terminal = await waitForRun(page, fixture!.session.id, run.id, 90_000);
        expect(terminal.status).toBe("completed");
        await expect(page.getByText(answers[1], { exact: true })).toBeVisible();
        await openLatestRun();
        const failedCard = page.locator(".tool-card.is-failed");
        await expect(failedCard).toHaveCount(1);
        await expect(failedCard.locator(":scope > summary")).toContainText("调用失败");
        const records = await invocationRecords();
        expect(records).toHaveLength(2);
        const failed = records.find((record) => record.status === "failed");
        expect(failed).toBeDefined();
        expect(failed!.error).toMatchObject({ code: "UPSTREAM_UNAVAILABLE", retryable: true, upstreamCode: "SERVER_ERROR" });
        expect(failed!.attempts).toHaveLength(1);
        expect(failed!.attempts[0]).toMatchObject({
          errorCode: "SERVER_ERROR",
          errorMessage: "HTTP 503 from http://127.0.0.1",
          status: "server-error",
        });
        expect(failed!.resultCount).toBe(0);
        const diagnostic = failed!.error!.message.slice(0, 40);
        expect(stub!.calls.flatMap((item) => item.toolResults ?? []).join("\n")).toContain(diagnostic);
        await failedCard.locator(":scope > summary").click();
        await expect(failedCard.locator(".tool-io-sections")).toContainText(diagnostic);
        expect(await attempts()).toHaveLength(2);
        journey.note(`Failed invocation: ${failed!.id}; ${failed!.error!.code}/${failed!.error!.upstreamCode}.`);
      });
    await journey.step("Retry after the fault clears",
      "The retry executes once, the ledger keeps one failure between two successes, and the reloaded Session shows the same history.", async () => {
        await setFault({ statusCode: 0 });
        const run = await sendMessage(page, fixture!.session.id, `继续重试：${markers[2]}`);
        const terminal = await waitForRun(page, fixture!.session.id, run.id, 90_000);
        expect(terminal.status).toBe("completed");
        await expect(page.getByText(answers[2], { exact: true })).toBeVisible();
        const records = await invocationRecords();
        expect(records).toHaveLength(3);
        expect(records.filter((record) => record.status === "succeeded")).toHaveLength(2);
        expect(records.filter((record) => record.status === "failed")).toHaveLength(1);
        // The fixture journal is the server's own count: one upstream call per
        // attempt, so the recovered retry did not replay the first success.
        const executed = await attempts();
        expect(executed.map((entry) => entry.text)).toEqual([...markers]);
        expect(executed.map((entry) => entry.statusCode)).toEqual([0, 503, 0]);
        await openSession(page, fixture!);
        await expect(page.locator(".tool-card.is-failed")).toHaveCount(1);
        await expect(page.getByText(answers[0], { exact: true })).toBeVisible();
        await expect(page.getByText(answers[2], { exact: true })).toBeVisible();
        journey.note(`Server-side attempts: ${JSON.stringify(executed)}; run: ${run.id}.`);
      });
  } finally {
    try {
      await cleanupFixture(fixture);
      if (sourceId !== undefined) {
        await api(page, `/api/mcp/servers/${sourceId}`, { method: "DELETE" }).catch(() => undefined);
        expect((await getServers()).some((server) => server.id === sourceId)).toBe(false);
      }
      await rm(faultDir, { force: true, recursive: true });
      journey.note("Temporary MCP server, project/session, model profile and fault state removed and verified.");
    } finally {
      await stub?.stop();
    }
  }
});
