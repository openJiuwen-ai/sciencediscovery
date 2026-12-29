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

import type { ProxyPolicy } from "./proxy.js";

/**
 * Search is one aggregated capability, not a provider the user picks.
 *
 * `web_search` tries the configured paid providers first, then the free
 * engines the user left enabled, and returns the first engine that answers.
 * The provider identifiers below therefore name *engines inside* that
 * aggregation, which is why paid Brave (keyed API) and free Brave (public
 * result page) are distinct entries.
 */
export type PaidSearchProvider = "tavily" | "exa" | "brave" | "deepseek";
export type FreeSearchEngine = "keenable" | "duckduckgo" | "bing" | "brave-html";
export type WebSearchProvider = PaidSearchProvider | FreeSearchEngine;
export type WebFetchProvider = "jina" | "tavily" | "exa" | "deepseek";
/** Search providers that only the JiuwenSwarm backend uses (its paid search: Bocha, Serper, Perplexity, and Jina). */
export type JiuwenSwarmSearchProvider = "bocha" | "serper" | "perplexity";
/** Every provider whose API key the settings store. */
export type WebKeyProvider = "jina" | "tavily" | "exa" | "brave" | "deepseek" | JiuwenSwarmSearchProvider;
export const WEB_KEY_PROVIDERS: readonly WebKeyProvider[] = ["jina", "tavily", "exa", "brave", "bocha", "serper", "perplexity", "deepseek"];
export const JIUWENSWARM_SEARCH_PROVIDERS: readonly JiuwenSwarmSearchProvider[] = ["bocha", "serper", "perplexity"];

/**
 * Which implementation answers Web search and fetch, and so which web settings take effect. On `jiuwenswarm` they
 * are JiuwenSwarm's own: it has the DuckDuckGo and Bing free engines and Bocha, Serper, Perplexity and Jina as paid
 * search, plus opt-in DeepSeek search/fetch via the shipped compatibility patch. Brave, Tavily, Exa and cache
 * settings remain native-only; the default Swarm fetch path is preserved unless DeepSeek is selected. A JiuwenSwarm
 * run that keeps the product Web tools reports `native` here.
 */
export type WebBackend = "native" | "jiuwenswarm";
/** The free engines JiuwenSwarm's own Web tools can use; Keenable and Brave are not part of its runtime. */
export const JIUWENSWARM_FREE_ENGINES: readonly FreeSearchEngine[] = ["duckduckgo", "bing"];

/** Fixed attempt order for the paid tier; a provider joins once it has a key. */
export const PAID_SEARCH_ORDER: readonly PaidSearchProvider[] = ["tavily", "exa", "brave", "deepseek"];
/** Fixed attempt order for the free tier; a disabled engine is never requested. */
export const FREE_SEARCH_ORDER: readonly FreeSearchEngine[] = ["keenable", "duckduckgo", "bing", "brave-html"];
/** Free engines searched concurrently: the first engine with usable rows wins. */
export const FREE_SEARCH_RACE: readonly FreeSearchEngine[] = ["keenable", "duckduckgo"];
/** Free engines tried in order after the race yields nothing. */
export const FREE_SEARCH_FALLBACK: readonly FreeSearchEngine[] = ["bing", "brave-html"];
/** Resolved wire mode sent to the gateway; configuration uses ProxyPolicy. */
export type WebProxyMode = "environment" | "custom" | "direct";

export interface WebProviderState {
  hasApiKey: boolean;
  provider: WebKeyProvider;
}

export interface WebSettings {
  /** Explicit opt-in for DeepSeek search and fetch on either backend. */
  deepseekEnabled: boolean;
  fetchCacheTtlSeconds: number;
  fetchProvider: WebFetchProvider;
  /** Per-engine switches for the free tier. A disabled engine is not requested. */
  freeSearchEngines: Record<FreeSearchEngine, boolean>;
  /** Paid providers allowed to join the aggregation, in attempt order. */
  paidSearchProviders: PaidSearchProvider[];
  proxyPolicy: ProxyPolicy;
  searchCacheTtlSeconds: number;
}

export const DEFAULT_WEB_SETTINGS: WebSettings = {
  deepseekEnabled: false,
  fetchCacheTtlSeconds: 24 * 60 * 60,
  fetchProvider: "jina",
  // Free engines default on so search works with no credential at all; the
  // paid tier only participates once the operator supplies a key.
  freeSearchEngines: { bing: true, "brave-html": true, duckduckgo: true, keenable: true },
  paidSearchProviders: [...PAID_SEARCH_ORDER],
  proxyPolicy: "inherit",
  searchCacheTtlSeconds: 60 * 60,
};

