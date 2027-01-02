// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { expect, test as base } from "@playwright/test";
import { createJourneyReporter, type JourneyReporter } from "../../../test/helpers/journey-report.ts";
import { CREATED_AT, installMockApi, makeSession, TOKEN, TOKEN_STORAGE_KEY, type ReplayRecord } from "./fixtures.js";

const test = base.extend<{ journey: JourneyReporter }>({
  journey: async ({ page }, use, info) => {
    const reporter = createJourneyReporter(page, info);
    try { await use(reporter); } finally { await reporter.finalize(); }
  },
});

/**
 * E2E-META
 * Purpose: Find, enable and try an MCP source without changing hidden services or sending a message.
 * Steps:
 *   1. Filter the catalog by ownership and search.
 *   2. Retry a partially failed filtered bulk enable operation.
 *   3. Check persisted enablement in the centered edit form and card.
 *   4. Try the enabled source in a fresh conversation without sending.
 * Environment: isolated desktop Vite entry and stateful local API fixture.
 * Type: mocked
 * LLM: none
 * WebSearch: none
 * PaperSources: none
 * MCP: in-memory configuration only
 * OtherExternal: none
 * Credentials: fixture token only
 * CostSideEffects: isolated browser records only
 */
test("MCP 服务器 catalog filters, partial bulk retry, linked enablement and Try it", { tag: "@mocked" }, async ({ page, journey }) => {
  test.setTimeout(90_000);
  const record = (id: string, name: string, enabled = false) => ({ id, sourceId: id, name, enabled, description: "Local research helper",
    transport: "stdio", command: "node", args: ["/srv/my MCP/echo.mjs", "", "--quiet"], cwd: "", env: { TOKEN: null },
    headers: {}, authMode: "headers", timeoutSeconds: 60, url: "", status: "disabled", tools: [] });
  const mock = await installMockApi(page, { mcpServers: [record("custom-a", "Echo Alpha"), record("custom-b", "Echo Beta"), record("custom-hidden", "Hidden service")],
    mcpSources: [{ manifest: { id: "builtin-search", displayName: "Official Search", description: "Built in research", tools: {} }, status: { status: "ready" } }],
    overrides: { enabledConnectorIds: ["unlisted"], plugins: { preserved: { enabled: false } } } });
  await page.addInitScript(([key, token]) => { localStorage.setItem(key, token); localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN"); }, [TOKEN_STORAGE_KEY, TOKEN]);
  await page.goto("/");
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await page.locator(".rail").getByRole("button", { name: "MCP", exact: true }).click();
  const cards = settings.locator(".mcp-server-card");
  const alpha = cards.filter({ hasText: "Echo Alpha" });
  journey.scenario({ goal: "Enable matching custom sources and try one safely", preconditions: ["Three disabled custom servers and one ready built-in source"] });
  await journey.step("Find sources by category and search", "Counts reflect the catalog; built-in actions are read-only and disabled custom sources cannot be tried.", async () => {
    await expect(cards).toHaveCount(4);
    await settings.getByRole("tab", { name: "官方MCP" }).click();
    await expect(cards).toHaveCount(1);
    await cards.getByRole("button", { name: "Official Search的更多操作" }).click();
    await expect(cards.getByRole("menuitem")).toHaveCount(1);
    await expect(cards.getByRole("menuitem", { name: "去试试" })).toBeEnabled();
    await page.keyboard.press("Escape");
    await settings.getByRole("tab", { name: "我的MCP" }).click();
    await expect(cards).toHaveCount(3);
    await settings.getByRole("searchbox", { name: "搜索MCP" }).fill("ECHO");
    await expect(cards).toHaveCount(2);
    await alpha.getByRole("button", { name: "Echo Alpha的更多操作" }).click();
    await expect(alpha.getByRole("menuitem", { name: "去试试" })).toBeDisabled();
    await page.keyboard.press("Escape");
  });
  await journey.step("Retry a partial filtered bulk operation", "The successful server is not written twice, hidden servers and global defaults remain untouched, and secrets/arguments survive.", async () => {
    await page.route("**/api/mcp/servers/custom-b", (route) => route.fulfill({ status: 503, json: { error: "temporary refusal" } }), { times: 1 });
    await settings.getByRole("button", { name: "一键启用" }).click();
    await expect(settings.getByRole("alert")).toContainText("Echo Beta");
    await expect(alpha.getByRole("switch")).toBeChecked();
    await expect(cards.filter({ hasText: "Echo Beta" }).getByRole("switch")).not.toBeChecked();
    await settings.getByRole("button", { name: "一键启用" }).click();
    await expect(cards.filter({ hasText: "Echo Beta" }).getByRole("switch")).toBeChecked();
    expect(mock.calls.filter((call) => call.method === "PUT" && call.path === "/api/mcp/servers/custom-a")).toHaveLength(1);
    expect(mock.state.mcpServers.find((server) => server.id === "custom-hidden")?.enabled).toBe(false);
    expect(mock.state.mcpServers.find((server) => server.id === "custom-a")).toMatchObject({ args: ["/srv/my MCP/echo.mjs", "", "--quiet"], env: { TOKEN: null } });
    expect(mock.calls.filter((call) => call.method === "PUT" && call.path === "/api/settings")).toHaveLength(0);
    expect(mock.state.overrides.enabledConnectorIds).toEqual(["unlisted"]);
  });
  await journey.step("Edit the same persisted service switch", "Both the centered form and card show the saved enablement and a cancelled edit leaves it unchanged.", async () => {
    await alpha.getByRole("button", { name: "Echo Alpha的更多操作" }).click();
    await alpha.getByRole("menuitem", { name: "编辑", exact: true }).click();
    const form = page.getByRole("dialog", { name: "编辑服务器", exact: true });
    await expect(form.getByRole("switch", { name: "启用服务", exact: true })).toBeChecked();
    const box = await form.boundingBox();
    const viewport = page.viewportSize()!;
    expect(Math.abs(box!.x + box!.width / 2 - viewport.width / 2)).toBeLessThan(2);
    await form.getByRole("switch", { name: "启用服务", exact: true }).uncheck();
    await form.getByRole("button", { name: "取消", exact: true }).click();
    await expect(alpha.getByRole("switch")).toBeChecked();
    await alpha.getByRole("switch").click();
    await expect(alpha.getByRole("switch")).not.toBeChecked();
    await alpha.getByRole("switch").click();
    await expect(alpha.getByRole("switch")).toBeChecked();
  });
  await journey.step("Try the selected source", "A new conversation explicitly selects this source, opens without sending, and leaves global defaults unchanged.", async () => {
    const before = mock.state.sessions.length;
    await alpha.getByRole("button", { name: "Echo Alpha的更多操作" }).click();
    await alpha.getByRole("menuitem", { name: "去试试" }).click();
    await expect(settings).toBeHidden();
    expect(mock.state.sessions).toHaveLength(before + 1);
    const creation = mock.calls.findLast((call) => call.method === "POST" && /\/projects\/[^/]+\/sessions$/.test(call.path));
    expect(JSON.parse(creation!.body!)).toMatchObject({ settingsOverrides: { enabledConnectorIds: ["custom-a"] } });
    expect(mock.calls.filter((call) => call.method === "POST" && /\/(runs|messages)$/.test(call.path))).toHaveLength(0);
    expect(mock.state.overrides.enabledConnectorIds).toEqual(["unlisted"]);
  });
});

/**
 * E2E-META
 * Purpose: A called MCP tool that fails with a typed diagnostic records its failure in the
 *   conversation, and the retry that follows recovers without the failed attempt's write
 *   showing up again — the discovery entry and the Agent entry agree on count and status.
 * Steps:
 *   1. Read the enabled Echo source's discovered tool in 设置 › MCP 服务器.
 *   2. Send a turn that calls it successfully and read the recorded result.
 *   3. Send the turn whose call fails with the transport's typed error; read it verbatim.
 *   4. Retry; read the recovered record and require one success per write.
 *   5. Reload and read the same three records back.
 * Environment: isolated desktop Vite entry and stateful local API fixture.
 * Type: mocked
 * LLM: none; the turns are deterministic fixture streams.
 * WebSearch: none
 * PaperSources: none
 * MCP: in-memory configuration and recorded invocation results only; no server is contacted.
 * OtherExternal: none
 * Credentials: fixture token only
 * CostSideEffects: isolated browser records only
 */
test("an MCP tool's failure is recorded and its retry recovers without a second write", { tag: "@mocked" }, async ({ page, journey }) => {
  test.setTimeout(120_000);
  const session = makeSession({ title: "MCP 调用重试" });
  const runs: ReplayRecord[] = [];
  const servers = [{
    args: ["/srv/echo.mjs"], authMode: "none", command: "node", cwd: "", description: "本地回声", enabled: true,
    env: {}, headers: {}, id: "custom-echo", name: "Echo 工具", sourceId: "custom-echo", status: "ready",
    timeoutSeconds: 60, tools: [{ description: "Echo a message", id: "echo", name: "echo" }], transport: "stdio", url: "",
  }];
  const mock = await installMockApi(page, {
    mcpServers: servers,
    runsBySession: { [session.id]: runs },
    sessions: [session],
  });
  await page.addInitScript(([key, token]) => {
    localStorage.setItem(key, token);
    localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN");
  }, [TOKEN_STORAGE_KEY, TOKEN]);

  // A tool result is the service's record of one call: the successful ones name the
  // write they committed, and the refused one names why nothing was dispatched.
  const timeoutOutput = "MCP tool error: transport_closed — the server closed the connection before the call completed. No write was committed.";
  const turns = [
    { output: "工具：echo\n结果：ECHO_OK\n写入记录：record-1", status: "completed" as const },
    { output: timeoutOutput, status: "failed" as const },
    { output: "工具：echo\n结果：ECHO_OK\n写入记录：record-2", status: "completed" as const },
  ];
  const prompts: string[] = [];
  await page.route(`**/api/sessions/${session.id}/configuration-requests`, route => route.fulfill({ json: { items: [] } }));
  await page.route(`**/api/sessions/${session.id}/idea-tree/research`, route => route.fulfill({ json: { items: [] } }));
  await page.route(`**/api/sessions/${session.id}/messages`, async route => {
    const { content } = route.request().postDataJSON() as { content: string };
    const index = prompts.length;
    const step = turns[Math.min(index, turns.length - 1)]!;
    prompts.push(content);
    const user = { content, createdAt: CREATED_AT, id: `user-${index + 1}`, role: "user" };
    const answer = { content: step.status === "failed" ? "这次调用失败了，我按错误重试。" : "已完成。", createdAt: CREATED_AT, id: `answer-${index + 1}`, role: "assistant" };
    const run = {
      assistantMessageId: answer.id, createdAt: CREATED_AT, finishedAt: CREATED_AT, id: `run-${index + 1}`,
      prompt: content, queueOrder: index + 1, sessionId: session.id, status: "completed", userMessageId: user.id,
    };
    const events = [
      { run: { ...run, status: "running" }, type: "run.queued" },
      { model: { name: "Local mock" }, runId: run.id, settings: {}, type: "run.started" },
      { responseId: `response-${index + 1}`, turn: 1, type: "assistant.response.started" },
      { trace: { id: `call-${index + 1}`, input: JSON.stringify({ text: "alpha" }), name: "mcp__custom-echo__echo", output: step.output, status: step.status }, type: "tool.completed" },
      { delta: answer.content, responseId: `response-${index + 1}`, turn: 1, type: "assistant.delta" },
      { files: [], message: answer, type: "run.completed" },
      { run, status: "completed", type: "run.status" },
    ];
    const stored = mock.state.sessions[0];
    if (!stored) throw new Error("Mock Session is missing");
    stored.messages = [...(stored.messages ?? []), user, answer];
    runs.push({ run, events });
    await route.fulfill({
      body: events.map((event, id) => `id: ${id + 1}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
      contentType: "text/event-stream", status: 200,
    });
  });

  const openSession = async () => {
    await page.goto("/");
    await page.locator(".side-session-name", { hasText: session.title }).click();
    await expect(page.locator("#composer-textarea")).toBeEnabled();
  };
  const send = async (text: string) => {
    await page.locator("#composer-textarea").fill(text);
    await page.getByRole("button", { name: "发送", exact: true }).click();
  };
  // A settled run folds its tool calls into one line, so the records are readable
  // once each fold is open.
  const openFolds = async () => {
    const folds = page.locator("details.run-fold");
    const count = await folds.count();
    for (let index = 0; index < count; index += 1) {
      const summary = folds.nth(index).locator("> summary");
      const open = await folds.nth(index).evaluate(element => (element as HTMLDetailsElement).open);
      if (!open) await summary.click();
    }
  };

  journey.scenario({
    goal: "一次成功的 MCP 工具调用、一次类型化失败和它的重试都进入会话，写入只记一次。",
    preconditions: ["Desktop 页面及独立内存 API", "一个启用的 Echo 源，其工具已发现", "三次确定性运行记录"],
  });

  await journey.step("读取已发现工具的调用入口", "启用源在设置里报告已连接并发现了它的工具，说明它已有可调用的记录。", async () => {
    await page.goto("/");
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "设置", exact: true });
    await page.locator(".rail").getByRole("button", { name: "MCP", exact: true }).click();
    const card = settings.locator(".mcp-server-card").filter({ hasText: "Echo 工具" });
    await expect(card).toBeVisible();
    await expect(card.getByRole("switch")).toBeChecked();
    await expect(card).toContainText("1 个工具");
    await page.keyboard.press("Escape");
    await expect(settings).toBeHidden();
  });

  await journey.step("成功调用留下结果", "会话里出现一条成功的工具记录，结果里带着它写入的记录号。", async () => {
    await openSession();
    await send("用 echo 工具记录 alpha");
    const folds = page.locator("details.run-fold");
    await expect(folds).toHaveCount(1);
    await openFolds();
    const cards = page.locator(".tool-card");
    await expect(cards).toHaveCount(1);
    await expect(cards.first()).toHaveClass(/is-completed/);
    await expect(cards.first().locator(".tool-io-code").last()).toContainText("写入记录：record-1");
  });

  await journey.step("类型化失败按原文记录", "第二次调用失败，记录是失败状态并原样显示传输层的类型化错误，且明说没有写入。", async () => {
    await send("再试一次");
    await expect(page.locator("details.run-fold")).toHaveCount(2);
    await openFolds();
    const cards = page.locator(".tool-card");
    await expect(cards).toHaveCount(2);
    const failed = page.locator(".tool-card.is-failed");
    await expect(failed).toHaveCount(1);
    await expect(failed.locator(".tool-io-code").last()).toContainText(timeoutOutput);
    await expect(failed.locator(".tool-io-code").last()).toContainText("No write was committed");
  });

  await journey.step("重试恢复且写入不重复", "第三次调用成功；三条记录里只有两条成功、一条失败，写入记录各只出现一次。", async () => {
    await send("重试");
    await expect(page.locator("details.run-fold")).toHaveCount(3);
    await openFolds();
    await expect(page.locator(".tool-card")).toHaveCount(3);
    await expect(page.locator(".tool-card.is-completed")).toHaveCount(2);
    await expect(page.locator(".tool-card.is-failed")).toHaveCount(1);
    await expect(page.getByText("写入记录：record-1", { exact: false })).toHaveCount(1);
    await expect(page.getByText("写入记录：record-2", { exact: false })).toHaveCount(1);
    // Three sends, three records: the failed attempt contributed no write, and the
    // retry did not repeat the success before it.
    expect(prompts).toHaveLength(3);
  });

  await journey.step("重新打开会话记录仍在", "刷新后三条记录与状态不变，失败那条的诊断仍在。", async () => {
    await page.reload();
    await page.locator(".side-session-name", { hasText: session.title }).click();
    await expect(page.locator("#composer-textarea")).toBeEnabled();
    await expect(page.locator("details.run-fold")).toHaveCount(3);
    await openFolds();
    await expect(page.locator(".tool-card")).toHaveCount(3);
    await expect(page.locator(".tool-card.is-failed").locator(".tool-io-code").last()).toContainText("No write was committed");
  });
});
