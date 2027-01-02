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
 * Argument and `.env` parsing for the launcher, kept free of I/O and process
 * state so the option surface can be unit tested directly.
 */
import { resolve } from "node:path";

import { renamedEnvironmentValue, type CompatibilityLog } from "./environment.js";
import type { ServeSettings } from "./serve.js";

export type Command = "serve" | "version" | "help" | "extract" | "run" | "update";

/** Upper bound for `--model-retries`, mirroring `MAX_RUN_MODEL_RETRIES` in
 *  `@sciencediscovery/schema`. The launcher is bundled without that package
 *  (see `control-plane-client.ts`), and the API rejects a larger value anyway. */
export const MAX_RUN_MODEL_RETRIES = 5;

export const UPDATE_CHANNELS = ["release", "daily"] as const;
export type UpdateChannel = typeof UPDATE_CHANNELS[number];
/** The channel used until `--channel` saves another one in the data directory. */
export const DEFAULT_UPDATE_CHANNEL: UpdateChannel = "release";

export function isUpdateChannel(value: string): value is UpdateChannel {
  return (UPDATE_CHANNELS as readonly string[]).includes(value);
}

/** Input source for `run`: exactly one of positional / content / stdin is set. */
export interface RunSettings {
  /** Positional argument: a problem text or a full JSON input object. */
  positional?: string;
  /** `--content <text>`: a problem text. */
  input?: string;
  /** `--stdin`: read input from stdin. */
  stdin: boolean;
  sessionId?: string;
  projectId?: string;
  modelId?: string;
  skills?: string;
  connectors?: string;
  approval?: string;
  autoApprove: boolean;
  review?: string;
  /** `--effort <level>`: thinking on at this effort. */
  effort?: ThinkingEffort;
  /** `--thinking <off|auto|on>`. */
  thinking?: ThinkingSwitch;
  token?: string;
  output?: string;
  timeout?: number;
  /** `--no-auxiliary-calls`: skip title generation and context compaction (#3170). */
  noAuxiliaryCalls?: boolean;
  /** `--model-retries <n>`: resend budget per model turn, shared by every retry layer; 0 fails fast (#3170). */
  modelRetries?: number;
  /** `--serve`: start a local API server when none is reachable, and stop it when the run ends. */
  serve: boolean;
  /** `--inference-url <url>`: per-run inference base URL (Issue #3167). */
  inferenceUrl?: string;
  /** `--inference-model <name>`: per-run inference model name. */
  inferenceModel?: string;
  /** `--inference-token <token>`: per-run inference credential. */
  inferenceToken?: string;
}

/** Options specific to `update`; `--channel` and `--check` are rejected elsewhere. */
export interface UpdateSettings {
  /** Explicit `--channel`; resolved and persisted by the update command. */
  channel?: UpdateChannel;
  /** `--check`: report availability without downloading or replacing anything. */
  check: boolean;
  /** `--json`: print one machine-readable JSON result on stdout. */
  json: boolean;
}

/** Effort stops the product knows; the selected model accepts a subset. */
export const THINKING_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingEffort = typeof THINKING_EFFORTS[number];
export const THINKING_SWITCHES = ["off", "auto", "on"] as const;
export type ThinkingSwitch = typeof THINKING_SWITCHES[number];

export interface ParsedInvocation {
  command: Command;
  /** Set for `extract`; destination directory for the unpacked payload. */
  extractTo?: string;
  /** `.env` file to load before applying defaults, when the operator asked. */
  envFile?: string;
  /** True when neither an environment variable nor --data-dir chose the path. */
  usesDefaultDataDir: boolean;
  settings: ServeSettings;
  /** Set for `run`; carries the CLI options that select the session and run. */
  runSettings?: RunSettings;
  /** Set for `update`; carries the channel override and check-only switch. */
  updateSettings?: UpdateSettings;
}

