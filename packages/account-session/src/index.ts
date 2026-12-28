/**
 * HUAWEI account sign-in shared by both front ends.
 *
 * The account service owns identity and credits. This package only keeps the
 * browser-side copy of the session, exchanges the single-use ticket, rotates
 * the refresh token, and builds the server-owned PKCE sign-in URL.
 */

export interface AccountUser {
  id: number;
  openid: string;
  openidTail: string;
  displayName: string | null;
  avatarUrl: string | null;
  email: string | null;
  /** 0 normal, 1 restricted, 2 frozen, 3 deleting. */
  status: number;
  createdAt: string;
  lastLoginAt: string | null;
}

/** Balances arrive in milli-credits; the `*Credits` fields are whole credits. */
export interface AccountCredit {
  balance: number;
  balanceCredits: number;
  frozen: number;
  frozenCredits: number;
  totalEarned: number;
  totalEarnedCredits: number;
  totalSpent: number;
  totalSpentCredits: number;
  updatedAt: string | null;
}

export interface AccountSession {
  accessToken: string;
  accessExpiresIn: number;
  refreshToken: string;
  refreshExpiresAt: string;
  /** True only when this very sign-in created the account. */
  isNewUser: boolean;
  user: AccountUser;
  credit: AccountCredit;
}

export interface AccountMe {
  user: AccountUser;
  credit: AccountCredit;
  /** Daily check-ins counted by the service, so the seven-day strip does not
   *  have to count only the newest ledger page. Absent on older services. */
  checkins?: {
    total: number;
    /** The China-local date of the newest check-in, `YYYY-MM-DD`. */
    lastDate: string | null;
    /** The run of consecutive days ending at the newest check-in. The seven-day
     *  strip follows this, not the accumulated total; older services omit it. */
    streak?: number | undefined;
  } | undefined;
  onlineSessions: number;
  activeSessions: number;
  currentSessionId: string;
}

/** `status === 0` means the request never reached the service. */
export class AccountApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = "AccountApiError";
  }

  /** The token, session or account will not work again — signing out is the only recovery. */
  get denied(): boolean {
    return this.status === 401 || this.status === 403;
  }
}

export const SESSION_STORAGE_KEY = "sciencediscovery-session";

/**
 * Reads a Vite build variable. `import.meta.env` is injected by Vite but is
 * absent when node:test imports these modules directly, so a bare property
 * access there would throw before any test body runs.
 */
export function buildEnv(name: string): string {
  const env = (import.meta as { env?: Record<string, string | undefined> }).env;
  return env?.[name] ?? "";
}

/** Refresh a little early so a request never races the expiry. */
const REFRESH_SKEW_MS = 60_000;
/** Bound on one account-service round trip; see `AccountClientOptions.timeoutMs`. */
const ACCOUNT_REQUEST_TIMEOUT_MS = 20_000;
const REFRESH_LOCK_NAME = "sciencediscovery-account-session-refresh";

export interface ReadableStorage {
  getItem(key: string): string | null;
  removeItem?(key: string): void;
  setItem(key: string, value: string): void;
}

export interface UserSession {
  /** Server-side `users.id`. */
  userId: number;
  /** HUAWEI ID `openid`: stable per app, reveals nothing about the person. */
  openId: string;
  displayName: string;
  /** Optional; collected only to send release notes and event notices. */
  email?: string;
  avatarUrl?: string;
  /** Bearer token for `/v1/me` and the other account routes. */
  accessToken: string;
  /** Rotates on every refresh; a replayed one ends the session server-side. */
  refreshToken: string;
  /** ISO timestamp after which the access token is rejected. */
  accessExpiresAt: string;
  /** Balance in whole credits, as the server last reported it. */
  balanceCredits: number;
  /** ISO timestamp of account creation. */
  createdAt: string;
  /** True when the sign-in that produced this record created the account. */
  isNewUser: boolean;
}

export interface AccountClientOptions {
  /** Base URL of the account service; empty means "same origin". */
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  /**
   * Bound on one account-service round trip. A refresh that never settles
   * holds the cross-window refresh lock, so every other tab waits behind it
   * while its access token expires. Defaults to 20 seconds.
   */
  timeoutMs?: number;
}

