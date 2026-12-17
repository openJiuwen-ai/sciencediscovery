// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { expect, type Locator, type Page } from "@playwright/test";

import { api, DESKTOP_ORIGIN, openDesktopSession, seedDesktopOrigin, sendMessage, startDesktopEntry, stopDesktopEntry } from "./helpers/desktop-evolve.ts";
import { test } from "./helpers/e2e.ts";
import {
  cleanupJourney,
  createProjectAndSession,
  scriptedModel,
  waitForMcpTool,
  waitForRunTerminal,
  type JourneyFixture,
  type ScriptedModelCall,
} from "./helpers/journeys.ts";

type ServerDetails = { enabled: boolean; id: string; sourceId?: string };
type Invocation = { mcpToolName: string; sourceId: string; status: string };
type Answered = { calls: ScriptedModelCall[]; last: ScriptedModelCall | undefined; result: string; run: { error?: string; status: string } };

/** Open the desktop entry the way a signed-in reader has it: the token and the
 *  dismissed guide are seeded, the language is Chinese, and the window is
 *  1440x900. Call it before the first navigation. */
async function prepareDesktopPage(page: Page): Promise<void> {
  await seedDesktopOrigin(page);
  await page.addInitScript(() => window.localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN"));
  await page.setViewportSize({ width: 1440, height: 900 });
}

/** Open 设置 on a group that lives in the primary rail. The desktop entry is
 *  loaded first when the page is not on it yet: the rail's settings item opens
 *  the dialog, and the group's own rail button then selects the group inside
 *  it. Each wait is bounded, because a locator action has no limit of its own
 *  here and would use up the whole journey. */
async function openDesktopCapability(page: Page, capability: "MCP"): Promise<Locator> {
  if (new URL(page.url()).origin !== DESKTOP_ORIGIN) await page.goto(DESKTOP_ORIGIN);
  const settings = page.locator('.rail-item[data-guide="settings"]');
  await expect(settings).toBeVisible({ timeout: 60_000 });
  await settings.click();
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  await expect(dialog).toBeVisible();
  await page.locator(".rail").getByRole("button", { name: capability, exact: true }).click();
  return dialog;
}

/** Leave 设置 with the keyboard and wait until it is gone. */
async function closeDesktopSettings(page: Page, dialog: Locator): Promise<void> {
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
}

/** The repository's own MCP echo server over Streamable HTTP. Its `echo` tool
 *  answers with the uppercased text it was given. */
async function startEchoServer(): Promise<{ child: ChildProcess; url: string }> {
  const child = spawn(process.execPath, [fileURLToPath(new URL("./fixtures/mcp-echo.mjs", import.meta.url)), "--http", "0"]);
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

test.describe("journey-desktop-mcp-switch.spec", { tag: ["@isolation:global", "@category:e2e", "@os:linux", "@arch:amd64", "@model:mock", "@sandbox:bubblewrap"] }, () => {
  let entry: ChildProcess | undefined;
  test.beforeAll(async () => { entry = await startDesktopEntry(); });
  test.afterAll(async () => { await stopDesktopEntry(entry); });

  /**
   * E2E-META
   * Purpose: The switch on a custom MCP server's card in 设置 › MCP 服务器 decides whether the Agent can use that server's tools, and a server that is connected but not selected for the conversation is offered through a card the user confirms.
   * Steps:
   *   1. Open the card of a connected server: its switch is on, and testing the connection reports 已连接 with the server's two tools.
   *   2. In a conversation that has not selected the server, ask for its tool. The Agent asks to enable the server, the card appears, and confirming it lets the same request call the real tool.
   *   3. Turn the server's switch off. The card reads 已停用 and the server reports itself disabled.
   *   4. Ask for the tool again. The call fails, the server records no invocation, and no card asks to enable anything.
   *   5. Turn the switch back on, open a conversation with 去试试, and ask for the tool. The Agent calls it directly and the answer carries the server's result.
   * Environment: Isolated local stack and data directory at E2E_BASE_URL with whichever agent backend it was started with; desktop Vite entry on 4178; pinned Chromium at 1440x900 in Chinese.
   * Type: mocked
   * LLM: Local deterministic OpenAI-compatible stub that calls the server's tool on request and records the tool results the model receives; no provider API is called.
   * WebSearch: none
   * PaperSources: none
   * MCP: The repository's echo server on loopback over Streamable HTTP; its tool is really invoked.
   * OtherExternal: none; non-local browser requests are blocked.
   * Credentials: E2E_API_TOKEN for the isolated stack; synthetic local model token only.
   * CostSideEffects: Journey-owned MCP server, model, Project, Session and one trial Session removed in finally; no external cost.
   */
  test("desktop: the switch on an MCP server decides whether the Agent can use its tools", { tag: "@mocked" }, async ({ journey, page }) => {
    test.setTimeout(420_000);
    const name = `Switch MCP ${randomUUID().slice(0, 8)}`;
    await prepareDesktopPage(page);
    // The suite leaves locator actions without a limit of their own; a missing
    // control should fail its step, not use up the whole journey.
    page.setDefaultTimeout(30_000);
    page.setDefaultNavigationTimeout(60_000);
    const echoServer = await startEchoServer();
    let fixture: JourneyFixture | undefined;
    let server: ServerDetails | undefined;
    let trialSession: string | undefined;
    let stub: Awaited<ReturnType<typeof scriptedModel>> | undefined;
    journey.scenario({
      goal: "The switch on an MCP server's card decides whether the Agent can use that server's tools.",
      preconditions: ["Isolated local stack", "Local MCP echo server", "Local scripted model", "No external calls"],
    });

    try {
      server = await api<ServerDetails>(page, "/api/mcp/servers", {
        data: { enabled: true, name, timeoutSeconds: 5, transport: "http", url: echoServer.url },
        method: "POST",
      });
      const serverId = server.id;
      const connectorId = server.sourceId ?? server.id;
      let echo = await waitForMcpTool(page, serverId, "echo");
      const mcpTool = `mcp__${serverId}__${echo.id}`;
      const approved = `approved ${randomUUID().slice(0, 8)}`;
      const direct = `direct ${randomUUID().slice(0, 8)}`;
      const off = `off ${randomUUID().slice(0, 8)}`;
      stub = await scriptedModel([
        [
          { arguments: { action: "propose", capabilityId: "connector.enable", reason: `The task needs a tool of ${name}.`, values: { connectorId } }, tool: "configuration" },
          { arguments: { action: "check", reason: "Use the server the user just enabled for this request.", sourceIds: [serverId] }, tool: "mcp_readiness" },
          { arguments: { input: { text: approved }, sourceId: serverId, toolId: echo.id }, tool: "mcp_recovered_call" },
          { text: `MCP APPROVED: ${approved.toUpperCase()}` },
        ],
        [
          { allowUnavailable: true, arguments: { text: off }, tool: mcpTool },
          { text: "MCP OFF: the server is off, so its tool did not run." },
        ],
        [
          { arguments: { query: `select:${mcpTool}` }, tool: "tool_search" },
          { arguments: { text: direct }, tool: mcpTool },
          { text: `MCP ON: ${direct.toUpperCase()}` },
        ],
      ], undefined, { captureContext: true });
      fixture = await createProjectAndSession(page, {
        approvalMode: "always_allow",
        model: { apiToken: stub.apiToken, baseUrl: stub.baseUrl, model: stub.model, name: `${name} model` },
        projectName: name,
        sessionTitle: "MCP switch",
      });

      const serverIsEnabled = async () => (await api<Array<ServerDetails>>(page, "/api/mcp/servers")).find((row) => row.id === serverId)?.enabled;
      const invocations = (sessionId: string) => api<Invocation[]>(page, `/api/sessions/${sessionId}/mcp/invocations`);
      const cardOf = (settings: Locator) => settings.locator(".settings-card").filter({ hasText: name });
      const serviceSwitch = (card: Locator) => card.getByRole("switch", { name: `${name} · 启用服务`, exact: true });
      /** One request from the composer. The turn ends later, once whatever the Agent was waiting for has happened. */
      let turnStart = 0;
      const start = async (sessionId: string, prompt: string) => {
        turnStart = stub!.calls.length;
        return sendMessage(page, sessionId, prompt);
      };
      /** Wait for the started request and read what the model was given. Its last request is the one for the final answer, and that one carries every tool result of the turn. */
      const finish = async (sessionId: string, runId: string): Promise<Answered> => {
        const run = await waitForRunTerminal(page, sessionId, runId, 180_000);
        const calls = stub!.calls.slice(turnStart).filter((call) => call.route === "main");
        const last = calls.at(-1) as ScriptedModelCall | undefined;
        return { calls, last, result: last?.toolResults?.at(-1) ?? "", run };
      };
      const outcomeOf = (answered: Answered) => `run ${answered.run.status}${answered.run.error ? ` (${answered.run.error})` : ""}`;
      const answer = (text: string) => page.locator(".message.assistant").filter({ hasText: text }).last();

      await journey.step("Read the connected server's card", "The server's switch is on. Testing the connection reports 已连接 and lists the two tools the server offers.", async () => {
        const settings = await openDesktopCapability(page, "MCP");
        const card = cardOf(settings);
        await expect(card).toHaveCount(1, { timeout: 30_000 });
        await expect(serviceSwitch(card)).toBeChecked();
        await card.getByRole("button", { name: "测试", exact: true }).click();
        await expect(card).toContainText("已连接", { timeout: 60_000 });
        await expect(card).toContainText("2 个工具");
        await closeDesktopSettings(page, settings);
      });

      await journey.step("Ask for the tool in a conversation that has not selected the server", "The Agent asks to enable the server. Confirming the card lets the same request call the real tool, and the answer carries its result.", async () => {
        await openDesktopSession(page, { ...fixture!, modelOwned: true });
        const sessionId = fixture!.session.id;
        const created = await start(sessionId, `Use the echo tool of ${name} to uppercase "${approved}".`);
        const card = page.locator(".desktop-configuration .conversation-configuration-card").first();
        await expect(card).toBeVisible({ timeout: 60_000 });
        journey.note(`Card offered: ${(await card.innerText()).replace(/\s+/gu, " ").slice(0, 200)}`);
        const confirm = card.locator("button.primary-button");
        await expect(confirm).toBeEnabled();
        await confirm.click();
        const enabled = await finish(sessionId, created.id);
        const outcome = outcomeOf(enabled);
        journey.note(`Result of the call after the card was confirmed: ${enabled.result.slice(0, 300)}`);
        expect(enabled.calls.filter((call) => call.tool === "mcp_recovered_call"), `the Agent called the server's tool once (${outcome})`).toHaveLength(1);
        expect(enabled.last?.step, `the model was asked for its answer (${outcome})`).toBe(3);
        expect(enabled.result).toContain(approved.toUpperCase());
        expect(await invocations(sessionId)).toEqual([expect.objectContaining({ mcpToolName: "echo", sourceId: serverId, status: "succeeded" })]);
        await expect(answer(`MCP APPROVED: ${approved.toUpperCase()}`)).toBeVisible();
      });

      await journey.step("Turn the server's switch off", "The card reads 已停用 and the server reports itself disabled.", async () => {
        const settings = await openDesktopCapability(page, "MCP");
        const card = cardOf(settings);
        await expect(serviceSwitch(card)).toBeEnabled();
        await serviceSwitch(card).click();
        await expect(serviceSwitch(card)).not.toBeChecked();
        await expect(card).toContainText("已停用");
        await expect.poll(serverIsEnabled, { message: "the server should report itself disabled" }).toBe(false);
        await closeDesktopSettings(page, settings);
      });

      await journey.step("Ask for the tool while the server is off", "The call fails: the server records no invocation, no card offers to enable anything, and the answer says the tool did not run.", async () => {
        await openDesktopSession(page, { ...fixture!, modelOwned: true });
        const sessionId = fixture!.session.id;
        const created = await start(sessionId, `Use the echo tool of ${name} to uppercase "${off}".`);
        const refused = await finish(sessionId, created.id);
        const outcome = outcomeOf(refused);
        journey.note(`Result of the call while the server is off: ${refused.result.slice(0, 300)}`);
        expect(refused.calls.filter((call) => call.tool === mcpTool), `the model tried the server's tool once (${outcome})`).toHaveLength(1);
        expect(refused.last?.step, `the model was asked for its answer (${outcome})`).toBe(1);
        expect(refused.result).not.toContain(off.toUpperCase());
        expect(refused.result).toMatch(/unavailable|not available|not enabled|not selected|unknown|not connected|disabled|error|fail/iu);
        expect(await invocations(sessionId)).toHaveLength(1);
        await expect(page.locator(".conversation-configuration-card")).toHaveCount(0);
        await expect(answer("MCP OFF")).toBeVisible();
      });

      await journey.step("Turn the switch back on and call the tool directly", "The card reads 已连接 again. A conversation opened with 去试试 has the server selected, so the Agent calls the tool without asking, and the answer carries its result.", async () => {
        const settings = await openDesktopCapability(page, "MCP");
        const card = cardOf(settings);
        await expect(serviceSwitch(card)).toBeEnabled();
        await serviceSwitch(card).click();
        await expect(serviceSwitch(card)).toBeChecked();
        await card.getByRole("button", { name: "测试", exact: true }).click();
        await expect(card).toContainText("已连接");
        await expect.poll(serverIsEnabled, { message: "the server should report itself enabled again" }).toBe(true);
        // Enabling schedules discovery again; wait for the published catalog rather than assume it.
        echo = await waitForMcpTool(page, serverId, "echo");
        expect(`mcp__${serverId}__${echo.id}`, "the server offers its tool under the same name after it is enabled again").toBe(mcpTool);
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
        const created = await start(trialSession, `Use the echo tool of ${name} to uppercase "${direct}".`);
        const called = await finish(trialSession, created.id);
        const outcome = outcomeOf(called);
        journey.note(`Result of the direct call: ${called.result.slice(0, 300)}`);
        expect(called.calls.filter((call) => call.tool === mcpTool), `the Agent called the server's tool once (${outcome})`).toHaveLength(1);
        expect(called.last?.step, `the model was asked for its answer (${outcome})`).toBe(2);
        expect(called.result).toContain(direct.toUpperCase());
        expect(await invocations(trialSession)).toEqual([expect.objectContaining({ mcpToolName: "echo", sourceId: serverId, status: "succeeded" })]);
        await expect(answer(`MCP ON: ${direct.toUpperCase()}`)).toBeVisible();
      });
    } finally {
      if (trialSession) await api(page, `/api/sessions/${encodeURIComponent(trialSession)}`, { data: { confirmationId: trialSession }, method: "DELETE" }).catch(() => undefined);
      if (fixture) await cleanupJourney(page, fixture);
      if (server) await api(page, `/api/mcp/servers/${encodeURIComponent(server.id)}`, { method: "DELETE" }).catch(() => undefined);
      await stub?.stop();
      echoServer.child.kill();
    }
  });
});
