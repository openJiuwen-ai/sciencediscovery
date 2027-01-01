// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P14 native export stream/history IPC contracts, Electron shell preload security &
 *   update-card/channel guards, environment mirror source constraints, skill file editor persistence,
 *   and complex Markdown (KaTeX/code/wide table) layout safety.
 * Cases: E2E-P14-EXP-01, E2E-P14-EXP-02, E2E-P14-EXP-03, E2E-P14-EXP-04,
 *   E2E-P14-SHELL-01, E2E-P14-SHELL-02, E2E-P14-SHELL-03, E2E-P14-SHELL-04,
 *   E2E-P14-ENV-01, E2E-P14-ENV-02, E2E-P14-UPD-01, E2E-P14-UPD-02,
 *   E2E-P14-SKILL-01, E2E-P14-MD-01.
 * Steps:
 *   1. Launch the installed ScienceDiscovery.exe client over CDP with an isolated userData/dataDir.
 *   2. Validate exportHistory/exportFile IPC contracts, preload isolation, update channel persistence, and cold restart cleanup.
 *   3. Exercise environment mirror source settings, skill file edits, and complex Markdown/table preview rendering.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached via CDP with Hyperbot backend.
 * Type: mocked
 * LLM: Deterministic local fixture only.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: None.
 * Credentials: Generated synthetic test credentials only.
 * CostSideEffects: Uses test-owned loopback services, isolated app state, and temporary files.
 */
import { randomUUID } from "node:crypto";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, closeSettings, openSession, openSettingsTab, prepareDesktopPage, sendAndWaitForRun } from "./system-p0-helpers.js";

