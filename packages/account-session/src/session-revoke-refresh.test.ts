// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

/**
 * M02-03 登录续期、退出与设备会话撤销 — 七维回归补充。
 *
 * The real account-session client runs against an owned fetch boundary. These
 * cases focus on the moments a renewal and a sign-out overlap, the refresh
 * boundary itself, and the credential a logout is allowed to present.
 */

import assert from "node:assert/strict";
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { afterEach, test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"],
});
import {
  AccountApiError,
  SESSION_STORAGE_KEY,
  clearSession,
  ensureFreshAccountSession,
  fetchAccountMe,
  parseSession,
  readSession,
  refreshAccountSession,
  revokeAccountSession,
  saveSession,
  sessionNeedsRefresh,
  sessionRefreshDelayMs,
  startSessionRefreshLoop,
  type AccountSession,
  type UserSession,
} from "./index.js";

const originalFetch = globalThis.fetch;
const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const settle = async (): Promise<void> => { for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
  else delete (globalThis as { localStorage?: unknown }).localStorage;
});

function memoryStorage(): Map<string, string> {
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
      removeItem: (key: string) => { values.delete(key); },
    },
  });
  return values;
}

function localSession(overrides: Partial<UserSession> = {}): UserSession {
  return {
    userId: 7,
    openId: "owned-open-id",
    displayName: "Owned researcher",
    accessToken: "old-access",
    refreshToken: "old-refresh",
    accessExpiresAt: new Date(Date.now() - 60_000).toISOString(),
    balanceCredits: 12.5,
    createdAt: "2026-01-02T03:04:05.000Z",
    isNewUser: false,
    ...overrides,
  };
}

function rotatedSession(overrides: Partial<AccountSession> = {}): AccountSession {
  return {
    accessToken: "new-access",
    accessExpiresIn: 900,
    refreshToken: "new-refresh",
    refreshExpiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    isNewUser: false,
    user: {
      id: 7, openid: "owned-open-id", openidTail: "open-id", displayName: "Owned researcher",
      avatarUrl: null, email: null, status: 0, createdAt: "2026-01-02T03:04:05.000Z", lastLoginAt: null,
    },
    credit: {
      balance: 12500, balanceCredits: 12.5, frozen: 0, frozenCredits: 0, totalEarned: 12500,
      totalEarnedCredits: 12.5, totalSpent: 0, totalSpentCredits: 0, updatedAt: null,
    },
    ...overrides,
  };
}

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json" },
});

test("M02-03 正｜after renewal the rotated access token authorizes the next profile read and logout", async () => {
  memoryStorage();
  const old = localSession();
  saveSession(old);
  const rows: Array<{ method: string; path: string; authorization: string | null }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const authorization = new Headers(init?.headers).get("authorization");
    rows.push({ method: init?.method ?? "GET", path: url.pathname, authorization });
    if (url.pathname === "/v1/auth/refresh") return json(rotatedSession());
    if (url.pathname === "/v1/me") return json({
      user: rotatedSession().user, credit: rotatedSession().credit,
      currentSessionId: "session-owned", onlineSessions: 1, activeSessions: 1,
    });
    if (url.pathname === "/v1/auth/logout") return json({ ok: true });
    return json({ error: { message: "unexpected route" } }, 404);
  }) as typeof fetch;
  const options = { baseUrl: "https://accounts.example.test" };

  const renewed = await ensureFreshAccountSession(old, options);
  assert.equal(renewed?.accessToken, "new-access");
  const profile = await fetchAccountMe(renewed!.accessToken, options);
  assert.equal(profile.currentSessionId, "session-owned");
  await revokeAccountSession(renewed!.accessToken, options);

  assert.deepEqual(rows, [
    { method: "POST", path: "/v1/auth/refresh", authorization: null },
    { method: "GET", path: "/v1/me", authorization: "Bearer new-access" },
    { method: "POST", path: "/v1/auth/logout", authorization: "Bearer new-access" },
  ]);
});

test("M02-03 态｜after local sign-out has completed, an old candidate cannot start a refresh or restore identity", async () => {
  const values = memoryStorage();
  const old = localSession();
  saveSession(old);
  clearSession();
  assert.equal(readSession(), undefined);
  assert.equal(values.has(SESSION_STORAGE_KEY), false);
  let requests = 0;
  globalThis.fetch = (async () => { requests += 1; return json(rotatedSession()); }) as typeof fetch;

  assert.equal(await ensureFreshAccountSession(old, { baseUrl: "https://accounts.example.test", force: { rejectedAccessToken: "old-access" } }), undefined);
  assert.equal(requests, 0, "a signed-out device does not spend its former refresh token");
  assert.equal(readSession(), undefined);
});

test("M02-03 边｜the refresh-skew boundary is inclusive, one millisecond earlier is still fresh, and an unreadable expiry fails toward refresh", () => {
  const now = Date.parse("2026-12-28T00:00:00.000Z");
  const exact = localSession({ accessExpiresAt: new Date(now + 60_000).toISOString() });
  assert.equal(sessionNeedsRefresh(exact, now), true, "exactly sixty seconds before expiry is already due");
  assert.equal(sessionRefreshDelayMs(exact, now), 0);
  const earlier = localSession({ accessExpiresAt: new Date(now + 60_001).toISOString() });
  assert.equal(sessionNeedsRefresh(earlier, now), false);
  assert.equal(sessionRefreshDelayMs(earlier, now), 1);
  const malformedClock = localSession({ accessExpiresAt: "not-an-instant" });
  assert.equal(sessionNeedsRefresh(malformedClock, now), true);
  assert.equal(sessionRefreshDelayMs(malformedClock, now), 0);
  assert.equal(parseSession(JSON.stringify({ ...localSession(), userId: 7.5 })), undefined);
  assert.equal(parseSession(JSON.stringify({ ...localSession(), accessExpiresAt: "not-an-instant" })), undefined);
});

