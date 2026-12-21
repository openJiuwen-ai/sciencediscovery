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
 *   node scripts/check-artifact-freshness.mjs [--root <dir>] [--json] [--signature]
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
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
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

function oldestMtime(dir, pkgDir) {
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

function checkPackage(pkgDir, label, findings) {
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
  const oldestArtifact = oldestMtime(distDir, pkgDir);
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
      .map((finding) => `${finding.label}|${finding.reason}|${Math.round(finding.sourceMtime)}|${Math.round(finding.artifactMtime)}`)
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
    process.stderr.write(`      ${artifact}  ${artifactAt}\n`);
    process.stderr.write(`      ${source}  ${sourceAt}\n`);
  }
  process.stderr.write(
    "\nRebuild before packaging. Reusing an existing build/resources/ tree is what shipped\n"
    + "a bundle without the 检查更新 button and an api without /api/providers/test-connection\n"
    + "(see the header of this file). Run:\n"
    + "  pnpm build\n",
  );
  return 1;
}

process.exitCode = main();