test.describe("P14 native export, Electron shell security, environment mirrors, and Markdown/skill editing", { tag: [...P0_TAGS] }, () => {
  test("E2E-P14-EXP-01 exportHistory.list returns well-formed array inside installed shell", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    const res = await page.evaluate(async () => {
      const eh = (window as any).sdShell?.exportHistory;
      if (!eh?.list) return { available: false, rows: [] };
      const rows = await eh.list();
      return { available: true, isArray: Array.isArray(rows), rows };
    });
    expect(res.available).toBe(true);
    expect(res.isArray).toBe(true);
  });

  test("E2E-P14-EXP-02 exportHistory.reveal handles missing/invalid token safely without crashing", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    const res = await page.evaluate(async () => {
      const eh = (window as any).sdShell?.exportHistory;
      return await eh.reveal("nonexistent-export-token-p14");
    });
    expect(res).toBeTruthy();
    expect(res.ok === false || res.missing === true).toBe(true);
    await expect(page.locator(".app-shell")).toBeVisible();
  });

  test("E2E-P14-EXP-03 exportHistory.forget ignores unknown id cleanly without corrupting list", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    const res = await page.evaluate(async () => {
      const eh = (window as any).sdShell?.exportHistory;
      const before = await eh.list();
      const forgetRes = await eh.forget(`missing-id-${Date.now()}`);
      const after = await eh.list();
      return { beforeLen: before.length, afterLen: after.length, forgetRes };
    });
    expect(res.afterLen).toBe(res.beforeLen);
    expect(res.forgetRes).toBeTruthy();
  });

  test("E2E-P14-EXP-04 exportFile abort acknowledges an unknown stream token as a no-op", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    const outcome = await page.evaluate((token) => {
      const exportFile = (window as any).sdShell?.exportFile;
      if (typeof exportFile?.streamAbort !== "function") throw new Error("Missing sdShell.exportFile.streamAbort");
      return exportFile.streamAbort(token);
    }, `unknown-stream-${randomUUID()}`);
    expect(outcome).toEqual({ ok: true });
    await expect(page.locator(".app-shell")).toBeVisible();
  });

  test("E2E-P14-SHELL-01 renderer preserves contextIsolation/nodeIntegration:false and strips #token fragment", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    const sec = await page.evaluate(() => ({
      hasRequire: typeof (window as any).require !== "undefined",
      hasProcess: typeof (window as any).process !== "undefined",
      hasBuffer: typeof (window as any).Buffer !== "undefined",
      hasShell: typeof (window as any).sdShell === "object" && (window as any).sdShell !== null,
      hashHasToken: window.location.hash.includes("token="),
    }));
    expect(sec.hasRequire).toBe(false);
    expect(sec.hasProcess).toBe(false);
    expect(sec.hasBuffer).toBe(false);
    expect(sec.hasShell).toBe(true);
    expect(sec.hashHasToken).toBe(false);
  });

  test("E2E-P14-SHELL-02 update card mounts inside the preload shadow root", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    await expect(page.locator("#sd-update-card-host")).toHaveCount(1);
    const cardState = await page.evaluate(() => {
      const upd = (window as any).sdShell?.update;
      const host = document.getElementById("sd-update-card-host");
      const cardSelector = ".card:has(.title):has(button.action):has(button.close):has(.track .fill)";
      return {
        hasUpdateBridge: typeof upd?.get === "function",
        hasShadowCard: Boolean(host?.shadowRoot?.querySelector(cardSelector)),
        lightDomChildren: host?.childElementCount,
        hostInsideApp: Boolean(host?.closest(".app-shell")),
        hasLightDomCard: Boolean(document.querySelector(cardSelector)),
      };
    });
    expect(cardState).toEqual({
      hasUpdateBridge: true, hasShadowCard: true, lightDomChildren: 0, hostInsideApp: false, hasLightDomCard: false,
    });
  });

  test("E2E-P14-SHELL-03 update channel bridge switches cleanly between release and daily and persists", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    const hasChannelBridge = await page.evaluate(() => typeof (window as any).sdShell?.update?.channel === "function");
    test.skip(!hasChannelBridge, "Installed build predates update channel bridge (Option A)");
    const original = await page.evaluate(async () => await (window as any).sdShell.update.channel());
    expect(["release", "daily"]).toContain(original);
    const target = original === "release" ? "daily" : "release";
    try {
      const switched = await page.evaluate(async (ch) => await (window as any).sdShell.update.setChannel(ch), target);
      expect(switched.ok).toBe(true);
      expect(switched.channel).toBe(target);
      const readback = await page.evaluate(async () => await (window as any).sdShell.update.channel());
      expect(readback).toBe(target);
    } finally {
      await page.evaluate(async (ch) => await (window as any).sdShell.update.setChannel(ch), original).catch(() => {});
    }
  });

  test("E2E-P14-SHELL-04 restart clears transient session settings and the saved session can reopen", async ({ installedState }) => {
    const { page, product } = installedState;
    const title = `P14-restart-${randomUUID().slice(0, 6)}`;
    const { project, firstSession } = await product.api("/api/projects", { name: title }) as {
      project: { id: string }; firstSession: { id: string };
    };
    const session = { id: firstSession.id, projectId: project.id, title };
    try {
      await product.api(`/api/sessions/${session.id}`, { title }, "PATCH");
      await prepareDesktopPage(page, product);
      await openSession(page, product, session);
      const settings = page.getByRole("button", { name: "会话设置", exact: true });
      await settings.click();
      await expect(settings).toHaveAttribute("aria-expanded", "true");

      const restarted = await product.restartApp();
      await expect(restarted.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
      expect(page.isClosed()).toBe(true);
      expect((await fetch(`${product.desktop}/api/health`)).ok).toBe(true);
      await openSession(restarted, product, session);
      const restoredSettings = restarted.getByRole("button", { name: "会话设置", exact: true });
      await expect(restoredSettings).toHaveAttribute("aria-expanded", "false");
    } finally {
      await product.api(`/api/projects/${project.id}`, { confirmationId: project.id }, "DELETE");
    }
  });

  test("E2E-P14-ENV-01 environment mirror sources persist conda/pip updates across readback", async ({ page, installedState }) => {
    const { product } = installedState;
    const original = await product.api("/api/environment-source-settings");
    try {
      await prepareDesktopPage(page, product);
      const updated = await product.api("/api/environment-source-settings", {
        condaSource: "tsinghua",
        pipSource: "huawei",
      }, "PUT");
      expect(updated.condaSource).toBe("tsinghua");
      expect(updated.pipSource).toBe("huawei");

      const readback = await product.api("/api/environment-source-settings");
      expect(readback.condaSource).toBe("tsinghua");
      expect(readback.pipSource).toBe("huawei");
    } finally {
      await product.api("/api/environment-source-settings", {
        condaSource: original.condaSource ?? "upstream",
        pipSource: original.pipSource ?? "upstream",
      }, "PUT").catch(() => {});
    }
  });

  test("E2E-P14-ENV-02 condaSource rejects huawei mirror while keeping previous configuration intact", async ({ page, installedState }) => {
    const { product } = installedState;
    const before = await product.api("/api/environment-source-settings");
    await prepareDesktopPage(page, product);
    const res = await page.request.put(`${product.desktop}/api/environment-source-settings`, {
      headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
      data: { condaSource: "huawei" },
    });
    expect(res.status()).toBeGreaterThanOrEqual(400);
    expect(res.status()).toBeLessThan(500);
    const after = await product.api("/api/environment-source-settings");
    expect(after.condaSource).toBe(before.condaSource);
  });

  test("E2E-P14-UPD-01 Settings About tab renders update channel pills matching shell state", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    const hasChannelBridge = await page.evaluate(() => typeof (window as any).sdShell?.update?.channel === "function");
    test.skip(!hasChannelBridge, "Installed build predates update channel UI (Option A)");
    const dialog = await openSettingsTab(page, product, "关于");
    try {
      await expect(dialog.getByRole("button", { name: "正式版", exact: true })).toBeVisible({ timeout: 10_000 });
      await expect(dialog.getByRole("button", { name: "开发版", exact: true })).toBeVisible({ timeout: 10_000 });
    } finally {
      await closeSettings(page, dialog);
    }
  });

  test("E2E-P14-UPD-02 update.action and update.dismiss are safe no-ops when idle", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    const result = await page.evaluate(async () => {
      const upd = (window as any).sdShell?.update;
      return {
        action: await upd.action(),
        dismiss: await upd.dismiss(),
      };
    });
    expect(typeof result.action).toBe("boolean");
    expect(typeof result.dismiss).toBe("boolean");
    await expect(page.locator(".app-shell")).toBeVisible();
  });

  test("E2E-P14-SKILL-01 custom skill SKILL.md edit persists across readback and cleans up", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const name = `p14-edit-${suffix}`;
    const created = await product.api("/api/skills", {
      description: `P14 edit skill ${suffix}`,
      instructions: `# V1 ${suffix}\nInitial content.`,
      name,
    }) as { id?: string; revision?: string; skill?: { id: string; revision?: string } };
    const skillId = created.id ?? created.skill?.id;
    const expectedRevision = created.revision ?? created.skill?.revision;
    expect(skillId).toBeTruthy();

    try {
      await prepareDesktopPage(page, product);
      const beforeMd = await product.api(`/api/skills/${encodeURIComponent(skillId!)}/skill-md`) as { revision?: number };
      const putRes = await page.request.put(`${product.desktop}/api/skills/${encodeURIComponent(skillId!)}/skill-md`, {
        headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
        data: {
          content: `---\nname: ${name}\ndescription: Updated ${suffix}\n---\n# V2 ${suffix}\nUpdated instructions.`,
          expectedRevision: beforeMd.revision ?? Number(expectedRevision ?? 1),
        },
      });
      expect(putRes.ok(), `PUT skill-md failed: ${putRes.status()} ${await putRes.text()}`).toBe(true);
      const mdRes = await product.api(`/api/skills/${encodeURIComponent(skillId!)}/skill-md`);
      expect(JSON.stringify(mdRes)).toContain(`V2 ${suffix}`);
    } finally {
      if (skillId) await product.api(`/api/skills/${encodeURIComponent(skillId)}`, undefined, "DELETE");
    }
  });

  test("E2E-P14-MD-01 complex Markdown with wide table, code block, and LaTeX renders without breaking app layout", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P14-MD-${suffix}` }) as {
      project: { id: string };
      firstSession: { id: string; title: string };
    };
    const wideHeaders = Array.from({ length: 12 }, (_, i) => `Col_${i + 1}`).join(" | ");
    const wideSep = Array.from({ length: 12 }, () => "---").join(" | ");
    const wideRow = Array.from({ length: 12 }, (_, i) => `Val_${i + 1}_${suffix}`).join(" | ");
    const md = [
      `# Layout Check ${suffix}`,
      "",
      "$$E = mc^2 + \\sum_{i=1}^{n} x_i^2$$",
      "",
      "```python",
      `def compute_${suffix}(x):`,
      "    return x * 2",
      "```",
      "",
      `| ${wideHeaders} |`,
      `| ${wideSep} |`,
      `| ${wideRow} |`,
      "",
    ].join("\n");

    try {
      const mdTitle = `P14-MD-${suffix}`;
      await product.api(`/api/sessions/${created.firstSession.id}`, { title: mdTitle, modelId: product.model.id }, "PATCH");
      await product.api(`/api/sessions/${created.firstSession.id}`, { approvalMode: "always_allow" }, "PATCH");
      const up = await page.request.post(
        `${product.desktop}/api/sessions/${encodeURIComponent(created.firstSession.id)}/workspace/upload`,
        {
          headers: { authorization: `Bearer ${product.token}` },
          multipart: { files: { name: "complex.md", mimeType: "text/markdown", buffer: Buffer.from(md, "utf8") } },
        },
      );
      expect(up.ok()).toBe(true);
      await prepareDesktopPage(page, product);
      await openSession(page, product, { id: created.firstSession.id, projectId: created.project.id, title: mdTitle });

      const panel = page.locator("aside.workspace-panel, .workspace-panel").first();
      if (!(await panel.isVisible().catch(() => false))) {
        const toggle = page.getByRole("button", { name: /工作区面板/ }).first();
        if (!(await toggle.isVisible().catch(() => false))) {
          await sendAndWaitForRun(page, product, created.firstSession.id, "Open workspace files.");
        }
        await expect(toggle).toBeVisible({ timeout: 20_000 });
        await toggle.click();
        await expect(panel).toBeVisible({ timeout: 15_000 });
      }
      const filesTab = panel.getByRole("tab", { name: "工作区", exact: true }).first();
      if (await filesTab.isVisible().catch(() => false)) await filesTab.click();
      await panel.getByRole("button", { name: /complex\.md/ }).first().click();
      await expect(panel).toContainText(`Layout Check ${suffix}`, { timeout: 15_000 });

      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 4);
      expect(overflow).toBe(false);
    } finally {
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });
});
