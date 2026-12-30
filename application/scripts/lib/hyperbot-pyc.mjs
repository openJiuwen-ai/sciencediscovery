// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

// Bytecode coverage helpers for the embedded Hyperbot Python Worker.
//
// The Worker ships its own dependency tree under <hyperbot>/worker
// (site-packages on POSIX, lib on Windows) and runs with
// PYTHONDONTWRITEBYTECODE=1. That switch stops the runtime from writing new
// bytecode, but Python still reads precompiled .pyc beside each source file.
// The generic payload A6 gate only walks the payload's stdlib `python`
// region, so a Worker dependency excluded from precompilation could otherwise
// ship without any gate noticing and be compiled from source on every cold
// start.
//
// openai is imported by openjiuwen during the Worker's top-level import chain;
// anthropic and transformers are also shipped in the Worker dependency tree
// but are not imported at startup. Windows and Linux/container bundlers leave
// those two uncompiled to keep package size and extraction smaller, so the
// gate measures the startup dependency surface (everything except those
// optional packages) and names openai explicitly. The 0.9 ratio is reused from
// pyc-budget.mjs so the Worker tree and the rest of the payload share one
// threshold.

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { PYC_MIN_RATIO, payloadCompileEnv } from "./pyc-budget.mjs";

export const WORKER_PYC_MIN_RATIO = PYC_MIN_RATIO;
export const WORKER_OPTIONAL_PACKAGES = ["anthropic", "transformers"];
export const WORKER_STARTUP_PACKAGES = ["openai"];

/** Classify a Worker tree path by its top-level dependency package, if any. */
function packageOf(relativePath) {
  const parts = relativePath.split(sep);
  const root = parts.findIndex((part) => part === "site-packages" || part === "lib");
  if (root < 0 || root + 1 >= parts.length) return null;
  const next = parts[root + 1];
  const hasChild = parts.length > root + 2;
  if (!hasChild && (next.endsWith(".py") || next.endsWith(".pyc"))) return null;
  return next;
}

/**
 * Walk a packaged Worker tree and count `.py` / `.pyc` files per dependency.
 * Pure with respect to `workerRoot`: reads the filesystem, writes nothing.
 *
 * @param {string} workerRoot directory containing worker.py and lib/site-packages
 * @returns {{root: string, py: number, pyc: number, packages: Record<string, {py: number, pyc: number}>}}
 */
export function collectWorkerPycStats(workerRoot) {
  const packages = {};
  const bucket = (name) => (packages[name] ??= { py: 0, pyc: 0 });
  let py = 0;
  let pyc = 0;
  const stack = [workerRoot];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const isPy = entry.name.endsWith(".py");
      const isPyc = entry.name.endsWith(".pyc");
      if (!isPy && !isPyc) continue;
      if (isPy) py += 1;
      else pyc += 1;
      const pkg = packageOf(relative(workerRoot, full));
      if (!pkg) continue;
      const target = bucket(pkg);
      if (isPy) target.py += 1;
      else target.pyc += 1;
    }
  }
  return { root: workerRoot, py, pyc, packages };
}

function ratioOf(pyc, py) {
  return py === 0 ? 0 : pyc / py;
}

/**
 * Judge the Worker dependency bytecode coverage.
 *
 * The startup surface excludes optional packages that are intentionally not
 * compiled on Windows. `openai` is always checked explicitly because it is on
 * the startup import chain; compiling it is the data-driven Windows
 * optimisation this gate protects.
 *
 * @param {{py: number, pyc: number, packages: Record<string, {py: number, pyc: number}>}} stats
 * @param {{minRatio?: number}} [options]
 * @returns {{ok: boolean, reason: string, ratio: number, startup: {py: number, pyc: number, ratio: number}, optionalPackages: Record<string, {py: number, pyc: number}>}}
 */
