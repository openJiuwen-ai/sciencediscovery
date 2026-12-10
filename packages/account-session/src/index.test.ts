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

import assert from "node:assert/strict";

import { createTest } from "../../../test/support/tagged/compat.mjs";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"] });

import {
  AccountApiError,
  SESSION_STORAGE_KEY,
  accountSessionToUserSession,
  clearSession,
  ensureFreshAccountSession,
  parseSession,
  readSession,
  saveSession,
  sessionNeedsRefresh,
  sessionRefreshDelayMs,
  type AccountSession,
  type UserSession,
} from "./index.js";

const NOW = Date.parse("2026-11-21T00:00:00Z");

function session(overrides: Partial<UserSession> = {}): UserSession {
  return {
    userId: 7,
    openId: "openid",
    displayName: "测试用户",
    accessToken: "access",
    refreshToken: "refresh",
    accessExpiresAt: new Date(NOW + 3600_000).toISOString(),
    balanceCredits: 797,
    createdAt: "2026-10-19T00:00:00Z",
    isNewUser: false,
    ...overrides,
  };
}

/** A session the local clock still considers valid right now. The suite runs
 *  long after NOW, so the absolute fixture above would already be expired and
 *  a forced-refresh test could pass without bypassing the clock at all. */
function futureSession(overrides: Partial<UserSession> = {}): UserSession {
  return session({
    accessExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    ...overrides,
  });
}

function accountSession(overrides: Partial<AccountSession> = {}): AccountSession {
  return {
    accessToken: "access-2",
    accessExpiresIn: 3600,
    refreshToken: "refresh-2",
    refreshExpiresAt: new Date(NOW + 30 * 86_400_000).toISOString(),
    isNewUser: false,
    user: {
      id: 7,
      openid: "openid",
      openidTail: "1234",
      displayName: null,
      avatarUrl: null,
      email: null,
      status: 0,
      createdAt: "2026-10-19T00:00:00Z",
      lastLoginAt: null,
    },
    credit: {
      balance: 797000,
      balanceCredits: 797,
      frozen: 0,
      frozenCredits: 0,
      totalEarned: 900000,
      totalEarnedCredits: 900,
      totalSpent: 103000,
      totalSpentCredits: 103,
      updatedAt: null,
    },
    ...overrides,
  };
}

test("a stored session round-trips, and one without its refresh token is discarded", () => {
  const stored = session();
  assert.deepEqual(parseSession(JSON.stringify(stored)), stored);
  assert.equal(parseSession(JSON.stringify({ ...stored, refreshToken: "" })), undefined);
  assert.equal(parseSession("not json"), undefined);
});

test("a session is refreshed before the access token expires, not after", () => {
  const stored = session();
  assert.equal(sessionNeedsRefresh(stored, NOW), false);
  assert.equal(sessionNeedsRefresh(stored, NOW + 3600_000 - 59_000), true);
  assert.equal(sessionRefreshDelayMs(stored, NOW), 3540_000);
  assert.equal(sessionRefreshDelayMs(stored, NOW + 3600_000), 0);
});

test("a server session keeps the local display name and takes the server's credential", () => {
  const previous = session({ displayName: "本地昵称" });
  const next = accountSessionToUserSession(accountSession(), previous, "默认", NOW);
  assert.equal(next.displayName, "本地昵称");
  assert.equal(next.accessToken, "access-2");
  assert.equal(next.refreshToken, "refresh-2");
  assert.equal(next.accessExpiresAt, new Date(NOW + 3600_000).toISOString());
  assert.equal(next.balanceCredits, 797);
});

test("the desktop shell's storage keeps the refresh token out of localStorage", () => {
  const writes: Array<[string, string]> = [];
  const localWrites: string[] = [];
  const shell = {
    store: new Map<string, string>(),
    getItem(key: string): string | null { return this.store.get(key) ?? null; },
    setItem(key: string, value: string): void { writes.push([key, value]); this.store.set(key, value); },
    removeItem(key: string): void { this.store.delete(key); },
  };
  const globals = globalThis as { sdShell?: unknown; localStorage?: unknown };
  globals.localStorage = {
    getItem: () => null,
    setItem: (_key: string, value: string) => { localWrites.push(value); },
    removeItem: () => {},
  };
  globals.sdShell = { accountSessionStorage: shell };
  try {
    const stored = session();
    saveSession(stored);
    assert.equal(localWrites.length, 0);
    assert.equal(writes.length, 1);
    assert.equal(writes[0]![0], SESSION_STORAGE_KEY);
    assert.deepEqual(readSession(), stored);
    clearSession();
    assert.equal(readSession(), undefined);
  } finally {
    delete globals.sdShell;
    delete globals.localStorage;
  }
});

/** A storage stand-in so the refresh functions can read what they wrote. */
function memoryStorage(): Map<string, string> {
  const store = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    removeItem: (key: string) => void store.delete(key),
    setItem: (key: string, value: string) => void store.set(key, value),
  };
  return store;
}

function accountFetch(
  onRefresh: (refreshToken: string) => void,
  next: AccountSession = accountSession(),
): typeof fetch {
  return (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { refreshToken?: string };
    onRefresh(String(body.refreshToken));
    return new Response(JSON.stringify(next), {
      headers: { "content-type": "application/json" },
      status: 200,
    });
  }) as typeof fetch;
}

