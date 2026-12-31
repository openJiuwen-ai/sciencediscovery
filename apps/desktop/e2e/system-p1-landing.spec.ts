// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P1-A Welcome page (Landing) 3 scientific categories x 8 sub-topics end-to-end on Hyperbot.
 * Cases: E2E-LANDING-01-01..04, E2E-LANDING-02-01..04.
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
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, prepareDesktopPage } from "./system-p0-helpers.js";

const RESEARCH_TOPICS = [
  { id: "E2E-LANDING-01-01", topic: "研究现状综述" },
  { id: "E2E-LANDING-01-02", topic: "关键技术调研" },
  { id: "E2E-LANDING-01-03", topic: "前沿论文追踪" },
  { id: "E2E-LANDING-01-04", topic: "竞品技术分析" },
] as const;

const OTHER_TOPICS = [
  { id: "E2E-LANDING-02-01", category: "实验设计", topic: "对照实验方案设计" },
  { id: "E2E-LANDING-02-02", category: "实验设计", topic: "抗氧化实验设计" },
  { id: "E2E-LANDING-02-03", category: "数据分析", topic: "蛋白质组学分析" },
  { id: "E2E-LANDING-02-04", category: "数据分析", topic: "单细胞测序分析" },
] as const;

test.describe("P1-A landing scientific scenarios on Hyperbot", { tag: [...P0_TAGS] }, () => {
  for (const item of RESEARCH_TOPICS) {
    test(`${item.id} 文献调研 › ${item.topic} fills editable prompt and completes reply`, async ({ page, installedState }) => {
      const { product } = installedState;
      await prepareDesktopPage(page, product);

      await page.getByRole("button", { name: "新建会话", exact: true }).click();
      await expect(page.locator("main.main-area")).toHaveAttribute("aria-busy", "false", { timeout: 30_000 });
      await expect(page.locator(".landing")).toBeVisible({ timeout: 30_000 });
      await page.locator(".landing-pill", { hasText: "文献调研" }).click();
      await page.locator(".landing-pill.is-topic", { hasText: item.topic }).click();

      const composer = page.locator("#composer-textarea");
      await expect.poll(async () => (await composer.inputValue()).trim().length, { timeout: 10_000 }).toBeGreaterThan(10);
      const seeded = await composer.inputValue();
      await composer.fill(`${seeded}\n请用2句话简要回答。\n[${item.id}]`);
      const sendBtn = page.getByRole("button", { name: "发送", exact: true });
      await expect(sendBtn).toBeEnabled({ timeout: 30_000 });
      await sendBtn.click();

      await expect(page.locator(".message.user").last()).toContainText(item.id, { timeout: 30_000 });
      await expect.poll(async () => {
        const sid = await page.locator("main.main-area").getAttribute("data-session-id");
        if (!sid) return false;
        const runs = await product.api(`/api/sessions/${sid}/runs`) as Array<{ status: string }>;
        return runs.some((r) => ["completed", "succeeded"].includes(r.status));
      }, { timeout: 120_000 }).toBe(true);
      await expect(page.getByRole("button", { name: "停止", exact: true })).toHaveCount(0, { timeout: 30_000 });
      await expect(page.locator(".message.assistant").last()).toBeVisible({ timeout: 30_000 });
    });
  }

  for (const item of OTHER_TOPICS) {
    test(`${item.id} ${item.category} › ${item.topic} fills editable prompt and completes reply`, async ({ page, installedState }) => {
      const { product } = installedState;
      await prepareDesktopPage(page, product);

      await page.getByRole("button", { name: "新建会话", exact: true }).click();
      await expect(page.locator("main.main-area")).toHaveAttribute("aria-busy", "false", { timeout: 30_000 });
      await expect(page.locator(".landing")).toBeVisible({ timeout: 30_000 });
      await page.locator(".landing-pill", { hasText: item.category }).click();
      await page.locator(".landing-pill.is-topic", { hasText: item.topic }).click();

      const composer = page.locator("#composer-textarea");
      await expect.poll(async () => (await composer.inputValue()).trim().length, { timeout: 10_000 }).toBeGreaterThan(10);
      const seeded = await composer.inputValue();
      await composer.fill(`${seeded}\n请用2句话简要回答。\n[${item.id}]`);
      const sendBtn = page.getByRole("button", { name: "发送", exact: true });
      await expect(sendBtn).toBeEnabled({ timeout: 30_000 });
      await sendBtn.click();

      await expect(page.locator(".message.user").last()).toContainText(item.id, { timeout: 30_000 });
      await expect.poll(async () => {
        const sid = await page.locator("main.main-area").getAttribute("data-session-id");
        if (!sid) return false;
        const runs = await product.api(`/api/sessions/${sid}/runs`) as Array<{ status: string }>;
        return runs.some((r) => ["completed", "succeeded"].includes(r.status));
      }, { timeout: 120_000 }).toBe(true);
      await expect(page.getByRole("button", { name: "停止", exact: true })).toHaveCount(0, { timeout: 30_000 });
      await expect(page.locator(".message.assistant").last()).toBeVisible({ timeout: 30_000 });
    });
  }
});
