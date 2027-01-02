// assemble-backend: stage the packaged payload tree for electron-builder.
//
// Inputs (all optional, defaults follow the dev checkout):
//   --repo     ../sciencediscovery   (built: pnpm build ran, venvs provisioned)
//   --data     <repo>/.sciencediscovery-data
//   --out      build/resources
//   --platform win32-x64 | darwin-arm64 | darwin-x64   (default win32-x64)
//              Target-platform dialect for every platform-sensitive step
//              (venv layout, .pth separators, launcher repairs, compileall
//              targets, micromamba name) — see lib/assemble-platform.mjs.
//   --expect-runner-sea           require both Linux remote-Runner binaries
//              (win32 installer gate from upstream; darwin payloads never
//              ship the SEA — see the copySet note at the SEA entry)
//
// Output layout (consumed by shell/src/bootstrap.ts and electron-builder.yml):
//   <out>/backend            repo-relative runtime subset (repoRoot at runtime)
//   <out>/envs-template      the 5 venvs (pyvenv.cfg home + editable .pth fixed
//                            at first run by the shell)
//   <out>/python             the uv-managed base interpreter (venv `home` target)
//   <out>/micromamba         pinned micromamba (micromamba.exe on win32)
//   <out>/version.json       payload manifest (commit, sizes, sha256, platform)
//
// node_modules strategy (v4): `pnpm deploy` produces a self-contained
// prod install whose .pnpm store holds every package as REAL files with
// junction edges. We flatten that store into a classic npm-style
// <backend>/node_modules: every package as a real directory, package-internal
// node_modules stripped (flat resolution), and nested copies ONLY for
// multi-version conflicts. No junctions survive → the tree is portable.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFile, cp, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  copyVenvRuntimeDlls, greenletRuntimeProblem, greenletVersionAtLeast,
  replaceVenvSymlinks, pythonNamesFor, relocatablePythonTree,
} from "./lib/venv-launchers.mjs";
import {
  DISTRIBUTION_SNAPSHOT_PROGRAM, parseDistributionSnapshot, venvPreflightProblem,
} from "./lib/venv-lock-consistency.mjs";
import { failureDetail } from "./lib/freeze-build-guards.mjs";
import { makeJwSrcFilter } from "./lib/jw-src-filter.mjs";
import { matchJwVenvSweep, isDeadVenvScript, JW_VENV_SWEEP_NESTED, codexVendorDirs, leftoverCodexVendorDirs } from "./lib/payload-slim.mjs";
import { pycSuffixForVersion, pycSuffixFrom, uncompilablePycFiles } from "./lib/pyc-path.mjs";
import { payloadCompileEnv, pycBudgetVerdict, regionsBelowRatio, PYC_MIN_RATIO } from "./lib/pyc-budget.mjs";
import { collectWorkerPycStats, formatWorkerPycStats, workerCompileOptions, workerPycVerdict } from "./lib/hyperbot-pyc.mjs";
import { stagedPatchTag, patchVerifyCommand, patchVerifyFailureDetail } from "./lib/patch-consistency.mjs";
import { parseAssemblePlatform, assembleDialect, finderAnchorLevel, sitePackagesDepth } from "./lib/assemble-platform.mjs";
import {
  freezeServicesPackagesMismatch, loadServicesPackagesManifest, packagesForBackend, prunePlanForBackend,
} from "./lib/freeze-services-packages.mjs";
import { unresolvedRelativeImports } from "../../scripts/lib/payload-relative-imports.mjs";

import { bundleDesktopHyperbot } from "./lib/bundle-hyperbot.mjs";

const shellRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? resolve(process.argv[i + 1]) : fallback;
}

// The backend tree to package. In-tree default: this repository itself
// (application/ lives at the repo root). Pass --repo <path> to package an
// out-of-tree backend checkout instead.
const repo = arg("repo", join(shellRoot, ".."));
const data = arg("data", join(repo, ".sciencediscovery-data"));
const out = arg("out", join(shellRoot, "build", "resources"));
const runnerSeaDir = join(repo, "services", "runner", "dist", "sea");
const expectRunnerSea = process.argv.includes("--expect-runner-sea")
  || process.env.SD_EXPECT_RUNNER_SEA === "1";
// Windows AppContainer launcher (issue #1690). The win32 installer must carry
// sdbox.exe, so installer builds pass --expect-sdbox and a missing binary
// fails before the installer is produced; an unflagged assemble stays
// available for a local staging build without a C compiler. Mirrors
// --expect-runner-sea's shape.
const sdboxSource = join(repo, "native", "sdbox", "sdbox.exe");
const expectSdbox = process.argv.includes("--expect-sdbox")
  || process.env.SD_EXPECT_SDBOX === "1";

const say = (line) => console.log(`[assemble] ${line}`);
const fail = (line) => { console.error(`[assemble] FAIL: ${line}`); process.exit(1); };

// Target platform dialect (macOS adaptation, D3 §2). Default win32-x64 keeps
// the current behaviour byte-for-byte; --platform darwin-arm64/darwin-x64
// switches every platform-sensitive step below (venv layout, separator
// dialect, trampoline-vs-symlink repairs, compileall targets, micromamba
// name). The dialect table mirrors src/shell-platform.ts venvLayoutFor() —
// the runtime consumer of this payload.
const { platform: assemblePlatform, error: platformError } = parseAssemblePlatform(process.argv);
if (platformError) fail(platformError);
const dialect = assembleDialect(assemblePlatform);
say(`platform = ${assemblePlatform} (${dialect.family})`);

const agentBackend = process.env.SD_PACKAGE_BACKEND || "hyperbot";
if (agentBackend !== "jiuwenswarm" && agentBackend !== "hyperbot") {
  fail("SD_PACKAGE_BACKEND must be jiuwenswarm or hyperbot");
}
const includeSwarm = agentBackend === "jiuwenswarm";
const includeHyperbot = agentBackend === "hyperbot";
// [#2209] One manifest drives the sidecars staged into envs-template, the
// package list handed to the PyInstaller sd-services spec, the PYZ probe and
// the payload import self-check. Keeping separate hand-written lists is how
// hyperbot kept demanding adapter metadata after assemble had pruned it.
const servicesManifestPath = join(repo, "application", "scripts", "freeze", "services-packages.json");
let servicesManifest;
try {
  servicesManifest = loadServicesPackagesManifest(servicesManifestPath);
} catch (error) {
  fail(`services package manifest invalid: ${error.message}`);
}
const servicesPackages = packagesForBackend(servicesManifest, agentBackend);
const servicesModules = servicesPackages.map((pkg) => pkg.module);
const sidecars = servicesPackages.map((pkg) => pkg.service);

/** [PR #1806 review] The frozen onedir launcher is platform-spelled: a
 *  win32 PyInstaller run produces `<name>.exe`, a darwin run the bare
 *  Mach-O name (the freeze specs name the onedir without an extension,
 *  and build-mac.sh's 3d gate asserts exactly that shape). Every spot
 *  that references a frozen launcher — the 5.5/5.5b existence gates, the
 *  venv-retirement checks, the A2 requiredFiles manifest, the A6 face —
 *  must derive the name from the dialect, never hardcode `.exe`, or the
 *  darwin assemble dies inside §5.5 before the build can produce a
 *  payload. Mirrors frozenExeName() in application/src/bootstrap.ts.
 *
 *  frozenLauncher(name) = `join(name, name, frozenExeFor(name))` is the
 *  payload onedir shape RELATIVE to a `frozen/` directory: PyInstaller's
 *  --distpath <root>/frozen/<name> produces <name>/<name>.exe (TWO levels
 *  below the dist dir). The 5.5/5.5b gates check a build whose
 *  --distpath is already `<...>/frozen/<name>`, so there the exe is only
 *  ONE level deeper: join(frozenOut, <name>, frozenExeFor(<name>)).
 *  Doubling up (join(frozenOut, frozenLauncher(name))) points one level
 *  past the real onedir and killed every win32 full assemble at §5.5
 *  with "produced no exe" right after a successful PyInstaller run
 *  (first full-chain run on 1831009d, 2026-12-07). */
const frozenExeFor = (name) => (dialect.family === "win32" ? `${name}.exe` : name);
const frozenLauncher = (name) => join(name, name, frozenExeFor(name));

// SIZEOPT W2: the five Python sidecars share one venv (uv workspace,
// "sd-services"); assemble stages that single venv instead of five.
const VENV_NAMES = ["sd-services"];
/** Placeholder bootstrap.ts substitutes with the real <resources>\backend. */
const BACKEND_PLACEHOLDER = "@@SD_BACKEND_ROOT@@";

function pyvenvHome(venvDir) {
  const text = readFileSync(join(venvDir, "pyvenv.cfg"), "utf8");
  const match = /^home\s*=\s*(.+)$/m.exec(text);
  if (!match) fail(`no 'home' in ${join(venvDir, "pyvenv.cfg")}`);
  return match[1].trim();
}

/** Recursively measure a directory in MB (best-effort, ignores errors). */
async function dirSizeMb(dir) {
  let total = 0;
  const walk = async (d) => {
    let entries;
    try { entries = await readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile()) { try { total += (await stat(p)).size; } catch { /* raced */ } }
    }
  };
  await walk(dir);
  return total / (1024 * 1024);
}

/** Copy filter factory: skip named excludes.  Bytecode (__pycache__ / .pyc) is
 * intentionally kept so the first-run precompile step can be a fast no-op. */
function pyFilter(extraExcludes = []) {
  return (src) => {
    const rel = relative(data, src);
    const parts = rel.split(/[\\/]/).filter(Boolean);
    return !parts.some((p) => extraExcludes.includes(p));
  };
}

// ---------------------------------------------------------------------------
// 1. Sanity checks — fail fast before any copy

say(`repo    = ${repo}`);
say(`data    = ${data}`);
say(`out     = ${out}`);

for (const p of [
  join(repo, "scripts", "start-stack.mjs"),
  join(repo, "scripts", "lib", "stack-platform.mjs"),
  join(repo, "scripts", "lib", "stack-lockfile-mutex.mjs"),
  join(repo, "services", "api", "dist", "server.js"),
  join(repo, "services", "runner", "dist", "server.js"),
  join(repo, "services", "paper", "paper_worker.py"),
  join(repo, "apps", "desktop", "dist", "index.html"),
  join(repo, "skills"),
  join(repo, "extensions_config.json"),
  join(data, "scientific-envs", "bin", dialect.micromambaName),
  ...(includeSwarm ? [join(data, "jiuwenswarm", "src", ".venv", "pyvenv.cfg")] : []),
]) {
  if (!existsSync(p)) fail(`missing expected input: ${p}`);
}
for (const name of VENV_NAMES) {
  if (!existsSync(join(data, "envs", name, "pyvenv.cfg"))) {
    fail(`missing venv: ${join(data, "envs", name)}`);
  }
}

// Every bundled venv must share ONE interpreter: assemble replaces each
// launcher with the single bundled base interpreter (gateway's home) and
// first-run bootstrap points every pyvenv.cfg `home` at it. A venv
// provisioned on another minor (paper drifted to 3.11 once) ships
// wrong-ABI compiled extensions and dies off-machine (SRE module
// mismatch / DLL load failure). Gate on pyvenv.cfg version_info.
let PYTHON_MINOR;
{
  const venvPython = (venvDir) =>
    /^version_info\s*=\s*(\d+\.\d+)/m.exec(readFileSync(join(venvDir, "pyvenv.cfg"), "utf8"))?.[1];
  const bundled = [
    ...VENV_NAMES.map((name) => ({ label: `envs/${name}`, dir: join(data, "envs", name) })),
    ...(includeSwarm ? [{ label: "jiuwenswarm", dir: join(data, "jiuwenswarm", "src", ".venv") }] : []),
  ];
  const base = venvPython(join(data, "envs", "sd-services"));
  for (const { label, dir } of bundled) {
    const v = venvPython(dir);
    if (v !== base) {
      fail(
        `venv ${label} is Python ${v} but the bundled interpreter is ${base}. ` +
        `Re-provision it with 'uv sync --python ${base}' (or add a .python-version), then rebuild.`,
      );
    }
  }
  // The payload's Python minor ("12" for 3.12), from the same version_info
  // the gate above just verified consistent. Feeds every layout computation
  // downstream (site-packages paths, compileall targets) — never hardcoded,
  // so a Python bump is a venv re-provision, not a script edit.
  PYTHON_MINOR = base.split(".")[1];
}

say("sanity checks passed");

// ---------------------------------------------------------------------------
// 1b. Stale-dist gate. `pnpm deploy` ships each workspace package's
// compiled `dist/` as-is — it does NOT rebuild it. Editing TS and only
// typechecking (--noEmit) leaves dist/ stale and the payload silently
// carries old code (a real incident: fixes landed in src/ but were absent
// from the installer). Any first-party package whose
// src/ is newer than its dist/ fails the build, offender named.

const gateExclude = /\.test\.[cm]?tsx?$|\.fixture\./; // tests don't ship in dist
async function newestMtime(dir, exclude) {
  let newest = 0;
  const walk = async (d) => {
    let entries;
    try { entries = await readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile() && !(exclude && exclude.test(e.name))) {
        const m = (await stat(p)).mtimeMs;
        if (m > newest) newest = m;
      }
    }
  };
  await walk(dir);
  return newest;
}
{
  const stale = [];
  for (const group of ["services", "packages", "apps"]) {
    const groupDir = join(repo, group);
    if (!existsSync(groupDir)) continue;
    for (const entry of await readdir(groupDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const srcDir = join(groupDir, entry.name, "src");
      const distDir = join(groupDir, entry.name, "dist");
      if (!existsSync(srcDir) || !existsSync(distDir)) continue;
      const [srcNewest, distNewest] = await Promise.all([
        newestMtime(srcDir, gateExclude),
        newestMtime(distDir),
      ]);
      if (srcNewest > distNewest) stale.push(`${group}/${entry.name}`);
    }
  }
  if (stale.length) {
    fail(`stale dist/ — src newer than dist, pnpm deploy would ship old code: ${stale.join(", ")} `
      + `— rebuild first (e.g. npx tsc -p <package>/tsconfig.json)`);
  }
  say("stale-dist gate passed (services/packages/apps)");
}

// ---------------------------------------------------------------------------
// 1c. Venv / patch-set dependency preflight (issue #1218). `jiuwenswarm.mjs
// setup` provisions the jw venv with `uv sync` against the *patched* uv.lock,
// but a dependency-carrying swarm patch (0018, 0019, 0021, …) rewrites that
// lock without touching an existing venv. The end-of-run greenlet gate below
// does notice, yet only after the whole payload has been written (observed:
// 759 s). Comparing the two here — before `out` is recreated, so before a byte
// is written — turns that into a seconds-long refusal; the end gate stays as
// the second line of defence for a venv that changes mid-run.
if (includeSwarm) {
  const jwSrcDir = join(data, "jiuwenswarm", "src");
  const patchedLock = join(jwSrcDir, "uv.lock");
  const devVenvPython = join(jwSrcDir, ".venv", dialect.venvBin, dialect.venvPythonName);
  if (existsSync(patchedLock) && existsSync(devVenvPython)) {
    let installed;
    try {
      installed = parseDistributionSnapshot(execFileSync(devVenvPython,
        ["-c", DISTRIBUTION_SNAPSHOT_PROGRAM], {
          encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024,
        }));
    } catch (error) {
      fail(`jw venv preflight FAILED: cannot list the installed distributions in ${devVenvPython}: ${error.message}. `
        + "Re-run node scripts/jiuwenswarm.mjs setup (or bash scripts/jiuwenswarm.sh setup), then rebuild.");
    }
    const problem = venvPreflightProblem(readFileSync(patchedLock, "utf8"), installed);
    if (problem) fail(problem);
    say("jw venv matches the swarm patch set's uv.lock");
  } else {
    say("jw venv preflight skipped (no patched uv.lock or venv yet; setup provisions both)");
  }
}


// Fresh staging: a stale partial tree (e.g. an interrupted earlier run) must
// never leak into the payload.
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });

// ---------------------------------------------------------------------------
// 2. pnpm deploy — self-contained prod install of the api closure

const deployDir = join(shellRoot, "build", ".deploy-tmp");
await rm(deployDir, { recursive: true, force: true });
say(`deploying prod closure (pnpm deploy --legacy) into ${deployDir}`);
// corepack only ships as a .cmd shim on Windows, which a shell-less
// execFileSync cannot run (Node deliberately refuses to spawn .cmd files
// without a shell). The command stays a fixed string and the one
// interpolated value — deployDir, derived from this script's own location —
// is validated against shell metacharacters, so nothing user-controlled
// can ever reach the command line.
if (/[&^%"<>|]/.test(deployDir)) {
  fail(`deploy path contains shell metacharacters, refusing to build a command line from it: ${deployDir}`);
}
try {
  execFileSync(
    "corepack pnpm --filter=@sciencediscovery/api deploy --prod --legacy "
    + `"${deployDir}"`,
    { cwd: repo, shell: true, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 },
  );
} catch (error) {
  fail(`pnpm deploy failed: ${error.stderr?.toString() || error.message}`);
}
if (!existsSync(join(deployDir, "node_modules", ".pnpm"))) {
  fail("pnpm deploy produced no .pnpm store");
}

// ---------------------------------------------------------------------------
// 3. Flatten .pnpm into <out>/backend/node_modules

const backendOut = join(out, "backend");
const nmOut = join(backendOut, "node_modules");
// Where the payload carries the Windows AppContainer launcher; start-stack.mjs
// resolves the same relative path for the packaged Runner.
const sdboxPayload = join(backendOut, "native", "sdbox", "sdbox.exe");
const pnpmStore = join(deployDir, "node_modules", ".pnpm");

/** Is this filesystem entry a junction/symlink? */
const isLink = (p) => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } };

/** Enumerate real package dirs and junction edges inside a node_modules dir
 * (one level, expanding @scope/ dirs). Junctions report as neither directory
 * nor file in Dirent terms — the isLink check must come FIRST. */
async function scanNodeModules(dir, onReal, onEdge) {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (e.name.startsWith(".")) continue;
    const p = join(dir, e.name);
    if (isLink(p)) { onEdge(e.name, readlinkSync(p)); continue; }
    if (!e.isDirectory()) continue;
    if (e.name.startsWith("@")) {
      await scanNodeModules(p, (name, realDir) => onReal(`${e.name}/${name}`, realDir),
        (name, target) => onEdge(`${e.name}/${name}`, target));
    } else {
      onReal(e.name, p);
    }
  }
}

/** package name+version from a real package dir. */
function pkgIdentity(realDir) {
  try {
    const pkg = JSON.parse(readFileSync(join(realDir, "package.json"), "utf8"));
    return { name: pkg.name, version: String(pkg.version ?? "0.0.0") };
  } catch {
    return { name: "", version: "0.0.0" };
  }
}

/** Parse a .pnpm key dir name into the package it owns: e.g.
 * 'body-parser@2.3.0' → 'body-parser', '@sciencediscovery+provenance@file+...'
 * → '@sciencediscovery/provenance'. */
function ownNameFromKey(key) {
  const at = key.startsWith("@") ? key.indexOf("@", 1) : key.indexOf("@");
  if (at <= 0) return null;
  return key.slice(0, at).replace("+", "/");
}

// key dir (under .pnpm) → own package {name, version, realDir}
const ownByKey = new Map();
// key dir → deps the key's package resolves through its junctions:
// [{name, version}] — read straight off each junction target's package.json.
const depsByKey = new Map();
// name → Map(version → realDir)   (first real dir wins; same version = same content)
const realDirs = new Map();

for (const key of await readdir(pnpmStore, { withFileTypes: true })) {
  if (!key.isDirectory() || key.name === "node_modules" || key.name.startsWith(".")) continue;
  const keyDir = join(pnpmStore, key.name);
  const knm = join(keyDir, "node_modules");
  if (!existsSync(knm)) continue;
  const ownName = ownNameFromKey(key.name);
  const reals = [];
  const depLinks = [];
  await scanNodeModules(knm,
    (name, realDir) => reals.push({ name, realDir }),
    (_name, target) => depLinks.push(target));
  for (const { name, realDir } of reals) {
    const { version } = pkgIdentity(realDir);
    if (!realDirs.has(name)) realDirs.set(name, new Map());
    if (!realDirs.get(name).has(version)) realDirs.get(name).set(version, realDir);
    if (name === ownName) ownByKey.set(key.name, { name, version, realDir });
  }
  depsByKey.set(key.name, depLinks.map((target) => pkgIdentity(target)));
}

// version conflicts: name → Set(versions)
const conflicts = [...realDirs.entries()]
  .filter(([, versions]) => versions.size > 1)
  .map(([name]) => name);

// primary version per name: the one with the most consumers; ties → first seen.
const consumerCount = new Map(); // `${name}@${version}` → count
for (const deps of depsByKey.values()) {
  for (const dep of deps) {
    const id = `${dep.name}@${dep.version}`;
    consumerCount.set(id, (consumerCount.get(id) ?? 0) + 1);
  }
}
const primaryOf = new Map(); // name → version
for (const [name, versions] of realDirs) {
  let best = null; let bestCount = -1;
  for (const version of versions.keys()) {
    const count = consumerCount.get(`${name}@${version}`) ?? 0;
    if (count > bestCount) { best = version; bestCount = count; }
  }
  primaryOf.set(name, best);
}

// install locations: `${name}@${version}` → absolute dirs (flat roots)
const locations = new Map();
for (const [name, versions] of realDirs) {
  const primary = primaryOf.get(name);
  locations.set(`${name}@${primary}`, [join(nmOut, ...name.split("/"))]);
}
// Non-primary versions nest under each consumer's own install locations.
// Conflicts are rare and shallow; iterate to a fixed point.
for (let round = 0; round < 5; round += 1) {
  let changed = false;
  for (const [consumerKey, deps] of depsByKey) {
    const own = ownByKey.get(consumerKey);
    if (!own) continue;
    const consumerLocs = locations.get(`${own.name}@${own.version}`);
    if (!consumerLocs) continue;
    for (const dep of deps) {
      if (primaryOf.get(dep.name) === dep.version) continue; // flat root already
      const id = `${dep.name}@${dep.version}`;
      const nested = consumerLocs.map((l) => join(l, "node_modules", ...dep.name.split("/")));
      const existing = locations.get(id) ?? [];
      const merged = [...new Set([...existing, ...nested])];
      if (merged.length !== existing.length) { locations.set(id, merged); changed = true; }
    }
  }
  if (!changed) break;
}

if (conflicts.length > 0) {
  say(`multi-version packages (nested under consumers): ${conflicts.join(", ")}`);
}

/** Copy a real package dir into a destination, dropping its internal
 * node_modules (flat layout) and any leftover links. */
const copyFlat = (realDir, dest) => cp(realDir, dest, {
  recursive: true,
  force: true,
  filter: (src) => {
    const rel = relative(realDir, src);
    if (!rel) return true;
    if (rel.split(/[\\/]/).includes("node_modules")) return false;
    return !isLink(src);
  },
});

say(`flattening ${[...realDirs.keys()].length} packages into backend/node_modules`);
let copied = 0;
for (const [name, versions] of realDirs) {
  for (const [version, realDir] of versions) {
    const dests = locations.get(`${name}@${version}`) ?? [];
    for (const dest of dests) {
      await mkdir(dirname(dest), { recursive: true });
      await copyFlat(realDir, dest);
      copied += 1;
    }
  }
}
say(`flattened ${copied} package copies`);

// Verify: every direct dep of the deployed api resolves in the flat root.
let missing = 0;
await scanNodeModules(join(deployDir, "node_modules"),
  (name) => {
    if (!existsSync(join(nmOut, ...name.split("/")))) {
      say(`MISSING direct dep in flat root: ${name}`);
      missing += 1;
    }
  },
  () => {},
);
if (missing > 0) fail(`${missing} direct deps missing after flatten`);

// ---------------------------------------------------------------------------
// 4. Backend static tree

const copySet = [
  { src: join(repo, "scripts", "start-stack.mjs"), dest: join(backendOut, "scripts", "start-stack.mjs") },
  ...(includeSwarm ? [
    { src: join(repo, "scripts", "jiuwenswarm.mjs"), dest: join(backendOut, "scripts", "jiuwenswarm.mjs") },
    { src: join(repo, "scripts", "swarm-patches.py"), dest: join(backendOut, "scripts", "swarm-patches.py") },
    // jiuwenswarm.mjs runs `swarm-patches.py apply/verify <src> <tag>` on every
    // cold start; the patch set lives in jiuwen_swarm/patches/<tag> relative to
    // the backend root — shipping the script without it kills the stack
    // (field bugfix: coworker first-run timeouts traced back to this).
    { src: join(repo, "jiuwen_swarm", "patches"), dest: join(backendOut, "jiuwen_swarm", "patches") },
    // The API statically imports the shared frontmatter helper, so the
    // jiuwenswarm payload must carry it even without the Hyperbot profile.
    { src: join(repo, "config", "hyperbot", "skill-frontmatter.mjs"), dest: join(backendOut, "config", "hyperbot", "skill-frontmatter.mjs") },
  ] : [
    { src: join(repo, "config", "hyperbot"), dest: join(backendOut, "config", "hyperbot") },
  ]),
  ...(includeHyperbot ? ["hyperbot-desktop.mjs", "hyperbot-identity.mjs"].map((name) => ({
    src: join(repo, "scripts", "lib", name), dest: join(backendOut, "scripts", "lib", name),
  })) : []),
  { src: join(repo, "scripts", "lib", "stack-platform.mjs"), dest: join(backendOut, "scripts", "lib", "stack-platform.mjs") },
  // start-stack imports the stale-lock mutex helpers at module load; omitting
  // it kills the packaged stack with ERR_MODULE_NOT_FOUND (same class as #2173).
  { src: join(repo, "scripts", "lib", "stack-lockfile-mutex.mjs"), dest: join(backendOut, "scripts", "lib", "stack-lockfile-mutex.mjs") },
  // start-stack reads the Hyperbot connection file the product writes; a
  // payload without this module cannot start at all (#2173).
  { src: join(repo, "scripts", "lib", "hyperbot-connection.mjs"), dest: join(backendOut, "scripts", "lib", "hyperbot-connection.mjs") },
  { src: join(repo, "services", "api", "dist"), dest: join(backendOut, "services", "api", "dist") },
  { src: join(repo, "services", "api", "package.json"), dest: join(backendOut, "services", "api", "package.json") },
  { src: join(repo, "services", "runner", "dist"), dest: join(backendOut, "services", "runner", "dist") },
  { src: join(repo, "services", "runner", "package.json"), dest: join(backendOut, "services", "runner", "package.json") },
  { src: join(repo, "services", "runner", "workloads"), dest: join(backendOut, "services", "runner", "workloads") },
  // SEA copySet entry REMOVED (upstream fc9e0b71): the push moved to the
  // conditional block below the array — see the runnerSeaDir gate there.
  // Field report kept ("missing its Linux arm64 Runner SEA artifact"):
  // executor's loadRunnerExecutable resolves the @sciencediscovery/runner
  // package ENTRY and reads sea/linux-<arch>/ from that dirname — the
  // node_modules layout the conditional block stages, matching what
  // remote-host deployment resolves; the duplicate under services/runner/dist
  // is dropped after the copy (rm below).
  { src: join(repo, "services", "paper", "paper_worker.py"), dest: join(backendOut, "services", "paper", "paper_worker.py") },
  { src: join(repo, "services", "paper", "pyproject.toml"), dest: join(backendOut, "services", "paper", "pyproject.toml") },
  // SIZEOPT W2: five per-service uv.lock files became one workspace lock at
  // the repo root — ship that (paper's old per-service lock is gone).
  { src: join(repo, "uv.lock"), dest: join(backendOut, "uv.lock") },
  { src: join(repo, "pyproject.toml"), dest: join(backendOut, "pyproject.toml") },
  { src: join(repo, "apps", "desktop", "dist"), dest: join(backendOut, "apps", "desktop", "dist") },
  { src: join(repo, "skills"), dest: join(backendOut, "skills") },
  { src: join(repo, "extensions_config.json"), dest: join(backendOut, "extensions_config.json") },
  // Field report (the built-in UniProt source was unavailable): uniprot_mcp.py reads
  // external URLs at IMPORT time from cwd()/config/external-urls.json (or
  // SCIENCE_AGENT_EXTERNAL_URLS_PATH) — neither existed in the packaged
  // backend (only the node_modules copy the Node api imports), so the stdio
  // subprocess died before the MCP handshake and the source showed
  // "unavailable". Ship the repo's authoritative config to backend/config/.
  { src: join(repo, "config", "external-urls.json"), dest: join(backendOut, "config", "external-urls.json") },
];
// Linux Runner SEA files are generated by the Linux-only `pnpm runner:binary`
// step. The Windows desktop shell runs its local Runner through Node, but the
// same payload also supports remote Linux Runner deployment. Installer builds
// pass --expect-runner-sea so a missing cross-platform asset fails before the
// installer is produced; an unflagged assemble remains available for a local
// shell-only staging build.
// macOS adaptation (problems W15): SEA binaries are Linux-built
// (build-binary.mjs resolveSeaRuntimePlan throws off-Linux) and only serve
// remote-host SSH execution, which the mac v1 scope excludes (上级设计文档:
// 远程执行 Provider C 不进 v1). A darwin payload NEVER stages them and is
// never gated by --expect-runner-sea: the flag targets win32 installer builds;
// a darwin assemble that passes it is a build-script bug worth failing on.
if (dialect.family === "darwin") {
  if (expectRunnerSea) {
    fail("--expect-runner-sea was passed for a darwin payload: desktop darwin never ships the Linux remote-Runner binaries (remote execution is out of mac v1 scope) — check the build script's platform gating");
  }
  say("darwin payload: Linux Runner SEA assets skipped by design (remote execution out of mac v1 scope)");
} else if (existsSync(runnerSeaDir)) {
  copySet.push({ src: runnerSeaDir, dest: join(backendOut, "node_modules", "@sciencediscovery", "runner", "dist", "sea") });
} else {
  if (expectRunnerSea) {
    fail("Linux Runner SEA assets are required for this package but services/runner/dist/sea is absent; run pnpm runner:binary first");
  }
  say("Linux Runner SEA assets not present; Windows package will use its local Node Runner");
}
// Windows AppContainer launcher (issue #1690): the win32 installer carries
// sdbox.exe so the packaged Runner can offer sandboxed execution. The binary
// is a build output (gitignored), produced by `node scripts/build-sdbox.mjs`
// before assemble. --expect-sdbox turns an absent binary into a failure
// before the installer is produced (the packaging script passes it); an
// unflagged assemble only stages it when present, so a local staging build
// without a C compiler still works. A darwin payload never carries it.
let sdboxSha256;
if (dialect.family === "darwin") {
  if (expectSdbox) {
    fail("--expect-sdbox was passed for a darwin payload: sdbox.exe is the Windows AppContainer launcher and is never staged for darwin — check the build script's platform gating");
  }
  say("darwin payload: sdbox.exe skipped by design (Windows AppContainer launcher)");
} else if (existsSync(sdboxSource)) {
  await mkdir(dirname(sdboxPayload), { recursive: true });
  await copyFile(sdboxSource, sdboxPayload);
  // Record the build-time SHA256 of the binary this installer ships (issue
  // #2884 acceptance #2, review F12): the shipped sdbox.exe must be tie-able
  // to the build that produced it, so the manifest carries its hash next to
  // micromambaSha256. A later audit compares this against the installer's
  // payload. Hash the staged copy, not the source, so the recorded value is
  // exactly what the payload contains.
  sdboxSha256 = createHash("sha256").update(await readFile(sdboxPayload)).digest("hex");
  say(`staged Windows AppContainer launcher at ${relative(out, sdboxPayload)} (sha256 ${sdboxSha256})`);
} else if (expectSdbox) {
  fail(`sdbox.exe is required for this package but ${relative(repo, sdboxSource)} is absent; run node scripts/build-sdbox.mjs first (it needs a C compiler such as zig)`);
} else {
  say("sdbox.exe not present; Windows package will ship without the AppContainer launcher (build it with node scripts/build-sdbox.mjs)");
}
// The four Python sidecar services: their venvs' editable .pth files point at
// <backend>/services/<name>/src, so the source trees must ride along.
const svcFilter = (src) => {
  const parts = relative(repo, src).split(/[\\/]/).filter(Boolean);
  if (parts.some((p) => p === "tests" || p === ".venv" || p === ".pytest_cache"
    || p === "node_modules" || p === "__pycache__" || p === "tools")) return false;
  if (src.endsWith(".pyc")) return false;
  const top = parts[parts.length - 1];
  return !["README.md", ".gitignore", "pyrightconfig.json"].includes(top);
};
for (const name of sidecars) {
  await mkdir(join(backendOut, "services", name), { recursive: true });
  await cp(join(repo, "services", name), join(backendOut, "services", name), {
    recursive: true,
    force: true,
    filter: svcFilter,
  });
}
say("copying backend static tree (scripts/api/runner/paper/sidecars/desktop/skills)");
for (const { src, dest } of copySet) {
  await mkdir(dirname(dest), { recursive: true });
  await cp(src, dest, { recursive: true, force: true });
}
// Model catalog snapshot (same contract as binary-release/build-payload.sh).
// Without this file a packaged desktop start logs model_catalog_unavailable and
// Hyperbot falls back to contextWindow=131072 (nativeWindowTokens≈114688), which
// is far below DeepSeek Flash's real ~1M window and ends literature runs with
// agent_context_unfit. Prefer a live download; fall back to the checked-in
// fixture envelope so offline local assembles still ship a usable catalog.
{
  const catalogDest = join(backendOut, "resources", "model-catalog", "models-dev.json");
  const catalogFixture = join(repo, "test", "fixtures", "model-catalog.json");
  const catalogSource = process.env.SCIENCE_AGENT_MODEL_CATALOG_SOURCE?.trim();
  await mkdir(dirname(catalogDest), { recursive: true });
  let staged = false;
  try {
    const args = [join(repo, "scripts", "fetch-model-catalog.mjs"), "--output", catalogDest];
    if (catalogSource) args.push("--source", catalogSource);
    say("Downloading the model catalog snapshot...");
    execFileSync(process.execPath, args, { cwd: repo, stdio: "inherit" });
    staged = existsSync(catalogDest) && lstatSync(catalogDest).isFile() && lstatSync(catalogDest).size > 0;
  } catch (error) {
    say(`model catalog download failed (${error instanceof Error ? error.message : String(error)})`);
  }
  if (!staged) {
    if (!existsSync(catalogFixture)) {
      fail("The model catalog snapshot is missing from the payload and no fixture is available");
    }
    say("Shipping the checked-in model catalog fixture envelope instead");
    await copyFile(catalogFixture, catalogDest);
    staged = existsSync(catalogDest) && lstatSync(catalogDest).isFile() && lstatSync(catalogDest).size > 0;
  }
  if (!staged) fail("The model catalog snapshot is missing from the payload");
  say(`model catalog staged at ${relative(out, catalogDest)}`);
}

