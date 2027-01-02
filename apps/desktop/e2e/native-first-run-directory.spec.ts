// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

/**
 * E2E-META
 * Purpose: Verify first run directory through the Electron shell.
 * Steps:
 *   1. Verify that an unseen nested destination probes its nearest existing ancestor without creating the path.
 *   2. Also verify that normalizes a legacy model step to done without replacing the selected directory or restarting its backend.
 * Environment: Native Windows Electron and an isolated local product stack. JiuwenSwarm is attached when the system fixture starts.
 * Type: mocked
 * LLM: Deterministic local model responses when a test sends a turn.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: No external service calls required.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, app state and temporary files.
 */

import { access, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "./native-fixture.js";

const tags = ["@category:st", "@status:reviewed", "@isolation:global", "@os:windows", "@arch:amd64", "@model:mock", "@mocked"];

function controls(page: Page) {
  return { path: page.locator("#data-dir"), next: page.locator("#next"), checks: page.locator("#dir-check") };
}

async function setupState(path: string) {
  return JSON.parse(await readFile(join(path, "wizard-state.json"), "utf8"));
}

test.describe("Windows Electron chooses and persists its first-run directory", { tag: tags }, () => {
  test.use({ initialWizardState: "fresh" });

  test("an unseen nested destination probes its nearest existing ancestor without creating the path", async ({ native }) => {
    const page = await native.app.firstWindow();
    const { path, next, checks } = controls(page);
    const parent = join(native.directory, "not-created");
    await path.fill(join(parent, "深度", "data"));
    await expect(next).toBeDisabled();
    await expect(checks).toContainText("目录可写");
    await expect(next).toBeEnabled();
    await expect(access(parent)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await readdir(native.directory)).some(item => item.startsWith(".sd-wizard-probe-"))).toBe(false);
  });

  test("clearing the proposed directory hides stale disk information and blocks confirmation", async ({ native, product }) => {
    const page = await native.app.firstWindow();
    const { path, next, checks } = controls(page);
    await expect(path).toHaveValue(product.data);
    await expect(next).toBeEnabled();
    await path.fill("  ");
    await expect(next).toBeDisabled();
    await expect(checks).toBeEmpty();
    await expect(access(join(native.userData, "wizard-state.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("a path with a regular file as ancestor cannot pass until the user chooses a directory", async ({ native }) => {
    const page = await native.app.firstWindow();
    const { path, next, checks } = controls(page);
    const existing = join(native.directory, "measurements.txt");
    await writeFile(existing, "preserve this file", "utf8");
    await path.fill(join(existing, "child"));
    await expect(checks).toContainText("目录不可写");
    await expect(next).toBeDisabled();
    await path.fill(join(native.directory, "owned-directory"));
    await expect(next).toBeEnabled();
    expect(await readFile(existing, "utf8")).toBe("preserve this file");
  });

  test("a writable Windows path over the warning limit remains selectable while showing the warning", async ({ native }) => {
    const page = await native.app.firstWindow();
    const { path, next, checks } = controls(page);
    const long = join(native.directory, "v".repeat(196 - native.directory.length - 1));
    await path.fill(long);
    await expect(checks).toContainText("路径较长（196 字符）");
    await expect(next).toBeEnabled();
    await expect(access(long)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("a Windows path past the hard limit stays blocked even on a writable volume", async ({ native }) => {
    const page = await native.app.firstWindow();
    const { path, next, checks } = controls(page);
    const long = join(native.directory, "v".repeat(241 - native.directory.length - 1));
    await path.fill(long);
    await expect(checks).toContainText("目录可写");
    await expect(next).toBeDisabled();
    expect(await page.evaluate(async (value) => (window as any).sdShell.wizard.confirmDir(value), long)).toMatchObject({
      ok: false, message: expect.stringContaining("上限 240"),
    });
    await expect(access(long)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("using the default after a drive-relative entry immediately restores the configured absolute path", async ({ native, product }) => {
    const page = await native.app.firstWindow();
    const { path, next, checks } = controls(page);
    await path.fill("C:relative-owned-destination");
    await expect(checks).toContainText("目录不可写");
    await expect(next).toBeDisabled();
    await page.locator("#use-default").click();
    await expect(path).toHaveValue(product.data);
    await expect(checks).toContainText("目录可写");
    await expect(next).toBeEnabled();
  });

  test("confirmation rechecks a once-valid path that became a file and allows choosing a replacement", async ({ native, product }) => {
    const page = await native.app.firstWindow();
    const { path, next } = controls(page);
    const disappearing = join(native.directory, "became-file");
    await path.fill(disappearing);
    await expect(next).toBeEnabled();
    await writeFile(disappearing, "an existing file", "utf8");
    await next.click();
    await expect(page.locator("#msg")).toContainText("目录不可写");
    expect(await readFile(disappearing, "utf8")).toBe("an existing file");
    await expect(access(join(native.userData, "wizard-state.json"))).rejects.toMatchObject({ code: "ENOENT" });
    await path.fill(product.data);
    await expect(next).toBeEnabled();
    await expect(page.locator("#msg")).toBeHidden();
  });

  test("confirming the configured directory hands off to the running API and persists the installer mirror across restart", async ({ native, product }) => {
    const page = await native.app.firstWindow();
    const { path, next } = controls(page);
    await expect(path).toHaveValue(product.data);
    await next.click();
    await expect.poll(() => setupState(native.userData).catch(() => null)).toMatchObject({ step: "done" });
    const state = await setupState(native.userData);
    expect(state).toMatchObject({ step: "done", dataDir: product.data, completedAt: expect.any(String) });
    expect(await readFile(join(native.userData, "data-dir.txt"), "utf8")).toBe(product.data + "\n");
    await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });
    expect(() => process.kill(product.pid, 0)).not.toThrow();
    await native.restart();
    const reopened = await native.app.firstWindow();
    await expect(reopened.locator(".app-shell")).toBeVisible();
    expect(await setupState(native.userData)).toEqual(state);
  });

  test("confirming a new directory creates it and preserves its Unicode path in both local state files", async ({ native, product }) => {
    const page = await native.app.firstWindow();
    const { path, next } = controls(page);
    const chosen = join(native.directory, "校准 data", "result");
    // The dev shell attaches to the owned API. Seed a token in its chosen
    // data dir only after the wizard creates the previously missing path.
    await path.fill(chosen);
    await expect(next).toBeEnabled();
    await expect(access(chosen)).rejects.toMatchObject({ code: "ENOENT" });
    await next.click();
    await expect.poll(() => setupState(native.userData).then(value => value.dataDir).catch(() => null)).toBe(chosen);
    await mkdir(join(chosen, "secrets"));
    await writeFile(join(chosen, "secrets", "auth-token"), product.token, "utf8");
    expect(await readFile(join(native.userData, "data-dir.txt"), "utf8")).toBe(chosen + "\n");
    expect((await readdir(chosen)).filter(item => item.startsWith(".sd-wizard-probe-"))).toEqual([]);
  });
});

test.describe("Windows Electron opens saved pre-handoff wizard state", { tag: tags }, () => {
  test.use({ initialWizardState: "model" });

  test("normalizes a legacy model step to done without replacing the selected directory or restarting its backend", async ({ native, product }) => {
    const page = await native.app.firstWindow();
    await expect(page.locator(".app-shell")).toBeVisible();
    await expect(page.locator("#data-dir")).toHaveCount(0);
    expect(await setupState(native.userData)).toMatchObject({ step: "done", dataDir: product.data, completedAt: expect.any(String) });
    expect(await readFile(join(native.userData, "data-dir.txt"), "utf8")).toBe(product.data + "\n");
    expect(() => process.kill(product.pid, 0)).not.toThrow();
  });
});
