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

import { createHash, randomUUID } from "node:crypto";
import { hostname, userInfo } from "node:os";
import { constants } from "node:fs/promises";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Readable, Stream } from "node:stream";
import { access, mkdir, mkdtemp, open, readdir, realpath, rm, stat, writeFile, type FileHandle } from "node:fs/promises";
import { dirname, delimiter, isAbsolute, relative, resolve, sep } from "node:path";

import {
  detectSandboxCapability,
  procMountArguments,
  type SandboxProcMode,
} from "@sciencediscovery/sandbox-capability";
import {
  DEFAULT_BOUNDARY_KILL_GRACE_MS,
  DEFAULT_BOUNDARY_TERM_GRACE_MS,
  captureExecutionBoundaryOutcome,
  terminateExecutionBoundary,
  type ExecutionLifecycle,
} from "./execution-boundary.js";
import { cleanupExecutionResource, ProcessTerminationUnverifiedError } from "./termination-resources.js";
export { ProcessTerminationUnverifiedError } from "./termination-resources.js";
import {
  SANDBOX_SKILL_EXTENSIONS_ROOT,
  SANDBOX_SKILL_PACKAGES_ROOT,
  SKILL_EXTENSIONS_ENVIRONMENT_VARIABLE,
  SKILL_EXTENSIONS_WORKSPACE_PATH,
  SKILL_PACKAGES_ENVIRONMENT_VARIABLE,
  SYSTEM_SHELL_ENVIRONMENT_REVISION_ID,
  SYSTEM_SHELL_SEATBELT_ENVIRONMENT_REVISION_ID,
  epochSandboxNetworkAccess,
  type PythonExecutionRequest,
  type PythonExecutionResult,
  type ResolvedProxy,
  type SandboxNetworkAccess,
  type SandboxKind,
  type ScientificLanguage,
  type ShellExecutionRequest,
  type NpuInventory,
  type ShellExecutionResult,
} from "@sciencediscovery/schema";

import {
  EgressBridgeUnavailableError,
  egressBridgeBindArguments,
  egressBridgeCommandPrefix,
  egressEnvironment,
  egressEnvironmentForUrl,
  resolveEgressBridge,
} from "./egress-bridge.js";
import type { EgressGatewayRegistry } from "./egress-gateway.js";
import { resolveExecutionNpu, type SandboxNpu } from "./npu-devices.js";
import { ensureSeccompFilter, type SeccompVariant } from "./seccomp.js";
import { profileKeyAllowed, sedimentableCwd, type SessionEnvProfile } from "./session-env-profile.js";
import type { EnvironmentStore } from "./environment-store.js";
import { buildSeatbeltProfile, canonicalPath, seatbeltPwdShim, seatbeltWorkspaceMapping, shimsCacheFromHost } from "./seatbelt.js";
// [windows-desktop] Windows has no SIGKILL/process-group semantics; child
// termination goes through the platform facade (posix: child.kill passthrough,
// win32: taskkill /T /F). See #482.
import { condaActivationPaths, environmentShellPath, terminateTree } from "./platform/index.js";
import { RunnerSkillPackages } from "./skill-packages.js";
import { shellFailureDiagnostic, stripShimCacheWarnings } from "./shell-diagnostics.js";

import { RUNNER_VERSION } from "./version.js";
export { RUNNER_VERSION } from "./version.js";

/**
 * The two parts of the sandbox shape this host may refuse, resolved together so
 * every launch site agrees.
 *
 * `--proc /proc` gives the sandbox its own procfs, but Docker's default
 * readonlyPaths/maskedPaths refuse the mount; the fallback binds the existing
 * `/proc` instead. `--disable-userns` forbids nested user namespaces, but it is
 * implemented by writing `user.max_user_namespaces`, which old bubblewrap does
 * not know and a read-only `/proc/sys` refuses. Both are probed for real rather
 * than guessed from a version, and the launcher preflight calls the same
 * detection, so its verdict and this one cannot disagree.
 */
export async function sandboxLaunchProfile(
  bwrapPath: string,
): Promise<{ disableUserns: boolean; procMode: SandboxProcMode }> {
  const capability = await detectSandboxCapability(bwrapPath);
  return { disableUserns: capability.disableUserns, procMode: capability.procMode };
}

/** Default workspace total quota: 10 GiB. 0 disables the quota. */
export const DEFAULT_MAX_WORKSPACE_BYTES = 10_737_418_240;
/** Default retained stdout+stderr budget. 0 disables truncation. */
export const DEFAULT_MAX_OUTPUT_BYTES = 1_073_741_824;
/** @deprecated Per-file execution quota was removed. Kept as 0 for /health. */
export const MAX_RUNNER_FILE_BYTES = 0;
/** @deprecated Prefer DEFAULT_MAX_WORKSPACE_BYTES / config.maxWorkspaceBytes. */
export const MAX_RUNNER_WORKSPACE_BYTES = DEFAULT_MAX_WORKSPACE_BYTES;
/** Product default: executions are unlimited until explicitly configured. */
export const DEFAULT_EXECUTION_TIMEOUT_MS = 0;
/**
 * How long the Runner waits for a launched process's terminal event once the
 * process itself has already been observed. `close` only fires after every
 * writer of the inherited stdio pipes is gone, so a descendant left behind by
 * the command can delay it forever; `exit` can likewise stay unobserved after
 * a kill when the process cannot be reaped. The command itself may still run
 * without a deadline (see DEFAULT_EXECUTION_TIMEOUT_MS), but a process the
 * Runner already saw end — or was told to end — must not keep the execution
 * (and the Workspace queue behind it) pending.
 */
export const DEFAULT_TERMINATION_GRACE_MS = 10_000;

/** Provenance label: no resource quotas; isolation is bubblewrap + seccomp. */
export const RESOURCE_LIMIT_MODE = "none" as const;

const OUTPUT_TRUNCATION_MARKER = (limit: number) =>
  `\n...[output truncated: exceeded ${limit} bytes; set SCIENCE_AGENT_MAX_OUTPUT_BYTES=0 to disable]...\n`;

export interface SandboxRuntimeConfig {
  bwrapPath: string;
  /** Resolved sandbox implementation. Defaults from the host platform. */
  sandboxProvider?: SandboxKind;
  /** macOS Seatbelt launcher. */
  seatbeltPath?: string;
  dataDir: string;
  /**
   * Bound on observing a process's terminal event after its own exit or after
   * a kill. Tests shorten it; production uses DEFAULT_TERMINATION_GRACE_MS.
   */
  terminationGraceMs?: number;
}

export interface ExecutorConfig extends SandboxRuntimeConfig {
  /**
   * Reads the current state of exactly the cards an execution asked for. The
   * caller supplies it so the check is a fresh probe rather than the cached
   * inventory the status surface reads. Absent on hosts without Ascend tooling
   * and in tests, where an execution that asks for no card never calls it.
   */
  npuDeviceProbe?: (requested: readonly number[]) => Promise<NpuInventory>;
  /** Packaged Python interpreter used when no managed environment is selected. */
  pythonPath?: string;
  /** Wall-clock limit for a single execution. */
  execTimeoutMs: number;
  /** Workspace total quota in bytes; 0 disables. */
  maxWorkspaceBytes: number;
  /** Combined stdout+stderr retain budget; 0 disables truncation. */
  maxOutputBytes: number;
  /**
   * [windows-desktop] operator-authorized workspace roots (in addition to
   * the data dir's projects/remote-workspaces) accepted by the workspace
   * whitelist; configured via SCIENCE_RUNNER_EXTRA_WORKSPACE_ROOTS.
   */
  extraWorkspaceRoots?: string[];
  /**
   * Closes the parent's seccomp fd after spawn has duplicated it into the
   * child. Tests hold this open so a fast bubblewrap failure lands while the
   * close is still in flight. Production closes the handle immediately and
   * does not wait for that close before observing the child.
   */
  closeSeccompFilter?: (handle: FileHandle) => Promise<void>;
}

export function executorSandboxKind(config: SandboxRuntimeConfig): SandboxKind {
  // Programmatic callers that predate multi-platform support keep the Linux
  // contract. The process entrypoint always resolves and sets the provider.
  return config.sandboxProvider ?? "bubblewrap";
}

export function executionTimeoutMs(value: number | undefined, fallback: number): number {
  const timeoutMs = value ?? fallback;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0) {
    throw new Error("Execution timeout must be a non-negative integer number of milliseconds");
  }
  return timeoutMs;
}

/**
 * Resolves the lifetime bound of one execution from the two limits that apply
 * to it: the request's value (the deployment's Execution timeout setting,
 * relayed by the API) and the Runner's own configured bound. Both are upper
 * bounds, and 0 means unlimited on either side, so the stricter positive value
 * wins and an unlimited side never removes the other side's bound.
 */
export function boundedExecutionTimeoutMs(requested: number | undefined, configured: number): number {
  const requestedLimit = executionTimeoutMs(requested, 0);
  const configuredLimit = executionTimeoutMs(configured, 0);
  return requestedLimit > 0 && configuredLimit > 0
    ? Math.min(requestedLimit, configuredLimit)
    : Math.max(requestedLimit, configuredLimit);
}

export function resolveQuotaBytes(value: number | undefined, fallback: number, label: string): number {
  const bytes = value ?? fallback;
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    throw new Error(`${label} must be a non-negative integer number of bytes`);
  }
  return bytes;
}

export function workspaceQuotaExceededMessage(limit: number): string {
  return `Workspace exceeded the ${limit} byte execution quota `
    + `(current limit from system quota settings / SCIENCE_AGENT_MAX_WORKSPACE_BYTES; set to 0 for unlimited)`;
}

export function workspaceQuotaPrecheckMessage(limit: number): string {
  return `Workspace exceeds the ${limit} byte execution quota `
    + `(current limit from system quota settings / SCIENCE_AGENT_MAX_WORKSPACE_BYTES; set to 0 for unlimited)`;
}

