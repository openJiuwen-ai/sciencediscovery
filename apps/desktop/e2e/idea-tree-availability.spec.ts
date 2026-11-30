/**
 * E2E-META
 * Purpose: Prove that the Idea Tree parameters card reports a stopped Evolve sidecar instead of drawing stored defaults, and that an open conversation whose detail is still loading is not reported as missing.
 * Steps:
 *   1. Open a Desktop session through the mocked API fixture.
 *   2. Open 会话设置 › 研究思路树 and read the parameters card.
 *   3. With the Evolve status not ready, assert the alert replaces the five fields and the global values.
 *   4. With the session detail request held open, assert the card does not ask for a conversation and its confirm stays pressable.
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
// you may not use this file except in compliance with the License.

import { expect, test, type Page, type TestInfo } from "@playwright/test";

import { TOKEN, TOKEN_STORAGE_KEY, installMockApi, makeSession } from "./fixtures.js";

const LOCALE_KEY = "sciencediscovery-desktop:locale";
const SESSION_TITLE = "晶体结构分析";

/** The two locales' copy for the card under test, read from the product's own
 *  dictionaries rather than invented here. */
const COPY = {
  zh: {
    settings: "会话设置",
    ideaTree: "研究思路树",
    title: "研究思路树参数",
    unavailable: "研究思路树服务尚未就绪：请先启动 Evolve 服务，再回来查看。",
    hintStart: "确认后把这套参数用于当前会话",
    noSession: "打开一个会话后，才能只给本次会话改参数。",
    globalDepth: "全局：5",
  },
  en: {
    settings: "Session settings",
    ideaTree: "idea-tree",
    title: "Idea Tree parameters",
    unavailable: "The Idea Tree service is not ready: start the Evolve service and come back.",
    hintStart: "Confirming applies these values to this conversation",
    noSession: "Open a conversation to change the settings for it alone.",
    globalDepth: "Global: 5",
  },
} as const;

async function screenshot(page: Page, testInfo: TestInfo, name: string): Promise<void> {
  await page.screenshot({ animations: "disabled", path: testInfo.outputPath(name) });
}

async function openSession(page: Page): Promise<void> {
  await page.locator(".side-session").filter({ hasText: SESSION_TITLE }).click();
  await expect(page.locator(".composer-settings")).toBeVisible();
}

async function openParametersCard(page: Page, text: (typeof COPY)["zh" | "en"]) {
  await page.getByRole("button", { name: text.settings }).click();
  await page.locator(".session-menu").getByRole("button", { name: text.ideaTree }).click();
  const card = page.getByRole("dialog", { name: text.title });
  await expect(card).toBeVisible();
  return card;
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

for (const locale of ["zh", "en"] as const) {
  const text = COPY[locale];
  const en = locale === "en";

  test(`${locale}: the parameters card reports a stopped sidecar instead of the stored defaults`, { tag: "@mocked" }, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    if (en) await page.addInitScript((key) => localStorage.setItem(key, "en"), LOCALE_KEY);
    await installMockApi(page, {
      sessions: [makeSession({ messages: [{ id: "m1", role: "user", content: "看看晶体结构", createdAt: "2026-10-01T08:00:00.000Z" }] })],
      evolveStatus: { canInitialize: true, state: "not_initialized" },
    });
    await page.goto("/");
    await openSession(page);
    const card = await openParametersCard(page, text);
    await screenshot(page, testInfo, `unavailable-${locale}.png`);

    const alert = card.getByRole("alert");
    await expect(alert).toHaveText(text.unavailable);
    for (const label of ["Research template", "Maximum depth", "Maximum nodes", "研究模板", "最大深度", "最大节点数"]) {
      await expect(card.getByLabel(label)).toHaveCount(0);
    }
    await expect(card.getByText(text.globalDepth)).toHaveCount(0);
    // Nothing is written in this state, so the "confirming applies these
    // values" hint must be gone rather than contradict the alert.
    await expect(card.getByText(text.hintStart)).toHaveCount(0);
    // The global write is disabled for as long as the card stays unavailable.
    // A cancel-class button had no disabled rule, so it kept the enabled
    // border, text and pointer and read as a pressable no-op.
    const globalSave = card.getByRole("button", { name: en ? "Overwrite the global settings" : "覆盖全局设置" });
    await expect(globalSave).toBeDisabled();
    await expect(globalSave).toHaveCSS("cursor", "not-allowed");
    await expect(globalSave).toHaveCSS("color", "rgb(194, 194, 194)");
    await expect(globalSave).toHaveCSS("background-color", "rgb(240, 240, 240)");
    await expect(globalSave).toHaveCSS("border-color", "rgb(219, 219, 219)");
  });

  test(`${locale}: an open conversation whose detail is still loading keeps its parameters card`, { tag: "@mocked" }, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    if (en) await page.addInitScript((key) => localStorage.setItem(key, "en"), LOCALE_KEY);
    const mock = await installMockApi(page, {
      sessions: [makeSession({ messages: [{ id: "m1", role: "user", content: "看看晶体结构", createdAt: "2026-10-01T08:00:00.000Z" }] })],
      hold: { method: "GET", path: /^\/api\/sessions\/session-1$/u },
    });
    await page.goto("/");
    // The click sets the open conversation id, but its record stays in flight.
    await page.locator(".side-session").filter({ hasText: SESSION_TITLE }).click();
    try {
      const card = await openParametersCard(page, text);
      await screenshot(page, testInfo, `open-session-loading-${locale}.png`);
      await expect(card.getByText(text.noSession)).toHaveCount(0);
      await expect(card.getByRole("button", { name: en ? "Confirm" : "确认" })).toBeEnabled();
    } finally {
      mock.release();
    }
  });
}
