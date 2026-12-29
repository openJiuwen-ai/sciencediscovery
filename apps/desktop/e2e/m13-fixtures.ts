// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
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

/**
 * M13 journey fixtures layered over `installMockApi`.
 *
 * Each helper registers route handlers for one additional API family that the
 * shared fixture leaves unmocked: web search settings, Hyperbot permission
 * requests, and connector configuration requests. The handlers reproduce the
 * service contract the product page depends on (status codes, validation and
 * write-only secrets) and keep a call log so a test can assert what the page
 * actually sent. Every route handler counts its own hits and the caller can
 * assert `calls.length >= 1` before `page.unroute`-ing.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { expect, type Page, type Route } from "@playwright/test";

import { CREATED_AT, type JsonRecord } from "./fixtures.js";

export const WEB_KEY_PROVIDERS = ["jina", "tavily", "exa", "brave", "bocha", "serper", "perplexity", "deepseek"] as const;
export const FREE_SEARCH_ORDER = ["keenable", "duckduckgo", "bing", "brave-html"] as const;
export const PAID_SEARCH_ORDER = ["tavily", "exa", "brave", "deepseek"] as const;
const FETCH_PROVIDERS = new Set(["jina", "tavily", "exa", "deepseek"]);

export interface WebSettingsState {
  backend: string;
  webBackend: string;
  hyperbotSearchGateway: boolean;
  providers: Array<{ hasApiKey: boolean; provider: string }>;
  freeSearchEngines: Record<string, boolean>;
  deepseekEnabled: boolean;
  paidSearchProviders: string[];
  fetchProvider: string;
  searchCacheTtlSeconds: number;
  fetchCacheTtlSeconds: number;
  proxyPolicy: string;
}

export function defaultWebSettings(over: Partial<WebSettingsState> = {}): WebSettingsState {
  return {
    backend: "hyperbot",
    webBackend: "hyperbot",
    hyperbotSearchGateway: true,
    providers: [
      { hasApiKey: false, provider: "deepseek" },
      { hasApiKey: false, provider: "jina" },
    ],
    freeSearchEngines: { "brave-html": true, bing: true, duckduckgo: true, keenable: true },
    deepseekEnabled: false,
    paidSearchProviders: [...PAID_SEARCH_ORDER],
    fetchProvider: "jina",
    searchCacheTtlSeconds: 3600,
    fetchCacheTtlSeconds: 86_400,
    proxyPolicy: "inherit",
    ...over,
  };
}

export interface WebSettingsCall {
  body?: JsonRecord;
  method: string;
  status: number;
}

export interface WebSettingsMock {
  calls: WebSettingsCall[];
  responses: string[];
  secrets: Record<string, string>;
  state: WebSettingsState;
  publicSettings: () => WebSettingsState;
  setSecret: (provider: string, value: string) => void;
  unroute: () => Promise<void>;
}

function webSettingsError(input: JsonRecord): string | undefined {
  const allowed = new Set([
    "deepseekEnabled", "fetchCacheTtlSeconds", "fetchProvider", "freeSearchEngines",
    "paidSearchProviders", "proxyPolicy", "searchCacheTtlSeconds", "providerApiKeys",
  ]);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) return `Unknown web setting: ${key}`;
  }
  if (input.deepseekEnabled !== undefined && typeof input.deepseekEnabled !== "boolean") {
    return "deepseekEnabled must be a boolean";
  }
  if (input.fetchProvider !== undefined && !FETCH_PROVIDERS.has(String(input.fetchProvider))) {
    return "Unsupported web fetch provider";
  }
  if (input.freeSearchEngines !== undefined) {
    if (typeof input.freeSearchEngines !== "object" || input.freeSearchEngines === null || Array.isArray(input.freeSearchEngines)) {
      return "freeSearchEngines must be an object";
    }
    for (const [engine, value] of Object.entries(input.freeSearchEngines as JsonRecord)) {
      if (!FREE_SEARCH_ORDER.includes(engine as typeof FREE_SEARCH_ORDER[number])) {
        return `Unknown free search engine: ${engine}`;
      }
      if (typeof value !== "boolean") return `freeSearchEngines.${engine} must be a boolean`;
    }
  }
  if (input.paidSearchProviders !== undefined) {
    if (!Array.isArray(input.paidSearchProviders)
      || input.paidSearchProviders.some((entry) => !PAID_SEARCH_ORDER.includes(entry as typeof PAID_SEARCH_ORDER[number]))) {
      return "paidSearchProviders must list supported paid search providers";
    }
  }
  for (const field of ["searchCacheTtlSeconds", "fetchCacheTtlSeconds"]) {
    const seconds = input[field];
    if (seconds !== undefined && (!Number.isSafeInteger(seconds) || (seconds as number) < 0 || (seconds as number) > 2_592_000)) {
      return `${field} must be an integer between 0 and 2592000 seconds`;
    }
  }
  if (input.providerApiKeys !== undefined) {
    if (typeof input.providerApiKeys !== "object" || input.providerApiKeys === null || Array.isArray(input.providerApiKeys)) {
      return "providerApiKeys must be an object";
    }
    for (const [provider, value] of Object.entries(input.providerApiKeys as JsonRecord)) {
      if (!WEB_KEY_PROVIDERS.includes(provider as typeof WEB_KEY_PROVIDERS[number])) {
        return `Unknown provider: ${provider}`;
      }
      if (value !== null && typeof value !== "string") return `providerApiKeys.${provider} must be a string or null`;
    }
  }
  if (input.proxyPolicy !== undefined && !["inherit", "direct", "custom", "environment"].includes(String(input.proxyPolicy))) {
    return "Unsupported proxy policy";
  }
  return undefined;
}

/**
 * Register a stateful `/api/web/settings` handler after `installMockApi`.
 * `GET` never carries a saved secret — only `hasApiKey` — matching the real
 * service's write-only credential rule.
 */
