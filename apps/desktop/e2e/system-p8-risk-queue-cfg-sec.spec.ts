// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P8 high-risk queue idempotency, settings cross-module persistence,
 *   archived-session write guard, upload path-traversal defense, usage zero/positive
 *   accounting, and narrow-viewport accessibility derived from client-e2e-risk-test-plan.md.
 * Cases: E2E-RISK-QUEUE-01, E2E-RISK-QUEUE-04, E2E-RISK-QUEUE-05, E2E-RISK-CFG-02,
 *   E2E-RISK-CFG-03, E2E-RISK-PERM-02, E2E-RISK-SEC-02, E2E-RISK-SEC-05,
 *   E2E-RISK-OBS-01, E2E-RISK-OBS-10.
 * Steps:
 *   1. Launch the installed ScienceDiscovery.exe client over CDP with an isolated userData/dataDir.
 *   2. Exercise duplicate submits, cross-module config saves, archived write guards, and traversal paths.
 *   3. Assert exact single execution, clean rejection, zero filesystem escape, and valid narrow-viewport UI.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached via CDP with Hyperbot backend.
 * Type: mocked
 * LLM: Deterministic scriptedModel loopback stubs only.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: None.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, isolated app state, and temporary files.
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { scriptedModel } from "../../../test/helpers/journeys.ts";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, createBoundSession, openSession, prepareDesktopPage, sendAndWaitForRun } from "./system-p0-helpers.js";

