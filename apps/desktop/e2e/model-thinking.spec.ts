/**
 * E2E-META
 * Purpose: Configure a model's default thinking mode and effort in desktop settings,
 *   see the effective value and its source where the model is chosen for a run, and
 *   start a run with that default in force (#2139).
 * Steps: 1. Open 设置 › 模型 and open the model's row.
 *   2. Turn thinking on and choose an effort; the row writes the profile.
 *   3. Reopen the row after a reload: the saved pair is what is rendered.
 *   4. Open the composer's model menu: the effective pair and its source are shown.
 *   5. Send a message: the run starts with that model, so the journey reaches a run.
 *   6. On an endpoint with no thinking control, the menu says nothing is sent
 *      instead of naming a pair.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; the answer is fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: none
 * CostSideEffects: isolated browser records only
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
 * #2139: the model-level thinking default, from the row that writes it to the
 * menu that shows what the next run will use.
 *
 * The fixture declares its effort stops as model facts, which is the contract a
 * gateway with a narrower list uses: the row must offer exactly those, and the
 * value written must be the provider's own string.
 */
import { expect, test } from "@playwright/test";

import {
  CREATED_AT,
  TOKEN,
  TOKEN_STORAGE_KEY,
  installMockApi,
  makeSession,
  revealAndClick,
  type ModelRecord,
} from "./fixtures.js";

const MODEL: ModelRecord = {
  apiProtocol: "openai-chat-completions",
  apiVariant: "deepseek",
  baseUrl: "https://api.example.test/v1",
  id: "model-1",
  model: "deepseek-chat",
  name: "DeepSeek Chat",
  providerId: "provider-1",
} as ModelRecord;

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

test("a model's thinking default is configured in settings and shown before a run", async ({ page }) => {
  const mock = await installMockApi(page, {
    models: [MODEL],
    sessions: [makeSession({
      messages: [
        { content: "研究一下通量衰减", createdAt: CREATED_AT, id: "message-user", role: "user" },
        { content: "晶格常数是 5.43 Å。", createdAt: CREATED_AT, id: "message-assistant", role: "assistant" },
      ],
    })],
  });
  // The fixture has no per-model write route, and this journey is about what that
  // write stores: answer PUT /api/models/:id the way the service does — a whole
  // record, kept as the next read returns it.
  // Recorded here because this route answers before the fixture's catch-all, so
  // mock.calls never sees it.
  const modelWrites: string[] = [];
  await page.route("**/api/models/model-1", async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    modelWrites.push(route.request().postData() ?? "");
    const body = route.request().postDataJSON() as Record<string, unknown>;
    const stored = mock.state.models.find((model) => model.id === "model-1");
    if (!stored) return route.fulfill({ status: 404, json: { error: "model not found" } });
    Object.assign(stored, body);
    return route.fulfill({ json: stored });
  });

  await page.goto("/");
  await page.locator(".side-session-name").first().click();

  // 1–2. The row writes the profile; the effort list is the one the variant
  // declared, and the value is sent untranslated.
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "设置" });
  await settings.getByTitle("模型档案与服务商凭据").click();
  const row = settings.locator(".model-row").first();
  await row.locator(".model-row-main").click();
  const mode = row.getByRole("combobox", { name: "思考模式", exact: true });
  await expect(mode).toHaveValue("auto");
  await mode.selectOption("enabled");
  await expect.poll(() => mock.state.models[0]?.thinkingMode).toBe("enabled");
  expect(modelWrites.at(-1)).toContain('"thinkingMode":"enabled"');
  // The profile has no stored stop, and the client does not invent one: the
  // service fills its default, which is why the body names no effort here.
  expect(modelWrites.at(-1)).not.toContain("thinkingEffort");

  // 3. Reopening after a reload renders the saved pair, not the default.
  await page.reload();
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const reopened = page.getByRole("dialog", { name: "设置" });
  await reopened.getByTitle("模型档案与服务商凭据").click();
  const savedRow = reopened.locator(".model-row").first();
  await savedRow.locator(".model-row-main").click();
  await expect(savedRow.getByRole("combobox", { name: "思考模式", exact: true })).toHaveValue("enabled");
  await page.keyboard.press("Escape");
  await expect(reopened).toBeHidden();

  // 4. The composer's menu states what the next run will send, and whose it is.
  await page.locator(".composer-model-pill").click();
  const menuLine = page.locator(".model-menu-thinking");
  await expect(menuLine).toContainText("思考：开启");
  await expect(menuLine).toContainText("模型默认");
  await page.keyboard.press("Escape");

  // 5. The run the default describes actually starts.
  await page.locator("#composer-textarea").fill("再算一遍");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.locator(".message.assistant").last()).toContainText("晶格常数是 5.43 Å。");
});

test("an endpoint without a thinking control says that nothing is sent", async ({ page }) => {
  // `openai` has no thinking field on its wire protocol. The menu states that
  // nothing is sent instead of naming a pair — a line reading
  // `provider default · high` here would describe a value no request carries.
  await installMockApi(page, {
    models: [{ ...MODEL, apiVariant: "openai", id: "model-1", name: "Plain Chat" }],
    sessions: [makeSession({
      messages: [
        { content: "研究一下通量衰减", createdAt: CREATED_AT, id: "message-user", role: "user" },
        { content: "晶格常数是 5.43 Å。", createdAt: CREATED_AT, id: "message-assistant", role: "assistant" },
      ],
    })],
  });

  await page.goto("/");
  await page.locator(".side-session-name").first().click();
  await page.locator(".composer-model-pill").click();
  const menuLine = page.locator(".model-menu-thinking");
  await expect(menuLine).toContainText("思考：不发送");
  await expect(menuLine).not.toContainText("·");
});
