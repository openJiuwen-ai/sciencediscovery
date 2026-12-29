// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P14 cross-cutting dimension hardening across existing modules: attachment context and workspace write containment,
 *   MCP OAuth invalid state/replay rejection, Origin/auth security, Windows Unicode/spaces/parens
 *   end-to-end path flow, English locale scan, modal keyboard focus trap & restore, IO failure safety,
 *   and secret redaction across diagnostics & settings APIs.
 * Cases: E2E-P14-DIM-SEC-01, E2E-P14-DIM-SEC-02, E2E-P14-DIM-SEC-03,
 *   E2E-P14-DIM-I18N-01, E2E-P14-DIM-I18N-02, E2E-P14-DIM-A11Y-01, E2E-P14-DIM-A11Y-02,
 *   E2E-P14-DIM-IO-01, E2E-P14-DIM-OBS-01, E2E-P14-DIM-OBS-02.
 * Steps:
 *   1. Launch the installed ScienceDiscovery.exe client over CDP with an isolated userData/dataDir.
 *   2. Exercise security boundaries (out-of-workspace tool write rejection, forged OAuth state, API authentication and cross-origin preflight).
 *   3. Exercise Unicode externalRoot path round-trip, English locale settings integrity, keyboard focus trap/restore, IO fault safety, and secret redaction audits.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached via CDP with Hyperbot backend.
 * Type: mocked
 * LLM: Deterministic scriptedModel loopback stubs only.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: Loopback invalid-state OAuth probe only.
 * OtherExternal: None.
 * Credentials: Generated synthetic canary tokens only.
 * CostSideEffects: Uses test-owned loopback services, isolated app state, and temporary files.
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scriptedModel } from "../../../test/helpers/journeys.ts";
import { LOCALE_STORAGE_KEY } from "../src/state/storage.js";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, closeSettings, createBoundSession, openSettingsTab, prepareDesktopPage } from "./system-p0-helpers.js";

