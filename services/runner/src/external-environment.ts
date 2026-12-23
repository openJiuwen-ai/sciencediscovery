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

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, existsSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { access, readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, posix, resolve, sep, win32 } from "node:path";
import { promisify } from "node:util";

import {
  externalEnvironmentSupport,
  type ExternalEnvironmentDetails,
  type ExternalEnvironmentFlavor,
  type ExternalEnvironmentPackage,
  type ExternalEnvironmentPlatform,
  type ExternalEnvironmentValidationResult,
} from "@sciencediscovery/schema";

import { hostInterpreterMaskArguments } from "./host-interpreter-mask.js";
import { buildSeatbeltProfile } from "./seatbelt.js";

const execFileAsync = promisify(execFile);

/** The version the product recommends, not a hard floor (see #2252 decisions). */
export const RECOMMENDED_PYTHON = "3.12";

const SANDBOX_PROBE_TIMEOUT_MS = 10_000;

/** Windows refuses paths at/over MAX_PATH unless long paths are enabled. */
export const WINDOWS_MAX_PATH = 260;

export type ExternalPlatformPath = typeof posix;

/**
 * Runs inside the selected interpreter. Kept on one line so the argv never
 * depends on shell quoting; `-I` keeps PYTHON* variables and user site out.
 */
const INVENTORY_SCRIPT = [
  "import json,platform,sys",
  "import importlib.metadata as m",
  "packages=[]",
  "for d in m.distributions():",
  "    try:",
  "        name=(d.metadata['Name'] or '').strip()",
  "        version=d.version or ''",
  "    except Exception:",
  "        continue",
  "    if name: packages.append({'name':name,'version':version})",
  "print(json.dumps({'version':platform.python_version(),'platform':sys.platform,'machine':platform.machine(),'executable':sys.executable,'packages':sorted(packages,key=lambda p:p['name'].lower())}))",
].join("\n");

export interface ExternalInterpreterLocation {
  inputPath: string;
  interpreterPath: string;
  prefixPath: string;
  flavor: ExternalEnvironmentFlavor;
  platform: ExternalEnvironmentPlatform;
}

export interface ExternalEnvironmentProbeOptions {
  /** Linux bubblewrap executable; the probe runs inside it and refuses without it. */
  bwrapPath?: string;
  /** macOS sandbox-exec; the probe runs under a read-only Seatbelt profile. */
  seatbeltPath?: string;
  platform?: string;
  timeoutMs?: number;
}

/** Windows-style path handling; POSIX rules everywhere else. */
function platformPaths(platform: ExternalEnvironmentPlatform): ExternalPlatformPath {
  return platform === "windows" ? win32 : posix;
}

/**
 * Where an environment root keeps its interpreter, in probe order.
 *
 * Windows has two layouts: conda puts `python.exe` at the root, while
 * `python -m venv` (and uv) puts it under `Scripts\`; the root itself must
 * also be accepted. POSIX environments use `bin/python`.
 */
export function externalInterpreterCandidates(
  environmentRoot: string,
  platform: ExternalEnvironmentPlatform,
): string[] {
  const paths = platformPaths(platform);
  return platform === "windows"
    ? [paths.resolve(environmentRoot, "python.exe"), paths.resolve(environmentRoot, "Scripts", "python.exe")]
    : [paths.resolve(environmentRoot, "bin", "python")];
}

/** The primary interpreter location for the platform (the first candidate). */
export function externalInterpreterCandidate(
  environmentRoot: string,
  platform: ExternalEnvironmentPlatform,
): string {
  return externalInterpreterCandidates(environmentRoot, platform)[0]!;
}

/**
 * The environment root for an interpreter path. A venv keeps `pyvenv.cfg` and
 * `conda-meta` one level above `bin`/`Scripts`, never inside it.
 */
export function externalPrefixPath(
  interpreterPath: string,
  platform: ExternalEnvironmentPlatform,
): string {
  const paths = platformPaths(platform);
  const directory = paths.dirname(interpreterPath);
  if (platform === "windows") {
    return paths.basename(directory).toLowerCase() === "scripts" ? paths.dirname(directory) : directory;
  }
  return paths.basename(directory) === "bin" ? paths.dirname(directory) : directory;
}

