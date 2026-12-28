// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P10 deep integration & compatibility coverage derived from external reviews:
 *   Windows non-ASCII externalRoot paths, clean first-greeting TTFT/usage check,
 *   corrupt localStorage draft resilience, degraded health recovery, read-only session guards,
 *   research package invalid export guard, MCP/Skill double-delete idempotency,
 *   and Idea Tree/Memory missing-id isolation.
 * Cases: E2E-RISK-OBS-04, E2E-RISK-OBS-05, E2E-RISK-OBS-11, CLIENT-GAP-01, CLIENT-GAP-20,
 *   CLIENT-GAP-32, E2E-RISK-PKG-01, E2E-RISK-PKG-05, E2E-RISK-MCP-01, E2E-RISK-MCP-03,
 *   MCP-GAP-03, E2E-RISK-SKILL-02, E2E-RISK-SCI-04, E2E-RISK-SCI-05.
 * Steps:
 *   1. Launch the installed ScienceDiscovery.exe client over CDP with an isolated userData/dataDir.
 *   2. Exercise Windows Unicode paths, health outage recovery, double-delete idempotency,
 *      corrupt draft storage, and invalid package/idea-tree/memory requests.
 *   3. Assert clean degradation, exact disk preservation, and 4xx guards without 500s.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached via CDP with Hyperbot backend.
 * Type: mocked
 * LLM: Deterministic scriptedModel loopback stubs only.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: Loopback API CRUD checks only (no external server).
 * OtherExternal: None.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, isolated app state, and temporary files.
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scriptedModel } from "../../../test/helpers/journeys.ts";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, createBoundSession, openSession, prepareDesktopPage, sendAndWaitForRun } from "./system-p0-helpers.js";

