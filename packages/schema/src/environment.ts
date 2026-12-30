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

import type { ShellRecoveryOptions } from "./recovery.js";
import { externalUrl, externalUrlList } from "@sciencediscovery/external-urls";

import type { ScientificArtifactKind } from "./artifact-provenance.js";
import type { NpuBrokerCapability } from "./npu-job.js";
import type { PermissionDirectoryMount, PermissionEpoch } from "./permission.js";
import type { ResolvedProxy } from "./proxy.js";
import type { SandboxNetworkMode } from "./sandbox-network.js";
import type { CasObjectRef } from "./provenance.js";

export type ScientificLanguage = "python" | "r";

export const DEFAULT_ENVIRONMENT_REVISION_ID = "system-python3-bwrap-v1";

export type ExecutionLanguage = ScientificLanguage | "shell";

export type EnvironmentKind = "starter" | "task" | "external";

export type ExternalEnvironmentPlatform = "linux" | "macos" | "windows";

/** What kind of Python installation the interpreter belongs to. */
export type ExternalEnvironmentFlavor = "conda" | "standalone" | "venv";

export interface ExternalEnvironmentPackage {
  name: string;
  version: string;
}

/** Saved facts about an environment that already exists on the host. */
export interface ExternalEnvironmentValidation {
  checkedAt: string;
  packages: ExternalEnvironmentPackage[];
  status: "valid" | "warning";
  warning?: string;
}

/** One authorized write, with the package inventory before and after it. */
export interface ExternalEnvironmentInstallAudit {
  at: string;
  before: ExternalEnvironmentPackage[];
  after: ExternalEnvironmentPackage[];
  packages: string[];
  /** Set when pip wrote but the post-install inventory could not be read. */
  error?: string;
}

export interface ExternalEnvironmentDetails {
  architecture: string;
  /** Absolute path the user supplied, kept for display and support. */
  inputPath: string;
  /** The path that is executed; a venv's bin/python symlink is kept unresolved on purpose. */
  interpreterPath: string;
  /** Environment root; the directory that holds `bin/` or `python.exe`. */
  prefixPath: string;
  /** Optional for records saved before flavors were recorded. */
  flavor?: ExternalEnvironmentFlavor;
  platform: ExternalEnvironmentPlatform;
  provenanceId: string;
  pythonVersion: string;
  validation: ExternalEnvironmentValidation;
  /** Default off; authorized writes are recorded in installAudit. */
  installAuthorized: boolean;
  installAudit?: ExternalEnvironmentInstallAudit[];
}

/** What the Runner can tell a caller before it creates an external environment. */
export interface ExternalEnvironmentCapability {
  /** Whether this Runner implements external environments at all. */
  supported: boolean;
  /** False on platforms without a sandbox that can enforce read-only mounts. */
  readOnlyEnforced: boolean;
  reason?: string;
}


export type KernelMode = "ephemeral" | "persistent";

export interface Environment {
  createdAt: string;
  currentRevisionId: string;
  id: string;
  kind: EnvironmentKind;
  language: ScientificLanguage;
  name: string;
  /** Present only when kind is `external`; managed environments omit it. */
  external?: ExternalEnvironmentDetails;
  updatedAt: string;
  /** Stable prefix identity; historical revisions describe state, not runnable copies. */
  runtimeRevisionId?: string;
  status?: "ready" | "updating" | "failed";
  error?: string;
}

export interface EnvironmentRevision {
  channels: string[];
  createdAt: string;
  environmentId: string;
  id: string;
  language: ExecutionLanguage;
  languageVersion: string;
  /** Local wheel inputs retained by content hash for revision-level audit. */
  localWheels?: EnvironmentLocalWheel[];
  packages: string[];
  packageSpecHash: string;
  platform: string;
  provisioner: string;
  runnerVersion: string;
  snapshot: CasObjectRef;
}

export interface EnvironmentLocalWheel {
  content: CasObjectRef;
  distribution?: string;
  filename: string;
  manager: "pip";
  sourcePath: string;
  version?: string;
}

export interface KernelSession {
  /** Stable Agent identity within the owning Session (`main` or `subagent:<id>`). */
  agentId: string;
  createdAt: string;
  environmentRevisionId: string;
  /** Omitted while the kernel idle timeout is unlimited. */
  expiresAt?: string;
  id: string;
  kernelMode: "persistent";
  /** `shell` sessions are persistent shell workers; python/r are language kernels. */
  language: ExecutionLanguage;
  lastUsedAt: string;
  memoryLostReason?: string;
  permissionEpochId: string;
  sessionId: string;
  status: "running" | "stopped";
}

