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

import { createReadStream, rmSync } from "node:fs";
import { chmod, link, lstat, mkdir, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
// Embedders of createRunnerServer use the same concrete manager types as its
// built declaration, including their private implementation identities.
export { EnvironmentStore } from "./environment-store.js";
export { KernelManager } from "./kernel-manager.js";
import { userInfo } from "node:os";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { RunnerSkillPackages } from "./skill-packages.js";

import { createOperationalLogger, shortErrorMessage } from "@sciencediscovery/operational-logging";
// [windows-desktop] Owner-only (0600) semantics go through the platform facade (win32: icacls). See #477.
import { restrictToOwner } from "./platform/index.js";
import { RunnerReadiness, appContainerLiveProbe, hostShellCapability } from "./readiness.js";

import type {
  ApiError,
  CreateEnvironmentRequest,
  CreateNpuJobRequest,
  InstallEnvironmentRequest,
  PythonExecutionRequest,
  RunnerExecutionStatus,
  RunnerHealth,
  RunnerRuntimeStatus,
  RemoteWorkspaceFile,
  RemoteWorkspaceSnapshot,
  SandboxKind,
  SandboxNetworkCapability,
  ScientificEnvsCapability,
  SetupScientificEnvironmentsRequest,
  ShellExecutionRequest,
  UninstallEnvironmentRequest,
} from "@sciencediscovery/schema";
import { externalEnvironmentSupport } from "@sciencediscovery/schema";

import {
  boundedExecutionTimeoutMs,
  DEFAULT_EXECUTION_TIMEOUT_MS,
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_MAX_WORKSPACE_BYTES,
  directExecutionCapability,
  directExecutionWorkspace,
  executeDirectShell,
  executePython,
  executeShell,
  executorSandboxKind,
  MAX_RUNNER_FILE_BYTES,
  RESOURCE_LIMIT_MODE,
  RUNNER_VERSION,
  sandboxLaunchProfile,
  assertExternalWorkspaceGrant,
  authorizedWorkspaceRoots,
  validatedWorkspace,
  type ExecutorConfig,
} from "./executor.js";
import { collectNpuInventory, NpuInventoryCache } from "./npu-devices.js";
import {
  EXECUTION_SIGNATURE_HEADER,
  EXECUTION_TIMESTAMP_HEADER,
  verifyExecutionSignature,
} from "./request-auth.js";
import { resolveEgressInterpreter } from "./egress-bridge.js";
import { assertUnixSocketPathFits, EgressGatewayRegistry } from "./egress-gateway.js";
import { resolveEgressSocketDirectory } from "./egress-socket-root.js";
import { SECCOMP_BASELINE_VERSION } from "./seccomp.js";
import { CodedEnvironmentError, EnvironmentStore } from "./environment-store.js";
import { externalRuntimeRoots } from "./external-environment.js";
import { collectRunnerResources } from "./resources.js";
import { currentCpuCapacity, formatCpuIdList, parseCpuIdList } from "./cpu-affinity.js";
import { KernelManager } from "./kernel-manager.js";
import { SessionEnvProfileStore } from "./session-env-profile.js";
import { ShellSessionManager } from "./shell-session-manager.js";
import { agentExecutionKey, KeyedTaskQueue, requestAgentExecutionKey } from "./agent-execution.js";
import { ExecutionManager, ExecutionManagerError } from "./execution-manager.js";
import { committedWorkspaceSnapshot, markExternalWorkspaceRoot, publishWorkspaceFile, RefStore, streamSnapshotFile, VersionStore, withWorkspaceMutation,
  workspaceSnapshotFiles, type AgentStateRef, type SnapshotFile } from "@sciencediscovery/cas";
import { HostNpuJobBroker } from "./npu-broker.js";


export interface RunnerConfig extends ExecutorConfig {
  authToken: string;
  host: string;
  port: number;
  /**
   * When set, the runner listens on this Unix socket instead of a TCP port.
   * An SSH-deployed runner uses it so the remote host exposes no listening
   * port at all: the control plane forwards a loopback port onto the socket.
   */
  socketPath?: string;
  provisionerPath?: string;
  scientificAllowedChannels?: string[];
  scientificEnvsEnabled?: boolean;
  scientificKernelIdleMs?: number;
  scientificPackageCacheDir?: string;
  /** Idle TTL for persistent shell sessions; falls back to the kernel idle TTL. */
  shellSessionIdleMs?: number;
  npuBrokerEnabled: boolean;
  npuProtenixScriptPath?: string;
  npuPythonPath?: string;
  npuSmokeScriptPath?: string;
  npuWorkloadConfigPath?: string;
}

const MAX_BODY_BYTES = 2_000_000;
/**
 * A whole selected Skill set arrives in one body, so it gets its own budget
 * rather than the command limit — but still a budget: Skills are documents and
 * scripts, and 64 MiB of base64 is far past anything a Session should select.
 */
const MAX_SKILL_BUNDLE_BYTES = 67_108_864;
type RunnerInstallEnvironmentRequest = InstallEnvironmentRequest & { workspaceRoot?: string; runnerWorkspaceKey?: string; networkProxy?: import("@sciencediscovery/schema").ResolvedProxy };
interface NpuJobSessionRequest {
  sessionId?: string;
}
const moduleDirectory = resolve(fileURLToPath(import.meta.url), "..");
const repositoryRoot = resolve(moduleDirectory, "../../..");

const DISABLED_SCIENTIFIC_ENVS: ScientificEnvsCapability = {
  available: false,
  enabled: false,
  external: { ...externalEnvironmentSupport(process.platform), reason: "Scientific environments are disabled by configuration", supported: false },
  languages: [],
  provisioner: null,
  startersReady: false,
  unavailableReason: "Scientific environments are disabled by configuration",
};

function sendJson(response: ServerResponse, statusCode: number, value: unknown): void {
  if (response.destroyed || response.writableEnded) return;
  const body = `${JSON.stringify(value)}\n`;
  response.writeHead(statusCode, {
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
    "content-type": "application/json; charset=utf-8",
    "x-content-type-options": "nosniff",
  });
  response.end(body);
}

function authorized(request: IncomingMessage, expected: string): boolean {
  const header = request.headers.authorization;
  const actual = header?.startsWith("Bearer ") ? header.slice(7) : "";
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

async function readBody(request: IncomingMessage): Promise<string> {
  return (await readBytes(request, MAX_BODY_BYTES)).toString("utf8");
}

async function readBytes(request: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (maxBytes > 0 && total > maxBytes) throw new Error(`Request body exceeds the ${maxBytes} byte limit`);
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function requireEphemeralExecution(request: PythonExecutionRequest | ShellExecutionRequest): void {
  // A persistent worker can keep writing after its call returns and releases
  // the Workspace lease. Background lifetime belongs to managed Executions.
  if (request.kernelMode !== undefined && request.kernelMode !== "ephemeral") {
    throw new Error("Runner executions must be ephemeral; persistent runtimes are no longer supported. Use managed Shell Execution for background tasks");
  }
  request.kernelMode = "ephemeral";
}

function validateRunnerWorkspaceKey(value: string): string {
  const key = value.trim();
  if (!key || key.length > 500 || key.includes("\\") || isAbsolute(key)) {
    throw new Error("Invalid remote workspace key");
  }
  const parts = key.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || !/^[A-Za-z0-9._-]+$/.test(part))) {
    throw new Error("Invalid remote workspace key");
  }
  return parts.join("/");
}

async function remoteWorkspaceRoot(dataDir: string, keyValue: string): Promise<string> {
  const key = validateRunnerWorkspaceKey(keyValue);
  const base = resolve(dataDir, "remote-workspaces");
  const root = resolve(base, key);
  if (!root.startsWith(`${base}${sep}`)) throw new Error("Remote workspace escapes the runner data directory");
  // Validate each existing component before creating descendants, so a link in
  // a persisted workspace key cannot redirect writes outside this Runner.
  let current = dataDir;
  for (const part of ["remote-workspaces", ...key.split("/")]) {
    current = resolve(current, part);
    await mkdir(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    const details = await lstat(current);
    if (!details.isDirectory() || details.isSymbolicLink()) throw new Error("Remote workspace path must not contain symbolic links");
  }
  return root;
}

function validateRelativeWorkspacePath(value: string): string {
  const path = value.trim();
  if (!path || path.length > 2_000 || path.includes("\\") || isAbsolute(path)) {
    throw new Error("Workspace path must be a non-empty relative POSIX path");
  }
  const parts = path.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) {
    throw new Error("Workspace path contains an invalid segment");
  }
  return parts.join("/");
}

async function readableWorkspaceFile(root: string, pathValue: string): Promise<string> {
  const path = validateRelativeWorkspacePath(pathValue);
  const candidate = resolve(root, path);
  const canonicalRoot = await realpath(root);
  const canonical = await realpath(candidate);
  if (!canonical.startsWith(`${canonicalRoot}${sep}`)) throw new Error("Workspace path escapes through a symbolic link");
  if (!(await stat(canonical)).isFile()) throw new Error("Workspace path is not a regular file");
  return canonical;
}

async function writableWorkspaceFile(root: string, pathValue: string): Promise<string> {
  const path = validateRelativeWorkspacePath(pathValue);
  const candidate = resolve(root, path);
  let parent = root;
  for (const segment of path.split("/").slice(0, -1)) {
    const next = resolve(parent, segment);
    try {
      const details = await lstat(next);
      if (details.isSymbolicLink() || !details.isDirectory()) {
        throw new Error("Workspace parent must be a real directory");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await mkdir(next);
    }
    parent = next;
  }
  try {
    if ((await lstat(candidate)).isSymbolicLink()) throw new Error("Workspace target is a symbolic link");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return candidate;
}

async function listRemoteWorkspaceFiles(root: string, selectedPaths?: string[]): Promise<RemoteWorkspaceFile[]> {
  const files = new Map<string, RemoteWorkspaceFile>();
  const visit = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const absolute = resolve(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await visit(absolute);
      } else if (entry.isFile()) {
        const details = await stat(absolute);
        const path = relative(root, absolute).split(sep).join("/");
        files.set(path, {
          modifiedAt: details.mtime.toISOString(),
          path,
          size: details.size,
        });
      }
    }
  };
  if (!selectedPaths?.length) await visit(root);
  else {
    const canonicalRoot = await realpath(root);
    for (const pathValue of selectedPaths) {
      const path = validateRelativeWorkspacePath(pathValue);
      const candidate = resolve(root, path);
      let details;
      try { details = await lstat(candidate); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      if (details.isSymbolicLink()) continue;
      const canonical = await realpath(candidate);
      if (!canonical.startsWith(`${canonicalRoot}${sep}`)) {
        throw new Error("Workspace path escapes through a symbolic link");
      }
      if (details.isDirectory()) await visit(canonical);
      else if (details.isFile()) {
        files.set(path, { modifiedAt: details.mtime.toISOString(), path, size: details.size });
      }
    }
  }
  return [...files.values()].toSorted((left, right) => left.path.localeCompare(right.path));
}

async function resolveExecutionWorkspace(
  config: RunnerConfig,
  execution: PythonExecutionRequest | ShellExecutionRequest,
): Promise<void> {
  if (execution.runnerWorkspaceKey) {
    // A logical remote workspace and a host path the control API authorized are
    // different machines' paths; a request carrying both is malformed.
    if (execution.workspaceExternalRoot) throw new Error("An external workspace cannot be resolved through runnerWorkspaceKey");
    execution.workspaceRoot = await remoteWorkspaceRoot(config.dataDir, execution.runnerWorkspaceKey);
    delete execution.readOnlyWorkspaceRoot;
  }
  if (execution.workspaceExternalRoot) await assertExternalWorkspaceGrant(config.dataDir, execution.workspaceExternalRoot);
  execution.workspaceRoot = await validatedWorkspace(config.dataDir, execution.workspaceRoot, authorizedWorkspaceRoots(config, execution));
  if (execution.workspaceExternalRoot) {
    // Record the grant before any execution wraps this root: workspace
    // versioning then knows not to snapshot the user's whole folder and not to
    // leave coordination or a failure marker beside it.
    await markExternalWorkspaceRoot(config.dataDir, execution.workspaceRoot);
  }
}

function currentExecutionUser(): string {
  try {
    return userInfo().username;
  } catch {
    return process.env.USER?.trim() || "unknown";
  }
}

function requireNpuSessionId(url: URL): string {
  const sessionId = url.searchParams.get("session_id")?.trim() || url.searchParams.get("sessionId")?.trim() || "";
  if (!sessionId) throw new Error("session_id is required for NPU job access");
  return sessionId;
}

export function loadRunnerConfig(env: NodeJS.ProcessEnv = process.env, cwd = repositoryRoot): RunnerConfig {
  const port = Number(env.SCIENCE_AGENT_RUNNER_PORT?.trim() || "4311");
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error("SCIENCE_AGENT_RUNNER_PORT must be an integer between 0 and 65535");
  }
  const scientificKernelIdleMs = Number(env.SCIENCE_AGENT_KERNEL_IDLE_MS?.trim() || 0);
  if (!Number.isSafeInteger(scientificKernelIdleMs) || scientificKernelIdleMs < 0) {
    throw new Error("SCIENCE_AGENT_KERNEL_IDLE_MS must be a non-negative integer");
  }
  const shellSessionIdleMs = Number(env.SCIENCE_AGENT_SHELL_IDLE_MS?.trim() || scientificKernelIdleMs);
  if (!Number.isSafeInteger(shellSessionIdleMs) || shellSessionIdleMs < 0) {
    throw new Error("SCIENCE_AGENT_SHELL_IDLE_MS must be a non-negative integer");
  }
  const execTimeoutMs = Number(env.SCIENCE_AGENT_EXEC_TIMEOUT_MS?.trim() || DEFAULT_EXECUTION_TIMEOUT_MS);
  if (!Number.isSafeInteger(execTimeoutMs) || execTimeoutMs < 0) {
    throw new Error("SCIENCE_AGENT_EXEC_TIMEOUT_MS must be a non-negative integer");
  }
  const parseByteQuota = (name: string, fallback: number): number => {
    const raw = env[name]?.trim();
    if (!raw) return fallback;
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`${name} must be a non-negative integer number of bytes`);
    }
    return value;
  };
  const rawMaxCpuCores = env.SCIENCE_AGENT_MAX_CPU_CORES?.trim();
  const maxCpuCores = rawMaxCpuCores ? Number(rawMaxCpuCores) : 0;
  if (!Number.isSafeInteger(maxCpuCores) || maxCpuCores < 0) {
    throw new Error("SCIENCE_AGENT_MAX_CPU_CORES must be a non-negative integer");
  }
  const rawCpuCoreIds = env.SCIENCE_AGENT_CPU_CORE_IDS?.trim();
  const cpuCoreIds = rawCpuCoreIds ? parseCpuIdList(rawCpuCoreIds, "SCIENCE_AGENT_CPU_CORE_IDS") : [];
  if (maxCpuCores > 0 && cpuCoreIds.length > 0) {
    throw new Error("SCIENCE_AGENT_MAX_CPU_CORES and SCIENCE_AGENT_CPU_CORE_IDS cannot both be set");
  }
  const requestedProvider = env.SCIENCE_AGENT_SANDBOX_PROVIDER?.trim() || "auto";
  if (!["auto", "bubblewrap", "seatbelt", "appcontainer", "none"].includes(requestedProvider)) {
    throw new Error("SCIENCE_AGENT_SANDBOX_PROVIDER must be auto, bubblewrap, seatbelt, appcontainer, or none");
  }
  // `auto` resolves to the platform's own sandbox on every desktop platform,
  // so a Windows install behaves like macOS and Linux: sandboxed by default.
  // AppContainer needs the launcher the installer carries (assemble-backend.mjs
  // stages sdbox.exe under <backend>/native/sdbox, and start-stack.mjs points
  // SCIENCE_AGENT_SDBOX_PATH at it). A host where it is missing or refuses to
  // start is not locked out — startRunnerServer probes the provider first and
  // falls back to direct execution, reporting the failed attempt on /health.
  // SCIENCE_AGENT_SANDBOX_PROVIDER=none still chooses direct execution explicitly.
  const sandboxProvider = requestedProvider === "auto"
    ? (process.platform === "darwin" ? "seatbelt" : process.platform === "win32" ? "appcontainer" : "bubblewrap")
    : requestedProvider as "bubblewrap" | "seatbelt" | "appcontainer" | "none";
  return {
    authToken: env.SCIENCE_AGENT_RUNNER_TOKEN?.trim() || "sciencediscovery-runner-local",
    bwrapPath: env.SCIENCE_AGENT_BWRAP_PATH?.trim() || "bwrap",
    sandboxProvider,
    sdboxPath: env.SCIENCE_AGENT_SDBOX_PATH?.trim() || undefined,
    seatbeltPath: env.SCIENCE_AGENT_SEATBELT_PATH?.trim() || "/usr/bin/sandbox-exec",
    dataDir: resolve(cwd, env.SCIENCE_AGENT_DATA_DIR?.trim() || ".sciencediscovery-data"),
    // [windows-desktop] `;`-separated operator-authorized workspace roots
    // (direct-execution whitelist extension). Relative entries resolve against
    // the runner cwd, exactly like SCIENCE_AGENT_DATA_DIR.
    ...((() => {
      const roots = (env.SCIENCE_RUNNER_EXTRA_WORKSPACE_ROOTS?.trim() || "")
        .split(";").map((entry) => entry.trim()).filter(Boolean).map((entry) => resolve(cwd, entry));
      return roots.length ? { extraWorkspaceRoots: roots } : {};
    })()),
    execTimeoutMs,
    maxOutputBytes: parseByteQuota("SCIENCE_AGENT_MAX_OUTPUT_BYTES", DEFAULT_MAX_OUTPUT_BYTES),
    maxWorkspaceBytes: parseByteQuota("SCIENCE_AGENT_MAX_WORKSPACE_BYTES", DEFAULT_MAX_WORKSPACE_BYTES),
    maxCpuCores,
    cpuCoreIds,
    host: env.SCIENCE_AGENT_RUNNER_HOST?.trim() || "127.0.0.1",
    ...(env.SCIENCE_AGENT_RUNNER_SOCKET?.trim() ? { socketPath: resolve(cwd, env.SCIENCE_AGENT_RUNNER_SOCKET.trim()) } : {}),
    npuBrokerEnabled: /^(?:1|true|yes)$/i.test(env.SCIENCE_AGENT_NPU_BROKER?.trim() || "0"),
    npuProtenixScriptPath: env.SCIENCE_AGENT_NPU_PROTENIX_SCRIPT?.trim() || undefined,
    npuPythonPath: env.SCIENCE_AGENT_NPU_PYTHON?.trim() || undefined,
    npuSmokeScriptPath: env.SCIENCE_AGENT_NPU_SMOKE_SCRIPT?.trim() || undefined,
    npuWorkloadConfigPath: env.SCIENCE_AGENT_NPU_WORKLOAD_CONFIG?.trim()
      ? resolve(cwd, env.SCIENCE_AGENT_NPU_WORKLOAD_CONFIG.trim())
      : undefined,
    pythonPath: env.SCIENCE_AGENT_PYTHON_PATH?.trim() || undefined,
    port,
    provisionerPath: env.SCIENCE_AGENT_PROVISIONER_PATH?.trim()
      ? resolve(cwd, env.SCIENCE_AGENT_PROVISIONER_PATH.trim())
      : undefined,
    scientificAllowedChannels: (env.SCIENCE_AGENT_SCIENTIFIC_CHANNELS?.trim() || "conda-forge")
      .split(",").map((channel) => channel.trim()).filter(Boolean),
    scientificEnvsEnabled: /^(?:1|true|yes)$/i.test(env.SCIENTIFIC_ENVS?.trim() || "1"),
    scientificKernelIdleMs,
    scientificPackageCacheDir: env.SCIENCE_AGENT_PACKAGE_CACHE_DIR?.trim()
      ? resolve(cwd, env.SCIENCE_AGENT_PACKAGE_CACHE_DIR.trim())
      : undefined,
    shellSessionIdleMs,
  };
}

