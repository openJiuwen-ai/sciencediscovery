// Offline coverage for packaged Windows shell logging. No Electron window,
// updater feed, install directory, or user data.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  SHELL_LOG_MAX_BYTES,
  createShellLog,
  isBrokenConsolePipe,
  shouldMirrorShellLogToConsole,
  silentUpdaterLogger,
  writeConsoleMirror,
} from "../src/shell-log.ts";

const here = dirname(fileURLToPath(import.meta.url));
const mainSrc = readFileSync(join(here, "..", "src", "main.ts"), "utf8");

test("packaged Windows writes shell.log without mirroring a disconnected console", () => {
  assert.equal(shouldMirrorShellLogToConsole("win32", true), false);
  assert.equal(shouldMirrorShellLogToConsole("win32", false), true);
  assert.equal(shouldMirrorShellLogToConsole("darwin", true), true);
  assert.equal(shouldMirrorShellLogToConsole("darwin", false), true);
});

test("the first shell log line creates shell.log after rotation setup", () => {
  const dir = mkdtempSync(join(tmpdir(), "sd-shell-log-"));
  const log = createShellLog({
    dir: () => dir,
    now: () => new Date("2026-12-23T00:00:00.000Z"),
  });
  log.write("[perf] module-load elapsed=1ms");
  const text = readFileSync(join(dir, "shell.log"), "utf8");
  assert.equal(text, "2026-12-23T00:00:00.000Z [perf] module-load elapsed=1ms\n");
  assert.equal(existsSync(join(dir, "shell.log.1")), false);
});

test("an oversized shell.log rotates once before the first new line", () => {
  const dir = mkdtempSync(join(tmpdir(), "sd-shell-log-"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "shell.log"), "x".repeat(SHELL_LOG_MAX_BYTES + 1));
  const log = createShellLog({
    dir: () => dir,
    now: () => new Date("2026-12-23T00:00:00.000Z"),
  });
  log.write("update 0.4.4: available — card shown, no download until the user clicks");
  assert.equal(statSync(join(dir, "shell.log.1")).size, SHELL_LOG_MAX_BYTES + 1);
  assert.equal(
    readFileSync(join(dir, "shell.log"), "utf8"),
    "2026-12-23T00:00:00.000Z update 0.4.4: available — card shown, no download until the user clicks\n",
  );
});

test("a console EPIPE still leaves the line on disk when mirroring", () => {
  const dir = mkdtempSync(join(tmpdir(), "sd-shell-log-"));
  const log = createShellLog({
    dir: () => dir,
    now: () => new Date("2026-12-23T00:00:00.000Z"),
  });
  const error = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
  writeConsoleMirror("updater error: write EPIPE", () => { throw error; });
  log.write("updater error: write EPIPE");
  assert.equal(isBrokenConsolePipe(error), true);
  assert.match(readFileSync(join(dir, "shell.log"), "utf8"), /updater error: write EPIPE/);
});

test("a non-pipe console failure is not swallowed", () => {
  const error = Object.assign(new Error("disk exploded"), { code: "EIO" });
  assert.throws(() => writeConsoleMirror("still visible", () => { throw error; }), error);
});

test("the packaged Windows updater logger does not write library lines to disk", () => {
  const dir = mkdtempSync(join(tmpdir(), "sd-shell-log-"));
  silentUpdaterLogger.info("Found version 0.4.4");
  silentUpdaterLogger.warn("Download blockmap");
  silentUpdaterLogger.error("net error");
  silentUpdaterLogger.debug("provider request");
  assert.equal(existsSync(join(dir, "shell.log")), false);
});

test("main.ts keeps packaged Windows on shell.log and does not persist updater library logs", () => {
  assert.match(mainSrc, /shouldMirrorShellLogToConsole\(process\.platform, app\.isPackaged\)/);
  assert.match(mainSrc, /autoUpdater\.logger = silentUpdaterLogger/);
  assert.doesNotMatch(mainSrc, /autoUpdater\.logger\s*=\s*(log|logToDisk|console)/);
  assert.doesNotMatch(mainSrc, /process\.on\("uncaughtException"/);
  const logAt = mainSrc.indexOf("const log =");
  const firstPerfAt = mainSrc.indexOf('SD_PERF("module-load")');
  const shellLogAt = mainSrc.indexOf("const shellLog = createShellLog");
  assert.ok(shellLogAt >= 0 && logAt > shellLogAt && firstPerfAt > logAt);
});
