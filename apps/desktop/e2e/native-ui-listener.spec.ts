/**
 * E2E-META
 * Purpose: Verify ui listener through the Electron shell.
 * Steps:
 *   1. Verify that a real healthy API keeps native loading while UI refuses connections then either a 401 or 404 bound probe opens the actual Desktop.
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

import { test, expect } from "./native-ui-gate.fixture.js";

test("R2-APP-003 a real healthy API keeps native loading while UI refuses connections then either a 401 or 404 bound probe opens the actual Desktop", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:windows", "@arch:amd64", "@model:mock", "@mocked"], annotation: [{ type: "case", description: "R2-APP-003" }, { type: "boundary_fixture", description: "The UI listener is initially genuinely unbound; after two observed real main-process fetch attempts it binds a transparent UI proxy, whose first real HTTP probe returns 401/404 before forwarding actual Desktop and API bytes." }] }, async ({ native, product, uiGate }) => {
  // The worker's product stack is shared with the journeys that ran earlier in it, so compare against its own state.
  const projectsBefore = await product.api("/api/projects");
  for (const [index, status] of [401, 404].entries()) {
    if (index > 0) { await uiGate.stop(); await native.restart(); }
    expect(await product.api("/api/projects")).toEqual(projectsBefore);
    await expect.poll(() => native.app.evaluate((_electron, ui) => (globalThis as any).round2Fetches.filter((entry: any) => entry.url === `${ui}/`).length, uiGate.origin)).toBeGreaterThanOrEqual(2);
    expect(await native.renderer(() => location.pathname.endsWith("loading.html"))).toBe(true);
    expect(await native.renderer(() => Boolean(document.querySelector(".app-shell")))).toBe(false);
    await uiGate.start(status);
    await expect.poll(() => native.renderer(() => Boolean(document.querySelector(".app-shell"))), { timeout: 30_000 }).toBe(true);
    expect(await native.renderer(() => location.origin)).toBe(uiGate.origin);
    expect(await native.renderer(() => location.hash)).toBe("");
    expect(await native.renderer(() => localStorage.getItem("sciencediscovery-token"))).toBe(product.token);
    expect(await native.renderer(async () => (await fetch("/api/projects", { headers: { authorization: `Bearer ${localStorage.getItem("sciencediscovery-token")}` } })).status)).toBe(200);
  }
  expect(uiGate.statuses).toEqual([401, 404]);
});
