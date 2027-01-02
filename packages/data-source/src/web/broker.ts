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

import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  FREE_SEARCH_FALLBACK,
  FREE_SEARCH_ORDER,
  FREE_SEARCH_RACE,
  PAID_SEARCH_ORDER,
  toolGraphType,
} from "@sciencediscovery/schema";
import type {
  FreeSearchEngine,
  WebAttemptStatus,
  WebError,
  WebFetchProvider,
  WebInvocation,
  WebInvocationAttempt,
  ProxyPolicy,
  ResolvedProxy,
  WebProxyMode,
  WebSearchProvider,
  WebSettingsDetails,
  WebUsageSummary,
} from "@sciencediscovery/schema";
import { CasStore } from "@sciencediscovery/cas";

import type { MemoryGraphSink } from "@sciencediscovery/memory";
import type { AgentPermissionRuntime } from "@sciencediscovery/governance";
import { proxyEnvOverlay, type ProxyEnvironment } from "../proxy/index.js";
import { WebCache, webCacheKey } from "./cache.js";
import { blockedWebContentReason } from "./content-quality.js";
import { NativeWebProviderClient, WebProviderError, isPaidSearchProvider } from "./native/index.js";

/** Secrets and settings boundary consumed by governed web providers. */
export interface WebBrokerStore {
  getWebProviderApiKey(provider: "brave" | "exa" | "jina" | "tavily" | "deepseek"): string | undefined;
  getWebSettings(): WebSettingsDetails;
  resolveProxy(policy?: ProxyPolicy): ResolvedProxy;
}

/** A web result another runtime produced (JiuwenSwarm's own search and fetch), to record like one of ours. */
export type ExternalWebResult =
  | { kind: "search"; toolName: string; rows: Array<{ url: string; title?: string; snippet?: string }> }
  | { kind: "fetch"; toolName: string; url: string; content: string };

export interface WebCallContext {
  forceRefresh: boolean;
  projectId: string;
  sessionId: string;
  toolCallId: string;
  turnId: string;
}

const TRANSIENT = new Set(["rate-limited", "timeout", "server-error", "transport-error"]);

/** Each free engine's own deadline; the tool-call budget still bounds the whole search. */
const FREE_ENGINE_TIMEOUT_MS = 10_000;
/** Stop asking Keenable for this long after it reports the per-IP allowance exhausted. */
const KEENABLE_COOLDOWN_MS = 5 * 60 * 1_000;
const ERROR_CODES: Partial<Record<WebAttemptStatus, WebError["code"]>> = {
  "insufficient-balance": "INSUFFICIENT_BALANCE",
  "missing-credentials": "MISSING_CREDENTIALS",
  "provider-disabled": "PROVIDER_DISABLED",
  "fetch-failed": "FETCH_FAILED",
  "no-results": "NO_RESULTS",
  "rate-limited": "RATE_LIMITED",
  timeout: "TIMEOUT",
  unauthorized: "UNAUTHORIZED",
  "server-error": "UPSTREAM_UNAVAILABLE",
  "transport-error": "UPSTREAM_UNAVAILABLE",
};

export class WebInvocationError extends Error {
  constructor(
    message: string,
    readonly invocation: WebInvocation,
  ) {
    super(message);
    this.name = "WebInvocationError";
  }
}

function status(value: string | undefined): WebAttemptStatus {
  const allowed = new Set<WebAttemptStatus>([
    "insufficient-balance", "missing-credentials", "provider-disabled", "fetch-failed", "no-results",
    "unauthorized", "rate-limited", "timeout", "server-error", "transport-error", "semantic-error",
  ]);
  return allowed.has(value as WebAttemptStatus) ? value as WebAttemptStatus : "semantic-error";
}

/**
 * Whether an attempt's message already tells the caller what to do next.
 * The URL guard and other contract checks now carry their own explanation
 * and route; appending the generic retry advice to those would bury it and
 * contradict a message that says retrying the same call will keep failing (#2406).
 */
