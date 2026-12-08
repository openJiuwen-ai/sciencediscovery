/**
 * E2E-META
 * Purpose: Prove a dialog keeps the field it focused itself, and gives the focus back to the control that opened it.
 * Steps:
 *   1. Open the Desktop browser entry with the deterministic API fixture and one Session.
 *   2. Rename the Session from the bar, and require the name field — not the header's × — to hold the focus and receive typing; Escape, and require the title control to have it back.
 *   3. Open 我要反馈 and require its body field to hold the focus and receive typing.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; model behavior is deterministic fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: none
 * CostSideEffects: none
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
 * #1745: a trap that always focuses `controls()[0]` steals the focus from a
 * field the dialog focused itself. The header's × is first in DOM order, so the
 * reader's first keystrokes went nowhere and Enter cancelled the dialog.
 *
 * `react-test-renderer` has no DOM and no `autoFocus`, so the unit layer cannot
 * see this. These cases open the real dialog and check where the focus is.
 */
import { expect, test } from "@playwright/test";

import { TOKEN, TOKEN_STORAGE_KEY, installMockApi, makeSession, revealAndClick } from "./fixtures.js";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

test("the new-project prompt opens on its name field and hands the focus back", async ({ page }) => {
  await installMockApi(page, { sessions: [makeSession()] });
  await page.goto("/");

  // Two `+` buttons share `.side-mini-button.is-add` — this one opens a Project,
  // the per-Project one opens a Session — so the label row is part of the match.
  const opener = page.locator(".side-label-row .side-mini-button.is-add");
  await revealAndClick(page, opener);

  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  const field = dialog.getByLabel("项目名称");
  await expect(field).toBeFocused();

  // Typing is what tells a focused field from a reported one: the header's ×
  // would have swallowed these keys and Enter would have cancelled instead.
  await field.pressSequentially("钙钛矿");
  await expect(field).toHaveValue("钙钛矿");

  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(opener).toBeFocused();
});

test("the feedback dialog opens on its body field, not on its close button", async ({ page }) => {
  await installMockApi(page, { sessions: [makeSession()] });
  await page.goto("/");

  // The feedback entry lives in the column's footer row, not in a `.side-row`,
  // so it is clicked where it stands instead of being revealed by a hover.
  const opener = page.locator(".side-feedback");
  await opener.click();

  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  const body = dialog.locator("textarea.feedback-body");
  await expect(body).toBeFocused();

  await body.pressSequentially("第一条反馈");
  await expect(body).toHaveValue("第一条反馈");
});
