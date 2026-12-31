import { defineConfig } from "@playwright/test";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

const evidence = process.env.SD_INSTALLED_EVIDENCE_DIR || resolve(tmpdir(), "sd-installed-cdp-e2e");

export default defineConfig({
  testDir: ".",
  testMatch: "system-p[0-9]*.spec.ts",
  workers: 1,
  fullyParallel: false,
  retries: process.env.CI ? 1 : 0,
  timeout: 240_000,
  expect: { timeout: 30_000 },
  outputDir: resolve(evidence, "artifacts"),
  reporter: [
    ["list"],
    ["json", { outputFile: process.env.CI_RESULT_FILE || resolve(evidence, "playwright.json") }],
  ],
  use: {
    actionTimeout: 15_000,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
});
