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
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { constants, existsSync, accessSync } from "node:fs";
import { access, chmod, copyFile, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, resolve, sep } from "node:path";
import { promisify } from "node:util";

import type {
  Environment,
  EnvironmentLocalWheel,
  EnvironmentPackageManager,
  EnvironmentRevision,
  ExternalEnvironmentCapability,
  ExternalEnvironmentDetails,
  ExternalEnvironmentValidationResult,
  RunnerExecutionCapability,
  ScientificEnvironmentSetup,
  ScientificEnvsCapability,
  ScientificLanguage,
} from "@sciencediscovery/schema";
import {
  ENVIRONMENT_PACKAGE_SOURCE_PRESETS,
  externalEnvironmentSupport,
  externalUrl,
  normalizePipIndexUrl,
  STARTER_BOOTSTRAP_ATTEMPTS,
  STARTER_BOOTSTRAP_COMMAND_TIMEOUT_MS,
  STARTER_BOOTSTRAP_RETRY_BASE_MS,
  STARTER_BOOTSTRAP_RETRY_MAX_MS,
} from "@sciencediscovery/schema";

import {
  externalEnvironmentInventory,
  externalEnvironmentProvenanceId,
  externalEnvironmentRevisionId,
  externalEnvironmentSnapshot,
  externalEnvironmentSnapshotRef,
  externalHostEnvironment,
  externalPathKey,
  externalPlatformName,
  externalRuntimeRoots,
  probeExternalEnvironment,
} from "./external-environment.js";
import { appContainerShellUtilitiesProbe } from "./readiness.js";

import micromambaManifest from "./micromamba-releases.json" with { type: "json" };
import { EnvironmentAccess } from "./environment-access.js";
import {
  MAX_PATH_USABLE,
  PathBudgetExceededError,
  defaultPackageCacheRoot,
  describePathBudgetProblems,
  environmentDirectoryName,
  inspectPathBudget,
  looksLikePathLengthFailure,
  revisionDirectoryName,
  windowsLongPathsEnabled,
} from "./environment-paths.js";
// [windows-desktop] win-64 binary name (.exe), conda interpreter layout
// and rename retry live in the platform adaptation layer ().
import { condaActivationPaths, environmentInterpreterPath, environmentShellPath, environmentShellUtilityPath, micromambaBinaryName, packageInstallGuidance, renameReplace, starterPackages } from "./platform/index.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { withProxyFetch, proxyProcessEnvironment, redactNetworkError, type NetworkProxy } from "@sciencediscovery/network";

const execFileAsync = promisify(execFile);
const CATALOG_VERSION = 1;
const EXTERNAL_CATALOG_VERSION = 1;
const MANAGED_MICROMAMBA_VERSION = micromambaManifest.version;
const MANAGED_MICROMAMBA_BASE_URL = `${micromambaManifest.baseUrl}/${MANAGED_MICROMAMBA_VERSION}`;
const MANAGED_MICROMAMBA_RELEASES = micromambaManifest.releases;
const MANAGED_MICROMAMBA_DARWIN_RELEASES = micromambaManifest.darwinReleases;
// [windows-desktop] pinned win-64 release ( — win32 was refused).
const MANAGED_MICROMAMBA_WIN32_RELEASES = micromambaManifest.win32Releases;
const MAX_PROVISIONER_BYTES = 64 * 1024 * 1024;
/** One provisioner download; long enough for a slow mirror, short enough to fail. */
const MANAGED_PROVISIONER_TIMEOUT_MS = 120_000;
/** A transient release-host failure is retried this many times in total. */
const MANAGED_PROVISIONER_ATTEMPTS = 4;
/** First retry wait; each later wait doubles, jittered and capped below. */
const MANAGED_PROVISIONER_RETRY_BASE_MS = 1_000;
const MANAGED_PROVISIONER_RETRY_MAX_MS = 8_000;
/** Longest redacted per-attempt retry diagnostic kept in setup progress. */
const STARTER_BOOTSTRAP_RETRY_ERROR_LIMIT = 500;
/**
 * Transport failures that say "try again shortly", not "this host can never
 * work". DNS/name errors are excluded so a wrong mirror fails after one
 * attempt instead of hiding behind minutes of backoff.
 */
const RETRYABLE_NETWORK_CODES = new Set([
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "ETIMEDOUT",
  "ECONNRESET",
  "ECONNABORTED",
  "EPIPE",
  "EAI_AGAIN",
  "ENETDOWN",
  "ENETUNREACH",
  "EHOSTUNREACH",
]);
/** Solver, permission and disk failures are never fixed by retrying. */
const PERMANENT_PROVISIONING_FAILURE = /PackagesNotFoundError|nothing provides|UnsatisfiableError|dependency conflict|package conflict|No space left on device|ENOSPC|Permission denied|EACCES|Read-only file system|EROFS|ChecksumMismatchError|CondaVerificationError/iu;
/** A package-channel transcript that means the network, not the request, failed. */
// libmamba/curl phrases observed from the pinned 2.8.1 create path. The
// `Transfer finalized, status:` shape is how libmamba reports an HTTP status,
// and curl reports transport failures through `Download error (<code>)`.
//
// A mirror answers 403 when it rate-limits or refuses an egress (TUNA does
// this to overseas cloud IPs). A fresh attempt can clear that, while leaving
// 403 out makes one blip fail the whole shard. Solver/disk stay permanent.
const NETWORK_PROVISIONING_FAILURE = /HTTP\s+(?:000|403|408|429|5\d\d)|Transfer finalized,\s*status:\s*(?:403|408|429|5\d\d)|Download error \((?:6|7|28|35|56)\)|UND_ERR_[A-Z_]+|ECONNRESET|ECONNABORTED|ETIMEDOUT|EPIPE|ENETUNREACH|EHOSTUNREACH|EAI_AGAIN|SocketTimeout|ConnectTimeout|ReadTimeout|Connection (?:failed|refused|timed out|reset|aborted)|Could not connect to server|Failed to connect to|Timeout was reached|Temporary failure in name resolution|Network is unreachable|RemoteDisconnected|IncompleteRead|Max retries exceeded|Failed to establish a new connection|TLS handshake timeout|SSL connection timeout|Could not resolve host|Failed to download/iu;
const BUILT_IN_CONDA_CHANNELS = new Set<string>(
  ENVIRONMENT_PACKAGE_SOURCE_PRESETS.flatMap((preset) => [...preset.condaChannels]),
);
const MANAGED_SHELL_UTILITIES = ["cat", "grep", "head", "sed", "tail", "wc"] as const;
/**
 * W19: tools the AppContainer shell (cmd.exe semantics through the F-B python
 * wrapper) can really execute. MSYS2 utilities cannot start inside the
 * container (W15), so the Windows-native equivalents are listed and each is
 * verified **inside the container** (W21) through the same wrapper a
 * dispatched run_shell launches before it is reported. The canonical list and
 * the probe live in readiness.ts (`appContainerShellUtilitiesProbe`).
 *
 * `dir` joins the list (W24): its volume-root query (GetVolumeInformationW)
 * is denied by the container's directory-scoped ACLs, so on the current
 * launcher it is honestly reported as unavailable — the model sees the
 * omission in the capability list and avoids the command, instead of hitting
 * "access denied" at dispatch time.
 */
const APP_CONTAINER_SHELL_UTILITIES = ["echo", "type", "findstr", "where", "sort", "more", "dir"] as const;
/** W19 review: cache the AppContainer utility probe so readiness polls don't respawn every call. */
const APP_CONTAINER_SHELL_PROBE_TTL_MS = 60_000;
/** Longest provisioning transcript kept in a capability payload (#1108 criterion 8). */
const MANAGED_SHELL_REASON_LIMIT = 1200;
// [windows-desktop] starter specs are platform-dispatched (win32 uses
// matplotlib-base, see platform/win32.ts ). POSIX list unchanged.

interface EnvironmentCatalog {
  environments: Environment[];
  revisions: EnvironmentRevision[];
  version: typeof CATALOG_VERSION;
}

interface ProvisionedPackage {
  build_string?: string;
  name?: string;
  version?: string;
  channel?: string;
  url?: string;
  sha256?: string;
  md5?: string;
}

interface ProvisionedPackageListEnvelope {
  packages?: unknown;
}

export type ProvisionerExecutor = (
  provisionerPath: string,
  arguments_: string[],
  jobId: string,
  environment?: NodeJS.ProcessEnv,
) => Promise<string>;
export type ProvisionerInstaller = (destination: string) => Promise<void>;

export interface EnvironmentStoreConfig {
  allowedChannels: string[];
  /** Linux bubblewrap executable; the external save-time probe runs inside it. */
  bwrapPath?: string;
  enabled: boolean;
  packageCacheDir?: string;
  platform?: string;
  provisionerPath?: string;
  root: string;
  runnerVersion: string;
  /**
   * Windows AppContainer launcher (sdbox.exe); the W21 in-container utility
   * probe launches it exactly like a dispatched shell execution. Absent on
   * POSIX providers, where no AppContainer path exists.
   */
  sdboxPath?: string;
  /** Resolved sandbox provider; capability follows the provider actually in use. */
  sandboxProvider?: "bubblewrap" | "seatbelt" | "appcontainer" | "none";
  /** macOS sandbox-exec; defaults to /usr/bin/sandbox-exec. */
  seatbeltPath?: string;
}

export interface EnvironmentRuntime {
  environment: Environment;
  interpreterPath: string;
  prefixPath: string;
  revision: EnvironmentRevision;
  /**
   * Always false in production. Execution mounts every prefix read-only so
   * ordinary code cannot rewrite the interpreter a later install would run on
   * the host; the switch exists only for tests that prove the bind argument.
   */
  writable?: boolean;
}

/**
 * Where the pinned micromamba release is fetched from.
 *
 * An installation whose machines cannot reach the upstream release host points
 * this at a mirror serving the same file names. The pinned SHA-256 is still
 * enforced, so a mirror can host the release but cannot change it.
 */
export function managedMicromambaBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.SCIENCE_AGENT_MICROMAMBA_BASE_URL?.trim().replace(/\/+$/, "");
  return configured || MANAGED_MICROMAMBA_BASE_URL;
}

/** Where a Runner keeps the managed provisioner inside its data directory. */
export function managedProvisionerPath(dataDir: string): string {
  return resolve(dataDir, "scientific-envs", "bin", micromambaBinaryName);
}

export function managedMicromambaRelease(
  architecture: string = process.arch,
  platform: string = process.platform,
  env: NodeJS.ProcessEnv = process.env,
) {
  const releases = platform === "linux"
    ? MANAGED_MICROMAMBA_RELEASES
    : platform === "darwin"
      ? MANAGED_MICROMAMBA_DARWIN_RELEASES
      : platform === "win32" ? MANAGED_MICROMAMBA_WIN32_RELEASES : undefined;
  if (!releases) throw new Error(`Managed micromamba installation is unavailable for platform ${platform}`);
  const release = releases[architecture as keyof typeof releases];
  if (!release) {
    throw new Error(`Managed micromamba installation is unavailable for architecture ${architecture}`);
  }
  return {
    ...release,
    url: `${managedMicromambaBaseUrl(env)}/${release.filename}`,
    version: MANAGED_MICROMAMBA_VERSION,
  };
}

/**
 * Which step of the provisioner install failed. The three have nothing in
 * common for whoever has to fix them — an unreachable host, a mirror serving
 * something else, and a data directory the Runner cannot write are different
 * problems — so the guidance differs and the caller must be able to tell them
 * apart without parsing a message.
 */
export type ManagedProvisionerFailure = "download" | "verify" | "write";

/** The pinned facts a provisioner install needs; exported so a test can drive
 * real retries with fixture bytes whose hash it controls. */
export interface ManagedProvisionerRelease {
  sha256: string;
  url: string;
  version?: string;
}

export interface ManagedProvisionerRetryOptions {
  attempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  random?: () => number;
  sleep?: (delayMs: number) => Promise<void>;
}

/** A store error whose code survives the API boundary for a readable message. */
export class CodedEnvironmentError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = "CodedEnvironmentError";
  }
}

export class ReadOnlyEnvironmentError extends CodedEnvironmentError {
  constructor() {
    super("Starter environments are read-only; create a task environment first", "ENVIRONMENT_READ_ONLY");
  }
}

export class ManagedProvisionerError extends Error {
  readonly failure: ManagedProvisionerFailure;
  /** The release the Runner tried to install, so the message can name it. */
  readonly url: string;

  constructor(failure: ManagedProvisionerFailure, url: string, detail: string, cause?: unknown) {
    super(failure === "download"
      ? `Could not download the micromamba provisioner from ${url}: ${detail}`
      : failure === "verify"
        ? `The micromamba provisioner downloaded from ${url} is not the pinned release: ${detail}`
        : `Could not install the micromamba provisioner: ${detail}`, cause === undefined ? undefined : { cause });
    this.name = "ManagedProvisionerError";
    this.failure = failure;
    this.url = url;
  }
}

/** Internal marker: only network-class download failures may be retried. */
class RetryableManagedProvisionerError extends ManagedProvisionerError {}

function isRetryableTransportFailure(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && !seen.has(current)) {
    seen.add(current);
    const candidate = current as { code?: unknown; name?: unknown; cause?: unknown };
    if (candidate.name === "AbortError" || candidate.name === "TimeoutError") return true;
    if (typeof candidate.code === "string" && RETRYABLE_NETWORK_CODES.has(candidate.code)) return true;
    current = candidate.cause;
  }
  return false;
}

/** Bounded, jittered exponential wait: half the window is reserved so two
 * Runners sharing an egress do not retry in lockstep. */
