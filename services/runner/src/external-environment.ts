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
import { constants, existsSync } from "node:fs";
import { access, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { promisify } from "node:util";

import {
  externalEnvironmentSupport,
  type ExternalEnvironmentDetails,
  type ExternalEnvironmentPackage,
  type ExternalEnvironmentPlatform,
  type ExternalEnvironmentValidationResult,
} from "@sciencediscovery/schema";

const execFileAsync = promisify(execFile);

/** The version the product recommends, not a hard floor (see #2252 decisions). */
export const RECOMMENDED_PYTHON = "3.12";

const HOST_PROBE_TIMEOUT_MS = 5_000;
const SANDBOX_PROBE_TIMEOUT_MS = 10_000;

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
  platform: ExternalEnvironmentPlatform;
}

export interface ExternalEnvironmentProbeOptions {
  /** Linux bubblewrap path; when absent the host probe still runs. */
  bwrapPath?: string;
  platform?: string;
  timeoutMs?: number;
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
  if (!isAbsolute(inputPath)) {
    throw new Error(`Interpreter path must be absolute: ${inputPath}`);
  }
  const platformName = externalPlatformName(platform);
  if (platformName === "windows" && /^[\\/]{2}/u.test(inputPath)) {
    throw new Error("Network (UNC) interpreter paths are not supported; copy the environment to a local disk");
  }

  // Normalize the path but keep the final symlink. `python -m venv` makes
  // `bin/python` a symlink to the base interpreter; executing the resolved
  // target would silently leave the venv.
  let interpreterPath = resolve(inputPath);
  const inputStats = await stat(interpreterPath).catch(() => undefined);
  if (!inputStats) throw new Error(`Interpreter path does not exist: ${inputPath}`);
  if (inputStats.isDirectory()) {
    const candidate = platformName === "windows"
      ? resolve(interpreterPath, "python.exe")
      : resolve(interpreterPath, "bin", "python");
    const candidateStats = await stat(candidate).catch(() => undefined);
    if (!candidateStats) {
      throw new Error(
        platformName === "windows"
          ? `This directory has no python.exe; choose the environment root or its python.exe: ${interpreterPath}`
          : `This directory has no bin/python; choose the environment root or its bin/python: ${interpreterPath}`,
      );
    }
    interpreterPath = candidate;
  }
  const interpreterStats = await stat(interpreterPath);
  if (!interpreterStats.isFile()) {
    throw new Error(`Interpreter path is not a file: ${interpreterPath}`);
  }
  if (platformName === "windows" && (interpreterStats.size === 0 || isReparsePoint(interpreterStats))) {
    throw new Error("This looks like the Microsoft Store python.exe alias, not a real interpreter");
  }
  if (platformName !== "windows") {
    try {
      await access(interpreterPath, constants.X_OK);
    } catch {
      throw new Error(`Interpreter is not executable: ${interpreterPath}`);
    }
  }

  const directory = dirname(interpreterPath);
  const prefixPath = platformName === "windows"
    ? dirname(interpreterPath)
    : basename(directory) === "bin" ? dirname(directory) : directory;
  const isConda = await pathExists(resolve(prefixPath, "conda-meta"));
  const isVenv = await pathExists(resolve(prefixPath, "pyvenv.cfg"));
  if (!isConda && !isVenv) {
    throw new Error(
      "This interpreter is not inside a venv or conda environment "
      + "(no pyvenv.cfg or conda-meta directory). Choose the environment's python executable.",
    );
  }
  return { inputPath, interpreterPath, platform: platformName, prefixPath };
}

/** Stable identity for audit; changes only when path, version, platform or arch changes. */
export function externalEnvironmentProvenanceId(
  interpreterPath: string,
  pythonVersion: string,
  platform: ExternalEnvironmentPlatform,
  architecture: string,
): string {
  const hash = createHash("sha256")
    .update([interpreterPath, pythonVersion, platform, architecture].join("\u0000"))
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
  return { hash: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, size: bytes.length };
}

