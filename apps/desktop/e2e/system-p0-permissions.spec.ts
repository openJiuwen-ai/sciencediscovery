// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P0 permission approval modes: ask_for_dangerous (deny / allow_once / allow_matching), auto, always_allow, and runtime switching.
 * Cases: E2E-PERM-01-01, E2E-PERM-01-02, E2E-PERM-01-03, E2E-PERM-02-01, E2E-PERM-02-02, E2E-PERM-02-03.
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
import {
  P0_TAGS,
  createBoundSession,
  openSession,
  prepareDesktopPage,
  sendAndWaitForRun,
} from "./system-p0-helpers.js";

test.describe("P0 permission modes and approval card decisions", { tag: [...P0_TAGS] }, () => {
  test("E2E-PERM-01-01/02/03 ask_for_dangerous supports deny, allow_once, and session-scoped allow_matching", async ({ page, installedState }) => {
    const { product } = installedState;
    const markerA = `perm-a-${randomUUID().slice(0, 6)}.txt`;
    const markerB = `perm-b-${randomUUID().slice(0, 6)}.txt`;
    const stub = await scriptedModel([
      [{ tool: "run_shell", arguments: { command: `echo denied > ${markerA}` } }, { text: "Denied step finished." }],
      [{ tool: "run_shell", arguments: { command: `echo once > ${markerA}` } }, { text: "Allowed once finished." }],
      [{ tool: "run_shell", arguments: { command: `echo second > ${markerB}` } }, { text: "Matching step finished." }],
      [{ tool: "run_shell", arguments: { command: `echo cross > ${markerB}` } }, { text: "Cross session finished." }],
    ]);
    try {
      const { session: sessionA } = await createBoundSession(product, stub, "perm-A", { approvalMode: "ask_for_dangerous" });
      const { session: sessionB } = await createBoundSession(product, stub, "perm-B", { approvalMode: "ask_for_dangerous" });
      await prepareDesktopPage(page, product);
      await openSession(page, product, sessionA);

      const realLlm = Boolean(process.env.E2E_LLM_BASE_URL);
      const submit = async (text: string) => {
        const composer = page.locator("#composer-textarea");
        const sendBtn = page.getByRole("button", { name: "发送", exact: true });
        await composer.click();
        await composer.fill(text);
        if ((await composer.inputValue()) !== text) await composer.fill(text);
        await expect(sendBtn).toBeEnabled({ timeout: 30_000 });
        await sendBtn.click();
      };
      const waitIdle = async (sessionId: string) => {
        await expect.poll(async () => {
          const runs = await product.api(`/api/sessions/${sessionId}/runs`) as Array<{ status: string }>;
          return !runs.some((r) => r.status === "queued" || r.status === "running");
        }, { timeout: 90_000 }).toBe(true);
      };
      // 1) 拒绝 (deny)
      await submit(realLlm ? `请调用 run_shell 工具执行命令：echo denied > ${markerA}` : "Run shell command 1");
      const card1 = page.locator(".permission-card").first();
      await expect(card1).toBeVisible({ timeout: 60_000 });
      await card1.getByRole("button", { name: "拒绝", exact: true }).click();
      if (realLlm) {
        await expect(card1).toHaveCount(0, { timeout: 30_000 });
        await waitIdle(sessionA.id);
        await expect(page.locator(".message.assistant").last()).toContainText(/denied|refused|拒绝|取消/i, { timeout: 60_000 });
      } else {
        await expect(page.locator(".message.assistant").last()).toContainText("Denied step finished.", { timeout: 60_000 });
      }
      const filesAfterDeny = await product.api(`/api/sessions/${sessionA.id}/files`) as Array<{ path: string }>;
      expect(filesAfterDeny.some((f) => f.path.endsWith(markerA))).toBe(false);

      // 2) 仅允许一次 (allow_once)
      await submit(realLlm ? `请调用 run_shell 工具执行命令：echo once > ${markerA}` : "Run shell command 2");
      const card2 = page.locator(".permission-card").first();
      await expect(card2).toBeVisible({ timeout: 60_000 });
      await card2.getByRole("button", { name: "仅允许一次", exact: true }).click();
      if (realLlm) {
        await expect(card2).toHaveCount(0, { timeout: 30_000 });
        await expect.poll(async () => {
          const files = await product.api(`/api/sessions/${sessionA.id}/files`) as Array<{ path: string }>;
          return files.some((f) => f.path.endsWith(markerA));
        }, { timeout: 60_000 }).toBe(true);
        await waitIdle(sessionA.id);
      } else {
        await expect(page.locator(".message.assistant").last()).toContainText("Allowed once finished.", { timeout: 60_000 });
      }

      // 3) 再次触发并点击 允许同类操作 (allow_matching)
      await submit(realLlm ? `请调用 run_shell 工具执行命令：echo second > ${markerB}` : "Run shell command 3");
      const card3 = page.locator(".permission-card").first();
      await expect(card3).toBeVisible({ timeout: 60_000 });
      await card3.getByRole("button", { name: "允许同类操作", exact: true }).click();
      if (realLlm) {
        await expect(card3).toHaveCount(0, { timeout: 30_000 });
        await expect.poll(async () => {
          const files = await product.api(`/api/sessions/${sessionA.id}/files`) as Array<{ path: string }>;
          return files.some((f) => f.path.endsWith(markerB));
        }, { timeout: 60_000 }).toBe(true);
        await waitIdle(sessionA.id);
      } else {
        await expect(page.locator(".message.assistant").last()).toContainText("Matching step finished.", { timeout: 60_000 });
      }

      // 4) 跨会话 B 负向对照：同一命令在 B 仍需审批
      await openSession(page, product, sessionB);
      await submit(realLlm ? `请调用 run_shell 工具执行命令：echo cross > ${markerB}` : "Run shell command in B");
      const cardB = page.locator(".permission-card").first();
      await expect(cardB).toBeVisible({ timeout: 60_000 });
      await cardB.getByRole("button", { name: "仅允许一次", exact: true }).click();
      if (realLlm) {
        await expect(cardB).toHaveCount(0, { timeout: 30_000 });
        await expect.poll(async () => {
          const files = await product.api(`/api/sessions/${sessionB.id}/files`) as Array<{ path: string }>;
          return files.some((f) => f.path.endsWith(markerB));
        }, { timeout: 60_000 }).toBe(true);
        await waitIdle(sessionB.id);
      } else {
        await expect(page.locator(".message.assistant").last()).toContainText("Cross session finished.", { timeout: 60_000 });
      }
    } finally {
      await stub.stop();
    }
  });

  test("E2E-PERM-02-01/02/03 auto vs always_allow and composer mode switching", async ({ page, installedState }) => {
    const { product } = installedState;
    const marker = `full-${randomUUID().slice(0, 6)}.txt`;
    const stub = await scriptedModel([
      [{ text: "Auto mode answer." }],
      [{ tool: "run_shell", arguments: { command: `echo full > ${marker}` } }, { text: "Full access completed." }],
    ]);
    try {
      const { session } = await createBoundSession(product, stub, "perm-modes", { approvalMode: "auto" });
      await prepareDesktopPage(page, product);
      await openSession(page, product, session);

      const realLlm = Boolean(process.env.E2E_LLM_BASE_URL);
      const first = await sendAndWaitForRun(page, product, session.id, realLlm ? "请只回复 AUTO_MODE_OK，不要调用任何工具。" : "Auto mode check");
      expect(first.status).toBe("completed");
      await expect(page.locator(".permission-card")).toHaveCount(0);

      // 通过底部工具栏权限按钮切换到 完全访问 (always_allow)
      await page.getByRole("button", { name: "自动审批", exact: true }).click();
      await page.locator(".session-flyout-row").filter({ hasText: /完全访问/ }).click();
      await page.keyboard.press("Escape");

      const updated = await product.api(`/api/sessions/${session.id}`) as { approvalMode: string };
      expect(updated.approvalMode).toBe("always_allow");

      const second = await sendAndWaitForRun(page, product, session.id, realLlm ? `请调用 run_shell 工具执行命令：echo full > ${marker}；拿到结果后立即回复 FULL_ACCESS_OK，不要调用 wait_for_runner。` : "Execute shell in always_allow");
      expect(second.status).toBe("completed");
      await expect(page.locator(".permission-card")).toHaveCount(0);
      if (!realLlm) {
        await expect(page.locator(".message.assistant").last()).toContainText("Full access completed.");
      }
    } finally {
      await stub.stop();
    }
  });
});