export interface ScientificExecutionRequest {
  /** Trusted Specialist binding: declare_artifact is the only file tracking boundary. */
  explicitHandoff?: boolean;
  /** Stable Agent identity within the Session; assigned by the trusted API binding. */
  agentId: string;
  code: string;
  environmentRevisionId?: string;
  /** Per-run product timeout snapshot; 0 disables the timeout. */
  executionTimeoutMs?: number;
  executionId: string;
  /** Product idle timeout for a persistent kernel; 0 disables it. */
  kernelIdleTimeoutMs?: number;
  kernelMode?: KernelMode;
  language?: ScientificLanguage;
  /** Per-run retained stdout+stderr budget; 0 disables truncation. */
  maxOutputBytes?: number;
  /** Per-run workspace total quota; 0 disables the quota. */
  maxWorkspaceBytes?: number;
  /**
   * Per-run CPU affinity by count: bind to the first N cores the Runner may
   * use. 0 means unrestricted; mutually exclusive with `cpuCoreIds`.
   * When both CPU fields are absent the Runner's configured default applies.
   */
  maxCpuCores?: number;
  /**
   * Per-run CPU affinity by exact core IDs. Empty means unrestricted;
   * mutually exclusive with a positive `maxCpuCores`. The Runner validates
   * every ID against the cores it may actually use.
   */
  cpuCoreIds?: number[];
  /**
   * Host directories to bind read-only into this execution's sandbox, beyond
   * the epoch's own snapshot. Carried per request (not inside the epoch) so
   * a one-use directory authorization is dispatched exactly once, mirroring
   * how the network token flows: the API resolves consent to concrete mounts
   * and the Runner re-validates each path before binding. Read-only only.
   */
  directoryMounts?: PermissionDirectoryMount[];
  /**
   * Host indices of the NPU cards this execution may use, as ticked by an
   * operator against the Runner's probe. The Runner re-validates them against
   * a current inventory before launching: on a shared machine a card can be
   * claimed by someone else between the tick and the run, and failing then
   * with a named card beats failing deep inside the framework.
   */
  npuDevices?: number[];
  permissionEpoch: PermissionEpoch;
  /** Optional parent workspace mounted read-only for isolated subagents. */
  readOnlyWorkspaceRoot?: string;
  /** Trusted host directory containing this Agent run's frozen Skill packages. */
  skillPackagesRoot?: string;
  /**
   * Outbound route the egress gateway uses for targets the allowlist accepts,
   * resolved by the API from the policy this epoch snapshotted. It travels with
   * the execution rather than inside the epoch so a proxy credential is never
   * persisted, and it never enters the sandbox: only the runner dials with it.
   */
  sandboxEgressProxy?: ResolvedProxy;
  /** Logical persistent workspace resolved below the runner's own data root. */
  runnerWorkspaceKey?: string;
  /**
   * An external Project root the control API has already validated (realpath,
   * not a sensitive root, outside the data dir). The Runner accepts it as one
   * more authorized workspace root and skips the data-dir workspace quota for
   * it: the directory holds the user's existing repository or dataset, not a
   * workspace the application allocated. Only the authenticated control plane
   * sets it, and only the local Runner can honour it — a remote Runner has no
   * such host path.
   */
  workspaceExternalRoot?: string;
  workspaceRoot: string;
}

/** One artifact a scientific execution produced, surfaced back to the LLM. */
export interface ProducedArtifactInfo {
  /** The logical ScientificArtifact id (the graph's Artifact node key). */
  artifactId: string;
  kind: ScientificArtifactKind;
  path: string;
  version: number;
  /** Artifact versions this Code run read as inputs, carried to memory graph
   * `input` edges as composite artifact/version keys. */
  inputArtifactVersions?: Array<{ artifactId: string; version: number }>;
}

// [windows-desktop] "none" is the Windows direct-execution mode — no
// namespace isolation, the interpreter runs as a plain child process with the
// conda activation paths on PATH . Additive: existing providers keep
// their semantics, and F6 compensates the weaker isolation with stricter
// permission enforcement.
//
// "appcontainer" is the Windows native sandbox (issue #1690): the process runs
// inside a per-user AppContainer profile with zero network capabilities by
// default, explicit ACL grants on the workspace/environment roots and a
// kill-on-close Job Object. Additive; Linux and macOS keep their semantics.
// Layer 1 (#2884) shipped the launcher inert (the value was rejected before
// Runner startup); layer 2 (#2885) wires the execution semantics, so the
// enum now carries it.
export type SandboxKind = "bubblewrap" | "seatbelt" | "appcontainer" | "none";

export const SYSTEM_PYTHON_ENVIRONMENT_REVISION_ID = "system-python3-bwrap-v1";
export const SYSTEM_PYTHON_SEATBELT_ENVIRONMENT_REVISION_ID = "system-python3-seatbelt-v1";

export interface SandboxNetworkPermissionResult {
  /** Observed targets this consent path cannot authorize; they stay blocked. */
  blockedHosts?: Array<{ host: string; reason: string }>;
  state: "allowed" | "blocked";
  authorizationId?: string;
  hosts: string[];
  instruction: string;
}

