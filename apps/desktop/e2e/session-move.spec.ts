/**
 * E2E-META
 * Purpose: Move a Session between 会话 (the inbox) and a Project from the Session row menu.
 * Steps:
 *   1. Open the Desktop browser entry and move an inbox Session into a Project.
 *   2. Assert the sidebar moves the row, the mock received the move, and a reload keeps it.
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
// Licensed under the Apache License, Version 2.0 (the "License");

import { expect, test, type Page } from "@playwright/test";

import { DEFAULT_PROJECT, INBOX_PROJECT, TOKEN, TOKEN_STORAGE_KEY, installMockApi, makeSession } from "./fixtures.js";

const SECOND_PROJECT = { ...DEFAULT_PROJECT, id: "project-2", name: "蛋白质组学" };

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

async function chooseMoveTarget(page: Page, row: ReturnType<Page["locator"]>, target: string) {
  await row.hover();
  await row.getByRole("button", { name: "会话菜单", exact: true }).click();
  const move = page.getByRole("menuitem", { name: "移动到项目", exact: true });
  await expect(move).toBeVisible();
  await move.click();
  await page.getByRole("menuitem", { name: target, exact: true }).click();
}

test("an inbox Session moves into a Project and stays there after reload", async ({ page }) => {
  const mock = await installMockApi(page, {
    projects: [DEFAULT_PROJECT, SECOND_PROJECT],
    sessions: [makeSession({ id: "session-inbox", projectId: INBOX_PROJECT.id, title: "快速探索" })],
  });
  await page.goto("/");

  const inboxRow = page.locator(".side-row.side-sub", { hasText: "快速探索" });
  await expect(inboxRow).toBeVisible();
  await chooseMoveTarget(page, inboxRow, "蛋白质组学");

  await expect.poll(() => mock.state.sessions.find((entry) => entry.id === "session-inbox")?.projectId).toBe("project-2");
  expect(mock.calls.some((call) =>
    call.method === "POST"
    && call.path === "/api/sessions/session-inbox/move"
    && call.body?.includes("project-2") === true)).toBe(true);
  // The row leaves 会话 and appears under the target Project's fold.
  await expect(page.locator(".side-row.side-sub", { hasText: "快速探索" })).toHaveCount(1);
  const projectFold = page.locator(".side-row.side-project", { hasText: "蛋白质组学" });
  await expect(projectFold.locator("..").locator(".side-row.side-sub", { hasText: "快速探索" })).toBeVisible();

  await page.reload();
  await expect(page.locator(".side-row.side-project", { hasText: "蛋白质组学" })
    .locator("..").locator(".side-row.side-sub", { hasText: "快速探索" })).toBeVisible();
});

test("a Project's Session can be moved back to 会话", async ({ page }) => {
  const mock = await installMockApi(page, {
    projects: [DEFAULT_PROJECT, SECOND_PROJECT],
    sessions: [makeSession({ id: "session-project", projectId: "project-2", title: "项目里的会话" })],
  });
  await page.goto("/");

  const row = page.locator(".side-row.side-sub", { hasText: "项目里的会话" });
  await expect(row).toBeVisible();
  await chooseMoveTarget(page, row, "会话");

  await expect.poll(() => mock.state.sessions.find((entry) => entry.id === "session-project")?.projectId).toBe(INBOX_PROJECT.id);
  await expect(page.locator(".side-row.side-project", { hasText: "蛋白质组学" })
    .locator("..").locator(".side-row.side-sub", { hasText: "项目里的会话" })).toHaveCount(0);
  await expect(page.locator(".side-row.side-sub", { hasText: "项目里的会话" })).toBeVisible();
});
