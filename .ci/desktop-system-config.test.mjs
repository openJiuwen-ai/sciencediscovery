import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createTest } from "../test/support/tagged/compat.mjs";

const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"],
});

const configUrl = new URL("../apps/desktop/e2e/system.config.ts", import.meta.url);
const number = text => Number(text.replaceAll("_", ""));

test("Desktop system config sets a 30s expect timeout below the test budget for four-lane JiuwenSwarm cold start", async () => {
  const source = await readFile(configUrl, "utf8");
  const expectBlock = source.match(/\bexpect\s*:\s*\{([^}]*)\}/u);
  assert.ok(expectBlock, "system.config.ts must define an expect block");
  const expectTimeout = expectBlock[1].match(/\btimeout\s*:\s*([\d_]+)/u);
  assert.ok(expectTimeout, "system.config.ts expect block must define timeout");
  const testTimeout = source
    .replace(/\bexpect\s*:\s*\{[^}]*\}/u, "")
    .match(/^[ \t]*timeout\s*:\s*([\d_]+)/mu);
  assert.ok(testTimeout, "system.config.ts must define a per-test timeout");

  const headroom = number(expectTimeout[1]);
  const budget = number(testTimeout[1]);
  assert.ok(
    headroom >= 30_000,
    `expect timeout must be at least 30_000ms to cover the measured 11.45s cold start (got ${headroom}ms)`,
  );
  assert.ok(headroom < budget, `expect timeout ${headroom}ms must stay below the ${budget}ms test timeout`);
});