test("a rejected access token is refreshed even while the local clock still calls it valid", async () => {
  memoryStorage();
  const rejected = futureSession({ accessToken: "rejected-access", refreshToken: "refresh-1" });
  assert.equal(sessionNeedsRefresh(rejected), false, "the fixture must still look valid to the clock");
  saveSession(rejected);
  let refreshes = 0;
  const fetchImpl = accountFetch((refreshToken) => {
    refreshes += 1;
    assert.equal(refreshToken, "refresh-1");
  });

  // Control: the same valid clock with no rejection refreshes nothing.
  const unforced = await ensureFreshAccountSession(rejected, {
    baseUrl: "https://accounts.example.test",
    fetchImpl,
  });
  assert.equal(refreshes, 0, "a valid local clock must not refresh on its own");
  assert.equal(unforced?.accessToken, "rejected-access");

  const forced = await ensureFreshAccountSession(rejected, {
    baseUrl: "https://accounts.example.test",
    fetchImpl,
    force: { rejectedAccessToken: "rejected-access" },
  });

  assert.equal(refreshes, 1, "the rejected token must be refreshed despite the clock");
  assert.equal(forced?.accessToken, "access-2");
  assert.equal(forced?.refreshToken, "refresh-2");
  assert.equal(readSession()?.accessToken, "access-2", "the rotated session is stored");
});

test("concurrent forced refreshes spend the refresh token once", async () => {
  memoryStorage();
  const rejected = futureSession({ accessToken: "rejected-access", refreshToken: "refresh-1" });
  saveSession(rejected);
  let refreshes = 0;
  const fetchImpl = accountFetch(() => {
    refreshes += 1;
  });

  const [first, second] = await Promise.all([
    ensureFreshAccountSession(rejected, {
      baseUrl: "https://accounts.example.test",
      fetchImpl,
      force: { rejectedAccessToken: "rejected-access" },
    }),
    ensureFreshAccountSession(rejected, {
      baseUrl: "https://accounts.example.test",
      fetchImpl,
      force: { rejectedAccessToken: "rejected-access" },
    }),
  ]);

  assert.equal(refreshes, 1, "a replayed refresh token would end the session server-side");
  assert.equal(first?.accessToken, "access-2");
  assert.equal(second?.accessToken, "access-2");
});

test("a forced refresh whose token was already rotated adopts the newer session instead of replaying", async () => {
  memoryStorage();
  const rotated = futureSession({ accessToken: "fresh-access", refreshToken: "refresh-2" });
  saveSession(rotated);
  const rejected = futureSession({ accessToken: "rejected-access", refreshToken: "refresh-1" });
  let refreshes = 0;

  const next = await ensureFreshAccountSession(rejected, {
    baseUrl: "https://accounts.example.test",
    fetchImpl: accountFetch(() => {
      refreshes += 1;
    }),
    force: { rejectedAccessToken: "rejected-access" },
  });

  assert.equal(refreshes, 0, "another rotation must not be replayed");
  assert.equal(next?.accessToken, "fresh-access");
  assert.equal(next?.refreshToken, "refresh-2");
});

test("a refresh that outlives its bound fails as unreachable and does not wedge the lock", async () => {
  memoryStorage();
  const stored = session({ accessExpiresAt: new Date(Date.now() - 1_000).toISOString() });
  saveSession(stored);
  const hang = ((_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
  })) as typeof fetch;

  // AbortSignal.timeout's own timer is unref'd; keep the loop alive so the
  // bound is what ends the wait, not the test runner exiting.
  const keepAlive = setInterval(() => undefined, 10);
  try {
    await assert.rejects(
      ensureFreshAccountSession(stored, { baseUrl: "https://accounts.example.test", fetchImpl: hang, timeoutMs: 20 }),
      (error: unknown) => error instanceof AccountApiError && error.status === 0,
    );
  } finally {
    clearInterval(keepAlive);
  }

  // The timeout released the refresh path: the next call refreshes normally.
  const next = await ensureFreshAccountSession(stored, {
    baseUrl: "https://accounts.example.test",
    fetchImpl: accountFetch(() => undefined),
  });
  assert.equal(next?.accessToken, "access-2");
  assert.equal(next?.refreshToken, "refresh-2");
});

test("a refresh refused after another window rotated adopts that window's session", async () => {
  memoryStorage();
  const stale = futureSession({ accessToken: "stale-access", refreshToken: "refresh-1" });
  saveSession(stale);
  const rotated = futureSession({ accessToken: "fresh-access", refreshToken: "refresh-2" });
  const fetchImpl = (async () => {
    // The other window finishes its refresh first and stores the rotation.
    saveSession(rotated);
    return new Response(JSON.stringify({ error: { code: "refresh_retried", message: "refresh token already rotated" } }), {
      headers: { "content-type": "application/json" },
      status: 401,
    });
  }) as typeof fetch;

  const next = await ensureFreshAccountSession(stale, {
    baseUrl: "https://accounts.example.test",
    fetchImpl,
    force: { rejectedAccessToken: "stale-access" },
  });

  assert.equal(next?.accessToken, "fresh-access");
  assert.equal(next?.refreshToken, "refresh-2");
});

test("a refused refresh with no stored rotation is still a denial", async () => {
  memoryStorage();
  const stale = futureSession({ accessToken: "stale-access", refreshToken: "refresh-1" });
  saveSession(stale);
  const fetchImpl = (async () => new Response(JSON.stringify({ error: { code: "refresh_retried" } }), {
    headers: { "content-type": "application/json" },
    status: 401,
  })) as typeof fetch;

  await assert.rejects(
    ensureFreshAccountSession(stale, {
      baseUrl: "https://accounts.example.test",
      fetchImpl,
      force: { rejectedAccessToken: "stale-access" },
    }),
    (error: unknown) => error instanceof AccountApiError && error.denied,
  );
});