/**
 * The runtime tree a venv's interpreter symlinks into.
 *
 * A venv keeps only `bin/python` as a link, so binding the environment prefix
 * alone is not enough: `execve` resolves the link to a base interpreter and
 * its standard library outside the prefix (uv, pyenv, asdf, a system Python).
 * The sandbox must mount that tree too, read-only.
 *
 * Returns undefined when the base already lives where the sandbox mounts or
 * reads (the prefix itself, /usr, /bin or the macOS toolchain roots), so
 * managed and system-Python environments keep their existing bind set.
 */
export function externalRuntimeRoot(interpreterPath: string, prefixPath: string): string | undefined {
  return externalRuntimeRoots(interpreterPath, prefixPath)[0];
}

/**
 * Every runtime tree the sandbox has to reach for one external interpreter.
 *
 * Two paths can differ. `realpath` resolves uv's versioned directory, while
 * the venv's `bin/python3.12` link literally names a sibling alias
 * (`cpython-3.12-…`) that is itself a symlink. Binding only the resolved tree
 * leaves the alias missing in the sandbox, so the link chain still breaks;
 * bind both when they differ.
 */
export function externalRuntimeRoots(interpreterPath: string, prefixPath: string): string[] {
  const roots = new Set<string>();
  try {
    const resolved = runtimeRootFrom(hostInterpreterRoot(realpathSync(interpreterPath)), prefixPath);
    if (resolved) roots.add(resolved);
  } catch {
    // A missing or unreadable interpreter is reported by the probe itself.
  }
  for (const linked of [linkedRuntimeRoot(interpreterPath), ...pyvenvRuntimeRoots(prefixPath)]) {
    if (linked && !coveredRuntimeRoot(linked, prefixPath)) roots.add(linked);
  }
  return [...roots];
}

/**
 * The tree an interpreter needs beyond its prefix. A POSIX venv keeps the
 * binary at `<prefix>/bin/python` so the tree is the parent of `bin`; a
 * Windows interpreter (conda `...\envs\foo\python.exe`, a plain
 * `C:\Python311\python.exe`) sits directly inside its tree, so granting the
 * parent would hand the sandbox the whole drive (review F2: on Windows
 * `dirname(dirname("C:\Python311\python.exe"))` is `C:\`).
 */
export function hostInterpreterRoot(interpreterPath: string): string {
  const windowsPath = /^[a-zA-Z]:[\\/]|^\\\\/u.test(interpreterPath);
  const binaryDirectory = windowsPath ? win32.dirname(interpreterPath) : dirname(interpreterPath);
  if (windowsPath) {
    // Windows layout: python.exe sits in the prefix root itself (envs/foo,
    // Python311). The binary's own directory is the tree to grant.
    return binaryDirectory;
  }
  return dirname(binaryDirectory);
}

/**
 * Resolve a bare interpreter name (`python`, the fallback when no
 * `SCIENCE_AGENT_PYTHON_PATH` is configured) to the tree it lives in on a
 * Windows PATH, so an AppContainer launch can grant that tree read-only
 * (review F2). The Store alias stubs under `Microsoft\WindowsApps` are skipped:
 * granting them would hand the sandbox an alias directory instead of a real
 * interpreter. `exists` is injectable so the lookup is testable off Windows.
 */
export function interpreterTreeFromPath(
  name: string,
  pathEnv: string | undefined,
  exists: (path: string) => boolean = existsSync,
): string | undefined {
  if (!pathEnv || isAbsolute(name) || /^[a-zA-Z]:[\\/]/u.test(name)) return undefined;
  const names = /\.(?:exe|com)$/iu.test(name) ? [name] : [`${name}.exe`, name];
  for (const raw of pathEnv.split(";")) {
    const dir = raw.trim().replace(/^"|"$/gu, "");
    if (!dir || /(?:^|[\\/])microsoft[\\/]windowsapps(?:[\\/]|$)/iu.test(dir)) continue;
    for (const candidate of names) {
      const file = win32.resolve(dir, candidate);
      if (exists(file)) return hostInterpreterRoot(file);
    }
  }
  return undefined;
}

/**
 * The base a venv records in `pyvenv.cfg`. A `--copies` venv has a regular
 * file at `bin/python`, so there is no link to follow; `home` and
 * `executable` still name the base, and they also give uv's alias without
 * relying on the link chain.
 */
function pyvenvRuntimeRoots(prefixPath: string): string[] {
  let config: string;
  try {
    config = readFileSync(resolve(prefixPath, "pyvenv.cfg"), "utf8");
  } catch {
    return [];
  }
  const value = (name: string) => config.match(new RegExp(`^${name}\\s*=\\s*(.+)$`, "mu"))?.[1]?.trim();
  const roots: string[] = [];
  const home = value("home");
  if (home) roots.push(pyvenvHomeRoot(resolve(home)));
  const executable = value("executable");
  if (executable) roots.push(hostInterpreterRoot(resolve(executable)));
  return roots;
}

