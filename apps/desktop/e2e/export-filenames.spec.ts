// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

/**
 * E2E-META
 * Purpose: Verify the full Desktop application offers Windows-safe trajectory and Skill ZIP export filenames for reserved device names, trailing dots/spaces, leading spaces, control characters, zero-width/bidi characters, extreme Unicode and normal/truncated titles (E2E-M07-WIN-17, E2E-M07-REQ-13).
 * Steps:
 *   1. Seed one Session and walk every title in the Windows filename matrix, reloading to the current title and exporting the trajectory through the Session menu; assert the downloaded suggested filename keeps its suffix, byte cap, no invalid/control characters, no path separators, no trailing dot/space, a non-empty non-reserved title stem, and the expected cleaned stem for the fixed cases.
 *   2. Export the normal title and verify the downloaded NDJSON is the API's own trajectory with a header and complete footer.
 *   3. Seed one managed Skill, route GET /api/skills/:id/package to ZIP bytes, install the File System Access picker capture, and walk the same title matrix through 设置 › 技能 › 导出; assert each sanitized `<name>.zip` suggested name.
 * Environment: Isolated Desktop Vite app with deterministic local /api mocks; viewport 1440×900; Chinese UI.
 * Type: mocked
 * LLM: none; no model call is made.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none; the mock answers every /api/ request.
 * Credentials: fixture local token only.
 * CostSideEffects: isolated browser state and temporary downloads only.
 */
import { readFile } from "node:fs/promises";
import type { Page } from "@playwright/test";

import { expect, test } from "@playwright/test";

import {
  TOKEN,
  TOKEN_STORAGE_KEY,
  installMockApi,
  makeSession,
  revealAndClick,
  type JsonRecord,
} from "./fixtures.js";

