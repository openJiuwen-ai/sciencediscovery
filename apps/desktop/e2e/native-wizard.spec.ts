/**
 * E2E-META
 * Purpose: Verify wizard through the Electron shell.
 * Steps:
 *   1. Verify that a done shell with no models returns from model setup to a live backend check without spawning a second stack.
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
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

test.describe("Round2 native Windows daily setup return path", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:windows", "@arch:amd64", "@model:mock", "@mocked"] }, () => {
  test("R2-APPC-109 a done shell with no models returns from model setup to a live backend check without spawning a second stack", { annotation: { type: "case", description: "R2-APPC-109" } }, async ({ native, product }) => {
    await native.renderer(() => {
      localStorage.setItem("sciencediscovery-desktop:locale", "en"); localStorage.setItem("sciencediscovery-desktop:guide", "1");
      // A signed-in installation reaches SetupWizard with an empty model
      // catalog; a signed-out installation correctly opens LoginPage instead.
      // These owned fixture tokens can only reach disabled/local account URLs.
      (window as any).sdShell.accountSessionStorage.setItem("sciencediscovery-session", JSON.stringify({ userId: 900001, openId: "owned-round2-user", displayName: "Owned Round2", accessToken: "owned-round2-access", refreshToken: "owned-round2-refresh", accessExpiresAt: new Date(Date.now() + 86400000).toISOString(), balanceCredits: 0, createdAt: new Date().toISOString(), isNewUser: false }));
    });
    const saved = (await product.api("/api/models")).find((model: any) => model.id === product.model.id);
    await product.api(`/api/models/${saved.id}`, { replacementModelId: null }, "DELETE");
    const backendPid = product.pid;
    try {
      await native.restart();
      await expect.poll(() => native.renderer(() => document.querySelector(".wizard-progress")?.getAttribute("data-step"))).toBe("model");
      await native.renderer(() => { const button = document.querySelector<HTMLButtonElement>(".wizard-back"); if (!button) { throw new Error("Expected renderer button " + ".wizard-back"); } button.click(); });
      await expect.poll(() => native.renderer(() => document.querySelector(".wizard-progress")?.getAttribute("data-step"))).toBe("boot");
      await expect.poll(() => native.renderer(() => {
        const next = document.querySelector<HTMLButtonElement>(".wizard-form .primary-button");
        return Boolean(document.querySelector(".wizard-selfcheck") && next && !next.disabled && !document.querySelector('.test-result.is-fail'));
      })).toBe(true);
      const status = await native.renderer(() => (window as any).sdShell.wizard.backendStatus());
      expect(status.status).toBe("healthy");
      await native.renderer(() => { const button = document.querySelector<HTMLButtonElement>(".wizard-form .primary-button"); if (!button) { throw new Error("Expected renderer button " + ".wizard-form .primary-button"); } button.click(); });
      await expect.poll(() => native.renderer(() => document.querySelector(".wizard-progress")?.getAttribute("data-step"))).toBe("model");
      expect(() => process.kill(backendPid, 0)).not.toThrow();
      const log = await readFile(resolve(native.userData, "logs", "shell.log"), "utf8");
      expect(log).not.toContain("spawning backend");
      expect(JSON.parse(await readFile(resolve(native.userData, "wizard-state.json"), "utf8"))).toMatchObject({ step: "done", dataDir: product.data });
    } finally {
      await native.renderer(() => (window as any).sdShell.accountSessionStorage.removeItem("sciencediscovery-session")).catch(() => {});
      const model = await product.api("/api/models", { name: saved.name, model: saved.model, baseUrl: saved.baseUrl, apiVariant: saved.apiVariant, apiToken: "owned-fixture-key" });
      product.model.id = model.id; await product.api("/api/settings", { modelId: model.id }, "PUT");
    }
  });
});
