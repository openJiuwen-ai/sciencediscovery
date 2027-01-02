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
 * lib/pyc-path.mjs — which .py files the precompile step must leave out.
 *
 * The predicate decides what a 40-minute build compiles. A file it wrongly
 * excludes ships without bytecode (a slower first run); a file it wrongly
 * includes fails the whole compileall run. So each rule is pinned at its
 * exact boundary, on both sides, for each platform the script builds for.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

import {
  NAME_LIMIT_BYTES,
  PYC_TEMP_SUFFIX_MAX,
  WINDOWS_PATH_LIMIT,
  pycPathDelta,
  pycSuffixForVersion,
  pycSuffixFrom,
  pycWriteExceedsLimit,
  uncompilablePycFiles,
} from "../scripts/lib/pyc-path.mjs";

const SUFFIX = ".cpython-312.pyc";
const STEM = "n".repeat(10);

/** What py_compile writes for a Windows source path: the name moves into an
 *  `__pycache__` directory beside it. Built the way the predicate builds it. */
function compiledWindowsPath(source) {
  const directory = source.slice(0, source.lastIndexOf("\\") + 1);
  const name = source.slice(directory.length, -".py".length);
  return `${directory}__pycache__\\${name}${SUFFIX}`;
}

/** A Windows source path whose compiled file is exactly `pycUnits` units long.
 *
 *  Only the directory varies, one unit at a time, so a case can sit exactly on
 *  either side of a boundary. The directory is sized by measuring, not by a
 *  hand-computed constant. */
function windowsSourceWithPycLength(pycUnits) {
  const build = (directoryLength) => `C:\\${"d".repeat(directoryLength)}\\${STEM}.py`;
  const overshoot = compiledWindowsPath(build(pycUnits)).length - pycUnits;
  return build(pycUnits - overshoot);
}

test("pyc-path: the version-derived suffix matches a normal CPython build", () => {
  assert.equal(pycSuffixForVersion("3.12"), ".cpython-312.pyc");
  assert.equal(pycSuffixForVersion("3.13"), ".cpython-313.pyc");
});

test("pyc-path: the path cost is fixed and accounts for the suffix length", () => {
  assert.equal(pycPathDelta(SUFFIX), "__pycache__/".length + SUFFIX.length - ".py".length);
  // A free-threaded suffix is one character longer, and the cost follows it.
  assert.equal(pycPathDelta(".cpython-313t.pyc"), pycPathDelta(".cpython-313.pyc") + 1);
});

test("pyc-path: the interpreter's own answer is the suffix, whatever the build", () => {
  // py_compile names the file through cache_from_source, so asking for that
  // is asking for the real name rather than deriving one from the version.
  const freeThreaded = pycSuffixFrom("python", () => "/x/__pycache__/y.cpython-313t.pyc");
  assert.equal(freeThreaded, ".cpython-313t.pyc");
  const debug = pycSuffixFrom("python", () => "/x/__pycache__/y.cpython-312d.pyc\n");
  assert.equal(debug, ".cpython-312d.pyc");
  // On Windows the interpreter answers with backslashes ("\x\__pycache__\y…").
  // Reading only the forward-slash form made every Windows build fall back to
  // a guess.
  const windows = pycSuffixFrom("python", () => "\\x\\__pycache__\\y.cpython-312.pyc");
  assert.equal(windows, ".cpython-312.pyc");
});

test("pyc-path: an interpreter that cannot be run, or answers oddly, yields null rather than a guess", () => {
  const throwing = () => { throw new Error("spawn python ENOENT"); };
  assert.equal(pycSuffixFrom("does-not-exist", throwing), null);
  const oddAnswers = [
    "",
    "Traceback (most recent call last)",
    "/x/__pycache__/other.cpython-312.pyc",
    "/x/__pycache__/y.cpython-312.pyc/extra",
    "/x/y.cpython-312.pyc",
    "/x/__pycache__/y.exe",
  ];
  for (const answer of oddAnswers) {
    assert.equal(pycSuffixFrom("python", () => answer), null, `must reject: ${JSON.stringify(answer)}`);
  }
});

