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

import assert from "node:assert/strict";
import { globSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createTest } from "../test/support/tagged/compat.mjs";

const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"],
});

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const playwrightDefaultTimeout = 30_000;
const closers = { "(": ")", "[": "]", "{": "}" };

function isRegexStart(previous) {
  if (!previous) return true;
  if (previous.type === "punct") return "(,[{:;=!?&|+-*%^~<>".includes(previous.value);
  return previous.type === "id" && ["return", "case", "throw", "typeof", "instanceof", "in", "of", "await", "yield", "else", "do", "void", "delete", "new"].includes(previous.value);
}

function readString(source, start) {
  const quote = source[start];
  let index = start + 1;
  while (index < source.length) {
    if (source[index] === "\\") index += 2;
    else if (source[index] === quote) return index + 1;
    else index++;
  }
  return source.length;
}

function readTemplate(source, start) {
  let index = start + 1;
  while (index < source.length) {
    if (source[index] === "\\") index += 2;
    else if (source[index] === "`") return index + 1;
    else index++;
  }
  return source.length;
}

function readRegex(source, start) {
  let index = start + 1;
  let inClass = false;
  while (index < source.length) {
    const char = source[index];
    if (char === "\\") index += 2;
    else if (char === "[") { inClass = true; index++; }
    else if (char === "]") { inClass = false; index++; }
    else if (char === "/" && !inClass) {
      index++;
      while (index < source.length && /[a-z]/iu.test(source[index])) index++;
      return index;
    } else index++;
  }
  return source.length;
}

function tokenize(source) {
  const tokens = [];
  let index = 0;
  let line = 1;
  while (index < source.length) {
    const char = source[index];
    if (char === "\n") { line++; index++; continue; }
    if (/\s/u.test(char)) { index++; continue; }
    if (char === "/" && source[index + 1] === "/") {
      index += 2;
      while (index < source.length && source[index] !== "\n") index++;
      continue;
    }
    if (char === "/" && source[index + 1] === "*") {
      index += 2;
      while (index < source.length && !(source[index] === "*" && source[index + 1] === "/")) {
        if (source[index] === "\n") line++;
        index++;
      }
      index += 2;
      continue;
    }
    if (char === '"' || char === "'") {
      const end = readString(source, index);
      tokens.push({ type: "string", value: source.slice(index, end), line });
      index = end;
      continue;
    }
    if (char === "`") {
      const end = readTemplate(source, index);
      for (let at = index; at < end; at++) if (source[at] === "\n") line++;
      tokens.push({ type: "string", value: "`", line });
      index = end;
      continue;
    }
    if (char === "/" && isRegexStart(tokens[tokens.length - 1])) {
      const end = readRegex(source, index);
      tokens.push({ type: "regex", value: source.slice(index, end), line });
      index = end;
      continue;
    }
    if (/[A-Za-z_$]/u.test(char)) {
      let end = index + 1;
      while (end < source.length && /[A-Za-z0-9_$]/u.test(source[end])) end++;
      tokens.push({ type: "id", value: source.slice(index, end), line });
      index = end;
      continue;
    }
    if (/[0-9]/u.test(char)) {
      const match = source.slice(index).match(/^(?:0[xX][\da-fA-F_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d[\d_]*)?)/u);
      tokens.push({ type: "num", value: match[0], line });
      index += match[0].length;
      continue;
    }
    tokens.push({ type: "punct", value: char, line });
    index++;
  }
  return tokens;
}