export function workerPycVerdict(stats, { minRatio = WORKER_PYC_MIN_RATIO } = {}) {
  const pct = (n) => `${(n * 100).toFixed(1)}%`;
  const packages = stats?.packages ?? {};
  const optionalPackages = Object.fromEntries(
    WORKER_OPTIONAL_PACKAGES.map((name) => [name, packages[name] ?? { py: 0, pyc: 0 }]),
  );
  const optionalPy = Object.values(optionalPackages).reduce((sum, entry) => sum + entry.py, 0);
  const optionalPyc = Object.values(optionalPackages).reduce((sum, entry) => sum + entry.pyc, 0);
  const startup = {
    py: Math.max(0, (stats?.py ?? 0) - optionalPy),
    pyc: Math.max(0, (stats?.pyc ?? 0) - optionalPyc),
  };
  startup.ratio = ratioOf(startup.pyc, startup.py);
  const fail = (reason) => ({ ok: false, reason, ratio: startup.ratio, startup, optionalPackages });
  if (!stats || stats.py === 0) {
    return fail("the Worker tree walk counted 0 .py files, so this measurement measured nothing");
  }
  if (startup.py === 0) {
    return fail("the Worker startup dependency surface counted 0 .py files");
  }
  if (startup.ratio < minRatio) {
    return fail(
      `only ${pct(startup.ratio)} of the Worker startup dependencies have bytecode ` +
        `(${startup.pyc} .pyc for ${startup.py} .py, limit ${pct(minRatio)}; ` +
        `optional packages excluded: ${WORKER_OPTIONAL_PACKAGES.join(", ")})`,
    );
  }
  for (const name of WORKER_STARTUP_PACKAGES) {
    const entry = packages[name] ?? { py: 0, pyc: 0 };
    if (entry.py === 0) return fail(`Worker startup dependency ${name} was not found in the packaged tree`);
    const ratio = ratioOf(entry.pyc, entry.py);
    if (ratio < minRatio) {
      return fail(
        `Worker startup dependency ${name} has only ${entry.pyc} .pyc for ${entry.py} .py ` +
          `(${pct(ratio)}, limit ${pct(minRatio)})`,
      );
    }
  }
  return { ok: true, reason: "", ratio: startup.ratio, startup, optionalPackages };
}

/**
 * Bundlers skip bytecode for packages the Worker does not import at startup
 * so package size and extraction stay smaller. Matches Windows `worker/lib`
 * and POSIX `worker/site-packages`; openai is always startup code.
 */
export const WORKER_OPTIONAL_BYTECODE_EXCLUDE = String.raw`[/\\]worker[/\\](?:lib|site-packages)[/\\](?:anthropic|transformers)(?:[/\\]|$)`;
/** Kept as an alias for callers/tests that named the Windows exclusion. */
export const WORKER_WINDOWS_BYTECODE_EXCLUDE = WORKER_OPTIONAL_BYTECODE_EXCLUDE;

/**
 * Runtime-neutral prefix stored in pyc `co_filename` instead of the build
 * cache stage path (which is renamed/deleted after the bundle is cached).
 */
export const WORKER_COMPILE_PREFIX = "hyperbot/worker";

/**
 * Normalize a Worker compile root and return the compileall flags that keep
 * build-machine paths out of shipped `.pyc` filenames. `-p` is paired with
 * `-s`; compileall writes `hyperbot/worker/...` co_filenames, which remain
 * valid after the bundle is moved to its install location. `-f` forces a
 * rewrite even if an upstream wheel step already produced unchecked or
 * build-path-bearing bytecode.
 */
export function workerCompileOptions(workerRoot) {
  const root = isAbsolute(workerRoot) ? workerRoot : resolve(workerRoot);
  return {
    root,
    args: ["-f", "-s", root, "-p", WORKER_COMPILE_PREFIX],
  };
}

/**
 * Build the target-interpreter compileall invocation for a Worker tree.
 * `payloadCompileEnv` removes PYTHONPYCACHEPREFIX so bytecode cannot be
 * silently redirected outside the payload (W25).
 */
export function workerCompilePlan({
  workerRoot,
  python,
  env = process.env,
  warn = () => {},
} = {}) {
  const { root, args: normalizeArgs } = workerCompileOptions(workerRoot);
  return {
    command: python,
    args: [
      "-m", "compileall", "-q", "--invalidation-mode", "checked-hash",
      ...normalizeArgs,
      "-x", WORKER_OPTIONAL_BYTECODE_EXCLUDE,
      root,
    ],
    env: payloadCompileEnv(env, { warn }),
  };
}

function collectPycStats(root) {
  let files = 0;
  let bytes = 0;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && entry.name.endsWith(".pyc")) {
        try {
          bytes += statSync(full).size;
        } catch {
          // The entry may have disappeared while walking; count it anyway.
        }
        files += 1;
      }
    }
  }
  return { files, bytes };
}

/**
 * Delete any pre-existing bytecode under intentionally excluded packages.
 * `compileall -x` skips excluded files without deleting existing `.pyc`, so
 * an upstream `UV_COMPILE_BYTECODE=1` install (Dockerfile sets it globally)
 * could otherwise leave optional packages with build-stage paths beside the
 * normalized startup bytecode. Sources stay intact.
 */
