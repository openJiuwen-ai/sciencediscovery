/**
 * E2E-META
 * Purpose: Verify signin cancel through the Electron shell.
 * Steps:
 *   1. Verify that cancelling a native sign-in while its real begin reply is held never opens the late URL and the next flow signs in.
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

import { test, expect } from "./native-signin-fixture.js";

test("R2-APP-013 cancelling a native sign-in while its real begin reply is held never opens the late URL and the next flow signs in", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:windows", "@arch:amd64", "@model:mock", "@mocked"], annotation: [{ type: "case", description: "R2-APP-013" }, { type: "boundary_fixture", description: "A transparent IPC reply barrier holds the real production begin result after the real loopback listener starts; the handler and reply are not synthesized. Account HTTP protocol alone is local." }] }, async ({ native, accounts }) => {
  accounts.starts.length = 0; accounts.exchanged.length = 0;
  await native.app.evaluate(() => { (globalThis as any).round2HoldSignInBegin = true; });
  try {
    await native.renderer(() => { const button = document.querySelector<HTMLButtonElement>(".rail-user"); if (!button) { throw new Error("Expected renderer button " + ".rail-user"); } button.click(); });
    await expect.poll(() => native.renderer(() => Boolean(document.querySelector(".account-signin")))).toBe(true);
    await native.renderer(() => { const button = document.querySelector<HTMLButtonElement>(".account-signin"); if (!button) { throw new Error("Expected renderer button " + ".account-signin"); } button.click(); });
    await expect.poll(() => native.app.evaluate(() => (globalThis as any).round2SignInBegins.length)).toBe(1);
    const firstBegin = await native.app.evaluate(() => (globalThis as any).round2SignInBegins[0]);
    const first = firstBegin.callbackUrl;
    expect(new URL(first).pathname).toBe(`/callback/${firstBegin.flowId}`);
    expect((await fetch(first, { signal: AbortSignal.timeout(2000) })).status).toBe(200);
    await expect.poll(() => native.renderer(() => Boolean(document.querySelector(".account-secondary")))).toBe(true);
    await native.renderer(() => { const button = document.querySelector<HTMLButtonElement>(".account-secondary"); if (!button) { throw new Error("Expected renderer button " + ".account-secondary"); } button.click(); });
    await expect.poll(() => native.renderer(() => Boolean(document.querySelector(".account-signin")))).toBe(true);
    await expect.poll(() => native.app.evaluate(() => (globalThis as any).round2SignInCancels)).toBe(1);
    await expect.poll(() => fetch(first, { signal: AbortSignal.timeout(1000) }).then(() => false).catch(() => true)).toBe(true);
    expect(accounts.starts).toEqual([]); expect(accounts.exchanged).toEqual([]);
    await native.app.evaluate(() => { (globalThis as any).round2HoldSignInBegin = false; (globalThis as any).round2ReleaseSignInBegin(); });
    await expect.poll(() => native.app.evaluate(() => (globalThis as any).round2SignInCancels)).toBe(2);
    expect(accounts.starts).toEqual([]);
    await native.renderer(() => { const button = document.querySelector<HTMLButtonElement>(".account-signin"); if (!button) { throw new Error("Expected renderer button " + ".account-signin"); } button.click(); });
    await expect.poll(() => accounts.starts.length).toBe(1);
    const current = new URL(accounts.starts[0]); expect(current.href).not.toBe(first);
    current.pathname = current.pathname.replace("/callback/", "/result/");
    const accepted = await fetch(current, { method: "POST", headers: { origin: current.origin, "content-type": "application/json" }, body: JSON.stringify({ ticket: accounts.ticket }) });
    expect(accepted.status).toBe(200);
    await expect.poll(() => native.renderer(() => document.querySelector(".account-hero h1")?.textContent)).toBe("Owned native account");
    expect(accounts.exchanged).toEqual([accounts.ticket]);
    expect(await native.renderer(() => Boolean(document.querySelector(".account-signin-pending")))).toBe(false);
  } finally {
    await native.app.evaluate(() => { (globalThis as any).round2HoldSignInBegin = false; (globalThis as any).round2ReleaseSignInBegin?.(); });
    await native.renderer(() => (window as any).sdShell.accountSignIn.cancel());
  }
});
