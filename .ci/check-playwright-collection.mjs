import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const config = process.argv[2];
if (!config) {
  console.error("Usage: node .ci/check-playwright-collection.mjs <playwright-config>");
  process.exit(2);
}
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = resolve(repoRoot, ".e2e/node_modules/playwright/cli.js");
const result = spawnSync(process.execPath, [cli, "test", "--config", resolve(repoRoot, config), "--list"], {
  cwd: repoRoot,
  encoding: "utf8",
  maxBuffer: 16 * 1024 * 1024,
});
const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
if (output) process.stdout.write(output);
if (result.error) {
  console.error(`Playwright collection could not start: ${result.error.message}`);
  process.exit(1);
}
if (result.status !== 0) {
  console.error(`Playwright collection failed with exit code ${result.status ?? "unknown"}.`);
  process.exit(result.status || 1);
}
const totals = output.match(/Total:\s*(\d+)\s+tests?\s+in\s+(\d+)\s+files?/i);
if (!totals || Number(totals[1]) < 1 || Number(totals[2]) < 1) {
  console.error("Playwright collection produced no tests; refusing to start the Desktop Stack.");
  process.exit(1);
}
console.log(`Playwright collection preflight passed: ${totals[1]} tests in ${totals[2]} files.`);
