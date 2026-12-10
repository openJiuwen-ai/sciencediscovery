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
 * Build a Windows installer pointed at a self-hosted / archived update feed
 * instead of the GitHub release feed (W43).
 *
 *     node scripts/build-win.mjs --feed https://dl.example.com/sciencediscovery/
 *
 * ============================================================================
 * WHY THIS IS A SCRIPT AND NOT TWO YAML FILES
 * ============================================================================
 *
 * The natural shape — `electron-builder.selfhosted.yml` with
 * `extends: electron-builder.yml` and a different `publish` — DOES NOT WORK,
 * and it fails silently. Measured against app-builder-lib@26.15.3:
 *
 *   1. Configs merge with builder-util's `deepAssign`, whose array semantics
 *      are CONCAT, not replace:
 *        deepAssign({publish:[A]}, {publish:[B]})  →  [A, B]
 *      So the inherited GitHub entry survives and lands FIRST.
 *
 *   2. `PublishManager.getAppUpdatePublishConfiguration` uses
 *      `publishConfigs[0]` when writing the packaged app-update.yml. First
 *      entry wins. The artifact would still dial GitHub while the build log
 *      says "generic".
 *
 *   3. `--config.publish.url=...` on the command line does not help either:
 *      `mergePublish` applies the CLI object onto `publish[0]` rather than
 *      replacing the array, so the result is `provider: github` WITH a
 *      useless `url` key. Adding `--config.publish.provider=generic` does
 *      flip the provider but leaves `owner`/`repo`/`releaseType` behind, and
 *      the schema validator REJECTS that mixture ("configuration.publish.0
 *      should be one of these").
 *
 * So the only reliable place to swap the feed is a config where the `publish`
 * array is replaced wholesale, not merged. This script writes exactly that:
 * it reads electron-builder.yml, substitutes the publish block, and hands the
 * result to electron-builder as a temporary config. The main config stays the
 * single source of truth for everything else.
 *
 * ============================================================================
 * WHAT THE USER ASKS FOR vs WHAT IS POSSIBLE
 * ============================================================================
 *
 * "Can the update address be configured?" — at BUILD time, yes, and this is
 * that path. At RUNTIME, no, and no amount of YAML changes it:
 *
 *   app-update.yml is written into the artifact during packaging
 *   (PublishManager.onAfterPack) and read by the shell at launch
 *   (AppUpdater.loadUpdateConfig → app.appUpdateConfigPath). The address is
 *   frozen into each installed build. `setFeedURL()` still exists, but the
 *   address it would be called with has to come from somewhere the client can
 *   read — and there is no such channel here. Adding one (fetch a config URL,
 *   then setFeedURL) is a security decision, not a config line: see the
 *   publisherName note below, and do not add it casually.
 *
 * The feed directory holds three files per release, all of which a normal
 * Windows build writes to release/ — upload them together and the release is
 * published. There is no server API beyond a static HTTP(S) directory:
 *
 *   latest.yml                                     ← the announcement
 *   ScienceDiscovery-<version>-win-x64-setup.exe   ← the payload
 *   ScienceDiscovery-<version>-win-x64-setup.exe.blockmap
 *
 * Windows has no arch suffix in the channel filename (electron-updater's
 * getChannelFilePrefix returns "" for win32), so it is always `latest.yml`.
 *
 * When a latest.yml has to be assembled or edited by hand: electron-updater
 * checks a downloaded installer against the sha512 inside `files[]`, not the
 * top-level sha512 copy. A feed whose top-level value is wrong still downloads
 * and installs; one whose nested value is wrong fails with a checksum
 * mismatch. Edit the nested value.
 *
 * ============================================================================
 * SIGNATURES — READ BEFORE USING THIS
 * ============================================================================
 *
 * NsisUpdater.verifySignature() returns null (i.e. PASSES) when
 * `publisherName` is absent from the packaged app-update.yml, and
 * electron-builder only fills that field in when code-signing verification is
 * forced. An unsigned build served from a feed therefore installs whatever
 * that feed serves, from whoever serves it. Self-hosting does not avoid
 * signing; it changes who can hand your users an executable. Point this at a
 * host you control, and sign the builds.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const configPath = join(root, "electron-builder.yml");

/**
 * The command line that runs electron-builder: this Node, its cli.js, the
 * arguments. No `npx`, and no shell.
 *
 * `npx` arrives as `npx.cmd` on Windows, and Node refuses to spawn a `.cmd`
 * file without a shell (measured: `spawnSync npx.cmd EINVAL`), so the script
 * died before electron-builder ever started. Opening a shell would fix that
 * but would also hand every passthrough argument to cmd.exe to reinterpret.
 * Resolving the CLI's own entry file avoids both: one executable, one
 * argument vector, nothing in between. Resolved from this package so it is
 * the electron-builder the lockfile pinned, not whatever is on PATH.
 */
function electronBuilderCommand(passthrough) {
  const electronBuilderRequire = createRequire(join(root, "package.json"));
  const manifestDir = dirname(electronBuilderRequire.resolve("electron-builder/package.json"));
  // The entry file is read from the package's own `bin` map rather than
  // guessed, so a renamed cli.js in a future version fails loudly here
  // instead of at the spawn.
  const pkg = electronBuilderRequire("electron-builder/package.json");
  const entry = pkg && typeof pkg.bin === "object" && pkg.bin !== null && typeof pkg.bin["electron-builder"] === "string"
    ? pkg.bin["electron-builder"]
    : null;
  if (!entry) throw new Error("electron-builder's package.json declares no electron-builder bin");
  return { file: process.execPath, args: [join(manifestDir, entry), ...passthrough] };
}

/** Parse `--feed <url>` / `--feed=<url>`; everything else is passed through. */
function parseArgs(argv) {
  let feed = null;
  const passthrough = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--feed") {
      feed = argv[++i] ?? null;
      if (feed === null) throw new Error("--feed needs a URL");
      continue;
    }
    if (arg.startsWith("--feed=")) {
      feed = arg.slice("--feed=".length);
      continue;
    }
    passthrough.push(arg);
  }
  return { feed, passthrough };
}

