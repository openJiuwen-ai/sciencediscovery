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
 * Real-wire update feed probe (W44).
 *
 *     node scripts/probe-update-feed.mjs --feed <dir> --current 0.4.0 --expect available:0.4.2
 *
 * Answers the one question the 43 mock-based updater tests cannot: does a
 * client built against a given feed actually see the version we think it
 * will see? It runs the REAL electron-updater in a REAL Electron main process
 * against a REAL local HTTP directory, with nothing mocked between them.
 *
 * WHY IT NEEDS ELECTRON, NOT NODE. electron-updater's HTTP executor is
 * Electron's `net` module, and AppUpdater reads the app version from
 * Electron's `app`. A Node-runtime test would exercise neither, so it could
 * pass while the shipped client fails — which is exactly the class of bug
 * this exists to catch.
 *
 * WHAT IT MEASURED, 2026-12-08, against this tree:
 *
 *   feed with latest.yml at 0.4.2, current 0.4.0
 *     → requests: ["latest.yml"] → VERDICT: available 0.4.2
 *   same feed, current 0.4.2
 *     → VERDICT: not-available 0.4.2
 *   feed with the .exe and .blockmap but NO latest.yml
 *     → VERDICT: error ERR_UPDATER_CHANNEL_FILE_NOT_FOUND
 *   provider: github at the real repo, current 0.4.1
 *     → error ERR_UPDATER_CHANNEL_FILE_NOT_FOUND for
 *       .../releases/download/v0.4.1/latest.yml (404)
 *
 * That last line is the production fault this branch exists to fix: v0.4.1
 * was published without latest.yml (its assets are the .exe, a .dmg and two
 * Linux binaries), so every installed client asked for a file that was not
 * there and reported nothing to the user.
 *
 * The probe is deliberately a standalone script rather than a test: it needs
 * a graphical-ish Electron process and a real HTTP socket, so it belongs in a
 * release checklist (run it before uploading a feed) more than in the unit
 * suite. `test/update-feed-probe.test.mjs` pins the pieces that can run
 * headless: feed construction and verdict parsing.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const electronBin = join(root, "node_modules", "electron", "dist",
  process.platform === "win32" ? "electron.exe" : process.platform === "darwin" ? "Electron.app/Contents/MacOS/Electron" : "electron");

function parseArgs(argv) {
  const args = { feed: null, current: "0.4.0", expect: null, github: null, download: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const take = () => argv[++i];
    if (a === "--feed") args.feed = take();
    else if (a.startsWith("--feed=")) args.feed = a.slice(7);
    else if (a === "--current") args.current = take();
    else if (a.startsWith("--current=")) args.current = a.slice(10);
    else if (a === "--expect") args.expect = take();
    else if (a.startsWith("--expect=")) args.expect = a.slice(9);
    else if (a === "--download") args.download = true;
    else if (a === "--github") args.github = take();
    else throw new Error(`unknown argument: ${a}`);
  }
  return args;
}

/**
 * The main-process half. Written to a temporary app directory at run time so
 * the probe stays one file: an Electron entry point must be the `main` of a
 * package.json, and shipping a second checked-in app directory for it would
 * be a lot of ceremony for a release-check script.
 */
