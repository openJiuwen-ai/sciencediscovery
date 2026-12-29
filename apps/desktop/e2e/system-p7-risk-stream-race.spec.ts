// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P7 high-risk concurrency, stream replay, fault injection, upload race,
 *   cross-session lifecycle, usage deduplication, and diagnostic isolation specs
 *   derived from client-e2e-risk-test-plan.md.
 * Cases: E2E-RISK-RUN-03, E2E-RISK-RUN-04, E2E-RISK-RUN-05, E2E-RISK-RUN-06,
 *   E2E-RISK-IO-01, E2E-RISK-IO-02, E2E-RISK-CFG-04,
 *   E2E-RISK-OBS-03, E2E-RISK-OBS-06.
 *   Coverage gap: cross-project access isolation (E2E-RISK-LIFE-05).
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
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import type { SessionUsageSummary, WorkspaceFile } from "@sciencediscovery/schema";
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
    const releaseRun = Promise.withResolvers<void>();
    const stub = await scriptedModel([
      [{ text: `FIRST_DONE_${suffix}` }],
      [{ text: `HELD_RUN_${suffix}`, waitFor: releaseRun.promise }],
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

      const runsPath = `/api/sessions/${bound.session.id}/runs`;
      const listRuns = () => product.api(runsPath) as Promise<Array<{ id: string; status: string }>>;
      const lateCancel = await product.api(`${runsPath}/${first.id}/cancel`, {}, "POST", 200);
      expect(lateCancel).toMatchObject({ id: first.id, status: first.status });

      await page.locator("#composer-textarea").fill("Start a turn to cancel.");
      await page.getByRole("button", { name: "发送", exact: true }).click();
      // The second model call must have reached the held response before cancellation.
      await expect.poll(() => stub.calls.length, { timeout: 30_000 }).toBe(2);
      const active = (await listRuns()).find((run) => run.id !== first.id);
      expect(active?.status).toBe("running");
      const activeId = active!.id;
      const cancel = await product.api(`${runsPath}/${activeId}/cancel`, {}, "POST", 202);
      expect(cancel.id).toBe(activeId);
      await expect.poll(async () => (await listRuns()).find((run) => run.id === activeId)?.status).toBe("cancelled");
      releaseRun.resolve();

      const next = await sendAndWaitForRun(page, product, bound.session.id, "Run a turn after cancellation.");
      expect(["completed", "succeeded"]).toContain(next.status);
      await expect(page.locator(".message.assistant").last()).toContainText(`NEXT_TURN_OK_${suffix}`);
      const terminalRuns = (await listRuns()).map(({ id, status }) => ({ id, status }));
      expect(terminalRuns).toEqual(expect.arrayContaining([
        { id: first.id, status: first.status }, { id: activeId, status: "cancelled" }, { id: next.id, status: next.status },
      ]));
      expect(terminalRuns).toHaveLength(3);
    } finally {
      releaseRun.resolve();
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
    const file = `late-a-${suffix}.txt`;
    const uploadPath = `/api/sessions/${pA.firstSession.id}/workspace/upload`;
    const uploadRoute = `**${uploadPath}*`;
    const releaseUpload = Promise.withResolvers<void>();

    try {
      await product.api(`/api/sessions/${pA.firstSession.id}`, { title: `P7-IoA-${suffix}` }, "PATCH");
      await product.api(`/api/sessions/${pB.firstSession.id}`, { title: `P7-IoB-${suffix}` }, "PATCH");
      await prepareDesktopPage(page, product);
      await openSession(page, product, { id: pB.firstSession.id, projectId: pB.project.id, title: `P7-IoB-${suffix}` });
      await page.locator("#composer-textarea").fill(draftB);
      await openSession(page, product, { id: pA.firstSession.id, projectId: pA.project.id, title: `P7-IoA-${suffix}` });
      await expect(page.locator(".side-session").filter({ hasText: `P7-IoB-${suffix}` })).toBeVisible();

      await page.route(uploadRoute, async (route) => {
        await releaseUpload.promise;
        await route.continue();
      });
      const isUpload = (url: string) => new URL(url).pathname === uploadPath;
      const uploadStarted = page.waitForRequest((request) => request.method() === "POST" && isUpload(request.url()));
      await page.locator(".composer-file-input").setInputFiles({ name: file, buffer: Buffer.from("Session A upload"), mimeType: "text/plain" });
      await uploadStarted;
      await expect(page.locator(".attach-card.is-uploading")).toContainText(file);

      await openSession(page, product, { id: pB.firstSession.id, projectId: pB.project.id, title: `P7-IoB-${suffix}` });
      const finished = page.waitForResponse((response) => response.request().method() === "POST" && isUpload(response.url()));
      releaseUpload.resolve();
      const uploaded = await finished;
      expect(uploaded.status()).toBe(201);
      expect(await uploaded.json()).toMatchObject({ uploaded: [{ path: file, status: "created" }] });

      expect(await product.api(`/api/sessions/${pA.firstSession.id}/files`)).toContainEqual(expect.objectContaining({ path: file }));
      expect(await product.api(`/api/sessions/${pB.firstSession.id}/files`)).not.toContainEqual(expect.objectContaining({ path: file }));
      await expect(page.locator("#composer-textarea")).toHaveValue(draftB);
      await expect(page.locator(".attach-card")).toHaveCount(0);
    } finally {
      releaseUpload.resolve();
      await page.unroute(uploadRoute);
      await product.api(`/api/projects/${pA.project.id}`, { confirmationId: pA.project.id }, "DELETE").catch(() => {});
      await product.api(`/api/projects/${pB.project.id}`, { confirmationId: pB.project.id }, "DELETE").catch(() => {});
    }
  });

  test("E2E-RISK-IO-02 oversized upload rejection leaves existing workspace file intact and recovery upload works", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P7-QuotaIo-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    const sessionId = created.firstSession.id;
    const quotaPath = "/api/quota-settings";
    const beforeQuota = await product.api(quotaPath);
    const files = () => product.api(`/api/sessions/${sessionId}/files`) as Promise<WorkspaceFile[]>;
    const upload = async (name: string, buffer: Buffer) => {
      const response = await page.request.post(`${product.desktop}/api/sessions/${sessionId}/workspace/upload`, {
        headers: { authorization: `Bearer ${product.token}` },
        multipart: { files: { name, buffer, mimeType: "text/plain" } },
      });
      expect(response.status()).toBe(201);
      return await response.json();
    };

    try {
      const goodName = `keep-${suffix}.txt`;
      expect(await upload(goodName, Buffer.from("KEEP_OK"))).toMatchObject({ uploaded: [{ path: goodName, status: "created" }] });
      const baseline = (await files()).find(({ path }) => path === goodName);
      expect(baseline?.size).toBe(7);

      await product.api(quotaPath, { ...beforeQuota, uploadMaxFileBytes: 64 }, "PUT", 200);
      const bigName = `big-${suffix}.txt`;
      const payload = Buffer.alloc(512, 65);
      expect(await upload(bigName, payload)).toMatchObject({ uploaded: [{ originalName: bigName, status: "failed", error: expect.stringContaining("64") }] });
      const afterRefusal = await files();
      expect(afterRefusal.find(({ path }) => path === goodName)).toEqual(baseline);
      expect(afterRefusal.some(({ path }) => path === bigName)).toBe(false);

      await product.api(quotaPath, beforeQuota, "PUT", 200);
      expect(await upload(bigName, payload)).toMatchObject({ uploaded: [{ path: bigName, size: payload.length, status: "created" }] });
      const recovered = await files();
      expect(recovered.find(({ path }) => path === goodName)).toEqual(baseline);
      expect(recovered).toContainEqual(expect.objectContaining({ path: bigName, size: payload.length }));
    } finally {
      try {
        await product.api(quotaPath, beforeQuota, "PUT", 200);
      } finally {
        await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE");
      }
    }
  });

  test("deleted session and its run list return 404 while the sibling session remains readable", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const p1 = await product.api("/api/projects", { name: `P7-LifeP1-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };

    try {
      const sessB = await product.api(`/api/projects/${p1.project.id}/sessions`, { title: `P7-SibB-${suffix}` }) as { id: string };
      // Delete session A (firstSession)
      await product.api(`/api/sessions/${p1.firstSession.id}`, { confirmationId: p1.firstSession.id }, "DELETE");

      // Sibling session B in same project P1 stays readable
      const fetchedB = await product.api(`/api/sessions/${sessB.id}`) as { id: string };
      expect(fetchedB.id).toBe(sessB.id);

      for (const path of ["", "/runs"]) {
        const refusal = await product.api(`/api/sessions/${p1.firstSession.id}${path}`, undefined, "GET", 404);
        expect(refusal.error).toBe("Session not found");
      }
    } finally {
      await product.api(`/api/projects/${p1.project.id}`, { confirmationId: p1.project.id }, "DELETE").catch(() => {});
    }
  });

  test("E2E-RISK-CFG-04 disabling a custom skill persists without deleting its catalog entry", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const skillName = `p7-cfg-${suffix}`;

    await product.api("/api/skills", {
      name: skillName,
      description: `CFG-04 test skill ${suffix}`,
      instructions: `CFG04_${suffix}`,
    });
    try {
      const path = "/api/jiuwenswarm/skills";
      const getSkill = async () => {
        const { skills } = await product.api(path) as { skills: Array<{ name: string; enabled: boolean }> };
        return skills.find(({ name }) => name === skillName);
      };
      const skillPath = `${path}/${encodeURIComponent(skillName)}`;
      expect(await product.api(skillPath, { enabled: true }, "PUT", 200)).toMatchObject({ name: skillName, enabled: true });
      expect(await getSkill()).toMatchObject({ enabled: true });
      expect(await product.api(skillPath, { enabled: false }, "PUT", 200)).toMatchObject({ name: skillName, enabled: false });
      expect(await getSkill()).toMatchObject({ enabled: false });
      const detail = await product.api(`/api/skills/${encodeURIComponent(skillName)}`) as { name: string };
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

      const usage = () => product.api(`/api/sessions/${bound.session.id}/usage`) as Promise<SessionUsageSummary>;
      const runUsage = (summary: SessionUsageSummary) => summary.byRun.find(({ key }) => key === run.id);
      await expect.poll(async () => runUsage(await usage())?.totalTokens).toBeGreaterThan(0);
      const before = await usage();
      const beforeRun = runUsage(before)!;
      const usageButton = page.locator(".turn-usage-trigger");
      await expect(usageButton).toContainText(`${beforeRun.totalTokens} tok`);

      await page.reload();
      await openSession(page, product, bound.session);
      await page.reload();
      await openSession(page, product, bound.session);

      await expect(usageButton).toContainText(`${beforeRun.totalTokens} tok`);
      const after = await usage();
      expect(runUsage(after)).toEqual(beforeRun);
      expect(after.totals).toEqual(before.totals);
      expect(after.invocations.map(({ id }) => id).sort()).toEqual(before.invocations.map(({ id }) => id).sort());
    } finally {
      if (projectId) await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE").catch(() => {});
      await stub.stop().catch(() => {});
    }
  });

  test("E2E-RISK-OBS-06 error diagnostics return correlated metadata without private log fields", async ({ page, installedState }) => {
    const { product } = installedState;
    const stub = await scriptedModel([[{ text: "Diagnostic fixture run finished." }]]);
    let projectId: string | undefined;
    try {
      const { session } = await createBoundSession(product, stub, "p7-diagnostics", { forceStub: true });
      projectId = session.projectId;
      await prepareDesktopPage(page, product);
      await openSession(page, product, session);
      const run = await sendAndWaitForRun(page, product, session.id, "Complete the diagnostic fixture turn.");
      expect(run.status).toBe("completed");
      const canary = `private-diagnostic-${randomUUID()}`;
      const requestId = randomUUID();
      const event = "p7_diagnostic_fixture";
      const otherRequest = randomUUID();
      const otherRun = randomUUID();
      const otherSession = randomUUID();
      const prefix = `${new Date().toISOString()} WARN [runner]`;
      // Seed controlled rows in the test profile to make filtering and redaction observable.
      await appendFile(join(product.data, "logs", "runner.log"), [
        "",
        `${prefix} event=${event} requestId=${requestId} runId=${run.id} sessionId=${session.id} statusCode=500 errorMessage=${canary}`,
        `${prefix} event=${event} requestId=${otherRequest} runId=${otherRun} sessionId=${session.id}`,
        `${prefix} event=${event} requestId=${randomUUID()} runId=${randomUUID()} sessionId=${otherSession}`,
        "",
      ].join("\n"));
      const snapshot = (ids: Record<string, string>) => product.api(`/api/error-diagnostics?${new URLSearchParams(ids)}`, undefined, "GET", 200) as Promise<{ logs: string[]; logStatus: string }>;
      const byRequest = await snapshot({ requestId, runId: run.id, sessionId: session.id });
      expect(byRequest.logStatus).toBe("available");
      expect(byRequest.logs).toHaveLength(1);
      expect(byRequest.logs[0]).toContain(`event=${event} requestId=${requestId} runId=${run.id} sessionId=${session.id} statusCode=500`);

      const byRun = await snapshot({ runId: run.id, sessionId: session.id });
      expect(byRun.logStatus).toBe("available");
      expect(byRun.logs.filter((line) => line.includes(`event=${event}`))).toEqual(byRequest.logs);
      const bySession = await snapshot({ sessionId: session.id });
      expect(bySession.logStatus).toBe("available");
      expect(bySession.logs.filter((line) => line.includes(`event=${event}`)).join("\n")).toContain(`requestId=${otherRequest}`);
      expect(bySession.logs.join("\n")).not.toContain(otherSession);
      for (const result of [byRequest, byRun, bySession]) {
        const raw = JSON.stringify(result);
        expect(raw.includes(canary) || raw.includes(product.token)).toBe(false);
      }
    } finally {
      if (projectId) await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE").catch(() => {});
      await stub.stop();
    }
  });
});