function hasActionableGuidance(message: string): boolean {
  return /resolved to .+\(blocked by rule:|is a loopback host name|use run_shell \+ curl/u.test(message);
}

function invocationError(attempt: WebInvocationAttempt): WebError {
  const message = attempt.errorMessage || `Web provider failed: ${attempt.status}`;
  const noResults = attempt.status === "semantic-error" && /no (?:search )?results? found/i.test(message);
  const code: WebError["code"] = attempt.errorCode === "gateway-contract-error"
    ? "GATEWAY_CONTRACT_ERROR"
    : attempt.errorCode === "invalid-input"
      ? "INVALID_INPUT"
      : attempt.errorCode === "cancelled"
        ? "CANCELLED"
        : noResults
          ? "NO_RESULTS"
          : ERROR_CODES[attempt.status] ?? "PROVIDER_ERROR";
  const hint = code === "NO_RESULTS"
    ? " Try a more specific query or different search terms."
    : code === "RATE_LIMITED"
      ? " Retry after the provider cooldown."
      : code === "UNAUTHORIZED"
        ? " Ask the user to configure a valid API key in global Web settings."
        : code === "INVALID_INPUT"
          ? (hasActionableGuidance(message) ? "" : " Correct the tool arguments and retry.")
          : "";
  return {
    code,
    message: `${message}${hint}`.slice(0, 1_000),
    retryable: TRANSIENT.has(attempt.status),
    ...(attempt.errorCode ? { upstreamCode: attempt.errorCode } : {}),
  };
}

export class WebBroker {
  private readonly cache: WebCache;
  private readonly cas: CasStore;
  /** CAS data pool for fetched page bodies — same pool as the provenance
   *  recorder's ``dataCas`` and the MCP broker's; the WebPage node stores
   *  only the hash. */
  private readonly dataCas: CasStore;
  private readonly database: DatabaseSync;
  private readonly memoryGraphSink: Pick<MemoryGraphSink, "observeToolCall"> | undefined;
  private readonly proxyEnvironment: ProxyEnvironment;
  /** Keenable is skipped until this time after a rate-limited answer. */
  private keenableCooldownUntil = 0;

  constructor(
    dataDir: string,
    private readonly store: WebBrokerStore,
    private readonly providers: NativeWebProviderClient,
    options: {
      /** Optional memory-graph sink: emits one ``observeToolCall`` per
       *  successful web_search, so the WebPage products land on the graph.
       *  Tests/legacy callers omit it; a missing sink leaves the search itself
       *  unaffected (the sink no-ops, see ``mirrorSearchToGraph``). The shape
       *  is the minimal subset of ``MemoryGraphSink`` used here. */
      memoryGraphSink?: Pick<MemoryGraphSink, "observeToolCall">;
      proxyEnvironment?: ProxyEnvironment;
    } = {},
  ) {
    const { memoryGraphSink, proxyEnvironment = process.env } = options;
    this.proxyEnvironment = proxyEnvironment;
    this.memoryGraphSink = memoryGraphSink;
    this.cache = new WebCache(dataDir);
    this.cas = new CasStore(dataDir);
    this.dataCas = new CasStore(dataDir, "data");
    const path = resolve(dataDir, "web-audit.sqlite");
    mkdirSync(dirname(path), { recursive: true });
    this.database = new DatabaseSync(path);
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS web_invocations (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        record_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS web_invocations_session_created
        ON web_invocations(session_id, created_at DESC)
    `);
  }

  close(): void {
    this.cache.close();
    this.database.close();
  }

  private save(invocation: WebInvocation): void {
    this.database.prepare(
      "INSERT INTO web_invocations (id, session_id, created_at, record_json) VALUES (?, ?, ?, ?)",
    ).run(invocation.id, invocation.sessionId, invocation.createdAt, JSON.stringify(invocation));
  }

  /** Fire-and-forget: mirror one successful web search to the memory graph.
   *
   *  Parses the provider JSON document — shape ``{ query, total_results,
   *  results: Array<{ title?, url?, content? }> }`` (see
   *  ``packages/data-source/src/web/native/index.ts:127``) — into web_page
   *  products keyed by URL. ``URL`` is the dedup key for WebPage, so two rows
   *  with the same URL produce one product.
   *
   *  Gated by the registry (``toolGraphType("web_search")``) so renaming the
   *  tool only edits the registry. The gate only asks "is this tool in the
   *  graph at all" (``undefined`` → no-op, defensive: the registry is
   *  currently the single source of truth, but if web_search ever gets dropped
   *  the search keeps working without graph entries) — the product shape is
   *  this function's own business, not the registry's, because a web search
   *  always yields WebPage nodes.
   *
   *  Never throws — the search itself has already succeeded, and a graph
   *  failure must not surface as an error on the run. JSON.parse failures /
   *  non-array results are logged and silently dropped.
   */
  private mirrorSearchToGraph(invocation: WebInvocation, context: WebCallContext, content: string): void {
    if (!this.memoryGraphSink) return;
    try {
      const graphType = toolGraphType("web_search");
      if (graphType === undefined) return;
      const products = this.parseSearchDocument(content).map((row) => ({
        productType: "web_page" as const,
        url: row.url,
        ...(row.title ? { title: row.title } : {}),
        ...(row.snippet ? { snippet: row.snippet } : {}),
      }));
      if (!products.length) return;
      this.memoryGraphSink.observeToolCall({
        taskId: `subtask:web:${invocation.id}`,
        sessionId: context.sessionId,
        turnId: context.turnId,
        toolName: "web_search",
        toolType: graphType,
        resultCount: products.length,
        products,
      });
    } catch (error) {
      // Never throw into the search path. Swallow + log via the sink's own
      // mgLog (the sink also catches its own errors).
      console.warn("mirrorSearchToGraph failed: %s", error instanceof Error ? error.message : String(error));
    }
  }

  /** Fire-and-forget: mirror one successful web_fetch to the memory graph.
   *
   *  Pulls the fetcher's full-text content (HTML/text) into the CAS data pool
   *  (same pool as the MCP broker's page bodies), then mirrors one WebPage
   *  product keyed by the URL with ``contentHash`` — the sidecar's ON MATCH
   *  COALESCE upgrades a previously snippet-only node (search hit) without
   *  ever dropping an existing hash. The body itself never lands on the node
   *  (graph = directory, CAS = warehouse), mirroring SourceFile.content_hash.
   *
   *  Gated by the registry (``toolGraphType("web_fetch")``); ``undefined`` →
   *  no-op (defensive, same contract as ``mirrorSearchToGraph`` — the gate
   *  again only says whether the tool is in the graph, the product is built
   *  here). Never
   *  throws — the fetch itself has already succeeded, and a graph/CAS failure
   *  must not surface as an error on the run. A CAS write failure downgrades
   *  to a hash-less product (snippet-only state) rather than aborting the
   *  mirror.
   */
  private async mirrorFetchToGraph(
    url: string,
    content: string,
    invocation: WebInvocation,
    context: WebCallContext,
  ): Promise<void> {
    if (!this.memoryGraphSink || blockedWebContentReason(content)) return;
    try {
      const graphType = toolGraphType("web_fetch");
      if (graphType === undefined) return;
      let contentHash: string | undefined;
      if (content.length > 0) {
        try {
          contentHash = (await this.dataCas.put(content)).hash;
        } catch (error) {
          // Degrade to a hash-less product instead of losing the whole mirror.
          console.warn("mirrorFetchToGraph: dataCas.put failed: %s",
            error instanceof Error ? error.message : String(error));
        }
      }
      this.memoryGraphSink.observeToolCall({
        taskId: `subtask:web-fetch:${invocation.id}`,
        sessionId: context.sessionId,
        turnId: context.turnId,
        toolName: "web_fetch",
        toolType: graphType,
        resultCount: 1,
        products: [{
          productType: "web_page",
          url,
          ...(contentHash ? { contentHash } : {}),
        }],
      });
    } catch (error) {
      // Never throw into the fetch path. Swallow + log via the sink's own
      // mgLog (the sink also catches its own errors).
      console.warn("mirrorFetchToGraph failed: %s", error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * Record a web search or page fetch that ran elsewhere (JiuwenSwarm's own tools) in the memory graph, as
   * ``mirrorSearchToGraph`` / ``mirrorFetchToGraph`` do for ours: search hits become WebPage nodes keyed by URL,
   * a fetched page's body goes to the CAS data pool and its hash onto the node. Gated by the same registry
   * entries. Never throws.
   */
  async recordExternalResult(result: ExternalWebResult, context: WebCallContext): Promise<void> {
    if (!this.memoryGraphSink) return;
    if (result.kind === "fetch" && blockedWebContentReason(result.content)) return;
    try {
      if (result.kind === "search") {
        const graphType = toolGraphType("web_search");
        const seen = new Set<string>();
        const products = result.rows.filter((row) => row.url && !seen.has(row.url) && seen.add(row.url)).map((row) => ({
          productType: "web_page" as const,
          url: row.url,
          ...(row.title ? { title: row.title } : {}),
          ...(row.snippet ? { snippet: row.snippet } : {}),
        }));
        if (graphType === undefined || !products.length) return;
        this.memoryGraphSink.observeToolCall({
          taskId: `subtask:web:${context.toolCallId}`, sessionId: context.sessionId, turnId: context.turnId,
          toolName: result.toolName, toolType: graphType, resultCount: products.length, products,
        });
        return;
      }
      const graphType = toolGraphType("web_fetch");
      if (graphType === undefined || !result.url) return;
      let contentHash: string | undefined;
      if (result.content.length > 0) {
        try {
          contentHash = (await this.dataCas.put(result.content)).hash;
        } catch (error) {
          console.warn("recordExternalResult: dataCas.put failed: %s", error instanceof Error ? error.message : String(error));
        }
      }
      this.memoryGraphSink.observeToolCall({
        taskId: `subtask:web-fetch:${context.toolCallId}`, sessionId: context.sessionId, turnId: context.turnId,
        toolName: result.toolName, toolType: graphType, resultCount: 1,
        products: [{ productType: "web_page", url: result.url, ...(contentHash ? { contentHash } : {}) }],
      });
    } catch (error) {
      console.warn("recordExternalResult failed: %s", error instanceof Error ? error.message : String(error));
    }
  }

  /** Parse one provider JSON document into ``{ url, title?, snippet? }`` rows.
   *  Filters rows missing a URL (the dedup key) and tolerates any malformed
   *  input (returns an empty array). */
  private parseSearchDocument(content: string): Array<{ url: string; title?: string; snippet?: string }> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      return [];
    }
    const rows = (parsed as { results?: unknown } | null)?.results;
    if (!Array.isArray(rows)) return [];
    const out: Array<{ url: string; title?: string; snippet?: string }> = [];
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const obj = row as { url?: unknown; title?: unknown; content?: unknown };
      if (typeof obj.url !== "string" || !obj.url) continue;
      out.push({
        url: obj.url,
        ...(typeof obj.title === "string" ? { title: obj.title } : {}),
        ...(typeof obj.content === "string" ? { snippet: obj.content } : {}),
      });
    }
    return out;
  }

  usage(): WebUsageSummary {
    const rows = this.database.prepare("SELECT record_json FROM web_invocations").all() as Array<{ record_json: string }>;
    const invocations = rows.flatMap((row) => {
      try {
        return [JSON.parse(row.record_json) as WebInvocation];
      } catch {
        return [];
      }
    });
    return {
      cacheHits: invocations.filter((item) => item.cacheHit).length,
      failures: invocations.filter((item) => item.status === "failed").length,
      fallbacks: invocations.filter((item) => item.attempts.length > 1).length,
      fetches: invocations.filter((item) => item.operation === "fetch").length,
      searches: invocations.filter((item) => item.operation === "search").length,
    };
  }

  listInvocations(sessionId: string, turnId?: string): WebInvocation[] {
    const rows = this.database.prepare(
      "SELECT record_json FROM web_invocations WHERE session_id = ? ORDER BY created_at",
    ).all(sessionId) as Array<{ record_json: string }>;
    return rows.flatMap((row) => {
      try {
        const invocation = JSON.parse(row.record_json) as WebInvocation;
        return !turnId || invocation.turnId === turnId ? [invocation] : [];
      } catch {
        return [];
      }
    });
  }

  private async invokeProvider(
    operation: "search" | "fetch",
    provider: WebFetchProvider | WebSearchProvider,
    request: string,
    settings: WebSettingsDetails,
    signal?: AbortSignal,
    timeoutMs?: number,
  ) {
    const tier: "free" | "paid" = operation === "search" && !isPaidSearchProvider(provider)
      ? "free"
      : "paid";
    const started = Date.now();
    let proxyUsed = false;
    // Resolved lazily below; failures surface as a diagnosable failed attempt.
    let proxyMode: WebProxyMode = "direct";
    try {
      // Resolve the stored policy through the global registry once; the
      // provider layer consumes the resolved result directly.
      const resolved = this.store.resolveProxy(settings.proxyPolicy);
      proxyMode = resolved.mode === "url" ? "custom" : resolved.mode === "environment" ? "environment" : "direct";
      const proxyUrl = resolved.mode === "url" ? resolved.url : undefined;
      const proxyEnvironment = resolved.mode === "environment"
        ? proxyEnvOverlay(resolved, this.proxyEnvironment)
        : undefined;
      const apiKey = provider === "brave" || provider === "exa" || provider === "jina" || provider === "tavily" || provider === "deepseek"
        ? this.store.getWebProviderApiKey(provider)
        : undefined;
      if (provider === "deepseek" && !settings.deepseekEnabled) {
        throw new WebProviderError("DeepSeek is disabled in Web settings.", "provider-disabled", false);
      }
      if ((provider === "brave" || provider === "exa" || provider === "tavily" || provider === "deepseek") && !apiKey?.trim()) {
        return {
          attempts: [{
            durationMs: Date.now() - started,
            errorCode: provider === "deepseek" ? "missing-credentials" : "unauthorized",
            errorMessage: `${provider} does not have a configured API key`,
            provider,
            proxyMode,
            proxyUsed: false,
            status: provider === "deepseek" ? "missing-credentials" as const : "unauthorized" as const,
            tier,
          }],
          content: "",
        };
      }
      proxyUsed = resolved.mode === "url"
        ? true
        : resolved.mode === "environment" && ["HTTPS_PROXY", "ALL_PROXY"]
          .some((name) => Boolean(proxyEnvironment?.[name]));
      const response = await this.providers.invoke({
        ...(apiKey ? { apiKey } : {}),
        operation,
        provider,
        // The provider layer consumes the resolved policy directly; NO_PROXY and
        // protocol selection stay with the shared resolver instead of being
        // re-derived from a flattened wire snapshot.
        ...(resolved.mode === "direct" ? {} : { proxy: resolved }),
        request,
        signal,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      });
      const common = { provider, proxyMode, proxyUsed, tier } as const;
      return {
        attempts: response.attempts?.map((attempt) => ({
          ...common,
          durationMs: attempt.durationMs,
          ...(attempt.endpoint ? { endpoint: attempt.endpoint } : {}),
          ...(attempt.errorCode ? { errorCode: attempt.errorCode } : {}),
          ...(attempt.errorMessage ? { errorMessage: attempt.errorMessage } : {}),
          status: attempt.isError ? status(attempt.errorCode) : "succeeded",
        } satisfies WebInvocationAttempt)) ?? [{
          ...common,
          durationMs: response.durationMs,
          ...(response.errorCode ? { errorCode: response.errorCode } : {}),
          ...(response.errorMessage ? { errorMessage: response.errorMessage } : {}),
          status: response.isError ? status(response.errorCode) : "succeeded",
        } satisfies WebInvocationAttempt],
        content: response.content,
      };
    } catch (error) {
      const providerError = error instanceof WebProviderError ? error : undefined;
      return {
        attempts: [{
          durationMs: Date.now() - started,
          ...(signal?.aborted
            ? { errorCode: "cancelled" }
            : providerError
              ? { errorCode: providerError.code }
              : {}),
          errorMessage: error instanceof Error ? error.message.slice(0, 1_000) : String(error).slice(0, 1_000),
          provider,
          proxyMode,
          proxyUsed,
          tier,
          status: signal?.aborted
            ? "semantic-error"
            : providerError
              ? status(providerError.code)
              : "transport-error",
        } satisfies WebInvocationAttempt],
        content: "",
      };
    }
  }

  async search(
    query: string,
    context: WebCallContext,
    permission: AgentPermissionRuntime,
    signal?: AbortSignal,
  ): Promise<unknown> {
    await permission.requirePrivilege({
      action: "connector",
      executionId: context.turnId,
      resource: "web:search",
      signal,
      summary: `Search the public web for “${query.slice(0, 120)}”`,
      description: { kind: "web", operation: "search", query: query.slice(0, 120) },
      toolCallId: context.toolCallId,
    });
    const settings = this.store.getWebSettings();
    const invocation: WebInvocation = {
      attempts: [],
      cacheHit: false,
      createdAt: new Date().toISOString(),
      forceRefresh: context.forceRefresh,
      id: randomUUID(),
      operation: "search",
      projectId: context.projectId,
      request: { query },
      sessionId: context.sessionId,
      status: "failed",
      toolCallId: context.toolCallId,
      turnId: context.turnId,
    };
    // The aggregation order: paid providers that actually have a key, then the
    // free engines the operator left switched on. A disabled engine is never
    // requested, and a paid provider without a key never becomes an attempt.
    const candidates = this.searchCandidates(settings);
    if (!candidates.length) {
      invocation.error = {
        code: settings.deepseekEnabled && settings.paidSearchProviders.includes("deepseek")
          && !this.store.getWebProviderApiKey("deepseek")?.trim() ? "MISSING_CREDENTIALS" : "INVALID_INPUT",
        message: "No search engine is available. Configure an API key or enable a free engine in Web settings.",
        retryable: false,
      };
      this.save(invocation);
      throw new WebInvocationError(invocation.error.message, invocation);
    }

    if (!context.forceRefresh) {
      // Each engine caches under its own route, so a cached answer from any
      // candidate is still a valid answer for this query.
      for (const engine of candidates) {
        const cached = this.cache.get(webCacheKey("search", engine, query));
        if (!cached) continue;
        invocation.cacheHit = true;
        invocation.casObjectId = cached.snapshot.hash;
        invocation.status = "succeeded";
        invocation.attempts.push({
          durationMs: 0,
          provider: engine,
          proxyUsed: false,
          status: "cache-hit",
          tier: isPaidSearchProvider(engine) ? "paid" : "free",
        });
        this.save(invocation);
        // Cache hits still produce WebPages the LLM will cite — mirror to
        // the graph (fire-and-forget) so a re-run doesn't blank out the
        // nodes downstream declare_* calls rely on. web_search is the only
        // workspace tool mirrored here (run_shell / run_npu_job go through
        // the recorder path, not the broker).
        this.mirrorSearchToGraph(invocation, context, cached.content);
        return { content: cached.content, invocation };
      }
    }

    let success: { content: string; engine: WebSearchProvider } | undefined;
    // Paid providers are tried in order; the free tier then races its engines and falls back.
    for (const engine of candidates.filter((candidate) => isPaidSearchProvider(candidate))) {
      const result = await this.invokeProvider("search", engine, query, settings, signal);
      invocation.attempts.push(...result.attempts);
      if (result.attempts.at(-1)?.status === "succeeded") {
        success = { content: result.content, engine };
        break;
      }
      // A cancelled run must not keep walking the remaining engines.
      if (signal?.aborted) break;
    }
    if (!success && !signal?.aborted) {
      success = await this.searchFree(candidates.filter((candidate) => !isPaidSearchProvider(candidate)), query, settings, invocation, signal);
    }

    if (!success) {
      invocation.error = invocationError(invocation.attempts.at(-1)!);
      this.save(invocation);
      throw new WebInvocationError(invocation.error.message, invocation);
    }
    const snapshot = await this.cas.put(success.content);
    invocation.casObjectId = snapshot.hash;
    invocation.status = "succeeded";
    this.cache.put(
      webCacheKey("search", success.engine, query),
      success.content,
      snapshot,
      settings.searchCacheTtlSeconds,
    );
    this.save(invocation);
    this.mirrorSearchToGraph(invocation, context, success.content);
    return { content: success.content, invocation };
  }

  /** Paid providers holding a key, then enabled free engines, in fixed order. */
  private searchCandidates(settings: WebSettingsDetails): WebSearchProvider[] {
    const paid = PAID_SEARCH_ORDER
      .filter((provider) => settings.paidSearchProviders.includes(provider))
      .filter((provider) => provider !== "deepseek" || settings.deepseekEnabled === true)
      .filter((provider) => Boolean(this.store.getWebProviderApiKey(provider)));
    const now = Date.now();
    const free = FREE_SEARCH_ORDER
      .filter((engine) => settings.freeSearchEngines[engine])
      // Keenable's public endpoint limits per egress address; after a 429 it is skipped for a while.
      .filter((engine) => engine !== "keenable" || now >= this.keenableCooldownUntil);
    return [...paid, ...free];
  }

  /**
   * The free tier: the race engines run concurrently and the first usable answer wins; the fallback engines are
   * tried in order only when the race yields nothing. Each engine has its own deadline, so a hung engine cannot
   * hold the call for the provider default.
   */
  private async searchFree(
    engines: FreeSearchEngine[],
    query: string,
    settings: WebSettingsDetails,
    invocation: WebInvocation,
    signal?: AbortSignal,
  ): Promise<{ content: string; engine: WebSearchProvider } | undefined> {
    const raced = engines.filter((engine) => FREE_SEARCH_RACE.includes(engine));
    if (raced.length) {
      const controller = new AbortController();
      const abort = () => controller.abort();
      signal?.addEventListener("abort", abort, { once: true });
      let winner: { content: string; engine: WebSearchProvider } | undefined;
      const pending = new Map(raced.map((engine) => [engine,
        this.invokeProvider("search", engine, query, settings, controller.signal, FREE_ENGINE_TIMEOUT_MS)
          .then((result) => ({ engine, result }))]));
      try {
        while (pending.size && !winner) {
          const settled = await Promise.race(pending.values());
          pending.delete(settled.engine);
          invocation.attempts.push(...settled.result.attempts);
          if (settled.result.attempts.at(-1)?.status === "succeeded") {
            winner = { content: settled.result.content, engine: settled.engine };
          }
          if (signal?.aborted) break;
        }
        if (winner) controller.abort();
        // The other engine's request is cancelled now; wait for it so its attempt is audited too.
        for (const settled of await Promise.allSettled(pending.values())) {
          if (settled.status === "fulfilled") invocation.attempts.push(...settled.value.result.attempts);
        }
      } finally {
        signal?.removeEventListener("abort", abort);
      }
      this.noteKeenableCooldown(invocation);
      if (winner) return winner;
      if (signal?.aborted) return undefined;
    }
    for (const engine of engines.filter((engine) => FREE_SEARCH_FALLBACK.includes(engine))) {
      const result = await this.invokeProvider("search", engine, query, settings, signal, FREE_ENGINE_TIMEOUT_MS);
      invocation.attempts.push(...result.attempts);
      this.noteKeenableCooldown(invocation);
      if (result.attempts.at(-1)?.status === "succeeded") return { content: result.content, engine };
      if (signal?.aborted) break;
    }
    return undefined;
  }

  /** Skip Keenable after its per-IP allowance reports rate limiting. */
  private noteKeenableCooldown(invocation: WebInvocation): void {
    if (invocation.attempts.some((attempt) => attempt.provider === "keenable" && attempt.status === "rate-limited")) {
      this.keenableCooldownUntil = Date.now() + KEENABLE_COOLDOWN_MS;
    }
  }

  private assertFetchedContent(content: string, invocation: WebInvocation): void {
    const reason = blockedWebContentReason(content);
    if (!reason) return;
    invocation.status = "failed";
    invocation.error = { code: "FETCH_FAILED", retryable: false,
      upstreamCode: "WEB_CONTENT_BLOCKED", message: `Page content unavailable: ${reason}; an access/error page is not source text.` };
    this.save(invocation);
    throw new WebInvocationError(invocation.error.message, invocation);
  }

  async fetch(
    url: string,
    context: WebCallContext,
    permission: AgentPermissionRuntime,
    signal?: AbortSignal,
  ): Promise<unknown> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error("web_fetch requires a valid URL");
    }
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
      throw new Error("web_fetch requires a public http(s) URL without embedded credentials");
    }
    const hostname = parsed.hostname;
    await permission.requirePrivilege({
      action: "host",
      executionId: context.turnId,
      resource: hostname,
      signal,
      summary: `Fetch public web content from ${hostname}`,
      description: { hostname, kind: "web", operation: "fetch" },
      toolCallId: context.toolCallId,
    });
    const settings = this.store.getWebSettings();
    const invocation: WebInvocation = {
      attempts: [],
      cacheHit: false,
      createdAt: new Date().toISOString(),
      forceRefresh: context.forceRefresh,
      id: randomUUID(),
      operation: "fetch",
      projectId: context.projectId,
      request: { url },
      sessionId: context.sessionId,
      status: "failed",
      toolCallId: context.toolCallId,
      turnId: context.turnId,
    };
    if (settings.fetchProvider === "deepseek" && (!settings.deepseekEnabled || !this.store.getWebProviderApiKey("deepseek")?.trim())) {
      invocation.error = {
        code: settings.deepseekEnabled ? "MISSING_CREDENTIALS" : "PROVIDER_DISABLED",
        message: settings.deepseekEnabled ? "DeepSeek requires an API key in Web settings." : "DeepSeek is disabled in Web settings.",
        retryable: false,
      };
      this.save(invocation);
      throw new WebInvocationError(invocation.error.message, invocation);
    }
    const key = webCacheKey("fetch", settings.fetchProvider, url);
    if (!context.forceRefresh) {
      const cached = this.cache.get(key);
      if (cached) {
        invocation.cacheHit = true;
        this.assertFetchedContent(cached.content, invocation);
        invocation.casObjectId = cached.snapshot.hash;
        invocation.status = "succeeded";
        invocation.attempts.push({
          durationMs: 0,
          provider: settings.fetchProvider,
          proxyUsed: false,
          status: "cache-hit",
        });
        this.save(invocation);
        // Cache hits still mirror (same rationale as search): the WebPage and
        // its content_hash must exist in THIS session for a downstream
        // declare_evidence to resolve — the body re-put is content-addressed,
        // so it lands on the same CAS blob.
        void this.mirrorFetchToGraph(url, cached.content, invocation, context);
        return { content: cached.content, invocation };
      }
    }
    const result = await this.invokeProvider("fetch", settings.fetchProvider, url, settings, signal);
    invocation.attempts.push(...result.attempts);
    const terminalAttempt = result.attempts.at(-1)!;
    if (terminalAttempt.status !== "succeeded") {
      invocation.error = invocationError(terminalAttempt);
      this.save(invocation);
      throw new WebInvocationError(invocation.error.message, invocation);
    }
    this.assertFetchedContent(result.content, invocation);
    const snapshot = await this.cas.put(result.content);
    invocation.casObjectId = snapshot.hash;
    invocation.status = "succeeded";
    this.cache.put(key, result.content, snapshot, settings.fetchCacheTtlSeconds);
    this.save(invocation);
    // Mirror the fetched page (fire-and-forget): body → CAS data pool, then a
    // WebPage product with content_hash.
    void this.mirrorFetchToGraph(url, result.content, invocation, context);
    return { content: result.content, invocation };
  }
}
