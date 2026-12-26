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
    child.once("exit", (code, signal) => resolve(signal ?? code));
    child.once("error", (error) => resolve(error.message));
  });
  child.stdout.pipe(process.stdout, { end: false });
  const ready = waitForHyperbotAddress(child.stdout, exited).then((address) => ({
    ...bridge,
    SCIENCE_AGENT_HYPERBOT_URL: address,
    SCIENCE_AGENT_HYPERBOT_TOKEN: token,
    SCIENCE_AGENT_HYPERBOT_BOT_ID: botId,
    SCIENCE_AGENT_HYPERBOT_SKILLS_STATE: join(directory, "skills-state.json"),
    SCIENCE_AGENT_HYPERBOT_MANAGED_SKILLS_ROOT: resolve(directory, "..", "skills"),
    HYPERBOT_HOME: home,
    HYPERBOT_PYTHON: python,
  }));
  return { child, ready, exited };
}

export function waitForHyperbotAddress(stdout, exited, platform = process.platform) {
  const lines = createInterface({ input: stdout });
  // Windows allows 300s for cold Python imports plus 60s for the API.
  const startupSeconds = platform === "win32" ? 360 : 90;
  const deadline = AbortSignal.timeout(startupSeconds * 1_000);
  let timeout;
  const listening = new Promise((resolve, reject) => {
    timeout = () => reject(new DOMException(`Bundled Hyperbot did not become ready in ${startupSeconds} seconds`, "TimeoutError"));
    deadline.addEventListener("abort", timeout, { once: true });
    lines.on("line", (line) => {
      if (!line.startsWith(HYPERBOT_READY_PREFIX)) return;
      const address = line.slice(HYPERBOT_READY_PREFIX.length).trim();
      if (/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(address)) resolve(address);
    });
  });
  return Promise.race([
    listening,
    exited.then((status) => {
      // windows-worker.patch reserves 124 for the inner readiness deadline.
      if (platform === "win32" && status === 124) {
        throw new DOMException("Bundled Hyperbot worker timed out after 300 seconds", "TimeoutError");
      }
      throw new Error(`Bundled Hyperbot exited during startup (${status})`);
    }),
  ]).finally(() => {
    deadline.removeEventListener("abort", timeout);
    lines.close();
  });
}
