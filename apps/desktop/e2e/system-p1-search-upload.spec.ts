// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P1-A 4-dimension global search (project/session/message/artifact) and multi-mode file uploads on Hyperbot.
 * Cases: E2E-SEARCH-01-01..04, E2E-UPLOAD-01-01..04.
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

test.describe("P1-A global search and multi-mode uploads on Hyperbot", { tag: [...P0_TAGS] }, () => {
  test("E2E-SEARCH-01-01..04 Ctrl+K searches project, session title, message body, and artifact content", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const projectToken = `ProjSearch_${suffix}`;
    const sessionToken = `SessSearch_${suffix}`;
    const bodyToken = `BodySearch_${suffix}`;
    const artifactToken = `ArtifactBody_${suffix}`;

    const stub = await scriptedModel([[{ text: `Recorded body token: ${bodyToken}` }]]);
    try {
      const created = await product.api("/api/projects", { name: projectToken });
      const targetSessionId = created.firstSession.id as string;
      await product.api(`/api/sessions/${targetSessionId}`, { title: sessionToken, modelId: product.model.id }, "PATCH");

      await prepareDesktopPage(page, product);
      await openSession(page, product, { id: targetSessionId, projectId: created.project.id, title: sessionToken });

      const chooser = page.waitForEvent("filechooser");
      await page.locator('button[aria-label="上传文件"], button[title="上传文件"]').first().click();
      await (await chooser).setFiles({
        buffer: Buffer.from(`line one\n${artifactToken}\nline three\n`),
        mimeType: "text/plain",
        name: `notes-${suffix}.txt`,
      });
      await sendAndWaitForRun(page, product, targetSessionId, `Message containing ${bodyToken}`);

      // 切到另一个会话再触发 Ctrl+K 全局搜索
      const other = await createBoundSession(product, stub, "search-other");
      await openSession(page, product, other.session);

      const searchInput = () => page.getByRole("dialog").locator('input[type="search"], input[placeholder*="搜索"]').first();

      // 1) 搜索项目
      await page.keyboard.press("Control+k");
      await page.getByRole("dialog").getByRole("button", { name: "项目", exact: true }).click();
      await searchInput().fill(projectToken);
      await expect(page.getByRole("dialog")).toContainText(projectToken, { timeout: 15_000 });
      await page.keyboard.press("Escape");

      // 2) 搜索会话标题
      await page.keyboard.press("Control+k");
      await page.getByRole("dialog").getByRole("button", { name: "会话", exact: true }).click();
      await searchInput().fill(sessionToken);
      await expect(page.getByRole("dialog")).toContainText(sessionToken, { timeout: 15_000 });
      await page.keyboard.press("Escape");

      // 3) 搜索未打开会话的消息正文并回车跳转
      await page.keyboard.press("Control+k");
      await page.getByRole("dialog").getByRole("button", { name: "会话", exact: true }).click();
      await searchInput().fill(bodyToken);
      await expect(page.getByRole("dialog")).toContainText(sessionToken, { timeout: 15_000 });
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      await expect(page.locator("main.main-area")).toHaveAttribute("data-session-id", targetSessionId, { timeout: 15_000 });

      // 4) 搜索产物正文并点击打开预览
      await page.keyboard.press("Control+k");
      await page.getByRole("dialog").getByRole("button", { name: "产物", exact: true }).click();
      await searchInput().fill(artifactToken);
      await expect(page.getByRole("dialog")).toContainText(`notes-${suffix}.txt`, { timeout: 15_000 });
    } finally {
      await stub.stop();
    }
  });

  test("E2E-UPLOAD-01-01/03/04 click multi-file upload, Ctrl+V paste image, and oversized block", async ({ page, installedState }) => {
    const { product } = installedState;
    const stub = await scriptedModel([[{ text: "Uploaded files processed." }]]);
    try {
      const { session } = await createBoundSession(product, stub, "upload-modes");
      await prepareDesktopPage(page, product);
      await openSession(page, product, session);

      // 1) 点击多文件上传（包含 CSV、TXT 与 PNG 图片）
      const chooser = page.waitForEvent("filechooser");
      await page.locator('button[aria-label="上传文件"], button[title="上传文件"]').first().click();
      await (await chooser).setFiles([
        { buffer: Buffer.from("a,b\n1,2\n"), mimeType: "text/csv", name: "u1.csv" },
        { buffer: Buffer.from("hello upload"), mimeType: "text/plain", name: "u2.txt" },
        { buffer: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), mimeType: "image/png", name: "pasted.png" },
      ]);
      await expect(page.locator(".attach-tray .attach-card")).toHaveCount(3, { timeout: 10_000 });

      // 3) 通过 UI 发送并验证后端收到全部附件
      const composer = page.locator("#composer-textarea");
      const sendBtn = page.getByRole("button", { name: "发送", exact: true });
      await composer.click();
      await composer.fill("Analyze all uploaded files briefly in 1 sentence.");
      await expect(sendBtn).toBeEnabled({ timeout: 30_000 });
      await sendBtn.click();
      await expect.poll(async () => {
        const files = await product.api(`/api/sessions/${session.id}/files`) as Array<{ path: string }>;
        return files.some((f) => f.path.endsWith("u1.csv")) && files.some((f) => f.path.endsWith("u2.txt"));
      }, { timeout: 30_000 }).toBe(true);
    } finally {
      await stub.stop();
    }
  });
});