/**
 * D1 result shape for the in-conversation host-directory authorization, the
 * read-only-mount sibling of {@link SandboxNetworkPermissionResult}.
 */
export interface DirectoryAccessPermissionResult {
  /** Canonicalized paths this consent path cannot authorize; they stay unmounted. */
  blockedPaths?: Array<{ path: string; reason: string }>;
  state: "allowed" | "blocked";
  authorizationId?: string;
  paths: string[];
  instruction: string;
}

export interface ScientificExecutionResult {
  /** Policy denials observed by this execution's gateway; never inferred from stderr. */
  networkDeniedHosts?: string[];
  networkPermission?: SandboxNetworkPermissionResult;

  /** Immutable Workspace tree captured after execution and rooted before returning. */
  workspaceSnapshot?: { pool: "agent-state"; digest: `sha256:${string}`; size: number; mediaType: string };
  /** Always `none`: sandbox isolation does not apply CPU or memory quotas. */
  cgroupMode: "none" | "direct-v2";
  /** Effective CPU cores bound for this execution; omitted when unrestricted or non-Linux. */
  assignedCpuCores?: number;
  /** Effective CPU affinity list (for example `0-1,4`); omitted when unrestricted or non-Linux. */
  cpuAffinity?: string;
  createdFiles: string[];
  environmentRevisionId: string;
  /**
   * Effective process environment of this execution. Ephemeral runs report the
   * exact variables injected after `--clearenv`; persistent kernels and shell
   * sessions report the environment observed inside the sandbox after the
   * evaluation finished.
   */
  environmentVariables: Record<string, string>;
  executionId: string;
  exitCode: number;
  finishedAt: string;
  kernelId: string;
  kernelMode: KernelMode;
  language: ScientificLanguage;
  memoryStateLost?: string;
  modifiedFiles: string[];
  /** Effective network mode; host means unrestricted direct execution. */
  networkPolicy: SandboxNetworkMode | "host";
  /**
   * The runner downgraded this execution's sandbox network policy to `none`
   * before launch: the epoch snapshotted a non-none policy that the sandbox
   * kind cannot enforce (the AppContainer has no egress broker yet), so the
   * run stayed offline instead of failing closed. `networkAccessRevision`
   * still names the original policy snapshot that was downgraded.
   */
  networkPolicyDowngraded?: boolean;
  /** Revision of the sandbox network policy snapshot this execution ran under. */
  networkAccessRevision?: string;
  /**
   * Artifacts the provenance recorder registered for this execution. Lets
   * the LLM pass an `artifact_id` to `declare_claim` (the report Artifact that
   * presents the Claim) without a separate lookup. Absent on runner results
   * that predate the backflow and on failures that wrote no artifacts.
   */
  producedArtifacts?: ProducedArtifactInfo[];
  runnerVersion: string;
  sandbox: SandboxKind | "none";
  directAuthorization?: DirectExecutionAuthorization;
  startedAt: string;
  stderr: string;
  stdout: string;
  /**
   * Working directory of this execution as the sandbox sees it: `/workspace`
   * or `/workspace/subdir` where the sandbox mounts the workspace there, and
   * the workspace's host path under Seatbelt, which mounts nothing (#2071).
   * Ephemeral runs report the launch directory; persistent shell sessions
   * report the directory in effect after the evaluation.
   */
  workingDirectory: string;
}

export const SYSTEM_SHELL_ENVIRONMENT_REVISION_ID = "system-shell-bwrap-v1";
export const SYSTEM_SHELL_SEATBELT_ENVIRONMENT_REVISION_ID = "system-shell-seatbelt-v1";

/** Explicit direct-path consent, carried only by the authenticated control plane. */
export interface DirectExecutionAuthorization {
  /** Logical remote workspace selected at consent; absent for local execution. */
  runnerWorkspaceKey?: string;
  authorizationId: string;
  target: string;
  account: string;
  runId: string;
  agentId: string;
  workspaceRoot: string;
  /** Workspace-relative directory; the workspace root is ".", never "". */
  cwd: string;
}

export interface DirectExecutionCapability {
  /** Target-validated scope, present when a workspace probe was requested. */
  workspaceRoot?: string;
  /** Workspace-relative directory; the workspace root is ".", never "". */
  cwd?: string;
  available: boolean;
  target: string;
  account: string;
}