export async function installWebSettingsMock(
  page: Page,
  options: { secrets?: Record<string, string>; settings?: Partial<WebSettingsState> } = {},
): Promise<WebSettingsMock> {
  const state = defaultWebSettings(options.settings);
  const secrets: Record<string, string> = { ...(options.secrets ?? {}) };
  const calls: WebSettingsCall[] = [];
  const responses: string[] = [];
  const publicSettings = (): WebSettingsState => ({
    ...state,
    freeSearchEngines: { ...state.freeSearchEngines },
    paidSearchProviders: [...state.paidSearchProviders],
    providers: state.providers.map((entry) => ({ provider: entry.provider, hasApiKey: Boolean(secrets[entry.provider]) })),
  });
  const respond = async (route: Route, status: number, body: unknown): Promise<void> => {
    const text = JSON.stringify(body);
    responses.push(text);
    await route.fulfill({ body: text, contentType: "application/json", status });
  };
  await page.route("**/api/web/settings**", async (route) => {
    const method = route.request().method();
    if (method === "GET") {
      calls.push({ method, status: 200 });
      await respond(route, 200, publicSettings());
      return;
    }
    if (method !== "PUT") {
      calls.push({ method, status: 405 });
      await respond(route, 405, { error: "Method not allowed" });
      return;
    }
    const input = route.request().postDataJSON() as JsonRecord;
    const error = webSettingsError(input);
    if (error !== undefined) {
      calls.push({ body: input, method, status: 400 });
      await respond(route, 400, { code: "INVALID_WEB_SETTINGS", error });
      return;
    }
    const keys = (input.providerApiKeys ?? {}) as Record<string, string | null>;
    for (const [provider, value] of Object.entries(keys)) {
      if (value === null) delete secrets[provider];
      else secrets[provider] = value;
    }
    if (typeof input.deepseekEnabled === "boolean") state.deepseekEnabled = input.deepseekEnabled;
    if (typeof input.fetchProvider === "string") state.fetchProvider = input.fetchProvider;
    if (typeof input.proxyPolicy === "string") state.proxyPolicy = input.proxyPolicy;
    if (typeof input.searchCacheTtlSeconds === "number") state.searchCacheTtlSeconds = input.searchCacheTtlSeconds;
    if (typeof input.fetchCacheTtlSeconds === "number") state.fetchCacheTtlSeconds = input.fetchCacheTtlSeconds;
    if (input.freeSearchEngines && typeof input.freeSearchEngines === "object") {
      state.freeSearchEngines = {
        ...state.freeSearchEngines,
        ...(input.freeSearchEngines as Record<string, boolean>),
      };
    }
    if (Array.isArray(input.paidSearchProviders)) {
      state.paidSearchProviders = PAID_SEARCH_ORDER.filter((id) => (input.paidSearchProviders as string[]).includes(id));
    }
    calls.push({ body: input, method, status: 200 });
    await respond(route, 200, publicSettings());
  });
  return {
    calls,
    publicSettings,
    responses,
    secrets,
    state,
    setSecret: (provider, value) => {
      secrets[provider] = value;
    },
    unroute: () => page.unroute("**/api/web/settings**"),
  };
}

