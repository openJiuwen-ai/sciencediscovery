// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import type { ChildProcess } from "node:child_process";
import { expect } from "@playwright/test";
import type { SandboxNetworkSettings } from "@sciencediscovery/schema";
import { test } from "./helpers/e2e.ts";
import { api, openDesktopSession, seedDesktopOrigin, startDesktopEntry, stopDesktopEntry } from "./helpers/desktop-evolve.ts";
import { cleanupJourney, createProjectAndSession, scriptedModel } from "./helpers/journeys.ts";

test.describe("Desktop sandbox policy editor", { tag: ["@isolation:global", "@fixture:standard", "@category:e2e", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@status:reviewed"] }, () => {
  let entry: ChildProcess | undefined;
  test.beforeAll(async () => { entry = await startDesktopEntry(); });
  test.afterAll(async () => { await stopDesktopEntry(entry); });
  for (const locale of ["zh-CN", "en"] as const) {
    /**
     * E2E-META
     * Purpose: Configure sandbox modes and allowlist notes using the actual desktop settings page.
     * Steps:
     *   1. Open the sandbox page and stage an empty allowlist without enabling access.
     *   2. Add a URL and note, reopen the page, edit the note, and verify persisted domains.
     *   3. Cancel open-network confirmation, then accept and verify the saved mode.
     *   4. Check narrow layout and restore the original policy.
     * Environment: Isolated API and desktop Vite entry; Chromium; 1920x1080 and 600x900, DPR1.
     * Type: mocked
     * LLM: none
     * WebSearch: none
     * PaperSources: none
     * MCP: none
     * OtherExternal: none
     * Credentials: E2E_API_TOKEN for the isolated stack.
     * CostSideEffects: Restores the sandbox policy and deletes the owned Project/Session; no model execution.
     */
    test(`${locale}: manage sandbox access`, { tag: "@mocked" }, async ({ page, journey }) => {
      const zh = locale === "zh-CN";
      const w = zh ? { settings: "设置", sandbox: "沙箱网络", allowlist: "域名白名单", add: "新增白名单", edit: "编辑白名单", address: "网站地址", note: "备注（非必填）", confirm: "确定", open: "开放网络" }
        : { settings: "Settings", sandbox: "Sandbox network", allowlist: "Domain allowlist", add: "Add allowed domain", edit: "Edit allowed domain", address: "Website address", note: "Note (optional)", confirm: "Confirm", open: "Open network" };
      const baseline = await api<SandboxNetworkSettings>(page, "/api/sandbox-network-settings");
      // A workspace opens the desktop shell only when it has a model to boot
      // with: without one the app stops on the account/no-model entry page and
      // the Session row never renders (the other desktop journeys seed the same
      // way). This journey never submits a run, so the script's single text
      // step is only the boot contract.
      const model = await scriptedModel([{ text: "No model call expected: this journey edits the sandbox policy only." }]);
      const fixture = await createProjectAndSession(page, { projectName: `Sandbox UI ${locale} ${Date.now()}`, sessionTitle: "Sandbox policy",
        model: { apiToken: model.apiToken, baseUrl: model.baseUrl, model: model.model, name: `Sandbox UI ${locale}` } });
      journey.scenario({ goal: "Manage sandbox domain access and notes with explicit open-network confirmation.", preconditions: ["Isolated API", locale, "No executions in progress"] });
      try {
        await api(page, "/api/sandbox-network-settings", { method: "PUT", data: { ...baseline, mode: "none", allowedDomains: [], domainNotes: {} } });
        await seedDesktopOrigin(page);
        await page.addInitScript(language => localStorage.setItem("sciencediscovery-desktop:locale", language), locale);
        await page.setViewportSize({ width: 1920, height: 1080 });
        await openDesktopSession(page, { ...fixture, modelOwned: true });
        const openPage = async () => {
          await page.locator(".rail").getByRole("button", { name: w.settings, exact: true }).click();
          await page.locator(".settings-group-nav").getByRole("button", { name: w.sandbox, exact: true }).click();
        };
        const policy = () => api<SandboxNetworkSettings>(page, "/api/sandbox-network-settings");
        await journey.step("1. Stage allowlist", "Empty allowlist does not enable access.", async () => {
          await openPage();
          await page.getByRole("button", { name: w.allowlist, exact: true }).click();
          expect((await policy()).mode).toBe("none");
        });
        await journey.step("2. Add and edit a domain", "URL becomes a domain and notes survive reopening.", async () => {
          await page.getByRole("button", { name: w.add, exact: false }).click();
          const dialog = page.getByRole("dialog", { name: w.add, exact: true });
          await dialog.getByLabel(w.address, { exact: true }).fill("https://example.org/research");
          await dialog.getByLabel(w.note, { exact: true }).fill("Research");
          await dialog.getByRole("button", { name: w.confirm, exact: true }).click();
          await expect.poll(async () => (await policy()).domainNotes?.["example.org"]).toBe("Research");
          expect((await policy()).allowedDomains).toEqual(["example.org"]);
          await page.keyboard.press("Escape"); await openPage();
          await page.getByRole("button", { name: `${w.edit}: example.org`, exact: true }).click();
          const edit = page.getByRole("dialog", { name: w.edit, exact: true });
          await expect(edit.getByLabel(w.note, { exact: true })).toHaveValue("Research");
          await edit.getByLabel(w.note, { exact: true }).fill("Updated");
          await edit.getByRole("button", { name: w.confirm, exact: true }).click();
          await expect.poll(async () => (await policy()).domainNotes?.["example.org"]).toBe("Updated");
        });
        await journey.step("3. Confirm open networking", "Escape keeps the allowlist; confirmation enables open mode.", async () => {
          await page.getByRole("button", { name: w.open, exact: true }).click();
          await page.keyboard.press("Escape");
          expect((await policy()).mode).toBe("domain-allowlist");
          await page.getByRole("button", { name: w.open, exact: true }).click();
          await page.getByRole("dialog", { name: w.open, exact: true }).getByRole("button", { name: w.confirm, exact: true }).click();
          await expect.poll(async () => (await policy()).mode).toBe("open");
        });
        await journey.step("4. Narrow layout", "Cards remain visible without horizontal overflow.", async () => {
          await page.setViewportSize({ width: 600, height: 900 });
          await expect(page.locator(".sandbox-network-card")).toHaveCount(3);
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        });
      } finally {
        await api(page, "/api/sandbox-network-settings", { method: "PUT", data: { ...baseline, domainNotes: baseline.domainNotes ?? {} } });
        await cleanupJourney(page, fixture);
        await model.stop();
      }
    });
  }
});
