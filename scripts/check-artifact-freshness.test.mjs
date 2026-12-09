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
 * scripts/check-artifact-freshness.mjs — the two directions that matter.
 *
 * A freshness gate is only useful if it is quiet when the tree is current and
 * loud when it is not. Both halves are tested, because either one alone is a
 * gate that gets deleted: a check that always fires is noise, and a check that
 * never fires is the bug it was written for (see the script's header — three
 * separate stale-artifact releases in one cycle).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTest } from "../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

const SCRIPT = new URL("./check-artifact-freshness.mjs", import.meta.url);

/** A workspace root holding the script plus whatever packages the case needs. */
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "science-freshness-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  await mkdir(join(root, "scripts"), { recursive: true });
  await writeFile(join(root, "scripts", "check-artifact-freshness.mjs"), await readFile(SCRIPT));
  return root;
}

/** One package with a src/ file and a dist/ file, at the given mtimes.
 *
 *  The manifest and tsconfig get `sourceAt` as well: they are inputs to the
 *  same compile, and in a real checkout git stamps them at checkout time just
 *  like src/. Leaving them at "now" would make every case look stale by
 *  accident, which is the fixture lying rather than the script misfiring. */
async function pkg(root, group, name, { sourceAt, artifactAt }) {
  const dir = join(root, group, name);
  await mkdir(join(dir, "src"), { recursive: true });
  await mkdir(join(dir, "dist"), { recursive: true });
  const manifest = join(dir, "package.json");
  const tsconfig = join(dir, "tsconfig.json");
  await writeFile(manifest, JSON.stringify({ name, main: "dist/index.js" }));
  await writeFile(tsconfig, "{}");
  const source = join(dir, "src", "index.ts");
  const artifact = join(dir, "dist", "index.js");
  await writeFile(source, "export const a = 1;\n");
  await writeFile(artifact, "export const a = 1;\n");
  for (const file of [source, manifest, tsconfig]) await utimes(file, sourceAt, sourceAt);
  await utimes(artifact, artifactAt, artifactAt);
  return { dir, source, artifact };
}

function run(root) {
  return spawnSync(process.execPath, [join(root, "scripts", "check-artifact-freshness.mjs"), "--root", root], {
    encoding: "utf8",
  });
}

const OLD = new Date("2026-12-05T05:00:00Z");
const NEW = new Date("2026-12-08T09:00:00Z");

test("a dist built after its source passes", async (t) => {
  const root = await fixture(t);
  await pkg(root, "apps", "desktop", { sourceAt: OLD, artifactAt: NEW });
  const result = run(root);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /artifact freshness: OK/);
});

test("a dist older than its source fails and names both", async (t) => {
  const root = await fixture(t);
  await pkg(root, "apps", "desktop", { sourceAt: NEW, artifactAt: OLD });
  const result = run(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /STALE BUILD OUTPUT/);
  // Both halves of the evidence, so the reader can see WHICH source moved.
  assert.match(result.stderr, /apps\/desktop/);
  assert.match(result.stderr, /dist\/ predates its source/);
});

test("the same timestamps are not reported as stale", async (t) => {
  const root = await fixture(t);
  // A checkout that writes src and dist in the same instant must not trip the
  // gate — strict '>' rather than '>=' is what keeps this quiet.
  await pkg(root, "packages", "model", { sourceAt: NEW, artifactAt: NEW });
  const result = run(root);
  assert.equal(result.status, 0, result.stderr);
});

test("a package with no dist is left to ensure-workspace-dist", async (t) => {
  const root = await fixture(t);
  const dir = join(root, "packages", "model");
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(join(dir, "package.json"), JSON.stringify({ name: "model", main: "dist/index.js" }));
  await writeFile(join(dir, "src", "index.ts"), "export const a = 1;\n");
  const result = run(root);
  // Missing, not stale: silence here, because building it is a different job.
  assert.equal(result.status, 0, result.stderr);
});