function retryDelayMs(attempt: number, baseDelayMs: number, maxDelayMs: number, random: () => number): number {
  const ceiling = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, attempt - 1));
  return Math.round(ceiling / 2 + random() * ceiling / 2);
}

function sleepMs(delayMs: number): Promise<void> {
  return delayMs <= 0 ? Promise.resolve() : new Promise((resolveSleep) => setTimeout(resolveSleep, delayMs));
}

/**
 * A failed micromamba command is retried only when its transcript describes a
 * network problem. "No space left on device" and an unsolvable package spec
 * are permanent: retrying them would just delay the same error by minutes.
 */
function isRetryableStarterFailure(error: unknown): boolean {
  const output = error as {
    code?: unknown;
    killed?: unknown;
    message?: unknown;
    signal?: unknown;
    stderr?: unknown;
    stdout?: unknown;
  };
  const text = [output.message, output.stdout, output.stderr]
    .filter((part): part is string => typeof part === "string")
    .join("\n");
  if (PERMANENT_PROVISIONING_FAILURE.test(text)) return false;
  // execFile raises this for a command whose output exceeded maxBuffer. The
  // next attempt would produce the same oversized transcript.
  if (output.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return false;
  // executeEnvironmentCommand kills a command that reaches its command timeout
  // with SIGTERM. A channel that stops delivering is the common way to get
  // there, so a fresh prefix and a fresh command budget are worth trying.
  if (output.killed === true && output.signal === "SIGTERM") return true;
  if (typeof output.code === "string" && RETRYABLE_NETWORK_CODES.has(output.code)) return true;
  return NETWORK_PROVISIONING_FAILURE.test(text || String(error));
}

/**
 * What actually went wrong underneath a failed `fetch`.
 *
 * Node reports every transport failure as `TypeError: fetch failed` and keeps
 * the real reason — DNS, refused connection, TLS, timeout — in `cause`, often
 * nested a level deeper. Reporting only the top-level message is what made an
 * unreachable release host indistinguishable from a broken proxy or an expired
 * certificate, so the chain is walked and the first thing with substance wins.
 */
export function describeFetchFailure(error: unknown): string {
  const seen = new Set<unknown>();
  let current: unknown = error;
  const parts: string[] = [];
  while (current && !seen.has(current)) {
    seen.add(current);
    const candidate = current as { code?: unknown; errno?: unknown; message?: unknown; name?: unknown; cause?: unknown };
    if (candidate.name === "AbortError" || candidate.name === "TimeoutError") {
      return `the download timed out after ${MANAGED_PROVISIONER_TIMEOUT_MS / 1000}s`;
    }
    if (typeof candidate.code === "string") parts.push(candidate.code);
    if (typeof candidate.message === "string" && candidate.message && candidate.message !== "fetch failed") {
      parts.push(candidate.message);
    }
    current = candidate.cause;
  }
  // Keep the first concrete reason; the rest of the chain repeats it.
  return parts.find((part) => part !== "fetch failed") ?? "the connection failed";
}

/**
 * [windows-desktop] append platform guidance to a failed package
 * install when the platform layer recognizes a "package not found" solver
 * error. Non-Error values and non-matching messages pass through unchanged.
 */
export function withPackageInstallGuidance(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const guidance = packageInstallGuidance(error.message);
  if (!guidance) return error;
  return new Error(`${error.message}\n${guidance}`, { cause: error });
}

export async function installManagedMicromamba(
  destination: string,
  fetcher?: typeof fetch,
  architecture: string = process.arch,
  platform: string = process.platform,
): Promise<void> {
  if (!fetcher) return withProxyFetch({ mode: "environment" }, fetcher => installManagedMicromamba(destination, fetcher, architecture, platform));
  const release = managedMicromambaRelease(architecture, platform);
  await installManagedProvisioner(destination, release, fetcher);
}

/**
 * Download, verify and atomically place one provisioner release.
 *
 * Every attempt owns its own AbortController and 120 s timer: a timer shared
 * by the whole operation would abort a late retry exactly when the network
 * had recovered. Verification and the write stay single-shot — retrying a
 * SHA-256 mismatch or an unwritable data directory cannot change the answer.
 */
export async function installManagedProvisioner(
  destination: string,
  release: ManagedProvisionerRelease,
  fetcher: typeof fetch,
  options: ManagedProvisionerRetryOptions = {},
): Promise<void> {
  const attempts = Math.max(1, options.attempts ?? MANAGED_PROVISIONER_ATTEMPTS);
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? MANAGED_PROVISIONER_RETRY_BASE_MS);
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? MANAGED_PROVISIONER_RETRY_MAX_MS);
  const random = options.random ?? Math.random;
  const sleep = options.sleep ?? sleepMs;
  for (let attempt = 1; ; attempt++) {
    try {
      await installManagedProvisionerAttempt(destination, release, fetcher);
      return;
    } catch (error) {
      if (!(error instanceof RetryableManagedProvisionerError) || attempt >= attempts) throw error;
      await sleep(retryDelayMs(attempt, baseDelayMs, maxDelayMs, random));
    }
  }
}

async function installManagedProvisionerAttempt(
  destination: string,
  release: ManagedProvisionerRelease,
  fetcher: typeof fetch,
): Promise<void> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), MANAGED_PROVISIONER_TIMEOUT_MS);
  const temporary = `${destination}.${process.pid}.${randomUUID()}.download`;
  try {
    let response: Response;
    try {
      response = await fetcher(release.url, { redirect: "follow", signal: controller.signal });
    } catch (error) {
      const detail = describeFetchFailure(error);
      throw isRetryableTransportFailure(error)
        ? new RetryableManagedProvisionerError("download", release.url, detail, error)
        : new ManagedProvisionerError("download", release.url, detail, error);
    }
    if (!response.ok) {
      const detail = `the server answered HTTP ${response.status}`;
      throw response.status === 429 || response.status >= 500
        ? new RetryableManagedProvisionerError("download", release.url, detail)
        : new ManagedProvisionerError("download", release.url, detail);
    }
    const declaredLength = Number(response.headers.get("content-length") ?? "0");
    if (declaredLength > MAX_PROVISIONER_BYTES) {
      throw new ManagedProvisionerError("verify", release.url,
        `the release is larger than the ${MAX_PROVISIONER_BYTES} byte limit`);
    }
    let bytes: Buffer;
    try {
      bytes = Buffer.from(await response.arrayBuffer());
    } catch (error) {
      const detail = describeFetchFailure(error);
      throw isRetryableTransportFailure(error)
        ? new RetryableManagedProvisionerError("download", release.url, detail, error)
        : new ManagedProvisionerError("download", release.url, detail, error);
    }
    if (!bytes.length || bytes.length > MAX_PROVISIONER_BYTES) {
      throw new ManagedProvisionerError("verify", release.url, `the download is ${bytes.length} bytes`);
    }
    const hash = createHash("sha256").update(bytes).digest("hex");
    if (hash !== release.sha256) {
      throw new ManagedProvisionerError("verify", release.url,
        `expected SHA-256 ${release.sha256}, got ${hash}`);
    }
    try {
      await mkdir(resolve(destination, ".."), { recursive: true });
      await writeFile(temporary, bytes, { flag: "wx", mode: 0o700 });
      await chmod(temporary, 0o700);
      await renameReplace(temporary, destination);
    } catch (error) {
      throw new ManagedProvisionerError("write", release.url,
        `${destination} could not be written: ${(error as NodeJS.ErrnoException).code ?? String(error)}`, error);
    }
  } finally {
    clearTimeout(timeout);
    // Cleanup must not mask the write error it is cleaning up after: an
    // unwritable destination can also make the temporary path unreachable.
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

function safeName(value: string, label: string): string {
  const normalized = value.trim().replace(/\s+/g, " ");
  if (!normalized || normalized.length > 80 || !/^[a-zA-Z0-9][a-zA-Z0-9 ._-]*$/.test(normalized)) {
    throw new Error(`${label} must be 1-80 safe display characters`);
  }
  return normalized;
}

function safePackage(value: string): string {
  const normalized = value.trim();
  if (!normalized || normalized.length > 160 || !/^[a-zA-Z0-9_.:+-]+(?:[<>=!~][a-zA-Z0-9_.:+*!<>=~-]+)?$/.test(normalized)) {
    throw new Error(`Invalid package specification: ${value}`);
  }
  return normalized;
}

function isLocalWheelPath(value: string): boolean {
  return value.toLowerCase().endsWith(".whl");
}

function wheelDistribution(filename: string): Pick<EnvironmentLocalWheel, "distribution" | "version"> {
  const fields = filename.slice(0, -4).split("-");
  if (fields.length < 5 || !fields[0] || !fields[1]) return {};
  return { distribution: fields[0].replaceAll("_", "-"), version: fields[1] };
}

function parseProvisionedPackageList(listOutput: string): ProvisionedPackage[] {
  const parsed = JSON.parse(listOutput || "[]") as unknown;
  const listed = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as ProvisionedPackageListEnvelope).packages)
      ? (parsed as ProvisionedPackageListEnvelope).packages
      : undefined;
  if (!listed) throw new Error("Provisioner package list must be a JSON array or an object with a packages array");
  return listed as ProvisionedPackage[];
}

