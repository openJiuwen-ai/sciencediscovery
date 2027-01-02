// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P5 risk-based & client-wide gap tests derived from external review
 *   (client-e2e-risk-test-plan.md & client-e2e-client-wide-gap-addendum.md):
 *   input boundaries, malformed imports, session isolation, and invalid config rejection.
 * Cases: CLIENT-GAP-09, CLIENT-GAP-11, CLIENT-GAP-17, CLIENT-GAP-25, CLIENT-GAP-26,
 *   CLIENT-GAP-27, CLIENT-GAP-30, SKILL-GAP-02, PROJ-GAP-03,
 *   SPEC-GAP-01, E2E-RISK-PERM-01, E2E-RISK-OBS-09.
 *   Coverage gaps: unsafe archive paths (SKILL-GAP-03), blank project names
 *   (PROJ-GAP-01), and cross-session cancellation (E2E-RISK-SEC-01).
 * Steps:
 *   1. Launch the installed ScienceDiscovery.exe client over CDP with an isolated userData/dataDir.
 *   2. Exercise each boundary, malformed input, and isolation scenario against the real client/API.
 *   3. Assert strict rejection, zero phantom writes, and preserved valid state.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached via CDP with Hyperbot backend.
 * Type: mocked
 * LLM: Deterministic local model stub by default; no real LLM required.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: Invalid/malformed local JSON import payloads only.
 * OtherExternal: None.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, isolated app state, and temporary files.
 */
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, openSession, prepareDesktopPage } from "./system-p0-helpers.js";

