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

import { createTest } from "../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  classifyGlibcRequirement,
  compareGlibcVersions,
  parseGlibcVersion,
  scanGlibcBaseline,
} from "./check-glibc-baseline.mjs";

const cliPath = fileURLToPath(new URL("./check-glibc-baseline.mjs", import.meta.url));
const payloadScriptPath = fileURLToPath(new URL("./build-payload.sh", import.meta.url));

function stringTable(names) {
  let cursor = 0;
  const offsets = new Map();
  const chunks = [];
  for (const name of names) {
    offsets.set(name, cursor);
    const bytes = Buffer.from(`${name}\0`, "latin1");
    chunks.push(bytes);
    cursor += bytes.length;
  }
  return { buffer: Buffer.concat(chunks), offsets };
}

/** Build a minimal ET_DYN ELF64 LE with .dynstr and .gnu.version_r. */
function buildElfFixture(glibcRequirements) {
  const strings = stringTable(["", "libc.so.6", ...glibcRequirements]);
  const verneed = Buffer.alloc(16 + 16 * glibcRequirements.length);
  verneed.writeUInt16LE(1, 0);
  verneed.writeUInt16LE(glibcRequirements.length, 2);
  verneed.writeUInt32LE(strings.offsets.get("libc.so.6"), 4);
  verneed.writeUInt32LE(16, 8);
  verneed.writeUInt32LE(0, 12);
  glibcRequirements.forEach((requirement, index) => {
    const base = 16 + index * 16;
    // Elf_Vernaux: vna_hash, vna_flags, vna_other, vna_name, vna_next.
    verneed.writeUInt16LE(index + 2, base + 6);
    verneed.writeUInt32LE(strings.offsets.get(requirement), base + 8);
    verneed.writeUInt32LE(index + 1 < glibcRequirements.length ? 16 : 0, base + 12);
  });

  const sectionNames = stringTable(["", ".dynstr", ".gnu.version_r", ".shstrtab"]);
  const headerSize = 64;
  const dynstrOffset = headerSize;
  const verneedOffset = dynstrOffset + strings.buffer.length;
  const shstrOffset = verneedOffset + verneed.length;
  const sectionTableOffset = (shstrOffset + sectionNames.buffer.length + 7) & ~7;
  const buffer = Buffer.alloc(sectionTableOffset + 4 * 64);

  buffer.write("\x7fELF", 0, "latin1");
  buffer[4] = 2;
  buffer[5] = 1;
  buffer[6] = 1;
  buffer.writeUInt16LE(3, 16);
  buffer.writeUInt16LE(62, 18);
  buffer.writeUInt32LE(1, 20);
  buffer.writeBigUInt64LE(BigInt(sectionTableOffset), 40);
  buffer.writeUInt16LE(64, 52);
  buffer.writeUInt16LE(64, 58);
  buffer.writeUInt16LE(4, 60);
  buffer.writeUInt16LE(3, 62);

  strings.buffer.copy(buffer, dynstrOffset);
  verneed.copy(buffer, verneedOffset);
  sectionNames.buffer.copy(buffer, shstrOffset);

  const writeSection = (index, { name, type, flags = 0, offset, size, link = 0, info = 0, align = 1 }) => {
    const base = sectionTableOffset + index * 64;
    buffer.writeUInt32LE(sectionNames.offsets.get(name), base);
    buffer.writeUInt32LE(type, base + 4);
    buffer.writeBigUInt64LE(BigInt(flags), base + 8);
    buffer.writeBigUInt64LE(BigInt(offset), base + 24);
    buffer.writeBigUInt64LE(BigInt(size), base + 32);
    buffer.writeUInt32LE(link, base + 40);
    buffer.writeUInt32LE(info, base + 44);
    buffer.writeBigUInt64LE(BigInt(align), base + 48);
  };
  writeSection(1, {
    name: ".dynstr", type: 3, flags: 2, offset: dynstrOffset, size: strings.buffer.length,
  });
  writeSection(2, {
    name: ".gnu.version_r", type: 0x6ffffffe, flags: 2, offset: verneedOffset,
    size: verneed.length, link: 1, info: glibcRequirements.length, align: 4,
  });
  writeSection(3, {
    name: ".shstrtab", type: 3, offset: shstrOffset, size: sectionNames.buffer.length,
  });
  return buffer;
}

async function fixtureRoot(context, files) {
  const root = await mkdtemp(join(tmpdir(), "glibc-baseline-test-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  for (const [relativePath, contents] of Object.entries(files)) {
    const target = join(root, ...relativePath.split("/"));
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, contents);
  }
  return root;
}

test("glibc version comparison orders numeric components", () => {
  assert.ok(compareGlibcVersions("2.28", "2.33") < 0);
  assert.ok(compareGlibcVersions("2.2.5", "2.28") < 0);
  assert.equal(compareGlibcVersions("2.28", "2.28.0"), 0);
  assert.ok(compareGlibcVersions("3.0", "2.28") > 0);
  assert.deepEqual(parseGlibcVersion("2.28"), [2, 28, 0]);
  assert.throws(() => parseGlibcVersion("2.x"), /Invalid glibc version/);
});