/**
 * How long a stop waits for running executions to be cancelled and recorded.
 * It stays below the launcher's ten seconds, so the Runner still chooses its own
 * exit if an execution will not die.
 */
export const RUNNER_SHUTDOWN_GRACE_MS = 8_000;

/**
 * How long a stop waits for the synchronous executions it has aborted to finish
 * releasing their workspaces. It is part of the grace above, not added to it,
 * and it is shorter, so that on a slow stop the deadline is what ends the wait.
 */
const SYNCHRONOUS_DRAIN_MS = RUNNER_SHUTDOWN_GRACE_MS / 2;

/** What a server owns and must stop before its process leaves, in order. */
const serverCleanupSteps = new WeakMap<Server, Array<() => Promise<void>>>();
const serverCleanupRuns = new WeakMap<Server, Promise<void>>();

function registerServerCleanup(server: Server, step: () => Promise<void>): void {
  serverCleanupSteps.set(server, [...serverCleanupSteps.get(server) ?? [], step]);
}

/**
 * Run a server's cleanup steps once. A service stop and the server's own close
 * event both arrive here, and the second one waits on the first.
 *
 * Every step runs even when an earlier one fails: a ledger that will not close
 * must not leave Shell sessions, kernels and gateways open behind it. The first
 * failure is reported once all of them have run.
 */
