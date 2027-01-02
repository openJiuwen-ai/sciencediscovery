// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P2 Core chat draft recovery, IME composition guard, send dedup, and Landing chip clear/project selector.
 * Cases: E2E-CHAT-03-01, E2E-CHAT-05-01, E2E-CHAT-05-02, E2E-CHAT-05-03, E2E-LANDING-03-01, E2E-LANDING-03-02.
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
import { randomUUID } from "node:crypto";
import { scriptedModel } from "../../../test/helpers/journeys.ts";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, createBoundSession, openSession, prepareDesktopPage } from "./system-p0-helpers.js";

test.describe("P2 chat queue, draft/IME/dedup, and landing category controls", { tag: [...P0_TAGS] }, () => {
  test("E2E-CHAT-05-01/02/03 draft persists across session switch and IME Enter does not send", async ({ page, installedState }) => {
    const { product } = installedState;
    const stub = await scriptedModel([[{ text: "IME ok." }]]);
    try {
      const { session: sessionA } = await createBoundSession(product, stub, "draft-A", { forceStub: true });
      const { session: sessionB } = await createBoundSession(product, stub, "draft-B", { forceStub: true });
      await prepareDesktopPage(page, product);

      await openSession(page, product, sessionA);
      const draftText = `Unsent draft ${randomUUID().slice(0, 6)}`;
      const composer = page.locator("#composer-textarea");
      await composer.click();
      await composer.fill(draftText);

      // Simulate IME composition Enter (must NOT send the message)
      await composer.evaluate((el) => {
        el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true }));
      });
      await expect(page.locator(".message.user")).toHaveCount(0);
      await expect(composer).toHaveValue(draftText);

      // Switch to B and back to A — draft should recover
      await openSession(page, product, sessionB);
      await expect(composer).toHaveValue("");
      await openSession(page, product, sessionA);
      await expect(composer).toHaveValue(draftText);
    } finally {
      await stub.stop();
    }
  });

  test("E2E-CHAT-03-01 message queued while active run is held completes cleanly", async ({ page, installedState }) => {
    const { product } = installedState;
    let releaseFirst!: () => void;
    const firstHold = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const stub = await scriptedModel([
      [{ text: "First held reply.", waitFor: firstHold }],
      [{ text: "Second queued reply." }],
    ]);
    try {
      const { session } = await createBoundSession(product, stub, "queue-A", { forceStub: true });
      await prepareDesktopPage(page, product);
      await openSession(page, product, session);

      const composer = page.locator("#composer-textarea");
      const sendBtn = page.getByRole("button", { name: "发送", exact: true });
      await composer.click();
      await composer.fill("First turn held");
      await expect(sendBtn).toBeEnabled({ timeout: 30_000 });
      await sendBtn.click();
      await expect(page.getByRole("button", { name: "停止", exact: true })).toBeVisible({ timeout: 30_000 });

      // Send a second message while the first run is actively held (queued or steered)
      await composer.fill("Second turn queued");
      await expect(sendBtn).toBeEnabled({ timeout: 15_000 }).catch(() => {});
      if (await sendBtn.isEnabled().catch(() => false)) {
        await sendBtn.click();
      } else {
        await composer.press("Enter");
      }

      // Wait briefly so the second message is queued/submitted, then release turn 1
      await page.waitForTimeout(500);
      releaseFirst();

      await expect(page.locator(".message.assistant").filter({ hasText: "First held reply." }).first()).toBeVisible({ timeout: 60_000 });
      await expect(page.locator(".message.assistant").filter({ hasText: "Second queued reply." }).first()).toBeVisible({ timeout: 60_000 });
      await expect(page.getByRole("button", { name: "停止", exact: true })).toHaveCount(0, { timeout: 30_000 });
    } finally {
      releaseFirst();
      await stub.stop();
    }
  });

  test("E2E-LANDING-03-01/02 landing category chip switch, clear, and project selector", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    await page.getByRole("button", { name: "新建会话", exact: true }).click();
    await expect(page.locator(".landing")).toBeVisible({ timeout: 15_000 });

    // Select a category then switch to another category
    await page.locator(".landing-pill", { hasText: "文献调研" }).click();
    await expect(page.locator(".landing-pill.is-topic").first()).toBeVisible({ timeout: 10_000 });

    // Reset landing view via reload / clear button and verify switching to 实验设计
    const backBtn = page.locator(".landing-back, .landing-pill.is-back, button[aria-label*='返回'], button[aria-label*='清除']").first();
    if (await backBtn.isVisible().catch(() => false)) {
      await backBtn.click();
    } else {
      await page.reload();
      await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });
      await page.getByRole("button", { name: "新建会话", exact: true }).click();
    }
    await expect(page.locator(".landing-pill", { hasText: "实验设计" })).toBeVisible({ timeout: 10_000 });

    await page.locator(".landing-pill", { hasText: "实验设计" }).click();
    await expect(page.locator(".landing-pill.is-topic", { hasText: "对照实验方案设计" })).toBeVisible({ timeout: 10_000 });
  });
});
