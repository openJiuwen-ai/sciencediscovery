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
const { afterEach, test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
// The test runner compiles JSX with the classic runtime, so React has to be in
// scope even though the app itself uses the automatic one.
import React from "react";
import { act, create } from "./support/dom-renderer.js";
import type { ReactTestRenderer } from "./support/dom-renderer.js";

import type { UserSession } from "../src/auth/session.js";
import { AccountPage } from "../src/views/AccountPage.js";

Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });

const SESSION_KEY = "sciencediscovery-session";
const originalFetch = globalThis.fetch;
const originalLocalStorage = (globalThis as { localStorage?: unknown }).localStorage;

function session(accessToken: string, over: Partial<UserSession> = {}): UserSession {
  return {
    userId: 1,
    openId: "openid-1",
    displayName: "Old User",
    accessToken,
    refreshToken: "refresh-1",
    accessExpiresAt: "2030-01-01T00:00:00.000Z",
    balanceCredits: 55,
    createdAt: "2026-12-01T00:00:00.000Z",
    isNewUser: false,
    ...over,
  };
}

function memoryStorage(initial?: UserSession): Map<string, string> {
  const store = new Map<string, string>();
  if (initial) store.set(SESSION_KEY, JSON.stringify(initial));
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    removeItem: (key: string) => void store.delete(key),
    setItem: (key: string, value: string) => void store.set(key, value),
  };
  return store;
}

function pathOf(input: string | URL | Request): string {
  const value = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  if (!value.startsWith("http")) return value;
  const url = new URL(value);
  return `${url.pathname}${url.search}`;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
    status,
  });
}

function mePayload(displayName: string, balanceCredits: number): unknown {
  const balance = balanceCredits * 1000;
  return {
    user: {
      id: 1,
      openid: "openid-1",
      openidTail: "id-1",
      displayName,
      avatarUrl: null,
      email: null,
      status: 0,
      createdAt: "2026-12-01T00:00:00.000Z",
      lastLoginAt: null,
    },
    credit: {
      balance,
      balanceCredits,
      frozen: 0,
      frozenCredits: 0,
      totalEarned: balance,
      totalEarnedCredits: balanceCredits,
      totalSpent: 0,
      totalSpentCredits: 0,
      updatedAt: null,
    },
    onlineSessions: 1,
    activeSessions: 1,
    currentSessionId: "session-1",
  };
}

function okBody(path: string, displayName: string, balanceCredits: number): unknown {
  switch (path) {
    case "/v1/me":
      return mePayload(displayName, balanceCredits);
    case "/v1/credits/ledger?all=1":
      return { items: [], nextBeforeId: null };
    case "/v1/me/sessions":
      return { currentSessionId: "session-1", items: [] };
    case "/v1/me/usage":
      return { days: [], records: [] };
    default:
      throw new Error(`unexpected account path: ${path}`);
  }
}

function refreshedAccount(token: string, refreshToken: string, balanceCredits: number): unknown {
  return {
    accessToken: token,
    accessExpiresIn: 900,
    refreshToken,
    refreshExpiresAt: "2030-01-01T00:00:00.000Z",
    isNewUser: false,
    user: {
      id: 1,
      openid: "openid-1",
      openidTail: "id-1",
      displayName: "Renewed User",
      avatarUrl: null,
      email: null,
      status: 0,
      createdAt: "2026-12-01T00:00:00.000Z",
      lastLoginAt: null,
    },
    credit: {
      balance: balanceCredits * 1000,
      balanceCredits,
      frozen: 0,
      frozenCredits: 0,
      totalEarned: balanceCredits * 1000,
      totalEarnedCredits: balanceCredits,
      totalSpent: 0,
      totalSpentCredits: 0,
      updatedAt: null,
    },
  };
}

function bearerToken(init?: RequestInit): string {
  const authorization = new Headers(init?.headers).get("authorization") ?? "";
  return authorization.replace(/^Bearer\s+/u, "");
}

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function waitFor(predicate: () => boolean, attempts = 50): Promise<void> {
  for (let index = 0; index < attempts; index += 1) {
    if (predicate()) return;
    await settle();
  }
  throw new Error("condition was not met before the test timeout");
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalLocalStorage === undefined) delete (globalThis as { localStorage?: unknown }).localStorage;
  else (globalThis as { localStorage?: unknown }).localStorage = originalLocalStorage;
});

