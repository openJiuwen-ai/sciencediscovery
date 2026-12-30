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

/**
 * `ScienceDiscovery serve`: bring the whole product up from the embedded payload.
 *
 * Everything the stack executes — Node, CPython, micromamba, the built Web
 * assets — comes out of the payload, so a host needs only bubblewrap. Docker
 * is never consulted on this path; the container image is a separate
 * deployment mode with its own entrypoint.
 */
import { chmod, copyFile, mkdir, rename, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

import {
  accessTokenBanner,
  resolveServeCredentials,
  type ServeCredentials,
} from "./bootstrap-tokens.js";
import { startEvolveControl, type EvolveControl } from "./evolve-runtime.js";
import { runBootstrap } from "./bootstrap.js";
import { planMemoryGraph, startMemoryGraph } from "./memory-graph.js";
import { adapterServiceDefinition, ensureInstance, jiuwenswarmServiceDefinition, waitForGateway } from "./jiuwenswarm.js";
import { bundledHyperbotAvailable, startBundledHyperbot, type BundledHyperbotHandle } from "./hyperbot.js";
import type { PayloadManifest } from "./payload-manifest.js";
import { runPreflight } from "./preflight.js";
import { Supervisor, type ServiceDefinition } from "./supervisor.js";

/**
 * The API's heap budget on the packaged launch path.
 *
 * Node can only obey a limit passed when it starts, so the launcher has to be
 * one of the places that passes one: V8's default is exactly what the run in
 * #1011 died of, and `services/api` logs the flag it really received.
 * `scripts/lib/stack-platform.mjs` and `scripts/start-stack.sh` carry the same
 * variable name and default; `scripts/api-heap-budget.test.mjs` fails when they
 * drift apart.
 */
export const API_HEAP_BUDGET_ENV = "SCIENCE_AGENT_API_MAX_OLD_SPACE_MB";
export const DEFAULT_API_HEAP_BUDGET_MB = 3072;
export const MIN_API_HEAP_BUDGET_MB = 256;
export const MAX_API_HEAP_BUDGET_MB = 32768;

export function apiHeapBudgetMb(env: NodeJS.ProcessEnv): number {
  const raw = env[API_HEAP_BUDGET_ENV]?.trim();
  if (!raw) return DEFAULT_API_HEAP_BUDGET_MB;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < MIN_API_HEAP_BUDGET_MB || value > MAX_API_HEAP_BUDGET_MB) {
    throw new Error(`${API_HEAP_BUDGET_ENV} must be an integer between ${MIN_API_HEAP_BUDGET_MB} and ${MAX_API_HEAP_BUDGET_MB}, received "${raw}"`);
  }
  return value;
}


export interface ServeSettings {
  bwrapPath: string;
  sandboxProvider?: "auto" | "bubblewrap" | "seatbelt" | "none";
  seatbeltPath?: string;
  /**
   * Windows AppContainer launcher (`sdbox.exe`); defaults to `sdbox.exe` on
   * PATH. Layer 1 (issue #2884) stages and forwards the path only — the
   * provider value itself stays rejected in cli-options until layer 2
   * (issue #2885) teaches the Runner and schema to execute through it.
   */
  sdboxPath?: string;
  dataDir: string;
  host: string;
  port: number;
  runnerHost: string;
  runnerPort: number;
  scientificEnvironments: boolean;
  skipSandboxCheck: boolean;
  /** Explicit CLI or environment choice. Otherwise use the packaged backend. */
  executor?: "jiuwenswarm" | "hyperbot" | "native";
}

export interface ServeContext {
  manifest: PayloadManifest;
  payloadRoot: string;
  settings: ServeSettings;
  /** Base environment the services inherit; the process env in production. */
  baseEnv: NodeJS.ProcessEnv;
  /**
   * Interpreter of the gateway *environment* provisioned by the first-launch
   * bootstrap. "Gateway" here names `<data-dir>/envs/gateway`, not a service:
   * the API spawns the bundled stdio MCP servers (biomed, UniProt) with it.
   * Absent for format-version-1 payloads, whose dependencies are embedded
   * beside the bundled interpreter.
   */
  gatewayPythonPath?: string;
}

/**
 * A `ServeContext` with the stack credentials already resolved. `serve` does
 * that one disk read/write up front so `planServices` stays a pure function of
 * its input — the tests exercise the topology without touching the data dir.
 */
