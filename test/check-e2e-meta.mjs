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

// Validate Desktop Playwright metadata without loading the specs or their fixtures.
// Run from anywhere: node /path/to/checkout/test/check-e2e-meta.mjs

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const desktopRoot = join(repositoryRoot, "apps", "desktop");
const specRoots = [
  { directory: "e2e", type: "mocked" },
  { directory: "e2e-real", type: "real" },
  { directory: "e2e-stack", type: "mocked", perTest: true },
];

const REQUIRED_FIELDS = [
  "Purpose",
  "Steps",
  "Environment",
  "Type",
  "LLM",
  "WebSearch",
  "PaperSources",
  "MCP",
  "OtherExternal",
  "Credentials",
  "CostSideEffects",
];

const METADATA_BLOCK = /\/\*\*[ \t]*(?:\n[ \t]*\*[ \t]*)?E2E-META[ \t]*\n([\s\S]*?)\*\//g;
const INLINE_FIELD = new RegExp("\\.[ \\t]+(?=(?:" + REQUIRED_FIELDS.join("|") + "):)");
const TEST_CALL = /^[ \t]*test(?:\.(?:only|skip|fixme|fail))?\s*\(/gm;
const NON_CODE = /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`/g;
const TAG_OPTION = /^\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)\s*,\s*\{\s*tag\s*:\s*(\[[^\]]*\]|"[^"]*"|'[^']*')/;

const errors = [];

// Keep line breaks and offsets so source checks can still report a location
// in the original file. Gate names in comments and strings are not calls.
function codeOnly(text) {
  return text.replace(NON_CODE, (match) => match.replace(/[^\n]/g, " "));
}

function checkMetadataBlock(name, block, expectedType) {
  if (block === undefined) {
    errors.push(name + ": no E2E-META block; every E2E spec must document its environment");
    return;
  }

  // Desktop specs also document several fields on one line, separated by periods.
  const fields = new Map();
  for (const [, line] of block.matchAll(/^[ \t]*\*[ \t]*(\w+:.*)$/gm)) {
    for (const field of line.split(INLINE_FIELD)) {
      const colon = field.indexOf(":");
      fields.set(field.slice(0, colon), field.slice(colon + 1).trim());
    }
  }
  const missing = REQUIRED_FIELDS.filter((field) => !fields.has(field));
  if (missing.length) errors.push(name + ": E2E-META missing field(s): " + missing.join(", "));
  const empty = REQUIRED_FIELDS.filter((field) => field !== "Steps" && fields.get(field) === "");
  if (empty.length) errors.push(name + ": E2E-META empty field(s): " + empty.join(", "));
  if (!/^[ \t]*\*[ \t]*Steps:[ \t]*(?:\n[ \t]*\*[ \t]*)?1\.[ \t]*\S/m.test(block)) {
    errors.push(name + ": E2E-META Steps must contain a numbered first step");
  }

  const type = fields.get("Type");
  if (type !== expectedType) {
    errors.push(name + ': E2E-META Type must be "' + expectedType + '" (got "' + (type ?? "") + '")');
  }
}

function checkRealGates(name, text) {
  const source = codeOnly(text);
  // The migrated benchmark helpers delegate to the original Desktop gates.
  if (!/(?<![\w$.])(?<!\bfunction\s+)require(?:Real)?Env\s*\(/.test(source)) {
    errors.push(name + ": real Desktop spec needs requireEnv(...) or requireRealEnv(...) before external actions");
  }
  if (!/(?<![\w$.])(?<!\bfunction\s+)require(?:Real)?Stack\s*\(/.test(source)) {
    errors.push(name + ": real Desktop spec needs requireStack(...) or requireRealStack(...) before external actions");
  }
}

function checkStackTests(name, text, blocks) {
  const tests = [...codeOnly(text).matchAll(TEST_CALL)];
  if (!tests.length) {
    errors.push(name + ": no test declarations found");
  }
  for (const test of tests) {
    const location = name + ":" + text.slice(0, test.index).split("\n").length;
    const block = blocks.findLast((candidate) => candidate.index < test.index);
    // Allow whitespace and plain line comments between the metadata and test.
    if (!block || !/^(?:\s|\/\/[^\n]*)*$/.test(text.slice(block.index + block[0].length, test.index))) {
      errors.push(location + ": test is not immediately preceded by an E2E-META block");
    } else {
      checkMetadataBlock(location, block[1], "mocked");
    }

    const args = text.slice(test.index + test[0].length);
    const option = TAG_OPTION.exec(args)?.[1] ?? "";
    if (!/["']@mocked["']/.test(option)) {
      errors.push(location + ': mocked stack test lacks a { tag: "@mocked" } option');
    }
    if (/["']@real["']/.test(option)) {
      errors.push(location + ": mocked stack test is tagged @real");
    }
  }
}

let specCount = 0;
for (const root of specRoots) {
  const directory = join(desktopRoot, root.directory);
  for (const name of readdirSync(directory).filter((entry) => entry.endsWith(".spec.ts")).sort()) {
    const file = join(directory, name);
    const label = relative(repositoryRoot, file).replaceAll("\\", "/");
    const text = readFileSync(file, "utf8").replaceAll("\r\n", "\n");
    const blocks = [...text.matchAll(METADATA_BLOCK)];
    specCount += 1;

    if (root.perTest) {
      checkStackTests(label, text, blocks);
    } else {
      checkMetadataBlock(label, blocks[0]?.[1], root.type);
      if (root.type === "real") checkRealGates(label, text);
    }
  }
}

for (const error of errors) console.error("ERROR " + error);
console.log("check-e2e-meta: " + specCount + " spec file(s), " + errors.length + " error(s)");
process.exitCode = errors.length ? 1 : 0;
