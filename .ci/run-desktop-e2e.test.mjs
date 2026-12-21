import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createTest } from "../test/support/tagged/compat.mjs";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
const runner = fileURLToPath(new URL("./run-desktop-e2e.mjs", import.meta.url));

async function assertBlockedOffHost(t, mode, platform, host) {
  if (process.platform === platform) {
    t.skip(`this host is ${host}`);
    return;
  }
  const root = await mkdtemp(join(tmpdir(), "desktop-native-guard-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = spawnSync(process.execPath, [runner, mode], { encoding: "utf8", env: { ...process.env, CI_RESULTS_DIR: root } });
  const summary = JSON.parse(await readFile(join(root, `desktop-${mode}.json`), "utf8"));
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /BLOCKED: desktop .*requires a real (Windows|macOS) host/);
  assert.equal(summary.result, "BLOCKED");
  assert.equal(summary.status, "blocked");
  assert.equal(summary.planned, 0);
}

test("round2-native on a host that is not Windows is BLOCKED before anything is collected", async t => {
  await assertBlockedOffHost(t, "round2-native", "win32", "Windows");
});

test("round2-macos on a host that is not macOS is BLOCKED before anything is collected", async t => {
  await assertBlockedOffHost(t, "round2-macos", "darwin", "macOS");
});

test("an unknown Desktop mode is a usage error, not a run", () => {
  const run = spawnSync(process.execPath, [runner, "round2-native-windows"], { encoding: "utf8" });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /^Usage: node \.ci\/run-desktop-e2e\.mjs /);
});
