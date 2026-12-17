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
 * Starts the embedded JiuwenSwarm instance and the Python adapter that fronts
 * it, for `serve --jiuwenswarm`. Both were installed at build time into a
 * flat, PYTHONPATH-addressable directory rather than a venv (see
 * scripts/binary-release/build-payload.sh for why), so every invocation here
 * runs the bundled interpreter directly against that PYTHONPATH and calls an
 * entry-point module's `main()` itself — never JiuwenSwarm's own
 * console-script wrappers, whose shebang is the *build* machine's absolute
 * path and would fail once this payload is extracted somewhere else.
 *
 * Mirrors `scripts/jiuwenswarm.sh` and the `--jiuwenswarm` path of
 * `scripts/start-stack.sh`: same instance name, same
 * `progressive_tool_enabled: false` config patch, same adapter/API port split
 * (adapter takes the public port, the API moves to port + 100).
 */
import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { PayloadManifest } from "./payload-manifest.js";
import type { ServiceDefinition } from "./supervisor.js";

/** Fixed, not derived from the data dir name: matches every other JiuwenSwarm entry point in this repo. */
const INSTANCE_NAME = "sciencediscovery";

export interface JiuwenSwarmContext {
  manifest: PayloadManifest;
  payloadRoot: string;
  /** The launcher's own data directory; JiuwenSwarm's HOME and instance table live under it, never the real $HOME. */
  dataDir: string;
  baseEnv: NodeJS.ProcessEnv;
  pythonBinary: string;
  log: (message: string) => void;
}

interface JiuwenSwarmPaths {
  pythonBinary: string;
  sitePackages: string;
  adapterSitePackages: string;
  home: string;
  dataDir: string;
  instanceWorkspace: string;
}

export function jiuwenswarmPaths(context: JiuwenSwarmContext): JiuwenSwarmPaths {
  const jw = context.manifest.jiuwenswarm;
  if (!jw) {
    throw new Error(
      "--jiuwenswarm was given, but this release was not built with JiuwenSwarm embedded "
      + "(the payload manifest has no jiuwenswarm section). Rebuild with a payload that carries it.",
    );
  }
  const home = join(context.dataDir, "jiuwenswarm-home");
  return {
    pythonBinary: context.pythonBinary,
    sitePackages: join(context.payloadRoot, jw.sitePackages),
    adapterSitePackages: join(context.payloadRoot, jw.adapterSitePackages),
    home,
    dataDir: join(context.dataDir, "jiuwenswarm-data"),
    instanceWorkspace: join(home, ".jiuwenswarm-instances", INSTANCE_NAME),
  };
}

export interface PythonRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function embeddedEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(baseEnv).filter(([key]) => !key.startsWith("JIUWENSWARM_")));
}

function runtimeEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const allowed = new Set(["PATH", "LANG", "LC_ALL", "TZ", "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE",
    "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"]);
  return Object.fromEntries(Object.entries(baseEnv).filter(([key]) => allowed.has(key)));
}

