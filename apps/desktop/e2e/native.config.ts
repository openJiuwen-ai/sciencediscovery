import { defineConfig } from "@playwright/test";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
const evidence = process.env.ROUND2_EVIDENCE_DIR || resolve(tmpdir(), "sd-round2-native");
export default defineConfig({
  testDir: ".", testMatch: "native-*.spec.ts", testIgnore: "native-linux-*.spec.ts", workers: 1, retries: 0,
  timeout: 180_000, expect: { timeout: 15_000 },
  projects: [{ name: "round2-native-windows" }],
  outputDir: resolve(evidence, "artifacts"),
  reporter: [["list"], ["json", { outputFile: process.env.CI_RESULT_FILE || resolve(evidence, "playwright.json") }]],
});
