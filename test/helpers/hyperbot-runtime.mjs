// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export function hyperbotChildEnvironment(processEnv = process.env) {
  const iterations = processEnv.SCIENCE_AGENT_HYPERBOT_TOOL_ITERATIONS?.trim();
  return iterations ? { SCIENCE_AGENT_HYPERBOT_TOOL_ITERATIONS: iterations } : {};
}

export function hyperbotEnabledTools(webSearch = false) {
  return [
    "propose_bot_memory", "revise_bot_memory",
    ...(webSearch ? ["web_search", "fetch_webpage"] : []),
  ];
}

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
export async function prepareHyperbotRuntime(root, { tools = false, webSearch = false, dynamicPort = false, dataDir } = {}) {
  const installed = process.env.SCIENCE_E2E_HYPERBOT_HOME?.trim();
  if (!installed) throw new Error("Set SCIENCE_E2E_HYPERBOT_HOME to the unpacked Hyperbot deployment");
  const home = resolve(installed);
  const workerPackages = resolve(home, "worker", process.platform === "win32" ? "lib" : "site-packages");
  const bundledPython = existsSync(workerPackages);
  const anchor = createRequire(resolve(home, "server/package.json"));
  const { Store } = await import(pathToFileURL(anchor.resolve("@hyperbot/persistence")).href);
  await mkdir(root, { recursive: true });
  const database = resolve(root, "hyperbot.sqlite");
  const bindingFile = resolve(root, "binding.json");
  const profilePath = resolve(root, "profile.json");
  if (webSearch) {
    await writeFile(profilePath, JSON.stringify({
      base: "personal",
      extensions: [resolve(repositoryRoot, "config/hyperbot/extension.mjs")],
      disableFeatures: ["bot-handoff", "run-steering", "schedules", "webhooks", "app-connections", "desktop-cua"],
    }));
  }
  const store = new Store(database);
  let token, botId;
  try {
    const app = store.access.createApplication("ScienceDiscovery journey", ["bots", "host-executions"]);
    const user = store.access.createServicePrincipal("ScienceDiscovery journey", store.access.admin().userId);
    const enabledTools = hyperbotEnabledTools(webSearch);
    const bot = store.createBot("ScienceDiscovery executor", "Answer using the supplied conversation and request.", user.id,
      null, enabledTools);
    botId = bot.id;
    store.setMemoryCapture(bot.id, true);
    if (webSearch) store.addMemory(bot.id,
      "For an owned research result, follow the saved Hyperbot native memory preference OWNED_HYPERBOT_MEMORY.");
    token = store.access.issueCredential(app.id, user.id).token;
    await writeFile(bindingFile, JSON.stringify({ appId: app.id, userId: user.id, botId: bot.id }), { mode: 0o600 });
  } finally {
    store.close();
  }
  let port = 0;
  // Some integration fixtures need the address before starting their API.
  if (!dynamicPort) {
    const probe = createServer().listen(0, "127.0.0.1");
    await once(probe, "listening");
    port = probe.address().port;
    await new Promise((done, reject) => probe.close((error) => error ? reject(error) : done()));
  }
  const bridgeToken = randomUUID();
  const ownerToken = randomUUID();
  const modelRoute = "sciencediscovery-gateway";
  const toolCatalog = tools ? { SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG: "science-tools", SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG_VERSION: "1" } : {};
  // The product writes the per-Skill switches and keeps the user's Skill
  // packages beside its own data. Hyperbot's host extension only reads them
  // from there when it is told where that is, as the product's own launchers
  // do (services/launcher/src/hyperbot.ts). Without it a switch turned in the
  // product never reaches the Agent, and a Skill the user created is not one
  // the Agent can load.
  const resolvedDataDir = dataDir?.trim();
  const skills = resolvedDataDir ? {
    SCIENCE_AGENT_HYPERBOT_SKILLS_STATE: join(resolvedDataDir, "hyperbot", "skills-state.json"),
    SCIENCE_AGENT_HYPERBOT_MANAGED_SKILLS_ROOT: join(resolvedDataDir, "skills"),
  } : {};
  const env = {
    SCIENCE_AGENT_EXECUTOR: "hyperbot",
    ...(port && { SCIENCE_AGENT_HYPERBOT_URL: `http://127.0.0.1:${port}` }),
    SCIENCE_AGENT_HYPERBOT_TOKEN: token,
    SCIENCE_AGENT_HYPERBOT_OWNER_TOKEN: ownerToken,
    SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN: bridgeToken,
    SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE: modelRoute,
    SCIENCE_AGENT_HYPERBOT_BOT_ID: botId,
    ...toolCatalog,
  };
  return {
    env,
    async start(scienceUrl, fixture) {
      const workerControlTimeout = process.env.HYPERBOT_WORKER_CONTROL_TIMEOUT_SECONDS;
      const child = spawn(process.execPath, [resolve(home, "server/dist/headless.js"), "serve"], {
        cwd: root,
        windowsHide: true,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          TEMP: process.env.TEMP,
          TMP: process.env.TMP,
          ...(bundledPython && { PYTHONPATH: workerPackages, PYTHONNOUSERSITE: "1", PYTHONDONTWRITEBYTECODE: "1" }),
          ...(workerControlTimeout && { HYPERBOT_WORKER_CONTROL_TIMEOUT_SECONDS: workerControlTimeout }),
          HYPERBOT_API_TOKEN: ownerToken,
          HYPERBOT_DB: database,
          HYPERBOT_HOME: home,
          ...(webSearch && { HYPERBOT_PROFILE: profilePath, HYPERBOT_WEB_SEARCH_API_KEY: fixture.token,
            HYPERBOT_WEB_SEARCH_URL: fixture.webSearchUrl }),
          HYPERBOT_PORT: String(port),
          HYPERBOT_WORKER_PORT: "0",
          ...(!webSearch && { HYPERBOT_PROFILE: resolve(repositoryRoot, "config/hyperbot/profile.json") }),
          HYPERBOT_MODEL: fixture.model,
          HYPERBOT_MODEL_URL: fixture.url,
          HYPERBOT_MODEL_KEY: fixture.token,
          HYPERBOT_PYTHON: process.env.SCIENCE_E2E_HYPERBOT_PYTHON ?? process.env.HYPERBOT_PYTHON,
          ...hyperbotChildEnvironment(),
          SCIENCE_HYPERBOT_BINDING_FILE: bindingFile,
          SCIENCE_HYPERBOT_MODEL_GATEWAY_URL: `${scienceUrl}/internal/hyperbot-model`,
          SCIENCE_HYPERBOT_MODEL_ROUTE_VERSION: "1",
          ...(dataDir && {
            SCIENCE_AGENT_HYPERBOT_SKILLS_STATE: resolve(dataDir, "hyperbot", "skills-state.json"),
            SCIENCE_AGENT_HYPERBOT_MANAGED_SKILLS_ROOT: resolve(dataDir, "skills"),
          }),
          SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN: bridgeToken,
          SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE: modelRoute,
          ...toolCatalog,
          ...skills,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      child.stderr.on("data", (chunk) => { output = (output + chunk).slice(-6000); });
      createInterface({ input: child.stderr }).on("line", line => {
        if (/^worker-timeout route=[a-z-]+ stage=[a-zA-Z_]+ elapsed_ms=[0-9]+$/.test(line)) console.error(line);
      });
      const exited = once(child, "exit");
      const close = async () => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        child.kill("SIGTERM");
        const timer = setTimeout(() => child.kill("SIGKILL"), 32_000);
        try { await exited; } finally { clearTimeout(timer); }
      };
      try {
        const url = await new Promise((done, reject) => {
          const timeout = setTimeout(() => reject(new Error("Hyperbot did not start")), 120_000);
          child.on("error", reject);
          void exited.then(() => reject(new Error("Hyperbot exited during startup")), reject);
          child.stdout.on("data", (chunk) => { output = (output + chunk).slice(-6000); });
          createInterface({ input: child.stdout }).on("line", line => {
            const address = line.match(/^Hyperbot API listening at (http:\/\/127\.0\.0\.1:[1-9]\d{0,4})$/)?.[1];
            if (address && (!port || address === env.SCIENCE_AGENT_HYPERBOT_URL)) {
              clearTimeout(timeout);
              done(address);
            }
          });
          child.once("close", () => clearTimeout(timeout));
        });
        env.SCIENCE_AGENT_HYPERBOT_URL = url;
        return {
          close,
          exited,
          async checkWorker() {
            const response = await fetch(`${url}/v1/diagnostics`, {
              headers: { authorization: `Bearer ${ownerToken}` }, signal: AbortSignal.timeout(8_000), redirect: "error",
            });
            if (!response.ok || (await response.json()).worker?.ready !== true) {
              throw new Error("Hyperbot Agent Core Worker did not report readiness");
            }
          },
          async checkWebSearch() {
            const response = await fetch(`${url}/v1/bots/${encodeURIComponent(botId)}/tools`, {
              headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8_000), redirect: "error",
            });
            const tools = response.ok ? await response.json() : undefined;
            const diagnostics = await fetch(`${url}/v1/diagnostics`, {
              headers: { authorization: `Bearer ${ownerToken}` }, signal: AbortSignal.timeout(8_000), redirect: "error",
            }).then(result => result.json());
            return { status: response.status, tools, plugins: diagnostics.plugins };
          },
        };
      } catch (error) {
        await close().catch(() => undefined);
        const code = output.match(/\b(EADDRINUSE|ENOMEM|ENOSPC|EMFILE|EACCES|EAGAIN|ENAMETOOLONG|MODULE_NOT_FOUND)\b/)?.[1];
        const reason = code ?? child.signalCode ?? (error.message === "Hyperbot did not start" ? "startup timeout" : "process exited");
        throw new Error(`Could not start the Hyperbot journey runtime (${reason}, exit=${child.exitCode})`, { cause: error });
      }
    },
  };
}