export function removeExcludedWorkerBytecode(workerRoot, packages = WORKER_OPTIONAL_PACKAGES) {
  let files = 0;
  let bytes = 0;
  let directories = 0;
  for (const layout of ["site-packages", "lib"]) {
    for (const name of packages) {
      const packageRoot = join(workerRoot, layout, name);
      if (!existsSync(packageRoot)) continue;
      const stack = [packageRoot];
      while (stack.length) {
        const dir = stack.pop();
        let entries;
        try {
          entries = readdirSync(dir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const entry of entries) {
          const full = join(dir, entry.name);
          if (entry.isDirectory()) {
            if (entry.name === "__pycache__") {
              const nested = collectPycStats(full);
              files += nested.files;
              bytes += nested.bytes;
              rmSync(full, { recursive: true, force: true });
              directories += 1;
            } else {
              stack.push(full);
            }
          } else if (entry.isFile() && entry.name.endsWith(".pyc")) {
            try {
              bytes += statSync(full).size;
            } catch {
              // Ignore a racing removal and still drop the file.
            }
            rmSync(full, { force: true });
            files += 1;
          }
        }
      }
    }
  }
  return { files, bytes, directories };
}

/**
 * Precompile the embedded Worker with the target interpreter and gate its
 * bytecode coverage. Used by the shared Linux binary/container bundler path;
 * Windows desktop installers keep their own compile step/exclusions in
 * assemble-backend.mjs.
 *
 * `execFileSyncImpl` is injectable for unit tests.
 */
export function precompileWorkerBytecode({
  workerRoot,
  python,
  env = process.env,
  warn = () => {},
  execFileSyncImpl = execFileSync,
  log = (line) => console.log(line),
} = {}) {
  if (!workerRoot || !python) throw new Error("precompileWorkerBytecode requires workerRoot and python");
  const cleaned = removeExcludedWorkerBytecode(workerRoot);
  if (cleaned.files > 0) {
    log(`[hyperbot-bundle] removed ${cleaned.files} excluded optional .pyc files (${(cleaned.bytes / 1024 / 1024).toFixed(1)} MiB) before Worker bytecode precompile`);
  }
  const plan = workerCompilePlan({ workerRoot, python, env, warn });
  try {
    execFileSyncImpl(plan.command, plan.args, {
      env: plan.env,
      windowsHide: true,
      stdio: "pipe",
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (error) {
    const detail = [error?.stdout, error?.stderr]
      .filter(Boolean)
      .map((chunk) => (Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk)))
      .join("\n")
      .trim();
    throw new Error(
      `Hyperbot Worker bytecode precompile failed for ${workerRoot}: ${detail || error?.message || String(error)}`,
    );
  }
  const stats = collectWorkerPycStats(workerRoot);
  const verdict = workerPycVerdict(stats);
  log(`[hyperbot-bundle] Worker bytecode check: ${formatWorkerPycStats(stats, verdict)}`);
  if (!verdict.ok) {
    throw new Error(`Hyperbot Worker bytecode gate failed for ${workerRoot}: ${verdict.reason}`);
  }
  return { stats, verdict };
}

/** One-line human summary for build logs and verify-packaged-hyperbot. */
export function formatWorkerPycStats(stats, verdict) {
  const pct = (pyc, py) => `${pyc}/${py} (${(py === 0 ? 0 : (pyc / py) * 100).toFixed(1)}%)`;
  const parts = [
    `startup ${pct(verdict.startup.pyc, verdict.startup.py)}${
      WORKER_STARTUP_PACKAGES.map((name) => {
        const entry = stats.packages?.[name] ?? { py: 0, pyc: 0 };
        return ` ${name} ${pct(entry.pyc, entry.py)}`;
      }).join("")}`,
  ];
  for (const name of WORKER_OPTIONAL_PACKAGES) {
    const entry = stats.packages?.[name];
    if (!entry || entry.py === 0) continue;
    parts.push(`optional ${name} ${pct(entry.pyc, entry.py)}`);
  }
  return parts.join(", ");
}

/** Parse the optional detail fields emitted on the Worker imports stage line. */
export function parseWorkerPycDetail(detail) {
  if (typeof detail !== "string") return null;
  const match = /(?:^|\s)deps=(\d+) pyc_hits=(\d+) pyc_misses=(\d+) openai_modules=(\d+) openai_hits=(\d+) openai_misses=(\d+)(?:\s|$)/.exec(detail);
  if (!match) return null;
  const [, deps, pycHits, pycMisses, openaiModules, openaiHits, openaiMisses] = match;
  return {
    deps: Number(deps),
    pycHits: Number(pycHits),
    pycMisses: Number(pycMisses),
    openaiModules: Number(openaiModules),
    openaiHits: Number(openaiHits),
    openaiMisses: Number(openaiMisses),
  };
}