// [W27] The desktop SPA's HUAWEI sign-in URL is baked at build time from
// VITE_ACCOUNTS_API (apps/desktop/.env.production is the production default).
// A bundle built with NO value anywhere compiles buildEnv() to "" — "same
// origin" — and the sign-in button then navigates to a path the local API's
// static fallback answers with index.html: a reload loop that looks like a
// crash (2026-11-27, 78 navigations observed on one install).
// The compiled buildEnv object
// literal carries the URL verbatim, so its absence in the bundle is the
// defect itself. Dev/e2e bundles (mode=development) never reach this copy.
{
  const distDir = join(backendOut, "apps", "desktop", "dist", "assets");
  let baked = false;
  if (existsSync(distDir)) {
    for (const f of await readdir(distDir)) {
      if (!f.endsWith(".js")) continue;
      const text = await readFile(join(distDir, f), "utf8");
      if (text.includes("https://sciencediscovery.openjiuwen.com/accounts")) { baked = true; break; }
    }
  }
  if (!baked) {
    fail(
      "[W27] Desktop bundle does not carry the accounts origin. "
      + "The HUAWEI sign-in URL is compiled from VITE_ACCOUNTS_API; with no "
      + "value the button navigates to a same-origin path the SPA fallback "
      + "swallows (reload loop, see problems/W27). Build the bundle with the "
      + "env set (apps/desktop/.env.production is the default) — pnpm --filter "
      + "@sciencediscovery/desktop build.",
    );
  }
  say("apps/desktop: accounts origin baked into the bundle (W27 guard)");
}
// If a prepared SEA directory was staged under services/runner/dist, remove
// that duplicate after copying it to the node_modules layout above.
await rm(join(backendOut, "services", "runner", "dist", "sea"), { recursive: true, force: true });

// SIZEOPT 1B-2: drop the @openai/codex vendored native toolchain (~437 MB).
// The SDK resolves these binaries lazily at Codex construction time
// (dist/index.js:448-460), so api startup is unaffected; only a codex
// specialist run errors at use time. The JS SDK itself stays.
//
// Enumerated instead of one hardcoded path: which of the three reachable
// shapes the platform package lands in depends on the primary-version pick
// below (assemble-backend.mjs:307-323), so pinning one shape would make the
// 437 MB win depend on readdir order. See payload-slim.mjs for the shapes.
for (const vendorDir of codexVendorDirs(nmOut)) {
  await rm(vendorDir, { recursive: true, force: true });
  say(`swept codex vendor toolchain: ${relative(backendOut, vendorDir)}`);
}
// Verify the sweep by CONTENT, not by re-running its own enumeration. If
// codexPackageDirs' name rule stops matching, the loop above deletes nothing and
// a check built on the same rule would also find nothing — both green, 437 MB
// shipped. This is review finding F12 applied to the node_modules half, which
// probe-payload-runtime.py cannot see at all (it runs the Python venv only).
// The marker file `codex-package.json` is unique to a vendored toolchain here:
// measured once in the pnpm store and zero times under @openai/codex-sdk.
{
  const leftovers = leftoverCodexVendorDirs(nmOut);
  if (leftovers.length > 0) {
    fail(
      "codex vendor sweep left native toolchains in the payload:\n"
      + leftovers.map((d) => `  ${relative(backendOut, d)}`).join("\n")
      + "\nThese carry a vendored codex-package.json, so they are the ~437 MB "
      + "toolchain the sweep exists to remove. The usual cause is that "
      + "codexPackageDirs' name filter no longer matches how the flattener laid "
      + "the package out (see payload-slim.mjs for the four shapes) — fix the "
      + "enumeration, do not widen this marker check.",
    );
  }
  say("codex vendor sweep verified: no vendored toolchain left (content marker)");
}

// ---------------------------------------------------------------------------
// 5. JiuwenSwarm src tree (backend/jw — shortened payload layout)
//
// SIZEOPT W6 / design D11: the payload JW tree used to live at
//   backend/.sciencediscovery-data/jiuwenswarm/src
// which pushed the deepest relative path (a venv .pyc) to maxRel=228, leaving
// ZERO MAX_PATH headroom under the default per-user install root (problems W6).
// (The installed-tree walk reported 224, but that walk is self-blinded: the
// deepest .pyc sits at an absolute path > 259, so NSIS silently skips it and
// the tree never carries the file that would reveal the true budget — see
// problems W15. maxRel must be read from the A5 build-time measurement below.)
// The layout is now the short backend/jw (saves 36 chars → maxRel=192, A5
// measured), giving the default root room for any Windows username (≤20 chars).
// Only the OUTPUT
// layout changes; the INPUT dev data dir (data/jiuwenswarm/src) is untouched.
// JIUWENSWARM_SRC (bootstrap packagedPaths.jwSrc) follows, and jiuwenswarm.mjs
// follows that env var — the editable finder uses parents[3] relative to
// site-packages, so it is layout-name agnostic (assemble-backend §5b).
const jwPayload = join(backendOut, "jw");
const jwSrcOut = jwPayload;
const jwSrcIn = join(data, "jiuwenswarm", "src");

async function rmIfPresent(p) {
  // Best-effort stays best-effort (fresh trees legitimately lack the junk),
  // but a swallowed delete is no longer SILENT: the W16 rebuild shipped
  // kubernetes/onnxruntime because the sandbox shim rejected the big rmtree
  // and only the payload probe caught it. Named in the log, the same failure
  // is a one-glance diagnosis.
  try { await rm(p, { recursive: true, force: true }); say(`swept stale payload: ${relative(jwSrcOut, p)}`); }
  catch (e) { say(`warning: sweep rm FAILED (left in payload): ${relative(jwSrcOut, p)} — ${e instanceof Error ? e.message : String(e)}`); }
}
async function sweepPycache(dir) {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (e.name === "__pycache__") { await rmIfPresent(join(dir, e.name)); continue; }
    if (e.isDirectory()) await sweepPycache(join(dir, e.name));
  }
}

if (includeSwarm) {
  // The filter-rule lessons live with the rules themselves:
  // scripts/lib/jw-src-filter.mjs (unit-tested in test/jw-src-filter.test.ts).
  // Field incident: frontend/node_modules (329.5 MB) shipped — the filter now
  // excludes node_modules at any depth.
  const jwSrcFilter = makeJwSrcFilter(jwSrcIn);

  say(`copying JiuwenSwarm src (minus top-level .git/docs) into backend tree`);
  await mkdir(jwSrcOut, { recursive: true });
  await cp(jwSrcIn, jwSrcOut, {
    recursive: true,
    force: true,
    filter: jwSrcFilter,
  });

  // Lesson: fs.cp --force OVERLAYS the target — files that an older
  // build copied before a filter rule existed (or that the filter now excludes)
  // stay behind forever and keep shipping in every installer. Sweep the known
  // dead weight out of the target tree after the copy so the payload reflects
  // the filter, not the history of this build directory.
  for (const junk of ["htmlcov", "coverage.xml", ".coverage", ".pytest_cache"]) {
    await rmIfPresent(join(jwSrcOut, junk));
  }
  await sweepPycache(join(jwSrcOut, "tests"));

  // Sweep-backstop for node_modules: the filter rule alone only
  // protects fresh copies — anything already sitting in the output tree from a
  // build that predated the rule must go too. .venv is skipped (a Python venv
  // never contains node_modules; skipping keeps the sweep off the 1.2 GB tree).
  async function sweepNodeModules(dir) {
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name === ".venv") continue;
      if (e.name === "node_modules" && e.isDirectory()) {
        await rmIfPresent(join(dir, e.name));
        continue;
      }
      if (e.isDirectory()) await sweepNodeModules(join(dir, e.name));
    }
  }
  await sweepNodeModules(jwSrcOut);

  // SIZEOPT 1B-1: sweep audit-proven dead weight out of the bundled venv.
  // Fresh trees should not contain any of these (setup syncs slim, JW patch
  // 0018 drops playwright/uv from pyproject) — this is the backstop for stale
  // data dirs, same philosophy as the sweeps above. Best-effort by design.
  {
    const sp = join(jwSrcOut, ".venv", ...dialect.sitePackages(PYTHON_MINOR).split("/"));
    let sweptAny = false;
    try {
      for (const e of await readdir(sp, { withFileTypes: true })) {
        const rule = matchJwVenvSweep(e.name);
        if (!rule) continue;
        await rmIfPresent(join(sp, e.name));
        say(`swept dead weight: ${e.name} (${rule.why})`);
        sweptAny = true;
      }
      for (const nested of JW_VENV_SWEEP_NESTED) {
        const p = join(sp, ...nested.split("/"));
        if (existsSync(p)) { await rmIfPresent(p); say(`swept dead weight: ${nested} (google_adk namespace subtree)`); sweptAny = true; }
      }
    } catch (e) { say(`warning: dead-weight sweep could not list site-packages — ${e instanceof Error ? e.message : String(e)}`); }
    const scriptsDir = join(jwSrcOut, ".venv", dialect.venvBin);
    try {
      for (const e of await readdir(scriptsDir, { withFileTypes: true })) {
        if (!e.isFile() || !isDeadVenvScript(e.name)) continue;
        await rmIfPresent(join(scriptsDir, e.name));
        say(`swept dead venv script: ${e.name}`);
        sweptAny = true;
      }
    } catch { /* no Scripts dir (POSIX venv) — nothing to sweep */ }
    if (!sweptAny) say("dead-weight sweep: nothing to remove (tree was already slim)");
  }

  // Rewrite the setuptools editable finder so package paths resolve relative to
  // [D3 P3-4 RETIREMENT MARKER — venv-rail step] The frozen exe has no
  // editable installs (its imports resolve from the PYZ); this whole
  // rewrite retires with the jw venv staging. Keep until the P4 window
  // closes — it is load-bearing for the venv rail the rollback uses.
  // wherever the payload got installed (site-packages → .venv → src).
  const finderGlob = /^(?:__editable___.*_finder\.py)$/;
  const sitePackages = join(jwSrcOut, ".venv", ...dialect.sitePackages(PYTHON_MINOR).split("/"));
  // parents[N] must land exactly on the jw src root: N is derived from the
  // site-packages depth of THIS dialect's venv layout (win32 Lib\site-packages
  // = depth 2 → parents[3]; darwin lib/python3.<minor>/site-packages = depth 3
  // → parents[4]), so a future layout change moves the anchor by editing the
  // dialect table, not this rewrite.
  const anchorLevel = finderAnchorLevel(sitePackagesDepth(dialect, PYTHON_MINOR));
  for (const e of await readdir(sitePackages, { withFileTypes: true })) {
    if (!e.isFile() || !finderGlob.test(e.name)) continue;
    const file = join(sitePackages, e.name);
    const text = await readFile(file, "utf8");
    const mappingLine = /^MAPPING: dict\[str, str\] = \{.*\}$/m.exec(text);
    if (!mappingLine) { say(`warning: no MAPPING line in ${e.name}; left as-is`); continue; }
    const entries = [...mappingLine[0].matchAll(/'([^']+)':\s*'([^']+)'/g)];
    if (entries.length === 0) { say(`warning: empty MAPPING in ${e.name}; left as-is`); continue; }
    const rewritten = entries.map(([, pkg, abs]) => {
      const rel = relative(jwSrcIn, abs);
      // Field incident (stale editable venv): a venv carried over from a moved
      // checkout still mapped into the old absolute path; relative() happily
      // produced a ".." hop chain that resolved nowhere on the installed
      // machine, and the payload shipped with every jw import dead. Anything
      // not strictly inside the jw src tree is a broken payload.
      if (rel === "" || rel.startsWith("..") || /^[a-zA-Z]:[\\/]/.test(rel)) {
        fail(`editable mapping for ${pkg} does not live under the jw src tree (mapped to ${abs}); the bundled venv's editable install is stale — reinstall it from this tree before assembling`);
      }
      const tail = rel.split(/[\\/]+/).filter(Boolean);
      return `'${pkg}': str(_SRC.joinpath(${tail.map((t) => `'${t}'`).join(", ")}))`;
    }).join(", ");
    const lines = text.split("\n");
    const idx = lines.findIndex((l) => /^MAPPING: dict\[str, str\] = /.test(l));
    lines.splice(idx, 1, `_SRC = Path(__file__).resolve().parents[${anchorLevel}]`, `MAPPING: dict[str, str] = {${rewritten}}`);
    await writeFile(file, lines.join("\n"), "utf8");
    say(`rewrote editable finder ${e.name} (paths now resolve relative to the payload)`);
  }
}

