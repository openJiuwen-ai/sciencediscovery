// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P6 client-wide UI boundary coverage from external review addendum:
 *   locale switch, draft isolation race, panel/narrow-viewport resilience,
 *   file upload boundaries, search stale-response guard, archive idempotency,
 *   trajectory export, session branch boundary, and Escape focus/overlay cleanup.
 * Cases: CLIENT-GAP-08, CLIENT-GAP-10, CLIENT-GAP-12, CLIENT-GAP-13, CLIENT-GAP-14,
 *   CLIENT-GAP-15, CLIENT-GAP-18, CLIENT-GAP-19, CLIENT-GAP-21, CLIENT-GAP-22,
 *   CLIENT-GAP-35, E2E-RISK-LIFE-03, E2E-RISK-SEARCH-01.
 * Steps:
 *   1. Launch the installed ScienceDiscovery.exe client over CDP with an isolated userData/dataDir.
 *   2. Drive each UI boundary, layout resize, and async response ordering scenario.
 *   3. Assert clean UI state, strict session isolation, and zero uncaught page errors.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached via CDP with Hyperbot backend.
 * Type: mocked
 * LLM: Deterministic local model stub by default; no real LLM required.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: None.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, isolated app state, and temporary files.
 */
import { errors } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { LOCALE_STORAGE_KEY } from "../src/state/storage.js";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, openSession, prepareDesktopPage, sendAndWaitForRun } from "./system-p0-helpers.js";

