// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P22 hardening for Model form Dim 4/5, Permission approval double-click/fail-closed,
 *   Composer Enter/Shift+Enter & native clipboard paste, Skill 409 revision conflict & Git 503
 *   recovery, and 10-cycle Mol* 3D viewer stress stability.
 * Cases: E2E-P22-MODEL-01, E2E-P22-MODEL-02, E2E-P22-MODEL-03, E2E-P22-MODEL-04,
 *   E2E-P22-PERM-01, E2E-P22-PERM-02, E2E-P22-PERM-03, E2E-P22-PERM-04,
 *   E2E-P22-SKILL-03, E2E-P22-SKILL-04, E2E-P22-PASTE-01, E2E-P22-MOL-01.
 * Steps:
 *   1. Launch the installed ScienceDiscovery.exe client over CDP with an isolated userData/dataDir.
 *   2. Test model save 500 retention, double-click idempotency, concurrent default switch, and unreachable endpoint check.
 *   3. Test approval fail-closed behavior, composer keyboard & paste events, skill 409 conflict & Git 503, and 10x Mol* switches.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached via CDP with Hyperbot backend.
 * Type: mocked
 * LLM: Deterministic scriptedModel loopback stubs only.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: None.
 * Credentials: Generated synthetic test credentials only.
 * CostSideEffects: Uses test-owned loopback services and isolated app state.
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { PermissionRequest } from "@sciencediscovery/schema";
import { scriptedModel } from "../../../test/helpers/journeys.ts";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, closeSettings, createBoundSession, openSession, openSettingsTab, prepareDesktopPage, sendAndWaitForRun } from "./system-p0-helpers.js";

const VALID_PDB_A = [
  "ATOM      1  N   ALA A   1       0.000   0.000   0.000  1.00  0.00           N",
  "ATOM      2  CA  ALA A   1       1.458   0.000   0.000  1.00  0.00           C",
  "END",
  "",
].join("\n");

const VALID_PDB_B = [
  "ATOM      1  N   GLY A   1       0.000   1.000   0.000  1.00  0.00           N",
  "ATOM      2  CA  GLY A   1       1.200   1.800   0.500  1.00  0.00           C",
  "END",
  "",
].join("\n");

