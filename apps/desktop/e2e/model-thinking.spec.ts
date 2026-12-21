/**
 * E2E-META
 * Purpose: Configure a model's default thinking mode and effort in desktop settings,
 *   see the effective value and its source where the model is chosen for a run, and
 *   start a run with that default in force (#2139).
 * Steps: 1. Open 设置 › 模型 and open the model's row.
 *   2. Choose an effort stop on the single slider; the row writes the profile.
 *   3. Reopen the row after a reload: the saved stop is what the slider shows.
 *   4. Open the composer's model menu: the effective pair and its source are shown.
 *   5. Send a message: the run starts with that model, so the journey reaches a run.
 *   6. On an endpoint with no thinking control, the settings row shows only the
 *      short unsupported sentence and the menu shows no thinking line instead of
 *      naming a pair.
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

  // 1–2. The row offers one slider and writes the profile with the stop the
  // variant declared, sending the provider's own untranslated effort string.
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "设置" });
  await settings.getByTitle("模型档案与服务商凭据").click();
  const row = settings.locator(".model-row").first();
  await row.locator(".model-row-main").click();
  await expect(row.getByRole("combobox")).toHaveCount(0);
  const slider = row.getByRole("slider", { name: "思考强度", exact: true });
  await expect(slider).toHaveValue("0");
  await expect(slider).toHaveAttribute("aria-valuetext", "跟随服务商默认");
  await expect(row.getByRole("button", { name: "默认", exact: true })).toHaveAttribute("aria-pressed", "true");
  await row.getByRole("button", { name: "high", exact: true }).click();
  await expect.poll(() => mock.state.models[0]?.thinkingMode).toBe("enabled");
  await expect.poll(() => mock.state.models[0]?.thinkingEffort).toBe("high");
  expect(modelWrites.at(-1)).toContain('"thinkingMode":"enabled"');
  expect(modelWrites.at(-1)).toContain('"thinkingEffort":"high"');
  await expect(slider).toHaveValue("4");
  await expect(slider).toHaveAttribute("aria-valuetext", "high");

  // 3. Reopening after a reload renders the saved stop, not the default.
  await page.reload();
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const reopened = page.getByRole("dialog", { name: "设置" });
  await reopened.getByTitle("模型档案与服务商凭据").click();
  const savedRow = reopened.locator(".model-row").first();
  await savedRow.locator(".model-row-main").click();
  const savedSlider = savedRow.getByRole("slider", { name: "思考强度", exact: true });
  await expect(savedSlider).toHaveValue("4");
  await expect(savedSlider).toHaveAttribute("aria-valuetext", "high");
  await expect(savedRow.getByRole("button", { name: "high", exact: true })).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Escape");
  await expect(reopened).toBeHidden();

  // 4. The composer's menu states what the next run will send, and whose it is.
  await page.locator(".composer-model-pill").click();
  const menuLine = page.locator(".model-menu-thinking");
  await expect(menuLine).toContainText("思考：开启");
  await expect(menuLine).toContainText("high");
  await expect(menuLine).toContainText("模型默认");
  await page.keyboard.press("Escape");

  // 5. The run the default describes actually starts.
  await page.locator("#composer-textarea").fill("再算一遍");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.locator(".message.assistant").last()).toContainText("晶格常数是 5.43 Å。");
});

test("an endpoint without a thinking control shows no thinking line", async ({ page }) => {
  // `openai` has no thinking field on its wire protocol. No pair is on the
  // wire at all, so the menu shows no thinking line — a line reading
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
  await expect(page.locator(".composer-dropdown.is-models")).toBeVisible();
  await expect(page.locator(".model-option-label", { hasText: "Plain Chat" })).toBeVisible();
  await expect(page.locator(".model-menu-thinking")).toHaveCount(0);
});

test("an endpoint without a thinking control shows only the short sentence in settings", async ({ page }) => {
  await installMockApi(page, {
    models: [{ ...MODEL, apiVariant: "openai", id: "model-1", name: "Plain Chat" }],
  });

  await page.goto("/");
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "设置" });
  await settings.getByTitle("模型档案与服务商凭据").click();
  const row = settings.locator(".model-row").first();
  await row.locator(".model-row-main").click();
  const thinking = row.locator(".model-thinking");
  await expect(thinking.locator(".model-thinking-title")).toHaveText("思考");
  await expect(thinking).toHaveText(/^\s*思考\s*当前api不支持\s*$/u);
  await expect(thinking).not.toContainText("不声明思考控制");
  await expect(thinking).not.toContainText("已保存的模式或强度会保留");
  await expect(thinking).not.toContainText("这是这个模型自己的默认值");
  await expect(thinking.locator("select")).toHaveCount(0);
  await expect(thinking.getByRole("slider")).toHaveCount(0);
  await expect(thinking.locator("button")).toHaveCount(0);
});
