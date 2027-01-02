#!/usr/bin/env node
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
 * Release gate: every ELF binary or shared library in a Linux payload may only
 * require GLIBC symbol versions at or below the documented glibc baseline
 * (2.28 by default). Reads ELF headers and .gnu.version_r directly, so it has
 * no binutils dependency and checks both architectures the same way.
 */

import { realpathSync } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_MAX_GLIBC = "2.28";
const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
const SHT_GNU_VERNEED = 0x6ffffffe;
const USAGE = `Usage: node check-glibc-baseline.mjs --root <payload directory> [--max-glibc <major.minor[.patch]>]\n`;
const GLIBC_ABI_VERSIONS = new Map([
  // glibc introduced the DT_RELR ABI version tag in 2.36.
  ["GLIBC_ABI_DT_RELR", "2.36"],
]);

function readU16(buffer, offset, littleEndian) {
  return littleEndian ? buffer.readUInt16LE(offset) : buffer.readUInt16BE(offset);
}

function readU32(buffer, offset, littleEndian) {
  return littleEndian ? buffer.readUInt32LE(offset) : buffer.readUInt32BE(offset);
}

function readAddress(buffer, offset, elfClass, littleEndian) {
  if (elfClass === 1) return readU32(buffer, offset, littleEndian);
  const value = littleEndian ? buffer.readBigUInt64LE(offset) : buffer.readBigUInt64BE(offset);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("ELF offset exceeds safe integer range");
  return Number(value);
}

export function parseGlibcVersion(version) {
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(version);
  if (!match) throw new Error(`Invalid glibc version: ${version}`);
  return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}

export function compareGlibcVersions(left, right) {
  const a = typeof left === "string" ? parseGlibcVersion(left) : left;
  const b = typeof right === "string" ? parseGlibcVersion(right) : right;
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
  }
  return 0;
}

/**
 * Classify one GLIBC_* version requirement tag. GLIBC_PRIVATE is a marker,
 * not a host baseline requirement; GLIBC_ABI_* tags map to the glibc release
 * that introduced that ABI; any other non-numeric tag fails closed so the
 * parser never crashes or silently skips an unknown requirement.
 */
export function classifyGlibcRequirement(requirement) {
  if (requirement === "GLIBC_PRIVATE") return null;
  const suffix = requirement.slice("GLIBC_".length);
  if (/^\d+(?:\.\d+){0,2}$/.test(suffix)) return { requirement, version: suffix, failClosed: false };
  if (requirement.startsWith("GLIBC_ABI_")) {
    const version = GLIBC_ABI_VERSIONS.get(requirement);
    if (version) return { requirement, version, failClosed: false };
  }
  return { requirement, version: requirement, failClosed: true };
}

function compareRequirementNames(left, right) {
  const leftClass = classifyGlibcRequirement(left);
  const rightClass = classifyGlibcRequirement(right);
  if (!leftClass || !rightClass || leftClass.failClosed || rightClass.failClosed) {
    return left.localeCompare(right);
  }
  return compareGlibcVersions(leftClass.version, rightClass.version);
}

function readCString(buffer, offset) {
  if (offset < 0 || offset >= buffer.length) return "";
  const end = buffer.indexOf(0, offset);
  return buffer.toString("latin1", offset, end === -1 ? buffer.length : end);
}

function parseVerneed(verneed, dynstr, littleEndian) {
  const versions = new Set();
  const visited = new Set();
  let offset = 0;
  while (offset + 16 <= verneed.length && !visited.has(offset)) {
    visited.add(offset);
    const count = readU16(verneed, offset + 2, littleEndian);
    const auxOffset = readU32(verneed, offset + 8, littleEndian);
    const next = readU32(verneed, offset + 12, littleEndian);
    let aux = offset + auxOffset;
    const visitedAux = new Set();
    for (let index = 0; index < count; index += 1) {
      // Elf_Vernaux: vna_hash, vna_flags, vna_other, vna_name, vna_next.
      if (aux + 16 > verneed.length || visitedAux.has(aux)) break;
      visitedAux.add(aux);
      const nameOffset = readU32(verneed, aux + 8, littleEndian);
      const name = readCString(dynstr, nameOffset);
      if (name.startsWith("GLIBC_")) versions.add(name);
      const auxNext = readU32(verneed, aux + 12, littleEndian);
      if (!auxNext) break;
      aux += auxNext;
    }
    if (!next) break;
    offset += next;
  }
  return versions;
}

async function readExact(handle, position, length) {
  const buffer = Buffer.alloc(length);
  let total = 0;
  while (total < length) {
    const { bytesRead } = await handle.read(buffer, total, length - total, position + total);
    if (bytesRead === 0) throw new Error("truncated ELF file");
    total += bytesRead;
  }
  return buffer;
}

