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

import type { UserSession } from "./session.js";

export interface RunSessionDependencies {
  /** Refresh the stored session when it is due. */
  ensureFreshSession: (current: UserSession) => Promise<UserSession | undefined>;
}

/**
 * The account session a run should start with.
 *
 * Access tokens are short-lived and the desktop renews them on a timer. A
 * suspended window (sleep, or App Nap) does not run that timer, so the first
 * run after a wake can carry an expired token: the account gateway answers 401
 * and the run is reported as a model-authentication failure. Waiting for the
 * refresh here turns that into one extra request instead of a failed run.
 *
 * A refresh failure must not swallow a message the user asked to send: the
 * original session is returned and the run reports its own error.
 */
export async function prepareRunSession(
  session: UserSession | undefined,
  deps: RunSessionDependencies,
): Promise<UserSession | undefined> {
  if (!session) return undefined;

  try {
    return (await deps.ensureFreshSession(session)) ?? session;
  } catch {
    return session;
  }
}

/** Refreshes a session the server rejected. The rejected token decides
 *  whether a refresh is still owed, so a local clock that says "valid" cannot
 *  skip it. */
export type RejectedSessionRefresh = (
  current: UserSession,
  options: { force: { rejectedAccessToken: string } },
) => Promise<UserSession | undefined>;

/**
 * The session to retry a denied account request with.
 *
 * A 401 from the account service usually means the short-lived access token
 * expired, not that the account was revoked. Refresh first, naming the token
 * the service just refused: a suspended window can hold a token the local
 * clock still considers valid, and the refresh timer alone would never renew
 * it. Only a session with a different token can retry the request, so a
 * refresh that returns the same token (or fails) leaves the caller to sign
 * out.
 */
export async function recoverDeniedSession(
  session: UserSession,
  refresh: RejectedSessionRefresh,
): Promise<UserSession | undefined> {
  try {
    const next = await refresh(session, { force: { rejectedAccessToken: session.accessToken } });
    return next && next.accessToken !== session.accessToken ? next : undefined;
  } catch {
    return undefined;
  }
}

/** How long a send waits for the account service before it starts anyway. */
export const RUN_SEND_TIMEOUT_MS = 5_000;

export interface RunSendDependencies {
  /** The session stored when the user pressed send. */
  session: UserSession | undefined;
  /** True when the run reads the account token, i.e. it uses the credits model. */
  needsAccountSession: boolean;
  /** The Session the message was written for; `undefined` is a new draft. */
  targetSessionId: string | undefined;
  /** The Session that is open now. */
  currentSessionId: () => string | undefined;
  ensureFreshSession: (current: UserSession) => Promise<UserSession | undefined>;
  /** Writes the refreshed token into the credits provider before the run is created. */
  syncProvider: (session: UserSession) => Promise<unknown>;
  send: () => Promise<unknown>;
  /** Called when the run is about to start, after the preparation. */
  onSendStarted?: () => void;
  /** Called when the refresh produced a session with a different access token. */
  onSessionRenewed?: (session: UserSession) => void;
  /** Overrides {@link RUN_SEND_TIMEOUT_MS}; tests use a short bound. */
  timeoutMs?: number;
}

export type RunSendOutcome = "sent" | "skipped";

/**
 * Sends a run after the token the run will use has been refreshed.
 *
 * The wait is bounded and only taken when the run reads the account token:
 * a local model never consults the account service, so blocking it there would
 * buy nothing. The Session the message belongs to is captured before the wait
 * because resolving the target happens later, inside `send`; if the reader
 * opened another Session meanwhile, the message is dropped rather than written
 * into a conversation it was not typed for.
 */
export async function sendWithFreshSession(deps: RunSendDependencies): Promise<RunSendOutcome> {
  let abandoned = false;
  if (deps.needsAccountSession && deps.session) {
    const current = deps.session;
    try {
      await withTimeout((async () => {
        const fresh = await prepareRunSession(current, { ensureFreshSession: deps.ensureFreshSession });
        // The bound elapsed while the refresh was still in flight. A late
        // result must not start renewing or syncing: the run has already
        // captured its endpoint. A sync that had already started cannot be
        // cancelled; it may finish after the run starts, which does not change
        // the endpoint that run carries.
        if (abandoned) return;
        if (fresh && fresh.accessToken !== current.accessToken) deps.onSessionRenewed?.(fresh);
        if (fresh && !abandoned) await deps.syncProvider(fresh);
      })(), deps.timeoutMs ?? RUN_SEND_TIMEOUT_MS);
    } catch {
      abandoned = true;
      // Best effort: an account service that is unreachable or slow must not
      // swallow a message the user asked to send. The run reports its own
      // failure instead.
    }
  }
  if (deps.currentSessionId() !== deps.targetSessionId) return "skipped";
  deps.onSendStarted?.();
  await deps.send();
  return "sent";
}

function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("run_session_prepare_timeout")), timeoutMs);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (reason: unknown) => {
        clearTimeout(timer);
        reject(reason);
      },
    );
  });
}
