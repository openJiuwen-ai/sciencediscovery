// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P4 Windows NSIS update anchor check (E2E-UPD-01-01) and manual packaging-artifact helper (E2E-UPD-01-02, not wired into CI; runs only when SD_UPDATE_ARTIFACT_DIR is set).
 * Issues: #1873, #2038, #2065, #2546.
 * Steps:
 *   1. Launch the installed ScienceDiscovery.exe client over CDP with an isolated userData/dataDir.
 *   2. Execute the user-facing scenario and assert UI state and backend persistence.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached via CDP with Hyperbot backend.
 * Type: mocked
 * LLM: Deterministic local model stub by default; uses real LLM when E2E_LLM_* env vars are provided.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: Local test-owned loopback MCP/OAuth fixtures where required.
 * OtherExternal: None.
 * Credentials: Generated test credentials only (optional E2E_LLM_* secrets in CI).
 * CostSideEffects: Uses test-owned loopback services, isolated app state, and temporary files.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, prepareDesktopPage } from "./system-p0-helpers.js";

test.describe("P4 Windows NSIS update feed contract and card UX", { tag: [...P0_TAGS] }, () => {
  test("E2E-UPD-01-01 installed client boots cleanly and renders bottom-left avatar anchor for update card (#2546)", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });

    // Confirm bottom-left avatar anchor exists where the update card docks above it
    const avatarAnchor = page.getByRole("button", { name: /华为账号登录|账号|登录/ }).first();
    await expect(avatarAnchor).toBeVisible({ timeout: 10_000 });
    const box = await avatarAnchor.boundingBox();
    expect(box).toBeTruthy();
    expect(box!.y).toBeGreaterThan(500);
  });

  test("E2E-UPD-01-02 Windows NSIS artifact directory contains latest.yml, blockmap, and matching sha512 (#1873, #2065)", async () => {
    const artifactDir = process.env.SD_UPDATE_ARTIFACT_DIR?.trim();
    test.skip(!artifactDir, "SD_UPDATE_ARTIFACT_DIR is not set (manual packaging-artifact check; not wired into CI)");

    const files = readdirSync(artifactDir!);
    const ymlName = files.find((f) => f === "latest.yml");
    expect(ymlName, "latest.yml must exist alongside Windows NSIS setup.exe").toBeTruthy();

    const yml = readFileSync(join(artifactDir!, ymlName!), "utf8");
    const pathMatch = yml.match(/^path:\s*(.+)$/m);
    const shaMatch = yml.match(/^sha512:\s*(.+)$/m);
    expect(pathMatch, "latest.yml must declare path").toBeTruthy();
    expect(shaMatch, "latest.yml must declare sha512").toBeTruthy();

    const exeName = pathMatch![1]!.trim();
    const exePath = join(artifactDir!, exeName);
    expect(existsSync(exePath), `${exeName} must exist`).toBe(true);
    expect(existsSync(`${exePath}.blockmap`), `${exeName}.blockmap must exist`).toBe(true);

    const actualSha512 = createHash("sha512").update(readFileSync(exePath)).digest("base64");
    expect(actualSha512).toBe(shaMatch![1]!.trim());
  });
});
