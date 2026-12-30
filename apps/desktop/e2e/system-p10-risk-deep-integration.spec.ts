// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P10 deep integration & compatibility coverage derived from external reviews:
 *   Windows non-ASCII externalRoot paths, clean first-greeting TTFT/usage check,
 *   corrupt localStorage draft resilience, degraded health recovery, read-only session guards,
 *   research package invalid export guard, MCP/Skill double-delete idempotency,
 *   and session scoping for the memory graph.
 * Cases: E2E-RISK-OBS-04, E2E-RISK-OBS-05, E2E-RISK-OBS-11, CLIENT-GAP-01, CLIENT-GAP-20,
 *   CLIENT-GAP-32, E2E-RISK-PKG-01, E2E-RISK-PKG-05, E2E-RISK-MCP-01, E2E-RISK-MCP-03,
 *   MCP-GAP-03, E2E-RISK-SKILL-02.
 * Steps:
 *   1. Launch the installed ScienceDiscovery.exe client over CDP with an isolated userData/dataDir.
 *   2. Exercise Windows Unicode paths, health outage recovery, double-delete idempotency,
 *      corrupt draft storage, and invalid package/memory requests.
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

      const uploadName = `upload-${suffix}.txt`;
      const uploadText = `UP_${suffix}`;
      const up = await page.request.post(`${product.desktop}/api/sessions/${created.firstSession.id}/workspace/upload`, {
        headers: { authorization: `Bearer ${product.token}` },
        multipart: { files: { name: uploadName, buffer: Buffer.from(uploadText), mimeType: "text/plain" } },
      });
      expect(up.status()).toBe(201);
      expect(await up.json()).toMatchObject({ uploaded: [{ path: uploadName, status: "created" }] });
      expect(await readFile(join(unicodeDir, uploadName), "utf8")).toBe(uploadText);

      await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE");
      projectId = undefined;
      expect(existsSync(sampleFile)).toBe(true);
      expect(await readFile(sampleFile, "utf8")).toBe(sampleContent);
      expect(await readFile(join(unicodeDir, uploadName), "utf8")).toBe(uploadText);
    } finally {
      if (projectId) await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE").catch(() => {});
      await rm(baseTmp, { recursive: true, force: true }).catch(() => {});
    }
  });

  test("E2E-RISK-OBS-11 first greeting completes within its budget and records prompt usage", async ({ page, installedState }) => {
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
      const usagePath = `/api/sessions/${bound.session.id}/usage`;
      const readUsage = () => product.api(usagePath) as Promise<{
        sessionId: string;
        byRun: Array<{ key: string; inputTokens: number | null; totalTokens: number | null }>;
        totals: { totalTokens: number | null };
      }>;
      await expect.poll(async () => (await readUsage()).byRun.find(({ key }) => key === run.id)?.inputTokens).toBeGreaterThan(0);
      const usage = await readUsage();
      const runUsage = usage.byRun.find(({ key }) => key === run.id)!;
      expect(usage.sessionId).toBe(bound.session.id);
      expect(runUsage.totalTokens).toBeGreaterThanOrEqual(runUsage.inputTokens!);
      expect(usage.totals.totalTokens).toBeGreaterThanOrEqual(runUsage.totalTokens!);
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
    const healthRoute = "**/api/health";
    let refused = 0;
    try {
      await page.route(healthRoute, (route) => {
        refused++;
        return route.fulfill({ status: 503, json: { error: "Simulated outage" } });
      });
      await page.reload();
      const offline = page.getByRole("heading", { name: "连不上本地服务", exact: true });
      await expect(offline).toBeVisible({ timeout: 30_000 });
      expect(refused).toBeGreaterThan(0);
      await expect(page.locator(".app-shell")).toHaveCount(0);

      await page.unroute(healthRoute);
      await page.getByRole("button", { name: "重试", exact: true }).click();
      await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });
      await expect(offline).toHaveCount(0);
      await expect(page.locator("#composer-textarea")).toBeEditable();
      await product.api("/api/health", undefined, "GET", 200);
    } finally {
      await page.unroute(healthRoute);
    }
  });

  test("CLIENT-GAP-20 artifact publishing rejects archived, unauthenticated, and malformed writes", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const root = await mkdtemp(join(tmpdir(), "sd-p10-publish-"));
    let projectId: string | undefined;

    try {
      const title = `P10-Ro-${suffix}`;
      const created = await product.api("/api/projects", { name: title, workspaceKind: "external", externalRoot: root });
      projectId = created.project.id;
      const session = { id: created.firstSession.id, projectId: created.project.id, title };
      const path = `/api/sessions/${session.id}`;
      const publishPath = `${path}/workspace/artifacts`;
      await product.api(path, { title, modelId: product.model.id }, "PATCH");
      await prepareDesktopPage(page, product);
      await openSession(page, product, session);
      const run = await sendAndWaitForRun(page, product, session.id, "Set up a run for artifact publishing.");
      expect(run.status).toBe("completed");
      const filename = `result-${suffix}.txt`;
      await writeFile(join(root, filename), "Artifact test content.", "utf8");
      const payload = { path: filename, runId: run.id };
      const before = await product.api(`${path}/artifacts`);

      await product.api(`${path}/archive`, {}, "POST", 200);
      const archived = await product.api(publishPath, payload, "POST", 409);
      expect(archived.error).toMatch(/archived.*read.only/i);
      expect(await product.api(`${path}/artifacts`)).toEqual(before);

      await product.api(`${path}/restore`, {}, "POST", 200);
      const send = (body: string, headers: Record<string, string>) => fetch(`${product.desktop}${publishPath}`, {
        method: "POST", headers: { "content-type": "application/json", ...headers }, body, signal: AbortSignal.timeout(10_000),
      });
      const unauthorized = await send(JSON.stringify(payload), {});
      expect(unauthorized.status).toBe(401);
      expect(await unauthorized.json()).toMatchObject({ error: "Unauthorized" });
      const malformed = await send("{", { authorization: `Bearer ${product.token}` });
      expect(malformed.status).toBe(400);
      expect(await malformed.json()).toMatchObject({ error: expect.stringMatching(/json|unexpected|property name/i) });
      expect(await product.api(`${path}/artifacts`)).toEqual(before);

      const published = await product.api(publishPath, payload, "POST", 201);
      expect(await product.api(`${path}/artifacts`)).toContainEqual(expect.objectContaining({ id: published.artifact.id }));
    } finally {
      if (projectId) await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE").catch(() => {});
      await rm(root, { recursive: true, force: true });
    }
  });

  test("CLIENT-GAP-32 rejecting an invalid quota update preserves quota and memory settings", async ({ installedState }) => {
    const { product } = installedState;
    const before = await product.api("/api/quota-settings") as Record<string, unknown>;
    const memoryBefore = await product.api("/api/memory/settings", undefined, "GET", 200);
    expect(memoryBefore).toMatchObject({ enabled: expect.any(Boolean), backend: expect.any(String) });
    try {
      const bad = await fetch(`${product.desktop}/api/quota-settings`, {
        method: "PUT",
        headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
        body: "{broken-json",
        signal: AbortSignal.timeout(10_000),
      });
      expect(bad.status).toBe(400);
      const after = await product.api("/api/quota-settings") as Record<string, unknown>;
      expect(after).toEqual(before);
      expect(await product.api("/api/memory/settings", undefined, "GET", 200)).toMatchObject({
        enabled: memoryBefore.enabled, backend: memoryBefore.backend,
      });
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

  test("memory graph lookup for an unknown session returns a scoped 404", async ({ installedState }) => {
    const { product } = installedState;
    const refusal = await product.api(`/api/memory/subgraph?session_id=${randomUUID()}`, undefined, "GET", 404);
    expect(refusal).toEqual({ error: "Session not found" });
  });
});
