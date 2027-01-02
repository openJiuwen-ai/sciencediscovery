/**
 * E2E-META
 * Purpose: Verify stack recovery through the Electron shell.
 * Steps:
 *   1. Verify that the actual shell restarts its first dead owned child once then releases its single-instance lock after a second death.
 * Environment: Native Windows Electron and an isolated local product stack. The shell launches an owned bootstrap process with controlled readiness. JiuwenSwarm is attached when the system fixture starts.
 * Type: mocked
 * LLM: Deterministic local model responses when a test sends a turn.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: No external service calls required.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, app state and temporary files.
 */

import { test, expect } from "./native-owned-stack.fixture.js";

test("R2-APP-007 the actual shell restarts its first dead owned child once then releases its single-instance lock after a second death", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:windows", "@arch:amd64", "@model:mock", "@mocked"], annotation: [{ type: "case", description: "R2-APP-007" }, { type: "boundary_fixture", description: "The actual shell spawns and watches actual owned bootstrap processes, killed only by their captured owned PIDs. Their healthy transport forwards the real production API; the main restart budget and single-instance lock are production." }] }, async ({ native, ownedStack }) => {
  await ownedStack.release(); await expect.poll(() => native.renderer(() => Boolean(document.querySelector(".app-shell"))), { timeout: 30_000 }).toBe(true);
  const pid = await native.app.evaluate(() => process.pid), first = (await ownedStack.children())[0];
  expect(first.pid).toBeGreaterThan(0); process.kill(first.pid, "SIGKILL");
  await expect.poll(async () => (await ownedStack.children()).length, { timeout: 30_000 }).toBe(2);
  await expect.poll(() => native.renderer(() => Boolean(document.querySelector(".app-shell"))), { timeout: 30_000 }).toBe(true);
  const second = (await ownedStack.children())[1]; expect(second.pid).not.toBe(first.pid); process.kill(second.pid, "SIGKILL");
  await expect.poll(() => native.renderer(() => document.querySelector("#stage")?.textContent ?? ""), { timeout: 30_000 }).toContain("自动重启未能恢复");
  expect((await ownedStack.children()).length).toBe(2);
  expect(await native.app.evaluate(() => process.pid)).toBe(pid);
  const fresh = await native.launchIndependent(); expect(await fresh.evaluate(() => process.pid)).not.toBe(pid);
  await expect.poll(() => fresh.evaluate(async ({ BrowserWindow }) => Boolean(await BrowserWindow.getAllWindows()[0]!.webContents.executeJavaScript('document.querySelector(".app-shell")'))), { timeout: 30_000 }).toBe(true);
  expect((await ownedStack.children()).length).toBe(3);
});
