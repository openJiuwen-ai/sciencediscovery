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
 * Shared helpers for building a desktop installer against a self-hosted /
 * archived update feed instead of the GitHub release feed (W43, macOS
 * build-mac.mjs).
 *
 * WHY TEXT SURGERY INSTEAD OF A SECOND YAML / A CLI OVERRIDE
 * ----------------------------------------------------------
 * app-builder-lib@26.15.3 merges configs with builder-util's `deepAssign`,
 * whose array semantics are CONCAT: a second config that only declares
 * `publish: [B]` merges to `[A, B]`, the inherited GitHub entry stays FIRST,
 * and `PublishManager.getAppUpdatePublishConfiguration` reads
 * `publishConfigs[0]` when writing the packaged app-update.yml. The result is
 * an artifact that dials GitHub while the build log says "generic".
 * `--config.publish.url=...` appends to `publish[0]` instead of replacing the
 * array; `--config.publish.provider=generic` leaves `owner`/`repo`/
 * `releaseType` behind and the schema validator rejects that mixture.
 *
 * So the publish array has to be replaced WHOLESALE, and the only place that
 * can happen reliably is a patched copy of electron-builder.yml handed to
 * electron-builder as a temporary `--config`. The main config stays the
 * single source of truth for everything else (including the long comment
 * block above `publish:` — the record of why the feed is frozen — which
 * js-yaml round-tripping would delete).
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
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

/**
 * Run electron-builder against a temporary copy of electron-builder.yml whose
 * publish block is the generic feed.
 *
 * `spawn`, `log` and `error` are injectable so the test suite can inspect the
 * generated config and the printed upload hint without starting a real build.
 * Returns the child's exit status (or 2 for a usage/validation failure).
 */
function runWithFeed({
  scriptName,
  argv,
  spawn = (file, args, opts) => spawnSync(file, args, opts),
  log = (line) => console.log(line),
  error = (line) => console.error(line),
  uploadHint,
}) {
  const { feed, passthrough } = parseArgs(argv);
  if (feed === null) {
    error(`usage: node ${scriptName} --feed <https://host/path/> [electron-builder args…]`);
    error("       (omit --feed to build against the GitHub feed in electron-builder.yml)");
    return 2;
  }

  let feedUrl;
  try {
    feedUrl = new URL(feed).toString();
  } catch {
    error(`--feed is not a URL: ${feed}`);
    return 2;
  }
  if (!/^https?:$/.test(new URL(feedUrl).protocol)) {
    // electron-updater would try anyway and fail at runtime, in the installed
    // app, where nobody can see the reason. Refuse at build time instead.
    error(`--feed must be http(s): ${feed}`);
    return 2;
  }

  const yamlText = readFileSync(configPath, "utf8");
  const patched = replacePublishBlock(yamlText, genericPublishBlock(feedUrl));
  const dir = mkdtempSync(join(tmpdir(), "sd-selfhosted-"));
  let status;
  try {
    const out = join(dir, "electron-builder.yml");
    writeFileSync(out, patched, "utf8");

    log(`self-hosted update feed: ${feedUrl}`);
    log(`  config: ${out} (publish block replaced; everything else from electron-builder.yml)`);
    log(`  publish these three from release/ together: ${uploadHint}`);

    // No process.exit() here: it does not run `finally`, so the temp dir
    // below would be left in %TEMP% on every build. The code is recorded and
    // applied after the cleanup.
    const command = electronBuilderCommand(["--config", out, ...passthrough]);
    const result = spawn(command.file, command.args, { cwd: root, stdio: "inherit" });
    if (result.error !== undefined) throw result.error;
    status = result.status ?? 1;
  } finally {
    // The temp dir holds nothing worth keeping once the child has exited, and
    // a leaked one per build is noise in %TEMP%.
    rmSync(dir, { force: true, recursive: true });
  }
  return status;
}

export {
  configPath,
  electronBuilderCommand,
  genericPublishBlock,
  parseArgs,
  replacePublishBlock,
  root,
  runWithFeed,
};