export interface ServicePlanContext extends ServeContext {
  credentials: ServeCredentials;
}

/** Environment names the launcher forwards untouched when the operator set them. */
const FORWARDED_RUNNER_SETTINGS = [
  "SCIENCE_AGENT_EXEC_TIMEOUT_MS",
  "SCIENCE_AGENT_KERNEL_IDLE_MS",
  "SCIENCE_AGENT_PACKAGE_CACHE_DIR",
  "SCIENCE_AGENT_PYPI_INDEX",
  "SCIENCE_AGENT_SCIENTIFIC_CHANNELS",
] as const;

/** The account service the packaged API verifies sign-in tokens with when the
 *  operator did not name one. The Electron shell and Docker default to the same
 *  URL; an explicitly empty value keeps sign-in disabled. */
const DEFAULT_ACCOUNTS_URL = "https://sciencediscovery.openjiuwen.com/accounts";

function forwarded(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const name of FORWARDED_RUNNER_SETTINGS) {
    const value = baseEnv[name]?.trim();
    if (value) result[name] = value;
  }
  return result;
}

export function runnerUrl(settings: ServeSettings, baseEnv: NodeJS.ProcessEnv = {}): string {
  return baseEnv.SCIENCE_AGENT_RUNNER_URL?.trim().replace(/\/$/, "")
    || `http://${settings.runnerHost}:${settings.runnerPort}`;
}

function selectedExecutor(settings: ServeSettings, manifest: PayloadManifest) {
  return settings.executor ?? manifest.agentBackend ?? "jiuwenswarm";
}

/** Absolute path of a payload-relative entry recorded in the manifest. */
const payloadPath = (root: string, relative: string): string => join(root, relative);

/** The bundled interpreter: the first-launch-provisioned gateway environment once bootstrap has run, otherwise the payload's own CPython. */
export function resolvePythonBinary(context: ServeContext): string {
  return context.gatewayPythonPath ?? payloadPath(context.payloadRoot, context.manifest.python.path);
}

/** Working directory and environment the bundled Python is exercised in. */
export function mcpProbeRuntime(context: ServeContext): { cwd: string; env: NodeJS.ProcessEnv } {
  // The app root, not the launcher's own working tree: the bundled servers
  // resolve `config/external-urls.json` relative to their cwd, so a probe run
  // from anywhere else would validate a different configuration than the one
  // the API will actually spawn them with.
  return {
    cwd: payloadPath(context.payloadRoot, context.manifest.app.root),
    env: { ...context.baseEnv },
  };
}

/**
 * Build the ordered service list. Kept pure so tests can assert the topology,
 * ordering and environment without spawning anything.
 *
 * Runner and API first in the plan, followed by the optional memory sidecar.
 * serve starts the sidecar before the API under a separate supervisor so its
 * failure cannot take down conversations. Swarm is planned separately.
 */
