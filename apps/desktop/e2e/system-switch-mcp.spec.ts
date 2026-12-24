// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { Locator, Page } from "@playwright/test";

import { verifySwarmRuntime } from "../../../test/api/swarm-runtime.fixture.js";
import { scriptedModel, type ScriptedModelCall } from "../../../test/helpers/journeys.ts";
import { GUIDE_STORAGE_KEY, LOCALE_STORAGE_KEY, TOKEN_STORAGE_KEY } from "../src/state/storage.js";
import { expect, test as base, type Product } from "./system-fixture.js";

const test = base.extend({
  // [windows-desktop, issue #1690] `always_allow` is refused unless a sandboxed
  // provider backs it (F16), and with no Runner the route reads as unsandboxed
  // (409 APPROVAL_MODE_REQUIRES_SANDBOX). Start the real bubblewrap Runner.
  productEnvironment: [async ({}, use) => { await use({ SCIENCE_AGENT_EXECUTOR: "jiuwenswarm", ROUND2_REAL_RUNNER: "1" }); }, { scope: "worker" }],
});
test.beforeAll(verifySwarmRuntime);

const tag = ["@isolation:global", "@category:st", "@os:linux", "@arch:amd64", "@model:mock", "@sandbox:bubblewrap", "@mocked"];

type ServerDetails = { enabled: boolean; id: string; sourceId?: string; tools?: Array<{ id: string; name: string }> };
type Invocation = { mcpToolName: string; sourceId: string; status: string };
type Stub = Awaited<ReturnType<typeof scriptedModel>>;
type Answered = { calls: ScriptedModelCall[]; last: ScriptedModelCall | undefined; result: string; run: { error?: string; status: string } };
type SessionRef = { id: string; projectId: string; title: string };

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** The repository's own MCP echo server over Streamable HTTP. Its `echo` tool
 *  answers with the uppercased text it was given. */
async function startEchoServer(): Promise<{ child: ChildProcess; url: string }> {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../../test/fixtures/mcp-echo.mjs", import.meta.url)), "--http", "0"]);
  let stderr = "";
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("The local MCP echo server did not report its port")), 30_000);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("exit", () => { clearTimeout(timer); reject(new Error("The local MCP echo server exited before it was used")); });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
      const match = /^\{"port":(\d+)\}$/m.exec(stderr);
      if (match) { clearTimeout(timer); resolve(Number(match[1])); }
    });
  });
  return { child, url: `http://127.0.0.1:${port}/mcp` };
}

/** Seed the Desktop browser context with the owned product token, dismissed
 *  guide, Chinese locale, and a loopback-only network guard before navigating. */
async function prepareDesktopPage(page: Page, product: Product): Promise<void> {
  await page.context().route("**/*", (route) => (
    LOCAL_HOSTS.has(new URL(route.request().url()).hostname) ? route.continue() : route.abort("blockedbyclient")
  ));
  await page.context().routeWebSocket(() => true, async (webSocket) => {
    if (LOCAL_HOSTS.has(new URL(webSocket.url()).hostname)) {
      webSocket.connectToServer();
      return;
    }
    await webSocket.close({ code: 1008, reason: "Non-local WebSocket blocked by mocked Desktop E2E policy" });
  });
  await page.addInitScript((entries) => {
    for (const [key, value] of entries) window.localStorage.setItem(key, value);
  }, [
    [TOKEN_STORAGE_KEY, product.token],
    [GUIDE_STORAGE_KEY, "1"],
    [LOCALE_STORAGE_KEY, "zh-CN"],
  ] as const);
  await page.setViewportSize({ width: 1440, height: 900 });
  page.setDefaultTimeout(30_000);
  page.setDefaultNavigationTimeout(60_000);
}

