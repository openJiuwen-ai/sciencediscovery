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
const OLDER = new Date("2026-11-01T00:00:00Z");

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

test("a verbatim public/ asset in dist is not compiler output", async (t) => {
  const root = await fixture(t);
  const built = await pkg(root, "apps", "desktop", { sourceAt: NEW, artifactAt: NEW });
  // Vite copies public/update-bridge.js into dist/ with the checkout mtime,
  // which can be milliseconds older than tsconfig.json. The bundle itself was
  // rebuilt just now, so this public copy must not make it look stale.
  await mkdir(join(built.dir, "public"), { recursive: true });
  await writeFile(join(built.dir, "public", "update-bridge.js"), "console.log('bridge');\n");
  await utimes(join(built.dir, "public", "update-bridge.js"), OLD, OLD);
  await writeFile(join(built.dir, "dist", "update-bridge.js"), "console.log('bridge');\n");
  await utimes(join(built.dir, "dist", "update-bridge.js"), OLD, OLD);
  const fresh = run(root);
  assert.equal(fresh.status, 0, `public copy must not decide staleness: ${fresh.stderr}`);

  // The gate must still catch a genuinely old compiler output in the same dist.
  const stale = join(built.dir, "dist", "stale.js");
  await writeFile(stale, "export const stale = 1;\n");
  await utimes(stale, OLD, OLD);
  const failed = run(root);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /STALE BUILD OUTPUT/);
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

/** The packaging script caches its build per HEAD, and `tsc` is incremental:
 *  it will not rewrite an output whose input it considers unchanged. So a stale
 *  verdict can legitimately survive the rebuild that was meant to clear it. The
 *  signature is what keeps that from rebuilding forever: an unchanged tree must
 *  keep its token, and only a tree that has actually changed may get a new one. */
test("--signature tracks which packages are stale, and stays put on an unchanged tree", async (t) => {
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

  // The same tree, written again at the same instants: the token must not
  // move, or every invocation of the packaging script would see a "new"
  // staleness.
  await pkg(root, "apps", "desktop", { sourceAt: NEW, artifactAt: OLD });
  assert.equal(signature(root).stdout.trim(), token, "same shape must yield the same token");

  // A second package joins the stale set: now the tree genuinely differs and
  // the caller must be told to rebuild.
  await pkg(root, "services", "api", { sourceAt: NEW, artifactAt: OLD });
  assert.notEqual(signature(root).stdout.trim(), token, "a different stale set must change the token");

  // A clean tree has its own stable token.
  const clean = await fixture(t);
  await pkg(clean, "apps", "desktop", { sourceAt: OLD, artifactAt: NEW });
  const cleanRun = signature(clean);
  assert.equal(cleanRun.status, 0);
  assert.match(cleanRun.stdout.trim(), /^[0-9a-f]{16}$/);
});

test("--signature changes when a stale dist/ is replaced by an older copy", async (t) => {
  // The case the signature exists to catch: HEAD unchanged, the package
  // already in the stale set, and its dist/ swapped for a copy from another
  // checkout or a backup. Which package is stale and why has not moved, so a
  // token built from that alone says "nothing changed" and the rebuild that
  // the swap calls for is skipped.
  const root = await fixture(t);
  const built = await pkg(root, "apps", "desktop", { sourceAt: NEW, artifactAt: OLD });
  const signature = () => spawnSync(
    process.execPath,
    [join(root, "scripts", "check-artifact-freshness.mjs"), "--root", root, "--signature"],
    { encoding: "utf8" },
  );

  const before = signature().stdout.trim();
  // The same package, now holding an even older build.
  const OLDER = new Date("2026-11-01T00:00:00Z");
  await utimes(built.artifact, OLDER, OLDER);
  const after = signature().stdout.trim();
  assert.notEqual(after, before, "an older copy of the same stale dist/ must change the token");

  // Re-reading an unchanged tree must not: a rebuild that rewrote nothing
  // reports the same times, and the token has to say so.
  assert.equal(signature().stdout.trim(), after, "an unchanged tree keeps its token");
});

test("a malformed package manifest is a usage problem, not a stale artifact", async (t) => {
  // Exit 2 is the documented code for "the check could not be run". A
  // manifest that does not parse used to escape as an uncaught exception,
  // which the packaging script reads as "stale, rebuild" — a rebuild that
  // cannot fix a broken file.
  const root = await fixture(t);
  await pkg(root, "apps", "desktop", { sourceAt: OLD, artifactAt: NEW });
  const brokenDir = join(root, "packages", "odd");
  await mkdir(brokenDir, { recursive: true });
  await writeFile(join(brokenDir, "package.json"), "{ not json");
  const result = run(root);
  assert.equal(result.status, 2, `exit code, stderr was: ${result.stderr}`);
  assert.match(result.stderr, /packages[\\/]odd/, "names the file that could not be read");
});

test("a dist/ with no compiler output is reported as such, and fails", async (t) => {
  // Static assets alone are not a build. A dist/ holding only them is the
  // shape of an interrupted or partial build, and it was reported as "empty",
  // which sends the reader looking for a directory that is not empty.
  const root = await fixture(t);
  const built = await pkg(root, "apps", "desktop", { sourceAt: OLD, artifactAt: NEW });
  await rm(built.artifact);
  const stylesheet = join(root, "apps", "desktop", "dist", "styles.css");
  await writeFile(stylesheet, "body { margin: 0 }\n");
  await utimes(stylesheet, NEW, NEW);
  const result = run(root);
  assert.equal(result.status, 1, "a package with nothing compiled must not pass");
  assert.match(result.stderr, /no compiler output/, "and says what is wrong with it");
  assert.doesNotMatch(result.stderr, /dist\/ is empty/, "not as being empty, which it is not");
});

// --- orphaned output ------------------------------------------------------------
// `tsc` never deletes: when a rebase picks up an upstream refactor that removed
// a source file, the old dist/<name>.js keeps its original mtime. Measured on
// 2026-12-24 — services/api/src/agent-watches.ts was removed upstream and the
// two stale files blocked packaging with a "predates its source" that no
// rebuild could clear, while the code stage tolerated the same tree.

test("output whose source was removed is reported by name, apart from the general verdict", async (t) => {
  const root = await fixture(t);
  const built = await pkg(root, "services", "api", { sourceAt: NEW, artifactAt: NEW });
  // A second module's output left behind after its source was deleted.
  const orphanJs = join(built.dir, "dist", "agent-watches.js");
  const orphanDts = join(built.dir, "dist", "agent-watches.d.ts");
  for (const file of [orphanJs, orphanDts]) {
    await writeFile(file, "export {};\n");
    await utimes(file, OLD, OLD);
  }
  const result = run(root);
  assert.equal(result.status, 1, "an orphan must fail the gate");
  assert.match(result.stderr, /output whose source no longer exists/);
  // Both files are named, so the fix does not require hunting for them.
  assert.match(result.stderr, /services\/api\/dist\/agent-watches\.js/);
  assert.match(result.stderr, /services\/api\/dist\/agent-watches\.d\.ts/);
  // The surviving output is current, so the package is not "behind its
  // source": that reading would send the reader to rebuild for nothing.
  assert.doesNotMatch(result.stderr, /predates its source/);
  assert.match(result.stderr, /Remove the named file/, "and the reader is told rebuilding alone does not clear it");
});

test("an orphan newer than the source is not evidence of staleness", async (t) => {
  const root = await fixture(t);
  const built = await pkg(root, "services", "api", { sourceAt: OLD, artifactAt: NEW });
  const orphan = join(built.dir, "dist", "removed-later.js");
  await writeFile(orphan, "export {};\n");
  await utimes(orphan, NEW, NEW);
  const result = run(root);
  assert.equal(result.status, 0, result.stderr);
});

test("a folder-form source is not mistaken for an orphan", async (t) => {
  const root = await fixture(t);
  const built = await pkg(root, "services", "api", { sourceAt: OLD, artifactAt: NEW });
  const folder = join(built.dir, "src", "routes");
  await mkdir(folder);
  await writeFile(join(folder, "index.ts"), "export {};\n");
  await utimes(join(folder, "index.ts"), NEW, NEW);
  const output = join(built.dir, "dist", "routes.js");
  await writeFile(output, "export {};\n");
  await utimes(output, NEW, NEW);
  const result = run(root);
  assert.equal(result.status, 0, result.stderr);
});

test("a bundler package's output is never judged by the orphan rule", async (t) => {
  // Vite sets noEmit and hashes bundles into assets/; it has no same-named
  // source by design, and treating that as an orphan misreported every
  // freshly built desktop bundle.
  const root = await fixture(t);
  const built = await pkg(root, "apps", "desktop", { sourceAt: OLD, artifactAt: NEW });
  await writeFile(join(built.dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { noEmit: true } }));
  await utimes(join(built.dir, "tsconfig.json"), OLD, OLD);
  await rm(built.artifact);
  const bundle = join(built.dir, "dist", "assets", "index-abc123.js");
  await mkdir(join(built.dir, "dist", "assets"));
  await writeFile(bundle, "export {};\n");
  await utimes(bundle, NEW, NEW);
  const result = run(root);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /source no longer exists/);
});

