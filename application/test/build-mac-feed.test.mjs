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
 * scripts/build-mac.mjs + scripts/lib/update-feed.mjs.
 *
 * macOS self-hosted feeds reuse the Windows text surgery
 * (scripts/lib/update-feed.mjs): replace the top-level `publish:` block in
 * electron-builder.yml with a single generic entry, hand the temporary config
 * to electron-builder. What has to hold for the mac side:
 *
 *   - the shared helpers are literally the same functions for both platforms
 *     (no second copy that can drift);
 *   - `build-mac.mjs --feed` passes the rest of the args through untouched
 *     (`--mac --publish never` in the documented invocation);
 *   - the printed upload line names the macOS three-piece set
 *     (`latest-mac.yml`, the `.zip`, the `.zip.blockmap`) — not the Windows
 *     `.exe` set;
 *   - a bad or missing feed fails at build time with the documented message
 *     and never spawns electron-builder;
 *   - the real electron-builder.yml is never modified; the patched copy lives
 *     in a temp dir that is removed afterwards.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import * as win from "../scripts/build-win.mjs";
import * as mac from "../scripts/build-mac.mjs";
import { runWithFeed } from "../scripts/lib/update-feed.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const appDir = join(here, "..");
const real = readFileSync(join(appDir, "electron-builder.yml"), "utf8");

test("mac feed: both build scripts share the same publish-block surgery", () => {
  assert.equal(mac.replacePublishBlock, win.replacePublishBlock,
    "build-mac.mjs and build-win.mjs must use the same replacePublishBlock (scripts/lib/update-feed.mjs)");
  assert.equal(mac.genericPublishBlock, win.genericPublishBlock,
    "build-mac.mjs and build-win.mjs must use the same genericPublishBlock");
});

test("mac feed: the real config's publish block is replaced and the mac build config survives", () => {
  const patched = mac.replacePublishBlock(real, mac.genericPublishBlock("https://dl.example.com/sd"));
  assert.equal(patched.split(/\r?\n/).filter((l) => /^publish:/.test(l)).length, 1,
    "exactly one top-level publish: block");
  assert.ok(patched.includes("provider: generic"));
  assert.ok(patched.includes('    url: "https://dl.example.com/sd/"'), "trailing slash added");
  assert.ok(!/^\s+-\s*provider: github\s*$/m.test(patched), "the GitHub entry is gone");
  assert.ok(!/^\s+owner: openJiuwen-ai\s*$/m.test(patched), "nor its owner");
  assert.ok(patched.includes("artifactName: ScienceDiscovery-${version}-mac-${arch}.${ext}"),
    "the mac artifact name survives");
  assert.ok(patched.includes("signIgnore:"), "the mac signing block survives");
  assert.ok(patched.includes("IRON RULE (D4 §5)"), "the frozen-source rationale is intact");
});

test("mac feed: --feed is parsed and the remaining args pass through untouched", () => {
  assert.deepEqual(mac.parseArgs(["--feed", "https://dl.example.com/sd", "--mac", "--publish", "never"]), {
    feed: "https://dl.example.com/sd",
    passthrough: ["--mac", "--publish", "never"],
  });
  assert.deepEqual(mac.parseArgs(["--mac", "--feed=https://dl.example.com/sd/"]), {
    feed: "https://dl.example.com/sd/",
    passthrough: ["--mac"],
  });
  assert.throws(() => mac.parseArgs(["--feed"]), /--feed needs a URL/);
});

test("mac feed: runWithFeed hands electron-builder a temp config with a generic feed and names the macOS three-piece set", () => {
  const logs = [];
  const errs = [];
  const calls = [];
  const status = mac.main(["--feed", "https://dl.example.com/sd", "--mac", "--publish", "never"], {
    spawn: (file, args, opts) => {
      calls.push({ file, args, opts });
      // the temp config must exist, carry the generic feed, and live outside the app dir
      const idx = args.indexOf("--config");
      const cfgPath = args[idx + 1];
      assert.ok(!cfgPath.startsWith(join(appDir, "electron-builder.yml")));
      const text = readFileSync(cfgPath, "utf8");
      assert.ok(text.includes("provider: generic"), "the temp config is the patched one");
      assert.ok(text.includes('url: "https://dl.example.com/sd/"'), "feed url with trailing slash");
      assert.ok(!/^\s+-\s*provider: github\s*$/m.test(text), "github publish entry removed in the temp config");
      assert.ok(text.includes("artifactName: ScienceDiscovery-${version}-mac-${arch}.${ext}"),
        "everything else comes from electron-builder.yml");
      return { status: 0 };
    },
    log: (line) => logs.push(line),
    error: (line) => errs.push(line),
  });
  assert.equal(status, 0, "the child's exit status is returned");
  assert.equal(calls.length, 1, "exactly one electron-builder spawn");
  const [{ file, args, opts }] = calls;
  assert.equal(file, process.execPath, "electron-builder runs through this Node, not npx");
  assert.ok(args[0].endsWith(join("electron-builder", "cli.js")));
  assert.deepEqual(args.slice(3), ["--mac", "--publish", "never"], "passthrough args follow the injected --config");
  assert.equal(opts.cwd, appDir, "electron-builder runs in the application dir");
  assert.equal(opts.stdio, "inherit");
  // temp dir cleaned up after the child exited
  const cfgPath = args[args.indexOf("--config") + 1];
  assert.equal(existsSync(dirname(cfgPath)), false, "the temporary config dir is removed");
  // output names the macOS assets, never the Windows exe
  const out = logs.join("\n");
  assert.match(out, /self-hosted update feed: https:\/\/dl\.example\.com\/sd\s/);
  assert.match(out, /latest-mac\.yml, the \.zip, the \.zip\.blockmap/);
  assert.ok(!/\.exe/.test(out), `the mac build must not advertise Windows artifacts:\n${out}`);
  assert.deepEqual(errs, [], "nothing on stderr for a valid feed");
  assert.ok(real.includes("provider: github"), "the source electron-builder.yml is untouched");
});

