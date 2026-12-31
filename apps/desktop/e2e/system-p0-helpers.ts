// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import type { Locator, Page } from "@playwright/test";

import { scriptedModel } from "../../../test/helpers/journeys.ts";
import { expect, type InstalledProduct } from "./installed-fixture.js";

export type Product = InstalledProduct;

export const P0_TAGS = [
  "@isolation:global",
  "@category:st",
  "@os:windows",
  "@arch:amd64",
  "@model:mock",
  "@mocked",
] as const;

export type Stub = Awaited<ReturnType<typeof scriptedModel>>;
export type SessionRef = { id: string; projectId: string; title: string };

/** Ensure the installed client page is ready with consistent viewport. */
export async function prepareDesktopPage(page: Page, _product: Product): Promise<void> {
  await page.setViewportSize({ width: 1440, height: 900 });
  page.setDefaultTimeout(30_000);
  page.setDefaultNavigationTimeout(60_000);
}

/** Create an isolated project + session bound to a scripted model stub. */
export async function createBoundSession(
  product: Product,
  stub: Stub,
  label: string,
  options?: { approvalMode?: string; skillIds?: string[]; forceStub?: boolean },
): Promise<{ modelId: string; session: SessionRef }> {
  let modelId = product.model.id;
  if (!process.env.E2E_LLM_BASE_URL || options?.forceStub) {
    const model = await product.api("/api/models", {
      apiProtocol: "openai-chat-completions",
      apiToken: "p0-test-token",
      baseUrl: stub.baseUrl,
      model: `p0-${label}`,
      name: `P0 ${label} ${randomUUID().slice(0, 6)}`,
    });
    modelId = model.id as string;
  }
  const title = `P0-${label}-${randomUUID().slice(0, 6)}`;
  const created = await product.api("/api/projects", { name: `Project-${title}` });
  const sessionId = created.firstSession.id as string;
  await product.api(`/api/sessions/${sessionId}`, {
    enabledSkillIds: options?.skillIds ?? [],
    modelId,
    skillSelectionMode: "selected",
    title,
  }, "PATCH");
  await product.api(`/api/sessions/${sessionId}`, {
    approvalMode: options?.approvalMode ?? "always_allow",
  }, "PATCH");
  return {
    modelId,
    session: { id: sessionId, projectId: created.project.id as string, title },
  };
}

/** Open a specific session in the installed Desktop UI via sidebar selection. */
export async function openSession(page: Page, product: Product, session: SessionRef): Promise<void> {
  if (!page.url().startsWith(product.desktop)) await page.goto(product.desktop);
  await expect(page.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
  const main = page.locator("main.main-area");
  const isTarget = async () => (await main.getAttribute("data-session-id")) === session.id;
  if (await isTarget()) return;
  const row = page.locator(".side-session").filter({ hasText: session.title }).first();
  if (!(await row.isVisible().catch(() => false))) {
    await page.reload();
    await expect(page.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
  }
  await expect.poll(async () => await isTarget() || await row.isVisible(), { timeout: 60_000 }).toBe(true);
  if (!await isTarget()) await row.click();
  await expect(main).toHaveAttribute("data-session-id", session.id, { timeout: 60_000 });
  await expect(main).toHaveAttribute("aria-busy", "false", { timeout: 30_000 });
}

/** Open 设置 dialog and navigate to a named settings tab or rail group. */
export async function openSettingsTab(page: Page, product: Product, groupLabel: string): Promise<Locator> {
  if (!page.url().startsWith(product.desktop)) await page.goto(product.desktop);
  const railMap: Record<string, string> = { "MCP 服务器": "MCP", "MCP": "MCP", "技能": "技能", "专家": "专家" };
  const settings = page.locator('.rail-item[data-guide="settings"]');
  await expect(settings).toBeVisible({ timeout: 60_000 });
  if (railMap[groupLabel]) {
    await page.locator(".rail").getByRole("button", { name: railMap[groupLabel], exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "设置", exact: true });
    await expect(dialog).toBeVisible();
    return dialog;
  }
  await settings.click();
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  await expect(dialog).toBeVisible();
  const navBtn = dialog.getByRole("button", { name: groupLabel, exact: true }).first();
  await navBtn.click();
  return dialog;
}

/** Close 设置 dialog via close button or Escape. */
export async function closeSettings(page: Page, dialog: Locator): Promise<void> {
  for (let i = 0; i < 3; i++) {
    if ((await dialog.count()) === 0) return;
    const closeBtn = dialog.getByRole("button", { name: "关闭设置" }).first();
    if (await closeBtn.isVisible().catch(() => false)) {
      await closeBtn.click();
    } else {
      await page.keyboard.press("Escape");
    }
    await page.waitForTimeout(300);
  }
  await expect(dialog).toHaveCount(0);
}

/** Send a prompt through the composer and wait for the persisted run terminal status. */
export async function sendAndWaitForRun(
  page: Page,
  product: Product,
  sessionId: string,
  text: string,
  timeoutMs = 180_000,
): Promise<{ error?: string; id: string; status: string }> {
  const beforeRuns = await product.api(`/api/sessions/${sessionId}/runs`) as Array<{ id: string }>;
  const beforeIds = new Set(beforeRuns.map((item) => item.id));

  const composer = page.locator("#composer-textarea");
  await expect(composer).toBeVisible();
  await composer.fill(text);
  if ((await composer.inputValue()) !== text) await composer.fill(text);
  const sendBtn = page.getByRole("button", { name: "发送", exact: true });
  await expect(sendBtn).toBeEnabled({ timeout: 30_000 });

  const posted = page.waitForResponse((response) => (
    response.request().method() === "POST"
    && new URL(response.url()).pathname === `/api/sessions/${sessionId}/messages`
  ));
  await sendBtn.click();
  const response = await posted;
  expect(response.ok()).toBe(true);

  let terminal: { error?: string; id: string; status: string } | undefined;
  await expect.poll(async () => {
    const runs = await product.api(`/api/sessions/${sessionId}/runs`) as Array<{ error?: string; id: string; status: string }>;
    const found = runs.find((item) => !beforeIds.has(item.id));
    if (!found || found.status === "queued" || found.status === "running" || found.status === "blocked") return false;
    terminal = found;
    return true;
  }, { timeout: timeoutMs }).toBe(true);
  return terminal!;
}
