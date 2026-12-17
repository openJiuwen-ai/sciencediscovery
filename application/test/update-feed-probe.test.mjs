// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

/**
 * scripts/probe-update-feed.mjs (W44), the headless half.
 *
 * The probe itself needs a real Electron process and a real socket, so it is
 * a release-checklist command rather than a unit test — see the header of
 * that script for what it measured. What CAN run headless, and what this file
 * covers, is the argument contract: the probe is driven from a shell before a
 * feed is uploaded, so a silently misparsed `--expect` would report success
 * for a feed nobody actually checked.
 *
 * The feed fixtures here are the same shape electron-builder writes (compare
 * release/latest.yml from any Windows build), which also documents the
 * contract for whoever assembles a feed by hand.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { mainProcessSource, parentTimeoutMs, parseProbeArgs } from "../scripts/probe-update-feed.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, "..", "scripts", "probe-update-feed.mjs");
const probeTmp = join(here, "..", ".probe-tmp");

test("W44: --feed and --current in both spellings", () => {
  assert.deepEqual(parseProbeArgs(["--feed", "/tmp/f", "--current", "0.4.0"]).feed, "/tmp/f");
  assert.deepEqual(parseProbeArgs(["--feed=/tmp/f", "--current=0.4.0"]).current, "0.4.0");
});

test("W44: --expect is optional and carried through verbatim", () => {
  assert.equal(parseProbeArgs(["--feed", "/f"]).expect, null);
  assert.equal(parseProbeArgs(["--feed", "/f", "--expect", "available:0.4.2"]).expect, "available:0.4.2");
});

test("W44: --github parses into owner/repo", () => {
  assert.equal(parseProbeArgs(["--github", "openJiuwen-ai/sciencediscovery"]).github, "openJiuwen-ai/sciencediscovery");
});

test("W44: an unknown flag is an error, not ignored", () => {
  // Ignoring it would let `--expcet available:...` (typo) look like a run
  // that passed its expectation when it never checked one.
  assert.throws(() => parseProbeArgs(["--feed", "/f", "--expcet", "available:1.0.0"]), /unknown argument/);
});

test("W44: no target at all exits 2 with usage, rather than probing nothing", () => {
  const run = spawnSync(process.execPath, [script], { encoding: "utf8", timeout: 30_000 });
  assert.equal(run.status, 2);
  assert.match(`${run.stderr}${run.stdout}`, /usage:/);
});

test("W44: --github without a slash is rejected", () => {
  const run = spawnSync(process.execPath, [script, "--github", "justaname"], { encoding: "utf8", timeout: 30_000 });
  assert.notEqual(run.status, 0);
  assert.match(`${run.stderr}${run.stdout}`, /owner\/repo/);
});

test("W44: a feed directory that does not exist is refused before Electron starts", () => {
  // The distinction matters: an empty-but-present directory is a feed that is
  // missing its channel file (a real, diagnosable state), while a wrong path
  // is the operator's mistake. Only the second is refused before launching,
  // with the usage exit code and a message that names the path.
  const run = spawnSync(process.execPath, [script, "--feed", join(tmpdir(), "sd-not-here-" + process.pid), "--current", "0.4.0"], {
    encoding: "utf8", timeout: 30_000,
  });
  const output = `${run.stdout}${run.stderr}`;
  assert.equal(run.status, 2, `a wrong path is a usage error, not a feed finding:\n${output}`);
  assert.match(output, /--feed directory does not exist/);
  assert.ok(!output.includes("verdict="), "no verdict may be printed for a directory that was never probed");
});

test("W44: a --feed path that is a file is refused the same way", () => {
  const run = spawnSync(process.execPath, [script, "--feed", script, "--current", "0.4.0"], { encoding: "utf8", timeout: 30_000 });
  assert.equal(run.status, 2);
  assert.match(`${run.stdout}${run.stderr}`, /--feed is not a directory/);
});

test("W44: the parent outlives the child's own deadlines, by the phases requested", () => {
  // The child budgets 20s for the check and 60s more for the transfer. A
  // parent that gave up sooner killed it mid-transfer, and the run then read
  // "no verdict" instead of the timeout the child had diagnosed.
  const checkOnly = parentTimeoutMs({ wantDownload: false });
  const withDownload = parentTimeoutMs({ wantDownload: true });
  assert.ok(checkOnly > 20_000, `check-only budget ${checkOnly}ms must exceed the child's 20s check deadline`);
  assert.ok(withDownload > 80_000, `download budget ${withDownload}ms must exceed the child's 20s + 60s`);
  assert.equal(withDownload - checkOnly, 60_000, "the transfer adds exactly its own deadline");
});

test("W44: --download is a flag, and defaults to off", () => {
  assert.equal(parseProbeArgs(["--feed", "/f"]).download, false,
    "a probe that downloads by default would move 549MB on every check");
  assert.equal(parseProbeArgs(["--feed", "/f", "--download"]).download, true);
});

test("W44: a check alone moves no bytes — the generated main process turns autoDownload off", () => {
  // electron-updater's autoDownload defaults to true, and checkForUpdates()
  // starts the transfer when it is on, so --download would merely join a
  // download that had already begun. The switch has to precede the check.
  const source = mainProcessSource({ feedDir: "/f", github: null, wantDownload: false });
  const switchAt = source.indexOf("updater.autoDownload = false;");
  assert.notEqual(switchAt, -1, "the main process must set autoDownload = false");
  const checkAt = source.indexOf("updater.checkForUpdates()");
  assert.ok(switchAt < checkAt, "and it must be set before the first check");
});

test("W44: the main process empties the download cache through electron-updater's own path", () => {
  // A cached payload is reused when its hash matches, and downloadUpdate()
  // then resolves without a request. The directory is read from the updater
  // rather than rebuilt: app.getPath("cache") is %APPDATA% on Windows, while
  // the payload is kept under %LOCALAPPDATA% — clearing the former leaves the
  // cached copy in place and the second run reports a download nobody made.
  const source = mainProcessSource({ feedDir: "/f", github: null, wantDownload: true });
  assert.match(source, /getOrCreateDownloadHelper\(\)/, "the cache directory comes from the updater");
  assert.match(source, /fs\.rmSync\(helper\.cacheDir, \{ recursive: true, force: true \}\)/, "and it is removed");
  const clearAt = source.indexOf("fs.rmSync(helper.cacheDir");
  const checkAt = source.indexOf("updater.checkForUpdates()");
  assert.ok(clearAt !== -1 && clearAt < checkAt, "the cache is emptied before the first check");
  // Comments are dropped first: the rationale above the call names the path
  // it deliberately does not use, and that must not fail the check.
  const code = source.split("\n").filter((line) => !line.trimStart().startsWith("//")).join("\n");
  assert.ok(!/app\.getPath\("cache"\)/.test(code), "the Electron cache path is not the download cache");
});

test("W44: a run leaves no probe directory behind", () => {
  // Every failing path used to call process.exit() inside the try, which
  // skips the finally; the directory piled up on exactly the runs — the
  // failing ones — that somebody was about to re-check.
  const before = existsSync(probeTmp);
  const run = spawnSync(process.execPath, [script, "--feed", join(tmpdir(), "sd-not-here-either-" + process.pid)], {
    encoding: "utf8", timeout: 30_000,
  });
  assert.equal(run.status, 2);
  assert.equal(existsSync(probeTmp), before, "a refused run must not create or leave the probe directory");

});

test("W44: the probe directory is ignored by git, so a leftover is never staged", () => {
  // The script now cleans the directory up on every exit path. The ignore
  // rule is the second half of the same guard: a run killed from the outside
  // (a closed terminal, a cancelled job) cannot clean up after itself, and a
  // bare `git add -A` in that state must not pick the directory up.
  const probeRelative = join(".probe-tmp", "x").split(/[\\/]/).join("/");
  const run = spawnSync("git", ["check-ignore", "-q", "--", probeRelative], {
    cwd: join(here, ".."), encoding: "utf8", timeout: 30_000,
  });
  assert.equal(run.status, 0, `git check-ignore must recognise ${probeRelative}; stderr: ${run.stderr}`);
});

// ---------------------------------------------------------------------------
// mac-upgrade: the probe chooses the platform's real updater class
// ---------------------------------------------------------------------------

test("mac-upgrade: on darwin the probe runs MacUpdater, not NsisUpdater", () => {
  // macOS auto-update goes through Squirrel.Mac and electron-updater's
  // MacUpdater (which reads latest-mac.yml and a zip carrier). NsisUpdater
  // would request latest.yml and a .exe — the wrong feed contract for a mac
  // client — so a probe left on NsisUpdater would report a verdict about a
  // file the mac app never asks for.
  const source = mainProcessSource({ feedDir: "/f", github: null, wantDownload: false, platform: "darwin" });
  assert.match(source, /const \{ MacUpdater \} = require\("electron-updater"\);|MacUpdater\s*=\s*require\("electron-updater"\)\.MacUpdater/);
  assert.match(source, /new MacUpdater\(options\)/);
  assert.ok(!/new NsisUpdater\(options\)/.test(source), "the mac probe must not construct NsisUpdater");
  assert.ok(!/\bNsisUpdater\b/.test(source.replace(/^\s*\/\/.*$/gm, "")), "no NsisUpdater in the mac main process");
});

test("mac-upgrade: on win32 and linux the probe keeps NsisUpdater", () => {
  for (const platform of ["win32", "linux"]) {
    const source = mainProcessSource({ feedDir: "/f", github: null, wantDownload: false, platform });
    assert.match(source, /new NsisUpdater\(options\)/, `${platform} must use NsisUpdater`);
    assert.ok(!/\bMacUpdater\b/.test(source.replace(/^\s*\/\/.*$/gm, "")), `${platform} must not use MacUpdater`);
  }
});

test("mac-upgrade: the mac probe turns autoInstallOnAppQuit off before the check", () => {
  // MacUpdater inherits AppUpdater's autoInstallOnAppQuit = true. With it on,
  // finishing a --download hands the zip to Squirrel.Mac inside
  // updateDownloaded(), which would try to stage/install an update in the
  // probe and can hang or quit the probe process before it reports. The
  // probe only measures the wire, so it must opt out before checkForUpdates().
  const source = mainProcessSource({ feedDir: "/f", github: null, wantDownload: true, platform: "darwin" });
  const offAt = source.indexOf("updater.autoInstallOnAppQuit = false;");
  assert.notEqual(offAt, -1, "the mac main process must set autoInstallOnAppQuit = false");
  const checkAt = source.indexOf("updater.checkForUpdates()");
  assert.ok(offAt < checkAt, "and it must be set before the first check");
});

test("mac-upgrade: the default platform is the host's own", () => {
  const source = mainProcessSource({ feedDir: "/f", github: null, wantDownload: false });
  const expected = process.platform === "darwin" ? /new MacUpdater\(options\)/ : /new NsisUpdater\(options\)/;
  assert.match(source, expected, "a real probe run uses this host's updater class");
});
