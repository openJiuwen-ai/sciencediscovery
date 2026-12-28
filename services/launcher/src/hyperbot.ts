// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

/**
 * Start the Hyperbot headless runtime embedded in a Linux binary payload.
 * Mirrors `scripts/lib/hyperbot-desktop.mjs` used by Windows/macOS installers.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

import type { PayloadManifest } from "./payload-manifest.js";

const exec = promisify(execFile);
const HYPERBOT_READY_PREFIX = "Hyperbot API listening at ";

// A timed-out local Worker needs a fresh launch, not remote credentials.
export function handleHyperbotStartupFailure(error: unknown, log: (message: string) => void, stopping: boolean): void {
  if (stopping || (error instanceof Error && error.name === "TimeoutError")) throw error;
  log(`WARNING: the bundled Hyperbot service could not start (${error instanceof Error ? error.message : String(error)}); `
    + "continuing so the Hyperbot connection guide can open.");
}

export interface BundledHyperbotOptions {
  payloadRoot: string;
  manifest: PayloadManifest;
  dataDir: string;
  python: string;
  publicPort: number;
  signal?: AbortSignal;
  log?: (message: string) => void;
}

export interface BundledHyperbotHandle {
  child: ChildProcess;
  env: NodeJS.ProcessEnv;
  stop: () => Promise<void>;
}

export function bundledHyperbotHome(payloadRoot: string, manifest: PayloadManifest): string | undefined {
  const relative = manifest.hyperbot?.home;
  return relative ? join(payloadRoot, relative) : undefined;
}

export async function bundledHyperbotAvailable(payloadRoot: string, manifest: PayloadManifest): Promise<boolean> {
  const home = bundledHyperbotHome(payloadRoot, manifest);
  if (!home) return false;
  try {
    await access(join(home, "bin", "node"));
    await access(join(home, "server", "dist", "headless.js"));
    await access(join(home, "worker", "worker.py"));
    return true;
  } catch {
    return false;
  }
}

export async function startBundledHyperbot(options: BundledHyperbotOptions): Promise<BundledHyperbotHandle> {
  const home = bundledHyperbotHome(options.payloadRoot, options.manifest);
  if (!home) throw new Error("Payload manifest does not declare a bundled Hyperbot runtime");
  const node = join(home, "bin", "node");
  const identity = join(home, "scripts", "hyperbot-identity.mjs");
  const profile = join(options.payloadRoot, options.manifest.hyperbot?.profile ?? "app/config/hyperbot/profile.json");
  const directory = join(options.dataDir, "hyperbot");
  const log = options.log ?? (() => undefined);

  const { stdout } = await exec(node, [identity, home, directory], { timeout: 30_000, signal: options.signal });
  const { botId, token, gatewayToken, ownerToken, bindingFile, database } = JSON.parse(stdout) as {
    botId: string; token: string; gatewayToken: string; ownerToken?: string; bindingFile: string; database: string;
  };
  if (typeof ownerToken !== "string" || !ownerToken.trim()) {
    throw new Error("Bundled Hyperbot binding is missing the owner credential");
  }

  const bridge: NodeJS.ProcessEnv = {
    SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN: gatewayToken,
    SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE: "science-gateway",
    SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG: "science-tools",
    SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG_VERSION: "1",
  };

  options.signal?.throwIfAborted();
  const child = spawn(node, [join(home, "server", "dist", "headless.js"), "serve"], {
    cwd: directory,
    stdio: ["ignore", "pipe", "inherit"],
    env: {
      ...process.env,
      ...bridge,
      HYPERBOT_HOME: home,
      HYPERBOT_PYTHON: options.python,
      HYPERBOT_PROFILE: profile,
      HYPERBOT_DB: database,
      HYPERBOT_API_TOKEN: randomBytes(32).toString("hex"),
      HYPERBOT_WORKER_TOKEN: undefined,
      HYPERBOT_PORT: "0",
      HYPERBOT_WORKER_PORT: "0",
      PYTHONPATH: join(home, "worker", "site-packages"),
      PYTHONNOUSERSITE: "1",
      PYTHONDONTWRITEBYTECODE: "1",
      SCIENCE_HYPERBOT_BINDING_FILE: bindingFile,
      SCIENCE_HYPERBOT_MODEL_GATEWAY_URL: `http://127.0.0.1:${options.publicPort}/internal/hyperbot-model`,
      SCIENCE_HYPERBOT_MODEL_ROUTE_VERSION: "1",
      // The API writes per-skill switches here; the host extension reads it.
      SCIENCE_AGENT_HYPERBOT_SKILLS_STATE: join(directory, "skills-state.json"),
      SCIENCE_AGENT_HYPERBOT_MANAGED_SKILLS_ROOT: join(options.dataDir, "skills"),
      HYPERBOT_MODEL: "sciencediscovery-gateway",
      HYPERBOT_MODEL_URL: "http://127.0.0.1:1/v1",
      HYPERBOT_MODEL_KEY: randomBytes(32).toString("hex"),
    },
  });

  const exited = new Promise<number | NodeJS.Signals | string>((resolve) => {
    child.once("exit", (code, signal) => resolve(signal ?? code ?? 1));
    child.once("error", (error) => resolve(error.message));
  });
  child.stdout?.pipe(process.stdout, { end: false });
  const lines = createInterface({ input: child.stdout! });
  // Match the desktop budget: 300s for the Worker and 60s for the API.
  const startupSeconds = 360;
  const timeout = AbortSignal.timeout(startupSeconds * 1_000);
  const deadline = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const stop = async (): Promise<void> => {
    if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) {
      child.kill("SIGTERM");
      const force = setTimeout(() => child.kill("SIGKILL"), 10_000);
      try { await exited; } finally { clearTimeout(force); }
    }
  };
  let onTimeout: (() => void) | undefined;
  const listening = new Promise<string>((resolve, reject) => {
    onTimeout = () => reject(options.signal?.aborted ? options.signal.reason
      : new DOMException(`Bundled Hyperbot did not become ready in ${startupSeconds} seconds`, "TimeoutError"));
    deadline.addEventListener("abort", onTimeout, { once: true });
    lines.on("line", (line) => {
      if (!line.startsWith(HYPERBOT_READY_PREFIX)) return;
      const address = line.slice(HYPERBOT_READY_PREFIX.length).trim();
      if (/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(address)) resolve(address);
    });
  });

  try {
    const address = await Promise.race([
      listening,
      exited.then((status) => {
        if (status === 124) throw new DOMException("Bundled Hyperbot worker timed out after 300 seconds", "TimeoutError");
        throw new Error(`Bundled Hyperbot exited during startup (${status})`);
      }),
    ]);
    log(`Bundled Hyperbot is ready at ${address}`);
    const env: NodeJS.ProcessEnv = {
      ...bridge,
      SCIENCE_AGENT_HYPERBOT_URL: address,
      SCIENCE_AGENT_HYPERBOT_TOKEN: token,
      SCIENCE_AGENT_HYPERBOT_OWNER_TOKEN: ownerToken,
      SCIENCE_AGENT_HYPERBOT_BOT_ID: botId,
      SCIENCE_AGENT_HYPERBOT_SKILLS_STATE: join(directory, "skills-state.json"),
      SCIENCE_AGENT_HYPERBOT_MANAGED_SKILLS_ROOT: join(options.dataDir, "skills"),
      HYPERBOT_HOME: home,
      HYPERBOT_PYTHON: options.python,
    };
    return { child, env, stop };
  } catch (error) {
    await stop();
    throw error;
  } finally {
    if (onTimeout) deadline.removeEventListener("abort", onTimeout);
    lines.close();
  }
}
