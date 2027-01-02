/**
 * E2E-META
 * Purpose: Verify startup progress through the Electron shell.
 * Steps:
 *   1. Verify that late real child unpack logs cannot regress the API stage and only its actual exit exposes one retry.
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

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test, expect } from "./native-owned-stack.fixture.js";

test.use({ stackBehavior: "progress-fail" });
test("R2-APPC-028 late real child unpack logs cannot regress the API stage and only its actual exit exposes one retry", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:windows", "@arch:amd64", "@model:mock", "@mocked"], annotation: [{ type: "case", description: "R2-APPC-028" }, { type: "boundary_fixture", description: "An actual shell-owned bootstrap process emits real stdout/stderr stage lines in controlled order and later exits29; native loading-stage parsing, monotonic state and retry stay production." }] }, async ({ native, ownedStack }) => {
  const file = resolve(native.userData, "logs/shell.log");
  await expect.poll(async () => readFile(file, "utf8")).toContain("unpacking delayed owned package");
  await expect.poll(() => native.renderer(() => document.querySelector("#stage")?.textContent ?? "")).toContain("主服务");
  expect(await native.renderer(() => document.querySelector("#boot")?.classList.contains("is-error"))).toBe(false);
  expect(await native.renderer(() => document.querySelector<HTMLElement>("#actions")?.hidden)).toBe(true);
  await ownedStack.fail(); await expect.poll(() => native.renderer(() => document.querySelector("#stage")?.textContent ?? "")).toContain("退出码 29");
  expect(await native.renderer(() => document.querySelector<HTMLElement>("#actions")?.hidden)).toBe(false);
  await ownedStack.repair(); await native.renderer(() => { const retry = document.querySelector<HTMLButtonElement>("#retry"); if (!retry) { throw new Error("Expected renderer element " + "#retry"); } retry.click(); retry.click(); });
  await expect.poll(() => native.renderer(() => Boolean(document.querySelector(".app-shell"))), { timeout: 30_000 }).toBe(true);
  expect((await ownedStack.children()).length).toBe(2);
});