export interface ShellExecutionRequest extends ShellRecoveryOptions {
  explicitHandoff?: boolean;
  directAuthorization?: DirectExecutionAuthorization;
  /** Stable Agent identity within the Session; assigned by the trusted API binding. */
  agentId: string;
  code: string;
  /** Managed environment on this Runner; resolved to the latest revision under a read lease. */
  environmentId?: string;
  /**
   * The environment revision the API resolved when it dispatched this shell
   * request (W18, D3 F-D). The Runner re-resolves the environment under the
   * read lease and rejects the execution when the revision moved — a queued
   * request must not silently run on an older or newer prefix than the one
   * the dispatch intended. Absent (legacy dispatch, or the API catalog has
   * not synced the environment yet) keeps the existing lease-only behavior.
   * This is a dispatch-time intent, unlike the permission epoch, which
   * freezes the audit revision; recovery compares against the epoch instead.
   */
  environmentRevisionId?: string;
  /** Relative directory inside the writable workspace. */
  cwd?: string;
  /** Per-run product timeout snapshot; 0 disables the timeout. */
  executionTimeoutMs?: number;
  executionId: string;
  /** Product idle timeout for a persistent shell session; 0 disables it. */
  kernelIdleTimeoutMs?: number;
  /** `persistent` reuses one shell session per Session-Agent (cwd/exports survive). */
  kernelMode?: KernelMode;
  /** Per-run retained stdout+stderr budget; 0 disables truncation. */
  maxOutputBytes?: number;
  /** Per-run workspace total quota; 0 disables the quota. */
  maxWorkspaceBytes?: number;
  /**
   * Per-run CPU affinity by count: bind to the first N cores the Runner may
   * use. 0 means unrestricted; mutually exclusive with `cpuCoreIds`.
   * When both CPU fields are absent the Runner's configured default applies.
   */
  maxCpuCores?: number;
  /**
   * Per-run CPU affinity by exact core IDs. Empty means unrestricted;
   * mutually exclusive with a positive `maxCpuCores`. The Runner validates
   * every ID against the cores it may actually use.
   */
  cpuCoreIds?: number[];
  /**
   * Host directories to bind read-only into this execution's sandbox, beyond
   * the epoch's own snapshot. Carried per request (not inside the epoch) so
   * a one-use directory authorization is dispatched exactly once, mirroring
   * how the network token flows: the API resolves consent to concrete mounts
   * and the Runner re-validates each path before binding. Read-only only.
   */
  directoryMounts?: PermissionDirectoryMount[];
  /**
   * Host indices of the NPU cards this execution may use, as ticked by an
   * operator against the Runner's probe. The Runner re-validates them against
   * a current inventory before launching: on a shared machine a card can be
   * claimed by someone else between the tick and the run, and failing then
   * with a named card beats failing deep inside the framework.
   */
  npuDevices?: number[];
  permissionEpoch: PermissionEpoch;
  /** Optional parent workspace mounted read-only for isolated subagents. */
  readOnlyWorkspaceRoot?: string;
  /** Trusted host directory containing this Agent run's frozen Skill packages. */
  skillPackagesRoot?: string;
  /**
   * Outbound route the egress gateway uses for targets the allowlist accepts,
   * resolved by the API from the policy this epoch snapshotted. It travels with
   * the execution rather than inside the epoch so a proxy credential is never
   * persisted, and it never enters the sandbox: only the runner dials with it.
   */
  sandboxEgressProxy?: ResolvedProxy;
  /**
   * Read-only GitHub token the Runner exports as GH_TOKEN to this execution's
   * sandboxed shell. One-execution secret: it travels with the execution rather
   * than inside the epoch, is never persisted or returned in any result, and is
   * absent for host/direct execution and for Python/R runs.
   */
  githubReadToken?: string;
  /**
   * Ephemeral per-execution connection to the API-hosted PTC bridge. Travels
   * with the execution (never persisted inside the permission epoch or returned
   * in execution results); the Runner redacts `token` from logs and env output.
   */
  ptcBridge?: SandboxPtcBridge;
  /** Logical persistent workspace resolved below the runner's own data root. */
  runnerWorkspaceKey?: string;
  /** See ScientificExecutionRequest.workspaceExternalRoot. */
  workspaceExternalRoot?: string;
  workspaceRoot: string;
}

export interface PtcBridgeLimits {
  /** Hard TTL for the per-execution bridge and bearer token. */
  executionTtlMs: number;
  /** Maximum number of sub-calls accepted in a single `/v1/batch` request. */
  maxBatchSize: number;
  /** Shared execution budget. Each native search query costs one unit, as does any other tool call. */
  maxCalls: number;
  /** Maximum concurrent in-flight broker invocations for this bridge. */
  maxConcurrency: number;
  /** Prefix of registered records eligible for graph mirroring per invocation. */
  maxGraphRecordsPerCall: number;
  /** Shared across live and cached invocations within this execution. */
  maxGraphRecords: number;
  /** Maximum JSON request body bytes accepted per HTTP request. */
  maxRequestBodyBytes: number;
  /** Maximum cumulative serialized response bytes returned during this execution. */
  maxTotalResponseBytes: number;
  /** Timeout applied to each nested broker invocation. */
  perCallTimeoutMs: number;
}