function runServerCleanup(server: Server): Promise<void> {
  const running = serverCleanupRuns.get(server);
  if (running) return running;
  const run = (async () => {
    let failed = false;
    let failure: unknown;
    for (const step of serverCleanupSteps.get(server) ?? []) {
      try {
        await step();
      } catch (error) {
        if (!failed) {
          failed = true;
          failure = error;
        }
      }
    }
    if (failed) throw failure;
  })();
  serverCleanupRuns.set(server, run);
  return run;
}

/**
 * Stop a Runner server: refuse new connections, cancel what it is running and
 * record each outcome, then end the connections that are left. It resolves when
 * the cleanup has finished, whether or not every connection has closed yet.
 */
export async function stopRunnerServer(server: Server): Promise<void> {
  try {
    server.close();
  } catch {
    // Already closed: its cleanup has run, or is running.
  }
  await runServerCleanup(server);
  server.closeAllConnections();
}

export function createRunnerServer(
  config: RunnerConfig,
  environmentStore?: EnvironmentStore,
  kernelManager?: KernelManager,
  shellSessionManager?: ShellSessionManager,
  envProfiles?: SessionEnvProfileStore,
  npuBroker = new HostNpuJobBroker({
    dataDir: config.dataDir,
    enabled: config.npuBrokerEnabled,
    maxOutputBytes: config.maxOutputBytes,
    protenixScriptPath: config.npuProtenixScriptPath,
    pythonPath: config.npuPythonPath,
    resolveEnvironmentPython: environmentStore
      ? (revisionId) => environmentStore.resolveRuntime(revisionId, "python").interpreterPath
      : undefined,
    resolveEnvironmentPythonPath: environmentStore
      ? (revisionId) => {
          const runtime = environmentStore.resolveRuntime(revisionId, "python");
          const version = runtime.revision.languageVersion.match(/^(\d+)\.(\d+)/u);
          if (!version) throw new Error(`Invalid managed Python version: ${runtime.revision.languageVersion}`);
          return resolve(runtime.prefixPath, "lib", `python${version[1]}.${version[2]}`, "site-packages");
        }
      : undefined,
    smokeScriptPath: config.npuSmokeScriptPath,
    workloadConfigPath: config.npuWorkloadConfigPath,
  }),
  egressGateways?: EgressGatewayRegistry,
  readiness = new RunnerReadiness(
    executorSandboxKind(config),
    executorSandboxKind(config) === "seatbelt"
      ? config.seatbeltPath ?? "/usr/bin/sandbox-exec"
      : executorSandboxKind(config) === "appcontainer"
        ? config.sdboxPath ?? "sdbox.exe"
        : config.bwrapPath,
  ),
): Server {
  const sandbox = executorSandboxKind(config);
  const skillPackages = new RunnerSkillPackages(config.dataDir);
  const logger = createOperationalLogger({ category: "runner", dataDir: config.dataDir, service: "runner" });
  const profiles = envProfiles ?? new SessionEnvProfileStore();
  const gateways = egressGateways ?? new EgressGatewayRegistry(config.dataDir, (event, detail) => {
    logger[event === "allowed" ? "info" : "warn"]("sandbox_network_request", { event, ...detail });
  });
  const shellSessions = shellSessionManager ?? new ShellSessionManager({
    bwrapPath: config.bwrapPath,
    sandboxProvider: config.sandboxProvider,
    sdboxPath: config.sdboxPath,
    seatbeltPath: config.seatbeltPath,
    dataDir: config.dataDir,
    execTimeoutMs: config.execTimeoutMs,
    idleTimeoutMs: config.shellSessionIdleMs ?? config.scientificKernelIdleMs,
    maxOutputBytes: config.maxOutputBytes,
    maxWorkspaceBytes: config.maxWorkspaceBytes,
    maxCpuCores: config.maxCpuCores,
    cpuCoreIds: config.cpuCoreIds,
  }, profiles, gateways);
  // Probing NPUs costs one throwaway sandbox per card, so the inventory is
  // cached: a status poll must not re-probe the whole machine every few seconds.
  const npuInventory = new NpuInventoryCache();
  const readNpuInventory = async () => await npuInventory.get(async () => await collectNpuInventory({
    bwrapPath: config.bwrapPath,
    ...await sandboxLaunchProfile(config.bwrapPath),
  }));
  // An execution does not share that cache: it re-probes the cards it named,
  // and only those, so a card claimed by another tenant since the last status
  // poll fails the execution by name instead of failing inside the framework.
  const probeRequestedNpuDevices = async (requested: readonly number[]) => await collectNpuInventory({
    bwrapPath: config.bwrapPath,
    only: requested,
    ...await sandboxLaunchProfile(config.bwrapPath),
  });
  const executorConfig: RunnerConfig = { ...config, npuDeviceProbe: probeRequestedNpuDevices };
  const executionQueues = new KeyedTaskQueue();
  const managedExecutions = new ExecutionManager(config.dataDir, detail => {
    logger.warn("execution_resources_quarantined", { ...detail });
  });
  const workspaceVersions = new VersionStore(config.dataDir);
  const seenExecutions = new Map<string, number>();
  const activeExecutions = new Map<string, RunnerExecutionStatus>();
  const executionUser = currentExecutionUser();
  const executeQueued = async <T>(
    execution: PythonExecutionRequest | ShellExecutionRequest,
    language: RunnerExecutionStatus["language"],
    kernelMode: RunnerExecutionStatus["kernelMode"],
    signal: AbortSignal,
    operation: () => Promise<T>,
  ): Promise<T> => {
    const status: RunnerExecutionStatus = {
      agentId: execution.agentId,
      executionId: execution.executionId,
      kernelMode,
      language,
      queuedAt: new Date().toISOString(),
      sessionId: execution.permissionEpoch.sessionId,
      status: "queued",
    };
    activeExecutions.set(status.executionId, status);
    const removeCancelledQueueEntry = () => {
      if (status.status === "queued") activeExecutions.delete(status.executionId);
    };
    signal.addEventListener("abort", removeCancelledQueueEntry, { once: true });
    try {
      let workspaceSnapshot: AgentStateRef | undefined;
      const result = await executionQueues.run(requestAgentExecutionKey(execution), () => withWorkspaceMutation(workspaceVersions, execution.workspaceRoot, async () => {
        if (signal.aborted) throw new Error("Runner execution aborted before start");
        status.startedAt = new Date().toISOString();
        status.status = "running";
        const requestedRevision = (execution as PythonExecutionRequest).environmentRevisionId;
        const externalRevision = Boolean(requestedRevision && environmentStore?.isExternalRevision(requestedRevision));
        if (language !== "shell" && environmentStore && (environmentStore.capability.available || externalRevision)) {
          const store = environmentStore;
          const request = execution as PythonExecutionRequest;
          const environmentId = request.environmentRevisionId
            ? store.getRevision(request.environmentRevisionId)?.environmentId
            : `starter-${request.language ?? "python"}`;
          if (!environmentId) throw new Error("Unknown environment revision; select a current environment");
          return await store.withRuntime(environmentId, async (runtime) => {
            if (signal.aborted) throw new Error("Runner execution aborted before start");
            if (request.environmentRevisionId && runtime.revision.id !== request.environmentRevisionId) {
              throw new Error("Historical environment revisions are audit-only; select the latest environment");
            }
            return operation();
          });
        }
        return await operation();
      }, { kind: "legacy-execution", id: execution.executionId, trackFiles: !execution.explicitHandoff, onCommitted: (tree) => { workspaceSnapshot = tree; } }, signal), execution.permissionEpoch.sessionId);
      if (result && typeof result === "object") Object.assign(result, { workspaceSnapshot });
      return result;
    } catch (error) {
      const errorMessage = shortErrorMessage(error);
      const interrupted = signal.aborted;
      const timedOut = /timed out/i.test(errorMessage);
      logger[interrupted || timedOut ? "warn" : "error"]("execution_failed", {
        errorMessage,
        executionId: execution.executionId,
        reason: interrupted ? "client_disconnect" : timedOut ? "timeout" : "execution_error",
        sessionId: execution.permissionEpoch.sessionId,
      });
      throw error;
    } finally {
      signal.removeEventListener("abort", removeCancelledQueueEntry);
      activeExecutions.delete(status.executionId);
    }
  };
  // One controller per synchronous request in flight, so a service stop can
  // end them the way a client disconnect does.
  const synchronousSignals = new Set<AbortController>();
  const abortOnDisconnect = async <T>(
    response: ServerResponse,
    operation: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> => {
    const controller = new AbortController();
    synchronousSignals.add(controller);
    const abort = () => {
      if (!response.writableEnded) controller.abort();
    };
    response.once("close", abort);
    try {
      return await operation(controller.signal);
    } finally {
      response.removeListener("close", abort);
      synchronousSignals.delete(controller);
    }
  };

  // Status entries can disappear as soon as a queued request is cancelled.
  // Keep ownership through the handler's final error logging as well.
  const requestWork = new Set<Promise<unknown>>();
  const handleRequest = async (request: IncomingMessage, response: ServerResponse) => {
    try {
      const url = new URL(request.url ?? "/", "http://runner.local");
      if (request.method === "GET" && url.pathname === "/health") {
        if (!authorized(request, config.authToken)) {
          sendJson(response, 200, { status: "ok" });
          return;
        }
        const cpuCapacity = await currentCpuCapacity();
        sendJson(response, 200, {
          execution: await readiness.get(),
          cgroupDelegated: false,
          cgroupMode: RESOURCE_LIMIT_MODE,
          cgroupRoot: "",
          executionAuth: "bearer+hmac-sha256",
          ...managedExecutions.identity,
          capabilities: { executionRecoveryVersion: 1 },
          executionUser,
          executionTimeoutMs: config.execTimeoutMs,
          maxFileBytes: MAX_RUNNER_FILE_BYTES,
          maxOutputBytes: config.maxOutputBytes,
          maxWorkspaceBytes: config.maxWorkspaceBytes,
          maxCpuCores: config.maxCpuCores ?? 0,
          cpuCoreIds: config.cpuCoreIds ?? [],
          availableCpuCores: cpuCapacity.availableCpuCores,
          allowedCpuIds: cpuCapacity.allowedCpuIds,
          networkPolicy: "none",
          noNewPrivileges: executorSandboxKind(config) === "bubblewrap",
          npuBroker: npuBroker.capability(),
          platform: process.platform,
          runnerVersion: RUNNER_VERSION,
          sandbox: executorSandboxKind(config),
          sandboxNetwork: await sandboxNetworkCapability(executorSandboxKind(config), gateways),
          scientificEnvs: environmentStore?.capability ?? DISABLED_SCIENTIFIC_ENVS,
          seccompBaseline: executorSandboxKind(config) === "bubblewrap" ? SECCOMP_BASELINE_VERSION : null,
          // A setup that reached a terminal failure is not "ok": when the managed
          // scientific environment is dead, every run_shell call returns
          // RUNNER_UNAVAILABLE while the process keeps answering, and a headline
          // that says ok is what made the outage invisible (#1104).
          status: environmentStore?.setup.state === "failed" ? "degraded" : "ok",
          workerConcurrency: null,
        } satisfies RunnerHealth);
        return;
      }
      if (!authorized(request, config.authToken)) {
        sendJson(response, 401, { error: "Unauthorized" } satisfies ApiError);
        return;
      }
      if (url.pathname === "/direct-execution-capability" && request.method === "GET") {
        const key = url.searchParams.get("runnerWorkspaceKey");
        const root = url.searchParams.get("workspaceRoot");
        if (key !== null && root !== null) throw new Error("Choose one direct workspace identity");
        const workspace = key !== null ? await remoteWorkspaceRoot(config.dataDir, key) : root;
        const scope = workspace !== null ? await directExecutionWorkspace(config, workspace, url.searchParams.get("cwd") ?? "") : {};
        sendJson(response, 200, { ...await directExecutionCapability(), ...scope });
        return;
      }
      if (url.pathname === "/execution-capability" && ["GET", "POST"].includes(request.method ?? "")) {
        sendJson(response, 200, await readiness.get(request.method === "POST"));
        return;
      }
      // Before accepting an execution, not before management/read/cancel calls.
      // A rejected request has not consumed its execution identity or run code.
      if (request.method === "POST" && ["/execute", "/execute-shell", "/shell-executions"].includes(url.pathname)) {
        const capability = await readiness.get();
        if (!capability.ready) {
          sendJson(response, 503, { error: capability.detail ?? capability.reason, code: "EXECUTION_UNAVAILABLE", capability });
          return;
        }
        // The synchronous route has no execution record to settle, so it fails
        // closed. The managed route accepts the request and records a
        // deterministic pre-admission failure instead: a 503 there is
        // indistinguishable from a lost submission to the API, which would
        // record an unverified outcome and block the workspace.
        if (url.pathname === "/execute-shell" && capability.shell?.available === false) {
          sendJson(response, 503, {
            error: capability.shell.unavailableReason ?? "The managed shell environment is unavailable",
            code: "EXECUTION_UNAVAILABLE", capability,
          });
          return;
        }
      }
      if (request.method === "GET" && url.pathname === "/resources") {
        sendJson(response, 200, await collectRunnerResources(config.dataDir, {
          npuInventory: readNpuInventory,
        }));
        return;
      }
      if (request.method === "GET" && url.pathname === "/npu/devices") {
        // Same inventory the status surface shows, exposed on its own so the
        // selection UI can force a refresh without waiting for a status poll.
        if (url.searchParams.get("refresh") === "1") npuInventory.invalidate();
        sendJson(response, 200, await readNpuInventory());
        return;
      }
      const skillMatch = /^\/skill-packages\/([a-f0-9]{64})$/.exec(url.pathname);
      if (request.method === "GET" && skillMatch) {
        sendJson(response, 200, await skillPackages.get(skillMatch[1]!));
        return;
      }
      if (request.method === "POST" && url.pathname === "/skill-packages") {
        const bundle = JSON.parse((await readBytes(request, MAX_SKILL_BUNDLE_BYTES)).toString("utf8"));
        sendJson(response, 200, await abortOnDisconnect(response, (signal) => skillPackages.put(bundle, signal)));
        return;
      }
      if (request.method === "GET" && url.pathname === "/status") {
        sendJson(response, 200, {
          activeExecutions: [...activeExecutions.values()].map((execution) => ({ ...execution })),
          capturedAt: new Date().toISOString(),
          kernels: [...(kernelManager?.list() ?? []), ...shellSessions.list()],
          npuJobs: npuBroker.listJobSummaries()
            .filter((job) => job.state === "queued" || job.state === "running"),
          runnerVersion: RUNNER_VERSION,
          status: "ok",
        } satisfies RunnerRuntimeStatus);
        return;
      }
      if (request.method === "POST" && url.pathname === "/remote-workspace/snapshots") {
        const input = JSON.parse(await readBody(request)) as { workspace: string; paths?: string[] };
        const workspace = validateRunnerWorkspaceKey(input.workspace);
        if (input.paths && (!Array.isArray(input.paths) || input.paths.length > 50)) throw new Error("Snapshot accepts at most 50 paths");
        const root = await remoteWorkspaceRoot(config.dataDir, workspace);
        const tree = await committedWorkspaceSnapshot(workspaceVersions, root);
        const files = await workspaceSnapshotFiles(workspaceVersions, tree, input.paths);
        const id = randomUUID();
        const capturedAt = new Date().toISOString();
        const record = await workspaceVersions.putRecord("WorkspaceExport", { workspace, tree, files, capturedAt });
        const refs = await RefStore.open(workspaceVersions);
        try { await refs.commit(workspaceVersions, `workspace-exports/${id}`, null, record); } finally { refs.close(); }
        sendJson(response, 201, { id, workspace, capturedAt,
          files: files.map((file) => ({ path: file.path, size: file.content.size, sha256: file.content.digest.slice(7), executable: file.executable })),
        } satisfies RemoteWorkspaceSnapshot);
        return;
      }
      const snapshotFileMatch = url.pathname.match(/^\/remote-workspace\/snapshots\/([a-f0-9-]{36})\/file$/);
      if (request.method === "GET" && snapshotFileMatch) {
        const workspace = validateRunnerWorkspaceKey(url.searchParams.get("workspace") ?? "");
        const refs = await RefStore.open(workspaceVersions);
        let exported: AgentStateRef | null;
        try { exported = refs.head(`workspace-exports/${snapshotFileMatch[1]}`); } finally { refs.close(); }
        if (!exported) throw new Error("Workspace snapshot not found");
        const record = await workspaceVersions.readRecord<{ workspace: string; files: SnapshotFile[] }>(exported, "WorkspaceExport");
        if (record.value.workspace !== workspace) throw new Error("Workspace snapshot belongs to another Workspace");
        const path = validateRelativeWorkspacePath(url.searchParams.get("path") ?? "");
        const file = record.value.files.find((entry) => entry.path === path);
        if (!file) throw new Error("File was not selected in this Workspace snapshot");
        response.writeHead(200, { "content-type": "application/octet-stream", "cache-control": "no-store" });
        await pipeline(streamSnapshotFile(workspaceVersions, file.content), response);
        return;
      }
      if ((request.method === "GET" || request.method === "POST") && url.pathname === "/remote-workspace/files") {
        const input = request.method === "POST"
          ? JSON.parse(await readBody(request)) as { paths?: string[]; workspace?: string }
          : undefined;
        const root = await remoteWorkspaceRoot(
          config.dataDir,
          input?.workspace ?? url.searchParams.get("workspace") ?? "",
        );
        if (input?.paths && (!Array.isArray(input.paths) || input.paths.length > 50)) {
          throw new Error("Remote workspace paths must contain at most 50 entries");
        }
        sendJson(response, 200, await listRemoteWorkspaceFiles(root, input?.paths));
        return;
      }
      if (request.method === "DELETE" && url.pathname === "/remote-workspace") {
        const root = await remoteWorkspaceRoot(config.dataDir, url.searchParams.get("workspace") ?? "");
        await withWorkspaceMutation(workspaceVersions, root, async () => {
          // Keep the identity/root stable while clearing files and committing its empty version.
          for (const name of await readdir(root)) await rm(resolve(root, name), { force: true, recursive: true });
        }, { kind: "workspace-clear" });
        sendJson(response, 200, { deleted: true });
        return;
      }
      if (request.method === "GET" && url.pathname === "/remote-workspace/file") {
        const root = await remoteWorkspaceRoot(config.dataDir, url.searchParams.get("workspace") ?? "");
        const file = await readableWorkspaceFile(root, url.searchParams.get("path") ?? "");
        const details = await stat(file);
        response.writeHead(200, {
          "cache-control": "no-store",
          "content-length": details.size,
          "content-type": "application/octet-stream",
          "x-content-type-options": "nosniff",
        });
        createReadStream(file).pipe(response);
        return;
      }
      if (request.method === "PUT" && url.pathname === "/remote-workspace/transfer-file") {
        const root = await remoteWorkspaceRoot(config.dataDir, url.searchParams.get("workspace") ?? "");
        const path = validateRelativeWorkspacePath(url.searchParams.get("path") ?? "");
        const conflict = url.searchParams.get("conflict") ?? "reject";
        const size = Number(request.headers["x-workspace-size"]);
        const sha256 = request.headers["x-workspace-sha256"];
        const executable = Number(request.headers["x-workspace-executable"] ?? 0);
        if (!Number.isSafeInteger(size) || size < 0 || typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256)
          || !Number.isInteger(executable) || executable < 0 || (executable & ~0o111) !== 0
          || !["reject", "overwrite"].includes(conflict)) throw new Error("Invalid verified upload metadata");
        const result = await abortOnDisconnect(response, (signal) => withWorkspaceMutation(workspaceVersions, root, async () => {
          if (config.maxWorkspaceBytes > 0) {
            const files = await listRemoteWorkspaceFiles(root);
            const existing = files.find((file) => file.path === path)?.size ?? 0;
            if (files.reduce((total, file) => total + file.size, 0) - existing + size > config.maxWorkspaceBytes) throw new Error("Remote workspace exceeds its execution quota");
          }
          // Publish under the outer mutation; CAS/refs commit before the HTTP success receipt.
          return publishWorkspaceFile({ root, path, chunks: request, signal, expectedBytes: size, expectedHash: sha256,
            maxBytes: size || 1, executable, conflict: conflict as "reject" | "overwrite" });
        }, { kind: "workspace-transfer" }, signal));
        sendJson(response, 201, { path, size: result.bytes, sha256: result.sha256 });
        return;
      }
      if (request.method === "PUT" && url.pathname === "/remote-workspace/file") {
        const root = await remoteWorkspaceRoot(config.dataDir, url.searchParams.get("workspace") ?? "");
        const conflict = url.searchParams.get("conflict") ?? "reject";
        if (conflict !== "reject" && conflict !== "overwrite") throw new Error("Invalid workspace conflict policy");
        const bytes = await readBytes(request, config.maxWorkspaceBytes);
        const result = await withWorkspaceMutation(workspaceVersions, root, async () => {
          const file = await writableWorkspaceFile(root, url.searchParams.get("path") ?? "");
          if (conflict === "reject") {
            try {
              await lstat(file);
              return { conflict: true as const };
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            }
          }
          if (config.maxWorkspaceBytes > 0) {
            const currentBytes = (await listRemoteWorkspaceFiles(root)).reduce((total, entry) => total + entry.size, 0);
            let replacedBytes = 0;
            try { replacedBytes = (await stat(file)).size; } catch { /* New file. */ }
            if (currentBytes - replacedBytes + bytes.length > config.maxWorkspaceBytes) {
              throw new Error("Remote workspace exceeds its execution quota");
            }
          }
          const temporary = `${file}.sync-${process.pid}-${Date.now()}`;
          try {
            await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
            // [windows-desktop] 0600 has no POSIX semantics on NTFS; route through the platform facade. See #477.
            await restrictToOwner(temporary);
            if (conflict === "overwrite") await rename(temporary, file);
            else {
              try { await link(temporary, file); }
              catch (error) {
                if ((error as NodeJS.ErrnoException).code === "EEXIST") return { conflict: true as const };
                throw error;
              }
            }
          } finally {
            await rm(temporary, { force: true }).catch(() => undefined);
          }
          return { path: relative(root, file).split(sep).join("/"), size: bytes.length };
        }, { kind: "workspace-upload" });
        if ("conflict" in result) sendJson(response, 409, { error: "Remote workspace file already exists" } satisfies ApiError);
        else sendJson(response, 201, result);
        return;
      }
      if (request.method === "GET" && url.pathname === "/npu/workloads") {
        sendJson(response, 200, npuBroker.listWorkloads());
        return;
      }
      if (request.method === "GET" && url.pathname === "/npu/jobs") {
        sendJson(response, 200, npuBroker.listJobSummaries(requireNpuSessionId(url)));
        return;
      }
      if (request.method === "POST" && url.pathname === "/npu/jobs/fence/clear") {
        const body = await readBody(request);
        const timestamp = request.headers[EXECUTION_TIMESTAMP_HEADER] as string | undefined;
        const signature = request.headers[EXECUTION_SIGNATURE_HEADER] as string | undefined;
        if (!verifyExecutionSignature(config.authToken, timestamp, body, signature)) {
          sendJson(response, 401, { error: "Invalid or expired NPU fence clear signature" } satisfies ApiError);
          return;
        }
        const payload = body.trim() ? JSON.parse(body) as { confirmed?: boolean } | null : {};
        if (payload?.confirmed !== true) {
          sendJson(response, 400, { error: "NPU fence clear requires operator confirmation" } satisfies ApiError);
          return;
        }
        const result = npuBroker.clearProcessFence();
        logger.warn("npu_broker_fence_cleared", result);
        sendJson(response, 200, result);
        return;
      }
      if (request.method === "POST" && url.pathname === "/npu/jobs") {
        const body = await readBody(request);
        const timestamp = request.headers[EXECUTION_TIMESTAMP_HEADER] as string | undefined;
        const signature = request.headers[EXECUTION_SIGNATURE_HEADER] as string | undefined;
        if (!verifyExecutionSignature(config.authToken, timestamp, body, signature)) {
          sendJson(response, 401, { error: "Invalid or expired NPU job signature" } satisfies ApiError);
          return;
        }
        sendJson(response, 201, await npuBroker.submit(JSON.parse(body) as CreateNpuJobRequest));
        return;
      }
      const npuJobMatch = url.pathname.match(/^\/npu\/jobs\/([^/]+)(?:\/(logs|result|cancel))?$/);
      if (npuJobMatch) {
        const jobId = decodeURIComponent(npuJobMatch[1]!);
        const action = npuJobMatch[2];
        if (request.method === "GET" && !action) {
          const job = npuBroker.getJob(jobId, requireNpuSessionId(url));
          if (!job) {
            sendJson(response, 404, { error: "NPU job not found" } satisfies ApiError);
            return;
          }
          sendJson(response, 200, job);
          return;
        }
        if (request.method === "GET" && action === "logs") {
          sendJson(response, 200, npuBroker.logs(jobId, requireNpuSessionId(url)));
          return;
        }
        if (request.method === "GET" && action === "result") {
          const sessionId = requireNpuSessionId(url);
          const job = npuBroker.getJob(jobId, sessionId);
          if (!job) {
            sendJson(response, 404, { error: "NPU job not found" } satisfies ApiError);
            return;
          }
          if (job.state === "queued" || job.state === "running") {
            sendJson(response, 409, { error: "NPU job is not terminal" } satisfies ApiError);
            return;
          }
          sendJson(response, 200, { job: npuBroker.result(jobId, sessionId) });
          return;
        }
        if (request.method === "POST" && action === "cancel") {
          const body = await readBody(request);
          const timestamp = request.headers[EXECUTION_TIMESTAMP_HEADER] as string | undefined;
          const signature = request.headers[EXECUTION_SIGNATURE_HEADER] as string | undefined;
          if (!verifyExecutionSignature(config.authToken, timestamp, body, signature)) {
            sendJson(response, 401, { error: "Invalid or expired NPU job cancel signature" } satisfies ApiError);
            return;
          }
          const input = body.trim() ? JSON.parse(body) as NpuJobSessionRequest : {};
          if (!input.sessionId?.trim()) throw new Error("sessionId is required for NPU job cancel");
          sendJson(response, 200, await npuBroker.cancel(jobId, input.sessionId));
          return;
        }
      }
      if (request.method === "GET" && url.pathname === "/environments") {
        if (!environmentStore) throw new Error("Scientific environments are unavailable");
        sendJson(response, 200, environmentStore.listAll());
        return;
      }
      if (request.method === "POST" && url.pathname === "/environments/validate-external") {
        if (!environmentStore) throw new Error("Scientific environments are unavailable");
        const input = JSON.parse(await readBody(request)) as { interpreterPath?: unknown };
        if (typeof input.interpreterPath !== "string" || !input.interpreterPath.trim()) {
          sendJson(response, 400, { error: "interpreterPath is required" } satisfies ApiError);
          return;
        }
        sendJson(response, 200, await environmentStore.validateExternal(input.interpreterPath));
        return;
      }
      if (request.method === "GET" && url.pathname === "/environment-setup") {
        if (!environmentStore) throw new Error("Scientific environments are unavailable");
        sendJson(response, 200, environmentStore.setup);
        return;
      }
      if (request.method === "POST" && url.pathname === "/environment-setup") {
        if (!environmentStore) throw new Error("Scientific environments are unavailable");
        const input = JSON.parse(await readBody(request)) as SetupScientificEnvironmentsRequest;
        if (input.confirmed !== true) throw new Error("Scientific environment setup requires explicit confirmation");
        sendJson(response, 202, environmentStore.withNetworkProxy(input.networkProxy, () => environmentStore.startManagedEnvironmentSetup()));
        return;
      }
      if (request.method === "GET" && url.pathname === "/environment-revisions") {
        if (!environmentStore) throw new Error("Scientific environments are unavailable");
        sendJson(response, 200, environmentStore.listRevisions());
        return;
      }
      if (request.method === "GET" && url.pathname === "/kernels") {
        sendJson(response, 200, [...(kernelManager?.list() ?? []), ...shellSessions.list()]);
        return;
      }
      if (request.method === "POST" && url.pathname === "/kernels/teardown") {
        const input = JSON.parse(await readBody(request)) as { reason?: string; sessionId?: string };
        if (!input.sessionId?.trim()) throw new Error("sessionId is required");
        const reason = input.reason?.trim() || "Persistent kernel memory was cleared";
        const count = await executionQueues.runGroupExclusive(input.sessionId, async () => (
          (kernelManager ? await kernelManager.teardownSession(input.sessionId!, reason) : 0)
          + await shellSessions.teardownSession(input.sessionId!, reason)
        ));
        sendJson(response, 200, { count, reason });
        return;
      }
      const kernelTeardownMatch = url.pathname.match(/^\/kernels\/([^/]+)\/teardown$/);
      if (kernelTeardownMatch && request.method === "POST") {
        const input = JSON.parse(await readBody(request)) as { reason?: string };
        const kernelId = decodeURIComponent(kernelTeardownMatch[1]!);
        const reason = input.reason?.trim() || "Persistent kernel memory was cleared";
        const target = [...(kernelManager?.list() ?? []), ...shellSessions.list()]
          .find((kernel) => kernel.id === kernelId);
        const teardown = async () => (
          (kernelManager ? await kernelManager.teardownKernel(kernelId, reason) : 0)
          || await shellSessions.teardownKernel(kernelId, reason)
        );
        const count = target
          ? await executionQueues.run(
            agentExecutionKey(target.sessionId, target.agentId),
            teardown,
            target.sessionId,
          )
          : await teardown();
        sendJson(response, 200, { count, kernelId, reason });
        return;
      }
      const snapshotMatch = url.pathname.match(/^\/environment-revisions\/([^/]+)\/snapshot$/);
      if (snapshotMatch && request.method === "GET") {
        if (!environmentStore) throw new Error("Scientific environments are unavailable");
        const bytes = await environmentStore.snapshotBytes(decodeURIComponent(snapshotMatch[1]!));
        response.writeHead(200, {
          "cache-control": "no-store",
          "content-length": bytes.length,
          "content-type": "application/json; charset=utf-8",
          "x-content-type-options": "nosniff",
        });
        response.end(bytes);
        return;
      }
      if (request.method === "POST" && url.pathname === "/environments") {
        if (!environmentStore) throw new Error("Scientific environments are unavailable");
        const input = JSON.parse(await readBody(request)) as CreateEnvironmentRequest & { networkProxy?: import("@sciencediscovery/schema").ResolvedProxy };
        if (input.kind === "external") {
          if (input.language !== "python") throw new Error("External environments support Python only");
          if (typeof input.interpreterPath !== "string" || !input.interpreterPath.trim()) {
            throw new Error("interpreterPath is required for an external environment");
          }
          sendJson(response, 201, await environmentStore.createExternal({
            interpreterPath: input.interpreterPath,
            name: input.name,
          }));
          return;
        }
        sendJson(response, 201, await environmentStore.withNetworkProxy(input.networkProxy, () => environmentStore.createTask(input.name, input.language, input.baseEnvironmentId)));
        return;
      }
      const authorizationMatch = url.pathname.match(/^\/environments\/([^/]+)\/authorization$/);
      if (authorizationMatch && request.method === "PUT") {
        if (!environmentStore) throw new Error("Scientific environments are unavailable");
        const input = JSON.parse(await readBody(request)) as { authorized?: unknown };
        if (typeof input.authorized !== "boolean") throw new Error("authorized must be a boolean");
        sendJson(response, 200, await environmentStore.setExternalInstallAuthorization(
          decodeURIComponent(authorizationMatch[1]!), input.authorized,
        ));
        return;
      }
      const environmentMatch = url.pathname.match(/^\/environments\/([^/]+)$/);
      if (environmentMatch && request.method === "DELETE") {
        if (!environmentStore) throw new Error("Scientific environments are unavailable");
        const id = decodeURIComponent(environmentMatch[1]!);
        if (environmentStore.isExternalEnvironment(id)) {
          await environmentStore.deleteExternal(id);
          sendJson(response, 200, { deleted: id });
          return;
        }
        const revisionIds = environmentStore.listRevisions()
          .filter((revision) => revision.environmentId === id)
          .map((revision) => revision.id);
        if (kernelManager) {
          for (const revisionId of revisionIds) {
            await kernelManager.teardownRevision(revisionId, "Environment was deleted; persistent memory was lost");
          }
        }
        await environmentStore.deleteTask(id);
        sendJson(response, 200, { deleted: id });
        return;
      }
      const installMatch = url.pathname.match(/^\/environments\/([^/]+)\/install$/);
      if (installMatch && request.method === "POST") {
        if (!environmentStore) throw new Error("Scientific environments are unavailable");
        const input = JSON.parse(await readBody(request)) as RunnerInstallEnvironmentRequest;
        const environmentId = decodeURIComponent(installMatch[1]!);
        const workspaceRoot = input.runnerWorkspaceKey
          ? await validatedWorkspace(config.dataDir, await remoteWorkspaceRoot(config.dataDir, input.runnerWorkspaceKey))
          : input.workspaceRoot ? await validatedWorkspace(config.dataDir, input.workspaceRoot, config.extraWorkspaceRoots) : undefined;
        const previousRevisionId = environmentStore.getEnvironment(environmentId)?.currentRevisionId;
        const revision = await environmentStore.withNetworkProxy(input.networkProxy, () => environmentStore.install(
          environmentId,
          input.packages,
          input.channels,
          input.manager,
          workspaceRoot,
          input.indexUrl,
        ));
        if (kernelManager && previousRevisionId) {
          await kernelManager.teardownRevision(previousRevisionId, "Environment Revision changed; persistent memory was lost");
        }
        sendJson(response, 201, revision);
        return;
      }
      const uninstallMatch = url.pathname.match(/^\/environments\/([^/]+)\/uninstall$/);
      if (uninstallMatch && request.method === "POST") {
        if (!environmentStore) throw new Error("Scientific environments are unavailable");
        const input = JSON.parse(await readBody(request)) as UninstallEnvironmentRequest;
        const environmentId = decodeURIComponent(uninstallMatch[1]!);
        const previousRevisionId = environmentStore.getEnvironment(environmentId)?.currentRevisionId;
        const revision = await environmentStore.uninstall(environmentId, input.packages);
        if (kernelManager && previousRevisionId) {
          await kernelManager.teardownRevision(previousRevisionId, "Environment Revision changed; persistent memory was lost");
        }
        sendJson(response, 201, revision);
        return;
      }
      const managedMatch = url.pathname.match(/^\/shell-executions\/([^/]+)(?:\/(logs|cancel))?$/);
      if (managedMatch) {
        const id = decodeURIComponent(managedMatch[1]!);
        const owner = { sessionId: url.searchParams.get("sessionId") ?? "", agentId: url.searchParams.get("agentId") ?? "" };
        if (request.method === "GET" && managedMatch[2] === "logs") {
          sendJson(response, 200, managedExecutions.logs(id, owner, Number(url.searchParams.get("cursor") ?? "0")));
          return;
        }
        if (request.method === "GET" && !managedMatch[2]) {
          sendJson(response, 200, managedExecutions.get(id, owner));
          return;
        }
        if (request.method === "POST" && managedMatch[2] === "cancel") {
          sendJson(response, 202, managedExecutions.cancel(id, owner));
          return;
        }
      }
      if (request.method === "POST" && ["/shell-executions", "/direct-shell-executions"].includes(url.pathname)) {
        const body = await readBody(request);
        if (!verifyExecutionSignature(config.authToken, request.headers[EXECUTION_TIMESTAMP_HEADER] as string | undefined,
          body, request.headers[EXECUTION_SIGNATURE_HEADER] as string | undefined)) {
          sendJson(response, 401, { error: "Invalid or expired execution signature" });
          return;
        }
        const execution = JSON.parse(body) as ShellExecutionRequest;
        requireEphemeralExecution(execution);
        await resolveExecutionWorkspace(config, execution);
        const direct = url.pathname === "/direct-shell-executions";
        if (direct !== Boolean(execution.directAuthorization)) throw new Error("Execution mode does not match endpoint");
        // The request's limit is the deployment's Execution timeout setting and
        // the Runner's own SCIENCE_AGENT_EXEC_TIMEOUT_MS is a second bound; both
        // apply to a managed execution, and 0 means unlimited on either side.
        // Keep the stricter one instead of replacing the request's value. Direct
        // (unsandboxed) executions keep their existing request-over-fallback
        // resolution in the executor.
        if (!direct) execution.executionTimeoutMs = boundedExecutionTimeoutMs(execution.executionTimeoutMs, config.execTimeoutMs);
        execution.maxOutputBytes ??= config.maxOutputBytes;
        const accepted = managedExecutions.submit(execution, (signal, log, expectedEnvironmentRevisionId) => direct
          ? executeDirectShell(executorConfig, execution, signal, log)
          : execution.environmentId
          ? environmentStore?.withRuntime(execution.environmentId, (runtime) => {
              if (signal.aborted) throw new Error("Execution cancelled before environment admission");
              return executeShell(executorConfig, execution, signal, undefined, gateways, runtime, log, environmentStore, expectedEnvironmentRevisionId);
            }) ?? Promise.reject(new Error("Scientific environments are unavailable"))
          : executeShell(executorConfig, execution, signal, undefined, gateways, undefined, log, environmentStore, expectedEnvironmentRevisionId),
        direct ? undefined : async () => {
          // Admission-time check: the managed Shell may be repaired while this
          // request waits behind earlier work in the same Workspace queue. A
          // rejection here never launches a process.
          const capability = await readiness.get();
          if (capability.shell?.available === false) {
            throw new Error(capability.shell.unavailableReason ?? "The managed shell environment is unavailable");
          }
        });
        sendJson(response, accepted.accepted ? 202 : 200, accepted.execution);
        return;
      }
      if (request.method === "POST" && url.pathname === "/execute-shell") {
        const body = await readBody(request);
        const timestamp = request.headers[EXECUTION_TIMESTAMP_HEADER] as string | undefined;
        const signature = request.headers[EXECUTION_SIGNATURE_HEADER] as string | undefined;
        if (!verifyExecutionSignature(config.authToken, timestamp, body, signature)) {
          sendJson(response, 401, { error: "Invalid or expired execution signature" } satisfies ApiError);
          return;
        }
        const execution = JSON.parse(body) as ShellExecutionRequest;
        requireEphemeralExecution(execution);
        await resolveExecutionWorkspace(config, execution);
        managedExecutions.assertResourcesAvailable(execution);
        if ("directAuthorization" in execution) throw new Error("Direct execution requires its dedicated endpoint");
        const now = Date.now();
        for (const [id, seenAt] of seenExecutions) {
          if (now - seenAt > 60_000) seenExecutions.delete(id);
        }
        if (seenExecutions.has(execution.executionId)) {
          sendJson(response, 409, { error: "Execution ID has already been used" } satisfies ApiError);
          return;
        }
        seenExecutions.set(execution.executionId, now);
        sendJson(response, 200, await abortOnDisconnect(response, (signal) => executeQueued(
          execution,
          "shell",
          execution.kernelMode ?? "ephemeral",
          signal,
          () => execution.environmentId
            ? environmentStore?.withRuntime(execution.environmentId, (runtime) => {
                if (signal.aborted) throw new Error("Runner execution aborted before start");
                return executeShell(executorConfig, execution, signal, undefined, gateways, runtime, undefined, environmentStore);
              }) ?? Promise.reject(new Error("Scientific environments are unavailable"))
            : executeShell(executorConfig, execution, signal, undefined, gateways, undefined, undefined, environmentStore),
        )));
        return;
      }
      if (request.method === "POST" && url.pathname === "/execute") {
        const body = await readBody(request);
        const timestamp = request.headers[EXECUTION_TIMESTAMP_HEADER] as string | undefined;
        const signature = request.headers[EXECUTION_SIGNATURE_HEADER] as string | undefined;
        if (!verifyExecutionSignature(config.authToken, timestamp, body, signature)) {
          sendJson(response, 401, { error: "Invalid or expired execution signature" } satisfies ApiError);
          return;
        }
        const execution = JSON.parse(body) as PythonExecutionRequest;
        requireEphemeralExecution(execution);
        await resolveExecutionWorkspace(config, execution);
        managedExecutions.assertResourcesAvailable(execution);
        if ("directAuthorization" in execution) throw new Error("Direct execution requires its dedicated endpoint");
        const now = Date.now();
        for (const [id, seenAt] of seenExecutions) {
          if (now - seenAt > 60_000) seenExecutions.delete(id);
        }
        if (seenExecutions.has(execution.executionId)) {
          sendJson(response, 409, { error: "Execution ID has already been used" } satisfies ApiError);
          return;
        }
        seenExecutions.set(execution.executionId, now);
        sendJson(response, 200, await abortOnDisconnect(response, (signal) => executeQueued(
          execution,
          execution.language ?? "python",
          execution.kernelMode ?? "ephemeral",
          signal,
          () => executePython(executorConfig, execution, signal, environmentStore, undefined, gateways),
        )));
        return;
      }
      sendJson(response, 404, { error: "Not found" } satisfies ApiError);
    } catch (error) {
      logger.error("request_failed", {
        errorMessage: shortErrorMessage(error),
        method: request.method ?? "UNKNOWN",
        path: (request.url ?? "/").split("?", 1)[0] || "/",
      });
      if (response.headersSent) response.destroy();
      else sendJson(response, error instanceof ExecutionManagerError ? error.statusCode : 400, {
        error: error instanceof Error ? error.message : "Runner request failed",
        ...(error instanceof ExecutionManagerError || error instanceof CodedEnvironmentError ? { code: error.code } : {}),
      } satisfies ApiError);
    }
  };
  const server = createServer((request, response) => {
    const work = handleRequest(request, response);
    requestWork.add(work);
    void work.then(() => requestWork.delete(work), () => requestWork.delete(work));
  });
  // Each resource closes in its own step, in this order. Executions come first,
  // so each one is cancelled and recorded while the gateway and the Shell
  // session it may still be using are open. A step that fails does not stop the
  // steps after it.
  registerServerCleanup(server, async () => {
    // A stop is a disconnect for every synchronous request in flight. Each one
    // then aborts its own execution and releases its workspace lease.
    for (const controller of synchronousSignals) controller.abort();
  });
  registerServerCleanup(server, () => managedExecutions.close());
  registerServerCleanup(server, () => shellSessions.close());
  registerServerCleanup(server, async () => {
    // The aborted synchronous executions release their leases before the process may leave.
    for (let waited = 0; activeExecutions.size > 0 && waited < SYNCHRONOUS_DRAIN_MS; waited += 10) {
      await new Promise((done) => setTimeout(done, 10));
    }
  });
  registerServerCleanup(server, async () => {
    while (requestWork.size) await Promise.allSettled([...requestWork]);
  });
  registerServerCleanup(server, () => gateways.close());
  server.once("close", () => { void runServerCleanup(server); });
  return server;
}