test("--signature changes when an orphan appears, so a cached build does not hide it", async (t) => {
  const root = await fixture(t);
  const built = await pkg(root, "services", "api", { sourceAt: NEW, artifactAt: NEW });
  const signature = () => spawnSync(process.execPath, [join(root, "scripts", "check-artifact-freshness.mjs"), "--root", root, "--signature"], { encoding: "utf8" }).stdout;
  const before = signature();
  const orphan = join(built.dir, "dist", "agent-watches.js");
  await writeFile(orphan, "export {};\n");
  await utimes(orphan, OLD, OLD);
  assert.notEqual(signature(), before, "a new orphan is a new decision for the code stage");
});

// --- pruning orphaned output ------------------------------------------------------
// A rebuild cannot clear an orphan (tsc never deletes), so the packaging
// script prunes them before building. This deletes files, so every case is
// about the boundary: what must go, and — more important — what must not.

function prune(root) {
  return spawnSync(
    process.execPath,
    [join(root, "scripts", "check-artifact-freshness.mjs"), "--root", root, "--prune-orphans"],
    { encoding: "utf8" },
  );
}

test("--prune-orphans removes the reported orphans and the gate then passes", async (t) => {
  const root = await fixture(t);
  const built = await pkg(root, "services", "api", { sourceAt: NEW, artifactAt: NEW });
  const orphanJs = join(built.dir, "dist", "agent-watches.js");
  const orphanDts = join(built.dir, "dist", "agent-watches.d.ts");
  const orphanMap = `${orphanJs}.map`;
  for (const file of [orphanJs, orphanDts, orphanMap]) {
    await writeFile(file, "export {};\n");
    await utimes(file, OLD, OLD);
  }
  const result = prune(root);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /removed services\/api\/dist\/agent-watches\.js/, "names what it removed");
  assert.match(result.stdout, /removed services\/api\/dist\/agent-watches\.d\.ts/);
  for (const file of [orphanJs, orphanDts, orphanMap]) {
    await assert.rejects(() => readFile(file), "orphaned output and its source map are gone");
  }
  // Output that still has its source is the build, not an orphan.
  assert.equal(await readFile(built.artifact, "utf8"), "export const a = 1;\n");
  // The verdict after pruning is the ordinary one: the tree is now clean.
  assert.match(result.stdout, /artifact freshness: OK/);
});

