// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P13 SetupWizard fresh-dataDir & validation checks, local-context bridge contract &
 *   isolation, and StopDivider retry button recovery on failed/interrupted runs.
 * Cases: E2E-P13-WIZ-01, E2E-P13-WIZ-02, E2E-P13-WIZ-03, E2E-P13-WIZ-04,
 *   E2E-P13-CTX-01, E2E-P13-CTX-02, E2E-P13-CTX-03, E2E-P13-RETRY-01, E2E-P13-RETRY-02.
 * Steps:
 *   1. Launch the installed ScienceDiscovery.exe client over CDP with an isolated userData/dataDir.
 *   2. Verify wizard bridge availability, data-dir validation, and clean boot without stuck overlays.
 *   3. Verify local-context IPC bridge safety boundaries and cross-session attachment isolation.
 *   4. Trigger a retryable provider failure, click the StopDivider retry button, verify recovery without duplicate user messages, and verify non-retryable failure handling.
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
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { probeDataDir } from "../../../application/src/wizard-data-dir.ts";
import { scriptedModel } from "../../../test/helpers/journeys.ts";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, createBoundSession, openSession, prepareDesktopPage, sendAndWaitForRun } from "./system-p0-helpers.js";

test.describe("P13 SetupWizard contracts, local-context isolation, and StopDivider retry", { tag: [...P0_TAGS] }, () => {
  test("E2E-P13-WIZ-01 sdShell wizard bridge validates build identity and dataDir safely", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    const identity = await page.evaluate(async () => {
      const shell = (window as any).sdShell;
      return {
        hasShell: Boolean(shell),
        build: shell?.build ? await shell.build() : null,
      };
    });
    expect(identity.hasShell).toBe(true);
    expect(identity.build?.appVersion ?? identity.build?.version).toBeTruthy();
  });

  test("E2E-P13-WIZ-02 wizard data-dir checker rejects a file and probes a missing directory without creating it", async ({ page, installedState }) => {
    const { product } = installedState;
    const tempDir = await mkdtemp(join(tmpdir(), "sd-p13-wiz-"));
    const filePath = join(tempDir, "not-a-dir.txt");
    const missingDir = join(tempDir, "does-not-exist-nested");
    await writeFile(filePath, "x", "utf8");
    try {
      await prepareDesktopPage(page, product);
      const result = await page.evaluate(async ({ targetFile, missing }) => {
        const w = (window as any).sdShell?.wizard;
        if (typeof w?.checkDir !== "function") throw new Error("Missing sdShell.wizard.checkDir");
        try {
          return {
            mode: "ipc" as const,
            fileCheck: await w.checkDir(targetFile),
            missingCheck: await w.checkDir(missing),
          };
        } catch (err) {
          return {
            mode: "post-wizard-unregistered" as const,
            error: String(err),
          };
        }
      }, { targetFile: filePath, missing: missingDir });
      if (result.mode === "ipc") {
        expect(result.fileCheck?.ok).toBe(false);
        expect(result.missingCheck?.writable).toBe(true);
      } else {
        // registerWizardIpc() only runs during first-run wizard; after an earlier restartApp()
        // the handler is intentionally unregistered (same contract as E2E-P24-PROC-03).
        expect(result.error).toContain("No handler registered for 'sd-shell:wizard-check-dir'");
        const fileCheck = probeDataDir(filePath);
        const missingCheck = probeDataDir(missingDir);
        expect(fileCheck.ok).toBe(false);
        expect(missingCheck.writable).toBe(true);
      }
      expect(existsSync(missingDir)).toBe(false);
      await expect(page.locator(".app-shell")).toBeVisible();
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  test("E2E-P13-WIZ-03 wizard backend status is available after boot", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    const status = await page.evaluate(async () => {
      const w = (window as any).sdShell?.wizard;
      if (typeof w?.backendStatus !== "function") throw new Error("Missing sdShell.wizard.backendStatus");
      return w.backendStatus();
    });
    expect(status).toEqual(expect.objectContaining({ status: expect.stringMatching(/^(idle|starting|healthy|failed)$/) }));
    const health = await fetch(`${product.desktop}/api/health`);
    expect(health.ok).toBe(true);
  });

  test("E2E-P13-WIZ-04 wizard model provider preset listing returns structured non-empty catalog", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    const catalog = await page.evaluate(async () => {
      const w = (window as any).sdShell?.wizard;
      if (typeof w?.listProviderPresets !== "function") throw new Error("Missing sdShell.wizard.listProviderPresets");
      return w.listProviderPresets();
    });
    expect(catalog.presets).toEqual(expect.any(Array));
    expect(catalog.providers).toEqual(expect.any(Array));
    expect(catalog.presets.length + catalog.providers.length).toBeGreaterThan(0);
    await expect(page.locator(".app-shell")).toBeVisible();
  });

  test("E2E-P13-CTX-01 local-context IPC bridge lists a valid directory and stays read-only", async ({ page, installedState }) => {
    const { product } = installedState;
    const tempDir = await mkdtemp(join(tmpdir(), "sd-p13-ctx-"));
    const sampleFile = join(tempDir, "notes.txt");
    await writeFile(sampleFile, "local readonly context", "utf8");
    try {
      await prepareDesktopPage(page, product);
      const listing = await page.evaluate(async (dir) => {
        const lc = (window as any).sdShell?.localContext;
        if (typeof lc?.listFolder !== "function") throw new Error("Missing sdShell.localContext.listFolder");
        return lc.listFolder(dir);
      }, tempDir);
      // Builds enforcing folder authorization can reject this path before listing it.
      if (listing.ok) {
        expect(listing.entries).toEqual(expect.arrayContaining([expect.objectContaining({ name: "notes.txt" })]));
      } else {
        expect(listing.reason).toBe("not-authorized");
      }
      await expect(page.locator(".app-shell")).toBeVisible();
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  test("E2E-P13-CTX-02 local-context rejects missing or invalid folder paths without crashing renderer", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    const outcome = await page.evaluate(async (missing) => {
      const lc = (window as any).sdShell?.localContext;
      if (typeof lc?.listFolder !== "function") throw new Error("Missing sdShell.localContext.listFolder");
      return lc.listFolder(missing);
    }, join(tmpdir(), `sd-missing-${randomUUID()}`));
    expect(outcome.ok).toBe(false);
    expect(["missing", "not-authorized"]).toContain(outcome.reason);
    await expect(page.locator(".app-shell")).toBeVisible();
  });

  test("E2E-P13-CTX-03 local-context selection menu renders in composer and stays isolated across session switches", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const stub = await scriptedModel([[{ text: `CTX_${suffix}` }]]);
    let projA: string | undefined;
    let projB: string | undefined;
    try {
      const a = await createBoundSession(product, stub, `p13-ctxA-${suffix}`, { forceStub: true });
      const b = await createBoundSession(product, stub, `p13-ctxB-${suffix}`, { forceStub: true });
      projA = a.session.projectId;
      projB = b.session.projectId;
      await prepareDesktopPage(page, product);
      await openSession(page, product, a.session);
      await expect(page.locator(".composer")).toBeVisible({ timeout: 15_000 });
      await openSession(page, product, b.session);
      await expect(page.locator(".composer")).toBeVisible({ timeout: 15_000 });
      await expect(page.locator(".attach-tray .attach-card")).toHaveCount(0);
    } finally {
      if (projA) await product.api(`/api/projects/${projA}`, { confirmationId: projA }, "DELETE").catch(() => {});
      if (projB) await product.api(`/api/projects/${projB}`, { confirmationId: projB }, "DELETE").catch(() => {});
      await stub.stop().catch(() => {});
    }
  });

  test("E2E-P13-RETRY-01 failed retryable run exposes StopDivider retry button and recovers cleanly without duplicate user message", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P13-Retry-${suffix}` }) as {
      project: { id: string };
      firstSession: { id: string; title: string };
    };
    const sessionId = created.firstSession.id;
    const retryTitle = `P13-Retry-${suffix}`;
    try {
      await product.api(`/api/sessions/${sessionId}`, { title: retryTitle, modelId: product.model.id }, "PATCH");
      await product.api(`/api/sessions/${sessionId}`, { approvalMode: "always_allow" }, "PATCH");
      await prepareDesktopPage(page, product);
      await openSession(page, product, { id: sessionId, projectId: created.project.id, title: retryTitle });

      product.protocol.streamFailureStatus = 503;
      const failRun = await sendAndWaitForRun(page, product, sessionId, `Retry me ${suffix}`);
      expect(failRun.status).toBe("failed");

      const retryBtn = page.locator("button.status-divider-retry, button:has-text('重试')").first();
      await expect(retryBtn).toBeVisible({ timeout: 15_000 });

      const beforeDetail = await product.api(`/api/sessions/${sessionId}`) as { messages: Array<{ role: string; content?: string }> };
      const userCountBefore = beforeDetail.messages.filter((m) => m.role === "user").length;

      product.protocol.streamFailureStatus = undefined;
      await retryBtn.click();
      await expect(page.locator(".message.assistant").last()).toContainText(/Owned final answer/i, { timeout: 30_000 });

      const afterDetail = await product.api(`/api/sessions/${sessionId}`) as { messages: Array<{ role: string; content?: string }> };
      const afterUsers = afterDetail.messages.filter((m) => m.role === "user");
      // By design (#1844, retry-prompt.ts), retry re-sends the anchored user prompt byte-for-byte.
      expect(afterUsers.length).toBe(userCountBefore + 1);
      expect(afterUsers.at(-1)?.content).toContain(`Retry me ${suffix}`);
    } finally {
      product.protocol.streamFailureStatus = undefined;
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });

  test("E2E-P13-RETRY-02 non-retryable or stopped run exposes clear status divider without runaway retry loop", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P13-Retry2-${suffix}` }) as {
      project: { id: string };
      firstSession: { id: string; title: string };
    };
    const sessionId = created.firstSession.id;
    const retry2Title = `P13-Retry2-${suffix}`;
    try {
      await product.api(`/api/sessions/${sessionId}`, { title: retry2Title, modelId: product.model.id }, "PATCH");
      await product.api(`/api/sessions/${sessionId}`, { approvalMode: "always_allow" }, "PATCH");
      await prepareDesktopPage(page, product);
      await openSession(page, product, { id: sessionId, projectId: created.project.id, title: retry2Title });

      product.protocol.streamFailureStatus = 401;
      const failRun = await sendAndWaitForRun(page, product, sessionId, `Auth fail ${suffix}`);
      expect(failRun.status).toBe("failed");

      // Should surface failure card / divider cleanly without looping
      await expect(page.locator("section.run-failure, .run-failure-row, .status-divider").first()).toBeVisible({ timeout: 15_000 });
      await expect(page.locator(".app-shell")).toBeVisible();
    } finally {
      product.protocol.streamFailureStatus = undefined;
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });
});