export const DEFAULT_PTC_LIMITS: Readonly<PtcBridgeLimits> = {
  executionTtlMs: 10 * 60_000,
  maxBatchSize: 20,
  maxCalls: 100,
  maxConcurrency: 4,
  maxGraphRecordsPerCall: 20,
  maxGraphRecords: 200,
  maxRequestBodyBytes: 256 * 1024,
  maxTotalResponseBytes: 10 * 1024 * 1024,
  perCallTimeoutMs: 60_000,
};

/** Per-execution connection descriptor for the governed PTC HTTP/JSON bridge. */
export type SandboxPtcBridge =
  | { kind: "unix"; socketPath: string; token: string }
  | { kind: "tcp"; port: number; token: string };

/** Actionable interpretation of a Shell failure; stderr remains the source evidence. */
export interface ShellExecutionDiagnostic {
  code: "COMMAND_NOT_FOUND" | "SHELL_UNBOUND_VARIABLE" | "WINDOWS_STORE_PYTHON_ALIAS"
    | "SANDBOX_WRITE_DENIED" | "SANDBOX_PATH_DENIED" | "SANDBOX_XCRUN_CACHE_DENIED" | "CURL_WRITE_FAILED"
    | "SANDBOX_NETWORK_DISABLED" | "SANDBOX_LOOPBACK_REFUSED";
  /** The missing command for `COMMAND_NOT_FOUND`, or the unset variable for `SHELL_UNBOUND_VARIABLE`. */
  command?: string;
  /** The path a sandbox refused to access, for the `SANDBOX_*` codes. */
  path?: string;
  instruction: string;
}

export interface ShellExecutionResult extends Omit<ScientificExecutionResult, "environmentRevisionId" | "language"> {
  /** Rooted publication receipt; separate from the content tree. */
  workspaceVersion?: ScientificExecutionResult["workspaceSnapshot"];
  /** Actionable interpretation of a Shell failure; stderr remains the source evidence. */
  diagnostic?: ShellExecutionDiagnostic;
  /**
   * Paths the sandbox allows writing that remain valid for the next execution:
   * the workspace as the command sees it, plus Bubblewrap's stable /tmp.
   * Seatbelt's private temp directory is per-execution and removed when the
   * execution returns, so it is not reported here (#2406 review F4).
   */
  writableRoots?: string[];
  environmentRevisionId: string;
  language: "shell";
}

/** Compatibility aliases for callers that only support the original Python tool. */

export type PythonExecutionRequest = ScientificExecutionRequest;

export type PythonExecutionResult = ScientificExecutionResult;

export interface CreateEnvironmentRequest {
  baseEnvironmentId?: string;
  /** Defaults to a managed task environment. `external` reuses an existing interpreter. */
  kind?: "external" | "task";
  /** External only: absolute path to an existing Python interpreter or environment root. */
  interpreterPath?: string;
  language: ScientificLanguage;
  name: string;
}

export interface ValidateExternalEnvironmentRequest {
  /** Absolute path to a Python interpreter, or to the environment root that contains it. */
  interpreterPath: string;
}

/** The full outcome of a save-time probe; `invalid` never creates a record. */
export interface ExternalEnvironmentValidationResult {
  architecture?: string;
  checkedAt: string;
  error?: string;
  flavor?: ExternalEnvironmentFlavor;
  inputPath: string;
  interpreterPath?: string;
  packages?: ExternalEnvironmentPackage[];
  platform: ExternalEnvironmentPlatform;
  prefixPath?: string;
  pythonVersion?: string;
  status: "invalid" | "valid" | "warning";
  warning?: string;
}

export interface InstallEnvironmentRequest {
  channels?: string[];
  /** HTTPS pip package index for this installation. Valid only with manager=pip. */
  indexUrl?: string;
  manager?: EnvironmentPackageManager;
  packages: string[];
}

export interface UninstallEnvironmentRequest {
  packages: string[];
}

export type EnvironmentPackageManager = "bioconductor" | "conda" | "cran" | "pip";

export const ENVIRONMENT_PACKAGE_SOURCE_PRESETS = [
  {
    condaChannels: ["conda-forge"],
    id: "upstream",
    label: "Official upstream",
    pipIndexUrl: externalUrl("package_indexes.pypi_simple"),
  },
  {
    condaChannels: [...externalUrlList("package_source_presets.tsinghua.conda_channels")],
    id: "tsinghua",
    label: "Tsinghua TUNA",
    pipIndexUrl: externalUrl("package_source_presets.tsinghua.pip_index"),
  },
  {
    condaChannels: [...externalUrlList("package_source_presets.ustc.conda_channels")],
    id: "ustc",
    label: "USTC",
    pipIndexUrl: externalUrl("package_source_presets.ustc.pip_index"),
  },
  {
    condaChannels: [...externalUrlList("package_source_presets.huawei.conda_channels")],
    id: "huawei",
    label: "Huawei Cloud",
    pipIndexUrl: externalUrl("package_source_presets.huawei.pip_index"),
  },
] as const;