/**
 * Save-time validation. The host probe reports version and packages; on Linux a
 * second probe runs inside bubblewrap with the environment mounted read-only,
 * so "valid" means execution will not fail on a missing bind.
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

  let inventory: HostProbeOutput;
  try {
    inventory = await probeOnHost(location, options.timeoutMs ?? HOST_PROBE_TIMEOUT_MS);
  } catch (error) {
    return invalid(location.inputPath, platform, errorMessage(error), checkedAt);
  }
  const pythonVersion = typeof inventory.version === "string" ? inventory.version : "";
  if (!/^\d+\.\d+/u.test(pythonVersion)) {
    return invalid(location.inputPath, platform, "The interpreter did not report a valid Python version", checkedAt);
  }
  const architecture = typeof inventory.machine === "string" && inventory.machine.trim()
    ? inventory.machine.trim()
    : process.arch;
  const packages = parsePackages(inventory.packages);

  if (platform === "linux" && options.bwrapPath) {
    try {
      await probeInSandbox(location, options.bwrapPath, options.timeoutMs ?? SANDBOX_PROBE_TIMEOUT_MS);
    } catch (error) {
      return invalid(
        location.inputPath,
        platform,
        `The sandbox cannot execute this interpreter read-only: ${errorMessage(error)}`,
        checkedAt,
      );
    }
  }

  const warning = versionWarning(pythonVersion);
  return {
    ...(warning ? { warning } : {}),
    architecture,
    checkedAt,
    inputPath: location.inputPath,
    interpreterPath: location.interpreterPath,
    packages,
    platform,
    prefixPath: location.prefixPath,
    pythonVersion,
    status: warning ? "warning" : "valid",
  };
}

async function probeOnHost(location: ExternalInterpreterLocation, timeoutMs: number): Promise<HostProbeOutput> {
  let stdout: string;
  try {
    const result = await execFileAsync(location.interpreterPath, ["-I", "-c", INVENTORY_SCRIPT], {
      encoding: "utf8",
      env: {
        ...process.env,
        ...(await pathExists(resolve(location.prefixPath, "conda-meta")) ? { CONDA_PREFIX: location.prefixPath } : {}),
        PYTHONNOUSERSITE: "1",
      },
      killSignal: "SIGTERM",
      maxBuffer: 8 * 1024 * 1024,
      timeout: timeoutMs,
    });
    stdout = result.stdout;
  } catch (error) {
    const detail = error as { code?: unknown; killed?: unknown; stderr?: unknown; stdout?: unknown };
    if (detail.killed) throw new Error(`The interpreter did not answer within ${timeoutMs / 1000}s`);
    const stderr = typeof detail.stderr === "string" ? detail.stderr.trim() : "";
    throw new Error(
      stderr
        ? `The interpreter could not run python -c: ${stderr.split("\n").slice(-3).join(" ")}`
        : `The interpreter could not run python -c (exit ${String(detail.code ?? "unknown")})`,
    );
  }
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
async function probeInSandbox(location: ExternalInterpreterLocation, bwrapPath: string, timeoutMs: number): Promise<void> {
  const path = [resolve(location.prefixPath, "bin"), "/usr/bin", "/bin"].join(":");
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
    ...hostFiles,
    "--symlink", "usr/bin", "/bin",
    "--symlink", "usr/lib", "/lib",
    "--symlink", "usr/lib64", "/lib64",
    "--proc", "/proc",
    "--dev", "/dev",
    "--tmpfs", "/tmp",
    "--ro-bind", location.prefixPath, location.prefixPath,
    "--chdir", "/tmp",
    "--clearenv",
    "--setenv", "PATH", path,
    "--setenv", "HOME", "/tmp",
    "--setenv", "PYTHONNOUSERSITE", "1",
    location.interpreterPath, "-I", "-c", "print('ok')",
  ];
  try {
    await execFileAsync(bwrapPath, args, {
      encoding: "utf8",
      killSignal: "SIGTERM",
      maxBuffer: 1024 * 1024,
      timeout: timeoutMs,
    });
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
