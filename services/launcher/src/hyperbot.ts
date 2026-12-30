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
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";

import type { PayloadManifest } from "./payload-manifest.js";

const exec = promisify(execFile);
const HYPERBOT_READY_PREFIX = "Hyperbot API listening at ";
const WORKER_STAGE_RE = /^\[SD-PERF\] stack (hyperbot-worker-[\w-]+) \+(\d+)ms(?:\s+(.*))?$/;

export interface WorkerStage {
  event: string;
  offsetMs: number;
  detail: string;
}

/** Parse one Worker stage perf line (`[SD-PERF] stack hyperbot-worker-*`). */
export function parseWorkerStageLine(line: string): WorkerStage | null {
  const match = WORKER_STAGE_RE.exec(line);
  if (!match) return null;
  return { event: match[1]!, offsetMs: Number(match[2]), detail: match[3] ?? "" };
}

/** Human-readable last-stage suffix for startup failures. */
export function formatWorkerStage(stage: WorkerStage | null): string {
  if (!stage) return "none observed";
  return `${stage.event} +${stage.offsetMs}ms${stage.detail ? ` ${stage.detail}` : ""}`;
}

export function hyperbotStartupTimeoutMessage(seconds: number, stage: WorkerStage | null): string {
  return `Bundled Hyperbot did not become ready in ${seconds} seconds (last worker stage: ${formatWorkerStage(stage)})`;
}

export function hyperbotStartupExitMessage(status: number | string | NodeJS.Signals | null, stage: WorkerStage | null): string {
  return `Bundled Hyperbot exited during startup (${status}) (last worker stage: ${formatWorkerStage(stage)})`;
}

export interface BundledHyperbotOptions {
  payloadRoot: string;
  manifest: PayloadManifest;
  dataDir: string;
  python: string;
  publicPort: number;
  log?: (message: string) => void;
}

export interface BundledHyperbotHandle {
  child: ChildProcess;
  env: NodeJS.ProcessEnv;
  stop: () => Promise<void>;
  workerStages: WorkerStage[];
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
  const perfStartedAt = performance.now();
  const perf = (event: string, extra = ""): void => {
    log(`${new Date().toISOString()} [SD-PERF] stack ${event} +${Math.round(performance.now() - perfStartedAt)}ms${extra ? ` ${extra}` : ""}`);
  };
  perf("hyperbot-start");

  const { stdout } = await exec(node, [identity, home, directory], { timeout: 30_000 });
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

  perf("hyperbot-spawn");

  const exited = new Promise<number | NodeJS.Signals | string>((resolve) => {
    let settled = false;
    const settle = (value: number | NodeJS.Signals | string): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    child.once("close", (code, signal) => settle(signal ?? code ?? 1));
    child.once("error", (error) => settle(error.message));
  });
  const lines = createInterface({ input: child.stdout! });
  const workerStages: WorkerStage[] = [];
  let lastWorkerStage: WorkerStage | null = null;
  const startupSeconds = 90;
  const deadline = AbortSignal.timeout(startupSeconds * 1_000);
  let onTimeout: (() => void) | undefined;
  const listening = new Promise<string>((resolve, reject) => {
    onTimeout = () => reject(new Error(hyperbotStartupTimeoutMessage(startupSeconds, lastWorkerStage)));
    deadline.addEventListener("abort", onTimeout, { once: true });
    lines.on("line", (line) => {
      const stage = parseWorkerStageLine(line);
      if (stage) {
        lastWorkerStage = stage;
        workerStages.push(stage);
        log(`${new Date().toISOString()} ${line}`);
        return;
      }
      process.stdout.write(`${line}\n`);
      if (!line.startsWith(HYPERBOT_READY_PREFIX)) return;
      const address = line.slice(HYPERBOT_READY_PREFIX.length).trim();
      if (/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(address)) resolve(address);
    });
  });

  try {
    const address = await Promise.race([
      listening,
      exited.then((status) => { throw new Error(hyperbotStartupExitMessage(status, lastWorkerStage)); }),
    ]);
    perf("hyperbot-ready");
    log(`Bundled Hyperbot is ready at ${address}`);
    const env: NodeJS.ProcessEnv = {
      ...bridge,
      SCIENCE_AGENT_HYPERBOT_URL: address,
      SCIENCE_AGENT_HYPERBOT_CONNECTION_MANAGED: "1",
      SCIENCE_AGENT_HYPERBOT_TOKEN: token,
      SCIENCE_AGENT_HYPERBOT_OWNER_TOKEN: ownerToken,
      SCIENCE_AGENT_HYPERBOT_BOT_ID: botId,
      SCIENCE_AGENT_HYPERBOT_SKILLS_STATE: join(directory, "skills-state.json"),
      SCIENCE_AGENT_HYPERBOT_MANAGED_SKILLS_ROOT: join(options.dataDir, "skills"),
      HYPERBOT_HOME: home,
      HYPERBOT_PYTHON: options.python,
    };
    return {
      child,
      env,
      workerStages,
      stop: async () => {
        if (child.exitCode !== null || child.signalCode !== null) {
          await exited;
          return;
        }
        child.kill("SIGTERM");
        await Promise.race([
          exited,
          new Promise<void>((resolve) => setTimeout(resolve, 10_000)),
        ]);
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await exited;
      },
    };
  } finally {
    if (onTimeout) deadline.removeEventListener("abort", onTimeout);
    // Keep reading child stdout after readiness (and after a timeout) so the
    // child never blocks on a full pipe. The interface closes once the child's
    // stdout ends, which happens before/with the process close event.
    void exited.then(() => lines.close());
  }
}
