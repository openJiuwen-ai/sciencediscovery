// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import {
  AccountApiError, accountSessionToUserSession, clearSession, ensureFreshAccountSession,
  exchangeTicket, fetchAccountMe, huaweiSignInUrl, readSession, revokeAccountSession, saveSession,
  type AccountSession, type ReadableStorage, type UserSession,
} from "./index.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:none"],
});

const createdAt = "2026-01-02T00:00:00.000Z";

function session(accessToken: string, refreshToken: string, overrides: Partial<AccountSession> = {}): AccountSession {
  return {
    accessToken, refreshToken, accessExpiresIn: 3600, refreshExpiresAt: "2027-01-02T00:00:00.000Z", isNewUser: true,
    user: {
      id: 61, openid: "owned-account-id", openidTail: "t-id", displayName: "Owned researcher",
      avatarUrl: null, email: "owned@example.test", status: 0, createdAt, lastLoginAt: null,
    },
    credit: {
      balance: 1750, balanceCredits: 1.75, frozen: 0, frozenCredits: 0, totalEarned: 1750,
      totalEarnedCredits: 1.75, totalSpent: 0, totalSpentCredits: 0, updatedAt: null,
    },
    ...overrides,
  };
}

type RequestRow = { method: string | undefined; path: string | undefined; authorization: string | undefined; body: unknown };
type Reply = { status?: number; body?: unknown; reset?: true };

