// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P15 Dimension 10 Windows NSIS install/upgrade/uninstall lifecycle verification
 *   (installed layout & metadata, forced-restart health, artifact manifest integrity,
 *   and CI-gated old-to-new silent inplace upgrade preserving user data).
 * Cases: E2E-P15-NSIS-01, E2E-P15-NSIS-02, E2E-P15-NSIS-03, E2E-P15-NSIS-04.
 * Steps:
 *   1. Inspect installed ScienceDiscovery.exe layout, version.json, and uninstaller binary presence.
 *   2. Force-restart the isolated app process tree and verify the UI and health endpoint recover.
 *   3. When SD_UPDATE_ARTIFACT_DIR or SD_OLD_INSTALLER_EXE/SD_NEW_INSTALLER_EXE are provided in packaging CI, verify manifest sha512 and silent inplace upgrade data retention.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached via CDP with Hyperbot backend.
 * Type: mocked
 * LLM: None.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: Optional packaging CI NSIS installers via SD_OLD_INSTALLER_EXE/SD_NEW_INSTALLER_EXE/SD_UPDATE_ARTIFACT_DIR.
 * Credentials: None.
 * CostSideEffects: Uses an isolated install directory and a unique userData marker in the packaging CI profile.
 */
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, prepareDesktopPage } from "./system-p0-helpers.js";

function exeDir(): string {
  const exe = process.env.SD_INSTALLED_EXE?.trim() || "D:\\software\\sd\\ScienceDiscovery\\ScienceDiscovery.exe";
  return dirname(exe);
}

test.describe("P15 Dimension 10 Windows NSIS lifecycle", { tag: [...P0_TAGS] }, () => {
  test("E2E-P15-NSIS-01 installed directory contains exe, uninstaller, resources, and valid version.json", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    const root = exeDir();
    expect(existsSync(join(root, "ScienceDiscovery.exe"))).toBe(true);
    expect(existsSync(join(root, "Uninstall ScienceDiscovery.exe"))).toBe(true);
    expect(existsSync(join(root, "resources"))).toBe(true);

    const versionPath = join(root, "resources", "version.json");
    expect(existsSync(versionPath)).toBe(true);
    const meta = JSON.parse(await readFile(versionPath, "utf8")) as {
      appVersion?: string;
      agentBackend?: string;
      platform?: string;
    };
    expect(meta.appVersion).toBeTruthy();
    expect(meta.agentBackend).toBe("hyperbot");
    expect(meta.platform).toBe("win32-x64");
  });

  test("E2E-P15-NSIS-02 UI and API recover after the fixture force-restarts the installed app", async ({ installedState }) => {
    const { product } = installedState;
    const before = await product.api("/api/health") as { status?: string; ok?: boolean };
    expect(before).toBeTruthy();

    const restarted = await product.restartApp();
    await expect(restarted.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
    const after = await product.api("/api/health") as { status?: string; ok?: boolean };
    expect(after).toBeTruthy();
  });

  test("E2E-P15-NSIS-03 NSIS update artifact directory integrity (latest.yml, blockmap, sha512)", async () => {
    const artifactDir = process.env.SD_UPDATE_ARTIFACT_DIR?.trim();
    test.skip(!artifactDir, "Requires SD_UPDATE_ARTIFACT_DIR from Windows NSIS packaging CI");
    const ymlPath = join(artifactDir!, "latest.yml");
    expect(existsSync(ymlPath)).toBe(true);
    const yml = await readFile(ymlPath, "utf8");
    const pathMatch = yml.match(/^path:\s*(.+)$/m);
    const shaMatch = yml.match(/^sha512:\s*(.+)$/m);
    expect(pathMatch?.[1]).toBeTruthy();
    expect(shaMatch?.[1]).toBeTruthy();
    const installerPath = join(artifactDir!, pathMatch![1].trim());
    expect(existsSync(installerPath)).toBe(true);
    expect(existsSync(`${installerPath}.blockmap`)).toBe(true);
    const bytes = await readFile(installerPath);
    const computed = createHash("sha512").update(bytes).digest("base64");
    expect(computed).toBe(shaMatch![1].trim());
  });

  test("E2E-P15-NSIS-04 silent in-place upgrade preserves userData and silent uninstall removes the executable", async () => {
    const oldExe = process.env.SD_OLD_INSTALLER_EXE?.trim();
    const newExe = process.env.SD_NEW_INSTALLER_EXE?.trim();
    test.skip(!oldExe || !newExe, "Requires SD_OLD_INSTALLER_EXE and SD_NEW_INSTALLER_EXE from Windows upgrade CI");
    test.setTimeout(540_000);
    expect(existsSync(oldExe!)).toBe(true);
    expect(existsSync(newExe!)).toBe(true);

    // Use the packaged Electron userData path also referenced by installer.nsh.
    // The installer and uninstaller run in the same Windows packaging CI profile.
    const appData = process.env.APPDATA;
    if (!appData) throw new Error("Windows packaging CI did not provide APPDATA");
    const markerDir = join(appData, "sd-shell");
    const marker = `NSIS_UPGRADE_OK_${randomUUID()}`;
    const markerFile = join(markerDir, `${marker}.txt`);
    const sandbox = await mkdtemp(join(process.env.SD_E2E_TEMP_ROOT || tmpdir(), "sd-nsis-"));
    const installDir = join(sandbox, "app");
    const exe = join(installDir, "ScienceDiscovery.exe");
    const uninstaller = join(installDir, "Uninstall ScienceDiscovery.exe");
    let uninstallAttempted = false;
    try {
      // 1. Silent install old version into isolated /D= directory
      execFileSync(oldExe!, ["/S", `/D=${installDir}`], { timeout: 180_000 });
      expect(existsSync(exe)).toBe(true);
      const oldMeta = JSON.parse(await readFile(join(installDir, "resources", "version.json"), "utf8")) as { appVersion?: string };

      // 2. Seed userData marker file simulating pre-upgrade user state
      await mkdir(markerDir, { recursive: true });
      await writeFile(markerFile, marker, { encoding: "utf8", flag: "wx" });

      // 3. Silent inplace upgrade to new version into same /D= directory
      execFileSync(newExe!, ["/S", `/D=${installDir}`], { timeout: 180_000 });
      expect(existsSync(exe)).toBe(true);
      const newMeta = JSON.parse(await readFile(join(installDir, "resources", "version.json"), "utf8")) as { appVersion?: string };
      expect(newMeta.appVersion).toBeTruthy();
      expect(oldMeta.appVersion).toBeTruthy();

      // 4. Verify pre-upgrade user data marker survived upgrade
      expect(await readFile(markerFile, "utf8")).toBe(marker);

      // 5. Silent uninstall and confirm exe removal
      expect(existsSync(uninstaller)).toBe(true);
      uninstallAttempted = true;
      execFileSync(uninstaller, ["/S"], { timeout: 120_000 });
      await expect.poll(() => existsSync(exe)).toBe(false);
    } finally {
      try {
        if (!uninstallAttempted && existsSync(uninstaller)) {
          execFileSync(uninstaller, ["/S"], { timeout: 120_000 });
        }
      } finally {
        await rm(markerFile, { force: true });
        await rm(sandbox, { recursive: true, force: true, maxRetries: 5 });
      }
    }
  });
});