test("pyc-path: on Windows the full-path limit counts the longer temporary name", () => {
  // MAX_PATH is a 260-unit buffer that includes its terminating null: 259
  // units is the longest path that can be written, and 260 is refused. The
  // temporary name py_compile writes first is the longest form, so it is what
  // decides. The fixture places that name at 259 and at 260 units.
  const opts = { family: "win32", suffix: SUFFIX };
  assert.equal(WINDOWS_PATH_LIMIT, 260);
  assert.equal(PYC_TEMP_SUFFIX_MAX, 21);

  // Pin the fixture itself: the compiled path has the length it claims.
  for (const units of [250, 259, 260, 300]) {
    const source = windowsSourceWithPycLength(units);
    assert.equal(compiledWindowsPath(source).length, units, `fixture: ${units} units`);
  }

  const justInside = windowsSourceWithPycLength(WINDOWS_PATH_LIMIT - PYC_TEMP_SUFFIX_MAX - 1);
  assert.equal(pycWriteExceedsLimit(justInside, opts), false, "a temporary name of 259 units is writable");
  const atLimit = windowsSourceWithPycLength(WINDOWS_PATH_LIMIT - PYC_TEMP_SUFFIX_MAX);
  assert.equal(pycWriteExceedsLimit(atLimit, opts), true, "a temporary name of 260 units is refused");

  // A shallow path is the ordinary case.
  assert.equal(pycWriteExceedsLimit("C:\\sd\\pkg\\mod.py", opts), false);
});

test("pyc-path: off Windows there is no full-path limit", () => {
  // The same deep path that Windows refuses compiles fine on macOS. Excluding
  // it there would ship bytecode-less files for no reason.
  const deep = `/Volumes/${"long-directory-name/".repeat(40)}${"x".repeat(60)}.py`;
  assert.ok(deep.length > WINDOWS_PATH_LIMIT, "fixture is deeper than the Windows limit");
  assert.equal(pycWriteExceedsLimit(deep, { family: "win32", suffix: SUFFIX }), true);
  assert.equal(pycWriteExceedsLimit(deep, { family: "darwin", suffix: SUFFIX }), false);
});

test("pyc-path: the name limit applies on every platform and is counted in bytes", () => {
  // The temporary name is stem + suffix + 21 units. The longest writable stem
  // is what that leaves out of 255.
  const longest = NAME_LIMIT_BYTES - PYC_TEMP_SUFFIX_MAX - SUFFIX.length;
  const atLongest = `/${"s".repeat(longest)}.py`;
  const oneOver = `/${"s".repeat(longest + 1)}.py`;
  assert.equal(pycWriteExceedsLimit(atLongest, { family: "darwin", suffix: SUFFIX }), false);
  assert.equal(pycWriteExceedsLimit(oneOver, { family: "darwin", suffix: SUFFIX }), true);
  assert.equal(pycWriteExceedsLimit(`C:\\${"s".repeat(longest + 1)}.py`, { family: "win32", suffix: SUFFIX }), true);

  // Bytes, not characters: three bytes per character here.
  const wide = "中".repeat(Math.floor((longest + 1) / 3) + 1);
  assert.ok(wide.length <= longest, "fixture: few enough CHARACTERS to look safe");
  assert.equal(pycWriteExceedsLimit(`/${wide}.py`, { family: "darwin", suffix: SUFFIX }), true, "but too many bytes");
});

test("pyc-path: only .py files are considered", () => {
  assert.equal(pycWriteExceedsLimit("/a/b.txt", { family: "win32", suffix: SUFFIX }), false);
});

test("pyc-path: the walk reports exactly the files that exceed, and nothing else", () => {
  const longest = NAME_LIMIT_BYTES - PYC_TEMP_SUFFIX_MAX - SUFFIX.length;
  const overlong = `${"s".repeat(longest + 1)}.py`;
  const file = (name) => ({ name, isDirectory: () => false });
  const directory = (name) => ({ name, isDirectory: () => true });
  const tree = new Map([
    ["/pkg", [directory("sub"), file("ok.py"), file(overlong), file("notes.txt"), file(`${"s".repeat(longest + 1)}.txt`)]],
    ["/pkg/sub", [file("deep.py"), directory("locked")]],
    ["/pkg/sub/locked", null], // a directory that cannot be listed
  ]);
  const list = (dir) => {
    const entries = tree.get(dir);
    if (entries === null) throw new Error("EACCES");
    return entries;
  };
  const found = uncompilablePycFiles("/pkg", { family: "darwin", suffix: SUFFIX, list });
  assert.deepEqual(found, [`/pkg/${overlong}`]);
});

test("pyc-path: a real interpreter answers with the suffix py_compile will use", { skip: process.env.SD_PYPATH ? false : "set SD_PYPATH to a python to run" }, () => {
  // End to end against an actual interpreter, when the environment names one.
  // execFileSync is what the build script hands in, so this is the real wiring.
  const suffix = pycSuffixFrom(process.env.SD_PYPATH, execFileSync);
  assert.equal(suffix, pycSuffixForVersion("3.12"), "the venv this repo pins is a normal 3.12 build");
});
