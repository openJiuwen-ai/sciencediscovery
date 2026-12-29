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
import { P0_TAGS, closeSettings, createBoundSession, openSession, openSettingsTab, prepareDesktopPage, sendAndWaitForRun } from "./system-p0-helpers.js";

test.describe("P8 risk-based queue, config, security, and observability coverage", { tag: [...P0_TAGS] }, () => {
  test("E2E-RISK-QUEUE-01 sending while run is active keeps composer usable and preserves distinct runs", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const release = Promise.withResolvers<void>();
    const first = `FIRST_REPLY_${suffix}`;
    const second = `SECOND_REPLY_${suffix}`;
    const stub = await scriptedModel([[{ text: first, waitFor: release.promise }], [{ text: second }]]);
    let projectId: string | undefined;

    try {
      const { session } = await createBoundSession(product, stub, `p8-q1-${suffix}`, { forceStub: true });
      projectId = session.projectId;
      const path = `/api/sessions/${session.id}/runs`;
      await prepareDesktopPage(page, product);
      await openSession(page, product, session);

      const composer = page.locator("#composer-textarea");
      await composer.fill(`HOLD_FIRST_${suffix}`);
      await page.getByRole("button", { name: "发送", exact: true }).click();
      await expect.poll(() => stub.calls.length).toBe(1);
      await expect(page.getByRole("button", { name: "停止", exact: true })).toBeVisible();

      await composer.fill(`DRAFT_DURING_RUN_${suffix}`);
      await composer.press("Enter");
      await expect(composer).toHaveValue("");
      release.resolve();
      await expect.poll(async () => (await product.api(path) as Array<{ status: string }>).map(({ status }) => status), { timeout: 60_000 })
        .toEqual(["completed", "completed"]);
      const runs = await product.api(path) as Array<{ id: string }>;
      expect(runs[0]!.id).not.toBe(runs[1]!.id);
      await expect(page.locator(".message.assistant").filter({ hasText: first })).toHaveCount(1);
      await expect(page.locator(".message.assistant").filter({ hasText: second })).toHaveCount(1);
    } finally {
      release.resolve();
      if (projectId) await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE").catch(() => {});
      await stub.stop();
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
    const nameA = `P8 Model A ${suffix}`;
    const nameB = `P8 Model B ${suffix}`;
    const modelA = await product.api("/api/models", {
      apiToken: "key-a",
      apiVariant: "openai",
      baseUrl: "http://127.0.0.1:19991/v1",
      model: `model-a-${suffix}`,
      name: nameA,
    }) as { id: string };
    const modelB = await product.api("/api/models", {
      apiToken: "key-b",
      apiVariant: "openai",
      baseUrl: "http://127.0.0.1:19992/v1",
      model: `model-b-${suffix}`,
      name: nameB,
    }) as { id: string };
    const created = await product.api("/api/projects", { name: `P8-Cfg2-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };

    try {
      const path = `/api/sessions/${created.firstSession.id}`;
      const session = { id: created.firstSession.id, projectId: created.project.id, title: `P8-Cfg2-${suffix}` };
      await product.api(path, { title: session.title }, "PATCH");
      await prepareDesktopPage(page, product);
      await page.reload();
      await openSession(page, product, session);
      const modelControl = page.getByRole("button", { name: "选择模型", exact: true });
      for (const [name, model] of [[nameA, modelA], [nameB, modelB]] as const) {
        await modelControl.click();
        await page.getByRole("button", { name, exact: true }).click();
        await expect.poll(async () => (await product.api(path)).settingsOverrides?.modelId).toBe(model.id);
      }
      await page.reload();
      await openSession(page, product, session);
      await expect(modelControl).toContainText(nameB);
      expect((await product.api(path)).settingsOverrides?.modelId).toBe(modelB.id);
    } finally {
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
      await product.api(`/api/models/${modelA.id}`, undefined, "DELETE").catch(() => {});
      await product.api(`/api/models/${modelB.id}`, undefined, "DELETE").catch(() => {});
    }
  });

  test("E2E-RISK-CFG-03 quota changes from Settings and memory configuration persist independently", async ({ page, installedState }) => {
    const { product } = installedState;
    const beforeQuota = await product.api("/api/quota-settings") as Record<string, unknown>;
    const beforeMem = await product.api("/api/memory/settings") as { enabled: boolean };

    try {
      await prepareDesktopPage(page, product);
      const dialog = await openSettingsTab(page, product, "运行配额");
      const subagents = dialog.getByRole("spinbutton", { name: "并行子智能体", exact: true });
      const quota = beforeQuota.maxConcurrentSubagents === 6 ? 7 : 6;
      await subagents.fill(String(quota));
      await subagents.blur();
      await expect.poll(async () => (await product.api("/api/quota-settings")).maxConcurrentSubagents).toBe(quota);
      await closeSettings(page, dialog);
      await product.api("/api/memory/settings", { enabled: !beforeMem.enabled }, "PUT");

      const afterQuota = await product.api("/api/quota-settings") as { maxConcurrentSubagents?: number };
      const afterMem = await product.api("/api/memory/settings") as { enabled: boolean };
      expect(afterQuota).toEqual({ ...beforeQuota, maxConcurrentSubagents: quota });
      expect(afterMem.enabled).toBe(!beforeMem.enabled);
      await page.reload();
      const reopened = await openSettingsTab(page, product, "运行配额");
      await expect(reopened.getByRole("spinbutton", { name: "并行子智能体", exact: true })).toHaveValue(String(quota));
      await closeSettings(page, reopened);
    } finally {
      await Promise.all([
        product.api("/api/quota-settings", beforeQuota, "PUT", 200),
        product.api("/api/memory/settings", { enabled: beforeMem.enabled }, "PUT", 200),
      ]);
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

  test("E2E-RISK-SEC-02 archived session blocks new message writes until restored", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P8-ArchSec-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    const sessionId = created.firstSession.id;
    const path = `/api/sessions/${sessionId}`;

    try {
      const session = { id: sessionId, projectId: created.project.id, title: `P8-ArchSec-${suffix}` };
      await product.api(path, { title: session.title, modelId: product.model.id }, "PATCH");
      await product.api(`${path}/archive`, {}, "POST", 200);
      const before = await product.api(path);
      const runs = await product.api(`${path}/runs`);
      expect(before.archivedAt).toBeTruthy();
      const refusal = await product.api(`${path}/messages`, { content: "Should be blocked while archived" }, "POST", 409);
      expect(refusal.error).toMatch(/archived.*read.only/i);
      expect((await product.api(path)).messages).toEqual(before.messages);
      expect(await product.api(`${path}/runs`)).toEqual(runs);

      await product.api(`${path}/restore`, {}, "POST", 200);
      await prepareDesktopPage(page, product);
      await openSession(page, product, session);
      const run = await sendAndWaitForRun(page, product, sessionId, "Send after restore.");
      expect(run.status).toBe("completed");
      expect((await product.api(path)).messages).toContainEqual(expect.objectContaining({ role: "user", content: "Send after restore." }));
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

      const usagePath = `/api/sessions/${bound.session.id}/usage`;
      await expect.poll(async () => (await product.api(usagePath)).totals?.totalTokens).toBeGreaterThanOrEqual(0);
      const usage = await product.api(usagePath);
      expect(Number.isFinite(usage.totals?.totalTokens)).toBe(true);
      expect(usage.byRun).toContainEqual(expect.objectContaining({ key: run.id, totalTokens: expect.any(Number) }));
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
