// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { mkdtemp, readFile, access, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { singlePageReader } from "./single-page-reader.mjs";
import { noteRelayFailure, searchFeedback } from "./search-feedback.mjs";
import { formatNativeSkillOmissionWarning, nativeSkillReadLimits, stageNativeSkills } from "./stage-native-skills.mjs";
import { skillSwitchSource } from "./skill-switch-state.mjs";
import { managedSkillSource } from "./managed-skills.mjs";

function setting(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`The ScienceDiscovery Hyperbot profile requires ${name}`);
  return value;
}

async function resolveHyperbotPackage(requireHyperbot, home, name) {
  try {
    return requireHyperbot.resolve(name);
  } catch (error) {
    // CI E2E links packages/ beside server/; packaged deploys may vendor dist under packages/.
    const short = name.replace(/^@hyperbot\//, "");
    for (const candidate of [
      resolve(home, "packages", short, "dist/index.js"),
      resolve(home, "server/node_modules/@hyperbot", short, "dist/index.js"),
    ]) {
      try {
        await access(candidate, constants.R_OK);
        return candidate;
      } catch { /* try next */ }
    }
    throw new Error(`Could not resolve ${name} from HYPERBOT_HOME (needed for native Skills)`, { cause: error });
  }
}

const hyperbotHome = setting("HYPERBOT_HOME");
const requireHyperbot = createRequire(resolve(hyperbotHome, "server/package.json"));
const { trustedHostExecutionPlugin } = await import(pathToFileURL(requireHyperbot.resolve("@hyperbot/execution")).href);
const { toolServices } = await import(pathToFileURL(requireHyperbot.resolve("@hyperbot/core")).href);
const { deepSeekSearchPlugin, webSearchToolPlugin } = await import(pathToFileURL(requireHyperbot.resolve("@hyperbot/web-search")).href);
const skillsEntry = await resolveHyperbotPackage(requireHyperbot, hyperbotHome, "@hyperbot/skills");
const { nativeSkillsPlugin, skillReadCapabilities } = await import(pathToFileURL(skillsEntry).href);
const { appId, userId, botId } = JSON.parse(await readFile(setting("SCIENCE_HYPERBOT_BINDING_FILE"), "utf8"));
if (!appId || !userId || !botId) throw new Error("Invalid ScienceDiscovery Hyperbot binding");

const toolCatalogId = process.env.SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG?.trim();
const gatewayUrl = process.env.SCIENCE_HYPERBOT_MODEL_GATEWAY_URL?.trim();
const modelRoute = {
  id: setting("SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE"),
  version: setting("SCIENCE_HYPERBOT_MODEL_ROUTE_VERSION"),
  ...(gatewayUrl ? {
    mode: "execution",
    baseUrl: gatewayUrl,
    apiKey: setting("SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN"),
  } : {
    model: { id: setting("SCIENCE_AGENT_HYPERBOT_MODEL"), acceptsImages: true },
    baseUrl: setting("SCIENCE_HYPERBOT_MODEL_URL"),
    apiKey: setting("SCIENCE_HYPERBOT_MODEL_KEY"),
  }),
};
const environmentSearchKey = () => process.env.HYPERBOT_WEB_SEARCH_API_KEY?.trim() || process.env.DEEPSEEK_API_KEY?.trim();
const searchGatewayUrl = gatewayUrl ? new URL("/internal/hyperbot-search/v1/tools/search", gatewayUrl) : undefined;
const webSearch = deepSeekSearchPlugin({
  // The token authenticates the private relay. Saved DeepSeek/Jina keys stay in ScienceDiscovery.
  apiKey: () => searchGatewayUrl ? modelRoute.apiKey : environmentSearchKey(),
  baseURL: process.env.HYPERBOT_WEB_SEARCH_URL?.trim() || undefined,
  ...(searchGatewayUrl && { fetch: async (target, options) => {
    const environmentKey = environmentSearchKey();
    const relay = noteRelayFailure(await fetch(searchGatewayUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${modelRoute.apiKey}`, "content-type": "application/json" },
      redirect: "error",
      body: JSON.stringify({ ...JSON.parse(options.body), environmentKey: Boolean(environmentKey) }),
      signal: options.signal,
    }));
    if (environmentKey && (relay.status === 404 ||
        (relay.status === 409 && relay.headers.get("x-sd-search-route") === "environment"))) {
      await relay.body?.cancel();
      return fetch(target, { ...options, headers: { ...options.headers, authorization: `Bearer ${environmentKey}` } });
    }
    return relay;
  } }),
});

const configDir = dirname(fileURLToPath(import.meta.url));
const skillsRoot = await realpath(process.env.SCIENCE_AGENT_HYPERBOT_SKILLS_ROOT?.trim()
  || resolve(configDir, "../../skills"));
const cacheDir = await realpath(await mkdtemp(join(tmpdir(), "sd-hb-native-skills-")));
const dataDir = resolve(process.env.SCIENCE_DISCOVERY_DATA_DIR?.trim() || process.env.SCIENCE_AGENT_DATA_DIR?.trim()
  || resolve(configDir, "../../.sciencediscovery-data"));
// The product writes per-skill switches here; the skill source below reads it
// on every catalog lookup, so a toggle applies without restarting Hyperbot.
const skillsStatePath = process.env.SCIENCE_AGENT_HYPERBOT_SKILLS_STATE?.trim()
  || join(dataDir, "hyperbot", "skills-state.json");
// Managed packages the user created or imported into the skill catalog live
// beside the catalog index; they are staged on demand like bundled skills.
const managedSkillsRoot = process.env.SCIENCE_AGENT_HYPERBOT_MANAGED_SKILLS_ROOT?.trim()
  || join(dataDir, "skills");
const grants = [{ botId, userId, applicationId: appId }];
const readLimits = nativeSkillReadLimits(skillReadCapabilities);
const stagedSkills = await stageNativeSkills({
  skillsRoot, cacheDir, grants, readLimits,
  onOmitted: (report) => {
    const warning = formatNativeSkillOmissionWarning(report);
    if (warning) console.warn(warning);
  },
});
const managedSkills = managedSkillSource({ grants, cacheDir, managedSkillsRoot, readLimits });
// Service-principal runs carry applicationId on the tool scope; omitting it
// makes nativeSkillsPlugin treat every grant as non-matching.
const nativeSkills = nativeSkillsPlugin(skillSwitchSource(stagedSkills, skillsStatePath, managedSkills));

// Hyperbot's server default caps a native run at 32 tool iterations and then
// forces a tool-free final answer. The host execution API rejects unknown
// fields, so this server-side plugin is the only place a higher ceiling can
// be set. Unset keeps Hyperbot's own default and this module's import graph;
// a value raises the ceiling and keeps the graceful finalization that the
// default pairs with it (the platform only adds it when no ceiling is set).
const toolIterations = process.env.SCIENCE_AGENT_HYPERBOT_TOOL_ITERATIONS?.trim();
const iterationPlugins = [];
if (toolIterations) {
  const agentCoreEntry = await resolveHyperbotPackage(requireHyperbot, hyperbotHome, "@hyperbot/agent-core");
  const { nativeFinalizationPlugin, nativeToolIterationsPlugin } = await import(pathToFileURL(agentCoreEntry).href);
  if (toolIterations === "unlimited") iterationPlugins.push(nativeToolIterationsPlugin("unlimited"), nativeFinalizationPlugin);
  else if (/^[1-9]\d*$/.test(toolIterations) && Number.isSafeInteger(Number(toolIterations))) {
    iterationPlugins.push(nativeToolIterationsPlugin(Number(toolIterations)), nativeFinalizationPlugin);
  } else throw new Error("SCIENCE_AGENT_HYPERBOT_TOOL_ITERATIONS must be a positive integer or unlimited");
}

export default {
  apiVersion: 1,
  id: "sciencediscovery-host",
  version: "1",
  plugins: [trustedHostExecutionPlugin([{
    id: "sciencediscovery",
    version: "1",
    appId,
    userId,
    botId,
    modelRoutes: [modelRoute],
    ...(toolCatalogId && { submittedToolCatalogs: [{ id: toolCatalogId, version: process.env.SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG_VERSION?.trim() || "1" }] }),
  }]), webSearch,
    searchFeedback(singlePageReader(webSearchToolPlugin({ nativeReader: true }), toolServices.registered, toolServices.scoped), toolServices.registered),
    nativeSkills,
    ...iterationPlugins],
};
