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
import { homedir, hostname, userInfo } from "node:os";
import { constants } from "node:fs/promises";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { access, lstat, mkdir, mkdtemp, open, readdir, readFile, readlink, realpath, rm, stat, symlink, writeFile, type FileHandle } from "node:fs/promises";
import { dirname, delimiter, isAbsolute, parse, relative, resolve, sep } from "node:path";

import { createSecretValueRedactor, redactSecretEnvironment } from "@sciencediscovery/operational-logging";
import {
  detectSandboxCapability,
  procMountArguments,
  type SandboxProcMode,
} from "@sciencediscovery/sandbox-capability";
import {
  DENIED_DIRECTORY_MOUNT_ROOTS as SCHEMA_DENIED_DIRECTORY_MOUNT_ROOTS,
  DENIED_DIRECTORY_MOUNT_ROOT_ALIASES as SCHEMA_DENIED_DIRECTORY_MOUNT_ROOT_ALIASES,
  isDeniedDirectoryMountRoot,
  containsDeniedDirectoryMountRoot,
  isReservedSandboxMountPath,
  MAX_PATH,
  SANDBOX_SKILL_EXTENSIONS_ROOT,
  SANDBOX_SKILL_PACKAGES_ROOT,
  SKILL_EXTENSIONS_ENVIRONMENT_VARIABLE,
  SKILL_EXTENSIONS_WORKSPACE_PATH,
  SKILL_PACKAGES_ENVIRONMENT_VARIABLE,
  SYSTEM_SHELL_ENVIRONMENT_REVISION_ID,
  SYSTEM_SHELL_SEATBELT_ENVIRONMENT_REVISION_ID,
  epochDirectoryMounts,
  epochSandboxNetworkAccess,
  homeContextPathDenial,
  type PermissionDirectoryMount,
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
import { prepareSandboxPtc, type SandboxPtcLaunch } from "./ptc-helper.js";
import type { EgressGatewayRegistry } from "./egress-gateway.js";
import { resolveExecutionNpu, type SandboxNpu } from "./npu-devices.js";
import { ensureSeccompFilter, type SeccompVariant } from "./seccomp.js";
import { resolveRunnerCpuAffinity, resolveTasksetExecutable } from "./cpu-affinity.js";
import { APP_CONTAINER_PROFILE_RESERVED_KEYS, profileKeyAllowed, sedimentableCwd, type SessionEnvProfile } from "./session-env-profile.js";
import type { EnvironmentStore } from "./environment-store.js";
import { buildSeatbeltProfile, canonicalPath, seatbeltHostCwd, shimsCacheFromHost } from "./seatbelt.js";
// [windows-desktop] Windows has no SIGKILL/process-group semantics; child
// termination goes through the platform facade (posix: child.kill passthrough,
// win32: taskkill /T /F). See #482.
import { condaActivationPaths, environmentShellPath, terminateTree } from "./platform/index.js";
import { RunnerSkillPackages } from "./skill-packages.js";
import { directShellFailureContext, shellFailureDiagnostic, stripShimCacheWarnings } from "./shell-diagnostics.js";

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
/**
 * Backstop for an external Project folder. The user's repository is not the
 * application's managed workspace, so the 10 GiB workspace quota does not
 * describe it; the runner still refuses to keep writing past a very large
 * finite ceiling instead of running with the quota switched off.
 */
export const EXTERNAL_WORKSPACE_QUOTA_BYTES = 107_374_182_400; // 100 GiB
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
  /** Windows AppContainer launcher (sdbox.exe). */
  sdboxPath?: string;
  dataDir: string;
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
  /** Default CPU core count limit; 0 leaves count affinity unset. */
  maxCpuCores?: number;
  /** Default CPU core ID list limit; empty leaves list affinity unset. */
  cpuCoreIds?: number[];
  /**
   * Bound on observing a process's terminal event after its own exit or after
   * a kill. Tests shorten it; production uses DEFAULT_TERMINATION_GRACE_MS.
   */
  terminationGraceMs?: number;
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

/**
 * Roots this execution may use beyond the Runner's own projects tree. An
 * external Project root is supplied by the authenticated control API after it
 * validated the folder (realpath, not a sensitive root, outside its data dir);
 * it is an authorization grant for this one execution, not a Runner setting.
 */
export function authorizedWorkspaceRoots(
  config: Pick<ExecutorConfig, "extraWorkspaceRoots">,
  request: { workspaceExternalRoot?: string },
): string[] {
  const roots = config.extraWorkspaceRoots ?? [];
  return request.workspaceExternalRoot ? [...roots, request.workspaceExternalRoot] : roots;
}

/**
 * The quota that applies to this execution. An external root is the user's
 * existing repository or dataset, so the product's workspace quota does not
 * describe it and must not refuse the run; the directory is still counted in
 * its own file listing and provenance.
 */
export function effectiveWorkspaceQuota(maxWorkspaceBytes: number, request: { workspaceExternalRoot?: string }): number {
  return request.workspaceExternalRoot ? Math.max(maxWorkspaceBytes, EXTERNAL_WORKSPACE_QUOTA_BYTES) : maxWorkspaceBytes;
}

/** Roots an external grant must never name, checked again on the Runner side. */
const RUNNER_SENSITIVE_ROOTS = ["/etc", "/proc", "/sys", "/dev", "/boot", "/private", "/System", "/Library", "/usr", "/bin", "/sbin"];

/**
 * Defence in depth for `workspaceExternalRoot`: the API validated the folder,
 * but the Runner re-checks the path it is about to mount and make writable.
 * Throws with a readable reason instead of trusting the request.
 */
export async function assertExternalWorkspaceGrant(dataDir: string, root: string): Promise<void> {
  if (!isAbsolute(root)) throw new Error("External workspace must be an absolute path");
  const canonical = await realpath(root);
  if (canonical !== resolve(root)) throw new Error("External workspace must be a real path without symbolic-link rewriting");
  if (!(await stat(canonical)).isDirectory()) throw new Error("External workspace must be a directory");
  const dataRoot = await realpath(dataDir).catch(() => resolve(dataDir));
  const inside = (child: string, parent: string) => child === parent || child.startsWith(`${parent}${sep}`);
  if (inside(canonical, dataRoot) || inside(dataRoot, canonical)) {
    throw new Error("External workspace must not overlap the Runner data directory");
  }
  if (parse(root).root === canonical) throw new Error("External workspace must not be a filesystem root");
  if (canonical === homedir()) throw new Error("External workspace must not be the home directory itself");
  for (const sensitive of RUNNER_SENSITIVE_ROOTS) {
    if (inside(canonical, sensitive)) throw new Error(`External workspace must not be inside ${sensitive}`);
  }
  await access(canonical, constants.W_OK);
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

/** Said when an execution leaves its workspace over the quota. */
export function workspaceOverQuotaMessage(limit: number): string {
  return `Workspace exceeds the ${limit} byte execution quota `
    + `(current limit from system quota settings / SCIENCE_AGENT_MAX_WORKSPACE_BYTES; set to 0 for unlimited)`;
}

/**
 * Said when an execution in a workspace that is over its quota leaves it larger
 * than the execution was allowed to. `removed` counts the files the execution
 * created, which the Runner has removed again. `unrepaid` says that the
 * workspace is still above the limit, so that no execution can start in it.
 */
export function workspaceRecoveryLimitMessage(limit: number, removed: number, unrepaid: boolean): string {
  return `Workspace is above the ${limit} bytes an execution may leave in a workspace that is over its quota, `
    + "so an execution there may remove content but not add to it"
    + (removed > 0 ? `. The Runner removed the ${removed} file${removed === 1 ? "" : "s"} this execution created` : "")
    + (unrepaid
      ? ". Files that already existed are larger than before, so no execution can start in this workspace"
        + " until content is removed outside an execution or the quota is raised"
      : `. Remove content until the workspace is at or below ${limit} bytes, or raise the quota`)
    + ` (current limit from system quota settings / SCIENCE_AGENT_MAX_WORKSPACE_BYTES; set to 0 for unlimited)`;
}

/**
 * Said when no execution can start in a workspace that is over its quota,
 * because an earlier execution left the workspace larger than allowed.
 */
export function workspaceUnrepaidMessage(quota: number, allowed: number): string {
  return `${workspaceOverQuotaMessage(quota)} An earlier execution left the workspace larger than the ${allowed} bytes allowed there, `
    + "so no execution can start in it until content is removed outside an execution or the quota is raised";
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
      if (entry.isDirectory()) {
        await visit(fullPath);
        continue;
      }
      const metadata = await lstat(fullPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (!metadata) continue;
      const path = relative(workspaceRoot, fullPath).split(sep).join("/");
      if (metadata.isSymbolicLink()) {
        // A link is part of the committed workspace version, but its bytes are
        // not workspace bytes. Record the target without dereferencing it and
        // keep the numeric size prefix at 0 so quota accounting cannot count
        // the target twice (or at all through the link).
        const target = await readlink(fullPath, { encoding: "buffer" }).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT" || error.code === "EINVAL") return undefined;
          throw error;
        });
        if (!target) continue;
        snapshot.set(path, `0:${metadata.ctimeMs}:link:${target.toString("base64url")}`);
        continue;
      }
      if (!metadata.isFile()) continue;
      // ctime catches a same-size rewrite whose mtime was restored (`touch -r`,
      // `cp -p`, `rsync -t`). It can over-report a metadata-only change such as
      // chmod, which is preferable to silently missing changed content. On
      // Windows, Node >=0.12 maps ctime to the NTFS change time (libuv maps
      // ChangeTime to st_ctim; birthtime is creation time), so this also covers
      // the Windows direct-execution Runner.
      snapshot.set(path, `${metadata.size}:${metadata.ctimeMs}`);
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

/** Length in bytes of the UTF-8 sequence that starts with `lead`. */
function utf8SequenceLength(lead: number | undefined): number {
  if (lead === undefined || lead < 0x80) return 1;
  if (lead < 0xE0) return 2;
  if (lead < 0xF0) return 3;
  return 4;
}

/**
 * The latest cut at or before `end` that leaves every UTF-8 sequence whole. A
 * cut inside a multi-byte sequence moves back to where that sequence starts:
 * decoding its leading bytes would produce U+FFFD, which is longer than the
 * bytes it replaces and so pushed the result past its budget (#2215).
 */
function utf8CutBefore(buffer: Buffer, end: number): number {
  const limit = Math.min(Math.max(end, 0), buffer.length);
  let start = limit;
  while (start > 0 && (buffer[start]! & 0xC0) === 0x80) start -= 1;
  return start + utf8SequenceLength(buffer[start]) <= limit ? limit : start;
}

/** The earliest cut at or after `start` that begins a UTF-8 sequence. */
function utf8CutAfter(buffer: Buffer, start: number): number {
  let cut = Math.max(start, 0);
  while (cut < buffer.length && (buffer[cut]! & 0xC0) === 0x80) cut += 1;
  return cut;
}

/**
 * Keep the head and tail of oversized text; never throws.
 * Each cut falls on a code-point boundary, so neither half gains U+FFFD and
 * the result never exceeds `maxBytes`.
 */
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
    buffer.subarray(0, utf8CutBefore(buffer, headBudget)),
    Buffer.from(marker),
    buffer.subarray(utf8CutAfter(buffer, buffer.length - tailBudget)),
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

/** Said on a stream that had nothing to show because the other one already
 *  spent the shared budget. Returning "" there left an empty stderr next to a
 *  non-zero exit, which reads like an execution that never produced any — the
 *  shape #2058 spent a whole issue on. */
const OUTPUT_BUDGET_STARVED_MARKER =
  "\n...[output dropped: the stdout+stderr budget was spent]...\n";

/**
 * Append to a stream under a shared stdout+stderr byte budget.
 * When the budget is exceeded, truncate with a head/tail marker instead of failing.
 * Config `maxBytes === 0` means unlimited; a computed remaining room of `0` does not.
 *
 * A starved stream keeps whatever it already captured — erasing a real error to
 * honour the last few bytes would be the worse trade — and, if it captured
 * nothing, carries a bounded notice rather than an empty string (#2058).
 *
 * `addition` is text the caller has already decoded with one `StringDecoder`
 * per stream. A pipe can end a chunk inside a multi-byte code point, and
 * decoding chunks one at a time turns both halves into U+FFFD (#2215).
 */
export function appendBounded(
  current: string,
  addition: string,
  maxBytes: number,
  otherStreamBytes: number,
): { text: string; truncated: boolean } {
  if (maxBytes === 0) {
    return { text: current + addition, truncated: false };
  }
  const room = Math.max(0, maxBytes - otherStreamBytes);
  const combined = current + addition;
  if (Buffer.byteLength(combined) <= room) {
    return { text: combined, truncated: false };
  }
  if (room <= 0) {
    const notice = OUTPUT_BUDGET_STARVED_MARKER.slice(0, maxBytes);
    return { text: current.length > 0 ? current : notice, truncated: true };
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

// The denied-root list and its macOS alias trees live in the schema package,
// shared with the API consent gate: the Runner is the final guard before the
// bind, and both layers must refuse exactly the same trees.
export const DENIED_DIRECTORY_MOUNT_ROOTS = SCHEMA_DENIED_DIRECTORY_MOUNT_ROOTS;
export const DENIED_DIRECTORY_MOUNT_ROOT_ALIASES = SCHEMA_DENIED_DIRECTORY_MOUNT_ROOT_ALIASES;

function isUnder(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

/**
 * The service account's home is this deployment's trust boundary: its
 * credential subtrees (SSH keys, cloud credentials, agent sockets) are what
 * a directory grant must never read. The home itself and everything under
 * it are refused, so the boundary does not depend on listing every subtree
 * that happens to hold secrets.
 *
 * Exported because the D1 test suite checks its scratch root against the
 * same guards the resolver enforces, and a re-implemented copy here would
 * drift from the guard it is meant to mirror.
 */
export function isServiceAccountHome(path: string): boolean {
  let home: string | undefined;
  try {
    home = userInfo().homedir;
  } catch {
    // userInfo() throws UV_ENOENT when the account has no passwd entry; the
    // boundary then simply does not apply (the data-dir check still does).
    return false;
  }
  return typeof home === "string" && home !== "/" && isAbsolute(home) && isUnder(path, home);
}

/**
 * Whether a canonicalized path *contains* the service account's home, the
 * other direction of {@link isServiceAccountHome}. Mounting a parent of the
 * home re-exposes the credential subtrees the home refusal exists to stop:
 * `/home` binds `/home/<account>/.ssh` into the sandbox just as surely as
 * `/home/<account>` does. The API never canonicalizes, so a symlink whose
 * realpath is such a parent passes the consent gate while the card names a
 * path that says nothing about the home tree.
 */
export function containsServiceAccountHome(path: string): boolean {
  let home: string | undefined;
  try {
    home = userInfo().homedir;
  } catch {
    return false;
  }
  return typeof home === "string" && home !== "/" && isAbsolute(home) && path !== home && isUnder(home, path);
}

/**
 * Validate and canonicalize one host directory the epoch/request asks to bind
 * read-only into the sandbox. Fails closed on anything that does not exist,
 * is not a directory, escapes canonicalization, or names a sensitive root.
 * Windows drive roots (provider "none") never reach this code path.
 *
 * The resolved source is what gets bound; the mount path is the approved,
 * non-canonical path, so the sandbox tree matches what the user's card said
 * even when the approved path is a host symlink.
 */
export interface ValidatedDirectoryMount {
  /** The realpath-resolved host directory that is bound read-only. */
  source: string;
  /** The approved path where the sandbox sees the bind. */
  mountPath: string;
}

export async function validatedDirectoryMount(dataDir: string, mount: PermissionDirectoryMount): Promise<ValidatedDirectoryMount> {
  // Session context mounts carry a kind (file or directory) because the user
  // picked them in the desktop dialog; D1 agent-requested directory mounts
  // leave it absent. The presence selects the home policy below: user context
  // may name non-credential paths under the user's home (documents live
  // there), while agent-requested grants keep D1's whole-home refusal.
  const userContext = mount.kind !== undefined;
  const kind: "directory" | "file" = mount.kind === "file" ? "file" : "directory";
  const raw = mount.path?.trim();
  if (!raw || !isAbsolute(raw) || raw.includes("\0")) {
    throw new Error("Host directory mount requires an absolute path");
  }
  const mountPath = raw.replace(/\/+/g, "/").replace(/\/$/, "") || "/";
  // The Runner is the final guard, so it enforces the same card limits the
  // API enforces: a request that reaches the Runner without passing the
  // consent gate must not get a mount the card could not have stated. MAX_PATH
  // bounds the description's paths, and the character set bounds anything that
  // would let a card read as a different sentence than the path granted.
  if (mountPath.length > MAX_PATH) {
    throw new Error(`Host directory mount path is longer than ${MAX_PATH} characters`);
  }
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200e\u200f\u061c\u202a-\u202e\u2066-\u2069]/.test(mountPath)) {
    throw new Error("Host directory mount path contains control characters");
  }
  if (mountPath.split("/").some((segment) => segment === "." || segment === "..")) {
    // The API consent gate rejects these first with a visible reason; the
    // Runner re-validates anyway because it is the final guard before the
    // bind, and a mountPath like /data/../workspace would otherwise reach a
    // reserved sandbox subtree the exact-match check below never names.
    throw new Error(`Host directory mount path has relative segments: ${mountPath}`);
  }
  if (isReservedSandboxMountPath(mountPath)) {
    throw new Error(`Host directory mount path collides with a sandbox-reserved path: ${mountPath}`);
  }
  const real = await realpath(raw).catch((error: NodeJS.ErrnoException) => {
    throw new Error(`Host directory mount target does not exist: ${raw}${error.code === "ENOENT" ? "" : ` (${error.code})`}`);
  });
  const info = await stat(real);
  if (kind === "file" ? !info.isFile() : !info.isDirectory()) {
    throw new Error(`Host directory mount target is not a ${kind}: ${raw}`);
  }
  if (isDeniedDirectoryMountRoot(real)) {
    throw new Error(`Host directory mount target is a sensitive root: ${real}`);
  }
  if (containsDeniedDirectoryMountRoot(real)) {
    // An ancestor of a denied tree re-exposes it even though the path itself
    // is not on the list; the data-dir check next to this one rejects both
    // directions for the same reason.
    throw new Error(`Host directory mount target contains a sensitive root: ${real}`);
  }
  if (userContext) {
    let home: string | undefined;
    try {
      home = userInfo().homedir;
    } catch {
      // No passwd entry: the home boundary does not apply (the denied-root
      // and data-dir checks still do).
    }
    const homeDenial = home ? homeContextPathDenial(home, real) : undefined;
    if (homeDenial) {
      throw new Error(`Host context mount target is ${homeDenial}: ${real}`);
    }
  } else {
    if (isServiceAccountHome(real)) {
      throw new Error(`Host directory mount target is the service account's home tree: ${real}`);
    }
    if (containsServiceAccountHome(real)) {
      throw new Error(`Host directory mount target contains the service account's home tree: ${real}`);
    }
  }
  const dataRoot = await realpath(dataDir).catch(() => undefined);
  if (dataRoot && (real === dataRoot || real.startsWith(`${dataRoot}${sep}`) || dataRoot.startsWith(`${real}${sep}`))) {
    // The data dir itself, anything under it (workspace mounts already cover
    // the authorized trees), and any parent that would contain it: exposing
    // a parent would re-expose the data dir's secrets inside the sandbox.
    throw new Error(`Host directory mount overlaps the Runner data directory: ${real}`);
  }
  return { source: real, mountPath };
}

/** Bind arguments mounting each validated source read-only at its approved path. */
export function directoryMountBindArguments(binds: readonly ValidatedDirectoryMount[]): string[] {
  return binds.flatMap(({ source, mountPath }) => ["--ro-bind", source, mountPath]);
}

/**
 * Identity of a resolved host-directory mount set, used by the resident
 * persistent managers to decide whether an existing sandbox may be reused.
 * Built from the validated fields, never from the array's string form.
 */
export function directoryMountsKeyOf(binds: readonly ValidatedDirectoryMount[]): string {
  return binds.map(({ source, mountPath }) => `${source}->${mountPath}`).join("\n");
}

/**
 * Resolve the full mount list for an execution: exactly one read-write
 * workspace mount (unchanged invariant) plus any epoch- or request-sourced
 * host directories, validated and de-duplicated. The request list rides
 * with the execution (one-use token semantics, like the network token);
 * the epoch list is the standing snapshot.
 */
export async function resolveDirectoryMounts(
  dataDir: string,
  request: Pick<ShellExecutionRequest, "directoryMounts" | "permissionEpoch">,
): Promise<ValidatedDirectoryMount[]> {
  const requested = [
    ...epochDirectoryMounts(request.permissionEpoch),
    ...(Array.isArray(request.directoryMounts) ? request.directoryMounts : []),
  ];
  if (!requested.length) return [];
  if (requested.length > 16) throw new Error("At most 16 host directory mounts per execution");
  const validated: ValidatedDirectoryMount[] = [];
  for (const mount of requested) {
    const bind = await validatedDirectoryMount(dataDir, mount);
    // Deduplicate by mount path: the same approved path twice is one mount
    // (the epoch's standing snapshot wins, being processed first), while the
    // same source under two different approved paths is two honest mounts.
    if (validated.some((existing) => existing.mountPath === bind.mountPath)) continue;
    validated.push(bind);
  }
  return validated;
}

/**
 * The unchanged single-workspace-mount rule, with the D1 addition spelled
 * out: extra entries are allowed only as read-only host-directory mounts
 * that resolve through {@link resolveDirectoryMounts}.
 */
export function assertSingleWorkspaceMount(epoch: Pick<PermissionEpochLike, "mounts">, label: string): void {
  const workspaceMounts = epoch.mounts.filter((mount) => mount.source === "workspace");
  if (workspaceMounts.length !== 1 || workspaceMounts[0]?.mode !== "read-write") {
    throw new Error(`${label} accepts exactly one read-write workspace mount`);
  }
}

/** Structural local alias; avoids importing the full epoch type again. */
interface PermissionEpochLike {
  mounts: Array<{ mode: "read-only" | "read-write"; source: string }>;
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

export { hostInterpreterMaskArguments } from "./host-interpreter-mask.js";
import { hostInterpreterMaskArguments } from "./host-interpreter-mask.js";
import { externalRuntimeRoots, hostInterpreterRoot, interpreterTreeFromPath } from "./external-environment.js";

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

export function environmentPrefixBindArguments(prefixPath: string, writable = false, runtimeRoots: readonly string[] = []): string[] {
  // Conda packages may embed their installation prefix. Bind only this revision at
  // both the stable tool path and its original absolute path; no parent is exposed.
  const flag = writable ? "--bind" : "--ro-bind";
  return [
    // A venv only stores bin/python as a link; the base interpreter tree has to
    // be reachable too or execve cannot follow it (#2252). Bind ancestors
    // before the prefix so a nested pyenv-virtualenv prefix is not shadowed.
    ...runtimeRoots.flatMap((root) => ["--ro-bind", root, root]),
    flag, prefixPath, "/opt/science-env",
    flag, prefixPath, prefixPath,
  ];
}

/** The largest workspace an execution may leave behind. A ceiling of `0` means no limit. */
export interface WorkspaceLimit {
  /** The size the workspace must not exceed once the execution has ended. */
  ceiling: number;
  /**
   * The workspace was already over its quota when the execution started. Such
   * an execution may remove content, but it may not leave the workspace larger
   * than `ceiling`.
   */
  recovery: boolean;
  /** The size the workspace must not exceed while the execution runs. */
  whileRunning: number;
  /** Every path in the workspace when the execution started. Empty when nothing is limited. */
  paths: ReadonlySet<string>;
}

/** The bytes in a workspace snapshot. Symlinks are recorded with a size of 0. */
function snapshotUsage(snapshot: Map<string, string>): number {
  let total = 0;
  for (const fingerprint of snapshot.values()) total += Number(fingerprint.slice(0, fingerprint.indexOf(":")));
  return total;
}

/**
 * Where the Runner remembers, per workspace, the size at which the workspace
 * first went over its quota. The file lives with the Runner's other
 * per-workspace state and not in the workspace: a command must not read or
 * change it, and an external folder must not receive files beside it. The key
 * is a digest for the same reason as in `persistentPythonUserBase`.
 */
async function recoveryCeilingFile(dataDir: string, workspaceRoot: string): Promise<string> {
  // The real path, so that two spellings of one workspace share one remembered size.
  const key = createHash("sha256").update(await realpath(workspaceRoot)).digest("hex");
  return resolve(dataDir, "runner-runtime", "workspace-quota", `${key}.json`);
}

/** The remembered size for a workspace, or `undefined` when it has none. */
async function rememberedCeiling(dataDir: string, workspaceRoot: string): Promise<number | undefined> {
  const text = await readFile(await recoveryCeilingFile(dataDir, workspaceRoot), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  // A file that cannot be read as a size is treated as none. The cost of that
  // is one admission without a remembered size, not a workspace that cannot run.
  // That includes a file which is empty or cut short, which is what a write
  // leaves behind when it does not finish.
  let ceiling: unknown;
  try {
    ceiling = text === undefined ? undefined : (JSON.parse(text) as { ceiling?: unknown }).ceiling;
  } catch {
    ceiling = undefined;
  }
  return typeof ceiling === "number" && Number.isSafeInteger(ceiling) && ceiling > 0 ? ceiling : undefined;
}

/**
 * Remembers the size for a workspace, or forgets it when `ceiling` is
 * `undefined`.
 *
 * The size is written in place, so a write that does not finish leaves a file
 * which is empty or cut short. `rememberedCeiling` reads that as no remembered
 * size, and the next execution writes the size whole again. Writing beside the
 * file and renaming it over the earlier one would keep the earlier size, but
 * Windows refuses that rename while the file is being read, as another
 * execution of the same workspace reads it.
 */
async function rememberCeiling(dataDir: string, workspaceRoot: string, ceiling: number | undefined): Promise<void> {
  const file = await recoveryCeilingFile(dataDir, workspaceRoot);
  if (ceiling === undefined) {
    await rm(file, { force: true });
    return;
  }
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify({ ceiling })}\n`);
}

/**
 * The limit an execution works under, taken from the workspace as it is when
 * the execution starts. A workspace within its quota gets the quota as its
 * limit.
 *
 * A workspace that is already over its quota used to be refused before its
 * command ran. That also refused the command that would have removed the
 * oversized content, so nothing could run there until a person raised the
 * quota or switched it off (#2279). It is now admitted as a recovery
 * execution, which may remove content but may not leave the workspace larger.
 *
 * The size a recovery execution may leave behind is remembered per workspace:
 * it is the size the workspace had when it first went over its quota, and it
 * only goes down. Without that, every refused attempt to add content would
 * raise the size the next attempt starts from. A workspace that is larger than
 * its remembered size has been left so by an earlier execution, and no
 * execution starts in it until the excess is gone.
 */
export async function workspaceLimitFor(dataDir: string, workspaceRoot: string, maxWorkspaceBytes: number): Promise<WorkspaceLimit> {
  if (maxWorkspaceBytes === 0) return { ceiling: 0, recovery: false, whileRunning: 0, paths: new Set() };
  const snapshot = await workspaceSnapshot(workspaceRoot);
  const admitted = snapshotUsage(snapshot);
  if (admitted <= maxWorkspaceBytes) {
    // Back within its quota, so there is no size left to recover to.
    await rememberCeiling(dataDir, workspaceRoot, undefined);
    return { ceiling: maxWorkspaceBytes, recovery: false, whileRunning: maxWorkspaceBytes, paths: new Set() };
  }
  const remembered = await rememberedCeiling(dataDir, workspaceRoot);
  if (remembered !== undefined && admitted > remembered) throw new Error(workspaceUnrepaidMessage(maxWorkspaceBytes, remembered));
  const ceiling = remembered ?? admitted;
  await rememberCeiling(dataDir, workspaceRoot, ceiling);
  return { ceiling, recovery: true, whileRunning: admitted, paths: new Set(snapshot.keys()) };
}

/**
 * Applies an execution's limit once its process has ended. It is also called
 * when the run itself failed, so that a stopped recovery execution keeps
 * nothing it created either.
 *
 * A workspace within its limit is accepted. A recovery execution that left the
 * workspace smaller than its remembered size lowers that size.
 *
 * One that left the workspace above its limit fails. In a recovery execution
 * the files it created are then removed, so a refused attempt to add content
 * cannot make the workspace larger. What it changed in files that already
 * existed stays, because the Runner has no copy of their earlier content: the
 * workspace is then above its remembered size, and `workspaceLimitFor` admits
 * no further execution in it until the excess is removed.
 */
export async function settleWorkspace(dataDir: string, workspaceRoot: string, limit: WorkspaceLimit): Promise<void> {
  if (limit.ceiling === 0) return;
  const after = await workspaceSnapshot(workspaceRoot);
  const remaining = snapshotUsage(after);
  if (remaining <= limit.ceiling) {
    if (limit.recovery) await rememberCeiling(dataDir, workspaceRoot, Math.min(limit.ceiling, remaining));
    return;
  }
  if (!limit.recovery) throw new Error(workspaceOverQuotaMessage(limit.ceiling));
  const created = [...after.keys()].filter((path) => !limit.paths.has(path));
  for (const path of created) {
    const target = resolve(workspaceRoot, ...path.split("/"));
    // A snapshot path is relative to the workspace, so this holds for each of them.
    if (!relative(workspaceRoot, target).startsWith("..")) await rm(target, { force: true });
  }
  const unrepaid = created.length === 0 || snapshotUsage(await workspaceSnapshot(workspaceRoot)) > limit.ceiling;
  throw new Error(workspaceRecoveryLimitMessage(limit.ceiling, created.length, unrepaid));
}

/**
 * Runs an execution's process under its workspace limit. The limit is applied
 * when the process has ended, and also when the run fails, so that nothing a
 * recovery execution created is kept because the run was stopped.
 */
async function runWithinWorkspaceLimit<T>(
  dataDir: string,
  workspaceRoot: string,
  limit: WorkspaceLimit,
  run: () => Promise<T>,
): Promise<T> {
  let result: T;
  try {
    result = await run();
  } catch (error) {
    await settleWorkspace(dataDir, workspaceRoot, limit).catch(() => undefined);
    throw error;
  }
  await settleWorkspace(dataDir, workspaceRoot, limit);
  return result;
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
  if (sandbox === "none" || sandbox === "appcontainer") {
    // [windows-desktop] no fixed system interpreter path on Windows; resolve
    // `python` through the launch PATH at spawn time (the AppContainer launcher
    // builds its own environment block, so the name resolves inside it).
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
 * The system entries every sandboxed `PATH` ends with, in resolution order.
 *
 * macOS keeps `md5` and the other BSD checksum tools in `/sbin`, and the
 * Seatbelt profile already allows reading and executing that subtree
 * (`seatbelt.ts`), so leaving it off `PATH` protected nothing: it turned a
 * working binary into `command not found` (#2072). Only resolution changes:
 * a tool there that needs what the sandbox withholds still fails, as `ping`
 * does without network access. `/usr/sbin`, where `sysctl` lives, stays off
 * `PATH`. The Linux sandbox keeps the two-entry set, because `/sbin` there
 * holds almost nothing the workspace needs and the documented contract stays
 * as it was. The asymmetry is deliberate and asserted in
 * `shell-python-path.test.ts`.
 */
export function sandboxPathEntries(sandbox: SandboxKind): readonly string[] {
  return sandbox === "seatbelt" ? ["/usr/bin", "/bin", "/sbin"] : ["/usr/bin", "/bin"];
}

/**
 * The `PATH` a shell execution gets when no managed runtime owns the
 * interpreter. Exported because the failure it guards is not in
 * `shimFreePythonDirectory` but in the assembly: interpolating an absent
 * directory into a template literal produces the truthy string "undefined",
 * which `filter(Boolean)` then keeps as a relative entry ahead of `/usr/bin`.
 */
export function shellPathEnv(directory: string | undefined, sandbox: SandboxKind): string {
  return [directory, ...sandboxPathEntries(sandbox)]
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
export class ProcessTerminationUnverifiedError extends Error {
  readonly code = "PROCESS_TERMINATION_UNVERIFIED";

  constructor(message: string) {
    super(message);
    this.name = "ProcessTerminationUnverifiedError";
  }
}

async function runSandboxed(
  config: ExecutorConfig,
  launch: SandboxLaunch,
  commandArguments: string[],
  stdin: string,
  timeoutMs: number,
  workspaceRoot: string,
  signal: AbortSignal | undefined,
  timeoutLabel: string,
  limit: WorkspaceLimit,
  maxOutputBytes: number,
  seccompVariant: SeccompVariant = "baseline",
  onOutput?: (stream: "stdout" | "stderr", chunk: Buffer) => void,
  spawnProcess = () => spawnSandboxProcess(config, launch, commandArguments, seccompVariant, config.closeSeccompFilter),
  secrets: readonly string[] = [],
): Promise<{ exitCode: number; stderr: string; stdout: string }> {
  try {
    return await new Promise<{ exitCode: number; stderr: string; stdout: string }>((resolveRun, reject) => {
      let child: ChildProcessWithoutNullStreams | undefined;
      let stdout = "";
      let stderr = "";
      // One decoder per stream keeps the unfinished tail of a code point until
      // the next chunk completes it (#2215).
      const stdoutDecoder = new StringDecoder("utf8");
      const stderrDecoder = new StringDecoder("utf8");
      // One value-level redactor per stream: a secret split across pipe chunks
      // must still be replaced before it reaches the result or the live log.
      const stdoutRedactor = createSecretValueRedactor(secrets);
      const stderrRedactor = createSecretValueRedactor(secrets);
      const emit = (stream: "stdout" | "stderr", text: string) => {
        if (!text) return;
        try { onOutput?.(stream, Buffer.from(text)); } catch (error) { stop(error instanceof Error ? error : new Error(String(error))); }
      };
      let settled = false;
      let checkingQuota = false;
      let stopError: Error | undefined;
      let exitTimer: NodeJS.Timeout | undefined;
      let killTimer: NodeJS.Timeout | undefined;
      const graceMs = config.terminationGraceMs ?? DEFAULT_TERMINATION_GRACE_MS;

      const finish = (error?: Error, exitCode = 1) => {
        if (settled) return;
        settled = true;
        // A stream that ends inside a code point leaves one replacement character
        // behind, which is what the process wrote. An empty tail changes nothing,
        // so it cannot re-truncate text that already fits.
        const tail = (decoder: StringDecoder, redactor: ReturnType<typeof createSecretValueRedactor>,
          text: string, other: string, stream: "stdout" | "stderr"): string => {
          const rest = decoder.end();
          const flushed = (rest ? redactor.write(rest) : "") + redactor.end();
          if (!flushed) return text;
          emit(stream, flushed);
          return appendBounded(text, flushed, maxOutputBytes, Buffer.byteLength(other)).text;
        };
        stdout = tail(stdoutDecoder, stdoutRedactor, stdout, stderr, "stdout");
        stderr = tail(stderrDecoder, stderrRedactor, stderr, stdout, "stderr");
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
      // A process that died by a signal has no exit code. Unless something asked
      // for the stop, which keeps its own reason (a cancel, a timeout or the
      // quota), the signal is the outcome and is reported as a termination. It
      // must not be dressed up as an ordinary exit 1 (#2278).
      const termination = (): Error | undefined =>
        child?.exitCode === null && child.signalCode !== null && stopError === undefined
          ? new Error(`${timeoutLabel} was terminated by signal ${child.signalCode}`)
          : undefined;
      const settleExited = () => {
        if (settled || !child) return;
        const drainedOut = stdoutRedactor.write(stdoutDecoder.write(drainPaused(child.stdout)));
        const drainedErr = stderrRedactor.write(stderrDecoder.write(drainPaused(child.stderr)));
        emit("stdout", drainedOut);
        emit("stderr", drainedErr);
        stdout += drainedOut;
        stderr += drainedErr;
        // A normal exit is the outcome, including exit 0. A signal leaves
        // exitCode null, so the abort, quota, or timeout reason still wins.
        finish(termination() ?? (child.exitCode !== null ? undefined : stopError), child.exitCode ?? 1);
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
            `${timeoutLabel} could not be verified as terminated after cancellation`));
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
      const quotaTimer = limit.whileRunning > 0
        ? setInterval(() => {
            if (checkingQuota || settled) return;
            checkingQuota = true;
            void workspaceUsageBytes(workspaceRoot)
              .then((bytes) => {
                if (bytes > limit.whileRunning && !settled) {
                  stop(new Error(limit.recovery
                    ? workspaceRecoveryLimitMessage(limit.ceiling, 0, false)
                    : workspaceQuotaExceededMessage(limit.ceiling)));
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
          const earlyOut = stdoutRedactor.write(stdoutDecoder.write(drainPaused(child.stdout)));
          const earlyErr = stderrRedactor.write(stderrDecoder.write(drainPaused(child.stderr)));
          emit("stdout", earlyOut);
          emit("stderr", earlyErr);
          stdout += earlyOut;
          stderr += earlyErr;
          finish(termination() ?? stopError, child.exitCode ?? 1);
          return;
        }
        child.stdout.on("data", (chunk: Buffer) => {
          const text = stdoutRedactor.write(stdoutDecoder.write(chunk));
          emit("stdout", text);
          const next = appendBounded(stdout, text, maxOutputBytes, Buffer.byteLength(stderr));
          stdout = next.text;
        });
        child.stderr.on("data", (chunk: Buffer) => {
          const text = stderrRedactor.write(stderrDecoder.write(chunk));
          emit("stderr", text);
          const next = appendBounded(stderr, text, maxOutputBytes, Buffer.byteLength(stdout));
          stderr = next.text;
        });
        child.once("exit", () => {
          // Nothing a sandboxed execution starts may outlive it. A background
          // process used to keep the output pipes open and to go on writing the
          // workspace after its version was committed (#2278). Bubblewrap ended
          // it with the PID namespace; Seatbelt and "none" had nothing. With the
          // command gone, the rest of its process group is killed, and what it
          // already wrote to the pipes is still read to the end. The authorized
          // direct shell carries no `sandbox` marker and keeps its own contract.
          if (launch.sandbox !== undefined && launch.keepProcessGroupAfterExit !== true && sandboxProcessGroups.has(started)) {
            try {
              killSandboxProcess(started);
            } catch {
              // The group could not be signalled; the timer below still bounds the wait.
            }
          }
          // Normally `close` follows within a tick. A descendant that escaped the
          // group by starting its own session can delay it indefinitely, so treat
          // the observed exit as the terminal event after a bounded grace period.
          exitTimer ??= setTimeout(settleExited, graceMs);
        });
        child.once("error", (error) => finish(error));
        child.once("close", (code) => finish(termination() ?? stopError, code ?? 1));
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
  } finally {
    await launch.cleanup?.().catch(() => undefined);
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
  /** Paths inside this launch that are writable, as the command sees them. */
  writableRoots?: string[];
  /** Effective CPU affinity list applied to the spawned process tree. */
  cpuAffinity?: string;
  /** Effective number of CPU cores bound for this launch. */
  assignedCpuCores?: number;
  /**
   * Keep the child's process group alive after a normal exit. Authorized direct
   * shell execution owns its host-side process lifetime and must not reuse the
   * sandbox cleanup that kills a sandboxed execution's descendants.
   */
  keepProcessGroupAfterExit?: boolean;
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

/**
 * Downgrade a non-none network policy to `none` for sandboxes that cannot
 * enforce it today. The AppContainer has no in-container egress broker (B4),
 * so `domain-allowlist`/`open` used to fail closed 47ms into dispatch —
 * before any code ran — on machines whose global snapshot carried them. The
 * container's zero-capability token already denies every outbound socket, so
 * running offline is at least as strict as the snapshotted policy; the
 * execution result reports the downgrade through `networkPolicyDowngraded`
 * while `networkAccessRevision` still names the original snapshot.
 *
 * Other sandbox kinds return the access unchanged: bubblewrap and the
 * Windows direct-execution `none` path enforce non-none policies through the
 * egress gateway, and downgrading those would silently loosen them.
 */
export function downgradeUnsupportedNetworkPolicy(
  access: SandboxNetworkAccess,
  sandbox: SandboxKind,
): { access: SandboxNetworkAccess; downgraded: boolean } {
  if (sandbox !== "appcontainer" || access.mode === "none") {
    return { access, downgraded: false };
  }
  return {
    access: { ...access, mode: "none" as const },
    downgraded: true,
  };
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
  if (access.mode === "none" && (sandbox === "bubblewrap" || sandbox === "appcontainer")) return undefined;
  if (sandbox === "appcontainer") {
    // Zero capabilities already deny outbound sockets inside the container.
    // `domain-allowlist`/`open` need the in-container egress broker planned for
    // B4, so they fail closed instead of falling through to a proxy the
    // container cannot reach.
    throw new EgressBridgeUnavailableError(
      "the AppContainer sandbox enforces only the no-network mode; domain-allowlist and open are not supported on it yet",
    );
  }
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

export function seccompVariantFor(access: SandboxNetworkAccess, npu = false, ptc = false): SeccompVariant {
  if (access.mode !== "none") return "network";
  if (npu) return "npu";
  return ptc ? "ptc" : "baseline";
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
  // In the nested subagent layout the sandbox /workspace root is the read-only parent.
  const hostWorkspace = readOnlyWorkspaceRoot && workspaceBinds.chdir !== "/workspace"
    ? readOnlyWorkspaceRoot
    : workspaceRoot;
  const logical = requested === "/workspace" || requested.startsWith("/workspace/");
  const relativePart = logical
    ? (requested === "/workspace" ? "" : requested.slice("/workspace/".length))
    : undefined;
  const segments = relativePart ? relativePart.split("/") : [];
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return workspaceBinds.chdir;
  }
  // A Seatbelt shell reports the real host path, so that carry-over is validated
  // as a host path rather than rewritten from a logical one (#2071). The prefix
  // check keeps it from naming a directory outside the workspace, which the
  // sandbox does not grant.
  const hostCwd = logical ? resolve(hostWorkspace, ...segments) : resolve(requested);
  const hostRoot = resolve(hostWorkspace);
  if (hostCwd !== hostRoot && !hostCwd.startsWith(`${hostRoot}${sep}`)) return workspaceBinds.chdir;
  try {
    if ((await stat(hostCwd)).isDirectory()) return requested;
  } catch {
    // The captured cwd no longer exists; use the mount default.
  }
  return workspaceBinds.chdir;
}

export function buildSandboxLaunch(options: {
  chdir: string;
  /** Validated host directories bound read-only at their approved paths (D1). */
  directoryBinds?: ValidatedDirectoryMount[];
  disableUserns: boolean;
  /** Sandbox network access plumbing; absent keeps the sandbox without network. */
  egress?: SandboxEgress;
  environmentBinds: string[];
  envProfile?: SessionEnvProfile;
  /** Read-only GitHub token exported as GH_TOKEN for this execution only. */
  githubReadToken?: string;
  hostInterpreterMasks: string[];
  hostRuntimeSupport: HostRuntimeSupport;
  language: "python" | "r" | "shell";
  /** Selected NPU cards, already renumbered from 0; absent keeps the sandbox without NPUs. */
  npu?: SandboxNpu;
  pathEnv: string;
  procMode: SandboxProcMode;
  ptc?: SandboxPtcLaunch;
  pythonPathEnv?: string;
  skillRoots?: SandboxSkillRoots;
  workspaceBindArgs: string[];
  /** Where the writable workspace is mounted; defaults to `chdir`. */
  workspaceMount?: string;
}): SandboxLaunch {
  // Runner-owned baseline first; profile variables never override it
  // (profileKeyAllowed re-checks the reserved/blocked policy defensively).
  // Ascend host tools such as npu-smi ship in /usr/local/bin, which `/usr` is
  // bound into the sandbox but the ordinary PATH omits; expose it only when
  // the launch carries NPUs so non-NPU sandboxes stay byte-for-byte unchanged.
  const env: Record<string, string> = {
    HOME: "/tmp",
    LANG: "C.UTF-8",
    PATH: options.npu ? `/usr/local/bin:${options.pathEnv}` : options.pathEnv,
    PYTHONUNBUFFERED: "1",
  };
  // CANN's operator compiler is imported as ordinary Python, so its search path
  // has to join PYTHONPATH rather than replace whatever the environment set.
  const pythonPathEntries = [
    ...(options.pythonPathEnv ? [options.pythonPathEnv] : []),
    ...(options.npu?.pythonPath ?? []),
    ...(options.ptc ? [options.ptc.pythonPath] : []),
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
  // Runner-owned after the profile: a session profile cannot overwrite or
  // clear the token, and `GH_TOKEN` / `SD_PTC_*` are also reserved profile keys.
  if (options.githubReadToken) env.GH_TOKEN = options.githubReadToken;
  if (options.ptc) Object.assign(env, options.ptc.env);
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
      ...(options.egress?.bindArgs ?? []),
      ...(options.ptc?.bindArgs ?? []),
      ...options.workspaceBindArgs,
      // D1 host-directory mounts: validated, read-only, at their own paths.
      // Anything here went through resolveDirectoryMounts; a path that never
      // did must never reach this list.
      ...(options.directoryBinds?.length ? directoryMountBindArguments(options.directoryBinds) : []),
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
    commandPrefix: options.egress?.commandPrefix ?? [],
    env,
    sandbox: "bubblewrap",
    writableRoots: [options.workspaceMount ?? options.chdir, "/tmp"],
  };
}

interface NativeSandboxLaunchOptions {
  chdir: string;
  /** Validated host directories granted through a D1 consent card (read-only). */
  directoryBinds?: ValidatedDirectoryMount[];
  egress?: SandboxEgress;
  envProfile?: SessionEnvProfile;
  githubReadToken?: string;
  language: "python" | "r" | "shell";
  pathEnv: string;
  ptc?: SandboxPtcLaunch;
  pythonPathEnv?: string;
  readOnlyWorkspaceRoot?: string;
  readPaths: string[];
  skillRoots?: SandboxSkillRoots;
  /** External environment prefixes an authorized install may write. */
  writableEnvironmentPaths?: string[];
  workspaceRoot: string;
}

export function launchEnvironment(options: {
  egress?: SandboxEgress;
  envProfile?: SessionEnvProfile;
  /** Read-only GitHub token exported as GH_TOKEN for this execution only. */
  githubReadToken?: string;
  home: string;
  language: "python" | "r" | "shell";
  pathEnv: string;
  ptc?: SandboxPtcLaunch;
  pythonPathEnv?: string;
  /** Directory that `pip install --user` and `site --user-site` must share across runs. */
  pythonUserBase?: string;
  skillRoots?: SandboxSkillRoots;
  temp?: string;
}): Record<string, string> {
  const env: Record<string, string> = { HOME: options.home, LANG: "C.UTF-8", PATH: options.pathEnv, PYTHONUNBUFFERED: "1" };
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
  const pythonPathEntries = [
    ...(options.pythonPathEnv ? [options.pythonPathEnv] : []),
    ...(options.ptc ? [options.ptc.pythonPath] : []),
  ];
  if (pythonPathEntries.length > 0) env.PYTHONPATH = pythonPathEntries.join(":");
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
  // Runner-owned after the profile: a session profile cannot overwrite or
  // clear the token, and `GH_TOKEN` / `SD_PTC_*` are also reserved profile keys.
  if (options.githubReadToken) env.GH_TOKEN = options.githubReadToken;
  if (options.ptc) Object.assign(env, options.ptc.env);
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
    ...(options.ptc?.port !== undefined ? { ptcPort: options.ptc.port } : {}),
    readPaths: [
      options.workspaceRoot,
      ...(options.readOnlyWorkspaceRoot ? [options.readOnlyWorkspaceRoot] : []),
      ...(options.skillRoots ? [options.skillRoots.packagesRoot] : []),
      ...(options.ptc ? [options.ptc.helperDir] : []),
      ...options.readPaths,
    ],
    ...(options.directoryBinds?.length
      ? { directoryReadPaths: options.directoryBinds.map(({ mountPath }) => mountPath) }
      : {}),
    // The Xcode shims keep a developer-directory cache that is only an
    // optimisation, but they report its refusal on stderr and a model reads
    // that line as the reason its command failed (#1799). It is granted by file
    // so the rest of the per-user temp directory stays out of reach.
    shimsCache: await darwinShimsCache(),
    writePaths: [
      options.workspaceRoot,
      privateTemp,
      ...(pythonUserBase ? [pythonUserBase] : []),
      ...(options.writableEnvironmentPaths ?? []),
    ],
  });
  return {
    args: ["-p", profile],
    chdir: options.chdir,
    cleanup: async () => { await rm(privateTemp, { force: true, recursive: true }); },
    commandPrefix: [],
    env,
    executable: config.seatbeltPath ?? "/usr/bin/sandbox-exec",
    // Seatbelt mounts nothing, so the process really runs in the host directory
    // and every path it reports or resolves is a host path (#2071).
    hostCwd: seatbeltHostCwd(options.workspaceRoot, options.readOnlyWorkspaceRoot, options.chdir),
    sandbox: "seatbelt",
    // The private temp directory is created per execution and removed by
    // cleanup() before the result is returned, so reporting it as a writable
    // root would hand the model a path that is already gone on its next call
    // (review F4). Only the workspace root stays valid between executions.
    writableRoots: [options.workspaceRoot],
  };
}

export interface PreparedSandboxOptions {
  chdir: string;
  /** Validated host directories bound read-only at their approved paths (D1). */
  directoryBinds?: ValidatedDirectoryMount[];
  /**
   * AppContainer only: the managed shell prefix borrowed as the executable
   * when an external environment has no m2-bash. The interpreter roots in
   * `environmentPaths` do not cover it, so the prefix needs its own `--ro`
   * grant or the container cannot open the shell binary (review F4).
   */
  appContainerShellRoot?: string;
  egress?: SandboxEgress;
  environmentBinds: string[];
  /** Host paths corresponding to environmentBinds for native Seatbelt. */
  environmentPaths: string[];
  envProfile?: SessionEnvProfile;
  /**
   * AppContainer only: set when the dispatch carries a recovery metadata path
   * (environment recovery). The bash sandboxes export
   * SCIENCEDISCOVERY_EXECUTION_ID as a stdin prefix; cmd.exe has no export,
   * so the ID rides the wrapper's env block instead. Workloads read it to
   * decide "initial" vs "resume" (recovery-fixture.py).
   */
  executionRecoveryId?: string;
  /** Read-only GitHub token exported as GH_TOKEN for this execution only. */
  githubReadToken?: string;
  hostInterpreterMasks: string[];
  hostRuntimeSupport: HostRuntimeSupport;
  language: "python" | "r" | "shell";
  /** Selected NPU cards for this execution; absent keeps the sandbox without NPUs. */
  npu?: SandboxNpu;
  pathEnv: string;
  ptc?: SandboxPtcLaunch;
  pythonPathEnv?: string;
  readOnlyWorkspaceRoot?: string;
  skillRoots?: SandboxSkillRoots;
  workspaceBindArgs: string[];
  workspaceRoot: string;
  /** Where the writable workspace is mounted under Bubblewrap. */
  workspaceMount?: string;
  /** External environment prefixes an authorized install may write. */
  writableEnvironmentPaths?: string[];
  /** Effective CPU affinity list applied to the spawned process tree. */
  cpuAffinity?: string;
  /** Effective number of CPU cores bound for this launch. */
  assignedCpuCores?: number;
}

/**
 * A direct launch carries the OS variables required by Windows processes and
 * the Conda activation paths. Runner credentials and other host variables
 * stay out of both the child and its persisted environment snapshot.
 */
export function buildDirectLaunch(options: {
  chdir: string;
  cpuAffinity?: string;
  assignedCpuCores?: number;
  egress?: SandboxEgress;
  envProfile?: SessionEnvProfile;
  /** Read-only GitHub token exported as GH_TOKEN for this execution only. */
  githubReadToken?: string;
  executable: string;
  language: "python" | "r" | "shell";
  pathEnv: string;
  ptc?: SandboxPtcLaunch;
  skillRoots?: SandboxSkillRoots;
  workspaceRoot: string;
}): SandboxLaunch {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    const system = /^(?:SYSTEMROOT|WINDIR|SYSTEMDRIVE|COMSPEC|PATHEXT|TEMP|TMP|TMPDIR|LANG|LC_[A-Z_]+|TZ)$/i.test(name);
    const windowsProfile = process.platform === "win32"
      && /^(?:USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES(?:\(X86\))?|PROGRAMW6432)$/i.test(name);
    if (value !== undefined && (system || windowsProfile)) {
      env[name] = value;
    }
  }
  env.PATH = options.pathEnv;
  env.HOME = options.workspaceRoot;
  if (options.language === "python") env.PYTHONNOUSERSITE = "1";
  if (options.skillRoots) {
    env[SKILL_PACKAGES_ENVIRONMENT_VARIABLE] = options.skillRoots.packagesRoot;
    env[SKILL_EXTENSIONS_ENVIRONMENT_VARIABLE] = options.skillRoots.extensionsRoot;
  }
  Object.assign(env, options.egress?.env ?? {});
  if (options.egress || options.ptc?.port !== undefined) env.NO_PROXY = "127.0.0.1,localhost";
  if (options.ptc) {
    const existing = env.PYTHONPATH ? [env.PYTHONPATH] : [];
    env.PYTHONPATH = [...existing, options.ptc.pythonPath].join(delimiter);
  }
  for (const [name, value] of Object.entries(options.envProfile?.variables ?? {})) {
    if (profileKeyAllowed(name)) env[name] = value;
  }
  // Runner-owned after the profile: a session profile cannot overwrite or
  // clear the token, and `GH_TOKEN` / `SD_PTC_*` are also reserved profile keys.
  if (options.githubReadToken) env.GH_TOKEN = options.githubReadToken;
  if (options.ptc) Object.assign(env, options.ptc.env);
  return {
    args: [],
    chdir: options.chdir,
    commandPrefix: [],
    env,
    executable: options.executable,
    hostCwd: options.chdir,
    sandbox: "none",
    ...(options.cpuAffinity !== undefined ? { cpuAffinity: options.cpuAffinity, assignedCpuCores: options.assignedCpuCores } : {}),
  };
}

/**
 * Prefix of the per-execution AppContainer profile name. Each launch passes a
 * fresh name, so every execution gets its own AppContainer SID: sdbox.exe
 * revokes the ACEs it added and deletes the profile it created when the launch
 * exits, and no concurrent or later execution can inherit an earlier grant
 * (review item 1). The fixed probe profile inside sdbox.exe is untouched.
 */
export const APP_CONTAINER_PROFILE_PREFIX = "sciencediscovery-agent";

/** A unique AppContainer profile name for one sandboxed launch. */
export function appContainerProfileName(): string {
  return `${APP_CONTAINER_PROFILE_PREFIX}-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
}

/**
 * Build the launch for the Windows AppContainer sandbox (`sdbox.exe`).
 *
 * AppContainer is ACL-based, not mount-based: the command sees host paths,
 * and every path it may open has to be granted to the container SID. So the
 * launch carries explicit `--ro`/`--rw` roots instead of bind mounts, the
 * host cwd, and an explicit environment block — `sdbox.exe` never inherits
 * the runner's environment (`PATH`, `TEMP`, `HOME` and every skill/egress/
 * profile variable must be passed as `--env`). `--no-network` is always
 * passed in v1: zero capabilities leave the container without outbound
 * sockets, and B4 adds the allowlist broker on top of that. Every launch
 * carries its own `--profile` name: sdbox.exe deletes the profile and revokes
 * its ACEs at exit, so grants never outlive or leak between executions.
 */
async function buildAppContainerLaunch(
  config: SandboxRuntimeConfig,
  options: PreparedSandboxOptions,
): Promise<SandboxLaunch> {
  const tempRoot = resolve(config.dataDir, "runner-runtime", "tmp");
  await mkdir(tempRoot, { recursive: true });
  const privateTemp = await mkdtemp(resolve(tempRoot, "appcontainer-"));
  // Shell commands get a persistent user site like Seatbelt (#1799 follow-up).
  const pythonUserBase = options.language === "shell"
    ? persistentPythonUserBase(config.dataDir, options.workspaceRoot)
    : undefined;
  if (pythonUserBase) await mkdir(pythonUserBase, { recursive: true });
  const env: Record<string, string> = {};
  // Only the Windows system/profile variables the loader itself needs; the
  // runner's credentials never enter the block. TEMP/TMP/HOME are then pointed
  // at the granted private temp directory so tools inside can write there.
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    const system = /^(?:SYSTEMROOT|WINDIR|SYSTEMDRIVE|COMSPEC|PATHEXT|OS|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|TEMP|TMP|TMPDIR|LANG|LC_[A-Z_]+|TZ)$/i.test(name);
    const windowsProfile = /^(?:USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES(?:\(X86\))?|PROGRAMW6432|USERNAME)$/i.test(name);
    if (system || windowsProfile) env[name] = value;
  }
  env.HOME = privateTemp;
  env.TEMP = privateTemp;
  env.TMP = privateTemp;
  env.TMPDIR = privateTemp;
  env.PATH = options.pathEnv;
  env.PYTHONUNBUFFERED = "1";
  if (pythonUserBase) env.PYTHONUSERBASE = pythonUserBase;
  if (options.pythonPathEnv) env.PYTHONPATH = options.pythonPathEnv;
  const userSiteDisabled = options.language === "python"
    || (options.pythonPathEnv !== undefined && pythonUserBase === undefined);
  if (userSiteDisabled) env.PYTHONNOUSERSITE = "1";
  if (options.skillRoots) {
    env[SKILL_PACKAGES_ENVIRONMENT_VARIABLE] = options.skillRoots.packagesRoot;
    env[SKILL_EXTENSIONS_ENVIRONMENT_VARIABLE] = options.skillRoots.extensionsRoot;
  }
  Object.assign(env, options.egress?.env ?? {});
  for (const [name, value] of Object.entries(options.envProfile?.variables ?? {})) {
    // AppContainer-only reserved domain (F39): the W20 encoding/cache pins
    // below are runner-owned on this launch, so the profile cannot carry
    // them in — while bubblewrap/Seatbelt/direct launches keep accepting
    // them (a session exporting PYTHONUTF8 there is legitimate).
    if (profileKeyAllowed(name, APP_CONTAINER_PROFILE_RESERVED_KEYS)) env[name] = value;
  }
  // Runner-owned after the profile, same contract as the direct launch: a
  // session profile cannot overwrite or clear the GitHub read token, and
  // `GH_TOKEN` is a reserved profile key. Without it the sandboxed `gh` has
  // no credentials at all (review F10).
  if (options.githubReadToken) env.GH_TOKEN = options.githubReadToken;
  // W20, review follow-up: the encoding/cache pins are runner-owned too, and
  // are set AFTER the profile loop so a session profile carrying
  // PYTHONIOENCODING=gbk or an MPLCONFIGDIR outside the granted temp cannot
  // silently undo the fix. Also reserved for the AppContainer profile domain
  // (APP_CONTAINER_PROFILE_RESERVED_KEYS, session-env-profile.ts).
  env.PYTHONUTF8 = "1";
  env.PYTHONIOENCODING = "utf-8";
  // W20: HOME inside the container is the private temp (the real user profile
  // is never granted), so matplotlib cannot create ~/.matplotlib and prints
  // cache warnings on every run. Point its config dir at the granted temp;
  // tools that honor XDG-style cache locations follow MPLCONFIGDIR.
  env.MPLCONFIGDIR = resolve(privateTemp, "matplotlib");
  // Review follow-up: recovery workloads read this ID to pick initial vs
  // resume. Bash sandboxes export it as a stdin prefix; the AppContainer
  // wrapper (cmd.exe semantics, no export) carries it in the env block.
  if (options.executionRecoveryId) env.SCIENCEDISCOVERY_EXECUTION_ID = options.executionRecoveryId;
  const hostCwd = seatbeltHostCwd(options.workspaceRoot, options.readOnlyWorkspaceRoot, options.chdir);
  // D1 read-only host directories join the ACL read grants, keeping the
  // cross-platform contract bubblewrap and Seatbelt already honor: the
  // approved directory is readable inside the sandbox, never writable. The
  // AppContainer sees host paths and has no bind remapping, so an approved
  // path that is a symlink or junction (`mountPath`) still needs its resolved
  // target (`source`) granted: SetNamedSecurityInfoW on the link path does not
  // reach the target tree's DACL (review F9, F18).
  const readPaths = [...new Set([
    ...(options.readOnlyWorkspaceRoot ? [options.readOnlyWorkspaceRoot] : []),
    ...(options.skillRoots ? [options.skillRoots.packagesRoot] : []),
    ...options.environmentPaths,
    ...(options.directoryBinds?.flatMap(({ mountPath, source }) => [mountPath, source]) ?? []),
    ...(options.appContainerShellRoot ? [options.appContainerShellRoot] : []),
  ].filter((path): path is string => Boolean(path)))];
  const writePaths = [...new Set([
    options.workspaceRoot,
    privateTemp,
    ...(pythonUserBase ? [pythonUserBase] : []),
    ...(options.writableEnvironmentPaths ?? []),
  ].filter((path): path is string => Boolean(path)))];
  const args = [
    "--profile", appContainerProfileName(),
    "--cwd", hostCwd,
    ...readPaths.flatMap((path) => ["--ro", path]),
    ...writePaths.flatMap((path) => ["--rw", path]),
    ...Object.entries(env).flatMap(([name, value]) => ["--env", `${name}=${value}`]),
    "--no-network",
    "--",
  ];
  return {
    args,
    chdir: hostCwd,
    cleanup: async () => { await rm(privateTemp, { force: true, recursive: true }); },
    commandPrefix: [],
    env,
    executable: config.sdboxPath ?? "sdbox.exe",
    // The container sees host paths (ACL-based, no mount namespace).
    hostCwd,
    sandbox: "appcontainer",
    writableRoots: [options.workspaceRoot],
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
  if (executorSandboxKind(config) === "seatbelt") {
    // D1 read-only host directories join the Seatbelt read paths, keeping the
    // cross-platform contract: readable, never writable. Seatbelt has no
    // separate mount point, so the approved path itself has to be granted —
    // and its canonical target too, or walking through a symlinked ancestor
    // fails. buildSeatbeltProfile owns both spellings.
    const launch = await buildSeatbeltLaunch(config, {
      ...options,
      readPaths: options.environmentPaths,
    });
    launch.cpuAffinity = options.cpuAffinity;
    launch.assignedCpuCores = options.assignedCpuCores;
    return launch;
  }
  if (executorSandboxKind(config) === "appcontainer") {
    return await buildAppContainerLaunch(config, options);
  }
  const launch = buildSandboxLaunch({
    ...options,
    ...await sandboxLaunchProfile(config.bwrapPath),
  });
  launch.executable = config.bwrapPath;
  launch.cpuAffinity = options.cpuAffinity;
  launch.assignedCpuCores = options.assignedCpuCores;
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
  await visit(Buffer.from(workspaceRoot), Buffer.from(launch.sandbox === "seatbelt" || launch.sandbox === "appcontainer" ? workspaceRoot : writablePath));
  if (readOnlyWorkspaceRoot) {
    await visit(Buffer.from(readOnlyWorkspaceRoot), Buffer.from(launch.sandbox === "seatbelt" || launch.sandbox === "appcontainer" ? readOnlyWorkspaceRoot
      : writablePath === "/workspace" ? "/parent_workspace" : "/workspace"));
  }
  if (!links.length) return;
  // AppContainer enforces link targets with ACLs at open time (a link pointing
  // outside the granted roots is simply denied), and Windows has no /bin/bash
  // to probe readability with; the check's verdict is already held by the host.
  if (launch.sandbox === "appcontainer") return;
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
    const early = drainPaused(child.stderr).toString().trim();
    if ((child.exitCode ?? 1) !== 0) throw new Error(early || "Sandbox workspace symlink validation did not complete");
    return;
  }
  const stderrDecoder = new StringDecoder("utf8");
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => { stderr = truncateToBudget(stderr + stderrDecoder.write(chunk), 8192); });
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
    if (code !== 0) throw new Error((stderr + stderrDecoder.end()).trim() || "Sandbox workspace symlink validation did not complete");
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

/**
 * The interpreter path inside bubblewrap's `/opt/science-env` mount. A managed
 * or venv environment has `bin/python`; a standalone installation may only
 * have `bin/python3.12`, so keep its path relative to the prefix.
 */
export function runtimeSandboxInterpreterPath(
  runtime: { interpreterPath: string; prefixPath: string },
  language: string,
): string {
  if (language !== "python") return "/opt/science-env/bin/R";
  const rel = relative(runtime.prefixPath, runtime.interpreterPath);
  if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
    return ["/opt/science-env", ...rel.split(sep)].join("/");
  }
  return "/opt/science-env/bin/python";
}

const SHELL_ALIAS_MOUNT = "/opt/science-python-aliases";

/**
 * The AppContainer shell wrapper (W15, D3 F-B): m2-bash cannot start inside
 * the container (MSYS2 shared objects and the signal pipe both hit
 * access-denied), but the environment's python.exe runs fine. This script is
 * handed to `python -I -S -c` with the agent's shell code on stdin; it runs
 * the code through cmd.exe (`subprocess.run(..., shell=True)`), streams the
 * child's stdout/stderr straight to the process's own descriptors (so the
 * runner's pipe limits still apply), then prints a sentinel line with the
 * child's exit code that the runner parses below.
 */
const APP_CONTAINER_SHELL_WRAPPER = [
  "import subprocess, sys",
  "code = sys.stdin.read()",
  "completed = subprocess.run(code, shell=True)",
  // Text mode + no captured output: inherit the wrapper's own stdout/stderr,
  // which are the sdbox pipes back to the runner. `-I` also isolates the
  // wrapper from user site packages; `-S` skips site setup for speed.
  "sys.stdout.write('\\n__SD_EXIT__:%d\\n' % completed.returncode)",
  "sys.stdout.flush()",
  // Exit with the child's code, not 0 (review F34): the runner's stdout
  // budget can truncate the sentinel line away (a starved stream keeps only
  // what it captured, never the wrapper's last write). The process-level
  // exit code survives truncation, so a real nonzero failure can never be
  // reported as exit 0; the sentinel stays as the primary path because it
  // also delimits the child's stdout in the parsed result.
  "sys.exit(completed.returncode)",
].join("; ");

/** Sentinel the AppContainer shell wrapper prints with the child's exit code. */
const APP_CONTAINER_SHELL_EXIT_SENTINEL = "__SD_EXIT__:";

/**
 * Split a wrapper output stream into the child's real output and the exit
 * code carried by the sentinel line. The sentinel is the last line the
 * wrapper writes; the child's own trailing newline (if any) precedes it.
 */
export function parseAppContainerShellOutput(
  stdout: string,
): { stdout: string; exitCode: number | undefined } {
  const marker = `\n${APP_CONTAINER_SHELL_EXIT_SENTINEL}`;
  const index = stdout.lastIndexOf(marker);
  if (index === -1) {
    // No sentinel: the wrapper died before finishing (interpreter crash,
    // hard kill). The runner's own exit code path reports that failure.
    return { stdout, exitCode: undefined };
  }
  const tail = stdout.slice(index + marker.length).trim();
  const exitCode = Number.parseInt(tail, 10);
  return {
    stdout: stdout.slice(0, index + 1),
    exitCode: Number.isNaN(exitCode) ? undefined : exitCode,
  };
}

/**
 * `python`/`python3` aliases for an environment whose `bin/` ships only a
 * versioned interpreter (a standalone install such as `bin/python3.12`). The
 * aliases are symlinks in a runner-owned directory, bound read-only into the
 * sandbox and prepended to PATH; the user's prefix is never modified.
 */
export async function shellPythonAliasShim(
  dataDir: string,
  runtime: { interpreterPath: string; prefixPath: string },
  sandbox: SandboxKind,
  language: string,
): Promise<{ bindArgs: string[]; hostDir: string; pathEntry: string; cleanup: () => Promise<void> } | undefined> {
  // Only Python environments get python/python3 aliases; an R prefix has no
  // Python interpreter and must not map them to its R binary.
  // An AppContainer launch resolves `python` against the PATH the runner puts
  // in its environment block (conda activation dirs first, then the host PATH),
  // exactly like direct execution. It needs no alias shim and no bind args.
  if (sandbox === "appcontainer") return undefined;
  if (language !== "python") return undefined;
  const bin = resolve(runtime.prefixPath, "bin");
  const missing = (await Promise.all(["python", "python3"].map(async (name) =>
    await access(resolve(bin, name)).then(() => false, () => true)))).some(Boolean);
  if (!missing) return undefined;
  const tempRoot = resolve(dataDir, "runner-runtime", "tmp");
  await mkdir(tempRoot, { recursive: true });
  const hostDir = await mkdtemp(resolve(tempRoot, "python-aliases-"));
  try {
    for (const name of ["python", "python3"]) await symlink(runtime.interpreterPath, resolve(hostDir, name));
  } catch (error) {
    await rm(hostDir, { force: true, recursive: true });
    throw error;
  }
  return {
    bindArgs: ["--ro-bind", hostDir, SHELL_ALIAS_MOUNT],
    cleanup: async () => { await rm(hostDir, { force: true, recursive: true }); },
    hostDir,
    pathEntry: sandbox === "bubblewrap" ? SHELL_ALIAS_MOUNT : hostDir,
  };
}

const sandboxProcessGroups = new WeakSet<ChildProcessWithoutNullStreams>();

/**
 * Give a child the process group Node created for it (`detached: true`), so that
 * a kill reaches everything the child starts and not only the child. POSIX only:
 * Windows has no process groups, and its terminateTree walks the process tree.
 */
function ownProcessGroup(child: ChildProcessWithoutNullStreams): void {
  sandboxProcessGroups.add(child);
  child.once("close", () => sandboxProcessGroups.delete(child));
}

/** Bytes still sitting in a paused stream after the process has already exited. */
function drainPaused(stream: Readable): Buffer {
  if (stream.readableFlowing) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let chunk = stream.read() as Buffer | null;
  while (chunk) {
    chunks.push(chunk);
    chunk = stream.read() as Buffer | null;
  }
  return Buffer.concat(chunks);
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

/** Spawn through the selected sandbox and attach Linux seccomp when applicable. */
export async function spawnSandboxProcess(
  config: SandboxRuntimeConfig,
  launch: SandboxLaunch,
  commandArguments: string[],
  seccompVariant: SeccompVariant,
  closeFilter: (handle: FileHandle) => Promise<void> = (handle) => handle.close(),
): Promise<ChildProcessWithoutNullStreams> {
  const kind = launch.sandbox ?? executorSandboxKind(config);
  const taskset = process.platform === "linux" && launch.cpuAffinity ? await resolveTasksetExecutable() : undefined;
  const affinityArgs = taskset ? ["-c", launch.cpuAffinity!] : [];
  // On POSIX every execution leads its own process group. Seatbelt and "none"
  // have no namespace that ends with the command, so without the group a cancel,
  // a timeout or a stop killed the command and left what it had started running
  // (#2278). Bubblewrap is started in the same group below.
  const ownGroup = process.platform !== "win32";
  if (kind === "none") {
    // [windows-desktop] no namespace init, no seccomp — spawn the
    // interpreter directly. killSandboxProcess routes this through
    // terminateTree (taskkill /T on win32), so timeout/abort still work.
    try {
      await assertLaunchPaths(launch, launch.executable!);
      const executable = taskset ?? launch.executable!;
      const args = taskset
        ? [...affinityArgs, launch.executable!, ...launch.commandPrefix, ...commandArguments]
        : [...launch.commandPrefix, ...commandArguments];
      const child = spawn(executable, args, {
        cwd: launch.hostCwd,
        env: launch.env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        ...(ownGroup ? { detached: true } : {}),
      }) as ChildProcessWithoutNullStreams;
      if (ownGroup) ownProcessGroup(child);
      return child;
    } catch (error) {
      await launch.cleanup?.().catch(() => undefined);
      throw error;
    }
  }
  let filter: Awaited<ReturnType<typeof open>> | undefined;
  try {
    if (kind === "bubblewrap") {
      filter = await open(await ensureSeccompFilter(config.dataDir, seccompVariant), "r");
    }
    await assertLaunchPaths(launch, launch.executable ?? config.bwrapPath);
    const processGroup = ownGroup;
    const sandboxExecutable = launch.executable ?? config.bwrapPath;
    const sandboxArgs = [
      // Node establishes a new session before exec. Keep bwrap's namespace init
      // in that group: --new-session would move it out of reach of group kill.
      ...launch.args.filter((arg) => !processGroup || arg !== "--new-session"),
      ...launch.commandPrefix,
      ...commandArguments,
    ];
    const executable = taskset ?? sandboxExecutable;
    const args = taskset ? [...affinityArgs, sandboxExecutable, ...sandboxArgs] : sandboxArgs;
    const child = spawn(executable, args, {
      detached: processGroup,
      ...(launch.hostCwd ? { cwd: launch.hostCwd } : {}),
      env: launch.sandbox === "seatbelt" || launch.sandbox === "appcontainer" ? launch.env : undefined,
      ...(kind === "appcontainer" ? { windowsHide: true } : {}),
      stdio: filter ? ["pipe", "pipe", "pipe", filter.fd] : ["pipe", "pipe", "pipe"],
    }) as ChildProcessWithoutNullStreams;
    if (processGroup) ownProcessGroup(child);
    // Do not await this close. A missing device node makes bwrap exit in the
    // same turn, and that close event is delivered while the fd close is in
    // flight. Waiting here returns the child only after the caller can no
    // longer hear it, so the execution promise stays pending until the
    // timeout timer is the last handle and the event loop drains.
    if (filter) void closeFilter(filter).catch(() => undefined);
    return child;
  } catch (error) {
    await filter?.close().catch(() => undefined);
    await launch.cleanup?.().catch(() => undefined);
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
  if (request.workspaceExternalRoot) await assertExternalWorkspaceGrant(config.dataDir, request.workspaceExternalRoot);
  if (!request.code.trim()) throw new Error(`${language === "python" ? "Python" : "R"} code is required`);
  if (!request.executionId?.trim()) throw new Error("Execution ID is required");
  if (kernelMode !== "ephemeral") throw new Error("Persistent execution requires the kernel manager");
  const baseNetworkAccess = epochSandboxNetworkAccess(request.permissionEpoch);
  // Same AppContainer downgrade as executeShell: run offline rather than
  // fail closed on a non-none policy the container cannot enforce (W16, D3 F-A).
  const { access: effectiveNetworkAccess, downgraded: networkPolicyDowngraded } =
    downgradeUnsupportedNetworkPolicy(baseNetworkAccess, executorSandboxKind(config));
  // One execution owns this gateway. A shared policy gateway cannot attribute denials.
  const networkAccess = effectiveNetworkAccess.mode === "none" && executorSandboxKind(config) === "bubblewrap" ? effectiveNetworkAccess : {
    ...effectiveNetworkAccess, revision: `${effectiveNetworkAccess.revision}:execution:${randomUUID()}`,
  };
  try {
  assertSingleWorkspaceMount(request.permissionEpoch, "Python execution");
  const sandbox = executorSandboxKind(config);
  // D1: epoch-level standing mounts plus this request's one-use directory
  // authorization, resolved before the launch is built so a bad path fails
  // the execution instead of the sandbox launch. The direct-execution
  // provider (Windows) sees the full host by design and validates nothing:
  // D1 mounts are a sandboxed-provider feature.
  const directoryMounts = sandbox === "none" ? [] : await resolveDirectoryMounts(config.dataDir, request);

  const maxWorkspaceBytes = effectiveWorkspaceQuota(resolveQuotaBytes(request.maxWorkspaceBytes, config.maxWorkspaceBytes, "maxWorkspaceBytes"), request);
  const maxOutputBytes = resolveQuotaBytes(request.maxOutputBytes, config.maxOutputBytes, "maxOutputBytes");
  const cpuAffinity = await resolveRunnerCpuAffinity(request, config);
  const workspaceRoot = await validatedWorkspace(config.dataDir, request.workspaceRoot, authorizedWorkspaceRoots(config, request));
  const workspaceLimit = await workspaceLimitFor(config.dataDir, workspaceRoot, maxWorkspaceBytes);
  const readOnlyWorkspaceRoot = request.readOnlyWorkspaceRoot
    ? await validatedWorkspace(config.dataDir, request.readOnlyWorkspaceRoot, authorizedWorkspaceRoots(config, request))
    : undefined;
  const skillRoots = await resolveSandboxSkillRoots(config.dataDir, workspaceRoot, request.skillPackagesRoot);
  const before = request.explicitHandoff ? new Map<string, string>() : await workspaceSnapshot(workspaceRoot);
  const startedAt = new Date().toISOString();
  const runtime = environmentStore
    ? typeof environmentStore.resolveRuntimeForRequest === "function"
      ? environmentStore.resolveRuntimeForRequest(request.environmentRevisionId, language)
      : environmentStore.capability.available
        ? environmentStore.resolveRuntime(request.environmentRevisionId, language)
        : undefined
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
  if ((sandbox === "none" || sandbox === "appcontainer") && language !== "python") {
    // [windows-desktop] only the Python path is verified for direct
    // execution; fail clearly instead of half-launching R. AppContainer has
    // no R route in v1 either: its PATH/environment block is Windows-shaped.
    throw new Error(sandbox === "appcontainer"
      ? "R execution requires a sandboxed runner; the AppContainer provider supports Python only"
      : "R execution requires a sandboxed runner; the direct-execution provider (Windows) supports Python only");
  }
  if (sandbox === "appcontainer" && request.npuDevices?.length) {
    throw new Error("NPU devices are not available inside the AppContainer sandbox");
  }
  // Host interpreter masks are bwrap bind arguments; Seatbelt and direct
  // execution never consume them, and /usr/bin does not exist on Windows.
  const hostInterpreterMasks = runtime && sandbox === "bubblewrap"
    ? await hostInterpreterMaskArguments("/usr/bin", new Set([await realpath(runtime.interpreterPath)]))
    : [];
  const hostRuntimeSupport = await resolveHostRuntimeSupport(config.dataDir);
  const localPythonPackages = !runtime && language === "python"
    ? await localPythonPackagePath(config)
    : undefined;
  const workspaceBinds = workspaceBindArguments(workspaceRoot, readOnlyWorkspaceRoot);
  const hostPython = !runtime && language === "python" ? await nativePythonPath(config, sandbox) : undefined;
  // A bare `python` (no configured SCIENCE_AGENT_PYTHON_PATH) is resolved
  // through the launch PATH like direct execution; on Windows AppContainer the
  // tree it resolves to still needs a read grant or CreateProcessW cannot open
  // it (review F2).
  const hostPythonTree = hostPython ? (isAbsolute(hostPython)
    ? hostInterpreterRoot(hostPython)
    : sandbox === "appcontainer" ? interpreterTreeFromPath(hostPython, process.env.PATH) : undefined) : undefined;
  const npu = sandbox === "appcontainer" ? undefined : await resolveExecutionNpu(config, request.npuDevices,
    async () => await sandboxLaunchProfile(config.bwrapPath));
  const egress = await prepareSandboxEgress(config.dataDir, networkAccess, gateways, sandbox, request.sandboxEgressProxy);
  const externalRoots = runtime?.revision.provisioner === "external"
    ? externalRuntimeRoots(runtime.interpreterPath, runtime.prefixPath)
    : [];
  const launch = sandbox === "none"
    ? buildDirectLaunch({
        chdir: workspaceRoot,
        cpuAffinity: cpuAffinity?.cpuAffinity,
        assignedCpuCores: cpuAffinity?.assignedCpuCores,
        egress,
        envProfile,
        executable: runtime ? runtime.interpreterPath : hostPython!,
        language,
        pathEnv: [
          ...(runtime ? condaActivationPaths(runtime.prefixPath) : []),
          process.env.PATH ?? "",
        ].filter(Boolean).join(delimiter),
        skillRoots,
        workspaceRoot,
      })
    : await prepareSandboxLaunch(config, {
    npu,
    cpuAffinity: cpuAffinity?.cpuAffinity,
    assignedCpuCores: cpuAffinity?.assignedCpuCores,
    chdir: await resolveProfileChdir(envProfile, workspaceBinds, workspaceRoot, readOnlyWorkspaceRoot),
    directoryBinds: directoryMounts,
    egress,
    environmentBinds: runtime
      ? environmentPrefixBindArguments(runtime.prefixPath, runtime.writable === true, externalRoots)
      : localPythonPackageBindArguments(localPythonPackages),
    environmentPaths: [
      ...(runtime ? [runtime.prefixPath] : []),
      ...externalRoots,
      ...(localPythonPackages ? [localPythonPackages] : []),
      // The interpreter's own tree, not the parent of it: on Windows a
      // `C:\Python311\python.exe` parent would grant the whole drive, and a
      // conda `...\envs\foo\python.exe` parent would grant sibling envs too
      // (review F2). hostInterpreterRoot picks the layout-aware tree.
      ...(hostPythonTree ? [hostPythonTree] : []),
    ],
    writableEnvironmentPaths: runtime?.writable === true ? [runtime.prefixPath] : [],
    envProfile,
    hostInterpreterMasks,
    hostRuntimeSupport,
    language,
    pathEnv: sandbox === "appcontainer"
      // AppContainer sees host paths and a Windows PATH: the conda activation
      // dirs first (DLLs, interpreter), then the runner's own host PATH.
      ? [...(runtime ? condaActivationPaths(runtime.prefixPath) : []), process.env.PATH ?? ""].filter(Boolean).join(delimiter)
      : runtime
        ? (sandbox === "seatbelt"
          ? [resolve(runtime.prefixPath, "bin"), ...sandboxPathEntries(sandbox)].join(":")
          : "/opt/science-env/bin:/usr/bin")
        : sandboxPathEntries(sandbox).join(":"),
    pythonPathEnv: localPythonPackages
      ? (sandbox === "seatbelt" || sandbox === "appcontainer" ? localPythonPackages : LOCAL_PYTHON_PACKAGES_MOUNT)
      : undefined,
    readOnlyWorkspaceRoot,
    skillRoots,
    workspaceBindArgs: workspaceBinds.args,
    workspaceMount: workspaceBinds.chdir,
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
          runtimeSandboxInterpreterPath(runtime, language),
          runtime.interpreterPath,
        )
      : hostPython ?? "/usr/bin/python3",
    ...(language === "python" ? [
      ...(localPythonPackages ? [] : ["-I"]),
      "-",
    ] : ["--vanilla", "--slave"]),
  ];

  const processResult = await runWithinWorkspaceLimit(config.dataDir, workspaceRoot, workspaceLimit, () => runSandboxed(
    config,
    launch,
    commandArguments,
    request.code,
    executionTimeoutMs(request.executionTimeoutMs, config.execTimeoutMs),
    workspaceRoot,
    signal,
    language === "python" ? "Python execution" : "R execution",
    workspaceLimit,
    maxOutputBytes,
    seccompVariantFor(networkAccess, Boolean(npu)),
  ));

  const after = request.explicitHandoff ? new Map<string, string>() : await workspaceSnapshot(workspaceRoot);
  const createdFiles = [...after.keys()].filter((path) => !before.has(path)).toSorted();
  const modifiedFiles = [...after.entries()]
    .filter(([path, fingerprint]) => before.has(path) && before.get(path) !== fingerprint)
    .map(([path]) => path)
    .toSorted();

  return {
    ...processResult,
    // `run_python` and `run_r` go through the Xcode shim on macOS just as
    // `run_shell` does, so they emit the same cache warnings (#2058). Stripping
    // only the shell path left the noise in the stderr the model reads.
    stderr: stripShimCacheWarnings(processResult.stderr),
    cgroupMode: RESOURCE_LIMIT_MODE,
    ...(launch.cpuAffinity !== undefined
      ? { assignedCpuCores: launch.assignedCpuCores, cpuAffinity: launch.cpuAffinity }
      : {}),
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
    ...(networkPolicyDowngraded ? { networkPolicyDowngraded: true } : {}),
    runnerVersion: RUNNER_VERSION,
    sandbox,
    startedAt,
    workingDirectory: launch.hostCwd ?? launch.chdir,
  };
  } finally {
    if (networkAccess !== baseNetworkAccess) await gateways?.release(networkAccess.revision);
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
): Promise<ShellExecutionResult> {
  if (request.workspaceExternalRoot) await assertExternalWorkspaceGrant(config.dataDir, request.workspaceExternalRoot);
  if (!request.code.trim()) throw new Error("Shell code is required");
  if (!request.executionId?.trim()) throw new Error("Execution ID is required");
  const baseNetworkAccess = epochSandboxNetworkAccess(request.permissionEpoch);
  // AppContainer has no in-container egress broker yet (B4): a non-none
  // snapshotted policy used to fail closed before any code ran. Run offline
  // instead — the container's zero-capability token already denies every
  // outbound socket — and report it on the result (W16, D3 F-A).
  const { access: effectiveNetworkAccess, downgraded: networkPolicyDowngraded } =
    downgradeUnsupportedNetworkPolicy(baseNetworkAccess, executorSandboxKind(config));
  // One execution owns this gateway. A shared policy gateway cannot attribute denials.
  const networkAccess = effectiveNetworkAccess.mode === "none" && executorSandboxKind(config) === "bubblewrap" ? effectiveNetworkAccess : {
    ...effectiveNetworkAccess, revision: `${effectiveNetworkAccess.revision}:execution:${randomUUID()}`,
  };
  try {
  assertSingleWorkspaceMount(request.permissionEpoch, "Shell execution");
  const sandbox = executorSandboxKind(config);
  // D1: epoch-level standing mounts plus this request's one-use directory
  // authorization, resolved before the launch is built so a bad path fails
  // the execution instead of the sandbox launch. The direct-execution
  // provider (Windows) sees the full host by design and validates nothing:
  // D1 mounts are a sandboxed-provider feature.
  const directoryMounts = sandbox === "none" ? [] : await resolveDirectoryMounts(config.dataDir, request);
  if (sandbox === "none") {
    // [windows-desktop] Provider A runs the agent's shell code through
    // m2-bash inside the managed conda environment (see executeEnvironmentShell).
    // POSIX/darwin Provider A has no managed shell contract: it uses the host
    // /bin/bash, exactly as the Seatbelt path does, and only borrows a managed
    // environment's activation paths so its interpreter resolves.
    const egress = await prepareSandboxEgress(config.dataDir, networkAccess, gateways, "none", request.sandboxEgressProxy);
    const ptc = await prepareSandboxPtc(config.dataDir, request.ptcBridge, "none");
    const result = await (process.platform === "win32"
      ? executeEnvironmentShell(config, request, signal, envProfile, egress, ptc, runtime, onOutput, environmentStore)
      : executeHostShell(config, request, signal, envProfile, egress, ptc, runtime, onOutput));
    return { ...result, networkDeniedHosts: await gateways?.deniedHosts(networkAccess.revision) };
  }

  const maxWorkspaceBytes = effectiveWorkspaceQuota(resolveQuotaBytes(request.maxWorkspaceBytes, config.maxWorkspaceBytes, "maxWorkspaceBytes"), request);
  const maxOutputBytes = resolveQuotaBytes(request.maxOutputBytes, config.maxOutputBytes, "maxOutputBytes");
  const cpuAffinity = await resolveRunnerCpuAffinity(request, config);
  const workspaceRoot = await validatedWorkspace(config.dataDir, request.workspaceRoot, authorizedWorkspaceRoots(config, request));
  const workspaceLimit = await workspaceLimitFor(config.dataDir, workspaceRoot, maxWorkspaceBytes);
  const readOnlyWorkspaceRoot = request.readOnlyWorkspaceRoot
    ? await validatedWorkspace(config.dataDir, request.readOnlyWorkspaceRoot, authorizedWorkspaceRoots(config, request))
    : undefined;
  const skillRoots = await resolveSandboxSkillRoots(config.dataDir, workspaceRoot, request.skillPackagesRoot);
  const before = request.explicitHandoff ? new Map<string, string>() : await workspaceSnapshot(workspaceRoot);
  const startedAt = new Date().toISOString();
  const hostRuntimeSupport = await resolveHostRuntimeSupport(config.dataDir);
  const localPythonPackages = await localPythonPackagePath(config);
  const workspaceBinds = workspaceBindArguments(workspaceRoot, readOnlyWorkspaceRoot);
  let appContainerShellPrefix: string | undefined;
  if (sandbox === "appcontainer") {
    // AppContainer shell runs the command through the managed environment's
    // python.exe instead of m2-bash: the MSYS2 runtime (msys-2.0.dll) cannot
    // start inside an AppContainer — its shared-object directory and signal
    // pipe both hit access-denied in the global object/pipe namespaces, and
    // no ACL grant fixes the pipe half (W15, proven experimentally). The
    // environment's python.exe is verified to run fine in the container, so
    // the wrapper below routes the agent's shell code through cmd.exe via
    // subprocess (E5 / runcmd experiments, 2026-12-24).
    if (request.npuDevices?.length) throw new Error("NPU devices are not available inside the AppContainer sandbox");
    if (!runtime) {
      if (!environmentStore?.capability.available) {
        throw new Error("Shell execution in the AppContainer sandbox requires the scientific environment capability (python in the managed environment)");
      }
      runtime = environmentStore.resolveRuntime(undefined, "python");
    }
    appContainerShellPrefix = runtime.prefixPath;
  }
  const actualEnvironmentRevisionId = runtime?.revision.id ?? (sandbox === "seatbelt"
    ? SYSTEM_SHELL_SEATBELT_ENVIRONMENT_REVISION_ID : SYSTEM_SHELL_ENVIRONMENT_REVISION_ID);
  if (expectedEnvironmentRevisionId !== undefined && actualEnvironmentRevisionId !== expectedEnvironmentRevisionId) {
    throw new Error("RECOVERY_ENVIRONMENT_CHANGED");
  }
  if (request.environmentId && runtime?.environment.id !== request.environmentId) {
    throw new Error("Selected environment requires an active Runner environment lease");
  }
  // W18, D3 F-D: the coordinator pinned the environment's current revision at
  // dispatch. The lease re-resolved it above; a mismatch means the environment
  // moved while this request waited in queue (install/uninstall finished in
  // between). Fail visibly instead of silently running a prefix the dispatch
  // never intended — the model retries and the API resolves the new revision.
  // Absent on legacy dispatches, so lease-only resolution keeps working.
  if (request.environmentRevisionId && runtime?.revision.id !== request.environmentRevisionId) {
    throw new Error("Environment revision changed while the shell request was queued; retry the command to run it on the current revision");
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
    chdir = sandbox === "seatbelt" || sandbox === "appcontainer" ? directory : `${workspaceBinds.chdir}/${relativePath}`;
  }
  const npu = sandbox === "appcontainer" ? undefined : await resolveExecutionNpu(config, request.npuDevices,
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
  const externalRoots = runtime?.revision.provisioner === "external"
    ? externalRuntimeRoots(runtime.interpreterPath, runtime.prefixPath)
    : [];
  // Stage PTC before allocating temporary interpreter aliases so a failed setup leaves no aliases behind.
  const ptc = await prepareSandboxPtc(config.dataDir, request.ptcBridge, sandbox);
  const shellAliases = runtime
    ? await shellPythonAliasShim(config.dataDir, runtime, sandbox, runtime.environment.language)
    : undefined;
  let launch: SandboxLaunch;
  try {
    launch = await prepareSandboxLaunch(config, {
      npu,
      cpuAffinity: cpuAffinity?.cpuAffinity,
      assignedCpuCores: cpuAffinity?.assignedCpuCores,
      appContainerShellRoot: sandbox === "appcontainer" ? appContainerShellPrefix : undefined,
      chdir,
      directoryBinds: directoryMounts,
      egress: await prepareSandboxEgress(config.dataDir, networkAccess, gateways, sandbox, request.sandboxEgressProxy),
      ptc,
      environmentBinds: runtime
        ? [...environmentPrefixBindArguments(runtime.prefixPath, runtime.writable === true, externalRoots), ...(shellAliases?.bindArgs ?? [])]
        : localPythonPackageBindArguments(localPythonPackages),
      environmentPaths: [
        ...(runtime ? [runtime.prefixPath] : []),
        ...externalRoots,
        ...(shellAliases ? [shellAliases.hostDir] : []),
        ...(runtime ? [] : localPythonPackages ? [localPythonPackages] : []),
        ...(shellPythonPrefix === undefined ? [] : [shellPythonPrefix]),
      ],
      writableEnvironmentPaths: runtime?.writable === true ? [runtime.prefixPath] : [],
      envProfile,
      githubReadToken: request.githubReadToken,
      // AppContainer recovery workloads read the ID from the env block
      // (bash sandboxes keep the stdin export prefix; see
      // buildAppContainerLaunch). Review follow-up on 88ef80d65.
      executionRecoveryId: sandbox === "appcontainer" && request.recoveryMetadataPath
        ? request.executionId
        : undefined,
      hostInterpreterMasks: [],
      hostRuntimeSupport,
      language: "shell",
      pathEnv: sandbox === "appcontainer"
        // AppContainer sees host paths and a Windows PATH: the managed m2-bash
        // prefix (shell + python on PATH), then the host PATH.
        ? [
            ...condaActivationPaths(runtime!.prefixPath),
            ...(appContainerShellPrefix && appContainerShellPrefix !== runtime!.prefixPath ? condaActivationPaths(appContainerShellPrefix) : []),
            process.env.PATH ?? "",
          ].filter(Boolean).join(delimiter)
        : runtime
        ? (sandbox === "seatbelt"
          ? [resolve(runtime.prefixPath, "bin"), ...(shellAliases ? [shellAliases.pathEntry] : []), ...sandboxPathEntries(sandbox)].join(":")
          : `/opt/science-env/bin${shellAliases ? `:${shellAliases.pathEntry}` : ""}:/usr/bin:/bin`)
        // A managed environment owns the interpreter; without one the shell gets
        // the host's, and on macOS that must not be the Xcode shim (#1799). The
        // directory is only prepended when it holds a real binary, so a host
        // without Command Line Tools keeps the previous single-entry PATH.
        // Filter the value, not its string form: `${undefined}` is "undefined",
        // which is truthy and would survive the filter as a relative entry.
        : shellPathEnv(shellPythonDirectoryPath, sandbox),
      pythonPathEnv: !runtime && localPythonPackages
        ? (sandbox === "seatbelt" || sandbox === "appcontainer" ? localPythonPackages : LOCAL_PYTHON_PACKAGES_MOUNT)
        : undefined,
      readOnlyWorkspaceRoot,
      skillRoots,
      workspaceBindArgs: workspaceBinds.args,
      workspaceMount: workspaceBinds.chdir,
      workspaceRoot,
    });
  } catch (error) {
    await shellAliases?.cleanup().catch(() => undefined);
    throw error;
  }
  if (shellAliases) {
    const previousCleanup = launch.cleanup;
    launch.cleanup = async () => {
      await shellAliases.cleanup().catch(() => undefined);
      await previousCleanup?.();
    };
  }
  await assertSandboxWorkspaceLinks(config, launch, workspaceRoot, readOnlyWorkspaceRoot, signal);
  // AppContainer runs the agent's shell code through the environment's
  // python.exe wrapper (m2-bash cannot survive the container; W15): the code
  // rides on stdin — no quoting pitfalls — and the wrapper's sentinel line
  // carries the child's exit code back. Every other sandbox keeps bash.
  const appContainerShell = sandbox === "appcontainer" && runtime;
  const commandArguments = appContainerShell
    ? [
        sandboxCommandPath(launch, "/opt/science-env/bin/python", runtime!.interpreterPath),
        "-I",
        "-S",
        "-c",
        APP_CONTAINER_SHELL_WRAPPER,
      ]
    : [
        sandboxCommandPath(
          launch,
          "/usr/bin/bash",
          appContainerShellPrefix ? environmentShellPath(appContainerShellPrefix) : "/bin/bash",
        ),
        "--noprofile",
        "--norc",
        "-euo",
        "pipefail",
        "-s",
      ];

  const shellSecrets = [
    ...(request.githubReadToken ? [request.githubReadToken] : []),
    ...(request.ptcBridge?.token ? [request.ptcBridge.token] : []),
  ];
  // The AppContainer wrapper reads the raw code from stdin; every other
  // sandbox keeps bash semantics, including the recovery-ID export prefix.
  const stdinCode = appContainerShell
    ? request.code
    : `${request.recoveryMetadataPath ? `export SCIENCEDISCOVERY_EXECUTION_ID='${request.executionId.replaceAll("'", "'\"'\"'")}'\n` : ""}${request.code}`;
  const processResult = await runWithinWorkspaceLimit(config.dataDir, workspaceRoot, workspaceLimit, () => runSandboxed(
    config,
    launch,
    commandArguments,
    stdinCode,
    executionTimeoutMs(request.executionTimeoutMs, config.execTimeoutMs),
    workspaceRoot,
    signal,
    "Shell execution",
    workspaceLimit,
    maxOutputBytes,
    seccompVariantFor(networkAccess, Boolean(npu), Boolean(ptc)),
    onOutput,
    undefined,
    shellSecrets,
  ));
  // The wrapper exits with the child's code (F34), so a truncated sentinel
  // (starved stdout budget) falls back to the process-level code — same value,
  // never a false 0. A missing sentinel with no wrapper exit (interpreter
  // crash / hard kill) still surfaces through the runner's own exit code.
  const appContainerResult = appContainerShell
    ? parseAppContainerShellOutput(processResult.stdout)
    : undefined;
  // Every shim invocation prints the same Xcode cache warnings (#1799). They
  // never change the exit code, so they are removed before the model reads
  // stderr and reported once through the diagnostic instead.
  const strippedStderr = stripShimCacheWarnings(processResult.stderr);
  const diagnostic = shellFailureDiagnostic(
    appContainerResult?.exitCode ?? processResult.exitCode,
    processResult.stderr,
    sandbox,
    {
      command: request.code,
      cwd: launch.hostCwd ?? launch.chdir,
      platform: process.platform,
      networkPolicy: networkAccess.mode,
      ...(launch.writableRoots ? { writableRoots: launch.writableRoots } : {}),
    },
  );

  const after = request.explicitHandoff ? new Map<string, string>() : await workspaceSnapshot(workspaceRoot);
  const shellCreatedFiles = [...after.keys()].filter((path) => !before.has(path)).toSorted();
  const shellModifiedFiles = [...after.entries()]
    .filter(([path, fingerprint]) => before.has(path) && before.get(path) !== fingerprint)
    .map(([path]) => path);
  return {
    ...processResult,
    ...(appContainerResult ? { stdout: appContainerResult.stdout } : {}),
    ...(appContainerResult?.exitCode !== undefined ? { exitCode: appContainerResult.exitCode } : {}),
    ...(diagnostic ? { diagnostic } : {}),
    cgroupMode: RESOURCE_LIMIT_MODE,
    ...(launch.cpuAffinity !== undefined
      ? { assignedCpuCores: launch.assignedCpuCores, cpuAffinity: launch.cpuAffinity }
      : {}),
    createdFiles: shellCreatedFiles,
    environmentRevisionId: runtime?.revision.id ?? (sandbox === "seatbelt"
      ? SYSTEM_SHELL_SEATBELT_ENVIRONMENT_REVISION_ID
      : SYSTEM_SHELL_ENVIRONMENT_REVISION_ID),
    environmentVariables: redactSecretEnvironment(launch.env, shellSecrets),
    executionId: request.executionId,
    finishedAt: new Date().toISOString(),
    kernelId: `ephemeral:${request.executionId}`,
    kernelMode: "ephemeral",
    language: "shell",
    modifiedFiles: shellModifiedFiles.toSorted(),
    networkDeniedHosts: await gateways?.deniedHosts(networkAccess.revision),
    networkAccessRevision: baseNetworkAccess.revision,
    networkPolicy: networkAccess.mode,
    ...(networkPolicyDowngraded ? { networkPolicyDowngraded: true } : {}),
    runnerVersion: RUNNER_VERSION,
    sandbox,
    startedAt,
    stderr: strippedStderr,
    ...(launch.writableRoots ? { writableRoots: launch.writableRoots } : {}),
    workingDirectory: launch.hostCwd ?? launch.chdir,
  };
  } finally {
    if (networkAccess !== baseNetworkAccess) await gateways?.release(networkAccess.revision);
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
  const cpuAffinity = await resolveRunnerCpuAffinity(request, config);
  const workspaceLimit = await workspaceLimitFor(config.dataDir, workspaceRoot, maxWorkspaceBytes);
  const before = request.explicitHandoff ? new Map<string, string>() : await workspaceSnapshot(workspaceRoot);
  const startedAt = new Date().toISOString();
  // Do not inject Runner service credentials into the process environment. Host
  // filesystem/network access is still unrestricted and is disclosed at consent.
  const env = { PATH: "/usr/bin:/bin", HOME: userInfo().homedir, LANG: "C.UTF-8", PYTHONUNBUFFERED: "1" };
  const launch: SandboxLaunch = {
    args: [],
    chdir: cwd,
    commandPrefix: [],
    env,
    executable: "/bin/bash",
    hostCwd: cwd,
    sandbox: "none",
    keepProcessGroupAfterExit: true,
    ...(cpuAffinity !== undefined
      ? { cpuAffinity: cpuAffinity.cpuAffinity, assignedCpuCores: cpuAffinity.assignedCpuCores }
      : {}),
  };
  const result = await runWithinWorkspaceLimit(config.dataDir, workspaceRoot, workspaceLimit, () => runSandboxed(config, launch, [], request.code,
    executionTimeoutMs(request.executionTimeoutMs, config.execTimeoutMs), workspaceRoot, signal,
    "Direct shell execution", workspaceLimit, maxOutputBytes, "baseline", onOutput, async () => {
      signal.throwIfAborted();
      return await spawnSandboxProcess(config, launch, ["--noprofile", "--norc", "-euo", "pipefail", "-s"], "baseline");
    }));
  const diagnostic = shellFailureDiagnostic(result.exitCode, result.stderr, "none");
  const after = request.explicitHandoff ? new Map<string, string>() : await workspaceSnapshot(workspaceRoot);
  // The direct host shell reaches the same shims as `runDirectShell`; this
  // exit builds its own result, so it strips on its own too (#2058).
  return { ...result, ...(diagnostic ? { diagnostic } : {}), stderr: stripShimCacheWarnings(result.stderr),
    cgroupMode: "none",
    ...(launch.cpuAffinity !== undefined
      ? { assignedCpuCores: launch.assignedCpuCores, cpuAffinity: launch.cpuAffinity }
      : {}),
    createdFiles: [...after.keys()].filter(path => !before.has(path)).sort(),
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
/**
 * The prefix a Windows shell starts from: the external environment keeps its
 * own m2-bash when it has one, otherwise the managed base lends its shell while
 * the external paths stay first in PATH. `undefined` means neither has one.
 */
export function externalShellPrefix(
  externalPrefix: string,
  managedPrefix: string | undefined,
  hasExternalShell: boolean,
): string | undefined {
  return hasExternalShell ? externalPrefix : managedPrefix;
}

async function executeEnvironmentShell(
  config: ExecutorConfig,
  request: ShellExecutionRequest,
  signal: AbortSignal | undefined,
  envProfile: SessionEnvProfile | undefined,
  egress: SandboxEgress | undefined,
  ptc: SandboxPtcLaunch | undefined,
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
  // W18, D3 F-D: same queue-drift check as the sandboxed branch. The runtime
  // is resolved under the lease here, so a revision the dispatch did not name
  // means the environment moved while this request waited.
  if (request.environmentRevisionId && resolved.revision.id !== request.environmentRevisionId) {
    throw new Error("Environment revision changed while the shell request was queued; retry the command to run it on the current revision");
  }
  // An external environment is the user's own venv or conda prefix and usually
  // has no m2-bash. The shell still has to start somewhere: borrow the managed
  // environment's m2-bash and put the external environment's paths first, so
  // `python` resolves to the user's interpreter while the session keeps a shell.
  let shellPrefix = resolved.prefixPath;
  if (resolved.environment?.kind === "external") {
    const externalShell = environmentShellPath(resolved.prefixPath);
    const available = await access(externalShell).then(() => true, () => false);
    const managedPrefix = environmentStore?.capability.available
      ? environmentStore.resolveRuntime(undefined, "python").prefixPath
      : undefined;
    const chosen = externalShellPrefix(resolved.prefixPath, managedPrefix, available);
    if (!chosen) {
      throw new Error(
        "Shell execution with an external environment on Windows requires m2-bash. "
        + `This environment does not contain one (expected at ${externalShell}), `
        + "and the managed Python base is not installed; install it in System Settings or use Python execution.",
      );
    }
    shellPrefix = chosen;
  }
  const shellPath = environmentShellPath(shellPrefix);
  try {
    await access(shellPath);
  } catch {
    throw new Error(
      `Shell execution on the direct-execution provider requires m2-bash in the managed environment `
      + `(expected at ${shellPath}). Recreate or update the starter environment to add it.`,
    );
  }
  return await runDirectShell(config, request, signal, envProfile, egress, ptc, onOutput, {
    environmentRevisionId: resolved.revision.id,
    executable: shellPath,
    pathEnv: [
      ...condaActivationPaths(resolved.prefixPath),
      ...(shellPrefix === resolved.prefixPath ? [] : condaActivationPaths(shellPrefix)),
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
  egress: SandboxEgress | undefined,
  ptc: SandboxPtcLaunch | undefined,
  runtime: import("./environment-store.js").EnvironmentRuntime | undefined,
  onOutput: ((stream: "stdout" | "stderr", chunk: Buffer) => void) | undefined,
): Promise<ShellExecutionResult> {
  // W18, D3 F-D: same queue-drift check as the sandboxed branch (see
  // executeShell). POSIX direct runs see the runtime resolved under the lease.
  if (request.environmentRevisionId && runtime && runtime.revision.id !== request.environmentRevisionId) {
    throw new Error("Environment revision changed while the shell request was queued; retry the command to run it on the current revision");
  }
  const executable = "/bin/bash";
  try {
    await access(executable, constants.X_OK);
  } catch {
    throw new Error(
      `Shell execution on the direct-execution provider requires an executable ${executable} on this host`,
    );
  }
  return await runDirectShell(config, request, signal, envProfile, egress, ptc, onOutput, {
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
  egress: SandboxEgress | undefined,
  ptc: SandboxPtcLaunch | undefined,
  onOutput: ((stream: "stdout" | "stderr", chunk: Buffer) => void) | undefined,
  source: DirectShellSource,
): Promise<ShellExecutionResult> {
  if (request.workspaceExternalRoot) await assertExternalWorkspaceGrant(config.dataDir, request.workspaceExternalRoot);
  const maxWorkspaceBytes = effectiveWorkspaceQuota(resolveQuotaBytes(request.maxWorkspaceBytes, config.maxWorkspaceBytes, "maxWorkspaceBytes"), request);
  const maxOutputBytes = resolveQuotaBytes(request.maxOutputBytes, config.maxOutputBytes, "maxOutputBytes");
  const cpuAffinity = await resolveRunnerCpuAffinity(request, config);
  const workspaceRoot = await validatedWorkspace(config.dataDir, request.workspaceRoot, authorizedWorkspaceRoots(config, request));
  const workspaceLimit = await workspaceLimitFor(config.dataDir, workspaceRoot, maxWorkspaceBytes);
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
  const skillRoots = await resolveSandboxSkillRoots(config.dataDir, workspaceRoot, request.skillPackagesRoot);
  const launch = buildDirectLaunch({
    chdir,
    cpuAffinity: cpuAffinity?.cpuAffinity,
    assignedCpuCores: cpuAffinity?.assignedCpuCores,
    egress,
    envProfile,
    githubReadToken: request.githubReadToken,
    executable: source.executable,
    language: "shell",
    pathEnv: source.pathEnv,
    ptc,
    skillRoots,
    workspaceRoot,
  });
  const shellSecrets = [
    ...(request.githubReadToken ? [request.githubReadToken] : []),
    ...(request.ptcBridge?.token ? [request.ptcBridge.token] : []),
  ];
  const processResult = await runWithinWorkspaceLimit(config.dataDir, workspaceRoot, workspaceLimit, () => runSandboxed(
    config,
    launch,
    ["--noprofile", "--norc", "-euo", "pipefail", "-s"],
    request.code,
    executionTimeoutMs(request.executionTimeoutMs, config.execTimeoutMs),
    workspaceRoot,
    signal,
    "Shell execution",
    workspaceLimit,
    maxOutputBytes,
    "baseline",
    onOutput,
    undefined,
    shellSecrets,
  ));
  const diagnostic = shellFailureDiagnostic(processResult.exitCode, processResult.stderr, "none", {
    ...directShellFailureContext(request.code, chdir, process.platform, source.pathEnv),
    networkPolicy: networkAccess.mode,
  });

  const after = await workspaceSnapshot(workspaceRoot);
  const createdFiles = [...after.keys()].filter((path) => !before.has(path)).toSorted();
  const modifiedFiles = [...after.entries()]
    .filter(([path, fingerprint]) => before.has(path) && before.get(path) !== fingerprint)
    .map(([path]) => path)
    .toSorted();
  return {
    ...processResult,
    ...(diagnostic ? { diagnostic } : {}),
    // The direct host shell hits the same shims; it was the third path left
    // unstripped (#2058).
    stderr: stripShimCacheWarnings(processResult.stderr),
    cgroupMode: RESOURCE_LIMIT_MODE,
    ...(launch.cpuAffinity !== undefined
      ? { assignedCpuCores: launch.assignedCpuCores, cpuAffinity: launch.cpuAffinity }
      : {}),
    createdFiles,
    environmentRevisionId: source.environmentRevisionId,
    environmentVariables: redactSecretEnvironment(launch.env, shellSecrets),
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
    workingDirectory: launch.hostCwd ?? launch.chdir,
  };
}