/**
 * The base tree named by pyvenv.cfg `home`. Unlike `executable` (the base
 * interpreter file), `home` is a directory: `<base>/bin` on POSIX and the base
 * install root on Windows. Passing it to `hostInterpreterRoot` would strip one
 * level too many on POSIX and mount the parent of the base tree.
 */
function pyvenvHomeRoot(home: string): string {
  if (/^[a-zA-Z]:[\\/]/u.test(home)) return home;
  return basename(home) === "bin" ? dirname(home) : home;
}

function linkedRuntimeRoot(interpreterPath: string): string | undefined {
  let current = interpreterPath;
  for (let depth = 0; depth < 8; depth++) {
    let target: string;
    try {
      target = readlinkSync(current);
    } catch {
      return undefined;
    }
    if (isAbsolute(target)) return hostInterpreterRoot(target);
    current = resolve(dirname(current), target);
  }
  return undefined;
}

function runtimeRootFrom(root: string, prefixPath: string): string | undefined {
  return coveredRuntimeRoot(root, prefixPath) ? undefined : root;
}

function coveredRuntimeRoot(root: string, prefixPath: string): boolean {
  if (!root || root === "/" || /^[a-zA-Z]:[\\/]$/u.test(root)) return true;
  // A root that merely contains the prefix is not covered: the ancestors of a
  // pyenv-virtualenv prefix are exactly the tree its link points into.
  if (root === prefixPath || root.startsWith(prefixPath + sep)) return true;
  // Already mounted as /usr, or read by the macOS profile.
  for (const covered of ["/usr", "/bin", "/opt/homebrew", "/System", "/Library"]) {
    if (root === covered || root.startsWith(covered + sep)) return true;
  }
  return false;
}

/** True when Windows would refuse the path without long-path support. */
export function windowsPathExceedsLimit(path: string): boolean {
  return path.length >= WINDOWS_MAX_PATH;
}

/** Windows paths are case-insensitive, so identity and coalescing key on that. */
export function externalPathKey(interpreterPath: string, platform: ExternalEnvironmentPlatform): string {
  return platform === "windows" ? interpreterPath.toLowerCase() : interpreterPath;
}

/**
 * An App Execution Alias lives under WindowsApps. When Store Python is not
 * installed the alias points at nothing, so `stat` fails before the size and
 * reparse-point checks can see it; this test runs on the path alone.
 */
