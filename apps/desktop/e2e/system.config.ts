import { defineConfig } from "@playwright/test";
import { resolve } from "node:path";
import { tmpdir } from "node:os";

const evidence = process.env.ROUND2_EVIDENCE_DIR || resolve(tmpdir(), "sd-round2-client-electron");
const slice = process.env.CI_DESKTOP_SYSTEM_SLICE;
const gitSwarmSpec = "system-git-swarm.spec.ts";
const skillEditorSpec = "system-swarm-skill-editor.spec.ts";
const isolatedSpecs = { git: gitSwarmSpec, skills: skillEditorSpec } as const;
if (slice && slice !== "main" && slice !== "git" && slice !== "skills") throw new Error(`Unknown Desktop System Chromium slice: ${slice}`);
export default defineConfig({
  testDir: ".",
  // These cases exercise the SDK's own skill_tool registry. Use separate
  // instances in CI so they do not inherit other Desktop scenarios' state.
  testMatch: !slice || slice === "main" ? "system-*.spec.ts" : isolatedSpecs[slice],
  ...(!slice || slice === "main" ? { testIgnore: [...Object.values(isolatedSpecs), "system-p[0-9]*.spec.ts"] } : {}),
  // Match the declared host capability; portable Chromium cases list each OS.
  grep: new RegExp(`@os:${process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : process.platform}(?:\\s|$)`),
  // CI main uses four file-sharded processes with one isolated Swarm each.
  // Keep each process serial so its worker-scoped product state is not shared.
  workers: 1,
  fullyParallel: false,
  projects: [{ name: "round2-system-chromium" }],
  retries: 0,
  timeout: 180_000,
  expect: { timeout: 30_000 },
  outputDir: resolve(evidence, "artifacts"),
  reporter: [["list"], ["json", { outputFile: process.env.CI_RESULT_FILE || resolve(evidence, "playwright.json") }]],
  use: { headless: true, actionTimeout: 15_000, viewport: { width: 1440, height: 1000 }, trace: "retain-on-failure", screenshot: "only-on-failure" },
});
