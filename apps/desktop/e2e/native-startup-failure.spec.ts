/**
 * E2E-META
 * Purpose: Verify startup failure through the Electron shell.
 * Steps:
 *   1. Verify that an actual shell-owned child exits before health and a repaired real bootstrap retries into the workspace.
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

test.use({ stackBehavior: "exit" });
test("R2-APPC-110 an actual shell-owned child exits before health and a repaired real bootstrap retries into the workspace", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:windows", "@arch:amd64", "@model:mock", "@mocked"], annotation: [{ type: "case", description: "R2-APPC-110" }, { type: "boundary_fixture", description: "Only stack bootstrap is owned protocol: its actual process exits23 before binding, then a repaired process forwards production API health. Native lifecycle, logs, retry UI and token handoff are production." }] }, async ({ native, ownedStack, product }) => {
  // The worker's product stack is shared with the journeys that ran earlier in it, so compare against its own state.
  const projectsBefore = await product.api("/api/projects");
  await expect.poll(() => native.renderer(() => document.querySelector("#stage")?.textContent ?? "")).toContain("退出码 23");
  const child = (await ownedStack.children())[0]; expect(child).toBeTruthy(); expect(() => process.kill(child.pid, 0)).toThrow();
  expect(await native.renderer(() => location.pathname.endsWith("loading.html"))).toBe(true);
  expect(await native.renderer(() => document.querySelector("#boot")?.classList.contains("is-error"))).toBe(true);
  expect(await native.renderer(() => document.querySelector<HTMLElement>("#actions")?.hidden)).toBe(false);
  expect(await native.renderer(() => Boolean(document.querySelector("#token-input")))).toBe(false);
  await ownedStack.repair();
  await native.renderer(() => { const retry = document.querySelector<HTMLButtonElement>("#retry"); if (!retry) { throw new Error("Expected renderer element " + "#retry"); } retry.click(); retry.click(); });
  await expect.poll(() => native.renderer(() => Boolean(document.querySelector(".app-shell"))), { timeout: 30_000 }).toBe(true);
  expect((await ownedStack.children()).length).toBe(2);
  expect(await native.renderer(() => localStorage.getItem("sciencediscovery-token"))).toBe(product.token);
  expect(await product.api("/api/projects")).toEqual(projectsBefore);
});