function isWindowsStoreAliasPath(interpreterPath: string): boolean {
  return interpreterPath.replace(/\//gu, "\\").toLowerCase().includes("\\microsoft\\windowsapps\\");
}

const WINDOWS_STORE_ALIAS_MESSAGE = "This looks like the Microsoft Store python.exe alias, not a real interpreter; "
  + "choose the environment's python.exe instead";

/** The Microsoft Store's app-execution alias rather than a real interpreter. */
function isWindowsStoreAlias(interpreterPath: string, size: number): boolean {
  return size === 0 || isWindowsStoreAliasPath(interpreterPath);
}

const SYSTEM_PYTHON_PREFIXES = new Set([
  "/", "/bin", "/lib", "/lib64", "/Library", "/opt/homebrew", "/opt/local",
  "/sbin", "/System", "/usr", "/usr/local",
]);

/**
 * A self-contained Python installation (python-build-standalone, a pyenv
 * version, a Windows SDK or framework build) has no venv/conda marker but
 * carries the standard library inside its prefix. System prefixes stay out:
 * binding `/usr` or a Homebrew root is the case this feature deliberately
 * refuses.
 */
async function isStandalonePythonInstall(
  prefixPath: string,
  platform: ExternalEnvironmentPlatform,
): Promise<boolean> {
  const paths = platformPaths(platform);
  if (platform === "windows") {
    if (await pathExists(paths.resolve(prefixPath, "Lib", "os.py"))) return true;
    const entries = await readdir(prefixPath).catch(() => []);
    return entries.some((entry) => /^python\d+\.zip$/iu.test(entry));
  }
  const normalized = paths.resolve(prefixPath);
  // Canonicalize before comparing against the blocked roots so a symlink
  // such as /opt/python -> /usr cannot smuggle the system Python in.
  const real = await realpath(normalized).catch(() => normalized);
  if (SYSTEM_PYTHON_PREFIXES.has(normalized) || SYSTEM_PYTHON_PREFIXES.has(real)) return false;
  for (const libdir of ["lib", "lib64"]) {
    const base = paths.resolve(real, libdir);
    const entries = await readdir(base).catch(() => []);
    for (const entry of entries) {
      // Free-threaded and debug builds carry an ABI suffix (python3.13t).
      if (!/^python\d+\.\d+[a-z]*$/u.test(entry)) continue;
      if (await pathExists(paths.resolve(base, entry, "os.py"))) return true;
    }
  }
  return false;
}

/** A POSIX prefix may ship `bin/python3.12` without a `bin/python` alias. */
async function posixVersionedInterpreter(environmentRoot: string): Promise<string | undefined> {
  const bin = resolve(environmentRoot, "bin");
  const entries = await readdir(bin).catch(() => []);
  for (const entry of entries.filter((name) => /^python\d+(?:\.\d+)?[a-z]*$/u.test(name)).sort()) {
    const candidate = resolve(bin, entry);
    const stats = await stat(candidate).catch(() => undefined);
    if (stats?.isFile()) return candidate;
  }
  return undefined;
}

interface HostProbeOutput {
  executable?: unknown;
  machine?: unknown;
  packages?: unknown;
  platform?: unknown;
  version?: unknown;
}

/**
 * Map `process.platform` onto the vocabulary the schema and UI use.
 */
export function externalPlatformName(platform: string): ExternalEnvironmentPlatform {
  if (platform === "darwin") return "macos";
  if (platform === "win32") return "windows";
  return "linux";
}

function invalid(
  inputPath: string,
  platform: ExternalEnvironmentPlatform,
  error: string,
  checkedAt: string,
): ExternalEnvironmentValidationResult {
  return { checkedAt, error, inputPath, platform, status: "invalid" };
}

/**
 * Resolve the user's path to the interpreter that will actually run.
 *
 * Accepts either the interpreter itself or the environment root. A root without
 * `bin/python` (Windows: `python.exe`) is named instead of guessed at. The
 * environment must be a venv or conda environment: this release deliberately
 * does not bind a bare system interpreter whose prefix would be `/usr`.
 */
export async function resolveExternalInterpreter(
  input: string,
  platform: string,
): Promise<ExternalInterpreterLocation> {
  const inputPath = input.trim();
  if (!inputPath) throw new Error("Interpreter path cannot be empty");
  if (/^~(?:\/|\\|$)/u.test(inputPath)) {
    throw new Error("Enter an absolute path; ~ is not expanded");
  }
  const platformName = externalPlatformName(platform);
  const paths = platformPaths(platformName);
  if (!paths.isAbsolute(inputPath)) {
    throw new Error(`Interpreter path must be absolute: ${inputPath}`);
  }
  if (platformName === "windows" && /^[\\/]{2}/u.test(inputPath)) {
    throw new Error("Network (UNC) interpreter paths are not supported; copy the environment to a local disk");
  }

  // Normalize the path but keep the final symlink. `python -m venv` makes
  // `bin/python` a symlink to the base interpreter; executing the resolved
  // target would silently leave the venv.
  let interpreterPath = paths.resolve(inputPath);
  if (platformName === "windows" && windowsPathExceedsLimit(interpreterPath)) {
    throw new Error(
      `This path is ${interpreterPath.length} characters, over the Windows limit of ${WINDOWS_MAX_PATH}; `
      + "move the environment to a shorter directory",
    );
  }
  if (platformName === "windows" && isWindowsStoreAliasPath(interpreterPath)) {
    throw new Error(WINDOWS_STORE_ALIAS_MESSAGE);
  }
  const inputStats = await stat(interpreterPath).catch(() => undefined);
  if (!inputStats) throw new Error(`Interpreter path does not exist: ${inputPath}`);
  if (inputStats.isDirectory()) {
    let found: string | undefined;
    for (const candidate of externalInterpreterCandidates(interpreterPath, platformName)) {
      const candidateStats = await stat(candidate).catch(() => undefined);
      if (candidateStats?.isFile()) { found = candidate; break; }
    }
    if (!found && platformName !== "windows") found = await posixVersionedInterpreter(interpreterPath);
    if (!found) {
      throw new Error(
        platformName === "windows"
          ? `This directory has no python.exe; choose the environment root or its python.exe: ${interpreterPath}`
          : `This directory has no bin/python or bin/python3.x; choose the environment root or its interpreter: ${interpreterPath}`,
      );
    }
    interpreterPath = found;
  }
  if (platformName === "windows" && windowsPathExceedsLimit(interpreterPath)) {
    throw new Error(
      `The interpreter path is ${interpreterPath.length} characters, over the Windows limit of ${WINDOWS_MAX_PATH}; `
      + "move the environment to a shorter directory",
    );
  }
  const interpreterStats = await stat(interpreterPath);
  if (!interpreterStats.isFile()) {
    throw new Error(`Interpreter path is not a file: ${interpreterPath}`);
  }
  if (platformName === "windows"
    && (isWindowsStoreAlias(interpreterPath, interpreterStats.size) || isReparsePoint(interpreterStats))) {
    throw new Error(WINDOWS_STORE_ALIAS_MESSAGE);
  }
  if (platformName !== "windows") {
    try {
      await access(interpreterPath, constants.X_OK);
    } catch {
      throw new Error(`Interpreter is not executable: ${interpreterPath}`);
    }
  }

  const prefixPath = externalPrefixPath(interpreterPath, platformName);
  const isConda = await pathExists(paths.resolve(prefixPath, "conda-meta"));
  const isVenv = await pathExists(paths.resolve(prefixPath, "pyvenv.cfg"));
  let flavor: ExternalEnvironmentFlavor;
  if (isConda) flavor = "conda";
  else if (isVenv) flavor = "venv";
  else if (await isStandalonePythonInstall(prefixPath, platformName)) flavor = "standalone";
  else {
    throw new Error(
      "This interpreter is not inside a venv or conda environment, and it is not a self-contained "
      + "Python installation (no pyvenv.cfg, conda-meta, or bundled standard library). Choose the "
      + "environment's python executable, or create a venv from this interpreter.",
    );
  }
  return { flavor, inputPath, interpreterPath, platform: platformName, prefixPath };
}

/** Stable identity for audit; changes when the path, version, platform, arch or package inventory changes. */
export function externalEnvironmentProvenanceId(
  interpreterPath: string,
  pythonVersion: string,
  platform: ExternalEnvironmentPlatform,
  architecture: string,
  packages: readonly ExternalEnvironmentPackage[] = [],
): string {
  const inventory = packages.map((item) => `${item.name}\u0000${item.version}`).join("\u0001");
  const hash = createHash("sha256")
    .update([interpreterPath, pythonVersion, platform, architecture, inventory].join("\u0000"))
    .digest("hex");
  return `external-${hash.slice(0, 32)}`;
}

/** The synthetic revision id an external environment reports in execution records. */
export function externalEnvironmentRevisionId(provenanceId: string): string {
  return `external-rev-${provenanceId.replace(/^external-/u, "")}`;
}

/**
 * The immutable audit snapshot behind an external environment's synthetic
 * revision. It records what validation saw; the environment itself stays the
 * user's and is never copied into the Runner's data directory.
 */
export function externalEnvironmentSnapshot(details: ExternalEnvironmentDetails): Buffer {
  return Buffer.from(`${JSON.stringify({
    architecture: details.architecture,
    checkedAt: details.validation.checkedAt,
    inputPath: details.inputPath,
    interpreterPath: details.interpreterPath,
    packages: details.validation.packages,
    platform: details.platform,
    provenanceId: details.provenanceId,
    pythonVersion: details.pythonVersion,
  }, null, 2)}\n`);
}

export function externalEnvironmentSnapshotRef(details: ExternalEnvironmentDetails): { hash: string; size: number } {
  const bytes = externalEnvironmentSnapshot(details);
  return { hash: createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
}

/**
 * Save-time validation. The probe reports version and packages. On Windows the
 * interpreter runs directly, because there is no sandbox to run it inside; the
 * UI states that read-only reuse cannot be enforced there. On Linux a second
 * probe runs inside bubblewrap with the environment mounted read-only, so
 * "valid" means execution will not fail on a missing bind.
 */
export async function probeExternalEnvironment(
  input: string,
  options: ExternalEnvironmentProbeOptions = {},
): Promise<ExternalEnvironmentValidationResult> {
  const checkedAt = new Date().toISOString();
  const hostPlatform = options.platform ?? process.platform;
  const platform = externalPlatformName(hostPlatform);
  const support = externalEnvironmentSupport(hostPlatform);
  if (!support.supported) {
    return invalid(input.trim(), platform, support.reason ?? "External environments are not supported on this Runner", checkedAt);
  }

  let location: ExternalInterpreterLocation;
  try {
    location = await resolveExternalInterpreter(input, hostPlatform);
  } catch (error) {
    return invalid(input.trim(), platform, errorMessage(error), checkedAt);
  }

  if (platform === "windows") {
    // No sandbox exists on Windows, so validation is the execution the product
    // will perform anyway: run the already-identified interpreter with a
    // minimal environment and the same `-I` isolation.
    try {
      const inventory = await externalEnvironmentInventory(location, options.timeoutMs ?? SANDBOX_PROBE_TIMEOUT_MS);
      return validatedResult(location, platform, inventory, checkedAt);
    } catch (error) {
      return invalid(
        location.inputPath,
        platform,
        `The interpreter could not be run: ${errorMessage(error)}`,
        checkedAt,
      );
    }
  }

  if (platform === "macos") {
    // Seatbelt is path-based and enforced without mounts: the same deny-by-
    // default profile, with the environment readable and nothing writable,
    // proves the interpreter will run under the profile execution uses.
    try {
      const stdout = await probeInSeatbelt(
        location,
        options.seatbeltPath ?? "/usr/bin/sandbox-exec",
        options.timeoutMs ?? SANDBOX_PROBE_TIMEOUT_MS,
        INVENTORY_SCRIPT,
      );
      const inventory = parseInventory(stdout);
      const pythonVersion = typeof inventory.version === "string" ? inventory.version : "";
      if (!/^\d+\.\d+/u.test(pythonVersion)) {
        return invalid(location.inputPath, platform, "The interpreter did not report a valid Python version", checkedAt);
      }
      const architecture = typeof inventory.machine === "string" && inventory.machine.trim()
        ? inventory.machine.trim()
        : process.arch;
      return validatedResult(
        location,
        platform,
        { architecture, packages: parsePackages(inventory.packages), pythonVersion },
        checkedAt,
      );
    } catch (error) {
      return invalid(
        location.inputPath,
        platform,
        `The sandbox cannot execute this interpreter read-only: ${errorMessage(error)}`,
        checkedAt,
      );
    }
  }

  // The selected executable comes from the caller. Run it only inside the
  // read-only sandbox: on the host, with process.env, `validate-external`
  // would be an arbitrary execution primitive for the Runner user.
  if (platform !== "linux") {
    return invalid(input.trim(), platform, support.reason ?? "External environments are not supported on this Runner", checkedAt);
  }
  if (!options.bwrapPath) {
    return invalid(
      location.inputPath,
      platform,
      "External environments require a usable bubblewrap sandbox on this Runner",
      checkedAt,
    );
  }
  let inventory: HostProbeOutput;
  try {
    const stdout = await probeInSandbox(
      location,
      options.bwrapPath,
      options.timeoutMs ?? SANDBOX_PROBE_TIMEOUT_MS,
      INVENTORY_SCRIPT,
    );
    inventory = parseInventory(stdout);
  } catch (error) {
    return invalid(
      location.inputPath,
      platform,
      `The sandbox cannot execute this interpreter read-only: ${errorMessage(error)}`,
      checkedAt,
    );
  }
  const pythonVersion = typeof inventory.version === "string" ? inventory.version : "";
  if (!/^\d+\.\d+/u.test(pythonVersion)) {
    return invalid(location.inputPath, platform, "The interpreter did not report a valid Python version", checkedAt);
  }
  const architecture = typeof inventory.machine === "string" && inventory.machine.trim()
    ? inventory.machine.trim()
    : process.arch;
  return validatedResult(
    location,
    platform,
    { architecture, packages: parsePackages(inventory.packages), pythonVersion },
    checkedAt,
  );
}

function validatedResult(
  location: ExternalInterpreterLocation,
  platform: ExternalEnvironmentPlatform,
  inventory: { architecture: string; packages: ExternalEnvironmentPackage[]; pythonVersion: string },
  checkedAt: string,
): ExternalEnvironmentValidationResult {
  const warning = versionWarning(inventory.pythonVersion);
  return {
    ...(warning ? { warning } : {}),
    architecture: inventory.architecture,
    checkedAt,
    flavor: location.flavor,
    inputPath: location.inputPath,
    interpreterPath: location.interpreterPath,
    packages: inventory.packages,
    platform,
    prefixPath: location.prefixPath,
    pythonVersion: inventory.pythonVersion,
    status: warning ? "warning" : "valid",
  };
}

/**
 * The environment for an interpreter this Runner starts outside the sandbox.
 *
 * The child is the user's own Python, which can execute build backends,
 * `.pth` files and `sitecustomize.py`. It therefore gets an allowlist of OS
 * variables plus the paths it legitimately needs — never the Runner's
 * environment, whose credentials include the Runner API token.
 */
export function externalHostEnvironment(
  prefixPath: string,
  extra: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    const system = /^(?:SYSTEMROOT|WINDIR|SYSTEMDRIVE|COMSPEC|PATHEXT|TEMP|TMP|TMPDIR|LANG|LC_[A-Z_]+|TZ)$/i.test(name);
    const windowsProfile = process.platform === "win32"
      && /^(?:USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES(?:\(X86\))?|PROGRAMW6432)$/i.test(name);
    if (value !== undefined && (system || windowsProfile)) environment[name] = value;
  }
  if (process.env.PATH !== undefined) environment.PATH = process.env.PATH;
  const home = process.env.HOME ?? process.env.USERPROFILE;
  if (home !== undefined) environment.HOME = home;
  if (existsSync(resolve(prefixPath, "conda-meta"))) environment.CONDA_PREFIX = prefixPath;
  environment.PYTHONNOUSERSITE = "1";
  return Object.assign(environment, extra);
}

/**
 * Read the current inventory outside the sandbox. Only an authorized write
 * uses this: the interpreter was already validated, and the user asked for
 * package installation into their own environment.
 */
export async function externalEnvironmentInventory(
  location: ExternalInterpreterLocation,
  timeoutMs = 5_000,
): Promise<{ architecture: string; packages: ExternalEnvironmentPackage[]; pythonVersion: string }> {
  const paths = platformPaths(location.platform);
  // The host environment is not the interpreter's environment: drop Python's
  // own search overrides so the inventory describes the selected prefix.
  const environment: NodeJS.ProcessEnv = externalHostEnvironment(location.prefixPath);
  delete environment.PYTHONHOME;
  delete environment.PYTHONPATH;
  delete environment.PYTHONUSERBASE;
  delete environment.PYTHONSTARTUP;
  try {
    const result = await execFileAsync(location.interpreterPath, ["-I", "-c", INVENTORY_SCRIPT], {
      encoding: "utf8",
      env: {
        ...environment,
        ...(await pathExists(paths.resolve(location.prefixPath, "conda-meta")) ? { CONDA_PREFIX: location.prefixPath } : {}),
      },
      killSignal: "SIGTERM",
      maxBuffer: 8 * 1024 * 1024,
      timeout: timeoutMs,
    });
    const inventory = parseInventory(result.stdout);
    const pythonVersion = typeof inventory.version === "string" ? inventory.version : "";
    if (!/^\d+\.\d+/u.test(pythonVersion)) throw new Error("The interpreter did not report a valid Python version");
    return {
      architecture: typeof inventory.machine === "string" && inventory.machine.trim() ? inventory.machine.trim() : process.arch,
      packages: parsePackages(inventory.packages),
      pythonVersion,
    };
  } catch (error) {
    const detail = error as { killed?: unknown; stderr?: unknown };
    if (detail.killed) throw new Error(`The interpreter did not answer within ${timeoutMs / 1000}s`);
    const stderr = typeof detail.stderr === "string" ? detail.stderr.trim() : "";
    throw new Error(stderr || errorMessage(error));
  }
}

function parseInventory(stdout: string): HostProbeOutput {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    throw new Error("The interpreter did not return the expected version report");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("The interpreter did not return the expected version report");
  }
  return parsed as HostProbeOutput;
}

