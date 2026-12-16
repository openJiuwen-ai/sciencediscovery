// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

/**
 * E2E-META
 * Purpose: Verify composer input through the Desktop product flow.
 * Steps:
 *   1. Verify that a candidate-confirming Enter does not send an IME draft and the next normal Enter persists the final text.
 *   2. Also verify that a slash followed by an ordinary request stays in the composer and reaches the API as one complete message.
 * Environment: Desktop Chromium with a loopback Control API and an isolated Store. JiuwenSwarm is attached when the system fixture starts.
 * Type: mocked
 * LLM: Deterministic local model responses when a test sends a turn.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: No external service calls required.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, app state and temporary files.
 */

import type { Locator, Page } from "@playwright/test";
import type { Session, SessionRun } from "@sciencediscovery/schema";
import { test, expect, type Product } from "./system-fixture.js";

const tags = ["@category:st", "@status:reviewed", "@isolation:global", "@os:windows", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"];
const title = "Owned keyboard input session";

async function composer(product: Product, page: Page, sessionId: string) {
  await product.api(`/api/sessions/${sessionId}`, { title }, "PATCH");
  await page.reload();
  const heading = page.locator(".task-head-title");
  const row = page.locator(".side-session").filter({ hasText: title });
  const hasTitle = async () => await heading.isVisible() && (await heading.textContent()) === title;
  await expect.poll(async () => await hasTitle() || await row.isVisible()).toBe(true);
  if (!await hasTitle()) await row.click();
  await expect(heading).toHaveText(title);
  const input = page.locator("#composer-textarea");
  await expect(input).toBeEditable();
  return input;
}

async function runs(product: Product, sessionId: string) {
  return product.api(`/api/sessions/${sessionId}/runs`) as Promise<SessionRun[]>;
}

async function completed(product: Product, sessionId: string, draft: string) {
  await expect.poll(async () => (await runs(product, sessionId)).map(item => item.status), { timeout: 30_000 }).toEqual(["completed"]);
  const stored = await product.api(`/api/sessions/${sessionId}`) as Session;
  expect(stored.messages.filter(item => item.role === "user").map(item => item.content)).toEqual([draft]);
}

async function paletteSkill(product: Product, name: string) {
  return product.api("/api/skills", { name, description: `Owned ${name} method.`, instructions: "Check the owned calibration results." });
}

async function composingEnter(input: Locator, composing: boolean, keyCode: number) {
  await input.dispatchEvent("keydown", { key: "Enter", code: "Enter", isComposing: composing, keyCode });
}

test.describe("Desktop composer keyboard and skill palette through Control API", { tag: tags }, () => {
  test("a candidate-confirming Enter does not send an IME draft and the next normal Enter persists the final text", async ({ product, page, workspace }) => {
    const input = await composer(product, page, workspace.sessionId);
    await input.fill("liangce");
    await composingEnter(input, true, 13);
    await expect(input).toHaveValue("liangce");
    expect(await runs(product, workspace.sessionId)).toEqual([]);
    const final = "量测结果已核对";
    await input.fill(final);
    await input.press("Enter");
    await completed(product, workspace.sessionId, final);
  });

  test("Windows key code 229 with no composing flag preserves the candidate and a normal send stores it once", async ({ product, page, workspace }) => {
    const input = await composer(product, page, workspace.sessionId);
    const draft = "独立实验数据";
    await input.fill(draft);
    await composingEnter(input, false, 229);
    await expect(input).toHaveValue(draft);
    expect(await runs(product, workspace.sessionId)).toEqual([]);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await completed(product, workspace.sessionId, draft);
  });

  test("Shift Enter adds a line to a real draft before ordinary Enter submits the original line break", async ({ product, page, workspace }) => {
    const input = await composer(product, page, workspace.sessionId);
    await input.fill("Measured first condition");
    await input.press("End");
    await input.press("Shift+Enter");
    await expect(input).toHaveValue("Measured first condition\n");
    expect(await runs(product, workspace.sessionId)).toEqual([]);
    await page.keyboard.insertText("Compared the second condition");
    await input.press("Enter");
    await completed(product, workspace.sessionId, "Measured first condition\nCompared the second condition");
  });

  test("repeated Enter while the actual response is streaming creates only one durable run and user message", async ({ product, page, workspace }) => {
    const input = await composer(product, page, workspace.sessionId);
    const draft = "Run the owned verification once";
    await input.fill(draft);
    product.protocol.hold = true;
    try {
      await input.press("Enter");
      await expect.poll(async () => (await runs(product, workspace.sessionId)).map(item => item.status)).toEqual(["running"]);
      await expect(input).toHaveValue("");
      await input.press("Enter");
      await input.press("Enter");
      expect(await runs(product, workspace.sessionId)).toHaveLength(1);
    } finally {
      product.protocol.release();
    }
    await completed(product, workspace.sessionId, draft);
  });

  test("ArrowUp wraps to the last matching skill and Tab inserts its command without starting a run", async ({ product, page, workspace }) => {
    await paletteSkill(product, "stx-wrap-alpha");
    await paletteSkill(product, "stx-wrap-beta");
    await paletteSkill(product, "stx-wrap-gamma");
    const input = await composer(product, page, workspace.sessionId);
    const palette = page.locator(".composer-skills");
    const options = palette.getByRole("option");
    await input.fill("/stx-wrap");
    await expect(options).toHaveCount(3);
    await expect(options.first()).toHaveAttribute("aria-selected", "true");
    await input.press("ArrowUp");
    await expect(options.last()).toHaveAttribute("aria-selected", "true");
    const selection = await options.last().locator(".expert-name").innerText();
    await input.press("Tab");
    await expect(palette).toHaveCount(0);
    await expect(input).toBeFocused();
    await expect(input).toHaveValue(`/${selection} `);
    expect(await runs(product, workspace.sessionId)).toEqual([]);
  });

  test("a case-insensitive palette refinement discards the previous highlight and selects the remaining skill", async ({ product, page, workspace }) => {
    await paletteSkill(product, "stx-refine-alpha");
    await paletteSkill(product, "stx-refine-beta");
    const input = await composer(product, page, workspace.sessionId);
    const options = page.locator(".composer-skills").getByRole("option");
    await input.fill("/stx-refine");
    await expect(options).toHaveCount(2);
    await input.press("ArrowDown");
    await expect(options.last()).toHaveAttribute("aria-selected", "true");
    await input.fill("/STX-REFINE-AL");
    await expect(options).toHaveCount(1);
    await expect(options.first()).toHaveAttribute("aria-selected", "true");
    await input.press("Enter");
    await expect(input).toHaveValue("/stx-refine-alpha ");
    expect(await runs(product, workspace.sessionId)).toEqual([]);
  });

  test("Escape dismisses matching skills while editing the query opens the matching palette again", async ({ product, page, workspace }) => {
    await paletteSkill(product, "stx-dismiss-calibration");
    const input = await composer(product, page, workspace.sessionId);
    const palette = page.locator(".composer-skills");
    await input.fill("/stx-dismiss");
    await expect(palette.getByRole("option")).toHaveCount(1);
    await input.press("Escape");
    await expect(palette).toHaveCount(0);
    await expect(input).toHaveValue("/stx-dismiss");
    await expect(input).toBeFocused();
    await input.press("End");
    await page.keyboard.insertText("-ca");
    await expect(palette.getByRole("option")).toHaveCount(1);
    expect(await runs(product, workspace.sessionId)).toEqual([]);
  });

  test("a slash followed by an ordinary request stays in the composer and reaches the API as one complete message", async ({ product, page, workspace }) => {
    await paletteSkill(product, "stx-command-calibration");
    const input = await composer(product, page, workspace.sessionId);
    const palette = page.locator(".composer-skills");
    await input.fill("/stx-command-calibration");
    await expect(palette.getByRole("option")).toHaveCount(1);
    await input.press("End");
    await page.keyboard.insertText(" verify the owned reading");
    await expect(palette).toHaveCount(0);
    await input.press("Enter");
    await completed(product, workspace.sessionId, "/stx-command-calibration verify the owned reading");
  });
});
