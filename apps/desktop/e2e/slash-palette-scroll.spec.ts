/**
 * E2E-META
 * Purpose: Show, in both interface languages, that the `/` skill palette offers the whole catalog and carries the highlight into view, so the keyboard can reach and pick the skills that used to sit past the eighth row.
 * Steps:
 *   1. Answer `GET /api/skills` with fourteen built-in skills, open the composer and type `/`; assert every row is drawn and the first one is selected.
 *   2. Press ArrowDown until the highlight reaches the last skill, asserting after every press that the selected row's box lies inside the palette's box; capture the frame at the last row.
 *   3. Press ArrowUp back to the first skill and assert the selected row is visible again and the list is back at the top.
 *   4. Press Tab and assert the draft becomes `/<id> ` and the palette closes; reopen `/`, press Escape and assert the palette closes without touching the draft.
 *   5. Repeat steps 1–4 in English.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks; viewport 1440×900; Chinese and English UI.
 * Type: mocked
 * LLM: none; no model call is made.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none; the mock answers every /api/ request.
 * Credentials: none beyond the fixture's local token.
 * CostSideEffects: none; local fixtures only.
 */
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

/**
 * The `/` palette with more skills than its fold.
 *
 * The palette used to hand back only its first eight matches and the arrow
 * keys only moved the highlight, so a reader without a mouse could not reach
 * the rest of the catalog at all. These cases drive the whole keyboard journey
 * with fourteen skills: down to the last row, back up to the first, then Tab
 * and Escape, checking the rendered geometry after every key press. On the
 * behaviour before the fix the row count stops at eight and the selected box
 * leaves the palette, so every case here fails.
 */
import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";

import { LOCALE_STORAGE_KEY } from "../src/state/storage.js";
import { TOKEN, TOKEN_STORAGE_KEY, installMockApi, makeSession, type JsonRecord } from "./fixtures.js";

/** Fourteen is the issue's `>= 12`: enough that the fold of a 900px window
 *  cannot hold them, and that the last id sits well past the old limit. */
const SKILLS: JsonRecord[] = Array.from({ length: 14 }, (_, index) => {
  const id = `skill-${String(index).padStart(2, "0")}`;
  return {
    currentRevision: 1,
    declaredVersion: "1.0.0",
    description: `Description of skill ${index}`,
    diagnostics: [],
    hash: `hash-${index}`,
    id,
    name: `Skill ${String(index).padStart(2, "0")}`,
    readOnly: true,
    resourceSummary: { bytes: 120, files: 2, kinds: { asset: 0, other: 0, reference: 2, script: 0 } },
    source: "built-in",
    version: "1.0.0",
  };
});

async function setLocale(page: Page, locale: "zh" | "en"): Promise<void> {
  if (locale === "en") await page.addInitScript((key) => localStorage.setItem(key, "en"), LOCALE_STORAGE_KEY);
}

async function screenshot(page: Page, testInfo: TestInfo, name: string): Promise<void> {
  await page.screenshot({ animations: "disabled", path: testInfo.outputPath(name) });
}

/** The one row the palette marks with `aria-selected`, the listbox state the
 *  composer's arrow keys drive. */
const selectedRow = (palette: Locator): Locator => palette.locator('[role="option"][aria-selected="true"]');

/** The Issue's acceptance is geometric: the selected row's box has to lie
 *  inside the list's box after every key press, not merely exist. */
async function assertSelectedInView(palette: Locator): Promise<void> {
  const list = await palette.boundingBox();
  const row = await selectedRow(palette).boundingBox();
  expect(list, "the palette was laid out").not.toBeNull();
  expect(row, "the selected row was laid out").not.toBeNull();
  expect(row!.y).toBeGreaterThanOrEqual(list!.y - 1);
  expect(row!.y + row!.height).toBeLessThanOrEqual(list!.y + list!.height + 1);
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

for (const locale of ["zh", "en"] as const) {
  const frame = (name: string) => `${name}-${locale}.png`;

  test(`${locale}: the / palette scrolls to every skill and the keyboard can pick the last one`, { tag: "@mocked" }, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await setLocale(page, locale);
    await installMockApi(page, { sessions: [makeSession()], skills: SKILLS });
    await page.goto("/");
    // The landing page remounts while boot opens the session, which would clear
    // a draft typed before the reads settle.
    await page.waitForLoadState("networkidle");

    const area = page.locator("#composer-textarea");
    await area.fill("/");
    const palette = page.locator(".composer-skills");
    await expect(palette).toBeVisible();
    // Every skill is drawn, not the first eight: the rest of the catalog is
    // reachable without typing a filter.
    await expect(palette.locator('[role="option"]')).toHaveCount(SKILLS.length);
    await expect(palette.locator('[role="option"]').first()).toHaveAttribute("aria-selected", "true");
    await assertSelectedInView(palette);
    expect(await palette.evaluate((node) => node.scrollTop)).toBe(0);

    // Down to the last row, checking the geometry after each press. On the old
    // behaviour the ninth row does not exist, so the count check above already
    // fails; this walks the list that replaced it.
    for (let index = 1; index < SKILLS.length; index += 1) {
      await area.press("ArrowDown");
      await expect(palette.locator('[role="option"]').nth(index)).toHaveAttribute("aria-selected", "true");
      await assertSelectedInView(palette);
    }
    // Reaching the last row moved the list, and the last row is what it shows.
    expect(await palette.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
    await expect(palette.locator('[role="option"]').last()).toContainText(String(SKILLS[SKILLS.length - 1]!.name));
    await screenshot(page, testInfo, frame("01-palette-last-skill"));

    // Back up to the first row: the highlight and the list move together.
    for (let index = SKILLS.length - 2; index >= 0; index -= 1) {
      await area.press("ArrowUp");
      await expect(palette.locator('[role="option"]').nth(index)).toHaveAttribute("aria-selected", "true");
      await assertSelectedInView(palette);
    }
    // The list is back at its first rows; the palette's 6px padding can leave
    // the offset a few pixels in, which is what a browser's clamp does.
    expect(await palette.evaluate((node) => node.scrollTop)).toBeLessThan(55);

    // Tab picks the highlighted skill and writes its command, ready for the
    // request after it.
    await area.press("Tab");
    await expect(area).toHaveValue(`/${String(SKILLS[0]!.id)} `);
    await expect(palette).toHaveCount(0);

    // Escape still closes the palette without changing the draft.
    await area.fill("/");
    await expect(palette).toBeVisible();
    await area.press("Escape");
    await expect(palette).toHaveCount(0);
    await expect(area).toHaveValue("/");

    // Enter commits the highlighted row too: a changed query reopens the
    // palette, and the second skill is picked with the keyboard.
    await area.fill("/s");
    await expect(palette).toBeVisible();
    await area.press("ArrowDown");
    await area.press("Enter");
    await expect(area).toHaveValue(`/${String(SKILLS[1]!.id)} `);
    await expect(palette).toHaveCount(0);
  });
}