test("a late old-token 401 does not sign out or disturb a renewed session", async () => {
  const oldAccount = session("access-old");
  const newAccount = session("access-new", { displayName: "New User", balanceCredits: 700 });
  const store = memoryStorage(oldAccount);
  let releaseOld!: () => void;
  const oldGate = new Promise<void>((resolve) => { releaseOld = resolve; });
  const calls: string[] = [];
  const changes: UserSession[] = [];
  let signOuts = 0;
  let refreshes = 0;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = pathOf(input);
    const token = bearerToken(init);
    calls.push(`${path} ${token}`);
    if (path === "/v1/auth/refresh") {
      refreshes += 1;
      return jsonResponse({ error: { code: "unexpected_refresh", message: "stale round must not refresh" } }, 401);
    }
    if (token === "access-old") {
      await oldGate;
      return jsonResponse({ error: { code: "expired", message: "expired access token" } }, 401);
    }
    return jsonResponse(okBody(path, "New Server", 789));
  }) as typeof fetch;

  const onAccountChange = (next: UserSession) => { changes.push(next); };
  const onSignOut = () => { signOuts += 1; };

  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(<AccountPage account={oldAccount} onAccountChange={onAccountChange} onSignOut={onSignOut} />);
  });
  await waitFor(() => calls.filter((call) => call.endsWith(" access-old")).length === 4);

  // Background renewal adopts the fresh session; its page round succeeds first.
  await act(async () => {
    tree.update(<AccountPage account={newAccount} onAccountChange={onAccountChange} onSignOut={onSignOut} />);
  });
  await waitFor(() => changes.length === 1);
  store.set(SESSION_KEY, JSON.stringify(newAccount));
  assert.equal(changes[0]?.accessToken, "access-new");
  assert.equal(changes[0]?.balanceCredits, 789);

  // The old round finally answers 401 after the new round has already landed.
  await act(async () => {
    releaseOld();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settle();

  assert.equal(signOuts, 0, "a stale 401 must not escalate to sign-out");
  assert.equal(refreshes, 0, "a stale round must not refresh the discarded token");
  assert.equal(changes.length, 1, "a stale round must not emit an extra account change");
  assert.equal(changes[0]?.accessToken, "access-new");
  assert.equal((JSON.parse(store.get(SESSION_KEY) ?? "{}") as { accessToken?: string }).accessToken, "access-new");
  await act(async () => { tree.unmount(); });
});

test("a late old-token success does not overwrite data loaded by the newer round", async () => {
  const oldAccount = session("access-old");
  const newAccount = session("access-new", { displayName: "New User", balanceCredits: 700 });
  memoryStorage(oldAccount);
  let releaseOld!: () => void;
  const oldGate = new Promise<void>((resolve) => { releaseOld = resolve; });
  const calls: string[] = [];
  const changes: UserSession[] = [];
  let signOuts = 0;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = pathOf(input);
    const token = bearerToken(init);
    calls.push(`${path} ${token}`);
    if (token === "access-old") {
      await oldGate;
      return jsonResponse(okBody(path, "Old Server", 123));
    }
    return jsonResponse(okBody(path, "New Server", 789));
  }) as typeof fetch;

  const onAccountChange = (next: UserSession) => { changes.push(next); };
  const onSignOut = () => { signOuts += 1; };

  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(<AccountPage account={oldAccount} onAccountChange={onAccountChange} onSignOut={onSignOut} />);
  });
  await waitFor(() => calls.filter((call) => call.endsWith(" access-old")).length === 4);

  await act(async () => {
    tree.update(<AccountPage account={newAccount} onAccountChange={onAccountChange} onSignOut={onSignOut} />);
  });
  await waitFor(() => changes.length === 1);
  const afterNew = JSON.stringify(tree.toJSON());
  assert.ok(afterNew.includes("789"), "the new round's credit balance should be rendered");

  // The old round finishes successfully afterwards with its older snapshot.
  await act(async () => {
    releaseOld();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settle();

  assert.equal(signOuts, 0);
  assert.equal(changes.length, 1, "the old success must not call onAccountChange");
  assert.equal(changes[0]?.displayName, "New Server");
  assert.equal(changes[0]?.balanceCredits, 789);
  const afterOld = JSON.stringify(tree.toJSON());
  assert.ok(afterOld.includes("789"), "the new round's credit balance must stay rendered");
  assert.ok(!afterOld.includes("123"), "the old round's snapshot must not replace the new data");
  await act(async () => { tree.unmount(); });
});

test("a current-token 401 refreshes by the rejected token even while the local clock still calls it valid", async () => {
  const staleAccount = session("access-expired", { refreshToken: "refresh-1" });
  const store = memoryStorage(staleAccount);
  const changes: UserSession[] = [];
  const refreshes: string[] = [];
  let signOuts = 0;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = pathOf(input);
    if (path === "/v1/auth/refresh") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { refreshToken?: string };
      refreshes.push(String(body.refreshToken));
      return jsonResponse(refreshedAccount("access-renewed", "refresh-2", 600));
    }
    if (bearerToken(init) === "access-expired") {
      return jsonResponse({ error: { code: "expired", message: "expired access token" } }, 401);
    }
    return jsonResponse(okBody(path, "Renewed User", 600));
  }) as typeof fetch;

  const onAccountChange = (next: UserSession) => { changes.push(next); };
  const onSignOut = () => { signOuts += 1; };

  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(<AccountPage account={staleAccount} onAccountChange={onAccountChange} onSignOut={onSignOut} />);
  });
  await waitFor(() => changes.length === 1);

  assert.equal(signOuts, 0);
  assert.deepEqual(refreshes, ["refresh-1"], "the rejected request's token decides the forced refresh");
  assert.equal(changes[0]?.accessToken, "access-renewed");
  assert.equal(changes[0]?.refreshToken, "refresh-2");
  const stored = JSON.parse(store.get(SESSION_KEY) ?? "{}") as { accessToken?: string; refreshToken?: string };
  assert.equal(stored.accessToken, "access-renewed");
  assert.equal(stored.refreshToken, "refresh-2");
  await act(async () => { tree.unmount(); });
});
