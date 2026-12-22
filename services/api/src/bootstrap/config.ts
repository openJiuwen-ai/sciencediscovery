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

import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { DEFAULT_SYSTEM_QUOTA_SETTINGS, DEFAULT_SYSTEM_TIMEOUT_SETTINGS } from "@sciencediscovery/schema";

import {
  DEFAULT_AGENT_IDLE_TIMEOUT_MS as DEFAULT_GATEWAY_IDLE_TIMEOUT_MS,
  DEFAULT_AGENT_TURN_TIMEOUT_MS as DEFAULT_GATEWAY_TURN_TIMEOUT_MS,
} from "../native-agent/index.js";
import {
  AUTH_TOKEN_FILE,
  resolveBootstrapToken,
  type BootstrapTokenSource,
} from "../http/bootstrap-tokens.js";
import {
  DEFAULT_WORKSPACE_MAX_BYTES,
  DEFAULT_WORKSPACE_UPLOAD_MAX_FILE_BYTES,
  DEFAULT_WORKSPACE_UPLOAD_MAX_REQUEST_BYTES,
  type WorkspaceUploadLimits,
} from "../workspace-upload.js";

/** The packaged application's build identity, as the desktop shell forwards it
 *  through `SD_BUILD_*`. Every string is optional because an old payload can
 *  lack fields; `platform` comes from this process's own platform. */
export interface ApiBuildIdentity {
  appVersion?: string;
  repoCommit?: string;
  builtAt?: string;
  platform: string;
}