if (includeSwarm) {
  // ---------------------------------------------------------------------------
  // 5.5 JiuwenSwarm frozen onedir (D3 P1-5)
  //
  // Build the frozen sd-jw exe from the STAGED jw src tree's venv and place it
  // at backend/jw/frozen/sd-jw/ — the layout jiuwenswarm.mjs's frozenJwExe()
  // resolves (P1-3). The venv+src staging above STAYS for the dual-rail
  // verification window (SD_JW_FREEZE=0); retirement of that staging is P3-3
  // once P4's window closes.
  //
  // Build contract: PyInstaller runs from the staged tree's OWN venv python
  // (the spec asserts this — collect_* must resolve against exactly the venv
  // the payload ships). CODEBUDDY_SAFE_DELETE_ENABLED=0: PyInstaller's build
  // cleanup triggers the sandbox safe-delete shim at bulk thresholds (lesson
  // L8), killing otherwise-successful builds.
  // ---------------------------------------------------------------------------
  const sdFreezeSpec = join(repo, "application", "scripts", "freeze", "sd-jw.spec");
  if (!existsSync(sdFreezeSpec)) {
    fail(`D3 freeze spec missing: ${relative(out, sdFreezeSpec)}`);
  }
  {
    const frozenOut = join(jwPayload, "frozen", "sd-jw");
    const stagedVenvPython = join(jwPayload, ".venv", dialect.venvBin, dialect.venvPythonName);
    if (!existsSync(stagedVenvPython)) {
      fail(`staged jw venv python missing (freeze build source): ${relative(out, stagedVenvPython)}`);
    }
    say("building frozen sd-jw onedir (PyInstaller, ~6 min)");
    try {
      // payloadCompileEnv (the compileAll env filter, defined later at §7)
      // is not yet in scope here; build a minimal env instead — the freeze
      // build child needs PATH and the shim-disable, nothing else exported.
      // SD_FREEZE_VENV: the spec's venv guard + project_root follow the
      // STAGED tree when this is set (see sd-jw.spec's staged-mode block).
      const stagedVenvBin = join(jwPayload, ".venv", dialect.venvBin);
      const freezeEnv = { ...process.env, CODEBUDDY_SAFE_DELETE_ENABLED: "0", SD_FREEZE_VENV: stagedVenvBin };
      execFileSync(stagedVenvPython, ["-m", "PyInstaller", "--distpath", frozenOut, "--workpath", join(out, "..", "freeze-work"), sdFreezeSpec, "--noconfirm"], {
        env: freezeEnv, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024,
      });
    } catch (error) {
      fail(`frozen sd-jw build FAILED:\n${failureDetail(error)}`);
    }
    const frozenExe = join(frozenOut, "sd-jw", frozenExeFor("sd-jw"));
    if (!existsSync(frozenExe)) {
      fail(`frozen build produced no exe: ${relative(out, frozenExe)}`);
    }
    say(`frozen sd-jw OK: ${relative(out, frozenExe)}`);
  }

}

// ---------------------------------------------------------------------------
// 6. envs-template — the 5 venvs, editable .pth paths → placeholder

say("copying venv template (envs-template)");
for (const name of VENV_NAMES) {
  await cp(join(data, "envs", name), join(out, "envs-template", name), {
    recursive: true,
    force: true,
    filter: pyFilter(),
  });
  const site = join(out, "envs-template", name, ...dialect.sitePackages(PYTHON_MINOR).split("/"));
  if (!existsSync(site)) {
    // The prune and the freeze-list guard both live here; skipping them would
    // defer the failure to PyInstaller with the opaque message this change is
    // meant to remove.
    fail(`staged site-packages missing for ${name} (freeze package list cannot be checked): ${relative(out, site)}`);
  }
  // [#2209] Manifest-driven prune: remove the editable marker and dist
  // metadata of every manifest package this backend does not ship (hyperbot
  // excludes sciencediscovery-adapter; jiuwenswarm removes nothing). The
  // old branch hardcoded the adapter and left sd-services.spec demanding its
  // metadata, so dist died with PackageNotFoundError: sciencediscovery-adapter.
  const prune = prunePlanForBackend(servicesManifest, agentBackend, await readdir(site));
  for (const { entry } of prune) {
    await rm(join(site, entry), { recursive: true, force: true });
  }
  if (prune.length > 0) {
    say(`pruned ${prune.length} excluded service package entr${prune.length === 1 ? "y" : "ies"} from ${name}: ${prune.map((item) => item.entry).join(", ")}`);
  }
  // Fail here, with the package names, instead of inside PyInstaller: the
  // freeze list and the staged venv must describe the same package set.
  const mismatch = freezeServicesPackagesMismatch(servicesManifest, agentBackend, await readdir(site));
  if (mismatch) fail(mismatch.message);
  // _editable_impl_*.pth contains an absolute path into the dev repo; swap the
  // repo prefix for the placeholder the shell resolves at first run. The
  // separator inside the rewritten body follows the TARGET platform's
  // dialect (Windows .pth paths carry "\", POSIX ones "/") — the runtime
  // rewrite in bootstrap.ts substitutes only the placeholder, so the rest of
  // the string must already be correct for the platform that will read it.
  const sp = join(out, "envs-template", name, ...dialect.sitePackages(PYTHON_MINOR).split("/"));
  if (!existsSync(sp)) continue;
  for (const e of await readdir(sp, { withFileTypes: true })) {
    if (!e.isFile() || !/^_editable_impl_.*\.pth$/.test(e.name)) continue;
    const file = join(sp, e.name);
    const text = (await readFile(file, "utf8")).trim();
    // Field incident (stale editable venv): the envs came from a data dir
    // carried over after a repo migration; their .pth files still pointed at
    // the old checkout path. This branch only warned and shipped anyway, and
    // every Python sidecar died with ModuleNotFoundError on the installed
    // machine while the build machine looked healthy. A mispointed editable
    // is always a broken payload — fail the build instead of shipping it.
    // A directory boundary must follow the repo prefix: `repo` is also a
    // prefix of `repo-something-else`, and that sibling path would silently
    // slice into a wrong tail (e.g. `-something-else\...`) instead of failing.
    if (!text.startsWith(repo) || !/^[\\/]/.test(text.slice(repo.length))) {
      fail(`${name}/${e.name} points outside the repo (${text}) — the venv's editable install is stale; reinstall the editable packages from this repo before assembling`);
    }
    const tail = text.slice(repo.length).replace(/^[\\/]+/, "").replace(/\//g, dialect.pthSeparator);
    await writeFile(file, `${BACKEND_PLACEHOLDER}${dialect.pthSeparator}${tail}\n`, "utf8");
    say(`placeholdered ${name}/${e.name}`);
  }
}

// ---------------------------------------------------------------------------
// 5.5b sd-services frozen onedir (D3 P2-2/P2-5)
//
// ORDER: this block MUST run after §6 (envs-template staging) — it builds
// from the STAGED sd-services venv, which §6 is what copies into place.
// (First full-assemble run failed here with "staged venv python missing"
// because 5.5b sat before §6; keep the numbering but not the position.)
//
// Same contract as 5.5 but for the shared services venv: build the
// sd-services exe from the STAGED envs-template venv and place it at
// backend/envs-template/frozen/sd-services/ — the layout resolveMcpPython
// (node-client.ts) and config.ts (paperFrozenCommand) probe on the target
// machine. start-stack.mjs's FROZEN_SERVICES_EXE resolves the same path.
// The venv staging stays (dual rail); retirement is P3-3.
// ---------------------------------------------------------------------------
{
  const sdServicesSpec = join(repo, "application", "scripts", "freeze", "sd-services.spec");
  if (!existsSync(sdServicesSpec)) {
    fail(`D3 services freeze spec missing: ${relative(out, sdServicesSpec)}`);
  }
  const frozenOut = join(out, "envs-template", "frozen", "sd-services");
  const stagedVenvDir = join(out, "envs-template", "sd-services");
  const stagedVenvPython = join(stagedVenvDir, dialect.venvBin, dialect.venvPythonName);
  if (!existsSync(stagedVenvPython)) {
    fail(`staged sd-services venv python missing (freeze build source): ${relative(out, stagedVenvPython)}`);
  }
  say("building frozen sd-services onedir (PyInstaller, ~3 min)");
  try {
    const stagedVenvBin2 = join(stagedVenvDir, dialect.venvBin);
    const freezeEnv = {
      ...process.env,
      CODEBUDDY_SAFE_DELETE_ENABLED: "0",
      SD_FREEZE_VENV: stagedVenvBin2,
      // [#2209] The spec reads the SAME manifest and must freeze exactly the
      // packages assemble left in the staged venv.
      SD_FREEZE_SERVICES_MANIFEST: servicesManifestPath,
      SD_FREEZE_SERVICES_PACKAGES: JSON.stringify(servicesModules),
    };
    execFileSync(stagedVenvPython, ["-m", "PyInstaller", "--distpath", frozenOut, "--workpath", join(out, "..", "freeze-work"), sdServicesSpec, "--noconfirm"], {
      env: freezeEnv, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024,
    });
  } catch (error) {
    fail(`frozen sd-services build FAILED:\n${failureDetail(error)}`);
  }
  const frozenServicesExe = join(frozenOut, "sd-services", frozenExeFor("sd-services"));
  if (!existsSync(frozenServicesExe)) {
    fail(`frozen services build produced no exe: ${relative(out, frozenServicesExe)}`);
  }
  say(`frozen sd-services OK: ${relative(out, frozenServicesExe)}`);
  // [D3 P3-4, W13 — hollow-exe post-mortem probe] The 5.5b build once
  // produced an exe whose PYZ contained ZERO sciencediscovery_adapter and
  // ZERO sciencediscovery_memory_graph modules (collect_submodules silently
  // emptied by the placeholdered staged venv; only the dispatcher's static
  // imports survived) — every installed machine then died at the adapter,
  // the UI's front door. A file-counting manifest cannot see a missing
  // MODULE, so grep the freeze workdir's PYZ archive TOC (the exact list of
  // what went into the exe) and require every first-party package to be
  // present with real submodule depth. This is the probe that would have
  // caught W13 at build time, and it needs zero cooperation from the
  // packages (no __main__ entry points, no probe flags).
  {
    const pyzToc = join(out, "..", "freeze-work", "sd-services", "PYZ-00.toc");
    if (!existsSync(pyzToc)) {
      fail(`frozen exe module probe FAILED: PYZ TOC not found at ${pyzToc}`);
    }
    const tocText = readFileSync(pyzToc, "utf8");
    // Same resolved list the spec froze (#2209): hyperbot probes three
    // packages, jiuwenswarm four — never a second hand-written package list.
    for (const pkg of servicesModules) {
      // Count "…'pkg.sub…'" archive entries; the entry form is
      // ('pkg.module', 'path.pyc', 'PYZ-00.pyz', ...). The bare package
      // root counts as 1, so a healthy sweep is always >= 1; W13's hollow
      // builds scored exactly 0 for adapter/memory_graph.
      const re = new RegExp(`'${pkg}(?:\.[A-Za-z0-9_]+)?'`, "g");
      const hits = tocText.match(re)?.length ?? 0;
      if (hits < 2) {
        fail(`frozen exe module probe FAILED: ${pkg} has ${hits} module(s) in the PYZ (hollow exe — W13 regression). Refusing to ship.`);
      }
      say(`frozen exe module probe OK: ${pkg} (${hits} modules)`);
    }
  }
}

// ---------------------------------------------------------------------------
// 5.5c frozen-payload integrity manifest (D3 P3-1)
//
// ORDER: MUST run after BOTH 5.5 (jw freeze) and 5.5b (services freeze) —
// it snapshots the two frozen onedirs. Sat before 5.5b until the first
// full-chain run caught a services manifest with 0 entries.
//
// Snapshot every file of both frozen onedirs into frozen-manifest.json
// and self-verify it BEFORE the tree ships. The W25 lesson in its new
// shape: a silently-wrong file (sweep ate it, AV quarantined it, the
// copy raced) must fail THIS build, not the first spawn on a user
// machine. The bootstrap (P3-3) re-verifies on first run.
// ---------------------------------------------------------------------------
{
  // Windows: dynamic import of an absolute path needs a file:// URL
  // (ERR_UNSUPPORTED_ESM_URL_SCHEME otherwise; first full assemble catch).
  const { buildFrozenManifest, verifyFrozenManifest } = await import(pathToFileURL(join(repo, "scripts", "lib", "frozen-manifest.mjs")).href);
  const jwOnedir = join(jwPayload, "frozen", "sd-jw", "sd-jw");
  const servicesOnedir = join(out, "envs-template", "frozen", "sd-services", "sd-services");
  if (includeSwarm) {
    // A6 must validate required source assets against the PyInstaller output,
    // not merely snapshot whatever survived collection. Namespace-package data
    // collection previously dropped deeply nested design-rail templates while
    // still producing a self-consistent (but incomplete) manifest.
    const designRailRelative = join(
      "jiuwenswarm", "agents", "harness", "code", "rails", "sdd", "design_rail",
    );
    const designRailSource = join(data, "jiuwenswarm", "src", designRailRelative);
    const requiredDesignRailTemplate = join(
      designRailRelative, "skills", "aet-req-analysis", "scripts", "_templates",
      "req-analysis", "components", "acceptance-plan.aet.md",
    );
    const sourceAssets = [];
    async function walkDesignRail(dir) {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) await walkDesignRail(full);
        else if (entry.isFile() && /\.(?:ya?ml|json|md|mjs)$/i.test(entry.name)) {
          sourceAssets.push(relative(join(data, "jiuwenswarm", "src"), full));
        }
      }
    }
    if (!existsSync(join(
      designRailSource, "skills", "aet-req-analysis", "scripts", "_templates",
      "req-analysis", "components", "acceptance-plan.aet.md",
    ))) {
      fail(`A6: required JiuwenSwarm design-rail template is missing from source: ${requiredDesignRailTemplate}`);
    }
    await walkDesignRail(designRailSource);
    const frozenRoots = [join(jwOnedir, "_internal"), jwOnedir];
    const missingDesignRailAssets = sourceAssets.filter((asset) =>
      !frozenRoots.some((root) => existsSync(join(root, asset))));
    if (missingDesignRailAssets.length > 0) {
      fail(`A6: frozen sd-jw is missing ${missingDesignRailAssets.length} design-rail source asset(s); first: ${missingDesignRailAssets[0]}`);
    }
    say(`A6 design-rail assets: ${sourceAssets.length} source files verified in frozen sd-jw`);
  }

  const manifest = await buildFrozenManifest({
    jw: jwOnedir,
    services: servicesOnedir,
  });
  const covered = Object.keys(manifest.onedirs);
  if (covered.length === 0) {
    fail("frozen manifest: no onedir found to snapshot (5.5/5.5b must run first)");
  }
  say(`A6 frozen snapshot: ${covered.map((k) => `${k}=${manifest.onedirs[k].fileCount} files`).join(", ")}`);

  // Self-check: the snapshot must verify against the tree it just walked.
  const resolver = (entryPath) => {
    const [rootKey, ...rest] = entryPath.split("/");
    const base = rootKey === "jw" ? jwOnedir : servicesOnedir;
    return join(base, ...rest);
  };
  const { problems } = await verifyFrozenManifest(manifest, resolver);
  if (problems.length > 0) {
    fail(`frozen manifest self-check FAILED (${problems.length} problems; first: ${JSON.stringify(problems[0])})`);
  }

  const manifestPath = join(out, "frozen-manifest.json");
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
  say(`A6 frozen manifest written: ${relative(out, manifestPath)} (${manifest.files.length} entries)`);
}

