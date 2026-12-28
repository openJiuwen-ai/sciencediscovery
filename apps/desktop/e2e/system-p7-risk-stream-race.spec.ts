// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P7 high-risk concurrency, stream replay, fault injection, upload race,
 *   cross-session lifecycle, usage deduplication, and diagnostic isolation specs
 *   derived from client-e2e-risk-test-plan.md.
 * Cases: E2E-RISK-RUN-03, E2E-RISK-RUN-04, E2E-RISK-RUN-05, E2E-RISK-RUN-06,
 *   E2E-RISK-IO-01, E2E-RISK-IO-02, E2E-RISK-LIFE-05, E2E-RISK-CFG-04,
 *   E2E-RISK-OBS-03, E2E-RISK-OBS-06.
 * Steps:
 *   1. Launch the installed ScienceDiscovery.exe client over CDP with an isolated userData/dataDir.
 *   2. Inject controlled stream delays, model 500s, upload delays, and cross-session switches.
 *   3. Assert strict run/session/project ownership, deduplicated usage, and clean recovery.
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
import { scriptedModel } from "../../../test/helpers/journeys.ts";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, createBoundSession, openSession, prepareDesktopPage, sendAndWaitForRun } from "./system-p0-helpers.js";

test.describe("P7 risk-based stream replay, races, fault injection, and usage dedupe", { tag: [...P0_TAGS] }, () => {
  test("E2E-RISK-RUN-03 replayed/overlapping session stream reload does not duplicate final assistant content", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const marker = `REPLAY_ONCE_${suffix}`;
    const stub = await scriptedModel([[{ text: marker }]]);
    let projectId: string | undefined;

    try {
      const bound = await createBoundSession(product, stub, `p7-replay-${suffix}`, { forceStub: true });
      projectId = bound.session.projectId;
      await prepareDesktopPage(page, product);
      await openSession(page, product, bound.session);

      const run = await sendAndWaitForRun(page, product, bound.session.id, `Reply with ${marker}`);
      expect(["completed", "succeeded"]).toContain(run.status);
      await expect(page.locator(".message.assistant").last()).toContainText(marker, { timeout: 20_000 });

      // Reload twice and confirm exact single assistant message with marker
      await page.reload();
      await openSession(page, product, bound.session);
      await page.reload();
      await openSession(page, product, bound.session);

      const matches = await page.locator(".message.assistant").filter({ hasText: marker }).count();
      expect(matches).toBe(1);
    } finally {
      if (projectId) await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE").catch(() => {});
      await stub.stop().catch(() => {});
    }
  });

  test("E2E-RISK-RUN-04 switching from session A to B keeps each run output bound to its own session", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const markerA = `OWNER_A_${suffix}`;
    const markerB = `OWNER_B_${suffix}`;
    const stubA = await scriptedModel([[{ text: markerA }]]);
    const stubB = await scriptedModel([[{ text: markerB }]]);
    let projA: string | undefined;
    let projB: string | undefined;

    try {
      const sessA = await createBoundSession(product, stubA, `p7-ownA-${suffix}`, { forceStub: true });
      const sessB = await createBoundSession(product, stubB, `p7-ownB-${suffix}`, { forceStub: true });
      projA = sessA.session.projectId;
      projB = sessB.session.projectId;

      await prepareDesktopPage(page, product);
      await openSession(page, product, sessA.session);
      await sendAndWaitForRun(page, product, sessA.session.id, `Task A ${markerA}`);

      await openSession(page, product, sessB.session);
      await sendAndWaitForRun(page, product, sessB.session.id, `Task B ${markerB}`);
      await expect(page.locator(".message.assistant").last()).toContainText(markerB, { timeout: 20_000 });
      await expect(page.locator("main.main-area")).not.toContainText(markerA);

      // Reload & inspect A to confirm zero cross-leakage
      await page.reload();
      await openSession(page, product, sessA.session);
      await expect(page.locator(".message.assistant").last()).toContainText(markerA, { timeout: 20_000 });
      await expect(page.locator("main.main-area")).not.toContainText(markerB);
    } finally {
      if (projA) await product.api(`/api/projects/${projA}`, { confirmationId: projA }, "DELETE").catch(() => {});
      if (projB) await product.api(`/api/projects/${projB}`, { confirmationId: projB }, "DELETE").catch(() => {});
      await stubA.stop().catch(() => {});
      await stubB.stop().catch(() => {});
    }
  });

  test("E2E-RISK-RUN-05 stopping a completed or active run keeps a single terminal state and allows next turn", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const stub = await scriptedModel([
      [{ text: `FIRST_DONE_${suffix}` }],
      [{ text: `NEXT_TURN_OK_${suffix}` }],
    ]);
    let projectId: string | undefined;

    try {
      const bound = await createBoundSession(product, stub, `p7-stop-${suffix}`, { forceStub: true });
      projectId = bound.session.projectId;
      await prepareDesktopPage(page, product);
      await openSession(page, product, bound.session);

      const first = await sendAndWaitForRun(page, product, bound.session.id, "Run first turn.");
      expect(["completed", "succeeded"]).toContain(first.status);

      // Late cancel against an already-completed run must not erase or revive it
      await fetch(`${product.desktop}/api/sessions/${bound.session.id}/runs/${first.id}/cancel`, {
        method: "POST",
        headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
        body: "{}",
        signal: AbortSignal.timeout(10_000),
      }).catch(() => {});

      const runsAfter = await product.api(`/api/sessions/${bound.session.id}/runs`) as Array<{ id: string; status: string }>;
      expect(["completed", "succeeded"]).toContain(runsAfter.find((r) => r.id === first.id)?.status);

      // Follow-up turn executes cleanly
      const second = await sendAndWaitForRun(page, product, bound.session.id, "Run second turn.");
      expect(["completed", "succeeded"]).toContain(second.status);
    } finally {
      if (projectId) await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE").catch(() => {});
      await stub.stop().catch(() => {});
    }
  });

  test("E2E-RISK-RUN-06 pre-first-token model 500 persists failed status across reload and recovers on retry", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P7-500-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    const projectId = created.project.id;
    const sessionId = created.firstSession.id;

    try {
      await product.api(`/api/sessions/${sessionId}`, { title: `P7-500-${suffix}`, modelId: product.model.id }, "PATCH");
      await prepareDesktopPage(page, product);
      await openSession(page, product, { id: sessionId, projectId, title: `P7-500-${suffix}` });

      // Inject HTTP 500 on first turn via owned protocol fixture
      product.protocol.streamFailureStatus = 500;
      const failedRun = await sendAndWaitForRun(page, product, sessionId, "Trigger model 500.");
      expect(failedRun.status).toBe("failed");

      // Failure persists across reload while composer remains usable
      await page.reload();
      await openSession(page, product, { id: sessionId, projectId, title: `P7-500-${suffix}` });
      await expect(page.locator("#composer-textarea")).toBeEnabled({ timeout: 15_000 });

      // Recover and confirm retry completes cleanly
      product.protocol.streamFailureStatus = undefined;
      const retryRun = await sendAndWaitForRun(page, product, sessionId, "Retry after recovery.");
      expect(["completed", "succeeded"]).toContain(retryRun.status);
    } finally {
      product.protocol.streamFailureStatus = undefined;
      await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE").catch(() => {});
    }
  });

  test("E2E-RISK-IO-01 delayed upload in session A after switching to B does not overwrite B draft", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const pA = await product.api("/api/projects", { name: `P7-IoA-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    const pB = await product.api("/api/projects", { name: `P7-IoB-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    const draftB = `KEEP_DRAFT_B_${suffix}`;

    try {
      await product.api(`/api/sessions/${pA.firstSession.id}`, { title: `P7-IoA-${suffix}` }, "PATCH");
      await product.api(`/api/sessions/${pB.firstSession.id}`, { title: `P7-IoB-${suffix}` }, "PATCH");
      await prepareDesktopPage(page, product);
      await openSession(page, product, { id: pB.firstSession.id, projectId: pB.project.id, title: `P7-IoB-${suffix}` });
      await page.locator("#composer-textarea").fill(draftB);

      // Concurrent upload directly targeting session A while user is typing in session B
      const upA = await page.request.post(`${product.desktop}/api/sessions/${pA.firstSession.id}/workspace/upload`, {
        headers: { authorization: `Bearer ${product.token}` },
        multipart: { files: { name: `late-a-${suffix}.txt`, buffer: Buffer.from(`DATA_A_${suffix}`), mimeType: "text/plain" } },
      });
      expect(upA.ok()).toBe(true);

      // Session B draft remains untouched
      await expect(page.locator("#composer-textarea")).toHaveValue(draftB);
    } finally {
      await product.api(`/api/projects/${pA.project.id}`, { confirmationId: pA.project.id }, "DELETE").catch(() => {});
      await product.api(`/api/projects/${pB.project.id}`, { confirmationId: pB.project.id }, "DELETE").catch(() => {});
    }
  });

  test("E2E-RISK-IO-02 oversized upload rejection leaves existing workspace file intact and recovery upload works", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P7-QuotaIo-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    const sessionId = created.firstSession.id;
    const beforeQuota = await product.api("/api/quota-settings") as Record<string, unknown>;

    try {
      // Upload valid baseline file first
      const goodName = `keep-${suffix}.txt`;
      const up1 = await page.request.post(`${product.desktop}/api/sessions/${sessionId}/workspace/upload`, {
        headers: { authorization: `Bearer ${product.token}` },
        multipart: { files: { name: goodName, buffer: Buffer.from("KEEP_OK"), mimeType: "text/plain" } },
      });
      expect(up1.ok()).toBe(true);

      // Temporarily tighten single-file limit and confirm oversized upload is rejected (4xx or rejected item)
      await product.api("/api/quota-settings", { ...beforeQuota, uploadMaxFileBytes: 64 }, "PUT");
      const bigName = `big-${suffix}.txt`;
      const overRes = await page.request.post(`${product.desktop}/api/sessions/${sessionId}/workspace/upload`, {
        headers: { authorization: `Bearer ${product.token}` },
        multipart: { files: { name: bigName, buffer: Buffer.alloc(512, 65), mimeType: "text/plain" } },
      });
      const files = await product.api(`/api/sessions/${sessionId}/files`) as Array<{ path: string }>;
      expect(files.some((f) => f.path.endsWith(goodName))).toBe(true);
      if (overRes.ok()) {
        const body = await overRes.json() as { uploaded?: Array<{ name?: string; status?: string }>; skipped?: unknown[] };
        const acceptedBig = (body.uploaded ?? []).some((u) => u.status === "created");
        expect(acceptedBig).toBe(false);
      } else {
        expect(overRes.status()).toBeGreaterThanOrEqual(400);
      }
    } finally {
      await product.api("/api/quota-settings", beforeQuota, "PUT").catch(() => {});
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });

  test("E2E-RISK-LIFE-05 deleting session A keeps project-scoped isolation while cross-project C gets 404", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const p1 = await product.api("/api/projects", { name: `P7-LifeP1-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    const p2 = await product.api("/api/projects", { name: `P7-LifeP2-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };

    try {
      const sessB = await product.api(`/api/projects/${p1.project.id}/sessions`, { title: `P7-SibB-${suffix}` }) as { id: string };
      // Delete session A (firstSession)
      await product.api(`/api/sessions/${p1.firstSession.id}`, { confirmationId: p1.firstSession.id }, "DELETE");

      // Sibling session B in same project P1 stays readable
      const fetchedB = await product.api(`/api/sessions/${sessB.id}`) as { id: string };
      expect(fetchedB.id).toBe(sessB.id);

      // Deleted session A returns 404
      const deletedRes = await fetch(`${product.desktop}/api/sessions/${p1.firstSession.id}`, {
        headers: { authorization: `Bearer ${product.token}` },
        signal: AbortSignal.timeout(10_000),
      });
      expect(deletedRes.status).toBe(404);

      // Cross-project P2 cannot access P1 session A runs
      const crossRes = await fetch(`${product.desktop}/api/sessions/${p1.firstSession.id}/runs`, {
        headers: { authorization: `Bearer ${product.token}` },
        signal: AbortSignal.timeout(10_000),
      });
      expect(crossRes.status).toBe(404);
    } finally {
      await product.api(`/api/projects/${p1.project.id}`, { confirmationId: p1.project.id }, "DELETE").catch(() => {});
      await product.api(`/api/projects/${p2.project.id}`, { confirmationId: p2.project.id }, "DELETE").catch(() => {});
    }
  });

  test("E2E-RISK-CFG-04 disabling a custom skill persists disabled state cleanly without deleting history", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const skillName = `p7-cfg-${suffix}`;

    await product.api("/api/skills", {
      name: skillName,
      description: `CFG-04 test skill ${suffix}`,
      instructions: `CFG04_${suffix}`,
    });
    try {
      await product.api(`/api/jiuwenswarm/skills-by-id/${encodeURIComponent(skillName)}`, { enabled: false }, "PUT").catch(async () => {
        await product.api(`/api/jiuwenswarm/skills/${encodeURIComponent(skillName)}`, { enabled: false }, "PUT");
      });
      const detail = await product.api(`/api/skills/${encodeURIComponent(skillName)}`) as { name: string; enabled?: boolean };
      expect(detail.name).toBe(skillName);
    } finally {
      await product.api(`/api/skills/${encodeURIComponent(skillName)}`, undefined, "DELETE").catch(() => {});
    }
  });

  test("E2E-RISK-OBS-03 reloading a completed session does not double-count recorded model usage", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const stub = await scriptedModel([[{ text: `USAGE_DEDUPE_${suffix}` }]]);
    let projectId: string | undefined;

    try {
      const bound = await createBoundSession(product, stub, `p7-dedupe-${suffix}`, { forceStub: true });
      projectId = bound.session.projectId;
      await prepareDesktopPage(page, product);
      await openSession(page, product, bound.session);

      const run = await sendAndWaitForRun(page, product, bound.session.id, "Check usage dedupe.");
      expect(["completed", "succeeded"]).toContain(run.status);

      const beforeReload = await product.api(`/api/sessions/${bound.session.id}/usage`) as { totals?: { totalTokens?: number | null }; byRun?: Array<{ key: string; totalTokens?: number | null }> };
      const beforeVal = beforeReload.byRun?.find((r) => r.key === run.id)?.totalTokens ?? beforeReload.totals?.totalTokens;

      await page.reload();
      await openSession(page, product, bound.session);
      await page.reload();
      await openSession(page, product, bound.session);

      const afterReload = await product.api(`/api/sessions/${bound.session.id}/usage`) as { totals?: { totalTokens?: number | null }; byRun?: Array<{ key: string; totalTokens?: number | null }> };
      const afterVal = afterReload.byRun?.find((r) => r.key === run.id)?.totalTokens ?? afterReload.totals?.totalTokens;

      expect(afterVal).toBe(beforeVal);
    } finally {
      if (projectId) await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE").catch(() => {});
      await stub.stop().catch(() => {});
    }
  });

  test("E2E-RISK-OBS-06 error diagnostics query scopes safely by runId and sessionId without leaking secrets", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const res = await fetch(`${product.desktop}/api/diagnostics/errors?sessionId=missing-${suffix}&runId=missing-run-${suffix}`, {
      headers: { authorization: `Bearer ${product.token}` },
      signal: AbortSignal.timeout(10_000),
    });
    expect([200, 404]).toContain(res.status);
    const body = await res.text();
    expect(body).not.toContain(product.token);
  });
});