export interface ServerConfig {
  authToken: string;
  /** How `authToken` was obtained; startup output only echoes a managed token. */
  authTokenSource?: BootstrapTokenSource;
  /** Present only when the desktop shell started this process with at least
   *  one `SD_BUILD_*` variable (see `packagedEnv()`). A server or browser-only
   *  dev stack omits it, and `/health` then omits `build` too. */
  build?: ApiBuildIdentity;
  /** Account service used to verify the bearer on the loopback token route.
   *  Empty means the route fails closed instead of handing out the token. */
  accountsBaseUrl?: string;
  dataDir: string;
  host: string;
  /** Model catalog snapshot written at packaging time. It is the offline
   *  fallback for a first start that has never refreshed the catalog, so a
   *  Docker image or release binary is useful without network. */
  modelCatalogPath: string;
  paperPythonPath: string;
  paperWorkerPath: string;
  /**
   * [D3 P2-2] Frozen rail: when a sd-services onedir exists, the paper
   * worker spawns as `<exe> paper <pdf> <out>` (the dispatcher's paper
   * entry runs the loose-file worker). Undefined keeps the venv rail
   * (`pythonPath + workerPath`), which P3-3 retires after P4's window.
   */
  paperFrozenCommand?: { exe: string; args: string[] };
  port: number;
  /**
   * The port users open when another process owns the public one (the JiuwenSwarm adapter sits in front of
   * this API and moves it to port + 100). Only the sign-in link uses it; absent, it is `port`.
   */
  publicPort?: number;
  runnerToken: string;
  runnerUrl: string;
  /** Origin of the Skill hub the Skill marketplace reads. Empty or absent
   *  means no marketplace: its routes answer `SKILL_HUB_DISABLED`. */
  skillHubBaseUrl?: string;
  sshConfigPath: string;
  staticDir: string;
  /**
   * Agent-loop timeouts. The `gateway` prefix is the settled name of the
   * environment variables and persisted settings, kept for compatibility; the
   * loop they bound runs inside this process.
   */
  /** Maximum time without model-stream progress before the run is stalled. */
  gatewayIdleTimeoutMs: number;
  /** Hard upper bound for a complete agent turn. */
  gatewayTurnTimeoutMs: number;
  /** Initial Runner execution timeout; persisted settings override after first load. */
  runnerExecTimeoutMs: number;
  /** Initial persistent-kernel idle timeout. */
  kernelIdleTimeoutMs: number;
  /** Initial permission-decision wait timeout. */
  permissionWaitTimeoutMs: number;
  /** Initial runner workspace total quota; persisted settings override after first load. */
  runnerMaxWorkspaceBytes: number;
  /** Initial runner output retain budget; persisted settings override after first load. */
  runnerMaxOutputBytes: number;
  /** URL the gateway's proxy tools call back into to run Node tool handlers. */
  /** Multipart upload and Session workspace quotas. */
  workspaceUpload: WorkspaceUploadLimits;
  /**
   * Seed one finished Session into a data directory that has no conversation
   * of its own, so a first install opens on something to read rather than an
   * empty sidebar. `loadServerConfig` turns this on unless
   * `SCIENCE_AGENT_SAMPLE_SESSION` says otherwise; absent means off, which is
   * what a config built by hand — every test config — wants.
   */
  sampleSession?: boolean;
  usageExchangeRates?: {
    enabled: boolean;
    sourceUrl: string;
    timeoutMs: number;
    ttlMs: number;
  };
  /** Memory-graph sidecar (services/memory-graph, Python FastAPI, loopback).
   *  The on/off switch lives in the store (System Settings → Memory graph),
   *  not in env, so there is no `enabled` here. `neo4jPassword` is read from
   *  `.env` only as a one-time first-boot seed for the encrypted store; the
   *  runtime reads the store (set via the UI). */
  memoryGraph: {
    url: string;
    internalToken: string;
    neo4jPassword?: string;
    /** False where this deployment runs no memory-graph sidecar (the Docker image): a new data directory then
     *  starts with the graph off instead of on and degraded. Only seeds a new directory, like the defaults.
     *  Absent means available. */
    available?: boolean;
  };
  /** Research-case index. Off means recall stays on its keyword path only; the
   *  switch may also come from the environment for a deployment that has no UI
   *  for it yet. */
  caseIndex?: {
    enabled: boolean;
  };
  /** Semantic recall backend (T11): a text-embedding service over loopback.
   *  Absent leaves recall on keywords alone, which is the supported default. */
  caseSemantic?: {
    url: string;
    internalToken?: string;
    /** The embedding model's own name, recorded so a stored vector is never
     *  compared with a vector from a different model. */
    model: string;
    timeoutMs: number;
  };
  /** Evolve search sidecar (services/evolve, Python FastAPI, loopback). It
   *  holds no business state and never receives a model key, so there is
   *  nothing here but where to reach it and the shared loopback token. */
  evolve: {
    url: string;
    internalToken: string;
    controlUrl?: string;
    controlToken?: string;
    /** Whether candidates may execute without an isolation backend.
     *
     *  False everywhere a real sandbox exists. The Windows desktop sets it
     *  because bubblewrap and Seatbelt have no Windows equivalent; even then a
     *  run only proceeds when its goal carries the user's confirmation, and
     *  pre-flight refuses one that does not. Never a default: a server that
     *  forgot the variable must not quietly run model-written code unconfined.
     *  Absent means false; the loader always writes it. */
    unisolated?: boolean;
  };
}

const moduleDirectory = dirname(fileURLToPath(import.meta.url));
export const repositoryRoot = resolve(moduleDirectory, "../../../..");

const DEFAULT_USAGE_EXCHANGE_RATE_URL = "https://api.frankfurter.dev/v2/rate/USD/CNY";

function parseBooleanFlag(value: string | undefined, fallback: boolean): boolean {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return fallback;
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  throw new Error("Boolean environment flags must be one of true/false, yes/no, on/off, or 1/0");
}

