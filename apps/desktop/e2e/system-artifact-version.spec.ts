/**
 * E2E-META
 * Purpose: Verify artifact version through the Desktop product flow.
 * Steps:
 *   1. Verify that latest artifact version selection rejects delayed old content and errors across producer Sessions.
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

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { test, expect } from "./system-fixture.js";

test("R2-APPC-073 latest artifact version selection rejects delayed old content and errors across producer Sessions", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"], annotation: [{ type: "case", description: "R2-APPC-073" }, { type: "boundary_fixture", description: "API stopped for explicitly labelled historical report-version migration through actual SessionStore/CAS, then restarted. Only original HTTP delivery is delayed/aborted; content, paths, producer and reference aliases are persisted real records." }] }, async ({ page, product, workspace }) => {
  await product.api(`/api/sessions/${workspace.sessionId}`, { title: "Version producer current" }, "PATCH");
  const other = await product.api(`/api/projects/${workspace.id}/sessions`, { title: "Version producer historical" });
  process.kill(product.pid, "SIGTERM");
  await expect.poll(async () => { try { await product.api("/health"); return false; } catch { return true; } }).toBe(true);
  const storeModule = pathToFileURL(resolve("services/api/dist/store.js")).href, casModule = pathToFileURL(resolve("packages/cas/dist/index.js")).href;
  const source = `import {SessionStore} from ${JSON.stringify(storeModule)}; import {CasStore} from ${JSON.stringify(casModule)};
const store=new SessionStore(${JSON.stringify(product.data)}); await store.load(); const cas=new CasStore(store.dataDir); const result=[];
try { let previous; for(const version of [1,2,3]) { const sessionId=version===1?${JSON.stringify(other.id)}:${JSON.stringify(workspace.sessionId)};
 const run=await store.createSessionRun({sessionId,prompt:'Historical owned producer '+version,settingsSnapshot:store.resolveRuntimeSettings(sessionId).effective}); await store.updateSessionRun(sessionId,run.id,{status:'completed',finishedAt:new Date().toISOString()});
 const content='# Owned version '+version+'\\nExact body for version '+version+' [version'+version+'ref]\\n';
 const saved=await store.createArtifactVersion({sessionId,logicalName:'owned-version-chain.md',sourcePath:'reports/version-'+version+'.md',kind:'markdown',mediaType:'text/markdown',origin:'llm_declared',turnId:run.id,content:await cas.put(content),references:[{kind:'evidence',id:'owned-historical-reference-'+version,label:'version'+version+'ref',sessionId}],...(previous?{artifactId:previous.artifact.id,baseVersionId:previous.version.id}:{})}); previous=saved;result.push(saved);
 } console.log(JSON.stringify(result)); } finally {store.close();}`;
  const seeded = JSON.parse((await promisify(execFile)(process.execPath, ["--input-type=module", "--eval", source])).stdout);
  await product.restartApi();
  const versions = seeded.map((row: any) => row.version); expect(versions.map((row: any) => row.version)).toEqual([1, 2, 3]);
  let releaseV3!: () => void, heldV3 = false, deliveredV3 = false, holdV2 = false, heldV2 = false, releaseV2!: () => void, deliveredV2 = false;
  const v3gate = new Promise<void>(done => { releaseV3 = done; }), v2gate = new Promise<void>(done => { releaseV2 = done; });
  const v3endpoint = `**/api/sessions/${workspace.sessionId}/artifact-versions/${versions[2].id}/content`, v2endpoint = `**/api/sessions/${workspace.sessionId}/artifact-versions/${versions[1].id}/content`;
  await page.route(v3endpoint, async route => { const actual = await route.fetch(); expect(actual.ok()).toBe(true); heldV3 = true; await v3gate; await route.fulfill({ response: actual }); deliveredV3 = true; });
  await page.route(v2endpoint, async route => { if (!holdV2) { return route.continue(); } heldV2 = true; await v2gate; await route.abort("failed"); deliveredV2 = true; });
  const frame = () => page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  const pick = async (version: number) => { await page.locator(".doc-version-button").click(); await page.getByRole("menuitemradio").filter({ has: page.locator("span", { hasText: new RegExp(`^v${version}$`) }) }).click(); };
  try {
    await page.reload(); await expect(page.locator(".app-shell")).toBeVisible();
    if (await page.getByRole("button", { name: "Show sidebar", exact: true }).isVisible()) await page.getByRole("button", { name: "Show sidebar", exact: true }).click();
    await page.locator(".side-session").filter({ hasText: "Version producer current" }).click();
    if (!await page.locator(".panel-group-tab").filter({ hasText: "Artifacts" }).isVisible()) await page.getByRole("button", { name: "Workspace panel", exact: true }).click();
    await page.locator(".panel-group-tab").filter({ hasText: "Artifacts" }).click();
    const group = page.locator(".panel-output-head").filter({ hasText: "Version producer historical" });
    if (await group.getAttribute("aria-expanded") === "false") await group.click();
    await page.locator(".panel-list-row").filter({ hasText: "owned-version-chain.md" }).click(); await expect.poll(() => heldV3).toBe(true);
    await pick(2); await expect(page.locator(".doc-body .text")).toContainText("Exact body for version 2");
    await expect(page.locator(".doc-tab.is-active .doc-tab-label")).toHaveAttribute("title", "reports/version-2.md"); await expect(page.getByRole("button", { name: "version2ref", exact: true })).toBeVisible();
    releaseV3(); await expect.poll(() => deliveredV3).toBe(true); await frame();
    await expect(page.locator(".doc-body .text")).toContainText("Exact body for version 2"); await expect(page.getByRole("button", { name: "version3ref", exact: true })).toHaveCount(0);
    // Start a second v2 read, then select the historical foreign-session v1
    // before the v2 transport failure reaches React.
    await pick(1); await expect(page.locator(".doc-body .text")).toContainText("Exact body for version 1"); holdV2 = true; await pick(2); await expect.poll(() => heldV2).toBe(true);
    await page.locator(".doc-version-button").click(); const v1 = page.getByRole("menuitemradio").filter({ has: page.locator("span", { hasText: /^v1$/ }) }); await expect(v1).toContainText("Version producer historical"); await v1.click();
    await expect(page.locator(".doc-body .text")).toContainText("Exact body for version 1"); await expect(page.locator(".doc-tab.is-active .doc-tab-label")).toHaveAttribute("title", "reports/version-1.md"); await expect(page.getByRole("button", { name: "version1ref", exact: true })).toBeVisible();
    releaseV2(); await expect.poll(() => deliveredV2).toBe(true); await frame();
    await expect(page.locator(".doc-body .text")).toContainText("Exact body for version 1"); await expect(page.locator(".doc-version-button")).toHaveText("v1"); await expect(page.locator(".doc-tab")).toHaveCount(1); await expect(page.getByRole("button", { name: "version2ref", exact: true })).toHaveCount(0);
    expect((await product.api(`/api/sessions/${workspace.sessionId}/artifact-outputs`)).some((output: any) => output.artifact.id === seeded[0].artifact.id)).toBe(true);
  } finally { releaseV3(); releaseV2(); await page.unroute(v3endpoint); await page.unroute(v2endpoint); }
});