/**
 * The startup banner's sandbox-network clause. It must not advertise a boundary
 * the host cannot hold: a proxy-only Runner offers `none` alone, so the
 * allowlist/open sentence is reserved for a capability that lists those modes
 * and says the host enforces them (#2056).
 */
export function sandboxNetworkBanner(capability: SandboxNetworkCapability): string {
  const offered = capability.available
    && capability.modes.includes("domain-allowlist")
    && capability.modes.includes("open")
    // Absence is unknown, never enforced (the schema says so), and this is the
    // line an operator reads first: fail closed when the field is missing.
    && capability.enforced === true;
  return offered
    ? ", domain-allowlist and open available"
    : ` (domain-allowlist unavailable: ${capability.unavailableReason ?? "the host cannot enforce it"})`;
}

/**
 * Which network modes this Runner can actually enforce. `domain-allowlist` and
 * `open` need a host interpreter for the in-sandbox egress bridge on
 * bubblewrap, and the host itself holds the boundary on the other backends.
 *
 * Every agent run reads runner health before it starts, so this only consults
 * the process-wide interpreter probe: no subprocess per request, and no data
 * directory writes. Staging the bridge script stays on the launch path.
 */
export async function sandboxNetworkCapability(
  sandbox: SandboxKind,
  gateways: Pick<EgressGatewayRegistry, "socketPath">,
): Promise<SandboxNetworkCapability> {
  // AppContainer v1 always launches with zero network capabilities (`--no-network`),
  // so the no-network boundary is enforced by the container itself and needs no
  // host egress socket. domain-allowlist/open have no in-container broker yet.
  if (sandbox === "appcontainer") {
    return {
      available: true,
      modes: ["none"],
      enforced: true,
      enforcement: "appcontainer",
      unavailableReason: "The AppContainer sandbox enforces only No network; domain-allowlist and open need an in-container egress broker that is not available yet",
    };
  }
  try {
    // Every egress-enabled execution needs this exact socket layout. Check it
    // before the interpreter probe so /health never advertises a mode whose
    // first command would fail solely because the socket path does not fit.
    assertUnixSocketPathFits(gateways.socketPath("capability"));
  } catch (error) {
    return {
      available: false,
      modes: ["none"],
      unavailableReason: error instanceof Error ? error.message : "The sandbox egress socket path is unavailable",
    };
  }
  // Seatbelt is deny-by-default and only permits the runner-owned loopback
  // proxy port, so the host enforces the boundary.
  if (sandbox === "seatbelt") {
    return { available: true, modes: ["none", "domain-allowlist", "open"], enforced: true, enforcement: "seatbelt" };
  }
  // [windows-desktop] Direct execution launches on the host network: the
  // runner-owned TCP gateway plus proxy environment variables filter only what
  // honours them, and a raw socket leaves unrestricted (#2056). Advertising
  // domain-allowlist/open here claimed a boundary the host does not hold, so
  // only No network is offered and the refusal is stated as the reason.
  if (sandbox === "none") {
    return {
      available: true,
      modes: ["none"],
      enforced: false,
      enforcement: "proxy",
      unavailableReason: "Direct execution has no network namespace or firewall: only clients that honour the runner proxy are "
        + "filtered, so a domain allowlist cannot be enforced. Use a sandboxed Runner for domain-allowlist or open network.",
    };
  }
  try {
    await resolveEgressInterpreter();
    return { available: true, modes: ["none", "domain-allowlist", "open"], enforced: true, enforcement: "namespace" };
  } catch (error) {
    return {
      available: false,
      modes: ["none"],
      unavailableReason: error instanceof Error ? error.message : "The sandbox egress bridge is unavailable",
    };
  }
}