export function loadServerConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  // Keep the single-user control plane local unless deployment explicitly opts in.
  const host = env.SCIENCE_AGENT_HOST?.trim() || "127.0.0.1";
  const rawPort = env.SCIENCE_AGENT_PORT?.trim() || "4310";
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error("SCIENCE_AGENT_PORT must be an integer between 0 and 65535");
  }
  const rawPublicPort = env.SCIENCE_AGENT_PUBLIC_PORT?.trim();
  const publicPort = rawPublicPort ? Number(rawPublicPort) : undefined;
  if (publicPort !== undefined && (!Number.isInteger(publicPort) || publicPort < 1 || publicPort > 65_535)) {
    throw new Error("SCIENCE_AGENT_PUBLIC_PORT must be an integer between 1 and 65535");
  }
  const parseTimeoutMilliseconds = (name: string, fallback: number): number => {
    const raw = env[name]?.trim();
    if (!raw) return fallback;
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`${name} must be a non-negative integer number of milliseconds`);
    }
    return value;
  };
  const gatewayIdleTimeoutMs = parseTimeoutMilliseconds(
    "SCIENCE_AGENT_GATEWAY_IDLE_TIMEOUT_MS",
    DEFAULT_GATEWAY_IDLE_TIMEOUT_MS,
  );
  const gatewayTurnTimeoutMs = parseTimeoutMilliseconds(
    "SCIENCE_AGENT_GATEWAY_TURN_TIMEOUT_MS",
    DEFAULT_GATEWAY_TURN_TIMEOUT_MS,
  );
  if (gatewayTurnTimeoutMs > 0 && gatewayIdleTimeoutMs > 0 && gatewayTurnTimeoutMs < gatewayIdleTimeoutMs) {
    throw new Error(
      "SCIENCE_AGENT_GATEWAY_TURN_TIMEOUT_MS must be greater than or equal to "
      + "SCIENCE_AGENT_GATEWAY_IDLE_TIMEOUT_MS when both timeouts are finite",
    );
  }
  const runnerExecTimeoutMs = parseTimeoutMilliseconds(
    "SCIENCE_AGENT_EXEC_TIMEOUT_MS",
    DEFAULT_SYSTEM_TIMEOUT_SETTINGS.runnerExecTimeoutMs,
  );
  const kernelIdleTimeoutMs = parseTimeoutMilliseconds(
    "SCIENCE_AGENT_KERNEL_IDLE_MS",
    DEFAULT_SYSTEM_TIMEOUT_SETTINGS.kernelIdleTimeoutMs,
  );
  const permissionWaitTimeoutMs = parseTimeoutMilliseconds(
    "SCIENCE_AGENT_PERMISSION_WAIT_TIMEOUT_MS",
    DEFAULT_SYSTEM_TIMEOUT_SETTINGS.permissionWaitTimeoutMs,
  );
  const usageExchangeRateTtlMs = parseTimeoutMilliseconds(
    "SCIENCE_AGENT_USAGE_EXCHANGE_RATE_TTL_MS",
    6 * 60 * 60 * 1000,
  );
  const usageExchangeRateTimeoutMs = parseTimeoutMilliseconds(
    "SCIENCE_AGENT_USAGE_EXCHANGE_RATE_TIMEOUT_MS",
    2500,
  );
  const parseByteLimit = (name: string, fallback: number): number => {
    const raw = env[name]?.trim();
    if (!raw) return fallback;
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`${name} must be a non-negative integer number of bytes`);
    }
    return value;
  };
  const runnerMaxWorkspaceBytes = parseByteLimit(
    "SCIENCE_AGENT_MAX_WORKSPACE_BYTES",
    DEFAULT_SYSTEM_QUOTA_SETTINGS.runnerMaxWorkspaceBytes,
  );
  const runnerMaxOutputBytes = parseByteLimit(
    "SCIENCE_AGENT_MAX_OUTPUT_BYTES",
    DEFAULT_SYSTEM_QUOTA_SETTINGS.runnerMaxOutputBytes,
  );
  const dataDir = resolve(repositoryRoot, env.SCIENCE_AGENT_DATA_DIR?.trim() || ".sciencediscovery-data");
  // No fixed default credentials: an unset variable means "use the token this
  // installation generated on its first start", never a value an attacker could
  // guess from the source tree.
  const authToken = resolveBootstrapToken(dataDir, AUTH_TOKEN_FILE, env.SCIENCE_AGENT_AUTH_TOKEN);
  // [About] The shell's packagedEnv() passes the payload's identity here. An
  // empty variable is "not injected" (a visible `SD_BUILD_COMMIT=""` must not
  // become an empty commit field), and the whole record is omitted when no
  // field was supplied.
  const buildAppVersion = env.SD_BUILD_APP_VERSION?.trim() || undefined;
  const buildRepoCommit = env.SD_BUILD_COMMIT?.trim() || undefined;
  const buildAt = env.SD_BUILD_AT?.trim() || undefined;
  const build: ApiBuildIdentity | undefined = buildAppVersion !== undefined
    || buildRepoCommit !== undefined
    || buildAt !== undefined
    ? {
        ...(buildAppVersion !== undefined ? { appVersion: buildAppVersion } : {}),
        ...(buildRepoCommit !== undefined ? { repoCommit: buildRepoCommit } : {}),
        ...(buildAt !== undefined ? { builtAt: buildAt } : {}),
        platform: process.platform,
      }
    : undefined;
  return {
    authToken: authToken.token,
    authTokenSource: authToken.source,
    ...(build !== undefined ? { build } : {}),
    accountsBaseUrl: (env.SCIENCE_AGENT_ACCOUNTS_URL ?? "").trim().replace(/\/+$/u, ""),
    dataDir,
    gatewayIdleTimeoutMs,
    gatewayTurnTimeoutMs,
    host,
    kernelIdleTimeoutMs,
    modelCatalogPath: resolve(
      repositoryRoot,
      env.SCIENCE_AGENT_MODEL_CATALOG_PATH?.trim() || "resources/model-catalog/models-dev.json",
    ),
    paperPythonPath: env.SCIENCE_AGENT_PAPER_PYTHON_PATH?.trim()
      ? resolve(repositoryRoot, env.SCIENCE_AGENT_PAPER_PYTHON_PATH.trim())
      : resolve(dataDir, "envs/paper/bin/python"),
    paperWorkerPath: resolve(repositoryRoot, env.SCIENCE_AGENT_PAPER_WORKER_PATH?.trim() || "services/paper/paper_worker.py"),
    // [D3 P2-2] frozen rail: an explicit env override wins when the file is
    // actually runnable, else a sd-services onedir under the data dir (the
    // P2-5 assemble layout) is used when present. SD_SD_SERVICES_FREEZE=0
    // forces the venv rail (verification window). [PR #1806 review] the
    // explicit override is now existence-checked: the shell's env values are
    // platform-spelled (win32 `.exe`, darwin bare Mach-O), and a mismatched
    // value used to reach PaperService as a spawn target that does not
    // exist — a first-use failure, not a config choice. resolveMcpPython
    // applies the same runnableFile guard to the same env var.
    ...(() => {
      // [PR #1806 review] runnableFile — not bare existsSync — so a payload
      // file that lost its execute bit degrades to the next rail instead
      // of reaching PaperService as a spawn target that will fail. The
      // probe spelling is per-platform: the launcher is `.exe` on win32,
      // the bare Mach-O name on darwin (frozenExeName in bootstrap.ts).
      const runnableFile = (file: string): boolean => {
        try {
          const stat = statSync(file);
          if (!stat.isFile()) return false;
          return process.platform === "win32" || (stat.mode & 0o111) !== 0;
        } catch {
          return false;
        }
      };
      const explicit = env.SCIENCE_AGENT_SD_SERVICES_EXE?.trim();
      if (explicit) {
        const exe = resolve(repositoryRoot, explicit);
        if (runnableFile(exe)) return { paperFrozenCommand: { exe, args: ["paper"] } };
        // Unrunnable explicit value: fall through to the data-dir rail so
        // a stale env (e.g. a pre-fix shell) degrades instead of failing
        // the first paper dispatch.
      }
      if (env.SD_SD_SERVICES_FREEZE === "0") return {};
      const frozenExe = resolve(dataDir, "frozen", "sd-services", "sd-services", process.platform === "win32" ? "sd-services.exe" : "sd-services");
      return runnableFile(frozenExe) ? { paperFrozenCommand: { exe: frozenExe, args: ["paper"] } } : {};
    })(),
    port,
    ...(publicPort !== undefined ? { publicPort } : {}),
    permissionWaitTimeoutMs,
    runnerExecTimeoutMs,
    runnerMaxOutputBytes,
    runnerMaxWorkspaceBytes,
    runnerToken: env.SCIENCE_AGENT_RUNNER_TOKEN?.trim() || "sciencediscovery-runner-local",
    runnerUrl: env.SCIENCE_AGENT_RUNNER_URL?.trim().replace(/\/$/, "") || "http://127.0.0.1:4311",
    skillHubBaseUrl: (env.SCIENCE_AGENT_SKILL_HUB_URL ?? "").trim().replace(/\/+$/u, ""),
    sampleSession: parseBooleanFlag(env.SCIENCE_AGENT_SAMPLE_SESSION, true),
    sshConfigPath: resolve(env.SCIENCE_AGENT_SSH_CONFIG_PATH?.trim() || resolve(homedir(), ".ssh/config")),
    staticDir: resolve(repositoryRoot, env.SCIENCE_AGENT_WEB_DIR?.trim() || "apps/desktop/dist"),
    workspaceUpload: {
      maxFileBytes: parseByteLimit(
        "SCIENCE_AGENT_WORKSPACE_UPLOAD_MAX_FILE_BYTES",
        DEFAULT_WORKSPACE_UPLOAD_MAX_FILE_BYTES,
      ),
      maxRequestBytes: parseByteLimit(
        "SCIENCE_AGENT_WORKSPACE_UPLOAD_MAX_REQUEST_BYTES",
        DEFAULT_WORKSPACE_UPLOAD_MAX_REQUEST_BYTES,
      ),
      maxWorkspaceBytes: parseByteLimit(
        "SCIENCE_AGENT_WORKSPACE_MAX_BYTES",
        DEFAULT_WORKSPACE_MAX_BYTES,
      ),
    },
    usageExchangeRates: {
      enabled: parseBooleanFlag(env.SCIENCE_AGENT_USAGE_EXCHANGE_RATES_ENABLED, true),
      sourceUrl: env.SCIENCE_AGENT_USAGE_EXCHANGE_RATE_URL?.trim() || DEFAULT_USAGE_EXCHANGE_RATE_URL,
      timeoutMs: usageExchangeRateTimeoutMs,
      ttlMs: usageExchangeRateTtlMs,
    },
    memoryGraph: {
      url: env.SCIENCE_AGENT_MEMORY_GRAPH_URL?.trim().replace(/\/$/, "") || "http://127.0.0.1:17674",
      internalToken: env.SCIENCE_AGENT_MEMORY_GRAPH_INTERNAL_TOKEN?.trim() || "sciencediscovery-memory-graph-local",
      neo4jPassword: env.SCIENCE_AGENT_MEMORY_GRAPH_NEO4J_PASSWORD?.trim() || undefined,
      available: env.SCIENCE_AGENT_MEMORY_GRAPH_AVAILABLE?.trim() !== "0",
    },
    // Off by default: the index is an addition to recall, and a deployment that
    // never enables it must behave exactly as before.
    caseIndex: {
      enabled: env.SCIENCE_AGENT_CASE_INDEX_ENABLED?.trim() === "1",
    },
    // Absent unless a URL is configured: semantic recall is opt-in, and a
    // deployment with no embedding service keeps answering from keywords.
    ...(env.SCIENCE_AGENT_CASE_SEMANTIC_URL?.trim()
      ? { caseSemantic: {
        url: env.SCIENCE_AGENT_CASE_SEMANTIC_URL.trim().replace(/\/$/, ""),
        ...(env.SCIENCE_AGENT_CASE_SEMANTIC_TOKEN?.trim()
          ? { internalToken: env.SCIENCE_AGENT_CASE_SEMANTIC_TOKEN.trim() } : {}),
        model: env.SCIENCE_AGENT_CASE_SEMANTIC_MODEL?.trim() || "bge-small-en-v1.5",
        timeoutMs: Number(env.SCIENCE_AGENT_CASE_SEMANTIC_TIMEOUT_MS?.trim() || 1_500),
      } }
      : {}),
    evolve: {
      controlUrl: env.SCIENCE_AGENT_EVOLVE_CONTROL_URL?.trim(),
      controlToken: env.SCIENCE_AGENT_EVOLVE_CONTROL_TOKEN?.trim(),
      url: env.SCIENCE_AGENT_EVOLVE_URL?.trim().replace(/\/$/, "") || "",
      internalToken: env.SCIENCE_AGENT_EVOLVE_INTERNAL_TOKEN?.trim() || "",
      unisolated: parseBooleanFlag(env.SCIENCE_AGENT_EVOLVE_UNISOLATED, false),
    },
  };
}