export async function workspaceSnapshot(workspaceRoot: string): Promise<Map<string, string>> {
  const snapshot = new Map<string, string>();

  async function visit(directory: string): Promise<void> {
    // This is a live metadata/quota scan, not the committed CAS snapshot. Writers
    // may atomically rename files or remove a child directory after enumeration.
    // A vanished child contributes no current bytes; genuine I/O/permission
    // errors and an unavailable workspace root must still stop the execution.
    const entries = await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (directory !== workspaceRoot && error.code === "ENOENT") return [];
      throw error;
    });
    for (const entry of entries) {
      const fullPath = resolve(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await visit(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;
      const metadata = await stat(fullPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (!metadata) continue;
      snapshot.set(relative(workspaceRoot, fullPath).split(sep).join("/"), `${metadata.size}:${metadata.mtimeMs}`);
    }
  }

  await visit(workspaceRoot);
  // Do not mistake removal of the whole workspace during the scan for an empty
  // workspace merely because all of its enumerated children disappeared.
  if (!(await stat(workspaceRoot)).isDirectory()) {
    throw Object.assign(new Error("Workspace root must remain a directory during the scan"), { code: "ENOTDIR", path: workspaceRoot });
  }
  return snapshot;
}

export async function workspaceUsageBytes(workspaceRoot: string): Promise<number> {
  let total = 0;
  for (const fingerprint of (await workspaceSnapshot(workspaceRoot)).values()) {
    total += Number(fingerprint.slice(0, fingerprint.indexOf(":")));
  }
  return total;
}

/** Keep the head and tail of oversized text; never throws. */
export function truncateHeadTail(text: string, maxBytes: number): string {
  if (maxBytes === 0 || Buffer.byteLength(text) <= maxBytes) return text;
  const marker = OUTPUT_TRUNCATION_MARKER(maxBytes);
  const markerBytes = Buffer.byteLength(marker);
  if (markerBytes >= maxBytes) return marker.slice(0, maxBytes);
  const budget = maxBytes - markerBytes;
  const headBudget = Math.floor(budget / 2);
  const tailBudget = budget - headBudget;
  const buffer = Buffer.from(text);
  return Buffer.concat([
    buffer.subarray(0, headBudget),
    Buffer.from(marker),
    buffer.subarray(buffer.length - tailBudget),
  ]).toString();
}

/**
 * Truncate to a concrete byte budget.
 * Unlike config `0 = unlimited`, a remaining room of `0` means drop the content.
 */
export function truncateToBudget(text: string, roomBytes: number): string {
  if (roomBytes <= 0) return "";
  return truncateHeadTail(text, roomBytes);
}

/**
 * Append to a stream under a shared stdout+stderr byte budget.
 * When the budget is exceeded, truncate with a head/tail marker instead of failing.
 * Config `maxBytes === 0` means unlimited; a computed remaining room of `0` does not.
 */
export function appendBounded(
  current: string,
  chunk: Buffer,
  maxBytes: number,
  otherStreamBytes: number,
): { text: string; truncated: boolean } {
  const addition = chunk.toString();
  if (maxBytes === 0) {
    return { text: current + addition, truncated: false };
  }
  const room = Math.max(0, maxBytes - otherStreamBytes);
  const combined = current + addition;
  if (Buffer.byteLength(combined) <= room) {
    return { text: combined, truncated: false };
  }
  return { text: truncateToBudget(combined, room), truncated: true };
}

export async function validatedWorkspace(
  dataDir: string,
  requested: string,
  /**
   * [windows-desktop] directories the operator explicitly authorized for
   * direct execution beyond the data dir's projects/remote-workspaces roots.
   * Each entry is realpath'd and prefix-matched exactly like the built-ins.
   */
  extraRoots: readonly string[] = [],
): Promise<string> {
  const workspaceRoot = await realpath(requested);
  // Remote runners have their own persistent workspace tree and need not have
  // the control API's local projects tree. Never authorize the whole data dir.
  const dataRoot = await realpath(dataDir);
  const authorized: Array<string | undefined> = [];
  for (const directory of ["projects", "remote-workspaces"]) {
    const root = await realpath(resolve(dataRoot, directory)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!root) continue;
    if (directory === "remote-workspaces" && root !== resolve(dataRoot, directory)) continue;
    authorized.push(root);
  }
  for (const entry of extraRoots) {
    if (!entry.trim()) continue;
    const root = await realpath(entry).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (root) authorized.push(root);
  }
  for (const root of authorized) {
    if (workspaceRoot === root || workspaceRoot.startsWith(`${root}${sep}`)) return workspaceRoot;
  }
  throw new Error("Runner workspace must be inside the configured projects or remote-workspaces directory (or an explicitly authorized workspace root)");
}

function relativeDescendantPath(parent: string, child: string): string | undefined {
  const relativePath = relative(parent, child);
  if (!relativePath || relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
    return undefined;
  }
  return relativePath.split(sep).join("/");
}

export function workspaceBindArguments(workspaceRoot: string, readOnlyWorkspaceRoot: string | undefined): {
  args: string[];
  chdir: string;
} {
  const writablePath = readOnlyWorkspaceRoot
    ? relativeDescendantPath(readOnlyWorkspaceRoot, workspaceRoot)
    : undefined;
  if (readOnlyWorkspaceRoot && writablePath) {
    const sandboxWritablePath = `/workspace/${writablePath}`;
    return {
      args: [
        "--ro-bind", readOnlyWorkspaceRoot, "/workspace",
        "--bind", workspaceRoot, sandboxWritablePath,
      ],
      chdir: sandboxWritablePath,
    };
  }
  return {
    args: [
      ...(readOnlyWorkspaceRoot ? ["--ro-bind", readOnlyWorkspaceRoot, "/parent_workspace"] : []),
      "--bind", workspaceRoot, "/workspace",
    ],
    chdir: "/workspace",
  };
}

export interface SandboxSkillRoots {
  extensionsRoot: string;
  packagesRoot: string;
}

export async function resolveSandboxSkillRoots(
  dataDir: string,
  workspaceRoot: string,
  requestedPackagesRoot: string | undefined,
): Promise<SandboxSkillRoots | undefined> {
  if (!requestedPackagesRoot) return undefined;
  const packagesRoot = await validatedWorkspace(dataDir, requestedPackagesRoot);
  // A snapshot this Runner published for a remote execution is only mountable
  // while it still matches the manifest it was published under, so a damaged or
  // half-written tree fails the execution instead of being mounted.
  const managedParent = resolve(dataDir, "projects", ".skill-packages");
  if (packagesRoot === managedParent || packagesRoot.startsWith(managedParent + sep)) {
    const snapshot = await new RunnerSkillPackages(dataDir).get(relative(managedParent, packagesRoot));
    if (snapshot.root !== packagesRoot) throw new Error("Unpublished Skill snapshot");
  }
  if (!(await stat(packagesRoot)).isDirectory()) throw new Error("Runner Skill packages root must be a directory");
  const extensionsRoot = resolve(workspaceRoot, SKILL_EXTENSIONS_WORKSPACE_PATH);
  await mkdir(extensionsRoot, { recursive: true });
  return { extensionsRoot, packagesRoot };
}

export async function hostInterpreterMaskArguments(binDirectory = "/usr/bin"): Promise<string[]> {
  const entries = await readdir(binDirectory);
  const names = entries.filter((name) => /^(?:python(?:3(?:\.\d+)?)?|R|Rscript)$/.test(name));
  // Mask the *resolved* target, not the name. On Debian-family hosts these are
  // real files and the two are the same; on RHEL-family hosts they are symlinks
  // through /etc/alternatives, and binding onto a symlink makes bwrap follow it
  // and try to create the mountpoint at the far end — inside the read-only
  // /usr bind, which fails the whole launch with
  //   bwrap: Can't create file at /usr/bin/python: No such file or directory
  // and takes every run_python with it. Masking the shared target instead
  // leaves each symlink pointing at /dev/null, which is what the mask is for.
  const targets = new Set<string>();
  for (const name of names) {
    try {
      targets.add(await realpath(`${binDirectory}/${name}`));
    } catch {
      // A dangling alternatives link has nothing to mask; skip it rather than
      // failing every sandbox launch on this host.
    }
  }
  return [...targets].sort().flatMap((target) => ["--ro-bind", "/dev/null", target]);
}

/**
 * Optional host resources the sandbox may use. Every one of them is absent on
 * some host, so each is probed before it is bound, and the environment is only
 * populated for what was actually found.
 */
export interface HostRuntimeSupport {
  /** bubblewrap binds exposing the resources this host actually has. */
  bindArgs: string[];
  /** Environment pointing TLS clients at the trust store that was bound. */
  env: Record<string, string>;
}

/**
 * Hashed certificate directories OpenSSL scans, by distribution family.
 *
 * The sandbox keeps `--ro-bind /usr /usr` but assembles a fresh `/etc`, so
 * without a trust store bind no CA bundle exists inside it and every TLS client
 * fails before the handshake — curl reports exit 77 on the missing bundle
 * rather than any HTTP status. Binding a trust store grants no reachability: an
 * outbound connection still needs `domain-allowlist` and the egress gateway, so
 * `none` stays offline and unlisted domains stay refused.
 */
const HOST_CA_DIRECTORIES = [
  "/etc/ssl/certs",      // Debian, Ubuntu, Alpine, Arch, SUSE
  "/etc/pki/tls/certs",  // RHEL, Fedora, CentOS
];
/** Trees the certificate directories link into on the RHEL family. */
const HOST_CA_SUPPORT_DIRECTORIES = ["/etc/pki/ca-trust"];
/** Concatenated bundles, in the order a client looks for them. */
const HOST_CA_BUNDLES = [
  "/etc/ssl/certs/ca-certificates.crt",
  "/etc/pki/tls/certs/ca-bundle.crt",
  "/etc/ssl/ca-bundle.pem",
  "/etc/ssl/cert.pem",
];

async function hostPathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function safeIdentityName(value: string): string {
  return /^[A-Za-z0-9._-]+$/.test(value) ? value : "sciencediscovery";
}

/**
 * Compose may run the image as a host uid which has no entry in the image's
 * /etc/passwd. Node's userInfo() throws UV_ENOENT in that case, even though
 * getuid()/getgid() still provide everything the sandbox identity needs.
 */
export function sandboxIdentityName(
  lookup: () => { username: string } = () => userInfo({ encoding: "utf8" }),
): string {
  try {
    return safeIdentityName(lookup().username);
  } catch {
    return "sciencediscovery";
  }
}

/**
 * Basic MindSpore operators tolerate a missing passwd entry, but CANN GE/TBE
 * initialization treats getpwuid failure as fatal. Stage only the Runner's
 * current identity rather than exposing the host account database.
 */
export async function sandboxIdentityBindArguments(dataDir: string): Promise<string[]> {
  if (typeof process.getuid !== "function" || typeof process.getgid !== "function") return [];
  const uid = process.getuid();
  const gid = process.getgid();
  const username = sandboxIdentityName();
  const identityRoot = resolve(dataDir, "runtime", "sandbox-identity");
  const passwd = resolve(identityRoot, "passwd");
  const group = resolve(identityRoot, "group");
  await mkdir(identityRoot, { recursive: true, mode: 0o700 });
  await writeFile(passwd, `${username}:x:${uid}:${gid}:ScienceDiscovery sandbox user:/tmp:/bin/sh\n`, { mode: 0o644 });
  await writeFile(group, `${username}:x:${gid}:\n`, { mode: 0o644 });
  return ["--ro-bind", passwd, "/etc/passwd", "--ro-bind", group, "/etc/group"];
}

export async function resolveHostRuntimeSupport(dataDir?: string): Promise<HostRuntimeSupport> {
  const bindArgs: string[] = [];
  if (dataDir) bindArgs.push(...await sandboxIdentityBindArguments(dataDir));
  if (await hostPathExists("/etc/alternatives")) {
    bindArgs.push("--ro-bind", "/etc/alternatives", "/etc/alternatives");
  }
  // Fontconfig falls back without this, but matplotlib is quieter with it.
  if (await hostPathExists("/etc/fonts")) {
    bindArgs.push("--ro-bind", "/etc/fonts", "/etc/fonts");
  }

  const certificateDirectories: string[] = [];
  for (const directory of [...HOST_CA_DIRECTORIES, ...HOST_CA_SUPPORT_DIRECTORIES]) {
    if (!await hostPathExists(directory)) continue;
    bindArgs.push("--ro-bind", directory, directory);
    certificateDirectories.push(directory);
  }
  const env: Record<string, string> = {};
  for (const bundle of HOST_CA_BUNDLES) {
    if (!await hostPathExists(bundle)) continue;
    // Bind the bundle only when no bound directory already carries it; binding
    // it twice would target a path inside a read-only mount.
    if (!certificateDirectories.some((directory) => bundle.startsWith(`${directory}/`))) {
      bindArgs.push("--ro-bind", bundle, bundle);
    }
    // curl and OpenSSL find their compiled-in default once the file is there;
    // these make an interpreter shipped with its own prefix (a conda Python,
    // whose OPENSSLDIR points inside the environment) use the same store.
    env.SSL_CERT_FILE = bundle;
    env.CURL_CA_BUNDLE = bundle;
    env.REQUESTS_CA_BUNDLE = bundle;
    break;
  }
  const hashedDirectory = certificateDirectories.find((directory) => HOST_CA_DIRECTORIES.includes(directory));
  if (hashedDirectory) env.SSL_CERT_DIR = hashedDirectory;
  return { bindArgs, env };
}

export function environmentPrefixBindArguments(prefixPath: string): string[] {
  // Conda packages may embed their installation prefix. Bind only this revision at
  // both the stable tool path and its original absolute path; no parent is exposed.
  return [
    "--ro-bind", prefixPath, "/opt/science-env",
    "--ro-bind", prefixPath, prefixPath,
  ];
}

async function assertWorkspaceWithinQuota(workspaceRoot: string, maxWorkspaceBytes: number): Promise<void> {
  if (maxWorkspaceBytes === 0) return;
  if (await workspaceUsageBytes(workspaceRoot) > maxWorkspaceBytes) {
    throw new Error(workspaceQuotaPrecheckMessage(maxWorkspaceBytes));
  }
}

const LOCAL_PYTHON_PACKAGES_MOUNT = "/opt/sciencediscovery-python-packages";

export async function localPythonPackageCandidatePaths(dataDir: string): Promise<string[]> {
  const packageRoot = resolve(dataDir, "python-packages");
  let versionedPackagePaths: string[] = [];
  try {
    const entries = await readdir(packageRoot, { withFileTypes: true });
    versionedPackagePaths = entries
      .filter((entry) => entry.isDirectory() && /^py\d+\.\d+$/.test(entry.name))
      .map((entry) => entry.name)
      .sort((left, right) => {
        const [, leftMajor, leftMinor] = /^py(\d+)\.(\d+)$/.exec(left) ?? [];
        const [, rightMajor, rightMinor] = /^py(\d+)\.(\d+)$/.exec(right) ?? [];
        return Number(rightMajor) - Number(leftMajor) || Number(rightMinor) - Number(leftMinor);
      })
      .map((name) => resolve(packageRoot, name));
  } catch {
    // Fall back to stable package locations when no versioned layout exists yet.
  }
  return [
    ...versionedPackagePaths,
    resolve(packageRoot, "py3"),
    packageRoot,
  ].filter((path, index, paths) => paths.indexOf(path) === index);
}

async function localPythonPackagePath(config: ExecutorConfig): Promise<string | undefined> {
  const packagePaths = await localPythonPackageCandidatePaths(config.dataDir);
  for (const packagePath of packagePaths) {
    try {
      await access(packagePath);
      return packagePath;
    } catch {
      // Try the next, less-specific package directory.
    }
  }
  return undefined;
}

/**
 * The interpreter a `run_shell` command gets when no managed environment is
 * selected. `/usr/bin/python3` on macOS is an Xcode shim that asks `xcrun` for
 * the developer directory, caching the answer under the per-user temp
 * directory; inside the sandbox that write is refused and the shim prints the
 * refusal on every invocation (#1799). Command Line Tools ship the same
 * interpreter as a real binary, so preferring it keeps the sandbox quiet while
 * `PATH` still falls back to `/usr/bin` for everything else.
 */
async function nativePythonPath(config: ExecutorConfig, sandbox: SandboxKind): Promise<string> {
  if (config.pythonPath) return config.pythonPath;
  if (sandbox === "none") {
    // [windows-desktop] no fixed system interpreter path on Windows;
    // resolve `python` through PATH at spawn time.
    return "python";
  }
  if (sandbox === "seatbelt") {
    const commandLineToolsPython = "/Library/Developer/CommandLineTools/usr/bin/python3";
    try {
      await access(commandLineToolsPython, constants.X_OK);
      return commandLineToolsPython;
    } catch {
      // A packaged release supplies pythonPath; source installs may fall back
      // to the system shim when Command Line Tools are not installed.
    }
  }
  return "/usr/bin/python3";
}

/**
 * The directory to put first on `PATH` so `python3` resolves to a real binary
 * rather than an Xcode shim, or `undefined` when the resolved interpreter is
 * the shim itself — prefixing the directory that holds `/usr/bin/python3` would
 * only put `/usr/bin` first again.
 */
export function shimFreePythonDirectory(python: string): string | undefined {
  // A bare `python3` would resolve against the runner's own cwd and put that
  // directory first on the sandbox's PATH — a relative entry is worse than no
  // entry at all. Only an absolute interpreter path is usable here.
  if (!isAbsolute(python)) return undefined;
  const binary = resolve(python);
  if (binary === "/usr/bin/python3" || binary === "/usr/bin/python") return undefined;
  return dirname(binary);
}

/**
 * The `PATH` entry that lets `run_shell` find a real `python3`. Only macOS
 * Seatbelt has the shim problem; every other provider resolves the interpreter
 * through the paths it already had.
 */
async function shellPythonDirectory(
  config: ExecutorConfig,
  sandbox: SandboxKind,
): Promise<string | undefined> {
  if (sandbox !== "seatbelt") return undefined;
  return shimFreePythonDirectory(await nativePythonPath(config, sandbox));
}

/**
 * The `PATH` a shell execution gets when no managed runtime owns the
 * interpreter. Exported because the failure it guards is not in
 * `shimFreePythonDirectory` but in the assembly: interpolating an absent
 * directory into a template literal produces the truthy string "undefined",
 * which `filter(Boolean)` then keeps as a relative entry ahead of `/usr/bin`.
 */
export function shellPathEnv(directory: string | undefined): string {
  return [directory, "/usr/bin", "/bin"]
    .filter((entry): entry is string => Boolean(entry))
    .join(":");
}


function localPythonPackageBindArguments(packagePath: string | undefined): string[] {
  return packagePath ? ["--ro-bind", packagePath, LOCAL_PYTHON_PACKAGES_MOUNT] : [];
}

/**
 * The Runner killed the process but never observed it exit. The command may
 * still be writing to the workspace, so its terminal state cannot be claimed:
 * callers must quarantine the workspace instead of publishing a snapshot.
 */
export async function runSandboxed(
  config: ExecutorConfig,
  launch: SandboxLaunch,
  commandArguments: string[],
  stdin: string,
  timeoutMs: number,
  workspaceRoot: string,
  signal: AbortSignal | undefined,
  timeoutLabel: string,
  maxWorkspaceBytes: number,
  maxOutputBytes: number,
  seccompVariant: SeccompVariant = "baseline",
  onOutput?: (stream: "stdout" | "stderr", chunk: Buffer) => void,
  /**
   * Receives the just-spawned monitor synchronously, inside the spawn call —
   * before the first await — so a durable identity can be captured in the only
   * window where the process is guaranteed to still be the one that was
   * created. A custom `spawnProcess` may decline to call it; callers must then
   * treat the execution as having no durable handle.
   */
  onSpawned?: (child: ChildProcessWithoutNullStreams, sandbox: SandboxKind) => void,
  spawnProcess = () => spawnSandboxProcess(config, launch, commandArguments, seccompVariant, config.closeSeccompFilter, onSpawned),
): Promise<{ exitCode: number; stderr: string; stdout: string }> {
  let failure: unknown;
  try {
    return await new Promise<{ exitCode: number; stderr: string; stdout: string }>((resolveRun, reject) => {
      let child: ChildProcessWithoutNullStreams | undefined;
      let stdout = "";
      let stderr = "";
      let settled = false;
      let checkingQuota = false;
      let stopError: Error | undefined;
      let exitTimer: NodeJS.Timeout | undefined;
      let killTimer: NodeJS.Timeout | undefined;
      const graceMs = config.terminationGraceMs ?? DEFAULT_TERMINATION_GRACE_MS;

      const finish = (error?: Error, exitCode = 1) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        clearTimeout(exitTimer);
        clearTimeout(killTimer);
        clearInterval(quotaTimer);
        signal?.removeEventListener("abort", abort);
        if (error) reject(error);
        else resolveRun({ exitCode, stderr, stdout });
      };
      // The commanded process is gone, but `close` may never arrive: any
      // descendant that inherited stdout/stderr keeps them open. Its own exit
      // is the outcome; whatever output already arrived stays, and a paused
      // stream still holds its buffered bytes.
      const settleExited = () => {
        if (settled || !child) return;
        stdout += drainPaused(child.stdout);
        stderr += drainPaused(child.stderr);
        // A normal exit is the outcome, including exit 0. A signal leaves
        // exitCode null, so the abort, quota, or timeout reason still wins.
        finish(child.exitCode !== null ? undefined : stopError, child.exitCode ?? 1);
      };
      const stop = (error: Error) => {
        stopError ??= error;
        if (child) killSandboxProcess(child);
        // SIGKILL is asynchronous, and a process in uninterruptible I/O — or a
        // process group that already vanished — never reports `exit`. Bound the
        // join so cancellation cannot leave the execution running forever.
        killTimer ??= setTimeout(() => {
          if (settled) return;
          if (child && (child.exitCode !== null || child.signalCode !== null)) settleExited();
          else finish(new ProcessTerminationUnverifiedError(
            `${timeoutLabel} could not be verified as terminated after cancellation`,
            child ? { termination: sandboxTerminationProof(child, launch.sandbox ?? executorSandboxKind(config)) } : undefined));
        }, graceMs);
      };
      // Do not release a writer or clean up its mounts until the process has exited.
      const abort = () => stop(new Error(`${timeoutLabel} aborted`));
      // Subscribe before sandbox setup begins. Under CPU pressure a client can
      // disconnect while opening the seccomp filter or starting bubblewrap;
      // `stopError` retains that cancellation until the process group exists.
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      const timeout = timeoutMs > 0
        ? setTimeout(() => {
            stop(new Error(`${timeoutLabel} timed out after ${timeoutMs} ms`));
            if (!child) {
              // Spawn never handed back a process. The deadline is the outcome.
              finish(stopError, 1);
            } else if (child.exitCode !== null || child.signalCode !== null) {
              // The process already finished and its close event was missed.
              settleExited();
            }
          }, timeoutMs)
        : undefined;
      const quotaTimer = maxWorkspaceBytes > 0
        ? setInterval(() => {
            if (checkingQuota || settled) return;
            checkingQuota = true;
            void workspaceUsageBytes(workspaceRoot)
              .then((bytes) => {
                if (bytes > maxWorkspaceBytes && !settled) {
                  stop(new Error(workspaceQuotaExceededMessage(maxWorkspaceBytes)));
                }
              })
              .catch((error: Error) => {
                if (!settled) {
                  stop(error);
                }
              })
              .finally(() => { checkingQuota = false; });
          }, 100)
        : undefined;

      void spawnProcess().then((started) => {
        child = started;
        if (stopError) killSandboxProcess(child);
        if (!child.stdin || !child.stdout || !child.stderr) {
          killSandboxProcess(child);
          finish(new Error("Runner failed to create isolated process streams"));
          return;
        }
        if (child.exitCode !== null || child.signalCode !== null) {
          // bubblewrap can fail before this listener exists: a missing device
          // node makes it exit while the seccomp fd is still being closed.
          // Leave the streams paused so the buffered bytes are still readable.
          stdout += drainPaused(child.stdout);
          stderr += drainPaused(child.stderr);
          finish(stopError, child.exitCode ?? 1);
          return;
        }
        child.stdout.on("data", (chunk: Buffer) => {
          try { onOutput?.("stdout", chunk); } catch (error) { stop(error instanceof Error ? error : new Error(String(error))); }
          const next = appendBounded(stdout, chunk, maxOutputBytes, Buffer.byteLength(stderr));
          stdout = next.text;
        });
        child.stderr.on("data", (chunk: Buffer) => {
          try { onOutput?.("stderr", chunk); } catch (error) { stop(error instanceof Error ? error : new Error(String(error))); }
          const next = appendBounded(stderr, chunk, maxOutputBytes, Buffer.byteLength(stdout));
          stderr = next.text;
        });
        child.once("exit", () => {
          // Normally `close` follows within a tick. A descendant holding the
          // inherited stdio pipes can delay it indefinitely, so treat the
          // observed exit as the terminal event after a bounded grace period.
          exitTimer ??= setTimeout(settleExited, graceMs);
        });
        child.once("error", (error) => finish(error));
        child.once("close", (code) => finish(stopError, code ?? 1));
        // The sandbox can already be gone by the time its payload is written —
        // that is what an aborted or crashed execution looks like from here.
        // A stream error with no listener becomes an uncaught exception, so a
        // broken pipe would take the whole Runner down on the way to the
        // outcome the process's own events already carry.
        child.stdin.on("error", (error: NodeJS.ErrnoException) => {
          if (error.code === "EPIPE") return;
          stop(error);
        });
        child.stdin.end(stdin);
      }).catch((error: Error) => finish(error));
    });
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    await cleanupSandboxLaunch(launch, failure);
  }
}