export const USAGE = `Usage: ScienceDiscovery <command> [options]

Commands:
  serve                    Start the Desktop client, control API and sandbox runner
  run [input] [options]    Run an agent task via a running serve (CLI client)
  extract --to <dir>       Unpack the embedded runtime payload without starting it
  update [options]         Check for and install a newer build (Linux binary)
  version                  Print the release version and bundled runtime versions
  help                     Show this message

serve options:
  --data-dir <path>        Runtime data directory (default: ./.sciencediscovery-data)
  --host <address>         Desktop client / API bind address (default: 127.0.0.1)
  --port <number>          Desktop client / API port (default: 4310)
  --runner-port <number>   Loopback runner port (default: 4311)
  --env-file <path>        Load KEY=VALUE settings from this file before starting
  --bwrap <path>           bubblewrap executable (default: bwrap from PATH)
  --seatbelt <path>        macOS Seatbelt launcher (default: /usr/bin/sandbox-exec)
  --sdbox <path>           Windows AppContainer launcher (default: sdbox.exe from PATH)
  --sandbox-provider <p>   auto, bubblewrap, seatbelt, or none (default: auto)
  --skip-sandbox-check     Start when the platform sandbox probe fails
  --no-scientific-envs     Do not provision the managed scientific environments
  --no-jiuwenswarm         Run agent turns on the ScienceDiscovery native loop
  --jiuwenswarm            Use the embedded JiuwenSwarm runtime
  --hyperbot               Use Hyperbot (bundled runtime when the package embeds it)

run options:
  input (positional)       Problem text, or a JSON object for full input
  --content <text>         Problem text (mutually exclusive with positional/--stdin)
  --stdin                  Read input from stdin (recommended for piping)
  --session <id>           Reuse an existing session; if omitted a new one is created
  --project <id>           Reuse or create a project
  --model <id>             Override the session model
  --skills <id,...>        Override enabled skills
  --connectors <id,...>    Override enabled connectors
  --approval <mode>        ask_for_dangerous (default) | always_allow
  --auto-approve           Equivalent to --approval always_allow
  --review <auto|manual>   Override review mode
  --thinking <off|auto|on> Override thinking for the session's model
  --effort <level>         Think at this effort: low, medium, high, xhigh or
                           max (implies --thinking on). A level the model does
                           not accept is an error, not a silent fallback
  --token <token>          Override the token read from the data directory
  --inference-url <url>    Per-run inference base URL (sent with the run only;
                           never saved to Session settings or the model catalog)
  --inference-model <name> Per-run inference model name
  --inference-token <tok>  Per-run inference credential
  --output <jsonl|text>    Output format, default jsonl (no TTY) / text (TTY)
  --timeout <ms>           Wall-clock timeout for the run
  --no-auxiliary-calls     Skip title generation and context compaction for
                           this run, so a training gateway sees only the
                           agent's own turns (#3170)
  --model-retries <n>      Resends per model turn, 0..5, counted across every
                           retry layer; 0 fails fast instead of re-sending
                           a turn (#3170)
  --serve                  Start a local service when none is reachable at
                           --host/--port, and stop it when the run ends

update options:
  --channel <name>         Update channel: release (default) or daily. The
                           choice is saved in <data-dir>/update-channel and
                           used by later runs that omit --channel
  --check                  Report whether an update is available without
                           downloading or replacing the binary
  --json                   Print one machine-readable JSON result to stdout;
                           status and progress still go to stderr
  --data-dir <path>        Data directory holding update-channel (default:
                           ./.sciencediscovery-data; SCIENCE_DISCOVERY_DATA_DIR
                           also applies)

Bubblewrap is the only required host dependency. The memory graph is on for a
new data directory and kept as local files; Neo4j is optional and not bundled.

First launch downloads uv and the Python dependencies of the bundled MCP
servers into the data directory (later launches skip this). Optional overrides:
  SCIENCE_DISCOVERY_DATA_DIR          Runtime data directory
  SCIENCE_DISCOVERY_PAYLOAD_CACHE_DIR Extracted payload cache root
  SCIENCE_DISCOVERY_PAYLOAD_DIR       Pre-extracted payload root
  SCIENCE_AGENT_PYPI_INDEX        Package index for Python dependencies
                                  (default: the Huawei Cloud PyPI mirror)
  SCIENCE_AGENT_UV_INSTALL_INDEX  Index the uv wheel is fetched from
                                  (default: SCIENCE_AGENT_PYPI_INDEX)
  SCIENCE_AGENT_UV_PATH           Existing uv executable to use as-is
  SCIENCE_DISCOVERY_UPDATE_MANIFEST_URL
                                  Override the release manifest URL, e.g. for a
                                  mirror or test (default: Huawei Cloud OBS)
`;

function requireValue(name: string, value: string | undefined): string {
  if (value === undefined) throw new Error(`${name} requires a value`);
  return value;
}

function parsePort(name: string, raw: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > 65_535) {
    throw new Error(`${name} must be an integer between 0 and 65535`);
  }
  return value;
}

const truthy = (value: string | undefined): boolean =>
  value === undefined || /^(1|true|yes|on)$/i.test(value.trim());