export interface PermissionRequestRecord {
  action: string;
  createdAt: string;
  description?: JsonRecord;
  id: string;
  resource: string;
  sessionId: string;
  state: "allowed" | "cancelled" | "denied" | "expired" | "pending";
  summary: string;
  toolCallId?: string;
}

export interface PermissionMock {
  calls: Array<{ body: JsonRecord; id: string; method: string; status: number }>;
  requests: PermissionRequestRecord[];
  unroute: () => Promise<void>;
}

/**
 * Register `/api/permission-requests` for a mocked Session. A `POST
 * /decision` moves the stored request to its terminal state and answers with
 * the catalog result shape the desktop client expects; an optional
 * `onDecision` returns a custom failure so a test can prove the card stays
 * actionable when the call fails.
 */
export async function installPermissionMock(
  page: Page,
  requests: PermissionRequestRecord[],
  options: { onDecision?: (request: PermissionRequestRecord, decision: string) => { body?: JsonRecord; status: number } | undefined } = {},
): Promise<PermissionMock> {
  const store = requests.map((entry) => ({ ...entry }));
  const calls: PermissionMock["calls"] = [];
  await page.route("**/api/permission-requests**", async (route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    const decisionMatch = /^\/api\/permission-requests\/([^/]+)\/decision$/u.exec(url.pathname);
    if (method === "GET" && url.pathname === "/api/permission-requests") {
      const sessionId = url.searchParams.get("sessionId");
      const list = sessionId === null ? store : store.filter((entry) => entry.sessionId === sessionId);
      calls.push({ body: {}, id: "", method, status: 200 });
      await route.fulfill({ json: list });
      return;
    }
    if (method === "POST" && decisionMatch) {
      const id = decodeURIComponent(decisionMatch[1]!);
      const body = route.request().postDataJSON() as { decision?: string };
      const target = store.find((entry) => entry.id === id);
      if (!target) {
        calls.push({ body: body as JsonRecord, id, method, status: 404 });
        await route.fulfill({ status: 404, json: { error: "Permission request not found" } });
        return;
      }
      if (target.state !== "pending") {
        calls.push({ body: body as JsonRecord, id, method, status: 409 });
        await route.fulfill({ status: 409, json: { error: "Permission request is no longer pending" } });
        return;
      }
      const custom = options.onDecision?.(target, body.decision ?? "");
      if (custom !== undefined) {
        calls.push({ body: body as JsonRecord, id, method, status: custom.status });
        await route.fulfill({ body: JSON.stringify(custom.body ?? { error: "decision refused" }), contentType: "application/json", status: custom.status });
        return;
      }
      target.state = body.decision === "deny" ? "denied" : "allowed";
      (target as PermissionRequestRecord & { decision?: string; decidedAt?: string }).decision = target.state;
      (target as PermissionRequestRecord & { decidedAt?: string }).decidedAt = CREATED_AT;
      calls.push({ body: body as JsonRecord, id, method, status: 200 });
      await route.fulfill({ json: { request: target, resolvedRequests: [target] } });
      return;
    }
    calls.push({ body: {}, id: "", method, status: 404 });
    await route.fulfill({ status: 404, json: { error: "not mocked permission request" } });
  });
  return { calls, requests: store, unroute: () => page.unroute("**/api/permission-requests**") };
}