function matchingIndex(tokens, openIndex) {
  const open = tokens[openIndex]?.value;
  const close = closers[open];
  if (!close) return -1;
  let depth = 0;
  for (let index = openIndex; index < tokens.length; index++) {
    if (tokens[index].type !== "punct") continue;
    if (tokens[index].value === open) depth++;
    else if (tokens[index].value === close) {
      depth--;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function splitTopLevel(tokens, start, end) {
  const spans = [];
  let depth = 0;
  let begin = start;
  for (let index = start; index < end; index++) {
    const token = tokens[index];
    if (token.type === "punct") {
      if (token.value === "(" || token.value === "[" || token.value === "{") depth++;
      else if (token.value === ")" || token.value === "]" || token.value === "}") depth--;
      else if (token.value === "," && depth === 0) {
        if (index > begin) spans.push({ start: begin, end: index });
        begin = index + 1;
      }
    }
  }
  if (end > begin) spans.push({ start: begin, end });
  return spans;
}

function objectProperties(tokens, openIndex, closeIndex) {
  const properties = [];
  for (const span of splitTopLevel(tokens, openIndex + 1, closeIndex)) {
    let colon = -1;
    let depth = 0;
    for (let index = span.start; index < span.end; index++) {
      const token = tokens[index];
      if (token.type !== "punct") continue;
      if (token.value === "(" || token.value === "[" || token.value === "{") depth++;
      else if (token.value === ")" || token.value === "]" || token.value === "}") depth--;
      else if (token.value === ":" && depth === 0) { colon = index; break; }
    }
    const key = tokens[span.start];
    if (!key || (key.type !== "id" && key.type !== "string")) continue;
    const name = key.type === "string" ? key.value.slice(1, -1) : key.value;
    properties.push({
      key: name,
      line: key.line,
      valueTokens: colon === -1 ? null : tokens.slice(colon + 1, span.end),
    });
  }
  return properties;
}

function numberValue(tokens) {
  if (!tokens?.length) return null;
  let position = 0;
  const factor = () => {
    let sign = 1;
    while (position < tokens.length && (tokens[position].value === "+" || tokens[position].value === "-")) {
      if (tokens[position].value === "-") sign *= -1;
      position++;
    }
    const token = tokens[position];
    if (!token) return null;
    if (token.type === "num") {
      position++;
      return sign * Number(token.value.replaceAll("_", ""));
    }
    if (token.type === "punct" && token.value === "(") {
      position++;
      const value = expression();
      if (value === null || tokens[position]?.value !== ")") return null;
      position++;
      return sign * value;
    }
    return null;
  };
  const term = () => {
    let value = factor();
    if (value === null) return null;
    while (position < tokens.length && (tokens[position].value === "*" || tokens[position].value === "/")) {
      const operator = tokens[position].value;
      position++;
      const next = factor();
      if (next === null) return null;
      value = operator === "*" ? value * next : value / next;
    }
    return value;
  };
  const expression = () => {
    let value = term();
    if (value === null) return null;
    while (position < tokens.length && (tokens[position].value === "+" || tokens[position].value === "-")) {
      const operator = tokens[position].value;
      position++;
      const next = term();
      if (next === null) return null;
      value = operator === "+" ? value + next : value - next;
    }
    return value;
  };
  const result = expression();
  return result !== null && Number.isFinite(result) && position === tokens.length ? result : null;
}

function hasTimeoutProperty(properties) {
  return properties.find(property => property.key === "timeout") ?? null;
}

function analyzePlaywrightSource(source, defaultTimeout) {
  const tokens = tokenize(source);
  const violations = [];
  const describeScopes = [];
  const configureCalls = [];

  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token.type !== "id" || (token.value !== "test" && token.value !== "it")) continue;
    if (tokens[index - 1]?.value === ".") continue;
    if (tokens[index + 1]?.value !== "." || tokens[index + 2]?.value !== "describe") continue;

    if (tokens[index + 3]?.value === "." && tokens[index + 4]?.value === "configure" && tokens[index + 5]?.value === "(") {
      const open = index + 5;
      const close = matchingIndex(tokens, open);
      if (close === -1) continue;
      const [first] = splitTopLevel(tokens, open + 1, close);
      if (!first || tokens[first.start]?.value !== "{" || tokens[first.end - 1]?.value !== "}") continue;
      const timeout = hasTimeoutProperty(objectProperties(tokens, first.start, first.end - 1));
      if (!timeout) continue;
      configureCalls.push({ index, value: timeout.valueTokens ? numberValue(timeout.valueTokens) : null });
      continue;
    }

    if (tokens[index + 3]?.value !== "(") continue;
    const open = index + 3;
    const close = matchingIndex(tokens, open);
    if (close === -1) continue;
    const args = splitTopLevel(tokens, open + 1, close);
    if (args.length >= 3 && tokens[args[1].start]?.value === "{" && tokens[args[1].end - 1]?.value === "}") {
      const timeout = hasTimeoutProperty(objectProperties(tokens, args[1].start, args[1].end - 1));
      if (timeout) violations.push({ line: timeout.line, message: "test.describe details must not declare timeout; use test.describe.configure({ timeout })" });
    }
    const callback = args.length >= 3 ? args[2] : args[1];
    if (!callback) continue;
    describeScopes.push({ start: callback.start, end: callback.end });
  }

  const scopes = [
    { start: -1, end: tokens.length + 1, hasTimeout: false, timeout: null, unknown: false },
    ...describeScopes.map(scope => ({ ...scope, hasTimeout: false, timeout: null, unknown: false })),
  ];
  for (const call of configureCalls) {
    const containing = scopes
      .filter(scope => scope.start < call.index && call.index < scope.end)
      .sort((left, right) => (left.end - left.start) - (right.end - right.start));
    const target = containing[0] ?? scopes[0];
    target.hasTimeout = true;
    if (call.value === null) {
      target.timeout = null;
      target.unknown = true;
    } else {
      target.timeout = call.value;
      target.unknown = false;
    }
  }

  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token.type !== "id" || (token.value !== "test" && token.value !== "it")) continue;
    if (tokens[index - 1]?.value === ".") continue;

    let cursor = index + 1;
    if (tokens[cursor]?.value === ".") {
      const member = tokens[cursor + 1]?.value;
      if (["only", "skip", "fixme", "fail", "slow"].includes(member)) cursor += 2;
      else continue;
    }

    if (tokens[cursor]?.value !== "(") continue;
    const open = cursor;
    const close = matchingIndex(tokens, open);
    if (close === -1) continue;
    const args = splitTopLevel(tokens, open + 1, close);
    if (args.length < 2) continue;

    let callback = args[args.length - 1];
    if (args.length >= 3 && tokens[args[1].start]?.value === "{" && tokens[args[1].end - 1]?.value === "}") {
      const timeout = hasTimeoutProperty(objectProperties(tokens, args[1].start, args[1].end - 1));
      if (timeout) violations.push({ line: timeout.line, message: "Playwright test details must not declare timeout; use test.setTimeout(...) instead" });
      callback = args[2];
    }
    if (!callback) continue;

    let effectiveTimeout = defaultTimeout;
    let finalUnknown = false;
    const containing = scopes
      .filter(scope => scope.start < index && index < scope.end)
      .sort((left, right) => (right.end - right.start) - (left.end - left.start));
    for (const scope of containing) {
      if (!scope.hasTimeout) continue;
      if (scope.unknown) {
        finalUnknown = true;
        continue;
      }
      effectiveTimeout = scope.timeout;
      finalUnknown = false;
    }

    const innerBudgets = [];
    for (let at = callback.start; at < callback.end; at++) {
      if (tokens[at].type === "id" && tokens[at].value === "test" && tokens[at + 1]?.value === "."
        && tokens[at + 2]?.value === "setTimeout" && tokens[at + 3]?.value === "(") {
        const timeoutClose = matchingIndex(tokens, at + 3);
        if (timeoutClose !== -1 && timeoutClose < callback.end) {
          const value = numberValue(tokens.slice(at + 4, timeoutClose));
          if (value === null) finalUnknown = true;
          else {
            effectiveTimeout = value;
            finalUnknown = false;
          }
        }
      }
      if (tokens[at].type === "punct" && tokens[at].value === "{") {
        const objectClose = matchingIndex(tokens, at);
        if (objectClose === -1 || objectClose > callback.end) continue;
        for (const property of objectProperties(tokens, at, objectClose)) {
          if (property.key !== "timeout") continue;
          const value = numberValue(property.valueTokens);
          if (value !== null) innerBudgets.push({ line: property.line, value });
        }
      }
    }
    if (finalUnknown) continue;
    for (const budget of innerBudgets) {
      if (budget.value > effectiveTimeout) {
        violations.push({
          line: budget.line,
          message: `inner wait timeout ${budget.value}ms exceeds the effective test timeout ${effectiveTimeout}ms`,
        });
      }
    }
  }
  return violations;
}