// ---------------------------------------------------------------------------
// 7. Base interpreter (venv `home`), realpath'd (uv dirs can be symlinks)

// POSIX pyvenv.cfg points `home` at the interpreter's bin/ DIRECTORY (Windows
// points at the install root). Preserve the install-root layout in the payload —
// stdlib lives at <out>/python/lib/python3.<minor> (dialect.stdlibLib), and
// every payload venv's bin/python symlink hops to <out>/python/bin/python3 —
// so on darwin copy the PARENT of the realpath'd home (the install root),
// not the bin/ directory itself (measured: copying bin/ alone flattened
// executables into <out>/python and left lib/ missing entirely).
const pyvenvHomeRaw = await realpath(pyvenvHome(join(data, "envs", "sd-services")));
const pythonHome = dialect.family === "darwin" ? dirname(pyvenvHomeRaw) : pyvenvHomeRaw;
if (!existsSync(join(pythonHome, dialect.bundledBasePythonPath))) {
  fail(`no ${dialect.bundledBasePythonPath} under ${pythonHome} — not a base interpreter install root`);
}
say(`copying base interpreter from ${pythonHome}`);
const windowsPythonInstaller = /^python-\d+\.\d+\.\d+-(?:amd64|arm64)\.exe$/i;
await cp(pythonHome, join(out, "python"), {
  recursive: true,
  force: true,
  filter(src) {
    if (dialect.family !== "win32") return true;
    // Match only top-level files from the Windows Python distribution.
    const entry = relative(pythonHome, src);
    const skip = entry.toLowerCase() === "doc" || windowsPythonInstaller.test(entry);
    if (skip) say(`excluding non-runtime Python entry: ${entry}`);
    return !skip;
  },
});
// The hosted Windows Python distribution includes python3.exe as a reparse
// alias for python.exe. It is not used by the payload, and 7-Zip treats the
// copied alias as an invalid directory while creating the NSIS archive.
const python3Alias = join(out, "python", "python3.exe");
if (existsSync(python3Alias)) {
  await rm(python3Alias, { force: true, recursive: true });
  say("removed Windows python3.exe alias from the bundled interpreter");
}

// [macOS adaptation] The install root ships absolute symlinks (uv bakes
// them at python-install time): bin/python3 -> <builder>/.../bin/python3.12,
// lib/pkgconfig/*.pc, share/man/man1/python3.1 — dead links on any other
// machine, and codesign --deep --strict rejects the bundle outright
// ("invalid destination for symbolic link in bundle", W15 second face).
// Relativize what maps inside the tree, drop dev-only artifacts (pkgconfig/
// man links with no in-tree counterpart). No-op on win32 (relative links).
if (dialect.family === "darwin") {
  const { rewritten, removed } = await relocatablePythonTree(join(out, "python"), say);
  say(`python tree symlinks: ${rewritten} relativized, ${removed} off-tree removed`);
}

// ---------------------------------------------------------------------------
// 7b. [windows-desktop] uv venv Scripts\python.exe / pythonw.exe are
// trampolines with the build machine's interpreter path burned in — on any
// other machine spawn dies with "entity not found" (the root cause of every
// off-machine failure). The payload side swaps them in place with the real
// interpreter copied in step 7; bootstrap adds an idempotent first-run
// backstop (a same-location reinstall can leave old trampolines in
// dataDir\envs).

say(dialect.hasTrampolines
  ? "normalizing venv launchers to the bundled CPython interpreter"
  : "rewriting venv launchers for the darwin payload (symlink hop to the bundled interpreter)");
const launcherDirs = [
  ...VENV_NAMES.map((name) => join(out, "envs-template", name)),
  ...(includeSwarm ? [join(jwPayload, ".venv")] : []),
];
if (dialect.hasTrampolines) {
  // [win32, upstream fc9e0b71] Normalize venv launchers to the bundled CPython
  // interpreter with sha256 verification: the old replaceVenvTrampolines swap
  // only checked a count; the upstream gate hashes the bundled python.exe /
  // pythonw.exe, copies them over every venv's Scripts\ launchers, and FAILS
  // when a destination diverges — catching a corrupted/wrong-arch venv before
  // it ships. Optional launchers (pythonw.exe) degrade to a say() line.
  const launcherNames = ["python.exe", "pythonw.exe"];
  const bundledLauncherHashes = new Map();
  for (const name of launcherNames) {
    const source = join(out, "python", name);
    if (!existsSync(source)) {
      if (name === "python.exe") fail(`bundled interpreter is missing ${name}`);
      continue;
    }
    bundledLauncherHashes.set(name, createHash("sha256").update(await readFile(source)).digest("hex"));
  }
  let launcherCopies = 0;
  for (const venvDir of launcherDirs) {
    for (const name of launcherNames) {
      if (!bundledLauncherHashes.has(name)) {
        say(`optional bundled ${name} is absent; leaving venv launchers unchanged`);
        continue;
      }
      const destination = join(venvDir, "Scripts", name);
      if (!existsSync(destination)) {
        if (name === "python.exe") fail(`venv launcher is missing: ${relative(out, destination)}`);
        say(`optional venv launcher is absent; leaving it unchanged: ${relative(out, destination)}`);
        continue;
      }
      await copyFile(join(out, "python", name), destination);
      const actual = createHash("sha256").update(await readFile(destination)).digest("hex");
      if (actual !== bundledLauncherHashes.get(name)) {
        fail(`venv launcher does not match bundled ${name}: ${relative(out, destination)}`);
      }
      launcherCopies += 1;
    }
  }
  say(`normalized ${launcherCopies} venv launcher(s) to the bundled interpreter`);
} else {
  // [macOS adaptation] POSIX venvs carry the trampoline disease in symlink
  // form: bin/python / bin/python3 point at the BUILD machine's absolute
  // interpreter path (measured: `python3 -> /Users/<builder>/.../bin/python3`).
  // Rewrite both to a RELATIVE hop at the bundled base interpreter, so the
  // links stay valid wherever the payload lands (mirrors the trampoline
  // swap's philosophy — see replaceVenvSymlinks in lib/venv-launchers.mjs).
  // Relative target from <venv>/bin/ to <out>/python/bin/python3:
  // envs-template venvs need ../../../python/bin/python3, the jw venv
  // (backend/jw/.venv) needs ../../python/bin/python3 — computed per venv.
  say("rewriting venv python symlinks to the bundled interpreter (darwin)");
  let symlinkReplaced = 0;
  for (const venvDir of launcherDirs) {
    // <venvDir> is <out>/envs-template/<name> or <out>/backend/jw/.venv;
    // the bundled interpreter is <out>/python. The link lives in
    // <venvDir>/<venvBin>/ (bin/ on POSIX), one level below venvDir, so the
    // hop count is the venv's depth below out PLUS one for that bin/ level:
    // envs-template venvs → ../../../python/bin/python3 (3 hops from bin/),
    // the jw venv (backend/jw/.venv) → ../../../../python/bin/python3 (4).
    // An off-by-one here lands the links one directory short (measured:
    // envs-template/python/…, backend/python/… — dead symlinks the jw
    // precompile step then fails to spawn).
    const relFromOut = relative(out, venvDir);
    const hops = relFromOut.split(/[\\/]/).length + 1; // +1: links sit in <venv>/bin
    // python, python3 AND the versioned python3.<minor> — the versioned link
    // is what tooling and codesign walk; leaving it absolute re-creates the
    // "invalid destination for symbolic link in bundle" failure (W15).
    const n = await replaceVenvSymlinks(
      [venvDir],
      dialect.venvBin,
      `${"../".repeat(hops)}python/bin/python3`,
      say,
      pythonNamesFor(PYTHON_MINOR),
    );
    symlinkReplaced += n;
  }
  if (symlinkReplaced === 0) {
    fail("no venv python symlinks found in the bundled venvs — the payload layout changed (or the venvs were not made on this platform); investigate before shipping");
  }
  say(`rewrote ${symlinkReplaced} venv python symlink(s)`);
}

// The shell launches the whole stack with hidden consoles; every
// payload Python that spawns a console-subsystem child without
// CREATE_NO_WINDOW flashes a blank cmd window (observed in the field:
// init-phase flashes from execFile'd jiuwenswarm CLI steps, and tool/agent
// runs would flash from the service venvs). Each venv gets a sitecustomize
// that patches subprocess defaults (activated by SCIENCE_AGENT_DESKTOP,
// which start-stack sets for the whole tree). All six payload venvs —
// jiuwenswarm + envs-template ×5. Source of
// truth stays in the repo; the dev venvs are never touched.
// [macOS adaptation] Windows-only: darwin has no console-window problem,
// and the script is a no-op unless SCIENCE_AGENT_DESKTOP is set anyway.
const sitecustomizeSrc = join(repo, "scripts", "desktop-venv-sitecustomize.py");
let sitecustomizeCount = 0;
if (dialect.hasTrampolines) {
  for (const venvRoot of launcherDirs) {
    const venvSitePackages = join(venvRoot, ...dialect.sitePackages(PYTHON_MINOR).split("/"));
    if (!existsSync(venvSitePackages)) {
      fail(`no site-packages under ${relative(out, venvRoot)} — the venv layout changed; investigate before shipping`);
    }
    await copyFile(sitecustomizeSrc, join(venvSitePackages, "sitecustomize.py"));
    sitecustomizeCount += 1;
  }
  say(`installed desktop sitecustomize (subprocess CREATE_NO_WINDOW guard) into ${sitecustomizeCount} payload venv(s)`);
} else {
  // Still gate the layout expectation on darwin: site-packages must exist
  // (dialect-shaped) even though we do not install the Windows guard there.
  for (const venvRoot of launcherDirs) {
    const venvSitePackages = join(venvRoot, ...dialect.sitePackages(PYTHON_MINOR).split("/"));
    if (!existsSync(venvSitePackages)) {
      fail(`no site-packages under ${relative(out, venvRoot)} — the venv layout changed; investigate before shipping`);
    }
  }
  say("skipped desktop sitecustomize (win32-only subprocess guard)");
}

// [windows-desktop] The swapped-in real exe resolves python3x.dll/
// vcruntime*.dll by name: its own directory → PATH → registry. On a clean
// machine every fallback is empty and the process exits with 0xC0000135
// before main() (measured off-machine: six dead venv pythons, precompile
// 0-1s ×6, jiuwenswarm init 1.6s). An unrelated Python on the build
// machine's PATH masked it during local testing. The runtime DLLs must ride
// along with the launcher into venv\Scripts\ so the exe directory hits first.
// [macOS adaptation] Windows-only: darwin links its runtime dynamically
// through dyld with @rpath/install ids, no DLL-beside-exe concept needed.
if (dialect.hasTrampolines) {
  say("installing runtime DLLs beside the bundled venv launchers");
  const dllCopies = await copyVenvRuntimeDlls(launcherDirs, join(out, "python"), say);
  if (dllCopies === 0) {
    fail("no runtime DLLs installed beside the venv launchers — expected python3x.dll + vcruntime*.dll in the bundled python root; investigate before shipping");
  }
  say(`installed ${dllCopies} runtime DLL file(s) beside venv launchers`);
} else {
  say("skipped runtime DLLs (win32-only)");
}

// ---------------------------------------------------------------------------
// 7c. Eagerly precompile bytecode so the first-run bootstrap compileall is a
// no-op. checked-hash (PEP 552): validity keys on the source CONTENT hash, so
// downstream copy chains (electron-builder → NSIS → dataDir) may restamp
// mtimes freely without invalidating what we ship.
// [D3 P3-4 RETIREMENT MARKER — venv-rail step] Retires together with the
// venv staging in 5/6 and A6's pyc face when the dual-rail window closes
// (P4: two clean releases, then delete 7c + the precompileTargets call
// in bootstrap). The frozen onedirs need NO precompile — their bytecode
// is baked into the PYZ archives; frozen integrity is A6's frozen face
// (frozen-manifest), not this step.
say("precompiling Python bytecode for bundled venvs");
// Do NOT spread process.env into the compile environment unfiltered. It used to
// read `{...process.env, PYTHONWARNINGS: "ignore"}`, which let a build script's
// exported PYTHONPYCACHEPREFIX redirect all 73,752 .pyc files (1011 MB) into a
// mirror tree outside the payload while compileall still exited 0 — release6
// shipped 446.5 MiB with 1,384 bytecode files instead of ~577 MiB with ~37,000,
// and every gate stayed green (problems W25, lesson L56). The filter below is
// the same defence already applied to SD_PROBE_DEV_TREE for the runtime probe;
// A6 further down is the net for a cause nobody thought to blocklist.
const compileEnv = payloadCompileEnv(process.env, { warn: say });
const compileAll = (pythonExe, target, exclude, extra = []) =>
  execFileSync(pythonExe, ["-m", "compileall", "-q", "--invalidation-mode", "checked-hash",
    ...extra, ...(exclude ? ["-x", exclude] : []), target], { env: compileEnv, windowsHide: true, stdio: "pipe", maxBuffer: 64 * 1024 * 1024 });

