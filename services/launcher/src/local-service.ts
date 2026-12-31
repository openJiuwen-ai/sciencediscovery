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
 * The local API server `run --serve` starts when nothing is listening.
 *
 * `serve` brings up the whole product (runner, gateway, memory graph) out of
 * the embedded payload. A `run` only needs the control API: it drives the agent
 * through the same REST routes the Desktop client uses, and the agent's own
 * model requests go out from the API process. So `--serve` starts that one
 * service and nothing else, and stops it before `run` exits.
 */
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The repository-root paths `run --serve` starts the API with, mirroring what
 * `scripts/start-stack.mjs` exports for `pnpm api`. The API resolves
 * `extensions_config.json` from its cwd when the variable is unset and probes
 * `services/gateway/.venv` relative to it, so a checkout that has those must
 * start the API where both are found. An operator's own values always win.
 */
const CHECKOUT_EXTENSIONS_CONFIG = "extensions_config.json";
const CHECKOUT_GATEWAY_VENV = "services/gateway/.venv";

/**
 * The interpreter inside a provisioned gateway venv, in the layouts `uv venv`
 * produces on each platform. Undefined when the venv is absent or has no
 * interpreter, so the API is left to its own probe instead of being handed a
 * path that does not exist.
 */
export function gatewayPythonIn(cwd: string): string | undefined {
  const venv = resolve(cwd, CHECKOUT_GATEWAY_VENV);
  return [join(venv, "bin", "python"), join(venv, "Scripts", "python.exe")].find((candidate) => existsSync(candidate));
}

import { apiHeapBudgetMb, type ServeSettings } from "./serve.js";
import { Supervisor, type ServiceDefinition } from "./supervisor.js";
import { runBootstrap } from "./bootstrap.js";
import type { PayloadManifest } from "./payload-manifest.js";

export const LOCAL_SERVICE_NAME = "control API";

export interface LocalService {
  /** The bearer token the API expects; `run` already uses the same resolution. */
  token: string;
  /** Resolves when the API answers `/api/health`, or rejects when it exited first. */
  ready: Promise<void>;
  /** SIGTERM the API and wait for it to go away. Safe to call more than once. */
  stop(): Promise<void>;
}

/**
 * What `run --serve` needs from the runtime payload the launcher resolved:
 * where it was unpacked and its manifest. `serve` starts the whole stack out of
 * the same two values; here they place the API entry, the directory the API
 * runs from and the interpreter its bundled MCP tools use.
 */
export interface LocalApiPayload {
  root: string;
  manifest: PayloadManifest;
}

/**
 * The API entry `--serve` launches, most specific first: an explicit
 * `SCIENCE_AGENT_API_ENTRYPOINT`, then the payload the launcher already
 * resolved for this invocation, then a repository checkout (the `pnpm` layout
 * `scripts/start-stack.mjs` runs). Undefined when none exists, so the caller
 * can refuse `--serve` with a precise message instead of a spawn failure.
 */
export function resolveApiEntry(payload?: Pick<LocalApiPayload, "root"> & { manifest: Pick<PayloadManifest, "app"> }, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const explicit = env.SCIENCE_AGENT_API_ENTRYPOINT?.trim();
  if (explicit) return explicit;
  if (payload) return resolve(payload.root, payload.manifest.app.apiEntry);
  // A checkout: this module sits in services/launcher/{src,dist}, the built API in services/api/dist.
  const here = dirname(fileURLToPath(import.meta.url));
  const checkout = [resolve(here, "..", "..", "api", "dist", "server.js"), resolve(here, "..", "..", "..", "api", "dist", "server.js")]
    .find((candidate) => existsSync(candidate));
  return checkout;
}

/**
 * The directory the API is started from, matching the two launch paths `run
 * --serve` stands in for: `serve` runs it from the payload's app root (the
 * manifest's `app.root`, not a hardcoded directory), and
 * `scripts/start-stack.mjs` runs it from the repository root. Both are where
 * `extensions_config.json` and `services/gateway/.venv` are looked up relative
 * to the cwd, so anything else silently drops the default MCP servers.
 */
