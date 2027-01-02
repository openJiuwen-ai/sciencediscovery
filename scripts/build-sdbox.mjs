#!/usr/bin/env node
// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
//
// Build native/sdbox/sdbox.exe on Windows.
//
// Compiler: any C compiler that targets x86_64-windows-gnu works. This script
// prefers `zig cc` (set ZIG or put zig on PATH); it is the toolchain the
// repository's Windows build documentation asks contributors to install for
// native helpers, and it needs no Visual Studio installation.
//
//   node scripts/build-sdbox.mjs [--check]
//
// --check only reports whether the compiler and source are available and exits
// 0/1 without writing the executable.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sourceDir = join(root, "native", "sdbox");
const source = join(sourceDir, "sdbox.c");
const output = join(sourceDir, "sdbox.exe");
const checkOnly = process.argv.includes("--check");

function findCompiler() {
  const candidates = [];
  if (process.env.ZIG) candidates.push(process.env.ZIG);
  candidates.push("zig", "zig.exe");
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ["version"], { encoding: "utf8", shell: false });
    if (probe.status === 0) return candidate;
  }
  return null;
}

if (!existsSync(source)) {
  console.error(`build-sdbox: source not found: ${source}`);
  process.exit(1);
}

const compiler = findCompiler();
if (!compiler) {
  console.error([
    "build-sdbox: no C compiler found.",
    "Install zig (https://ziglang.org/download/) or set ZIG to a zig executable;",
    "the helper is not built with MSVC because CI does not install Visual Studio.",
  ].join("\n"));
  // --check reports availability, so a missing compiler is a failure in both
  // modes: exiting 0 here would say the helper can be built when it cannot
  // (review F7).
  process.exit(1);
}

const version = spawnSync(compiler, ["version"], { encoding: "utf8" }).stdout?.toString().trim();
console.log(`build-sdbox: compiler ${compiler} (${version})`);

const args = [
  "cc",
  "-target", "x86_64-windows-gnu",
  "-Wall", "-O2", "-municode",
  source,
  "-o", output,
  "-luserenv", "-ladvapi32", "-lshell32",
];

if (checkOnly) {
  const read = readFileSync(source, "utf8");
  if (!read.includes("wmain(")) {
    console.error("build-sdbox: source has no wmain entry point");
    process.exit(1);
  }
  console.log("build-sdbox: check ok (source and compiler present)");
  process.exit(0);
}

mkdirSync(dirname(output), { recursive: true });
const build = spawnSync(compiler, args, { encoding: "utf8", stdio: "inherit" });
if (build.status !== 0) {
  console.error(`build-sdbox: compiler exited ${build.status}`);
  process.exit(build.status ?? 1);
}
if (!existsSync(output)) {
  console.error(`build-sdbox: expected output missing: ${output}`);
  process.exit(1);
}
const builtSha256 = createHash("sha256").update(readFileSync(output)).digest("hex");
console.log(`build-sdbox: wrote ${output} (sha256 ${builtSha256})`);