/**
 * A minimal bubblewrap run: the same read-only mount the execution will use,
 * without workspace or network. `--clearenv` keeps the host's Python setup out.
 */
async function probeInSandbox(
  location: ExternalInterpreterLocation,
  bwrapPath: string,
  timeoutMs: number,
  script: string,
): Promise<string> {
  const path = [resolve(location.prefixPath, "bin"), "/usr/bin", "/bin"].join(":");
  const condaPrefix = await pathExists(resolve(location.prefixPath, "conda-meta"));
  const interpreterRealpath = await realpath(location.interpreterPath).catch(() => location.interpreterPath);
  const runtimeRoots = externalRuntimeRoots(location.interpreterPath, location.prefixPath);
  const interpreterMasks = await hostInterpreterMaskArguments("/usr/bin", new Set([interpreterRealpath]));
  const hostFiles = ["/etc/passwd", "/etc/group", "/etc/ld.so.cache"]
    .filter((file) => existsSync(file))
    .flatMap((file) => ["--ro-bind", file, file]);
  const args = [
    "--die-with-parent",
    "--new-session",
    "--unshare-all",
    "--unshare-user",
    "--cap-drop", "ALL",
    "--ro-bind", "/usr", "/usr",
    ...interpreterMasks,
    ...hostFiles,
    "--symlink", "usr/bin", "/bin",
    "--symlink", "usr/lib", "/lib",
    "--symlink", "usr/lib64", "/lib64",
    "--proc", "/proc",
    "--dev", "/dev",
    "--tmpfs", "/tmp",
    ...runtimeRoots.flatMap((root) => ["--ro-bind", root, root]),
    "--ro-bind", location.prefixPath, location.prefixPath,
    "--chdir", "/tmp",
    "--clearenv",
    "--setenv", "PATH", path,
    "--setenv", "HOME", "/tmp",
    "--setenv", "PYTHONNOUSERSITE", "1",
    ...(condaPrefix ? ["--setenv", "CONDA_PREFIX", location.prefixPath] : []),
    location.interpreterPath, "-I", "-c", script,
  ];
  try {
    const result = await execFileAsync(bwrapPath, args, {
      encoding: "utf8",
      killSignal: "SIGTERM",
      maxBuffer: 8 * 1024 * 1024,
      timeout: timeoutMs,
    });
    return result.stdout;
  } catch (error) {
    const detail = error as { killed?: unknown; stderr?: unknown; message?: unknown };
    if (detail.killed) throw new Error(`sandbox probe timed out after ${timeoutMs / 1000}s`);
    const stderr = typeof detail.stderr === "string" ? detail.stderr.trim() : "";
    throw new Error(stderr || (typeof detail.message === "string" ? detail.message : "sandbox probe failed"));
  }
}

