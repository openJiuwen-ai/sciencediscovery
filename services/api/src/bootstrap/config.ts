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
import {
  loadScienceFlowReaderConfig,
  type ScienceFlowReaderSettings,
} from "../scienceflow/config.js";
import {
  loadScienceFlowExecutionConfig,
  type ScienceFlowExecutionSettings,
} from "../scienceflow/execution-config.js";
import {
  loadScienceFlowRuntimeConfig,
  SCIENCE_FLOW_RUNTIME_CONFIG_ENV,
  type ScienceFlowRuntimeSettings,
} from "../scienceflow/runtime-config.js";
import {
  loadScienceFlowLocalResearchConfig,
  type ScienceFlowLocalResearchSettings,
} from "../scienceflow/local-research-config.js";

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
  /**
   * Admin-trusted binding table for the read-only ScienceFlow snapshot route.
   * Absent when `SCIENCE_AGENT_SCIENCEFLOW_READER_CONFIG_PATH` is unset; the
   * route then answers 503 without reading anything.
   */
  scienceFlowReader?: ScienceFlowReaderSettings;
  /**
   * Admin-trusted execution profiles for the plan routes. Absent when
   * `SCIENCE_AGENT_SCIENCEFLOW_EXECUTION_CONFIG_PATH` is unset; create and
   * preflight then answer 503 while stored plans stay readable.
   */
  scienceFlowExecution?: ScienceFlowExecutionSettings;
  /**
   * Admin-trusted runtime bindings for the explicit ScienceFlow identity check.
   * Absent when `SCIENCE_AGENT_SCIENCEFLOW_RUNTIME_CONFIG_PATH` is unset; the
   * check then answers 503 while stored results stay readable.
   */
  scienceFlowRuntime?: ScienceFlowRuntimeSettings;
  /**
   * Admin-trusted profile for the experimental local research mode. Absent when
   * `SCIENCE_AGENT_SCIENCEFLOW_LOCAL_RESEARCH_CONFIG_PATH` is unset or the file
   * is disabled; no research tool is then exposed and no engine run can start.
   */
  scienceFlowLocalResearch?: ScienceFlowLocalResearchSettings;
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

/**
 * Every profile that opts into the runtime identity check must name a binding
 * the runtime configuration actually defines. The message is static: it names
 * the file, never a profile or a binding id.
 */
function assertRuntimeBindingsExist(
  execution: ScienceFlowExecutionSettings | undefined,
  runtime: ScienceFlowRuntimeSettings | undefined,
): void {
  if (execution === undefined) return;
  const missing = execution.profiles.some(
    (profile) =>
      profile.runtimeBindingId !== undefined &&
      runtime?.has(profile.runtimeBindingId) !== true,
  );
  if (missing) {
    throw new Error(
      `${SCIENCE_FLOW_RUNTIME_CONFIG_ENV}: every profile runtimeBindingId must name a configured binding`,
    );
  }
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
  // Loaded once at construction: an invalid file stops the server instead of
  // leaving a partially trusted binding table in service. Unset means off.
  const scienceFlowReader = loadScienceFlowReaderConfig(env, repositoryRoot);
  // Independent of the reader: a server may serve plans, existing-run
  // snapshots, both, or neither. Also loaded once, so a change needs a restart.
  const scienceFlowExecution = loadScienceFlowExecutionConfig(env, repositoryRoot);
  // The runtime binding table is separate from the execution profiles: a profile
  // opts into the identity check by naming one binding. A profile that names a
  // binding this file does not define is a configuration error for the whole
  // server, never a silently unchecked plan.
  const scienceFlowRuntime = loadScienceFlowRuntimeConfig(env, repositoryRoot);
  assertRuntimeBindingsExist(scienceFlowExecution, scienceFlowRuntime);
  // The experimental local research mode is opt-in and independent of the
  // read-only/planning configuration above. Unset or `"enabled": false` exposes
  // no research tool and can start no engine process from a conversation.
  const scienceFlowLocalResearch = loadScienceFlowLocalResearchConfig(env, repositoryRoot);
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
    ...(scienceFlowReader === undefined ? {} : { scienceFlowReader }),
    ...(scienceFlowExecution === undefined ? {} : { scienceFlowExecution }),
    ...(scienceFlowRuntime === undefined ? {} : { scienceFlowRuntime }),
    ...(scienceFlowLocalResearch === undefined ? {} : { scienceFlowLocalResearch }),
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
    evolve: {
      controlUrl: env.SCIENCE_AGENT_EVOLVE_CONTROL_URL?.trim(),
      controlToken: env.SCIENCE_AGENT_EVOLVE_CONTROL_TOKEN?.trim(),
      url: env.SCIENCE_AGENT_EVOLVE_URL?.trim().replace(/\/$/, "") || "",
      internalToken: env.SCIENCE_AGENT_EVOLVE_INTERNAL_TOKEN?.trim() || "",
      unisolated: parseBooleanFlag(env.SCIENCE_AGENT_EVOLVE_UNISOLATED, false),
    },
  };
}