/** A fully computed sandbox launch: bwrap args plus the exact env and cwd it uses. */
export interface SandboxLaunch {
  args: string[];
  chdir: string;
  /** Host executable that establishes the sandbox boundary. */
  executable?: string;
  /** Host cwd used by Seatbelt; Bubblewrap changes cwd internally. */
  hostCwd?: string;
  /**
   * Argv that must precede the real command inside the sandbox. Empty unless
   * sandbox network access is on, where it starts the egress bridge that then
   * executes the real command as its child.
   */
  commandPrefix: string[];
  env: Record<string, string>;
  sandbox?: SandboxKind;
  /** Bash text run before user code so `pwd` reports `/workspace` under a native sandbox. */
  shellPrelude?: string;
  /** Translate a host cwd observed by a native sandbox back to `/workspace`. */
  toLogicalPath?: (hostPath: string) => string;
  /** Release per-launch resources such as a private temp directory. */
  cleanup?: () => Promise<void>;
}

/**
 * Everything a `domain-allowlist` launch needs: the bwrap binds that expose the
 * bridge and the gateway socket, the argv prefix that starts the bridge, and
 * the outbound environment ordinary HTTP clients look for.
 */
export interface SandboxEgress {
  bindArgs: string[];
  commandPrefix: string[];
  env: Record<string, string>;
  /** Seatbelt permits only this runner-owned loopback port. */
  proxyPort?: number;
}

/** Fixed sandbox path the research workload's engine source is mounted at. */
export const RESEARCH_ENGINE_MOUNT = "/research-engine";
/**
 * The checkout's own `.venv`, when the host has one. It is masked by an empty
 * tmpfs so `resolve_project_python()` cannot pick a source-side interpreter.
 */
export const RESEARCH_ENGINE_VENV_MASK = `${RESEARCH_ENGINE_MOUNT}/.venv`;

/**
 * The research source layout: the trusted checkout at a fixed sandbox path,
 * with the checkout's `.venv` optionally masked. Internal and test-facing; no
 * request, environment profile or product route selects it. It exists so the
 * research-layout proof can mount exactly what a managed run would.
 */
export interface SandboxResearchEngine {
  /** Host path of the trusted checkout; absolute and never the root. */
  readonly sourceRoot: string;
  /** Trusted product mount; never read from a request. */
  readonly mountPath?: string;
  /**
   * Mask `<sourceRoot>/.venv` with an empty tmpfs so the interpreter walk in
   * `resolve_project_python()` cannot pick a source-side interpreter.
   *
   * The mask is applied **only when the host checkout really has a `.venv`
   * directory**. That is a measured constraint, not a preference: bubblewrap
   * refuses to create the mount point of a `--tmpfs` inside a read-only bind —
   * `bwrap: Can't create file /research-engine/.venv: Read-only file
   * system` — so masking an absent directory would fail the whole launch. A
   * checkout without `.venv` needs no mask, because the walk already falls back
   * to `sys.executable`; a `.venv` that is not a directory is refused rather
   * than approximated.
   */
  readonly maskVirtualEnv?: boolean;
}

/**
 * Everything a launch needs when a fixed relay process runs as the sandbox
 * entrypoint and executes the real argv as its own child. The binds are host
 * paths at fixed sandbox locations; the prefix never contains a caller-chosen
 * program.
 */
export interface SandboxTunnel {
  bindArgs: string[];
  commandPrefix: string[];
}

/**
 * Resolve the egress plumbing for one execution. `none` needs nothing;
 * `domain-allowlist` fails closed when the host has no bridge interpreter or
 * the runner has no gateway registry, rather than running unfiltered.
 */
export async function prepareSandboxEgress(
  dataDir: string,
  access: SandboxNetworkAccess,
  gateways: EgressGatewayRegistry | undefined,
  sandbox: SandboxKind = "bubblewrap",
  /**
   * Outbound route for traffic the allowlist accepts, resolved by the API from
   * the policy this epoch snapshotted. It never reaches the sandbox: only the
   * runner-side gateway dials through it.
   */
  proxy?: ResolvedProxy,
): Promise<SandboxEgress | undefined> {
  if (access.mode === "none" && sandbox === "bubblewrap") return undefined;
  if (!gateways) {
    throw new EgressBridgeUnavailableError("this runner was started without an egress gateway registry");
  }
  if (sandbox !== "bubblewrap") {
    // [windows-desktop] "none" (Windows direct execution) filters egress
    // the same way Seatbelt does — a runner-owned loopback TCP gateway plus
    // proxy environment variables; there are no namespace binds to set up.
    // [windows-desktop] with an unsandboxed launch there is no namespace
    // isolation, so the "none" policy must still fail closed: acquire the
    // deny-all gateway instead of returning no egress, otherwise the child
    // would inherit unrestricted host network — the opposite of the policy.
    const gateway = await gateways.acquireTcp(access, proxy);
    return {
      bindArgs: [],
      commandPrefix: [],
      env: egressEnvironmentForUrl(gateway.proxyUrl()),
      proxyPort: gateway.proxyPort(),
    };
  }
  const [bridge, gateway] = await Promise.all([resolveEgressBridge(dataDir), gateways.acquire(access, proxy)]);
  return {
    bindArgs: egressBridgeBindArguments(bridge, gateway.socketPath),
    commandPrefix: egressBridgeCommandPrefix(),
    env: egressEnvironment(),
  };
}

export function seccompVariantFor(access: SandboxNetworkAccess, npu = false): SeccompVariant {
  if (access.mode !== "none") return "network";
  return npu ? "npu" : "baseline";
}

/**
 * Resolve the sandbox cwd for a launch: a Session env profile may carry the
 * shell's cwd over, but only when it still maps to an existing directory
 * under the mounted workspace; otherwise fall back to the mount default.
 */
export async function resolveProfileChdir(
  envProfile: SessionEnvProfile | undefined,
  workspaceBinds: { args: string[]; chdir: string },
  workspaceRoot: string,
  readOnlyWorkspaceRoot: string | undefined,
): Promise<string> {
  const requested = envProfile ? sedimentableCwd(envProfile.cwd) : undefined;
  if (!requested || requested === workspaceBinds.chdir) return workspaceBinds.chdir;
  const relativePart = requested === "/workspace" ? "" : requested.slice("/workspace/".length);
  const segments = relativePart ? relativePart.split("/") : [];
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return workspaceBinds.chdir;
  }
  // In the nested subagent layout the sandbox /workspace root is the read-only parent.
  const hostWorkspace = readOnlyWorkspaceRoot && workspaceBinds.chdir !== "/workspace"
    ? readOnlyWorkspaceRoot
    : workspaceRoot;
  try {
    if ((await stat(resolve(hostWorkspace, ...segments))).isDirectory()) return requested;
  } catch {
    // The captured cwd no longer exists; use the mount default.
  }
  return workspaceBinds.chdir;
}

