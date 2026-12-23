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
 * The two test-hygiene helpers behind #2365, exercised without a server:
 * `cleanupTempDir()` must never fail a case, and `watchDataDirQuiet()` must
 * catch a write after close and name its writer.
 */
import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { watchDataDirQuiet } from "./data-dir-quiet.js";
import { cleanupTempDir } from "./temp-dir.js";

/** Whether source text calls `rm(...)` with a `recursive: true` option. */
function hasRecursiveRmCall(source: string): boolean {
  const pattern = /\brm\s*\(/gu;
  for (let match = pattern.exec(source); match; match = pattern.exec(source)) {
    let depth = 1;
    let quote: string | undefined;
    let escaped = false;
    let index = match.index + match[0].length;
    for (; index < source.length && depth > 0; index += 1) {
      const char = source[index]!;
      if (quote) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === quote) quote = undefined;
      } else if (char === '"' || char === "'" || char === "`") {
        quote = char;
      } else if (char === "(") {
        depth += 1;
      } else if (char === ")") {
        depth -= 1;
      }
    }
    if (/\brecursive\s*:\s*true\b/u.test(source.slice(match.index, index))) return true;
  }
  return false;
}

test("cleanupTempDir removes the case's own directory and reports success", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "cleanup-temp-dir-"));
  await mkdir(resolve(root, "nested"));
  await writeFile(resolve(root, "nested", "file.txt"), "content");

  assert.equal(await cleanupTempDir(root), true);
  await assert.rejects(access(root), "the directory is gone");
});

test("cleanupTempDir warns with the leftover path instead of failing the case", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "cleanup-temp-dir-failure-"));
  const warnings: string[] = [];
  try {
    const removed = await cleanupTempDir(root, {
      label: "case dataDir",
      warn: (message) => { warnings.push(message); },
      // A filesystem that refuses the final rmdir is exactly what a late writer
      // produces; injecting it keeps this assertion independent of timing.
      remove: async () => {
        throw Object.assign(new Error(`ENOTEMPTY: directory not empty, rmdir '${root}'`), { code: "ENOTEMPTY" });
      },
    });
    assert.equal(removed, false, "a leftover is reported, never thrown");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /case dataDir/u, "the warning names what was left behind");
  assert.match(warnings[0]!, /ENOTEMPTY/u, "and keeps the cause instead of swallowing it");
  assert.match(warnings[0]!, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"),
    "the path is printed so a human can remove it");
});

test("every API test that calls createApiServer() also closes it with closeApiServer()", async () => {
  const sourceRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const entries = await readdir(sourceRoot, { recursive: true });
  const testFiles = entries
    .map((entry) => entry.replaceAll("\\", "/"))
    .filter((entry) => entry.endsWith(".test.ts"))
    .sort();
  assert.ok(testFiles.length > 0, "the scan found API test files to check");
  // Temporary exemption for #2643: dashboard.test.ts still tears down its
  // server with a plain close() on this baseline and is fixed by PR #2643.
  // Remove this entry once #2643 lands.
  const exempt = new Set(["dashboard.test.ts"]);
  const offenders: string[] = [];
  for (const entry of testFiles) {
    if (exempt.has(entry)) continue;
    const source = await readFile(resolve(sourceRoot, entry), "utf8");
    if (source.includes("createApiServer(") && !source.includes("closeApiServer(")) {
      offenders.push(entry);
    }
  }
  assert.deepEqual(offenders, [],
    `these test files call createApiServer() but never closeApiServer(): ${offenders.join(", ")}`);
});

test("API ST teardown hooks use cleanupTempDir instead of bare recursive rm", async () => {
  assert.equal(hasRecursiveRmCall("await rm(dir, { recursive: true, force: true });"), true,
    "the scan recognizes a bare recursive rm");
  assert.equal(hasRecursiveRmCall("await cleanupTempDir(dir, { label: 'dataDir' });"), false,
    "the scan accepts the cleanup helper");
  const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
  const apiTestRoot = resolve(repositoryRoot, "test/api");
  const files = (await readdir(apiTestRoot))
    .filter((entry) => entry.endsWith(".st.test.ts"))
    .sort();
  assert.ok(files.length > 0, "the scan found API ST test files to check");
  const offenders: string[] = [];
  for (const file of files) {
    const source = await readFile(resolve(apiTestRoot, file), "utf8");
    if (hasRecursiveRmCall(source)) offenders.push(file);
  }
  assert.deepEqual(offenders, [],
    `these API ST test files remove directories with bare rm(..., { recursive: true }) instead of cleanupTempDir(): ${offenders.join(", ")}`);
});

test("a transient ENOTEMPTY in cleanupTempDir warns and leaves later cleanup hooks running", async (t) => {
  const root = await mkdtemp(resolve(tmpdir(), "cleanup-temp-dir-hooks-"));
  const warnings: string[] = [];
  const events: string[] = [];
  t.after(async () => {
    const removed = await cleanupTempDir(root, {
      label: "server dataDir",
      warn: (message) => { warnings.push(message); },
      remove: async () => {
        throw Object.assign(new Error(`ENOTEMPTY: directory not empty, rmdir '${root}'`), { code: "ENOTEMPTY" });
      },
    });
    assert.equal(removed, false, "the transient ENOTEMPTY is reported, never thrown");
    events.push("cleanup");
  });
  t.after(async () => {
    events.push("later");
  });
  t.after(async () => {
    assert.deepEqual(events, ["cleanup", "later"], "a failed directory removal must not skip later cleanup hooks");
    assert.equal(warnings.length, 1, "the leftover is warned about once");
    assert.match(warnings[0]!, /server dataDir/u);
    assert.match(warnings[0]!, /ENOTEMPTY/u);
  });
  t.after(async () => {
    await cleanupTempDir(root, { label: "cleanup-temp-dir-hooks root" });
  });
});

test("watchDataDirQuiet resolves when nothing is written after the mark", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "quiet-dir-"));
  await writeFile(resolve(root, "before.txt"), "written before the close returned");
  const quiet = watchDataDirQuiet(root);
  try {
    quiet.markQuiet();
    await quiet.assertQuiet(50);
  } finally {
    quiet.stop();
    await rm(root, { force: true, recursive: true });
  }
});

test("watchDataDirQuiet fails on a post-close write and prints the log line that names it", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "quiet-dir-violation-"));
  await mkdir(resolve(root, "logs"), { recursive: true });
  await writeFile(resolve(root, "logs", "api.log"), "before the close\n");
  const quiet = watchDataDirQuiet(root);
  try {
    quiet.markQuiet();
    // The shape the regression is about: work that outlived closeApiServer()
    // writes into the directory the caller is about to remove. Here it is the
    // operational log, exactly what the delayed MCP catalog refresh appends.
    await writeFile(resolve(root, "logs", "api.log"),
      "before the close\n2026-12-10T08:41:14.944Z INFO [api] event=mcp_catalog_loaded serverCount=1\n");
    await assert.rejects(quiet.assertQuiet(150), (error: Error) => {
      assert.match(error.message, /written to after closeApiServer\(\) returned/u);
      assert.match(error.message, /logs\/api\.log/u, "the offending path is printed");
      assert.match(error.message, /event=mcp_catalog_loaded/u,
        "and the log line written in the window names the writer");
      return true;
    });
  } finally {
    quiet.stop();
    await rm(root, { force: true, recursive: true });
  }
});