/**
 * A minimal Seatbelt run: the environment is readable and nothing is writable,
 * with no workspace and no network. The environment is built explicitly rather
 * than inherited so the host's Python setup stays out.
 */
async function probeInSeatbelt(
  location: ExternalInterpreterLocation,
  seatbeltPath: string,
  timeoutMs: number,
  script: string,
): Promise<string> {
  const runtimeRoots = externalRuntimeRoots(location.interpreterPath, location.prefixPath);
  const profile = await buildSeatbeltProfile({
    readPaths: [location.prefixPath, ...runtimeRoots],
    writePaths: [],
  });
  const condaPrefix = await pathExists(resolve(location.prefixPath, "conda-meta"));
  try {
    const result = await execFileAsync(seatbeltPath, [
      "-p", profile, location.interpreterPath, "-I", "-c", script,
    ], {
      cwd: "/",
      encoding: "utf8",
      env: {
        HOME: "/",
        PATH: [resolve(location.prefixPath, "bin"), "/usr/bin", "/bin"].join(":"),
        PYTHONNOUSERSITE: "1",
        ...(condaPrefix ? { CONDA_PREFIX: location.prefixPath } : {}),
      },
      killSignal: "SIGTERM",
      maxBuffer: 8 * 1024 * 1024,
      timeout: timeoutMs,
    });
    return result.stdout;
  } catch (error) {
    const detail = error as { killed?: unknown; stderr?: unknown; message?: unknown };
    if (detail.killed) throw new Error(`sandbox probe timed out after ${timeoutMs / 1000}s`);
    const stderr = typeof detail.stderr === "string" ? detail.stderr.trim() : "";
    throw new Error(stderr || (typeof detail.message === "string" ? detail.message : "sandbox probe failed"));
  }
}

function parsePackages(value: unknown): ExternalEnvironmentPackage[] {
  if (!Array.isArray(value)) return [];
  const packages: ExternalEnvironmentPackage[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) continue;
    const name = (entry as { name?: unknown }).name;
    const version = (entry as { version?: unknown }).version;
    if (typeof name === "string" && name.trim() && typeof version === "string") {
      packages.push({ name: name.trim(), version });
    }
    if (packages.length >= 2_000) break;
  }
  return packages;
}

function versionWarning(version: string): string | undefined {
  const match = /^(\d+)\.(\d+)/u.exec(version);
  if (!match) return undefined;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const recommended = RECOMMENDED_PYTHON.split(".").map(Number);
  if (major > recommended[0]! || (major === recommended[0] && minor >= recommended[1]!)) return undefined;
  return `Python ${version} is below the recommended ${RECOMMENDED_PYTHON}; it can still be used, but some new dependencies may not install.`;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function isReparsePoint(stats: { isSymbolicLink(): boolean }): boolean {
  return stats.isSymbolicLink();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
