/**
 * E2E-META
 * Purpose: Exercise the Desktop boot journey against the deterministic API fixture.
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
 * The four states the app can be in before the shell exists, and the writes
 * that get it out of them. These are the only screens a first-time user can
 * reach, and each one is chosen by a different server answer — so the test is
 * the answer, not a prop.
 */
import { expect, test } from "@playwright/test";

import {
  DEFAULT_PROJECT,
  TOKEN,
  TOKEN_STORAGE_KEY,
  installMockApi,
  makeSession,
  makeSessionWithTranscript,
} from "./fixtures.js";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

test.describe("entering the workspace", () => {
  test("with no credential lands on the sign-in page, and a handed token opens the shell", async ({ page }) => {
    // Clear the token on the first load only: the reload below must see the
    // one this test hands over.
    await page.addInitScript(
      ([key]) => {
        if (sessionStorage.getItem("token-cleared") === "1") return;
        localStorage.removeItem(key);
        sessionStorage.setItem("token-cleared", "1");
      },
      [TOKEN_STORAGE_KEY] as const,
    );
    await installMockApi(page, { sessions: [makeSession()] });

    await page.goto("/");

    // The local token is the hard credential: a browser without one can only
    // reach the HUAWEI sign-in page, and the shell does not exist behind it.
    await expect(page.getByRole("heading", { name: "账号登录" })).toBeVisible();
    await expect(page.getByRole("button", { name: "使用华为账号登录" })).toBeVisible();
    // Step one names its benefit (credits → the free model) and carries no
    // terms/privacy reminder, because those documents do not exist yet.
    await expect(page.getByText("通过积分免费使用模型", { exact: false })).toBeVisible();
    await expect(page.getByText("服务条款", { exact: false })).toHaveCount(0);
    await expect(page.getByText("隐私政策", { exact: false })).toHaveCount(0);
    await expect(page.locator(".app-shell")).toHaveCount(0);

    await page.evaluate(
      ([key, value]) => localStorage.setItem(key, value),
      [TOKEN_STORAGE_KEY, TOKEN] as const,
    );
    await page.reload();
    await expect(page.locator(".app-shell")).toBeVisible();
    await expect(page.locator(".side-session-name", { hasText: "晶体结构分析" })).toBeVisible();
  });

  test("with a stored credential resumes the most recent session", async ({ page }) => {
    // Both Sessions have a transcript: an empty one is the welcome page and draws
    // no header (#2217), and this case is about which record boot opens, which
    // it reads from the header's name.
    await installMockApi(page, {
      sessions: [
        makeSessionWithTranscript({ id: "session-old", title: "旧会话", updatedAt: "2026-10-01T09:00:00.000Z" }),
        makeSessionWithTranscript({ id: "session-new", title: "最近的会话", updatedAt: "2026-10-02T09:00:00.000Z" }),
      ],
    });

    await page.goto("/");

    await expect(page.locator(".app-shell")).toBeVisible();
    // The newest Session is the one the composer is already writing into.
    await expect(page.locator(".task-head-title")).toHaveText("最近的会话");
    await expect(page.locator(".side-session-name", { hasText: "最近的会话" })).toBeVisible();
    await expect(page.getByRole("navigation", { name: "ScienceDiscovery" })).toBeVisible();
  });

  test("with an empty workspace asks for the inbox and shows the welcome page", async ({
    page,
  }) => {
    const mock = await installMockApi(page, { projects: [], sessions: [] });

    await page.goto("/");

    await expect(page.locator(".app-shell")).toBeVisible();
    // A fresh install opens with no Projects at all: the first conversation
    // lands in the inbox instead, which the app asks for rather than invents
    // a Project the user never made.
    await expect
      .poll(() => mock.calls.filter((call) => call.method === "POST" && call.path === "/api/inbox"))
      .toHaveLength(1);
    expect(mock.calls.some((call) => call.method === "POST" && call.path === "/api/projects")).toBe(false);
    await expect(page.getByText("还没有项目", { exact: true })).toBeVisible();
    await expect(page.getByText("还没有会话", { exact: true })).toBeVisible();
    // No Session yet: the composer stands on the welcome page rather than an
    // empty transcript.
    await expect(page.getByRole("heading", { name: "ScienceDiscovery" })).toBeVisible();
  });
});

test.describe("when boot cannot finish", () => {
  test("an unreachable service shows the offline screen and retries", async ({ page }) => {
    await installMockApi(page, { healthStatus: 503 });

    await page.goto("/");

    await expect(page.getByRole("heading", { name: "连不上本地服务" })).toBeVisible();
    await expect(page.getByText("没有收到本地服务的响应", { exact: false })).toBeVisible();
    await expect(page.getByRole("button", { name: "重试" })).toBeVisible();
    await expect(page.locator(".app-shell")).toHaveCount(0);
  });

  test("a refused credential is forgotten and the token form says why", async ({ page }) => {
    await installMockApi(page, { modelsStatus: 401 });

    await page.goto("/");

    // The page the reader lands on is the one the refusal came from: the local
    // token form, with the refusal shown in place rather than behind a link.
    await expect(page.getByRole("heading", { name: "连接本地服务" })).toBeVisible();
    await expect(page.locator(".login-token-rejected")).toHaveText(/本地服务拒绝了这份凭据/);
    // The rejected token must not be retried on the next reload.
    await expect
      .poll(() => page.evaluate((key) => localStorage.getItem(key), TOKEN_STORAGE_KEY))
      .toBeNull();
    await expect(page.locator(".app-shell")).toHaveCount(0);
  });

  test("a health probe ahead of the token gate does not need a credential", async ({ page }) => {
    const mock = await installMockApi(page, { sessions: [makeSession()] });

    await page.goto("/");

    await expect.poll(() => mock.calls.some((call) => call.path === "/api/health")).toBe(true);
    // The Project the fixture started with was adopted, not replaced.
    await expect(page.getByText(DEFAULT_PROJECT.name, { exact: true }).first()).toBeVisible();
  });
});