export function defaultSettings(
  env: NodeJS.ProcessEnv,
  cwd: string,
  onCompatibility?: CompatibilityLog,
): ServeSettings {
  const sandboxProvider = env.SCIENCE_AGENT_SANDBOX_PROVIDER?.trim() || "auto";
  // The launcher layer (issue #2884) is inert: it accepts and forwards the
  // sdbox *path* settings, but `appcontainer` is deliberately not a valid
  // provider value yet — the Runner's validation set (server.ts) and the
  // schema's SandboxKind gain it in layer 2 (issue #2885). Rejecting it here
  // keeps `SCIENCE_AGENT_SANDBOX_PROVIDER=appcontainer` from crashing Runner
  // startup, which is exactly the failure a half-wired opt-in would produce.
  if (sandboxProvider === "appcontainer") {
    throw new Error(
      "SCIENCE_AGENT_SANDBOX_PROVIDER=appcontainer is not enabled in this build: the Windows AppContainer"
        + " launcher is staged but the Runner does not execute through it yet (see scripts/build-windows.md;"
        + " runner support is tracked separately)",
    );
  }
  if (!["auto", "bubblewrap", "seatbelt", "none"].includes(sandboxProvider)) {
    throw new Error("SCIENCE_AGENT_SANDBOX_PROVIDER must be auto, bubblewrap, seatbelt, or none");
  }
  return {
    bwrapPath: env.SCIENCE_AGENT_BWRAP_PATH?.trim() || "bwrap",
    sandboxProvider: sandboxProvider as "auto" | "bubblewrap" | "seatbelt" | "none",
    seatbeltPath: env.SCIENCE_AGENT_SEATBELT_PATH?.trim() || "/usr/bin/sandbox-exec",
    sdboxPath: env.SCIENCE_AGENT_SDBOX_PATH?.trim() || undefined,
    dataDir: resolve(
      cwd,
      renamedEnvironmentValue(
        env,
        "SCIENCE_DISCOVERY_DATA_DIR",
        "SCIENCE_AGENT_DATA_DIR",
        onCompatibility,
      ) || ".sciencediscovery-data",
    ),
    // A downloadable binary binds loopback unless the operator opts in: the
    // product's default API token is well known, so exposing the UI on every
    // interface has to be a deliberate choice.
    host: env.SCIENCE_AGENT_HOST?.trim() || "127.0.0.1",
    port: parsePort("SCIENCE_AGENT_PORT", env.SCIENCE_AGENT_PORT?.trim() || "4310"),
    runnerHost: env.SCIENCE_AGENT_RUNNER_HOST?.trim() || "127.0.0.1",
    runnerPort: parsePort("SCIENCE_AGENT_RUNNER_PORT", env.SCIENCE_AGENT_RUNNER_PORT?.trim() || "4311"),
    scientificEnvironments: truthy(env.SCIENTIFIC_ENVS),
    skipSandboxCheck: false,
    executor: parseExecutor(env.SCIENCE_AGENT_EXECUTOR),
  };
}

function parseExecutor(value: string | undefined): ServeSettings["executor"] {
  const name = value?.trim();
  if (!name) return undefined;
  if (name === "jiuwenswarm" || name === "native" || name === "hyperbot") return name;
  throw new Error("SCIENCE_AGENT_EXECUTOR must be jiuwenswarm, native, or hyperbot");
}

const OPTIONS_WITH_VALUE = new Set([
  "--bwrap", "--sandbox-provider", "--seatbelt", "--sdbox", "--data-dir", "--env-file", "--gateway-port",
  "--host", "--port", "--runner-port", "--to", "--content", "--session", "--project", "--model",
  "--skills", "--connectors", "--approval", "--review", "--effort", "--thinking", "--token", "--output", "--timeout",
  "--model-retries",
  "--inference-url", "--inference-model", "--inference-token",
  "--channel",
]);

/** Tokenize options once under the same rules before and after loading the env file. */
export function* invocationArguments(args: readonly string[]): Iterable<[string, string | undefined]> {
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    yield [argument, OPTIONS_WITH_VALUE.has(argument) ? args[++index] : undefined];
  }
}

