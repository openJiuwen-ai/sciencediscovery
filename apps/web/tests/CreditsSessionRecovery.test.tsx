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

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import type { AccountSession } from "@sciencediscovery/account-session";
import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import { App } from "../src/App.js";
import { CREDITS_PROVIDER_NAME } from "../src/auth/credits-model.js";
import { SESSION_STORAGE_KEY, saveSession, type UserSession } from "../src/auth/session.js";
import { LocaleProvider } from "../src/i18n/index.js";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const PREFERRED_MODEL = "deepseek-v4.1-flash-1017";
const CREDITS_PROVIDER_ID = "credits-provider";
const CREDITS_MODEL_ID = "credits-model";

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

function storedSession(overrides: Partial<UserSession> = {}): UserSession {
  return {
    userId: 1,
    openId: "openid-1",
    displayName: "Signed-in user",
    accessToken: "stale-token",
    refreshToken: "refresh-1",
    // The local clock says this token is still valid; only the gateway
    // disagrees, which is exactly the case the timer cannot notice.
    accessExpiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    balanceCredits: 100,
    createdAt: new Date().toISOString(),
    isNewUser: false,
    ...overrides,
  };
}

function refreshedAccount(accessToken: string): AccountSession {
  return {
    accessToken,
    accessExpiresIn: 900,
    refreshToken: "refresh-2",
    refreshExpiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    isNewUser: false,
    user: {
      id: 1,
      openid: "openid-1",
      openidTail: "1",
      displayName: "Signed-in user",
      avatarUrl: null,
      email: null,
      status: 0,
      createdAt: "2026-12-01T00:00:00.000Z",
      lastLoginAt: null,
    },
    credit: {
      balance: 100_000,
      balanceCredits: 100,
      frozen: 0,
      frozenCredits: 0,
      totalEarned: 0,
      totalEarnedCredits: 0,
      totalSpent: 0,
      totalSpentCredits: 0,
      updatedAt: null,
    },
  };
}

function creditsProvider() {
  return {
    apiProtocol: "openai-chat-completions",
    apiVariant: "openai",
    baseUrl: "http://localhost/v1",
    createdAt: "2026-12-01T00:00:00.000Z",
    hasApiToken: true,
    id: CREDITS_PROVIDER_ID,
    modelDiscovery: "openai-models",
    name: CREDITS_PROVIDER_NAME,
    proxyPolicy: "inherit",
    tokenOptional: false,
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
}

function creditsModel() {
  return {
    baseUrl: "http://localhost/v1",
    createdAt: "2026-12-01T00:00:00.000Z",
    hasApiToken: true,
    id: CREDITS_MODEL_ID,
    model: PREFERRED_MODEL,
    name: `${CREDITS_PROVIDER_NAME} · ${PREFERRED_MODEL}`,
    providerId: CREDITS_PROVIDER_ID,
    proxyPolicy: "inherit",
    updatedAt: "2026-12-01T00:00:00.000Z",
    vision: false,
  };
}

function installBrowser(session: UserSession) {
  const store = new Map<string, string>();
  const assigned: string[] = [];
  Object.assign(globalThis, {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      removeItem: (key: string) => void store.delete(key),
      setItem: (key: string, value: string) => void store.set(key, value),
      clear: () => store.clear(),
      key: () => null,
      length: 0,
    },
    document: {
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      querySelector: () => null,
      documentElement: { style: {} },
      visibilityState: "visible",
    },
    window: {
      location: {
        pathname: "/projects/project-1/sessions/session-1",
        search: "",
        hash: "",
        origin: "http://localhost",
        assign: (url: string) => { assigned.push(url); },
      },
      history: {
        replaceState: () => undefined,
        pushState: () => undefined,
      },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      setInterval: globalThis.setInterval,
      clearInterval: globalThis.clearInterval,
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    },
  });
  saveSession(session);
  return { assigned, store };
}

const session = {
  id: "session-1",
  projectId: "project-1",
  title: "Credits recovery",
  messages: [],
  enabledConnectorIds: [],
  enabledSkillIds: [],
  modelId: CREDITS_MODEL_ID,
  settingsOverrides: {},
};