function mainProcessSource({ feedDir, github, wantDownload }) {
  return `
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const feedDir = ${JSON.stringify(feedDir)};
const github = ${JSON.stringify(github)};
const wantDownload = ${wantDownload === true};
const requests = [];

function serve(root) {
  return new Promise((done) => {
    const server = http.createServer((req, res) => {
      const rel = decodeURIComponent((req.url || "/").split("?")[0]).replace(/^\\/+/, "");
      requests.push(rel);
      const file = path.join(root, rel);
      if (!file.startsWith(path.resolve(root))) return res.writeHead(403).end();
      fs.readFile(file, (err, data) => {
        // 404 is a RESULT: electron-updater turns it into
        // ERR_UPDATER_CHANNEL_FILE_NOT_FOUND, and that difference is what the
        // probe measures. Swallowing it here would fake a passing feed.
        if (err) return res.writeHead(404).end("not found");
        res.writeHead(200, { "content-length": data.length }).end(data);
      });
    });
    server.listen(0, "127.0.0.1", () => done({ server, port: server.address().port }));
  });
}

(async () => {
  const { app } = require("electron");
  const { NsisUpdater } = require("electron-updater");
  await app.whenReady();

  let options;
  let closer = () => {};
  if (github !== null) {
    options = { provider: "github", owner: github.owner, repo: github.repo, releaseType: "draft" };
  } else {
    const { server, port } = await serve(feedDir);
    options = { provider: "generic", url: "http://127.0.0.1:" + port + "/", channel: "latest" };
    closer = () => server.close();
  }

  const updater = new NsisUpdater(options);
  // A dev run has isPackaged === false, and checkForUpdates() short-circuits to
  // null in that case (isUpdaterActive). This flag is electron-updater's own
  // escape hatch for exactly that: it says "treat this as packaged", which is
  // what makes the probe exercise the wire instead of returning early.
  updater.forceDevUpdateConfig = true;
  updater.logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

  const done = new Promise((resolve) => {
    updater.on("update-available", (info) => resolve({ kind: "available", version: info.version }));
    updater.on("update-not-available", (info) => resolve({ kind: "none", version: info.version }));
    updater.on("error", (err) => resolve({ kind: "error", code: err.code || String(err.message || err) }));
  });
  updater.checkForUpdates().catch((err) => {});
  const verdict = await Promise.race([done, new Promise((r) => setTimeout(() => r({ kind: "timeout" }), 20000))]);

  // Optional download half. "available" only proves the announcement was read;
  // an upgrade that cannot fetch the payload is still a broken upgrade, and the
  // two halves fail for entirely different reasons (bad latest.yml vs. a
  // payload the server will not serve, a sha512 mismatch, a range request the
  // host rejects). Only run it when the caller asked.
  let download = null;
  if (wantDownload && verdict.kind === "available") {
    let bytes = 0;
    let total = 0;
    const progress = new Promise((resolve) => {
      updater.on("download-progress", (p) => { bytes = p.transferred; total = p.total; });
      // The completion event is authoritative: a small payload can finish
      // without emitting a single progress tick (the emitter is throttled),
      // which is why a byte counter alone read 0 for a 2MB file that had in
      // fact landed intact on disk.
      updater.on("update-downloaded", (info) => resolve({ outcome: "downloaded", files: info.files }));
      updater.on("error", (err) => resolve({ outcome: "error:" + (err.code || err.message) }));
    });
    updater.downloadUpdate().catch(() => {});
    const settled = await Promise.race([progress, new Promise((r) => setTimeout(() => r({ outcome: "timeout" }), 60000))]);
    // The byte count comes from the file that actually landed, not from the
    // progress emitter: for a small payload neither event carries a transfer
    // total, and reporting 0 next to "downloaded" reads like a failure.
    let landed = 0;
    try { landed = fs.statSync(updater.downloadedUpdateHelper?.file ?? "").size; } catch { landed = 0; }
    download = {
      outcome: settled.outcome,
      bytes: Math.max(bytes, total, landed),
      files: settled.files ?? null,
    };
  }

  closer();

  // One machine-readable line, so the caller parses a contract rather than
  // a log. Everything else the script prints is for a human reading along.
  console.log("PROBE_RESULT " + JSON.stringify({ ...verdict, current: updater.currentVersion.version, requests, download }));
  app.exit(0);
})();
`;
}

