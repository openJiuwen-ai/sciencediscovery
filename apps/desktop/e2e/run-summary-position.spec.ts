/**
 * E2E-META
 * Purpose: Check the completed run summary's position in a replayed answer-only turn.
 * Steps:
 *   1. Open a Session containing a completed answer-only run.
 *   2. Confirm its duration appears once between assistant identity and answer.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; replayed fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: none
 * CostSideEffects: none
 */
import { expect, test as base } from "@playwright/test";
import { createJourneyReporter, type JourneyReporter } from "../../../test/helpers/journey-report.ts";
import { CREATED_AT, installMockApi, makeSession, TOKEN, TOKEN_STORAGE_KEY } from "./fixtures.js";

const test = base.extend<{ journey: JourneyReporter }>({
  journey: async ({ page }, use, testInfo) => {
    const reporter = createJourneyReporter(page, testInfo);
    try { await use(reporter); } finally { await reporter.finalize(); }
  },
});

test("an answer-only run shows its duration before the answer", { tag: "@ui-st" }, async ({ page, journey }, testInfo) => {
  const session = makeSession({ messages: [
    { content: "请总结", createdAt: CREATED_AT, id: "user-summary", role: "user" },
    { content: "这是最终回复。", createdAt: CREATED_AT, id: "assistant-summary", role: "assistant" },
  ] });
  const run = {
    id: "run-summary", sessionId: session.id, userMessageId: "user-summary",
    assistantMessageId: "assistant-summary", createdAt: CREATED_AT,
    startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:00:05.000Z",
    prompt: "请总结", queueOrder: 0, status: "completed",
  };
  await installMockApi(page, { sessions: [session], runsBySession: { [session.id]: [{ run, events: [
    { model: { name: "Qwen Max" }, runId: run.id, settings: {}, type: "run.started" },
    { responseId: "response-summary", turn: 1, type: "assistant.response.started" },
    { delta: "这是最终回复。", responseId: "response-summary", turn: 1, type: "assistant.delta" },
    { files: [], message: { id: "assistant-summary", role: "assistant", content: "这是最终回复。", createdAt: CREATED_AT }, type: "run.completed" },
    { run, status: "completed", type: "run.status" },
  ] }] } });
  await page.route(`**/api/sessions/${session.id}/idea-tree/research`, route => route.fulfill({
    body: JSON.stringify({ items: [] }), contentType: "application/json", status: 200,
  }));
  await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [TOKEN_STORAGE_KEY, TOKEN] as const);
  await journey.step("Open the completed Session", "The final answer and its run summary are visible.", async () => {
    await page.goto("/");
    await expect(page.locator(".message.assistant", { hasText: "这是最终回复。" })).toBeVisible();
  });
  await journey.step("Read the answer-only run", "Its duration appears once, before the answer.", async () => {
    const assistant = page.locator(".message.assistant", { hasText: "这是最终回复。" });
    await expect(assistant.locator(".run-duration")).toHaveCount(1);
    const duration = await assistant.locator(".run-duration").boundingBox();
    const answer = await assistant.getByText("这是最终回复。").boundingBox();
    expect(duration && answer && duration.y + duration.height <= answer.y).toBeTruthy();
    await testInfo.attach("answer-only run", { body: await page.screenshot(), contentType: "image/png" });
  });
});