test("mac feed: a non-zero electron-builder exit is propagated", () => {
  const status = runWithFeed({
    scriptName: "scripts/build-mac.mjs",
    argv: ["--feed", "https://dl.example.com/sd", "--mac"],
    spawn: () => ({ status: 7 }),
    log: () => {},
    error: () => {},
  });
  assert.equal(status, 7);
});

test("mac feed: a bad feed URL fails at build time and never spawns electron-builder", () => {
  for (const [argv, re] of [
    [["--feed", "not a url"], /--feed is not a URL: not a url/],
    [["--feed", "ftp://dl.example.com/sd"], /--feed must be http\(s\): ftp:\/\/dl\.example\.com\/sd/],
  ]) {
    const errs = [];
    let spawned = false;
    const status = runWithFeed({
      scriptName: "scripts/build-mac.mjs",
      argv,
      spawn: () => { spawned = true; return { status: 0 }; },
      log: () => {},
      error: (line) => errs.push(line),
    });
    assert.equal(status, 2, `${argv.join(" ")} must exit 2`);
    assert.equal(spawned, false, "electron-builder must not start with a bad feed");
    assert.ok(errs.some((l) => re.test(l)), `expected ${re}, got:\n${errs.join("\n")}`);
  }
});

test("mac feed: no --feed prints the build-mac usage and exits 2", () => {
  const errs = [];
  let spawned = false;
  const status = runWithFeed({
    scriptName: "scripts/build-mac.mjs",
    argv: ["--mac"],
    spawn: () => { spawned = true; return { status: 0 }; },
    log: () => {},
    error: (line) => errs.push(line),
  });
  assert.equal(status, 2);
  assert.equal(spawned, false);
  assert.ok(errs.some((l) => /usage: node scripts\/build-mac\.mjs --feed <https:\/\/host\/path\/>/.test(l)),
    `usage names build-mac.mjs:\n${errs.join("\n")}`);
  assert.ok(errs.some((l) => /omit --feed to build against the GitHub feed/.test(l)));
});

test("win feed: the Windows upload hint still names the Windows three-piece set", () => {
  const logs = [];
  const status = win.main(["--feed", "https://dl.example.com/sd", "--win", "--publish", "never"], {
    spawn: () => ({ status: 0 }),
    log: (line) => logs.push(line),
    error: () => {},
  });
  assert.equal(status, 0);
  const out = logs.join("\n");
  assert.match(out, /latest\.yml, the \.exe, the \.exe\.blockmap/);
  assert.ok(!/latest-mac\.yml/.test(out), "the Windows build must not advertise macOS artifacts");
});

// --- documentation pointers (AC-M6) -----------------------------------------

test("mac feed docs: the self-hosted guide has a macOS section covering the contract", () => {
  const doc = readFileSync(join(appDir, "docs", "self-hosted-update-feed.md"), "utf8");
  assert.match(doc, /build-mac\.mjs --feed/, "the macOS build command must be documented");
  assert.match(doc, /latest-mac\.yml/, "the macOS channel filename must be named");
  assert.match(doc, /\.zip\.blockmap/, "the 26.x blockmap name must be named");
  assert.match(doc, /Squirrel\.Mac/, "macOS updates go through Squirrel.Mac; the constraint must be stated");
  assert.match(doc, /same (code[- ]signing|Developer ID|signing)|signature (must )?match/i,
    "Squirrel.Mac only installs an update signed like the running app");
  assert.match(doc, /probe-update-feed\.mjs/, "the real-wire probe must be mentioned for macOS too");
});

test("mac feed docs: the signed-release guide explains the GitHub release's macOS assets", () => {
  const doc = readFileSync(join(appDir, "scripts", "README-signed-release.md"), "utf8");
  assert.match(doc, /latest-mac\.yml/, "the release assets must be named");
  assert.match(doc, /zip\.blockmap/, "the blockmap asset must be named");
  assert.match(doc, /release\.yml/, "the automatic release publisher must be named");
  assert.match(doc, /Squirrel\.Mac|same (code[- ]signing|signing)|signature/i,
    "the signed-update constraint must be stated");
  assert.match(doc, /mac-arm64-unsigned\.dmg/, "an ad-hoc DMG's published -unsigned name must be stated");
  assert.match(doc, /uninstall-mac\.command/, "the uninstaller shipped with every release must be stated");
  assert.match(doc, /sign-macos/, "the signed release dispatch that publishes the feed must be stated");
});

test("mac feed docs: electron-builder.yml points at build-mac.mjs --feed beside build-win.mjs", () => {
  const yml = readFileSync(join(appDir, "electron-builder.yml"), "utf8");
  assert.match(yml, /scripts\/build-mac\.mjs --feed/, "the mac entry point must be documented next to build-win.mjs");
});
