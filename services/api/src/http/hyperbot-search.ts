// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import type { IncomingMessage, ServerResponse } from "node:http";
import { searchJina, searchWebProviderRows } from "@sciencediscovery/data-source";
import type { FreeSearchEngine } from "@sciencediscovery/schema";
import type { SessionStore } from "../store.js";
import { isAuthorized } from "./auth.js";
import { readJson } from "./body.js";
import { sendError, sendJson } from "./response.js";

type SearchSettings = Pick<SessionStore, "getWebSettings" | "getWebProviderApiKey" | "resolveProxy">;
type PaidProvider = "deepseek" | "jina";
type SearchProvider = PaidProvider | Extract<FreeSearchEngine, "duckduckgo" | "bing">;

/** Prefer a saved Jina key; otherwise use the deployment `JINA_API_KEY` when present. */
function jinaApiKey(store: SearchSettings): string | undefined {
  return store.getWebProviderApiKey("jina") || process.env.JINA_API_KEY?.trim() || undefined;
}

/**
 * Hyperbot paid search order: saved DeepSeek → saved Jina → env `JINA_API_KEY`.
 * DeepSeek's process env key stays behind the 409 `use_environment_key` relay.
 */
function paidProviders(store: SearchSettings): Array<{ apiKey: string; provider: PaidProvider }> {
  const providers: Array<{ apiKey: string; provider: PaidProvider }> = [];
  const deepseek = store.getWebProviderApiKey("deepseek");
  if (deepseek) providers.push({ apiKey: deepseek, provider: "deepseek" });
  const jina = jinaApiKey(store);
  if (jina) providers.push({ apiKey: jina, provider: "jina" });
  return providers;
}

async function searchProvider(
  provider: SearchProvider,
  query: string,
  options: Parameters<typeof searchWebProviderRows>[2],
): Promise<Awaited<ReturnType<typeof searchWebProviderRows>>> {
  if (provider === "jina") return searchJina(query, options);
  return searchWebProviderRows(provider, query, options);
}

export async function handleHyperbotSearchGateway(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  token: string,
  store: SearchSettings,
  search: typeof searchProvider = searchProvider,
): Promise<boolean> {
  if (url.pathname !== "/internal/hyperbot-search/v1/tools/search" || request.method !== "POST") return false;
  if (!isAuthorized(request, token)) {
    sendError(response, 401, "Unauthorized");
    return true;
  }
  const { query, count, environmentKey } = await readJson<Record<string, unknown>>(request);
  if (typeof query !== "string" || !query.trim() || query.length > 2000 ||
      typeof count !== "number" || !Number.isSafeInteger(count) || count < 1 || count > 20) {
    sendError(response, 400, "Invalid search request");
    return true;
  }

  const paid = paidProviders(store);
  if (!paid.length && environmentKey === true) {
    sendJson(response, 409, { status: "use_environment_key" }, { "x-sd-search-route": "environment" });
    return true;
  }
  const settings = store.getWebSettings();
  const providers: Array<{ apiKey?: string; provider: SearchProvider }> = paid.length
    ? paid
    : (["duckduckgo", "bing"] as const)
      .filter(provider => settings.freeSearchEngines[provider])
      .map(provider => ({ provider }));
  if (!providers.length) {
    sendError(response, 503, "Configure a DeepSeek or Jina search key or enable a free search engine");
    return true;
  }

  const controller = new AbortController();
  const cancel = () => controller.abort();
  response.once("close", cancel);
  try {
    let answered = false;
    const proxy = store.resolveProxy(settings.proxyPolicy);
    for (const entry of providers) {
      try {
        const rows = await search(entry.provider, query, {
          ...(entry.apiKey && { apiKey: entry.apiKey }), maxResults: count, proxy, signal: controller.signal, timeoutMs: 20_000,
        });
        if (controller.signal.aborted) return true;
        answered = true;
        if (!rows.length) continue;
        sendJson(response, 200, { results: rows.slice(0, count).map(row => ({
          title: row.title.slice(0, 500), url: row.url.slice(0, 2048), snippet: row.content.slice(0, 1800), date: "",
        })) });
        return true;
      } catch {
        if (controller.signal.aborted) return true;
      }
    }
    if (answered) sendJson(response, 200, { results: [] });
    else if (paid.length && environmentKey === true) {
      // Paid providers (including env Jina) all failed; hand DeepSeek's process key to Hyperbot.
      sendJson(response, 409, { status: "use_environment_key" }, { "x-sd-search-route": "environment" });
    } else sendError(response, 502, "Search provider unavailable");
    return true;
  } finally {
    response.off("close", cancel);
  }
}
