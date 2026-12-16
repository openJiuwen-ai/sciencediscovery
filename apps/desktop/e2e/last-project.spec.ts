/**
 * E2E-META
 * Purpose: Prove the welcome page reopens in the Project the user last used and that 新建会话 keeps it.
 * Steps:
 *   1. Pick a Project from the welcome chip, reload, and read the chip back.
 *   2. Open a Session in a Project, click 新建会话, and assert the new Session belongs to that Project.
 *   3. Choose 无项目 and reload, asserting the welcome chip still shows no Project.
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

/**
 * The welcome page's Project chip, across a reload and across 新增会话.
 *
 * `last-project` keeps the concrete Project id in localStorage, with the inbox
 * id standing for an explicit 无项目. These cases drive the chip and the
 * server state, so the persistence is proved by what the next page shows and
 * where the next Session is written, not by reading the storage key itself.
 */
import { expect, test, type Page } from "@playwright/test";

import {
  DEFAULT_PROJECT,
  INBOX_PROJECT,
  TOKEN,
  TOKEN_STORAGE_KEY,
  installMockApi,
  makeSession,
  makeSessionWithTranscript,
} from "./fixtures.js";

const NO_PROJECT = "不在任何项目中";
const CHOOSE_PROJECT = "选择项目";

/** The chip marks a Project outside the list (the inbox, i.e. 无项目) with
 *  `is-placeholder`; its label is the interface's word for 会话, not the
 *  stored name, so the class is what distinguishes the two states. */
const chip = (page: Page) => page.locator(".composer-strip-project");

test.beforeEach(async ({ page }) => {
  await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [TOKEN_STORAGE_KEY, TOKEN] as const);
});

test("a Project picked on the welcome page is still in effect after a reload", async ({ page }) => {
  await installMockApi(page, { projects: [DEFAULT_PROJECT], sessions: [] });
  await page.goto("/");

  await expect(chip(page)).toHaveClass(/is-placeholder/u);

  await page.getByRole("button", { name: CHOOSE_PROJECT }).click();
  await page.getByRole("menuitem", { name: DEFAULT_PROJECT.name }).click();
  await expect(chip(page)).not.toHaveClass(/is-placeholder/u);
  await expect(chip(page).locator(".composer-strip-label")).toHaveText(DEFAULT_PROJECT.name);

  // Nothing is resumed here: there is no Session at all, so only the remembered
  // Project can keep the welcome page in it.
  await page.reload();
  await expect(chip(page).locator(".composer-strip-label")).toHaveText(DEFAULT_PROJECT.name);
});

test("新建会话 keeps the Project of the Session that was open", async ({ page }) => {
  const mock = await installMockApi(page, {
    projects: [DEFAULT_PROJECT],
    // The task header belongs to a Session with a transcript; an empty one is
    // the welcome page and draws no header (#2217).
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");
  await expect(page.locator(".task-head-title")).toHaveText("晶体结构分析");
  const before = mock.state.sessions.length;

  await page.getByRole("button", { name: "新建会话", exact: true }).click();

  await expect(chip(page).locator(".composer-strip-label")).toHaveText(DEFAULT_PROJECT.name);
  await expect.poll(() => mock.state.sessions.length).toBe(before + 1);
  expect(mock.state.sessions.at(-1)?.projectId).toBe(DEFAULT_PROJECT.id);
  expect(
    mock.calls.some((call) => call.method === "POST" && call.path === `/api/projects/${DEFAULT_PROJECT.id}/sessions`),
  ).toBe(true);
});

test("choosing 无项目 is still the choice after a reload", async ({ page }) => {
  // A titled Project Session is exactly what boot would otherwise resume. The
  // explicit 无项目 choice has to outrank it, and 新建会话 must stay in the inbox.
  const mock = await installMockApi(page, { projects: [DEFAULT_PROJECT], sessions: [makeSession()] });
  await page.goto("/");
  await expect(chip(page)).not.toHaveClass(/is-placeholder/u);

  const choose = page.getByRole("button", { name: CHOOSE_PROJECT });
  await choose.click();
  await page.getByRole("menuitem", { name: NO_PROJECT }).click();
  await expect(chip(page)).toHaveClass(/is-placeholder/u);

  await page.reload();
  await expect(chip(page)).toHaveClass(/is-placeholder/u);

  const before = mock.state.sessions.length;
  await page.getByRole("button", { name: "新建会话", exact: true }).click();
  await expect(chip(page)).toHaveClass(/is-placeholder/u);
  await expect.poll(() => mock.state.sessions.length).toBe(before + 1);
  expect(mock.state.sessions.at(-1)?.projectId).toBe(INBOX_PROJECT.id);
  expect(
    mock.calls.some((call) => call.method === "POST" && call.path === `/api/projects/${INBOX_PROJECT.id}/sessions`),
  ).toBe(true);
});
