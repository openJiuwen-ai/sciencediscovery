// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Executable P2 checks for session-level Idea Tree override isolation, override dialog editing/cancel,
 *   global minimal-budget persistence, global Scientific Memory readability (no per-project toggle API exists),
 *   missing-node delete error handling, and browser-side /api/memory/** 503 resilience.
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
  test("E2E-IDEA-02-01 session-level Idea Tree override stays isolated from other sessions and global defaults", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const p1 = await product.api("/api/projects", { name: `P2-IdeaA-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    const p2 = await product.api("/api/projects", { name: `P2-IdeaB-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };

    try {
      const defaults = await product.api("/api/settings/idea-tree") as { maxDepth: number; maxNodes: number };
      expect(defaults.maxDepth).toBeGreaterThanOrEqual(1);
      expect(defaults.maxNodes).toBeGreaterThanOrEqual(2);
      expect(p1.firstSession.id).not.toBe(p2.firstSession.id);

      const overrideMaxNodes = defaults.maxNodes === 7 ? 8 : 7;
      await product.api(`/api/sessions/${encodeURIComponent(p1.firstSession.id)}`, {
        ideaTreeOverride: { maxNodes: overrideMaxNodes },
      }, "PATCH");

      const s1Settings = await product.api(`/api/sessions/${encodeURIComponent(p1.firstSession.id)}/settings`) as {
        overrides?: { ideaTreeOverride?: { maxNodes?: number } };
        effective?: { ideaTreeOverride?: { maxNodes?: number } };
      };
      expect(s1Settings.overrides?.ideaTreeOverride?.maxNodes).toBe(overrideMaxNodes);
      expect(s1Settings.effective?.ideaTreeOverride?.maxNodes).toBe(overrideMaxNodes);

      const s2Settings = await product.api(`/api/sessions/${encodeURIComponent(p2.firstSession.id)}/settings`) as {
        overrides?: { ideaTreeOverride?: { maxNodes?: number } };
        effective?: { ideaTreeOverride?: { maxNodes?: number } };
      };
      expect(s2Settings.overrides?.ideaTreeOverride?.maxNodes).toBeUndefined();
      expect(s2Settings.effective?.ideaTreeOverride?.maxNodes).toBeUndefined();

      const afterDefaults = await product.api("/api/settings/idea-tree") as { maxDepth: number; maxNodes: number };
      expect(afterDefaults.maxNodes).toBe(defaults.maxNodes);
      expect(afterDefaults.maxDepth).toBe(defaults.maxDepth);
    } finally {
      await product.api(`/api/projects/${encodeURIComponent(p1.project.id)}`, undefined, "DELETE").catch(() => {});
      await product.api(`/api/projects/${encodeURIComponent(p2.project.id)}`, undefined, "DELETE").catch(() => {});
    }
  });

  test("E2E-IDEA-02-02 Idea Tree override dialog edits max nodes and closes cleanly with Escape", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    await page.getByRole("button", { name: "新建会话", exact: true }).click();
    await expect(page.locator(".landing")).toBeVisible({ timeout: 15_000 });

    await page.getByRole("button", { name: "会话设置", exact: true }).click();
    const ideaBtn = page.getByRole("button", { name: /研究思路树/ }).first();
    await expect(ideaBtn).toBeVisible({ timeout: 10_000 });
    await ideaBtn.click();

    const maxNodesInput = page.locator("#idea-override-max-nodes");
    await expect(maxNodesInput).toBeVisible({ timeout: 10_000 });
    const initialNodes = await maxNodesInput.inputValue();
    const nextNodes = initialNodes === "9" ? "10" : "9";
    await maxNodesInput.fill(nextNodes);
    await expect(maxNodesInput).toHaveValue(nextNodes);

    await page.keyboard.press("Escape");
    await expect(maxNodesInput).toHaveCount(0, { timeout: 10_000 });
    await expect(page.locator(".app-shell")).toBeVisible();
  });

  test("E2E-IDEA-03-01 reloading Idea Tree settings yields consistent non-duplicated defaults", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);

    const dialog1 = await openSettingsTab(page, product, "研究思路树");
    const firstDepth = await dialog1.getByRole("spinbutton", { name: "最大深度", exact: true }).inputValue();
    const firstNodes = await dialog1.getByRole("spinbutton", { name: "最大节点数", exact: true }).inputValue();
    await closeSettings(page, dialog1);

    await page.reload();
    const dialog2 = await openSettingsTab(page, product, "研究思路树");
    await expect(dialog2.getByRole("spinbutton", { name: "最大深度", exact: true })).toHaveValue(firstDepth);
    await expect(dialog2.getByRole("spinbutton", { name: "最大节点数", exact: true })).toHaveValue(firstNodes);
    await closeSettings(page, dialog2);
  });

  test("E2E-IDEA-03-02 canceling Idea Tree override dialog from session settings leaves message list unchanged", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    await page.getByRole("button", { name: "新建会话", exact: true }).click();
    await expect(page.locator(".landing")).toBeVisible({ timeout: 15_000 });

    const beforeUsers = await page.locator(".message.user").count();
    await page.getByRole("button", { name: "会话设置", exact: true }).click();
    await page.getByRole("button", { name: /研究思路树/ }).first().click();

    const maxNodesInput = page.locator("#idea-override-max-nodes");
    await expect(maxNodesInput).toBeVisible({ timeout: 10_000 });
    const cancelBtn = page.locator(".modal-footer").getByRole("button", { name: "取消", exact: true });
    await expect(cancelBtn).toBeVisible({ timeout: 10_000 });
    await cancelBtn.click();
    await expect(maxNodesInput).toHaveCount(0, { timeout: 10_000 });
    expect(await page.locator(".message.user").count()).toBe(beforeUsers);
  });

  test("E2E-IDEA-03-03 Idea Tree minimal budget configuration is validated and persisted", async ({ installedState }) => {
    const { product } = installedState;
    const before = await product.api("/api/settings/idea-tree") as Record<string, unknown>;
    try {
      const saved = await product.api("/api/settings/idea-tree", {
        ...before,
        maxDepth: 1,
        maxNodes: 2,
      }, "PUT") as { maxDepth: number; maxNodes: number };
      expect(saved.maxDepth).toBe(1);
      expect(saved.maxNodes).toBe(2);

      const readback = await product.api("/api/settings/idea-tree") as { maxDepth: number; maxNodes: number };
      expect(readback.maxDepth).toBe(1);
      expect(readback.maxNodes).toBe(2);
    } finally {
      await product.api("/api/settings/idea-tree", before, "PUT").catch(() => {});
    }
  });

  test("E2E-MEM-01-02 global Scientific Memory setting remains readable across two distinct projects", async ({ installedState }) => {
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

  test("E2E-MEM-02-01 deleting a missing Evidence node via POST /api/memory/delete/node returns explicit error", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const delRes = await fetch(`${product.desktop}/api/memory/delete/node`, {
      method: "POST",
      headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
      body: JSON.stringify({ node_id: `nonexistent-${suffix}`, node_type: "Evidence" }),
      signal: AbortSignal.timeout(10_000),
    });
    const memSettings = await product.api("/api/memory/settings") as { enabled: boolean };
    if (memSettings.enabled) {
      expect([404, 502]).toContain(delRes.status);
    } else {
      expect(delRes.status).toBe(409);
      const body = await delRes.json() as { code?: string };
      expect(body.code).toBe("memory_graph_disabled");
    }

    const afterSettings = await product.api("/api/memory/settings") as { enabled: boolean };
    expect(afterSettings.enabled).toBe(memSettings.enabled);
  });

  test("E2E-MEM-04-01 normal chat still succeeds during browser-side /api/memory/** 503 and settings UI recovers once cleared", async ({ page, installedState }) => {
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
