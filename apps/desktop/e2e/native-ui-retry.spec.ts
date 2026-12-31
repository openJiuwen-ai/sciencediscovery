/**
 * E2E-META
 * Purpose: Verify ui retry through the Electron shell.
 * Steps:
 *   1. Verify that twenty real main-frame connection refusals exhaust into loading error and one manual retry recovers the actual Desktop.
 * Environment: Native Windows Electron and an isolated local product stack. JiuwenSwarm is attached when the system fixture starts.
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
import { test, expect } from "./native-ui-gate.fixture.js";

test("R2-APP-004 twenty real main-frame connection refusals exhaust into loading error and one manual retry recovers the actual Desktop", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:windows", "@arch:amd64", "@model:mock", "@mocked"], annotation: [{ type: "case", description: "R2-APP-004" }, { type: "boundary_fixture", description: "An owned UI transport listener closes after the real main-process HTTP probe. Actual native main-frame ERR_CONNECTION_REFUSED events and production 1s/2s timers run; no events or clocks are injected." }] }, async ({ native, uiGate, product }) => {
  test.setTimeout(180_000);
  await expect.poll(() => native.app.evaluate((_electron, origin) => (globalThis as any).round2Fetches.filter((entry: any) => entry.url === `${origin}/`).length, uiGate.origin)).toBeGreaterThanOrEqual(2);
  const startedAt = Date.now(); await uiGate.start(200, true);
  const file = resolve(native.userData, "logs", "shell.log");
  await expect.poll(async () => readFile(file, "utf8"), { timeout: 15_000 }).toContain("retry #1 in 1000ms");
  await expect.poll(async () => readFile(file, "utf8"), { timeout: 110_000 }).toContain("ui origin still refusing after 20 retries");
  expect(Date.now() - startedAt).toBeGreaterThanOrEqual(35_000);
  await expect.poll(() => native.renderer(() => location.pathname.endsWith("loading.html"))).toBe(true);
  await expect.poll(() => native.renderer(() => document.querySelector("#boot")?.classList.contains("is-error"))).toBe(true);
  expect(await native.renderer(() => document.querySelector<HTMLElement>("#actions")?.hidden)).toBe(false);
  expect(await native.renderer(() => Boolean(document.querySelector("#token-input")))).toBe(false);
  const before = await readFile(file, "utf8");
  const retries = [...before.matchAll(/retry #(\d+) in (\d+)ms/g)].map(match => ({ retry: Number(match[1]), delay: Number(match[2]) }));
  expect(retries).toEqual(Array.from({ length: 20 }, (_, index) => ({ retry: index + 1, delay: index < 2 ? 1000 : 2000 })));
  const failedUrls = [...before.matchAll(/\[renderer:load-fail\] -102 .* (http:\/\/[^\s]+)/g)].map(match => match[1]);
  expect(failedUrls.length).toBeGreaterThanOrEqual(20);
  expect(failedUrls.every(url => url === `${uiGate.origin}/#token=${encodeURIComponent(product.token)}`)).toBe(true);
  const flows = (before.match(/startupFlow-enter/g) || []).length;
  await uiGate.start(404);
  await native.renderer(() => { const retry = document.querySelector<HTMLButtonElement>("#retry"); if (!retry) { throw new Error("Expected renderer element " + "#retry"); } retry.click(); retry.click(); });
  await expect.poll(() => native.renderer(() => Boolean(document.querySelector(".app-shell"))), { timeout: 30_000 }).toBe(true);
  expect((await readFile(file, "utf8")).match(/startupFlow-enter/g)?.length).toBe(flows + 1);
  expect(await native.renderer(() => localStorage.getItem("sciencediscovery-token"))).toBe(product.token);
  expect(await native.renderer(() => location.hash)).toBe("");
});
