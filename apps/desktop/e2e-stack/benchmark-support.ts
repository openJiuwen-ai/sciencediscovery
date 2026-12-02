// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import { expect, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { DESKTOP_UI_TIMEOUT, desktopUi } from "../e2e-real/support.js";

/** The stack-backed research journeys use the same Desktop browser boundary. */
export {
  API_ORIGIN,
  api,
  openProjectSession,
  requireRealEnv,
  requireRealStack,
  seedToken,
  sendUserMessage,
  test,
} from "../e2e-real/benchmark-support.js";

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

export async function openDisclosure(disclosure: Locator): Promise<void> {
  if (await disclosure.getAttribute("open", { timeout: DESKTOP_UI_TIMEOUT }) === null) {
    await disclosure.locator(":scope > summary").click({ timeout: DESKTOP_UI_TIMEOUT });
  }
}

export async function desktopArtifacts(page: Page): Promise<Locator> {
  return desktopUi("open Desktop artifact panel", async () => {
    const panel = page.locator(".workspace-panel");
    if (!await panel.isVisible()) {
      await page.getByRole("button", { name: /^(Workspace panel|工作区面板)$/ }).click({ timeout: DESKTOP_UI_TIMEOUT });
    }
    await panel.getByRole("tab", { name: /^(Artifacts|产物)$/ }).click({ timeout: DESKTOP_UI_TIMEOUT });
    const headers = panel.locator(".panel-output-head");
    await expect(headers.first()).toBeVisible({ timeout: DESKTOP_UI_TIMEOUT });
    for (const header of await headers.all()) {
      if (await header.getAttribute("aria-expanded", { timeout: DESKTOP_UI_TIMEOUT }) === "false") {
        await header.click({ timeout: DESKTOP_UI_TIMEOUT });
      }
    }
    return panel;
  });
}

export async function openRunActivity(page: Page): Promise<Locator> {
  return desktopUi("open Desktop run activity", async () => {
    const fold = page.locator(".message.assistant details.run-fold").last();
    await openDisclosure(fold);
    return fold;
  });
}

/** Block external browser traffic for mocked Desktop stack journeys. */
export async function blockNonLocalRequests(context: BrowserContext): Promise<void> {
  await context.route("**/*", route => {
    if (LOCAL_HOSTS.has(new URL(route.request().url()).hostname)) return route.continue();
    return route.abort("blockedbyclient");
  });
  await context.routeWebSocket(() => true, async webSocket => {
    if (LOCAL_HOSTS.has(new URL(webSocket.url()).hostname)) {
      webSocket.connectToServer();
      return;
    }
    await webSocket.close({ code: 1008, reason: "Non-local WebSocket blocked by mocked Desktop E2E policy" });
  });
}