function normalizePath(value) {
  return value.replaceAll("\\", "/");
}

async function configTimeoutFor(relativePath) {
  const normalized = normalizePath(relativePath);
  const base = normalized.split("/").at(-1);
  let config;
  if (normalized.startsWith("apps/desktop/e2e-real/")) config = "apps/desktop/e2e-real/playwright.config.ts";
  else if (normalized.startsWith("apps/desktop/e2e-stack/")) config = "apps/desktop/e2e-stack/playwright.config.ts";
  else if (/^macos-.*\.spec\.ts$/u.test(base)) config = "apps/desktop/e2e/macos.config.ts";
  else if (base === "native-linux-login.spec.ts" || base === "native-linux-account-outage.spec.ts") config = "apps/desktop/e2e/native-linux-login.config.ts";
  else if (/^native-.*\.spec\.ts$/u.test(base)) config = "apps/desktop/e2e/native.config.ts";
  else if (/^system-p[0-9].*\.spec\.ts$/u.test(base)) config = "apps/desktop/e2e/installed.config.ts";
  else if (/^system-.*\.spec\.ts$/u.test(base)) config = "apps/desktop/e2e/system.config.ts";
  else config = "apps/desktop/e2e/playwright.config.ts";
  const source = await readFile(resolve(repoRoot, config), "utf8");
  const match = source.match(/^  timeout:\s*([\d_]+)/mu);
  return match ? Number(match[1].replaceAll("_", "")) : playwrightDefaultTimeout;
}