export function planServices(context: ServicePlanContext): ServiceDefinition[] {
  const { credentials, manifest, payloadRoot, settings } = context;
  const baseEnv: NodeJS.ProcessEnv = { ...context.baseEnv };
  const nodeBinary = payloadPath(payloadRoot, manifest.node.path);
  const pythonBinary = resolvePythonBinary(context);
  const appRoot = payloadPath(payloadRoot, manifest.app.root);
  // --jiuwenswarm: the adapter takes the public port and proxies everything it
  // has not migrated to the API, which moves here (see jiuwenswarm.ts for the
  // adapter's own ServiceDefinition, started separately once its JiuwenSwarm
  // dependency reports the ports it chose).
  const executor = selectedExecutor(settings, manifest);
  const apiPort = executor === "jiuwenswarm" ? settings.port + 100 : settings.port;

  const runnerBase = runnerUrl(settings, baseEnv);
  const memory = planMemoryGraph(context);

  const runnerEnvironment: NodeJS.ProcessEnv = {
    ...baseEnv,
    ...forwarded(baseEnv),
    SCIENCE_AGENT_BWRAP_PATH: settings.bwrapPath,
    SCIENCE_AGENT_SANDBOX_PROVIDER: settings.sandboxProvider ?? "auto",
    SCIENCE_AGENT_SEATBELT_PATH: settings.seatbeltPath ?? "/usr/bin/sandbox-exec",
    ...(settings.sdboxPath ? { SCIENCE_AGENT_SDBOX_PATH: settings.sdboxPath } : {}),
    SCIENCE_AGENT_PYTHON_PATH: pythonBinary,
    SCIENCE_AGENT_DATA_DIR: settings.dataDir,
    SCIENCE_AGENT_RUNNER_HOST: settings.runnerHost,
    SCIENCE_AGENT_RUNNER_PORT: String(settings.runnerPort),
    SCIENCE_AGENT_RUNNER_TOKEN: baseEnv.SCIENCE_AGENT_RUNNER_TOKEN?.trim() || "sciencediscovery-runner-local",
    SCIENTIFIC_ENVS: settings.scientificEnvironments ? "1" : "0",
  };

  const apiEnvironment: NodeJS.ProcessEnv = {
    ...baseEnv,
    SCIENCE_AGENT_AUTH_TOKEN: credentials.authToken.token,
    SCIENCE_AGENT_DATA_DIR: settings.dataDir,
    // [About] Share the payload identity with the API so the shared About page
    // can show the installed version on the Linux single-file deployment too.
    ...(manifest.appVersion !== undefined ? { SD_BUILD_APP_VERSION: manifest.appVersion } : {}),
    ...(manifest.builtAt !== undefined ? { SD_BUILD_AT: manifest.builtAt } : {}),
    // [Linux update] The API invokes this binary for `update --check/--json`.
    SCIENCE_DISCOVERY_UPDATE_BINARY: baseEnv.SCIENCE_DISCOVERY_UPDATE_BINARY?.trim() || process.execPath,
    // The Linux binary is the one launch path that does not go through the
    // Electron shell, which injects this default itself. Without it the
    // loopback bootstrap route cannot verify an account token and sign-in ends
    // in 503. An explicit empty value still means "sign-in disabled".
    SCIENCE_AGENT_ACCOUNTS_URL: (baseEnv.SCIENCE_AGENT_ACCOUNTS_URL ?? DEFAULT_ACCOUNTS_URL).trim(),
    // Name the interpreter explicitly instead of leaving the API to search:
    // `resolveMcpPython()` probes repository-shaped paths relative to the
    // process cwd, which here is inside the payload cache. A format-version-1
    // payload has no provisioned venv, so this is the bundled CPython whose
    // own site-packages already carry the gateway package.
    SCIENCE_AGENT_GATEWAY_PYTHON_PATH: pythonBinary,
    ...memory.apiEnv,
    SCIENCE_AGENT_HOST: settings.host,
    SCIENCE_AGENT_PORT: String(apiPort),
    SCIENCE_AGENT_RUNNER_TOKEN: runnerEnvironment.SCIENCE_AGENT_RUNNER_TOKEN,
    SCIENCE_AGENT_RUNNER_URL: runnerBase,
    SCIENCE_AGENT_EXECUTOR: executor,
    ...(executor === "jiuwenswarm"
      ? {
        // Loopback regardless of settings.host: the adapter always accepts this on 127.0.0.1.
        SCIENCE_AGENT_ADAPTER_URL: `http://127.0.0.1:${settings.port}`,
      }
      : {}),
  };

  return [
    {
      name: "sandbox runner",
      command: nodeBinary,
      args: [payloadPath(payloadRoot, manifest.app.runnerEntry)],
      cwd: appRoot,
      env: runnerEnvironment,
      healthUrl: `${runnerBase}/health`,
    },
    {
      name: "control API and Desktop client",
      command: nodeBinary,
      // The packaged launch path sets the API's heap budget explicitly; V8's
      // default is what the run in #1011 died of. `apiHeapBudgetMb` reads the
      // same variable and default as scripts/start-stack.{sh,mjs}, and the API
      // reports the flag it actually received.
      args: [`--max-old-space-size=${apiHeapBudgetMb(baseEnv)}`, payloadPath(payloadRoot, manifest.app.apiEntry)],
      cwd: appRoot,
      env: apiEnvironment,
      healthUrl: `http://${settings.host === "0.0.0.0" ? "127.0.0.1" : settings.host}:${apiPort}/health`,
    },
    ...(memory.service ? [memory.service] : []),
  ];
}

/**
 * Copy the payload's micromamba into the Runner's managed location on first
 * run. The Runner verifies it against `micromamba-releases.json` and only
 * downloads when the file is absent, so seeding keeps first launch offline.
 * This mirrors `scripts/seed-managed-micromamba.sh` in the container image.
 */
