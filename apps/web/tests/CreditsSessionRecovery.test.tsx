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
import { SESSION_EXPIRED_NOTICE_KEY } from "../src/LoginPage.js";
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

const CUSTOM_PROVIDER_ID = "custom-provider";
const CUSTOM_MODEL_ID = "custom-model";

function customProvider() {
  return { ...creditsProvider(), id: CUSTOM_PROVIDER_ID, name: "自定义网关" };
}

function customModel() {
  return { ...creditsModel(), id: CUSTOM_MODEL_ID, providerId: CUSTOM_PROVIDER_ID, name: `自定义网关 · ${PREFERRED_MODEL}` };
}

/** Startup payloads where session-1 uses a custom provider instead of credits. */
function nonCreditsStartupBody(path: string, customSession: typeof session): unknown {
  if (path === "/api/providers") return { presets: [], providers: [creditsProvider(), customProvider()] };
  if (path === "/api/model-catalog") return { models: [creditsModel(), customModel()] };
  if (path === "/api/models") return [creditsModel(), customModel()];
  if (path === "/api/projects/project-1/sessions") return [customSession];
  if (path === "/api/sessions/session-1") return customSession;
  return startupBody(path);
}

function installBrowser(session: UserSession) {
  const store = new Map<string, string>();
  const notices = new Map<string, string>();
  const assigned: string[] = [];
  const location = {
    pathname: "/projects/project-1/sessions/session-1",
    search: "",
    hash: "",
    origin: "http://localhost",
    assign: (url: string) => { assigned.push(url); },
  };
  Object.assign(globalThis, {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      removeItem: (key: string) => void store.delete(key),
      setItem: (key: string, value: string) => void store.set(key, value),
      clear: () => store.clear(),
      key: () => null,
      length: 0,
    },
    sessionStorage: {
      getItem: (key: string) => notices.get(key) ?? null,
      removeItem: (key: string) => void notices.delete(key),
      setItem: (key: string, value: string) => void notices.set(key, value),
      clear: () => notices.clear(),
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
      location,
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
  return { assigned, location, notices, store };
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

test("a gateway that keeps rejecting rotated tokens stops after one recovery chain", async () => {
  installBrowser(storedSession());
  const previousFetch = globalThis.fetch;
  const providerTokens: string[] = [];
  let gatewayCalls = 0;
  let refreshes = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input).split("?")[0] ?? "";
    if (path === "/v1/models") {
      gatewayCalls += 1;
      // Every token the account service hands out is rejected too.
      return jsonResponse({ error: { code: "invalid_token", message: "access token is not valid" } }, 401);
    }
    if (path === "/v1/auth/refresh") {
      refreshes += 1;
      // The cap only bounds the pre-fix loop so this test fails on its counts
      // instead of hanging the suite; the fixed code never reaches it.
      if (refreshes > 4) {
        return jsonResponse({ error: { code: "invalid_token", message: "refresh token is not valid" } }, 401);
      }
      return jsonResponse(refreshedAccount(`renewed-${refreshes}`));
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
    await settle(30);

    assert.equal(refreshes, 1, "a persistently rejecting gateway must not start a second refresh chain");
    assert.deepEqual(providerTokens, ["stale-token", "renewed-1"],
      "the initial write and the single recovery retry are the whole budget");
    assert.equal(gatewayCalls, 2, "the failed listing is not retried again for the renewed token");

    // Nothing further may be scheduled once the one retry failed.
    await settle(15);
    assert.equal(refreshes, 1);
    assert.equal(gatewayCalls, 2);
    assert.deepEqual(providerTokens, ["stale-token", "renewed-1"]);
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
    assert.equal(browser.notices.get(SESSION_EXPIRED_NOTICE_KEY), "1",
      "the reason is carried to the full-page sign-in surface");
    assert.match(
      treeText(view!.toJSON()),
      /Your sign-in has expired\. Please sign in again\./,
      "the denied recovery reports the expired sign-in",
    );
    assert.doesNotMatch(
      treeText(view!.toJSON()),
      /The model service rejected the credentials\. Check the API key in the model registry and retry\./,
      "a denied refresh is not the API key's fault, so the generic run-failure copy must not appear",
    );

    // The real /login navigation is a new document: remount at that route and
    // assert the reason the reloaded page actually renders, not an in-memory
    // toast that the old document discards.
    await act(async () => { view?.unmount(); });
    browser.location.pathname = "/login";
    browser.location.search = "";
    view = renderApp();
    await settle(8);
    assert.match(treeText(view.toJSON()), /Your sign-in has expired\. Sign in again to continue\./,
      "the sign-in page explains why the user is there");
    assert.equal(browser.notices.size, 0, "the notice is consumed after the login page reads it");
  } finally {
    await act(async () => { view?.unmount(); });
    globalThis.fetch = previousFetch;
  }
});

test("a credits run whose refresh is unavailable still shows the run failure", async () => {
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
      // A server-side failure is not `denied`: the session is still alive, so
      // signing in again is not the answer and the original failure must stay.
      return jsonResponse({ error: { code: "server_error", message: "account service unavailable" } }, 500);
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

    assert.equal(messagePosts, 1, "the failed run is never replayed");
    assert.equal(refreshes, 1, "the rejected token gets its one forced refresh attempt");
    assert.deepEqual(providerTokens, ["stale-token"], "a refresh that never succeeded rewrites nothing");
    assert.match(
      treeText(view!.toJSON()),
      /The model service rejected the credentials\. Check the API key in the model registry and retry\./,
      "an unavailable recovery must still surface the original run failure",
    );
    assert.doesNotMatch(treeText(view!.toJSON()), /Signed in again/,
      "the recovery did not refresh, so it must not claim it did");
  } finally {
    await act(async () => { view?.unmount(); });
    globalThis.fetch = previousFetch;
  }
});

test("a message edited during the pre-send refresh is not replaced or cleared", async () => {
  installBrowser(storedSession({ accessExpiresAt: new Date(Date.now() + 30_000).toISOString() }));
  const previousFetch = globalThis.fetch;
  let messagePosts = 0;
  let refreshes = 0;
  let sendRefreshStarted = false;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input).split("?")[0] ?? "";
    if (path === "/v1/models") return jsonResponse({ data: [{ id: PREFERRED_MODEL }] });
    if (path === "/v1/auth/refresh") {
      refreshes += 1;
      if (refreshes === 1) {
        // The mount timer's own proactive refresh fails, leaving the stored
        // token untouched so the send still has to refresh it.
        return jsonResponse({ error: { code: "server_error", message: "account service unavailable" } }, 500);
      }
      sendRefreshStarted = true;
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
      return jsonResponse(refreshedAccount("renewed-token"));
    }
    if (path === `/api/providers/${CREDITS_PROVIDER_ID}` && init?.method === "PUT") {
      return jsonResponse(creditsProvider());
    }
    if (path === "/api/sessions/session-1/messages" && init?.method === "POST") {
      messagePosts += 1;
      return new Response('data: {"type":"run.completed"}\n\n', { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return jsonResponse(startupBody(path));
  }) as typeof fetch;

  let view: ReactTestRenderer | undefined;
  try {
    view = renderApp();
    await settle(14);
    await act(async () => { view!.root.findByType("textarea").props.onChange({ target: { value: "first message" } }); });
    await act(async () => { view!.root.findByType("form").props.onSubmit({ preventDefault() {} }); });
    for (let i = 0; i < 40 && !sendRefreshStarted; i += 1) await settle(1);
    assert.equal(sendRefreshStarted, true, "the send waits for its own credentials refresh");

    // The reader keeps typing while the refresh is still in flight.
    await act(async () => { view!.root.findByType("textarea").props.onChange({ target: { value: "edited during the refresh" } }); });
    await act(async () => { view!.root.findByType("form").props.onSubmit({ preventDefault() {} }); });
    await act(async () => { await new Promise<void>((resolve) => setTimeout(resolve, 150)); });
    await settle(10);

    assert.equal(messagePosts, 0, "the content captured before the refresh is not sent after it changed");
    assert.equal(view!.root.findByType("textarea").props.value, "edited during the refresh",
      "the edit made during the refresh survives");
  } finally {
    await act(async () => { view?.unmount(); });
    globalThis.fetch = previousFetch;
  }
});

test("an unauthorized run on a non-credits model never refreshes the account", async () => {
  installBrowser(storedSession());
  const previousFetch = globalThis.fetch;
  const customSession = { ...session, modelId: CUSTOM_MODEL_ID };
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
    return jsonResponse(nonCreditsStartupBody(path, customSession));
  }) as typeof fetch;

  let view: ReactTestRenderer | undefined;
  try {
    view = renderApp();
    await settle(14);
    assert.deepEqual(providerTokens, ["stale-token"], "the startup credits sync still stores the account token");

    await act(async () => { view!.root.findByType("textarea").props.onChange({ target: { value: "hello on my own gateway" } }); });
    await act(async () => { view!.root.findByType("form").props.onSubmit({ preventDefault() {} }); });
    await settle(14);

    assert.equal(messagePosts, 1, "the failed run is never replayed");
    assert.equal(refreshes, 0, "a custom provider's bad key must never rotate the account session");
    assert.deepEqual(providerTokens, ["stale-token"], "a custom provider's failure rewrites no credits token");
    assert.match(
      treeText(view!.toJSON()),
      /The model service rejected the credentials\. Check the API key in the model registry and retry\./,
      "the non-credits run failure keeps its ordinary message",
    );
  } finally {
    await act(async () => { view?.unmount(); });
    globalThis.fetch = previousFetch;
  }
});
