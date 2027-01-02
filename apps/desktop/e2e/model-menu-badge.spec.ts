/**
 * E2E-META
 * Purpose: Prove the 「积分」/「Credits」 badge sits one letter-width after the
 *   model name when the name is short, and that a long name truncates instead
 *   of pushing the badge to the row's right edge (#2474).
 * Steps: 1. Open a Session so the composer's model pill is on screen.
 *   2. Open the model menu holding a short-named credits model and a
 *      long-named one.
 *   3. Measure the end of each name's text and the badge's left edge, and the
 *      badge's own box.
 *   4. Re-measure with the menu narrowed: the name ellipsises, the badge keeps
 *      its width.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; the answer is fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: none
 * CostSideEffects: isolated browser records only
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
 * #2474: the badge's distance from the model name is geometry, not a stylesheet
 * declaration. The menu's row is wide enough that a short name leaves room to
 * spare, and a name that grows to fill the group pushes the badge next to the
 * tick — a behaviour only a laid-out page can show. This case measures the
 * shipped component at the real 400px menu width.
 */
import { expect, test } from "@playwright/test";

import { CREATED_AT, TOKEN, TOKEN_STORAGE_KEY, installMockApi, makeSession, type ModelRecord } from "./fixtures.js";

/** The accounts gateway the desktop E2E build is pinned to (playwright.config.ts). */
const ACCOUNTS_GATEWAY = "http://127.0.0.1:4175/accounts/v1";

const SHORT_NAME = "GPT-5";
/** The model half is what a row shows; the provider half is its title. */
const LONG_MODEL = "account-credits-model-with-a-long-name-experimental";
const LONG_NAME = `华为账号积分 · ${LONG_MODEL}`;

/** A standalone credits profile: no providerId, the gateway URL on the profile. */
function creditsModel(id: string, name: string): ModelRecord {
  return { baseUrl: ACCOUNTS_GATEWAY, id, model: name, name } as unknown as ModelRecord;
}

/** One row's name-to-badge geometry, read from the laid-out page. */
interface RowGeometry {
  badgeHeight: number;
  badgeLeft: number;
  badgeRight: number;
  badgeWidth: number;
  gap: number;
  /** The name takes more than one line. */
  labelWrapped: boolean;
  radius: string;
  rowRight: number;
  tickLeft: number | null;
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

test("the credits badge follows a short model name at one letter-width", async ({ page }) => {
  await installMockApi(page, {
    models: [creditsModel("model-1", SHORT_NAME), creditsModel("model-2", LONG_NAME)],
    sessions: [makeSession({
      messages: [
        { content: "研究一下通量衰减", createdAt: CREATED_AT, id: "message-user", role: "user" },
        { content: "晶格常数是 5.43 Å。", createdAt: CREATED_AT, id: "message-assistant", role: "assistant" },
      ],
    })],
  });

  await page.goto("/");
  await page.locator(".side-session-name").first().click();
  await page.locator(".composer-model-pill").click();
  await expect(page.locator(".model-option-badge")).toHaveCount(2);

  /**
   * The visible end of the name is its text, not the label's box: the box is
   * wider than the text when the name is short. Measuring the box instead
   * would report a short name as if its text reached the badge.
   */
  const measure = (names: { long: string; short: string }) =>
    page.evaluate(({ long, short }) => {
      const read = (name: string): RowGeometry | null => {
        const rows = [...document.querySelectorAll(".model-option")];
        const row = rows.find((candidate) => candidate.querySelector(".model-option-label")?.textContent === name);
        const label = row?.querySelector(".model-option-label");
        const badge = row?.querySelector(".model-option-badge");
        if (!row || !label || !badge) return null;
        const range = document.createRange();
        range.selectNodeContents(label);
        const text = range.getBoundingClientRect();
        const labelBox = label.getBoundingClientRect();
        const box = badge.getBoundingClientRect();
        const tick = row.querySelector(".model-option-check")?.getBoundingClientRect() ?? null;
        const labelWrapped = labelBox.height > parseFloat(getComputedStyle(label).lineHeight) * 1.5;
        return {
          badgeHeight: box.height,
          badgeLeft: box.left,
          badgeRight: box.right,
          badgeWidth: box.width,
          // A wrapped name ends short of its box on every line it breaks, so
          // the badge's distance is the box's.
          gap: box.left - (labelWrapped ? labelBox.right : Math.min(text.right, labelBox.right)),
          labelWrapped,
          radius: getComputedStyle(badge).borderRadius,
          rowRight: row.getBoundingClientRect().right,
          tickLeft: tick?.left ?? null,
        };
      };
      return { long: read(long), short: read(short) };
    }, names);

  const { long: longRow, short: shortRow } = await measure({ long: LONG_MODEL, short: SHORT_NAME });
  expect(shortRow, `「${SHORT_NAME}」 carries a credits badge`).not.toBeNull();
  expect(longRow, "the long credits row carries a credits badge").not.toBeNull();

  // The point of the case: one letter-width from the name in both shapes. The
  // previous head measured 148px and 94px here, because the name grew to fill
  // the row's text group.
  // The gap is measured on the line's text; a name wider than its row wraps
  // to another line rather than being cut to an ellipsis.
  expect(shortRow!.gap).toBeGreaterThanOrEqual(5.5);
  expect(shortRow!.gap).toBeLessThanOrEqual(6.5);
  expect(longRow!.gap).toBeGreaterThanOrEqual(5.5);
  expect(longRow!.gap).toBeLessThanOrEqual(6.5);
  expect(shortRow!.labelWrapped, "a short name stays on one line").toBe(false);
  expect(longRow!.labelWrapped, "a long name wraps").toBe(true);

  // The badge is neither squeezed nor wrapped, and it stays inside its row —
  // before the tick when the row is the model in use.
  expect(shortRow!.badgeWidth).toBeGreaterThan(20);
  expect(longRow!.badgeWidth).toBeCloseTo(shortRow!.badgeWidth, 1);
  expect(shortRow!.badgeHeight).toBe(18);
  expect(longRow!.badgeHeight).toBe(18);
  expect(shortRow!.radius).toBe("6px");
  expect(shortRow!.badgeRight).toBeLessThanOrEqual(shortRow!.rowRight);
  expect(longRow!.badgeRight).toBeLessThanOrEqual(longRow!.rowRight);
  const ticked = [shortRow!, longRow!].find((row) => row.tickLeft !== null);
  expect(ticked, "the model in use is ticked").toBeDefined();
  expect(ticked!.badgeRight).toBeLessThanOrEqual(ticked!.tickLeft!);

  // Narrow the menu the way a smaller shell does: the name wraps over more
  // lines and the badge keeps its own box.
  await page.locator(".composer-dropdown.is-models").evaluate((menu) => {
    (menu as HTMLElement).style.width = "248px";
  });
  const narrow = await measure({ long: LONG_MODEL, short: SHORT_NAME });
  expect(narrow.long).not.toBeNull();
  expect(narrow.long!.gap).toBeGreaterThanOrEqual(5.5);
  expect(narrow.long!.gap).toBeLessThanOrEqual(6.5);
  expect(narrow.long!.labelWrapped).toBe(true);
  expect(narrow.long!.badgeWidth).toBeCloseTo(longRow!.badgeWidth, 1);
  expect(narrow.long!.badgeRight).toBeLessThanOrEqual(narrow.long!.rowRight);
});