async function fixture(t: TestContext, handle: (request: RequestRow) => Reply | Promise<Reply>) {
  const directory = await mkdtemp(join(tmpdir(), "sd-account-http-"));
  const file = join(directory, "shell-session.json");
  const storage: ReadableStorage = {
    getItem: () => existsSync(file) ? readFileSync(file, "utf8") : null,
    setItem: (_key, value) => writeFileSync(file, value, "utf8"),
    removeItem: () => rmSync(file, { force: true }),
  };
  const global = globalThis as typeof globalThis & { sdShell?: { accountSessionStorage: ReadableStorage } };
  const prior = Object.getOwnPropertyDescriptor(global, "sdShell");
  Object.defineProperty(global, "sdShell", { configurable: true, value: { accountSessionStorage: storage } });
  const requests: RequestRow[] = [];
  const server = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks).toString("utf8");
      const row = { method: request.method, path: request.url, authorization: request.headers.authorization,
        body: body ? JSON.parse(body) as unknown : null };
      requests.push(row);
      const answer = await handle(row);
      if (answer.reset) {
        response.destroy();
        return;
      }
      response.writeHead(answer.status ?? 200, { "content-type": "application/json" });
      response.end(JSON.stringify(answer.body));
    } catch (error) {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: String(error) } }));
    }
  });
  const closed = () => new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
  t.after(async () => {
    if (prior) Object.defineProperty(global, "sdShell", prior);
    else delete global.sdShell;
    await closed();
    await rm(directory, { recursive: true, force: true });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { file, requests, options: { baseUrl: ` ${origin}/account/ ` }, origin };
}

function saveExpired(account = session("old-access", "old-refresh")) {
  const previous = accountSessionToUserSession(account, undefined, "Fallback researcher", Date.now() - 3_700_000);
  saveSession(previous);
  return previous;
}

async function rejected(operation: Promise<unknown>, status: number, code: string | undefined) {
  await assert.rejects(operation, (error: unknown) => {
    assert.ok(error instanceof AccountApiError);
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    assert.equal(error.denied, status === 401 || status === 403);
    return true;
  });
}

test("the Desktop account workflow sends the exact callback URL and one-time ticket and reads the stored authenticated profile", async t => {
  const account = session("ticket-access", "ticket-refresh");
  const f = await fixture(t, row => {
    if (row.path === "/account/v1/auth/ticket") return { body: account };
    return { body: { user: account.user, credit: account.credit, currentSessionId: "owned-session", onlineSessions: 1, activeSessions: 1 } };
  });
  const callback = "http://127.0.0.1:3210/finish?return=报告&from=desktop#profile";
  const start = new URL(huaweiSignInUrl(callback, f.options));
  assert.equal(start.origin, f.origin);
  assert.equal(start.pathname, "/account/v1/auth/huawei/start");
  assert.deepEqual([...start.searchParams], [["returnUrl", callback]]);
  const result = await exchangeTicket("owned ticket +/", f.options);
  assert.equal(result.isNewUser, true);
  saveSession(accountSessionToUserSession(result));
  const saved = readSession();
  assert.ok(saved);
  assert.equal(saved.balanceCredits, 1.75);
  const profile = await fetchAccountMe(saved.accessToken, f.options);
  assert.equal(profile.currentSessionId, "owned-session");
  assert.deepEqual(f.requests, [
    { method: "POST", path: "/account/v1/auth/ticket", authorization: undefined, body: { ticket: "owned ticket +/" } },
    { method: "GET", path: "/account/v1/me", authorization: "Bearer ticket-access", body: null },
  ]);
});

test("older account services omitting the new-user field still allow a usable returning session", async t => {
  const { isNewUser: _omitted, ...account } = session("returning-access", "returning-refresh");
  const f = await fixture(t, () => ({ body: account }));
  const response = await exchangeTicket("returning account ticket", f.options);
  assert.equal(response.isNewUser, false);
  saveSession(accountSessionToUserSession(response));
  assert.equal(readSession()?.accessToken, "returning-access");
  assert.equal(readSession()?.isNewUser, false);
});

test("a near-expiry account rotates credentials on the real HTTP path before the first new profile request", async t => {
  const account = session("access-after-rotation", "refresh-after-rotation");
  const f = await fixture(t, row => ({ body: row.method === "POST"
    ? account : { user: account.user, credit: account.credit, currentSessionId: "owned-after-rotation" } }));
  const early = accountSessionToUserSession(session("early-access", "early-refresh", { accessExpiresIn: 45 }));
  saveSession(early);
  const renewed = await ensureFreshAccountSession(early, f.options);
  assert.ok(renewed);
  const loaded = readSession();
  assert.equal(loaded?.refreshToken, "refresh-after-rotation");
  assert.equal(loaded?.isNewUser, false);
  assert.equal((await fetchAccountMe(renewed.accessToken, f.options)).currentSessionId, "owned-after-rotation");
  assert.deepEqual(f.requests.map(row => [row.path, row.body, row.authorization]), [
    ["/account/v1/auth/refresh", { refreshToken: "early-refresh" }, undefined],
    ["/account/v1/me", null, "Bearer access-after-rotation"],
  ]);
});

test("simultaneous Desktop refresh calls share a single in-flight credential rotation and durable result", async t => {
  const f = await fixture(t, () => ({ body: session("burst-access", "burst-refresh") }));
  const old = saveExpired();
  const results = await Promise.all(Array.from({ length: 8 }, () => ensureFreshAccountSession(old, f.options)));
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.requests[0]?.body, { refreshToken: old.refreshToken });
  assert.ok(results.every(item => item?.accessToken === "burst-access" && item.refreshToken === "burst-refresh"));
  assert.equal(readSession()?.accessToken, "burst-access");
  assert.equal(readSession()?.refreshToken, "burst-refresh");
});

test("a stale tab hint reuses a freshly persisted rotation rather than replaying a superseded refresh token", async t => {
  const f = await fixture(t, () => ({ body: session("fresh-tab-access", "fresh-tab-refresh") }));
  const stale = saveExpired();
  const fresh = await ensureFreshAccountSession(stale, f.options);
  const received = await ensureFreshAccountSession(stale, f.options);
  assert.ok(fresh);
  assert.equal(received?.accessToken, "fresh-tab-access");
  assert.equal(received?.refreshToken, "fresh-tab-refresh");
  assert.equal(f.requests.length, 1);
});

test("a temporary service outage retains the stored credentials and the next refresh can claim the rotated session", async t => {
  let attempts = 0;
  const f = await fixture(t, () => ++attempts === 1
    ? { status: 503, body: { error: { code: "maintenance", message: "Owned service maintenance" } } }
    : { body: session("after-maintenance", "maintenance-refresh") });
  const old = saveExpired();
  await rejected(ensureFreshAccountSession(old, f.options), 503, "maintenance");
  assert.equal(readSession()?.refreshToken, old.refreshToken);
  const renewed = await ensureFreshAccountSession(old, f.options);
  assert.equal(renewed?.accessToken, "after-maintenance");
  assert.deepEqual(f.requests.map(row => row.body), [{ refreshToken: old.refreshToken }, { refreshToken: old.refreshToken }]);
});

