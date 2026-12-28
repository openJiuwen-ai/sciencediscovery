/**
 * E2E-META
 * Purpose: Verify signin callback through the Electron shell.
 * Steps:
 *   1. Verify that actual native sign-in rejects foreign origin and wrong nonce before exchanging exactly one current ticket.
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
import { test, expect } from "./native-signin-fixture.js";

test("R2-APP-014 actual native sign-in rejects foreign origin and wrong nonce before exchanging exactly one current ticket", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:windows", "@arch:amd64", "@model:mock", "@mocked"], annotation: [{ type: "case", description: "R2-APP-014" }, { type: "case", description: "R2-APPC-014" }, { type: "merged_case", description: "R2-APPC-014 is the same native sign-in chain as canonical R2-APP-014; one executable declaration, not an extra business scenario." }, { type: "boundary_fixture", description: "Only the downstream account HTTP protocol is local; real production UI, system-browser open, loopback listener, main/preload, API token verification and Windows DPAPI persistence run." }] }, async ({ native, product, accounts }) => {
  accounts.starts.length = 0; accounts.exchanged.length = 0;
  const ownedProject = await product.api("/api/projects", { name: "Native ticket never becomes a conversation message" });
  await native.renderer(() => {
    (window as any).round2SignInResults = [];
    (window as any).sdShell.accountSignIn.onResult((value: unknown) => (window as any).round2SignInResults.push(value));
    { const button = document.querySelector<HTMLButtonElement>(".rail-user"); if (!button) { throw new Error("Expected renderer button " + ".rail-user"); } button.click(); }
  });
  await expect.poll(() => native.renderer(() => Boolean(document.querySelector(".account-signin")))).toBe(true);
  await native.renderer(() => { const button = document.querySelector<HTMLButtonElement>(".account-signin"); if (!button) { throw new Error("Expected renderer button " + ".account-signin"); } button.click(); });
  await expect.poll(() => accounts.starts.length).toBe(1);
  const callback = new URL(accounts.starts[0]);
  expect(callback.hostname).toBe("127.0.0.1"); expect(callback.pathname).toMatch(/^\/callback\/[A-Za-z0-9_-]+$/);
  const flowId = callback.pathname.replace(/^\/callback\//, "");
  const endpoint = new URL(callback.href); endpoint.pathname = callback.pathname.replace("/callback/", "/result/");
  const post = (url: string, origin: string, ticket: string) => fetch(url, { method: "POST", headers: { origin, "sec-fetch-site": "same-origin", "content-type": "application/json" }, body: JSON.stringify({ ticket }), signal: AbortSignal.timeout(3000) });
  expect((await post(`${callback.origin}/result/owned-wrong-nonce`, callback.origin, "wrong-nonce-ticket")).status).toBe(404);
  expect((await post(endpoint.href, "https://foreign-owned.example", "foreign-origin-ticket")).status).toBe(403);
  expect(accounts.exchanged).toEqual([]);
  expect(await native.renderer(() => (window as any).round2SignInResults)).toEqual([]);
  expect((await post(endpoint.href, callback.origin, accounts.ticket)).status).toBe(200);
  await expect.poll(() => accounts.exchanged).toEqual([accounts.ticket]);
  await expect.poll(() => native.renderer(() => document.querySelector(".account-hero h1")?.textContent)).toBe("Owned native account");
  expect(await native.renderer(() => (window as any).round2SignInResults)).toEqual([{ flowId, ticket: accounts.ticket }]);
  expect(await native.renderer(() => localStorage.getItem("sciencediscovery-token"))).toBe(product.token);
  const persisted = await native.renderer(() => JSON.parse((window as any).sdShell.accountSessionStorage.getItem("sciencediscovery-session")));
  expect(persisted).toMatchObject({ displayName: "Owned native account", accessToken: accounts.accessToken, refreshToken: accounts.refreshToken });
  expect((await readFile(resolve(native.userData, "account-session.bin"), "utf8"))).not.toContain(accounts.refreshToken);
  const duplicate = await post(endpoint.href, callback.origin, "second-unconsumed-ticket").then(response => response.status).catch(() => 0);
  expect([0, 409]).toContain(duplicate); expect(accounts.exchanged).toEqual([accounts.ticket]);
  expect((await product.api(`/api/sessions/${ownedProject.firstSession.id}`)).messages).toEqual([]);
  for (const project of await product.api("/api/projects")) {
    for (const session of await product.api(`/api/projects/${project.id}/sessions`)) {
      const detail = await product.api(`/api/sessions/${session.id}`);
      expect(JSON.stringify(detail.messages)).not.toContain(accounts.ticket);
      expect(JSON.stringify(detail.messages)).not.toContain(accounts.accessToken);
      expect(JSON.stringify(detail.messages)).not.toContain(accounts.refreshToken);
    }
  }
  await native.restart();
  expect(await native.renderer(() => JSON.parse((window as any).sdShell.accountSessionStorage.getItem("sciencediscovery-session")).displayName)).toBe("Owned native account");
  expect(accounts.exchanged).toEqual([accounts.ticket]);
});
