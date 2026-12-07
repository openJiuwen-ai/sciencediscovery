// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { singlePageReader } from "./single-page-reader.mjs";

function setting(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`The ScienceDiscovery Hyperbot profile requires ${name}`);
  return value;
}

const requireHyperbot = createRequire(resolve(setting("HYPERBOT_HOME"), "server/package.json"));
const { trustedHostExecutionPlugin } = await import(pathToFileURL(requireHyperbot.resolve("@hyperbot/execution")).href);
const { toolServices } = await import(pathToFileURL(requireHyperbot.resolve("@hyperbot/core")).href);
const { deepSeekSearchPlugin, webSearchToolPlugin } = await import(pathToFileURL(requireHyperbot.resolve("@hyperbot/web-search")).href);
const { appId, userId, botId } = JSON.parse(await readFile(setting("SCIENCE_HYPERBOT_BINDING_FILE"), "utf8"));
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
    model: { id: setting("SCIENCE_AGENT_HYPERBOT_MODEL"), acceptsImages: false },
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
    const relay = await fetch(searchGatewayUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${modelRoute.apiKey}`, "content-type": "application/json" },
      redirect: "error",
      body: JSON.stringify({ ...JSON.parse(options.body), environmentKey: Boolean(environmentKey) }),
      signal: options.signal,
    });
    if (environmentKey && (relay.status === 404 ||
        (relay.status === 409 && relay.headers.get("x-sd-search-route") === "environment"))) {
      await relay.body?.cancel();
      return fetch(target, { ...options, headers: { ...options.headers, authorization: `Bearer ${environmentKey}` } });
    }
    return relay;
  } }),
});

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
  }]), webSearch, singlePageReader(webSearchToolPlugin({ nativeReader: true }), toolServices.registered, toolServices.scoped)],
};