/** A `compileall -x` pattern covering the .py files whose bytecode cannot be
 *  written, or null when every file fits.
 *
 *  Which files those are is decided by lib/pyc-path.mjs, where each rule and
 *  its exact boundary is under test (test/pyc-path.test.mjs). Two of those
 *  rules matter for what this build leaves out:
 *   - the full-path limit is Windows' alone. The same tree on macOS has no
 *     such ceiling, so a build there must not leave files out for that reason;
 *   - the bytecode suffix is read from the interpreter (pycSuffix below)
 *     rather than derived from the version, so an unusual build (free-threaded,
 *     debug) is measured with the name it really writes.
 *
 *  Why one bad file takes down the whole tree: `compileall` exits 1 if ANY
 *  file fails. The 0.4.2 build died with "bytecode precompile FAILED for
 *  jiuwenswarm venv" on 13 files out of 30,400 — `FileNotFoundError` from a
 *  262-character temp path while the shipped tree stayed under 260. The src
 *  target (the parent of that same tree) has 31 over-long files out of 34,478;
 *  the 13 are a subset of the 31, since site-packages lives inside the payload.
 *  That failure is fatal by design (a silent skip ships a multi-minute
 *  first-run compile in the field), so the fix must be to not request
 *  impossible work rather than to swallow the error.
 *
 *  The affected files are skill/tool assets under `.../skills/<name>/scripts/`
 *  plus deep SDK model trees (lark_oapi, anthropic types); nothing imports them
 *  as modules — they are read as files — so shipping them without bytecode
 *  costs nothing at runtime.
 *
 *  The pattern is per FILE, not per directory. 7 of the 8 affected
 *  directories also hold short-named neighbours that compile fine (~190 files
 *  in the payload target), and a directory exclusion would drop those too.
 *  `compile_file` applies `-x` as `rx.search(fullname)` against the SOURCE
 *  path (not the directory), so anchoring `^...$` on that exact path is the
 *  only precise form — a `[/\\]name$` suffix match was tried first and
 *  excluded nothing, because `search` still has to find the pattern somewhere
 *  in the full path and the files live many levels below the directory being
 *  named.
 *
 *  Length is load-bearing: the assembled alternation is passed as a single
 *  command line argument. Measured worst case here is ~9.5 KB for the payload
 *  target, inside the 32,767 Windows limit but not by orders of magnitude, so
 *  the size is asserted rather than assumed. */