/**
 * Bring a persisted pre-aggregation settings record forward.
 *
 * Older installs stored a single `searchProvider` (plus `ddgsBackend` and an
 * optional `searchFallbackProvider`). Dropping those silently would change what
 * the install spends money on, so they are translated to the equivalent tier
 * selection instead — the attempt order itself is fixed by `PAID_SEARCH_ORDER`
 * and `FREE_SEARCH_ORDER`, so only the selection has to be carried over:
 *
 * - a paid `searchProvider` becomes the only enabled paid provider, so an
 *   install that deliberately paid for one vendor does not start calling the
 *   others just because their keys happen to be stored;
 * - the free engines are enabled only where the old route could reach the free
 *   tier — `searchProvider: "ddgs"` or `searchFallbackProvider: "ddgs"`. A paid
 *   route with no fallback stays paid-only;
 * - `ddgsBackend` has no successor: the aggregation tries every enabled engine,
 *   so there is nothing left to pick between.
 */
export function migrateLegacyWebSettings(stored: Record<string, unknown>): Record<string, unknown> {
  const hasLegacy = "searchProvider" in stored || "ddgsBackend" in stored
    || "searchFallbackProvider" in stored;
  if (!hasLegacy) return stored;

  const { ddgsBackend: _ddgsBackend, searchFallbackProvider, searchProvider, ...rest } = stored;
  const paid = typeof searchProvider === "string"
    && (PAID_SEARCH_ORDER as readonly string[]).includes(searchProvider)
    ? [searchProvider as PaidSearchProvider]
    : [];
  const freeReachable = searchProvider === "ddgs" || searchFallbackProvider === "ddgs";
  const free = Object.fromEntries(
    FREE_SEARCH_ORDER.map((engine) => [engine, freeReachable]),
  ) as Record<FreeSearchEngine, boolean>;
  return {
    ...rest,
    freeSearchEngines: rest.freeSearchEngines ?? free,
    paidSearchProviders: rest.paidSearchProviders ?? paid,
  };
}

export interface UpdateWebSettingsRequest extends Partial<WebSettings> {
  /** API keys are write-only. null removes the saved key. */
  providerApiKeys?: Partial<Record<WebKeyProvider, string | null>>;
}

export interface WebSettingsDetails extends WebSettings {
  providers: WebProviderState[];
  /** Which implementation runs agent turns: the executor, not the Web implementation. Omitted when no executor is configured. */
  backend?: "jiuwenswarm" | "hyperbot";
  /**
   * Which implementation answers Web search and fetch: `native` whenever the product Web tools are the ones that
   * run, including under JiuwenSwarm with `SCIENCE_AGENT_JIUWENSWARM_WEB_TOOLS=ours`. The Web settings page uses
   * this to choose its matrix; `backend` stays the executor signal for skills and language.
   */
  webBackend?: WebBackend | "hyperbot";
  hyperbotSearchGateway?: boolean;
}

export type WebOperation = "search" | "fetch";
export type WebAttemptStatus =
  | "succeeded"
  | "cache-hit"
  | "insufficient-balance"
  | "missing-credentials"
  | "provider-disabled"
  | "no-results"
  | "fetch-failed"
  | "unauthorized"
  | "rate-limited"
  | "timeout"
  | "server-error"
  | "transport-error"
  | "semantic-error";

export type WebErrorCode =
  | "INSUFFICIENT_BALANCE"
  | "MISSING_CREDENTIALS"
  | "PROVIDER_DISABLED"
  | "FETCH_FAILED"
  | "CANCELLED"
  | "GATEWAY_CONTRACT_ERROR"
  | "INVALID_INPUT"
  | "NO_RESULTS"
  | "PROVIDER_ERROR"
  | "RATE_LIMITED"
  | "TIMEOUT"
  | "UNAUTHORIZED"
  | "UPSTREAM_UNAVAILABLE";

export interface WebError {
  code: WebErrorCode;
  message: string;
  retryable: boolean;
  upstreamCode?: string;
}

export interface WebInvocationAttempt {
  durationMs: number;
  endpoint?: string;
  errorCode?: string;
  errorMessage?: string;
  provider: WebSearchProvider | WebFetchProvider;
  proxyMode?: WebProxyMode;
  proxyUsed?: boolean;
  status: WebAttemptStatus;
  /** Which half of the aggregation this attempt came from. */
  tier?: "free" | "paid";
}

export interface WebInvocation {
  attempts: WebInvocationAttempt[];
  cacheHit: boolean;
  casObjectId?: string;
  createdAt: string;
  error?: WebError;
  forceRefresh: boolean;
  id: string;
  operation: WebOperation;
  projectId: string;
  request: { query: string } | { url: string };
  sessionId: string;
  status: "failed" | "succeeded";
  toolCallId: string;
  turnId: string;
}

export interface WebUsageSummary {
  cacheHits: number;
  failures: number;
  fallbacks: number;
  fetches: number;
  searches: number;
}