const INVALID_FILENAME_CHARS = /[\\/:*?"<>|\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e]/u;
const RESERVED_DEVICE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu;

const WINDOWS_TITLES = [
  { label: "CON with extension", title: "CON.txt", stem: "_CON.txt" },
  { label: "PRN", title: "PRN.log", stem: "_PRN.log" },
  { label: "AUX", title: "AUX", stem: "_AUX" },
  { label: "NUL", title: "NUL", stem: "_NUL" },
  { label: "COM1", title: "COM1", stem: "_COM1" },
  { label: "LPT9", title: "LPT9", stem: "_LPT9" },
  { label: "trailing dot", title: "尾点标题.", stem: "尾点标题" },
  { label: "trailing spaces", title: "尾空格标题   ", stem: "尾空格标题" },
  { label: "leading spaces", title: "  前导空格标题", stem: "前导空格标题" },
  { label: "zero-width/bidi", title: "零\u200b宽\u202e向标题", stem: "零宽向标题" },
  { label: "control chars", title: "控制\u0001\u0007\t\r\n标题", stem: "控制标题" },
  { label: "extreme unicode", title: `${"\u{1F9EA}组合\u0301\u0302".repeat(16)}尾` },
] as const;

const WIN17_TITLES = [
  { label: "long Chinese title", title: `${"长".repeat(70)}A尾部`, maxBytes: 180 },
  { label: "illegal characters", title: '非法/\\:*?"<>| 标题', contains: "非法_" },
  { label: "spaces", title: "  首尾空格  标题  ", stem: "首尾空格 标题" },
  { label: "normal title", title: "正常标题", stem: "正常标题" },
] as const;

function assertSafeTrajectoryName(name: string, label: string): string {
  expect.soft(name, `${label}: filename must keep the trajectory suffix`).toMatch(/_轨迹_\d{8}_\d{4}\.ndjson$/u);
  expect.soft(Buffer.byteLength(name, "utf8"), `${label}: basename must be <= 255 UTF-8 bytes`).toBeLessThanOrEqual(255);
  expect.soft(INVALID_FILENAME_CHARS.test(name), `${label}: filename contains invalid/control characters: ${JSON.stringify(name)}`).toBe(false);
  expect.soft(name, `${label}: path separators must not appear`).not.toMatch(/[\\/]/u);
  expect.soft(name.startsWith(" "), `${label}: filename must not start with a space`).toBe(false);
  const match = /_轨迹_\d{8}_\d{4}\.ndjson$/u.exec(name);
  const stem = match ? name.slice(0, match.index) : "";
  expect.soft(stem.length, `${label}: title stem must not be empty`).toBeGreaterThan(0);
  expect.soft(Buffer.byteLength(stem, "utf8"), `${label}: title stem must be <= 180 UTF-8 bytes`).toBeLessThanOrEqual(180);
  expect.soft(/[. ]$/u.test(stem), `${label}: title stem must not end with a dot or space: ${JSON.stringify(stem)}`).toBe(false);
  expect.soft(RESERVED_DEVICE.test(stem.split(".", 1)[0]!.replace(/[. ]+$/u, "")), `${label}: title stem is a reserved device name: ${stem}`).toBe(false);
  expect.soft(RESERVED_DEVICE.test(name), `${label}: filename is a reserved device name: ${name}`).toBe(false);
  return stem;
}

function skill(name: string): JsonRecord {
  return {
    currentRevision: 1,
    declaredVersion: "1.0.0",
    description: "Local exported skill",
    diagnostics: [],
    hash: "skill-hash",
    id: "pkg-1",
    name,
    readOnly: false,
    resourceSummary: { bytes: 4, files: 1, kinds: { asset: 0, other: 0, reference: 0, script: 0 } },
    source: "managed",
    version: "revision:1",
  };
}

async function exportTrajectoryFromMenu(page: Page): Promise<string> {
  await expect(page.locator(".app-shell")).toBeVisible();
  await revealAndClick(page, page.getByRole("button", { name: "会话菜单" }));
  await page.getByRole("menuitem", { name: "导出", exact: true }).hover();
  await expect(page.getByRole("menuitem", { name: "导出轨迹" })).toBeVisible();
  const pending = page.waitForEvent("download");
  await page.getByRole("menuitem", { name: "导出轨迹" }).click();
  const download = await pending;
  return download.suggestedFilename();
}

async function openSettingsSkills(page: Page) {
  await expect(page.locator(".app-shell")).toBeVisible();
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  await expect(dialog).toBeVisible();
  await page.locator(".rail").getByRole("button", { name: "技能", exact: true }).click();
  return dialog;
}

async function readPickedSkillName(page: Page): Promise<string | null> {
  return page.evaluate(() => ((window as Window & { __lastSkillExport?: string | null }).__lastSkillExport ?? null));
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

test("trajectory export sanitizes Windows unsafe titles in the full app", { tag: "@mocked" }, async ({ page }) => {
  test.setTimeout(120_000);
  await page.addInitScript(() => {
    Object.defineProperty(window, "showSaveFilePicker", { configurable: true, value: undefined });
  });
  const mock = await installMockApi(page, { sessions: [makeSession({ title: WINDOWS_TITLES[0].title })] });
  await page.goto("/");

  for (const item of WINDOWS_TITLES) {
    await test.step(`REQ-13 ${item.label}`, async () => {
      mock.state.sessions[0]!.title = item.title;
      await page.reload();
      const name = await exportTrajectoryFromMenu(page);
      const stem = assertSafeTrajectoryName(name, item.label);
      if ("stem" in item) expect(stem, item.label).toBe(item.stem);
    });
  }

  for (const item of WIN17_TITLES) {
    await test.step(`WIN-17 ${item.label}`, async () => {
      mock.state.sessions[0]!.title = item.title;
      await page.reload();
      const name = await exportTrajectoryFromMenu(page);
      const stem = assertSafeTrajectoryName(name, item.label);
      if ("stem" in item) expect(stem, item.label).toBe(item.stem);
      if ("contains" in item) expect(stem, item.label).toContain(item.contains);
      if ("maxBytes" in item) expect(Buffer.byteLength(stem, "utf8"), item.label).toBeLessThanOrEqual(item.maxBytes);
    });
  }

  mock.state.sessions[0]!.title = "正常标题";
  await page.reload();
  await revealAndClick(page, page.getByRole("button", { name: "会话菜单" }));
  await page.getByRole("menuitem", { name: "导出", exact: true }).hover();
  const pending = page.waitForEvent("download");
  await page.getByRole("menuitem", { name: "导出轨迹" }).click();
  const download = await pending;
  expect(download.suggestedFilename()).toMatch(/^正常标题_轨迹_\d{8}_\d{4}\.ndjson$/u);
  const body = await readFile((await download.path())!, "utf8");
  const lines = body.trimEnd().split("\n");
  expect(JSON.parse(lines[0]!).type).toBe("trajectory");
  expect(JSON.parse(lines.at(-1)!).type).toBe("complete");
});

test("Skill ZIP export sanitizes Windows unsafe names in the full app", { tag: "@mocked" }, async ({ page }) => {
  test.setTimeout(120_000);
  await page.addInitScript(() => {
    Object.defineProperty(window, "showSaveFilePicker", {
      configurable: true,
      value: async (options: { suggestedName?: string }) => {
        (window as Window & { __lastSkillExport?: string }).__lastSkillExport = options.suggestedName;
        return {
          createWritable: async () => ({
            close: async () => undefined,
            write: async () => undefined,
          }),
        };
      },
    });
  });
  const mock = await installMockApi(page, {
    sessions: [makeSession()],
    skills: [skill(WINDOWS_TITLES[0].title)],
  });
  await page.route("**/api/skills/*/package", route => route.fulfill({
    body: Buffer.from([80, 75, 3, 4, 112, 97, 99, 107, 97, 103, 101]),
    contentType: "application/zip",
    status: 200,
  }));
  await page.goto("/");

  for (const item of WINDOWS_TITLES) {
    await test.step(`Skill ZIP ${item.label}`, async () => {
      mock.state.skills[0]!.name = item.title;
      await page.reload();
      await page.evaluate(() => { (window as Window & { __lastSkillExport?: string | null }).__lastSkillExport = null; });
      const dialog = await openSettingsSkills(page);
      const card = dialog.locator("article.skill-card").first();
      await expect(card).toBeVisible();
      await card.locator(".skill-row-menu-trigger").click();
      await dialog.getByRole("menuitem", { name: "导出", exact: true }).click();
      await expect.poll(() => readPickedSkillName(page)).not.toBeNull();
      const filename = (await readPickedSkillName(page))!;
      expect(filename.endsWith(".zip"), filename).toBe(true);
      const stem = filename.slice(0, -4);
      expect.soft(INVALID_FILENAME_CHARS.test(filename), `${item.label}: invalid characters in ${JSON.stringify(filename)}`).toBe(false);
      expect.soft(filename, `${item.label}: path separators must not appear`).not.toMatch(/[\\/]/u);
      expect.soft(stem.length, `${item.label}: Skill stem must not be empty`).toBeGreaterThan(0);
      expect.soft(Buffer.byteLength(stem, "utf8"), `${item.label}: Skill stem must be <= 180 UTF-8 bytes`).toBeLessThanOrEqual(180);
      expect.soft(/[. ]$/u.test(stem), `${item.label}: Skill stem must not end with dot or space`).toBe(false);
      expect.soft(RESERVED_DEVICE.test(stem.split(".", 1)[0]!.replace(/[. ]+$/u, "")), `${item.label}: reserved Skill stem ${stem}`).toBe(false);
      if ("stem" in item) expect(stem, item.label).toBe(item.stem);
    });
  }

  mock.state.skills[0]!.name = "正常技能";
  await page.reload();
  await page.evaluate(() => { (window as Window & { __lastSkillExport?: string | null }).__lastSkillExport = null; });
  const dialog = await openSettingsSkills(page);
  const card = dialog.locator("article.skill-card").first();
  await expect(card).toBeVisible();
  await card.locator(".skill-row-menu-trigger").click();
  await dialog.getByRole("menuitem", { name: "导出", exact: true }).click();
  await expect.poll(() => readPickedSkillName(page)).toBe("正常技能.zip");
});