test("a transport reset is distinguished from credential refusal and a later request can complete the same rotation", async t => {
  let attempts = 0;
  const f = await fixture(t, () => ++attempts === 1 ? { reset: true } : { body: session("after-reset", "reset-refresh") });
  const old = saveExpired();
  await rejected(ensureFreshAccountSession(old, f.options), 0, "network_error");
  assert.equal(readSession()?.accessToken, old.accessToken);
  const next = await ensureFreshAccountSession(old, f.options);
  assert.equal(next?.accessToken, "after-reset");
  assert.equal(f.requests.length, 2);
});

test("a denied refresh keeps its account error classification so the caller can clear the selected local session", async t => {
  const f = await fixture(t, () => ({ status: 403, body: { error: { code: "account_restricted", message: "Owned restriction" } } }));
  const old = saveExpired();
  await rejected(ensureFreshAccountSession(old, f.options), 403, "account_restricted");
  clearSession();
  assert.equal(readSession(), undefined);
  assert.equal(existsSync(f.file), false);
  assert.equal(await ensureFreshAccountSession(old, f.options), undefined);
  assert.equal(f.requests.length, 1);
});

test("an in-flight refresh answered after sign-out does not restore the cleared Desktop session", async t => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const f = await fixture(t, async row => {
    if (row.path === "/account/v1/auth/refresh") {
      await gate;
      return { body: session("late-access", "late-refresh") };
    }
    return { status: 404, body: { error: { code: "not_found" } } };
  });
  const old = saveExpired();
  const pending = ensureFreshAccountSession(old, f.options);
  try {
    while (f.requests.length === 0) await new Promise(resolve => setImmediate(resolve));
    clearSession();
    assert.equal(existsSync(f.file), false);
  } finally {
    release();
  }
  assert.equal(await pending, undefined);
  assert.equal(readSession(), undefined);
  assert.equal(existsSync(f.file), false);
});

test("a late refresh cannot overwrite the Desktop session saved for the next account", async t => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const f = await fixture(t, async row => {
    if (row.path === "/account/v1/auth/refresh") {
      await gate;
      return { body: session("old-late-access", "old-late-refresh") };
    }
    return { status: 404, body: { error: { code: "not_found" } } };
  });
  const old = saveExpired(session("old-access", "old-refresh"));
  const fresh = accountSessionToUserSession(session("new-access", "new-refresh", {
    user: {
      id: 62, openid: "next-account-id", openidTail: "t-next", displayName: "Next researcher",
      avatarUrl: null, email: "next@example.test", status: 0, createdAt, lastLoginAt: null,
    },
  }));
  const pending = ensureFreshAccountSession(old, f.options);
  try {
    while (f.requests.length === 0) await new Promise(resolve => setImmediate(resolve));
    clearSession();
    saveSession(fresh);
    assert.equal(readSession()?.userId, 62);
    assert.equal(readSession()?.refreshToken, "new-refresh");
  } finally {
    release();
  }
  assert.equal(await pending, undefined);
  assert.equal(readSession()?.userId, 62);
  assert.equal(readSession()?.accessToken, "new-access");
  assert.equal(readSession()?.refreshToken, "new-refresh");
});

test("logout sends only the current bearer credential and makes the same remote profile session unavailable", async t => {
  const account = session("logout-access", "logout-refresh");
  let revoked = false;
  const f = await fixture(t, row => {
    if (row.path === "/account/v1/auth/logout") {
      revoked = row.authorization === "Bearer logout-access";
      return { body: { ok: revoked } };
    }
    if (revoked) return { status: 401, body: { error: { code: "session_revoked" } } };
    return { body: { user: account.user, credit: account.credit } };
  });
  const local: UserSession = accountSessionToUserSession(account);
  saveSession(local);
  assert.deepEqual((await fetchAccountMe(local.accessToken, f.options)).credit, account.credit);
  await revokeAccountSession(local.accessToken, f.options);
  clearSession();
  await rejected(fetchAccountMe(local.accessToken, f.options), 401, "session_revoked");
  assert.equal(existsSync(f.file), false);
  assert.deepEqual(f.requests[1], { method: "POST", path: "/account/v1/auth/logout", authorization: "Bearer logout-access", body: null });
});
