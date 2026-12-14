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
 * scripts/build-win.mjs (W43).
 *
 * The interesting half is the text surgery on electron-builder.yml, because
 * everything else in that script is a subprocess handoff. What has to hold:
 * the publish block is REPLACED (not appended to), the rest of the file
 * survives, and a feed URL without a trailing slash gets one.
 *
 * The comment above `publish:` in the real file is long and contains lines
 * that look like config (`#   latest.yml`, `#  - provider: generic`). It must
 * not be mistaken for the block and must not be eaten: it is the record of
 * why the feed is frozen, and losing it silently is exactly the kind of thing
 * a text-surgery step does.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { electronBuilderCommand, genericPublishBlock, replacePublishBlock } from "../scripts/build-win.mjs";
import { spawnSync } from "node:child_process";

const here = dirname(fileURLToPath(import.meta.url));
const real = readFileSync(join(here, "..", "electron-builder.yml"), "utf8");

test("W43: the command runs electron-builder through this Node, not npx", () => {
  // npx is npx.cmd on Windows, and Node refuses to spawn a .cmd file without
  // a shell (spawnSync npx.cmd EINVAL), so the script died before the build
  // began. The command is now one executable and one argument vector.
  const { file, args } = electronBuilderCommand(["--config", "x.yml", "--win"]);
  assert.equal(file, process.execPath, "the interpreter running the script runs the builder");
  assert.ok(args[0].endsWith(join("electron-builder", "cli.js")), `the builder's own entry: ${args[0]}`);
  assert.deepEqual(args.slice(1), ["--config", "x.yml", "--win"], "passthrough arguments are passed through untouched");
  assert.ok(!args.some((arg) => /npx/i.test(arg)), "npx is not on the command line");
});

test("W43: that command actually starts electron-builder", () => {
  // The shape of the command is worth nothing if it does not run. This is the
  // real spawn, on whichever host runs the suite.
  const { file, args } = electronBuilderCommand(["--version"]);
  const result = spawnSync(file, args, { encoding: "utf8" });
  assert.equal(result.error, undefined, `electron-builder did not start: ${result.error}`);
  assert.equal(result.status, 0, `electron-builder exited ${result.status}: ${result.stderr}`);
  assert.match(result.stdout, /^\d+\.\d+\.\d+/, "it printed a version");
});

test("W43: the generated block is a generic feed with a trailing-slash URL", () => {
  assert.deepEqual(genericPublishBlock("https://dl.example.com/sd"), [
    "publish:",
    "  - provider: generic",
    '    url: "https://dl.example.com/sd/"',
    "    channel: latest",
  ]);
});

test("W43: an already-slashed URL is not given a second slash", () => {
  const block = genericPublishBlock("https://dl.example.com/sd/");
  assert.equal(block[2], '    url: "https://dl.example.com/sd/"');
});

test("W43: the real config's publish block is replaced, not appended to", () => {
  const patched = replacePublishBlock(real, genericPublishBlock("https://dl.example.com/sd/"));
  const publishLines = patched.split(/\r?\n/).filter((line) => /^publish:/.test(line));
  assert.equal(publishLines.length, 1, "one top-level publish: block, not two");
  assert.ok(patched.includes("provider: generic"), "the generic provider is there");
  // The GitHub entry is gone from the config body. It still appears in the
  // comments above, which is why this looks for the indented key.
  assert.ok(!/^\s+-\s*provider: github\s*$/m.test(patched), "no github publish entry is left behind");
  assert.ok(!/^\s+owner: openJiuwen-ai\s*$/m.test(patched), "nor its owner");
});

test("W43: everything outside the publish block survives", () => {
  const patched = replacePublishBlock(real, genericPublishBlock("https://dl.example.com/sd/"));
  assert.ok(patched.startsWith(real.slice(0, 200)), "the header comment block is intact");
  assert.ok(patched.includes("appId: cn.sciencediscovery.desktop"), "appId survived");
  assert.ok(patched.includes("artifactName: ScienceDiscovery-${version}-win-x64-setup.${ext}"),
    "artifact names survived");
  assert.ok(patched.includes("signIgnore:"), "the macOS signing block survived");
  assert.ok(patched.includes("IRON RULE (D4 §5)"), "the frozen-source rationale is intact");
});

test("W43: a file with no publish block is an error, not a silent append", () => {
  assert.throws(
    () => replacePublishBlock("appId: x\n", genericPublishBlock("https://dl.example.com/")),
    /no top-level publish: block/,
  );
});

test("W43: comments and blanks inside the block do not move its end", () => {
  // If the scan treated the first blank line as the end, the swap would leave
  // the old entries below the new ones — two providers again, which is the
  // bug this whole script exists to avoid.
  const text = [
    "appId: x",
    "publish:",
    "  - provider: github",
    "",
    "    # indented explanation",
    "    owner: o",
    "nsis:",
    "  oneClick: false",
  ].join("\n");
  const patched = replacePublishBlock(text, genericPublishBlock("https://dl.example.com/"));
  assert.ok(!patched.includes("provider: github"), "the old entry is gone");
  assert.ok(patched.includes("nsis:"), "the following block is still there");
  assert.ok(patched.indexOf("publish:") < patched.indexOf("nsis:"), "order preserved");
});

test("W43: a commented-out provider above publish: is not read as the block", () => {
  const text = [
    "# publish:",
    "#  - provider: github",
    "appId: x",
    "publish:",
    "  - provider: github",
    "    owner: o",
    "",
  ].join("\n");
  const patched = replacePublishBlock(text, genericPublishBlock("https://dl.example.com/"));
  assert.ok(patched.startsWith("# publish:"), "the comment line is untouched");
  assert.ok(patched.includes("provider: generic"), "the real block was the one replaced");
  assert.equal(patched.split(/\r?\n/).filter((line) => /^publish:/.test(line)).length, 1);
});