test("--prune-orphans maps output to its source by path, not by base name", async (t) => {
  // The dangerous case for a base-name rule, in both directions at once.
  // `dist/agent/watch.js` lost its source (`src/agent/watch.ts` is gone) and
  // must go — but an unrelated `src/watch.ts` exists at the top level, so a
  // base-name rule would call it current output and leave it behind. And
  // `dist/watch.js` is current output with its own source, and must stay — a
  // rule that swept "everything named watch.js" would take it with the orphan.
  const root = await fixture(t);
  const built = await pkg(root, "services", "api", { sourceAt: OLD, artifactAt: NEW });
  // The nested output whose source has been removed.
  await mkdir(join(built.dir, "dist", "agent"));
  const orphan = join(built.dir, "dist", "agent", "watch.js");
  await writeFile(orphan, "export {};\n");
  await utimes(orphan, OLDER, OLDER);
  // An unrelated top-level source and its current output, same base name.
  await writeFile(join(built.dir, "src", "watch.ts"), "export {};\n");
  await utimes(join(built.dir, "src", "watch.ts"), OLD, OLD);
  const current = join(built.dir, "dist", "watch.js");
  await writeFile(current, "export {};\n");
  await utimes(current, NEW, NEW);

  const result = prune(root);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /removed services\/api\/dist\/agent\/watch\.js/, "the nested orphan is named and removed");
  await assert.rejects(() => readFile(orphan), "the output with no source is removed");
  assert.equal(await readFile(current, "utf8"), "export {};\n", "the top-level current output is untouched");
});

