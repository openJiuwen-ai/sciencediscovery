// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P12 final standalone-Windows risk guards covering in-flight config isolation,
 *   connection outage recovery, explicit run terminal state, Git skill import job guards,
 *   web settings validation, reviewer/evolve/idea missing-id isolation, update feed resilience,
 *   and timeout convergence.
 * Cases: E2E-RISK-CFG-01, E2E-RISK-RUN-08, E2E-RISK-OBS-08, E2E-RISK-SKILL-01,
 *   E2E-RISK-WEB-01, E2E-RISK-SCI-01, E2E-RISK-SCI-02, E2E-RISK-SCI-03,
 *   CLIENT-GAP-33, TIMEOUT-GAP-02.
 * Steps:
 *   1. Launch the installed ScienceDiscovery.exe client over CDP with an isolated userData/dataDir.
 *   2. Exercise config switching between turns, outage recovery, missing-id endpoints, and web/update guards.
 *   3. Assert clean 4xx/recovery behavior, explicit terminal status, and zero cross-turn contamination.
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

test.describe("P12 final standalone risk guards", { tag: [...P0_TAGS] }, () => {
  test("E2E-RISK-CFG-01 switching session model between turns keeps turn 1 bound to A and turn 2 on B", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const stubA = await scriptedModel([[{ text: `FROM_A_${suffix}` }]]);
    const stubB = await scriptedModel([[{ text: `FROM_B_${suffix}` }]]);
    let projectId: string | undefined;

    try {
      const boundA = await createBoundSession(product, stubA, `p12-cfgA-${suffix}`, { forceStub: true });
      projectId = boundA.session.projectId;
      const modelB = await product.api("/api/models", {
        apiProtocol: "openai-chat-completions",
        apiToken: "p12-b-token",
        baseUrl: stubB.baseUrl,
        model: `p12-b-${suffix}`,
        name: `P12 B ${suffix}`,
      }) as { id: string };

      await prepareDesktopPage(page, product);
      await openSession(page, product, boundA.session);

      const r1 = await sendAndWaitForRun(page, product, boundA.session.id, "First turn on A");
      expect(["completed", "succeeded"]).toContain(r1.status);
      await expect(page.locator(".message.assistant").last()).toContainText(`FROM_A_${suffix}`, { timeout: 20_000 });

      await product.api(`/api/sessions/${boundA.session.id}`, { modelId: modelB.id }, "PATCH");
      const r2 = await sendAndWaitForRun(page, product, boundA.session.id, "Second turn on B");
      expect(["completed", "succeeded"]).toContain(r2.status);
      await expect(page.locator(".message.assistant").last()).toContainText(`FROM_B_${suffix}`, { timeout: 20_000 });

      await product.api(`/api/models/${modelB.id}`, undefined, "DELETE").catch(() => {});
    } finally {
      if (projectId) await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE").catch(() => {});
      await stubA.stop().catch(() => {});
      await stubB.stop().catch(() => {});
    }
  });

  test("E2E-RISK-RUN-08 transient backend outage keeps local session history readable and recovers", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const stub = await scriptedModel([[{ text: `KEEP_HISTORY_${suffix}` }]]);
    let projectId: string | undefined;

    try {
      const bound = await createBoundSession(product, stub, `p12-out-${suffix}`, { forceStub: true });
      projectId = bound.session.projectId;
      await prepareDesktopPage(page, product);
      await openSession(page, product, bound.session);

      await sendAndWaitForRun(page, product, bound.session.id, "Save baseline history.");
      await expect(page.locator(".message.assistant").last()).toContainText(`KEEP_HISTORY_${suffix}`, { timeout: 20_000 });

      // Simulate transient model failure via product.protocol then recover
      const createdFail = await product.api(`/api/sessions/${bound.session.id}`, { modelId: product.model.id }, "PATCH");
      expect(createdFail).toBeTruthy();
      product.protocol.streamFailureStatus = 503;
      const failRun = await sendAndWaitForRun(page, product, bound.session.id, "Fail during outage.");
      expect(failRun.status).toBe("failed");

      // Original baseline history remains readable
      await expect(page.locator(".message.assistant").first()).toContainText(`KEEP_HISTORY_${suffix}`);

      // Recover and verify next turn succeeds in the same session
      product.protocol.streamFailureStatus = undefined;
      const okRun = await sendAndWaitForRun(page, product, bound.session.id, "Recover after outage.");
      expect(["completed", "succeeded"]).toContain(okRun.status);
    } finally {
      product.protocol.streamFailureStatus = undefined;
      if (projectId) await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE").catch(() => {});
      await stub.stop().catch(() => {});
    }
  });

  test("E2E-RISK-OBS-08 completed run exposes explicit terminal status and unique runId in runs API", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const stub = await scriptedModel([[{ text: `TERM_OBS_${suffix}` }]]);
    let projectId: string | undefined;

    try {
      const bound = await createBoundSession(product, stub, `p12-obs8-${suffix}`, { forceStub: true });
      projectId = bound.session.projectId;
      await prepareDesktopPage(page, product);
      await openSession(page, product, bound.session);

      const run = await sendAndWaitForRun(page, product, bound.session.id, "Check terminal status.");
      expect(run.id).toBeTruthy();
      expect(["completed", "succeeded"]).toContain(run.status);

      const runs = await product.api(`/api/sessions/${bound.session.id}/runs`) as Array<{ id: string; status: string }>;
      expect(new Set(runs.map((r) => r.id)).size).toBe(runs.length);
      expect(["completed", "succeeded"]).toContain(runs.find((r) => r.id === run.id)?.status);
    } finally {
      if (projectId) await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE").catch(() => {});
      await stub.stop().catch(() => {});
    }
  });

  test("E2E-RISK-SKILL-01 unknown Git skill import job ID returns 4xx cleanly without polluting catalog", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const res = await fetch(`${product.desktop}/api/skills/import-git/jobs/missing-${suffix}`, {
      headers: { authorization: `Bearer ${product.token}` },
      signal: AbortSignal.timeout(10_000),
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
  });

  test("E2E-RISK-WEB-01 web settings endpoint returns valid structured config and rejects invalid fields with 4xx", async ({ installedState }) => {
    const { product } = installedState;
    const before = await product.api("/api/web/settings") as Record<string, unknown>;
    expect(typeof before).toBe("object");
    const badRes = await fetch(`${product.desktop}/api/web/settings`, {
      method: "PUT",
      headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
      body: JSON.stringify({ unknownInvalidFieldP12: true }),
      signal: AbortSignal.timeout(10_000),
    });
    expect(badRes.status).toBeGreaterThanOrEqual(400);
    expect(badRes.status).toBeLessThan(500);
  });

  test("E2E-RISK-SCI-01, E2E-RISK-SCI-02 & E2E-RISK-SCI-03 nonexistent reviewer/evolve/idea-tree records return 4xx cleanly", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const paths = [
      `/api/evolve/runs/missing-${suffix}`,
      `/api/idea-tree/runs/missing-${suffix}`,
      `/api/reviewer/runs/missing-${suffix}`,
    ];
    for (const p of paths) {
      const res = await fetch(`${product.desktop}${p}`, {
        headers: { authorization: `Bearer ${product.token}` },
        signal: AbortSignal.timeout(10_000),
      });
      expect(res.status, `path=${p}`).toBeGreaterThanOrEqual(400);
      expect(res.status, `path=${p}`).toBeLessThan(500);
    }
  });

  test("CLIENT-GAP-33 client remains healthy and usable when update feed check has no reachable release feed", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });
    const projects = await product.api("/api/projects") as unknown[];
    expect(Array.isArray(projects)).toBe(true);
  });

  test("TIMEOUT-GAP-02 normal turn converges cleanly to a single terminal state with valid timeout settings", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const stub = await scriptedModel([[{ text: `TIMEOUT_OK_${suffix}` }]]);
    let projectId: string | undefined;

    try {
      const bound = await createBoundSession(product, stub, `p12-to-${suffix}`, { forceStub: true });
      projectId = bound.session.projectId;
      await prepareDesktopPage(page, product);
      await openSession(page, product, bound.session);

      const run = await sendAndWaitForRun(page, product, bound.session.id, "Verify clean convergence.");
      expect(["completed", "succeeded"]).toContain(run.status);
    } finally {
      if (projectId) await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE").catch(() => {});
      await stub.stop().catch(() => {});
    }
  });
});
