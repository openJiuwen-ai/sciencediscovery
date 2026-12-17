/**
 * E2E-META
 * Purpose: Verify signin refusal through the Electron shell.
 * Steps:
 *   1. Verify that native sign-in refuses illegal protocols and an OS open failure clears the current flow before a successful retry.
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

test("R2-APPC-015 native sign-in refuses illegal protocols and an OS open failure clears the current flow before a successful retry", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:windows", "@arch:amd64", "@model:mock", "@mocked"], annotation: [{ type: "case", description: "R2-APPC-015" }, { type: "boundary_fixture", description: "The external OS openExternal dependency rejects once; real native IPC handlers, callback listener, UI and preload remain unchanged, then the real system browser opens the owned account protocol." }] }, async ({ native, accounts }) => {
  accounts.starts.length = 0; accounts.exchanged.length = 0;
  await native.app.evaluate(({ shell }) => {
    (globalThis as any).round2OriginalExternal = shell.openExternal;
    (globalThis as any).round2ExternalCalls = [];
    (globalThis as any).round2ExternalRefuse = true;
    shell.openExternal = async (url, options) => {
      (globalThis as any).round2ExternalCalls.push(url);
      if ((globalThis as any).round2ExternalRefuse) throw new Error("Owned OS browser launch failure");
      return (globalThis as any).round2OriginalExternal.call(shell, url, options);
    };
  });
  try {
    const rejected = await native.renderer(async () => {
      const errors = [];
      for (const url of ["file:///C:/owned-forbidden.txt", "javascript:document.title='forbidden'"]) {
        try { await (window as any).sdShell.accountSignIn.open(url); errors.push("accepted"); }
        catch (error) { errors.push(String(error)); }
      }
      return errors;
    });
    expect(rejected).toHaveLength(2); for (const error of rejected) expect(error).toContain("account sign-in URL must be http or https");
    expect(await native.app.evaluate(() => (globalThis as any).round2ExternalCalls)).toEqual([]);
    await native.renderer(() => { const button = document.querySelector<HTMLButtonElement>(".rail-user"); if (!button) { throw new Error("Expected renderer button " + ".rail-user"); } button.click(); });
    await expect.poll(() => native.renderer(() => Boolean(document.querySelector(".account-signin")))).toBe(true);
    await native.renderer(() => { const button = document.querySelector<HTMLButtonElement>(".account-signin"); if (!button) { throw new Error("Expected renderer button " + ".account-signin"); } button.click(); });
    await expect.poll(() => native.renderer(() => Boolean(document.querySelector(".account-signin-failed")))).toBe(true);
    expect(await native.renderer(() => Boolean(document.querySelector(".account-signin-pending")))).toBe(false);
    expect(accounts.starts).toEqual([]); expect(accounts.exchanged).toEqual([]);
    const old = await native.app.evaluate(() => (globalThis as any).round2SignInBegins[0].callbackUrl);
    await expect.poll(() => fetch(old, { signal: AbortSignal.timeout(1000) }).then(() => false).catch(() => true)).toBe(true);
    await native.app.evaluate(() => { (globalThis as any).round2ExternalRefuse = false; });
    await native.renderer(() => { const button = document.querySelector<HTMLButtonElement>(".account-signin-failed .account-signin"); if (!button) { throw new Error("Expected renderer button " + ".account-signin-failed .account-signin"); } button.click(); });
    await expect.poll(() => accounts.starts.length).toBe(1);
    const current = new URL(accounts.starts[0]); expect(current.href).not.toBe(old);
    current.pathname = current.pathname.replace("/callback/", "/result/");
    expect((await fetch(current, { method: "POST", headers: { origin: current.origin, "content-type": "application/json" }, body: JSON.stringify({ ticket: accounts.ticket }) })).status).toBe(200);
    await expect.poll(() => native.renderer(() => document.querySelector(".account-hero h1")?.textContent)).toBe("Owned native account");
    expect(accounts.exchanged).toEqual([accounts.ticket]);
    expect((await native.app.evaluate(() => (globalThis as any).round2ExternalCalls)).length).toBe(2);
  } finally { await native.app.evaluate(({ shell }) => { shell.openExternal = (globalThis as any).round2OriginalExternal; }); await native.renderer(() => (window as any).sdShell.accountSignIn.cancel()); }
});