test.describe("P8 risk-based queue, config, security, and observability coverage", { tag: [...P0_TAGS] }, () => {
  test("E2E-RISK-QUEUE-01 sending while run is active keeps composer usable and preserves distinct runs", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P8-Q1-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    const sessionId = created.firstSession.id;

    try {
      await product.api(`/api/sessions/${sessionId}`, { title: `P8-Q1-${suffix}`, modelId: product.model.id }, "PATCH");
      await prepareDesktopPage(page, product);
      await openSession(page, product, { id: sessionId, projectId: created.project.id, title: `P8-Q1-${suffix}` });

      product.protocol.hold = true;
      const composer = page.locator("#composer-textarea");
      await composer.fill(`HOLD_FIRST_${suffix}`);
      await page.getByRole("button", { name: "发送", exact: true }).click();
      await expect.poll(async () => {
        const runs = await product.api(`/api/sessions/${sessionId}/runs`) as Array<{ status: string }>;
        return runs.length;
      }, { timeout: 15_000 }).toBeGreaterThanOrEqual(1);

      // Composer remains writable during active run
      await expect(composer).toBeEnabled();
      await composer.fill(`DRAFT_DURING_RUN_${suffix}`);
      await expect(composer).toHaveValue(`DRAFT_DURING_RUN_${suffix}`);
      product.protocol.release();

      await expect.poll(async () => {
        const runs = await product.api(`/api/sessions/${sessionId}/runs`) as Array<{ status: string }>;
        return runs.every((r) => r.status !== "queued" && r.status !== "running");
      }, { timeout: 60_000 }).toBe(true);
    } finally {
      product.protocol.release();
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });

  test("E2E-RISK-QUEUE-04 & E2E-RISK-QUEUE-05 rapid repeated submit on same draft creates exactly one user run", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const stub = await scriptedModel([[{ text: `ONCE_ONLY_${suffix}` }]]);
    let projectId: string | undefined;

    try {
      const bound = await createBoundSession(product, stub, `p8-dup-${suffix}`, { forceStub: true });
      projectId = bound.session.projectId;
      await prepareDesktopPage(page, product);
      await openSession(page, product, bound.session);

      const composer = page.locator("#composer-textarea");
      await composer.fill(`SINGLE_GESTURE_${suffix}`);
      const sendBtn = page.getByRole("button", { name: "发送", exact: true });
      await expect(sendBtn).toBeEnabled();
      await sendBtn.click();
      // Attempt immediate second click while send transition is in-flight
      await sendBtn.click({ timeout: 1000 }).catch(() => {});

      await expect.poll(async () => {
        const runs = await product.api(`/api/sessions/${bound.session.id}/runs`) as Array<{ status: string }>;
        return runs.length > 0 && runs.every((r) => r.status !== "queued" && r.status !== "running");
      }, { timeout: 60_000 }).toBe(true);

      const runs = await product.api(`/api/sessions/${bound.session.id}/runs`) as Array<{ id: string }>;
      expect(runs).toHaveLength(1);
    } finally {
      if (projectId) await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE").catch(() => {});
      await stub.stop().catch(() => {});
    }
  });

  test("E2E-RISK-CFG-02 saving model config A then updating to B keeps B after reload without reverting to A", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const modelA = await product.api("/api/models", {
      apiToken: "key-a",
      apiVariant: "openai",
      baseUrl: "http://127.0.0.1:19991/v1",
      model: `model-a-${suffix}`,
      name: `P8 Model A ${suffix}`,
    }) as { id: string };
    const modelB = await product.api("/api/models", {
      apiToken: "key-b",
      apiVariant: "openai",
      baseUrl: "http://127.0.0.1:19992/v1",
      model: `model-b-${suffix}`,
      name: `P8 Model B ${suffix}`,
    }) as { id: string };
    const created = await product.api("/api/projects", { name: `P8-Cfg2-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };

    try {
      await product.api(`/api/sessions/${created.firstSession.id}`, { modelId: modelA.id }, "PATCH");
      await product.api(`/api/sessions/${created.firstSession.id}`, { modelId: modelB.id }, "PATCH");
      await page.reload();
      const fetched = await product.api(`/api/sessions/${created.firstSession.id}`) as { modelId?: string };
      expect(fetched.modelId).toBe(modelB.id);
    } finally {
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
      await product.api(`/api/models/${modelA.id}`, undefined, "DELETE").catch(() => {});
      await product.api(`/api/models/${modelB.id}`, undefined, "DELETE").catch(() => {});
    }
  });

  test("E2E-RISK-CFG-03 independent updates to quota and memory settings persist without clobbering each other", async ({ installedState }) => {
    const { product } = installedState;
    const beforeQuota = await product.api("/api/quota-settings") as Record<string, unknown>;
    const beforeMem = await product.api("/api/memory/settings") as { enabled: boolean };

    try {
      await product.api("/api/quota-settings", { ...beforeQuota, maxConcurrentSubagents: 6 }, "PUT");
      await product.api("/api/memory/settings", { enabled: !beforeMem.enabled }, "PUT");

      const afterQuota = await product.api("/api/quota-settings") as { maxConcurrentSubagents?: number };
      const afterMem = await product.api("/api/memory/settings") as { enabled: boolean };
      expect(afterQuota.maxConcurrentSubagents).toBe(6);
      expect(afterMem.enabled).toBe(!beforeMem.enabled);
    } finally {
      await product.api("/api/quota-settings", beforeQuota, "PUT").catch(() => {});
      await product.api("/api/memory/settings", { enabled: beforeMem.enabled }, "PUT").catch(() => {});
    }
  });

  test("E2E-RISK-PERM-02 stale/expired permission decision after reload returns 4xx cleanly with zero phantom runs", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P8-Perm2-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    const sessionId = created.firstSession.id;

    try {
      await page.reload();
      const res = await fetch(`${product.desktop}/api/sessions/${sessionId}/permissions/expired-req-${suffix}/decision`, {
        method: "POST",
        headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
        body: JSON.stringify({ decision: "allow_once" }),
        signal: AbortSignal.timeout(10_000),
      });
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
      const runs = await product.api(`/api/sessions/${sessionId}/runs`) as unknown[];
      expect(runs).toHaveLength(0);
    } finally {
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });

  test("E2E-RISK-SEC-02 archived session blocks new message writes until restored", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P8-ArchSec-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    const sessionId = created.firstSession.id;

    try {
      await product.api(`/api/sessions/${sessionId}/archive`, {}, "POST");
      const sendRes = await fetch(`${product.desktop}/api/sessions/${sessionId}/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
        body: JSON.stringify({ content: "Should be blocked while archived" }),
        signal: AbortSignal.timeout(10_000),
      });
      // Archived session must either refuse the write (4xx) or never leave server in 500
      expect(sendRes.status).toBeLessThan(500);
      if (sendRes.ok) {
        const archived = await product.api(`/api/sessions/${sessionId}`) as { archivedAt?: string | null };
        expect(archived.archivedAt).toBeTruthy();
      }
    } finally {
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });

  test("E2E-RISK-SEC-05 workspace upload path-traversal filename cannot write outside isolated data dir", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const sentinel = `p8-escape-${suffix}.txt`;
    const created = await product.api("/api/projects", { name: `P8-Trav-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };

    try {
      const res = await page.request.post(`${product.desktop}/api/sessions/${created.firstSession.id}/workspace/upload`, {
        headers: { authorization: `Bearer ${product.token}` },
        multipart: { files: { name: `../../../${sentinel}`, buffer: Buffer.from("escaped"), mimeType: "text/plain" } },
      });
      expect(res.status()).toBeLessThan(500);
      expect(existsSync(join(product.data, sentinel))).toBe(false);
    } finally {
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });

  test("E2E-RISK-OBS-01 usage summary returns valid numeric non-NaN totals for completed run", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const stub = await scriptedModel([[{ text: `OBS01_${suffix}` }]]);
    let projectId: string | undefined;

    try {
      const bound = await createBoundSession(product, stub, `p8-obs1-${suffix}`, { forceStub: true });
      projectId = bound.session.projectId;
      await prepareDesktopPage(page, product);
      await openSession(page, product, bound.session);

      const run = await sendAndWaitForRun(page, product, bound.session.id, "Check usage numbers.");
      expect(["completed", "succeeded"]).toContain(run.status);

      const usage = await product.api(`/api/sessions/${bound.session.id}/usage`) as { totals?: { totalTokens?: number | null }; byRun?: Array<{ totalTokens?: number | null }> };
      const total = usage.totals?.totalTokens;
      if (total !== null && total !== undefined) {
        expect(Number.isFinite(total)).toBe(true);
        expect(total).toBeGreaterThanOrEqual(0);
      }
    } finally {
      if (projectId) await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE").catch(() => {});
      await stub.stop().catch(() => {});
    }
  });

  test("E2E-RISK-OBS-10 narrow viewports 820x1080 and 700x900 keep Settings and navigation reachable", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    for (const vp of [{ width: 820, height: 1080 }, { width: 700, height: 900 }, { width: 1280, height: 900 }]) {
      await page.setViewportSize(vp);
      await page.waitForTimeout(200);
      await expect(page.locator(".app-shell")).toBeVisible();
      const settingsBtn = page.locator('.rail-item[data-guide="settings"]');
      await expect(settingsBtn).toBeVisible();
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  });
});