test("staged binaries in dist are not evidence of staleness", async (t) => {
  const root = await fixture(t);
  const built = await pkg(root, "services", "runner", { sourceAt: OLD, artifactAt: NEW });
  // `sea/` is a cross-platform binary staged by a separate build, and
  // build-info.json is written by a release step — neither is tsc output, so
  // an old mtime on them must not fail a tree whose compiler output is current.
  await mkdir(join(built.dir, "dist", "sea", "linux-x64"), { recursive: true });
  const sea = join(built.dir, "dist", "sea", "linux-x64", "runner");
  await writeFile(sea, "binary\n");
  await utimes(sea, OLD, OLD);
  const info = join(built.dir, "dist", "build-info.json");
  await writeFile(info, "{}\n");
  await utimes(info, OLD, OLD);
  const result = run(root);
  assert.equal(result.status, 0, `staged binaries must not trip the gate: ${result.stderr}`);
});

test("--json reports the finding as data", async (t) => {
  const root = await fixture(t);
  await pkg(root, "apps", "desktop", { sourceAt: NEW, artifactAt: OLD });
  const result = spawnSync(
    process.execPath,
    [join(root, "scripts", "check-artifact-freshness.mjs"), "--root", root, "--json"],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 1);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.findings.length, 1);
  assert.equal(parsed.findings[0].label, "apps/desktop");
  assert.equal(parsed.findings[0].reason, "dist/ predates its source");
  assert.ok(parsed.findings[0].sourceMtime > parsed.findings[0].artifactMtime);
});

/** The packaging script caches its build per HEAD, and `tsc` is incremental:
 *  it will not rewrite an output whose input it considers unchanged. So a stale
 *  verdict can legitimately survive the rebuild that was meant to clear it. The
 *  signature is what keeps that from rebuilding forever — it must depend on
 *  WHICH packages are stale, and must NOT depend on the timestamps. */
/** A mistyped root must never be reported as a clean tree: "OK" is the one
 *  answer this gate must not give by accident, because it is the answer the
 *  caller acts on. */
test("a root that does not exist is a usage error, not a pass", async (t) => {
  const root = await fixture(t);
  const missing = join(root, "no-such-directory");
  const result = spawnSync(
    process.execPath,
    [join(root, "scripts", "check-artifact-freshness.mjs"), "--root", missing],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 2, "2 is the usage/IO exit code");
  assert.match(result.stderr, /not a directory/);
  assert.ok(!result.stdout.includes("OK"), "silence is what a caller would read as fresh");
});

test("a root that is a file is rejected the same way", async (t) => {
  const root = await fixture(t);
  const asFile = join(root, "package.json");
  await writeFile(asFile, "{}\n");
  const result = spawnSync(
    process.execPath,
    [join(root, "scripts", "check-artifact-freshness.mjs"), "--root", asFile],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 2);
  assert.match(result.stderr, /not a directory/);
});

test("--signature ignores timestamps but tracks which packages are stale", async (t) => {
  const root = await fixture(t);
  await pkg(root, "apps", "desktop", { sourceAt: NEW, artifactAt: OLD });

  const signature = (rootDir) => spawnSync(
    process.execPath,
    [join(rootDir, "scripts", "check-artifact-freshness.mjs"), "--root", rootDir, "--signature"],
    { encoding: "utf8" },
  );

  const first = signature(root);
  assert.equal(first.status, 1);
  const token = first.stdout.trim();
  assert.match(token, /^[0-9a-f]{16}$/);

  // Same package, same reason, different instants: the token must not move, or
  // every invocation of the packaging script would see a "new" staleness.
  await pkg(root, "apps", "desktop", { sourceAt: NEW, artifactAt: OLD });
  assert.equal(signature(root).stdout.trim(), token, "same shape must yield the same token");

  // A second package joins the stale set: now the tree genuinely differs and
  // the caller must be told to rebuild.
  await pkg(root, "services", "api", { sourceAt: NEW, artifactAt: OLD });
  assert.notEqual(signature(root).stdout.trim(), token, "a different stale set must change the token");

  // And a clean tree has its own stable token.
  const clean = await fixture(t);
  await pkg(clean, "apps", "desktop", { sourceAt: OLD, artifactAt: NEW });
  const cleanRun = signature(clean);
  assert.equal(cleanRun.status, 0);
  assert.match(cleanRun.stdout.trim(), /^[0-9a-f]{16}$/);
});
