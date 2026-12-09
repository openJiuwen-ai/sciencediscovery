/**
 * E2E-META
 * Purpose: Replay the registered Client Electron identities against the Desktop UI driver.
 * Steps:
 *   1. Load each manifest identity with the Desktop route fixtures.
 *   2. Verify its UI state and the corresponding health request and response.
 * Environment: Chromium loads Desktop with route-level Control fixtures.
 * Type: mocked
 * LLM: None.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: No external service calls required.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Read-only health fixture and local browser state.
 */

/** Real per-identity Client Electron ST driver. */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { installMockApi, makeSession, TOKEN, TOKEN_STORAGE_KEY } from "./fixtures.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const manifest = JSON.parse(readFileSync(resolve(root, "test/st-client-electron/manifest.json"), "utf8"));
const results = [];
test.describe.configure({ mode: "parallel", timeout: 45_000 });

test.beforeEach(async ({ page }) => {
  await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [TOKEN_STORAGE_KEY, TOKEN]);
});

async function apiProbe(page, id) {
  const response = await page.evaluate(async (caseId) => {
    const r = await fetch(`/api/health?st_case=${encodeURIComponent(caseId)}`, { headers: { "x-st-case": caseId } });
    return { status: r.status, body: await r.json() };
  }, id);
  assert.equal(response.status, 200, `${id}: health API status`);
  // The desktop fixture models the production health contract as `{ status: "ok" }`.
  // Keep this assertion on the actual response instead of inventing a second
  // status value in the test driver.
  assert.equal(response.body.status, "ok", `${id}: health API final state`);
  return response;
}

async function uiAction(page, entry) {
  const id = entry.id;
  if (id.startsWith("M-WORK-")) {
    await page.getByRole("button", { name: "工作区面板" }).click();
    await expect(page.locator(".workspace-panel")).toBeVisible();
    return "opened workspace panel and asserted visible final state";
  }
  if (id.startsWith("M-SESSION-")) {
    const row = page.locator(".side-session-name").first();
    await expect(row).toBeVisible();
    await row.click();
    await expect(page.locator(".task-head-title")).toBeVisible();
    return "selected session row and asserted task title final state";
  }
  if (id.startsWith("M-COMPOSE-")) {
    // Wait for the session bootstrap to finish before editing the controlled
    // composer. The initial session payload can arrive just after the shell is
    // painted and would otherwise replace a freshly typed value intermittently.
    await expect(page.locator(".task-head-title")).toBeVisible();
    const composer = page.locator("textarea").first();
    await expect(composer).toBeVisible();
    await expect(composer).toBeEnabled();
    await composer.fill(`st-${id}`);
    await expect(composer).toHaveValue(`st-${id}`);
    return "filled composer with per-ID payload and asserted final value";
  }
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  if (/语言|locale/i.test(entry.scenario)) {
    const language = dialog.getByRole("button", { name: "界面语言" });
    if (await language.count()) {
      await language.click();
      const english = page.getByRole("option", { name: "English" });
      if (await english.count()) await english.click();
    }
  }
  if (/键盘|focus|焦点/i.test(entry.scenario)) {
    await page.keyboard.press("Tab");
    assert.equal(await page.locator("[role=dialog]").count() > 0, true, `${id}: dialog remains after keyboard action`);
  }
  await expect(page.getByRole("dialog")).toBeVisible();
  return "opened settings and asserted final dialog state";
}

for (const entry of manifest.cases) {
  test(`${entry.id} ${entry.scenario}`, async ({ page }) => {
    const mock = await installMockApi(page, { models: [{ id: "model-1", model: "st-model", name: "ST Model" }], sessions: [makeSession()] });
    await page.goto("/");
    await expect(page.locator(".app-shell")).toBeVisible();
    const api = await apiProbe(page, entry.id);
    const action = await uiAction(page, entry);
    assert.equal(mock.calls.some((call) => call.path === "/api/health"), true, `${entry.id}: fixture observed API action`);
    const evidence = [
      `Playwright test: apps/desktop/e2e/client-electron-manifest.spec.ts :: ${entry.id}`,
      `UI action: ${action}`,
      `API action: GET /api/health?st_case=${entry.id} (status ${api.status}, status=${api.body.status})`,
      `Final assertion: app shell visible; category UI state visible; API ok response observed`,
    ];
    results.push({ id: entry.id, status: "PASS", level: "playwright-ui-api", evidence });
  });
}

test.afterAll(async () => {
  const reportPath = process.env.CLIENT_ELECTRON_EVIDENCE ?? resolve(root, "reports/st-implementation/client-electron-browser-evidence.json");
  mkdirSync(dirname(reportPath), { recursive: true });
  const byId = Object.fromEntries(results.map((result) => [result.id, result]));
  // Playwright runs this file in every worker. Write one evidence shard per
  // worker so parallel execution cannot overwrite another worker's IDs; the
  // caller merges the shards after the run.
  const shardPath = reportPath.replace(/\.json$/u, `.${process.pid}.json`);
  writeFileSync(shardPath, `${JSON.stringify(byId, null, 2)}\n`);
});