export interface LegacyConfigurationRequest {
  autoApplyAt?: string;
  baselineConnectorIds: string[];
  connectorId: string;
  connectorName: string;
  continuationRunId?: string;
  createdAt: string;
  id: string;
  projectId: string;
  reason: string;
  runId: string;
  sessionId: string;
  state: "applied" | "awaiting_confirmation" | "dismissed" | "stale";
  stopGeneration?: number;
  updatedAt: string;
}

export interface ConfigurationMock {
  calls: Array<{ body?: JsonRecord; operation: string; status: number }>;
  requests: LegacyConfigurationRequest[];
  unroute: () => Promise<void>;
}

/**
 * Register the legacy connector configuration-request surface for a Session:
 * `GET` lists requests, `POST .../:rid/decision` moves a pending request to
 * `applied`/`dismissed` or fails with a chosen status. Used by M13-02 so the
 * card's awaiting/applied/dismissed/stale/stale-conflict lifecycle runs
 * through the real renderer.
 */
export async function installLegacyConfigurationMock(
  page: Page,
  sessionId: string,
  requests: LegacyConfigurationRequest[],
  options: {
    onDecision?: (request: LegacyConfigurationRequest, decision: string, body: JsonRecord) => { body?: JsonRecord; status: number } | undefined;
  } = {},
): Promise<ConfigurationMock> {
  const store = requests.map((entry) => ({ ...entry }));
  const calls: ConfigurationMock["calls"] = [];
  const path = `/api/sessions/${sessionId}/configuration-requests`;
  await page.route((url) => url.pathname === path || url.pathname.startsWith(path + "/"), async (route) => {
    const request = route.request();
    const operation = new URL(request.url()).pathname.slice(path.length);
    if (operation === "" && request.method() === "GET") {
      calls.push({ operation: "list", status: 200 });
      await route.fulfill({ json: { items: store } });
      return;
    }
    const decisionMatch = /^\/([^/]+)\/decision$/u.exec(operation);
    if (decisionMatch && request.method() === "POST") {
      const rid = decodeURIComponent(decisionMatch[1]!);
      const body = request.postDataJSON() as JsonRecord;
      const target = store.find((entry) => entry.id === rid);
      if (!target) {
        calls.push({ body, operation, status: 404 });
        await route.fulfill({ status: 404, json: { error: "configuration request not found" } });
        return;
      }
      const custom = options.onDecision?.(target, String(body.decision ?? ""), body);
      if (custom !== undefined) {
        calls.push({ body, operation, status: custom.status });
        await route.fulfill({ body: JSON.stringify(custom.body ?? { error: "decision refused" }), contentType: "application/json", status: custom.status });
        return;
      }
      if (body.decision !== "apply" && body.decision !== "dismiss") {
        calls.push({ body, operation, status: 400 });
        await route.fulfill({ status: 400, json: { error: "decision must be apply or dismiss" } });
        return;
      }
      if (target.state !== "awaiting_confirmation") {
        calls.push({ body, operation, status: 409 });
        await route.fulfill({ status: 409, json: { error: "configuration request is no longer awaiting confirmation" } });
        return;
      }
      target.state = body.decision === "apply" ? "applied" : "dismissed";
      target.updatedAt = new Date(Math.max(Date.parse(target.updatedAt) || 0, Date.parse(CREATED_AT)) + 1000).toISOString();
      calls.push({ body, operation, status: 200 });
      await route.fulfill({ json: target });
      return;
    }
    calls.push({ operation, status: 404 });
    await route.fulfill({ status: 404, json: { error: "not mocked configuration request" } });
  });
  return { calls, requests: store, unroute: () => page.unroute((url) => url.pathname === path || url.pathname.startsWith(path + "/")) };
}

