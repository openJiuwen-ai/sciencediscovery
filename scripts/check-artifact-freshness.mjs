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
 * Fails when a compiled artifact is OLDER than the source it was built from.
 *
 * `ensure-workspace-dist.mjs` only builds a package whose `dist/` is MISSING.
 * A `dist/` that exists but predates its `src/` is a different failure, and a
 * much quieter one: every consumer keeps working, the build exits 0, the
 * installer is produced — it just ships the previous behaviour. Measured three
 * times in one release cycle (2026-12-08/09):
 *
 *   - apps/desktop/dist was 2026-12-05 while W42 landed 2026-12-07, so the
 *     installer had no 检查更新 button at all. The settings row fell back to
 *     its "not supported in this environment" hint and looked like a shell
 *     bug rather than a stale bundle.
 *   - services/api/dist was the same vintage, so /api/providers/test-connection
 *     (added in 0e39bf4db) did not exist and the custom-model probe answered
 *     the catch-all `404 Not found`.
 *   - the packages' dist lagged too, and a hand-synced services/runner/dist
 *     dragged back a 231 MB `sea/` tree that assemble-backend.mjs:617 exists
 *     to delete.
 *
 * In each case the packaging script had a `stage_done code` short-circuit, so
 * the reuse looked intentional and nothing complained. This check is what
 * complains.
 *
 * Timestamps, not hashes, on purpose: the failure is "this directory was
 * produced before that source changed", which mtime answers directly, and a
 * hash of src/ would have to be recomputed on every run against a tree whose
 * size makes that the slowest part of packaging. A clock-skewed checkout can
 * only make this check too LOUD (rebuild a package that was already current),
 * never too quiet, which is the direction that matters here.
 *
 * Usage:
 *   node scripts/check-artifact-freshness.mjs [--root <dir>] [--json] [--signature] [--prune-orphans]
 *
 * `--prune-orphans` removes the orphaned output this would otherwise report
 * (see `hasSourceFor`): output in a `tsc` package's dist/ whose source file no
 * longer exists and which is older than the package's newest source — exactly
 * the set the report names, nothing wider. It exists because a rebuild cannot
 * clear an orphan (`tsc` never deletes) and the packaging script's two gates
 * disagree about one: the code stage tolerates it after a rebuild, the dist
 * stage then refuses it. Run before the build, it turns that dead end into a
 * clean rebuild. The verdict afterwards is the ordinary one.
 *
 * `--signature` prints a short token instead of the report, so a caller that
 * caches a build (`package-sd-windows.sh` stamps HEAD) can tell "the same tree
 * I already decided about" from "a tree that needs another decision". It exists
 * because `tsc` is incremental: a rebuild does not rewrite a `.js` whose input
 * it considers unchanged, so a plain "is anything stale?" gate would fire again
 * right after the build that was supposed to answer it, and would fire forever.
 *
 * The token covers which packages are stale, why, and the mtimes behind each
 * finding — so a stale dist/ replaced by an older copy is a new decision, while
 * a rebuild that rewrote nothing is not.
 *
 * Exit: 0 fresh, 1 stale artifacts found, 2 usage/IO problem.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const WORKSPACE_GROUPS = ["apps", "services", "packages"];

/** Directories that never decide whether a build output is current. */
const IGNORED_ENTRIES = new Set(["node_modules", "dist", ".turbo", ".cache", "build", "coverage"]);

function parseArgs(argv) {
  const options = { json: false, root: null, signature: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") options.json = true;
    else if (arg === "--signature") options.signature = true;
    else if (arg === "--prune-orphans") options.pruneOrphans = true;
    else if (arg === "--root") {
      const value = argv[i + 1];
      if (value === undefined) throw new Error("--root needs a directory");
      options.root = value;
      i += 1;
    } else throw new Error(`unknown argument: ${arg}`);
  }
  return options;
}

/** Newest mtime under a directory, or 0 when it holds no files. */
function newestMtime(dir) {
  let newest = 0;
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        // A nested package's own src/dist belongs to that package, not this one.
        if (entry.name === "node_modules" || entry.name === "dist") continue;
        walk(full);
      } else if (entry.isFile()) {
        const { mtimeMs } = statSync(full);
        if (mtimeMs > newest) newest = mtimeMs;
      }
    }
  };
  walk(dir);
  return newest;
}

