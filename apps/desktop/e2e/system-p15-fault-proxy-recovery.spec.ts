// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P15 Dimension 12 process robustness and deep proxy fault injection: loopback HTTP proxy
 *   returning 407 Proxy Authentication Required, dropped/slow proxy socket timeout, and mid-stream
 *   restart recovery leaving history intact and next turn operable.
 * Cases: E2E-P15-FAULT-01, E2E-P15-FAULT-02, E2E-P15-FAULT-03.
 * Steps:
 *   1. Launch the installed ScienceDiscovery.exe client over CDP with an isolated userData/dataDir.
 *   2. Test /api/proxy/test against a loopback proxy returning 407 and verify redacted diagnostic message without hanging.
 *   3. Test /api/proxy/test against a loopback proxy that resets connections immediately and verify clean failure.
 *   4. Hold a streaming run mid-flight, restart the installed app, verify history stays readable and next turn completes.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached via CDP with Hyperbot backend.
 * Type: mocked
 * LLM: Deterministic local fixture only.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: Loopback test-owned proxy servers only.
 * Credentials: Generated synthetic proxy credentials only.
 * CostSideEffects: Uses test-owned loopback services, isolated app state, and temporary files.
 */
import { randomUUID } from "node:crypto";
import { createServer as createNetServer } from "node:net";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, openSession, prepareDesktopPage, sendAndWaitForRun } from "./system-p0-helpers.js";

test.describe("P15 Dimension 12 proxy fault injection and mid-stream restart recovery", { tag: [...P0_TAGS] }, () => {
  test("E2E-P15-FAULT-01 loopback proxy returning 407 surfaces auth failure cleanly without leaking credentials", async ({ page, installedState }) => {
    const { product } = installedState;
    const proxySecret = `proxyPass_${randomUUID().slice(0, 8)}`;
    const proxy = createNetServer((socket) => {
      socket.once("data", () => {
        socket.write("HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"test\"\r\nContent-Length: 0\r\n\r\n");
        socket.end();
      });
    });
    await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
    const port = (proxy.address() as { port: number }).port;

    try {
      await prepareDesktopPage(page, product);
      const res = await product.api("/api/proxy/test", {
        mode: "url",
        url: `http://testuser:${proxySecret}@127.0.0.1:${port}`,
      }, "POST") as { ok: boolean; status?: number; message?: string };

      expect(res.ok).toBe(false);
      expect(JSON.stringify(res)).not.toContain(proxySecret);
      expect(res.message ?? "").toBeTruthy();
      await expect(page.locator(".app-shell")).toBeVisible();
    } finally {
      await new Promise<void>((done) => proxy.close(() => done()));
    }
  });

  test("E2E-P15-FAULT-02 loopback proxy resetting TCP connection fails boundedly without crashing backend", async ({ page, installedState }) => {
    const { product } = installedState;
    const proxy = createNetServer((socket) => {
      socket.once("data", () => socket.destroy());
    });
    await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
    const port = (proxy.address() as { port: number }).port;

    try {
      await prepareDesktopPage(page, product);
      const started = Date.now();
      const res = await product.api("/api/proxy/test", {
        mode: "url",
        url: `http://127.0.0.1:${port}`,
      }, "POST") as { ok: boolean; message?: string };
      expect(res.ok).toBe(false);
      expect(Date.now() - started).toBeLessThan(15_000);
      expect((await fetch(`${product.desktop}/api/health`)).ok).toBe(true);
    } finally {
      await new Promise<void>((done) => proxy.close(() => done()));
    }
  });

  test("E2E-P15-FAULT-03 restarting installed client mid-stream keeps prior history readable and next turn succeeds", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P15-Crash-${suffix}` }) as {
      project: { id: string };
      firstSession: { id: string };
    };
    const title = `P15-Crash-${suffix}`;
    const sessionId = created.firstSession.id;

    try {
      await product.api(`/api/sessions/${sessionId}`, { title, modelId: product.model.id }, "PATCH");
      await product.api(`/api/sessions/${sessionId}`, { approvalMode: "always_allow" }, "PATCH");
      await prepareDesktopPage(page, product);
      await openSession(page, product, { id: sessionId, projectId: created.project.id, title });

      const r1 = await sendAndWaitForRun(page, product, sessionId, `Baseline ${suffix}`);
      expect(["completed", "succeeded"]).toContain(r1.status);

      // Hold a second streaming run mid-flight and cold-restart the entire desktop app
      product.protocol.hold = true;
      await page.locator("textarea").first().fill(`Interrupted ${suffix}`);
      await page.getByRole("button", { name: "发送" }).first().click();
      await page.waitForTimeout(1_000);

      const restarted = await product.restartApp();
      product.protocol.release();
      await expect.poll(async () => {
        try {
          const res = await fetch(`${product.desktop}/api/health`, { signal: AbortSignal.timeout(2_000) });
          return res.ok;
        } catch {
          return false;
        }
      }, { timeout: 60_000, intervals: [500, 1000] }).toBe(true);
      await prepareDesktopPage(restarted, product);
      await openSession(restarted, product, { id: sessionId, projectId: created.project.id, title });

      const history = await product.api(`/api/sessions/${sessionId}`) as { messages: Array<{ content?: string }> };
      expect(JSON.stringify(history.messages)).toContain(`Baseline ${suffix}`);

      const r3 = await sendAndWaitForRun(restarted, product, sessionId, `Recover ${suffix}`);
      expect(["completed", "succeeded"]).toContain(r3.status);
    } finally {
      product.protocol.release();
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });
});