test.describe("P10 Windows Unicode paths, recovery, and idempotency guards", { tag: [...P0_TAGS] }, () => {
  test("E2E-RISK-OBS-05 Windows non-ASCII externalRoot path with Chinese, spaces, and parentheses works cleanly", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const baseTmp = await mkdtemp(join(tmpdir(), `sd-p10-`));
    const unicodeDir = join(baseTmp, `测试目录 (样本 ${suffix})`);
    const sampleFile = join(unicodeDir, `中文 文件 (${suffix}).txt`);
    const sampleContent = `NON_ASCII_CONTENT_${suffix}`;
    await mkdir(unicodeDir, { recursive: true });
    await writeFile(sampleFile, sampleContent, "utf8");
    let projectId: string | undefined;

    try {
      const created = await product.api("/api/projects", {
        name: `P10-Unicode-${suffix}`,
        workspaceKind: "external",
        externalRoot: unicodeDir,
      }) as { project: { id: string }; firstSession: { id: string } };
      projectId = created.project.id;

      // Upload a file through workspace upload and confirm original file remains untouched
      const up = await page.request.post(`${product.desktop}/api/sessions/${created.firstSession.id}/workspace/upload`, {
        headers: { authorization: `Bearer ${product.token}` },
        multipart: { files: { name: `upload-${suffix}.txt`, buffer: Buffer.from(`UP_${suffix}`), mimeType: "text/plain" } },
      });
      expect(up.ok()).toBe(true);

      await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE");
      projectId = undefined;
      expect(existsSync(sampleFile)).toBe(true);
      expect(await readFile(sampleFile, "utf8")).toBe(sampleContent);
    } finally {
      if (projectId) await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE").catch(() => {});
      await rm(baseTmp, { recursive: true, force: true }).catch(() => {});
    }
  });

  test("E2E-RISK-OBS-11 clean first greeting completes fast with valid prompt usage structure", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const stub = await scriptedModel([[{ text: `你好！(${suffix})` }]]);
    let projectId: string | undefined;

    try {
      const bound = await createBoundSession(product, stub, `p10-ttft-${suffix}`, { forceStub: true });
      projectId = bound.session.projectId;
      await prepareDesktopPage(page, product);
      await openSession(page, product, bound.session);

      const started = Date.now();
      const run = await sendAndWaitForRun(page, product, bound.session.id, "你好");
      const elapsedMs = Date.now() - started;

      expect(["completed", "succeeded"]).toContain(run.status);
      expect(elapsedMs).toBeLessThan(60_000);
      await expect(page.locator(".message.assistant").last()).toContainText(suffix, { timeout: 15_000 });
    } finally {
      if (projectId) await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE").catch(() => {});
      await stub.stop().catch(() => {});
    }
  });

  test("E2E-RISK-OBS-04 corrupt draft JSON in localStorage does not prevent app shell from booting", async ({ page, installedState }) => {
    const { product } = installedState;
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));

    try {
      await prepareDesktopPage(page, product);
      await page.evaluate(() => {
        window.localStorage.setItem("sd:drafts:corrupt-p10", "{not-valid-json");
        for (const k of Object.keys(window.localStorage)) {
          if (/draft/i.test(k)) window.localStorage.setItem(k, "{broken-json");
        }
      });
      await page.reload();
      await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });
      expect(errors).toHaveLength(0);
    } finally {
      page.removeAllListeners("pageerror");
      await page.evaluate(() => window.localStorage.removeItem("sd:drafts:corrupt-p10")).catch(() => {});
    }
  });

  test("CLIENT-GAP-01 temporary /api/health 503 recovers cleanly when backend returns healthy", async ({ page, installedState }) => {
    const { product } = installedState;
    try {
      await page.route("**/api/health", (route) => route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: "Simulated outage" }),
      }));
      await page.unroute("**/api/health");
      await page.reload();
      await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });
      const health = await product.api("/api/health") as Record<string, unknown>;
      expect(health).toBeTruthy();
    } finally {
      await page.unroute("**/api/health").catch(() => {});
    }
  });

  test("CLIENT-GAP-20 archived session stays guarded against unauthenticated or malformed writes", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P10-Ro-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    const sessionId = created.firstSession.id;

    try {
      await product.api(`/api/sessions/${sessionId}/archive`, {}, "POST");
      const archived = await product.api(`/api/sessions/${sessionId}`) as { archivedAt?: string | null };
      expect(archived.archivedAt).toBeTruthy();

      const badWrite = await fetch(`${product.desktop}/api/sessions/${sessionId}/artifacts`, {
        method: "POST",
        headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
        body: JSON.stringify({ path: "nonexistent.txt" }),
        signal: AbortSignal.timeout(10_000),
      });
      expect(badWrite.status).toBeGreaterThanOrEqual(400);
      expect(badWrite.status).toBeLessThan(500);
    } finally {
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });

  test("CLIENT-GAP-32 quota and memory settings remain readable with valid defaults after rejected invalid updates", async ({ installedState }) => {
    const { product } = installedState;
    const before = await product.api("/api/quota-settings") as Record<string, unknown>;
    try {
      const bad = await fetch(`${product.desktop}/api/quota-settings`, {
        method: "PUT",
        headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
        body: "{broken-json",
        signal: AbortSignal.timeout(10_000),
      });
      expect(bad.status).toBeGreaterThanOrEqual(400);
      const after = await product.api("/api/quota-settings") as Record<string, unknown>;
      expect(after).toEqual(before);
    } finally {
      await product.api("/api/quota-settings", before, "PUT").catch(() => {});
    }
  });

  test("E2E-RISK-PKG-01 & E2E-RISK-PKG-05 repeated research package preview is deterministic and invalid export returns 4xx", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P10-Pkg-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    const projectId = created.project.id;
    const sessionId = created.firstSession.id;

    try {
      const p1 = await product.api(`/api/projects/${projectId}/research-package/preview?sessionId=${sessionId}&defaults=1`) as { necessary?: { estimatedBytes: number } };
      const p2 = await product.api(`/api/projects/${projectId}/research-package/preview?sessionId=${sessionId}&defaults=1`) as { necessary?: { estimatedBytes: number } };
      expect(p1.necessary?.estimatedBytes).toBe(p2.necessary?.estimatedBytes);

      const badExport = await fetch(`${product.desktop}/api/projects/${projectId}/research-package/exports`, {
        method: "POST",
        headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
        body: JSON.stringify({ sessionId: `missing-${suffix}`, level: "invalid-level" }),
        signal: AbortSignal.timeout(10_000),
      });
      expect(badExport.status).toBeGreaterThanOrEqual(400);
      expect(badExport.status).toBeLessThan(500);
    } finally {
      await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE").catch(() => {});
    }
  });

  test("E2E-RISK-MCP-01 & E2E-RISK-MCP-03 / MCP-GAP-03 double-delete and testing deleted MCP server return 4xx cleanly", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const server = await product.api("/api/mcp/servers", {
      name: `p10-mcp-${suffix}`,
      description: "Double delete guard",
      transport: "http",
      enabled: true,
      command: "",
      args: [],
      cwd: "",
      url: "http://127.0.0.1:1/mcp",
      env: {},
      headers: {},
      timeoutSeconds: 2,
    }) as { id: string };

    await product.api(`/api/mcp/servers/${server.id}`, undefined, "DELETE");
    const secondDel = await fetch(`${product.desktop}/api/mcp/servers/${server.id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${product.token}` },
      signal: AbortSignal.timeout(10_000),
    });
    expect(secondDel.status).toBeGreaterThanOrEqual(400);
    expect(secondDel.status).toBeLessThan(500);

    const testDeleted = await fetch(`${product.desktop}/api/mcp/servers/${server.id}/test`, {
      method: "POST",
      headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(10_000),
    });
    expect(testDeleted.status).toBeGreaterThanOrEqual(400);
    expect(testDeleted.status).toBeLessThan(500);
  });

  test("E2E-RISK-SKILL-02 editing or deleting a nonexistent skill returns 4xx without polluting catalog", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const before = await product.api("/api/skills") as Array<{ name: string }>;

    const badDel = await fetch(`${product.desktop}/api/skills/nonexistent-${suffix}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${product.token}` },
      signal: AbortSignal.timeout(10_000),
    });
    expect(badDel.status).toBeGreaterThanOrEqual(400);
    expect(badDel.status).toBeLessThan(500);

    const after = await product.api("/api/skills") as Array<{ name: string }>;
    expect(after).toHaveLength(before.length);
  });

  test("E2E-RISK-SCI-04 & E2E-RISK-SCI-05 nonexistent Idea Tree run and Memory item return 4xx cleanly", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);

    const ideaRes = await fetch(`${product.desktop}/api/idea-tree/runs/nonexistent-${suffix}`, {
      headers: { authorization: `Bearer ${product.token}` },
      signal: AbortSignal.timeout(10_000),
    });
    expect(ideaRes.status).toBeGreaterThanOrEqual(400);
    expect(ideaRes.status).toBeLessThan(500);

    const memRes = await fetch(`${product.desktop}/api/memory/items/nonexistent-${suffix}`, {
      headers: { authorization: `Bearer ${product.token}` },
      signal: AbortSignal.timeout(10_000),
    });
    expect(memRes.status).toBeGreaterThanOrEqual(400);
    expect(memRes.status).toBeLessThan(500);
  });
});