/** Oldest mtime among the artifact's own files, or 0 when it holds none.
 *
 *  Only compiler output counts. A dist/ tree also holds files that arrive from
 *  somewhere else — `sea/` is a cross-platform binary staged by a separate
 *  build, `build-info.json` is written by a release step — and comparing their
 *  mtimes against src/ reports staleness that no rebuild can fix. Everything
 *  `tsc` emits is .js/.d.ts/.map/.json-from-tsconfig, so those are what this
 *  walks; anything else in dist/ is not evidence either way.
 *
 *  A Vite `public/` file is copied verbatim into dist/ with its source mtime
 *  (or the checkout mtime), and is NOT compiler output. An old copy such as
 *  `public/update-bridge.js` must not make a freshly built bundle look stale. */
const COMPILER_OUTPUT = /\.(?:js|mjs|cjs|d\.[cm]?ts|tsbuildinfo|map)$/;

function oldestMtime(dir, pkgDir, exclude = new Set()) {
  let oldest = Number.POSITIVE_INFINITY;
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === "sea") continue;
        walk(full);
      } else if (entry.isFile() && COMPILER_OUTPUT.test(entry.name)) {
        // Vite copies public/ verbatim into dist/ with the original mtime.
        // That file is an input, not compiler output; skip it when it is the
        // exact same relative path under public/.
        const relativePath = relative(dir, full);
        if (relativePath !== "" && !relativePath.startsWith("..") && existsSync(join(pkgDir, "public", relativePath))) continue;
        if (exclude.has(full)) continue;
        const { mtimeMs } = statSync(full);
        if (mtimeMs < oldest) oldest = mtimeMs;
      }
    }
  };
  walk(dir);
  return oldest === Number.POSITIVE_INFINITY ? 0 : oldest;
}

/** The source inputs that feed a package's dist/, per the conventions the repo
 *  actually uses: `src/` for TypeScript, plus the compiler config that decides
 *  what gets emitted. A package with neither is not built by `tsc`. */
function sourceRoots(pkgDir) {
  return ["src", "scripts", "tsconfig.json", "package.json"]
    .map((name) => join(pkgDir, name))
    .filter((path) => existsSync(path));
}

/** Source extensions `tsc` compiles into the `.js` a dist/ entry is named
 *  after (a `.d.ts` sits beside it and shares the orphan verdict). */
const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts"];

/** Whether a package's own `tsc` writes `dist/`, the layout the orphan rule
 *  below is defined on (`src/<name>.ts` -> `dist/<name>.js`).
 *
 *  A bundler package (Vite, esbuild) sets `noEmit` and hashes its output into
 *  `assets/`, and copies `public/` verbatim, so a `dist/` file there has no
 *  same-named source by design — judging it by the orphan rule would
 *  misreport every freshly built bundle. `extends` is not followed: the
 *  packages that bundle say so in their own file, which is what decides. */
function isTscPackage(pkgDir) {
  let config;
  try {
    // tsconfig files may carry // and /* */ comments; strip them before JSON.
    const text = readFileSync(join(pkgDir, "tsconfig.json"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    config = JSON.parse(text);
  } catch {
    return false;
  }
  const options = config.compilerOptions ?? {};
  return options.noEmit !== true && options.emitDeclarationOnly !== true;
}

/** Whether any source under `srcDir` could have emitted `artifact`.
 *
 *  `tsc` is incremental and never deletes output: when a source file is
 *  removed (an upstream rename or refactor picked up by a rebase), its old
 *  `.js` stays behind with its original mtime. That orphan is not "a file the
 *  compiler chose not to rewrite" — nothing can ever rewrite it again — so it
 *  must be told apart from the incremental case the code stage tolerates, or
 *  the dist stage refuses every package that ever lost a source file and no
 *  rebuild can clear it. The mapping is by relative path — `dist/<a>/<b>.js`
 *  comes from `src/<a>/<b>.ts` — because 42 nested outputs in this repo
 *  (services/api, packages/data-source) share a base name with an unrelated
 *  top-level source, and judging by base name alone would call those current
 *  outputs orphans. A `src/<name>/index.ts` folder form counts as well so a
 *  legitimate layout is never called an orphan. */
function hasSourceFor(srcDir, distDir, artifactPath) {
  const sourceBase = join(srcDir, relative(distDir, artifactPath).replace(/\.(?:d\.[cm]?ts|[cm]?js)$/, ""));
  return SOURCE_EXTENSIONS.some((extension) => existsSync(sourceBase + extension))
    || SOURCE_EXTENSIONS.some((extension) => existsSync(join(sourceBase, "index" + extension)));
}

/** Compiler output in `distDir` whose source no longer exists, as
 *  `[path, mtimeMs]` pairs. */
function orphanArtifacts(distDir, srcDir) {
  const orphans = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === "sea") continue;
        walk(full);
      } else if (entry.isFile() && COMPILER_OUTPUT.test(entry.name) && !entry.name.endsWith(".map")) {
        // A `.js` and the `.d.ts` beside it come from the same source, so both
        // are orphans together; a source map is judged with the file it maps.
        if (!hasSourceFor(srcDir, distDir, full)) {
          // Same exemption as oldestMtime: a file copied verbatim from public/
          // is an input, not compiler output.
          const relativePath = relative(distDir, full);
          if (relativePath !== "" && !relativePath.startsWith("..") && existsSync(join(distDir, "..", "public", relativePath))) continue;
          orphans.push([full, statSync(full).mtimeMs]);
        }
      }
    }
  };
  walk(distDir);
  return orphans;
}