export async function startRunnerServer(config = loadRunnerConfig()): Promise<Server> {
  // AppContainer is the Windows default, but sdbox.exe may be missing or the
  // probe may fail on this host. Rather than locking every execution out with
  // 503, fall back to the direct-execution provider (today's behaviour) and
  // report the AppContainer verdict honestly on /health (`execution`).
  let effectiveConfig = config;
  // Issue #1690 review item 8: the attempted provider and its probe failure
  // must survive the fallback in /health and /execution-capability, instead of
  // the report silently replacing them with `sandbox: "none"`.
  let attemptedSandbox: { provider: "appcontainer"; reason: string } | undefined;
  if (executorSandboxKind(config) === "appcontainer") {
    const probe = await new RunnerReadiness("appcontainer", config.sdboxPath ?? "sdbox.exe").get(true);
    if (!probe.sandboxUsable) {
      const reason = probe.detail ?? probe.reason;
      createOperationalLogger({ category: "runner", dataDir: config.dataDir, service: "runner" })
        .warn("sandbox_provider_fallback", { from: "appcontainer", to: "none", reason });
      console.warn(
        `AppContainer sandbox is not usable on this Runner (${reason}); falling back to direct execution (unsandboxed). `
        + "Set SCIENCE_AGENT_SANDBOX_PROVIDER=none to choose this mode explicitly, or build sdbox.exe with `node scripts/build-sdbox.mjs` and point SCIENCE_AGENT_SDBOX_PATH at it.",
      );
      effectiveConfig = { ...config, sandboxProvider: "none" };
      attemptedSandbox = { provider: "appcontainer", reason };
    }
  }
  config = effectiveConfig;
  const sandbox = executorSandboxKind(config);
  const logger = createOperationalLogger({ category: "runner", dataDir: config.dataDir, service: "runner" });
  const environmentStore = new EnvironmentStore({
    allowedChannels: config.scientificAllowedChannels ?? ["conda-forge"],
    bwrapPath: config.bwrapPath,
    enabled: config.scientificEnvsEnabled === true,
    packageCacheDir: config.scientificPackageCacheDir,
    platform: process.platform,
    provisionerPath: config.provisionerPath,
    root: resolve(config.dataDir, "scientific-envs"),
    runnerVersion: RUNNER_VERSION,
    ...(config.sdboxPath ? { sdboxPath: config.sdboxPath } : {}),
    sandboxProvider: config.sandboxProvider,
    ...(config.seatbeltPath ? { seatbeltPath: config.seatbeltPath } : {}),
  });
  await environmentStore.initialize();
  const readiness = new RunnerReadiness(
    sandbox,
    sandbox === "seatbelt"
      ? config.seatbeltPath ?? "/usr/bin/sandbox-exec"
      : sandbox === "appcontainer"
        ? config.sdboxPath ?? "sdbox.exe"
        : config.bwrapPath,
    // The direct-execution provider still needs a Shell to run run_shell, and
    // which one differs by host: Windows manages m2-bash in its starter
    // environment, POSIX/darwin run the host's /bin/bash (executor's
    // executeHostShell). AppContainer also runs run_shell through that managed
    // m2-bash, so it probes the same contract. Probing it keeps a dead Shell
    // from being advertised as ready and then failing after dispatch (#1696).
    sandbox === "none" || sandbox === "appcontainer"
      ? process.platform === "win32" ? () => environmentStore.shellCapability() : hostShellCapability
      : undefined,
    // W17 (D3 F-C): with the environment store ready, an AppContainer probe
    // also does a real in-container trial run of the interpreter a Shell
    // execution would launch. `sdbox --probe` alone once reported
    // `sandboxUsable=true` on a machine where every run_shell died (user
    // test report defect C). The startup probe above cannot do this — the
    // store is not initialized yet there — so it stays launcher-only and
    // only decides the startup fallback.
    sandbox === "appcontainer" && config.scientificEnvsEnabled === true
      ? async (sdboxExecutable: string) => {
          const runtime = environmentStore.resolveRuntime(undefined, "python");
          // Read grants mirror a real execution (review F32): the prefix
          // (venv root with pyvenv.cfg / conda env root) plus the external
          // runtime roots (linked trees, base interpreter) — exactly the
          // environmentPaths a launch builds. Granting only
          // dirname(interpreterPath) broke venv probes: the container saw a
          // bare base interpreter without the venv prefix (L15).
          const runtimeRoots = [
            runtime.prefixPath,
            ...(runtime.revision.provisioner === "external"
              ? externalRuntimeRoots(runtime.interpreterPath, runtime.prefixPath)
              : []),
          ];
          return await appContainerLiveProbe(sdboxExecutable, runtime.interpreterPath, runtimeRoots);
        }
      : undefined,
  );
  if (attemptedSandbox) readiness.setFallbackFrom(attemptedSandbox.provider, attemptedSandbox.reason);
  const capability = await readiness.get();
  if (!capability.ready) logger.warn("execution_unavailable", { ...capability });
  // A dead managed Shell is not "unavailable" for the Python channel, so the
  // check above cannot fire on that branch — the gap the 10-hour capture in
  // #1108 produced no startup complaint from. It is reported after the starter
  // environment has settled, because on a fresh data dir the probe taken here
  // already says "not configured" and the bootstrap below is about to install
  // it; warning now taught operators to ignore the one line meant to surface a
  // genuinely dead Shell (#1118 review 2, F2).
  const reportDeadManagedShell = async () => {
    const settled = await readiness.get();
    if (settled.shell?.available !== false) return;
    logger.warn("managed_shell_unavailable", {
      runnerInstanceId: settled.instanceId,
      sandbox: settled.sandbox,
      readyFor: settled.readyFor,
      reason: settled.shell.unavailableReason ?? "The managed Shell environment is unavailable",
    });
    console.warn(`Managed Shell unavailable on this Runner: Shell routes will be refused until the starter environment is repaired. Python execution is unaffected. ${settled.shell.unavailableReason ?? ""}`.trim());
  };
  // The operational log is a file. A missing execution dependency is a setup
  // step the operator must take, so it also goes to the starting terminal.
  if (capability.reason === "dependency-unavailable" && capability.detail) console.warn(capability.detail);
  const envProfiles = new SessionEnvProfileStore();
  // A short runtime directory keeps the socket independent of how deep the
  // checkout (and therefore the data directory) happens to be. Resolution is
  // best-effort: `<dataDir>/eg` is the fallback and the gateway still refuses
  // an overlong path before libuv can truncate it.
  const egressSocketRoot = await resolveEgressSocketDirectory({ dataDir: config.dataDir });
  if (egressSocketRoot.source !== "data-directory") {
    logger.info("egress_socket_root", { directory: egressSocketRoot.directory, source: egressSocketRoot.source });
  }
  const egressGateways = new EgressGatewayRegistry(config.dataDir, (event, detail) => {
    logger[event === "allowed" ? "info" : "warn"]("sandbox_network_request", { event, ...detail });
  }, undefined, egressSocketRoot.directory);
  const shellSessionManager = new ShellSessionManager({
    bwrapPath: config.bwrapPath,
    sandboxProvider: config.sandboxProvider,
    sdboxPath: config.sdboxPath,
    seatbeltPath: config.seatbeltPath,
    dataDir: config.dataDir,
    execTimeoutMs: config.execTimeoutMs,
    idleTimeoutMs: config.shellSessionIdleMs ?? config.scientificKernelIdleMs,
    maxOutputBytes: config.maxOutputBytes,
    maxWorkspaceBytes: config.maxWorkspaceBytes,
    maxCpuCores: config.maxCpuCores,
    cpuCoreIds: config.cpuCoreIds,
  }, envProfiles, egressGateways);
  const kernelManager = new KernelManager({
    bwrapPath: config.bwrapPath,
    sandboxProvider: config.sandboxProvider,
    sdboxPath: config.sdboxPath,
    seatbeltPath: config.seatbeltPath,
    dataDir: config.dataDir,
    execTimeoutMs: config.execTimeoutMs,
    idleTimeoutMs: config.scientificKernelIdleMs,
    maxOutputBytes: config.maxOutputBytes,
    maxWorkspaceBytes: config.maxWorkspaceBytes,
    maxCpuCores: config.maxCpuCores,
    cpuCoreIds: config.cpuCoreIds,
  }, environmentStore, (sessionId, agentId, permissionEpochId) => (
    envProfiles.get(sessionId, agentId, permissionEpochId)
  ), egressGateways);
  const server = createRunnerServer(
    config,
    environmentStore,
    kernelManager,
    shellSessionManager,
    envProfiles,
    // `undefined` keeps the parameter default: the broker this server builds itself.
    undefined,
    egressGateways,
    readiness,
  );
  registerServerCleanup(server, () => kernelManager.close());
  server.once("close", () => { void runServerCleanup(server); });
  if (config.socketPath) {
    // A stale socket file from a killed runner would make bind fail; only this
    // product writes into the directory it hands out, so removing it is safe.
    await mkdir(dirname(config.socketPath), { mode: 0o700, recursive: true });
    await rm(config.socketPath, { force: true });
  }
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    const ready = (): void => {
      server.off("error", reject);
      resolveListen();
    };
    if (config.socketPath) server.listen(config.socketPath, ready);
    else server.listen(config.port, config.host, ready);
  });
  const socketPath = config.socketPath;
  if (socketPath) {
    await chmod(socketPath, 0o600);
    // A stale socket file would make the next start's bind fail; only this
    // product writes into the directory it hands out.
    server.once("close", () => { void rm(socketPath, { force: true }); });
    logger.info("service_started", { socketPath });
    console.log(`ScienceDiscovery runner listening on unix:${socketPath}`);
  } else {
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : config.port;
    logger.info("service_started", { host: config.host, port });
    console.log(`ScienceDiscovery runner listening on http://${config.host}:${port}`);
  }
  // A service stop arrives as a signal. With no handler the process simply
  // left: executions stayed `running`, and the next start could not tell whether
  // their processes were still alive, so it quarantined the workspace while a
  // writer might still have been in it (#2278). The stop now cancels them the
  // way a request to cancel does, records each outcome, and only then exits.
  // A socket-mode runner is tied to the SSH session that started it, and that
  // session ends with a hangup rather than a graceful stop, so it stops on one.
  let stopping = false;
  const stopHandlers = (socketPath ? ["SIGHUP", "SIGINT", "SIGTERM"] : ["SIGINT", "SIGTERM"] as const)
    .map((signal) => {
      const handler = (): void => {
        if (stopping) return;
        stopping = true;
        logger.info("service_shutdown_started", { signal });
        // Nothing else may submit through the socket from here on.
        if (socketPath) rmSync(socketPath, { force: true });
        const deadline = setTimeout(() => {
          logger.error("service_shutdown_timed_out", { signal, timeoutMs: RUNNER_SHUTDOWN_GRACE_MS });
          process.exit(1);
        }, RUNNER_SHUTDOWN_GRACE_MS);
        void stopRunnerServer(server).then(() => {
          clearTimeout(deadline);
          logger.info("service_shutdown_completed", { signal });
          process.exit(0);
        }, (error: unknown) => {
          clearTimeout(deadline);
          logger.error("service_shutdown_failed", { errorMessage: shortErrorMessage(error), signal });
          process.exit(1);
        });
      };
      process.on(signal, handler);
      return { handler, signal };
    });
  // A server that was closed by its caller, as tests do, leaves no handler behind.
  server.once("close", () => {
    for (const { handler, signal } of stopHandlers) process.off(signal, handler);
  });
  // F10.6p: heartbeat. The runner is a single event loop; a field incident
  // (2026-10-19) left it listening but never answering — alive on the port,
  // frozen inside — and nothing in its log showed when it stopped making
  // progress. A periodic line timestamps the freeze for exactly that case.
  const startedAt = Date.now();
  const heartbeat = setInterval(() => {
    logger.info("runner_heartbeat", { uptimeMs: Date.now() - startedAt });
  }, 60_000);
  heartbeat.unref();
  const workspaceLabel = config.maxWorkspaceBytes === 0
    ? "unlimited"
    : `${config.maxWorkspaceBytes} bytes`;
  const outputLabel = config.maxOutputBytes === 0
    ? "unlimited (no truncation)"
    : `${config.maxOutputBytes} bytes (truncate)`;
  const cpuLabel = (config.cpuCoreIds?.length ?? 0) > 0
    ? `cores ${formatCpuIdList(config.cpuCoreIds!)}`
    : (config.maxCpuCores ?? 0) > 0
      ? `first ${config.maxCpuCores} allowed cores`
      : "unlimited";
  const sandboxNetwork = await sandboxNetworkCapability(sandbox, egressGateways);
  console.log(
    `Sandbox: ${sandbox} (${RUNNER_VERSION}); sandbox network access: default none`
    + sandboxNetworkBanner(sandboxNetwork)
    + `; CPU affinity: ${cpuLabel}; no cgroup CPU/memory quotas; `
    + `workspace quota: ${workspaceLabel}; output budget: ${outputLabel}; `
    + `runner execution timeout bound: ${config.execTimeoutMs === 0 ? "none" : `${config.execTimeoutMs / 1000}s`}`
    + " (a request's Execution timeout applies too; the stricter one wins)",
  );
  if (config.scientificEnvsEnabled === true) {
    // The probe above runs before this bootstrap, so a first launch reports an
    // unprovisioned Shell as dead. Report once the bootstrap settles, and also
    // when it fails — the failure is its own line, and a Shell that is still
    // dead after it is exactly the state this warning exists for.
    void environmentStore.setupManagedEnvironments()
      .then(reportDeadManagedShell)
      .catch(async (error) => {
        logger.warn("scientific_environment_bootstrap_failed", { errorMessage: shortErrorMessage(error) });
        await reportDeadManagedShell();
      });
  } else {
    // Nothing will install the Shell on this deployment, so the probe taken at
    // startup is final.
    void reportDeadManagedShell();
  }
  return server;
}

const isMain = process.argv[1] ? fileURLToPath(import.meta.url) === resolve(process.argv[1]) : false;
if (isMain) {
  startRunnerServer().catch((error: unknown) => {
    try {
      const config = loadRunnerConfig();
      createOperationalLogger({ category: "runner", dataDir: config.dataDir, service: "runner" })
        .error("service_start_failed", { errorMessage: shortErrorMessage(error) });
    } catch {
      // Invalid logging configuration must not hide the original startup error.
    }
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