export type EnvironmentPackageSourceId = typeof ENVIRONMENT_PACKAGE_SOURCE_PRESETS[number]["id"];

export type EnvironmentPipSourceId = EnvironmentPackageSourceId;

export type EnvironmentCondaSourceId = Exclude<EnvironmentPackageSourceId, "huawei">;

type EnvironmentPackageSourcePresetEntry = typeof ENVIRONMENT_PACKAGE_SOURCE_PRESETS[number];

export const ENVIRONMENT_PIP_SOURCE_PRESETS = ENVIRONMENT_PACKAGE_SOURCE_PRESETS;

export const ENVIRONMENT_CONDA_SOURCE_PRESETS = ENVIRONMENT_PACKAGE_SOURCE_PRESETS.filter(
  (preset): preset is Exclude<EnvironmentPackageSourcePresetEntry, { id: "huawei" }> => preset.id !== "huawei",
);

export interface EnvironmentPackageSourcePreset {
  condaChannels: readonly string[];
  id: EnvironmentPackageSourceId;
  label: string;
  pipIndexUrl: string;
}

export interface EnvironmentSourceSettings {
  condaSource: EnvironmentCondaSourceId;
  pipSource: EnvironmentPipSourceId;
}

export type UpdateEnvironmentSourceSettingsRequest = Partial<EnvironmentSourceSettings>;

export const DEFAULT_ENVIRONMENT_SOURCE_SETTINGS: EnvironmentSourceSettings = {
  condaSource: "upstream",
  pipSource: "upstream",
};

export function environmentPackageSourcePreset(id: EnvironmentPackageSourceId): EnvironmentPackageSourcePreset {
  return ENVIRONMENT_PACKAGE_SOURCE_PRESETS.find((preset) => preset.id === id)!;
}

/**
 * Normalize a pip index passed as one argv value. Credentials and URL suffixes
 * are rejected so error output and revision metadata do not retain secrets.
 */
export function normalizePipIndexUrl(value: string): string {
  const raw = value.trim();
  if (!raw) throw new Error("pip indexUrl cannot be empty");
  if (raw.length > 2_048) throw new Error("pip indexUrl is too long");
  if (/\s|[\u0000-\u001f\u007f]/u.test(raw)) {
    throw new Error("pip indexUrl cannot contain whitespace or control characters");
  }
  type ParsedUrl = {
    hash: string;
    hostname: string;
    password: string;
    protocol: string;
    search: string;
    toString(): string;
    username: string;
  };
  const UrlConstructor = (globalThis as unknown as {
    URL: new (input: string) => ParsedUrl;
  }).URL;
  let parsed: ParsedUrl;
  try {
    parsed = new UrlConstructor(raw);
  } catch {
    throw new Error("pip indexUrl must be a valid HTTPS URL");
  }
  if (parsed.protocol !== "https:" || !parsed.hostname) {
    throw new Error("pip indexUrl must use HTTPS");
  }
  if (parsed.username || parsed.password) {
    throw new Error("pip indexUrl cannot contain credentials");
  }
  if (parsed.search || parsed.hash) {
    throw new Error("pip indexUrl cannot contain a query or fragment");
  }
  return parsed.toString().replace(/\/$/u, "");
}

export interface EnvironmentInstallStatus {
  environment: Environment;
  revision: EnvironmentRevision;
  status: "succeeded";
}

export type ScientificEnvironmentSetupState = "disabled" | "failed" | "installing" | "not-configured" | "ready";

export type ScientificEnvironmentSetupPhase =
  | "checking"
  | "complete"
  | "creating-python-base"
  | "disabled"
  | "downloading-provisioner"
  | "failed"
  | "pending"
  | "verifying-python-base";

export interface ScientificEnvironmentSetupComponentStatus {
  /** Recovery guidance for the current state; failures keep the original error separately. */
  action: string | null;
  completedAt: string | null;
  error: string | null;
  message: string;
  phase: ScientificEnvironmentSetupPhase;
  /**
   * Present while a failed attempt is waiting to retry or the next attempt is
   * running; null once setup is ready, terminal or unrelated to a retry.
   */
  retry?: {
    /** 1-based number of the attempt that failed. */
    attempt: number;
    /** Total attempts the bootstrap makes before giving up. */
    maxAttempts: number;
    /** Redacted, length-bounded diagnostic from the failed attempt. */
    lastError: string | null;
  } | null;
  startedAt: string | null;
  state: ScientificEnvironmentSetupState;
  updatedAt: string;
}

