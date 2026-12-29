import { defineConfig } from "@playwright/test";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
const evidence = process.env.ROUND2_EVIDENCE_DIR || resolve(tmpdir(), "sd-m02-login-linux");
export default defineConfig({
  testDir: ".",
  testMatch: ["native-linux-login.spec.ts", "native-linux-account-outage.spec.ts"],
  workers: 1,
  retries: 0,
  timeout: 180_000,
  expect: { timeout: 15_000 },
  projects: [{ name: "m02-login-linux", use: { headless: false } }],
  outputDir: resolve(evidence, "artifacts"),
  reporter: [["list"], ["json", { outputFile: process.env.CI_RESULT_FILE || resolve(evidence, "playwright.json") }]],
});