function checkPackage(pkgDir, label, findings) {
  return judgePackage(pkgDir, label, findings, null);
}

/** Remove the orphaned output `checkPackage` would report for one package.
 *
 *  Returns the removed paths. The rule is deliberately the same one the
 *  report uses — a `tsc` package, output with no source at the matching
 *  relative path, older than the newest source — so this can never delete
 *  something the gate would have passed. The source map beside an orphaned
 *  output goes with it: nothing references it once the file it maps is gone. */
function prunePackage(pkgDir, label) {
  const removed = [];
  judgePackage(pkgDir, label, [], (orphan) => {
    // `rmSync` with `force` is silent about anything it cannot remove (a
    // directory in place of a file, for one), and a silent skip here would
    // hand the caller a "clean" verdict over a dist/ it still has to fix by
    // hand. Confirm the shape first so a surprise is reported, not ignored.
    if (!statSync(orphan).isFile()) throw new Error(`expected a file at ${orphan}`);
    rmSync(orphan);
    removed.push(orphan);
    rmSync(`${orphan}.map`, { force: true });
  });
  return removed;
}

function judgePackage(pkgDir, label, findings, onOrphan) {
  const distDir = join(pkgDir, "dist");
  if (!existsSync(distDir)) return; // missing, not stale — ensure-workspace-dist owns that
  const sources = sourceRoots(pkgDir);
  if (sources.length === 0) return;

  let newestSource = 0;
  let newestSourcePath = "";
  for (const source of sources) {
    const stat = statSync(source);
    const mtime = stat.isDirectory() ? newestMtime(source) : stat.mtimeMs;
    if (mtime > newestSource) {
      newestSource = mtime;
      newestSourcePath = source;
    }
  }
  // Orphans are reported on their own, naming the file, so the fix is obvious
  // (remove the stale output; nothing can rebuild it) instead of a generic
  // "dist/ predates its source" that no rebuild clears. Only an orphan OLDER
  // than the newest source is evidence — right after a source is deleted, its
  // absence must not implicate a package whose surviving outputs are current.
  const srcDir = join(pkgDir, "src");
  const orphans = existsSync(srcDir) && isTscPackage(pkgDir) ? orphanArtifacts(distDir, srcDir) : [];
  const orphanSet = new Set(orphans.map(([path]) => path));
  for (const [path, mtime] of orphans) {
    if (mtime < newestSource) {
      if (onOrphan) {
        onOrphan(path);
        continue;
      }
      findings.push({
        label,
        artifact: distDir,
        reason: "dist/ holds output whose source no longer exists",
        sourcePath: newestSourcePath,
        sourceMtime: newestSource,
        artifactMtime: mtime,
        orphan: relative(pkgDir, path).split(sep).join("/"),
      });
    }
  }
  // The general verdict judges only output that still has a source: an
  // orphan's age is the orphan finding's evidence, not this package's.
  const oldestArtifact = oldestMtime(distDir, pkgDir, orphanSet);
  if (oldestArtifact === 0) {
    // Not empty: the directory holds files, just none the compiler emits. The
    // shape of a partial build, and it must fail, but as what it is — "empty"
    // sent the reader to look at a directory that plainly has files in it.
    findings.push({
      label,
      artifact: distDir,
      reason: "dist/ holds no compiler output",
      sourcePath: newestSourcePath,
      sourceMtime: newestSource,
      artifactMtime: 0,
    });
    return;
  }
  if (newestSource > oldestArtifact) {
    findings.push({
      label,
      artifact: distDir,
      reason: "dist/ predates its source",
      sourcePath: newestSourcePath,
      sourceMtime: newestSource,
      artifactMtime: oldestArtifact,
    });
  }
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`check-artifact-freshness: ${error.message}\n`);
    return 2;
  }
  const root = resolve(options.root ?? resolve(dirname(fileURLToPath(import.meta.url)), ".."));

  // A root that does not exist is a usage error, not a clean tree. Without
  // this, a mistyped --root walked nothing, found nothing, and reported the
  // artifacts fresh — the one answer that must never be produced by mistake.
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    process.stderr.write(`check-artifact-freshness: not a directory: ${root}\n`);
    return 2;
  }

  const findings = [];
  for (const group of WORKSPACE_GROUPS) {
    const base = join(root, group);
    if (!existsSync(base)) continue;
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory() || IGNORED_ENTRIES.has(entry.name)) continue;
      const pkgDir = join(base, entry.name);
      if (!existsSync(join(pkgDir, "package.json"))) continue;
      // A package whose manifest declares no dist entry is not consumed as a
      // compiled artifact (a plain shell directory, for instance).
      let manifest;
      try {
        manifest = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
      } catch (error) {
        // The check cannot be run, which is what exit 2 is for. Uncaught, this
        // reached the packaging script as a failure and it rebuilt — a rebuild
        // cannot repair a file that does not parse.
        process.stderr.write(`check-artifact-freshness: cannot read ${join(group, entry.name)}/package.json: ${error.message}\n`);
        return 2;
      }
      const declaresDist = Boolean(manifest.main?.includes("dist") || manifest.exports);
      if (!declaresDist && !existsSync(join(pkgDir, "tsconfig.json"))) continue;
      if (options.pruneOrphans) {
        let removed;
        try {
          removed = prunePackage(pkgDir, `${group}/${entry.name}`);
        } catch (error) {
          // Same reasoning as the unreadable manifest above: the operation
          // could not be carried out, which is what exit 2 is for. Reported as
          // "stale" it would send the caller to a rebuild that cannot fix it.
          process.stderr.write(`check-artifact-freshness: cannot prune ${join(group, entry.name)}: ${error.message}\n`);
          return 2;
        }
        for (const path of removed) process.stdout.write(`check-artifact-freshness: removed ${relative(root, path).split(sep).join("/")} (source no longer exists)\n`);
      }
      checkPackage(pkgDir, `${group}/${entry.name}`, findings);
    }
  }

  // The signature records which packages are stale, why, and the two times
  // behind each finding. The times are what tell one stale tree from another:
  // swapping a stale dist/ for an older copy leaves "which" and "why" exactly
  // where they were, so a token built from those alone reports no change and
  // the rebuild the swap calls for is skipped.
  //
  // Including the times does not cost the caller its convergence. A rebuild
  // that rewrote nothing reports the same times, so the token stays put and
  // the next run is skipped as before; a rebuild that did rewrite its output
  // leaves nothing stale to sign.
  if (options.signature) {
    const shape = findings
      .map((finding) => `${finding.label}|${finding.reason}|${Math.round(finding.sourceMtime)}|${Math.round(finding.artifactMtime)}${finding.orphan ? `|${finding.orphan}` : ""}`)
      .sort()
      .join("\n");
    process.stdout.write(`${createHash("sha256").update(shape).digest("hex").slice(0, 16)}\n`);
    return findings.length === 0 ? 0 : 1;
  }

  if (options.json) {
    process.stdout.write(`${JSON.stringify({ findings, root }, null, 2)}\n`);
    return findings.length === 0 ? 0 : 1;
  }

  if (findings.length === 0) {
    process.stdout.write(`artifact freshness: OK (${relative(process.cwd(), root) || "."})\n`);
    return 0;
  }

  process.stderr.write("artifact freshness: STALE BUILD OUTPUT\n");
  for (const finding of findings) {
    const source = relative(root, finding.sourcePath).split(sep).join("/");
    const artifact = relative(root, finding.artifact).split(sep).join("/");
    const sourceAt = new Date(finding.sourceMtime).toISOString();
    const artifactAt = finding.artifactMtime === 0 ? "never" : new Date(finding.artifactMtime).toISOString();
    process.stderr.write(`  ${finding.label}: ${finding.reason}\n`);
    if (finding.orphan) {
      // Name the file: an orphan is fixed by removing it, and the reader
      // should not have to hunt for which output lost its source.
      process.stderr.write(`      ${finding.label}/${finding.orphan}  ${artifactAt}\n`);
    }
    process.stderr.write(`      ${artifact}  ${artifactAt}\n`);
    process.stderr.write(`      ${source}  ${sourceAt}\n`);
  }
  process.stderr.write(
    "\nRebuild before packaging. Reusing an existing build/resources/ tree is what shipped\n"
    + "a bundle without the 检查更新 button and an api without /api/providers/test-connection\n"
    + "(see the header of this file). Run:\n"
    + "  pnpm build\n",
  );
  if (findings.some((finding) => finding.orphan)) {
    process.stderr.write(
      "\nOutput whose source no longer exists is left behind by an incremental build (tsc never\n"
      + "deletes), so rebuilding alone does not clear it. Remove the named file(s) and rebuild.\n",
    );
  }
  return 1;
}

process.exitCode = main();