/** Keep a run's SSE response open while the page waits, so a blocked
 *  permission card remains live instead of being closed when the finite
 *  fixture body ends. Must be registered before `page.goto`. */
export async function holdRunEvents(page: Page, sessionId: string, runId: string): Promise<void> {
  const eventsPath = `/api/sessions/${encodeURIComponent(sessionId)}/runs/${encodeURIComponent(runId)}/events`;
  await page.addInitScript((path) => {
    const fetchResponse = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const response = await fetchResponse(input, init);
      if (!response.url.includes(path) || response.body === null) return response;
      if (!response.headers.get("content-type")?.includes("text/event-stream")) return response;
      const head = await response.arrayBuffer();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(head));
          init?.signal?.addEventListener("abort", () => controller.close(), { once: true });
        },
      });
      return new Response(stream, { headers: response.headers, status: response.status });
    };
  }, eventsPath);
}

/** Open Settings and one named group, returning the dialog locator. */
export async function openSettingsGroup(
  page: Page,
  group: string,
  labels: { button?: string; dialog?: string } = {},
) {
  await page.getByRole("button", { name: labels.button ?? "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: labels.dialog ?? "设置", exact: true });
  await dialog.getByRole("button", { name: group, exact: true }).click();
  return dialog;
}

/** Assert the route handlers were actually hit, so a passing UI assertion
 *  cannot hide a page that never called the API it was supposed to test. */
export function expectRouteHit(calls: ReadonlyArray<unknown>, label: string): void {
  expect(calls.length, `${label} must have hit its intercepted route at least once`).toBeGreaterThanOrEqual(1);
}

export interface HyperbotSearchGatewayFixture {
  url: string;
  upstreamCalls: Array<{ provider: string }>;
  close: () => Promise<void>;
}

/**
 * Loopback stand-in for the documented Hyperbot search-gateway input contract:
 * missing/wrong bearer 401, invalid query/count 400 before any provider call,
 * and a legal boundary request that invokes the fake provider once. The real
 * gateway handler is covered by services/api tests and E2E-M13-WIN-02; keeping
 * this auxiliary fixture in desktop/e2e avoids a cross-package source import
 * and does not depend on server build output in the mocked E2E job.
 */
export async function startHyperbotSearchGatewayFixture(token: string): Promise<HyperbotSearchGatewayFixture> {
  const upstreamCalls: Array<{ provider: string }> = [];
  const server: Server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "http://localhost");
      const json = (status: number, body: unknown) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(body));
      };
      if (url.pathname !== "/internal/hyperbot-search/v1/tools/search" || request.method !== "POST") {
        json(404, { error: "Not found" });
        return;
      }
      const authorization = request.headers.authorization;
      const presented = authorization?.startsWith("Bearer ") ? authorization.slice(7) : "";
      if (presented !== token) {
        json(401, { error: "Unauthorized" });
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      let body: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
        body = parsed as Record<string, unknown>;
      } catch {
        json(400, { error: "Invalid search request" });
        return;
      }
      const { query, count } = body;
      if (typeof query !== "string" || !query.trim() || query.length > 2000 ||
          typeof count !== "number" || !Number.isSafeInteger(count) || count < 1 || count > 20) {
        json(400, { error: "Invalid search request" });
        return;
      }
      upstreamCalls.push({ provider: "duckduckgo" });
      json(200, { results: [{ title: "Loopback", url: "https://example.test/loopback", snippet: "snippet", date: "" }] });
    })().catch(() => {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/internal/hyperbot-search/v1/tools/search`,
    upstreamCalls,
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}
