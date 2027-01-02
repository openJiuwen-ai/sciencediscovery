/**
 * E2E-META
 * Purpose: Drive the Session settings environment row through follow-global, managed and external choices.
 * Steps:
 *   1. Open 会话设置 on a Session and switch the 科学环境 row across the three choices.
 *   2. Assert the row label and the PUT /api/sessions/:id/environment request.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; model behavior is deterministic fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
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

import { expect, test } from "@playwright/test";

import { TOKEN, TOKEN_STORAGE_KEY, installMockApi, makeSession } from "./fixtures.js";

const EXTERNAL = {
  createdAt: "2026-10-01T08:00:00.000Z",
  currentRevisionId: "external-rev-test",
  external: {
    architecture: "x86_64",
    inputPath: "/opt/venvs/sci",
    installAuthorized: false,
    interpreterPath: "/opt/venvs/sci/bin/python",
    platform: "linux",
    prefixPath: "/opt/venvs/sci",
    provenanceId: "external-test",
    pythonVersion: "3.12.4",
    validation: { checkedAt: "2026-10-01T08:00:00.000Z", packages: [], status: "valid" },
  },
  id: "external-1",
  kind: "external",
  language: "python",
  name: "科研环境",
  status: "ready",
  updatedAt: "2026-10-01T09:30:00.000Z",
};

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

test("the Session's environment row follows the global default and pins an external environment", async ({ page }) => {
  const mock = await installMockApi(page, {
    externalEnvironments: [EXTERNAL],
    sessions: [makeSession()],
  });
  await page.goto("/");

  await expect(page.locator(".side-session-name", { hasText: "晶体结构分析" })).toBeVisible();
  await page.getByRole("button", { name: "会话设置" }).click();

  const row = page.locator(".session-menu .session-menu-row").filter({ hasText: "科学环境" });
  await expect(row).toContainText("跟随全局");
  await expect(row).toBeVisible();
  await row.click();
  const flyout = page.locator(".session-menu-flyout");
  await expect(flyout.getByRole("button", { name: "跟随全局", exact: true })).toBeVisible();
  await expect(flyout.getByRole("button", { name: "托管环境", exact: true })).toBeVisible();

  await flyout.getByRole("button", { name: "科研环境", exact: true }).click();
  await expect(row).toContainText("科研环境");
  expect(mock.state.sessionEnvironment).toBe("external-1");
  expect(mock.calls.filter((call) =>
    call.method === "PUT"
    && call.path === "/api/sessions/session-1/environment").length).toBe(1);

  // Re-selecting the checked row is a no-op: no second write and no kernel loss.
  await row.click();
  await flyout.getByRole("button", { name: "科研环境", exact: true }).click();
  await expect(row).toContainText("科研环境");
  expect(mock.calls.filter((call) =>
    call.method === "PUT"
    && call.path === "/api/sessions/session-1/environment").length).toBe(1);

  // The two other choices are reachable from the same row.
  await row.click();
  await flyout.getByRole("button", { name: "托管环境", exact: true }).click();
  await expect(row).toContainText("托管环境");
  expect(mock.state.sessionEnvironment).toBeNull();

  await row.click();
  await flyout.getByRole("button", { name: "跟随全局", exact: true }).click();
  await expect(row).toContainText("跟随全局");
  expect(mock.state.sessionEnvironment).toBeUndefined();
});

test("a Session pinned to a disappeared environment says so and keeps follow-global reachable", async ({ page }) => {
  const mock = await installMockApi(page, {
    externalEnvironments: [],
    sessionEnvironment: "external-gone",
    sessions: [makeSession()],
  });
  await page.goto("/");

  await expect(page.locator(".side-session-name", { hasText: "晶体结构分析" })).toBeVisible();
  await page.getByRole("button", { name: "会话设置" }).click();
  const row = page.locator(".session-menu .session-menu-row").filter({ hasText: "科学环境" });
  await expect(row).toContainText("该环境已失效");

  await row.click();
  const flyout = page.locator(".session-menu-flyout");
  await expect(flyout).toContainText("原先选择的外部环境已不在列表中");
  await expect(flyout).toContainText("external-gone");
  await flyout.getByRole("button", { name: "跟随全局", exact: true }).click();
  await expect(row).toContainText("跟随全局");
  expect(mock.state.sessionEnvironment).toBeUndefined();
});

test("a failed environment list does not claim a valid pin is gone", async ({ page }) => {
  await installMockApi(page, {
    externalEnvironments: [EXTERNAL],
    failOnce: { method: "GET", message: "list unavailable", path: "/api/environments", status: 503 },
    sessionEnvironment: "external-1",
    sessions: [makeSession()],
  });
  await page.goto("/");

  await expect(page.locator(".side-session-name", { hasText: "晶体结构分析" })).toBeVisible();
  await page.getByRole("button", { name: "会话设置" }).click();
  const row = page.locator(".session-menu .session-menu-row").filter({ hasText: "科学环境" });
  await expect(row).toContainText("external-1");
  await expect(row).not.toContainText("该环境已失效");

  await row.click();
  const flyout = page.locator(".session-menu-flyout");
  await expect(flyout).toContainText("无法读取环境列表");
  await expect(flyout).not.toContainText("原先选择的外部环境已不在列表中");
  await expect(flyout.getByRole("button", { name: "跟随全局", exact: true })).toBeEnabled();
  await expect(flyout.getByRole("button", { name: "托管环境", exact: true })).toBeEnabled();
});

test("a failed settings read does not claim the Session follows the global default", async ({ page }) => {
  await installMockApi(page, {
    externalEnvironments: [EXTERNAL],
    failOnce: { method: "GET", message: "settings unavailable", path: "/api/sessions/session-1/settings", status: 503 },
    sessions: [makeSession()],
  });
  await page.goto("/");

  await expect(page.locator(".side-session-name", { hasText: "晶体结构分析" })).toBeVisible();
  await page.getByRole("button", { name: "会话设置" }).click();
  const row = page.locator(".session-menu .session-menu-row").filter({ hasText: "科学环境" });
  await expect(row).toContainText("无法读取会话环境设置");
  await expect(row).not.toContainText("跟随全局");
});
