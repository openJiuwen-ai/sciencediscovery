import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import {
  cleanupUserDataAfterExit,
  isSafeUserDataDir,
  launchUninstallCleanup,
  type CleanupConfig,
  type CleanupDeps,
} from "../src/uninstall-cleanup.ts";

const MODULE_URL = pathToFileURL(fileURLToPath(new URL("../src/uninstall-cleanup.ts", import.meta.url))).href;
const IS_WINDOWS = process.platform === "win32";

const tempDirs: string[] = [];
function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "sd-uninstall-cleanup-"));
  tempDirs.push(dir);
  return dir;
}
process.on("exit", () => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function baseConfig(userDataDir: string): CleanupConfig {
  return {
    userDataDir,
    home: "/Users/tester",
    shellPid: 4242,
    waitTimeoutMs: 5_000,
    settleMs: 0,
    retryAttempts: 3,
    retryIntervalMs: 1,
  };
}

function deps(overrides: Partial<CleanupDeps> = {}): CleanupDeps {
  return {
    isAlive: () => false,
    existsSync: () => false,
    removeSync: () => {},
    sleep: async () => {},
    notify: () => {},
    ...overrides,
  };
}

test("isSafeUserDataDir rejects empty, relative, root, home and home ancestors", () => {
  const home = "/Users/tester";
  assert.equal(isSafeUserDataDir(null, home), false);
  assert.equal(isSafeUserDataDir(undefined, home), false);
  assert.equal(isSafeUserDataDir("", home), false);
  assert.equal(isSafeUserDataDir("   ", home), false);
  assert.equal(isSafeUserDataDir("relative/userData", home), false);
  assert.equal(isSafeUserDataDir("/", home), false);
  assert.equal(isSafeUserDataDir("//", home), false);
  assert.equal(isSafeUserDataDir(home, home), false);
  assert.equal(isSafeUserDataDir("/Users", home), false);
  assert.equal(isSafeUserDataDir("/Users/tester/Library/Application Support/sd-shell", home), true);
});

test("cleanupUserDataAfterExit waits for the shell PID, then removes and quietly confirms", async () => {
  let alive = true;
  let exists = true;
  const removed: string[] = [];
  const sleeps: number[] = [];
  const notifications: string[] = [];
  const outcome = await cleanupUserDataAfterExit(baseConfig("/tmp/sd-userData"), deps({
    isAlive: () => alive,
    existsSync: () => exists,
    removeSync: (path) => {
      removed.push(path);
      exists = false;
    },
    sleep: async (ms) => {
      sleeps.push(ms);
      if (sleeps.length === 1) alive = false;
    },
    notify: (message) => notifications.push(message),
  }));
  assert.deepEqual(outcome, { removed: true });
  assert.deepEqual(removed, ["/tmp/sd-userData"]);
  assert.deepEqual(notifications, []);
  assert.equal(sleeps[0], 50, "polls while the shell is alive");
  assert.equal(sleeps[1], 1, "quiet confirm interval runs after removal");
});

test("cleanupUserDataAfterExit retries removeSync errors and succeeds once the directory stays gone", async () => {
  let exists = true;
  let calls = 0;
  const notifications: string[] = [];
  const outcome = await cleanupUserDataAfterExit(baseConfig("/tmp/sd-userData"), deps({
    existsSync: () => exists,
    removeSync: () => {
      calls += 1;
      if (calls < 3) throw new Error("EBUSY: resource busy");
      exists = false;
    },
    notify: (message) => notifications.push(message),
  }));
  assert.deepEqual(outcome, { removed: true });
  assert.equal(calls, 3);
  assert.deepEqual(notifications, []);
});

test("cleanupUserDataAfterExit notifies visibly when final deletion keeps failing", async () => {
  const notifications: string[] = [];
  let calls = 0;
  const outcome = await cleanupUserDataAfterExit(baseConfig("/tmp/sd-userData"), deps({
    existsSync: () => true,
    removeSync: () => {
      calls += 1;
      throw new Error("EACCES: permission denied");
    },
    notify: (message) => notifications.push(message),
  }));
  assert.equal(calls, 3);
  assert.equal(outcome.removed, false);
  assert.equal(outcome.reason, "still-present");
  assert.match(outcome.error ?? "", /EACCES/);
  assert.equal(notifications.length, 1);
  assert.match(notifications[0], /\/tmp\/sd-userData/);
  assert.match(notifications[0], /未能删除用户数据目录/);
});

test("cleanupUserDataAfterExit notifies and gives up if the shell never exits", async () => {
  const notifications: string[] = [];
  let removed = false;
  const outcome = await cleanupUserDataAfterExit({ ...baseConfig("/tmp/sd-userData"), waitTimeoutMs: 0 }, deps({
    isAlive: () => true,
    removeSync: () => { removed = true; },
    notify: (message) => notifications.push(message),
  }));
  assert.equal(outcome.removed, false);
  assert.equal(outcome.reason, "shell-alive");
  assert.equal(removed, false, "must not delete userData while the shell is still running");
  assert.equal(notifications.length, 1);
  assert.match(notifications[0], /等待应用退出超时/);
});

test("launchUninstallCleanup refuses unsafe targets without spawning", async () => {
  const home = "/Users/tester";
  const targets = [undefined, "", "/", home, "relative/userData"];
  for (const target of targets) {
    const result = await launchUninstallCleanup({
      userDataDir: target,
      home,
      spawnFn: (() => { throw new Error("spawn must not be called for unsafe targets"); }) as unknown as typeof spawn,
    });
    assert.equal(result.ok, false, `expected unsafe target ${String(target)} to be refused`);
  }
});

test("launchUninstallCleanup surfaces spawn failure instead of reporting success", async () => {
  const root = tempRoot();
  const result = await launchUninstallCleanup({
    userDataDir: join(root, "userData"),
    home: join(root, "home"),
    execPath: join(root, "does-not-exist-node"),
    shellPid: process.pid,
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /ENOENT|no such file/i);
});

async function waitUntil(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return predicate();
}

test("detached helper removes recreated userData only after the shell exits", { skip: IS_WINDOWS }, async () => {
  const root = tempRoot();
  const home = join(root, "home");
  const userData = join(root, "userData");
  const dataDir = join(root, "data");
  const logs = join(root, "shell-logs");
  const prefs = join(home, "Library", "Preferences", "cn.sciencediscovery.desktop.plist");
  const savedState = join(home, "Library", "Saved Application State", "cn.sciencediscovery.desktop.savedState");

  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, "session.json"), "{}");
  mkdirSync(join(userData, "Cache"), { recursive: true });
  writeFileSync(join(userData, "Preferences"), "seeded");
  writeFileSync(join(userData, "Cache", "entry"), "cached");
  writeFileSync(join(userData, "window-state.json"), "{\"width\":1440,\"height\":900}");
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, "shell.log"), "seed");
  mkdirSync(dirname(prefs), { recursive: true });
  writeFileSync(prefs, "plist");
  mkdirSync(savedState, { recursive: true });
  writeFileSync(join(savedState, "state"), "saved");

  const footprintPaths = [dataDir, userData, logs, prefs, savedState];
  assert.equal(footprintPaths.every((path) => existsSync(path)), true);

  const parentScript = join(root, "parent.mjs");
  writeFileSync(parentScript, `
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { launchUninstallCleanup } from ${JSON.stringify(MODULE_URL)};

const config = JSON.parse(process.argv[2]);
for (const path of config.footprints) rmSync(path, { recursive: true, force: true });
const result = await launchUninstallCleanup({
  userDataDir: config.userData,
  home: config.home,
  shellPid: process.pid,
  execPath: config.nodePath,
  waitTimeoutMs: 5000,
  settleMs: 30,
  retryAttempts: 60,
  retryIntervalMs: 25,
});
if (!result.ok) {
  console.error(JSON.stringify(result));
  process.exit(3);
}
// Electron recreates these while app.quit() shuts the shell down.
mkdirSync(config.userData + "/Cache", { recursive: true });
writeFileSync(config.userData + "/Preferences", "quit-time preferences");
writeFileSync(config.userData + "/Cache/entry", "quit-time cache");
writeFileSync(config.userData + "/window-state.json", "{\\"quit\\":true}");
process.stdout.write("parent-exiting\\n");
process.exit(0);
`);

  const parent = spawn(process.execPath, [
    "--experimental-strip-types",
    "--no-warnings",
    parentScript,
    JSON.stringify({ userData, home, footprints: footprintPaths, nodePath: process.execPath }),
  ], { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  parent.stdout.on("data", (chunk) => { stdout += String(chunk); });
  parent.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const exitCode = await new Promise<number | null>((resolve, reject) => {
    parent.once("error", reject);
    parent.once("exit", (code) => resolve(code));
  });
  assert.equal(exitCode, 0, `parent failed: stdout=${stdout} stderr=${stderr}`);

  const gone = await waitUntil(() => footprintPaths.every((path) => !existsSync(path)), 8_000);
  assert.equal(gone, true, `footprints should all be absent after shell exit; still present: ${footprintPaths.filter((path) => existsSync(path)).join(", ")}`);
  assert.equal(existsSync(userData), false, "userData directory itself must not remain");
});