export function resolveApiCwd(payload: Pick<LocalApiPayload, "root"> & { manifest: Pick<PayloadManifest, "app"> } | undefined, apiEntry: string): string {
  if (payload) return resolve(payload.root, payload.manifest.app.root);
  // A checkout's entry is `<repo>/services/api/dist/server.js`. Walk up from the
  // entry to the directory that owns the `pnpm-workspace.yaml`, so an entry
  // reached through `SCIENCE_AGENT_API_ENTRYPOINT` lands in its own repository
  // rather than whichever one this launcher was installed under.
  const here = dirname(apiEntry);
  for (let candidate = here; ; candidate = dirname(candidate)) {
    if (existsSync(join(candidate, "pnpm-workspace.yaml"))) return candidate;
    if (dirname(candidate) === candidate) break;
  }
  return dirname(dirname(apiEntry));
}

/**
 * The env the API is started with. Deliberately a subset of what `planServices`
 * sets for the API: no runner URL (there is no runner to reach), no gateway
 * variables, no build identity. Whatever the operator already exported is kept
 * on top, so an existing `SCIENCE_AGENT_EXECUTOR` or model configuration still
 * applies.
 *
 * The two checkout-relative lookups the API does from its cwd get the same
 * defaults `scripts/start-stack.mjs` exports, so `run --serve` from a checkout
 * loads the repository's `extensions_config.json` and finds the gateway venv
 * without the operator having to set them. `gatewayPython` is the interpreter
 * the launch path resolved (a checkout venv or the payload's bundled one); it
 * is named explicitly so the API's `resolveMcpPython()` does not probe
 * repository-shaped paths from a cwd inside the payload cache. An explicit
 * operator value is passed through untouched.
 */
export function localApiEnvironment(
  settings: ServeSettings,
  baseEnv: NodeJS.ProcessEnv,
  token: string,
  cwd: string,
  gatewayPython?: string,
): NodeJS.ProcessEnv {
  const extensionsConfig = resolve(cwd, CHECKOUT_EXTENSIONS_CONFIG);
  const resolvedPython = baseEnv.SCIENCE_AGENT_GATEWAY_PYTHON_PATH?.trim() || gatewayPython;
  return {
    ...(existsSync(extensionsConfig) ? { SCIENCE_AGENT_EXTENSIONS_CONFIG_PATH: extensionsConfig } : {}),
    ...baseEnv,
    ...(resolvedPython ? { SCIENCE_AGENT_GATEWAY_PYTHON_PATH: resolvedPython } : {}),
    SCIENCE_AGENT_AUTH_TOKEN: token,
    SCIENCE_AGENT_DATA_DIR: settings.dataDir,
    SCIENCE_AGENT_HOST: settings.host,
    SCIENCE_AGENT_PORT: String(settings.port),
    SCIENCE_AGENT_MEMORY_GRAPH_AVAILABLE: "0",
  };
}

export interface GatewayPythonContext {
  dataDir: string;
  env: NodeJS.ProcessEnv;
  /** The directory the bundled Python is exercised in: the payload's app root. */
  cwd: string;
  log: (message: string) => void;
  /** Injected so a test can observe the first-launch bootstrap without provisioning anything. */
  bootstrap?: typeof runBootstrap;
  /**
   * Reaches the bootstrap itself: it stops the lock wait and the child
   * processes the provisioning runs, and an already-aborted signal does not
   * start the bootstrap at all. Aborting also ends this function's wait at
   * once, whichever of the two ends up first.
   */
  signal?: AbortSignal;
}

/**
 * The interpreter a packaged payload's API hands its bundled MCP tools,
 * resolved the way `serve` resolves it (`resolvePythonBinary`): a
 * format-version-2 payload provisions the gateway environment on first launch
 * and runs on that environment's interpreter from then on; an
 * embedded-dependency payload runs on its bundled CPython, whose own
 * site-packages already carry the gateway package. Without this the API's
 * `resolveMcpPython()` finds neither, because a payload has no
 * `services/gateway/.venv` under its cwd.
 */