export interface ScientificEnvironmentSetup {
  allowedChannels: string[];
  completedAt: string | null;
  components: {
    /** Conda-compatible Python base and the named environments derived from it. */
    conda: ScientificEnvironmentSetupComponentStatus;
    /** Standalone managed or configured micromamba executable. */
    micromamba: ScientificEnvironmentSetupComponentStatus;
  };
  error: string | null;
  /** External-environment support is a Runner capability, reported alongside setup. */
  external?: ExternalEnvironmentCapability;
  /** Compatibility alias for clients that predate the structured progress fields. */
  lastError?: string;
  managedProvisioner: boolean;
  message: string;
  networkPolicy: "allowed-channels" | "offline-cache";
  phase: ScientificEnvironmentSetupPhase;
  provisioner: string | null;
  provisionerVersion: string | null;
  startedAt: string | null;
  starterPackages: Record<ScientificLanguage, string[]>;
  state: ScientificEnvironmentSetupState;
  updatedAt: string;
}

export interface SetupScientificEnvironmentsRequest {
  confirmed: boolean;
  networkProxy?: ResolvedProxy;
}

export interface ScientificEnvsCapability {
  available: boolean;
  enabled: boolean;
  /** Present on Runners that know about external environments. */
  external?: ExternalEnvironmentCapability;
  languages: ScientificLanguage[];
  provisioner: string | null;
  startersReady: boolean;
  unavailableReason?: string;
}

/**
 * Runner-side readiness of sandbox network access. `domain-allowlist` and
 * `open` need an egress bridge interpreter on the host; when it is missing the
 * runner reports why here and fails such executions instead of running them
 * unfiltered.
 */
export type SandboxNetworkEnforcement = "namespace" | "seatbelt" | "appcontainer" | "proxy";

export interface SandboxNetworkCapability {
  available: boolean;
  modes: SandboxNetworkMode[];
  /**
   * Whether this host can actually stop traffic outside `modes`. A network
   * namespace or a deny-by-default profile can; proxy environment variables
   * cannot, and a client that ignores them reaches the host network (#2056).
   * Additive: absent means an older Runner that cannot say.
   */
  enforced?: boolean;
  enforcement?: SandboxNetworkEnforcement;
  unavailableReason?: string;
}

/** Reported by the Runner process, never inferred from its installation shell. */
export interface RunnerExecutionCapability {
  instanceId: string;
  checkedAt: string;
  sandbox: SandboxKind;
  dependencyAvailable: boolean;
  sandboxUsable: boolean;
  /**
   * The Python channel. Kept for existing consumers; `readyFor` is what a caller
   * that needs a specific route should read, so a Runner whose managed Shell is
   * dead is not advertised as a general green light (#1108).
   */
  ready: boolean;
  reason: "ready" | "dependency-unavailable" | "incompatible" | "sandbox-unusable" | "shell-unavailable";
  /** Route-scoped verdicts, both derived from the same probe as `ready`/`reason`. */
  readyFor?: {
    /** Sandbox and dependency usable; the managed Shell plays no part. */
    python: boolean;
    /** `python` and the managed Shell usable. An absent `shell` field stays unknown, not false. */
    shell: boolean;
  };
  /**
   * Whether outbound network for this Runner is confined by the host rather
   * than by proxy environment variables. Additive, and never inferable from
   * `ready`: `ready` is the execution channel, not evidence of isolation.
   */
  networkIsolation?: "enforced" | "proxy-only";
  /**
   * Set when this Runner wanted a sandboxed provider but its probe failed at
   * startup, so the server fell back to direct execution: which provider was
   * attempted and why it was refused (issue #1690 review item 8). The active
   * `sandbox` field stays the provider actually in effect; absent means no
   * fallback happened.
   */
  fallbackFrom?: {
    provider: SandboxKind;
    reason: string;
  };
  detail?: string;
  platform?: "linux" | "macos" | "windows";
  shell?: {
    available: boolean;
    /**
     * The shell the Runner actually launches for run_shell. "bash" on
     * POSIX/darwin sandboxes and on Windows direct execution (managed
     * m2-bash); "cmd" on the Windows AppContainer sandbox, whose F-B wrapper
     * runs the code through cmd.exe semantics (W19: the report must match
     * what a command actually executes, or the model writes bash syntax and
     * every call fails).
     */
    name: "bash" | "cmd";
    /**
     * Utilities the Runner verified runnable in this shell. Posix probes the
     * managed prefix executables; AppContainer lists the Windows-native
     * equivalents it actually runs (W19: a file-exists check on m2-*.exe
     * claimed cat/grep/head/sed/tail/wc while each crashes inside the
     * container — never list a utility the sandbox cannot execute).
     */
    utilities: string[];
    unavailableReason?: string;
  };
}

export interface ExecutionBlock {
  /** Absent for existing Runner blocks. */
  kind?: "mcp";
  id: string;
  sessionId: string;
  executionId: string;
  runnerId: string;
  reason: string;
  createdAt: string;
  alternatives: Array<{ runnerId: string; label: string }>;
  operationId?: string;
  agentId?: string;
  toolCallId?: string;
  summary?: string;
  suggestions?: string[];
}

