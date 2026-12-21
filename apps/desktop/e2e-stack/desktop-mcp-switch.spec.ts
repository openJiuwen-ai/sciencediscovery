// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { expect, type Locator, type Page } from "@playwright/test";

import { api, DESKTOP_ORIGIN, openDesktopSession, seedDesktopOrigin, sendMessage, startDesktopEntry, stopDesktopEntry } from "../../../test/helpers/desktop-evolve.ts";
import { test } from "./benchmark-support.ts";
import {
  cleanupJourney,
  createProjectAndSession,
  scriptedModel,
  waitForMcpTool,
  waitForRunTerminal,
  type JourneyFixture,
  type ScriptedModelCall,
} from "../../../test/helpers/journeys.ts";

type ServerDetails = { enabled: boolean; id: string; sourceId?: string };
type Invocation = { mcpToolName: string; sourceId: string; status: string };
type Stub = Awaited<ReturnType<typeof scriptedModel>>;
type Answered = { calls: ScriptedModelCall[]; last: ScriptedModelCall | undefined; result: string; run: { error?: string; status: string } };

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

/** Open the desktop entry the way a signed-in reader has it: the token and the
 *  dismissed guide are seeded, the language is Chinese, and the window is
 *  1440x900. Call it before the first navigation. */
async function prepareDesktopPage(page: Page): Promise<void> {
  await seedDesktopOrigin(page);
  await page.addInitScript(() => window.localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN"));
  await page.setViewportSize({ width: 1440, height: 900 });
  // The suite leaves locator actions without a limit of its own; a missing
  // control should fail its step, not use up the whole journey.
  page.setDefaultTimeout(30_000);
  page.setDefaultNavigationTimeout(60_000);
}

/** Open 设置 on the MCP group, which lives in the primary rail. The desktop
 *  entry is loaded first when the page is not on it yet: the rail's settings
 *  item opens the dialog, and the group's own rail button then selects the
 *  group inside it. */
async function openMcpSettings(page: Page): Promise<Locator> {
  if (new URL(page.url()).origin !== DESKTOP_ORIGIN) await page.goto(DESKTOP_ORIGIN);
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

/** The conversation side of both journeys. A request is started, whatever the
 *  Agent needs from the user happens, and the request is then waited for. The
 *  model's last request is the one for its final answer, and that one carries
 *  every tool result of the turn. */
function conversation(page: Page, stub: Stub) {
  let turnStart = 0;
  return {
    async start(sessionId: string, prompt: string): Promise<{ id: string }> {
      turnStart = stub.calls.length;
      return sendMessage(page, sessionId, prompt);
    },
    async finish(sessionId: string, runId: string): Promise<Answered> {
      const run = await waitForRunTerminal(page, sessionId, runId, 180_000);
      const calls = stub.calls.slice(turnStart).filter((call) => call.route === "main");
      const last = calls.at(-1) as ScriptedModelCall | undefined;
      return { calls, last, result: last?.toolResults?.at(-1) ?? "", run };
    },
  };
}

const outcomeOf = (answered: Answered) => `run ${answered.run.status}${answered.run.error ? ` (${answered.run.error})` : ""}`;

/** Register one connected custom server that points at the echo fixture, and wait until its tools are published. */
async function addEchoServer(page: Page, name: string, url: string) {
  const server = await api<ServerDetails>(page, "/api/mcp/servers", {
    data: { enabled: true, name, timeoutSeconds: 5, transport: "http", url },
    method: "POST",
  });
  const echo = await waitForMcpTool(page, server.id, "echo");
  return { connectorId: server.sourceId ?? server.id, echo, serverId: server.id };
}

test.describe("journey-desktop-mcp-switch.spec", { tag: ["@isolation:global", "@category:e2e", "@os:linux", "@arch:amd64", "@model:mock", "@sandbox:bubblewrap"] }, () => {
  let entry: ChildProcess | undefined;
  test.beforeAll(async () => { entry = await startDesktopEntry(); });
  test.afterAll(async () => { await stopDesktopEntry(entry); });

  /**
   * E2E-META
   * Purpose: The switch on a custom MCP server's card in 设置 › MCP 服务器 decides whether the Agent can use that server's tools in a conversation that has selected the server.
   * Steps:
   *   1. Test the connection of a server whose switch is on: the card reads 已连接. Open a conversation with 去试试, which selects the server, and ask for its tool. The Agent calls it directly and the answer carries the server's result.
   *   2. Turn the server's switch off. The card reads 已停用 and the server reports itself disabled.
   *   3. Ask for the tool again in the same conversation. The Agent is no longer offered the tool and the call fails: the model is told that the server is switched off, the server records no new invocation, and no card offers to enable anything.
   *   4. Turn the switch back on, test the connection again, and ask once more. The Agent calls the tool and the answer carries the server's result.
   * Environment: Isolated local stack and data directory at E2E_BASE_URL with whichever agent backend it was started with; desktop Vite entry on 4178; pinned Chromium at 1440x900 in Chinese.
   * Type: mocked
   * LLM: Local deterministic OpenAI-compatible stub that calls the server's tool on request and records the tool results the model receives; no provider API is called.
   * WebSearch: none
   * PaperSources: none
   * MCP: The repository's echo server on loopback over Streamable HTTP; its tool is really invoked.
   * OtherExternal: none; non-local browser requests are blocked.
   * Credentials: E2E_API_TOKEN for the isolated stack; synthetic local model token only.
   * CostSideEffects: Journey-owned MCP server, model, Project and one trial Session removed in finally; no external cost.
   */
  test("desktop: the switch on an MCP server decides whether the Agent can use its tools", { tag: "@mocked" }, async ({ journey, page }) => {
    test.setTimeout(360_000);
    const name = `Switch MCP ${randomUUID().slice(0, 8)}`;
    await prepareDesktopPage(page);
    const echoServer = await startEchoServer();
    let fixture: JourneyFixture | undefined;
    let serverId: string | undefined;
    let trialSession: string | undefined;
    let stub: Stub | undefined;
    journey.scenario({
      goal: "The switch on an MCP server's card decides whether the Agent can use that server's tools.",
      preconditions: ["Isolated local stack", "Local MCP echo server", "Local scripted model", "No external calls"],
    });

    try {
      const { echo, serverId: registered } = await addEchoServer(page, name, echoServer.url);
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
      fixture = await createProjectAndSession(page, {
        approvalMode: "always_allow",
        model: { apiToken: stub.apiToken, baseUrl: stub.baseUrl, model: stub.model, name: `${name} model` },
        projectName: name,
        sessionTitle: "MCP switch",
      });
      const serverIsEnabled = async () => (await api<Array<ServerDetails>>(page, "/api/mcp/servers")).find((row) => row.id === registered)?.enabled;
      const invocations = (sessionId: string) => api<Invocation[]>(page, `/api/sessions/${sessionId}/mcp/invocations`);
      const cardOf = (settings: Locator) => settings.locator(".settings-card").filter({ hasText: name });
      const serviceSwitch = (card: Locator) => card.getByRole("switch", { name: `${name} · 启用服务`, exact: true });
      const talk = conversation(page, stub);
      const answer = (text: string) => page.locator(".message.assistant").filter({ hasText: text }).last();
      /** Ask for the tool and check that the server really answered: the Agent is offered the tool, the model is given the uppercased text and says so, and the server records one more call. */
      const callSucceeds = async (text: string, finalStep: number) => {
        const before = (await invocations(trialSession!)).length;
        const created = await talk.start(trialSession!, `Use the echo tool of ${name} to uppercase "${text}".`);
        const called = await talk.finish(trialSession!, created.id);
        const outcome = outcomeOf(called);
        journey.note(`Result of the call: ${called.result.slice(0, 300)}`);
        expect(called.calls.some((call) => call.offeredTools?.includes(mcpTool)), `the Agent was offered the server's tool (${outcome})`).toBe(true);
        expect(called.calls.filter((call) => call.tool === mcpTool), `the Agent called the server's tool once (${outcome})`).toHaveLength(1);
        expect(called.last?.step, `the model was asked for its answer (${outcome})`).toBe(finalStep);
        expect(called.result).toContain(text.toUpperCase());
        const after = await invocations(trialSession!);
        expect(after, "the server recorded one more invocation").toHaveLength(before + 1);
        expect(after.slice(before)).toEqual([expect.objectContaining({ mcpToolName: "echo", sourceId: registered, status: "succeeded" })]);
      };
      const turn = async (on: boolean) => {
        const settings = await openMcpSettings(page);
        const card = cardOf(settings);
        await expect(card).toHaveCount(1, { timeout: 30_000 });
        const service = serviceSwitch(card);
        await expect(service).toBeEnabled();
        // The switch follows the saved server, so it turns over once the request has been answered, not on the click itself.
        if ((await service.isChecked()) !== on) await service.click();
        await expect(service).toBeChecked({ checked: on });
        // Testing the connection is how the card comes to report it.
        if (on) await card.getByRole("button", { name: "测试", exact: true }).click();
        await expect(card).toContainText(on ? "已连接" : "已停用", { timeout: 60_000 });
        await expect.poll(serverIsEnabled, { message: `the server should report itself ${on ? "enabled" : "disabled"}` }).toBe(on);
        // Enabling schedules discovery again; wait for the published catalog rather than assume it.
        if (on) expect(`mcp__${registered}__${(await waitForMcpTool(page, registered, "echo")).id}`, "the server offers its tool under the same name after it is enabled again").toBe(mcpTool);
        return { card, settings };
      };

      await journey.step("Call the tool in a conversation that has selected the server", "The card reads 已连接 once its connection is tested. A conversation opened with 去试试 has the server selected, so the Agent calls the tool without asking, and the answer carries its result.", async () => {
        await openDesktopSession(page, { ...fixture!, modelOwned: true });
        const { card, settings } = await turn(true);
        await card.getByRole("button", { name: `${name}的更多操作`, exact: true }).click();
        const createdSession = page.waitForResponse((response) => response.request().method() === "POST"
          && /\/api\/projects\/[^/]+\/sessions$/.test(new URL(response.url()).pathname));
        await card.getByRole("menuitem", { name: "去试试", exact: true }).click();
        const trial = await (await createdSession).json() as { id: string; projectId: string };
        trialSession = trial.id;
        const title = `${name} trial`;
        // Only this owned trial conversation is allowed to call the local server without a permission card.
        await api(page, `/api/sessions/${trialSession}`, { data: { approvalMode: "always_allow" }, method: "PATCH" });
        await api(page, `/api/sessions/${trialSession}`, { data: { title }, method: "PATCH" });
        // 去试试 closes 设置 on its own; the trial conversation is then opened like any other.
        await expect(settings).toHaveCount(0);
        await openDesktopSession(page, {
          ...fixture!, modelOwned: true,
          session: { ...fixture!.session, id: trialSession, projectId: trial.projectId, title },
        });
        await callSucceeds(first, 2);
        await expect(answer(`MCP ON: ${first.toUpperCase()}`)).toBeVisible();
      });

      await journey.step("Turn the server's switch off", "The card reads 已停用 and the server reports itself disabled.", async () => {
        const { settings } = await turn(false);
        await closeDesktopSettings(page, settings);
      });

      await journey.step("Ask for the tool while the server is off", "The conversation still selects the server, but the Agent is no longer offered its tool and the call fails: the model is told that the server is switched off in settings, the server records no new invocation, no card offers to enable anything, and the answer says the tool did not run.", async () => {
        await openDesktopSession(page, {
          ...fixture!, modelOwned: true,
          session: { ...fixture!.session, id: trialSession!, title: `${name} trial` },
        });
        const created = await talk.start(trialSession!, `Use the echo tool of ${name} to uppercase "${off}".`);
        const refused = await talk.finish(trialSession!, created.id);
        const outcome = outcomeOf(refused);
        journey.note(`Result of the call while the server is off: ${refused.result.slice(0, 300)}`);
        expect(refused.run.status, `the Agent's turn still ends (${outcome})`).toBe("completed");
        // A tool the model was never offered cannot run: nothing reaches the server and nothing is left for the user to approve.
        expect(refused.calls.some((call) => call.offeredTools?.includes(mcpTool)), `the Agent is no longer offered the server's tool (${outcome})`).toBe(false);
        expect(refused.calls.filter((call) => call.tool === mcpTool), `the model tried the server's tool once (${outcome})`).toHaveLength(1);
        expect(refused.last?.step, `the model was asked for its answer (${outcome})`).toBe(1);
        expect(refused.result).not.toContain(off.toUpperCase());
        // The model is told why, so it can pass the reason on instead of reporting an unknown tool.
        expect(refused.result).toMatch(/MCP_SERVER_DISABLED/u);
        expect(refused.result).toContain(name);
        expect(refused.result).toMatch(/switched off/iu);
        expect(await invocations(trialSession!), "the server recorded no further invocation").toHaveLength(1);
        await expect(page.locator(".conversation-configuration-card")).toHaveCount(0);
        await expect(answer("MCP OFF")).toBeVisible();
      });

      await journey.step("Turn the switch back on and call the tool again", "The card reads 已连接 again, and the Agent's call reaches the server once more.", async () => {
        const { settings } = await turn(true);
        await closeDesktopSettings(page, settings);
        await openDesktopSession(page, {
          ...fixture!, modelOwned: true,
          session: { ...fixture!.session, id: trialSession!, title: `${name} trial` },
        });
        await callSucceeds(again, 2);
        await expect(answer(`MCP ON AGAIN: ${again.toUpperCase()}`)).toBeVisible();
      });
    } finally {
      if (trialSession) await api(page, `/api/sessions/${encodeURIComponent(trialSession)}`, { data: { confirmationId: trialSession }, method: "DELETE" }).catch(() => undefined);
      if (fixture) await cleanupJourney(page, fixture);
      if (serverId) await api(page, `/api/mcp/servers/${encodeURIComponent(serverId)}`, { method: "DELETE" }).catch(() => undefined);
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
   * Environment: Isolated local stack and data directory at E2E_BASE_URL with whichever agent backend it was started with; desktop Vite entry on 4178; pinned Chromium at 1440x900 in Chinese.
   * Type: mocked
   * LLM: Local deterministic OpenAI-compatible stub that proposes enabling the server and then calls its tool; no provider API is called.
   * WebSearch: none
   * PaperSources: none
   * MCP: The repository's echo server on loopback over Streamable HTTP; its tool is really invoked.
   * OtherExternal: none; non-local browser requests are blocked.
   * Credentials: E2E_API_TOKEN for the isolated stack; synthetic local model token only.
   * CostSideEffects: Journey-owned MCP server, model, Project and Session removed in finally; no external cost.
   */
  test("desktop: a connected MCP server the conversation has not selected is offered through a card", { tag: "@mocked" }, async ({ journey, page }) => {
    test.setTimeout(300_000);
    const name = `Offered MCP ${randomUUID().slice(0, 8)}`;
    await prepareDesktopPage(page);
    const echoServer = await startEchoServer();
    let fixture: JourneyFixture | undefined;
    let serverId: string | undefined;
    let stub: Stub | undefined;
    journey.scenario({
      goal: "Confirming the card that offers a connected MCP server lets the waiting request use that server.",
      preconditions: ["Isolated local stack", "Local MCP echo server", "Local scripted model", "No external calls"],
    });

    try {
      const { connectorId, echo, serverId: registered } = await addEchoServer(page, name, echoServer.url);
      serverId = registered;
      const approved = `approved ${randomUUID().slice(0, 8)}`;
      stub = await scriptedModel([[
        { arguments: { action: "propose", capabilityId: "connector.enable", reason: `The task needs a tool of ${name}.`, values: { connectorId } }, tool: "configuration" },
        { arguments: { action: "check", reason: "Use the server the user just enabled for this request.", sourceIds: [serverId] }, tool: "mcp_readiness" },
        { arguments: { input: { text: approved }, sourceId: serverId, toolId: echo.id }, tool: "mcp_recovered_call" },
        { text: `MCP APPROVED: ${approved.toUpperCase()}` },
      ]], undefined, { captureContext: true });
      fixture = await createProjectAndSession(page, {
        approvalMode: "always_allow",
        model: { apiToken: stub.apiToken, baseUrl: stub.baseUrl, model: stub.model, name: `${name} model` },
        projectName: name,
        sessionTitle: "MCP offered",
      });
      const sessionId = fixture.session.id;
      const talk = conversation(page, stub);

      await journey.step("Ask for the tool of a server the conversation has not selected", "The Agent asks to enable the server, and the conversation shows a card with 确认 and 取消 that offers it.", async () => {
        await openDesktopSession(page, { ...fixture!, modelOwned: true });
        const created = await talk.start(sessionId, `Use the echo tool of ${name} to uppercase "${approved}".`);
        const card = page.locator(".desktop-configuration .conversation-configuration-card").first();
        await expect(card).toBeVisible({ timeout: 60_000 });
        const shown = (await card.innerText()).replace(/\s+/gu, " ").slice(0, 300);
        journey.note(`Card offered: ${shown}`);
        const confirm = card.locator("button.primary-button");
        // A Desktop installation has no other interface to answer the request in, so the card itself has to offer a way to agree.
        await expect(confirm, `the card should let the user agree, but it reads: ${shown}`).toBeEnabled();
        await confirm.click();
        const enabled = await talk.finish(sessionId, created.id);
        const outcome = outcomeOf(enabled);
        journey.note(`Result of the call after the card was confirmed: ${enabled.result.slice(0, 300)}`);
        expect(enabled.calls.filter((call) => call.tool === "mcp_recovered_call"), `the Agent called the server's tool once (${outcome})`).toHaveLength(1);
        expect(enabled.last?.step, `the model was asked for its answer (${outcome})`).toBe(3);
        expect(enabled.result).toContain(approved.toUpperCase());
        expect(await api<Invocation[]>(page, `/api/sessions/${sessionId}/mcp/invocations`)).toEqual([expect.objectContaining({ mcpToolName: "echo", sourceId: serverId, status: "succeeded" })]);
        await expect(page.locator(".message.assistant").filter({ hasText: `MCP APPROVED: ${approved.toUpperCase()}` }).last()).toBeVisible();
      });
    } finally {
      if (fixture) await cleanupJourney(page, fixture);
      if (serverId) await api(page, `/api/mcp/servers/${encodeURIComponent(serverId)}`, { method: "DELETE" }).catch(() => undefined);
      await stub?.stop();
      echoServer.child.kill();
    }
  });
});