export async function seedProvisioner(context: ServeContext): Promise<string | undefined> {
  const { baseEnv, manifest, payloadRoot, settings } = context;
  if (!manifest.micromamba || !settings.scientificEnvironments) return undefined;
  // An administrator-provided provisioner is authoritative; never overwrite it.
  if (baseEnv.SCIENCE_AGENT_PROVISIONER_PATH?.trim()) return undefined;

  const target = join(settings.dataDir, "scientific-envs", "bin", "micromamba");
  try {
    await stat(target);
    return target;
  } catch {
    // Not seeded yet.
  }
  await mkdir(dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.tmp`;
  await copyFile(payloadPath(payloadRoot, manifest.micromamba.path), temporary);
  await chmod(temporary, 0o755);
  await rename(temporary, target);
  return target;
}

export interface ServeResult {
  exitCode: number;
}

export async function serve(context: ServeContext, log: (message: string) => void): Promise<ServeResult> {
  const { manifest, settings } = context;
  const hostPlatform = process.platform === "darwin" ? "darwin" : "linux";
  log(`ScienceDiscovery ${manifest.version} (${hostPlatform}-${manifest.architecture})`);

  const preflight = await runPreflight({
    bwrapPath: settings.bwrapPath,
    sandboxProvider: settings.sandboxProvider ?? "auto",
    seatbeltPath: settings.seatbeltPath,
    sdboxPath: settings.sdboxPath,
    dataDir: settings.dataDir,
    env: context.baseEnv,
    // Management/UI availability is independent of compute readiness.
    skipSandboxCheck: true,
    warn: log,
  });
  await seedProvisioner(context);

  // Resolved before anything starts: the same values go to the children below
  // and into the ready banner, so every process observes one credential set
  // and the user can recover access.
  const credentials = resolveServeCredentials(settings.dataDir, context.baseEnv);

  // Format-version-2 payloads restore uv and the gateway environment on first
  // launch; later launches pass straight through.
  if (manifest.bootstrap && !context.gatewayPythonPath) {
    const bootstrap = await runBootstrap({
      dataDir: settings.dataDir,
      env: context.baseEnv,
      gatewayRuntime: mcpProbeRuntime(context),
      log,
      manifest,
      payloadRoot: context.payloadRoot,
    });
    context = { ...context, gatewayPythonPath: bootstrap.gatewayPython };
  }

  let evolveControl: EvolveControl | undefined;
  let hyperbotControl: BundledHyperbotHandle | undefined;
  const evolveAbort = new AbortController();
  // The Runner receives the launcher preflight resolved (an absolute path when
  // it was found on PATH), so the path the probe verified is the one the
  // Runner launches instead of searching PATH again. On the POSIX providers
  // preflight resolves no sdbox and the setting passes through untouched.
  const plannedContext = preflight.sdboxPath
    ? { ...context, settings: { ...settings, sdboxPath: preflight.sdboxPath } }
    : context;
  const services = planServices({ ...plannedContext, credentials });

  const supervisor = new Supervisor({ log });
  const memorySupervisor = new Supervisor({ log });
  const runnerSupervisor = new Supervisor({ log });
  let stopping = false;
  const shutdown = (signal: NodeJS.Signals): void => {
    if (stopping) return;
    stopping = true;
    evolveAbort.abort();
    log(`\nReceived ${signal}; stopping the ScienceDiscovery stack...`);
    void supervisor.stop().then(() => Promise.all([
      memorySupervisor.stop(),
      runnerSupervisor.stop(),
      hyperbotControl?.stop() ?? Promise.resolve(),
    ]));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  try {
    const [runnerService, apiService, memoryService] = services;
    if (!context.baseEnv.SCIENCE_AGENT_EVOLVE_URL?.trim()) {
      evolveControl = await startEvolveControl({ dataDir: settings.dataDir, payloadRoot: context.payloadRoot,
        manifest, env: context.baseEnv, log, signal: evolveAbort.signal });
      Object.assign(apiService!.env, evolveControl.env);
    }

    // Start an embedded Hyperbot headless when the payload ships one and the
    // operator has not already pointed at an external service. Soft-fail so a
    // broken bundle still opens the Hyperbot connection guide (#2173).
    const executor = selectedExecutor(settings, manifest);
    if (
      executor === "hyperbot"
      && !context.baseEnv.SCIENCE_AGENT_HYPERBOT_URL?.trim()
      && await bundledHyperbotAvailable(context.payloadRoot, manifest)
    ) {
      log("Starting the bundled Hyperbot service...");
      try {
        hyperbotControl = await startBundledHyperbot({
          payloadRoot: context.payloadRoot,
          manifest,
          dataDir: settings.dataDir,
          python: payloadPath(context.payloadRoot, manifest.python.path),
          publicPort: settings.port,
          log,
        });
        Object.assign(apiService!.env, hyperbotControl.env);
        Object.assign(context.baseEnv, hyperbotControl.env);
      } catch (error) {
        log(`WARNING: the bundled Hyperbot service could not start (${error instanceof Error ? error.message : String(error)}); `
          + "continuing so the Hyperbot connection guide can open.");
        hyperbotControl = undefined;
      }
    }
    try {
      await runnerSupervisor.start([runnerService!]);
      void runnerSupervisor.waitForFirstExit().then(() => {
        if (!stopping) log("Local Runner exited; the workbench remains available. Repair or select another Runner before executing code.");
      });
    } catch (error) {
      await runnerSupervisor.stop();
      log(`Local compute is unavailable: ${String(error)}. The workbench will continue starting.`);
    }

    if (memoryService && await startMemoryGraph(memorySupervisor, memoryService, apiService!, log)) {
      void memorySupervisor.waitForFirstExit().then(() => {
        if (!stopping) log("Memory graph exited; conversations remain available. Restart to restore the graph service.");
      });
    }

    // Between the runner and the API, matching scripts/start-stack.sh's
    // --jiuwenswarm order: JiuwenSwarm itself, then the adapter that fronts
    // it (health-gated), only once JiuwenSwarm reports the ports it chose.
    if (selectedExecutor(settings, manifest) === "jiuwenswarm") {
      const paths = await ensureInstance({
        manifest,
        payloadRoot: context.payloadRoot,
        dataDir: settings.dataDir,
        baseEnv: context.baseEnv,
        pythonBinary: resolvePythonBinary(context),
        log,
      });
      await supervisor.start([jiuwenswarmServiceDefinition(paths, context.baseEnv)]);
      const endpoints = await waitForGateway(paths, context.baseEnv, () => !supervisor.isRunning("JiuwenSwarm"));
      await supervisor.start([adapterServiceDefinition(paths, context.baseEnv, {
        publicPort: settings.port,
        legacyPort: settings.port + 100,
        host: settings.host,
        endpoints,
        dataDir: settings.dataDir,
        authToken: credentials.authToken.token,
      })]);
    }

    await supervisor.start([apiService!]);

    const host = settings.host === "0.0.0.0" || settings.host === "::" ? "127.0.0.1" : settings.host;
    const uiHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
    const uiUrl = `http://${uiHost}:${settings.port}`;
    log("");
    log(`  ScienceDiscovery Desktop client is available at ${uiUrl}`);
    if (!runnerSupervisor.isRunning("sandbox runner")) {
      log("  Local Runner is unavailable; analyses cannot run on it until it is running again.");
    } else if (!preflight.sandboxUsable) {
      log("  Local sandbox is unavailable; sandboxed analyses cannot run. Check the in-app status for the reason and recheck action.");
    }
    for (const line of accessTokenBanner(settings.dataDir, credentials, uiUrl)) log(line);
    log(`  Data directory: ${settings.dataDir}`);
    log(apiService!.env.SCIENCE_AGENT_MEMORY_GRAPH_AVAILABLE === "0"
      ? "  Memory graph is unavailable or explicitly disabled."
      : "  Memory graph is enabled; local storage requires no Neo4j installation.");
    log("  Press Ctrl-C to stop.");
    log("");

    const first = await supervisor.waitForFirstExit();
    if (!stopping) {
      log(`${first.name} exited (${first.signal ? `signal ${first.signal}` : `status ${String(first.code)}`}); stopping the stack.`);
    }
    return { exitCode: stopping ? 0 : (first.code ?? 1) };
  } catch (error) {
    if (stopping) return { exitCode: 0 };
    throw error;
  } finally {
    stopping = true;
    await supervisor.stop();
    await memorySupervisor.stop();
    await runnerSupervisor.stop();
    await hyperbotControl?.stop();
    await evolveControl?.close();
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
  }
}
