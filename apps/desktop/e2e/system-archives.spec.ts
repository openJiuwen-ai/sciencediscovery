/**
 * E2E-META
 * Purpose: Verify archives through the Desktop product flow.
 * Steps:
 *   1. Verify that partial archive reads retain healthy projects and a scope change ignores a late prior read.
 *   2. Also verify that archive text and project filters intersect and retain archive chronology.
 * Environment: Desktop Chromium with a loopback Control API and an isolated Store. JiuwenSwarm is attached when the system fixture starts.
 * Type: mocked
 * LLM: Deterministic local model responses when a test sends a turn.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: No external service calls required.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, app state and temporary files.
 */

import type { Locator, Page } from "@playwright/test";
import { test, expect } from "./system-fixture.js";

/** The project filters draw the app's ListSelect: a button trigger plus a
 *  portalled `listbox`. A native-only `selectOption` fails here, so open the
 *  trigger and click the option by its visible project label (issue #2695). */
async function chooseOption(page: Page, trigger: Locator, name: string | RegExp): Promise<void> {
  await trigger.click();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await page.getByRole("listbox").getByRole("option", { name, exact: typeof name === "string" }).click();
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
}

test.describe("Round2 Desktop real archived sessions", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"] }, () => {
  test("R2-APPC-067 partial archive reads retain healthy projects and a scope change ignores a late prior read", { annotation: { type: "case", description: "R2-APPC-067" } }, async ({ product, page, workspace, openSettings }) => {
    const second = await product.api("/api/projects", { name: "Archive second project" });
    const workspaceName = (await product.api("/api/projects")).find((entry: any) => entry.id === workspace.id)?.name;
    if (!workspaceName) throw new Error("the workspace project is not listed with a name");
    const inbox = await product.api("/api/inbox", {}, "POST");
    const inboxSession = await product.api(`/api/projects/${inbox.id}/sessions`, { title: "Inbox archive" });
    await product.api(`/api/sessions/${workspace.sessionId}`, { title: "Healthy archive" }, "PATCH");
    await product.api(`/api/sessions/${second.firstSession.id}`, { title: "Delayed archive" }, "PATCH");
    await product.api(`/api/sessions/${workspace.sessionId}/archive`, {}, "POST");
    await product.api(`/api/sessions/${second.firstSession.id}/archive`, {}, "POST");
    await product.api(`/api/sessions/${inboxSession.id}/archive`, {}, "POST");
    let mode: "fail" | "hold" | "pass" = "fail", reached = false, release!: () => void;
    const barrier = new Promise<void>(done => { release = done; });
    const endpoint = `**/api/projects/${second.project.id}/sessions?state=archived`;
    await page.route(endpoint, async route => {
      if (mode === "fail") return route.abort("failed");
      if (mode === "hold") { reached = true; await barrier; }
      return route.continue();
    });
    try {
      await page.reload(); const dialog = await openSettings("Session management");
      await expect(dialog.getByText("Healthy archive", { exact: true })).toBeVisible();
      await expect(dialog.getByText("Inbox archive", { exact: true })).toBeVisible();
      await expect(dialog.getByText("A project could not be read, so this list may be incomplete.", { exact: true })).toBeVisible();
      await expect(dialog.getByText("Delayed archive", { exact: true })).toHaveCount(0);
      mode = "hold";
      const filter = dialog.getByRole("button", { name: "All projects", exact: true });
      await chooseOption(page, filter, second.project.name);
      await expect.poll(() => reached).toBe(true);
      await chooseOption(page, filter, workspaceName);
      await expect(dialog.getByText("Healthy archive", { exact: true })).toBeVisible();
      mode = "pass"; release();
      await expect(dialog.getByText("Delayed archive", { exact: true })).toHaveCount(0);
      await chooseOption(page, filter, "All projects");
      await expect(dialog.locator(".session-management-row")).toHaveCount(3);
      await expect(dialog.getByText("A project could not be read, so this list may be incomplete.", { exact: true })).toHaveCount(0);
    } finally {
      release(); if (!page.isClosed()) await page.unroute(endpoint);
      await product.api(`/api/projects/${second.project.id}`, { confirmationId: second.project.id }, "DELETE");
      await product.api(`/api/sessions/${inboxSession.id}`, { confirmationId: inboxSession.id }, "DELETE");
    }
  });

  test("R2-APPC-068 failed restore keeps the archived row and a successful retry reopens a writable session", { annotation: { type: "case", description: "R2-APPC-068" } }, async ({ product, page, workspace, openSettings }) => {
    await product.api(`/api/sessions/${workspace.sessionId}`, { title: "Restore this archive" }, "PATCH");
    await product.api(`/api/sessions/${workspace.sessionId}/archive`, {}, "POST");
    let writes = 0;
    const endpoint = `**/api/sessions/${workspace.sessionId}/restore`;
    await page.route(endpoint, route => ++writes === 1 ? route.abort("failed") : route.continue());
    try {
      await page.reload(); const dialog = await openSettings("Session management");
      const row = dialog.locator(".session-management-row").filter({ hasText: "Restore this archive" });
      await row.getByRole("button", { name: "Restore", exact: true }).click();
      await expect(page.locator(".toast-error")).toBeVisible();
      await expect(row).toBeVisible();
      expect((await product.api(`/api/projects/${workspace.id}/sessions?state=archived`)).some((x: any) => x.id === workspace.sessionId)).toBe(true);
      await row.getByRole("button", { name: "Restore", exact: true }).click();
      await expect(row).toHaveCount(0);
      expect((await product.api(`/api/projects/${workspace.id}/sessions?state=active`)).some((x: any) => x.id === workspace.sessionId)).toBe(true);
      await page.keyboard.press("Escape");
      await page.locator(".side-session").filter({ hasText: "Restore this archive" }).click();
      await expect(page.locator(".task-head-title")).toContainText("Restore this archive");
      await expect(page.locator(".composer textarea")).toBeEditable();
      await page.locator(".composer textarea").fill("Continue the restored conversation");
      await expect(page.locator(".composer textarea")).toHaveValue("Continue the restored conversation");
      const reopened = await openSettings("Session management");
      await expect(reopened.getByText("Restore this archive", { exact: true })).toHaveCount(0);
      expect(writes).toBe(2);
    } finally { if (!page.isClosed()) await page.unroute(endpoint); }
  });

  test("an interrupted archive deletion keeps the Session and the confirmed retry survives a real API restart", async ({ product, page, workspace, openSettings }) => {
    const target = await product.api(`/api/projects/${workspace.id}/sessions`, { title: "Archive to delete" });
    const neighbor = await product.api(`/api/projects/${workspace.id}/sessions`, { title: "Archive to keep" });
    const targetPath = `/api/sessions/${target.id}`;
    await product.api(`${targetPath}/archive`, {}, "POST");
    await product.api(`/api/sessions/${neighbor.id}/archive`, {}, "POST");

    let attempts = 0;
    const endpoint = `**${targetPath}`;
    await page.route(endpoint, route => {
      if (route.request().method() !== "DELETE") return route.continue();
      return ++attempts === 1 ? route.abort("failed") : route.continue();
    });

    try {
      await page.reload();
      const settings = await openSettings("Session management");
      const row = settings.locator(".session-management-row").filter({ hasText: "Archive to delete" });
      const sibling = settings.locator(".session-management-row").filter({ hasText: "Archive to keep" });
      const remove = row.locator("button.is-destructive");
      const confirm = page.getByRole("dialog", { name: "Archive to delete", exact: true }).locator(".confirm-footer");
      await expect(row).toBeVisible();
      await expect(sibling).toBeVisible();
      await remove.click();
      await confirm.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(row).toBeVisible();
      expect(attempts).toBe(0);

      await remove.click();
      await confirm.getByRole("button", { name: "Delete", exact: true }).click();
      await expect(page.locator(".toast-error")).toBeVisible();
      await expect(row).toBeVisible();
      expect((await product.api(targetPath)).id).toBe(target.id);

      await remove.click();
      await confirm.getByRole("button", { name: "Delete", exact: true }).click();
      await expect(row).toHaveCount(0);
      await expect(sibling).toBeVisible();
      expect(attempts).toBe(2);

      await product.restartApi();
      await page.reload();
      const reopened = await openSettings("Session management");
      await expect(reopened.getByText("Archive to keep", { exact: true })).toBeVisible();
      await expect(reopened.getByText("Archive to delete", { exact: true })).toHaveCount(0);
      expect(await product.api(targetPath, undefined, "GET", 404)).toMatchObject({ error: "Session not found" });
      expect((await product.api(`/api/sessions/${neighbor.id}`)).id).toBe(neighbor.id);
    } finally {
      if (!page.isClosed()) await page.unroute(endpoint);
    }
  });

  test("R2-APPC-106 archive text and project filters intersect and retain archive chronology", { annotation: { type: "case", description: "R2-APPC-106" } }, async ({ product, page, workspace, openSettings }) => {
    const second = await product.api("/api/projects", { name: "Archive filter project" });
    const workspaceName = (await product.api("/api/projects")).find((entry: any) => entry.id === workspace.id)?.name;
    if (!workspaceName) throw new Error("the workspace project is not listed with a name");
    const inbox = await product.api("/api/inbox", {}, "POST");
    const first = await product.api(`/api/projects/${workspace.id}/sessions`, { title: "Shared oldest renamed" });
    const latest = await product.api(`/api/projects/${workspace.id}/sessions`, { title: "Shared newest" });
    const outside = await product.api(`/api/projects/${inbox.id}/sessions`, { title: "Shared inbox" });
    await product.api(`/api/sessions/${second.firstSession.id}`, { title: "Shared second" }, "PATCH");
    await product.api(`/api/sessions/${first.id}/archive`, {}, "POST");
    await product.api(`/api/sessions/${outside.id}/archive`, {}, "POST");
    await product.api(`/api/sessions/${second.firstSession.id}/archive`, {}, "POST");
    await product.api(`/api/sessions/${latest.id}/archive`, {}, "POST");
    try {
      await page.reload(); const dialog = await openSettings("Session management");
      const names = dialog.locator(".session-management-name");
      await expect(names).toHaveText(["Shared newest", "Shared second", "Shared inbox", "Shared oldest renamed"]);
      await dialog.getByRole("searchbox", { name: "Search sessions" }).fill("shared");
      await expect(names).toHaveCount(4);
      await chooseOption(page, dialog.getByRole("button", { name: "All projects", exact: true }), workspaceName);
      await expect(names).toHaveText(["Shared newest", "Shared oldest renamed"]);
      await dialog.getByRole("searchbox", { name: "Search sessions" }).fill("no matching archive");
      await expect(dialog.getByText("No Session matches the current filter.", { exact: true })).toBeVisible();
      await expect(dialog.getByText("No Session is archived.", { exact: true })).toHaveCount(0);
      await dialog.getByRole("searchbox", { name: "Search sessions" }).fill("");
      await expect(names).toHaveText(["Shared newest", "Shared oldest renamed"]);
      await dialog.locator(".session-management-row").filter({ hasText: "Shared newest" }).getByRole("button", { name: "Open", exact: true }).click();
      await expect(page.locator(".task-head-title")).toContainText("Shared newest");
      await expect(page.locator(".composer textarea")).toBeDisabled();
    } finally {
      await product.api(`/api/projects/${second.project.id}`, { confirmationId: second.project.id }, "DELETE");
      await product.api(`/api/sessions/${outside.id}`, { confirmationId: outside.id }, "DELETE");
    }
  });
});
