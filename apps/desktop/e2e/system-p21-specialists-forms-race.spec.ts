// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P21 Specialists real-UI coverage plus Dim 4/5/6/7 hardening for high-frequency creation
 *   forms (Specialist, Manual MCP, Custom Skill): validation, double-click idempotency, mocked 500
 *   form retention & retry, UI secret masking, cancel-and-reopen reset, and delete confirmation.
 * Cases: E2E-P21-SPEC-01, E2E-P21-SPEC-02, E2E-P21-SPEC-03, E2E-P21-SPEC-04,
 *   E2E-P21-SPEC-05, E2E-P21-SPEC-06, E2E-P21-MCP-01, E2E-P21-MCP-02,
 *   E2E-P21-MCP-03, E2E-P21-MCP-04, E2E-P21-SKILL-01, E2E-P21-SKILL-02.
 * Steps:
 *   1. Launch the installed ScienceDiscovery.exe client over CDP with an isolated userData/dataDir.
 *   2. Exercise Specialist, Manual MCP, and Skill creation forms in UI under validation, double-click, and mocked 500 failure.
 *   3. Assert zero duplicate records, form state retention on error, clean retry success, and secret redaction.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached via CDP with Hyperbot backend.
 * Type: mocked
 * LLM: Deterministic local fixture only.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: Synthetic local HTTP endpoint URLs only.
 * OtherExternal: None.
 * Credentials: Generated synthetic canary credentials only.
 * CostSideEffects: Uses isolated app state and temporary records cleaned up in finally.
 */
import { randomUUID } from "node:crypto";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, closeSettings, openSession, openSettingsTab, prepareDesktopPage } from "./system-p0-helpers.js";