function startupBody(path: string): unknown {
  if (path === "/api/projects") return [{ id: "project-1", name: "Alpha", remoteRunnerHostIds: [], localRunnerEnabled: true }];
  if (path === "/api/providers") return { presets: [], providers: [creditsProvider()] };
  if (path === "/api/quota-settings") return { uploadMaxFileBytes: 1, uploadMaxRequestBytes: 2, runnerMaxWorkspaceBytes: 3 };
  if (path === "/api/model-catalog") return { models: [creditsModel()] };
  if (path === "/api/models") return [creditsModel()];
  if (path === "/api/mcp/proxy-policies") return { policies: {} };
  if (path === "/api/search") return { results: [], hasMore: false, total: 0 };
  if (path === "/api/settings") return { overrides: {}, effective: {}, sources: {} };
  if (path === "/api/memory/settings") return { enabled: false };
  if (path === "/api/memory/subgraph") return { nodes: [], edges: [], reason: "memory_graph_disabled" };
  if (path === "/api/projects/project-1/sessions") return [session];
  if (path === "/api/sessions/session-1") return session;
  if (path === "/api/sessions/session-1/runs") return [];
  if (path === "/api/sessions/session-1/agent-activity") return { executions: [], timers: [], transfers: [], agents: [] };
  if (path === "/api/sessions/session-1/usage") return { totals: {}, byRun: [], byModel: [], bySession: [] };
  if (/\/configuration\/preflight$/.test(path)) return { status: "not_applicable" };
  if (/configuration-requests$/.test(path)) return { items: [] };
  if (path === "/api/connectors") return [];
  if (path === "/api/specialists") return [];
  return [];
}

async function settle(times = 10): Promise<void> {
  for (let i = 0; i < times; i++) await act(async () => { await new Promise<void>((resolve) => setImmediate(resolve)); });
}

function treeText(node: unknown): string {
  if (typeof node === "string") return node;
  if (!node || typeof node !== "object") return "";
  const value = node as { children?: unknown[] };
  return (value.children ?? []).map(treeText).join(" ");
}

function renderApp(): ReactTestRenderer {
  let view!: ReactTestRenderer;
  act(() => {
    view = create(createElement(LocaleProvider, { initialLocale: "en" }, createElement(App, { initialToken: "test-token" })));
  });
  return view;
}

test("a gateway 401 during credits sync forces one refresh, rewrites the provider and retries", async () => {
  installBrowser(storedSession());
  const previousFetch = globalThis.fetch;
  const providerTokens: string[] = [];
  let gatewayCalls = 0;
  let refreshes = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input).split("?")[0] ?? "";
    if (path === "/v1/models") {
      gatewayCalls += 1;
      if (gatewayCalls === 1) {
        return jsonResponse({ error: { code: "invalid_token", message: "access token is not valid" } }, 401);
      }
      return jsonResponse({ data: [{ id: PREFERRED_MODEL }] });
    }
    if (path === "/v1/auth/refresh") {
      refreshes += 1;
      return jsonResponse(refreshedAccount("renewed-token"));
    }
    if (path === `/api/providers/${CREDITS_PROVIDER_ID}` && init?.method === "PUT") {
      providerTokens.push(String((JSON.parse(String(init.body)) as { apiToken?: string }).apiToken));
      return jsonResponse(creditsProvider());
    }
    return jsonResponse(startupBody(path));
  }) as typeof fetch;

  let view: ReactTestRenderer | undefined;
  try {
    view = renderApp();
    await settle(14);

    assert.equal(gatewayCalls, 2, "the failed listing is retried exactly once");
    assert.equal(refreshes, 1, "the rejected token is refreshed exactly once");
    assert.deepEqual(providerTokens, ["stale-token", "renewed-token"],
      "the retry carries the refreshed token, and only one write follows the rejection");
    assert.match(treeText(view!.toJSON()), /Signed in again/, "the reader is told the sign-in was refreshed");
  } finally {
    await act(async () => { view?.unmount(); });
    globalThis.fetch = previousFetch;
  }
});