async function fileSha256(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

function mergeLocalWheels(...groups: Array<readonly EnvironmentLocalWheel[] | undefined>): EnvironmentLocalWheel[] {
  const wheels = new Map<string, EnvironmentLocalWheel>();
  for (const wheel of groups.flatMap((group) => group ?? [])) {
    wheels.set(`${wheel.content.hash}:${wheel.sourcePath}`, wheel);
  }
  return [...wheels.values()].toSorted((left, right) => left.sourcePath.localeCompare(right.sourcePath));
}

function uniqueSorted(values: string[]): string[] {
  return [...new Set(values)].toSorted();
}

function emptyCatalog(): EnvironmentCatalog {
  return { environments: [], revisions: [], version: CATALOG_VERSION };
}

/** External environment commands must fail before the gateway's default idle deadline. */
export async function executeEnvironmentCommand(executable: string, args: string[], environment: NodeJS.ProcessEnv,
  timeoutMs = STARTER_BOOTSTRAP_COMMAND_TIMEOUT_MS): Promise<string> {
  const result = await execFileAsync(executable, args, { encoding: "utf8", env: environment,
    timeout: timeoutMs, killSignal: "SIGTERM", maxBuffer: 8 * 1024 * 1024 });
  return result.stdout;
}

export class EnvironmentStore {
  private catalog = emptyCatalog();
  private externalEnvironments: Environment[] = [];
  private externalIsolationAvailable = false;
  private readonly pendingExternalValidations = new Map<string, Promise<ExternalEnvironmentValidationResult>>();
  private initialized = false;
  private readonly catalogPath: string;
  private readonly externalCatalogPath: string;
  private readonly platform: string;
  /** Where packages are extracted; `CONDA_PKGS_DIRS` for every provisioner call. */
  private readonly packagesRoot: string | undefined;
  private readonly revisionsRoot: string;
  private readonly snapshotsRoot: string;
  private readonly wheelsRoot: string;
  private readonly provisioner: ProvisionerExecutor;
  private readonly provisionerInstaller: ProvisionerInstaller;
  private provisionerPath: string;
  private setupState: ScientificEnvironmentSetup["state"];
  private setupPhase: ScientificEnvironmentSetup["phase"];
  private setupMessage: string;
  private setupStartedAt: string | null = null;
  private setupCompletedAt: string | null = null;
  private setupUpdatedAt = new Date().toISOString();
  private setupComponents: ScientificEnvironmentSetup["components"];
  private setupPromise?: Promise<ScientificEnvironmentSetup>;
  private mutationTail: Promise<void> = Promise.resolve();
  private readonly runtimeAccess = new EnvironmentAccess();
  private lastSetupError?: string;
  private starterUpgradeNotice?: string;
  private readonly proxyContext = new AsyncLocalStorage<NetworkProxy>();
  private get networkProxy(): NetworkProxy { return this.proxyContext.getStore() ?? { mode: "environment" }; }

  /** Snapshot per operation, including background setup; never persist credentials. */
  withNetworkProxy<T>(proxy: NetworkProxy | undefined, action: () => T): T {
    return this.proxyContext.run(proxy ?? { mode: "environment" } as const, action);
  }

  constructor(
    private readonly config: EnvironmentStoreConfig,
    provisioner?: ProvisionerExecutor,
    provisionerInstaller?: ProvisionerInstaller,
  ) {
    this.catalogPath = resolve(config.root, "catalog.json");
    this.externalCatalogPath = resolve(config.root, "external-environments.json");
    this.platform = config.platform ?? process.platform;
    this.revisionsRoot = resolve(config.root, "revisions");
    this.snapshotsRoot = resolve(config.root, "snapshots");
    this.wheelsRoot = resolve(config.root, "wheels");
    this.provisionerPath = config.provisionerPath ?? resolve(config.root, "bin", micromambaBinaryName);
    // The cache root is the operator's only lever on the Windows path budget, so
    // it is resolved once and never inferred from the data directory again
    // (#1104). A configured directory keeps its documented offline meaning;
    // the platform default only relocates, it does not restrict channels.
    this.packagesRoot = config.packageCacheDir ?? defaultPackageCacheRoot(config.platform ?? process.platform, process.env);
    this.setupState = config.enabled ? "not-configured" : "disabled";
    this.setupPhase = config.enabled ? "pending" : "disabled";
    this.setupMessage = config.enabled
      ? "Python base environment is waiting to be installed"
      : "Scientific environments are disabled by configuration";
    const initialComponentState = config.enabled ? "not-configured" : "disabled";
    const initialComponentPhase = config.enabled ? "pending" : "disabled";
    this.setupComponents = {
      conda: this.createSetupComponent(
        initialComponentState,
        initialComponentPhase,
        config.enabled ? "Conda environments are waiting for the Python base" : "Conda environments are disabled by configuration",
      ),
      micromamba: this.createSetupComponent(
        initialComponentState,
        initialComponentPhase,
        config.enabled ? "micromamba is waiting to be checked or installed" : "micromamba is disabled by configuration",
      ),
    };
    this.provisionerInstaller = provisionerInstaller ?? ((destination) => withProxyFetch(this.networkProxy,
      fetcher => installManagedMicromamba(destination, fetcher)));
    this.provisioner = provisioner ?? (async (provisionerPath, arguments_, _jobId, environment) => {
      // Same bounded runner as every other external command: micromamba, conda and
      // pip have to fail before the gateway's idle deadline instead of hanging.
      return executeEnvironmentCommand(provisionerPath, arguments_, {
        ...(environment ?? proxyProcessEnvironment(this.networkProxy)),
        MAMBA_ROOT_PREFIX: resolve(config.root, "provisioner"),
        ...(this.packagesRoot ? { CONDA_PKGS_DIRS: this.packagesRoot } : {}),
      });
    });
  }

  get capability(): ScientificEnvsCapability {
    if (!this.config.enabled) {
      return {
        available: false,
        enabled: false,
        external: this.externalCapability,
        languages: [],
        provisioner: null,
        startersReady: false,
        unavailableReason: "Scientific environments are disabled by configuration",
      };
    }
    const pythonBaseReady = this.catalog.environments.some((environment) => environment.id === "starter-python");
    const languages = (["python", "r"] as const)
      .filter((language) => this.catalog.environments.some((environment) => environment.id === `starter-${language}`));
    return {
      available: this.initialized && this.setupState === "ready" && pythonBaseReady,
      enabled: true,
      external: this.externalCapability,
      languages,
      provisioner: this.setupState === "ready" ? basename(this.provisionerPath) : null,
      startersReady: pythonBaseReady,
      ...(!this.initialized || this.setupState !== "ready" || !pythonBaseReady
        ? { unavailableReason: this.lastSetupError ?? "Scientific environments are not configured; install them in System Settings" }
        : {}),
    };
  }

  get externalCapability(): ExternalEnvironmentCapability {
    if (!this.config.enabled) {
      return { ...externalEnvironmentSupport(this.platform), reason: "Scientific environments are disabled by configuration", supported: false };
    }
    if (!this.initialized) {
      return { ...externalEnvironmentSupport(this.platform), reason: "The Runner is still starting", supported: false };
    }
    const support = externalEnvironmentSupport(this.platform);
    // Linux promises read-only reuse through bubblewrap and macOS through
    // Seatbelt; each needs its own sandbox executable. Windows (AppContainer,
    // issue #1690) does not mount an external prefix read-only, so its
    // capability says readOnlyEnforced:false up front and needs no probe here.
    if (support.supported && support.readOnlyEnforced && !this.externalIsolationAvailable) {
      return {
        ...support,
        readOnlyEnforced: false,
        reason: this.config.sandboxProvider === "none"
          ? "External environments require a sandbox provider; this Runner uses direct execution"
          : this.platform === "darwin"
            ? "External environments require seatbelt (sandbox-exec) on this Runner"
            : "External environments require a usable bubblewrap sandbox on this Runner",
        supported: false,
      };
    }
    return support;
  }

  private async commandAvailable(command: string | undefined): Promise<boolean> {
    if (!command) return false;
    if (isAbsolute(command)) {
      return await access(command, constants.X_OK).then(() => true, () => false);
    }
    for (const directory of (process.env.PATH ?? "").split(delimiter)) {
      if (!directory) continue;
      if (await access(resolve(directory, command), constants.X_OK).then(() => true, () => false)) return true;
    }
    return false;
  }

  get setup(): ScientificEnvironmentSetup {
    return {
      allowedChannels: [...this.config.allowedChannels],
      completedAt: this.setupCompletedAt,
      components: structuredClone(this.setupComponents),
      error: this.lastSetupError ?? null,
      external: this.externalCapability,
      ...(this.lastSetupError ? { lastError: this.lastSetupError } : {}),
      managedProvisioner: !this.config.provisionerPath,
      message: this.starterUpgradeNotice
        ? `${this.setupMessage} (${this.starterUpgradeNotice})`
        : this.setupMessage,
      networkPolicy: this.config.packageCacheDir ? "offline-cache" : "allowed-channels",
      phase: this.setupPhase,
      provisioner: this.setupComponents.micromamba.state === "ready" ? basename(this.provisionerPath) : null,
      provisionerVersion: !this.config.provisionerPath && this.setupComponents.micromamba.state === "ready"
        ? managedMicromambaRelease().version
        : null,
      startedAt: this.setupStartedAt,
      starterPackages: { python: starterPackages("python"), r: starterPackages("r") },
      state: this.setupState,
      updatedAt: this.setupUpdatedAt,
    };
  }

  async shellCapability(): Promise<NonNullable<RunnerExecutionCapability["shell"]>> {
    // A provisioning failure can carry a whole libmamba transcript. It reaches
    // the model through `check_runner`, whose result is repeated in the stream,
    // the step records and the parent's history; one bounded copy is enough to
    // act on (#1108 criterion 8).
    const bounded = (reason: string) => (reason.length <= MANAGED_SHELL_REASON_LIMIT
      ? reason
      : `${reason.slice(0, MANAGED_SHELL_REASON_LIMIT)}… (transcript truncated; see the Runner log for the rest)`);
    // W19: on the AppContainer sandbox the Shell is the F-B wrapper (python +
    // cmd.exe semantics), not m2-bash, and MSYS2 utilities cannot start inside
    // the container at all (W15). Reporting "bash" with the m2-* file check
    // advertised utilities that crashed on every call. Report what actually
    // runs: cmd.exe semantics plus the Windows-native tools the wrapper can
    // execute. The probe is a real spawn (not a file-exists check) so the list
    // can only contain tools that executed.
    //
    // Review W19-regression: the wrapper still runs the managed environment's
    // python.exe (executor throws "requires the scientific environment
    // capability" without one), so the managed-environment gate applies here
    // too — a disabled store, a failed starter, or an unavailable runtime must
    // not be papered over by a host cmd.exe spawn succeeding. And resolve the
    // runtime before advertising: a capability that is available but has no
    // usable python yet (still provisioning) is equally not ready.
    if (this.config.sandboxProvider === "appcontainer") {
      if (!this.capability.available) {
        return { available: false, name: "cmd", utilities: [],
          unavailableReason: bounded(this.capability.unavailableReason ?? "The managed environment for the AppContainer shell is unavailable") };
      }
      let runtime: EnvironmentRuntime;
      try {
        runtime = this.resolveRuntime(undefined, "python");
      } catch (error) {
        return { available: false, name: "cmd", utilities: [],
          unavailableReason: bounded(error instanceof Error ? error.message : String(error)) };
      }
      // W21: the utilities are probed inside the container through the real
      // wrapper path. An empty list means the container probe itself failed —
      // report the shell unavailable with the probe's detail instead of
      // advertising host-side tools (W19's original defect).
      const utilities = await this.appContainerShellUtilities(runtime);
      return utilities.length
        ? { available: true, name: "cmd", utilities,
            unavailableReason: undefined }
        : { available: false, name: "cmd", utilities: [],
            unavailableReason: bounded(`The AppContainer shell wrapper is unavailable: ${this.appContainerShellUtilitiesProbeDetail ?? "the in-container utility probe returned no runnable tools"}`) };
    }
    if (!this.capability.available) {
      return { available: false, name: "bash", utilities: [],
        unavailableReason: bounded(this.capability.unavailableReason ?? "The managed shell environment is unavailable") };
    }
    const runtime = this.resolveRuntime(undefined, "python");
    try {
      await access(environmentShellPath(runtime.prefixPath), constants.X_OK);
      const utilities: string[] = [];
      for (const utility of MANAGED_SHELL_UTILITIES) {
        if (await access(environmentShellUtilityPath(runtime.prefixPath, utility), constants.X_OK).then(() => true, () => false)) {
          utilities.push(utility);
        }
      }
      const missing = MANAGED_SHELL_UTILITIES.filter((utility) => !utilities.includes(utility));
      return missing.length
        ? { available: false, name: "bash", utilities,
            unavailableReason: `Managed Bash is missing required utilities: ${missing.join(", ")}` }
        : { available: true, name: "bash", utilities };
    } catch (error) {
      return { available: false, name: "bash", utilities: [],
        unavailableReason: bounded(`Managed Bash is unavailable: ${error instanceof Error ? error.message : String(error)}`) };
    }
  }

  /**
   * W19 review follow-up + W21: the Windows-native utility probe, cached for
   * a bounded time. The original synchronous spawnSync loop blocked the Runner
   * event loop on every capability/health call (RunnerReadiness.get() re-runs
   * the shell probe per request); the result is reused for
   * APP_CONTAINER_SHELL_PROBE_TTL_MS. Since W21 the probe runs **inside the
   * container** — one sdbox.exe launch through the same
   * `python -I -S -c APP_CONTAINER_SHELL_WRAPPER` shape a dispatched
   * run_shell uses — so the reported list is container evidence, not host
   * evidence (a host-side cmd.exe success says nothing about the container's
   * ACL grants or the wrapper path). A probe that cannot run the container
   * (missing launcher, launch failure) yields an empty list, and
   * shellCapability() then reports the shell unavailable — fail-closed, the
   * opposite of advertising host-probed tools the container cannot execute.
   */
  private appContainerShellUtilitiesCache?: { at: number; utilities: string[] };
  private appContainerShellUtilitiesProbeDetail?: string;

  private async appContainerShellUtilities(runtime: EnvironmentRuntime): Promise<string[]> {
    const now = Date.now();
    if (this.appContainerShellUtilitiesCache
      && now - this.appContainerShellUtilitiesCache.at < APP_CONTAINER_SHELL_PROBE_TTL_MS) {
      return this.appContainerShellUtilitiesCache.utilities;
    }
    // No launcher path means the container probe cannot run at all; an empty
    // list then makes shellCapability report unavailable instead of falling
    // back to a host probe (W21: no container evidence, no claim).
    const launcher = this.config.sdboxPath ?? "sdbox.exe";
    // Read grants mirror a real execution (review F32): the prefix (venv root
    // with pyvenv.cfg / conda env root) plus the external runtime roots.
    const runtimeRoots = [
      runtime.prefixPath,
      ...(runtime.revision.provisioner === "external"
        ? externalRuntimeRoots(runtime.interpreterPath, runtime.prefixPath)
        : []),
    ];
    // The container's PATH, built exactly as the executor builds a shell
    // dispatch's (condaActivationPaths(prefix) then the host PATH): sdbox's
    // default environment block keeps no PATH, and without one the probe's
    // cmd.exe cannot resolve any external utility.
    const pathEnvironment = [
      ...condaActivationPaths(runtime.prefixPath),
      process.env.PATH ?? "",
    ].filter(Boolean).join(delimiter);
    const probe = await appContainerShellUtilitiesProbe(launcher, runtime.interpreterPath, runtimeRoots, pathEnvironment);
    this.appContainerShellUtilitiesProbeDetail = probe.detail;
    this.appContainerShellUtilitiesCache = { at: now, utilities: probe.utilities };
    return probe.utilities;
  }

  async initialize(): Promise<void> {
    await mkdir(this.config.root, { recursive: true });
    await mkdir(this.revisionsRoot, { recursive: true });
    await mkdir(this.snapshotsRoot, { recursive: true });
    await mkdir(this.wheelsRoot, { recursive: true });
    const provider = this.config.sandboxProvider
      ?? (this.platform === "linux" ? "bubblewrap" : this.platform === "darwin" ? "seatbelt" : "none");
    // AppContainer is an isolation provider, but Windows external environments
    // already report `readOnlyEnforced: false` (no read-only reuse is promised),
    // so it never enters the isolation downgrade below.
    this.externalIsolationAvailable = provider === "none"
      ? false
      : this.platform === "linux"
        ? provider === "bubblewrap" && await this.commandAvailable(this.config.bwrapPath)
        : this.platform === "darwin"
          ? provider === "seatbelt" && await this.commandAvailable(this.config.seatbeltPath ?? "/usr/bin/sandbox-exec")
          : false;
    await this.loadExternalEnvironments();
    if (!this.config.enabled) return void (this.initialized = true);
    await mkdir(resolve(this.config.root, "provisioner", "pkgs"), { recursive: true });
    await this.loadCatalog();
    if (this.catalog.environments.some((environment) => environment.id === "starter-python")) {
      let component: keyof ScientificEnvironmentSetup["components"] = "micromamba";
      try {
        this.updateSetupComponent("micromamba", "installing", "checking", "Checking the micromamba executable", { started: true });
        await this.validateProvisioner();
        this.updateSetupComponent("micromamba", "ready", "complete", "micromamba is ready", { completed: true });
        component = "conda";
        this.updateSetupComponent("conda", "installing", "verifying-python-base", "Verifying the managed Python base", { started: true });
        await this.upgradeStarterPackagesBestEffort("python");
        await this.validateStarter("python");
        this.updateSetupComponent("conda", "ready", "complete", "Conda environments are ready", { completed: true });
        this.updateSetup("ready", "complete", "Python base environment is ready", { completed: true });
      } catch (error) {
        this.failSetup(error, component);
      }
    }
    this.initialized = true;
  }

  startManagedEnvironmentSetup(): ScientificEnvironmentSetup {
    if (!this.config.enabled) return this.setup;
    if (this.setupPromise || this.setupState === "ready") return this.setup;
    if (!this.config.allowedChannels.length) {
      this.failSetup(new Error("Scientific environments require at least one allowed package channel"), "conda");
      return this.setup;
    }
    this.lastSetupError = undefined;
    this.setupStartedAt = new Date().toISOString();
    this.setupCompletedAt = null;
    this.updateSetupComponent("micromamba", "installing", "checking", "Checking the micromamba executable", { started: true });
    this.updateSetupComponent("conda", "not-configured", "pending", "Conda environments are waiting for micromamba");
    this.updateSetup("installing", "checking", "Checking managed environment prerequisites");
    const operation = this.runManagedEnvironmentSetup().finally(() => {
      if (this.setupPromise === operation) this.setupPromise = undefined;
    });
    this.setupPromise = operation;
    // Startup bootstrap is intentionally detached; callers observe failure through GET setup.
    void operation.catch(() => undefined);
    return this.setup;
  }

  async setupManagedEnvironments(): Promise<ScientificEnvironmentSetup> {
    if (!this.config.enabled) throw new Error("Scientific environments are disabled by configuration");
    this.startManagedEnvironmentSetup();
    if (this.setupState === "failed" && !this.setupPromise) {
      throw new Error(this.lastSetupError ?? "Scientific environment setup failed");
    }
    return this.setupPromise ? await this.setupPromise : this.setup;
  }

  private async runManagedEnvironmentSetup(): Promise<ScientificEnvironmentSetup> {
    let component: keyof ScientificEnvironmentSetup["components"] = "micromamba";
    try {
      if (this.config.provisionerPath) {
        this.updateSetup("installing", "checking", "Checking configured micromamba provisioner");
        this.updateSetupComponent("micromamba", "installing", "checking", "Checking the configured micromamba executable");
        await this.validateProvisioner();
      } else {
        this.updateSetup("installing", "downloading-provisioner", "Downloading and verifying managed micromamba");
        this.updateSetupComponent("micromamba", "installing", "downloading-provisioner", "Downloading and verifying managed micromamba");
        await this.ensureManagedProvisioner();
      }
      this.updateSetupComponent("micromamba", "ready", "complete", "micromamba is ready", { completed: true });
      component = "conda";
      if (this.config.packageCacheDir) await access(this.config.packageCacheDir);
      this.assertPathBudget();
      const pythonStarterExisted = this.catalog.environments.some((environment) => environment.id === "starter-python");
      if (!pythonStarterExisted) {
        this.updateSetup("installing", "creating-python-base", "Creating the managed Python base environment");
        this.updateSetupComponent("conda", "installing", "creating-python-base", "Creating the managed Python base environment", { started: true });
        await this.bootstrapStarter("python", true);
      }
      this.updateSetup("installing", "verifying-python-base", "Verifying the managed Python base environment");
      this.updateSetupComponent("conda", "installing", "verifying-python-base", "Verifying the managed Python base environment", { started: true });
      if (pythonStarterExisted) await this.upgradeStarterPackagesBestEffort("python");
      await this.validateStarter("python");
      this.initialized = true;
      this.updateSetupComponent("conda", "ready", "complete", "Conda environments are ready", { completed: true });
      this.updateSetup("ready", "complete", "Python base environment is ready", { completed: true });
      return this.setup;
    } catch (error) {
      this.initialized = true;
      this.failSetup(error, component);
      throw error;
    }
  }

  list(): Environment[] {
    this.assertAvailable();
    return this.catalog.environments.map((environment) => ({ ...environment }));
  }

  /** External environments are usable while the managed base is still installing. */
  listExternal(): Environment[] {
    this.assertFeatureEnabled();
    return this.externalEnvironments.map((environment) => structuredClone(environment));
  }

  /** What the settings page lists: managed environments when ready, plus external ones. */
  listAll(): Environment[] {
    this.assertFeatureEnabled();
    const managed = this.capability.available
      ? this.catalog.environments.map((environment) => ({ ...environment }))
      : [];
    return [...managed, ...this.externalEnvironments.map((environment) => structuredClone(environment))];
  }

  isExternalEnvironment(id: string): boolean {
    return this.externalEnvironments.some((environment) => environment.id === id);
  }

  getEnvironment(id: string): Environment | undefined {
    const managed = this.catalog.environments.find((environment) => environment.id === id);
    if (managed) return { ...managed };
    const external = this.externalEnvironments.find((environment) => environment.id === id);
    return external ? structuredClone(external) : undefined;
  }

  async validateExternal(interpreterPath: string): Promise<ExternalEnvironmentValidationResult> {
    this.assertExternalAvailable();
    const key = externalPathKey(interpreterPath.trim(), externalPlatformName(this.platform));
    const pending = this.pendingExternalValidations.get(key);
    if (pending) return pending;
    const operation = probeExternalEnvironment(interpreterPath, {
      ...(this.config.bwrapPath ? { bwrapPath: this.config.bwrapPath } : {}),
      ...(this.config.seatbeltPath ? { seatbeltPath: this.config.seatbeltPath } : {}),
      platform: this.platform,
    }).finally(() => {
      if (this.pendingExternalValidations.get(key) === operation) this.pendingExternalValidations.delete(key);
    });
    this.pendingExternalValidations.set(key, operation);
    return await operation;
  }

  async createExternal(input: { interpreterPath: string; name: string }): Promise<Environment> {
    this.assertExternalAvailable();
    // Probe outside the mutation queue: it may take up to the sandbox timeout,
    // and the queued section re-checks every invariant before it writes.
    const validation = await this.validateExternal(input.interpreterPath);
    return await this.enqueueMutation(() => this.createExternalUnlocked(input, validation));
  }

  private async createExternalUnlocked(
    input: { interpreterPath: string; name: string },
    validation: ExternalEnvironmentValidationResult,
  ): Promise<Environment> {
    this.assertExternalAvailable();
    const name = safeName(input.name, "Environment name");
    if ([...this.catalog.environments, ...this.externalEnvironments]
      .some((environment) => environment.name.toLowerCase() === name.toLowerCase())) {
      throw new CodedEnvironmentError(`Environment name already exists: ${name}`, "ENVIRONMENT_NAME_TAKEN");
    }
    if (validation.status === "invalid") {
      throw new Error(validation.error ?? "External environment validation failed");
    }
    if (!validation.interpreterPath || !validation.pythonVersion || !validation.prefixPath) {
      throw new Error("External environment validation did not report an interpreter");
    }
    const interpreterPath = validation.interpreterPath;
    if (this.externalEnvironments.some((environment) => environment.external
      && externalPathKey(environment.external.interpreterPath, environment.external.platform)
        === externalPathKey(interpreterPath, validation.platform))) {
      throw new CodedEnvironmentError(`This interpreter is already registered: ${interpreterPath}`, "ENVIRONMENT_ALREADY_REGISTERED");
    }
    const architecture = validation.architecture ?? process.arch;
    const packages = validation.packages ?? [];
    const provenanceId = externalEnvironmentProvenanceId(
      validation.interpreterPath,
      validation.pythonVersion,
      validation.platform,
      architecture,
      packages,
    );
    const createdAt = new Date().toISOString();
    const details: ExternalEnvironmentDetails = {
      architecture,
      ...(validation.flavor ? { flavor: validation.flavor } : {}),
      inputPath: validation.inputPath,
      interpreterPath: validation.interpreterPath,
      prefixPath: validation.prefixPath,
      platform: validation.platform,
      provenanceId,
      pythonVersion: validation.pythonVersion,
      validation: {
        checkedAt: validation.checkedAt,
        packages: validation.packages ?? [],
        status: validation.status,
        ...(validation.warning ? { warning: validation.warning } : {}),
      },
      installAuthorized: false,
    };
    const environment: Environment = {
      createdAt,
      currentRevisionId: externalEnvironmentRevisionId(provenanceId),
      external: details,
      id: `external-${randomUUID()}`,
      kind: "external",
      language: "python",
      name,
      status: "ready",
      updatedAt: createdAt,
    };
    this.externalEnvironments.push(environment);
    try {
      await this.saveExternalEnvironments();
    } catch (error) {
      this.externalEnvironments = this.externalEnvironments.filter((candidate) => candidate.id !== environment.id);
      throw error;
    }
    return structuredClone(environment);
  }

  async deleteExternal(id: string): Promise<void> {
    return await this.enqueueMutation(() => this.deleteExternalUnlocked(id));
  }

  private async deleteExternalUnlocked(id: string): Promise<void> {
    // Removing a record needs no sandbox. A Runner that lost bwrap must still
    // let the operator clean up the entries it can no longer execute.
    this.assertFeatureEnabled();
    const environment = this.externalEnvironments.find((candidate) => candidate.id === id);
    if (!environment) throw new Error(`Unknown external environment: ${id}`);
    this.externalEnvironments = this.externalEnvironments.filter((candidate) => candidate.id !== id);
    try {
      await this.saveExternalEnvironments();
    } catch (error) {
      this.externalEnvironments.push(environment);
      throw error;
    }
  }

  async setExternalInstallAuthorization(id: string, authorized: boolean): Promise<Environment> {
    this.assertExternalAvailable();
    return await this.enqueueMutation(async () => {
      this.assertExternalAvailable();
      const environment = this.externalEnvironments.find((candidate) => candidate.id === id);
      if (!environment?.external) throw new Error(`Unknown external environment: ${id}`);
      const previousAuthorized = environment.external.installAuthorized;
      const previousUpdatedAt = environment.updatedAt;
      environment.external.installAuthorized = authorized;
      environment.updatedAt = new Date().toISOString();
      try {
        await this.saveExternalEnvironments();
      } catch (error) {
        // The API reports the failure, so the process must not keep an
        // authorization the caller was told did not save.
        environment.external.installAuthorized = previousAuthorized;
        environment.updatedAt = previousUpdatedAt;
        throw error;
      }
      return structuredClone(environment);
    });
  }

  private async installExternalUnlocked(
    id: string,
    packages: string[],
    manager: EnvironmentPackageManager,
    indexUrl?: string,
  ): Promise<EnvironmentRevision> {
    this.assertExternalAvailable();
    const environment = this.requiredEnvironment(id);
    const details = environment.external;
    if (!details) throw new Error(`Environment ${id} is not an external environment`);
    if (!details.installAuthorized) {
      throw new CodedEnvironmentError("Package installation is not authorized for this external environment; enable it in settings", "ENVIRONMENT_NOT_AUTHORIZED");
    }
    if (manager !== "pip") throw new CodedEnvironmentError("External environments support pip installs only", "ENVIRONMENT_PIP_ONLY");
    if (packages.some(isLocalWheelPath)) {
      throw new CodedEnvironmentError("External environments cannot install workspace wheel files; install them in the environment itself", "ENVIRONMENT_LOCAL_WHEEL");
    }
    const inputs = uniqueSorted(packages.map(safePackage));
    if (!inputs.length) throw new Error("At least one package is required");
    const normalizedIndexUrl = normalizePipIndexUrl(indexUrl ?? (process.env.SCIENCE_AGENT_PYPI_INDEX?.trim()
      || externalUrl("package_indexes.pypi_simple")));
    const before = details.validation.packages;
    const pipArguments = ["-I", "-m", "pip", "install", "--disable-pip-version-check", "--no-input"];
    if (this.config.packageCacheDir) {
      pipArguments.push("--no-index", "--find-links", this.config.packageCacheDir);
    } else {
      pipArguments.push("--index-url", normalizedIndexUrl);
    }
    // pip runs on the host and executes third-party build backends for source
    // distributions, so the child gets the shared allowlist — never the
    // Runner's whole environment, whose credentials include the API token.
    const proxyEnvironment = proxyProcessEnvironment(this.networkProxy);
    const pipEnvironment: NodeJS.ProcessEnv = {};
    for (const name of ["http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY", "no_proxy", "NO_PROXY"]) {
      const value = proxyEnvironment[name];
      if (value !== undefined) pipEnvironment[name] = value;
    }
    pipEnvironment.PIP_DEFAULT_TIMEOUT = process.env.PIP_DEFAULT_TIMEOUT || "20";
    pipEnvironment.PIP_RETRIES = process.env.PIP_RETRIES || "1";
    const childEnvironment = externalHostEnvironment(details.prefixPath, pipEnvironment);
    const runPip = async (arguments_: string[], timeout = 300_000): Promise<void> => {
      try {
        await execFileAsync(details.interpreterPath, arguments_, {
          encoding: "utf8",
          env: childEnvironment,
          killSignal: "SIGTERM",
          maxBuffer: 8 * 1024 * 1024,
          timeout,
        });
      } catch (error) {
        const detail = error as { killed?: unknown; stderr?: unknown };
        if (detail.killed) throw new Error(`pip install timed out after ${timeout / 1000}s`);
        const stderr = typeof detail.stderr === "string" ? detail.stderr.trim() : "";
        throw new Error(stderr || (error instanceof Error ? error.message : String(error)));
      }
    };
    const installed = [...inputs];
    // pip reaches a SOCKS route through its own urllib3/requests stack, which
    // needs PySocks inside the external environment. Bootstrapping it with pip
    // is circular — pip cannot reach the index over SOCKS before it exists —
    // and the platform does not own this prefix to provision it another way.
    if (!this.config.packageCacheDir) {
      const socksRouted = [childEnvironment.all_proxy, childEnvironment.ALL_PROXY]
        .find((value) => typeof value === "string" && value.startsWith("socks5:"));
      if (socksRouted) {
        const hasSocks = await execFileAsync(details.interpreterPath, ["-I", "-c", "import socks"], {
          encoding: "utf8",
          env: childEnvironment,
          killSignal: "SIGTERM",
          maxBuffer: 1024 * 1024,
          timeout: 30_000,
        }).then(() => true, () => false);
        if (!hasSocks) {
          throw new CodedEnvironmentError("External environments cannot install through a SOCKS proxy until PySocks is installed inside the environment; install PySocks there, or configure an HTTP proxy, and retry", "ENVIRONMENT_SOCKS_UNSUPPORTED");
        }
      }
    }
    try {
      await runPip([...pipArguments, ...installed]);
    } catch (error) {
      // pip may have written before failing; record the attempt rather than
      // leaving an inventory that no longer matches what the user asked for.
      details.installAudit = [...(details.installAudit ?? []), {
        after: [],
        at: new Date().toISOString(),
        before,
        error: error instanceof Error ? error.message : String(error),
        packages: inputs,
      }].slice(-20);
      environment.updatedAt = new Date().toISOString();
      await this.saveExternalEnvironments();
      throw new CodedEnvironmentError(error instanceof Error ? error.message : String(error), "ENVIRONMENT_INSTALL_FAILED");
    }
    let inventory: Awaited<ReturnType<typeof externalEnvironmentInventory>>;
    try {
      inventory = await externalEnvironmentInventory({
        flavor: details.flavor ?? "venv",
        inputPath: details.inputPath,
        interpreterPath: details.interpreterPath,
        platform: details.platform,
        prefixPath: details.prefixPath,
      });
    } catch (error) {
      // pip wrote even though the probe could not describe the result; record
      // the divergence instead of keeping an inventory that no longer matches.
      details.installAudit = [...(details.installAudit ?? []), {
        after: [],
        at: new Date().toISOString(),
        before,
        error: error instanceof Error ? error.message : String(error),
        packages: inputs,
      }].slice(-20);
      environment.updatedAt = new Date().toISOString();
      await this.saveExternalEnvironments();
      throw new CodedEnvironmentError(error instanceof Error ? error.message : String(error), "ENVIRONMENT_INVENTORY_FAILED");
    }
    details.architecture = inventory.architecture;
    details.pythonVersion = inventory.pythonVersion;
    details.provenanceId = externalEnvironmentProvenanceId(
      details.interpreterPath,
      details.pythonVersion,
      details.platform,
      details.architecture,
      inventory.packages,
    );
    details.validation = {
      checkedAt: new Date().toISOString(),
      packages: inventory.packages,
      status: details.validation.status,
      ...(details.validation.warning ? { warning: details.validation.warning } : {}),
    };
    details.installAudit = [...(details.installAudit ?? []), {
      after: inventory.packages,
      at: new Date().toISOString(),
      before,
      packages: inputs,
    }].slice(-20);
    environment.currentRevisionId = externalEnvironmentRevisionId(details.provenanceId);
    environment.updatedAt = new Date().toISOString();
    await this.saveExternalEnvironments();
    return this.externalRuntime(environment).revision;
  }

  private assertExternalRuntimeUsable(environment: Environment): void {
    const interpreterPath = environment.external?.interpreterPath;
    if (!interpreterPath) throw new Error(`External environment ${environment.id} has no interpreter details`);
    try {
      accessSync(interpreterPath, constants.X_OK);
    } catch {
      throw new Error(
        `External environment ${environment.id} is stale: ${interpreterPath} is missing or not executable; revalidate it in settings`,
      );
    }
  }

  private externalRuntime(environment: Environment): EnvironmentRuntime {
    const details = environment.external;
    if (!details) throw new Error(`External environment ${environment.id} has no interpreter details`);
    if (environment.status && environment.status !== "ready") {
      throw new Error(`Environment ${environment.id} is ${environment.status}; revalidate it before execution`);
    }
    return {
      environment: structuredClone(environment),
      interpreterPath: details.interpreterPath,
      prefixPath: details.prefixPath,
      // Authorized installs run outside the sandbox. Where the platform can
      // mount a prefix (Linux/macOS) execution mounts it read-only so ordinary
      // code cannot rewrite the interpreter; AppContainer v1 on Windows does
      // not mount the prefix read-only, so a session can write there — the
      // capability reports readOnlyEnforced: false and settings say so.
      writable: false,
      revision: {
        channels: [],
        createdAt: environment.createdAt,
        environmentId: environment.id,
        id: environment.currentRevisionId,
        language: "python",
        languageVersion: details.pythonVersion,
        packages: details.validation.packages.map((item) => `${item.name} ${item.version}`),
        packageSpecHash: details.provenanceId,
        platform: details.platform,
        provisioner: "external",
        runnerVersion: this.config.runnerVersion,
        snapshot: externalEnvironmentSnapshotRef(details),
      },
    };
  }

  private assertFeatureEnabled(): void {
    if (!this.config.enabled) throw new Error("Scientific environments are disabled by configuration");
    if (!this.initialized) throw new Error("Scientific environments are unavailable until the Runner finishes starting");
  }

  private assertExternalAvailable(): void {
    this.assertFeatureEnabled();
    const support = this.externalCapability;
    if (!support.supported) throw new Error(support.reason ?? "External environments are not supported on this Runner");
  }

  private async loadExternalEnvironments(): Promise<void> {
    try {
      const parsed = JSON.parse(await readFile(this.externalCatalogPath, "utf8")) as {
        environments?: unknown;
        version?: unknown;
      };
      if (parsed.version !== EXTERNAL_CATALOG_VERSION || !Array.isArray(parsed.environments)) {
        throw new Error("External environment catalog has an unsupported format");
      }
      const environments = parsed.environments as Environment[];
      if (environments.some((environment) => environment?.kind !== "external" || !environment.external?.interpreterPath)) {
        throw new Error("External environment catalog contains a record without interpreter details");
      }
      this.externalEnvironments = environments;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.externalEnvironments = [];
    }
  }

  private async saveExternalEnvironments(): Promise<void> {
    const temporary = `${this.externalCatalogPath}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporary, `${JSON.stringify({
      environments: this.externalEnvironments,
      version: EXTERNAL_CATALOG_VERSION,
    }, null, 2)}\n`, { mode: 0o600 });
    await renameReplace(temporary, this.externalCatalogPath);
  }

  listRevisions(): EnvironmentRevision[] {
    this.assertFeatureEnabled();
    const managed = this.capability.available
      ? this.catalog.revisions.map((revision) => ({ ...revision }))
      : [];
    return [...managed, ...this.externalEnvironments.map((environment) => this.externalRuntime(environment).revision)];
  }

  getRevision(id: string): EnvironmentRevision | undefined {
    const revision = this.catalog.revisions.find((candidate) => candidate.id === id);
    if (revision) return { ...revision };
    const external = this.externalEnvironments.find((environment) => environment.currentRevisionId === id);
    return external ? this.externalRuntime(external).revision : undefined;
  }

  async snapshotBytes(revisionId: string): Promise<Buffer> {
    const external = this.externalEnvironments.find((environment) => environment.currentRevisionId === revisionId);
    if (external?.external) return externalEnvironmentSnapshot(external.external);
    const revision = this.requiredRevision(revisionId);
    const content = await readFile(resolve(this.snapshotsRoot, `${revision.id}.json`));
    if (createHash("sha256").update(content).digest("hex") !== revision.snapshot.hash) {
      throw new Error(`Environment revision snapshot is corrupt: ${revisionId}`);
    }
    return content;
  }

  isExternalRevision(revisionId: string): boolean {
    return this.externalEnvironments.some((environment) => environment.currentRevisionId === revisionId);
  }

  /**
   * Resolve a request's revision without deciding that an unavailable managed
   * starter is a reason to fall back to host Python. External revisions resolve
   * on their own; an unknown non-system revision fails loudly.
   */
  resolveRuntimeForRequest(
    revisionId: string | undefined,
    language: ScientificLanguage,
  ): EnvironmentRuntime | undefined {
    if (revisionId) {
      const external = this.externalEnvironments.find((environment) => environment.currentRevisionId === revisionId);
      if (external) {
        this.assertExternalAvailable();
        if (language !== "python") throw new Error(`External environment ${external.id} is Python-only`);
        this.assertExternalRuntimeUsable(external);
        return this.externalRuntime(external);
      }
    }
    if (this.capability.available) return this.resolveRuntimeUnchecked(revisionId, language);
    if (revisionId && !revisionId.startsWith("system-")) {
      throw new Error(`Environment revision ${revisionId} is unavailable because managed environments are not ready`);
    }
    return undefined;
  }

  resolveRuntime(revisionId: string | undefined, language: ScientificLanguage): EnvironmentRuntime {
    if (revisionId) {
      const external = this.externalEnvironments.find((environment) => environment.currentRevisionId === revisionId);
      if (external) {
        this.assertExternalAvailable();
        this.assertExternalRuntimeUsable(external);
        if (language !== "python") {
          throw new Error(`External environment ${external.id} is Python-only`);
        }
        return this.externalRuntime(external);
      }
    }
    this.assertAvailable();
    return this.resolveRuntimeUnchecked(revisionId, language);
  }

  /** Resolve the latest state after obtaining the lease, never before a queued update. */
  async withRuntime<T>(environmentId: string, operation: (runtime: EnvironmentRuntime) => Promise<T>): Promise<T> {
    return this.runtimeAccess.run(environmentId, false, async () => {
      const environment = this.requiredEnvironment(environmentId);
      // External environments do not depend on the managed starter being ready.
      if (environment.kind === "external") {
        this.assertExternalAvailable();
        this.assertExternalRuntimeUsable(environment);
        return operation(this.externalRuntime(environment));
      }
      this.assertAvailable();
      return operation(this.resolveRuntimeUnchecked(environment.currentRevisionId, environment.language));
    });
  }

  private resolveRuntimeUnchecked(revisionId: string | undefined, language: ScientificLanguage): EnvironmentRuntime {
    const revision = revisionId
      ? this.requiredRevision(revisionId)
      : this.requiredRevision(this.requiredEnvironment(`starter-${language}`).currentRevisionId);
    if (revision.language !== language) {
      throw new Error(`Environment revision ${revision.id} is ${revision.language}, not ${language}`);
    }
    const environment = this.requiredEnvironment(revision.environmentId);
    if (environment.currentRevisionId !== revision.id) {
      throw new Error("Historical environment revisions are audit-only; select an environment ID to use its latest state");
    }
    if (environment.status && environment.status !== "ready") {
      throw new Error(`Environment ${environment.id} is ${environment.status}; repair it with environment management before execution`);
    }
    const prefixPath = this.revisionPath(environment.id, environment.runtimeRevisionId ?? revision.id);
    return {
      environment: { ...environment },
      interpreterPath: environmentInterpreterPath(prefixPath, language),
      prefixPath,
      revision: { ...revision },
    };
  }

  async createTask(name: string, language: ScientificLanguage, baseEnvironmentId?: string): Promise<Environment> {
    return await this.enqueueMutation(() => this.createTaskUnlocked(name, language, baseEnvironmentId));
  }

  private async createTaskUnlocked(name: string, language: ScientificLanguage, baseEnvironmentId?: string): Promise<Environment> {
    this.assertAvailable();
    const normalizedName = safeName(name, "Environment name");
    if ([...this.catalog.environments, ...this.externalEnvironments]
      .some((environment) => environment.name.toLowerCase() === normalizedName.toLowerCase())) {
      throw new Error(`Environment name already exists: ${normalizedName}`);
    }
    const defaultBaseId = `starter-${language}`;
    if (!baseEnvironmentId && language === "r"
      && !this.catalog.environments.some((environment) => environment.id === defaultBaseId)) {
      await this.bootstrapStarter("r");
    }
    const base = this.requiredEnvironment(baseEnvironmentId || defaultBaseId);
    if (base.language !== language) throw new Error("Base environment language does not match the requested language");
    const id = `task-${randomUUID()}`;
    const createdAt = new Date().toISOString();
    const revisionId = `rev-${randomUUID()}`;
    const environmentDirectory = environmentDirectoryName(id);
    if (this.catalog.environments.some((candidate) => candidate.id !== id
      && environmentDirectoryName(candidate.id) === environmentDirectory)) {
      throw new Error("Environment directory name collision; retry creating the environment");
    }
    const prefix = this.revisionPath(id, revisionId);
    if (existsSync(resolve(prefix, ".."))) {
      throw new Error(`Environment directory already exists: ${resolve(prefix, "..")}`);
    }
    const previousCatalog = structuredClone(this.catalog);
    await mkdir(resolve(prefix, ".."), { recursive: true });
    try {
      await this.runProvisioner([
        "create", "--yes", ...this.offlineArguments(), "--clone", this.revisionPath(base.id, base.runtimeRevisionId ?? base.currentRevisionId), "--prefix", prefix,
      ], `create-${id}`);
      const baseRevision = this.currentRevision(base.id);
      const revision = await this.recordRevision(
        id,
        revisionId,
        language,
        prefix,
        baseRevision.channels,
        [],
        baseRevision.localWheels,
      );
      const environment: Environment = {
        createdAt,
        currentRevisionId: revision.id,
        id,
        kind: "task",
        language,
        name: normalizedName,
        updatedAt: createdAt,
      };
      this.catalog.environments.push(environment);
      await this.saveCatalog();
      return { ...environment };
    } catch (error) {
      this.catalog = previousCatalog;
      await this.removeEnvironmentPrefix(id);
      throw error;
    }
  }

  async deleteTask(id: string): Promise<void> {
    await this.runtimeAccess.run(id, true, () => this.enqueueMutation(() => this.deleteTaskUnlocked(id)));
  }

  private async deleteTaskUnlocked(id: string): Promise<void> {
    this.assertAvailable();
    const environment = this.requiredEnvironment(id);
    if (environment.kind === "starter") throw new Error("Starter environments cannot be deleted");
    if (environment.kind === "external") throw new Error("External environments must be deleted through external environment management");
    const previousCatalog = structuredClone(this.catalog);
    this.catalog.environments = this.catalog.environments.filter((candidate) => candidate.id !== id);
    // Removing an executable prefix must not erase the revisions used by past runs.
    // Snapshots and available source artifacts remain audit-only records.
    try {
      await this.saveCatalog();
      await this.removeEnvironmentPrefix(id);
    } catch (error) {
      this.catalog = previousCatalog;
      throw error;
    }
  }

  async install(
    id: string,
    packages: string[],
    requestedChannels?: string[],
    manager: EnvironmentPackageManager = "conda",
    workspaceRoot?: string,
    indexUrl?: string,
  ): Promise<EnvironmentRevision> {
    return await this.runtimeAccess.run(id, true, () => this.enqueueMutation(
      () => this.installUnlocked(id, packages, requestedChannels, manager, workspaceRoot, indexUrl),
    ));
  }

  private async installUnlocked(
    id: string,
    packages: string[],
    requestedChannels?: string[],
    manager: EnvironmentPackageManager = "conda",
    workspaceRoot?: string,
    indexUrl?: string,
  ): Promise<EnvironmentRevision> {
    const environment = this.requiredEnvironment(id);
    if (environment.kind === "starter") throw new ReadOnlyEnvironmentError();
    // External installs do not depend on the managed starter being ready.
    if (environment.kind === "external") return await this.installExternalUnlocked(id, packages, manager, indexUrl);
    this.assertAvailable();
    if (!["bioconductor", "conda", "cran", "pip"].includes(manager)) {
      throw new Error(`Unsupported environment package manager: ${String(manager)}`);
    }
    if (manager === "pip" && requestedChannels?.length) {
      throw new Error("channels can only be used with manager=conda");
    }
    if (indexUrl !== undefined && manager !== "pip") throw new Error("indexUrl can only be used with manager=pip");
    const normalizedIndexUrl = manager === "pip" && indexUrl !== undefined
      ? normalizePipIndexUrl(indexUrl)
      : normalizePipIndexUrl(process.env.SCIENCE_AGENT_PYPI_INDEX?.trim() || externalUrl("package_indexes.pypi_simple"));
    if (manager !== "conda") {
      const executable = manager === "pip" ? "python" : "R";
      // [windows-desktop] win-64 prefixes keep python.exe at the root
      // and R.exe under Scripts/ — the POSIX bin/ layout does not exist.
      const interpreter = environmentInterpreterPath(
        this.revisionPath(id, environment.runtimeRevisionId ?? environment.currentRevisionId),
        manager === "pip" ? "python" : "r",
      );
      await access(interpreter, constants.X_OK)
        .catch(() => { throw new Error(`Environment lacks ${executable}; install it with manager=conda first`); });
    }
    if (this.config.packageCacheDir && (manager === "cran" || manager === "bioconductor")) {
      throw new Error(`${manager} installs are unavailable in offline-cache mode; use conda packages from the seeded cache`);
    }
    const normalizedInputs = uniqueSorted(packages.map((value) => value.trim()));
    if (!normalizedInputs.length || normalizedInputs.some((value) => !value)) {
      throw new Error("At least one package is required");
    }
    const localWheels: EnvironmentLocalWheel[] = [];
    const normalizedPackages: string[] = [];
    for (const value of normalizedInputs) {
      if (manager === "pip" && /^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
        throw new Error("Remote pip URLs are not allowed; use a PyPI package specification or workspace-relative .whl path");
      }
      if (manager === "pip" && isLocalWheelPath(value)) {
        if (!workspaceRoot) throw new Error("Local wheel paths require a Session workspace");
        localWheels.push(await this.persistLocalWheel(workspaceRoot, value));
      } else {
        normalizedPackages.push(safePackage(value));
      }
    }
    const channels = uniqueSorted(requestedChannels?.length ? requestedChannels : this.config.allowedChannels);
    const disallowed = channels.filter(
      (channel) => !this.config.allowedChannels.includes(channel) && !BUILT_IN_CONDA_CHANNELS.has(channel),
    );
    if (disallowed.length) throw new Error(`Package channels are not allowed: ${disallowed.join(", ")}`);
    const previousRevision = this.currentRevision(id);
    const revisionId = `rev-${randomUUID()}`;
    const prefix = this.revisionPath(id, environment.runtimeRevisionId ?? previousRevision.id);
    await this.beginUpdate(environment);
    try {
      let revisionChannels = channels;
      if (manager === "conda") {
        await this.runProvisioner([
          "install", "--yes", ...this.offlineArguments(), "--strict-channel-priority", "--override-channels", "--prefix", prefix,
          ...channels.flatMap((channel) => ["--channel", channel]),
          ...normalizedPackages,
        ], `install-${revisionId}`);
      } else if (manager === "pip") {
        // A SOCKS-routed pip needs PySocks; older task environments were
        // cloned before the starter contract included it.
        await this.ensurePipProxyDependency(prefix, `pip-${revisionId}`);
        const pipArguments = ["-I", "-m", "pip", "install", "--disable-pip-version-check", "--no-input"];
        if (this.config.packageCacheDir) {
          pipArguments.push("--no-index", "--find-links", this.config.packageCacheDir);
        } else {
          pipArguments.push("--index-url", normalizedIndexUrl);
        }
        const wheelPaths = localWheels.map((wheel) => resolve(this.wheelsRoot, wheel.content.hash, wheel.filename));
        await this.runManagedCommand(
          // [windows-desktop] platform-aware interpreter path (win-64
          // has no bin/python).
          environmentInterpreterPath(prefix, "python"),
          [...pipArguments, ...normalizedPackages, ...wheelPaths],
          `pip-${revisionId}`,
        );
        revisionChannels = [this.config.packageCacheDir ? "offline-cache:pip" : normalizedIndexUrl];
      } else {
        const packageVector = `c(${normalizedPackages.map((value) => JSON.stringify(value)).join(",")})`;
        const cranRepository = externalUrl("package_indexes.cran");
        const expression = manager === "cran"
          ? `install.packages(${packageVector}, repos=${JSON.stringify(cranRepository)}, Ncpus=1)`
          : `if (!requireNamespace("BiocManager", quietly=TRUE)) install.packages("BiocManager", repos=${JSON.stringify(cranRepository)}); BiocManager::install(${packageVector}, ask=FALSE, update=FALSE)`;
        await this.runManagedCommand(environmentInterpreterPath(prefix, "r"), ["--vanilla", "--slave", "-e", expression], `${manager}-${revisionId}`);
        revisionChannels = [manager === "cran" ? cranRepository : externalUrl("package_indexes.bioconductor")];
      }
      const revisionLocalWheels = mergeLocalWheels(previousRevision.localWheels, localWheels);
      const revision = await this.recordRevision(
        id,
        revisionId,
        environment.language,
        prefix,
        revisionChannels,
        normalizedPackages.map((value) => `${manager}:${value}`),
        revisionLocalWheels,
      );
      environment.currentRevisionId = revision.id;
      environment.status = "ready";
      delete environment.error;
      environment.updatedAt = new Date().toISOString();
      await this.saveCatalog();
      return { ...revision };
    } catch (error) {
      await this.failUpdate(environment, previousRevision.id);
      // [windows-desktop] on win32 a missing conda-forge build gets
      // actionable guidance appended; elsewhere the error passes through. A
      // path-length failure is translated first, so an install that hits the
      // same libmamba state as the starter bootstrap reports the budget and not
      // a corrupt cache (#1104 review).
      throw withPackageInstallGuidance(await this.explainProvisioningFailure(error));
    }
  }

  async uninstall(id: string, packages: string[]): Promise<EnvironmentRevision> {
    return await this.runtimeAccess.run(id, true, () => this.enqueueMutation(() => this.uninstallUnlocked(id, packages)));
  }

  private async uninstallUnlocked(id: string, packages: string[]): Promise<EnvironmentRevision> {
    this.assertAvailable();
    const environment = this.requiredEnvironment(id);
    if (environment.kind === "starter") throw new ReadOnlyEnvironmentError();
    if (environment.kind === "external") throw new Error("External environments are read-only; authorized installs arrive in a later release");
    const normalizedPackages = uniqueSorted(packages.map(safePackage));
    if (!normalizedPackages.length) throw new Error("At least one package is required");
    const previousRevision = this.currentRevision(id);
    const revisionId = `rev-${randomUUID()}`;
    const prefix = this.revisionPath(id, environment.runtimeRevisionId ?? previousRevision.id);
    await this.beginUpdate(environment);
    try {
      await this.runProvisioner([
        "remove", "--yes", ...this.offlineArguments(), "--prefix", prefix, ...normalizedPackages,
      ], `uninstall-${revisionId}`);
      const revision = await this.recordRevision(
        id,
        revisionId,
        environment.language,
        prefix,
        previousRevision.channels,
        normalizedPackages.map((name) => `conda:remove:${name}`),
        previousRevision.localWheels,
      );
      environment.currentRevisionId = revision.id;
      environment.status = "ready";
      delete environment.error;
      environment.updatedAt = new Date().toISOString();
      await this.saveCatalog();
      return { ...revision };
    } catch (error) {
      await this.failUpdate(environment, previousRevision.id);
      throw error;
    }
  }

  private assertAvailable(): void {
    if (!this.config.enabled || !this.initialized || !this.capability.available) {
      throw new Error(this.capability.unavailableReason ?? "Scientific environments are unavailable");
    }
  }

  private async beginUpdate(environment: Environment): Promise<void> {
    environment.runtimeRevisionId ??= environment.currentRevisionId;
    environment.status = "updating";
    delete environment.error;
    // Persist the marker before any package-manager side effect. Restart is fail-closed.
    await this.saveCatalog();
  }

  private async failUpdate(environment: Environment, previousRevisionId: string): Promise<void> {
    environment.currentRevisionId = previousRevisionId;
    environment.status = "failed";
    environment.error = "In-place update failed; installed files may differ from the last successful revision. Retry through environment management.";
    environment.updatedAt = new Date().toISOString();
    await this.saveCatalog();
  }

  private enqueueMutation<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutationTail.then(operation, operation);
    this.mutationTail = result.then(() => undefined, () => undefined);
    return result;
  }

  private async bootstrapStarter(language: ScientificLanguage, reportSetupProgress = false): Promise<void> {
    const id = `starter-${language}`;
    let lastError: unknown;
    for (let attempt = 1; attempt <= STARTER_BOOTSTRAP_ATTEMPTS; attempt++) {
      // A failed create leaves a half-populated prefix behind; conda records
      // absolute paths, so the retry starts at a fresh revision directory
      // instead of writing into the remains of the last attempt.
      const revisionId = `rev-${randomUUID()}`;
      const prefix = this.revisionPath(id, revisionId);
      const previousCatalog = structuredClone(this.catalog);
      await mkdir(resolve(prefix, ".."), { recursive: true });
      try {
        await this.runProvisioner([
          "create", "--yes", ...this.offlineArguments(), "--strict-channel-priority", "--override-channels", "--prefix", prefix,
          ...this.config.allowedChannels.flatMap((channel) => ["--channel", channel]),
          ...starterPackages(language),
        ], `bootstrap-${language}-attempt-${attempt}`);
        const revision = await this.recordRevision(id, revisionId, language, prefix, this.config.allowedChannels);
        const createdAt = new Date().toISOString();
        this.catalog.environments.push({
          createdAt,
          currentRevisionId: revision.id,
          id,
          kind: "starter",
          language,
          name: language === "python" ? "Starter Python" : "Starter R",
          updatedAt: createdAt,
        });
        await this.saveCatalog();
        return;
      } catch (error) {
        this.catalog = previousCatalog;
        await this.removeEnvironmentPrefix(id);
        lastError = error;
        if (attempt >= STARTER_BOOTSTRAP_ATTEMPTS || !isRetryableStarterFailure(error)) {
          throw await this.explainProvisioningFailure(error);
        }
        if (reportSetupProgress) this.reportStarterBootstrapRetry(attempt, error);
        await sleepMs(retryDelayMs(attempt, STARTER_BOOTSTRAP_RETRY_BASE_MS, STARTER_BOOTSTRAP_RETRY_MAX_MS, Math.random));
      }
    }
    throw await this.explainProvisioningFailure(lastError);
  }

  private async persistLocalWheel(workspaceRoot: string, sourcePath: string): Promise<EnvironmentLocalWheel> {
    const normalizedPath = sourcePath.trim();
    if (!normalizedPath || normalizedPath.length > 512 || isAbsolute(normalizedPath)) {
      throw new Error("Local wheel paths must be non-empty workspace-relative paths of at most 512 characters");
    }
    if (!isLocalWheelPath(normalizedPath)) throw new Error("Local package paths must end in .whl");

    const resolvedWorkspace = await realpath(workspaceRoot);
    const requestedSource = resolve(resolvedWorkspace, normalizedPath);
    if (requestedSource === resolvedWorkspace || !requestedSource.startsWith(`${resolvedWorkspace}${sep}`)) {
      throw new Error(`Local wheel path escapes the Session workspace: ${normalizedPath}`);
    }
    const resolvedSource = await realpath(requestedSource);
    if (resolvedSource === resolvedWorkspace || !resolvedSource.startsWith(`${resolvedWorkspace}${sep}`)) {
      throw new Error(`Local wheel path escapes the Session workspace: ${normalizedPath}`);
    }
    const sourceMetadata = await stat(resolvedSource);
    if (!sourceMetadata.isFile()) throw new Error(`Local wheel must be a regular file: ${normalizedPath}`);

    const sourceHash = await fileSha256(resolvedSource);
    const incoming = resolve(this.wheelsRoot, `.incoming-${randomUUID()}.whl`);
    try {
      await copyFile(resolvedSource, incoming, constants.COPYFILE_EXCL);
      const [copiedHash, copiedMetadata] = await Promise.all([fileSha256(incoming), stat(incoming)]);
      if (copiedHash !== sourceHash) throw new Error(`Local wheel changed while it was copied: ${normalizedPath}`);
      const filename = basename(normalizedPath);
      const storedDirectory = resolve(this.wheelsRoot, copiedHash);
      const storedPath = resolve(storedDirectory, filename);
      await mkdir(storedDirectory, { recursive: true });
      try {
        await access(storedPath, constants.F_OK);
        const [existingHash, existingMetadata] = await Promise.all([fileSha256(storedPath), stat(storedPath)]);
        if (existingHash !== copiedHash || existingMetadata.size !== copiedMetadata.size) {
          throw new Error(`Stored local wheel failed integrity verification: ${normalizedPath}`);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        await renameReplace(incoming, storedPath);
      }
      return {
        content: { hash: copiedHash, size: copiedMetadata.size },
        filename,
        manager: "pip",
        sourcePath: normalizedPath,
        ...wheelDistribution(filename),
      };
    } finally {
      await rm(incoming, { force: true });
    }
  }

  private currentRevision(environmentId: string): EnvironmentRevision {
    return this.requiredRevision(this.requiredEnvironment(environmentId).currentRevisionId);
  }

  private async loadCatalog(): Promise<void> {
    try {
      const parsed = JSON.parse(await readFile(this.catalogPath, "utf8")) as EnvironmentCatalog;
      if (parsed.version !== CATALOG_VERSION || !Array.isArray(parsed.environments) || !Array.isArray(parsed.revisions)) {
        throw new Error("Scientific environment catalog has an unsupported format");
      }
      this.catalog = parsed;
      for (const environment of this.catalog.environments) {
        if (environment.status === "updating") {
          environment.status = "failed";
          environment.error = "Environment update was interrupted; repair through environment management before execution.";
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.catalog = emptyCatalog();
    }
  }

  private async recordRevision(
    environmentId: string,
    revisionId: string,
    language: ScientificLanguage,
    prefix: string,
    channels: string[],
    additionalPackages: string[] = [],
    localWheels: EnvironmentLocalWheel[] = [],
  ): Promise<EnvironmentRevision> {
    const listOutput = await this.runProvisioner(["list", "--json", "--prefix", prefix], `snapshot-${revisionId}`);
    const listed = parseProvisionedPackageList(listOutput);
    const pythonPath = environmentInterpreterPath(prefix, "python");
    const rPath = environmentInterpreterPath(prefix, "r");
    const pythonInstalled = await access(pythonPath, constants.X_OK).then(() => true, () => false);
    const rInstalled = await access(rPath, constants.X_OK).then(() => true, () => false);
    const python = pythonInstalled ? JSON.parse(await this.runManagedCommand(pythonPath, ["-I", "-c",
      "import importlib.metadata as m,json; print(json.dumps(sorted([{'name':d.metadata['Name'],'version':d.version,'installer':(d.read_text('INSTALLER') or '').strip()} for d in m.distributions()],key=lambda d:d['name'] or '')))"
    ], `python-inventory-${revisionId}`)) as Array<{ name: string; version: string; installer: string }> : [];
    if (!Array.isArray(python) || python.some((p) => !p.name || !p.version)) throw new Error("Invalid Python package inventory");
    const rOutput = rInstalled ? await this.runManagedCommand(rPath, ["--vanilla", "--slave", "-e",
      'p <- installed.packages(fields="Repository"); write.table(p[,c("Package","Version","Repository"),drop=FALSE],stdout(),sep="\\t",row.names=FALSE,col.names=FALSE,quote=FALSE)'
    ], `r-inventory-${revisionId}`) : "";
    const r = rOutput.trim() ? rOutput.trim().split("\n").map((line) => {
      const [name, version, repository] = line.split("\t");
      if (!name || !version) throw new Error("Invalid R package inventory");
      return { name, version, repository };
    }) : [];
    const packages = uniqueSorted([...listed.flatMap((item) => item.name && item.version
      ? [`${item.name}=${item.version}${item.build_string ? `=${item.build_string}` : ""}`]
      : []), ...python.map((p) => `python:${p.name}==${p.version}`), ...r.map((p) => `r:${p.name}==${p.version}`)]);
    const languagePackage = packages.find((item) => item.startsWith(language === "python" ? "python=" : "r-base="));
    const languageVersion = languagePackage?.split("=")[1] ?? "unknown";
    const createdAt = new Date().toISOString();
    const snapshotContent = `${JSON.stringify({
      channels: uniqueSorted(channels),
      createdAt,
      environmentId,
      format: "sciencediscovery-environment-revision-v2",
      installed: { conda: listed, python, r },
      requestedChanges: additionalPackages,
      reconstruction: { status: "reference-only", reason: "Package inventory is retained; remote installation artifacts are not guaranteed to remain available." },
      language,
      ...(localWheels.length ? { localWheels } : {}),
      packages,
      platform: this.config.platform ?? `${process.platform}-${process.arch}`,
      provisioner: basename(this.provisionerPath),
      revisionId,
    }, null, 2)}\n`;
    const snapshotBytes = Buffer.from(snapshotContent);
    const snapshotHash = createHash("sha256").update(snapshotBytes).digest("hex");
    await writeFile(resolve(this.snapshotsRoot, `${revisionId}.json`), snapshotBytes, { flag: "wx" });
    const revision: EnvironmentRevision = {
      channels: uniqueSorted(channels),
      createdAt,
      environmentId,
      id: revisionId,
      language,
      languageVersion,
      ...(localWheels.length ? { localWheels: structuredClone(localWheels) } : {}),
      packages,
      packageSpecHash: snapshotHash,
      platform: this.config.platform ?? `${process.platform}-${process.arch}`,
      provisioner: basename(this.provisionerPath),
      runnerVersion: this.config.runnerVersion,
      snapshot: { hash: snapshotHash, size: snapshotBytes.length },
    };
    this.catalog.revisions.push(revision);
    return revision;
  }

  private requiredEnvironment(id: string): Environment {
    const known = [...this.catalog.environments, ...this.externalEnvironments];
    const environment = known.find((candidate) => candidate.id === id);
    if (environment) return environment;
    // Callers often pass the human-readable name shown in a listing, which is
    // not an addressable id. Say the matching id and that the name is only a
    // label, then list the ids that can be passed (#2406).
    const byName = known.find((candidate) => candidate.name === id);
    const ids = known.map((candidate) => JSON.stringify(candidate.id));
    throw new Error(
      `Unknown scientific environment: ${id}.`
      + (byName ? ` Did you mean id="${byName.id}"? (name is display-only; pass id)` : "")
      + (ids.length
        ? ` Available: ${ids.slice(0, 10).join(", ")}${ids.length > 10 ? ", …" : ""}`
        : " No scientific environments exist yet; create one before using it."),
    );
  }

  private requiredRevision(id: string): EnvironmentRevision {
    const revision = this.catalog.revisions.find((candidate) => candidate.id === id);
    if (revision) return revision;
    // The caller reads these ids out of a listing and types one back, and they
    // are 36-character UUIDs: a single transposed character is the likely
    // mistake, and "unknown revision" alone leaves nothing to correct with —
    // seen live, an agent guessing at a second id after the first was a typo of
    // a revision that did exist. The known ids are right here, so say them.
    const known = this.catalog.revisions.map((candidate) => candidate.id);
    throw new Error(
      `Unknown environment revision: ${id}.`
      + (known.length
        ? ` Known revisions: ${known.slice(0, 10).join(", ")}${known.length > 10 ? ", …" : ""}`
        : " No environment revisions exist yet; create one before running against it."),
    );
  }

  /**
   * Refuse a layout whose deepest member cannot be addressed, before micromamba
   * runs (#1104). Windows-only: MAX_PATH does not bound POSIX paths, so the same
   * numbers there would reject installations that work.
   */
  private assertPathBudget(): void {
    const platform = this.config.platform ?? process.platform;
    if (platform !== "win32") return;
    const problems = inspectPathBudget({
      cacheRoot: this.packagesRoot ?? resolve(this.config.root, "provisioner", "pkgs"),
      channels: this.config.allowedChannels,
      // The deepest prefix any environment will use, not the one being set up:
      // `task-<uuid>` is 41 characters against `starter-python`'s 14, so a check
      // against the starter would pass a data directory that later overflows when
      // a task environment is created (#1104 review). The canonical compact
      // layout is what a new task will use; a persisted full-id prefix is never
      // renamed, so it cannot be made to fit by this check.
      revisionPrefix: this.canonicalRevisionPrefix(`task-${"0".repeat(36)}`, `rev-${"0".repeat(36)}`),
      platform,
    });
    if (!problems.length) return;
    throw new PathBudgetExceededError(problems, describePathBudgetProblems(problems, windowsLongPathsEnabled(platform)));
  }

  /**
   * Turn libmamba's "the file it just wrote is missing" trail into the reason and
   * the remedy, and clear the shared cache once when it is the managed default.
   *
   * The validation and removal happen inside the pinned binary, so the message is
   * what this repository owns. Left as written it reports a corrupt cache, which
   * invites wiping and re-downloading into the same too-deep layout.
   */
  private async explainProvisioningFailure(error: unknown): Promise<unknown> {
    if ((this.config.platform ?? process.platform) !== "win32") return error;
    const detail = [error instanceof Error ? error.message : String(error),
      (error as { stdout?: string }).stdout ?? "", (error as { stderr?: string }).stderr ?? ""].join("\n");
    // [W15 access-violation face] A provisioner that dies with 0xC0000005
    // (STATUS_ACCESS_VIOLATION; Node surfaces it as error.code 3221225477
    // or -1073741819) is the machine's broken VC++ runtime shape, not a
    // package, network or path problem — every other diagnostic here would
    // send the user down the wrong track. Translate it into the two
    // operator fixes BEFORE anything else can mask it (the message is what
    // GET setup surfaces to the settings page, so this is the user-facing
    // hint the field asked for).
    const exitCode = (error as { code?: unknown }).code;
    if (exitCode === 3221225477 || exitCode === -1073741819
      || /3221225477|1073741819|0xC0000005|Access is denied/i.test(detail)) {
      const diagnostic = [
        "The environment provisioner (micromamba) crashed with a Windows access violation (0xC0000005). This is a machine-level runtime problem, not a package or network failure.",
        "Fix it with either of the following, then retry from System Settings:",
        "1. Install the Microsoft Visual C++ Redistributable (x64): https://aka.ms/vs/17/release/vc_redist.x64.exe",
        "2. Or run an administrator terminal: sfc /scannow (repairs corrupted system files, takes several minutes), then restart the app.",
      ].join("\n");
      return new Error(`${diagnostic}\n\nOriginal output:\n${detail.slice(0, 1200)}`);
    }
    if (!looksLikePathLengthFailure(detail)) return error;
    const root = this.packagesRoot;
    let reset = "";
    // Only a directory the Runner owns is cleared; a configured cache may hold
    // seeds the operator put there, and re-extracting into it is their call.
    if (root && !this.config.packageCacheDir) {
      await rm(root, { force: true, recursive: true });
      await mkdir(root, { recursive: true });
      reset = ` The managed package cache at ${root} was reset, so the next attempt starts from a clean extract.`;
    }
    const longPaths = windowsLongPathsEnabled();
    const diagnostic = [
      "The provisioner reported over-long paths as missing files; the package cache could not be validated, which is not a download or disk failure.",
      `Cache root: ${root ?? "unset"}`,
      `LongPathsEnabled: ${longPaths === true ? "1" : longPaths === false ? "0" : "unknown on this host"}`,
      `A member path must stay at or under ${MAX_PATH_USABLE} characters; shorten the cache root (SCIENCE_AGENT_PACKAGE_CACHE_DIR) or the Runner data directory.${reset}`,
    ].join("\n");
    return new Error(`${diagnostic}\n\nOriginal output:\n${detail.slice(0, 1200)}`);
  }

  /** Where a new prefix is created: compact names keep the default Windows
   * data directory inside MAX_PATH. Public ids and the catalog format are
   * unchanged. */
  private canonicalRevisionPrefix(environmentId: string, revisionId: string): string {
    return resolve(this.revisionsRoot, environmentDirectoryName(environmentId), revisionDirectoryName(revisionId));
  }

  /**
   * Resolve the prefix an environment was actually created at.
   *
   * Old releases stored the full ids. Those directories are never renamed:
   * conda records absolute paths in its metadata, so moving one invalidates
   * it. The catalog stores no path, which leaves two addressable names to
   * probe: the compact canonical one and the legacy full-id one. A revision
   * the catalog already records falls back to the legacy name even when
   * MAX_PATH makes neither directory addressable — the reported 283-character
   * install is preserved rather than silently repointed at an empty prefix.
   */
  private revisionPath(environmentId: string, revisionId: string): string {
    const canonical = this.canonicalRevisionPrefix(environmentId, revisionId);
    if (existsSync(canonical)) return canonical;
    // Task environment directories are distinct between the two layouts
    // (`task-<12 hex>` vs `task-<uuid>`), so an addressable compact parent
    // proves this environment was created here even if the revision directory
    // is currently missing. Starter directories share their name, so this
    // cannot distinguish them and the legacy probe below decides.
    if (environmentId.startsWith("task-") && existsSync(dirname(canonical))) return canonical;
    const legacy = resolve(this.revisionsRoot, environmentId, revisionId);
    if (legacy === canonical) return canonical;
    if (existsSync(legacy)) return legacy;
    return this.catalog.revisions.some((revision) => revision.id === revisionId) ? legacy : canonical;
  }

  /** Both layouts a persisted environment may occupy. */
  private environmentDirectories(environmentId: string): readonly [string, string] {
    const canonical = resolve(this.revisionsRoot, environmentDirectoryName(environmentId));
    const legacy = resolve(this.revisionsRoot, environmentId);
    return canonical === legacy ? [canonical, canonical] : [canonical, legacy];
  }

  /**
   * Remove an environment's physical tree without touching anything it did
   * not create. A compact environment has no legacy directory; probing that
   * full-id path on Windows can itself fail when it is over MAX_PATH, so the
   * legacy tree is only walked when it is addressable or no compact tree
   * exists (the pre-compact layout).
   */
  private async removeEnvironmentPrefix(environmentId: string): Promise<void> {
    const [canonical, legacy] = this.environmentDirectories(environmentId);
    const canonicalExists = existsSync(canonical);
    for (const directory of new Set([canonical, legacy])) {
      if (directory === legacy && canonicalExists && !existsSync(legacy)) continue;
      await rm(directory, { force: true, recursive: true });
    }
  }

  private offlineArguments(): string[] {
    return this.config.packageCacheDir ? ["--offline"] : [];
  }

  /** pip reaches a SOCKS route through requests/urllib3, which needs PySocks —
   * a starter-package contract newer task environments were cloned without.
   * Install it into the target prefix before pip runs, so the child's own
   * proxy resolution cannot fail on "Missing dependencies for SOCKS support".
   * The check is a cheap interpreter probe, so unproxied installs pay one
   * short-lived process; offline caches skip it (the seeded cache is expected
   * to carry the starter contract). */
  private async ensurePipProxyDependency(prefix: string, jobId: string): Promise<void> {
    if (this.config.packageCacheDir) return;
    const proxy = proxyProcessEnvironment(this.networkProxy);
    const routed = [proxy.all_proxy, proxy.ALL_PROXY].find((value) => typeof value === "string" && value.startsWith("socks5:"));
    if (!routed) return;
    const interpreter = environmentInterpreterPath(prefix, "python");
    const probe = await this.provisioner(
      interpreter,
      ["-I", "-c", "import socks"],
      `socks-probe-${jobId}`.replace(/[^a-zA-Z0-9-]/g, "-").slice(0, 128),
      proxy,
    ).then(() => true, () => false);
    if (probe) return;
    await this.runProvisioner([
      "install", "--yes", "--strict-channel-priority", "--override-channels", "--prefix", prefix,
      ...this.config.allowedChannels.flatMap((channel) => ["--channel", channel]),
      "pysocks",
    ], `socks-dep-${jobId}`);
  }

  private async ensureManagedProvisioner(): Promise<void> {
    const release = managedMicromambaRelease();
    let installed: string | undefined;
    try {
      const bytes = await readFile(this.provisionerPath);
      const hash = createHash("sha256").update(bytes).digest("hex");
      // A file that is not the pinned release is replaced, not raised. It is a
      // managed path the Runner owns: a half-finished transfer, a version this
      // build no longer pins, or a copy seeded for another architecture all
      // leave something here that only reinstalling can fix, and stopping with
      // "verification failed" left the machine stuck on it forever.
      if (hash !== release.sha256) installed = `replaced a file that was not the pinned ${release.version} release`;
      else await access(this.provisionerPath, constants.X_OK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") installed = "installed";
      else if ((error as NodeJS.ErrnoException).code === "EACCES") installed = "replaced a file the Runner could not execute";
      else throw error;
    }
    if (installed) {
      await rm(this.provisionerPath, { force: true }).catch(() => undefined);
      await this.provisionerInstaller(this.provisionerPath);
    }
    await this.validateProvisioner();
  }

  private async validateProvisioner(): Promise<void> {
    await access(this.provisionerPath, constants.X_OK).catch((error) => {
      throw new Error(`Scientific environment provisioner is unavailable: ${this.provisionerPath}`, { cause: error });
    });
  }

  private async validateStarter(language: ScientificLanguage): Promise<void> {
    const runtime = this.resolveRuntimeUnchecked(undefined, language);
    await access(runtime.interpreterPath, constants.X_OK);
    await this.snapshotBytes(runtime.revision.id);
  }

  /** Bring a persisted starter forward when the product's required package
   * contract grows. The prefix is updated in place, while the new inventory is
   * recorded as a distinct audit revision just like an ordinary task update.
   * `bestEffort` restores the starter to its prior ready state instead of
   * marking it failed when the upgrade cannot run (see the caller). */
  private async upgradeStarterPackages(language: ScientificLanguage, bestEffort = false): Promise<void> {
    const environment = this.requiredEnvironment(`starter-${language}`);
    const previousRevision = this.currentRevision(environment.id);
    const installedNames = new Set(previousRevision.packages
      .filter((value) => !value.includes(":"))
      .map((value) => value.split(/[<>=!~]/, 1)[0]!.toLowerCase()));
    const missing = starterPackages(language).filter((specification) => {
      const name = specification.split(/[<>=!~]/, 1)[0]!.toLowerCase();
      return !installedNames.has(name);
    });
    if (!missing.length) return;

    const revisionId = `rev-${randomUUID()}`;
    const prefix = this.revisionPath(environment.id, environment.runtimeRevisionId ?? previousRevision.id);
    await this.beginUpdate(environment);
    try {
      await this.runProvisioner([
        "install", "--yes", ...this.offlineArguments(), "--strict-channel-priority", "--override-channels", "--prefix", prefix,
        ...this.config.allowedChannels.flatMap((channel) => ["--channel", channel]),
        ...missing,
      ], `upgrade-${environment.id}-${revisionId}`);
      const revision = await this.recordRevision(
        environment.id, revisionId, language, prefix, this.config.allowedChannels,
        missing.map((specification) => `runner:starter-upgrade:${specification}`),
      );
      environment.currentRevisionId = revision.id;
      environment.status = "ready";
      delete environment.error;
      environment.updatedAt = new Date().toISOString();
      await this.saveCatalog();
    } catch (error) {
      if (bestEffort) {
        // The prefix still runs; the upgrade is a forward-only convenience.
        // Keeping it "failed" would close the whole capability over a prefix
        // that works — the exact outcome this path exists to avoid.
        environment.currentRevisionId = previousRevision.id;
        environment.status = "ready";
        delete environment.error;
        environment.updatedAt = new Date().toISOString();
        await this.saveCatalog();
        throw error;
      }
      await this.failUpdate(environment, previousRevision.id);
      throw withPackageInstallGuidance(error);
    }
  }

  /** The starter-package upgrade is a forward-only convenience for persisted
   * starters: the existing prefix stays usable even when the upgrade cannot
   * run (an offline cache not yet re-seeded with a newly contracted package,
   * a temporarily unreachable channel). Failing the whole setup here would
   * close the entire environment capability over a prefix that works, so the
   * error is surfaced as the setup message instead and startup continues.
   * validateStarter below still gates on a prefix that cannot run Python. */
  private async upgradeStarterPackagesBestEffort(language: ScientificLanguage): Promise<void> {
    try {
      await this.upgradeStarterPackages(language, true);
      this.starterUpgradeNotice = undefined;
    } catch (error) {
      // Recorded as a notice: the success paths that follow must not erase it,
      // and the setup getter appends it to the final message.
      const reason = error instanceof Error ? error.message : String(error);
      this.starterUpgradeNotice = `Starter package upgrade skipped: ${reason}`;
    }
  }

  private updateSetup(
    state: ScientificEnvironmentSetup["state"],
    phase: ScientificEnvironmentSetup["phase"],
    message: string,
    options: { completed?: boolean } = {},
  ): void {
    const now = new Date().toISOString();
    this.setupState = state;
    this.setupPhase = phase;
    this.setupMessage = message;
    this.setupUpdatedAt = now;
    if (options.completed) this.setupCompletedAt = now;
  }

  private createSetupComponent(
    state: ScientificEnvironmentSetup["state"],
    phase: ScientificEnvironmentSetup["phase"],
    message: string,
  ): ScientificEnvironmentSetup["components"]["conda"] {
    return {
      action: null,
      completedAt: null,
      error: null,
      message,
      phase,
      retry: null,
      startedAt: null,
      state,
      updatedAt: this.setupUpdatedAt,
    };
  }

  private updateSetupComponent(
    component: keyof ScientificEnvironmentSetup["components"],
    state: ScientificEnvironmentSetup["state"],
    phase: ScientificEnvironmentSetup["phase"],
    message: string,
    options: {
      action?: string;
      completed?: boolean;
      error?: string;
      retry?: ScientificEnvironmentSetup["components"]["conda"]["retry"];
      started?: boolean;
    } = {},
  ): void {
    const now = new Date().toISOString();
    const current = this.setupComponents[component];
    this.setupComponents[component] = {
      action: options.action ?? null,
      completedAt: options.completed ? now : null,
      error: options.error ?? null,
      message,
      phase,
      retry: options.retry ?? null,
      startedAt: options.started && !current.startedAt ? now : current.startedAt,
      state,
      updatedAt: now,
    };
  }

  private reportStarterBootstrapRetry(attempt: number, error: unknown): void {
    const redacted = redactNetworkError(error);
    const lastError = redacted.length <= STARTER_BOOTSTRAP_RETRY_ERROR_LIMIT
      ? redacted
      : `${redacted.slice(0, STARTER_BOOTSTRAP_RETRY_ERROR_LIMIT - 1)}…`;
    const retry: NonNullable<ScientificEnvironmentSetup["components"]["conda"]["retry"]> = {
      attempt,
      lastError,
      maxAttempts: STARTER_BOOTSTRAP_ATTEMPTS,
    };
    const message = `Creating the managed Python base environment `
      + `(attempt ${attempt}/${STARTER_BOOTSTRAP_ATTEMPTS} failed; retrying): ${lastError}`;
    this.updateSetupComponent("conda", "installing", "creating-python-base", message, { retry, started: true });
    this.updateSetup("installing", "creating-python-base", message);
  }

  private failSetup(error: unknown, component: keyof ScientificEnvironmentSetup["components"]): void {
    this.lastSetupError = redactNetworkError(error);
    const micromambaFailure = component === "micromamba";
    const message = micromambaFailure ? "micromamba setup failed" : "Conda environment setup failed";
    const action = micromambaFailure
      ? this.provisionerAction(error)
      : "Check free disk space and write permissions in the Runner data directory, then the configured Conda channels or offline cache, and retry setup. Existing system Conda and shell settings are not modified.";
    this.updateSetupComponent(component, "failed", "failed", message, {
      action,
      completed: true,
      error: this.lastSetupError,
    });
    this.updateSetup("failed", "failed", message, { completed: true });
  }

  /**
   * What the operator can actually do next. "Retry" was the only advice this
   * gave, which is useless on a machine that has no route to the release host:
   * retrying fails identically forever, and nothing said that a mirror, a
   * pre-placed executable or the control plane's own copy would fix it.
   */
  private provisionerAction(error: unknown): string {
    if (this.config.provisionerPath) {
      return `Verify that ${this.config.provisionerPath} exists on this machine, is executable by the Runner user, and is the pinned micromamba release, then retry setup.`;
    }
    const failure = error instanceof ManagedProvisionerError ? error.failure : undefined;
    if (failure === "download") {
      return `This machine could not reach the release. Either give it a route, point SCIENCE_AGENT_MICROMAMBA_BASE_URL at a mirror it can reach, or place the pinned micromamba at ${this.provisionerPath} (a Runner deployed over SSH is seeded with it automatically when the control plane can reach the release). Then retry setup.`;
    }
    if (failure === "verify") {
      return "The downloaded file is not the pinned release. If SCIENCE_AGENT_MICROMAMBA_BASE_URL points at a mirror, check that the mirror serves the pinned version unmodified, then retry setup.";
    }
    if (failure === "write") {
      return `The Runner user could not write ${this.provisionerPath}. Check ownership, permissions and free space on the Runner data directory, then retry setup.`;
    }
    return "Retry setup. If it fails again, verify access to the pinned micromamba release and write access to the application data directory.";
  }

  private async runProvisioner(arguments_: string[], jobId: string): Promise<string> {
    return await this.provisioner(
      this.provisionerPath,
      ["--no-rc", ...arguments_],
      jobId.replace(/[^a-zA-Z0-9-]/g, "-").slice(0, 128),
      proxyProcessEnvironment(this.networkProxy),
    );
  }

  private async runManagedCommand(executable: string, arguments_: string[], jobId: string): Promise<string> {
    // The scoped proxy decides routing; the pip resilience defaults are unrelated
    // to it and stay, so a flaky mirror retries instead of failing at once.
    const environment: NodeJS.ProcessEnv = {
      ...proxyProcessEnvironment(this.networkProxy),
      PIP_DEFAULT_TIMEOUT: process.env.PIP_DEFAULT_TIMEOUT || "20",
      PIP_RETRIES: process.env.PIP_RETRIES || "1",
    };
    delete environment.PYTHONHOME;
    delete environment.PYTHONPATH;
    delete environment.PYTHONUSERBASE;
    return await this.provisioner(
      executable,
      arguments_,
      jobId.replace(/[^a-zA-Z0-9-]/g, "-").slice(0, 128),
      environment,
    );
  }

  private async saveCatalog(): Promise<void> {
    const temporary = `${this.catalogPath}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(this.catalog, null, 2)}\n`, { mode: 0o600 });
    await renameReplace(temporary, this.catalogPath);
  }
}

export const SCIENTIFIC_STARTER_PACKAGES: Record<ScientificLanguage, string[]> = {
  python: starterPackages("python"),
  r: starterPackages("r"),
};
export const MANAGED_MICROMAMBA_ARCHITECTURE_RELEASES = MANAGED_MICROMAMBA_RELEASES;
