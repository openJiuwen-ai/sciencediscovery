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

import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { expect, test } from "@playwright/test";

import {
  configureModelThroughFirstRunUi,
  createPackagedTestDirectory,
  ensureModelSelectedInWindow,
  launchPackagedClient,
  openNewSessionThroughUi,
  readConfiguredModelProfileId,
  resolvePackagedExecutable,
  skipBlocked,
  startLocalOpenAiStub,
  stubSaveDialog,
  type PackagedClientHandle,
} from "./support.ts";

const platformTargets = [
  {
    platform: "win32" as const,
    label: "windows-amd64",
    tags: ["@category:e2e", "@tier:l4", "@os:windows", "@arch:amd64", "@model:mock", "@sandbox:none"],
  },
  {
    platform: "darwin" as const,
    label: "macos-arm64",
    tags: ["@category:e2e", "@tier:l4", "@os:macos", "@arch:arm64", "@model:mock", "@sandbox:seatbelt"],
  },
] as const;

for (const target of platformTargets) {
  test.describe(`packaged-electron-smoke (${target.label})`, { tag: [...target.tags] }, () => {
    /**
     * E2E-META
     * Purpose: Verify cold-start first-run wizard renders in an isolated userData directory on the packaged Electron client.
     * Steps:
     *   1. Launch the packaged ScienceDiscovery Electron binary with a fresh SD_SHELL_USER_DATA_DIR.
     *   2. Verify Electron isolates app.getPath("userData") to the test directory and opens the wizard/loading window.
     *   3. Close the application cleanly and verify no crash occurred.
     * Environment: Packaged Windows NSIS install or macOS .app bundle; isolated temporary userData directory.
     * Type: mocked
     * LLM: none
     * WebSearch: none
     * PaperSources: none
     * MCP: none
     * OtherExternal: none
     * Credentials: none
     * CostSideEffects: Temporary userData directory removed in teardown.
     */
    test(`[${target.label}] cold-start isolates userData and opens first-run wizard`, async ({}, info) => {
      if (process.platform !== target.platform) {
        skipBlocked(info, `requires ${target.platform} host (current: ${process.platform})`);
      }
      if (!resolvePackagedExecutable()) {
        skipBlocked(info, "packaged Electron executable not found; set SD_E2E_ELECTRON_EXE");
      }

      let client: PackagedClientHandle | undefined;
      const stub = await startLocalOpenAiStub({ replyText: "WIZARD_PROBE_OK" });
      try {
        client = await launchPackagedClient({ skipWizard: false, portEpoch: 5 });
        const reportedUserData = await client.app.evaluate(async ({ app }) => app.getPath("userData"));
        expect(reportedUserData.toLowerCase()).toBe(client.userDataDir.toLowerCase());
        await client.window.waitForLoadState("domcontentloaded");
        const title = await client.window.title();
        expect(title.length).toBeGreaterThan(0);

        // If the wizard exposes model API inputs, verify a local loopback stub model
        // can be filled into the form without requiring external credentials.
        const baseUrlInput = client.window.locator("input[name='baseUrl'], input[placeholder*='http']").first();
        if (await baseUrlInput.isVisible({ timeout: 5_000 }).catch(() => false)) {
          await baseUrlInput.fill(stub.baseUrl);
          const tokenInput = client.window.locator("input[type='password'], input[name='apiToken']").first();
          if (await tokenInput.isVisible().catch(() => false)) {
            await tokenInput.fill(stub.apiToken);
          }
          expect(await baseUrlInput.inputValue()).toBe(stub.baseUrl);
        }
      } finally {
        await client?.close();
        client?.cleanup();
        await stub.stop().catch(() => undefined);
      }
    });

    /**
     * E2E-META
     * Purpose: Verify the packaged Electron client boots its embedded backend stack, loads the real Desktop frontend UI, drives a full UI conversation turn (type in composer -> click Send -> verify streamed reply on screen -> open Settings & Workspace panel -> reload persistence), and quits cleanly.
     * Steps:
     *   1. Launch the packaged client with isolated data and wait for the embedded stack and Desktop UI.
     *   2. Configure and test a local stub model in the first-run UI, then create a Session with the sidebar button.
     *   3. Type a prompt into the Electron window composer, click Send, and assert the stub model reply renders visibly on screen.
     *   4. Open the Settings dialog and Workspace panel inside the Electron window, verify native save-dialog stubbing, reload the window to assert transcript persistence, and capture step screenshots.
     *   5. Quit cleanly and confirm the embedded API endpoint stops responding (no orphan stack).
     * Environment: Packaged Windows NSIS install or macOS .app bundle with the embedded stack.
     * Type: mocked
     * LLM: Local deterministic loopback stub model (test/contract/stub-model.mjs).
     * WebSearch: none
     * PaperSources: none
     * MCP: none
     * OtherExternal: Loopback only.
     * Credentials: Generated local-access-token in isolated dataDir.
     * CostSideEffects: Temporary userData, dataDir and export directory removed in teardown.
     */
    test(`[${target.label}] embedded stack boots, drives real Electron UI turn, and quits cleanly`, async ({}, info) => {
      if (process.platform !== target.platform) {
        skipBlocked(info, `requires ${target.platform} host (current: ${process.platform})`);
      }
      if (!resolvePackagedExecutable()) {
        skipBlocked(info, "packaged Electron executable not found; set SD_E2E_ELECTRON_EXE");
      }

      const workRoot = createPackagedTestDirectory("l4-");
      const userDataDir = join(workRoot, "userData");
      const dataDir = join(workRoot, "data");
      const exportDir = join(workRoot, "exports");
      mkdirSync(exportDir, { recursive: true });

      const stub = await startLocalOpenAiStub({
        replyText: "PACKAGED_ELECTRON_SMOKE_OK",
      });

      let client: PackagedClientHandle | undefined;
      let primaryError: unknown;
      try {
        client = await launchPackagedClient({
          skipWizard: true,
          portEpoch: 6,
          userDataDir,
          dataDir,
        });

        expect(client.apiToken.length, "embedded stack should generate a local access token").toBeGreaterThan(0);

        const headers = {
          authorization: `Bearer ${client.apiToken}`,
          "content-type": "application/json",
        };
        const healthRes = await fetch(`${client.apiOrigin}/health`, { headers });
        expect(healthRes.ok).toBe(true);
        const health = (await healthRes.json()) as { status?: string };
        expect(["ok", "degraded"]).toContain(health.status);

        // Step 1: Wait for the Electron window to leave loading.html and configure the model
        // from scratch through the real first-run UI (no POST /api/models shortcut).
        const win = client.window;
        await win.waitForURL((url) => url.origin === client!.apiOrigin, { timeout: 90_000 });
        await win.evaluate(() => {
          localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN");
          localStorage.setItem("sciencediscovery-desktop:guide", "1");
        });
        await win.reload({ waitUntil: "domcontentloaded" });
        await win.screenshot({ path: info.outputPath("00-electron-first-run-model-gate.png") });

        await configureModelThroughFirstRunUi(win, {
          baseUrl: stub.baseUrl,
          token: stub.apiToken,
          model: stub.model,
        });

        // A clean workspace may have no Sessions until the first click.
        const settingsBtn = win.getByRole("button", { name: "设置", exact: true });
        await expect(settingsBtn).toBeVisible({ timeout: 30_000 });
        await win.screenshot({ path: info.outputPath("01-electron-ui-loaded.png") });

        await openNewSessionThroughUi(win);
        await expect(win.getByRole("heading", { name: "ScienceDiscovery" })).toBeVisible({ timeout: 15_000 });

        // Step 2: Wait for the composer and send the prompt.
        const modelProfileId = await readConfiguredModelProfileId(client, stub.model);
        await ensureModelSelectedInWindow(win, modelProfileId);
        const promptText = "Verify packaged Electron client UI end-to-end";
        const composer = win.locator("#composer-textarea");
        await expect(composer).toBeVisible({ timeout: 20_000 });
        await expect(composer).toBeEnabled({ timeout: 30_000 });

        await composer.click();
        await composer.fill(promptText);
        await expect(composer).toHaveValue(promptText);
        const sendBtn = win.getByRole("button", { name: "发送", exact: true });
        await expect(sendBtn).toBeEnabled({ timeout: 20_000 });
        await composer.press("Enter");

        // Step 3: Assert the streamed stub-model reply renders on screen inside the Electron window
        await expect(win.getByText("PACKAGED_ELECTRON_SMOKE_OK").first()).toBeVisible({ timeout: 60_000 });
        await win.screenshot({ path: info.outputPath("02-electron-ui-replied.png") });

        // Step 4: Open Settings dialog & Workspace panel inside the real Electron window
        // The workspace panel toggle is intentionally omitted below 1101 CSS pixels.
        await client.app.evaluate(({ BrowserWindow }) => {
          const window = BrowserWindow.getAllWindows()[0];
          if (!window) throw new Error("Packaged Electron window is unavailable");
          window.setSize(1600, 1000);
        });
        await win.waitForFunction(() => window.innerWidth >= 1208, undefined, { timeout: 15_000 });
        await settingsBtn.click();
        const settingsDialog = win.getByRole("dialog", { name: "设置", exact: true });
        await expect(settingsDialog).toBeVisible();
        await win.screenshot({ path: info.outputPath("03-electron-ui-settings.png") });
        await win.keyboard.press("Escape");
        await expect(settingsDialog).toBeHidden();

        const panel = win.locator(".workspace-panel");
        if (!(await panel.isVisible())) {
          const workspaceBtn = win.getByRole("button", { name: "工作区面板", exact: true });
          await expect(workspaceBtn, "wide desktop viewport should expose the workspace panel toggle").toBeVisible();
          await workspaceBtn.click();
        }
        await expect(panel).toBeVisible();
        await win.screenshot({ path: info.outputPath("04-electron-ui-workspace.png") });

        // Step 5: Reload the Electron window and assert the UI reply persists from the embedded backend
        await win.reload({ waitUntil: "domcontentloaded" });
        await expect(win.getByText("PACKAGED_ELECTRON_SMOKE_OK").first()).toBeVisible({ timeout: 30_000 });
        await win.screenshot({ path: info.outputPath("05-electron-ui-reloaded.png") });

        // Step 6: Verify main-process native dialog stubbing works cleanly (for export-sink tests)
        const targetExportPath = join(exportDir, "smoke-export.zip");
        await stubSaveDialog(client.app, targetExportPath);
        const stubbedResult = await client.app.evaluate(async ({ dialog }) => dialog.showSaveDialog({}));
        expect(stubbedResult.canceled).toBe(false);
        expect(stubbedResult.filePath).toBe(targetExportPath);

        // Verify wizard state persisted in isolated userData
        expect(existsSync(join(userDataDir, "wizard-state.json"))).toBe(true);
        const savedWizard = JSON.parse(readFileSync(join(userDataDir, "wizard-state.json"), "utf8")) as {
          dataDir?: string;
        };
        expect(savedWizard.dataDir).toBe(dataDir);

        // Step 7: Clean quit and verify embedded API terminates (no orphan process)
        const apiOrigin = client.apiOrigin;
        await client.close();
        client = undefined;

        let stillAlive = true;
        for (let i = 0; i < 30; i += 1) {
          try {
            await fetch(`${apiOrigin}/health`, { signal: AbortSignal.timeout(1_000) });
            await new Promise((r) => setTimeout(r, 500));
          } catch {
            stillAlive = false;
            break;
          }
        }
        expect(stillAlive, "embedded API should shut down cleanly after Electron quits").toBe(false);
      } catch (error) {
        primaryError = error;
        throw error;
      } finally {
        const cleanupErrors: unknown[] = [];
        try { await client?.close(); } catch (error) { cleanupErrors.push(error); }
        try { await stub.stop(); } catch (error) { cleanupErrors.push(error); }
        try {
          rmSync(workRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
        } catch (error) { cleanupErrors.push(error); }
        if (cleanupErrors.length) {
          console.error("Packaged smoke cleanup failures:", cleanupErrors);
          if (!primaryError) throw new AggregateError(cleanupErrors, "Packaged smoke cleanup failed");
        }
      }
    });
  });
}