function main() {
  let args;
  try { args = parseArgs(process.argv.slice(2)); }
  catch (err) { console.error(String(err.message)); process.exit(2); }

  if (args.feed === null && args.github === null) {
    console.error("usage: node scripts/probe-update-feed.mjs --feed <dir> [--current 0.4.0] [--expect available:0.4.2]");
    console.error("       node scripts/probe-update-feed.mjs --github owner/repo [--current 0.4.1]");
    process.exit(2);
  }
  if (!existsSync(electronBin)) {
    console.error(`electron not found at ${electronBin} — install dependencies first`);
    process.exit(2);
  }

  const github = args.github === null ? null : (() => {
    const [owner, repo] = args.github.split("/");
    if (!owner || !repo) throw new Error("--github wants owner/repo");
    return { owner, repo };
  })();

  try {
    // The probe app lives INSIDE `application/` so that require() resolves
    // electron-updater from this package's own node_modules — the same copy
    // the shipped shell uses, not a second install. Node walks up from
    // application/.probe-tmp/ and finds application/node_modules.
    const appDir = join(root, ".probe-tmp");
    rmSync(appDir, { force: true, recursive: true });
    mkdirSync(appDir, { recursive: true });
    writeFileSync(join(appDir, "package.json"), JSON.stringify({
      name: "sd-update-probe", version: args.current, main: "main.cjs", private: true,
    }, null, 2));
    writeFileSync(join(appDir, "main.cjs"), mainProcessSource({ feedDir: args.feed === null ? null : resolve(args.feed), github, wantDownload: args.download }));
    // The DOWNLOAD half needs an app-update.yml on disk: DownloadedUpdateHelper
    // reads `updaterCacheDirName` from it to decide where the payload goes, and
    // without the file the download dies with ENOENT before a single byte moves
    // (the check half never touches it, which is why --download needs this and
    // a plain probe does not). In a packaged client electron-builder writes
    // this file into resources/; here the probe writes the minimum it needs.
    writeFileSync(join(appDir, "dev-app-update.yml"), [
      "provider: generic",
      `url: ${JSON.stringify(args.feed === null ? "https://example.invalid/" : `file://${resolve(args.feed)}`)}`,
      "channel: latest",
      "updaterCacheDirName: sd-update-probe",
      "",
    ].join("\n"));

    // ELECTRON_RUN_AS_NODE makes `require("electron")` return the binary path
    // instead of the API, which silently produces "app is undefined" errors.
    // It is set in some CI/shell environments, so it is cleared explicitly.
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;

    const run = spawnSync(electronBin, [appDir], { cwd: root, encoding: "utf8", env, timeout: 60_000 });
    const output = `${run.stdout ?? ""}${run.stderr ?? ""}`;
    const line = output.split(/\r?\n/).find((l) => l.startsWith("PROBE_RESULT "));
    if (line === undefined) {
      console.error("probe did not report a verdict. Raw output:\n" + output.trim());
      process.exit(1);
    }

    const result = JSON.parse(line.slice("PROBE_RESULT ".length));
    const verdict = result.kind === "available" ? `available:${result.version}`
      : result.kind === "none" ? `not-available:${result.version}`
        : `${result.kind}:${result.code ?? ""}`;
    console.log(`current=${result.current}  requests=${JSON.stringify(result.requests)}`);
    console.log(`verdict=${verdict}`);
    if (result.download !== null && result.download !== undefined) {
      console.log(`download=${result.download.outcome}  bytes=${result.download.bytes}`);
    }

    if (args.expect !== null) {
      if (verdict === args.expect) {
        console.log(`expectation met (${args.expect})`);
      } else {
        console.error(`EXPECTATION FAILED: wanted ${args.expect}, got ${verdict}`);
        process.exit(1);
      }
    }
  } finally {
    rmSync(join(root, ".probe-tmp"), { force: true, recursive: true });
  }
}

// Run only when invoked directly. The test suite imports this module to pin
// the argument contract, and an unconditional main() would launch Electron
// (or print usage and exit 2) during that import.
const invokedDirectly =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) main();

export { parseArgs as parseProbeArgs };
