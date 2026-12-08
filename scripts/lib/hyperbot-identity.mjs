// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

process.umask(0o077);
const [home, directory] = process.argv.slice(2);
await mkdir(directory, { recursive: true, mode: 0o700 });
const bindingFile = join(directory, "binding.json");
const database = join(directory, "hyperbot.sqlite");

/** Native Hyperbot tools the ScienceDiscovery Bot should keep enabled. */
const ENABLED_BOT_TOOLS = Object.freeze([
  "web_search", "fetch_webpage", "propose_bot_memory", "revise_bot_memory",
]);

function enableBotCapabilities(store, botId) {
  for (const tool of ENABLED_BOT_TOOLS) store.setBotTool(botId, tool, true);
  store.setMemoryCapture(botId, true);
}

async function getIdentity() {
  const requireHyperbot = createRequire(join(home, "server", "package.json"));
  const { Store } = await import(pathToFileURL(requireHyperbot.resolve("@hyperbot/persistence")).href);

  try {
    const binding = JSON.parse(await readFile(bindingFile, "utf8"));
    if (!["appId", "userId", "botId", "token", "gatewayToken"].every((key) =>
      typeof binding?.[key] === "string" && binding[key].length > 0)) {
      throw new Error("Invalid bundled Hyperbot binding");
    }
    const store = new Store(database);
    try { enableBotCapabilities(store, binding.botId); }
    finally { store.close(); }
    return binding;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  const store = new Store(database);
  let binding;
  try {
    const app = store.access.createApplication("ScienceDiscovery desktop", ["bots", "host-executions"]);
    const user = store.access.createServicePrincipal("ScienceDiscovery desktop", store.access.admin().userId);
    const bot = store.createBot("ScienceDiscovery executor", "Use the supplied conversation and request.", user.id,
      null, [...ENABLED_BOT_TOOLS]);
    enableBotCapabilities(store, bot.id);
    const credential = store.access.issueCredential(app.id, user.id);
    if (!credential) throw new Error("Could not issue the bundled Hyperbot application credential");
    binding = { appId: app.id, userId: user.id, botId: bot.id, token: credential.token,
      gatewayToken: randomBytes(32).toString("hex") };
  } finally {
    store.close();
  }
  const temporary = `${bindingFile}.${randomUUID()}`;
  try {
    await writeFile(temporary, JSON.stringify(binding), { flag: "wx", mode: 0o600 });
    await rename(temporary, bindingFile);
  } finally {
    await rm(temporary, { force: true });
  }
  return binding;
}

// Stdout is a private pipe opened by the stack supervisor.
const { botId, token, gatewayToken } = await getIdentity();
process.stdout.write(JSON.stringify({ botId, token, gatewayToken, bindingFile, database }));