/** One entry-point call: `<bundled python> -c "<module>.main()"`, argv set to what the console script would have gotten. */
function runEntryPoint(
  paths: JiuwenSwarmPaths,
  baseEnv: NodeJS.ProcessEnv,
  moduleName: string,
  args: readonly string[],
): Promise<PythonRunResult> {
  const script = `
import sys
sys.argv = ["${moduleName}", *sys.argv[1:]]
from ${moduleName} import main
sys.exit(main() or 0)
`;
  return new Promise((resolveRun) => {
    const child = spawn(paths.pythonBinary, ["-c", script, ...args], {
      env: {
        ...runtimeEnv(baseEnv),
        HOME: paths.home,
        JIUWENSWARM_HOME: paths.home,
        JIUWENSWARM_DATA_DIR: paths.dataDir,
        PYTHONPATH: paths.sitePackages,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on("close", (code) => resolveRun({ code, stdout, stderr }));
    child.on("error", (error) => resolveRun({ code: 127, stdout, stderr: `${stderr}${error.message}\n` }));
  });
}

async function instanceExists(paths: JiuwenSwarmPaths): Promise<boolean> {
  try {
    await readFile(join(paths.instanceWorkspace, ".env"));
    return true;
  } catch {
    return false;
  }
}

/**
 * The one JiuwenSwarm setting ScienceDiscovery depends on: with JiuwenSwarm's
 * default (`true`) a run's tools are hidden behind a search step and the
 * model no longer sees them by the names ScienceDiscovery defined. Mirrors
 * `scripts/jiuwenswarm.sh`'s `apply_config()`, minus that script's optional
 * context-window and free-search defaults — those are user-configurable
 * later from Settings, this one is not optional.
 */
async function applyConfig(paths: JiuwenSwarmPaths): Promise<void> {
  const configPath = join(paths.instanceWorkspace, "config", "config.yaml");
  const text = await readFile(configPath, "utf8");
  const patched = /^progressive_tool_enabled:.*$/m.test(text)
    ? text.replace(/^progressive_tool_enabled:.*$/m, "progressive_tool_enabled: false")
    : `progressive_tool_enabled: false\n${text}`;
  if (patched !== text) await writeFile(configPath, patched, "utf8");
}

/** Idempotent: creates and configures the instance only if it does not exist yet. */
export async function ensureInstance(context: JiuwenSwarmContext): Promise<JiuwenSwarmPaths> {
  const paths = jiuwenswarmPaths(context);
  if (await instanceExists(paths)) return paths;
  context.log(`Creating the JiuwenSwarm instance ${INSTANCE_NAME}...`);
  const init = await runEntryPoint(paths, context.baseEnv, "jiuwenswarm.init_workspace", ["--name", INSTANCE_NAME]);
  if (init.code !== 0) {
    throw new Error(`jiuwenswarm-init failed (status ${String(init.code)}):\n${init.stderr || init.stdout}`);
  }
  await applyConfig(paths);
  return paths;
}

/** `ServiceDefinition` for the Supervisor: no healthUrl, its ports are not known until it reports them (see waitForGateway). */
export function jiuwenswarmServiceDefinition(paths: JiuwenSwarmPaths, baseEnv: NodeJS.ProcessEnv): ServiceDefinition {
  const script = `
import sys
sys.argv = ["jiuwenswarm-start", "--name", "${INSTANCE_NAME}", "app"]
from jiuwenswarm.start_services import main
sys.exit(main() or 0)
`;
  return {
    name: "JiuwenSwarm",
    command: paths.pythonBinary,
    args: ["-c", script],
    cwd: paths.home,
    env: {
      ...runtimeEnv(baseEnv),
      HOME: paths.home,
      JIUWENSWARM_HOME: paths.home,
      JIUWENSWARM_DATA_DIR: paths.dataDir,
      // Python loads sitecustomize from a PYTHONPATH entry itself. Point at the adapter package
      // directory so its guarded startup hook applies JiuwenSwarm's MCP timeout patch before
      // startup prewarming creates a client with the 30-second fallback.
      PYTHONPATH: `${join(paths.adapterSitePackages, "sciencediscovery_adapter")}:${paths.sitePackages}`,
      SCIENCE_AGENT_JIUWENSWARM_BOOTSTRAP: "1",
    },
  };
}

export interface JiuwenSwarmEndpoints {
  gatewayPort: number;
  webPort: number;
}

/** How long a port probe waits for the kernel to answer before counting it as closed. */
const PORT_PROBE_TIMEOUT_MS = 1_000;
/**
 * How long to keep probing the two ports after `--status` reports the instance
 * running.
 *
 * Not shorter than the status budget above it (90 attempts x 2s = 180s): the
 * pid file is written when JiuwenSwarm forks its children, BEFORE it waits
 * for its own services, so this window covers everything the stack does
 * between the fork and the web channel's bind. A bound below the status
 * budget would turn a slow-but-working first launch (cold machine, slow disk)
 * into a hard "did not accept connections" failure — a new failure mode, where
 * the fixed delay it replaced only raced the first management call.
 *
 * Overridable the same way the evolve health wait is
 * (SCIENCE_DISCOVERY_HEALTH_TIMEOUT_SECONDS): a loaded self-hosted runner
 * whose web channel binds later than this can raise it without a rebuild.
 */
export const PORT_READY_TIMEOUT_MS = 180_000;
const PORT_READY_INTERVAL_MS = 250;

/**
 * The port-wait budget, parsed by the SAME rules as the shell path's
 * `port_budget_seconds` (scripts/jiuwenswarm.sh), so one environment value
 * cannot be accepted on one path and rejected on the other:
 *
 *   - trimmed first, so `X= 180` in a .env or a CI variable means 180 on both
 *     paths instead of a hard failure on one of them;
 *   - blank (unset, empty, or only whitespace) falls back to the default;
 *   - the accepted grammar is a run of decimal digits and nothing else;
 *   - positive, and small enough that seconds x 1000 is still a safe integer.
 *
 * The grammar is decimal digits on BOTH paths, deliberately narrower than the
 * Number() parse this used to do. Number() also accepts exponent, hex and
 * float forms, and the shell cannot match them without re-implementing that
 * parse — a new place for the two paths to disagree, which is the defect this
 * narrowing exists to remove. It also makes the behaviour match the message:
 * "1e9" and "0x10" are not written as positive whole seconds, and a 31-year
 * budget read out of an exponent is not a configuration anyone meant. Nothing
 * that worked before is lost: every value a caller would reasonably write is
 * plain digits.
 */
export function resolvePortReadyTimeoutMs(env: NodeJS.ProcessEnv): number {
  const raw = env.SCIENCE_DISCOVERY_JIUWENSWARM_PORT_TIMEOUT_SECONDS?.trim() ?? "";
  const seconds = raw === "" ? PORT_READY_TIMEOUT_MS / 1000 : Number(raw);
  const milliseconds = seconds * 1000;
  if (!/^[0-9]+$/.test(raw) && raw !== "") {
    throw new Error("SCIENCE_DISCOVERY_JIUWENSWARM_PORT_TIMEOUT_SECONDS must be positive whole seconds");
  }
  if (!Number.isSafeInteger(seconds) || !Number.isSafeInteger(milliseconds) || seconds <= 0) {
    throw new Error("SCIENCE_DISCOVERY_JIUWENSWARM_PORT_TIMEOUT_SECONDS must be positive whole seconds");
  }
  return milliseconds;
}

/** Can a TCP connection be opened to a loopback port? Used only for readiness, never for traffic. */
async function portAccepts(port: number, timeoutMs = PORT_PROBE_TIMEOUT_MS): Promise<boolean> {
  const { createConnection } = await import("node:net");
  return new Promise((resolveProbe) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const finish = (result: boolean): void => {
      socket.destroy();
      resolveProbe(result);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

export interface WaitForGatewayOptions {
  /** Overridable for tests; production probes a real loopback socket. */
  portAccepts?: (port: number) => Promise<boolean>;
  /** Overridable for tests; production sleeps. */
  delay?: (ms: number) => Promise<void>;
  /** Overridable for tests; production spawns the bundled interpreter for `--status`. */
  readStatus?: () => Promise<PythonRunResult>;
  /** Overridable for tests; production waits `PORT_READY_TIMEOUT_MS`. */
  portReadyTimeoutMs?: number;
}

/**
 * Poll `jiuwenswarm-start --status` until the instance reports running and
 * publishes its (dynamically chosen) gateway and web ports — the adapter
 * needs both before it can start — then wait until BOTH ports actually accept
 * a connection.
 *
 * Why the second wait cannot be a fixed delay: `--status` reads a pid file
 * that JiuwenSwarm writes as soon as it forks its children, before it waits
 * for its own services, and the web channel binds its socket several startup
 * stages later (`web_channel_listening` follows `web_handlers_registered`).
 * So "running" says the processes exist, not that the ports answer. The
 * adapter's management calls go to the web port (`JIUWENSWARM_MGMT_URL`) over
 * a connection that is not retried, so a first message arriving inside that
 * window fails with `gateway unreachable ... Connection refused`. A fixed
 * grace period is a race that a loaded runner wins; probing does not.
 *
 * The gateway port is probed as well, which is what the fixed delay was
 * standing in for: the gateway accepts connections before the agent server
 * answers behind it.
 */
export async function waitForGateway(
  paths: JiuwenSwarmPaths,
  baseEnv: NodeJS.ProcessEnv,
  isSettled: () => boolean,
  options: WaitForGatewayOptions = {},
): Promise<JiuwenSwarmEndpoints> {
  const probe = options.portAccepts ?? portAccepts;
  const delay = options.delay ?? ((ms: number) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms)));
  const readStatus = options.readStatus
    ?? (() => runEntryPoint(paths, baseEnv, "jiuwenswarm.start_services", ["--status", INSTANCE_NAME]));
  const portReadyBudgetMs = options.portReadyTimeoutMs ?? resolvePortReadyTimeoutMs(baseEnv);
  for (let attempt = 0; attempt < 90; attempt += 1) {
    if (isSettled()) throw new Error("JiuwenSwarm exited before its gateway came up. See the output above.");
    const status = await readStatus();
    if (status.code === 0 && /^Status:\s*running/m.test(status.stdout)) {
      const gatewayMatch = /^\s*gateway:\s*(\d+)/m.exec(status.stdout);
      const webMatch = /^\s*web:\s*(\d+)/m.exec(status.stdout);
      if (gatewayMatch?.[1] && webMatch?.[1]) {
        const endpoints = { gatewayPort: Number(gatewayMatch[1]), webPort: Number(webMatch[1]) };
        const deadline = Date.now() + portReadyBudgetMs;
        for (;;) {
          if (isSettled()) throw new Error("JiuwenSwarm exited before its ports came up. See the output above.");
          // Probed together rather than in sequence: the web channel is the
          // later of the two, and waiting on the gateway first would add its
          // whole bind time to every start.
          const [gatewayUp, webUp] = await Promise.all([probe(endpoints.gatewayPort), probe(endpoints.webPort)]);
          if (gatewayUp && webUp) return endpoints;
          if (Date.now() >= deadline) {
            throw new Error(
              `JiuwenSwarm reported running but did not accept connections within ${portReadyBudgetMs}ms `
              + `(gateway ${endpoints.gatewayPort}: ${gatewayUp ? "open" : "closed"}, `
              + `web ${endpoints.webPort}: ${webUp ? "open" : "closed"}). See the output above.`,
            );
          }
          await delay(PORT_READY_INTERVAL_MS);
        }
      }
    }
    await delay(2_000);
  }
  throw new Error(`JiuwenSwarm did not report as running within 180s.`);
}

export interface AdapterSettings {
  publicPort: number;
  legacyPort: number;
  host: string;
  endpoints: JiuwenSwarmEndpoints;
  dataDir: string;
  /** Bearer token serve already resolved; the adapter reads the same token from its data dir. */
  authToken: string;
}

/** `ServiceDefinition` for the Supervisor: health-gated on the adapter's own `/agent/info`. */
export function adapterServiceDefinition(
  paths: JiuwenSwarmPaths,
  baseEnv: NodeJS.ProcessEnv,
  settings: AdapterSettings,
): ServiceDefinition {
  return {
    name: "JiuwenSwarm adapter",
    command: paths.pythonBinary,
    args: ["-m", "sciencediscovery_adapter.server"],
    cwd: paths.home,
    env: {
      ...embeddedEnv(baseEnv),
      PYTHONPATH: paths.adapterSitePackages,
      SCIENCE_AGENT_HOST: settings.host,
      SCIENCE_AGENT_PORT: String(settings.publicPort),
      SCIENCE_AGENT_LEGACY_PORT: String(settings.legacyPort),
      SCIENCE_AGENT_DATA_DIR: settings.dataDir,
      SCIENCE_AGENT_JIUWENSWARM_OVERRIDES: "1",
      JIUWENSWARM_GATEWAY_URL: `ws://127.0.0.1:${settings.endpoints.gatewayPort}/tui`,
      JIUWENSWARM_MGMT_URL: `ws://127.0.0.1:${settings.endpoints.webPort}/ws`,
    },
    healthUrl: `http://127.0.0.1:${settings.publicPort}/agent/info`,
    // The adapter gates /agent/info behind the bearer it reads from <dataDir>/secrets/auth-token,
    // so the readiness probe must send that same credential instead of polling without auth.
    healthHeaders: { authorization: `Bearer ${settings.authToken}` },
  };
}
