/**
 * E2E-META
 * Purpose: Verify storage through the Electron shell.
 * Steps:
 *   1. Verify that real preload receives the shell token before the first app request and removes its fragment.
 *   2. Also verify that native synchronous session IPC rejects invalid values and read-only storage without damaging a valid session.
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

import { test, expect } from "./native-fixture.js";
import { readFile, writeFile, chmod } from "node:fs/promises";
import { resolve } from "node:path";

test.describe("Round2 native Windows secure sessions", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:windows", "@arch:amd64", "@model:mock", "@mocked"] }, () => {
  test("R2-APPC-009 real preload receives the shell token before the first app request and removes its fragment", { annotation: { type: "case", description: "R2-APPC-009" } }, async ({ native, product }) => {
    expect(await native.renderer(() => localStorage.getItem("sciencediscovery-token"))).toBe(product.token);
    expect(await native.renderer(() => location.origin)).toBe(product.desktop);
    expect(await native.renderer(() => location.hash)).toBe("");
    const requests = await native.app.evaluate(() => (globalThis as any).round2Requests);
    expect(requests.length).toBeGreaterThan(0);
    expect(requests[0].authorization).toBe(`Bearer ${product.token}`);
    expect(await native.renderer(() => Boolean(document.querySelector(".app-shell")))).toBe(true);
    expect(await native.renderer(async () => (await fetch("/api/projects", { headers: { authorization: `Bearer ${localStorage.getItem("sciencediscovery-token")}` } })).status)).toBe(200);
  });

  test("R2-APPC-010 real Windows safeStorage persists a session through restart and removes it on sign out", { annotation: { type: "case", description: "R2-APPC-010" } }, async ({ native }) => {
    expect(await native.app.evaluate(({ safeStorage }) => safeStorage.isEncryptionAvailable())).toBe(true);
    await native.renderer(() => (window as any).sdShell.accountSessionStorage.setItem("round2-session", "owned-session-private-value"));
    const bytes = await readFile(resolve(native.userData, "account-session.bin"));
    expect(bytes.toString()).not.toContain("owned-session-private-value");
    await native.restart();
    expect(await native.renderer(() => (window as any).sdShell.accountSessionStorage.getItem("round2-session"))).toBe("owned-session-private-value");
    await native.renderer(() => (window as any).sdShell.accountSessionStorage.removeItem("round2-session"));
    await native.restart();
    expect(await native.renderer(() => (window as any).sdShell.accountSessionStorage.getItem("round2-session"))).toBeNull();
  });

  test("R2-APPC-012 corrupt native session containers and ciphertext allow a fresh encrypted login", { annotation: { type: "case", description: "R2-APPC-012" } }, async ({ native }) => {
    const file = resolve(native.userData, "account-session.bin");
    await writeFile(file, "{ broken container");
    await native.restart();
    expect(await native.renderer(() => (window as any).sdShell.accountSessionStorage.getItem("round2-session"))).toBeNull();
    await writeFile(file, JSON.stringify({ "round2-session": "aW52YWxpZCBjaXBoZXI=" }));
    await native.restart();
    expect(await native.renderer(() => (window as any).sdShell.accountSessionStorage.getItem("round2-session"))).toBeNull();
    await native.renderer(() => (window as any).sdShell.accountSessionStorage.setItem("round2-session", "repaired-session"));
    await native.restart();
    expect(await native.renderer(() => (window as any).sdShell.accountSessionStorage.getItem("round2-session"))).toBe("repaired-session");
  });

  test("R2-APPC-013 native synchronous session IPC rejects invalid values and read-only storage without damaging a valid session", { annotation: { type: "case", description: "R2-APPC-013" } }, async ({ native }) => {
    await native.renderer(() => (window as any).sdShell.accountSessionStorage.setItem("round2-valid", "keep-this-session"));
    const file = resolve(native.userData, "account-session.bin");
    const before = await readFile(file, "utf8");
    await native.renderer(() => {
      const storage = (window as any).sdShell.accountSessionStorage;
      storage.setItem("", "invalid"); storage.setItem("k".repeat(129), "invalid");
      storage.setItem("round2-valid", { invalid: true }); storage.setItem("round2-valid", "x".repeat(65537));
      storage.removeItem(""); storage.removeItem("k".repeat(129));
    });
    expect(await readFile(file, "utf8")).toBe(before);
    await chmod(file, 0o444);
    try {
      await native.renderer(() => (window as any).sdShell.accountSessionStorage.setItem("round2-valid", "must-not-replace"));
      expect(await readFile(file, "utf8")).toBe(before);
      expect(await native.renderer(() => (window as any).sdShell.accountSessionStorage.getItem("round2-valid"))).toBe("keep-this-session");
    } finally { await chmod(file, 0o666); }
    await native.renderer(() => (window as any).sdShell.accountSessionStorage.setItem("round2-valid", "replacement-after-repair"));
    expect(await native.renderer(() => (window as any).sdShell.accountSessionStorage.getItem("round2-valid"))).toBe("replacement-after-repair");
  });
});