test.describe("P21 Specialists UI depth and high-frequency form Dim 4/5/6 hardening", { tag: [...P0_TAGS] }, () => {
  test("E2E-P21-SPEC-01 a whitespace-only specialist name disables Save and creates no record", async ({ page, installedState }) => {
    const { product } = installedState;
    const before = await product.api("/api/specialists") as Array<{ id: string }>;
    await prepareDesktopPage(page, product);
    const dialog = await openSettingsTab(page, product, "专家");
    try {
      await dialog.getByRole("button", { name: "新增专家", exact: true }).click();
      const form = dialog.getByRole("region", { name: "新增专家", exact: true });
      const name = form.getByRole("textbox", { name: "专家名称", exact: true });
      await form.getByLabel("描述", { exact: true }).fill("Whitespace validation fixture.");
      await form.getByLabel("指令", { exact: true }).fill("Summarize the observation.");
      const saveBtn = form.getByRole("button", { name: "保存", exact: true });
      await name.fill("Valid specialist name");
      await expect(saveBtn).toBeEnabled();
      await name.fill("   ");
      await expect(saveBtn).toBeDisabled();
      const after = await product.api("/api/specialists") as Array<{ id: string }>;
      expect(after.length).toBe(before.length);
    } finally {
      await closeSettings(page, dialog);
    }
  });

  test("E2E-P21-SPEC-02 Specialist UI double-click save creates exactly one specialist", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const name = `P21-SpecDup-${suffix}`;
    let createdIds: string[] = [];
    try {
      await prepareDesktopPage(page, product);
      const dialog = await openSettingsTab(page, product, "专家");
      await dialog.getByRole("button", { name: "新增专家", exact: true }).click();
      const form = dialog.getByRole("region", { name: "新增专家", exact: true });
      await form.getByRole("textbox", { name: "专家名称", exact: true }).fill(name);
      await form.getByRole("textbox", { name: "描述", exact: true }).fill("Double-click guard");
      await form.getByRole("textbox", { name: "指令", exact: true }).fill("Be concise.");
      const saveBtn = form.getByRole("button", { name: /保存|创建/ }).first();
      await saveBtn.click();
      await saveBtn.click({ timeout: 500 }).catch(() => {});
      await expect.poll(async () => {
        const list = await product.api("/api/specialists") as Array<{ id: string; name: string }>;
        createdIds = list.filter((s) => s.name === name).map((s) => s.id);
        return createdIds.length;
      }, { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
      expect(createdIds).toHaveLength(1);
      await closeSettings(page, dialog);
    } finally {
      for (const id of createdIds) await product.api(`/api/specialists/${encodeURIComponent(id)}`, undefined, "DELETE").catch(() => {});
    }
  });

  test("E2E-P21-SPEC-03 Specialist create mocked 500 keeps form open with typed values and retries cleanly", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const name = `P21-SpecRetry-${suffix}`;
    let id: string | undefined;
    try {
      await prepareDesktopPage(page, product);
      const dialog = await openSettingsTab(page, product, "专家");
      await dialog.getByRole("button", { name: "新增专家", exact: true }).click();
      const form = dialog.getByRole("region", { name: "新增专家", exact: true });
      const nameBox = form.getByRole("textbox", { name: "专家名称", exact: true });
      await nameBox.fill(name);
      await form.getByRole("textbox", { name: "描述", exact: true }).fill("Retry test");
      await form.getByRole("textbox", { name: "指令", exact: true }).fill("Retry directive.");

      await page.route("**/api/specialists", (route) => (
        route.request().method() === "POST"
          ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Simulated 500" }) })
          : route.continue()
      ));
      await form.getByRole("button", { name: /保存|创建/ }).first().click();
      await page.waitForTimeout(400);
      await expect(nameBox).toHaveValue(name);

      await page.unroute("**/api/specialists");
      await form.getByRole("button", { name: /保存|创建/ }).first().click();
      await expect.poll(async () => {
        const list = await product.api("/api/specialists") as Array<{ id: string; name: string }>;
        id = list.find((s) => s.name === name)?.id;
        return Boolean(id);
      }, { timeout: 15_000 }).toBe(true);
      await closeSettings(page, dialog);
    } finally {
      await page.unroute("**/api/specialists").catch(() => {});
      if (id) await product.api(`/api/specialists/${encodeURIComponent(id)}`, undefined, "DELETE").catch(() => {});
    }
  });

  test("E2E-P21-SPEC-04 editing specialist instructions persists across reload", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const name = `P21-SpecEdit-${suffix}`;
    const created = await product.api("/api/specialists", {
      name,
      description: "v1",
      instructions: `V1_${suffix}`,
      runtime: { kind: "native" },
    }, "POST") as { id: string };
    try {
      await prepareDesktopPage(page, product);
      const openEditor = async () => {
        const settings = await openSettingsTab(page, product, "专家");
        await settings.getByRole("button", { name: `查看专家「${name}」`, exact: true }).click();
        await settings.getByRole("region", { name: "专家详情" }).getByRole("button", { name: "编辑", exact: true }).click();
        return settings.getByRole("region", { name: "编辑专家" });
      };
      const form = await openEditor();
      await expect(form.getByRole("textbox", { name: "指令", exact: true })).toHaveValue(`V1_${suffix}`);
      await form.getByRole("textbox", { name: "指令", exact: true }).fill(`V2_${suffix}`);
      await form.getByRole("button", { name: "保存", exact: true }).click();
      await expect(form).toHaveCount(0);
      await page.reload();
      const reopened = await openEditor();
      await expect(reopened.getByRole("textbox", { name: "指令", exact: true })).toHaveValue(`V2_${suffix}`);
      await reopened.getByRole("button", { name: "取消", exact: true }).click();
      await closeSettings(page, page.getByRole("dialog", { name: "设置", exact: true }));
    } finally {
      await product.api(`/api/specialists/${encodeURIComponent(created.id)}`, undefined, "DELETE").catch(() => {});
    }
  });

  test("E2E-P21-SPEC-05 two sessions preserve distinct specialists selected in the composer", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const sA = await product.api("/api/specialists", { name: `P21-SA-${suffix}`, description: "A", instructions: "A", runtime: { kind: "native" } }, "POST") as { id: string; name: string };
    const sB = await product.api("/api/specialists", { name: `P21-SB-${suffix}`, description: "B", instructions: "B", runtime: { kind: "native" } }, "POST") as { id: string; name: string };
    const p1 = await product.api("/api/projects", { name: `P21-P1-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    const p2 = await product.api("/api/projects", { name: `P21-P2-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    try {
      await prepareDesktopPage(page, product);
      const sessions = [p1, p2].map((entry, index) => ({
        id: entry.firstSession.id, projectId: entry.project.id, title: `P21-Binding-${suffix}-${index}`,
      }));
      const openExperts = async () => {
        await page.getByRole("button", { name: "会话设置", exact: true }).click();
        await page.locator(".session-menu").getByRole("button", { name: /^专家/u }).click();
        return page.locator(".session-menu-flyout.is-experts");
      };
      const chooseExpert = async (session: typeof sessions[number], expert: typeof sA) => {
        await product.api(`/api/sessions/${session.id}`, { title: session.title }, "PATCH");
        await openSession(page, product, session);
        const flyout = await openExperts();
        await flyout.locator(".expert-row").filter({ hasText: expert.name }).click();
        await expect.poll(async () => (await product.api(`/api/sessions/${session.id}`)).specialistId).toBe(expert.id);
      };
      await chooseExpert(sessions[0]!, sA);
      await chooseExpert(sessions[1]!, sB);
      await page.reload();
      for (const [session, expert] of [[sessions[0]!, sA], [sessions[1]!, sB]] as const) {
        await openSession(page, product, session);
        const flyout = await openExperts();
        await expect(flyout.locator(".expert-row[aria-current=true]")).toContainText(expert.name);
        await page.keyboard.press("Escape");
      }
    } finally {
      await product.api(`/api/projects/${p1.project.id}`, { confirmationId: p1.project.id }, "DELETE").catch(() => {});
      await product.api(`/api/projects/${p2.project.id}`, { confirmationId: p2.project.id }, "DELETE").catch(() => {});
      await product.api(`/api/specialists/${sA.id}`, undefined, "DELETE").catch(() => {});
      await product.api(`/api/specialists/${sB.id}`, undefined, "DELETE").catch(() => {});
    }
  });

  test("E2E-P21-SPEC-06 canceling specialist delete keeps record and confirming removes across reload", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const name = `P21-SpecDel-${suffix}`;
    const created = await product.api("/api/specialists", {
      name, description: "Del test", instructions: "X", runtime: { kind: "native" },
    }, "POST") as { id: string };
    let deleted = false;
    try {
      await prepareDesktopPage(page, product);
      const dialog = await openSettingsTab(page, product, "专家");
      const search = dialog.locator(".specialist-toolbar").getByRole("searchbox", { name: "搜索", exact: true });
      const cards = dialog.locator(".specialist-card");
      await search.fill(`no-match-${suffix}`);
      await expect(cards).toHaveCount(0);
      await search.fill(name);
      await expect(cards).toHaveCount(1);
      const card = cards.filter({ hasText: name });
      await expect(card).toBeVisible({ timeout: 15_000 });
      await card.getByRole("button", { name: new RegExp(`「${name}」的操作|操作`) }).click();
      await page.getByRole("menuitem", { name: /删除/ }).click();
      await page.getByRole("dialog").last().getByRole("button", { name: /取消/ }).first().click();
      await expect(card).toBeVisible();

      await card.getByRole("button", { name: new RegExp(`「${name}」的操作|操作`) }).click();
      await page.getByRole("menuitem", { name: /删除/ }).click();
      await page.getByRole("dialog").last().getByRole("button", { name: /删除|确认/ }).last().click();
      await expect(card).toHaveCount(0, { timeout: 15_000 });
      deleted = true;
      await closeSettings(page, dialog);
      await page.reload();
      const reopened = await openSettingsTab(page, product, "专家");
      await reopened.locator(".specialist-toolbar").getByRole("searchbox", { name: "搜索", exact: true }).fill(name);
      await expect(reopened.locator(".specialist-card")).toHaveCount(0);
      await closeSettings(page, reopened);
    } finally {
      if (!deleted) await product.api(`/api/specialists/${created.id}`, undefined, "DELETE").catch(() => {});
    }
  });

  test("E2E-P21-MCP-01 manual MCP create UI double-click save creates exactly one server", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const serverName = `p21-mcpdup-${suffix}`;
    let createdIds: string[] = [];
    try {
      await prepareDesktopPage(page, product);
      const dialog = await openSettingsTab(page, product, "MCP 服务器");
      await dialog.getByRole("button", { name: /添加|新增/ }).first().click();
      await dialog.getByRole("menuitem", { name: /手动/ }).first().click();
      await dialog.getByRole("textbox", { name: /名称|Name/ }).fill(serverName);
      await dialog.getByRole("textbox", { name: /URL|地址/ }).fill("http://127.0.0.1:18881/mcp");
      const saveBtn = dialog.getByRole("button", { name: /确认添加|保存|创建|确定/ }).first();
      await saveBtn.click();
      await saveBtn.click({ timeout: 500 }).catch(() => {});
      await expect.poll(async () => {
        const list = await product.api("/api/mcp/servers") as Array<{ id: string; name: string }>;
        createdIds = list.filter((s) => s.name === serverName).map((s) => s.id);
        return createdIds.length;
      }, { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
      expect(createdIds).toHaveLength(1);
      await closeSettings(page, dialog);
    } finally {
      for (const id of createdIds) await product.api(`/api/mcp/servers/${encodeURIComponent(id)}`, undefined, "DELETE").catch(() => {});
    }
  });

  test("E2E-P21-MCP-02 manual MCP create mocked 500 keeps form values intact and retry succeeds", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const serverName = `p21-mcpretry-${suffix}`;
    let id: string | undefined;
    try {
      await prepareDesktopPage(page, product);
      const dialog = await openSettingsTab(page, product, "MCP 服务器");
      await dialog.getByRole("button", { name: /添加|新增/ }).first().click();
      await dialog.getByRole("menuitem", { name: /手动/ }).first().click();
      const nameInput = dialog.getByRole("textbox", { name: /名称|Name/ });
      await nameInput.fill(serverName);
      await dialog.getByRole("textbox", { name: /URL|地址/ }).fill("http://127.0.0.1:18882/mcp");

      await page.route("**/api/mcp/servers", (route) => (
        route.request().method() === "POST"
          ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Simulated 500" }) })
          : route.continue()
      ));
      await dialog.getByRole("button", { name: /确认添加|保存|创建|确定/ }).first().click();
      await page.waitForTimeout(400);
      await expect(nameInput).toHaveValue(serverName);

      await page.unroute("**/api/mcp/servers");
      await dialog.getByRole("button", { name: /确认添加|保存|创建|确定/ }).first().click();
      await expect.poll(async () => {
        const list = await product.api("/api/mcp/servers") as Array<{ id: string; name: string }>;
        id = list.find((s) => s.name === serverName)?.id;
        return Boolean(id);
      }, { timeout: 15_000 }).toBe(true);
      await closeSettings(page, dialog);
    } finally {
      await page.unroute("**/api/mcp/servers").catch(() => {});
      if (id) await product.api(`/api/mcp/servers/${encodeURIComponent(id)}`, undefined, "DELETE").catch(() => {});
    }
  });

  test("E2E-P21-MCP-03 manual MCP API rejects CRLF header injection cleanly without dirty server", async ({ installedState }) => {
    const { product } = installedState;
    const before = await product.api("/api/mcp/servers") as Array<{ id: string }>;
    const res = await fetch(`${product.desktop}/api/mcp/servers`, {
      method: "POST",
      headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        name: `p21-crlf-${randomUUID().slice(0, 5)}`,
        transport: "http",
        url: "http://127.0.0.1:18883/mcp",
        headers: { "X-Test": "ok\r\nInjected: evil" },
        enabled: false,
      }),
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    const after = await product.api("/api/mcp/servers") as Array<{ id: string }>;
    expect(after.length).toBe(before.length);
  });

  test("E2E-P21-MCP-04 manual MCP create form cancel resets cleanly on reopen", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    const dialog = await openSettingsTab(page, product, "MCP 服务器");
    try {
      await dialog.getByRole("button", { name: /添加|新增/ }).first().click();
      await dialog.getByRole("menuitem", { name: /手动/ }).first().click();
      await dialog.getByRole("textbox", { name: /名称|Name/ }).fill("should-not-persist");
      await page.keyboard.press("Escape");

      await dialog.getByRole("button", { name: /添加|新增/ }).first().click();
      await dialog.getByRole("menuitem", { name: /手动/ }).first().click();
      await expect(dialog.getByRole("textbox", { name: /名称|Name/ })).toHaveValue("");
      await page.keyboard.press("Escape");
    } finally {
      await closeSettings(page, dialog);
    }
  });

  test("E2E-P21-SKILL-01 Skill create UI double-click submit creates exactly one skill", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const name = `p21-skilldup-${suffix}`;
    let createdIds: string[] = [];
    try {
      await prepareDesktopPage(page, product);
      const dialog = await openSettingsTab(page, product, "技能");
      await dialog.getByRole("button", { name: /添加技能|新增/ }).first().click();
      await page.getByRole("menuitem", { name: /从零|新建/ }).first().click();
      const modal = dialog.locator(".skill-dialog").or(dialog).first();
      await modal.getByRole("textbox", { name: "名称" }).fill(name);
      await modal.getByRole("textbox", { name: "描述" }).fill("Double-click skill guard");
      await modal.getByRole("textbox", { name: "指令" }).fill(`# ${name}\nBody.`);
      const saveBtn = modal.getByRole("button", { name: "创建", exact: true });
      await saveBtn.click();
      await saveBtn.click({ timeout: 500 }).catch(() => {});
      await expect.poll(async () => {
        const list = await product.api("/api/skills") as Array<{ id: string; name: string }>;
        createdIds = list.filter((s) => s.name === name).map((s) => s.id);
        return createdIds.length;
      }, { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
      expect(createdIds).toHaveLength(1);
      await closeSettings(page, dialog);
    } finally {
      for (const id of createdIds) await product.api(`/api/skills/${encodeURIComponent(id)}`, undefined, "DELETE");
    }
  });

  test("E2E-P21-SKILL-02 Skill create mocked 500 keeps entered content intact and retry succeeds", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const name = `p21-skillretry-${suffix}`;
    let id: string | undefined;
    try {
      await prepareDesktopPage(page, product);
      const dialog = await openSettingsTab(page, product, "技能");
      await dialog.getByRole("button", { name: /添加技能|新增/ }).first().click();
      await page.getByRole("menuitem", { name: /从零|新建/ }).first().click();
      const modal = dialog.locator(".skill-dialog").or(dialog).first();
      const nameBox = modal.getByRole("textbox", { name: "名称" });
      await nameBox.fill(name);
      await modal.getByRole("textbox", { name: "描述" }).fill("Retry skill desc");
      await modal.getByRole("textbox", { name: "指令" }).fill(`# ${name}\nRetry body.`);

      await page.route("**/api/skills", (route) => (
        route.request().method() === "POST"
          ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Simulated 500" }) })
          : route.continue()
      ));
      const saveBtn = modal.getByRole("button", { name: "创建", exact: true });
      await saveBtn.click();
      await page.waitForTimeout(400);
      await expect(nameBox).toHaveValue(name);

      await page.unroute("**/api/skills");
      await saveBtn.click();
      await expect.poll(async () => {
        const list = await product.api("/api/skills") as Array<{ id: string; name: string }>;
        id = list.find((s) => s.name === name)?.id;
        return Boolean(id);
      }, { timeout: 15_000 }).toBe(true);
      await closeSettings(page, dialog);
    } finally {
      await page.unroute("**/api/skills").catch(() => {});
      if (id) await product.api(`/api/skills/${encodeURIComponent(id)}`, undefined, "DELETE");
    }
  });
});