test("a credits run rejected as unauthorized recovers once and is not replayed", async () => {
  installBrowser(storedSession());
  const previousFetch = globalThis.fetch;
  const providerTokens: string[] = [];
  let refreshes = 0;
  let messagePosts = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input).split("?")[0] ?? "";
    if (path === "/v1/models") return jsonResponse({ data: [{ id: PREFERRED_MODEL }] });
    if (path === "/v1/auth/refresh") {
      refreshes += 1;
      return jsonResponse(refreshedAccount("renewed-token"));
    }
    if (path === `/api/providers/${CREDITS_PROVIDER_ID}` && init?.method === "PUT") {
      providerTokens.push(String((JSON.parse(String(init.body)) as { apiToken?: string }).apiToken));
      return jsonResponse(creditsProvider());
    }
    if (path === "/api/sessions/session-1/messages" && init?.method === "POST") {
      messagePosts += 1;
      return new Response(
        'data: {"type":"run.failed","error":"The model service returned 401 invalid_token","errorCode":"unauthorized"}\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }
    return jsonResponse(startupBody(path));
  }) as typeof fetch;

  let view: ReactTestRenderer | undefined;
  try {
    view = renderApp();
    await settle(14);
    assert.deepEqual(providerTokens, ["stale-token"], "startup stores the token the gateway later rejects");

    await act(async () => { view!.root.findByType("textarea").props.onChange({ target: { value: "hello after a wake" } }); });
    await act(async () => { view!.root.findByType("form").props.onSubmit({ preventDefault() {} }); });
    await settle(14);

    assert.equal(messagePosts, 1, "the recovered run is not replayed automatically");
    assert.equal(refreshes, 1, "the rejected run token is refreshed exactly once");
    assert.deepEqual(providerTokens, ["stale-token", "renewed-token"], "the provider is rewritten before the reader retries");
    assert.match(treeText(view!.toJSON()), /Signed in again/, "the reader is told the sign-in was refreshed, not shown an empty cause");
  } finally {
    await act(async () => { view?.unmount(); });
    globalThis.fetch = previousFetch;
  }
});

test("a denied refresh during a credits run clears the session and offers sign-in", async () => {
  const browser = installBrowser(storedSession());
  const previousFetch = globalThis.fetch;
  let refreshes = 0;
  let messagePosts = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input).split("?")[0] ?? "";
    if (path === "/v1/models") return jsonResponse({ data: [{ id: PREFERRED_MODEL }] });
    if (path === "/v1/auth/refresh") {
      refreshes += 1;
      return jsonResponse({ error: { code: "invalid_token", message: "refresh token is not valid" } }, 401);
    }
    if (path === `/api/providers/${CREDITS_PROVIDER_ID}` && init?.method === "PUT") {
      return jsonResponse(creditsProvider());
    }
    if (path === "/api/sessions/session-1/messages" && init?.method === "POST") {
      messagePosts += 1;
      return new Response(
        'data: {"type":"run.failed","error":"The model service returned 401 invalid_token","errorCode":"unauthorized"}\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }
    return jsonResponse(startupBody(path));
  }) as typeof fetch;

  let view: ReactTestRenderer | undefined;
  try {
    view = renderApp();
    await settle(14);

    await act(async () => { view!.root.findByType("textarea").props.onChange({ target: { value: "hello after a wake" } }); });
    await act(async () => { view!.root.findByType("form").props.onSubmit({ preventDefault() {} }); });
    await settle(14);

    assert.equal(messagePosts, 1, "a denied run is not replayed either");
    assert.equal(refreshes, 1, "the denied refresh is attempted once");
    assert.equal(browser.store.get(SESSION_STORAGE_KEY), undefined, "the dead session is cleared");
    assert.ok(browser.assigned.includes("/login"), "the sign-in page is offered");
    assert.match(treeText(view!.toJSON()), /Your sign-in has expired/, "the reader is told why, not left with an empty cause");
  } finally {
    await act(async () => { view?.unmount(); });
    globalThis.fetch = previousFetch;
  }
});
