import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createTest } from "../test/support/tagged/compat.mjs";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
const selector = fileURLToPath(new URL("./test-selector.mjs", import.meta.url));
const repoRoot = fileURLToPath(new URL("..", import.meta.url));

test("running a native Desktop case on another platform is BLOCKED before its command starts", async t => {
  // Each host selects the case that was not written for it.
  const host = { darwin: "macos", win32: "windows" }[process.platform] ?? process.platform;
  const requires = host === "windows" ? "macos" : "windows";
  const id = `e2e.desktop-native-${requires}`;
  const arch = { x64: "amd64", arm64: "arm64" }[process.arch] ?? process.arch;
  const listed = spawnSync(process.execPath, [selector, "list", "--json"], { encoding: "utf8", cwd: repoRoot });
  const target = JSON.parse(listed.stdout).find(testCase => testCase.id === id);
  assert.ok(target, `missing catalog case ${id}`);
  const expectedProblems = [];
  if (!target.tags.includes(`arch:${arch}`)) {
    expectedProblems.push(`${id}: current architecture is ${arch}`);
  }
  expectedProblems.push(`${id}: current platform is ${host}, this case requires ${requires}`);
  const root = await mkdtemp(join(tmpdir(), "test-selector-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = spawnSync(process.execPath, [selector, "run", "--case", id], { encoding: "utf8", cwd: repoRoot, env: { ...process.env, CI_RESULTS_DIR: root } });
  const summary = JSON.parse(await readFile(join(root, "selection", "summary.json"), "utf8"));
  assert.equal(run.status, 2, run.stderr);
  assert.equal(summary.status, "blocked");
  assert.deepEqual(summary.problems, expectedProblems);
  assert.deepEqual(summary.outcomes, []);
});

test("the catalog lists both native Desktop cases as selectable by platform", () => {
  const listed = spawnSync(process.execPath, [selector, "list", "--json"], { encoding: "utf8", cwd: repoRoot });
  const native = JSON.parse(listed.stdout).filter(testCase => testCase.id.startsWith("e2e.desktop-native-"));
  assert.deepEqual(native.map(({ id, platform, command }) => [id, platform, command.at(-1)]), [
    ["e2e.desktop-native-windows", "windows", "round2-native"],
    ["e2e.desktop-native-macos", "macos", "round2-macos"],
  ]);
  assert.ok(native.every(testCase => testCase.tags.includes("layer:e2e") && testCase.tags.includes("container:unsupported")));
});