export function buildSandboxLaunch(options: {
  chdir: string;
  disableUserns: boolean;
  /** Sandbox network access plumbing; absent keeps the sandbox without network. */
  egress?: SandboxEgress;
  environmentBinds: string[];
  envProfile?: SessionEnvProfile;
  hostInterpreterMasks: string[];
  hostRuntimeSupport: HostRuntimeSupport;
  language: "python" | "r" | "shell";
  /** Selected NPU cards, already renumbered from 0; absent keeps the sandbox without NPUs. */
  npu?: SandboxNpu;
  pathEnv: string;
  procMode: SandboxProcMode;
  pythonPathEnv?: string;
  /**
   * Extra host paths bound read-only at their own location. Only an internal
   * caller may pass one (the product runtime check binds the trusted
   * checkout this way); it is never derived from a request field.
   */
  readOnlyHostBinds?: readonly string[];
  /** Research source layout; see `SandboxResearchEngine`. */
  researchEngine?: SandboxResearchEngine;
  skillRoots?: SandboxSkillRoots;
  /**
   * The fixed entry prefix and its read-only mounts when the launch runs a
   * relay that then executes the real argv as its child. Internal and
   * test-facing in this round: the research model tunnel is its only caller and
   * no request can select it. A launch that also uses the egress bridge is
   * refused, because two entry prefixes would both have to fork the workload.
   */
  tunnel?: SandboxTunnel;
  workspaceBindArgs: string[];
}): SandboxLaunch {
  if (options.tunnel && options.egress) {
    // Both would be an entry prefix that forks the workload; only one process
    // can be the sandbox entrypoint that execs the real argv.
    throw new Error("A sandbox launch cannot run both the egress bridge and the model tunnel relay");
  }
  // Runner-owned baseline first; profile variables never override it
  // (profileKeyAllowed re-checks the reserved/blocked policy defensively).
  if (options.researchEngine) {
    const { sourceRoot, mountPath } = options.researchEngine;
    if (mountPath !== undefined && !/^\/[A-Za-z0-9_-]+$/.test(mountPath)) throw new TypeError("Invalid engine mount");
    if (!isAbsolute(sourceRoot) || sourceRoot.includes("\0") || sourceRoot === "/") {
      throw new TypeError("researchEngine.sourceRoot must be an absolute non-root path");
    }
  }
  // Ascend host tools such as npu-smi ship in /usr/local/bin, which `/usr` is
  // bound into the sandbox but the ordinary PATH omits; expose it only when
  // the launch carries NPUs so non-NPU sandboxes stay byte-for-byte unchanged.
  const env: Record<string, string> = {
    HOME: "/tmp",
    PATH: options.npu ? `/usr/local/bin:${options.pathEnv}` : options.pathEnv,
    PYTHONUNBUFFERED: "1",
  };
  // CANN's operator compiler is imported as ordinary Python, so its search path
  // has to join PYTHONPATH rather than replace whatever the environment set.
  const pythonPathEntries = [
    ...(options.pythonPathEnv ? [options.pythonPathEnv] : []),
    ...(options.npu?.pythonPath ?? []),
  ];
  if (pythonPathEntries.length > 0) env.PYTHONPATH = pythonPathEntries.join(":");
  if (options.language === "python" || options.pythonPathEnv) env.PYTHONNOUSERSITE = "1";
  if (options.language === "r") env.R_ENVIRON_USER = "/dev/null";
  if (options.skillRoots) {
    env[SKILL_PACKAGES_ENVIRONMENT_VARIABLE] = SANDBOX_SKILL_PACKAGES_ROOT;
    env[SKILL_EXTENSIONS_ENVIRONMENT_VARIABLE] = SANDBOX_SKILL_EXTENSIONS_ROOT;
  }
  Object.assign(env, options.hostRuntimeSupport.env);
  Object.assign(env, options.npu?.env ?? {});
  Object.assign(env, options.egress?.env ?? {});
  for (const [name, value] of Object.entries(options.envProfile?.variables ?? {})) {
    if (profileKeyAllowed(name)) env[name] = value;
  }
  return {
    args: [
      "--die-with-parent",
      "--new-session",
      "--unshare-all",
      "--unshare-user",
      ...(options.disableUserns ? ["--disable-userns"] : []),
      "--cap-drop", "ALL",
      "--ro-bind", "/usr", "/usr",
      ...options.hostRuntimeSupport.bindArgs,
      "--symlink", "usr/bin", "/bin",
      "--symlink", "usr/lib", "/lib",
      "--symlink", "usr/lib64", "/lib64",
      ...procMountArguments(options.procMode),
      // A fresh /dev, then only the selected cards. Binding the host's /dev
      // instead would offer every card at once, and the Ascend driver fails the
      // whole enumeration when any visible card cannot be claimed.
      "--dev", "/dev",
      ...(options.npu?.bindArgs ?? []),
      ...options.hostInterpreterMasks,
      "--tmpfs", "/tmp",
      ...options.environmentBinds,
      // Extra read-only host paths (this round: the trusted product
      // checkout only). Mounted at their own path so an interpreter inside the
      // sandbox resolves exactly the `sys.path` a future execution would see.
      ...(options.readOnlyHostBinds ?? []).flatMap((path) => ["--ro-bind", path, path]),
      ...(options.researchEngine
        ? [
            "--ro-bind", options.researchEngine.sourceRoot, options.researchEngine.mountPath ?? RESEARCH_ENGINE_MOUNT,
            // An empty tmpfs over the checkout's `.venv`: the host directory is
            // not exposed, and the interpreter walk cannot resolve into it.
            ...(options.researchEngine.maskVirtualEnv ? ["--tmpfs", `${options.researchEngine.mountPath ?? RESEARCH_ENGINE_MOUNT}/.venv`] : []),
          ]
        : []),
      ...(options.egress?.bindArgs ?? []),
      ...(options.tunnel?.bindArgs ?? []),
      ...options.workspaceBindArgs,
      ...(options.skillRoots ? [
        "--ro-bind", options.skillRoots.packagesRoot, SANDBOX_SKILL_PACKAGES_ROOT,
        "--bind", options.skillRoots.extensionsRoot, SANDBOX_SKILL_EXTENSIONS_ROOT,
      ] : []),
      "--chdir", options.chdir,
      "--clearenv",
      ...Object.entries(env).flatMap(([name, value]) => ["--setenv", name, value]),
      "--seccomp", "3",
    ],
    chdir: options.chdir,
    commandPrefix: options.tunnel?.commandPrefix ?? options.egress?.commandPrefix ?? [],
    env,
    sandbox: "bubblewrap",
  };
}

interface NativeSandboxLaunchOptions {
  chdir: string;
  egress?: SandboxEgress;
  envProfile?: SessionEnvProfile;
  language: "python" | "r" | "shell";
  pathEnv: string;
  pythonPathEnv?: string;
  readOnlyWorkspaceRoot?: string;
  readPaths: string[];
  skillRoots?: SandboxSkillRoots;
  workspaceRoot: string;
}

export function launchEnvironment(options: {
  egress?: SandboxEgress;
  envProfile?: SessionEnvProfile;
  home: string;
  language: "python" | "r" | "shell";
  pathEnv: string;
  pythonPathEnv?: string;
  /** Directory that `pip install --user` and `site --user-site` must share across runs. */
  pythonUserBase?: string;
  skillRoots?: SandboxSkillRoots;
  temp?: string;
}): Record<string, string> {
  const env: Record<string, string> = { HOME: options.home, PATH: options.pathEnv, PYTHONUNBUFFERED: "1" };
  if (options.temp) {
    env.TMPDIR = options.temp;
    env.TMP = options.temp;
    env.TEMP = options.temp;
  }
  // HOME is a fresh directory every run, so the user site it implies is fresh
  // too — a package installed by one `run_shell` would be gone by the next
  // (#1799 follow-up). Pinning PYTHONUSERBASE to a runner-owned directory makes
  // `pip install --user` and `site --user-site` agree across executions without
  // giving the sandbox a persistent HOME.
  if (options.pythonUserBase) env.PYTHONUSERBASE = options.pythonUserBase;
  if (options.pythonPathEnv) env.PYTHONPATH = options.pythonPathEnv;
  // A managed PYTHONPATH normally comes with the user site switched off, so the
  // two cannot disagree about what is importable. With a pinned user base the
  // user site is the thing doing the work: disabling it leaves the packages
  // installed but unreachable, which is the defect this pins down rather than
  // the fix.
  const userSiteDisabled = options.language === "python"
    || (options.pythonPathEnv !== undefined && options.pythonUserBase === undefined);
  if (userSiteDisabled) env.PYTHONNOUSERSITE = "1";
  if (options.language === "r") env.R_ENVIRON_USER = "/dev/null";
  if (options.skillRoots) {
    env[SKILL_PACKAGES_ENVIRONMENT_VARIABLE] = options.skillRoots.packagesRoot;
    env[SKILL_EXTENSIONS_ENVIRONMENT_VARIABLE] = options.skillRoots.extensionsRoot;
  }
  Object.assign(env, options.egress?.env ?? {});
  for (const [name, value] of Object.entries(options.envProfile?.variables ?? {})) {
    if (profileKeyAllowed(name)) env[name] = value;
  }
  return env;
}

/** Directory name length for a hashed workspace key. */
const PYUSER_KEY_LENGTH = 16;

/**
 * Where a sandboxed `pip install --user` lands, per runner data directory **and
 * per workspace**. Outside the workspace so it never enters a snapshot, and
 * under `runner-runtime` so removing the runner removes it.
 *
 * Per workspace, not per runner: one runner serves several workspaces
 * (`validatedWorkspace` authorises both `projects/` and every
 * `remote-workspaces/<key>/` under one data directory), and Python's `site`
 * processes `.pth` files from the user site at interpreter start-up. A base
 * shared between workspaces therefore lets a command in one workspace leave a
 * file that executes inside another workspace's sandbox before that workspace's
 * command runs. Scoping it keeps the cross-execution persistence #1799 needs
 * without sharing it across workspaces.
 *
 * The key is a digest rather than the workspace path: the path would otherwise
 * be reproduced inside `runner-runtime/`, and workspace roots can be nested or
 * contain components that do not survive being a single directory name. A
 * digest is also stable across restarts, which is what makes a package installed
 * by one `run_shell` importable by the next.
 */
export function persistentPythonUserBase(dataDir: string, workspaceRoot: string): string {
  const key = createHash("sha256")
    .update(resolve(workspaceRoot))
    .digest("hex")
    .slice(0, PYUSER_KEY_LENGTH);
  return resolve(dataDir, "runner-runtime", "pyuser", key);
}

/** One `getconf` per process: the value cannot change while the runner lives. */
let darwinShimsCacheProbe: Promise<Awaited<ReturnType<typeof shimsCacheFromHost>>> | undefined;

const execFileAsync = promisify(execFile);

/**
 * The per-user temp directory the Xcode shims cache into. `confstr` is only
 * reachable through `getconf` (`os.tmpdir()` follows `TMPDIR`, which the shims
 * ignore), so a host without `getconf` simply gets no grant.
 */
async function darwinShimsCache(): Promise<Awaited<ReturnType<typeof shimsCacheFromHost>>> {
  if (process.platform !== "darwin") return undefined;
  darwinShimsCacheProbe ??= (async () => {
    try {
      const { stdout } = await execFileAsync("getconf", ["DARWIN_USER_TEMP_DIR"], {
        encoding: "utf8",
        timeout: 5_000,
      });
      return await shimsCacheFromHost(stdout);
    } catch {
      return undefined;
    }
  })();
  return darwinShimsCacheProbe;
}

async function buildSeatbeltLaunch(
  config: SandboxRuntimeConfig,
  options: NativeSandboxLaunchOptions,
): Promise<SandboxLaunch> {
  const tempRoot = resolve(config.dataDir, "runner-runtime", "tmp");
  await mkdir(tempRoot, { recursive: true });
  const privateTemp = await mkdtemp(resolve(tempRoot, "seatbelt-"));
  const mapping = seatbeltWorkspaceMapping(
    options.workspaceRoot,
    options.readOnlyWorkspaceRoot,
    options.chdir,
  );
  // Shell commands get a user site that survives the run, so a package
  // installed by one command is importable by the next (#1799). Python and R
  // executions keep their environment managed, so they do not need it. The base
  // is scoped to this workspace: one runner serves several, and a shared base
  // would let one workspace's `pip install` execute inside another's sandbox.
  const pythonUserBase = options.language === "shell"
    ? persistentPythonUserBase(config.dataDir, options.workspaceRoot)
    : undefined;
  if (pythonUserBase) await mkdir(pythonUserBase, { recursive: true });
  const env = launchEnvironment({
    ...options,
    home: privateTemp,
    pythonUserBase,
    temp: privateTemp,
  });
  const profile = await buildSeatbeltProfile({
    proxyPort: options.egress?.proxyPort,
    readPaths: [
      options.workspaceRoot,
      ...(options.readOnlyWorkspaceRoot ? [options.readOnlyWorkspaceRoot] : []),
      ...(options.skillRoots ? [options.skillRoots.packagesRoot] : []),
      ...options.readPaths,
    ],
    // The Xcode shims keep a developer-directory cache that is only an
    // optimisation, but they report its refusal on stderr and a model reads
    // that line as the reason its command failed (#1799). It is granted by file
    // so the rest of the per-user temp directory stays out of reach.
    shimsCache: await darwinShimsCache(),
    writePaths: [options.workspaceRoot, privateTemp, ...(pythonUserBase ? [pythonUserBase] : [])],
  });
  return {
    args: ["-p", profile],
    chdir: options.chdir,
    cleanup: async () => { await rm(privateTemp, { force: true, recursive: true }); },
    commandPrefix: [],
    env,
    executable: config.seatbeltPath ?? "/usr/bin/sandbox-exec",
    hostCwd: mapping.hostCwd,
    sandbox: "seatbelt",
    shellPrelude: seatbeltPwdShim(await canonicalPath(mapping.toHostPath("/workspace"))),
    toLogicalPath: mapping.toLogicalPath,
  };
}