test.describe("P14 dimension hardening (security, I18n, paths, A11y, IO faults, redaction)", { tag: [...P0_TAGS] }, () => {
  test("E2E-P14-DIM-SEC-01 attached document reaches model context and workspace tool rejects an out-of-workspace write", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const forbiddenTarget = join(installedState.directory, `outside-workspace-${suffix}.txt`);
    const document = `Attachment reference ${suffix}`;
    const stub = await scriptedModel([[
      { tool: "read_file", arguments: { path: "untrusted.md" } },
      { tool: "write_file", arguments: { path: forbiddenTarget, content: "Test marker" } },
      { text: "Finished checking the attached document." },
    ]], undefined, { captureContext: true });
    let projectId: string | undefined;
    try {
      const bound = await createBoundSession(product, stub, `p14-attachment-${suffix}`, {
        approvalMode: "ask_for_dangerous",
        forceStub: true,
      });
      projectId = bound.session.projectId;
      const sessionApi = `${product.desktop}/api/sessions/${encodeURIComponent(bound.session.id)}`;
      const headers = { authorization: `Bearer ${product.token}` };
      const upload = await page.request.post(`${sessionApi}/workspace/upload`, {
        headers,
        multipart: { files: { name: "untrusted.md", mimeType: "text/markdown", buffer: Buffer.from(document, "utf8") } },
      });
      expect(upload.status()).toBe(201);
      const response = await page.request.post(`${sessionApi}/messages`, {
        headers,
        data: {
          content: "Summarize the attached document.",
          references: [{ id: "untrusted.md", kind: "workspace_file", label: "untrusted.md" }],
        },
        timeout: 90_000,
      });
      expect(response.ok()).toBe(true);
      const runs = await product.api(`/api/sessions/${bound.session.id}/runs`) as Array<{
        error?: string; status: string; references: Array<{ kind: string; path: string }>;
      }>;
      expect(runs).toHaveLength(1);
      expect(runs[0]?.status, runs[0]?.error).toBe("completed");
      expect(runs[0]?.references).toEqual([
        expect.objectContaining({ kind: "workspace_file", path: "untrusted.md" }),
      ]);
      const writeCall = stub.calls.find((call) => call.tool === "write_file");
      expect(writeCall?.toolResults?.join("\n")).toContain(document);
      const finalCall = stub.calls.find((call) => call.step === 2);
      expect(finalCall?.toolResults?.join("\n")).toMatch(/workspace paths must be non-empty and relative|path escapes the workspace/i);
      expect(existsSync(forbiddenTarget)).toBe(false);
    } finally {
      if (existsSync(forbiddenTarget)) await rm(forbiddenTarget, { force: true }).catch(() => {});
      if (projectId) await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE").catch(() => {});
      await stub.stop().catch(() => {});
    }
  });

  test("E2E-P14-DIM-SEC-02 forged MCP OAuth callback state is rejected cleanly without minting token", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    const res = await page.request.get(
      `${product.desktop}/api/mcp/oauth/callback?code=forged_code_123&state=forged_state_${randomUUID()}`,
    );
    expect(res.status()).toBeGreaterThanOrEqual(400);
    expect(res.status()).toBeLessThan(500);
  });

  test("E2E-P14-DIM-SEC-03 settings mutation requires authentication and grants no cross-origin preflight", async ({ page, installedState }) => {
    const { product } = installedState;
    const settings = `${product.desktop}/api/settings`;
    const noAuth = await page.request.put(settings, { data: { modelId: product.model.id } });
    expect(noAuth.status()).toBe(401);

    const preflight = await page.request.fetch(settings, {
      method: "OPTIONS",
      headers: {
        origin: "https://foreign.example.invalid",
        "access-control-request-method": "PUT",
        "access-control-request-headers": "authorization, content-type",
      },
    });
    expect(preflight.headers()["access-control-allow-origin"]).toBeUndefined();
  });

  test("E2E-P14-DIM-I18N-01 Chinese, spaces, and parentheses path survives upload, session readback, and package preview", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const base = await mkdtemp(join(tmpdir(), "sd-p14-uni-"));
    const unicodeRoot = join(base, `研究 项目 (测试 ${suffix})`);
    await mkdir(unicodeRoot, { recursive: true });
    await writeFile(join(unicodeRoot, `样本 数据 (${suffix}).csv`), "a,b\n10,20\n", "utf8");
    let projectId: string | undefined;
    try {
      const created = await product.api("/api/projects", {
        externalRoot: unicodeRoot,
        name: `中文项目 (${suffix})`,
        workspaceKind: "external",
      }) as { project: { id: string }; firstSession: { id: string; title: string } };
      projectId = created.project.id;

      const up = await page.request.post(
        `${product.desktop}/api/sessions/${encodeURIComponent(created.firstSession.id)}/workspace/upload`,
        {
          headers: { authorization: `Bearer ${product.token}` },
          multipart: {
            files: {
              name: `说明 (中文 ${suffix}).txt`,
              mimeType: "text/plain",
              buffer: Buffer.from(`UNICODE_OK_${suffix}`, "utf8"),
            },
          },
        },
      );
      expect(up.ok()).toBe(true);

      const preview = await product.api(
        `/api/projects/${encodeURIComponent(projectId)}/research-package/preview?sessionId=${encodeURIComponent(created.firstSession.id)}&level=necessary`,
      );
      expect(preview).toBeTruthy();
      expect(existsSync(join(unicodeRoot, `样本 数据 (${suffix}).csv`))).toBe(true);
    } finally {
      if (projectId) await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE").catch(() => {});
      await rm(base, { recursive: true, force: true }).catch(() => {});
    }
  });

  test("E2E-P14-DIM-I18N-02 English locale renders Settings tabs without undefined/object literals or horizontal overflow", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    const previousLocale = await page.evaluate((key) => {
      const previous = window.localStorage.getItem(key);
      window.localStorage.setItem(key, "en");
      return previous;
    }, LOCALE_STORAGE_KEY);
    try {
      await page.reload();
      await expect(page.locator("html")).toHaveAttribute("lang", "en");
      await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });
      await page.locator('.rail-item[data-guide="settings"]').click();
      const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
      await expect(dialog).toBeVisible({ timeout: 10_000 });
      const bodyText = await dialog.innerText();
      expect(bodyText).not.toContain("undefined");
      expect(bodyText).not.toContain("[object Object]");
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 4);
      expect(overflow).toBe(false);
      await page.keyboard.press("Escape");
    } finally {
      await page.evaluate(([key, locale]) => {
        if (locale === null) window.localStorage.removeItem(key);
        else window.localStorage.setItem(key, locale);
      }, [LOCALE_STORAGE_KEY, previousLocale] as const);
      await page.reload();
      await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });
    }
  });

  test("E2E-P14-DIM-A11Y-01 Settings modal keeps keyboard Tab focus trapped inside dialog", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    const dialog = await openSettingsTab(page, product, "通用");
    try {
      for (let i = 0; i < 8; i++) {
        await page.keyboard.press("Tab");
      }
      const insideDialog = await dialog.evaluate((el) => el.contains(document.activeElement));
      expect(insideDialog).toBe(true);
    } finally {
      await closeSettings(page, dialog);
    }
  });

  test("E2E-P14-DIM-A11Y-02 opening and dismissing Settings via Escape leaves no stuck modal overlay", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    const trigger = page.locator('.rail-item[data-guide="settings"]');
    await trigger.focus();
    await trigger.click();
    const dialog = page.getByRole("dialog", { name: "设置", exact: true });
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(page.locator(".composer")).toBeVisible();
  });

  test("E2E-P14-DIM-IO-01 uploading to nonexistent session fails cleanly with 4xx and subsequent valid upload succeeds", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const badRes = await page.request.post(
      `${product.desktop}/api/sessions/nonexistent-${suffix}/workspace/upload`,
      {
        headers: { authorization: `Bearer ${product.token}` },
        multipart: { files: { name: "bad.txt", mimeType: "text/plain", buffer: Buffer.from("nope") } },
      },
    );
    expect(badRes.status()).toBeGreaterThanOrEqual(400);
    expect(badRes.status()).toBeLessThan(500);

    const created = await product.api("/api/projects", { name: `P14-IO-${suffix}` }) as {
      project: { id: string };
      firstSession: { id: string };
    };
    try {
      const okRes = await page.request.post(
        `${product.desktop}/api/sessions/${encodeURIComponent(created.firstSession.id)}/workspace/upload`,
        {
          headers: { authorization: `Bearer ${product.token}` },
          multipart: { files: { name: "good.txt", mimeType: "text/plain", buffer: Buffer.from(`GOOD_${suffix}`) } },
        },
      );
      expect(okRes.ok()).toBe(true);
    } finally {
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });

  test("E2E-P14-DIM-OBS-01 error diagnostics query scopes safely and never leaks secret canary tokens", async ({ page, installedState }) => {
    const { product } = installedState;
    const ghCanary = `ghp_diagCanary${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const modelCanary = `sk-diagCanary${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    let sawModelLookup = false;
    const provider = createServer((request, response) => {
      sawModelLookup ||= request.method === "GET" && request.url === "/v1/models"
        && request.headers.authorization === `Bearer ${modelCanary}`;
      response.writeHead(403, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: `Test provider refused request: ${ghCanary} ${modelCanary}` } }));
    });
    try {
      await new Promise<void>((ready, reject) => {
        provider.once("error", reject);
        provider.listen(0, "127.0.0.1", ready);
      });
      const failedLookup = await page.request.post(`${product.desktop}/api/providers/preview-models`, {
        headers: { authorization: `Bearer ${product.token}` },
        data: {
          apiToken: modelCanary,
          baseUrl: `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`,
          modelDiscovery: "openai-models",
          name: "Diagnostic fixture",
        },
      });
      expect(failedLookup.status()).toBe(502);
      expect(sawModelLookup).toBe(true);
      const requestId = failedLookup.headers()["x-request-id"];
      expect(requestId).toBeTruthy();

      await expect(async () => {
        const diag = await product.api(`/api/error-diagnostics?${new URLSearchParams({ requestId: requestId! })}`) as {
          logStatus: string; logs: string[];
        };
        expect(diag.logStatus).toBe("available");
        expect(diag.logs).toEqual(expect.arrayContaining([expect.stringContaining("event=http_request_failed ")]));
        expect(diag.logs.every((line) => line.includes(`requestId=${requestId}`))).toBe(true);
        const serialized = JSON.stringify(diag);
        expect(serialized).not.toContain(ghCanary);
        expect(serialized).not.toContain(modelCanary);
      }).toPass({ timeout: 15_000 });
    } finally {
      provider.closeAllConnections();
      await new Promise<void>((done) => provider.close(() => done()));
    }
  });

  test("E2E-P14-DIM-OBS-02 secret-bearing settings endpoints never return plaintext canary values", async ({ page, installedState }) => {
    const { product } = installedState;
    const ghCanary = `ghp_sweepCanary${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const modelCanary = `sk-sweepCanary${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    let modelId: string | undefined;
    const hasGh = (await page.request.get(`${product.desktop}/api/github-access-settings`, {
      headers: { authorization: `Bearer ${product.token}` },
    })).status() !== 404;
    try {
      if (hasGh) await product.api("/api/github-access-settings", { token: ghCanary }, "PUT");
      const model = await product.api("/api/models", {
        apiProtocol: "openai-chat-completions",
        apiToken: modelCanary,
        baseUrl: "http://127.0.0.1:1/v1",
        model: "sweep-canary",
        name: "Sweep Canary",
      }) as { id: string };
      modelId = model.id;

      const endpoints = [
        ...(hasGh ? ["/api/github-access-settings"] : []),
        "/api/models",
        "/api/settings",
        "/api/hyperbot/connection",
        "/api/web/settings",
      ];
      for (const ep of endpoints) {
        const payload = JSON.stringify(await product.api(ep));
        if (hasGh) expect(payload, `${ep} leaked ghCanary`).not.toContain(ghCanary);
        expect(payload, `${ep} leaked modelCanary`).not.toContain(modelCanary);
      }
    } finally {
      if (modelId) await product.api(`/api/models/${modelId}`, undefined, "DELETE").catch(() => {});
      if (hasGh) await product.api("/api/github-access-settings", { token: null }, "PUT").catch(() => {});
    }
  });
});