function uncompilablePattern(target) {
  const overlong = uncompilablePycFiles(target, {
    family: dialect.family,
    suffix: pycSuffix,
    list: (directory) => readdirSync(directory, { withFileTypes: true }),
  });
  if (overlong.length === 0) return null;
  const limit = dialect.family === "win32" ? "the Windows path limit" : "the file-name limit";
  say(`skipping bytecode for ${overlong.length} file(s) whose .pyc would exceed ${limit}`);
  // Separators first, then escape what is still a regex metacharacter. Doing
  // it the other way round turns `\` into `\\` and then splits that into two
  // empty separator classes, which silently matches nothing.
  const asPattern = (path) => path.replaceAll("\\", "\u0000").replaceAll("/", "\u0000")
    .split("\u0000").map((segment) => segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[/\\\\]");
  const pattern = `^(?:${overlong.map(asPattern).join("|")})$`;
  if (pattern.length > 30000) {
    fail(`compileall exclusion pattern is ${pattern.length} characters for ${target}; `
      + `that will not survive a Windows command line (32,767 limit). `
      + `The payload has grown past what a single -x can name — switch this target to a short --out path (lesson L29) instead of extending the pattern.`);
  }
  return pattern;
}

const basePythonExe = join(out, "python", ...dialect.bundledBasePythonPath.split("/"));
if (includeHyperbot) {
  say("bundling the Hyperbot headless service and Python Worker");
  await bundleDesktopHyperbot({
    platform: assemblePlatform,
    destination: join(backendOut, "hyperbot"),
    cache: join(shellRoot, "build", ".hyperbot-cache"),
    python: basePythonExe,
  });
}
const jwVenvPython = join(jwPayload, ".venv", dialect.venvBin, dialect.venvPythonName);

/** The bytecode suffix the bundled interpreter writes, read from the
 *  interpreter itself.
 *
 *  `pycSuffixFrom` asks it for the name it would give a compiled file, so the
 *  answer holds for any build. When the interpreter cannot be run the suffix
 *  falls back to the one a normal build of that version uses, and the build
 *  log says so, because the fallback is a guess about a file name. */
const pycSuffix = (() => {
  const fromInterpreter = pycSuffixFrom(jwVenvPython, execFileSync);
  const fallback = pycSuffixForVersion(`3.${PYTHON_MINOR}`);
  if (fromInterpreter) return fromInterpreter;
  say(`warning: could not read the bytecode suffix from the interpreter; assuming ${fallback}`);
  return fallback;
})();

// sd-services venv interpreter as staged in the payload (envs-template):
// the A1b+ probe collection's --env services run uses it. Same dialect
// resolution as jwVenvPython above.
const sdServicesVenvPython = join(out, "envs-template", "sd-services", dialect.venvBin, dialect.venvPythonName);
const jwSitePackages = join(jwPayload, ".venv", ...dialect.sitePackages(PYTHON_MINOR).split("/"));
const workerRoot = includeHyperbot ? join(backendOut, "hyperbot", "worker") : undefined;
const workerCompile = workerRoot ? workerCompileOptions(workerRoot) : undefined;
const compileTargets = [
  { label: "python stdlib", python: basePythonExe, path: join(out, "python", ...dialect.stdlibCompileTarget(PYTHON_MINOR)) },
  ...VENV_NAMES.map(name => ({ label: `venv ${name}`, python: basePythonExe, path: join(out, "envs-template", name, ...dialect.sitePackages(PYTHON_MINOR).split("/")) })),
  ...(includeHyperbot ? [{
    label: "Hyperbot Worker", python: basePythonExe, path: workerCompile.root, extra: workerCompile.args,
    // The Worker's top-level import chain loads openai (through openjiuwen),
    // so its bytecode is precompiled on every platform: shipping it uncompiled
    // made Windows cold starts compile thousands of openai sources at runtime.
    // anthropic and transformers are not imported at startup; on Windows they
    // remain excluded to keep NSIS extraction smaller. Files whose .pyc would
    // exceed the platform path limit are excluded through the same computed
    // pattern the other trees use, so compileall exits 0. workerCompile.args
    // also strips the payload root and prepends hyperbot/worker so shipped
    // bytecode does not embed build-machine paths in co_filename.
    exclude: [
      ...(dialect.family === "win32" ? [String.raw`[/\\]worker[/\\]lib[/\\](?:anthropic|transformers)(?:[/\\]|$)`] : []),
      uncompilablePattern(workerCompile.root),
    ].filter(Boolean).join("|") || undefined,
  }] : []),
  ...(includeSwarm ? [
    // jw's venv compiles with ITS OWN interpreter (site-packages + the editable
    // src mount both resolve through it; the base python failed on this pair).
    // `exclude` is computed, not literal: the deep skill/asset trees inside
    // site-packages are what pushed the 0.4.2 build over the Windows path
    // limit. See uncompilablePattern above. It reads the tree, so it runs only
    // when the swarm is actually bundled (the payload does not exist otherwise).
    { label: "jiuwenswarm venv", python: jwVenvPython, path: jwSitePackages, exclude: uncompilablePattern(jwSitePackages) },
    // Lesson: compiling the WHOLE src tree also compiles tests/**, which
    // resurrects the very __pycache__ the post-copy sweep removed (~40 dirs of
    // dead weight that shipped in every installer). -x skips path
    // components named tests so the bytecode is never generated in the first
    // place; the post-compile sweep below is the belt-and-suspenders net.
    // [W26] frozen/ is excluded for the opposite reason: the onedir's datas
    // pyc files were snapshotted by the 5.5c manifest BEFORE this step runs.
    // compileall with checked-hash would rewrite any pyc whose source-hash
    // mismatches (the skills __pycache__ shipped in the jw source tree does
    // not match what this venv's python regenerates — 140 files, +31B each),
    // silently invalidating the manifest we just wrote. The frozen onedirs
    // need NO precompile anyway (bytecode lives in the PYZ archives; the
    // comment above this section says exactly that) — keep compileall out.
    // The computed over-long exclusions are appended for the same reason as the
    // venv target above: the src mount carries the same deep skill trees.
    { label: "jiuwenswarm src", python: jwVenvPython, path: jwPayload, exclude: [
      "[/\\\\](?:tests|frozen)[/\\\\]",
      uncompilablePattern(jwPayload),
    ].filter(Boolean).join("|") },
  ] : []),
];
for (const { label, python, path: target, exclude, extra = [] } of compileTargets) {
  if (!existsSync(target)) continue;
  try {
    compileAll(python, target, exclude, extra);
    say(`precompiled bytecode for ${label}`);
  } catch (error) {
    // SIZEOPT (problems W4): the JW venv/src precompile is W15-critical — a
    // silent skip ships an installer whose first run re-compiles everything
    // (multi-minute startup regression caught in the field 2026-11-03: a
    // >260-char payload path broke compileall atomically and this warning
    // was the only signal). JW failures must kill the build; the service
    // venvs keep the soft warning.
    //
    // W10: `error.message` alone is useless here. compileall runs with
    // stdio: "pipe", so execFileSync's message is the literal "Command
    // failed: <python> -m compileall ...", and the Python traceback — which
    // names the file that failed and WHY — is in the piped stdout/stderr,
    // which this never printed. The 2026-12-14 run died this way after 40
    // minutes of dist and the output said only "Command failed".
    //
    // failureDetail() exists for exactly this (it is already used for the two
    // frozen builds at :848 and :931) and is biased to the TAIL, where a
    // traceback sits after thousands of jw INFO lines.
    if (label.startsWith("jiuwenswarm")) {
      fail(`bytecode precompile FAILED for ${label}:\n${failureDetail(error)}`);
    }
    say(`warning: bytecode precompile skipped for ${label}:\n${failureDetail(error)}`);
  }
}
// Belt and suspenders: whatever re-created test bytecode above (regex misses,
// future code paths) gets swept here, after ALL compileall runs.
if (includeSwarm) await sweepPycache(join(jwSrcOut, "tests"));

// The generic A6 face only covers the payload's stdlib `python` region, so
// the embedded Hyperbot Worker dependencies need their own bytecode gate.
// openai is on the Worker's startup import path and must be compiled; the
// optional packages intentionally left uncompiled on Windows are excluded
// from the startup-surface ratio but still printed for visibility.
if (includeHyperbot) {
  if (existsSync(workerRoot)) {
    const stats = collectWorkerPycStats(workerRoot);
    const verdict = workerPycVerdict(stats);
    say(`Hyperbot Worker bytecode check: ${formatWorkerPycStats(stats, verdict)}`);
    if (!verdict.ok) {
      fail(`Hyperbot Worker bytecode coverage failed: ${verdict.reason}.\n` +
        `  The Worker runs with PYTHONDONTWRITEBYTECODE=1 and reads its shipped .pyc; missing bytecode becomes a runtime compile on every start.`);
    }
  }
}

// ---------------------------------------------------------------------------
// 8. micromamba

say("copying micromamba");
await mkdir(join(out, "micromamba"), { recursive: true });
await cp(join(data, "scientific-envs", "bin", dialect.micromambaName),
  join(out, "micromamba", dialect.micromambaName), { force: true });

// ---------------------------------------------------------------------------
// 9. Payload self-verification (SIZEOPT A1/A2, modelled on the JW official
// packaging scripts' import smoke check)

// A1 payload self-check: run the PAYLOAD's own interpreters — if the assembled venvs
// cannot import the product modules, the installer is broken and must not
// ship. This is the check that would have caught the silent precompile skip.
say("verifying payload imports (self-check)");
const sdVenvPython = join(out, "envs-template", "sd-services", dialect.venvBin, dialect.venvPythonName);
const sdServiceSrcs = sidecars.map((name) => join(out, "backend", "services", name, "src"));
// Packages the manifest excludes for this backend must not be importable from
// the payload venv or PYTHONPATH (hyperbot: adapter has no code or metadata).
const excludedServiceModules = servicesManifest.packages
  .filter((pkg) => !servicesModules.includes(pkg.module))
  .map((pkg) => pkg.module);
// PYTHONPATH list separator is a platform dialect too (Windows ";", POSIX ":").
const pythonPathSep = dialect.family === "darwin" ? ":" : ";";
const smokeRuns = [
  ...(includeSwarm ? [{
    label: "jiuwenswarm venv",
    python: jwVenvPython,
    // greenlet's native extension is loaded here, not merely its Python
    // package: this is the import that fails on a clean Windows machine when
    // the wheel still links MSVCP140.dll. The version/PE gates below catch
    // what this import cannot on a build machine that has the redistributable.
    code: "import jiuwenswarm.common.config, jiuwenswarm.gateway.app_gateway, jiuwenswarm.server.app_agentserver; "
      + "import greenlet; from greenlet import greenlet as _greenlet; _greenlet(lambda: None).switch()",
  }] : []),
  {
    // The sd-services venv ships with PLACEHOLDERED editable .pth files
    // (the shell rewrites them to the installed backend path at first run),
    // so services are not importable from the raw payload — simulate what
    // the .pth will resolve to via PYTHONPATH instead. This still exercises
    // the payload's venv deps + shipped service sources.
    label: "sd-services venv",
    python: sdVenvPython,
    code: "import " + servicesModules.join(", ")
      + (includeSwarm ? "" : "; import importlib.util; assert importlib.util.find_spec('jiuwenswarm') is None")
      + (excludedServiceModules.length > 0
        ? "; import importlib.util; " + excludedServiceModules
          .map((module) => `assert importlib.util.find_spec(${JSON.stringify(module)}) is None`).join("; ")
        : ""),
    extraEnv: { PYTHONPATH: sdServiceSrcs.join(pythonPathSep) },
  },
];
for (const { label, python, code, extraEnv } of smokeRuns) {
  try {
    execFileSync(python, ["-c", code], { env: { ...compileEnv, ...extraEnv }, windowsHide: true, stdio: "pipe", maxBuffer: 16 * 1024 * 1024 });
    say(`payload import OK: ${label}`);
  } catch (error) {
    fail(`payload self-check FAILED (${label}): ${error.message}`);
  }
}

// A1c greenlet C++ runtime gate (Windows). The import above is masked by the
// build machine's VC++ x64 redistributable, which is exactly how 3.5.0 shipped:
// its wheel loads only where MSVCP140.dll happens to exist. The changelog fixed
// this in 3.5.5 by restoring the static C++ runtime, so require that floor and
// inspect the shipped extension for the DLL name instead of trusting the
// local machine. Use the fixed wheel rather than copying a system DLL from
// the build machine into the payload.
if (includeSwarm && dialect.hasTrampolines) {
  let greenletVersion;
  try {
    greenletVersion = execFileSync(jwVenvPython, ["-c", "import greenlet; print(greenlet.__version__)"], {
      env: compileEnv, windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1024 * 1024,
    }).trim();
  } catch (error) {
    fail(`payload greenlet check FAILED: cannot import greenlet in the jw venv: ${error.message}`);
  }
  if (!greenletVersionAtLeast(greenletVersion)) {
    fail(`payload greenlet check FAILED: ${greenletVersion} is below 3.5.5. `
      + "Windows wheels 3.3.1..3.5.4 dynamically link MSVCP140.dll (VC++ x64 redistributable) and fail on clean machines. "
      + "Re-run scripts/jiuwenswarm.mjs setup (or bash scripts/jiuwenswarm.sh setup) with the greenlet>=3.5.5 patch, then rebuild.");
  }
  const greenletProblem = await greenletRuntimeProblem(
    join(jwPayload, ".venv", ...dialect.sitePackages(PYTHON_MINOR).split(/[\\/]/)));
  if (greenletProblem) fail(`payload greenlet check FAILED: ${greenletProblem}`);
  say(`greenlet ${greenletVersion} is self-contained (native _greenlet import, no MSVCP140.dll dependency)`);
} else {
  say("skipped greenlet MSVCP140 gate (win32-only; the native import smoke still ran)");
}

// A1b runtime-path probe. The two import checks above prove module-scope imports
// resolve; they CANNOT see a lazily imported dependency, nor a dependency that
// only appears several hops down the third-party graph, and the sweep rules in
// payload-slim.mjs sit exactly on those two blind spots:
//   * onnxruntime — chromadb imports it inside its default embedding function, so
//     `import chromadb` stays green whether or not it ships;
//   * kubernetes  — imported by chromadb's distributed segment client, which the
//     product never loads (it builds the embedded PersistentClient);
//   * babel       — reached only as openjiuwen -> trafilatura -> courlan -> babel.
//     A rule once swept it as a "jinja2 hard dep" while jinja2 was not even
//     installed; the HTML compressor then silently degraded to its beautifulsoup
//     fallback in the shipped payload. It is no longer swept.
// So this runs the swept venv through two things the product really builds: the
// store its memory provider opens (write + ranked query, plus chromadb's
// default-embedding fallback, which must fail with its own readable ValueError
// and never a bare ModuleNotFoundError) and its HTML compressor, which must still
// extract with trafilatura rather than fall back. So the probe now fails the
// build in BOTH directions a rule can be wrong: one that removes something the
// runtime needs (assertions 1-4), and one that stops matching and quietly ships
// its dead weight again (assertion 5, which enforces the package table instead
// of only printing it — review finding F12). The node_modules sweeps cannot be
// checked from Python, so they have their own content-marker verification above
// at the codex vendor sweep.
// See scripts/probe-payload-runtime.py and review findings F2 / F12.
const probeScript = join(dirname(fileURLToPath(import.meta.url)), "probe-payload-runtime.py");
if (!existsSync(probeScript)) {
  fail(`runtime probe script missing: ${relative(out, probeScript)}`);
}
if (includeSwarm) {
  try {
    // A payload build must NOT inherit SD_PROBE_DEV_TREE: compileEnv spreads
    // process.env, so a dev machine that happens to export it (to run the probe
    // against a dev venv) would silently skip the probe's ABSENT half here and
    // let an unswept payload through — exactly the "gate green but nothing swept"
    // failure F12 is about. The switch is for a human running the probe by hand,
    // never for this path, so it is removed rather than passed through.
    const probeEnv = { ...compileEnv };
    delete probeEnv.SD_PROBE_DEV_TREE;
    if ("SD_PROBE_DEV_TREE" in compileEnv) {
      say("warning: SD_PROBE_DEV_TREE was set in the build environment; ignoring it for the payload probe");
    }
    const probeOut = execFileSync(jwVenvPython, [probeScript], { env: probeEnv, windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024 });
    // Require the sentinel, not just exit 0: a probe that dies before its own
    // assertions would still leave an interpreter exit code behind, and this repo
    // has already shipped one check that trusted an exit code (problems W22 /
    // lesson L51 — makensis exits 0 on an undefined symbol).
    if (!/^PROBE_OK$/m.test(probeOut ?? "")) {
      fail(`payload runtime probe FAILED (jw venv): no PROBE_OK sentinel in output\n${probeOut ?? ""}`);
    }
    say("payload runtime probe OK: package table swept as the rules intend, jw venv store write+query, default-EF fallback readable, HTML compressor on trafilatura");
  } catch (error) {
    const detail = (error.stdout?.toString?.() ?? "") + (error.stderr?.toString?.() ?? error.message);
    fail(`payload runtime probe FAILED (jw venv):\n${detail}`);
  }
}


// 6b. [D3 P3-4 EARLY RETIREMENT — venv rail removed from the PAYLOAD]
// Ordered after the probe collection on purpose: the staged sd-services
// venv and backend/jw/.venv are the FREEZE BUILD SOURCE (5.5/5.5b) and
// the probe target (A1b+), so they must exist until the last consumer
// has run. From here on the frozen onedirs are the ONLY Python runtime
// shipped; deleting the venv trees here (rather than never staging
// them) keeps 5.5/5.5b/A1b+ byte-identical to the verified dual-rail
// build — the retirement is a pure SUBTRACTION at the payload end.
{
  const servicesFrozenExe = join(out, "envs-template", "frozen", frozenLauncher("sd-services"));
  if (!existsSync(servicesFrozenExe)) {
    fail(`venv retirement refused: sd-services frozen launcher missing (${relative(out, servicesFrozenExe)}) — 5.5b must run first`);
  }
  if (includeSwarm) {
    const jwFrozenExe = join(jwPayload, "frozen", frozenLauncher("sd-jw"));
    if (!existsSync(jwFrozenExe)) {
      fail(`venv retirement refused: jw frozen launcher missing (${relative(out, jwFrozenExe)}) — 5.5 must run first`);
    }
  }
  const retired = [
    join(out, "envs-template", "sd-services"),
    ...(includeSwarm ? [join(jwPayload, ".venv")] : []),
  ];
  for (const dir of retired) {
    if (!existsSync(dir)) continue;
    await rm(dir, { recursive: true, force: true });
    say(`venv rail retired from payload: ${relative(out, dir)}`);
  }
  say("venv retirement complete: frozen onedirs are the only Python runtime shipped");
}


// A2 RequiredFiles manifest: every file an installer must contain, checked
// before the build is accepted (field history: a missing patch directory
// killed the stack cold start in a shipped installer).
const requiredFiles = [
  // Imported statically by services/api/dist/agent-run/hyperbot-skills.js
  // for both backends; omitting it makes the API fail at module load.
  join(backendOut, "config", "hyperbot", "skill-frontmatter.mjs"),
  ...(includeSwarm ? [
    join(jwPayload, ".sciencediscovery-patches.json"),
    // [D3 P3-4 early retirement] jiuwenswarm-start.exe lived in the jw venv;
    // the frozen exe below is the spawn entry the stack resolves now.
    join(jwPayload, "frozen", frozenLauncher("sd-jw")),
  ] : [join(backendOut, "config", "hyperbot", "profile.json")]),
  ...(includeHyperbot ? [
    join(backendOut, "hyperbot", "bin", dialect.family === "win32" ? "node.exe" : "node"),
    join(backendOut, "hyperbot", "server", "dist", "headless.js"),
    join(backendOut, "hyperbot", "worker", "worker.py"),
    join(backendOut, "hyperbot", "worker", dialect.family === "win32" ? "lib" : "site-packages", "openjiuwen"),
  ] : []),
  // [D3 P2-2] services onedir — always shipped (MCP/evolve/memory-graph rail).
  join(out, "envs-template", "frozen", frozenLauncher("sd-services")),
  join(out, "backend", "services", "api", "dist", "server.js"),
  join(out, "backend", "services", "runner", "dist", "server.js"),
  join(out, "backend", "apps", "desktop", "dist", "index.html"),
  join(out, "micromamba", dialect.micromambaName),
  join(out, "python", ...dialect.bundledBasePythonPath.split("/")),
];
// Windows AppContainer launcher: required exactly when this build asked for
// it (--expect-sdbox, the installer gate). An unflagged assemble that found
// no binary legitimately ships without it, and darwin never carries it, so
// neither case lists the file here.
if (dialect.family === "win32" && (expectSdbox || existsSync(sdboxPayload))) {
  requiredFiles.push(sdboxPayload);
}
// SEA manifest entries (upstream fc9e0b71 shape + W15 darwin exclusion):
// win32 installer builds gate on --expect-runner-sea (fail before the
// installer is produced when the Linux remote-Runner binaries are absent);
// an unflagged win32 assemble keeps them required only when actually staged.
// darwin payloads never ship the SEA (remote execution out of mac v1
// scope), so neither the files nor the gate apply there.
if (dialect.family === "win32" && (expectRunnerSea || existsSync(runnerSeaDir))) {
  requiredFiles.push(
    join(out, "backend", "node_modules", "@sciencediscovery", "runner", "dist", "sea", "linux-x64", "sciencediscovery-runner"),
    join(out, "backend", "node_modules", "@sciencediscovery", "runner", "dist", "sea", "linux-arm64", "sciencediscovery-runner"),
  );
}
const missingRequired = requiredFiles.filter((p) => !existsSync(p));
if (missingRequired.length > 0) {
  fail(`required payload files missing:\n  ${missingRequired.map((p) => relative(out, p)).join("\n  ")}`);
}
say(`required-files manifest OK (${requiredFiles.length} entries)`);

// The API loads its module graph before listening, so every relative import
// emitted into its dist must resolve inside the payload for every backend.
const unresolvedApiImports = await unresolvedRelativeImports(join(backendOut, "services", "api", "dist"), backendOut);
if (unresolvedApiImports.length > 0) {
  fail(`API dist has unresolved relative imports:\n  ${unresolvedApiImports.join("\n  ")}`);
}
say("API dist relative imports resolve inside the payload");

// A2b patch-consistency gate: the staged jw tree must pass the verify the
// installer will run on every cold start, against the patch set being shipped.
// Field incident (2026-11-12 build): the jw tree came from the build data dir
// patched with an OLDER 0004, the patch payload came from the repo's NEW 0004
// (a7ff1333) — a payload that can never start, invisible to A1/A2/A5 and the
// runtime probe. See lib/patch-consistency.mjs for the full failure chain.
// The receipt's tag drives the verify (it describes the tree being shipped);
// a missing receipt is a hard failure — the runtime verify reads it too.
if (includeSwarm) {
  const stagedTag = stagedPatchTag(jwPayload);
  // [D3 P3-4 early retirement] the verifier runs on the BUNDLED base
  // interpreter, not the jw venv python — 6b retired .venv from the payload
  // above, and swarm-patches.py is pure stdlib (argparse/hashlib/json/re),
  // which the base python fully covers. A2b runs after 6b, so jwVenvPython
  // is a deleted file here (spawn ENOENT, caught in the first retired build).
  const command = patchVerifyCommand({
    jwPython: basePythonExe,
    swarmPatchesPy: join(backendOut, "scripts", "swarm-patches.py"),
    jwPayloadDir: jwPayload,
    tag: stagedTag,
  });
  if (!command) {
    fail(`payload patch consistency check FAILED: no readable .sciencediscovery-patches.json in the staged jw tree (${relative(out, jwPayload)})`);
  }
  try {
    execFileSync(command.exe, command.args, { env: compileEnv, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 4 * 1024 * 1024 });
  } catch (error) {
    fail(patchVerifyFailureDetail({
      jwPayloadDir: jwPayload,
      tag: stagedTag,
      exitCode: error.status ?? 1,
      stderr: (error.stderr?.toString?.() ?? "") + (error.message ?? ""),
    }));
  }
  say(`patch consistency OK: staged jw tree verifies against the shipped patch set (tag ${stagedTag})`);
}

// A5 path-budget gate (SIZEOPT W9 / design D11): W6 burned ALL MAX_PATH headroom
// (maxRel=228, margin 0) and no existing gate noticed — assemble exit 0 while
// the installed tree was one long username away from ImportError. The budget
// is a TREND quantity (every upstream dep that nests deeper eats it), so it is
// printed on EVERY build, not only on failure.
//
// Model (problems W6, lesson L29):
//   maxAbs = rootLen + 1 + maxRel     (root = install dir, e.g. C:\…\ScienceDiscovery)
//   runtime limit : maxAbs + 1 ≤ 260  → longest usable path is 259
//   build limit   : compileall writes "<pyc>.<id(path)>" temp files (suffix
//                     measured 14 chars; margin below kept at 19, a wide bound)
//                   — modeled explicitly so the margin is never a surprise.
//   default root  : C:\Users\<u>\AppData\Local\ScienceDiscoveryApp = 43 + username
//                   (set explicitly by installer.nsh customInit; the electron-builder
//                   default's intermediate "Programs" level was dropped on 2026-11-04
//                   by owner decision); Windows caps usernames at 20 → root ≤ 63.
//                   The "App" suffix is not cosmetic: the unsuffixed name is the
//                   default DATA directory (wizard-data-dir.ts:22), and sharing one
//                   path made uninstall delete user data — see problems W16.
//
// Closure with the installer guard: installer.nsh SD_INSTALL_ROOT_MAX=66 is
// derived from the maxRel measured HERE ("longest install root the current
// payload still fits in", 259 - 1 - 192 = 66). Change the payload layout →
// maxRel moves → both sides must be updated (printing maxRel on every build is
// exactly what keeps that coupling visible).
// DEFAULT_ROOT_LEN below is coupled the same way, to the install root NAME in
// installer.nsh customInit. Rename that root and this constant is wrong — and
// wrong in the unsafe direction: a too-small rootLen reports a maxRelRuntime
// the payload does not actually have, so the gate passes a tree that breaches
// (the same "threshold derived from a stale measurement" failure as W15).
// ⚠️ Derive the threshold from this MEASUREMENT, never from a number computed
// by subtracting a saved-layout delta from an installed-tree walk: the walk is
// truncated by MAX_PATH itself (problems W15), so such a derivation once
// produced 70 — 4 chars too loose, letting roots 67..70 pass the guard while
// actually breaching.
// maxRel is measured from the INSTALL ROOT, so it must include the leading
// "resources\" segment: electron-builder packs `out` as <install>\resources.
// NOTE: derive it from relative(out, …) + a literal "resources" prefix, NOT
// from relative(dirname(out), …) — the build tree is routinely staged at a
// short path (`--out X:\pld`) to keep compileall inside the MAX_PATH budget
// (lesson L29), and dirname() of that would label every payload file
// "pld\backend\…", under-reporting the budget by 6 chars and hiding exactly
// the breach this gate exists to catch (problems W9).
// [macOS adaptation] MAX_PATH is a Windows-only constraint; darwin keeps the
// walk (A6 bytecode counting piggybacks on it) but the budget gate below is
// win32-scoped. The path-length number is still printed for trend visibility.
const MAX_PATH_USABLE = 259;
const DEFAULT_ROOT_LEN = 63; // C:\Users\<u20>\AppData\Local\ScienceDiscoveryApp
const COMPILEALL_TEMP_MARGIN = 19;
const PAYLOAD_SEGMENT = "resources";
const maxRelRuntime = MAX_PATH_USABLE - DEFAULT_ROOT_LEN - 1; // 195
const maxRelBuild = maxRelRuntime - COMPILEALL_TEMP_MARGIN;   // 176
const installRootRel = (p) => join(PAYLOAD_SEGMENT, relative(out, p));

let maxRel = 0;
let maxRelPath = "";
const topRel = []; // [len, relPath] kept sorted desc, capped at 10
// A6 piggybacks on this same walk: counting bytecode needs the identical
// traversal, so it is accumulated here rather than paying for a second pass
// over ~95,000 files. `pycByRegion` buckets by the payload's top-level
// directory (python, envs-template, backend, ...) so the advisory can name
// WHICH subtree lost coverage.
let pyCount = 0;
let pycCount = 0;
const pycByRegion = {};
{
  const stack = [out];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) { stack.push(p); continue; }
      const rel = installRootRel(p);
      if (rel.length > maxRel) { maxRel = rel.length; maxRelPath = rel; }
      topRel.push([rel.length, rel]);
      if (e.name.endsWith(".py")) {
        pyCount += 1;
      } else if (e.name.endsWith(".pyc")) {
        pycCount += 1;
      } else {
        continue;
      }
      // Bucket by the payload's top-level DIRECTORY. A file sitting directly at
      // the payload root (e.g. version.json itself) has no separator in its
      // relative path, so split()[0] would be the FILENAME — bucketing root files
      // under their own names and polluting byRegion with one-entry buckets that
      // bootstrap never reads. Test for the separator explicitly; "(root)" is the
      // honest bucket for them.
      const relFromOut = relative(out, p);
      const sep = relFromOut.search(/[\\/]/);
      const region = sep === -1 ? "(root)" : relFromOut.slice(0, sep);
      const bucket = (pycByRegion[region] ??= { py: 0, pyc: 0 });
      if (e.name.endsWith(".py")) bucket.py += 1; else bucket.pyc += 1;
    }
  }
  topRel.sort((a, b) => b[0] - a[0]);
  topRel.length = Math.min(topRel.length, 10);
}
say(`A5 path budget: maxRel=${maxRel} (runtime limit ${maxRelRuntime} @ default root ${DEFAULT_ROOT_LEN}, build limit ${maxRelBuild} incl. compileall +${COMPILEALL_TEMP_MARGIN}) — longest: ${maxRelPath}`);

