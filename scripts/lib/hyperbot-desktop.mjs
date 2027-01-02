// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const HYPERBOT_READY_PREFIX = "Hyperbot API listening at ";
const WORKER_STAGE_RE = /^\[SD-PERF\] stack (hyperbot-worker-[\w-]+) \+(\d+)ms(?:\s+(.*))?$/;

/** Parse one Worker stage perf line (`[SD-PERF] stack hyperbot-worker-*`). */
export function parseWorkerStageLine(line) {
  const match = WORKER_STAGE_RE.exec(line);
  if (!match) return null;
  return { event: match[1], offsetMs: Number(match[2]), detail: match[3] ?? "" };
}

/** Human-readable last-stage suffix for startup failures. */
export function formatWorkerStage(stage) {
  if (!stage) return "none observed";
  return `${stage.event} +${stage.offsetMs}ms${stage.detail ? ` ${stage.detail}` : ""}`;
}

export function hyperbotStartupTimeoutMessage(seconds, stage) {
  return `Bundled Hyperbot did not become ready in ${seconds} seconds (last worker stage: ${formatWorkerStage(stage)})`;
}

export function hyperbotStartupExitMessage(status, stage) {
  return `Bundled Hyperbot exited during startup (${status}) (last worker stage: ${formatWorkerStage(stage)})`;
}

export async function startBundledHyperbot({ home, repositoryRoot, directory, python, publicPort }) {
  const node = join(home, "bin", process.platform === "win32" ? "node.exe" : "node");
  const provision = fileURLToPath(new URL("./hyperbot-identity.mjs", import.meta.url));
  const { stdout } = await exec(node, [provision, home, directory], { timeout: 15_000, windowsHide: true });
  const { botId, token, gatewayToken, ownerToken, bindingFile, database } = JSON.parse(stdout);
  if (typeof ownerToken !== "string" || !ownerToken) {
    throw new Error("Bundled Hyperbot binding is missing the owner credential");
  }
  const bridge = {
    SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN: gatewayToken,
    SCIENCE_AGENT_HYPERBOT_OWNER_TOKEN: ownerToken,
    SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE: "science-gateway",
    SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG: "science-tools",
    SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG_VERSION: "1",
  };
  const child = spawn(node, [join(home, "server", "dist", "headless.js"), "serve"], {
    cwd: directory,
    stdio: ["ignore", "pipe", "inherit"],
    windowsHide: true,
    env: {
      ...process.env,
      ...bridge,
      ELECTRON_RUN_AS_NODE: undefined,
      HYPERBOT_HOME: home,
      HYPERBOT_PYTHON: python,
      HYPERBOT_PROFILE: join(repositoryRoot, "config", "hyperbot", "profile.json"),
      HYPERBOT_DB: database,
      HYPERBOT_API_TOKEN: randomBytes(32).toString("hex"),
      HYPERBOT_WORKER_TOKEN: undefined,
      HYPERBOT_PORT: "0",
      HYPERBOT_WORKER_PORT: "0",
      PYTHONPATH: join(home, "worker", process.platform === "win32" ? "lib" : "site-packages"),
      PYTHONNOUSERSITE: "1",
      PYTHONDONTWRITEBYTECODE: "1",
      SCIENCE_HYPERBOT_BINDING_FILE: bindingFile,
      SCIENCE_HYPERBOT_MODEL_GATEWAY_URL: `http://127.0.0.1:${publicPort}/internal/hyperbot-model`,
      SCIENCE_HYPERBOT_MODEL_ROUTE_VERSION: "1",
      // The API writes per-skill switches here; the host extension reads it.
      SCIENCE_AGENT_HYPERBOT_SKILLS_STATE: join(directory, "skills-state.json"),
      SCIENCE_AGENT_HYPERBOT_MANAGED_SKILLS_ROOT: resolve(directory, "..", "skills"),
      // Host executions select their model through the SD gateway.
      HYPERBOT_MODEL: "sciencediscovery-gateway",
      HYPERBOT_MODEL_URL: "http://127.0.0.1:1/v1",
      HYPERBOT_MODEL_KEY: randomBytes(32).toString("hex"),
    },
  });
  const exited = new Promise((resolve) => {
    let settled = false;
    const settle = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    child.once("close", (code, signal) => settle(signal ?? code));
    child.once("error", (error) => settle(error.message));
  });
  child.stdout.pipe(process.stdout, { end: false });
  const lines = createInterface({ input: child.stdout });
  const workerStages = [];
  let lastWorkerStage = null;
  // Windows Defender can delay the first import of the installed Worker.
  const startupSeconds = process.platform === "win32" ? 150 : 90;
  const deadline = AbortSignal.timeout(startupSeconds * 1_000);
  let timeout;
  const listening = new Promise((resolve, reject) => {
    timeout = () => reject(new Error(hyperbotStartupTimeoutMessage(startupSeconds, lastWorkerStage)));
    deadline.addEventListener("abort", timeout, { once: true });
    lines.on("line", (line) => {
      const stage = parseWorkerStageLine(line);
      if (stage) {
        lastWorkerStage = stage;
        workerStages.push(stage);
        return;
      }
      if (!line.startsWith(HYPERBOT_READY_PREFIX)) return;
      const address = line.slice(HYPERBOT_READY_PREFIX.length).trim();
      if (/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(address)) resolve(address);
    });
  });
  const ready = Promise.race([
    listening,
    exited.then((status) => { throw new Error(hyperbotStartupExitMessage(status, lastWorkerStage)); }),
  ]).then((address) => ({
    ...bridge,
    SCIENCE_AGENT_HYPERBOT_URL: address,
    SCIENCE_AGENT_HYPERBOT_CONNECTION_MANAGED: "1",
    SCIENCE_AGENT_HYPERBOT_TOKEN: token,
    SCIENCE_AGENT_HYPERBOT_BOT_ID: botId,
    SCIENCE_AGENT_HYPERBOT_SKILLS_STATE: join(directory, "skills-state.json"),
    SCIENCE_AGENT_HYPERBOT_MANAGED_SKILLS_ROOT: resolve(directory, "..", "skills"),
    HYPERBOT_HOME: home,
    HYPERBOT_PYTHON: python,
  })).finally(() => {
    deadline.removeEventListener("abort", timeout);
    lines.close();
  });
  return { child, ready, exited, workerStages };
}
