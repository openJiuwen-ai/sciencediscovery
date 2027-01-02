/**
 * E2E-META
 * Purpose: Exercise the Desktop settings journey against the deterministic API fixture.
 * Steps:
 *   1. Open the Desktop browser entry and drive the user-facing interaction.
 *   2. Assert the resulting UI state and fixture-side request or persistence effect.
 *   3. Collapse the settings directory and verify the expand toggle keeps the expanded toggle's vertical alignment and never overlaps the settings heading or subtitle across narrow and wide viewports.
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
 * Which settings survive leaving the dialog — and, for the one that lives on
 * the server, leaving the page. The default model is the representative case:
 * it is written through `PUT /api/settings`, read back by the next boot, and
 * has a visible mark on the row it applies to.
 */
import { expect, test } from "@playwright/test";

import {
  TOKEN,
  TOKEN_STORAGE_KEY,
  installMockApi,
  type ModelRecord,
} from "./fixtures.js";

const MODELS: ModelRecord[] = [
  { id: "model-1", model: "qwen-max", name: "Qwen Max", providerId: "provider-1" },
  { id: "model-2", model: "qwen2.5-72b", name: "Qwen2.5", providerId: "provider-1" },
];

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

test("two models from one provider share one card that states the provider", async ({ page }) => {
  await installMockApi(page, {
    models: MODELS,
    // The fixture's other settings cases leave providers empty, which is the
    // standalone path; this one supplies the provider record that grouping
    // keys on (#2368).
    providers: [{
      apiProtocol: "openai-chat-completions",
      apiVariant: "dashscope",
      baseUrl: "https://dashscope.example.test/v1",
      hasApiToken: true,
      id: "provider-1",
      modelDiscovery: "listed",
      name: "Qwen",
      presetId: "dashscope",
      proxyPolicy: "none",
      tokenOptional: false,
    }],
    sessions: [],
  });
  await page.goto("/");

  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByTitle("模型档案与服务商凭据").click();

  // Two models, one provider: one card, and both rows live inside it.
  const cards = dialog.locator(".model-provider-card");
  await expect(cards).toHaveCount(1);
  const card = cards.first();
  await expect(card.locator(".model-provider-title")).toContainText("Qwen");
  await expect(card).toContainText("2 个模型");
  await expect(card).toContainText("已保存 API key");
  await expect(card.locator(".model-row")).toHaveCount(2);
  // The actions stay on the rows, not on the provider heading.
  await expect(
    card.locator(".model-row").filter({ hasText: "Qwen2.5" }).getByRole("button", { name: "设为主模型" }),
  ).toBeVisible();
});

test("a profile with no provider record keeps its stored provider name", async ({ page }) => {
  // The stored half is all the app knows when no provider record resolves, so
  // both the card heading and the row keep it instead of reducing the model to
  // `probe-model` (#2368 review F1).
  await installMockApi(page, {
    models: [{ id: "model-1", model: "probe-model", name: "Probe 不可达 · probe-model", providerId: "provider-gone" }],
    providers: [],
    sessions: [],
  });
  await page.goto("/");

  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByTitle("模型档案与服务商凭据").click();

  const card = dialog.locator(".model-provider-card.is-standalone");
  await expect(card).toHaveCount(1);
  await expect(card.locator(".model-provider-title")).toContainText("Probe 不可达 · probe-model");
  await expect(card.locator(".model-row-title")).toContainText("Probe 不可达 · probe-model");
  // The row keeps the actions it had; the fixture's only model is the default,
  // so this one offers 测试连接 and 删除 rather than 设为主模型.
  await expect(card.getByRole("button", { name: "测试连接" })).toBeVisible();
  await expect(card.getByRole("button", { name: "删除" })).toBeVisible();
});