/**
 * Remove the top-level `publish:` block and put `replacement` in its place.
 *
 * Text surgery rather than YAML round-tripping: js-yaml would reflow the
 * entire file (comments gone, quoting changed), and this file is heavily
 * commented on purpose — those comments are the record of why the feed is
 * frozen. The block starts at a column-0 `publish:` and ends at the next
 * column-0 non-blank, non-comment line.
 */
function replacePublishBlock(yamlText, replacement) {
  const lines = yamlText.split(/\r?\n/);
  const start = lines.findIndex((line) => /^publish:\s*$/.test(line));
  if (start === -1) throw new Error("electron-builder.yml has no top-level publish: block to replace");
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    if (!/^\s/.test(line)) { end = i; break; }
  }
  return [...lines.slice(0, start), ...replacement, ...lines.slice(end)].join("\n");
}

/** The generic publish block, as YAML, indented to sit under `publish:`. */
function genericPublishBlock(feed) {
  // Trailing slash matters. electron-updater resolves `latest.yml` against
  // this URL with newUrlFromBase(), which replaces the last path segment when
  // the slash is missing — `https://host/sd` would be read as a FILE named
  // `sd`, and the channel request would land on `https://host/latest.yml`.
  const url = feed.endsWith("/") ? feed : `${feed}/`;
  return [
    "publish:",
    "  - provider: generic",
    `    url: ${JSON.stringify(url)}`,
    "    channel: latest",
  ];
}

function main() {
  const { feed, passthrough } = parseArgs(process.argv.slice(2));
  if (feed === null) {
    console.error("usage: node scripts/build-win.mjs --feed <https://host/path/> [electron-builder args…]");
    console.error("       (omit --feed to build against the GitHub feed in electron-builder.yml)");
    process.exit(2);
  }

  let feedUrl;
  try {
    feedUrl = new URL(feed).toString();
  } catch {
    console.error(`--feed is not a URL: ${feed}`);
    process.exit(2);
  }
  if (!/^https?:$/.test(new URL(feedUrl).protocol)) {
    // electron-updater would try anyway and fail at runtime, in the installed
    // app, where nobody can see the reason. Refuse at build time instead.
    console.error(`--feed must be http(s): ${feed}`);
    process.exit(2);
  }

  const yamlText = readFileSync(configPath, "utf8");
  const patched = replacePublishBlock(yamlText, genericPublishBlock(feedUrl));
  const dir = mkdtempSync(join(tmpdir(), "sd-selfhosted-"));
  let status;
  try {
    const out = join(dir, "electron-builder.yml");
    writeFileSync(out, patched, "utf8");

    console.log(`self-hosted update feed: ${feedUrl}`);
    console.log(`  config: ${out} (publish block replaced; everything else from electron-builder.yml)`);
    console.log("  publish these three from release/ together: latest.yml, the .exe, the .exe.blockmap");

    // No process.exit() here: it does not run `finally`, so the temp dir
    // below would be left in %TEMP% on every build. The code is recorded and
    // applied after the cleanup.
    const command = electronBuilderCommand(["--config", out, ...passthrough]);
    const result = spawnSync(command.file, command.args, { cwd: root, stdio: "inherit" });
    if (result.error !== undefined) throw result.error;
    status = result.status ?? 1;
  } finally {
    // The temp dir holds nothing worth keeping once the child has exited, and
    // a leaked one per build is noise in %TEMP%.
    rmSync(dir, { force: true, recursive: true });
  }
  process.exitCode = status;
}

// Run only when invoked directly. The test suite imports this module to pin
// the text surgery, and an unconditional main() would spawn electron-builder
// during that import.
const invokedDirectly =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) main();

export { electronBuilderCommand, genericPublishBlock, main, parseArgs, replacePublishBlock };