// [D3 P3-2] A5 frozen-face report: the onedir rails' deepest paths are
// a TREND quantity of their own — the frozen trees are what P3-3 leaves
// behind after the venv retirement, and their maxRel (measured in the
// same install-root-relative space, payload prefix INCLUDED) decides
// the post-dual-rail budget. The dual-rail gate above still uses the
// WHOLE payload max (venv trees included); this report is the leading
// indicator for the day that shrinks. 2026-11-23 first measurement
// (win32 sandbox build): jw=185 services=148 (payload prefixes
// backend\jw\frozen\sd-jw\sd-jw resp. envs-template\frozen\
// sd-services\sd-services included) — jw's deep path is
// jiuwenswarm\agents\harness\code\rails\...\basic-information.aet.md;
// 185 < 195 but only by 10, so the jw onedir prefix is the next
// squeeze target if the post-retirement budget needs room (P3-3 can
// move it to backend\f\sd-jw\, buying 9).
{
  const frozenMaxRel = (onedirDir) => {
    let deepest = 0;
    let deepestPath = "";
    const stack = [onedirDir];
    while (stack.length > 0) {
      const dir = stack.pop();
      let entries;
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        const p = join(dir, e.name);
        if (e.isDirectory()) { stack.push(p); continue; }
        const rel = installRootRel(p);
        if (rel.length > deepest) { deepest = rel.length; deepestPath = rel; }
      }
    }
    return { deepest, deepestPath };
  };
  const faces = {
    jw: join(jwPayload, "frozen", "sd-jw", "sd-jw"),
    services: join(out, "envs-template", "frozen", "sd-services", "sd-services"),
  };
  const parts = [];
  for (const [key, dir] of Object.entries(faces)) {
    if (!existsSync(dir)) continue;
    const { deepest, deepestPath } = frozenMaxRel(dir);
    parts.push(`${key}=${deepest}`);
    if (dialect.hasTrampolines && deepest > maxRelRuntime) {
      fail(`A5 frozen face: onedir '${key}' maxRel=${deepest} > ${maxRelRuntime} (${deepestPath}) — the frozen rail itself breaches the budget`);
    }
  }
  if (parts.length > 0) {
    say(`A5 frozen faces: ${parts.join(", ")} (runtime limit ${maxRelRuntime}; venv-era deep paths retire with P3-3, these are what stays)`);
  }
}
if (dialect.hasTrampolines && maxRel > maxRelRuntime) {
  fail(`payload path budget exceeded: maxRel=${maxRel} > ${maxRelRuntime} (over by ${maxRel - maxRelRuntime}) under the worst-case default install root (${DEFAULT_ROOT_LEN} chars).\n` +
    `  Longest paths:\n    ${topRel.map(([n, p]) => `${n}  ${p}`).join("\n    ")}\n` +
    `  Shorten the payload layout (design D11 §S2: rename/move the deep venv prefix) — do NOT ship: the installed tree will ImportError under long usernames.`);
}
if (dialect.hasTrampolines && maxRel > maxRelBuild) {
  // Advisory, not a failure: the payload ships fully precompiled
  // (checked-hash, step 7c), so first-run compileall over the install tree is
  // a no-op and never materializes the +19 temp names in practice. The line
  // stays visible so the eroding margin cannot hide (W9: the budget is a trend
  // quantity — every upstream dep that nests deeper eats it).
  say(`A5 advisory: maxRel=${maxRel} exceeds the compileall build budget (${maxRelBuild}); safe only while the shipped checked-hash .pyc set stays complete (first-run precompile must remain a no-op)`);
}
if (!dialect.hasTrampolines) {
  say("A5 gate: skipped (MAX_PATH is a win32-only constraint)");
}

// A6 bytecode-budget gate (SIZEOPT W25): A5's advisory above says the build
// limit is only safe "while the shipped .pyc set stays complete" — this is the
// check that makes that sentence enforceable instead of decorative.
//
// release6 shipped with 1,384 .pyc where it should have had ~37,000, because
// the build environment exported PYTHONPYCACHEPREFIX and compileall (which
// spreads process.env) redirected every bytecode file into a mirror tree
// outside the payload. compileall exited 0 — right content, wrong place — and
// all four existing gates stayed green: A1 imports fine (the .py sources all
// shipped), A1b runs code without counting bytecode, A2's manifest has no
// bytecode entry, A5 measures path length. The installer came out 139.7 MiB
// SMALLER (446.5 vs the rebuild's 586.2 MiB) and so looked like a win for a
// size-optimisation branch; the first launch recompiled everything instead.
//
// Like A4 and A5 this prints on EVERY build: coverage is a trend quantity
// (upstream adds tests, a sweep rule changes) and a budget nobody can see
// eroding is a budget that fails all at once. The ratio and its calibration
// live in scripts/lib/pyc-budget.mjs, pinned against both release6 trees by
// test/pyc-budget.test.ts — change the limit there, not here.
//
// [D3 P3-4 early retirement] SCOPE CHANGE: with the venv rail gone from the
// payload (6b), the only region a first-launch compileall can still tax is
// the bundled stdlib. The frozen onedirs carry their bytecode inside the PYZ
// archives — the loose .py files there are package DATA, imports never touch
// them — and backend/jw's loose .py tree is the jw source-of-record the
// patch-verify chain fingerprints (swarm-patches.py), not an import surface.
// The gate therefore judges the PRECOMPILE FACE (region allowlist below)
// instead of the whole tree; frozen/jw-src .py files drop out of BOTH the
// ratio and the advisory. version.json's bytecode.byRegion keeps every
// region (audit trail) but the gate and bootstrap's unpacked-verdict read
// the same allowlist.
const PYC_FACE_REGIONS = ["python"];
{
  const facePy = PYC_FACE_REGIONS.reduce((n, r) => n + (pycByRegion[r]?.py ?? 0), 0);
  const facePyc = PYC_FACE_REGIONS.reduce((n, r) => n + (pycByRegion[r]?.pyc ?? 0), 0);
  const verdict = pycBudgetVerdict(facePy, facePyc);
  const pct = (n) => `${(n * 100).toFixed(1)}%`;
  say(`A6 bytecode budget (precompile face ${JSON.stringify(PYC_FACE_REGIONS)}): ${facePyc} .pyc for ${facePy} .py = ${pct(verdict.ratio)} (limit ${pct(PYC_MIN_RATIO)})`);
  const faceRegions = Object.fromEntries(PYC_FACE_REGIONS.map((r) => [r, pycByRegion[r]]).filter(([, v]) => v));
  const weak = regionsBelowRatio(faceRegions);
  if (weak.length > 0) {
    // Advisory, not a failure: the gate is whole-tree, and a whole-tree ratio
    // has a blind spot proportional to a region's size — a SMALL target losing
    // every .pyc can leave the total above the limit while that subtree ships
    // uncompiled and pays the recompile on first run. Naming it keeps the loss
    // visible instead of hiding inside a passing total.
    say(`A6 advisory: below-limit regions — ${weak.map((r) => `${r.name} ${r.pyc}/${r.py} (${pct(r.ratio)})`).join(", ")}`);
  }
  if (!verdict.ok) {
    fail(`payload bytecode budget failed: ${verdict.reason}.\n` +
      `  The .pyc files are either missing or were written OUTSIDE the payload. Check the build environment for PYTHONPYCACHEPREFIX (it redirects compileall's output and still exits 0 — problems W25) and check the "precompiled bytecode for <label>" lines above for a target that was skipped.\n` +
      `  Do NOT ship: the installed tree recompiles on first run, a multi-minute startup regression.`);
  }
}

// [D3 P3-1] A6 frozen face: when a frozen onedir ships, its integrity
// manifest must exist AND cover it — this is the gate-side twin of the
// 5.5c self-check (the same file, asserted from the gate's side so a
// 5.5c regression cannot ship an onedir without its manifest).
{
  const frozenJwExe = join(jwPayload, "frozen", frozenLauncher("sd-jw"));
  const manifestPath = join(out, "frozen-manifest.json");
  if (existsSync(frozenJwExe)) {
    if (!existsSync(manifestPath)) {
      fail(`A6: frozen sd-jw exe shipped but ${relative(out, manifestPath)} is missing (5.5c snapshot step failed)`);
    }
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    const covered = manifest.onedirs ?? {};
    for (const key of ["jw", "services"]) {
      const onedir = key === "jw"
        ? join(jwPayload, "frozen", "sd-jw", "sd-jw")
        : join(out, "envs-template", "frozen", "sd-services", "sd-services");
      if (!existsSync(onedir)) continue;
      if (!covered[key] || covered[key].fileCount < 50) {
        fail(`A6: frozen onedir '${key}' shipped with no/too-thin manifest coverage (${covered[key]?.fileCount ?? 0} entries; a real onedir is hundreds+)`);
      }
    }
    say(`A6 frozen integrity: manifest covers ${manifest.files.length} entries (${Object.keys(covered).join(", ")})`);
  }
}

// ---------------------------------------------------------------------------
// 10. version.json manifest

let repoCommit = "unknown";
try {
  repoCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
} catch { /* not a git checkout — keep "unknown" */ }

// #1254: the payload must be able to answer "which build is this?" without the
// installer's version resource. `repoCommit` is one half — and the half a build
// assembled from a tree without git metadata loses. The other half is the
// number the tree claims, read from the shell's own package.json so the payload
// cannot disagree with the electron-builder version that names it.
const shellVersion = JSON.parse(await readFile(join(shellRoot, "package.json"), "utf8")).version;

const pieces = {};
for (const name of ["backend", "envs-template", "python", "micromamba"]) {
  pieces[name] = Math.round((await dirSizeMb(join(out, name))) * 10) / 10;
}
// [SD-PERF] G10: the embedded Hyperbot runtime (backend/hyperbot) is ALREADY
// inside the `backend` piece, so it is recorded as its own breakdown entry
// (like backend is inside the installer) purely so a ballooning runtime shows
// up by name. It is deliberately NOT added to payloadTotal below — summing
// both would count the same bytes twice. Only the Hyperbot pack has this
// directory; a JiuwenSwarm build omits the key rather than writing 0.
if (includeHyperbot) {
  pieces.hyperbot = Math.round((await dirSizeMb(join(backendOut, "hyperbot"))) * 10) / 10;
}
const mmBuf = readFileSync(join(out, "micromamba", dialect.micromambaName));
const manifest = {
  repoCommit,
  appVersion: shellVersion,
  builtAt: new Date().toISOString(),
  // Target platform of this payload (macOS adaptation, D3 §2) — audit
  // dimension for version.json consumers (a darwin shell must never boot a
  // win32 payload, and the requiredFiles manifest differs per platform).
  platform: assemblePlatform,
  agentBackend,
  piecesMB: pieces,
  micromambaSha256: createHash("sha256").update(mmBuf).digest("hex"),
  // Build-time SHA256 of the staged sdbox.exe (review F12, #2884 acceptance
  // #2), or absent when no launcher was staged (darwin / unflagged build
  // without a compiler). Matches the bytes the payload carries.
  ...(sdboxSha256 ? { sdboxSha256 } : {}),
  // #897 §2 first half: record the precompiled set so bootstrap can verify the
  // COPY against what this build actually shipped. The counts come from the A6
  // walk above (no second traversal). byRegion is keyed by the payload's
  // top-level directory; bootstrap reads the "envs-template" entry, the region
  // copyTreeConcurrent unpacks into <dataDir>\envs (unpackedBytecodeVerdict).
  bytecode: {
    py: pyCount,
    pyc: pycCount,
    byRegion: pycByRegion,
  },
};
await writeFile(join(out, "version.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

// ---------------------------------------------------------------------------
// 11. Cleanup + report

await rm(deployDir, { recursive: true, force: true });
say("removed deploy temp dir");
const payloadTotal = Math.round(
  Object.entries(pieces).filter(([name]) => name !== "hyperbot").reduce((a, [, v]) => a + v, 0) * 10,
) / 10;
say(`done — payload pieces (MB): ${JSON.stringify(pieces)}`);
say(`payload total: ${payloadTotal} MB — installer size follows after electron-builder`);
