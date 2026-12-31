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
    const beforeQuotas = await product.api("/api/quota-settings");
    // Valid 1x1 transparent PNG bytes
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
      "base64",
    );
    const uploadDir = await mkdtemp(join(tmpdir(), "sd-p1-upload-"));
    const csvPath = join(uploadDir, "u1.csv");
    const txtPath = join(uploadDir, "u2.txt");
    const oversizedPath = join(uploadDir, "oversized-blocked.txt");
    await writeFile(csvPath, "a,b\n1,2\n", "utf8");
    await writeFile(txtPath, "hello upload", "utf8");
    await writeFile(oversizedPath, Buffer.alloc(1024, "x"));
    try {
      const { session } = await createBoundSession(product, stub, "upload-modes");
      await prepareDesktopPage(page, product);
      await openSession(page, product, session);
      await expect(page.locator("#composer-textarea")).toBeEnabled({ timeout: 30_000 });

      // 1) 多文件上传（CSV + TXT，使用真实磁盘路径避免 Electron CDP buffer payload 静默丢事件）
      const firstUploadDone = page.waitForResponse((res) =>
        res.url().includes("/workspace/upload") && res.request().method() === "POST");
      await page.locator(".composer-file-input").setInputFiles([csvPath, txtPath]);
      expect((await firstUploadDone).status()).toBeLessThan(300);
      await expect(page.locator(".attach-tray .attach-card")).toHaveCount(2, { timeout: 10_000 });
      await expect(page.locator(".attach-tray .attach-card.is-uploading")).toHaveCount(0, { timeout: 15_000 });

      // 2) 通过 paste 事件模拟 Ctrl+V 粘贴 PNG 图片
      const pasteUploadDone = page.waitForResponse((res) =>
        res.url().includes("/workspace/upload") && res.request().method() === "POST");
      const composer = page.locator("#composer-textarea");
      await composer.click();
      await composer.evaluate((el, b64) => {
        const binary = atob(b64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
        const file = new File([bytes], "pasted.png", { type: "image/png" });
        const dt = new DataTransfer();
        dt.items.add(file);
        el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
      }, pngBytes.toString("base64"));
      expect((await pasteUploadDone).status()).toBeLessThan(300);
      await expect(page.locator(".attach-tray .attach-card")).toHaveCount(3, { timeout: 10_000 });

      // 3) 通过 UI 发送并验证后端收到全部 3 个附件（含 PNG）
      const sendBtn = page.getByRole("button", { name: "发送", exact: true });
      await composer.fill("Analyze all uploaded files briefly in 1 sentence.");
      await expect(sendBtn).toBeEnabled({ timeout: 30_000 });
      await sendBtn.click();
      await expect.poll(async () => {
        const files = await product.api(`/api/sessions/${session.id}/files`) as Array<{ path: string }>;
        return files.some((f) => f.path.endsWith("u1.csv"))
          && files.some((f) => f.path.endsWith("u2.txt"))
          && files.some((f) => f.path.endsWith(".png"));
      }, { timeout: 30_000 }).toBe(true);

      // 4) 超限上传拦截：将单文件上限临时压低至 100B 后上传 1KB 文件，断言被拒且未落盘
      await product.api("/api/quota-settings", { ...beforeQuotas, uploadMaxFileBytes: 100 }, "PUT");
      await page.reload();
      await openSession(page, product, session);
      await expect(page.locator("#composer-textarea")).toBeEnabled({ timeout: 30_000 });
      await page.locator(".composer-file-input").setInputFiles(oversizedPath);
      await expect(page.locator(".toast, [role='alert'], .attach-card.is-failed").first()).toBeVisible({ timeout: 15_000 });
      const filesAfterReject = await product.api(`/api/sessions/${session.id}/files`) as Array<{ path: string }>;
      expect(filesAfterReject.some((f) => f.path.endsWith("oversized-blocked.txt"))).toBe(false);
    } finally {
      await product.api("/api/quota-settings", beforeQuotas, "PUT").catch(() => {});
      await stub.stop();
      await rm(uploadDir, { recursive: true, force: true }).catch(() => {});
    }
  });
});