export interface RunnerCheckResult {
  runnerId: string;
  checkedAt: string;
  connected: boolean;
  /** The route this result was asked about: Shell callers get the Shell verdict. */
  ready: boolean;
  /** Route-scoped verdicts, mirrored from the capability so one object cannot disagree with itself. */
  readyFor?: { python: boolean; shell: boolean };
  reason: string;
  capability?: RunnerExecutionCapability;
  suggestions: string[];
}

export interface RunnerBlockedResult {
  code: "RUNNER_UNAVAILABLE";
  dispatched: false;
  operationId: string;
  runner: RunnerCheckResult;
  instruction: string;
  /** User decision collected by the framework before returning this failed call. */
  recovery?: RunnerRecoveryResult;
}

export type ExecutionBlockDecision = { action: "retry" | "cancel" } | { action: "switch"; runnerId: string };

export interface RunnerRecoveryResult {
  action: ExecutionBlockDecision["action"];
  operationId: string;
  dispatched: false;
  runner?: RunnerCheckResult;
  instruction: string;
}

export interface RunnerHealth {
  runnerInstanceId?: string;
  runnerBootId?: string;
  capabilities?: { executionRecoveryVersion?: number };
  /** Absent on older Runners: unknown, not proof that execution is ready. */
  execution?: RunnerExecutionCapability;
  /** Always false: the runner no longer manages a cgroup v2 subtree. */
  cgroupDelegated: false;
  cgroupMode: "none";
  /** Empty: no cgroup root is used. */
  cgroupRoot: string;
  executionAuth: "bearer+hmac-sha256";
  executionUser: string;
  /** Wall-clock limit applied to every execution. */
  executionTimeoutMs: number;
  /**
   * Per-file execution quota. Always `0` because there is no per-file limit.
   * Upload limits live on API `/health.workspace.maxFileBytes`.
   */
  maxFileBytes: number;
  /** Retained stdout+stderr budget for executions; `0` disables truncation. */
  maxOutputBytes: number;
  /** Workspace total quota; `0` means unlimited. */
  maxWorkspaceBytes: number;
  /** Runner default CPU core count; 0 disables a count limit. */
  maxCpuCores: number;
  /** Runner default CPU core ID list; empty disables a list limit. */
  cpuCoreIds: number[];
  /** CPU cores currently available to this Runner (affinity and cgroup quota aware). */
  availableCpuCores: number;
  /** CPU core IDs this Runner may bind processes to, sorted. */
  allowedCpuIds: number[];
  /**
   * Default sandbox network mode: an execution only leaves this mode when its
   * Permission Epoch carries a `domain-allowlist` or `open` policy snapshot.
   */
  networkPolicy: "none";
  /** Linux Bubblewrap sets no-new-privileges; Seatbelt reports false. */
  noNewPrivileges: boolean;
  npuBroker: NpuBrokerCapability;
  /** `process.platform` of the machine running this runner; remote runners must report `linux`. */
  platform: string;
  runnerVersion: string;
  sandbox: SandboxKind;
  /** Whether this runner can serve network-enabled (`domain-allowlist` / `open`) executions at all. */
  sandboxNetwork: SandboxNetworkCapability;
  scientificEnvs: ScientificEnvsCapability;
  /** Linux syscall filter; not applicable to macOS Seatbelt. */
  seccompBaseline: "multiarch-v1-profile-aware" | null;
  /**
   * `ok` when every enabled subsystem came up. `degraded` when the Runner is
   * serving but an enabled subsystem reached a terminal failure — currently the
   * managed scientific environment, whose absence leaves `run_shell` unable to
   * execute anything while the process itself is healthy (#1104). Callers that
   * only need liveness should use `scientificEnvs`/`execution` for capability.
   */
  status: "ok" | "degraded";
  /** `null` means no global cap; positive numbers are retained for older Runner compatibility. */
  workerConcurrency: number | null;
}

/**
 * Which hosts this release can reuse an existing interpreter on.
 *
 * Linux mounts the environment read-only through bubblewrap, macOS through a
 * Seatbelt profile that denies writes, and Windows runs it directly (no
 * sandbox, so read-only reuse cannot be enforced and the UI says so).
 */
export function externalEnvironmentSupport(platform: string): ExternalEnvironmentCapability {
  if (platform === "linux") return { readOnlyEnforced: true, supported: true };
  if (platform === "darwin") return { readOnlyEnforced: true, supported: true };
  if (platform === "win32") {
    // There is no sandbox on Windows: the interpreter runs as the user, so a
    // read-only reuse cannot be enforced. Callers must surface that instead of
    // claiming the environment stays untouched.
    return { readOnlyEnforced: false, supported: true };
  }
  return {
    readOnlyEnforced: false,
    reason: `External Python environments are not supported on ${platform}`,
    supported: false,
  };
}

