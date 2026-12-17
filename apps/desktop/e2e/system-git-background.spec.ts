/**
 * E2E-META
 * Purpose: Verify git background through the Desktop product flow.
 * Steps:
 *   1. Verify that real background Git import resumes across reload and retries only the created-skill enable phase.
 *   2. Also verify that a real API restart makes the old Git job 404, clears its watcher and permits a new import.
 * Environment: Desktop Chromium with a loopback Control API and an isolated Store. JiuwenSwarm is attached when the system fixture starts.
 * Type: mocked
 * LLM: Deterministic local model responses when a test sends a turn.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: Owned loopback Git service and local git.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, app state and temporary files.
 */

import { test, expect } from "./skill-adapter.fixture.js";
import type { Locator, Page } from "@playwright/test";

const tags = ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"];
const storage = "sciencediscovery.desktop.gitSkillImportJob";
async function inspect(page: Page, settings: Locator, url: string, names: string[]) {
  await settings.getByRole("button", { name: "Add skill", exact: true }).click(); await page.getByRole("menuitem", { name: "Import from GitHub", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Import from GitHub", exact: true });
  await dialog.getByRole("textbox", { name: "Repository URL", exact: true }).fill(url); await dialog.getByRole("button", { name: "Inspect", exact: true }).click();
  await expect(dialog.locator(".skill-candidate").first()).toBeVisible({ timeout: 30_000 });
  if (names.length < await dialog.locator(".skill-candidate").count()) await dialog.getByRole("checkbox", { name: "Select all", exact: true }).uncheck();
  for (const name of names) await dialog.locator(".skill-candidate").filter({ hasText: name }).getByRole("checkbox").check();
  return dialog;
}

test("R2-APP-018 real background Git import resumes across reload and retries only the created-skill enable phase", { tag: tags, annotation: { type: "case", description: "R2-APP-018" } }, async ({ page, product, git, skillAdapter, openSettings }) => {
  const existing = await product.api("/api/skills", { name: "owned-page-0000", description: "Existing disabled skill", instructions: "Existing update target" });
  skillAdapter.skills.set(existing.id, { skillId: existing.id, name: existing.id, enabled: false, source: "sciencediscovery" }); skillAdapter.failEnable = true;
  const posts: any[] = [], enables: string[] = [], resumedReads: string[] = []; let jobId = "", reloading = false;
  let release!: () => void; const gate = new Promise<void>(done => { release = done; });
  const endpoint = "**/api/skills/import-git/jobs/*";
  page.on("request", request => { const path = new URL(request.url()).pathname; if (request.method() === "POST" && path === "/api/skills/import-git/jobs") { posts.push(request.postDataJSON()); } if (request.method() === "PUT" && path.includes("/skills-by-id/")) { enables.push(decodeURIComponent(path.split("/").at(-1)!)); } if (reloading && request.method() === "GET" && path.endsWith(jobId)) { resumedReads.push(path); } });
  await page.route(endpoint, async route => { if (route.request().method() !== "GET" || reloading) { return route.continue(); } await gate; await route.continue().catch(() => {}); });
  try {
    const settings = await openSettings("Skills"), dialog = await inspect(page, settings, git.paged.url, ["owned-page-0000", "owned-page-0001"]);
    const started = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === "/api/skills/import-git/jobs");
    await dialog.getByRole("button", { name: "Import 2 selected", exact: true }).click(); const initial = await (await started).json(); jobId = initial.id; expect(["queued", "running"]).toContain(initial.status);
    await expect.poll(() => page.evaluate(key => sessionStorage.getItem(key), storage)).toBe(jobId);
    await page.keyboard.press("Escape"); await page.keyboard.press("Escape"); reloading = true; await page.reload(); release(); await expect(page.locator(".app-shell")).toBeVisible();
    await expect.poll(() => resumedReads.length).toBeGreaterThan(0);
    await expect.poll(async () => (await product.api(`/api/skills/import-git/jobs/${jobId}`)).status, { timeout: 30_000 }).toBe("done");
    const job = await product.api(`/api/skills/import-git/jobs/${jobId}`); expect(job.failures).toEqual([]); expect(job.imported).toEqual(expect.arrayContaining([{ id: existing.id, created: false }, { id: "owned-page-0001", created: true }]));
    const reopened = await openSettings("Skills"), error = reopened.locator(".skill-toast.is-error").filter({ hasText: "owned enable unavailable" }); await expect(error).toBeVisible();
    expect(enables.length).toBeGreaterThan(0); expect(enables.every(id => id === "owned-page-0001")).toBe(true); expect(skillAdapter.skills.get(existing.id)!.enabled).toBe(false);
    const before = enables.length; skillAdapter.failEnable = false; await error.getByRole("button", { name: "Retry", exact: true }).click();
    await expect.poll(() => skillAdapter.skills.get("owned-page-0001")?.enabled).toBe(true); expect(enables.length).toBe(before + 1); expect(posts).toHaveLength(1);
    expect(JSON.stringify(await product.api(`/api/skills/${existing.id}/skill-md`))).toContain("Use only owned fixture data.");
    await expect.poll(() => page.evaluate(key => sessionStorage.getItem(key), storage), { timeout: 15_000 }).toBe(null); await expect(reopened.locator(".skill-toast")).toHaveCount(0);
  } finally { release(); skillAdapter.failEnable = false; await page.unroute(endpoint); for (const id of [existing.id, "owned-page-0001"]) await product.api(`/api/skills/${id}`, undefined, "DELETE").catch(() => {}); }
});

test("R2-APP-019 a real API restart makes the old Git job 404, clears its watcher and permits a new import", { tag: tags, annotation: [{ type: "case", description: "R2-APP-019" }, { type: "boundary_fixture", description: "Actual API process restart discards its in-memory job, producing a genuine public404. No fabricated job response or fake storage cleanup; retained packages remain real." }] }, async ({ page, product, git, openSettings }) => {
  const posts: string[] = [], polls: string[] = []; let release!: () => void; const gate = new Promise<void>(done => { release = done; }); let blocking = true;
  const endpoint = "**/api/skills/import-git/jobs/*";
  await page.route(endpoint, async route => { if (route.request().method() !== "GET") { return route.continue(); } polls.push(new URL(route.request().url()).pathname); if (blocking) { await gate; } return route.continue(); });
  page.on("request", request => { if (request.method() === "POST" && new URL(request.url()).pathname === "/api/skills/import-git/jobs") posts.push(request.postData()!); });
  try {
    const settings = await openSettings("Skills"), dialog = await inspect(page, settings, git.first.url, ["owned-first-only"]);
    const started = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === "/api/skills/import-git/jobs");
    await dialog.getByRole("button", { name: "Import 1 selected", exact: true }).click(); const initial = await (await started).json(); expect(["queued", "running"]).toContain(initial.status);
    await expect.poll(() => page.evaluate(key => sessionStorage.getItem(key), storage)).toBe(initial.id); await page.keyboard.press("Escape");
    await product.restartApi(); blocking = false; const absent = page.waitForResponse(response => new URL(response.url()).pathname.endsWith(`/jobs/${initial.id}`) && response.status() === 404); release(); await absent;
    await expect.poll(() => page.evaluate(key => sessionStorage.getItem(key), storage)).toBe(null); await expect(settings.locator(".skill-toast.is-progress")).toHaveCount(0);
    const count = polls.filter(path => path.endsWith(initial.id)).length; await page.waitForTimeout(2_200); expect(polls.filter(path => path.endsWith(initial.id))).toHaveLength(count);
    const nextDialog = await inspect(page, settings, git.second.url, ["owned-second-only"]);
    const second = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === "/api/skills/import-git/jobs"); await nextDialog.getByRole("button", { name: "Import 1 selected", exact: true }).click(); const next = await (await second).json(); expect(next.id).not.toBe(initial.id);
    await expect.poll(async () => (await product.api(`/api/skills/import-git/jobs/${next.id}`)).status, { timeout: 30_000 }).toBe("done"); expect(posts).toHaveLength(2);
    expect((await product.api("/api/skills")).some((skill: any) => skill.id === "owned-second-only")).toBe(true);
  } finally { blocking = false; release(); await page.unroute(endpoint); for (const id of ["owned-first-only", "owned-second-only"]) await product.api(`/api/skills/${id}`, undefined, "DELETE").catch(() => {}); }
});