/** Open the Desktop entry directly onto one session and wait until that session is active. */
async function openSession(page: Page, product: Product, session: SessionRef): Promise<void> {
  await page.goto(product.desktop);
  await expect(page.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
  const main = page.locator("main.main-area");
  const isTarget = async () => (await main.getAttribute("data-session-id")) === session.id;
  const row = page.locator(".side-session").filter({ hasText: session.title }).first();
  await expect.poll(async () => await isTarget() || await row.isVisible(), { timeout: 60_000 }).toBe(true);
  if (!await isTarget()) await row.click();
  await expect(main).toHaveAttribute("data-session-id", session.id, { timeout: 60_000 });
}

/** Open 设置 on the MCP group, which lives in the primary rail. */
async function openMcpSettings(page: Page, product: Product): Promise<Locator> {
  if (new URL(page.url()).origin !== product.desktop) await page.goto(product.desktop);
  const settings = page.locator('.rail-item[data-guide="settings"]');
  await expect(settings).toBeVisible({ timeout: 60_000 });
  await settings.click();
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  await expect(dialog).toBeVisible();
  await page.locator(".rail").getByRole("button", { name: "MCP", exact: true }).click();
  return dialog;
}

/** Leave 设置 with the keyboard and wait until it is gone. */
async function closeDesktopSettings(page: Page, dialog: Locator): Promise<void> {
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
}

async function waitForMcpTool(product: Product, serverId: string, toolName: string): Promise<{ id: string; mcpToolName: string }> {
  let tool: { id: string; mcpToolName: string } | undefined;
  await expect.poll(async () => {
    const tools = await product.api(`/api/mcp/sources/${encodeURIComponent(serverId)}/tools`) as Array<{ id: string; mcpToolName: string }>;
    tool = tools.find((item) => item.mcpToolName === toolName);
    return Boolean(tool);
  }, { message: `waiting for ${toolName} tool on ${serverId}`, timeout: 120_000 }).toBe(true);
  return tool!;
}

/** Register one connected custom server that points at the echo fixture, and wait until its tools are published. */
async function addEchoServer(product: Product, name: string, url: string) {
  const server = await product.api("/api/mcp/servers", {
    enabled: true, name, timeoutSeconds: 5, transport: "http", url,
  }, "POST") as ServerDetails;
  const echo = await waitForMcpTool(product, server.id, "echo");
  return { connectorId: server.sourceId ?? server.id, echo, serverId: server.id };
}

async function waitForRunTerminal(product: Product, sessionId: string, runId: string, timeoutMs = 180_000) {
  let last: { error?: string; status: string } = { status: "running" };
  await expect.poll(async () => {
    const runs = await product.api(`/api/sessions/${encodeURIComponent(sessionId)}/runs`) as Array<{ error?: string; id: string; status: string }>;
    const found = runs.find((run) => run.id === runId);
    if (found) last = found;
    return found ? ["completed", "failed", "cancelled"].includes(found.status) : false;
  }, { timeout: timeoutMs }).toBe(true);
  return last;
}

async function sendThroughComposer(page: Page, product: Product, sessionId: string, prompt: string): Promise<{ id: string }> {
  const runsPath = `/api/sessions/${encodeURIComponent(sessionId)}/runs`;
  const before = new Set((await product.api(runsPath) as Array<{ id: string }>).map((run) => run.id));
  const composer = page.locator("#composer-textarea");
  await expect(composer).toBeVisible({ timeout: 60_000 });
  await composer.fill(prompt);
  await composer.press("Enter");
  let created: { id: string } | undefined;
  await expect.poll(async () => {
    const runs = await product.api(runsPath) as Array<{ id: string }>;
    created = runs.find((run) => !before.has(run.id));
    return Boolean(created);
  }, { message: `waiting for new run in session ${sessionId}`, timeout: 60_000 }).toBe(true);
  return created!;
}

function conversation(page: Page, product: Product, stub: Stub) {
  let turnStart = 0;
  return {
    async start(sessionId: string, prompt: string): Promise<{ id: string }> {
      turnStart = stub.calls.length;
      return sendThroughComposer(page, product, sessionId, prompt);
    },
    async finish(sessionId: string, runId: string): Promise<Answered> {
      const run = await waitForRunTerminal(product, sessionId, runId, 180_000);
      const calls = stub.calls.slice(turnStart).filter((call) => call.route === "main");
      const last = calls.at(-1) as ScriptedModelCall | undefined;
      return { calls, last, result: last?.toolResults?.at(-1) ?? "", run };
    },
  };
}

async function createOwnedSession(product: Product, options: {
  approvalMode?: string;
  model: { apiToken: string; baseUrl: string; model: string; name: string };
  projectName: string;
  sessionTitle: string;
}) {
  const model = await product.api("/api/models", {
    apiToken: options.model.apiToken,
    apiVariant: "openai",
    baseUrl: options.model.baseUrl,
    model: options.model.model,
    name: options.model.name,
  }, "POST") as { id: string };
  const created = await product.api("/api/projects", { name: options.projectName }, "POST") as { firstSession: { id: string }; id?: string; project?: { id: string } };
  const projectId = created.project?.id ?? created.id!;
  const sessionId = created.firstSession.id;
  await product.api(`/api/sessions/${encodeURIComponent(sessionId)}`, {
    modelId: model.id,
    title: options.sessionTitle,
  }, "PATCH");
  if (options.approvalMode) {
    await product.api(`/api/sessions/${encodeURIComponent(sessionId)}`, {
      approvalMode: options.approvalMode,
    }, "PATCH");
  }
  return { modelId: model.id, projectId, session: { id: sessionId, projectId, title: options.sessionTitle } };
}

async function cleanupOwned(product: Product, owned: { modelId: string; projectId: string }) {
  await product.api(`/api/projects/${encodeURIComponent(owned.projectId)}`, { confirmationId: owned.projectId }, "DELETE").catch(() => undefined);
  await product.api(`/api/models/${encodeURIComponent(owned.modelId)}`, undefined, "DELETE").catch(() => undefined);
}

const outcomeOf = (answered: Answered) => `run ${answered.run.status}${answered.run.error ? ` (${answered.run.error})` : ""}`;

test.describe("system-switch-mcp.spec", { tag }, () => {
  /**
   * E2E-META
   * Purpose: The switch on a custom MCP server's card in 设置 › MCP 服务器 decides whether the Agent can use that server's tools in a conversation that has selected the server.
   * Steps:
   *   1. Test the connection of a server whose switch is on: the card reads 已连接. Open a conversation with 去试试, which selects the server, and ask for its tool. The Agent calls it directly and the answer carries the server's result.
   *   2. Turn the server's switch off. The card reads 已停用 and the server reports itself disabled.
   *   3. Ask for the tool again in the same conversation. The Agent is no longer offered the tool and the call fails: the model is told that the server is switched off, the server records no new invocation, and no card offers to enable anything.
   *   4. Turn the switch back on, test the connection again, and ask once more. The Agent calls the tool and the answer carries the server's result.
   * Environment: Desktop System Chromium ST with an isolated Control API, JiuwenSwarm backend, local MCP echo server, and Desktop Vite entry in Chinese at 1440x900.
   * Type: mocked
   * LLM: Local deterministic OpenAI-compatible stub that calls the server's tool on request and records the tool results the model receives; no provider API is called.
   * WebSearch: none
   * PaperSources: none
   * MCP: The repository's echo server on loopback over Streamable HTTP; its tool is really invoked.
   * OtherExternal: none; non-local browser requests are blocked.
   * Credentials: Generated test credentials only.
   * CostSideEffects: Journey-owned MCP server, model, Project and Session removed in finally; no external cost.
   */
  test("desktop: the switch on an MCP server decides whether the Agent can use its tools", async ({ page, product }) => {
    test.setTimeout(360_000);
    const name = `Switch MCP ${randomUUID().slice(0, 8)}`;
    await prepareDesktopPage(page, product);
    const echoServer = await startEchoServer();
    let owned: Awaited<ReturnType<typeof createOwnedSession>> | undefined;
    let serverId: string | undefined;
    let trialSession: string | undefined;
    let trialProjectId: string | undefined;
    let stub: Stub | undefined;

    try {
      const { echo, serverId: registered } = await addEchoServer(product, name, echoServer.url);
      serverId = registered;
      const mcpTool = `mcp__${registered}__${echo.id}`;
      const first = `first ${randomUUID().slice(0, 8)}`;
      const off = `off ${randomUUID().slice(0, 8)}`;
      const again = `again ${randomUUID().slice(0, 8)}`;
      stub = await scriptedModel([
        [
          { arguments: { query: `select:${mcpTool}` }, tool: "tool_search" },
          { arguments: { text: first }, tool: mcpTool },
          { text: `MCP ON: ${first.toUpperCase()}` },
        ],
        [
          { allowUnavailable: true, arguments: { text: off }, tool: mcpTool },
          { text: "MCP OFF: the server is off, so its tool did not run." },
        ],
        [
          { arguments: { query: `select:${mcpTool}` }, tool: "tool_search" },
          { arguments: { text: again }, tool: mcpTool },
          { text: `MCP ON AGAIN: ${again.toUpperCase()}` },
        ],
      ], undefined, { captureContext: true });
      // 去试试 gives the new conversation the model of the conversation that is open, so one is opened first.
      owned = await createOwnedSession(product, {
        approvalMode: "always_allow",
        model: { apiToken: stub.apiToken, baseUrl: stub.baseUrl, model: stub.model, name: `${name} model` },
        projectName: name,
        sessionTitle: "MCP switch",
      });
      const serverIsEnabled = async () => (await product.api("/api/mcp/servers") as ServerDetails[]).find((row) => row.id === registered)?.enabled;
      const invocations = (sessionId: string) => product.api(`/api/sessions/${encodeURIComponent(sessionId)}/mcp/invocations`) as Promise<Invocation[]>;
      const cardOf = (settings: Locator) => settings.locator(".settings-card").filter({ hasText: name });
      const serviceSwitch = (card: Locator) => card.getByRole("switch", { name: `${name} · 启用服务`, exact: true });
      const talk = conversation(page, product, stub);
      const answer = (text: string) => page.locator(".message.assistant").filter({ hasText: text }).last();

      const callSucceeds = async (text: string, finalStep: number) => {
        const before = (await invocations(trialSession!)).length;
        const created = await talk.start(trialSession!, `Use the echo tool of ${name} to uppercase "${text}".`);
        const called = await talk.finish(trialSession!, created.id);
        const outcome = outcomeOf(called);
        expect(called.calls.some((call) => call.offeredTools?.includes(mcpTool)), `the Agent was offered the server's tool (${outcome})`).toBe(true);
        expect(called.calls.filter((call) => call.tool === mcpTool), `the Agent called the server's tool once (${outcome})`).toHaveLength(1);
        expect(called.last?.step, `the model was asked for its answer (${outcome})`).toBe(finalStep);
        expect(called.result).toContain(text.toUpperCase());
        const after = await invocations(trialSession!);
        expect(after, "the server recorded one more invocation").toHaveLength(before + 1);
        expect(after.slice(before)).toEqual([expect.objectContaining({ mcpToolName: "echo", sourceId: registered, status: "succeeded" })]);
      };
      const turn = async (on: boolean) => {
        const settings = await openMcpSettings(page, product);
        const card = cardOf(settings);
        await expect(card).toHaveCount(1, { timeout: 30_000 });
        const service = serviceSwitch(card);
        await expect(service).toBeEnabled();
        if ((await service.isChecked()) !== on) await service.click();
        await expect(service).toBeChecked({ checked: on });
        if (on) await card.getByRole("button", { name: "测试", exact: true }).click();
        await expect(card).toContainText(on ? "已连接" : "已停用", { timeout: 60_000 });
        await expect.poll(serverIsEnabled, { message: `the server should report itself ${on ? "enabled" : "disabled"}` }).toBe(on);
        if (on) {
          const reEnabledEcho = await waitForMcpTool(product, registered, "echo");
          expect(`mcp__${registered}__${reEnabledEcho.id}`, "the server offers its tool under the same name after it is enabled again").toBe(mcpTool);
        }
        return { card, settings };
      };

      await test.step("Call the tool in a conversation that has selected the server", async () => {
        await openSession(page, product, owned!.session);
        const { card, settings } = await turn(true);
        await card.getByRole("button", { name: `${name}的更多操作`, exact: true }).click();
        const createdSession = page.waitForResponse((response) => response.request().method() === "POST"
          && /\/api\/projects\/[^/]+\/sessions$/.test(new URL(response.url()).pathname));
        await card.getByRole("menuitem", { name: "去试试", exact: true }).click();
        const trial = await (await createdSession).json() as { id: string; projectId: string };
        trialSession = trial.id;
        trialProjectId = trial.projectId;
        const title = `${name} trial`;
        await product.api(`/api/sessions/${encodeURIComponent(trialSession)}`, { title }, "PATCH");
        await product.api(`/api/sessions/${encodeURIComponent(trialSession)}`, { approvalMode: "always_allow" }, "PATCH");
        await expect(settings).toHaveCount(0);
        await openSession(page, product, { id: trialSession, projectId: trialProjectId, title });
        await callSucceeds(first, 2);
        await expect(answer(`MCP ON: ${first.toUpperCase()}`)).toBeVisible();
      });

      await test.step("Turn the server's switch off", async () => {
        const { settings } = await turn(false);
        await closeDesktopSettings(page, settings);
      });

      await test.step("Ask for the tool while the server is off", async () => {
        await openSession(page, product, { id: trialSession!, projectId: trialProjectId!, title: `${name} trial` });
        const created = await talk.start(trialSession!, `Use the echo tool of ${name} to uppercase "${off}".`);
        const refused = await talk.finish(trialSession!, created.id);
        const outcome = outcomeOf(refused);
        expect(refused.run.status, `the Agent's turn still ends (${outcome})`).toBe("completed");
        expect(refused.calls.some((call) => call.offeredTools?.includes(mcpTool)), `the Agent is no longer offered the server's tool (${outcome})`).toBe(false);
        expect(refused.calls.filter((call) => call.tool === mcpTool), `the model tried the server's tool once (${outcome})`).toHaveLength(1);
        expect(refused.last?.step, `the model was asked for its answer (${outcome})`).toBe(1);
        expect(refused.result).not.toContain(off.toUpperCase());
        // Hyperbot rewrites this rejection to structured MCP_SERVER_DISABLED feedback;
        // JiuwenSwarm currently surfaces the raw resource_mgr rejection directly.
        expect(refused.result).toMatch(/MCP_SERVER_DISABLED|Ability not found in resource_mgr/iu);
        if (/MCP_SERVER_DISABLED/u.test(refused.result)) {
          expect(refused.result).toContain(name);
          expect(refused.result).toMatch(/switched off/iu);
        }
        expect(await invocations(trialSession!), "the server recorded no further invocation").toHaveLength(1);
        await expect(page.locator(".conversation-configuration-card")).toHaveCount(0);
        await expect(answer("MCP OFF")).toBeVisible();
      });

      await test.step("Turn the switch back on and call the tool again", async () => {
        const { settings } = await turn(true);
        await closeDesktopSettings(page, settings);
        await openSession(page, product, { id: trialSession!, projectId: trialProjectId!, title: `${name} trial` });
        await callSucceeds(again, 2);
        await expect(answer(`MCP ON AGAIN: ${again.toUpperCase()}`)).toBeVisible();
      });
    } finally {
      if (trialSession) await product.api(`/api/sessions/${encodeURIComponent(trialSession)}`, { confirmationId: trialSession }, "DELETE").catch(() => undefined);
      if (owned) await cleanupOwned(product, owned);
      if (serverId) await product.api(`/api/mcp/servers/${encodeURIComponent(serverId)}`, undefined, "DELETE").catch(() => undefined);
      await stub?.stop();
      echoServer.child.kill();
    }
  });

  /**
   * E2E-META
   * Purpose: A connected MCP server that the conversation has not selected is offered to the user: the Agent asks to enable it, and confirming the card lets the same request call the server's real tool.
   * Steps:
   *   1. Register a connected server and open a conversation that has not selected it.
   *   2. Ask for the server's tool. The Agent asks to enable the server, and a card with 确认 and 取消 appears in the conversation.
   *   3. Confirm the card. The same request goes on to call the real tool, the server records one successful invocation, and the answer carries its result.
   * Environment: Desktop System Chromium ST with an isolated Control API, JiuwenSwarm backend, local MCP echo server, and Desktop Vite entry in Chinese at 1440x900.
   * Type: mocked
   * LLM: Local deterministic OpenAI-compatible stub that proposes enabling the server and then calls its tool; no provider API is called.
   * WebSearch: none
   * PaperSources: none
   * MCP: The repository's echo server on loopback over Streamable HTTP; its tool is really invoked.
   * OtherExternal: none; non-local browser requests are blocked.
   * Credentials: Generated test credentials only.
   * CostSideEffects: Journey-owned MCP server, model, Project and Session removed in finally; no external cost.
   */
  test("desktop: a connected MCP server the conversation has not selected is offered through a card", async ({ page, product }) => {
    test.setTimeout(300_000);
    const name = `Offered MCP ${randomUUID().slice(0, 8)}`;
    await prepareDesktopPage(page, product);
    const echoServer = await startEchoServer();
    let owned: Awaited<ReturnType<typeof createOwnedSession>> | undefined;
    let serverId: string | undefined;
    let stub: Stub | undefined;

    try {
      const { connectorId, echo, serverId: registered } = await addEchoServer(product, name, echoServer.url);
      serverId = registered;
      const approved = `approved ${randomUUID().slice(0, 8)}`;
      stub = await scriptedModel([[
        { arguments: { action: "propose", capabilityId: "connector.enable", reason: `The task needs a tool of ${name}.`, values: { connectorId } }, tool: "configuration" },
        { arguments: { action: "check", reason: "Use the server the user just enabled for this request.", sourceIds: [serverId] }, tool: "mcp_readiness" },
        { arguments: { input: { text: approved }, sourceId: serverId, toolId: echo.id }, tool: "mcp_recovered_call" },
        { text: `MCP APPROVED: ${approved.toUpperCase()}` },
      ]], undefined, { captureContext: true });
      owned = await createOwnedSession(product, {
        approvalMode: "always_allow",
        model: { apiToken: stub.apiToken, baseUrl: stub.baseUrl, model: stub.model, name: `${name} model` },
        projectName: name,
        sessionTitle: "MCP offered",
      });
      const sessionId = owned.session.id;
      const talk = conversation(page, product, stub);

      await test.step("Ask for the tool of a server the conversation has not selected", async () => {
        await openSession(page, product, owned!.session);
        const created = await talk.start(sessionId, `Use the echo tool of ${name} to uppercase "${approved}".`);
        const card = page.locator(".desktop-configuration .conversation-configuration-card").first();
        await expect(card).toBeVisible({ timeout: 60_000 });
        const shown = (await card.innerText()).replace(/\s+/gu, " ").slice(0, 300);
        const confirm = card.locator("button.primary-button");
        await expect(confirm, `the card should let the user agree, but it reads: ${shown}`).toBeEnabled();
        await confirm.click();
        const enabled = await talk.finish(sessionId, created.id);
        const outcome = outcomeOf(enabled);
        expect(enabled.calls.filter((call) => call.tool === "mcp_recovered_call"), `the Agent called the server's tool once (${outcome})`).toHaveLength(1);
        expect(enabled.last?.step, `the model was asked for its answer (${outcome})`).toBe(3);
        expect(enabled.result).toContain(approved.toUpperCase());
        expect(await product.api(`/api/sessions/${encodeURIComponent(sessionId)}/mcp/invocations`) as Invocation[])
          .toEqual([expect.objectContaining({ mcpToolName: "echo", sourceId: serverId, status: "succeeded" })]);
        await expect(page.locator(".message.assistant").filter({ hasText: `MCP APPROVED: ${approved.toUpperCase()}` }).last()).toBeVisible();
      });
    } finally {
      if (owned) await cleanupOwned(product, owned);
      if (serverId) await product.api(`/api/mcp/servers/${encodeURIComponent(serverId)}`, undefined, "DELETE").catch(() => undefined);
      await stub?.stop();
      echoServer.child.kill();
    }
  });
});