/** Return the GLIBC_* versions an ELF file needs, or null for a non-ELF file. */
export async function readElfGlibcRequirements(filePath) {
  const handle = await open(filePath, "r");
  try {
    const magic = Buffer.alloc(4);
    const { bytesRead } = await handle.read(magic, 0, 4, 0);
    if (bytesRead < 4 || !magic.equals(ELF_MAGIC)) return null;

    const ident = await readExact(handle, 0, 16);
    const elfClass = ident[4];
    const littleEndian = ident[5] === 1;
    if ((elfClass !== 1 && elfClass !== 2) || (ident[5] !== 1 && ident[5] !== 2)) {
      throw new Error("unsupported ELF class or byte order");
    }
    const headerSize = elfClass === 1 ? 52 : 64;
    const header = await readExact(handle, 0, headerSize);
    const shoff = readAddress(header, elfClass === 1 ? 32 : 40, elfClass, littleEndian);
    const shentsize = readU16(header, elfClass === 1 ? 46 : 58, littleEndian);
    let shnum = readU16(header, elfClass === 1 ? 48 : 60, littleEndian);
    const minimumShentsize = elfClass === 1 ? 40 : 64;
    if (shoff === 0) throw new Error("ELF file has no section headers");
    if (shentsize < minimumShentsize) throw new Error("invalid ELF section header size");
    if (shnum === 0) {
      const first = await readExact(handle, shoff, shentsize);
      shnum = readAddress(first, elfClass === 1 ? 20 : 32, elfClass, littleEndian);
    }
    if (shnum <= 0 || shnum > 100000) throw new Error("invalid ELF section count");
    const { size: fileSize } = await handle.stat();
    if (shoff + shnum * shentsize > fileSize) throw new Error("truncated ELF section table");

    const table = await readExact(handle, shoff, shnum * shentsize);
    const sections = [];
    for (let index = 0; index < shnum; index += 1) {
      const base = index * shentsize;
      sections.push({
        type: readU32(table, base + 4, littleEndian),
        offset: readAddress(table, base + (elfClass === 1 ? 16 : 24), elfClass, littleEndian),
        size: readAddress(table, base + (elfClass === 1 ? 20 : 32), elfClass, littleEndian),
        link: readU32(table, base + (elfClass === 1 ? 24 : 40), littleEndian),
      });
    }

    const versions = new Set();
    for (const section of sections) {
      if (section.type !== SHT_GNU_VERNEED) continue;
      const strtab = sections[section.link];
      if (!strtab) throw new Error("ELF verneed section has no linked string table");
      for (const part of [section, strtab]) {
        if (part.offset < 0 || part.size < 0 || part.offset + part.size > fileSize) {
          throw new Error("ELF section extends past end of file");
        }
      }
      const verneed = await readExact(handle, section.offset, section.size);
      const dynstr = await readExact(handle, strtab.offset, strtab.size);
      for (const version of parseVerneed(verneed, dynstr, littleEndian)) versions.add(version);
    }
    return [...versions];
  } finally {
    await handle.close();
  }
}

async function* walkFiles(root) {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) yield* walkFiles(path);
    else if (entry.isFile()) yield path;
  }
}

/** Scan every ELF under root and report GLIBC requirements newer than maxGlibc. */
export async function scanGlibcBaseline(root, { maxGlibc = DEFAULT_MAX_GLIBC } = {}) {
  const maximum = parseGlibcVersion(maxGlibc);
  const violations = [];
  let scanned = 0;
  for await (const file of walkFiles(root)) {
    let requirements;
    try {
      requirements = await readElfGlibcRequirements(file);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Could not inspect ELF file ${relative(root, file)}: ${detail}`);
    }
    if (requirements === null) continue;
    scanned += 1;
    const path = relative(root, file).replaceAll("\\", "/");
    for (const requirement of requirements) {
      const classified = classifyGlibcRequirement(requirement);
      if (classified === null) continue;
      if (classified.failClosed
        || compareGlibcVersions(parseGlibcVersion(classified.version), maximum) > 0) {
        violations.push({ file: path, version: requirement });
      }
    }
  }
  if (scanned === 0) {
    throw new Error(`No ELF files found under ${root}; the glibc baseline gate scanned nothing.`);
  }
  violations.sort((left, right) => left.file.localeCompare(right.file)
    || compareRequirementNames(left.version, right.version));
  return { scanned, maxGlibc, violations };
}

function parseArguments(argv) {
  const options = { maxGlibc: DEFAULT_MAX_GLIBC };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (next === undefined) throw new Error(`${argument} requires a value`);
      index += 1;
      return next;
    };
    switch (argument) {
      case "--root": options.root = resolve(value()); break;
      case "--max-glibc": options.maxGlibc = value(); break;
      case "-h": case "--help": process.stdout.write(USAGE); process.exit(0); break;
      default: throw new Error(`Unknown argument: ${argument}\n\n${USAGE}`);
    }
  }
  if (!options.root) throw new Error(USAGE);
  return options;
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  const result = await scanGlibcBaseline(options.root, { maxGlibc: options.maxGlibc });
  if (result.violations.length > 0) {
    const details = result.violations.map((violation) => `  ${violation.file}: requires ${violation.version}`);
    throw new Error(
      `GLIBC baseline glibc ${result.maxGlibc} violated by ${result.violations.length} requirement(s):\n${details.join("\n")}`,
    );
  }
  process.stdout.write(
    `GLIBC baseline check passed: ${result.scanned} ELF file(s) require at most glibc ${result.maxGlibc}.\n`,
  );
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
  }
}

if (isMainModule()) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
