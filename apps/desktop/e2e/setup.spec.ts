/**
 * E2E-META
 * Purpose: Exercise the Desktop setup journey against the deterministic API fixture.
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
// SPDX-License-Identifier: Apache-2.0
/**
 * The first run with no model: the entry gate offers the bring-your-own-model
 * path, and the workspace does not open until that model has been tested.
 */
import { expect, test } from "@playwright/test";

import { TOKEN, TOKEN_STORAGE_KEY, installMockApi } from "./fixtures.js";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

test("a workspace with no model opens the gate, and the shell waits for a tested model", async ({ page }) => {
  const mock = await installMockApi(page, { models: [], sessions: [] });

  await page.goto("/");

  // No model and no account: the entry page is the whole app. Step one is the
  // HUAWEI sign-in; skipping it leads to the model page, which cannot be
  // skipped, and the shell does not exist behind either until a model is tested.
  await expect(page.getByRole("heading", { name: "账号登录" })).toBeVisible();
  await expect(page.getByText("使用华为账号登录成功后即可获得积分", { exact: false })).toBeVisible();
  await expect(page.locator(".app-shell")).toHaveCount(0);

  await page.getByRole("button", { name: "暂不登录，配置自定义模型" }).click();
  await expect(page.getByRole("heading", { name: "自定义模型配置" })).toBeVisible();
  const enter = page.getByRole("button", { name: "保存并进入工作台" });
  await expect(page.getByRole("heading", { name: "自定义模型配置" })).toBeVisible();
  // The model step is mandatory: no skip, no tabs back to the sign-in step.
  await expect(page.getByRole("button", { name: "暂不登录，配置自定义模型" })).toHaveCount(0);
  await expect(page.getByRole("tab", { name: "自定义模型" })).toHaveCount(0);

  const fillModel = async (model: string) => {
    await page.getByLabel("基础URL").fill("http://127.0.0.1:9999/v1");
    await page.getByPlaceholder("请输入 API key").fill("sk-e2e");
    await page.getByPlaceholder("例如 deepseek-chat").fill(model);
  };
  const draftProbes = () => mock.calls.filter(
    (call) => call.method === "POST" && call.path === "/api/providers/test-connection",
  );
  const savedProfileTests = () => mock.calls.filter(
    (call) => call.method === "POST" && /\/api\/models\/[^/]+\/test$/u.test(call.path),
  );
  const providerOrModelWrites = () => mock.calls.filter((call) => {
    if (call.method === "GET") return false;
    if (call.path === "/api/providers") return true;
    if (call.path === "/api/providers/preview-models" || call.path === "/api/providers/test-connection") return false;
    return /^\/api\/providers\/[^/]+(\/models)?$/u.test(call.path);
  });

  await fillModel("demo-model");
  await page.getByRole("button", { name: "测试并继续" }).click();

  // 测试并继续 probes the draft and writes nothing: the way in is offered
  // because the provider answered, not because a profile was saved.
  await expect(page.getByText("✓ 连接成功", { exact: false })).toBeVisible();
  await expect(enter).toBeVisible();
  expect(providerOrModelWrites()).toEqual([]);
  expect(draftProbes()).toHaveLength(1);
  expect(savedProfileTests()).toHaveLength(0);
  expect(mock.state.models).toEqual([]);

  // The first-run form has no 取消; 返回上一步 is its close path. Leaving after
  // a passing probe must not leave a provider or a model behind (F3).
  await page.getByRole("button", { name: "返回上一步", exact: true }).click();
  await expect(page.getByRole("heading", { name: "账号登录" })).toBeVisible();
  expect(providerOrModelWrites()).toEqual([]);
  expect(mock.state.models).toEqual([]);

  // Coming back starts from an empty form, and 保存并进入工作台 now writes the
  // provider and the profile the probe did not, without asking the provider the
  // same question a second time.
  await page.getByRole("button", { name: "暂不登录，配置自定义模型" }).click();
  await fillModel("demo-model");
  await page.getByRole("button", { name: "测试并继续" }).click();
  await expect(enter).toBeVisible();
  expect(draftProbes()).toHaveLength(2);
  expect(providerOrModelWrites()).toEqual([]);

  await enter.click();
  await expect(page.locator(".app-shell")).toBeVisible();
  // The profile became the default, so the composer names it; the workspace is
  // the shell with its session list, not an empty page behind a spinner.
  expect(providerOrModelWrites().length).toBeGreaterThan(0);
  expect(savedProfileTests()).toHaveLength(0);
  await expect(page.getByText("科研会话", { exact: true })).toBeVisible();
  await expect(page.getByText("ScienceDiscovery", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "选择模型", exact: true })).toHaveText("自定义网关 · demo-model");
  expect(mock.state.overrides.modelId).toBe("model-1");
  expect(mock.state.models.find(model => model.id === mock.state.overrides.modelId)?.model).toBe("demo-model");
});
