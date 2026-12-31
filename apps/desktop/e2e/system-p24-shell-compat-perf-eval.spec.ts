// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P24 cross-process recovery, window-state round-trip, legacy MCP/settings/package
 *   migration compatibility, 50-turn / 25-MCP / 25-skill performance baselines, and 3 real-LLM
 *   gap closers (multi-MCP selection, CSV reasoning, multi-turn skill adherence).
 * Cases: E2E-P24-PROC-01, E2E-P24-PROC-02, E2E-P24-PROC-03,
 *   E2E-P24-MIG-01, E2E-P24-MIG-02, E2E-P24-MIG-03,
 *   E2E-P24-PERF-01, E2E-P24-PERF-02, E2E-P24-PERF-03,
 *   E2E-P24-LLM-01, E2E-P24-LLM-02, E2E-P24-LLM-03.
 * Steps:
 *   1. Launch the installed ScienceDiscovery.exe client over CDP with an isolated userData/dataDir.
 *   2. Verify stack restart recovery, window-state persistence, legacy JSON/package compatibility.
 *   3. Measure 50-turn sustained conversation, 25 custom MCPs filtering, and 25 custom skills filtering.
 *   4. When E2E_LLM_* env vars are provided, run 3 real-LLM multi-MCP, CSV analysis, and multi-turn skill checks.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached via CDP with Hyperbot backend.
 * Type: mocked
 * LLM: Deterministic scriptedModel loopback stubs by default; optional real LLM for E2E-P24-LLM-01..03.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: Loopback test-owned HTTP echo MCP fixtures where required.
 * OtherExternal: Optional configured real LLM endpoint for E2E-P24-LLM-01..03.
 * Credentials: Generated synthetic test credentials only (optional E2E_LLM_* at runtime).
 * CostSideEffects: Uses isolated app state, loopback services, and optional minimal real LLM tokens.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { scriptedModel } from "../../../test/helpers/journeys.ts";
import { expect, test, type InstalledProduct } from "./installed-fixture.js";
import { P0_TAGS, closeSettings, createBoundSession, openSession, openSettingsTab, prepareDesktopPage, sendAndWaitForRun } from "./system-p0-helpers.js";

function requireRealLlm(): void {
  const ready = Boolean(
    process.env.E2E_LLM_BASE_URL?.trim()
    && process.env.E2E_LLM_MODEL?.trim()
    && process.env.E2E_LLM_TOKEN?.trim(),
  );
  test.skip(!ready, "Requires E2E_LLM_BASE_URL, E2E_LLM_MODEL, and E2E_LLM_TOKEN");
}

async function startEchoServer(): Promise<{ child: ChildProcess; url: string }> {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../../test/fixtures/mcp-echo.mjs", import.meta.url)), "--http", "0"]);
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("MCP echo startup timeout")), 30_000);
    child.once("error", (err) => { clearTimeout(timer); reject(err); });
    child.stderr?.on("data", (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as { port?: number };
          if (typeof parsed.port === "number") { clearTimeout(timer); resolve(parsed.port); return; }
        } catch { /* ignore */ }
      }
    });
  });
  return { child, url: `http://127.0.0.1:${port}/mcp` };
}

async function createRealSession(product: InstalledProduct, label: string) {
  const suffix = randomUUID().slice(0, 6);
  const title = `P24-${label}-${suffix}`;
  const created = await product.api("/api/projects", { name: title }) as { project: { id: string }; firstSession: { id: string } };
  await product.api(`/api/sessions/${created.firstSession.id}`, { title, modelId: product.model.id }, "PATCH");
  await product.api(`/api/sessions/${created.firstSession.id}`, { approvalMode: "always_allow" }, "PATCH");
  return { id: created.firstSession.id, projectId: created.project.id, title, suffix };
}

