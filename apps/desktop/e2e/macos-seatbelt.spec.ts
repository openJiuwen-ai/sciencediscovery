/**
 * E2E-META
 * Purpose: Verify seatbelt through the Electron shell.
 * Steps:
 *   1. Verify that an actual failed Mac Seatbelt process leaves the workspace usable and the native settings report this session's failure.
 * Environment: Native macOS Electron and an isolated local product stack. JiuwenSwarm is attached when the system fixture starts.
 * Type: mocked
 * LLM: Deterministic local model responses when a test sends a turn.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: No external service calls required.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, app state and temporary files.
 */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { test as nativeTest, expect } from "./native-fixture.js";

const test = nativeTest.extend({
  nativeEnvironment: async ({ browserName: _browserName }, use) => {
    if (process.platform !== "darwin") throw new Error("Actual macOS Seatbelt is required");
    const directory = await mkdtemp(resolve(tmpdir(), "sd-round2-seatbelt-deny-")); await mkdir(resolve(directory, "bin"));
    // Real kernel/Seatbelt refusal, scoped to this app's PATH. Never replace a
    // system executable or synthesize a preload/main IPC result.
    await writeFile(resolve(directory, "bin/sandbox-exec"), "#!/bin/sh\nexec /usr/bin/sandbox-exec -p '(version 1)(deny default)' /usr/bin/true\n", { mode: 0o700 });
    try { await use({ PATH: `${resolve(directory, "bin")}:${process.env.PATH}` }); } finally { await rm(directory, { recursive: true, force: true }); }
  },
});

test("R2-APPC-017 an actual failed Mac Seatbelt process leaves the workspace usable and the native settings report this session's failure", { tag: ["@category:st", "@status:external", "@isolation:global", "@os:macos", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"], annotation: [{ type: "case", description: "R2-APPC-017" }, { type: "capability", description: "Actual macOS sandbox-exec, native Electron and a graphical desktop" }, { type: "boundary_fixture", description: "An app-scoped PATH shim runs the actual macOS sandbox-exec under an owned deny-default profile so the actual kernel rejects the target; IPC and boot decisions are production." }] }, async ({ native }) => {
  expect(process.platform).toBe("darwin");
  await expect.poll(() => native.renderer(() => Boolean(document.querySelector(".app-shell")))).toBe(true);
  const status = await native.renderer(() => (window as any).sdShell.seatbeltStatus());
  // A failed verdict is this session's own probe, so the shell reports the stack's mode as known.
  expect(status).toMatchObject({ kind: "failed", platform: "darwin", directActive: true, modeKnown: true });
  expect(status.detail.failCode).toBe("exit-code"); expect(status.detail.exitCode).toBeGreaterThan(0); expect(status.diagnostics.length).toBeGreaterThan(0);
  await native.renderer(() => { const button = document.querySelector<HTMLButtonElement>('button[data-guide="settings"]'); if (!button) { throw new Error("Expected renderer button " + 'button[data-guide="settings"]'); } button.click(); });
  await expect.poll(() => native.renderer(() => Boolean(document.querySelector('[role="dialog"]')))).toBe(true);
  // The status row is on 设置 › 连接 › 沙箱网络. The navigation already names that page, so the dialog text cannot tell the page from its entry: the wait below looks for the row itself.
  await native.renderer(() => { const button = [...document.querySelectorAll('[role="dialog"] button')].find(node => /^(Sandbox network|沙箱网络)$/.test((node.textContent ?? "").trim())); if (!button) { throw new Error("The sandbox network settings page is missing"); } (button as HTMLButtonElement).click(); });
  await expect.poll(() => native.renderer(() => document.querySelector('[role="dialog"] .sandbox-status-dot')?.getAttribute("data-kind"))).toBe("failed");
  expect(await native.renderer(() => document.querySelector('[role="dialog"]')?.textContent ?? "")).toMatch(/sandbox is unavailable|沙箱不可用/i);
  expect(await native.renderer(() => Boolean(document.querySelector(".app-shell")))).toBe(true);
});