test("a default model chosen in 设置 is still the default after a reload", async ({ page }) => {
  const mock = await installMockApi(page, { models: MODELS, sessions: [] });
  await page.goto("/");

  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByTitle("模型档案与服务商凭据").click();

  const rows = dialog.locator(".model-row");
  await expect(rows).toHaveCount(2);
  const second = rows.filter({ hasText: "Qwen2.5" });
  await expect(second.locator(".settings-tag")).toHaveCount(0);

  await second.getByRole("button", { name: "设为主模型" }).click();

  await expect(second.locator(".settings-tag")).toHaveText("主模型");
  await expect
    .poll(() => mock.state.overrides.modelId)
    .toBe("model-2");
  expect(
    mock.calls.some(
      (call) =>
        call.method === "PUT" &&
        call.path === "/api/settings" &&
        call.body?.includes('"modelId":"model-2"') === true,
    ),
  ).toBe(true);

  // The surface has no close control of its own; Escape is the keyboard's way
  // out, and the rail's 会话 the pointer's.
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  await page.reload();

  await page.getByRole("button", { name: "设置", exact: true }).click();
  const reopened = page.getByRole("dialog");
  await reopened.getByTitle("模型档案与服务商凭据").click();
  await expect(reopened.locator(".model-row").filter({ hasText: "Qwen2.5" }).locator(".settings-tag")).toHaveText(
    "主模型",
  );
  await expect(
    reopened.locator(".model-row").filter({ hasText: "Qwen Max" }).getByRole("button", { name: "设为主模型" }),
  ).toBeVisible();
});

test("the interface language is applied at once and remembered on this device", async ({ page }) => {
  await installMockApi(page, { models: MODELS, sessions: [] });
  await page.goto("/");

  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog");
  // The page draws its own list rather than a native select: the trigger shows
  // only the language in force, and the other choice lives in the menu.
  await expect(dialog.getByRole("button", { name: "界面语言" })).toHaveText("简体中文");
  await dialog.getByRole("button", { name: "界面语言" }).click();
  // The menu is portalled to the body so the pane's scroll cannot clip it.
  await page.getByRole("option", { name: "English" }).click();

  // The whole tree re-renders, dialog included, without a save button.
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("sciencediscovery-desktop:locale")))
    .toBe("en");

  // One Escape leaves the settings surface; the page behind it is already in
  // English, which is what proves the choice was applied rather than stored.
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeHidden();
  await expect(page.getByText("Research sessions", { exact: true })).toBeVisible();

  await page.reload();

  await expect(page.getByText("Research sessions", { exact: true })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
});

test("collapsing the settings sidebar keeps the toggle height aligned and clear of the heading", async ({ page }) => {
  await installMockApi(page, { models: MODELS, sessions: [] });

  for (const viewport of [
    { width: 780, height: 640 },
    { width: 900, height: 640 },
    { width: 1280, height: 800 },
    { width: 1920, height: 1080 },
  ]) {
    await page.setViewportSize(viewport);
    await page.goto("/");

    await page.getByRole("button", { name: "设置", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "设置" });
    await expect(dialog).toBeVisible();

    const expandedToggle = dialog.locator(".settings-nav-head .side-toggle");
    await expect(expandedToggle).toBeVisible();
    const beforeBox = await expandedToggle.boundingBox();
    expect(beforeBox, `expanded toggle box at ${viewport.width}x${viewport.height}`).not.toBeNull();

    await expandedToggle.click();

    const collapsedToggle = dialog.locator(".settings-main-fold .side-toggle");
    await expect(collapsedToggle).toBeVisible();
    const afterBox = await collapsedToggle.boundingBox();
    const headingBox = await dialog.locator(".settings-detail-header h3").boundingBox();
    const subtitleBox = await dialog.locator(".settings-detail-header p").boundingBox();
    expect(afterBox, `collapsed toggle box at ${viewport.width}x${viewport.height}`).not.toBeNull();
    expect(headingBox, `heading box at ${viewport.width}x${viewport.height}`).not.toBeNull();
    expect(subtitleBox, `subtitle box at ${viewport.width}x${viewport.height}`).not.toBeNull();

    // Vertical alignment matches the expanded toggle within 1px.
    expect(
      Math.abs(afterBox!.y - beforeBox!.y),
      `toggle vertical drift at ${viewport.width}x${viewport.height}`,
    ).toBeLessThanOrEqual(1);
    expect(
      Math.abs(afterBox!.height - beforeBox!.height),
      `toggle height drift at ${viewport.width}x${viewport.height}`,
    ).toBeLessThanOrEqual(1);

    // No overlap with the page heading or subtitle, with clear horizontal separation.
    expect(
      headingBox!.x,
      `heading left must stay clear of collapsed toggle right at ${viewport.width}x${viewport.height}`,
    ).toBeGreaterThanOrEqual(afterBox!.x + afterBox!.width + 8);
    expect(
      subtitleBox!.x,
      `subtitle left must stay clear of collapsed toggle right at ${viewport.width}x${viewport.height}`,
    ).toBeGreaterThanOrEqual(afterBox!.x + afterBox!.width + 8);
  }
});