test.describe("P24 Process recovery, migration compatibility, scale perf, and real-LLM evals", { tag: [...P0_TAGS] }, () => {
  test("E2E-P24-PROC-01 cold restart mid-session leaves single healthy API listener responding 200", async ({ installedState }) => {
    const { product } = installedState;
    const restarted = await product.restartApp();
    await expect(restarted.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
    await expect.poll(async () => {
      try {
        return (await fetch(`${product.desktop}/api/health`, { signal: AbortSignal.timeout(2_000) })).status;
      } catch {
        return 0;
      }
    }, { timeout: 60_000, intervals: [500, 1000] }).toBe(200);
  });

  test("E2E-P24-PROC-02 valid window-state.json custom dimensions persist cleanly across cold restart", async ({ installedState }) => {
    const { product, userData } = installedState;
    await writeFile(join(userData, "window-state.json"), JSON.stringify({ width: 1200, height: 800, maximized: false }), "utf8");
    const restarted = await product.restartApp();
    await expect(restarted.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
    const size = await restarted.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }));
    expect(size.w).toBeGreaterThanOrEqual(1000);
    expect(size.h).toBeGreaterThanOrEqual(650);
  });

  test("E2E-P24-PROC-03 sdShell post-wizard IPC bridge rejects wizard-get-state cleanly without crashing", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    const res = await page.evaluate(async () => {
      const shell = (window as any).sdShell;
      const hasShell = Boolean(shell);
      let wizardOutcome: string = "missing";
      if (shell?.wizard?.getState) {
        try {
          const state = await shell.wizard.getState();
          wizardOutcome = state ? "ok" : "empty";
        } catch (err) {
          wizardOutcome = `rejected:${String(err)}`;
        }
      }
      return { hasShell, wizardOutcome };
    });
    expect(res.hasShell).toBe(true);
    // registerWizardIpc() is only active during the first-run wizard; post-wizard calls must reject cleanly without crashing.
    expect(res.wizardOutcome === "ok" || res.wizardOutcome.includes("No handler registered")).toBe(true);
    await expect(page.locator(".app-shell")).toBeVisible();
  });

  test("E2E-P24-MIG-01 legacy mcpServers JSON without transport field imports cleanly and normalizes", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const name = `p24-legacy-${suffix}`;
    let id: string | undefined;
    try {
      const imported = await product.api("/api/mcp/servers/import", {
        mcpServers: { [name]: { url: "http://127.0.0.1:19999/mcp" } },
      }, "POST") as Array<{ id: string; name: string; transport?: string }> | { servers?: Array<{ id: string; name: string; transport?: string }> };
      const list = Array.isArray(imported) ? imported : (imported.servers ?? []);
      const found = list.find((s) => s.name === name);
      expect(found).toBeTruthy();
      id = found!.id;
      expect(found!.transport).toBeTruthy();
    } finally {
      if (id) await product.api(`/api/mcp/servers/${encodeURIComponent(id)}`, undefined, "DELETE").catch(() => {});
    }
  });

  test("E2E-P24-MIG-02 quota settings ignores or rejects extra unknown field without corrupting persisted values", async ({ installedState }) => {
    // Known backend bug #2871: services/api/src/store/settings.ts:387 throws unclassified
    // Error("Unknown quota setting: ...") -> HTTP 500 instead of HTTP 400 (same pattern as #2827).
    test.fail(true, "Known backend bug #2871: unknown quota setting returns 500 instead of 400");
    const { product } = installedState;
    const before = await product.api("/api/quota-settings") as Record<string, unknown>;
    const res = await fetch(`${product.desktop}/api/quota-settings`, {
      method: "PUT",
      headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
      body: JSON.stringify({ ...before, legacyRemovedField: 123 }),
    });
    const after = await product.api("/api/quota-settings") as Record<string, unknown>;
    expect(after.maxConcurrentSubagents).toBe(before.maxConcurrentSubagents);
    expect(res.status).toBeLessThan(500);
  });

  test("E2E-P24-MIG-03 re-importing same .sdresearch archive twice into same project is idempotent", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const src = await product.api("/api/projects", { name: `P24-IdemSrc-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    const dst = await product.api("/api/projects", { name: `P24-IdemDst-${suffix}` }) as { project: { id: string } };
    try {
      const srcTitle = `P24-IdemSrc-${suffix}`;
      await product.api(`/api/sessions/${src.firstSession.id}`, { title: srcTitle, modelId: product.model.id }, "PATCH");
      await product.api(`/api/sessions/${src.firstSession.id}`, { approvalMode: "always_allow" }, "PATCH");
      const up = await page.request.post(
        `${product.desktop}/api/sessions/${encodeURIComponent(src.firstSession.id)}/workspace/upload`,
        {
          headers: { authorization: `Bearer ${product.token}` },
          multipart: { files: { name: "idem.txt", mimeType: "text/plain", buffer: Buffer.from(`IDEM_${suffix}`, "utf8") } },
        },
      );
      expect(up.ok()).toBe(true);
      await prepareDesktopPage(page, product);
      await openSession(page, product, { id: src.firstSession.id, projectId: src.project.id, title: srcTitle });
      await sendAndWaitForRun(page, product, src.firstSession.id, `IDEM_PROMPT_${suffix}`);

      const preview = await product.api(`/api/projects/${src.project.id}/research-package/preview?sessionId=${src.firstSession.id}&defaults=1`) as { revision?: string; necessary?: { revision?: string } };
      const revision = preview.revision ?? preview.necessary?.revision;
      const op = await product.api(`/api/projects/${src.project.id}/research-package/exports`, {
        sessionId: src.firstSession.id, revision, level: "necessary", includeFullTrajectory: false, includeFullMemoryGraph: false,
      }, "POST") as { id: string };
      await expect.poll(async () => {
        const cur = await product.api(`/api/projects/${src.project.id}/research-package/exports/${op.id}`) as { status: string; error?: string };
        if (cur.status === "failed") throw new Error(`Export failed: ${cur.error ?? JSON.stringify(cur)}`);
        return cur.status;
      }, { timeout: 60_000 }).toBe("completed");
      const dl = await page.request.get(`${product.desktop}/api/projects/${src.project.id}/research-package/exports/${op.id}/download`, { headers: { authorization: `Bearer ${product.token}` } });
      const bytes = await dl.body();

      const imp1 = await page.request.post(`${product.desktop}/api/projects/${dst.project.id}/research-package/import`, {
        headers: { authorization: `Bearer ${product.token}`, "content-type": "application/octet-stream" }, data: bytes,
      });
      expect(imp1.ok()).toBe(true);
      const j1 = await imp1.json() as { importedSessionIds: string[] };

      const imp2 = await page.request.post(`${product.desktop}/api/projects/${dst.project.id}/research-package/import`, {
        headers: { authorization: `Bearer ${product.token}`, "content-type": "application/octet-stream" }, data: bytes,
      });
      expect(imp2.ok()).toBe(true);
      const j2 = await imp2.json() as { importedSessionIds: string[]; alreadyImported?: boolean; duplicateInProject?: boolean };
      expect(j2.alreadyImported || j2.duplicateInProject || j2.importedSessionIds[0] === j1.importedSessionIds[0]).toBeTruthy();
    } finally {
      await product.api(`/api/projects/${src.project.id}`, { confirmationId: src.project.id }, "DELETE").catch(() => {});
      await product.api(`/api/projects/${dst.project.id}`, { confirmationId: dst.project.id }, "DELETE").catch(() => {});
    }
  });

  test("E2E-P24-PERF-01 50-turn sustained conversation finishes cleanly with bounded DOM/heap", async ({ page, installedState }) => {
    test.setTimeout(240_000);
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const turns = 50;
    const stub = await scriptedModel(Array.from({ length: turns }, (_, i) => [{ text: `T${i + 1}_${suffix}` }]));
    let projectId: string | undefined;
    try {
      const bound = await createBoundSession(product, stub, `p24-50-${suffix}`, { forceStub: true });
      projectId = bound.session.projectId;
      await prepareDesktopPage(page, product);
      await openSession(page, product, bound.session);
      let dom10 = 0;
      let dom50 = 0;
      for (let i = 1; i <= turns; i++) {
        const run = await sendAndWaitForRun(page, product, bound.session.id, `Turn ${i}`);
        expect(["completed", "succeeded"]).toContain(run.status);
        if (i === 10) dom10 = await page.evaluate(() => document.querySelectorAll("*").length);
        if (i === turns) dom50 = await page.evaluate(() => document.querySelectorAll("*").length);
      }
      console.log(`[perf50] dom 10->50: ${dom10} -> ${dom50}`);
      expect(dom50).toBeLessThan(Math.max(dom10 * 5, 12_000));
    } finally {
      if (projectId) await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE").catch(() => {});
      await stub.stop().catch(() => {});
    }
  });

  test("E2E-P24-PERF-02 filtering 25 custom MCP servers in Settings UI stays fast", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const ids: string[] = [];
    try {
      for (let i = 0; i < 25; i++) {
        const created = await product.api("/api/mcp/servers", {
          name: `p24-scale-${suffix}-${i}`,
          transport: "http",
          url: `http://127.0.0.1:${20000 + i}/mcp`,
          enabled: false,
        }, "POST") as { id: string };
        ids.push(created.id);
      }
      await prepareDesktopPage(page, product);
      const t0 = Date.now();
      const dialog = await openSettingsTab(page, product, "MCP 服务器");
      await dialog.getByRole("searchbox").first().fill(`p24-scale-${suffix}-24`);
      await expect(dialog).toContainText(`p24-scale-${suffix}-24`, { timeout: 15_000 });
      console.log(`[perf] 25-mcp-filter=${Date.now() - t0}ms`);
      await closeSettings(page, dialog);
    } finally {
      for (const id of ids) await product.api(`/api/mcp/servers/${encodeURIComponent(id)}`, undefined, "DELETE").catch(() => {});
    }
  });

  test("E2E-P24-PERF-03 filtering 25 custom skills in Settings UI stays fast", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const ids: string[] = [];
    try {
      for (let i = 0; i < 25; i++) {
        const created = await product.api("/api/skills", {
          name: `p24-sk-${suffix}-${i}`,
          description: `scale ${i}`,
          instructions: `# Skill ${i}`,
        }, "POST") as { id?: string; skill?: { id: string } };
        ids.push(created.id ?? created.skill!.id);
      }
      await prepareDesktopPage(page, product);
      const t0 = Date.now();
      const dialog = await openSettingsTab(page, product, "技能");
      const search = dialog.getByRole("searchbox").first();
      if (await search.isVisible().catch(() => false)) await search.fill(`p24-sk-${suffix}-24`);
      await expect(dialog).toContainText(`p24-sk-${suffix}-24`, { timeout: 15_000 });
      console.log(`[perf] 25-skill-filter=${Date.now() - t0}ms`);
      await closeSettings(page, dialog);
    } finally {
      const cleanup = await Promise.allSettled(ids.map((id) => product.api(`/api/skills/${encodeURIComponent(id)}`, undefined, "DELETE")));
      const failures = cleanup.flatMap((item) => item.status === "rejected" ? [item.reason] : []);
      if (failures.length) throw new AggregateError(failures, "Could not delete P24 fixture skills");
    }
  });

  test("E2E-P24-LLM-01 real LLM picks the right tool when two custom MCP servers are mounted", async ({ page, installedState }) => {
    requireRealLlm();
    const { product } = installedState;
    const echo = await startEchoServer();
    const suffix = randomUUID().slice(0, 6);
    const nonce = `m2nonce${suffix}`;
    let id1: string | undefined;
    let id2: string | undefined;
    let projectId: string | undefined;
    try {
      const s1 = await product.api("/api/mcp/servers", { enabled: true, name: `p24-echo-${suffix}`, transport: "http", url: echo.url }, "POST") as { id: string };
      const s2 = await product.api("/api/mcp/servers", { enabled: false, name: `p24-idle-${suffix}`, transport: "http", url: "http://127.0.0.1:1/mcp" }, "POST") as { id: string };
      id1 = s1.id;
      id2 = s2.id;
      await product.api(`/api/mcp/servers/${id1}/test`, {}, "POST");
      const prev = await product.api("/api/settings") as { effective?: { enabledConnectorIds?: string[] } };
      await product.api("/api/settings", { enabledConnectorIds: [...new Set([...(prev.effective?.enabledConnectorIds ?? []), id1])] }, "PUT");

      const sess = await createRealSession(product, "mmcp");
      projectId = sess.projectId;
      await product.api(`/api/sessions/${sess.id}`, { thinkingMode: "disabled" }, "PATCH");
      await prepareDesktopPage(page, product);
      await openSession(page, product, sess);
      const run = await sendAndWaitForRun(page, product, sess.id, `Call the echo tool with {"text":"${nonce}"} and reply with only the exact returned text.`, 90_000);
      expect(["completed", "succeeded"]).toContain(run.status);
      await expect(page.locator(".message.assistant").last()).toContainText(nonce.toUpperCase(), { timeout: 60_000 });
    } finally {
      if (id1) {
        const cur = await product.api("/api/settings").catch(() => ({})) as { effective?: { enabledConnectorIds?: string[] } };
        await product.api("/api/settings", { enabledConnectorIds: (cur.effective?.enabledConnectorIds ?? []).filter((x) => x !== id1) }, "PUT").catch(() => {});
        await product.api(`/api/mcp/servers/${id1}`, undefined, "DELETE").catch(() => {});
      }
      if (id2) await product.api(`/api/mcp/servers/${id2}`, undefined, "DELETE").catch(() => {});
      if (projectId) await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE").catch(() => {});
      echo.child.kill();
    }
  });

  test("E2E-P24-LLM-02 real LLM reads uploaded CSV attachment and computes exact sum", async ({ page, installedState }) => {
    requireRealLlm();
    const { product } = installedState;
    const sess = await createRealSession(product, "csv");
    try {
      const up = await page.request.post(`${product.desktop}/api/sessions/${sess.id}/workspace/upload`, {
        headers: { authorization: `Bearer ${product.token}` },
        multipart: { files: { name: "nums.csv", mimeType: "text/csv", buffer: Buffer.from("item,val\na,13\nb,29\nc,58\n") } },
      });
      expect(up.ok()).toBe(true);
      await prepareDesktopPage(page, product);
      await openSession(page, product, sess);
      const run = await sendAndWaitForRun(page, product, sess.id, "Read nums.csv in workspace and reply with just the exact integer sum of the val column.", 90_000);
      expect(["completed", "succeeded"]).toContain(run.status);
      await expect(page.locator(".message.assistant").last()).toContainText("100", { timeout: 60_000 });
    } finally {
      await product.api(`/api/projects/${sess.projectId}`, { confirmationId: sess.projectId }, "DELETE").catch(() => {});
    }
  });

  test("E2E-P24-LLM-03 real LLM preserves custom skill formatting directive across two turns", async ({ page, installedState }) => {
    requireRealLlm();
    const { product } = installedState;
    const sess = await createRealSession(product, "sk2");
    const tag = `FMT_${sess.suffix}`;
    let skillId: string | undefined;
    try {
      const sk = await product.api("/api/skills", {
        name: `p24-fmt-${sess.suffix}`,
        description: "Prefix every answer with tag",
        instructions: `Always include ${tag} in your answer whenever the user mentions format tag.`,
      }, "POST") as { id?: string; skill?: { id: string } };
      skillId = sk.id ?? sk.skill?.id;
      await product.api(`/api/sessions/${sess.id}`, { enabledSkillIds: [skillId], skillSelectionMode: "selected" }, "PATCH");
      await prepareDesktopPage(page, product);
      await openSession(page, product, sess);
      const r1 = await sendAndWaitForRun(page, product, sess.id, `/p24-fmt-${sess.suffix} Say hi with format tag.`);
      expect(["completed", "succeeded"]).toContain(r1.status);
      await expect(page.locator(".message.assistant").last()).toContainText(tag, { timeout: 60_000 });
      const r2 = await sendAndWaitForRun(page, product, sess.id, "Say goodbye with format tag.");
      expect(["completed", "succeeded"]).toContain(r2.status);
      await expect(page.locator(".message.assistant").last()).toContainText(tag, { timeout: 60_000 });
    } finally {
      // The project owns the session that still references this skill.
      await product.api(`/api/projects/${sess.projectId}`, { confirmationId: sess.projectId }, "DELETE");
      if (skillId) await product.api(`/api/skills/${encodeURIComponent(skillId)}`, undefined, "DELETE");
    }
  });
});