test("Desktop Playwright specs keep timeouts in test.setTimeout and inner waits below them", async () => {
  const files = [
    ...globSync("apps/desktop/e2e/**/*.spec.ts", { cwd: repoRoot }),
    ...globSync("apps/desktop/e2e-real/**/*.spec.ts", { cwd: repoRoot }),
    ...globSync("apps/desktop/e2e-stack/**/*.spec.ts", { cwd: repoRoot }),
  ].map(normalizePath).sort();
  assert.ok(files.length > 0, "expected to find Desktop Playwright specs");
  const violations = [];
  for (const file of files) {
    const source = await readFile(resolve(repoRoot, file), "utf8");
    const defaultTimeout = await configTimeoutFor(file);
    for (const violation of analyzePlaywrightSource(source, defaultTimeout)) {
      violations.push(`${file}:${violation.line} ${violation.message}`);
    }
  }
  assert.deepEqual(violations, [], `Playwright timeout configuration violations:\n${violations.join("\n")}`);
});

test("Desktop timeout guard detects timeout inside Playwright test details", () => {
  const source = [
    'import { test } from "@playwright/test";',
    'test("case", { annotation: { type: "case", description: "C-1" }, timeout: 360_000 }, async () => {});',
  ].join("\n");
  const violations = analyzePlaywrightSource(source, 180_000);
  assert.equal(violations.length, 1, JSON.stringify(violations));
  assert.match(violations[0].message, /test details must not declare timeout/u);
  assert.equal(violations[0].line, 2);
});

test("Desktop timeout guard detects an inner wait budget above the project timeout", () => {
  const source = [
    'import { test, expect } from "@playwright/test";',
    'test("case", async () => { await expect.poll(async () => "ready", { timeout: 240_000 }).toBe("ready"); });',
  ].join("\n");
  const violations = analyzePlaywrightSource(source, 180_000);
  assert.equal(violations.length, 1, JSON.stringify(violations));
  assert.match(violations[0].message, /240000ms exceeds the effective test timeout 180000ms/u);
  assert.equal(violations[0].line, 2);
});

test("Desktop timeout guard detects an inner wait budget above an explicit test.setTimeout", () => {
  const source = [
    'import { test, expect } from "@playwright/test";',
    'test("case", async () => { test.setTimeout(360_000); await expect.poll(async () => "ready", { timeout: 400_000 }).toBe("ready"); });',
  ].join("\n");
  const violations = analyzePlaywrightSource(source, 180_000);
  assert.equal(violations.length, 1, JSON.stringify(violations));
  assert.match(violations[0].message, /400000ms exceeds the effective test timeout 360000ms/u);
});

test("Desktop timeout guard accepts test.setTimeout above inner wait budgets", () => {
  const source = [
    'import { test, expect } from "@playwright/test";',
    'test("case", { annotation: { type: "case", description: "C-1" } }, async () => {',
    "  test.setTimeout(360_000);",
    '  await expect.poll(async () => "ready", { timeout: 240_000 }).toBe("ready");',
    "});",
  ].join("\n");
  assert.deepEqual(analyzePlaywrightSource(source, 180_000), []);
});

test("Desktop timeout guard treats test.setTimeout as an override that can reduce the project default", () => {
  const source = [
    'import { test, expect } from "@playwright/test";',
    'test("case", async () => { test.setTimeout(120_000); await expect.poll(async () => "ready", { timeout: 150_000 }).toBe("ready"); });',
  ].join("\n");
  const violations = analyzePlaywrightSource(source, 180_000);
  assert.equal(violations.length, 1, JSON.stringify(violations));
  assert.match(violations[0].message, /150000ms exceeds the effective test timeout 120000ms/u);
  assert.equal(violations[0].line, 2);
});

test("Desktop timeout guard scopes test.describe.configure to its block and lets a nested describe override it", () => {
  const source = [
    'import { test, expect } from "@playwright/test";',
    'test("outside", async () => { await expect.poll(async () => "ready", { timeout: 240_000 }).toBe("ready"); });',
    'test.describe("outer", () => {',
    "  test.describe.configure({ timeout: 300_000 });",
    '  test("outer case", async () => { await expect.poll(async () => "ready", { timeout: 260_000 }).toBe("ready"); });',
    '  test.describe("inner", () => {',
    "    test.describe.configure({ timeout: 120_000 });",
    '    test("inner case", async () => { await expect.poll(async () => "ready", { timeout: 150_000 }).toBe("ready"); });',
    "  });",
    "});",
  ].join("\n");
  const violations = analyzePlaywrightSource(source, 180_000);
  assert.equal(violations.length, 2, JSON.stringify(violations));
  assert.equal(violations[0].line, 2);
  assert.match(violations[0].message, /240000ms exceeds the effective test timeout 180000ms/u);
  assert.equal(violations[1].line, 8);
  assert.match(violations[1].message, /150000ms exceeds the effective test timeout 120000ms/u);
});