test.describe("P22 Models, Permissions, Skill 409/503, Composer paste, and Mol* stability", { tag: [...P0_TAGS] }, () => {
  test("E2E-P22-MODEL-01 model create mocked 500 keeps API/UI clean and retry succeeds", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const modelName = `P22-MRetry-${suffix}`;
    let modelId: string | undefined;
    try {
      await prepareDesktopPage(page, product);
      const dialog = await openSettingsTab(page, product, "模型");
      const addBtn = dialog.getByRole("button", { name: "添加模型", exact: true }).first();
      await addBtn.click();
      const subDialog = dialog.getByRole("dialog", { name: "添加模型" });
      await expect(subDialog).toBeVisible({ timeout: 10_000 });
      const urlBox = subDialog.getByRole("textbox", { name: "基础URL" });
      const keyBox = subDialog.getByRole("textbox", { name: /API key/ });
      const modelBox = subDialog.getByRole("combobox");
      const testUrl = "http://127.0.0.1:1/v1";
      await urlBox.fill(testUrl);
      await keyBox.fill("p22-fake-key");
      await modelBox.fill(`p22-${suffix}`);
      let hit500 = 0;
      await page.route("**/api/providers/test-connection", (route) => (
        route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            checkedAt: new Date().toISOString(),
            latencyMs: 5,
            ok: true,
            status: "ok",
            summary: "ok",
          }),
        })
      ));
      await page.route("**/api/providers", (route) => {
        if (route.request().method() === "POST") {
          hit500 += 1;
          return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Simulated 500" }) });
        }
        return route.continue();
      });
      await subDialog.getByRole("button", { name: "保存", exact: true }).click();
      await expect.poll(() => hit500, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);
      await expect(urlBox).toHaveValue(testUrl);
      await expect(modelBox).toHaveValue(`p22-${suffix}`);
      await page.unroute("**/api/providers/test-connection");
      await page.unroute("**/api/providers");
      await subDialog.getByRole("button", { name: "取消", exact: true }).click();
      const discardBtn = page.getByRole("button", { name: "放弃", exact: true }).first();
      if (await discardBtn.isVisible({ timeout: 3_000 }).catch(() => false)) {
        await discardBtn.click();
      }
      await expect(subDialog).toHaveCount(0, { timeout: 10_000 });
      await closeSettings(page, dialog);

      // Verify clean create works after outage ends
      const created = await product.api("/api/models", {
        apiProtocol: "openai-chat-completions",
        apiToken: "p22-tok",
        baseUrl: "http://127.0.0.1:1/v1",
        model: `p22-${suffix}`,
        name: modelName,
      }, "POST") as { id: string };
      modelId = created.id;
      expect(modelId).toBeTruthy();
    } finally {
      await page.unroute("**/api/providers/test-connection").catch(() => {});
      await page.unroute("**/api/providers").catch(() => {});
      if (modelId) await product.api(`/api/models/${encodeURIComponent(modelId)}`, undefined, "DELETE").catch(() => {});
    }
  });

  test("E2E-P22-MODEL-02 concurrent duplicate model creation requests remain consistent without 500", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const name = `P22-MDup-${suffix}`;
    const payload = {
      apiProtocol: "openai-chat-completions",
      apiToken: "p22-dup-tok",
      baseUrl: "http://127.0.0.1:1/v1",
      model: `p22-dup-${suffix}`,
      name,
    };
    const createdIds: string[] = [];
    try {
      const [r1, r2] = await Promise.all([
        fetch(`${product.desktop}/api/models`, {
          method: "POST",
          headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
          body: JSON.stringify(payload),
        }),
        fetch(`${product.desktop}/api/models`, {
          method: "POST",
          headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
          body: JSON.stringify(payload),
        }),
      ]);
      expect(r1.status).toBeLessThan(500);
      expect(r2.status).toBeLessThan(500);
      const list = await product.api("/api/models") as { models?: Array<{ id: string; name: string }> } | Array<{ id: string; name: string }>;
      const items = Array.isArray(list) ? list : (list.models ?? []);
      for (const m of items) if (m.name === name) createdIds.push(m.id);
      expect(createdIds.length).toBeGreaterThanOrEqual(1);
    } finally {
      for (const id of createdIds) await product.api(`/api/models/${encodeURIComponent(id)}`, undefined, "DELETE").catch(() => {});
    }
  });

  test("E2E-P22-MODEL-03 concurrent default model switches settle cleanly to a single valid default", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const mA = await product.api("/api/models", { apiProtocol: "openai-chat-completions", apiToken: "k", baseUrl: "http://127.0.0.1:1/v1", model: `ma-${suffix}`, name: `MA-${suffix}` }, "POST") as { id: string };
    const mB = await product.api("/api/models", { apiProtocol: "openai-chat-completions", apiToken: "k", baseUrl: "http://127.0.0.1:1/v1", model: `mb-${suffix}`, name: `MB-${suffix}` }, "POST") as { id: string };
    const before = await product.api("/api/settings") as { effective?: { modelId?: string }; modelId?: string };
    const prevModelId = before.effective?.modelId ?? before.modelId;
    try {
      const [r1, r2] = await Promise.all([
        fetch(`${product.desktop}/api/settings`, {
          method: "PUT",
          headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
          body: JSON.stringify({ modelId: mA.id }),
        }),
        fetch(`${product.desktop}/api/settings`, {
          method: "PUT",
          headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
          body: JSON.stringify({ modelId: mB.id }),
        }),
      ]);
      expect(r1.status).toBeLessThan(500);
      expect(r2.status).toBeLessThan(500);
      const after = await product.api("/api/settings") as { effective?: { modelId?: string }; modelId?: string };
      expect([mA.id, mB.id]).toContain(after.effective?.modelId ?? after.modelId);
    } finally {
      if (prevModelId) {
        await product.api("/api/settings", { modelId: prevModelId }, "PUT").catch(() => {});
      }
      await product.api(`/api/models/${encodeURIComponent(mA.id)}`, undefined, "DELETE").catch(() => {});
      await product.api(`/api/models/${encodeURIComponent(mB.id)}`, undefined, "DELETE").catch(() => {});
    }
  });

  test("E2E-P22-MODEL-04 unreachable model connection test fails cleanly without hanging", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const m = await product.api("/api/models", {
      apiProtocol: "openai-chat-completions",
      apiToken: "p22-dead-key",
      baseUrl: "http://127.0.0.1:1/v1",
      model: `dead-${suffix}`,
      name: `Dead-${suffix}`,
    }, "POST") as { id: string };
    try {
      const started = Date.now();
      const res = await fetch(`${product.desktop}/api/models/${encodeURIComponent(m.id)}/test`, {
        method: "POST",
        headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
        body: "{}",
        signal: AbortSignal.timeout(20_000),
      });
      const text = await res.text();
      expect(Date.now() - started).toBeLessThan(20_000);
      expect(text).not.toContain("p22-dead-key");
      if (res.ok) {
        expect(JSON.parse(text).ok).not.toBe(true);
      }
    } finally {
      await product.api(`/api/models/${encodeURIComponent(m.id)}`, undefined, "DELETE").catch(() => {});
    }
  });

  test("E2E-P22-PERM-01 competing decisions on one pending request settle exactly once", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P22-Perm1-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    try {
      const sessionId = created.firstSession.id;
      await product.api(`/api/sessions/${sessionId}`, { approvalMode: "ask_for_dangerous" }, "PATCH");
      const { request } = await product.api(`/api/sessions/${sessionId}/permission-requests`, {
        action: "code", resource: "workspace-code", summary: "P22 competing decisions",
      }, "POST", 201) as { request: PermissionRequest };
      expect(request).toMatchObject({ sessionId, state: "pending" });

      const endpoint = `${product.desktop}/api/permission-requests/${encodeURIComponent(request.id)}/decision`;
      const decisions = ["allow_once", "deny"] as const;
      const responses = await Promise.all(decisions.map((decision) =>
        fetch(endpoint, {
          method: "POST",
          headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
          body: JSON.stringify({ decision }),
          signal: AbortSignal.timeout(15_000),
        })));
      expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
      const state = responses[0].status === 200 ? "allowed" : "denied";
      const outcomes = await Promise.all(responses.map((response) => response.json()));
      expect(outcomes[responses[0].status === 200 ? 0 : 1]).toMatchObject({ request: { id: request.id, state } });
      expect(outcomes[responses[0].status === 409 ? 0 : 1]).toMatchObject({
        code: "PERMISSION_ALREADY_RESOLVED", details: { request: { id: request.id, state } },
      });
      const saved = await product.api(`/api/permission-requests?sessionId=${encodeURIComponent(sessionId)}`) as PermissionRequest[];
      expect(saved).toContainEqual(expect.objectContaining({ id: request.id, state }));
    } finally {
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });

  test("E2E-P22-PERM-02 ask_for_dangerous fails closed when approval endpoint returns 500", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const filename = `p22-failclosed-${suffix}.txt`;
    const stub = await scriptedModel([[
      { tool: "run_shell", arguments: { command: `printf 'owned approval fixture\n' > ${filename}` } },
      { text: "Done checking the fixture." },
    ]]);
    let session: Awaited<ReturnType<typeof createBoundSession>>["session"] | undefined;
    let decisionRoute: string | undefined;
    try {
      const bound = await createBoundSession(product, stub, `p22-fc-${suffix}`, { approvalMode: "ask_for_dangerous", forceStub: true });
      session = bound.session;
      const { id, projectId } = session;
      const marker = join(product.data, "projects", projectId, "sessions", id, "workspace", filename);
      const list = `/api/permission-requests?sessionId=${encodeURIComponent(id)}`;
      await prepareDesktopPage(page, product);
      await openSession(page, product, session);
      await page.locator("#composer-textarea").fill("Write the approval fixture in this workspace.");
      await page.getByRole("button", { name: "发送", exact: true }).click();

      const card = page.locator(".permission-card");
      const allow = card.getByRole("button", { name: "仅允许一次", exact: true });
      await expect(allow).toBeEnabled();
      await expect(allow).toBeVisible();
      const pending = (await product.api(list) as PermissionRequest[]).filter((request) => request.state === "pending");
      expect(pending).toEqual([expect.objectContaining({ action: "code", resource: "workspace-code", toolCallId: expect.any(String) })]);
      const request = pending[0]!;
      expect(existsSync(marker)).toBe(false);
      decisionRoute = `${product.desktop}/api/permission-requests/${encodeURIComponent(request.id)}/decision`;
      const error = "P22 approval fixture unavailable";
      const decisions: unknown[] = [];
      await page.route(decisionRoute, async (route) => {
        expect(route.request().method()).toBe("POST");
        await route.fulfill({ status: 500, json: { error } });
        decisions.push(route.request().postDataJSON());
      });
      await allow.click();
      await expect.poll(() => decisions).toEqual([{ decision: "allow_once" }]);
      await expect(page.getByText(error, { exact: true })).toBeVisible();
      await expect(allow).toBeEnabled();
      expect(await product.api(list)).toContainEqual(expect.objectContaining({ id: request.id, state: "pending" }));
      expect(existsSync(marker)).toBe(false);
      expect(await product.api(`/api/sessions/${id}/execution-runs`)).toEqual([]);

      await page.unroute(decisionRoute);
      await card.getByRole("button", { name: "拒绝", exact: true }).click();
      await expect(card).toHaveCount(0);
      expect(await product.api(list)).toContainEqual(expect.objectContaining({ id: request.id, state: "denied" }));
      expect(existsSync(marker)).toBe(false);
    } finally {
      try {
        if (decisionRoute) await page.unroute(decisionRoute);
        if (session) {
          const { id, projectId } = session;
          await product.api(`/api/sessions/${id}/runs/current/cancel`, {}, "POST");
          await expect.poll(async () => {
            const runs = await product.api(`/api/sessions/${id}/runs`) as Array<{ status: string }>;
            return runs.some(({ status }) => ["queued", "running", "blocked"].includes(status));
          }, { timeout: 30_000 }).toBe(false);
          await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE");
        }
      } finally {
        await stub.stop();
      }
    }
  });

  test("E2E-P22-PERM-03 Shift+Enter inserts newline without sending while Enter submits", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const stub = await scriptedModel([[{ text: `KB_OK_${suffix}` }]]);
    let projectId: string | undefined;
    try {
      const bound = await createBoundSession(product, stub, `p22-kb-${suffix}`, { forceStub: true });
      projectId = bound.session.projectId;
      await prepareDesktopPage(page, product);
      await openSession(page, product, bound.session);
      const composer = page.locator("#composer-textarea");
      await composer.click();
      await composer.fill("line1");
      await page.keyboard.press("Shift+Enter");
      await page.keyboard.type("line2");
      expect(await composer.inputValue()).toContain("\n");
      const runsBefore = await product.api(`/api/sessions/${bound.session.id}/runs`) as unknown[];
      expect(runsBefore.length).toBe(0);

      await page.keyboard.press("Enter");
      await expect.poll(async () => (await product.api(`/api/sessions/${bound.session.id}/runs`) as unknown[]).length, { timeout: 20_000 }).toBe(1);
    } finally {
      if (projectId) await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE").catch(() => {});
      await stub.stop().catch(() => {});
    }
  });

  test("E2E-P22-PERM-04 composer stays focused/enabled across two sequential turns", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const stub = await scriptedModel([[{ text: `T1_${suffix}` }], [{ text: `T2_${suffix}` }]]);
    let projectId: string | undefined;
    try {
      const bound = await createBoundSession(product, stub, `p22-seq-${suffix}`, { forceStub: true });
      projectId = bound.session.projectId;
      await prepareDesktopPage(page, product);
      await openSession(page, product, bound.session);
      await sendAndWaitForRun(page, product, bound.session.id, "Turn 1");
      await expect(page.locator("#composer-textarea")).toBeEnabled();
      await sendAndWaitForRun(page, product, bound.session.id, "Turn 2");
      await expect(page.locator("#composer-textarea")).toBeEnabled();
    } finally {
      if (projectId) await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE").catch(() => {});
      await stub.stop().catch(() => {});
    }
  });

  test("E2E-P22-SKILL-03 stale expectedRevision on SKILL.md edit returns 409 preserving latest version", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const name = `p22-409-${suffix}`;
    const created = await product.api("/api/skills", {
      name,
      description: "409 guard",
      instructions: `# V1 ${suffix}`,
    }, "POST") as { id?: string; skill?: { id: string } };
    const id = created.id ?? created.skill?.id;
    expect(id).toBeTruthy();
    try {
      const md1 = await product.api(`/api/skills/${encodeURIComponent(id!)}/skill-md`) as { revision: number };
      await product.api(`/api/skills/${encodeURIComponent(id!)}/skill-md`, {
        content: `---\nname: ${name}\ndescription: v2\n---\n# V2_LATEST_${suffix}`,
        expectedRevision: md1.revision,
      }, "PUT");

      const stale = await fetch(`${product.desktop}/api/skills/${encodeURIComponent(id!)}/skill-md`, {
        method: "PUT",
        headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
        body: JSON.stringify({
          content: `---\nname: ${name}\ndescription: stale\n---\n# STALE_OVERWRITE`,
          expectedRevision: md1.revision,
        }),
      });
      expect(stale.status).toBe(409);

      const readback = await product.api(`/api/skills/${encodeURIComponent(id!)}/skill-md`);
      expect(JSON.stringify(readback)).toContain(`V2_LATEST_${suffix}`);
      expect(JSON.stringify(readback)).not.toContain("STALE_OVERWRITE");
    } finally {
      await product.api(`/api/skills/${encodeURIComponent(id!)}`, undefined, "DELETE");
    }
  });

  test("E2E-P22-SKILL-04 Git skill import mocked 503 surfaces error cleanly with zero dirty skills", async ({ page, installedState }) => {
    const { product } = installedState;
    const before = await product.api("/api/skills") as Array<{ id: string }>;
    const inspectPath = "/api/skills/import-git/inspect";
    const importRoute = /\/api\/skills\/import-git(?:\/inspect)?$/;
    const failure = "P22 Git import service unavailable";
    const requests: Array<{ method: string; path: string }> = [];
    await prepareDesktopPage(page, product);
    await page.route(importRoute, async (route) => {
      const request = route.request();
      await route.fulfill({ status: 503, json: { error: failure } });
      requests.push({ method: request.method(), path: new URL(request.url()).pathname });
    });
    try {
      const dialog = await openSettingsTab(page, product, "技能");
      await dialog.getByRole("button", { name: /添加技能|新增/ }).first().click();
      await page.getByRole("menuitem", { name: /GitHub|Git/i }).first().click();
      const form = dialog.locator(".skill-git");
      await form.locator(".skill-git-url-row").getByRole("textbox").fill("https://github.com/e2e-fixture/unavailable-skill");
      await form.getByRole("button", { name: "检查", exact: true }).click();
      await expect.poll(() => requests).toEqual([{ method: "POST", path: inspectPath }]);
      await expect(form.getByRole("alert")).toHaveText(failure);
      const after = await product.api("/api/skills") as Array<{ id: string }>;
      expect(after.map(({ id }) => id).sort()).toEqual(before.map(({ id }) => id).sort());
      await page.keyboard.press("Escape");
      await closeSettings(page, dialog);
    } finally {
      await page.unroute(importRoute);
    }
  });

  test("E2E-P22-PASTE-01 keyboard paste of a clipboard PNG attaches an image in the composer tray", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P22-Paste-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    try {
      await product.api(`/api/sessions/${created.firstSession.id}`, { title: `P22-Paste-${suffix}` }, "PATCH");
      await prepareDesktopPage(page, product);
      await openSession(page, product, { id: created.firstSession.id, projectId: created.project.id, title: `P22-Paste-${suffix}` });
      await page.bringToFront();
      await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: product.desktop });
      const previous = await page.evaluateHandle(async () => Promise.all((await navigator.clipboard.read()).map(async (item) => {
        const data = await Promise.all(item.types.map(async (type) => [type, await item.getType(type)] as const));
        return new ClipboardItem(Object.fromEntries(data));
      })));
      try {
        await page.evaluate(async () => {
          const canvas = document.createElement("canvas");
          canvas.width = canvas.height = 2;
          const png = await new Promise<Blob>((resolve, reject) => canvas.toBlob((blob) => {
            if (blob === null) reject(new Error("Could not encode the test PNG"));
            else resolve(blob);
          }, "image/png"));
          await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
        });
        const composer = page.locator("#composer-textarea");
        await composer.click();
        await expect(composer).toBeFocused();
        await page.keyboard.press("Control+V");
        const attachment = page.locator(".attach-tray .attach-card");
        await expect(attachment).toHaveCount(1);
        await expect(attachment).toBeVisible();
        await expect(attachment).toHaveClass(/\bis-uploaded\b/);
        await expect(attachment).toContainText(/\.png/i);
      } finally {
        await previous.evaluate((items) => items.length ? navigator.clipboard.write(items) : navigator.clipboard.writeText(""));
        await previous.dispose();
      }
    } finally {
      await page.context().clearPermissions();
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });

  test("E2E-P22-MOL-01 cycling Mol* 3D PDB previews 10 consecutive times causes zero crash", async ({ page, installedState }) => {
    test.setTimeout(180_000);
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P22-Mol10-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    const title = `P22-Mol10-${suffix}`;
    let crashed = false;
    const onCrash = () => { crashed = true; };
    page.on("crash", onCrash);
    try {
      await product.api(`/api/sessions/${created.firstSession.id}`, { title, modelId: product.model.id }, "PATCH");
      await product.api(`/api/sessions/${created.firstSession.id}`, { approvalMode: "always_allow" }, "PATCH");
      for (const [name, content] of [["cyc_a.pdb", VALID_PDB_A], ["cyc_b.pdb", VALID_PDB_B]]) {
        const up = await page.request.post(`${product.desktop}/api/sessions/${encodeURIComponent(created.firstSession.id)}/workspace/upload`, {
          headers: { authorization: `Bearer ${product.token}` },
          multipart: { files: { name, mimeType: "chemical/x-pdb", buffer: Buffer.from(content, "utf8") } },
        });
        expect(up.ok()).toBe(true);
      }
      await prepareDesktopPage(page, product);
      await openSession(page, product, { id: created.firstSession.id, projectId: created.project.id, title });
      await sendAndWaitForRun(page, product, created.firstSession.id, "Prepare viewer.");
      const panel = page.locator("aside.workspace-panel, .workspace-panel, complementary").filter({ has: page.getByRole("tab", { name: "工作区", exact: true }) }).first();
      if (!(await panel.isVisible().catch(() => false))) {
        await page.getByRole("button", { name: /工作区面板/ }).first().click();
      }
      const wsTab = page.getByRole("tab", { name: "工作区", exact: true }).first();
      await expect(wsTab).toBeVisible({ timeout: 15_000 });
      await wsTab.click();
      const scope = page.locator("aside").filter({ has: page.getByRole("tab", { name: "工作区", exact: true }) }).first();
      for (let i = 0; i < 10; i++) {
        const target = i % 2 === 0 ? "cyc_a.pdb" : "cyc_b.pdb";
        await scope.getByRole("button", { name: new RegExp(target.replace(".", "\\.")) }).first().click();
        await expect(scope.getByRole("group", { name: new RegExp(target.replace(".", "\\.")) }).first()).toBeVisible({ timeout: 20_000 });
      }
      expect(crashed).toBe(false);
    } finally {
      page.off("crash", onCrash);
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });
});