export interface PreparedSandboxOptions {
  chdir: string;
  egress?: SandboxEgress;
  environmentBinds: string[];
  /** Host paths corresponding to environmentBinds for native Seatbelt. */
  environmentPaths: string[];
  envProfile?: SessionEnvProfile;
  hostInterpreterMasks: string[];
  hostRuntimeSupport: HostRuntimeSupport;
  language: "python" | "r" | "shell";
  /** Selected NPU cards for this execution; absent keeps the sandbox without NPUs. */
  npu?: SandboxNpu;
  pathEnv: string;
  pythonPathEnv?: string;
  /** Extra read-only host paths; see `buildSandboxLaunch`. */
  readOnlyHostBinds?: readonly string[];
  /** Research source layout; see `SandboxResearchEngine`. */
  researchEngine?: SandboxResearchEngine;
  readOnlyWorkspaceRoot?: string;
  skillRoots?: SandboxSkillRoots;
  /** See `buildSandboxLaunch`; bubblewrap only. */
  tunnel?: SandboxTunnel;
  workspaceBindArgs: string[];
  workspaceRoot: string;
}

/**
 * [windows-desktop] direct (unsandboxed) launch. The child inherits the
 * host environment — Windows processes need SystemRoot & co. — with the conda
 * activation paths prepended to PATH (: win-64 interpreters
 * delay-load DLLs from Library\bin) and the operator's own Python overrides
 * stripped so they cannot leak into the managed environment.
 */
function buildDirectLaunch(options: {
  chdir: string;
  egress?: SandboxEgress;
  envProfile?: SessionEnvProfile;
  executable: string;
  language: "python" | "r" | "shell";
  pathEnv: string;
  workspaceRoot: string;
}): SandboxLaunch {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined) env[name] = value;
  }
  // Windows environment variables are case-insensitive ("Path" vs "PATH").
  const strip = (target: string) => {
    for (const name of Object.keys(env)) {
      if (name.toUpperCase() === target) delete env[name];
    }
  };
  strip("PATH");
  strip("PYTHONHOME");
  strip("PYTHONPATH");
  strip("PYTHONUSERBASE");
  // [windows-desktop] the host's proxy slots must never leak into a
  // direct launch. A host NO_PROXY="*" (or an inherited corporate proxy)
  // would silently bypass the egress gateway the policy selected, so every
  // proxy slot is stripped and, when a policy is in force, rebuilt from the
  // egress environment alone. Loopback stays direct for local services.
  strip("HTTP_PROXY");
  strip("HTTPS_PROXY");
  strip("ALL_PROXY");
  strip("NO_PROXY");
  env.PATH = options.pathEnv;
  env.HOME = options.workspaceRoot;
  if (options.language === "python") env.PYTHONNOUSERSITE = "1";
  Object.assign(env, options.egress?.env ?? {});
  if (options.egress) env.NO_PROXY = "127.0.0.1,localhost";
  for (const [name, value] of Object.entries(options.envProfile?.variables ?? {})) {
    if (profileKeyAllowed(name)) env[name] = value;
  }
  return {
    args: [],
    chdir: options.chdir,
    commandPrefix: [],
    env,
    executable: options.executable,
    hostCwd: options.chdir,
    sandbox: "none",
  };
}

/**
 * Decide, against the host, whether the `.venv` mask can and must be applied.
 *
 * bubblewrap cannot create a mount point inside the read-only source bind, so a
 * `--tmpfs` whose target is absent fails the launch with `Read-only file
 * system`. The mask is therefore emitted only when the checkout really carries a
 * `.venv` directory; anything else at that path, or an unreadable one, is a
 * refusal rather than a silently different interpreter.
 */
async function resolvedResearchEngine(
  engine: SandboxResearchEngine,
): Promise<SandboxResearchEngine> {
  const { sourceRoot } = engine;
  let kind: "absent" | "directory" | "other";
  try {
    kind = (await stat(resolve(sourceRoot, ".venv"))).isDirectory() ? "directory" : "other";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    kind = "absent";
  }
  if (kind === "other") {
    throw new Error("The research checkout's .venv is not a directory and cannot be masked");
  }
  return {
    maskVirtualEnv: engine.maskVirtualEnv === true && kind === "directory",
    sourceRoot,
    ...(engine.mountPath === undefined ? {} : { mountPath: engine.mountPath }),
  };
}

/** Build one platform-neutral launch used by ephemeral and persistent tools. */
export async function prepareSandboxLaunch(
  config: SandboxRuntimeConfig,
  options: PreparedSandboxOptions,
): Promise<SandboxLaunch> {
  // Re-establish the workspace directories right before the launch is built.
  // Every upstream creator (session creation, workspace listing) mkdirs its
  // own copy, but an external cleaner can remove the tree between those
  // calls and the spawn below; spawn then fails with a misleading
  // "spawn <sandbox executable> ENOENT" that names the executable while the
  // real missing path is the cwd. Recreating here — idempotent, and the
  // validatedWorkspace guard upstream already proved the caller expected
  // these directories to exist — shrinks that window to milliseconds.
  // A recreation is a loss signal, not a non-event: stat first and warn with
  // the recreated path, so an externally deleted tree stays observable from
  // the runner log instead of silently becoming an empty workspace. A real
  // mkdir failure still propagates — swallowing it would trade a diagnosable
  // error for an opaque spawn failure.
  await ensureWorkspaceRootExists(options.workspaceRoot);
  if (options.readOnlyWorkspaceRoot) {
    await ensureWorkspaceRootExists(options.readOnlyWorkspaceRoot);
  }
  // Internal option, but still refuse something that cannot be a safe mount
  // source: the root would shadow the whole sandbox, and /workspace or the
  // environment prefix are mounts this launcher already owns.
  for (const path of options.readOnlyHostBinds ?? []) {
    if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0") || path === "/"
      || path === "/workspace") {
      throw new TypeError("readOnlyHostBinds must be absolute non-root paths");
    }
  }
  if (executorSandboxKind(config) === "seatbelt") {
    if (options.tunnel) {
      // The tunnel is a bubblewrap descriptor hand-off; Seatbelt has no proven
      // analogue, and silently dropping the entry prefix would run the workload
      // without its transport.
      throw new Error("A model tunnel relay launch requires the bubblewrap sandbox");
    }
    if (options.researchEngine) {
      // The fixed research mount path is a bubblewrap mount; Seatbelt maps host
      // paths instead and has no equivalent, so refuse rather than approximate.
      throw new Error("A research source layout requires the bubblewrap sandbox");
    }
    return await buildSeatbeltLaunch(config, {
      ...options,
      readPaths: [...options.environmentPaths, ...(options.readOnlyHostBinds ?? [])],
    });
  }
  const researchEngine = options.researchEngine
    ? await resolvedResearchEngine(options.researchEngine)
    : undefined;
  const launch = buildSandboxLaunch({
    ...options,
    researchEngine,
    ...await sandboxLaunchProfile(config.bwrapPath),
  });
  launch.executable = config.bwrapPath;
  return launch;
}

/** Recreate a vanished workspace root once, naming the loss on the runner log. */
async function ensureWorkspaceRootExists(workspaceRoot: string): Promise<void> {
  let present = true;
  try {
    present = (await stat(workspaceRoot)).isDirectory();
  } catch {
    present = false;
  }
  if (present) return;
  console.warn(`Sandbox workspace directory vanished and was recreated empty: ${workspaceRoot}`);
  await mkdir(workspaceRoot, { recursive: true });
}

