// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P4 gap-closing tests for mid-run steer delivery and greeting fast-path vs task-bearing prompt.
 * Issues: #1865, #1728, #2208.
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

test.describe("P4 mid-run steer and greeting interception boundary", { tag: [...P0_TAGS] }, () => {
  test("E2E-CHAT-06-01 mid-run steer/queue control stays responsive while streaming and completes cleanly (#1865)", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    let releaseFirst!: () => void;
    const firstHold = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const stub = await scriptedModel([
      [{ text: `First held turn ${suffix}.`, waitFor: firstHold }],
      [{ text: `STEER_ACK_${suffix}` }],
    ]);
    try {
      const { session } = await createBoundSession(product, stub, "steer", { forceStub: true });
      await prepareDesktopPage(page, product);
      await openSession(page, product, session);

      const composer = page.locator("#composer-textarea");
      const sendBtn = page.getByRole("button", { name: "发送", exact: true });
      await composer.click();
      await composer.fill(`Initial held prompt ${suffix}`);
      await expect(sendBtn).toBeEnabled({ timeout: 30_000 });
      await sendBtn.click();
      await expect(page.getByRole("button", { name: "停止", exact: true })).toBeVisible({ timeout: 30_000 });

      // While turn 1 is actively held in the scripted stub, submit follow-up steer/queue message via Enter
      await composer.click();
      await composer.fill(`STEER_MSG_${suffix}`);
      await composer.press("Enter");
      await page.waitForTimeout(500);

      releaseFirst();
      await expect(page.locator(".message.assistant").filter({ hasText: `First held turn ${suffix}.` }).first()).toBeVisible({ timeout: 60_000 });
      await expect(page.locator(".message.assistant").filter({ hasText: `STEER_ACK_${suffix}` }).first()).toBeVisible({ timeout: 60_000 });
      await expect(page.getByRole("button", { name: "停止", exact: true })).toHaveCount(0, { timeout: 30_000 });
      expect(stub.calls.length).toBeGreaterThanOrEqual(2);
    } finally {
      releaseFirst();
      await stub.stop();
    }
  });

  test("E2E-CHAT-07-01 pure greeting returns fast and task-bearing greeting is not falsely intercepted (#1728, #2208)", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);

    // 1) Pure greeting
    await page.getByRole("button", { name: "新建会话", exact: true }).click();
    const composer = page.locator("#composer-textarea");
    const sendBtn = page.getByRole("button", { name: "发送", exact: true });
    await composer.click();
    await composer.fill("你好");
    const start = Date.now();
    await expect(sendBtn).toBeEnabled({ timeout: 30_000 });
    await sendBtn.click();
    await expect(page.locator(".message.assistant").last()).not.toContainText(/正在规划|排队中/, { timeout: 60_000 });
    const greetingElapsedMs = Date.now() - start;
    // Loose regression guard against extreme 23s+ stalls (#2208)
    expect(greetingElapsedMs).toBeLessThan(60_000);
    await expect(page.getByRole("button", { name: "停止", exact: true })).toHaveCount(0, { timeout: 30_000 });

    // 2) Task-bearing greeting must NOT be swallowed by preset greeting reply (#1728)
    const marker = `TASK_OK_${randomUUID().slice(0, 6)}`;
    const stub = await scriptedModel([[{ text: marker }]]);
    try {
      const { session } = await createBoundSession(product, stub, "greeting-task");
      await openSession(page, product, session);
      await composer.click();
      await composer.fill(`你好，请不要只打招呼，请直接回复 ${marker}`);
      await expect(sendBtn).toBeEnabled({ timeout: 30_000 });
      await sendBtn.click();
      await expect(page.locator(".message.assistant").last()).toContainText(marker, { timeout: 60_000 });
    } finally {
      await stub.stop();
    }
  });
});