export function parseInvocation(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
  onCompatibility?: CompatibilityLog,
): ParsedInvocation {
  const [rawCommand, ...rest] = argv;
  const command = rawCommand ?? "help";
  if (!["serve", "version", "help", "extract", "run", "update", "--help", "-h", "--version"].includes(command)) {
    throw new Error(`Unknown command: ${command}\n\n${USAGE}`);
  }
  const dataDirFromEnvironment = Boolean(
    env.SCIENCE_DISCOVERY_DATA_DIR?.trim() || env.SCIENCE_AGENT_DATA_DIR?.trim(),
  );
  const argumentsWithValues = [...invocationArguments(rest)];
  const dataDirFromArgument = argumentsWithValues.some(([argument]) => argument === "--data-dir");
  const invocation: ParsedInvocation = {
    command: command === "--help" || command === "-h"
      ? "help"
      : command === "--version" ? "version" : (command as Command),
    settings: defaultSettings(env, cwd, dataDirFromArgument ? undefined : onCompatibility),
    usesDefaultDataDir: !dataDirFromEnvironment && !dataDirFromArgument,
  };
  if (invocation.command === "run") {
    invocation.runSettings = { stdin: false, autoApprove: false, serve: false };
  }
  if (invocation.command === "update") {
    invocation.updateSettings = { check: false, json: false };
  }
  const runOpts = (flag: string): RunSettings => {
    if (!invocation.runSettings) throw new Error(`${flag} requires the run command`);
    return invocation.runSettings;
  };
  const updateOpts = (flag: string): UpdateSettings => {
    if (!invocation.updateSettings) throw new Error(`${flag} is only valid for the update command`);
    return invocation.updateSettings;
  };

  for (const [argument, value] of argumentsWithValues) {
    // run 的位置参数:不以 "-" 开头的项当问题正文或完整 JSON 输入(仅首个)
    if (invocation.command === "run" && argument !== undefined && !argument.startsWith("-") && invocation.runSettings && invocation.runSettings.positional === undefined) {
      invocation.runSettings.positional = argument;
      continue;
    }
    const next = (): string => requireValue(argument, value);
    switch (argument) {
      case "--bwrap": invocation.settings.bwrapPath = next(); break;
      case "--sandbox-provider": {
        const provider = next();
        // Same inert rule as SCIENCE_AGENT_SANDBOX_PROVIDER above: layer 1
        // (issue #2884) ships the launcher artifact only, so the value is
        // rejected with guidance instead of being forwarded to a Runner that
        // would reject it at startup (layer 2, issue #2885, wires it in).
        if (provider === "appcontainer") {
          throw new Error(
            "--sandbox-provider appcontainer is not enabled in this build: the Windows AppContainer"
              + " launcher is staged but the Runner does not execute through it yet (see scripts/build-windows.md;"
              + " runner support is tracked separately)",
          );
        }
        if (!["auto", "bubblewrap", "seatbelt", "none"].includes(provider)) {
          throw new Error("--sandbox-provider must be auto, bubblewrap, seatbelt, or none");
        }
        invocation.settings.sandboxProvider = provider as "auto" | "bubblewrap" | "seatbelt" | "none";
        break;
      }
      case "--seatbelt": invocation.settings.seatbeltPath = next(); break;
      case "--sdbox": invocation.settings.sdboxPath = next(); break;
      case "--data-dir": invocation.settings.dataDir = resolve(cwd, next()); break;
      case "--env-file": invocation.envFile = resolve(cwd, next()); break;
      // Accepted and ignored: a saved command line must not start failing just
      // because the service that owned this port was removed.
      case "--gateway-port":
        next();
        onCompatibility?.("[compat] --gateway-port is ignored; the gateway HTTP service was removed.");
        break;
      case "--host": invocation.settings.host = next(); break;
      case "--no-scientific-envs": invocation.settings.scientificEnvironments = false; break;
      case "--port": invocation.settings.port = parsePort(argument, next()); break;
      case "--runner-port": invocation.settings.runnerPort = parsePort(argument, next()); break;
      case "--skip-sandbox-check": invocation.settings.skipSandboxCheck = true; break;
      case "--jiuwenswarm": invocation.settings.executor = "jiuwenswarm"; break;
      case "--no-jiuwenswarm": invocation.settings.executor = "native"; break;
      case "--hyperbot": invocation.settings.executor = "hyperbot"; break;
      case "--to": invocation.extractTo = resolve(cwd, next()); break;
      case "-h": case "--help": invocation.command = "help"; break;
      // update 选项
      case "--channel": {
        const channel = next();
        if (!isUpdateChannel(channel)) {
          throw new Error(`${argument} must be one of ${UPDATE_CHANNELS.join(", ")}`);
        }
        updateOpts(argument).channel = channel;
        break;
      }
      case "--check": updateOpts(argument).check = true; break;
      case "--json": updateOpts(argument).json = true; break;
      // run 选项
      case "--auto-approve": runOpts(argument).autoApprove = true; break;
      case "--serve": runOpts(argument).serve = true; break;
      case "--stdin": runOpts(argument).stdin = true; break;
      case "--content": runOpts(argument).input = next(); break;
      case "--session": runOpts(argument).sessionId = next(); break;
      case "--project": runOpts(argument).projectId = next(); break;
      case "--model": runOpts(argument).modelId = next(); break;
      case "--skills": runOpts(argument).skills = next(); break;
      case "--connectors": runOpts(argument).connectors = next(); break;
      case "--approval": {
        const value = next();
        if (value !== "ask_for_dangerous" && value !== "always_allow") {
          throw new Error(`${argument} must be ask_for_dangerous or always_allow`);
        }
        runOpts(argument).approval = value;
        break;
      }
      case "--review": {
        const value = next();
        if (value !== "auto" && value !== "manual") {
          throw new Error(`${argument} must be auto or manual`);
        }
        runOpts(argument).review = value;
        break;
      }
      case "--effort": {
        const value = next();
        if (!(THINKING_EFFORTS as readonly string[]).includes(value)) {
          throw new Error(`${argument} must be one of ${THINKING_EFFORTS.join(", ")}`);
        }
        runOpts(argument).effort = value as ThinkingEffort;
        break;
      }
      case "--thinking": {
        const value = next();
        if (!(THINKING_SWITCHES as readonly string[]).includes(value)) {
          throw new Error(`${argument} must be off, auto or on`);
        }
        runOpts(argument).thinking = value as ThinkingSwitch;
        break;
      }
      case "--token": runOpts(argument).token = next(); break;
      case "--inference-url": runOpts(argument).inferenceUrl = next(); break;
      case "--inference-model": runOpts(argument).inferenceModel = next(); break;
      case "--inference-token": runOpts(argument).inferenceToken = next(); break;
      case "--output": {
        const value = next();
        if (value !== "jsonl" && value !== "text" && value !== "json") {
          throw new Error(`${argument} must be jsonl, json or text`);
        }
        runOpts(argument).output = value;
        break;
      }
      case "--timeout": {
        const raw = next();
        const value = Number(raw);
        if (!Number.isFinite(value) || value <= 0) {
          throw new Error(`${argument} must be a positive number`);
        }
        runOpts(argument).timeout = value;
        break;
      }
      case "--no-auxiliary-calls": runOpts(argument).noAuxiliaryCalls = true; break;
      case "--model-retries": {
        const raw = next();
        const value = Number(raw);
        if (!Number.isInteger(value) || value < 0 || value > MAX_RUN_MODEL_RETRIES) {
          throw new Error(`${argument} must be an integer between 0 and ${MAX_RUN_MODEL_RETRIES}`);
        }
        runOpts(argument).modelRetries = value;
        break;
      }
      default:
        throw new Error(`Unknown option: ${String(argument)}\n\n${USAGE}`);
    }
  }

  if (invocation.command === "extract" && !invocation.extractTo) {
    throw new Error("extract requires --to <directory>");
  }
  if (invocation.command === "run" && invocation.runSettings) {
    const { positional, input, stdin } = invocation.runSettings;
    const sources = [positional !== undefined, input !== undefined, stdin].filter(Boolean).length;
    if (sources > 1) {
      throw new Error(`run input must be exactly one of: positional, --content, --stdin (got ${sources})`);
    }
    // An effort only exists with thinking on, the same as in the composer.
    const { effort, thinking } = invocation.runSettings;
    if (effort && thinking && thinking !== "on") {
      throw new Error(`--effort ${effort} needs thinking on; drop --thinking ${thinking} or use --thinking on`);
    }
  }
  return invocation;
}

/**
 * Parse a `KEY=VALUE` settings file. The repository launcher sources `.env`
 * with the shell; the binary has no shell, so it accepts the same simple
 * assignments (comments, blank lines and one level of quoting) itself.
 */
export function parseEnvFile(contents: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of contents.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(trimmed);
    if (!match) continue;
    const [, name, rawValue = ""] = match;
    const quoted = /^"(.*)"$/.exec(rawValue) ?? /^'(.*)'$/.exec(rawValue);
    values[name as string] = quoted ? (quoted[1] as string) : rawValue.replace(/\s+#.*$/, "").trim();
  }
  return values;
}