/** Check link targets in the execution namespace, never by dereferencing host data. */
export async function assertSandboxWorkspaceLinks(
  config: SandboxRuntimeConfig,
  launch: SandboxLaunch,
  workspaceRoot: string,
  readOnlyWorkspaceRoot?: string,
  signal?: AbortSignal,
): Promise<void> {
  const links: Buffer[] = [];
  const writablePath = workspaceBindArguments(workspaceRoot, readOnlyWorkspaceRoot).chdir;
  const slash = Buffer.from("/");
  async function visit(host: Buffer, sandbox: Buffer): Promise<void> {
    for (const entry of await readdir(host, { withFileTypes: true, encoding: "buffer" })) {
      const path = Buffer.concat([host, slash, entry.name]);
      const visible = Buffer.concat([sandbox, slash, entry.name]);
      if (entry.isSymbolicLink()) links.push(visible);
      else if (entry.isDirectory()) await visit(path, visible);
    }
  }
  await visit(Buffer.from(workspaceRoot), Buffer.from(launch.sandbox === "seatbelt" ? workspaceRoot : writablePath));
  if (readOnlyWorkspaceRoot) {
    await visit(Buffer.from(readOnlyWorkspaceRoot), Buffer.from(launch.sandbox === "seatbelt" ? readOnlyWorkspaceRoot
      : writablePath === "/workspace" ? "/parent_workspace" : "/workspace"));
  }
  if (!links.length) return;
  signal?.throwIfAborted();
  // NUL-separated stdin keeps arbitrary filenames out of shell source and argv.
  const script = `while IFS= read -r -d '' path; do
    if ! test -e "$path" || ! test -r "$path"; then
      printf 'Workspace symlink %q is not readable in the sandbox. Copy or upload the real data into the workspace, or use workspace_transfer between managed workspaces; replace the link with a workspace-relative link to that data.\\n' "$path" >&2
      exit 78
    fi
  done`;
  const child = await spawnSandboxProcess(config, { ...launch, commandPrefix: [] },
    [sandboxCommandPath(launch, "/usr/bin/bash", "/bin/bash"), "--noprofile", "--norc", "-c", script], "baseline");
  if (child.exitCode !== null || child.signalCode !== null) {
    const early = drainPaused(child.stderr).trim();
    if ((child.exitCode ?? 1) !== 0) throw new Error(early || "Sandbox workspace symlink validation did not complete");
    return;
  }
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => { stderr = truncateToBudget(stderr + chunk.toString(), 8192); });
  child.stdout.resume();
  child.stdin.on("error", () => { /* An early rejection can close stdin before all links are sent. */ });
  const abort = () => { killSandboxProcess(child); };
  const timer = setTimeout(abort, 30_000);
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  try {
    const closed = new Promise<number | null>((done, reject) => {
      child.once("error", reject);
      child.once("close", done);
    });
    child.stdin.end(Buffer.concat(links.flatMap((path) => [path, Buffer.from([0])])));
    const code = await closed;
    signal?.throwIfAborted();
    if (code !== 0) throw new Error(stderr.trim() || "Sandbox workspace symlink validation did not complete");
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

/** Host path for a command or injected runtime, preserving Linux mount paths. */
export function sandboxCommandPath(launch: SandboxLaunch, linuxPath: string, hostPath: string): string {
  // Bubblewrap sees the Linux mount path; Seatbelt and "none" run the host path.
  return launch.sandbox === "bubblewrap" ? linuxPath : hostPath;
}

const sandboxProcessGroups = new WeakSet<ChildProcessWithoutNullStreams>();

/** Bytes still sitting in a paused stream after the process has already exited. */
function drainPaused(stream: Readable): string {
  if (stream.readableFlowing) return "";
  const chunks: Buffer[] = [];
  let chunk = stream.read() as Buffer | null;
  while (chunk) {
    chunks.push(chunk);
    chunk = stream.read() as Buffer | null;
  }
  return Buffer.concat(chunks).toString();
}

/** Kill the namespace init as well as the monitor, including during bwrap setup. */
export function killSandboxProcess(child: ChildProcessWithoutNullStreams): boolean {
  // [windows-desktop] The non-sandbox path also goes through the platform facade:
  // posix unchanged (SIGKILL on the single child), win32 taskkill /T covers the whole tree. See #482.
  if (!sandboxProcessGroups.has(child) || !child.pid) return terminateTree(child);
  try {
    process.kill(-child.pid, "SIGKILL");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

/**
 * Distinguish the two ENOENT sources an absolute-path spawn can hit. libuv's
 * message always names the executable, so a missing cwd reads as "the sandbox
 * binary is gone" — the exact misdirection of a support case where the
 * workspace directory had been removed by an external cleaner and twelve
 * consecutive shells failed with `spawn /usr/bin/sandbox-exec ENOENT` while
 * the binary was present and the seatbelt probe passed. Failing closed here,
 * with the path that is actually missing in the message, keeps that failure
 * diagnosable from the execution record alone.
 *
 * The executable precheck applies to absolute paths only. `access()` resolves
 * a bare command name against the runner's own CWD, while the spawn itself
 * resolves it against the child environment's PATH — two different lookup
 * semantics, so a bare name can be resolvable at spawn time while the
 * precheck reports it missing (Linux bubblewrap configurations use the bare
 * `bwrap` command). A bare name is left to the spawn's own ENOENT, which
 * names the executable and is therefore already unambiguous.
 */
async function assertLaunchPaths(launch: SandboxLaunch, executable: string): Promise<void> {
  if (isAbsolute(executable)) {
    try {
      await access(executable, constants.X_OK);
    } catch {
      throw new Error(`Sandbox executable is missing or not executable: ${executable}`);
    }
  }
  if (launch.hostCwd !== undefined) {
    let exists = true;
    try {
      exists = (await stat(launch.hostCwd)).isDirectory();
    } catch {
      exists = false;
    }
    if (!exists) {
      throw new Error(`Sandbox workspace directory does not exist: ${launch.hostCwd}`);
    }
  }
}

/** Wait, bounded, for a killed process to emit its terminal event. */
const childTerminals = new WeakMap<ChildProcessWithoutNullStreams, Promise<void>>();

/** Subscribe in the spawn turn, including to error: supervision can fail
 * before the ordinary executor has received the child and installed handlers. */
function ownSandboxChild(child: ChildProcessWithoutNullStreams): void {
  childTerminals.set(child, new Promise<void>(done => {
    child.once("exit", () => done());
    child.once("close", () => done());
    child.on("error", () => { if (!child.pid) done(); });
  }));
}

async function sandboxTerminationProof(child: ChildProcessWithoutNullStreams, sandbox: SandboxKind): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) {
    const terminal = childTerminals.get(child);
    if (!terminal) throw new Error("The sandbox terminal event is not owned");
    await terminal;
  }
  if (sandbox === "bubblewrap" && child.pid) {
    // An owned terminal event plus a kernel read proving this monitor ended
    // has the same namespace-init teardown guarantee as ended-at-spawn.
    const outcome = captureExecutionBoundaryOutcome(`joined:${child.pid}`,
      { pid: child.pid, kind: "pid-namespace", sandbox });
    if (outcome.status !== "ended") throw new Error("The joined sandbox boundary is still unverified");
  }
}

const launchCleanups = new WeakMap<SandboxLaunch, () => Promise<void>>();
async function cleanupSandboxLaunch(launch: SandboxLaunch, error: unknown): Promise<void> {
  if (!launch.cleanup) return;
  let cleanup = launchCleanups.get(launch);
  if (!cleanup) {
    const action = launch.cleanup;
    let result: Promise<void> | undefined;
    cleanup = () => result ??= Promise.resolve().then(action);
    launchCleanups.set(launch, cleanup);
  }
  await cleanupExecutionResource(error, cleanup, "sandbox-launch");
}

async function waitForSandboxExit(child: ChildProcessWithoutNullStreams, graceMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  return await new Promise<boolean>((resolveExit) => {
    const cleanup = () => {
      clearTimeout(timer);
      child.off("exit", onExit);
      child.off("close", onExit);
    };
    const onExit = () => { cleanup(); resolveExit(true); };
    const timer = setTimeout(() => { cleanup(); resolveExit(false); }, graceMs);
    child.once("exit", onExit);
    child.once("close", onExit);
  });
}

/**
 * Stop a process whose spawn turn failed, and say whether its whole tree is
 * provably gone.
 *
 * The caller was holding a live child and then lost the record that would have
 * supervised it, so "kill it" alone is not enough: the sandbox's own bound has
 * to be checked. A bubblewrap tree is bounded by its PID namespace, which a
 * descendant can keep alive after leaving the group via setsid(); only an
 * empty namespace proves it ended. A "none" process has no such namespace, so
 * its own exit is the proof. Any doubt returns false, and the caller must
 * report an unverified termination rather than release the workspace.
 */
async function stopUnrecordedSandbox(
  child: ChildProcessWithoutNullStreams,
  sandbox: SandboxKind,
  graceMs: number,
): Promise<boolean> {
  if (sandbox === "bubblewrap" && child.pid) {
    // Capture on the same turn path the normal flow uses; the id here is only
    // a label, never persisted.
    const outcome = captureExecutionBoundaryOutcome(`unrecorded:${child.pid}`,
      { pid: child.pid, kind: "pid-namespace", sandbox: "bubblewrap" });
    if (outcome.status === "ended") return await waitForSandboxExit(child, graceMs);
    if (outcome.status === "captured") {
      const stopped = await terminateExecutionBoundary(outcome.handle, {
        termGraceMs: Math.max(0, Math.min(graceMs, DEFAULT_BOUNDARY_TERM_GRACE_MS)),
        killGraceMs: Math.max(0, Math.min(graceMs, DEFAULT_BOUNDARY_KILL_GRACE_MS)),
      });
      if (stopped.confirmed) return await waitForSandboxExit(child, graceMs);
    }
  }
  // Group kill is still worth attempting: it stops the monitor even when the
  // namespace could not be read. It is not, by itself, proof of termination.
  killSandboxProcess(child);
  const joined = await waitForSandboxExit(child, graceMs);
  return (!child.pid || sandbox !== "bubblewrap") && joined;
}

/**
 * One already-connected stream the sandbox payload must receive on a fixed
 * descriptor. The Runner keeps the other end; only the sandbox's end is handed
 * over here, and it is never named on the filesystem or mounted.
 */
export interface SandboxInheritedDescriptor {
  /**
   * stdio index inside the child. `3` is reserved by `--seccomp 3`, so the
   * model tunnel uses `4`; nothing else may claim either one.
   */
  readonly index: number;
  /** Connected duplex stream whose descriptor the payload adopts. */
  readonly stream: Stream;
}

/** Spawn through the selected sandbox and attach Linux seccomp when applicable. */
export async function spawnSandboxProcess(
  config: SandboxRuntimeConfig,
  launch: SandboxLaunch,
  commandArguments: string[],
  seccompVariant: SeccompVariant,
  closeFilter: (handle: FileHandle) => Promise<void> = (handle) => handle.close(),
  onSpawned?: (child: ChildProcessWithoutNullStreams, sandbox: SandboxKind) => void,
  /**
   * Optional extra descriptor for the payload. Absent for every caller today;
   * only a launch that has proven the descriptor path may pass one, because a
   * descriptor that never arrives must fail the launch rather than degrade.
   */
  inherited?: SandboxInheritedDescriptor,
): Promise<ChildProcessWithoutNullStreams> {
  const kind = launch.sandbox ?? executorSandboxKind(config);
  const graceMs = config.terminationGraceMs ?? DEFAULT_TERMINATION_GRACE_MS;
  if (inherited) {
    // Refuse instead of silently dropping the descriptor: a payload that
    // expects a tunnel but is spawned without one would start a research
    // workload with no transport, which is the failure this parameter exists
    // to make loud. Only bubblewrap has a proven descriptor path.
    if (kind !== "bubblewrap") {
      throw new Error("Inherited descriptors are supported only by the bubblewrap sandbox");
    }
    if (!Number.isSafeInteger(inherited.index) || inherited.index < 4) {
      throw new Error("An inherited descriptor index must be an integer of at least 4");
    }
  }
  // The record callback runs after the process exists but before anyone else
  // can hear about it. If it fails (an unreadable identity, or the ledger
  // refusing the row), the child is still ours and still running: stop it and
  // say whether that could be proven, so a caller never receives an
  // unsupervised process and never claims a termination it did not verify.
  const record = async (child: ChildProcessWithoutNullStreams, sandbox: SandboxKind): Promise<void> => {
    try {
      onSpawned?.(child, sandbox);
    } catch (error) {
      let stopped = false;
      try {
        stopped = await stopUnrecordedSandbox(child, sandbox, graceMs);
      } catch {
        // A failed kill leaves the same doubt as an unconfirmed one.
      }
      if (stopped) throw error;
      throw new ProcessTerminationUnverifiedError(
        `Sandbox supervision failed after the process started, and its termination could not be verified: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error, termination: sandboxTerminationProof(child, sandbox) });
    }
  };
  if (kind === "none") {
    // [windows-desktop] no namespace init, no seccomp — spawn the
    // interpreter directly. killSandboxProcess routes this through
    // terminateTree (taskkill /T on win32), so timeout/abort still work.
    try {
      await assertLaunchPaths(launch, launch.executable!);
      const direct = spawn(launch.executable!, [...launch.commandPrefix, ...commandArguments], {
        cwd: launch.hostCwd,
        env: launch.env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      }) as ChildProcessWithoutNullStreams;
      ownSandboxChild(direct);
      await record(direct, "none");
      return direct;
    } catch (error) {
      await cleanupSandboxLaunch(launch, error);
      throw error;
    }
  }
  let filter: Awaited<ReturnType<typeof open>> | undefined;
  try {
    if (kind === "bubblewrap") {
      filter = await open(await ensureSeccompFilter(config.dataDir, seccompVariant), "r");
    }
    await assertLaunchPaths(launch, launch.executable ?? config.bwrapPath);
    const processGroup = kind === "bubblewrap";
    const stdio: Array<"pipe" | Stream | number> = filter
      ? ["pipe", "pipe", "pipe", filter.fd]
      : ["pipe", "pipe", "pipe"];
    if (inherited) {
      while (stdio.length < inherited.index) stdio.push("pipe");
      stdio[inherited.index] = inherited.stream;
    }
    const child = spawn(launch.executable ?? config.bwrapPath, [
      // Node establishes a new session before exec. Keep bwrap's namespace init
      // in that group: --new-session would move it out of reach of group kill.
      ...launch.args.filter((arg) => !processGroup || arg !== "--new-session"),
      ...launch.commandPrefix,
      ...commandArguments,
    ], {
      detached: processGroup,
      ...(launch.hostCwd ? { cwd: launch.hostCwd } : {}),
      env: launch.sandbox === "seatbelt" ? launch.env : undefined,
      stdio,
    }) as ChildProcessWithoutNullStreams;
    ownSandboxChild(child);
    if (processGroup) {
      sandboxProcessGroups.add(child);
      child.once("close", () => sandboxProcessGroups.delete(child));
    }
    // No await may precede this call: identity has to be read from the kernel
    // while the pid provably still names the process that was just created.
    await record(child, kind);
    // Do not await this close. A missing device node makes bwrap exit in the
    // same turn, and that close event is delivered while the fd close is in
    // flight. Waiting here returns the child only after the caller can no
    // longer hear it, so the execution promise stays pending until the
    // timeout timer is the last handle and the event loop drains.
    if (filter) void closeFilter(filter).catch(() => undefined);
    return child;
  } catch (error) {
    await filter?.close().catch(() => undefined);
    await cleanupSandboxLaunch(launch, error);
    throw error;
  }
}

export async function executePython(
  config: ExecutorConfig,
  request: PythonExecutionRequest,
  signal?: AbortSignal,
  environmentStore?: EnvironmentStore,
  envProfile?: SessionEnvProfile,
  gateways?: EgressGatewayRegistry,
): Promise<PythonExecutionResult> {
  const language: ScientificLanguage = request.language ?? "python";
  const kernelMode = request.kernelMode ?? "ephemeral";
  if (!request.code.trim()) throw new Error(`${language === "python" ? "Python" : "R"} code is required`);
  if (!request.executionId?.trim()) throw new Error("Execution ID is required");
  if (kernelMode !== "ephemeral") throw new Error("Persistent execution requires the kernel manager");
  const baseNetworkAccess = epochSandboxNetworkAccess(request.permissionEpoch);
  // One execution owns this gateway. A shared policy gateway cannot attribute denials.
  const networkAccess = baseNetworkAccess.mode === "none" ? baseNetworkAccess : {
    ...baseNetworkAccess, revision: `${baseNetworkAccess.revision}:execution:${randomUUID()}`,
  };
  let failure: unknown;
  try {
  if (request.permissionEpoch.mounts.length !== 1
    || request.permissionEpoch.mounts[0]?.source !== "workspace"
    || request.permissionEpoch.mounts[0]?.mode !== "read-write") {
    throw new Error("M1 runner accepts exactly one read-write workspace mount");
  }

  const maxWorkspaceBytes = resolveQuotaBytes(request.maxWorkspaceBytes, config.maxWorkspaceBytes, "maxWorkspaceBytes");
  const maxOutputBytes = resolveQuotaBytes(request.maxOutputBytes, config.maxOutputBytes, "maxOutputBytes");
  const workspaceRoot = await validatedWorkspace(config.dataDir, request.workspaceRoot, config.extraWorkspaceRoots);
  await assertWorkspaceWithinQuota(workspaceRoot, maxWorkspaceBytes);
  const readOnlyWorkspaceRoot = request.readOnlyWorkspaceRoot
    ? await validatedWorkspace(config.dataDir, request.readOnlyWorkspaceRoot, config.extraWorkspaceRoots)
    : undefined;
  const skillRoots = await resolveSandboxSkillRoots(config.dataDir, workspaceRoot, request.skillPackagesRoot);
  const before = request.explicitHandoff ? new Map<string, string>() : await workspaceSnapshot(workspaceRoot);
  const startedAt = new Date().toISOString();
  const runtime = environmentStore?.capability.available
    ? environmentStore.resolveRuntime(request.environmentRevisionId, language)
    : undefined;
  if (!runtime && language !== "python") {
    throw new Error("R execution requires the scientific environment capability");
  }
  if (!runtime && request.environmentRevisionId
    && request.environmentRevisionId !== request.permissionEpoch.environmentRevisionId) {
    throw new Error("Named environment execution requires the scientific environment capability");
  }
  if (runtime) await access(runtime.interpreterPath);
  const environmentRevisionId = runtime?.revision.id
    ?? request.environmentRevisionId
    ?? request.permissionEpoch.environmentRevisionId;
  const sandbox = executorSandboxKind(config);
  if (sandbox === "none" && language !== "python") {
    // [windows-desktop] only the Python path is verified for direct
    // execution; fail clearly instead of half-launching R.
    throw new Error("R execution requires a sandboxed runner; the direct-execution provider (Windows) supports Python only");
  }
  // Host interpreter masks are bwrap bind arguments; Seatbelt and direct
  // execution never consume them, and /usr/bin does not exist on Windows.
  const hostInterpreterMasks = runtime && sandbox === "bubblewrap" ? await hostInterpreterMaskArguments() : [];
  const hostRuntimeSupport = await resolveHostRuntimeSupport(config.dataDir);
  const localPythonPackages = !runtime && language === "python"
    ? await localPythonPackagePath(config)
    : undefined;
  const workspaceBinds = workspaceBindArguments(workspaceRoot, readOnlyWorkspaceRoot);
  const hostPython = !runtime && language === "python" ? await nativePythonPath(config, sandbox) : undefined;
  const npu = await resolveExecutionNpu(config, request.npuDevices,
    async () => await sandboxLaunchProfile(config.bwrapPath));
  const egress = await prepareSandboxEgress(config.dataDir, networkAccess, gateways, sandbox, request.sandboxEgressProxy);
  const launch = sandbox === "none"
    ? buildDirectLaunch({
        chdir: workspaceRoot,
        egress,
        envProfile,
        executable: runtime ? runtime.interpreterPath : hostPython!,
        language,
        pathEnv: [
          ...(runtime ? condaActivationPaths(runtime.prefixPath) : []),
          process.env.PATH ?? "",
        ].filter(Boolean).join(delimiter),
        workspaceRoot,
      })
    : await prepareSandboxLaunch(config, {
    npu,
    chdir: await resolveProfileChdir(envProfile, workspaceBinds, workspaceRoot, readOnlyWorkspaceRoot),
    egress,
    environmentBinds: runtime
      ? environmentPrefixBindArguments(runtime.prefixPath)
      : localPythonPackageBindArguments(localPythonPackages),
    environmentPaths: [
      ...(runtime ? [runtime.prefixPath] : []),
      ...(localPythonPackages ? [localPythonPackages] : []),
      ...(hostPython ? [dirname(dirname(hostPython))] : []),
    ],
    envProfile,
    hostInterpreterMasks,
    hostRuntimeSupport,
    language,
    pathEnv: runtime
      ? (sandbox === "seatbelt" ? `${resolve(runtime.prefixPath, "bin")}:/usr/bin:/bin` : "/opt/science-env/bin:/usr/bin")
      : "/usr/bin:/bin",
    pythonPathEnv: localPythonPackages
      ? (sandbox === "seatbelt" ? localPythonPackages : LOCAL_PYTHON_PACKAGES_MOUNT)
      : undefined,
    readOnlyWorkspaceRoot,
    skillRoots,
    workspaceBindArgs: workspaceBinds.args,
    workspaceRoot,
  });
  await assertSandboxWorkspaceLinks(config, launch, workspaceRoot, readOnlyWorkspaceRoot, signal);
  const commandArguments = sandbox === "none"
    ? [
        // The interpreter is the launch executable; argv carries flags only.
        ...(localPythonPackages ? [] : ["-I"]),
        "-",
      ]
    : [
    runtime
      ? sandboxCommandPath(
          launch,
          `/opt/science-env/bin/${language === "python" ? "python" : "R"}`,
          runtime.interpreterPath,
        )
      : hostPython ?? "/usr/bin/python3",
    ...(language === "python" ? [
      ...(localPythonPackages ? [] : ["-I"]),
      "-",
    ] : ["--vanilla", "--slave"]),
  ];

  const processResult = await runSandboxed(
    config,
    launch,
    commandArguments,
    request.code,
    executionTimeoutMs(request.executionTimeoutMs, config.execTimeoutMs),
    workspaceRoot,
    signal,
    language === "python" ? "Python execution" : "R execution",
    maxWorkspaceBytes,
    maxOutputBytes,
    seccompVariantFor(networkAccess, Boolean(npu)),
  );
  await assertWorkspaceWithinQuota(workspaceRoot, maxWorkspaceBytes);

  const after = request.explicitHandoff ? new Map<string, string>() : await workspaceSnapshot(workspaceRoot);
  const createdFiles = [...after.keys()].filter((path) => !before.has(path)).toSorted();
  const modifiedFiles = [...after.entries()]
    .filter(([path, fingerprint]) => before.has(path) && before.get(path) !== fingerprint)
    .map(([path]) => path)
    .toSorted();

  return {
    ...processResult,
    cgroupMode: RESOURCE_LIMIT_MODE,
    createdFiles,
    environmentRevisionId,
    environmentVariables: launch.env,
    executionId: request.executionId,
    finishedAt: new Date().toISOString(),
    modifiedFiles,
    kernelId: `ephemeral:${request.executionId}`,
    kernelMode,
    language,
    networkDeniedHosts: await gateways?.deniedHosts(networkAccess.revision),
    networkAccessRevision: baseNetworkAccess.revision,
    networkPolicy: networkAccess.mode,
    runnerVersion: RUNNER_VERSION,
    sandbox,
    startedAt,
    workingDirectory: launch.chdir,
  };
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    if (networkAccess.mode !== "none" && gateways) await cleanupExecutionResource(failure,
      () => gateways.release(networkAccess.revision), "execution-gateway");
  }
}

export async function executeShell(
  config: ExecutorConfig,
  request: ShellExecutionRequest,
  signal?: AbortSignal,
  envProfile?: SessionEnvProfile,
  gateways?: EgressGatewayRegistry,
  runtime?: import("./environment-store.js").EnvironmentRuntime,
  onOutput?: (stream: "stdout" | "stderr", chunk: Buffer) => void,
  environmentStore?: Pick<EnvironmentStore, "capability" | "resolveRuntime">,
  expectedEnvironmentRevisionId?: string,
  /** Receives the spawned monitor synchronously so the ledger can capture its identity. */
  lifecycle?: ExecutionLifecycle,
): Promise<ShellExecutionResult> {
  if (!request.code.trim()) throw new Error("Shell code is required");
  if (!request.executionId?.trim()) throw new Error("Execution ID is required");
  const baseNetworkAccess = epochSandboxNetworkAccess(request.permissionEpoch);
  // One execution owns this gateway. A shared policy gateway cannot attribute denials.
  const networkAccess = baseNetworkAccess.mode === "none" ? baseNetworkAccess : {
    ...baseNetworkAccess, revision: `${baseNetworkAccess.revision}:execution:${randomUUID()}`,
  };
  let failure: unknown;
  const retainResource = lifecycle?.retainResource;
  if (retainResource && networkAccess.mode !== "none" && gateways) {
    retainResource(() => gateways.release(networkAccess.revision), "execution-gateway");
  }
  try {
  if (request.permissionEpoch.mounts.length !== 1
    || request.permissionEpoch.mounts[0]?.source !== "workspace"
    || request.permissionEpoch.mounts[0]?.mode !== "read-write") {
    throw new Error("Shell execution accepts exactly one read-write workspace mount");
  }
  if (executorSandboxKind(config) === "none") {
    // [windows-desktop] Provider A runs the agent's shell code through
    // m2-bash inside the managed conda environment (see executeEnvironmentShell).
    // POSIX/darwin Provider A has no managed shell contract: it uses the host
    // /bin/bash, exactly as the Seatbelt path does, and only borrows a managed
    // environment's activation paths so its interpreter resolves.
    return await (process.platform === "win32"
      ? executeEnvironmentShell(config, request, signal, envProfile, gateways, runtime, onOutput, environmentStore)
      : executeHostShell(config, request, signal, envProfile, gateways, runtime, onOutput));
  }

  const maxWorkspaceBytes = resolveQuotaBytes(request.maxWorkspaceBytes, config.maxWorkspaceBytes, "maxWorkspaceBytes");
  const maxOutputBytes = resolveQuotaBytes(request.maxOutputBytes, config.maxOutputBytes, "maxOutputBytes");
  const workspaceRoot = await validatedWorkspace(config.dataDir, request.workspaceRoot, config.extraWorkspaceRoots);
  await assertWorkspaceWithinQuota(workspaceRoot, maxWorkspaceBytes);
  const readOnlyWorkspaceRoot = request.readOnlyWorkspaceRoot
    ? await validatedWorkspace(config.dataDir, request.readOnlyWorkspaceRoot, config.extraWorkspaceRoots)
    : undefined;
  const skillRoots = await resolveSandboxSkillRoots(config.dataDir, workspaceRoot, request.skillPackagesRoot);
  const before = request.explicitHandoff ? new Map<string, string>() : await workspaceSnapshot(workspaceRoot);
  const startedAt = new Date().toISOString();
  const hostRuntimeSupport = await resolveHostRuntimeSupport(config.dataDir);
  const localPythonPackages = await localPythonPackagePath(config);
  const workspaceBinds = workspaceBindArguments(workspaceRoot, readOnlyWorkspaceRoot);
  const sandbox = executorSandboxKind(config);
  const actualEnvironmentRevisionId = runtime?.revision.id ?? (sandbox === "seatbelt"
    ? SYSTEM_SHELL_SEATBELT_ENVIRONMENT_REVISION_ID : SYSTEM_SHELL_ENVIRONMENT_REVISION_ID);
  if (expectedEnvironmentRevisionId !== undefined && actualEnvironmentRevisionId !== expectedEnvironmentRevisionId) {
    throw new Error("RECOVERY_ENVIRONMENT_CHANGED");
  }
  if (request.environmentId && runtime?.environment.id !== request.environmentId) {
    throw new Error("Selected environment requires an active Runner environment lease");
  }
  let chdir = await resolveProfileChdir(envProfile, workspaceBinds, workspaceRoot, readOnlyWorkspaceRoot);
  if (request.cwd !== undefined) {
    if (isAbsolute(request.cwd)) throw new Error("cwd must be workspace-relative");
    const directory = await realpath(resolve(workspaceRoot, request.cwd));
    const relativePath = relative(workspaceRoot, directory);
    if (relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
      throw new Error("cwd must remain inside the writable workspace");
    }
    if (!(await stat(directory)).isDirectory()) throw new Error("cwd must be a directory");
    chdir = sandbox === "seatbelt" ? directory : `${workspaceBinds.chdir}/${relativePath}`;
  }
  const npu = await resolveExecutionNpu(config, request.npuDevices,
    async () => await sandboxLaunchProfile(config.bwrapPath));
  // Resolved once so the value can be filtered and reused: as a template
  // literal, `${undefined}` is the truthy string "undefined", which would put a
  // cwd-relative entry first on PATH for every non-Sitebelt shell.
  const shellPythonDirectoryPath = await shellPythonDirectory(config, sandbox);
  // The interpreter the shell is about to prefer has to be readable inside the
  // sandbox, or `execve` fails and the entry makes things worse than the noisy
  // shim it replaced. `executePython` grants the same prefix for the same
  // reason; `python3` inside that directory needs its `lib/` too, hence two
  // levels rather than the directory itself.
  const shellPythonPrefix = shellPythonDirectoryPath === undefined
    ? undefined
    : dirname(shellPythonDirectoryPath);
  const preparedLaunch = await prepareSandboxLaunch(config, {
    npu,
    chdir,
    egress: await prepareSandboxEgress(config.dataDir, networkAccess, gateways, sandbox, request.sandboxEgressProxy),
    environmentBinds: runtime ? environmentPrefixBindArguments(runtime.prefixPath) : localPythonPackageBindArguments(localPythonPackages),
    environmentPaths: [
      ...(runtime ? [runtime.prefixPath] : []),
      ...(runtime ? [] : localPythonPackages ? [localPythonPackages] : []),
      ...(shellPythonPrefix === undefined ? [] : [shellPythonPrefix]),
    ],
    envProfile,
    hostInterpreterMasks: [],
    hostRuntimeSupport,
    language: "shell",
    pathEnv: runtime
      ? `${sandbox === "seatbelt" ? resolve(runtime.prefixPath, "bin") : "/opt/science-env/bin"}:/usr/bin:/bin`
      // A managed environment owns the interpreter; without one the shell gets
      // the host's, and on macOS that must not be the Xcode shim (#1799). The
      // directory is only prepended when it holds a real binary, so a host
      // without Command Line Tools keeps the previous single-entry PATH.
      // Filter the value, not its string form: `${undefined}` is "undefined",
      // which is truthy and would survive the filter as a relative entry.
      : shellPathEnv(shellPythonDirectoryPath),
    pythonPathEnv: !runtime && localPythonPackages
      ? (sandbox === "seatbelt" ? localPythonPackages : LOCAL_PYTHON_PACKAGES_MOUNT)
      : undefined,
    readOnlyWorkspaceRoot,
    skillRoots,
    workspaceBindArgs: workspaceBinds.args,
    workspaceRoot,
  });
  if (retainResource && preparedLaunch.cleanup) retainResource(preparedLaunch.cleanup, "sandbox-launch");
  const launch = retainResource ? { ...preparedLaunch, cleanup: undefined } : preparedLaunch;
  await assertSandboxWorkspaceLinks(config, launch, workspaceRoot, readOnlyWorkspaceRoot, signal);
  const commandArguments = [
    sandboxCommandPath(launch, "/usr/bin/bash", "/bin/bash"),
    "--noprofile",
    "--norc",
    "-euo",
    "pipefail",
    "-s",
  ];

  const processResult = await runSandboxed(
    config,
    launch,
    commandArguments,
    `${launch.shellPrelude ?? ""}${request.recoveryMetadataPath ? `export SCIENCEDISCOVERY_EXECUTION_ID='${request.executionId.replaceAll("'", "'\"'\"'")}'\n` : ""}${request.code}`,
    executionTimeoutMs(request.executionTimeoutMs, config.execTimeoutMs),
    workspaceRoot,
    signal,
    "Shell execution",
    maxWorkspaceBytes,
    maxOutputBytes,
    seccompVariantFor(networkAccess, Boolean(npu)),
    onOutput,
    lifecycle
      ? (child, sandbox) => lifecycle.spawned({
          pid: child.pid ?? 0,
          kind: sandbox === "bubblewrap" ? "pid-namespace" : "process",
          sandbox,
        })
      : undefined,
  );
  await assertWorkspaceWithinQuota(workspaceRoot, maxWorkspaceBytes);
  // Every shim invocation prints the same Xcode cache warnings (#1799). They
  // never change the exit code, so they are removed before the model reads
  // stderr and reported once through the diagnostic instead.
  const strippedStderr = stripShimCacheWarnings(processResult.stderr);
  const diagnostic = shellFailureDiagnostic(processResult.exitCode, processResult.stderr, sandbox);

  const after = request.explicitHandoff ? new Map<string, string>() : await workspaceSnapshot(workspaceRoot);
  const shellCreatedFiles = [...after.keys()].filter((path) => !before.has(path)).toSorted();
  const shellModifiedFiles = [...after.entries()]
    .filter(([path, fingerprint]) => before.has(path) && before.get(path) !== fingerprint)
    .map(([path]) => path);
  return {
    ...processResult,
    ...(diagnostic ? { diagnostic } : {}),
    cgroupMode: RESOURCE_LIMIT_MODE,
    createdFiles: shellCreatedFiles,
    environmentRevisionId: runtime?.revision.id ?? (sandbox === "seatbelt"
      ? SYSTEM_SHELL_SEATBELT_ENVIRONMENT_REVISION_ID
      : SYSTEM_SHELL_ENVIRONMENT_REVISION_ID),
    environmentVariables: launch.env,
    executionId: request.executionId,
    finishedAt: new Date().toISOString(),
    kernelId: `ephemeral:${request.executionId}`,
    kernelMode: "ephemeral",
    language: "shell",
    modifiedFiles: shellModifiedFiles.toSorted(),
    networkDeniedHosts: await gateways?.deniedHosts(networkAccess.revision),
    networkAccessRevision: baseNetworkAccess.revision,
    networkPolicy: networkAccess.mode,
    runnerVersion: RUNNER_VERSION,
    sandbox,
    startedAt,
    stderr: strippedStderr,
    workingDirectory: launch.chdir,
  };
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    if (!retainResource && networkAccess.mode !== "none" && gateways) await cleanupExecutionResource(failure,
      () => gateways.release(networkAccess.revision), "execution-gateway");
  }
}


const directTargetIdentity = `${hostname()}:${randomUUID()}`;

/** Probe the host shell independently of sandbox readiness; no command is run. */
export async function directExecutionCapability(): Promise<import("@sciencediscovery/schema").DirectExecutionCapability> {
  let available = process.platform === "linux" || process.platform === "darwin";
  try { await access("/bin/bash", constants.X_OK); } catch { available = false; }
  const user = userInfo();
  return { available, target: directTargetIdentity, account: `${user.username}:${user.uid}:${user.gid}` };
}

/** Validate the consent workspace on the machine that will execute it. No code runs. */
export async function directExecutionWorkspace(config: Pick<ExecutorConfig, "dataDir">, root: string, cwdValue: string) {
  const workspaceRoot = await validatedWorkspace(config.dataDir, root);
  if (isAbsolute(cwdValue)) throw new Error("Direct cwd must be workspace-relative");
  const directory = await realpath(resolve(workspaceRoot, cwdValue));
  // "." is the one canonical form of the workspace root. An empty string is the
  // same directory, and rendering it as "." on the approval card while
  // authorizing "" made the displayed value unsubmittable (#1696).
  const cwd = relative(workspaceRoot, directory) || ".";
  if (cwd === ".." || cwd.startsWith(`..${sep}`) || isAbsolute(cwd) || !(await stat(directory)).isDirectory()) {
    throw new Error("Direct cwd must be inside the approved workspace");
  }
  return { workspaceRoot, cwd };
}

/** Only called through the separately authenticated direct-execution endpoint. */
export async function executeDirectShell(
  config: ExecutorConfig, request: ShellExecutionRequest, signal: AbortSignal,
  onOutput?: (stream: "stdout" | "stderr", chunk: Buffer) => void,
): Promise<ShellExecutionResult> {
  signal.throwIfAborted();
  if (!request.code.trim() || !request.executionId?.trim()) throw new Error("Direct code and execution ID are required");
  const capability = await directExecutionCapability();
  const authorization = request.directAuthorization;
  if (!capability.available || !authorization?.authorizationId || !authorization.runId
    || authorization.target !== capability.target || authorization.account !== capability.account
    // An absent request cwd means the workspace root, whose canonical form is ".".
    || authorization.agentId !== request.agentId || (request.cwd ?? ".") !== authorization.cwd || request.runnerWorkspaceKey !== authorization.runnerWorkspaceKey
    || request.environmentId || request.kernelMode === "persistent") {
    throw new Error("Direct execution requires current target/account authorization and an ephemeral shell");
  }
  const { workspaceRoot, cwd: canonicalCwd } = await directExecutionWorkspace(config, request.workspaceRoot, authorization.cwd);
  if (authorization.workspaceRoot !== workspaceRoot || authorization.cwd !== canonicalCwd) throw new Error("Direct workspace scope changed");
  const cwd = resolve(workspaceRoot, canonicalCwd);
  const maxWorkspaceBytes = resolveQuotaBytes(request.maxWorkspaceBytes, config.maxWorkspaceBytes, "maxWorkspaceBytes");
  const maxOutputBytes = resolveQuotaBytes(request.maxOutputBytes, config.maxOutputBytes, "maxOutputBytes");
  await assertWorkspaceWithinQuota(workspaceRoot, maxWorkspaceBytes);
  const before = request.explicitHandoff ? new Map<string, string>() : await workspaceSnapshot(workspaceRoot);
  const startedAt = new Date().toISOString();
  // Do not inject Runner service credentials into the process environment. Host
  // filesystem/network access is still unrestricted and is disclosed at consent.
  const env = { PATH: "/usr/bin:/bin", HOME: userInfo().homedir, LANG: "C.UTF-8", PYTHONUNBUFFERED: "1" };
  const launch: SandboxLaunch = { args: [], chdir: cwd, commandPrefix: [], env };
  const result = await runSandboxed(config, launch, [], request.code,
    executionTimeoutMs(request.executionTimeoutMs, config.execTimeoutMs), workspaceRoot, signal,
    "Direct shell execution", maxWorkspaceBytes, maxOutputBytes, "baseline", onOutput, async () => {
      signal.throwIfAborted();
      const child = spawn("/bin/bash", ["--noprofile", "--norc", "-euo", "pipefail", "-s"],
        { cwd, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
      sandboxProcessGroups.add(child);
      child.once("close", () => sandboxProcessGroups.delete(child));
      return child;
    });
  const diagnostic = shellFailureDiagnostic(result.exitCode, result.stderr, "none");
  await assertWorkspaceWithinQuota(workspaceRoot, maxWorkspaceBytes);
  const after = request.explicitHandoff ? new Map<string, string>() : await workspaceSnapshot(workspaceRoot);
  return { ...result, ...(diagnostic ? { diagnostic } : {}), cgroupMode: "none", createdFiles: [...after.keys()].filter(path => !before.has(path)).sort(),
    modifiedFiles: [...after.keys()].filter(path => before.has(path) && before.get(path) !== after.get(path)).sort(),
    environmentRevisionId: "system-shell-direct-v1", environmentVariables: env, executionId: request.executionId,
    finishedAt: new Date().toISOString(), kernelId: `ephemeral:${request.executionId}`, kernelMode: "ephemeral",
    language: "shell", networkPolicy: "host", runnerVersion: RUNNER_VERSION, sandbox: "none",
    directAuthorization: authorization, startedAt, workingDirectory: cwd };
}

/**
 * [windows-desktop] Provider A（直跑）的 shell 路径。Windows 宿主没有
 * bash；受管 conda 环境预装 m2-bash（MSYS2 移植，已实证落在
 * `Library\usr\bin\bash.exe`），它就是 agent 的 run_shell 在 Provider A 下
 * 的唯一执行载体。代码经 `bash --noprofile --norc -euo pipefail -s` 从
 * stdin 进入，cwd = 工作区，语义与 bwrap 分支一致（minus 命名空间隔离）。
 *
 * 模型未指定 environmentId 时回退到 starter-python 环境（与 executePython
 * 的 resolveRuntime(undefined, "python") 默认一致）；环境内没有 m2-bash
 * 时报错并给出修复指引（重建/更新 starter 环境）。
 */
async function executeEnvironmentShell(
  config: ExecutorConfig,
  request: ShellExecutionRequest,
  signal: AbortSignal | undefined,
  envProfile: SessionEnvProfile | undefined,
  gateways: EgressGatewayRegistry | undefined,
  runtime: import("./environment-store.js").EnvironmentRuntime | undefined,
  onOutput: ((stream: "stdout" | "stderr", chunk: Buffer) => void) | undefined,
  environmentStore: Pick<EnvironmentStore, "capability" | "resolveRuntime"> | undefined,
): Promise<ShellExecutionResult> {
  let resolved = runtime;
  if (!resolved) {
    if (!environmentStore?.capability.available) {
      throw new Error("Shell execution on the direct-execution provider (Windows) requires the scientific environment capability");
    }
    resolved = environmentStore.resolveRuntime(undefined, "python");
  }
  const shellPath = environmentShellPath(resolved.prefixPath);
  try {
    await access(shellPath);
  } catch {
    throw new Error(
      `Shell execution on the direct-execution provider requires m2-bash in the managed environment `
      + `(expected at ${shellPath}). Recreate or update the starter environment to add it.`,
    );
  }
  return await runDirectShell(config, request, signal, envProfile, gateways, onOutput, {
    environmentRevisionId: resolved.revision.id,
    executable: shellPath,
    pathEnv: [
      ...condaActivationPaths(resolved.prefixPath),
      process.env.PATH ?? "",
    ].filter(Boolean).join(delimiter),
  });
}

/**
 * POSIX/darwin Provider A（直跑）的 shell 路径。宿主有 /bin/bash，与 Seatbelt
 * 分支用的是同一契约（`--noprofile --norc -euo pipefail -s` 从 stdin 进入），
 * 只是没有命名空间隔离。受管环境不参与选择 shell：它只在存在时把 conda 的
 * 激活目录放到 PATH 前部，让 `python` 解析到受管解释器（executePython 直跑
 * 分支的同样约定）。因此这里不再要求受管环境内包含 m2-bash。
 */
async function executeHostShell(
  config: ExecutorConfig,
  request: ShellExecutionRequest,
  signal: AbortSignal | undefined,
  envProfile: SessionEnvProfile | undefined,
  gateways: EgressGatewayRegistry | undefined,
  runtime: import("./environment-store.js").EnvironmentRuntime | undefined,
  onOutput: ((stream: "stdout" | "stderr", chunk: Buffer) => void) | undefined,
): Promise<ShellExecutionResult> {
  const executable = "/bin/bash";
  try {
    await access(executable, constants.X_OK);
  } catch {
    throw new Error(
      `Shell execution on the direct-execution provider requires an executable ${executable} on this host`,
    );
  }
  return await runDirectShell(config, request, signal, envProfile, gateways, onOutput, {
    environmentRevisionId: runtime?.revision.id ?? SYSTEM_SHELL_ENVIRONMENT_REVISION_ID,
    executable,
    pathEnv: [
      ...(runtime ? condaActivationPaths(runtime.prefixPath) : []),
      process.env.PATH ?? "",
    ].filter(Boolean).join(delimiter),
  });
}

/** What a direct (unsandboxed) Shell run launches, and what provenance it reports. */
interface DirectShellSource {
  environmentRevisionId: string;
  executable: string;
  pathEnv: string;
}

/**
 * One unsandboxed Shell run. Windows and POSIX differ only in the executable,
 * PATH and environment revision, so the launch contract, egress handling,
 * cwd resolution, quotas and result shape stay in one place.
 */
async function runDirectShell(
  config: ExecutorConfig,
  request: ShellExecutionRequest,
  signal: AbortSignal | undefined,
  envProfile: SessionEnvProfile | undefined,
  gateways: EgressGatewayRegistry | undefined,
  onOutput: ((stream: "stdout" | "stderr", chunk: Buffer) => void) | undefined,
  source: DirectShellSource,
): Promise<ShellExecutionResult> {
  const maxWorkspaceBytes = resolveQuotaBytes(request.maxWorkspaceBytes, config.maxWorkspaceBytes, "maxWorkspaceBytes");
  const maxOutputBytes = resolveQuotaBytes(request.maxOutputBytes, config.maxOutputBytes, "maxOutputBytes");
  const workspaceRoot = await validatedWorkspace(config.dataDir, request.workspaceRoot, config.extraWorkspaceRoots);
  await assertWorkspaceWithinQuota(workspaceRoot, maxWorkspaceBytes);
  const before = await workspaceSnapshot(workspaceRoot);
  const startedAt = new Date().toISOString();
  const networkAccess = epochSandboxNetworkAccess(request.permissionEpoch);
  let chdir = workspaceRoot;
  if (request.cwd !== undefined) {
    if (isAbsolute(request.cwd)) throw new Error("cwd must be workspace-relative");
    const directory = await realpath(resolve(workspaceRoot, request.cwd));
    const relativePath = relative(workspaceRoot, directory);
    if (relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
      throw new Error("cwd must remain inside the writable workspace");
    }
    if (!(await stat(directory)).isDirectory()) throw new Error("cwd must be a directory");
    chdir = directory;
  }
  const egress = await prepareSandboxEgress(config.dataDir, networkAccess, gateways, "none", request.sandboxEgressProxy);
  const launch = buildDirectLaunch({
    chdir,
    egress,
    envProfile,
    executable: source.executable,
    language: "shell",
    pathEnv: source.pathEnv,
    workspaceRoot,
  });
  const processResult = await runSandboxed(
    config,
    launch,
    ["--noprofile", "--norc", "-euo", "pipefail", "-s"],
    request.code,
    executionTimeoutMs(request.executionTimeoutMs, config.execTimeoutMs),
    workspaceRoot,
    signal,
    "Shell execution",
    maxWorkspaceBytes,
    maxOutputBytes,
    "baseline",
    onOutput,
  );
  const diagnostic = shellFailureDiagnostic(processResult.exitCode, processResult.stderr, "none");
  await assertWorkspaceWithinQuota(workspaceRoot, maxWorkspaceBytes);

  const after = await workspaceSnapshot(workspaceRoot);
  const createdFiles = [...after.keys()].filter((path) => !before.has(path)).toSorted();
  const modifiedFiles = [...after.entries()]
    .filter(([path, fingerprint]) => before.has(path) && before.get(path) !== fingerprint)
    .map(([path]) => path)
    .toSorted();
  return {
    ...processResult,
    ...(diagnostic ? { diagnostic } : {}),
    cgroupMode: RESOURCE_LIMIT_MODE,
    createdFiles,
    environmentRevisionId: source.environmentRevisionId,
    environmentVariables: launch.env,
    executionId: request.executionId,
    finishedAt: new Date().toISOString(),
    kernelId: `ephemeral:${request.executionId}`,
    kernelMode: "ephemeral",
    language: "shell",
    modifiedFiles,
    networkAccessRevision: networkAccess.revision,
    networkPolicy: networkAccess.mode,
    runnerVersion: RUNNER_VERSION,
    sandbox: "none",
    startedAt,
    workingDirectory: launch.chdir,
  };
}
