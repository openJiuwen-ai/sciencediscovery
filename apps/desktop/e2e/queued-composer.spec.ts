/**
 * E2E-META
 * Purpose: Prove the Desktop composer accepts a follow-up while a run is active, queues it through POST /runs, and withdraws it only from its own row.
 * Steps:
 *   1. Hold the first send's event stream open so the run stays active.
 *   2. Type a follow-up into the composer while the run is going and read the queue control.
 *   3. Submit it, read the queued row and the recorded POST /runs, then withdraw it with the row's ✕.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; model behavior is deterministic fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: deterministic fixture responses only where the journey requires them.
 * OtherExternal: none
 * Credentials: none
 * CostSideEffects: none
 */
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

/**
 * #1549: the composer used to be locked for the whole run, so a follow-up could
 * not be queued. The mock's normal answer arrives at once, which would end the
 * run before a second message could be written; this spec holds that response
 * open until the queued interaction is done.
 */
import { expect, test } from "@playwright/test";

import { TOKEN, TOKEN_STORAGE_KEY, installMockApi, makeSession } from "./fixtures.js";

const SSE = (events: readonly unknown[]) => events
  .map((event, index) => `id: ${index + 1}\ndata: ${JSON.stringify(event)}\n\n`)
  .join("");

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

test("a follow-up typed during a run queues behind it and withdraws from its own row", async ({ page }) => {
  const mock = await installMockApi(page, { sessions: [makeSession()] });

  // Hold the first send's stream so the run is still active when the second
  // message is written — the state the reported bug locked the composer in.
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  // Counted here rather than through the fixture: the held route is the one
  // that answers this path, so the shared call log never sees it.
  let messagePosts = 0;
  await page.route("**/api/sessions/*/messages", async (route) => {
    messagePosts += 1;
    await held;
    await route.fulfill({
      body: SSE([
        { model: { name: "Qwen Max" }, runId: "run-1", settings: {}, type: "run.started" },
        { files: [], message: { content: "晶格常数是 5.43 Å。", id: "message-assistant", role: "assistant" }, type: "run.completed" },
        { run: { id: "run-1", status: "completed" }, status: "completed", type: "run.status" },
      ]),
      contentType: "text/event-stream",
      status: 200,
    });
  });

  await page.goto("/");
  const composer = page.locator("#composer-textarea");
  await expect(page.locator(".side-session-name", { hasText: "晶体结构分析" })).toBeVisible();
  await expect(composer).toBeVisible();

  await composer.fill("请分析这个晶体结构");
  await page.getByRole("button", { name: "发送" }).click();
  // The run is in flight. 停止 is offered, and the input is still the user's:
  // the old composer disabled it here and drew no queue control at all.
  await expect(page.getByRole("button", { name: "停止" })).toBeVisible();
  await expect(composer).toBeEnabled();
  await expect(page.getByRole("button", { name: "加入队列" })).toBeVisible();

  await composer.fill("再补充一个对照实验");
  const queue = page.getByRole("button", { name: "加入队列" });
  await expect(queue).toBeEnabled();
  await queue.click();

  // The message is the server's now: it is listed as a waiting row, with its
  // own withdraw control, and the live run's stream was not replaced.
  const queued = page.getByRole("region", { name: "排队中的运行" });
  await expect(queued).toBeVisible();
  await expect(queued).toContainText("再补充一个对照实验");
  await expect(queued).toContainText("已排队，本轮结束后发送");
  expect(
    mock.calls.some((call) =>
      call.method === "POST" &&
      call.path === "/api/sessions/session-1/runs" &&
      call.body?.includes("再补充一个对照实验") === true),
  ).toBe(true);
  expect(messagePosts).toBe(1);

  await page.getByRole("button", { name: "撤回这条排队消息" }).click();
  await expect(queued).toHaveCount(0);
  await expect(page.getByText("已撤回排队中的消息")).toBeVisible();

  release();
});