export interface EnsureFreshAccountSessionOptions extends AccountClientOptions {
  /**
   * Refresh because a request was rejected with this access token, even when
   * the local clock still says it is valid. A gateway can reject a token that
   * has not expired locally (a rotated token, a clock that runs slow, or a
   * server-side lifetime shorter than the one the service announced), and the
   * refresh timer has no way to notice.
   *
   * The token is matched, not a bare flag: refresh tokens rotate and replaying
   * one ends the session server-side. A caller that finds the stored token has
   * already changed (another window refreshed it first) gets that session
   * instead of spending the same refresh token twice.
   */
  force?: { rejectedAccessToken: string };
}

function normalizedBase(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/u, "");
}

/** Electron's preload bridge, when this page runs inside the desktop shell. */
interface ShellAccountStorage {
  getItem(key: string): string | null;
  removeItem?(key: string): void;
  setItem(key: string, value: string): void;
}

function browserStorage(): ReadableStorage | undefined {
  // The desktop shell keeps the session behind its preload boundary (the main
  // process stores it with `safeStorage`), so a long-lived refresh token never
  // lands in renderer `localStorage`. A plain browser has no bridge and keeps
  // using its own storage.
  const shell = (globalThis as { sdShell?: { accountSessionStorage?: ShellAccountStorage } }).sdShell;
  if (shell?.accountSessionStorage) return shell.accountSessionStorage;
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export function parseSession(raw: string | null): UserSession | undefined {
  if (!raw) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object") return undefined;
  const record = value as Partial<UserSession>;
  const userId = record.userId;
  if (typeof userId !== "number" || !Number.isSafeInteger(userId) || userId <= 0) return undefined;
  if (!isNonEmptyString(record.openId)) return undefined;
  if (!isNonEmptyString(record.displayName)) return undefined;
  if (!isNonEmptyString(record.accessToken)) return undefined;
  if (!isNonEmptyString(record.refreshToken)) return undefined;
  if (!isNonEmptyString(record.accessExpiresAt) || !Number.isFinite(Date.parse(record.accessExpiresAt))) return undefined;
  if (typeof record.balanceCredits !== "number" || !Number.isFinite(record.balanceCredits)) return undefined;
  if (!isNonEmptyString(record.createdAt)) return undefined;
  return {
    userId,
    openId: record.openId,
    displayName: record.displayName,
    // Omitted rather than set to `undefined`: a round-tripped record must not
    // grow keys the caller never stored.
    ...(isNonEmptyString(record.email) ? { email: record.email } : {}),
    ...(isNonEmptyString(record.avatarUrl) ? { avatarUrl: record.avatarUrl } : {}),
    accessToken: record.accessToken,
    refreshToken: record.refreshToken,
    accessExpiresAt: record.accessExpiresAt,
    balanceCredits: record.balanceCredits,
    createdAt: record.createdAt,
    isNewUser: record.isNewUser === true,
  };
}

export function readSession(storage: ReadableStorage | undefined = browserStorage()): UserSession | undefined {
  try {
    return parseSession(storage?.getItem(SESSION_STORAGE_KEY) ?? null);
  } catch {
    return undefined;
  }
}

export function saveSession(session: UserSession, storage: ReadableStorage | undefined = browserStorage()): void {
  try {
    storage?.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
  } catch {
    // A storage that refuses the write keeps the in-memory session for this
    // page view; the next visit signs in again.
  }
}

export function clearSession(storage: ReadableStorage | undefined = browserStorage()): void {
  try {
    storage?.removeItem?.(SESSION_STORAGE_KEY);
  } catch {
    // Nothing to clean up when the storage is already unreachable.
  }
}

/** True when the access token is expired or about to be. */
export function sessionNeedsRefresh(session: UserSession, nowMs: number = Date.now()): boolean {
  const expiresAt = Date.parse(session.accessExpiresAt);
  // An unreadable expiry fails closed: refresh rather than trust the token.
  if (!Number.isFinite(expiresAt)) return true;
  return expiresAt - REFRESH_SKEW_MS <= nowMs;
}

/** Milliseconds until a session should be refreshed, at least zero. */
export function sessionRefreshDelayMs(session: UserSession, nowMs: number = Date.now()): number {
  const expiresAt = Date.parse(session.accessExpiresAt);
  if (!Number.isFinite(expiresAt)) return 0;
  return Math.max(0, expiresAt - REFRESH_SKEW_MS - nowMs);
}

/**
 * A refresh timer that fires this much later than scheduled was not merely
 * late: the process was frozen (system sleep/suspend). The renewal after that
 * is the wake-up path, where the network may still be coming back.
 */
export const WAKE_TIMER_JUMP_MS = 15_000;

/** Quick retries for a wake-up renewal whose attempt never reached the account
 *  service; the caller's normal backoff applies once they are spent. Each retry
 *  is admitted only while `WAKE_RECOVERY_BUDGET_MS` is unspent. */
export const WAKE_RETRY_DELAYS_MS = [1_000, 2_000, 4_000] as const;

/** True when a timer fired so far past its deadline that the process froze. */
export function isWakeTimerJump(expectedAtMs: number, nowMs: number = Date.now()): boolean {
  return nowMs - expectedAtMs > WAKE_TIMER_JUMP_MS;
}

/** Delay before the next wake-up retry, or the caller's fallback when done. */
export function wakeRefreshDelayMs(attempt: number, fallbackMs: number): number {
  return WAKE_RETRY_DELAYS_MS[attempt] ?? fallbackMs;
}

/**
 * One account call during a wake-up renewal. It has to cover a normal round
 * trip on a network that is still reconnecting: a refresh aborted after the
 * service already rotated the refresh token cannot adopt the late response,
 * and replaying the old token would end the session — a forced sign-out is
 * worse than a run that misses its window.
 */
export const WAKE_ACCOUNT_REQUEST_TIMEOUT_MS = 8_000;

/**
 * The client half of the server's 20s wait after a 401 with an expired bearer
 * (`EXPIRED_BEARER_WAIT_MS` in services/api): from the wake signal until the
 * last renewal attempt ends. It only reserves the renewal itself; the rest of
 * the 20s is spoken for by what happens around it:
 *
 *   15s renewals + 1.5s wake-signal lag + 2.5s provider write-back + 0.5s poll = 19.5s
 *
 * The lag exists because the server's window starts at the 401, which can
 * precede the renderer's wake event; the write-back is the renderer's own
 * `onSession` -> provider update (model list + token write), and the poll is
 * how often the run re-reads the provider token. A retry is admitted only
 * while this budget can still hold it, and its timeout is capped by what is
 * left, so a slow attempt cannot push the ladder past the window.
 */
export const WAKE_RECOVERY_BUDGET_MS = 15_000;

/** A retry with less time than this left in the budget is not worth starting. */
export const WAKE_MIN_RETRY_TIMEOUT_MS = 1_000;

/**
 * A retry may only replay the refresh token when the attempt definitely never
 * reached the service. Any HTTP response — including a 5xx/429 — proves the
 * request arrived, and the service may have rotated the single-use token
 * before answering with an error; a timeout is equally ambiguous. Replaying in
 * either case ends the session server-side.
 */
function isRetryableWakeFailure(error: unknown): boolean {
  return error instanceof AccountApiError && error.status === 0 && error.code === "network_error";
}

export interface SessionRefreshLoopOptions {
  /** The stored session this loop keeps fresh. */
  session: UserSession;
  /** Renew when due; resolves the newer session, or undefined when unreadable. */
  ensureFresh: (
    session: UserSession,
    options?: { timeoutMs?: number },
  ) => Promise<UserSession | undefined>;
  /** A newer session was adopted and must be stored. */
  onSession: (session: UserSession) => void;
  /** The service refused the session; the loop keeps no state. */
  onDenied?: (error: unknown) => void;
  /** Backoff after an ordinary attempt; never shorter than this. */
  normalDelayMs?: number;
  now?: () => number;
  setTimer?: (handler: () => void, delayMs: number) => unknown;
  clearTimer?: (id: unknown) => void;
}

export interface SessionRefreshLoop {
  /** Cancels the pending timer and ignores late results. */
  stop: () => void;
  /** The process just resumed (system resume/unlock, focus, page show): renew
   *  now on the wake-up path instead of waiting for a timer that may not fire
   *  late on every platform. */
  wake: () => void;
}

/**
 * Keeps refreshing a stored account session on its own timer.
 *
 * A timer that fires far past its deadline means the process was frozen
 * (sleep/suspend): the renewal after that is the wake-up path, where the
 * network may still be coming back. A request that never reached the service
 * retries (1s/2s/4s) while the recovery budget lasts; a timeout or any HTTP
 * response does not retry, because the service may already have rotated the
 * refresh token. `wake()` puts the loop on that same path for wake signals
 * that arrive without a late timer.
 *
 * An attempt already in flight when the wake signal arrives is neither
 * restarted nor aborted: it may be the pre-sleep request, and replaying its
 * single-use token would be unsafe. Its outcome still settles on the wake path,
 * so the retries after it are budget-aware, but the attempt itself keeps the
 * timeout it started with.
 */
export function startSessionRefreshLoop(options: SessionRefreshLoopOptions): SessionRefreshLoop {
  const now = options.now ?? Date.now;
  const normalDelayMs = options.normalDelayMs ?? 30_000;
  const setTimer = options.setTimer
    ?? ((handler: () => void, delayMs: number) => setTimeout(handler, delayMs));
  const clearTimer = options.clearTimer
    ?? ((id: unknown) => clearTimeout(id as ReturnType<typeof setTimeout>));
  let timer: unknown;
  let stopped = false;
  let running = false;
  let wakePending = false;
  let wakeRetry = 0;
  /** When the wake-up path began; the recovery budget is measured from here. */
  let wakeStartedAt: number | undefined;
  /** Timeout for the next wake attempt; a retry may get less than the full one. */
  let attemptTimeoutMs = WAKE_ACCOUNT_REQUEST_TIMEOUT_MS;
  /** The newest session this loop knows about; a renewal replaces it. */
  let latest = options.session;

  const attempt = () => {
    // One renewal at a time: a second one would replay a single-use refresh
    // token while the first is still in flight.
    if (stopped || running) return;
    running = true;
    let failure: unknown;
    let failed = false;
    void options.ensureFresh(
      latest,
      wakePending ? { timeoutMs: attemptTimeoutMs } : undefined,
    ).then((next) => {
      if (!stopped && next && next.accessToken !== latest.accessToken) {
        latest = next;
        options.onSession(next);
      }
    }).catch((error: unknown) => {
      failed = true;
      failure = error;
      if (!stopped && error instanceof AccountApiError && error.denied) options.onDenied?.(error);
    }).finally(() => {
      running = false;
      if (stopped) return;
      if (wakePending && failed) {
        const retryDelayMs = wakeRefreshDelayMs(wakeRetry, normalDelayMs);
        const spentMs = now() - (wakeStartedAt ?? now());
        const remainingMs = WAKE_RECOVERY_BUDGET_MS - spentMs - retryDelayMs;
        if (isRetryableWakeFailure(failure) && wakeRetry < WAKE_RETRY_DELAYS_MS.length
          && remainingMs >= WAKE_MIN_RETRY_TIMEOUT_MS) {
          // A retried attempt still has to finish inside the run's window.
          attemptTimeoutMs = Math.min(WAKE_ACCOUNT_REQUEST_TIMEOUT_MS, remainingMs);
          schedule(retryDelayMs);
          wakeRetry += 1;
          return;
        }
      }
      wakePending = false;
      wakeRetry = 0;
      wakeStartedAt = undefined;
      attemptTimeoutMs = WAKE_ACCOUNT_REQUEST_TIMEOUT_MS;
      schedule(Math.max(sessionRefreshDelayMs(latest, now()), normalDelayMs));
    });
  };

  const schedule = (delay: number) => {
    if (stopped) return;
    const expectedAt = now() + delay;
    timer = setTimer(() => {
      if (stopped) return;
      if (isWakeTimerJump(expectedAt, now()) && sessionNeedsRefresh(latest, now())) {
        // Count the budget from the first wake-up signal, not from each timer.
        if (!wakePending) wakeStartedAt = now();
        wakePending = true;
        wakeRetry = 0;
      }
      attempt();
    }, delay);
  };

  const wake = () => {
    if (stopped) return;
    if (!wakePending) wakeStartedAt = now();
    wakePending = true;
    wakeRetry = 0;
    // A renewal already in flight settles on the wake-up path: its outcome
    // schedules the ladder. Starting another one here would race it.
    if (running) return;
    if (timer !== undefined) {
      clearTimer(timer);
      timer = undefined;
    }
    attempt();
  };

  schedule(sessionRefreshDelayMs(options.session, now()));
  return {
    stop: () => {
      stopped = true;
      if (timer !== undefined) clearTimer(timer);
    },
    wake,
  };
}

function clientFetch(options: AccountClientOptions): typeof fetch {
  return options.fetchImpl ?? fetch;
}

async function request<T>(
  path: string,
  init: RequestInit,
  options: AccountClientOptions,
): Promise<T> {
  let response: Response;
  try {
    // One bound for every account call: a refresh that never settles would
    // hold the cross-window lock and let every tab's token expire behind it.
    response = await clientFetch(options)(`${normalizedBase(options.baseUrl ?? "")}${path}`, {
      ...init,
      signal: init.signal ?? AbortSignal.timeout(options.timeoutMs ?? ACCOUNT_REQUEST_TIMEOUT_MS),
    });
  } catch (reason) {
    // A timeout may have reached the service: the single-use refresh token
    // could already be rotated, so callers must not blindly replay it.
    const name = (reason as { name?: unknown } | null | undefined)?.name;
    const timedOut = name === "TimeoutError" || name === "AbortError";
    throw new AccountApiError(
      `account service is unreachable: ${path}`,
      0,
      timedOut ? "timeout" : "network_error",
    );
  }
  if (response.ok) return (await response.json()) as T;

  const body = (await response.json().catch(() => undefined)) as
    | { error?: { code?: unknown; message?: unknown } }
    | undefined;
  const code = typeof body?.error?.code === "string" ? body.error.code : undefined;
  const message = typeof body?.error?.message === "string"
    ? body.error.message
    : `account service returned ${response.status}`;
  throw new AccountApiError(message, response.status, code);
}

function jsonRequest(body: unknown): RequestInit {
  return { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

/**
 * Starts the server-owned HUAWEI authorization. The account service generates
 * the PKCE verifier, stores it against `state`, and redirects to HUAWEI, so the
 * browser never has to reconstruct a callback secret.
 */
export function huaweiSignInUrl(returnUrl: string, options: AccountClientOptions = {}): string {
  return `${normalizedBase(options.baseUrl ?? "")}/v1/auth/huawei/start?${new URLSearchParams({ returnUrl }).toString()}`;
}

/** Exchanges the single-use ticket from the HUAWEI callback for a real session.
 *  The service derives the platform and device label from the request's own
 *  User-Agent, so the body carries the ticket and nothing else. */
export async function exchangeTicket(
  ticket: string,
  options: AccountClientOptions = {},
): Promise<AccountSession> {
  const session = await request<Omit<AccountSession, "isNewUser"> & { isNewUser?: boolean }>(
    "/v1/auth/ticket",
    jsonRequest({ ticket }),
    options,
  );
  return { ...session, isNewUser: session.isNewUser === true };
}

/**
 * Rotates the refresh token. Every call invalidates the previous one, so the
 * caller must persist the returned session before doing anything else.
 */
export async function refreshAccountSession(
  refreshToken: string,
  options: AccountClientOptions = {},
): Promise<AccountSession> {
  const session = await request<Omit<AccountSession, "isNewUser">>(
    "/v1/auth/refresh",
    jsonRequest({ refreshToken }),
    options,
  );
  return { ...session, isNewUser: false };
}

/**
 * Converts a server session into the record the client stores. The previous
 * record is kept for display-name fallback so background refreshes never lose
 * the user's local name when HUAWEI shares no profile name.
 */
export function accountSessionToUserSession(
  account: AccountSession,
  previous?: UserSession,
  fallbackDisplayName = "ScienceDiscovery",
  nowMs: number = Date.now(),
): UserSession {
  return {
    userId: account.user.id,
    openId: account.user.openid,
    displayName: account.user.displayName?.trim() || previous?.displayName || fallbackDisplayName,
    email: account.user.email?.trim() || undefined,
    avatarUrl: account.user.avatarUrl ?? undefined,
    accessToken: account.accessToken,
    refreshToken: account.refreshToken,
    accessExpiresAt: new Date(nowMs + account.accessExpiresIn * 1000).toISOString(),
    balanceCredits: account.credit.balanceCredits,
    createdAt: account.user.createdAt,
    isNewUser: account.isNewUser,
  };
}

/** Reads the server-side profile and balance; `platform`-independent. */
export async function fetchAccountMe(
  accessToken: string,
  options: AccountClientOptions = {},
): Promise<AccountMe> {
  return request<AccountMe>("/v1/me", { headers: { authorization: `Bearer ${accessToken}` } }, options);
}

/** Revokes the session server-side. Best effort: local state is cleared either way. */
export async function revokeAccountSession(
  accessToken: string,
  options: AccountClientOptions = {},
): Promise<void> {
  await request<{ ok: boolean }>(
    "/v1/auth/logout",
    { method: "POST", headers: { authorization: `Bearer ${accessToken}` } },
    options,
  );
}

let refreshPromise: Promise<UserSession | undefined> | undefined;

function withRefreshLock(
  work: () => Promise<UserSession | undefined>,
): Promise<UserSession | undefined> {
  if (typeof navigator !== "undefined" && "locks" in navigator) {
    const locks = (navigator as Navigator & {
      locks?: {
        request(
          name: string,
          callback: () => Promise<UserSession | undefined>,
        ): Promise<UserSession | undefined>;
      };
    }).locks;
    if (locks) return locks.request(REFRESH_LOCK_NAME, work);
  }
  if (!refreshPromise) {
    refreshPromise = work().finally(() => {
      refreshPromise = undefined;
    });
  }
  return refreshPromise;
}

/**
 * Refreshes the stored session when it is due, or when the caller names an
 * access token the server has just rejected. Passing the current session
 * avoids reading stale local state while another tab has already rotated it.
 */
export async function ensureFreshAccountSession(
  current?: UserSession,
  options: EnsureFreshAccountSessionOptions = {},
): Promise<UserSession | undefined> {
  const candidate = current ?? readSession();
  if (!candidate) return undefined;
  const rejectedAccessToken = options.force?.rejectedAccessToken;
  if (rejectedAccessToken === undefined && !sessionNeedsRefresh(candidate)) return candidate;

  return withRefreshLock(async () => {
    const latest = readSession();
    if (!latest) return undefined;
    if (rejectedAccessToken !== undefined) {
      // Only the token that was actually rejected justifies a refresh. If it
      // already changed, another caller (or window) rotated the session and
      // this one adopts that result rather than replaying the refresh token.
      if (latest.accessToken !== rejectedAccessToken) return latest;
    } else if (!sessionNeedsRefresh(latest)) {
      return latest;
    }
    let account: AccountSession;
    try {
      account = await refreshAccountSession(latest.refreshToken, options);
    } catch (reason) {
      // Two windows refreshing at once rotate one single-use refresh token;
      // the loser is told 401 (e.g. `refresh_retried`). If another window has
      // already stored a rotated session, adopt it instead of signing out.
      if (reason instanceof AccountApiError && reason.denied) {
        const adopted = readSession();
        if (adopted && adopted.refreshToken !== latest.refreshToken) return adopted;
      }
      throw reason;
    }
    const next = accountSessionToUserSession(account, latest);
    // A refresh that was in flight while the user signed out or switched
    // accounts must not resurrect the old session or overwrite the new one.
    // `latest` identifies the generation this refresh was issued for: write
    // the rotation back only while the stored record is still that session.
    const stored = readSession();
    if (!stored
      || stored.userId !== latest.userId
      || stored.openId !== latest.openId
      || stored.refreshToken !== latest.refreshToken) {
      return undefined;
    }
    saveSession(next);
    return next;
  });
}
