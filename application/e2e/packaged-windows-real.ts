// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, type Locator, type Page, type Response, type TestInfo } from "@playwright/test";

import {
  PACKAGED_L5_CLIENT_STARTUP_TIMEOUT_MS,
  PACKAGED_L5_MODEL_CATALOG_READY_MESSAGE,
  PACKAGED_L5_MODEL_CATALOG_READY_TIMEOUT_MS,
  PACKAGED_L5_MODEL_CATALOG_REQUEST_TIMEOUT_MS,
  waitForModelCatalogReady,
} from "./packaged-l5-timeouts.ts";

import {
  configureModelThroughFirstRunUi,
  configureModelThinkingThroughSettingsUi,
  createPackagedTestDirectory,
  ensureFullAccessPermission,
  ensureModelSelectedInWindow,
  launchPackagedClient,
  openNewSessionThroughUi,
  readConfiguredModelProfileId,
  requireRealLlmCredentials,
  resolvePackagedExecutable,
  skipBlocked,
  type PackagedClientHandle,
} from "./support.ts";

export async function prepareElectronRealSession(
  info: TestInfo,
  { expectEmptyModels = false, startupTimeoutMs = PACKAGED_L5_CLIENT_STARTUP_TIMEOUT_MS }: {
    expectEmptyModels?: boolean;
    startupTimeoutMs?: number;
  } = {},
): Promise<{
  client: PackagedClientHandle;
  headers: Record<string, string>;
  workRoot: string;
  modelProfileId: string;
}> {
  if (process.platform !== "win32") {
    skipBlocked(info, `requires win32 host (current: ${process.platform})`);
  }
  if (!resolvePackagedExecutable()) {
    skipBlocked(info, "packaged Electron executable not found; set SD_E2E_ELECTRON_EXE");
  }
  const creds = requireRealLlmCredentials(info);

  const workRoot = createPackagedTestDirectory("l5-");
  const userDataDir = join(workRoot, "userData");
  const dataDir = join(workRoot, "data");
  mkdirSync(userDataDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  let ownedClient: PackagedClientHandle | undefined;
  try {
    const client = await launchPackagedClient({
      skipWizard: true,
      windowsL5: info,
      userDataDir,
      dataDir,
      startupTimeoutMs,
      windowSize: { width: 1_440, height: 960 },
    });
    ownedClient = client;

    const headers = {
      authorization: `Bearer ${client.apiToken}`,
      "content-type": "application/json",
    };

    // Start from an empty model catalog and configure the real LLM end-to-end
    // through the real Electron first-run UI (no POST /api/models shortcut).
    const win = client.window;
    await win.waitForURL((url) => url.origin === client.apiOrigin, { timeout: 90_000 });
    await win.evaluate(() => {
      localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN");
      localStorage.setItem("sciencediscovery-desktop:guide", "1");
    });
    if (expectEmptyModels) {
      // Public health can be ready just before the authenticated model catalog.
      const modelCatalog = await waitForModelCatalogReady({
        apiOrigin: client.apiOrigin,
        headers,
        request: (url, init) => win.request.get(url, init),
        message: PACKAGED_L5_MODEL_CATALOG_READY_MESSAGE,
        timeoutMs: PACKAGED_L5_MODEL_CATALOG_READY_TIMEOUT_MS,
        requestTimeoutMs: PACKAGED_L5_MODEL_CATALOG_REQUEST_TIMEOUT_MS,
      });
      expect(modelCatalog.status, PACKAGED_L5_MODEL_CATALOG_READY_MESSAGE).toBe(200);
      expect(modelCatalog.catalog, "The test must start with an empty model catalog").toEqual([]);
    }
    await win.reload({ waitUntil: "domcontentloaded" });

    await configureModelThroughFirstRunUi(win, creds);
    const modelProfileId = await readConfiguredModelProfileId(client, creds.model);
    await configureModelThinkingThroughSettingsUi(win, creds.model, "low");
    await expect(win.getByRole("button", { name: "设置", exact: true })).toBeVisible({ timeout: 30_000 });

    return { client, headers, workRoot, modelProfileId };
  } catch (error) {
    await ownedClient?.close().catch(cleanupError => console.error("Could not close L5 client:", cleanupError));
    try {
      rmSync(workRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
    } catch (cleanupError) {
      console.error("Could not remove L5 test data:", cleanupError);
    }
    throw error;
  }
}

export async function openWorkspacePanel(win: Page): Promise<void> {
  const panel = win.locator(".workspace-panel");
  const button = win.getByRole("button", { name: "工作区面板" });
  await expect.poll(
    async () => {
      if (await panel.isVisible().catch(() => false)) return true;
      if (await button.isVisible().catch(() => false)) {
        await button.click().catch(() => undefined);
      } else {
        const viewport = await win.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
        throw new Error(`Workspace panel entry is unavailable at ${viewport.width}x${viewport.height}; expected window width >= 1101 CSS px.`);
      }
      return await panel.isVisible().catch(() => false);
    },
    { timeout: 60_000, intervals: [500, 1_000, 2_000] },
  ).toBe(true);
}

export async function openWorkspaceArtifacts(win: Page): Promise<Locator> {
  await openWorkspacePanel(win);
  const panel = win.locator(".workspace-panel");
  const artifacts = panel.getByRole("tab", { name: "产物", exact: true });
  if (await artifacts.getAttribute("aria-selected", { timeout: 20_000 }) !== "true") {
    await artifacts.click();
  }
  await expect(artifacts).toHaveAttribute("aria-selected", "true");
  return panel;
}

export async function openNewDraftAndSubmit(
  win: Page, modelProfileId: string, prompt: string, beforeSubmit?: () => Promise<void>,
): Promise<Response> {
  await openNewSessionThroughUi(win);
  await expect(win.getByRole("heading", { name: "ScienceDiscovery" })).toBeVisible({ timeout: 15_000 });

  const composer = win.locator("#composer-textarea");
  await expect(composer).toBeVisible({ timeout: 20_000 });
  await expect(composer).toBeEnabled({ timeout: 30_000 });
  await ensureModelSelectedInWindow(win, modelProfileId);

  // Switch the Session's permission mode pill from "请求批准" to "完全访问" (always_allow)
  // directly in the Electron UI so autonomous L5 tool runs do not block on permission cards.
  await ensureFullAccessPermission(win);
  await beforeSubmit?.();

  // Model and permission changes can rerender the draft composer. Wait for the
  // settled, enabled editor after those changes, then verify and submit the text.
  await expect(composer).toBeVisible({ timeout: 20_000 });
  await expect(composer).toBeEnabled({ timeout: 30_000 });
  await composer.click();
  await composer.fill(prompt);
  await expect(composer).toHaveValue(prompt, { timeout: 20_000 });
  const sendBtn = win.getByRole("button", { name: "发送", exact: true });
  await expect(sendBtn).toBeEnabled({ timeout: 20_000 });
  const messageResponsePromise = win.waitForResponse(response =>
    response.request().method() === "POST"
      && /\/api\/sessions\/[^/]+\/messages$/.test(new URL(response.url()).pathname),
  { timeout: 60_000 });
  await composer.press("Enter");
  const messageResponse = await messageResponsePromise;
  expect(messageResponse.status()).toBe(200);
  return messageResponse;
}
