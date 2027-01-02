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
  WAKE_ACCOUNT_REQUEST_TIMEOUT_MS,
  WAKE_RECOVERY_BUDGET_MS,
  WAKE_RETRY_DELAYS_MS,
  accountSessionToUserSession,
  clearSession,
  ensureFreshAccountSession,
  isWakeTimerJump,
  parseSession,
  readSession,
  saveSession,
  sessionNeedsRefresh,
  sessionRefreshDelayMs,
  startSessionRefreshLoop,
  wakeRefreshDelayMs,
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

test("a timer that fires far past its deadline is a frozen-process wake-up", () => {
  const expectedAt = NOW;
  // Ordinary timer jitter is not a wake-up.
  assert.equal(isWakeTimerJump(expectedAt, NOW + 5_000), false);
  assert.equal(isWakeTimerJump(expectedAt, NOW + 15_000), false);
  // Sleeping/suspending the machine lands here.
  assert.equal(isWakeTimerJump(expectedAt, NOW + 15_001), true);
  assert.equal(isWakeTimerJump(expectedAt, NOW + 8 * 3600_000), true);
});

test("a wake-up renewal that never reached the service retries quickly", () => {
  assert.deepEqual([...WAKE_RETRY_DELAYS_MS], [1_000, 2_000, 4_000]);
  assert.equal(wakeRefreshDelayMs(0, 30_000), 1_000);
  assert.equal(wakeRefreshDelayMs(1, 30_000), 2_000);
  assert.equal(wakeRefreshDelayMs(2, 30_000), 4_000);
  // Exhausted: the caller's normal backoff wins.
  assert.equal(wakeRefreshDelayMs(3, 30_000), 30_000);
});

test("the wake-up budget covers every gap plus one full attempt inside the server's wait", () => {
  // A run rejected with the expired token waits this long for the client to
  // write a renewed one (services/api's EXPIRED_BEARER_WAIT_MS); a renewal that
  // lands later only reaches the run after its next request.
  const serverWaitMs = 20_000;
  // The client budget must stay strictly below it: the server's clock starts at
  // the 401, which can precede the wake signal, and it polls every 500ms.
  assert.ok(WAKE_RECOVERY_BUDGET_MS < serverWaitMs,
    `the client budget must leave margin inside ${serverWaitMs} ms, got ${WAKE_RECOVERY_BUDGET_MS}`);
  // Retried attempts fail before their timeout (a timeout is never retried),
  // so the worst case is every gap plus one last attempt that runs to its full
  // timeout; the loop caps that attempt by the budget that is left anyway.
  const worstCaseMs = WAKE_RETRY_DELAYS_MS.reduce((total, delay) => total + delay, 0)
    + WAKE_ACCOUNT_REQUEST_TIMEOUT_MS;
  assert.ok(worstCaseMs <= WAKE_RECOVERY_BUDGET_MS,
    `every gap plus one full attempt must end inside ${WAKE_RECOVERY_BUDGET_MS} ms, got ${worstCaseMs}`);
});

test("the budget leaves room for the wake lag, the provider write-back and the poll", () => {
  // The shell's resume/unlock event can arrive up to ~1.5s after the run's
  // request was already rejected; the renderer then writes the renewed token
  // back to the provider (model list + update) before the server's 500ms poll
  // can see it. All of that shares the server's 20s window with the renewals.
  const wakeSignalLagMs = 1_500;
  const providerWriteBackMs = 2_500;
  const serverPollMs = 500;
  const totalMs = WAKE_RECOVERY_BUDGET_MS + wakeSignalLagMs + providerWriteBackMs + serverPollMs;
  assert.ok(totalMs <= 20_000,
    `budget ${WAKE_RECOVERY_BUDGET_MS} + lag ${wakeSignalLagMs} + write-back ${providerWriteBackMs} + poll ${serverPollMs} = ${totalMs} must fit the server's 20s wait`);
});