test("M02-03 并｜a renewal that settles after the refresh loop stopped delivers nothing and arms no further timer", async () => {
  memoryStorage();
  const old = localSession();
  let release!: (value: UserSession | undefined) => void;
  const pending = new Promise<UserSession | undefined>((resolve) => { release = resolve; });
  const adopted: UserSession[] = [];
  let ensureCalls = 0;
  let timersArmed = 0;
  const loop = startSessionRefreshLoop({
    session: old,
    ensureFresh: () => { ensureCalls += 1; return pending; },
    onSession: (session) => { adopted.push(session); },
    now: () => Date.now(),
    setTimer: () => { timersArmed += 1; return timersArmed; },
    clearTimer: () => {},
  });
  loop.wake();
  await settle();
  assert.equal(ensureCalls, 1);
  assert.equal(timersArmed, 1, "only the initial scheduled attempt exists while the wake attempt is in flight");
  loop.stop();
  release(localSession({ accessToken: "late-access", refreshToken: "late-refresh", accessExpiresAt: new Date(Date.now() + 3_600_000).toISOString() }));
  await settle();
  assert.deepEqual(adopted, [], "the stopped loop never hands a late rotation to the UI");
  assert.equal(timersArmed, 1, "the finally branch does not reschedule a stopped loop");
});

test("M02-03 故｜a transport failure while logging out is distinct from refusal, keeps the local record for retry, and a reconnect succeeds", async () => {
  memoryStorage();
  const current = localSession({ accessExpiresAt: new Date(Date.now() + 3_600_000).toISOString() });
  saveSession(current);
  let attempts = 0;
  globalThis.fetch = (async () => {
    attempts += 1;
    if (attempts === 1) throw new TypeError("fetch failed: network down");
    return json({ ok: true });
  }) as typeof fetch;
  const options = { baseUrl: "https://accounts.example.test" };

  await assert.rejects(revokeAccountSession(current.accessToken, options), (error: unknown) => {
    assert.ok(error instanceof AccountApiError);
    assert.equal(error.status, 0);
    assert.equal(error.code, "network_error");
    assert.equal(error.denied, false, "an outage must not be mistaken for a revoked credential");
    return true;
  });
  assert.deepEqual(readSession(), current, "the caller still owns the local record and can decide to retry or clear it");

  await revokeAccountSession(current.accessToken, options);
  assert.equal(attempts, 2);
  assert.deepEqual(readSession(), current, "server revocation alone does not silently mutate storage; the caller clears it");
});

test("M02-03 权｜logout presents only the current bearer, never the refresh token, and surfaces a denial with its classification", async () => {
  const requests: Array<{ url: string; method?: string; authorization: string | null; body: unknown }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(input), method: init?.method, authorization: new Headers(init?.headers).get("authorization"), body: init?.body });
    return json({ error: { code: "session_revoked", message: "already ended" } }, 401);
  }) as typeof fetch;

  await assert.rejects(revokeAccountSession("access-only-secret", { baseUrl: "https://accounts.example.test" }), (error: unknown) => {
    assert.ok(error instanceof AccountApiError);
    assert.equal(error.status, 401);
    assert.equal(error.code, "session_revoked");
    assert.equal(error.denied, true);
    return true;
  });
  assert.deepEqual(requests, [{ url: "https://accounts.example.test/v1/auth/logout", method: "POST", authorization: "Bearer access-only-secret", body: undefined }]);
  assert.ok(!JSON.stringify(requests).includes("refresh"), "the refresh credential is never attached to logout");
});

test("M02-03 存｜a successful rotation is persisted before it returns, and another caller holding the stale record adopts it without replaying refresh", async () => {
  const values = memoryStorage();
  const old = localSession();
  saveSession(old);
  let refreshes = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    assert.equal(new URL(String(input)).pathname, "/v1/auth/refresh");
    assert.deepEqual(JSON.parse(String(init?.body)), { refreshToken: "old-refresh" });
    refreshes += 1;
    return json(rotatedSession());
  }) as typeof fetch;
  const options = { baseUrl: "https://accounts.example.test" };

  const renewed = await ensureFreshAccountSession(old, options);
  assert.equal(renewed?.refreshToken, "new-refresh");
  const persisted = readSession();
  assert.equal(persisted?.accessToken, "new-access");
  assert.equal(persisted?.refreshToken, "new-refresh");
  assert.equal(persisted?.isNewUser, false);
  assert.equal(JSON.parse(values.get(SESSION_STORAGE_KEY)!).refreshToken, "new-refresh");

  const adopted = await ensureFreshAccountSession(old, options);
  assert.equal(adopted?.refreshToken, "new-refresh");
  assert.equal(refreshes, 1, "the stale caller adopts the one durable rotation instead of replaying the spent token");
  const direct = await refreshAccountSession("old-refresh", {
    baseUrl: "https://accounts.example.test",
    fetchImpl: (async () => json(rotatedSession())) as typeof fetch,
  });
  assert.equal(direct.isNewUser, false);
});