test.describe("P6 client-wide UI boundaries and async guards", { tag: [...P0_TAGS] }, () => {
  test("CLIENT-GAP-08 switching locale between zh-CN and en preserves session and draft across reload", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P6-Locale-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    const session = { id: created.firstSession.id, projectId: created.project.id, title: `P6-Locale-${suffix}` };
    const draft = `LOCALE_DRAFT_${suffix}`;

    try {
      await product.api(`/api/sessions/${session.id}`, { title: session.title }, "PATCH");
      await prepareDesktopPage(page, product);
      await openSession(page, product, session);
      await page.locator("#composer-textarea").fill(draft);

      // Switch to English and reload
      await page.evaluate((key) => window.localStorage.setItem(key, "en"), LOCALE_STORAGE_KEY);
      await page.reload();
      await openSession(page, product, session);
      await expect(page.getByRole("button", { name: "Settings", exact: true })).toBeVisible();
      await expect(page.locator("#composer-textarea")).toHaveValue(draft);

      // Switch back to zh-CN and confirm UI & draft restore cleanly
      await page.evaluate((key) => window.localStorage.setItem(key, "zh-CN"), LOCALE_STORAGE_KEY);
      await page.reload();
      await openSession(page, product, session);
      await expect(page.getByRole("button", { name: "设置", exact: true })).toBeVisible();
      await expect(page.locator("#composer-textarea")).toHaveValue(draft);
    } finally {
      await page.evaluate((key) => window.localStorage.setItem(key, "zh-CN"), LOCALE_STORAGE_KEY).catch(() => {});
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });

  test("CLIENT-GAP-10 rapid draft switching between sessions A and B never overwrites either draft", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const pA = await product.api("/api/projects", { name: `P6-RaceA-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    const pB = await product.api("/api/projects", { name: `P6-RaceB-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    const draftA = `DRAFT_ALPHA_${suffix}`;
    const draftB = `DRAFT_BETA_${suffix}`;

    try {
      await product.api(`/api/sessions/${pA.firstSession.id}`, { title: `P6-RaceA-${suffix}` }, "PATCH");
      await product.api(`/api/sessions/${pB.firstSession.id}`, { title: `P6-RaceB-${suffix}` }, "PATCH");
      await prepareDesktopPage(page, product);

      const composer = page.locator("#composer-textarea");
      await openSession(page, product, { id: pA.firstSession.id, projectId: pA.project.id, title: `P6-RaceA-${suffix}` });
      await composer.fill(draftA);
      await openSession(page, product, { id: pB.firstSession.id, projectId: pB.project.id, title: `P6-RaceB-${suffix}` });
      await composer.fill(draftB);

      // Rapid round-trip back to A and B
      await openSession(page, product, { id: pA.firstSession.id, projectId: pA.project.id, title: `P6-RaceA-${suffix}` });
      await expect(composer).toHaveValue(draftA);
      await openSession(page, product, { id: pB.firstSession.id, projectId: pB.project.id, title: `P6-RaceB-${suffix}` });
      await expect(composer).toHaveValue(draftB);
    } finally {
      await product.api(`/api/projects/${pA.project.id}`, { confirmationId: pA.project.id }, "DELETE").catch(() => {});
      await product.api(`/api/projects/${pB.project.id}`, { confirmationId: pB.project.id }, "DELETE").catch(() => {});
    }
  });

  test("CLIENT-GAP-12 right workspace panel toggles open and closed without losing active session", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P6-Panel-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    try {
      await product.api(`/api/sessions/${created.firstSession.id}`, { title: `P6-Panel-${suffix}` }, "PATCH");
      await prepareDesktopPage(page, product);
      await openSession(page, product, { id: created.firstSession.id, projectId: created.project.id, title: `P6-Panel-${suffix}` });

      const run = await sendAndWaitForRun(page, product, created.firstSession.id, "Start a conversation before opening the workspace panel.");
      expect(run.status).toBe("completed");

      const shell = page.locator(".app-shell");
      const main = page.locator("main.main-area");
      const openPanel = page.getByRole("button", { name: "工作区面板", exact: true });
      const closePanel = page.getByRole("button", { name: "收起面板", exact: true });
      if (await closePanel.isVisible()) await closePanel.click();
      await expect(shell).toHaveClass(/\bworkspace-hidden\b/);
      await openPanel.click();
      await expect(shell).toHaveClass(/\bpanel-open\b/);
      await expect(main).toHaveAttribute("data-session-id", created.firstSession.id);
      await closePanel.click();
      await expect(shell).toHaveClass(/\bworkspace-hidden\b/);
      await expect(main).toHaveAttribute("data-session-id", created.firstSession.id);
    } finally {
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });

  test("CLIENT-GAP-13 viewport round-trip 700 -> 900 -> 1280 keeps shell operable with no trapped overlay", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    for (const width of [700, 900, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      await page.waitForTimeout(200);
      await expect(page.locator(".app-shell")).toBeVisible();
      await expect(page.locator(".rail-item[data-guide='settings'], button:has-text('设置')").first()).toBeVisible();
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  });

  test("CLIENT-GAP-14 & CLIENT-GAP-15 0-byte, normal, and duplicate file uploads behave deterministically", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P6-Upload-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    const sessionId = created.firstSession.id;

    const upload = async (name: string, buffer: Buffer) => {
      const response = await page.request.post(`${product.desktop}/api/sessions/${sessionId}/workspace/upload?conflict=rename`, {
        headers: { authorization: `Bearer ${product.token}` },
        multipart: { files: { name, buffer, mimeType: "text/plain" } },
      });
      expect(response.status()).toBe(201);
      return await response.json() as { uploaded: Array<{ path: string; size: number; status: string }> };
    };
    try {
      const emptyName = `empty-${suffix}.txt`;
      expect((await upload(emptyName, Buffer.alloc(0))).uploaded).toMatchObject([{ path: emptyName, size: 0, status: "created" }]);

      const fileName = `dup-${suffix}.txt`;
      const renamedPath = `dup-${suffix}-1.txt`;
      expect((await upload(fileName, Buffer.from("v1"))).uploaded).toMatchObject([{ path: fileName, status: "created" }]);
      expect((await upload(fileName, Buffer.from("version two"))).uploaded).toMatchObject([{ path: renamedPath, status: "renamed" }]);
      const files = await product.api(`/api/sessions/${sessionId}/files`);
      expect(files).toEqual(expect.arrayContaining([
        expect.objectContaining({ path: emptyName, size: 0 }),
        expect.objectContaining({ path: fileName, size: 2 }),
        expect.objectContaining({ path: renamedPath, size: 11 }),
      ]));
    } finally {
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });

  test("CLIENT-GAP-18 & E2E-RISK-SEARCH-01 late response from query A does not overwrite results for query B", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const tokenA = `ALPHA_SEARCH_${suffix}`;
    const tokenB = `BETA_SEARCH_${suffix}`;
    const pA = await product.api("/api/projects", { name: tokenA }) as { project: { id: string } };
    const pB = await product.api("/api/projects", { name: tokenB }) as { project: { id: string } };
    const releaseA = Promise.withResolvers<void>();
    const searchPath = "**/api/search?**";
    const isQueryA = (url: string) => new URL(url).searchParams.get("q") === tokenA;

    try {
      await page.route(searchPath, async (route) => {
        if (isQueryA(route.request().url())) await releaseA.promise;
        await route.continue();
      });

      await prepareDesktopPage(page, product);
      await page.keyboard.press("Control+k");
      const dialog = page.getByRole("dialog").last();
      const input = dialog.locator('input[type="search"], input[placeholder*="搜索"]').first();
      const sentA = page.waitForRequest((request) => isQueryA(request.url()));
      await input.fill(tokenA);
      await sentA;
      await input.fill(tokenB);
      const resultA = dialog.getByRole("option", { name: tokenA, exact: true });
      const resultB = dialog.getByRole("option", { name: tokenB, exact: true });
      await expect(resultB).toBeVisible({ timeout: 15_000 });

      const responseA = page.waitForResponse((response) => isQueryA(response.url()));
      releaseA.resolve();
      const stale = await responseA;
      expect(stale.status()).toBe(200);
      expect(await stale.text()).toContain(tokenA);
      await expect(resultA.waitFor({ state: "visible", timeout: 600 })).rejects.toThrow(errors.TimeoutError);
      await expect(resultB).toBeVisible();
      await page.keyboard.press("Escape");
    } finally {
      releaseA.resolve();
      await page.unroute(searchPath);
      await product.api(`/api/projects/${pA.project.id}`, { confirmationId: pA.project.id }, "DELETE").catch(() => {});
      await product.api(`/api/projects/${pB.project.id}`, { confirmationId: pB.project.id }, "DELETE").catch(() => {});
    }
  });

  test("CLIENT-GAP-19 & E2E-RISK-LIFE-03 repeated archive and unarchive are idempotent and keep session writable", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P6-ArchIdem-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    const sessionId = created.firstSession.id;

    try {
      await product.api(`/api/sessions/${sessionId}/archive`, {}, "POST");
      const firstArch = await product.api(`/api/sessions/${sessionId}`) as { archivedAt?: string | null };
      expect(firstArch.archivedAt).toBeTruthy();

      const secondArchive = await product.api(`/api/sessions/${sessionId}/archive`, {}, "POST", 200);
      expect(secondArchive.archivedAt).toBe(firstArch.archivedAt);

      for (let i = 0; i < 2; i++) {
        const restored = await product.api(`/api/sessions/${sessionId}/restore`, {}, "POST", 200);
        expect(restored.archivedAt).toBeFalsy();
      }
      const title = `P6 Restored ${suffix}`;
      await product.api(`/api/sessions/${sessionId}`, { title }, "PATCH", 200);
      expect(await product.api(`/api/sessions/${sessionId}`)).toMatchObject({ title });
    } finally {
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });

  test("CLIENT-GAP-21 trajectory export on empty session returns valid non-500 response", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P6-Traj-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    try {
      const res = await fetch(`${product.desktop}/api/sessions/${created.firstSession.id}/trajectory`, {
        headers: { authorization: `Bearer ${product.token}` },
        signal: AbortSignal.timeout(10_000),
      });
      expect(res.status).toBeLessThan(500);
    } finally {
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });

  test("CLIENT-GAP-22 branching a nonexistent messageId fails cleanly without creating orphan sessions", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P6-Branch-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    try {
      const projectSessionsPath = `/api/projects/${created.project.id}/sessions?state=all`;
      const before = (await product.api(projectSessionsPath) as Array<{ id: string }>).map(({ id }) => id);
      expect(before).toContain(created.firstSession.id);
      const refusal = await product.api(`/api/sessions/${created.firstSession.id}/conversation-branches`, {
        messageId: randomUUID(), requestId: randomUUID(),
      }, "POST", 409);
      expect(refusal.error).toBe("只能从已完成的正式回复创建分支。");
      expect((await product.api(projectSessionsPath) as Array<{ id: string }>).map(({ id }) => id)).toEqual(before);
    } finally {
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });

  test("CLIENT-GAP-35 Escape cleanly dismisses Search and Settings dialogs without leaving stuck overlays", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);

    await page.keyboard.press("Control+k");
    await expect(page.getByRole("dialog").last()).toBeVisible({ timeout: 10_000 });
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0, { timeout: 10_000 });

    await page.locator('.rail-item[data-guide="settings"]').click();
    await expect(page.getByRole("dialog", { name: "设置", exact: true })).toBeVisible({ timeout: 10_000 });
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0, { timeout: 10_000 });
  });
});