test("the queued follow-up is followed once the server promotes it, and its answer streams in", async ({ page }) => {
  const mock = await installMockApi(page, { sessions: [makeSession()] });

  // The first run is held open until the follow-up is queued; the follow-up's
  // own event stream answers as soon as the client attaches to it.
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/sessions/*/messages", async (route) => {
    await held;
    await route.fulfill({
      body: SSE([
        { model: { name: "Qwen Max" }, runId: "run-1", settings: {}, type: "run.started" },
        { files: [], message: { content: "晶格常数是 5.43 Å。", id: "message-assistant", role: "assistant" }, type: "run.completed" },
        { run: { id: "run-1", status: "completed" }, status: "completed", type: "run.status" },
      ]),
      contentType: "text/event-stream",
      status: 200,
    });
  });

  const queuedRun = {
    annotationIds: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    id: "queued-run-1",
    prompt: "再补充一个对照实验",
    queueOrder: 2,
    references: [],
    sessionId: "session-1",
    status: "queued",
  };
  const answer = "对照组处理后的均值差是 0.12。";
  const assistantMessage = { content: answer, createdAt: "2026-01-01T00:00:02.000Z", id: "message-queued", role: "assistant" };
  const events = [
    { run: { ...queuedRun, status: "running" }, type: "run.queued" },
    { model: { name: "Qwen Max" }, runId: "queued-run-1", settings: {}, type: "run.started" },
    { responseId: "response-2", turn: 1, type: "assistant.response.started" },
    { delta: answer, responseId: "response-2", turn: 1, type: "assistant.delta" },
    { files: [], message: assistantMessage, type: "run.completed" },
    { run: { ...queuedRun, status: "completed" }, status: "completed", type: "run.status" },
  ];

  // Counted here rather than through the fixture: this route answers the
  // request, so the shared call log never sees it. It answers the two readers
  // the app has for this route — the live SSE subscription and the JSON rebuild
  // — the way the real service does; answering both with SSE would make the
  // rebuild fail instead of replaying the run.
  let followUps = 0;
  await page.route("**/api/sessions/*/runs/queued-run-1/events*", async (route) => {
    followUps += 1;
    if ((route.request().headers().accept ?? "").includes("text/event-stream")) {
      // The service persists the answer as it completes; the mock does the same
      // here, so the settle that follows reads the turn back.
      const session = mock.state.sessions[0]!;
      session.messages = [...(session.messages ?? []), assistantMessage];
      await route.fulfill({ body: SSE(events), contentType: "text/event-stream", status: 200 });
      return;
    }
    await route.fulfill({
      body: JSON.stringify(events.map((event, index) => ({
        createdAt: queuedRun.createdAt,
        event,
        runId: queuedRun.id,
        sequence: index + 1,
        sessionId: "session-1",
      }))),
      contentType: "application/json",
      status: 200,
    });
  });

  await page.goto("/");
  const composer = page.locator("#composer-textarea");
  await expect(page.locator(".side-session-name", { hasText: "晶体结构分析" })).toBeVisible();
  await composer.fill("请分析这个晶体结构");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByRole("button", { name: "停止" })).toBeVisible();
  await composer.fill("再补充一个对照实验");
  await page.getByRole("button", { name: "加入队列" }).click();
  await expect(page.getByRole("region", { name: "排队中的运行" })).toContainText("再补充一个对照实验");

  // The running turn ends and the server promotes the follow-up before the
  // client's run read lands: the list says `running`, not `queued`. The client
  // must attach anyway — that is the behaviour this case guards.
  mock.state.queuedRuns["session-1"]![0]!.status = "running";
  release();

  // The row gives way to the run, and the run finishes: the composer is idle
  // again before the transcript is read, so what is asserted is the settled
  // transcript, not a frame the live stream happened to paint first.
  await expect(page.getByRole("region", { name: "排队中的运行" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "发送", exact: true })).toBeVisible();
  await expect(page.locator(".message.assistant")).toContainText(answer);
  expect(followUps).toBe(1);
  // The answer is the server's too: the settle after the run reads it back.
  expect(
    mock.state.sessions[0]?.messages?.some((message) =>
      (message as { content?: string }).content === answer),
  ).toBe(true);
});
