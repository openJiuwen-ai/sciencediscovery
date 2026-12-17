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

/**
 * A credits access token can expire while a request is in flight. Only the
 * client (browser/desktop) can renew it and write it back to the provider, so a
 * request rejected with the account gateway's `invalid_token` 401 waits briefly
 * for that write instead of failing straight away.
 *
 * An already-expired bearer gets a longer window: a machine can sleep for
 * hours, so the expiry may be far in the past when the run's next request
 * arrives, and the client's renewal only starts after the network comes back.
 * A bearer that is not expired can only be rejected by a clock skew, where no
 * renewal is in flight, so it keeps the short window and the separate
 * `PROVIDER_CREDENTIAL_REJECTED` recovery stays prompt.
 * `SCIENCE_AGENT_AUTH_RENEWAL_WAIT_MS` overrides both (tests use a shorter one).
 */
export const DEFAULT_AUTH_RENEWAL_WAIT_MS = 3_000;
/** Window for a bearer the gateway rejected after its JWT expiry. */
export const EXPIRED_BEARER_WAIT_MS = 20_000;
export const AUTH_RENEWAL_POLL_MS = 500;
/** One renewal per request is retried; a second rejection is a real failure. */
export const MAX_AUTH_RENEWALS = 1;

/** True when a JWT bearer is past its expiry (unreadable → false). */
function hasExpired(token: string | undefined, nowMs: number): boolean {
  const payload = token?.split(".")[1];
  if (!payload) return false;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { exp?: unknown };
    if (typeof parsed.exp !== "number") return false;
    return parsed.exp * 1_000 <= nowMs;
  } catch {
    return false;
  }
}

export function authRenewalWaitMs(rejected?: string, nowMs: number = Date.now()): number {
  const configured = Number(process.env.SCIENCE_AGENT_AUTH_RENEWAL_WAIT_MS);
  if (Number.isFinite(configured) && configured >= 0) return configured;
  return hasExpired(rejected, nowMs) ? EXPIRED_BEARER_WAIT_MS : DEFAULT_AUTH_RENEWAL_WAIT_MS;
}

/** A 401 the account gateway answers when the bearer has expired (not a bad custom key). */
export function isInvalidTokenMessage(message: string): boolean {
  return /invalid_token|access token is not valid/i.test(message);
}

/**
 * Poll the token source until it differs from the rejected value, or the
 * bounded wait expires. Resolves undefined when no renewal arrived, so the
 * caller keeps the original failure.
 */
export async function waitForRenewedToken(options: {
  rejected: string | undefined;
  resolveToken?: () => string | undefined;
  signal?: AbortSignal;
  waitMs?: number;
}): Promise<string | undefined> {
  const resolveToken = options.resolveToken;
  if (!resolveToken) return undefined;
  const deadline = Date.now() + (options.waitMs ?? authRenewalWaitMs(options.rejected));
  for (;;) {
    const current = resolveToken();
    if (current && current !== options.rejected) return current;
    if (Date.now() >= deadline || options.signal?.aborted) return undefined;
    await new Promise<void>((resolve) => {
      const signal = options.signal;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => {
        if (timer !== undefined) clearTimeout(timer);
        resolve();
      };
      timer = setTimeout(() => {
        // A normally finished poll must not leave this listener on a signal
        // that can outlive the request.
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, AUTH_RENEWAL_POLL_MS);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}