test("glibc requirement classification skips PRIVATE and fails closed on ABI or unknown tags", () => {
  assert.equal(classifyGlibcRequirement("GLIBC_PRIVATE"), null);
  assert.deepEqual(classifyGlibcRequirement("GLIBC_2.28"), {
    requirement: "GLIBC_2.28", version: "2.28", failClosed: false,
  });
  assert.deepEqual(classifyGlibcRequirement("GLIBC_ABI_DT_RELR"), {
    requirement: "GLIBC_ABI_DT_RELR", version: "2.36", failClosed: false,
  });
  assert.deepEqual(classifyGlibcRequirement("GLIBC_ABI_FUTURE"), {
    requirement: "GLIBC_ABI_FUTURE", version: "GLIBC_ABI_FUTURE", failClosed: true,
  });
  assert.deepEqual(classifyGlibcRequirement("GLIBC_FUTURE"), {
    requirement: "GLIBC_FUTURE", version: "GLIBC_FUTURE", failClosed: true,
  });
});

test("the glibc baseline gate accepts ELF files requiring at most 2.28", async (context) => {
  const root = await fixtureRoot(context, {
    "hyperbot/worker/site-packages/demo/safe.so": buildElfFixture(["GLIBC_2.2.5", "GLIBC_2.28"]),
    "README.txt": "not an ELF file\n",
  });
  const result = await scanGlibcBaseline(root);
  assert.equal(result.scanned, 1);
  assert.deepEqual(result.violations, []);

  const cli = spawnSync(process.execPath, [cliPath, "--root", root, "--max-glibc", "2.28"], { encoding: "utf8" });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /GLIBC baseline check passed: 1 ELF file/);
});

test("the glibc baseline gate rejects a .so requiring GLIBC_2.33", async (context) => {
  const relativePath = "hyperbot/worker/site-packages/cryptography/hazmat/bindings/_rust.abi3.so";
  const root = await fixtureRoot(context, {
    [relativePath]: buildElfFixture(["GLIBC_2.28", "GLIBC_2.33", "GLIBC_2.34"]),
  });
  const result = await scanGlibcBaseline(root);
  assert.equal(result.scanned, 1);
  assert.deepEqual(result.violations, [
    { file: relativePath, version: "GLIBC_2.33" },
    { file: relativePath, version: "GLIBC_2.34" },
  ]);

  const cli = spawnSync(process.execPath, [cliPath, "--root", root], { encoding: "utf8" });
  assert.notEqual(cli.status, 0, "a GLIBC_2.33 shared library must fail the release gate");
  assert.match(cli.stderr, /GLIBC baseline glibc 2\.28 violated/);
  assert.match(cli.stderr, /_rust\.abi3\.so: requires GLIBC_2\.33/);
});

test("the glibc baseline gate handles GLIBC_PRIVATE and GLIBC_ABI_* tags on real libc-style files", async (context) => {
  const privateRoot = await fixtureRoot(context, {
    "safe.so": buildElfFixture(["GLIBC_2.2.5", "GLIBC_2.28", "GLIBC_PRIVATE"]),
  });
  const privateResult = await scanGlibcBaseline(privateRoot);
  assert.deepEqual(privateResult.violations, []);

  const abiRoot = await fixtureRoot(context, {
    "libc.so.6": buildElfFixture(["GLIBC_2.2.5", "GLIBC_2.28", "GLIBC_PRIVATE", "GLIBC_ABI_DT_RELR"]),
  });
  const abiResult = await scanGlibcBaseline(abiRoot);
  assert.deepEqual(abiResult.violations, [
    { file: "libc.so.6", version: "GLIBC_ABI_DT_RELR" },
  ]);
  const newer = await scanGlibcBaseline(abiRoot, { maxGlibc: "2.36" });
  assert.deepEqual(newer.violations, []);

  const unknownRoot = await fixtureRoot(context, {
    "future.so": buildElfFixture(["GLIBC_2.28", "GLIBC_ABI_FUTURE", "GLIBC_FUTURE"]),
  });
  const unknownResult = await scanGlibcBaseline(unknownRoot);
  assert.deepEqual(unknownResult.violations, [
    { file: "future.so", version: "GLIBC_ABI_FUTURE" },
    { file: "future.so", version: "GLIBC_FUTURE" },
  ]);
  const cli = spawnSync(process.execPath, [cliPath, "--root", abiRoot], { encoding: "utf8" });
  assert.notEqual(cli.status, 0);
  assert.match(cli.stderr, /libc\.so\.6: requires GLIBC_ABI_DT_RELR/);
  assert.doesNotMatch(cli.stderr, /Invalid glibc version/);
});

test("the glibc baseline gate fails closed when a payload has no ELF files", async (context) => {
  const root = await fixtureRoot(context, { "README.txt": "empty payload\n" });
  await assert.rejects(scanGlibcBaseline(root), /No ELF files found/);
});

test("build-payload.sh runs the glibc baseline gate over the assembled payload", async () => {
  const source = await readFile(payloadScriptPath, "utf8");
  assert.match(source, /check-glibc-baseline\.mjs" --root "\$output" --max-glibc 2\.28/);
  const syntax = spawnSync("bash", ["-n", payloadScriptPath], { encoding: "utf8" });
  assert.equal(syntax.status, 0, syntax.stderr);
});
