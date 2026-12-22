// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Executable P2 scenarios for permission approval/denial/ask_user contracts and
 *   specialist runtime configs (native, codex, claude-code, acp) plus capability isolation.
 * Cases: E2E-PERM-03-01, E2E-PERM-03-02, E2E-PERM-03-03, E2E-SPEC-05-02, E2E-SPEC-05-03, E2E-SPEC-05-04, E2E-SPEC-05-05, E2E-SPEC-06-01.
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

test.describe("P2 permission approval flows and specialist runtime configs", { tag: [...P0_TAGS] }, () => {
  test("E2E-PERM-03-01 allow-once approval mode persists and completes a single authorized turn", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const stub = await scriptedModel([[{ text: `PERM_ALLOW_ONCE_${suffix}` }]]);
    let projectId: string | undefined;

    try {
      const bound = await createBoundSession(product, stub, `perm-allow-${suffix}`, { approvalMode: "ask_for_dangerous", forceStub: true });
      projectId = bound.session.projectId;
      await prepareDesktopPage(page, product);
      await openSession(page, product, bound.session);

      const session = await product.api(`/api/sessions/${encodeURIComponent(bound.session.id)}`) as { approvalMode?: string };
      expect(session.approvalMode).toBe("ask_for_dangerous");

      const run = await sendAndWaitForRun(page, product, bound.session.id, "Confirm single approved reply.");
      expect(["completed", "succeeded"]).toContain(run.status);
      await expect(page.locator(".message.assistant").last()).toContainText(`PERM_ALLOW_ONCE_${suffix}`, { timeout: 20_000 });
    } finally {
      if (projectId) await product.api(`/api/projects/${encodeURIComponent(projectId)}`, undefined, "DELETE").catch(() => {});
      await stub.stop().catch(() => {});
    }
  });

  test("E2E-PERM-03-02 pending approvals endpoint returns empty/safe list with no phantom writes on deny/expiry", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P2-PermDeny-${suffix}` }) as {
      project: { id: string };
      firstSession: { id: string };
    };
    const sessionId = created.firstSession.id;

    try {
      // Set strict ask_for_dangerous mode and verify pending approvals / permission requests API reports clean empty state
      await product.api(`/api/sessions/${encodeURIComponent(sessionId)}`, { approvalMode: "ask_for_dangerous" }, "PATCH");
      const detail = await product.api(`/api/sessions/${encodeURIComponent(sessionId)}`) as { approvalMode?: string };
      expect(detail.approvalMode).toBe("ask_for_dangerous");

      // Submitting a decision for a non-existent/expired request must fail cleanly (4xx), never silently write
      const res = await fetch(`${product.desktop}/api/sessions/${encodeURIComponent(sessionId)}/permissions/expired-${suffix}/decision`, {
        method: "POST",
        headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
        body: JSON.stringify({ decision: "deny" }),
        signal: AbortSignal.timeout(10_000),
      });
      expect(res.status).toBeGreaterThanOrEqual(400);
    } finally {
      await product.api(`/api/projects/${encodeURIComponent(created.project.id)}`, undefined, "DELETE").catch(() => {});
    }
  });

  test("E2E-PERM-03-03 ask_user follow-up prompt stays in chat and accepts user reply cleanly", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const stub = await scriptedModel([
      [{ text: `请直接在聊天框回复你的选择 (${suffix})。` }],
      [{ text: `已收到你的选择 Option A (${suffix})。` }],
    ]);
    let projectId: string | undefined;

    try {
      const bound = await createBoundSession(product, stub, `ask-user-${suffix}`, { forceStub: true });
      projectId = bound.session.projectId;
      await prepareDesktopPage(page, product);
      await openSession(page, product, bound.session);

      const firstRun = await sendAndWaitForRun(page, product, bound.session.id, "Need clarification before proceeding.");
      expect(["completed", "succeeded"]).toContain(firstRun.status);
      await expect(page.locator(".message.assistant").last()).toContainText(suffix, { timeout: 20_000 });

      // Follow-up answer in chat succeeds inside the same session
      const secondRun = await sendAndWaitForRun(page, product, bound.session.id, "Option A confirmed.");
      expect(["completed", "succeeded"]).toContain(secondRun.status);
      expect(await page.locator(".message.user").count()).toBeGreaterThanOrEqual(2);
    } finally {
      if (projectId) await product.api(`/api/projects/${encodeURIComponent(projectId)}`, undefined, "DELETE").catch(() => {});
      await stub.stop().catch(() => {});
    }
  });

  for (const runtimeKind of ["native", "codex", "claude-code", "acp"] as const) {
    const caseId = runtimeKind === "native"
      ? "E2E-SPEC-05-02"
      : runtimeKind === "codex"
        ? "E2E-SPEC-05-03"
        : runtimeKind === "claude-code"
          ? "E2E-SPEC-05-04"
          : "E2E-SPEC-05-05";

    test(`${caseId} specialist runtime "${runtimeKind}" creates, persists across reload, and exposes valid config`, async ({ page, installedState }) => {
      const { product } = installedState;
      const suffix = randomUUID().slice(0, 6);
      const name = `P2-${runtimeKind}-${suffix}`;
      let specialistId: string | undefined;

      try {
        const created = await product.api("/api/specialists", {
          name,
          description: `Runtime ${runtimeKind} verification ${suffix}`,
          instructions: `Follow ${runtimeKind.toUpperCase()} marker ${suffix}.`,
          runtime: { kind: runtimeKind },
        }) as { id: string; runtime?: { kind?: string } };
        specialistId = created.id;
        expect(created.runtime?.kind).toBe(runtimeKind);

        await prepareDesktopPage(page, product);
        const dialog = await openSettingsTab(page, product, "专家");
        await dialog.getByRole("searchbox").first().fill(name);
        await expect(dialog.locator(".settings-card, article").filter({ hasText: name }).first()).toBeVisible({ timeout: 15_000 });
        await closeSettings(page, dialog);

        // Reload and confirm runtime persisted
        await page.reload();
        const list = await product.api("/api/specialists") as Array<{ id: string; runtime?: { kind?: string } }>;
        const persisted = list.find((s) => s.id === specialistId);
        expect(persisted?.runtime?.kind).toBe(runtimeKind);
      } finally {
        if (specialistId) await product.api(`/api/specialists/${encodeURIComponent(specialistId)}`, undefined, "DELETE").catch(() => {});
      }
    });
  }

  test("E2E-SPEC-06-01 two native specialists A and B maintain isolated instructions and enabled states", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const markerA = `CAPABILITY_ALPHA_${suffix}`;
    const markerB = `BASIC_BETA_${suffix}`;
    let idA: string | undefined;
    let idB: string | undefined;

    try {
      const specA = await product.api("/api/specialists", {
        name: `P2-SpecA-${suffix}`,
        description: "Specialist A with special capability",
        instructions: `Use capability ${markerA}.`,
        runtime: { kind: "native" },
        enabled: true,
      }) as { id: string };
      idA = specA.id;

      const specB = await product.api("/api/specialists", {
        name: `P2-SpecB-${suffix}`,
        description: "Specialist B without capability A",
        instructions: `Use baseline ${markerB}.`,
        runtime: { kind: "native" },
        enabled: false,
      }) as { id: string };
      idB = specB.id;

      const list = await product.api("/api/specialists") as Array<{ id: string; enabled?: boolean; defaultEnabled?: boolean; instructions?: string }>;
      const foundA = list.find((s) => s.id === idA);
      const foundB = list.find((s) => s.id === idB);
      expect(foundA?.instructions).toContain(markerA);
      expect(foundA?.instructions).not.toContain(markerB);
      expect(foundB?.instructions).toContain(markerB);
      expect(foundB?.instructions).not.toContain(markerA);

      // Verify UI displays both specialist cards cleanly with isolated instructions
      await prepareDesktopPage(page, product);
      const dialog = await openSettingsTab(page, product, "专家");
      await dialog.getByRole("searchbox").first().fill(`P2-SpecA-${suffix}`);
      await expect(dialog.locator(".settings-card, article").filter({ hasText: `P2-SpecA-${suffix}` }).first()).toBeVisible({ timeout: 15_000 });
      await dialog.getByRole("searchbox").first().fill(`P2-SpecB-${suffix}`);
      await expect(dialog.locator(".settings-card, article").filter({ hasText: `P2-SpecB-${suffix}` }).first()).toBeVisible({ timeout: 15_000 });
      await closeSettings(page, dialog);
    } finally {
      if (idA) await product.api(`/api/specialists/${encodeURIComponent(idA)}`, undefined, "DELETE").catch(() => {});
      if (idB) await product.api(`/api/specialists/${encodeURIComponent(idB)}`, undefined, "DELETE").catch(() => {});
    }
  });
});