export async function payloadGatewayPython(payload: LocalApiPayload, context: GatewayPythonContext): Promise<string> {
  const { manifest, root } = payload;
  if (!manifest.bootstrap) return join(root, manifest.python.path);
  const { signal } = context;
  if (signal?.aborted) throw new Error("interrupted");
  const provision = (context.bootstrap ?? runBootstrap)({
    dataDir: context.dataDir,
    env: context.env,
    gatewayRuntime: { cwd: context.cwd, env: { ...context.env } },
    log: context.log,
    manifest,
    payloadRoot: root,
    ...(signal ? { signal } : {}),
  }).then((result) => result.gatewayPython);
  if (!signal) return provision;
  return Promise.race([
    provision,
    new Promise<never>((_, reject) => {
      if (signal.aborted) return reject(new Error("interrupted"));
      signal.addEventListener("abort", () => reject(new Error("interrupted")), { once: true });
    }),
  ]);
}

export function localApiServiceDefinition(settings: ServeSettings, env: NodeJS.ProcessEnv, apiEntry: string, cwd: string): ServiceDefinition {
  const host = settings.host === "0.0.0.0" || settings.host === "::" ? "127.0.0.1" : settings.host;
  return {
    name: LOCAL_SERVICE_NAME,
    command: process.execPath,
    args: [`--max-old-space-size=${apiHeapBudgetMb(env)}`, apiEntry],
    // Match `serve`, which runs the API from the payload's app root; the data
    // directory is passed through the environment and is not a working directory.
    cwd,
    env,
    healthUrl: `http://${host}:${settings.port}/api/health`,
    // The API logs a boot-timeline line to stdout; `run --serve` keeps stdout for JSON lines.
    stdout: "stderr",
  };
}

export interface StartLocalApiOptions {
  /** Aborting it stops waiting for a first-launch bootstrap; the API itself is stopped through `stop()`. */
  signal?: AbortSignal;
  /** Injected so a test can observe the first-launch bootstrap without provisioning anything. */
  bootstrap?: typeof runBootstrap;
}

/**
 * Start the API and resolve once it is healthy.
 *
 * `token` is the credential `run` will present on its own requests, passed in
 * rather than resolved here: `run` honours `--token` ahead of the data-dir
 * file, and the started API must accept exactly that credential or every
 * request the CLI makes is refused.
 */
export async function startLocalApi(
  settings: ServeSettings,
  baseEnv: NodeJS.ProcessEnv,
  token: string,
  log: (message: string) => void,
  payload?: LocalApiPayload,
  options: StartLocalApiOptions = {},
): Promise<LocalService> {
  const entry = resolveApiEntry(payload);
  if (!entry) {
    throw new Error("--serve could not find the API entry point. Set SCIENCE_AGENT_API_ENTRYPOINT or run from a built checkout.");
  }
  const cwd = resolveApiCwd(payload, entry);
  // A checkout offers its gateway venv, if it has one; a payload offers its
  // bundled interpreter. An operator-exported path wins over both and skips
  // the resolution entirely.
  const gatewayPython = baseEnv.SCIENCE_AGENT_GATEWAY_PYTHON_PATH?.trim()
    ? undefined
    : payload
      ? await payloadGatewayPython(payload, { dataDir: settings.dataDir, env: baseEnv, cwd, log, ...options })
      : gatewayPythonIn(cwd);
  const supervisor = new Supervisor({ healthAttempts: 150, healthIntervalMs: 200, log });
  const ready = supervisor.start([localApiServiceDefinition(settings, localApiEnvironment(settings, baseEnv, token, cwd, gatewayPython), entry, cwd)]);
  return {
    token,
    ready,
    stop: () => supervisor.stop(),
  };
}
