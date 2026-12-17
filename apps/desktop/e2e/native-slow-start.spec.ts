/**
 * E2E-META
 * Purpose: Verify slow start through the Electron shell.
 * Steps:
 *   1. Verify that a real shell-owned child survives the initial health budget and its later real API readiness opens the workspace without respawning.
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

test("R2-APP-006 a real shell-owned child survives the initial health budget and its later real API readiness opens the workspace without respawning", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:windows", "@arch:amd64", "@model:mock", "@mocked"], annotation: [{ type: "case", description: "R2-APP-006" }, { type: "boundary_fixture", description: "Only the spawned stack bootstrap/health timing is a local protocol: the actual shell creates and owns a real child process; its released health forwards the real production API, and the actual Desktop/API/Store run unchanged." }] }, async ({ native, ownedStack, product }) => {
  await expect.poll(async () => (await ownedStack.children()).length).toBe(1);
  const child = (await ownedStack.children())[0]; expect(() => process.kill(child.pid, 0)).not.toThrow();
  await expect.poll(() => native.renderer(() => document.querySelector("#stage")?.textContent ?? "")).toContain("后端启动较慢");
  await expect.poll(async () => native.renderer(() => ({ file: location.pathname.endsWith("loading.html"), error: document.querySelector("#boot")?.classList.contains("is-error"), actions: document.querySelector<HTMLElement>("#actions")?.hidden }))).toEqual({ file: true, error: false, actions: true });
  // A real 1500ms startup budget must actually have expired before release.
  await expect.poll(async () => Date.now() - child.startedAt).toBeGreaterThan(1800);
  expect((await ownedStack.children()).map(entry => entry.pid)).toEqual([child.pid]);
  await ownedStack.release();
  await expect.poll(() => native.renderer(() => Boolean(document.querySelector(".app-shell"))), { timeout: 30_000 }).toBe(true);
  expect((await ownedStack.children()).map(entry => entry.pid)).toEqual([child.pid]);
  expect(() => process.kill(child.pid, 0)).not.toThrow();
  expect(await native.renderer(() => localStorage.getItem("sciencediscovery-token"))).toBe(product.token);
  expect(await native.renderer(() => location.hash)).toBe("");
  expect(await native.renderer(() => Boolean(document.querySelector("#token-input")))).toBe(false);
});
