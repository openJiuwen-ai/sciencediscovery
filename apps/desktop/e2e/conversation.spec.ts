/**
 * E2E-META
 * Purpose: Exercise the Desktop conversation journey against the deterministic API fixture.
 * Steps:
 *   1. Open the Desktop browser entry and drive the user-facing interaction.
 *   2. Assert the resulting UI state and fixture-side request or persistence effect.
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
 * The turn: type, send, watch the stream land, and read the persisted
 * transcript. The mock answers a send with an SSE body, so this exercises the
 * same parser and reducer the real service drives.
 */
import { expect, test } from "@playwright/test";

import { TOKEN, TOKEN_STORAGE_KEY, installMockApi, makeSession } from "./fixtures.js";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

test("a message sent from the composer becomes the turn on screen", async ({ page }) => {
  const mock = await installMockApi(page, { sessions: [makeSession()] });
  await page.goto("/");

  const composer = page.locator("#composer-textarea");
  const send = page.getByRole("button", { name: "发送" });
  await expect(composer).toBeVisible();
  // Wait for the boot listing to settle: opening the resumed Session replaces
  // the composer's state, and typing into the one from before the load lands in
  // a box that is about to be re-rendered.
  await expect(page.locator(".side-session-name", { hasText: "晶体结构分析" })).toBeVisible();
  await expect(send).toBeDisabled();

  await composer.fill("请分析这个晶体结构");
  await expect(send).toBeEnabled();
  await composer.press("Shift+Enter");
  await expect(composer).toHaveValue("请分析这个晶体结构\n");

  await composer.press("Enter");

  // The box empties on the press, before the answer arrives.
  await expect(composer).toHaveValue("");
  await expect(page.locator(".message.user")).toContainText("请分析这个晶体结构");
  await expect(page.locator(".message.assistant")).toContainText("晶格常数是 5.43 Å。");
  await expect(send).toBeDisabled();

  expect(
    mock.calls.some(
      (call) =>
        call.method === "POST" &&
        call.path === "/api/sessions/session-1/messages" &&
        call.body?.includes("请分析这个晶体结构") === true,
    ),
  ).toBe(true);
  // The turn is recorded on the server, not only drawn from the stream.
  expect(mock.state.sessions[0]?.messages).toHaveLength(2);
});

test("a prompt can be copied from the transcript, keyboard-only, as it was sent", async ({ page }) => {
  // The clipboard boundary is captured in the page, so the assertion does not
  // depend on OS clipboard permissions.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      writeText: async (text: string) => { localStorage.setItem("e2e-copied-prompt", text); },
    } });
  });
  // A narrow window is the layout a touch user gets; the action must be there
  // without a hover. Settle the resumed Session first at the default width,
  // where the sidebar still names it, then shrink.
  await installMockApi(page, { sessions: [makeSession()] });
  await page.goto("/");
  await expect(page.locator(".side-session-name", { hasText: "晶体结构分析" })).toBeVisible();
  await page.setViewportSize({ width: 640, height: 800 });

  const composer = page.locator("#composer-textarea");
  const sent = "请分析这个晶体结构\n\n```python\nprint('晶格')\n```";
  await composer.fill(sent);
  await composer.press("Enter");
  await expect(page.locator(".message.assistant")).toContainText("晶格常数是 5.43 Å。");

  const copy = page.locator(".message.user").last().getByRole("button", { name: "复制提问", exact: true });
  await expect(copy).toBeVisible();
  // It sits below the bubble and right-aligned with it, in flow: no overlay,
  // no reflow of the prompt text.
  const bubble = await page.locator(".message.user").last().locator(".body").boundingBox();
  const action = await copy.boundingBox();
  if (bubble === null || action === null) throw new Error("the prompt bubble and its copy action must be laid out");
  expect(action.y).toBeGreaterThanOrEqual(bubble.y + bubble.height);
  expect(Math.abs(action.x + action.width - (bubble.x + bubble.width))).toBeLessThanOrEqual(4);
  await copy.focus();
  await expect(copy).toBeFocused();
  await page.keyboard.press("Enter");
  await expect.poll(() => page.evaluate(() => localStorage.getItem("e2e-copied-prompt"))).toBe(sent);
  await expect(copy).toHaveAttribute("title", "已复制");
});

test("send stays disabled for whitespace and while the composer is empty", async ({ page }) => {
  await installMockApi(page, { sessions: [makeSession()] });
  await page.goto("/");

  const composer = page.locator("#composer-textarea");
  const send = page.getByRole("button", { name: "发送" });

  await composer.fill("   \n  ");
  await expect(send).toBeDisabled();
  await expect(composer).toBeEnabled();
});
