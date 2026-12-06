/**
 * E2E-META
 * Purpose: Verify direct execution through the Electron shell.
 * Steps:
 *   1. Verify that changing the real Mac direct-execution preference preserves the live child mode and changes the next actual spawn only.
 * Environment: Native macOS Electron and an isolated local product stack. The shell launches an owned bootstrap process with controlled readiness. JiuwenSwarm is attached when the system fixture starts.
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
import { test as stackTest, expect } from "./native-owned-stack.fixture.js";

const test = stackTest.extend({
  nativeEnvironment: async ({ ownedStack, product }, use) => {
    const { health } = JSON.parse(await readFile(resolve(ownedStack.directory, "endpoints.json"), "utf8"));
    await use({ SD_SHELL_REPO: ownedStack.directory, SD_SHELL_UI_URL: product.desktop, SD_SHELL_HEALTH_URL: health, SCIENCE_AGENT_SANDBOX_PROVIDER: "seatbelt", SCIENCE_AGENT_EVOLVE_UNISOLATED: "0" });
  },
});

test("R2-APP-017 changing the real Mac direct-execution preference preserves the live child mode and changes the next actual spawn only", { tag: ["@category:st", "@status:external", "@isolation:global", "@os:macos", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"], annotation: [{ type: "case", description: "R2-APP-017" }, { type: "capability", description: "Actual macOS Electron with an operating Seatbelt probe and native child-process spawning" }, { type: "boundary_fixture", description: "Actual production main/preload spawns and stops real owned child processes; only stack bootstrap/health timing is controlled, forwarding the real production API." }] }, async ({ native, ownedStack }) => {
  expect(process.platform).toBe("darwin"); await ownedStack.release();
  await expect.poll(() => native.renderer(() => Boolean(document.querySelector(".app-shell")))) .toBe(true);
  const initial = await native.renderer(() => (window as any).sdShell.seatbeltStatus());
  expect(initial).toMatchObject({ kind: "ok", platform: "darwin", directActive: false, modeKnown: true });
  const first = (await ownedStack.children()).at(-1)!; expect(first).toMatchObject({ sandbox: "seatbelt", direct: "0" });
  expect(await native.renderer(() => (window as any).sdShell.directExecution.set(true))).toEqual({ available: true, enabled: true });
  expect(await readFile(resolve(native.userData, "direct-execution"), "utf8")).toBe("1");
  expect(await native.renderer(() => (window as any).sdShell.seatbeltStatus())).toMatchObject({ directActive: false, modeKnown: true });
  expect((await ownedStack.children()).at(-1)!.pid).toBe(first.pid); expect(() => process.kill(first.pid, 0)).not.toThrow();
  await native.restart(); await expect.poll(() => native.renderer(() => Boolean(document.querySelector(".app-shell")))).toBe(true);
  const second = (await ownedStack.children()).at(-1)!; expect(second.pid).not.toBe(first.pid); expect(second).toMatchObject({ sandbox: "none", direct: "1" });
  expect(await native.renderer(() => (window as any).sdShell.seatbeltStatus())).toMatchObject({ directActive: true, modeKnown: true });
  expect(await native.renderer(() => (window as any).sdShell.directExecution.set(false))).toEqual({ available: true, enabled: false });
  expect(await native.renderer(() => (window as any).sdShell.seatbeltStatus())).toMatchObject({ directActive: true });
  expect((await ownedStack.children()).at(-1)!.pid).toBe(second.pid);
  await native.restart(); await expect.poll(() => native.renderer(() => Boolean(document.querySelector(".app-shell")))).toBe(true);
  const third = (await ownedStack.children()).at(-1)!; expect(third.pid).not.toBe(second.pid); expect(third).toMatchObject({ sandbox: "seatbelt", direct: "0" });
  expect(await native.renderer(() => (window as any).sdShell.seatbeltStatus())).toMatchObject({ directActive: false, modeKnown: true });
});