/** Lets the renewal promise chain (then/catch/finally) settle. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

test("a frozen refresh timer renews, retries quickly, then returns to the normal backoff", async () => {
  // Ten minutes past expiry: the machine slept through the access-token TTL.
  const stored = session({ accessExpiresAt: new Date(NOW - 600_000).toISOString() });
  let now = NOW;
  let nextId = 1;
  const timers = new Map<number, { at: number; handler: () => void }>();
  const delays: number[] = [];
  const timeouts: Array<number | undefined> = [];
  const loop = startSessionRefreshLoop({
    session: stored,
    ensureFresh: async (_session, options) => {
      timeouts.push(options?.timeoutMs);
      throw new AccountApiError("offline", 0, "network_error");
    },
    onSession: () => undefined,
    now: () => now,
    setTimer: (handler, delay) => {
      const id = nextId++;
      delays.push(delay);
      timers.set(id, { at: now + delay, handler });
      return id;
    },
    clearTimer: (id) => { timers.delete(id as number); },
  });
  const fire = () => {
    const entry = [...timers.entries()][0];
    assert.ok(entry, "a refresh attempt must be scheduled");
    timers.delete(entry[0]);
    entry[1].handler();
  };

  // An expired session is due immediately.
  assert.deepEqual(delays, [0]);
  // The process was frozen for 30 minutes; the timer fires on wake-up.
  now += 30 * 60_000;
  fire();
  await settle();
  await settle();
  assert.equal(timeouts[0], WAKE_ACCOUNT_REQUEST_TIMEOUT_MS, "a wake-up renewal uses the wake account timeout");
  assert.deepEqual(delays, [0, 1_000]);

  fire();
  await settle();
  await settle();
  assert.deepEqual(delays, [0, 1_000, 2_000]);

  fire();
  await settle();
  await settle();
  assert.deepEqual(delays, [0, 1_000, 2_000, 4_000]);

  // The ladder is exhausted: the ordinary backoff resumes.
  fire();
  await settle();
  await settle();
  assert.deepEqual(delays, [0, 1_000, 2_000, 4_000, 30_000]);
  loop.stop();
});

test("a successful wake-up renewal is stored and resumes the normal schedule", async () => {
  const stored = session({ accessExpiresAt: new Date(NOW - 600_000).toISOString() });
  let now = NOW;
  let nextId = 1;
  const timers = new Map<number, { at: number; handler: () => void }>();
  const delays: number[] = [];
  const adopted: UserSession[] = [];
  const loop = startSessionRefreshLoop({
    session: stored,
    ensureFresh: async () => session({
      accessToken: "renewed",
      // One hour from the wake-up, not from the original fixture time.
      accessExpiresAt: new Date(now + 3600_000).toISOString(),
    }),
    onSession: (next) => adopted.push(next),
    now: () => now,
    setTimer: (handler, delay) => {
      const id = nextId++;
      delays.push(delay);
      timers.set(id, { at: now + delay, handler });
      return id;
    },
    clearTimer: (id) => { timers.delete(id as number); },
  });

  now += 30 * 60_000;
  const entry = [...timers.entries()][0];
  assert.ok(entry);
  timers.delete(entry[0]);
  entry[1].handler();
  await settle();
  await settle();

  assert.deepEqual(adopted.map((next) => next.accessToken), ["renewed"]);
  // No retry after a success: the renewed session's own delay is next.
  assert.equal(delays[delays.length - 1], 3540_000);
  loop.stop();
});

test("stopping the refresh loop cancels the pending timer", () => {
  const stored = session();
  let cleared = 0;
  const loop = startSessionRefreshLoop({
    session: stored,
    ensureFresh: async () => undefined,
    onSession: () => undefined,
    setTimer: () => 7,
    clearTimer: (id) => { assert.equal(id, 7); cleared += 1; },
  });
  loop.stop();
  assert.equal(cleared, 1);
});

test("a wake signal renews now on the short timeout and retries on the ladder", async () => {
  // The timer never fired late here (a platform whose clock excludes suspend):
  // the wake signal is the only trigger, so it must carry the whole wake-up path.
  const stored = session({ accessExpiresAt: new Date(NOW - 600_000).toISOString() });
  let nextId = 1;
  const timers = new Map<number, { handler: () => void }>();
  const delays: number[] = [];
  const timeouts: Array<number | undefined> = [];
  const loop = startSessionRefreshLoop({
    session: stored,
    ensureFresh: async (_session, options) => {
      timeouts.push(options?.timeoutMs);
      throw new AccountApiError("offline", 0, "network_error");
    },
    onSession: () => undefined,
    now: () => NOW,
    setTimer: (handler, delay) => {
      const id = nextId++;
      delays.push(delay);
      timers.set(id, { handler });
      return id;
    },
    clearTimer: (id) => { timers.delete(id as number); },
  });
  const fire = () => {
    const entry = [...timers.entries()][0];
    assert.ok(entry, "a refresh attempt must be scheduled");
    timers.delete(entry[0]);
    entry[1].handler();
  };

  loop.wake();
  await settle();
  await settle();
  assert.equal(timeouts[0], WAKE_ACCOUNT_REQUEST_TIMEOUT_MS, "a wake-signal renewal uses the wake account timeout");
  // The wake signal replaced the pending timer instead of racing it.
  assert.deepEqual(delays, [0, 1_000]);

  fire();
  await settle();
  await settle();
  assert.equal(timeouts[1], WAKE_ACCOUNT_REQUEST_TIMEOUT_MS);
  assert.deepEqual(delays, [0, 1_000, 2_000]);

  fire();
  await settle();
  await settle();
  assert.equal(timeouts[2], WAKE_ACCOUNT_REQUEST_TIMEOUT_MS);
  assert.deepEqual(delays, [0, 1_000, 2_000, 4_000]);

  // The ladder is exhausted: the ordinary backoff resumes.
  fire();
  await settle();
  await settle();
  assert.deepEqual(delays, [0, 1_000, 2_000, 4_000, 30_000]);
  loop.stop();
});

test("a wake-up renewal that timed out is not replayed", async () => {
  // The service may have rotated the single-use refresh token before the
  // response was lost; replaying the old one would end the session.
  const stored = session({ accessExpiresAt: new Date(NOW - 600_000).toISOString() });
  let attempts = 0;
  const delays: number[] = [];
  const loop = startSessionRefreshLoop({
    session: stored,
    ensureFresh: async () => {
      attempts += 1;
      throw new AccountApiError("account service is unreachable", 0, "timeout");
    },
    onSession: () => undefined,
    now: () => NOW,
    setTimer: (_handler, delay) => { delays.push(delay); return 1; },
    clearTimer: () => undefined,
  });

  loop.wake();
  await settle();
  await settle();
  assert.equal(attempts, 1, "a timed-out renewal must not be retried");
  assert.deepEqual(delays, [0, 30_000], "the ordinary backoff resumes instead");
  loop.stop();
});

test("the wake-up budget stops retrying once the server's window is spent", async () => {
  // Each attempt consumes the timeout it was given and then fails in a way
  // that never reached the service, so only the budget can stop the ladder.
  const stored = session({ accessExpiresAt: new Date(NOW - 600_000).toISOString() });
  let now = NOW;
  const timers = new Map<number, { at: number; handler: () => void }>();
  const delays: number[] = [];
  const timeouts: number[] = [];
  let nextId = 1;
  const loop = startSessionRefreshLoop({
    session: stored,
    ensureFresh: async (_session, options) => {
      const timeoutMs = options?.timeoutMs ?? WAKE_ACCOUNT_REQUEST_TIMEOUT_MS;
      timeouts.push(timeoutMs);
      now += timeoutMs;
      throw new AccountApiError("offline", 0, "network_error");
    },
    onSession: () => undefined,
    now: () => now,
    setTimer: (handler, delay) => {
      const id = nextId++;
      delays.push(delay);
      timers.set(id, { at: now + delay, handler });
      return id;
    },
    clearTimer: (id) => { timers.delete(id as number); },
  });
  const fire = () => {
    const entry = [...timers.entries()][0];
    assert.ok(entry);
    timers.delete(entry[0]);
    now = Math.max(now, entry[1].at);
    entry[1].handler();
  };

  // The timer was due 30 minutes ago: this is the frozen-process wake path.
  now += 30 * 60_000;
  const wakeStartedAt = now;
  fire();
  await settle();
  await settle();
  fire();
  await settle();
  await settle();
  // The second attempt was capped by the 6s left in the budget, and the next
  // retry would start past it, so the loop gives up and schedules the backoff.
  assert.deepEqual(timeouts, [8_000, 6_000]);
  assert.deepEqual(delays, [0, 1_000, 30_000]);
  const elapsedMs = now - wakeStartedAt;
  assert.ok(elapsedMs <= WAKE_RECOVERY_BUDGET_MS,
    `the ladder must stop inside ${WAKE_RECOVERY_BUDGET_MS} ms, spent ${elapsedMs} ms`);
  loop.stop();
});

test("a renewal the account service answered with an error is not replayed", async () => {
  // Any HTTP response proves the request arrived; the service may have rotated
  // the single-use refresh token before answering with an error.
  for (const [status, code] of [[503, "unavailable"], [429, "rate_limited"]] as const) {
    const stored = session({ accessExpiresAt: new Date(NOW - 600_000).toISOString() });
    let attempts = 0;
    const delays: number[] = [];
    const loop = startSessionRefreshLoop({
      session: stored,
      ensureFresh: async () => {
        attempts += 1;
        throw new AccountApiError(`account service returned ${status}`, status, code);
      },
      onSession: () => undefined,
      now: () => NOW,
      setTimer: (_handler, delay) => { delays.push(delay); return 1; },
      clearTimer: () => undefined,
    });
    loop.wake();
    await settle();
    await settle();
    assert.equal(attempts, 1, `a ${status} answer must not be retried`);
    assert.deepEqual(delays, [0, 30_000], "the ordinary backoff resumes instead");
    loop.stop();
  }
});

test("a wake signal while a renewal is in flight does not start a second one", async () => {
  const stored = session({ accessExpiresAt: new Date(NOW - 600_000).toISOString() });
  let calls = 0;
  let release: (() => void) | undefined;
  const loop = startSessionRefreshLoop({
    session: stored,
    ensureFresh: () => {
      calls += 1;
      return new Promise<UserSession | undefined>((resolve) => { release = () => resolve(undefined); });
    },
    onSession: () => undefined,
    now: () => NOW,
    setTimer: () => 1,
    clearTimer: () => undefined,
  });

  loop.wake();
  await settle();
  loop.wake();
  await settle();
  assert.equal(calls, 1, "the in-flight renewal is not raced by a second one");

  release?.();
  await settle();
  await settle();
  assert.equal(calls, 1);
  loop.stop();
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

function deferredRefreshFetch(): {
  fetchImpl: typeof fetch;
  started: Promise<void>;
  release: (response: Response) => void;
} {
  let release!: (response: Response) => void;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const fetchImpl = ((_input: string | URL | Request, _init?: RequestInit) => {
    markStarted();
    return new Promise<Response>((resolve) => { release = resolve; });
  }) as typeof fetch;
  return { fetchImpl, started, release: (response) => release(response) };
}

const jsonResponse = (body: unknown): Response => new Response(JSON.stringify(body), {
  headers: { "content-type": "application/json" },
  status: 200,
});

test("a refresh that returns after clearSession is discarded and does not restore the stored session", async () => {
  memoryStorage();
  const expired = session({
    accessToken: "old-access",
    refreshToken: "refresh-1",
    accessExpiresAt: new Date(Date.now() - 60_000).toISOString(),
  });
  saveSession(expired);
  const pendingFetch = deferredRefreshFetch();

  const pending = ensureFreshAccountSession(expired, {
    baseUrl: "https://accounts.example.test",
    fetchImpl: pendingFetch.fetchImpl,
  });
  await pendingFetch.started;
  clearSession();
  assert.equal(readSession(), undefined);
  pendingFetch.release(jsonResponse(accountSession()));

  assert.equal(await pending, undefined, "a late refresh result must be discarded");
  assert.equal(readSession(), undefined, "signing out must not be undone by the late response");
});

test("a late refresh response after sign-out never reaches the refresh loop callback", async () => {
  memoryStorage();
  const expired = session({
    accessToken: "old-access",
    refreshToken: "refresh-1",
    accessExpiresAt: new Date(Date.now() - 60_000).toISOString(),
  });
  saveSession(expired);
  const pendingFetch = deferredRefreshFetch();
  const adopted: UserSession[] = [];
  let markFinished!: () => void;
  const finished = new Promise<void>((resolve) => { markFinished = resolve; });
  const loop = startSessionRefreshLoop({
    session: expired,
    ensureFresh: async (current) => {
      const next = await ensureFreshAccountSession(current, {
        baseUrl: "https://accounts.example.test",
        fetchImpl: pendingFetch.fetchImpl,
      });
      markFinished();
      return next;
    },
    onSession: (next) => adopted.push(next),
    now: () => Date.now(),
    setTimer: () => 1,
    clearTimer: () => undefined,
  });
  try {
    loop.wake();
    await pendingFetch.started;
    clearSession();
    pendingFetch.release(jsonResponse(accountSession()));
    await finished;
    await settle();
    await settle();
    assert.deepEqual(adopted, [], "onSession must not restore the signed-out account");
    assert.equal(readSession(), undefined);
  } finally {
    loop.stop();
  }
});

test("a late refresh from a signed-out account cannot overwrite a newer signed-in session", async () => {
  memoryStorage();
  const old = session({
    userId: 7,
    openId: "old-openid",
    accessToken: "old-access",
    refreshToken: "old-refresh",
    accessExpiresAt: new Date(Date.now() - 60_000).toISOString(),
  });
  saveSession(old);
  const pendingFetch = deferredRefreshFetch();

  const pending = ensureFreshAccountSession(old, {
    baseUrl: "https://accounts.example.test",
    fetchImpl: pendingFetch.fetchImpl,
  });
  await pendingFetch.started;
  clearSession();
  const fresh = futureSession({
    userId: 8,
    openId: "new-openid",
    displayName: "New user",
    accessToken: "new-access",
    refreshToken: "new-refresh",
  });
  saveSession(fresh);
  pendingFetch.release(jsonResponse(accountSession()));

  assert.equal(await pending, undefined, "the old account's refresh must be discarded");
  assert.deepEqual(readSession(), fresh, "the newer account session must stay intact");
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
