// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P0 core chat flows: UI new session, CSV attachment analysis + follow-up, and stop/disconnect/restart recovery.
 * Cases: E2E-CHAT-01-01, E2E-CHAT-02-01, E2E-CHAT-02-02, E2E-CHAT-04-01, E2E-CHAT-04-02, E2E-CHAT-04-03.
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
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scriptedModel } from "../../../test/helpers/journeys.ts";
import { expect, test } from "./installed-fixture.js";
import {
  P0_TAGS,
  createBoundSession,
  openSession,
  prepareDesktopPage,
  sendAndWaitForRun,
} from "./system-p0-helpers.js";

test.describe("P0 core conversation journeys", { tag: [...P0_TAGS] }, () => {
  test("E2E-CHAT-01-01 new session via sidebar, first prompt, streaming completion, and persisted history after reload", async ({ installedState }) => {
    const { page, product } = installedState;
    await prepareDesktopPage(page, product);
    await expect(page.locator(".app-shell")).toBeVisible({ timeout: 60_000 });

    const beforeCount = await page.locator(".side-session").count();
    await page.getByRole("button", { name: "新建会话", exact: true }).click();
    await expect(page.locator(".landing")).toBeVisible();

    const marker = `CHAT01-${randomUUID().slice(0, 6)}`;
    const prompt = `请只回复 ${marker}，不要输出其他内容。`;
    const composer = page.locator("#composer-textarea");
    const sendBtn = page.getByRole("button", { name: "发送", exact: true });
    await composer.click();
    await composer.fill(prompt);
    if ((await composer.inputValue()) !== prompt) await composer.fill(prompt);
    await expect(sendBtn).toBeEnabled({ timeout: 30_000 });
    await sendBtn.click();

    await expect(page.locator(".message.user").last()).toContainText(marker, { timeout: 30_000 });
    const expectedReply = process.env.E2E_LLM_BASE_URL ? marker : "Owned final answer.";
    await expect(page.locator(".message.assistant").last()).toContainText(expectedReply, { timeout: 90_000 });

    const createdSessionId = await page.locator("main.main-area").getAttribute("data-session-id");
    expect(createdSessionId).toBeTruthy();
    expect(await page.locator(".side-session").count()).toBeGreaterThanOrEqual(beforeCount + 1);

    await page.reload();
    await expect(page.locator("main.main-area")).toHaveAttribute("data-session-id", createdSessionId!, { timeout: 30_000 });
    await expect(page.locator(".message.user").last()).toContainText(marker, { timeout: 30_000 });
    await expect(page.locator(".message.assistant").last()).toContainText(expectedReply);
  });

  test("E2E-CHAT-02-01/02 upload CSV attachment, analyze mean/max, follow up on range, and preview in workspace", async ({ installedState }) => {
    const { page, product } = installedState;
    const stub = await scriptedModel([
      [{ text: "CSV 读取完成：均值 5，最大值 C=9。" }],
      [{ text: "最大值 9 与最小值 2 的差值为 7。" }],
    ]);
    const uploadDir = await mkdtemp(join(tmpdir(), "sd-p0-chat-upload-"));
    const csvPath = join(uploadDir, "metrics.csv");
    await writeFile(csvPath, "item,value\nA,2\nB,4\nC,9\n", "utf8");
    try {
      const { session } = await createBoundSession(product, stub, "csv-analysis");
      await prepareDesktopPage(page, product);
      await openSession(page, product, session);
      await expect(page.locator("#composer-textarea")).toBeEnabled({ timeout: 30_000 });

      const uploadPosted = page.waitForResponse((res) => (
        res.request().method() === "POST"
        && res.url().includes(`/api/sessions/${session.id}/workspace/upload`)
      ));
      // Use a real disk path (matching packaged-l5-windows-test.spec.ts) so Electron CDP
      // uses native DOM.setFileInputFiles rather than synthetic buffer payloads.
      await page.locator(".composer-file-input").setInputFiles(csvPath);
      const uploadRes = await uploadPosted;
      expect(uploadRes.ok(), `metrics.csv upload failed with HTTP ${uploadRes.status()}`).toBe(true);
      await expect(page.locator(".attach-card").first()).toContainText("metrics.csv");

      const composer = page.locator("#composer-textarea");
      const sendBtn = page.getByRole("button", { name: "发送", exact: true });
      const prompt1 = "请读取上传的 CSV 文件 metrics.csv，计算 value 列的均值并指出最大值。";
      await composer.click();
      await composer.fill(prompt1);
      if ((await composer.inputValue()) !== prompt1) await composer.fill(prompt1);
      await expect(sendBtn).toBeEnabled({ timeout: 30_000 });
      await sendBtn.click();
      if (process.env.E2E_LLM_BASE_URL) {
        await expect(page.locator(".message.assistant").last()).toContainText(/5/, { timeout: 90_000 });
        await expect(page.locator(".message.assistant").last()).toContainText(/9/, { timeout: 30_000 });
      } else {
        await expect(page.locator(".message.assistant").last()).toContainText("均值 5，最大值 C=9", { timeout: 30_000 });
      }
      await expect(page.getByRole("button", { name: "停止", exact: true })).toHaveCount(0, { timeout: 90_000 });

      const second = await sendAndWaitForRun(page, product, session.id, "最大值与最小值的差是多少？");
      expect(second.status).toBe("completed");
      if (process.env.E2E_LLM_BASE_URL) {
        await expect(page.locator(".message.assistant").last()).toContainText(/7/);
      } else {
        await expect(page.locator(".message.assistant").last()).toContainText("差值为 7");
      }

      const files = await product.api(`/api/sessions/${session.id}/files`) as Array<{ path: string }>;
      expect(files.some((item) => item.path.endsWith("metrics.csv"))).toBe(true);
    } finally {
      await stub.stop();
      await rm(uploadDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  test("E2E-CHAT-04-01/02/03 active stop, reload mid-stream recovery, and full client restart isolation across two sessions", async ({ installedState }) => {
    let { page } = installedState;
    const { product } = installedState;
    let releaseA!: () => void;
    let releaseB!: () => void;
    const holdA = new Promise<void>((resolve) => { releaseA = resolve; });
    const holdB = new Promise<void>((resolve) => { releaseB = resolve; });
    const stubA = await scriptedModel([
      [{ waitFor: holdA, text: "Session A held turn." }],
      [{ text: "Session A continued answer." }],
    ]);
    const stubB = await scriptedModel([
      [{ waitFor: holdB, text: "Session B initial answer." }],
      [{ text: "Session B post-restart answer." }],
    ]);
    try {
      const { session: sessionA } = await createBoundSession(product, stubA, "recover-A", { forceStub: true });
      const { session: sessionB } = await createBoundSession(product, stubB, "recover-B", { forceStub: true });
      await prepareDesktopPage(page, product);
      await openSession(page, product, sessionA);

      // 1) Active stop against a genuinely held stubA stream
      const composerA = page.locator("#composer-textarea");
      await expect(composerA).toBeEnabled({ timeout: 30_000 });
      await composerA.fill("Long running task to stop");
      if ((await composerA.inputValue()) !== "Long running task to stop") {
        await composerA.fill("Long running task to stop");
      }
      const sendBtnA = page.getByRole("button", { name: "发送", exact: true });
      await expect(sendBtnA).toBeEnabled({ timeout: 30_000 });
      await sendBtnA.click();
      const stopBtn = page.getByRole("button", { name: "停止", exact: true });
      await expect(stopBtn).toBeVisible({ timeout: 30_000 });
      // Wait for POST /messages to persist the run on the server before clicking 停止,
      // otherwise /runs/current/cancel can return { cancelled: false } against an empty run list.
      await expect.poll(async () => {
        const runs = await product.api(`/api/sessions/${sessionA.id}/runs`) as Array<{ status: string }>;
        return runs.some((r) => r.status === "queued" || r.status === "running");
      }, { timeout: 30_000 }).toBe(true);
      await stopBtn.click();
      await expect.poll(async () => {
        const runs = await product.api(`/api/sessions/${sessionA.id}/runs`) as Array<{ status: string }>;
        return runs.some((r) => ["cancelled", "canceled", "stopped", "interrupted"].includes(r.status));
      }, { timeout: 30_000 }).toBe(true);
      releaseA();
      await expect(stopBtn).toHaveCount(0, { timeout: 30_000 });

      const afterStop = await sendAndWaitForRun(page, product, sessionA.id, "Continue after stop in A");
      expect(afterStop.status, afterStop.error).toBe("completed");
      const sessionAAnswer = (await page.locator(".message.assistant").last().textContent()) ?? "";
      expect(sessionAAnswer).toContain("Session A");

      // 2) Reload mid-stream against a genuinely held stubB turn
      await openSession(page, product, sessionB);
      await page.locator("#composer-textarea").fill("Init session B held for reload");
      await page.getByRole("button", { name: "发送", exact: true }).click();
      await expect.poll(async () => {
        const runs = await product.api(`/api/sessions/${sessionB.id}/runs`) as Array<{ status: string }>;
        return runs.some((r) => r.status === "queued" || r.status === "running");
      }, { timeout: 30_000 }).toBe(true);
      await page.reload();
      await expect(page.locator("main.main-area")).toHaveAttribute("data-session-id", sessionB.id, { timeout: 30_000 });
      releaseB();
      await expect.poll(async () => {
        const runs = await product.api(`/api/sessions/${sessionB.id}/runs`) as Array<{ status: string }>;
        return runs.some((r) => r.status === "completed");
      }, { timeout: 60_000 }).toBe(true);

      // 3) Full installed client restart verifies both sessions stay readable and isolated
      page = await product.restartApp();
      await expect.poll(async () => {
        try { return (await fetch(`${product.desktop}/api/health`)).status; } catch { return 0; }
      }, { timeout: 60_000 }).toBe(200);
      await openSession(page, product, sessionA);
      await expect(page.locator(".message.assistant").last()).toContainText(sessionAAnswer.includes("continued") ? "Session A continued answer." : "Session A held turn.", { timeout: 30_000 });
      await openSession(page, product, sessionB);
      const afterRestart = await sendAndWaitForRun(page, product, sessionB.id, "Message after client restart in B");
      expect(afterRestart.status, afterRestart.error).toBe("completed");
    } finally {
      releaseA();
      releaseB();
      await stubA.stop();
      await stubB.stop();
    }
  });
});