test("--prune-orphans keeps an orphan that is newer than the source", async (t) => {
  // Not evidence of staleness (see the matching report case), so not removed:
  // right after a source is deleted, nothing of the package is behind.
  const root = await fixture(t);
  const built = await pkg(root, "services", "api", { sourceAt: OLD, artifactAt: NEW });
  const orphan = join(built.dir, "dist", "removed-later.js");
  await writeFile(orphan, "export {};\n");
  await utimes(orphan, NEW, NEW);
  const result = prune(root);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await readFile(orphan, "utf8"), "export {};\n");
  assert.doesNotMatch(result.stdout, /removed/);
});

test("--prune-orphans never touches a bundler package", async (t) => {
  // Vite output has no same-named source by design; a prune that judged it
  // would delete the freshly built bundle.
  const root = await fixture(t);
  const built = await pkg(root, "apps", "desktop", { sourceAt: NEW, artifactAt: NEW });
  await writeFile(join(built.dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { noEmit: true } }));
  await utimes(join(built.dir, "tsconfig.json"), OLD, OLD);
  await rm(built.artifact);
  const bundle = join(built.dir, "dist", "assets", "index-abc123.js");
  await mkdir(join(built.dir, "dist", "assets"), { recursive: true });
  await writeFile(bundle, "export {};\n");
  // Current by the general rule (newer than src), so the tree is clean and the
  // only thing left to ask is whether the prune laid a hand on it.
  await utimes(bundle, NEW, NEW);
  const result = prune(root);
  assert.equal(result.status, 0, `a bundler package is not the orphan rule's business: ${result.stderr}`);
  assert.doesNotMatch(result.stdout, /removed/);
  assert.equal(await readFile(bundle, "utf8"), "export {};\n");
});

test("a failed removal is a usage problem, not a stale artifact", async (t) => {
  // Exit 2 means "could not be run": reported as stale, the packaging script
  // would rebuild for a file it cannot delete, every run. And it must not be
  // silent — a swallowed error here would hand back a "clean" verdict over a
  // dist/ that still holds the file.
  //
  // The failure is injected by making the child's `rmSync` refuse, because a
  // permission trick (a read-only dist/) is ignored on the Windows-mounted
  // filesystem these tests also run against, and bypassed by root in CI.
  const root = await fixture(t);
  const built = await pkg(root, "services", "api", { sourceAt: NEW, artifactAt: NEW });
  const orphan = join(built.dir, "dist", "agent-watches.js");
  await writeFile(orphan, "export {};\n");
  await utimes(orphan, OLD, OLD);
  const shim = join(root, "refuse-rm.cjs");
  await writeFile(shim, "const fs = require('node:fs');\nconst real = fs.rmSync;\nfs.rmSync = (path, options) => {\n  if (/agent-watches\\.js$/.test(String(path))) throw Object.assign(new Error('EACCES: injected'), { code: 'EACCES' });\n  return real(path, options);\n};\n");
  const result = spawnSync(
    process.execPath,
    ["--require", shim, join(root, "scripts", "check-artifact-freshness.mjs"), "--root", root, "--prune-orphans"],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 2, `exit code, stderr was: ${result.stderr}`);
  assert.match(result.stderr, /cannot prune services[\\/]api/);
  assert.match(result.stderr, /EACCES: injected/, "the cause is passed along, not swallowed");
});