test.describe("P5 risk-based & client-wide gap coverage", { tag: [...P0_TAGS] }, () => {
  test("CLIENT-GAP-09 whitespace-only draft blocks send and Unicode draft stays isolated per session", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const pA = await product.api("/api/projects", { name: `P5-DraftA-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    const pB = await product.api("/api/projects", { name: `P5-DraftB-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    const unicodeDraft = `中文草稿 🚀\n第二行 ${"αβγ".repeat(40)} ${suffix}`;

    try {
      await product.api(`/api/sessions/${pA.firstSession.id}`, { title: `P5-DraftA-${suffix}` }, "PATCH");
      await product.api(`/api/sessions/${pB.firstSession.id}`, { title: `P5-DraftB-${suffix}` }, "PATCH");
      await prepareDesktopPage(page, product);
      await openSession(page, product, { id: pA.firstSession.id, projectId: pA.project.id, title: `P5-DraftA-${suffix}` });

      const composer = page.locator("#composer-textarea");
      const sendBtn = page.getByRole("button", { name: "发送", exact: true });
      await composer.fill("   \n\t  ");
      await expect(sendBtn).toBeDisabled();

      await composer.fill(unicodeDraft);
      await expect(sendBtn).toBeEnabled();

      // Switch to B and confirm draft does not leak
      await openSession(page, product, { id: pB.firstSession.id, projectId: pB.project.id, title: `P5-DraftB-${suffix}` });
      expect(await composer.inputValue()).not.toContain(suffix);

      // Return to A and confirm Unicode draft is preserved intact
      await openSession(page, product, { id: pA.firstSession.id, projectId: pA.project.id, title: `P5-DraftA-${suffix}` });
      await expect(composer).toHaveValue(unicodeDraft);
    } finally {
      await product.api(`/api/projects/${pA.project.id}`, { confirmationId: pA.project.id }, "DELETE").catch(() => {});
      await product.api(`/api/projects/${pB.project.id}`, { confirmationId: pB.project.id }, "DELETE").catch(() => {});
    }
  });

  test("CLIENT-GAP-11 & E2E-RISK-OBS-09 corrupt localStorage sidebar width falls back safely without crashing", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    await page.evaluate(() => {
      for (const k of Object.keys(window.localStorage)) {
        if (/sidebar|width|panel/i.test(k)) {
          window.localStorage.setItem(k, "not-a-number-999999");
        }
      }
    });
    await page.reload();
    await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });
    const sidebar = page.locator("aside, complementary, .side-bar, [class*='sidebar']").first();
    const box = await sidebar.boundingBox();
    expect(box).toBeTruthy();
    expect(box!.width).toBeGreaterThanOrEqual(120);
    expect(box!.width).toBeLessThanOrEqual(1000);
  });

  test("CLIENT-GAP-17 search handles empty, whitespace, regex metacharacters, and no-result queries safely", async ({ page, installedState }) => {
    const { product } = installedState;
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));

    try {
      await prepareDesktopPage(page, product);
      await page.keyboard.press("Control+k");
      const dialog = page.getByRole("dialog").last();
      await expect(dialog).toBeVisible({ timeout: 10_000 });
      const input = dialog.locator('input[type="search"], input[placeholder*="搜索"]').first();

      for (const query of ["", "   ", "[.*+?^${}()|[\\]]/", `NO_MATCH_${randomUUID()}`]) {
        await input.fill(query);
        await page.waitForTimeout(200);
        await expect(dialog).toBeVisible();
      }
      await page.keyboard.press("Escape");
      expect(errors).toHaveLength(0);
    } finally {
      page.removeAllListeners("pageerror");
    }
  });

  test("CLIENT-GAP-25 binding a session to a nonexistent model fails safely without hanging", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P5-BadModel-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    try {
      const sessionPath = `/api/sessions/${created.firstSession.id}`;
      await product.api(sessionPath, { modelId: product.model.id }, "PATCH");
      const before = await product.api(sessionPath);
      expect(before.settingsOverrides.modelId).toBe(product.model.id);
      const refusal = await product.api(sessionPath, { modelId: `missing-model-${suffix}` }, "PATCH", 400);
      expect(refusal.error).toMatch(/modelId must reference an existing model profile/);
      const after = await product.api(sessionPath);
      expect(after.settingsOverrides).toEqual(before.settingsOverrides);
    } finally {
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });

  test("CLIENT-GAP-26 & CLIENT-GAP-27 / TIMEOUT-GAP-01 invalid quota and timeout boundaries are rejected cleanly", async ({ installedState }) => {
    const { product } = installedState;
    const quotaPath = "/api/quota-settings";
    const timeoutPath = "/api/timeout-settings";
    const beforeQuota = await product.api(quotaPath);
    const beforeTimeout = await product.api(timeoutPath);
    try {
      const quotaError = await product.api(quotaPath, { ...beforeQuota, maxConcurrentSubagents: -1 }, "PUT", 400);
      expect(quotaError.error).toMatch(/maxConcurrentSubagents must be an integer/);
      expect(await product.api(quotaPath)).toEqual(beforeQuota);

      const timeoutError = await product.api(timeoutPath, {
        ...beforeTimeout, gatewayTurnTimeoutMs: 120_000, gatewayIdleTimeoutMs: 240_000,
      }, "PUT", 400);
      expect(timeoutError.error).toMatch(/gatewayTurnTimeoutMs must be greater than or equal to gatewayIdleTimeoutMs/);
      expect(await product.api(timeoutPath)).toEqual(beforeTimeout);
    } finally {
      await Promise.all([
        product.api(quotaPath, beforeQuota, "PUT", 200),
        product.api(timeoutPath, beforeTimeout, "PUT", 200),
      ]);
    }
  });

  test("CLIENT-GAP-30 / MCP-GAP-01 malformed MCP JSON imports are rejected without creating partial servers", async ({ installedState }) => {
    const { product } = installedState;
    const before = await product.api("/api/mcp/servers") as Array<{ id: string }>;
    const badPayloads = [
      {},
      { mcpServers: {} },
      { mcpServers: { "bad-url": { url: "ftp://invalid.example.com/mcp" } } },
      { mcpServers: { "missing-url": {} } },
    ];
    for (const payload of badPayloads) {
      const res = await fetch(`${product.desktop}/api/mcp/servers/import`, {
        method: "POST",
        headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10_000),
      });
      expect(res.status).toBeGreaterThanOrEqual(400);
    }
    const after = await product.api("/api/mcp/servers") as Array<{ id: string }>;
    expect(after).toHaveLength(before.length);
  });

  test("SKILL-GAP-02 empty and corrupt skill archives are rejected without creating a skill", async ({ installedState }) => {
    const { product } = installedState;
    const before = await product.api("/api/skills") as Array<{ name: string }>;
    const emptyZip = Buffer.alloc(22);
    emptyZip.writeUInt32LE(0x06054b50); // End-of-central-directory record for an archive with no entries.

    const cases = [
      { name: "empty.zip", bytes: emptyZip },
      { name: "corrupt.zip", bytes: Buffer.from("not-a-valid-zip-archive") },
    ];
    for (const c of cases) {
      const form = new FormData();
      form.append("file", new Blob([c.bytes], { type: "application/zip" }), c.name);
      const res = await fetch(`${product.desktop}/api/skills/import?onDuplicate=rename`, {
        method: "POST",
        headers: { authorization: `Bearer ${product.token}` },
        body: form,
        signal: AbortSignal.timeout(15_000),
      });
      expect(res.status, `${c.name} should be rejected`).toBe(400);
      expect(await res.json()).toMatchObject({ error: expect.any(String) });
    }
    const after = await product.api("/api/skills") as Array<{ name: string }>;
    expect(after.map(({ name }) => name).sort()).toEqual(before.map(({ name }) => name).sort());
  });

  test("PROJ-GAP-03 missing externalRoot and file-as-externalRoot are rejected without creating projects", async ({ installedState }) => {
    const { product } = installedState;
    const tmpDir = await mkdtemp(join(tmpdir(), "sd-p5-proj-"));
    const regularFile = join(tmpDir, "not-a-dir.txt");
    await writeFile(regularFile, "file content", "utf8");
    const before = await product.api("/api/projects") as Array<{ id: string }>;

    try {
      const badBodies = [
        { name: "P5 Missing Dir", workspaceKind: "external", externalRoot: join(tmpDir, "does-not-exist") },
        { name: "P5 File Root", workspaceKind: "external", externalRoot: regularFile },
      ];
      for (const body of badBodies) {
        const res = await fetch(`${product.desktop}/api/projects`, {
          method: "POST",
          headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(10_000),
        });
        expect(res.status, `body=${JSON.stringify(body)}`).toBeGreaterThanOrEqual(400);
      }
      const after = await product.api("/api/projects") as Array<{ id: string }>;
      expect(after).toHaveLength(before.length);
    } finally {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  test("SPEC-GAP-01 empty specialist name and unknown runtime kind are rejected without silent downgrade", async ({ installedState }) => {
    const { product } = installedState;
    const before = await product.api("/api/specialists") as Array<{ id: string }>;
    const badBodies = [
      { name: "   ", description: "Empty name", instructions: "x", runtime: { kind: "native" } },
      { name: `P5 BadRuntime ${randomUUID().slice(0, 6)}`, description: "Bad", instructions: "x", runtime: { kind: "unknown-runtime-xyz" } },
    ];
    for (const body of badBodies) {
      const res = await fetch(`${product.desktop}/api/specialists`, {
        method: "POST",
        headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      expect(res.status, `body=${JSON.stringify(body)}`).toBeGreaterThanOrEqual(400);
    }
    const after = await product.api("/api/specialists") as Array<{ id: string }>;
    expect(after).toHaveLength(before.length);
  });

  test("E2E-RISK-PERM-01 a decision for an unknown request leaves the session pending list unchanged", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P5-Permission-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };

    try {
      const pendingPath = `/api/permission-requests?sessionId=${created.firstSession.id}`;
      const before = await product.api(pendingPath);
      expect(before).toEqual([]);
      const refusal = await product.api(`/api/permission-requests/${randomUUID()}/decision`, { decision: "deny" }, "POST", 404);
      expect(refusal.error).toBe("Permission request not found");
      expect(await product.api(pendingPath)).toEqual(before);
    } finally {
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });
});
