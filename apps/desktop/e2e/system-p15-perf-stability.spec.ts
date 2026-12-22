// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P15 Dimension 11 performance and resource stability baselines on installed client:
 *   first-greeting latency SLA, 20-turn sustained conversation DOM/heap stability, and large CSV
 *   upload/preview responsiveness.
 * Cases: E2E-P15-PERF-01, E2E-P15-PERF-02, E2E-P15-PERF-03.
 * Steps:
 *   1. Launch the installed ScienceDiscovery.exe client over CDP with an isolated userData/dataDir.
 *   2. Measure first-greeting turnaround time and verify bounded SLA.
 *   3. Execute 20 consecutive turns and verify DOM/heap growth remains bounded with zero hang/crash.
 *   4. Upload and open a ~2 MB valid CSV (25,000 rows) and verify UI stays responsive.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached via CDP with Hyperbot backend.
 * Type: mocked
 * LLM: Deterministic scriptedModel loopback stub only.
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

test.describe("P15 Dimension 11 performance and stability baselines", { tag: [...P0_TAGS] }, () => {
  test("E2E-P15-PERF-01 first greeting completes within generous SLA baseline", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const stub = await scriptedModel([[{ text: `FAST_GREET_${suffix}` }]]);
    let projectId: string | undefined;
    try {
      const bound = await createBoundSession(product, stub, `p15-sla-${suffix}`, { forceStub: true });
      projectId = bound.session.projectId;
      await prepareDesktopPage(page, product);
      await openSession(page, product, bound.session);

      const started = Date.now();
      const run = await sendAndWaitForRun(page, product, bound.session.id, "你好");
      const elapsedMs = Date.now() - started;
      expect(["completed", "succeeded"]).toContain(run.status);
      await expect(page.locator(".message.assistant").last()).toContainText(`FAST_GREET_${suffix}`, { timeout: 15_000 });
      console.log(`[perf] first-greeting=${elapsedMs}ms`);
      expect(elapsedMs).toBeLessThan(30_000);
    } finally {
      if (projectId) await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE").catch(() => {});
      await stub.stop().catch(() => {});
    }
  });

  test("E2E-P15-PERF-02 20-turn sustained conversation maintains bounded DOM and JS heap", async ({ page, installedState }) => {
    test.setTimeout(180_000);
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const turns = 20;
    const script = Array.from({ length: turns }, (_, i) => [{ text: `TURN_OK_${i + 1}_${suffix}` }]);
    const stub = await scriptedModel(script);
    let projectId: string | undefined;
    try {
      const bound = await createBoundSession(product, stub, `p15-mem-${suffix}`, { forceStub: true });
      projectId = bound.session.projectId;
      await prepareDesktopPage(page, product);
      await openSession(page, product, bound.session);

      let heapEarly = 0;
      let heapLate = 0;
      let domEarly = 0;
      let domLate = 0;

      for (let i = 1; i <= turns; i++) {
        const run = await sendAndWaitForRun(page, product, bound.session.id, `Turn ${i} ping`);
        expect(["completed", "succeeded"]).toContain(run.status);
        if (i === 5) {
          const sample = await page.evaluate(() => ({
            dom: document.querySelectorAll("*").length,
            heap: (performance as any).memory?.usedJSHeapSize ?? 0,
          }));
          heapEarly = sample.heap;
          domEarly = sample.dom;
        }
        if (i === turns) {
          const sample = await page.evaluate(() => ({
            dom: document.querySelectorAll("*").length,
            heap: (performance as any).memory?.usedJSHeapSize ?? 0,
          }));
          heapLate = sample.heap;
          domLate = sample.dom;
        }
      }

      console.log(`[perf] dom 5->20: ${domEarly} -> ${domLate}, heap 5->20: ${heapEarly} -> ${heapLate}`);
      expect(domLate).toBeLessThan(Math.max(domEarly * 4, 8_000));
      if (heapEarly > 0 && heapLate > 0) {
        expect(heapLate).toBeLessThan(Math.max(heapEarly * 3, 250 * 1024 * 1024));
      }
      await expect(page.locator(".message.assistant").last()).toContainText(`TURN_OK_${turns}_${suffix}`);
    } finally {
      if (projectId) await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE").catch(() => {});
      await stub.stop().catch(() => {});
    }
  });

  test("E2E-P15-PERF-03 large ~2MB CSV upload and workspace preview stay responsive without crash", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P15-Large-${suffix}` }) as {
      project: { id: string };
      firstSession: { id: string; title: string };
    };
    const title = `P15-Large-${suffix}`;
    let crashed = false;
    const onCrash = () => { crashed = true; };
    page.on("crash", onCrash);
    try {
      await product.api(`/api/sessions/${created.firstSession.id}`, { title, modelId: product.model.id }, "PATCH");
      await product.api(`/api/sessions/${created.firstSession.id}`, { approvalMode: "always_allow" }, "PATCH");

      const lines = ["id,group,metric_a,metric_b,annotation"];
      for (let i = 0; i < 25_000; i++) {
        lines.push(`${i},grp_${i % 10},${(i * 1.23).toFixed(2)},${(i * 0.45).toFixed(2)},sample_payload_row_${i}_marker_${suffix}`);
      }
      const csvBuffer = Buffer.from(lines.join("\n"), "utf8");
      expect(csvBuffer.byteLength).toBeGreaterThan(1_000_000);

      const started = Date.now();
      const up = await page.request.post(
        `${product.desktop}/api/sessions/${encodeURIComponent(created.firstSession.id)}/workspace/upload`,
        {
          headers: { authorization: `Bearer ${product.token}` },
          multipart: { files: { name: "large_dataset.csv", mimeType: "text/csv", buffer: csvBuffer } },
        },
      );
      expect(up.ok()).toBe(true);
      console.log(`[perf] large-csv-upload (${csvBuffer.byteLength}B)=${Date.now() - started}ms`);

      await prepareDesktopPage(page, product);
      await openSession(page, product, { id: created.firstSession.id, projectId: created.project.id, title });
      await sendAndWaitForRun(page, product, created.firstSession.id, "Acknowledge dataset.");

      const wsTab = page.getByRole("tab", { name: "工作区", exact: true }).first();
      if (!(await wsTab.isVisible().catch(() => false))) {
        await page.getByRole("button", { name: /工作区面板/ }).first().click();
      }
      await expect(wsTab).toBeVisible({ timeout: 15_000 });
      const panel = page.locator("aside").filter({ has: wsTab }).first();
      await wsTab.click();
      await panel.getByRole("button", { name: /large_dataset\.csv/ }).first().click();
      await expect(panel).toContainText("grp_0", { timeout: 20_000 });
      expect(crashed).toBe(false);
    } finally {
      page.off("crash", onCrash);
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });
});
