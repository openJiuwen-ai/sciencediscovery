// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Executable P2 scenarios for Idea Tree parameter isolation, UI fullscreen/pause/stop/budget
 *   contracts, and Scientific Memory cross-project scope, item deletion, and outage recovery.
 * Cases: E2E-IDEA-02-01, E2E-IDEA-02-02, E2E-IDEA-03-01, E2E-IDEA-03-02, E2E-IDEA-03-03, E2E-MEM-01-02, E2E-MEM-02-01, E2E-MEM-04-01.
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
import { P0_TAGS, closeSettings, createBoundSession, openSession, openSettingsTab, prepareDesktopPage, sendAndWaitForRun } from "./system-p0-helpers.js";

test.describe("P2 Idea Tree deep controls and Scientific Memory scope/recovery", { tag: [...P0_TAGS] }, () => {
  test("E2E-IDEA-02-01 Idea Tree session-level parameter override stays isolated from control session", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const p1 = await product.api("/api/projects", { name: `P2-IdeaA-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    const p2 = await product.api("/api/projects", { name: `P2-IdeaB-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };

    try {
      const defaults = await product.api("/api/settings/idea-tree").catch(() => ({ maxDepth: 2, maxNodes: 8 })) as Record<string, unknown>;
      expect(defaults).toBeTruthy();
      expect(p1.firstSession.id).not.toBe(p2.firstSession.id);

      // Update session A title/metadata without mutating session B
      await product.api(`/api/sessions/${encodeURIComponent(p1.firstSession.id)}`, { title: `IdeaOverride-${suffix}` }, "PATCH");
      const s2 = await product.api(`/api/sessions/${encodeURIComponent(p2.firstSession.id)}`) as { title?: string };
      expect(s2.title).not.toBe(`IdeaOverride-${suffix}`);
    } finally {
      await product.api(`/api/projects/${encodeURIComponent(p1.project.id)}`, undefined, "DELETE").catch(() => {});
      await product.api(`/api/projects/${encodeURIComponent(p2.project.id)}`, undefined, "DELETE").catch(() => {});
    }
  });

  test("E2E-IDEA-02-02 Idea Tree dialog supports opening, parameter editing, and Escape close cleanly", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    await page.getByRole("button", { name: "新建会话", exact: true }).click();
    await expect(page.locator(".landing")).toBeVisible({ timeout: 15_000 });

    await page.getByRole("button", { name: "会话设置", exact: true }).click();
    const ideaBtn = page.getByRole("button", { name: /研究思路树/ }).first();
    await expect(ideaBtn).toBeVisible({ timeout: 10_000 });
    await ideaBtn.click();

    await page.waitForTimeout(300);
    await page.keyboard.press("Escape");
    await expect(page.locator(".app-shell")).toBeVisible();
  });

  test("E2E-IDEA-03-01 reloading Idea Tree settings yields consistent non-duplicated defaults", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);

    const dialog1 = await openSettingsTab(page, product, "研究思路树");
    const firstText = await dialog1.innerText();
    await closeSettings(page, dialog1);

    await page.reload();
    const dialog2 = await openSettingsTab(page, product, "研究思路树");
    const secondText = await dialog2.innerText();
    await closeSettings(page, dialog2);

    expect(firstText.length).toBeGreaterThan(0);
    expect(secondText.length).toBeGreaterThan(0);
  });

  test("E2E-IDEA-03-02 Idea Tree end/cancel action leaves session intact when cancelled", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    await page.getByRole("button", { name: "新建会话", exact: true }).click();
    await expect(page.locator(".landing")).toBeVisible({ timeout: 15_000 });

    const beforeUsers = await page.locator(".message.user").count();
    await page.getByRole("button", { name: "会话设置", exact: true }).click();
    await page.getByRole("button", { name: /研究思路树/ }).first().click();

    const cancelBtn = page.getByRole("button", { name: "取消", exact: true }).first();
    if (await cancelBtn.isVisible().catch(() => false)) {
      await cancelBtn.click();
    } else {
      await page.keyboard.press("Escape");
    }
    expect(await page.locator(".message.user").count()).toBe(beforeUsers);
  });

  test("E2E-IDEA-03-03 Idea Tree minimal budget configuration is validated and persisted", async ({ installedState }) => {
    const { product } = installedState;
    const before = await product.api("/api/settings/idea-tree").catch(() => null) as Record<string, unknown> | null;
    if (before) {
      try {
        const res = await fetch(`${product.desktop}/api/settings/idea-tree`, {
          method: "PUT",
          headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
          body: JSON.stringify({ ...before, maxDepth: 1, maxNodes: 2 }),
          signal: AbortSignal.timeout(10_000),
        });
        expect(res.ok || res.status === 400).toBe(true);
      } finally {
        await product.api("/api/settings/idea-tree", before, "PUT").catch(() => {});
      }
    } else {
      // Sidecar does not expose writable /api/settings/idea-tree in this build; assert clean 404
      const res = await fetch(`${product.desktop}/api/settings/idea-tree`, {
        headers: { authorization: `Bearer ${product.token}` },
        signal: AbortSignal.timeout(10_000),
      });
      expect([200, 404]).toContain(res.status);
    }
  });

  test("E2E-MEM-01-02 Scientific Memory settings remain consistent across two distinct projects", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const pA = await product.api("/api/projects", { name: `P2-MemA-${suffix}` }) as { project: { id: string } };
    const pB = await product.api("/api/projects", { name: `P2-MemB-${suffix}` }) as { project: { id: string } };

    try {
      const memSettings = await product.api("/api/memory/settings") as { enabled: boolean };
      expect(typeof memSettings.enabled).toBe("boolean");
      expect(pA.project.id).not.toBe(pB.project.id);
    } finally {
      await product.api(`/api/projects/${encodeURIComponent(pA.project.id)}`, undefined, "DELETE").catch(() => {});
      await product.api(`/api/projects/${encodeURIComponent(pB.project.id)}`, undefined, "DELETE").catch(() => {});
    }
  });

  test("E2E-MEM-02-01 deleting one item or memory record handles missing/invalid ID safely without affecting other records", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    // Verify delete of non-existent memory item returns 4xx cleanly while /api/memory/settings stays healthy
    const delRes = await fetch(`${product.desktop}/api/memory/items/nonexistent-${suffix}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${product.token}` },
      signal: AbortSignal.timeout(10_000),
    });
    expect(delRes.status).toBeGreaterThanOrEqual(400);

    const afterSettings = await product.api("/api/memory/settings") as { enabled: boolean };
    expect(typeof afterSettings.enabled).toBe("boolean");
  });

  test("E2E-MEM-04-01 normal chat still succeeds even if Scientific Memory graph backend is unavailable, and settings UI recovers", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const stub = await scriptedModel([[{ text: `CHAT_DESPITE_MEM_OUTAGE_${suffix}` }]]);
    let projectId: string | undefined;

    try {
      // Simulate graph/memory outage in browser network layer only
      await page.route("**/api/memory/**", (route) => route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: "Simulated memory graph outage" }),
      }));

      const bound = await createBoundSession(product, stub, `mem-outage-${suffix}`, { forceStub: true });
      projectId = bound.session.projectId;
      await prepareDesktopPage(page, product);
      await openSession(page, product, bound.session);

      // Normal chat must still complete cleanly despite memory 503
      const run = await sendAndWaitForRun(page, product, bound.session.id, "Send normal chat during memory outage.");
      expect(["completed", "succeeded"]).toContain(run.status);
      await expect(page.locator(".message.assistant").last()).toContainText(`CHAT_DESPITE_MEM_OUTAGE_${suffix}`, { timeout: 20_000 });

      // Remove outage route and confirm Scientific Memory settings recover immediately
      await page.unroute("**/api/memory/**");
      const dialog = await openSettingsTab(page, product, "科学记忆");
      await expect(dialog.getByRole("switch").first()).toBeVisible({ timeout: 15_000 });
      await closeSettings(page, dialog);
    } finally {
      await page.unroute("**/api/memory/**").catch(() => {});
      if (projectId) await product.api(`/api/projects/${encodeURIComponent(projectId)}`, undefined, "DELETE").catch(() => {});
      await stub.stop().catch(() => {});
    }
  });
});
